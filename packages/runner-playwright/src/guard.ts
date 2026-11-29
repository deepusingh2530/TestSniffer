import type { Locator } from '@playwright/test';
import type { SnifferSession } from './session';

/**
 * Guarded locator proxy (invariant #1: deterministic fast path first).
 *
 * The proxy performs the ORIGINAL Playwright call untouched. Only when that
 * call fails with a locator-resolution error do we enter the heal path. Any
 * other property/method (count, first, nth, locator chaining, ...) passes
 * straight through with zero interception.
 */

const HEALABLE_ACTIONS = new Set([
  'click',
  'dblclick',
  'tap',
  'fill',
  'type',
  'press',
  'check',
  'uncheck',
  'selectOption',
  'hover',
  'focus',
  'clear',
  'setInputFiles',
  'dispatchEvent',
]);

const HEALABLE_PATTERNS = [
  /strict mode violation/i,
  /locator resolved to/i,
  /waiting for (locator|getby|getbyrole|element|getbylabel)/i,
  /Timeout \d+ms exceeded/i,
  /intercepts pointer events/i,
  /element is not (an )?(input|checkbox|select)/i,
  /unable to (click|fill|check|type|select)/i,
];

const NOT_HEALABLE = [
  /Target closed/i,
  /Test ended/i,
  /browser has been closed/i,
  /Execution context was destroyed/i,
  /Interrupted/i,
];

export function isHealableLocatorError(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  if (NOT_HEALABLE.some((p) => p.test(e.message))) return false;
  if (HEALABLE_PATTERNS.some((p) => p.test(e.message))) return true;
  // Playwright's not-found failures surface as TimeoutError without our phrases.
  return e.name === 'TimeoutError';
}

function enrich(error: unknown, evidence: string): Error {
  const original = error as Error;
  const enriched = new Error(`${original.message}\n\n${evidence}`);
  enriched.name = original.name;
  (enriched as Error & { cause?: unknown }).cause = original;
  return enriched;
}

/**
 * Actions whose LAST parameter is Playwright's options object.
 * `dispatchEvent` is excluded (its last arg is an event-init, no timeout).
 */
const OPTIONS_LAST_ACTIONS = new Set([
  'click',
  'dblclick',
  'tap',
  'fill',
  'type',
  'press',
  'check',
  'uncheck',
  'selectOption',
  'hover',
  'focus',
  'clear',
  'setInputFiles',
]);

/**
 * Bound the fast path when the author left the timeout unbounded (Playwright
 * Test's default action timeout waits until the TEST times out, which would
 * leave no budget for healing). We never RAISE an explicit author timeout -
 * the guardrail only forbids inflation, and this is deflation to a default.
 */
function withFastPathTimeout(args: unknown[], timeoutMs: number): unknown[] {
  const last = args[args.length - 1];
  if (last && typeof last === 'object' && !Array.isArray(last)) {
    const opts = last as Record<string, unknown>;
    if (typeof opts.timeout === 'number') return args; // author's explicit choice
    return [...args.slice(0, -1), { ...opts, timeout: timeoutMs }];
  }
  return [...args, { timeout: timeoutMs }];
}

type AnyFn = (...args: unknown[]) => Promise<unknown>;

export function guardLocator(locator: Locator, session: SnifferSession): Locator {
  return new Proxy(locator, {
    get(target, prop) {
      if (typeof prop === 'string' && HEALABLE_ACTIONS.has(prop)) {
        return async (...args: unknown[]): Promise<unknown> => {
          const callArgs =
            OPTIONS_LAST_ACTIONS.has(prop) && session.config.enabled
              ? withFastPathTimeout(args, session.config.heal.fastPathTimeoutMs)
              : args;
          // --- FAST PATH: the original call, nothing added, nothing delayed. ---
          try {
            const fn = (target as unknown as Record<string, AnyFn>)[prop];
            return await fn.apply(target, callArgs);
          } catch (error) {
            if (!session.config.enabled || !isHealableLocatorError(error)) throw error;
            // --- FALLBACK PATH: strictly bounded, verified, audited. ---
            const { locator: healed, performed, evidence } = await session.heal(
              target,
              prop,
              callArgs,
              error as Error
            );
            if (!healed || !performed) throw enrich(error, evidence);
            // The verified locator already executed this exact action during
            // verification (invariants checked) - never execute it twice.
            return undefined;
          }
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as Locator;
}
