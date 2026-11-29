import { AssertionLockViolationError, SnifferError } from './errors';
import type { SnifferConfig } from './config';

/**
 * Assertion-Lock guardrail (invariant #2).
 *
 * Healing is structurally restricted to *location* and *post-action
 * invariants*. These runtime guards make the forbidden moves impossible to
 * perform silently:
 *
 *  - `guardTimeoutOptions`   -> healing may never inflate timeouts.
 *  - `guardHealPayload`      -> heal inputs/outputs may not carry assertion or
 *                               status-swallowing fields.
 *  - `sealExpect`            -> documents the lock; `expect` is never handed
 *                               to the healing pipeline (it is not a Locator).
 */

const FORBIDDEN_KEYS = new Set([
  'expect',
  'assert',
  'assertions',
  'expected',
  'expectedValue',
  'ignoreHTTPSErrors',
  'ignoreStatusCodes',
  'ignoreErrors',
  'swallowErrors',
  'allow5xx',
  'relaxAssertions',
]);

export function guardHealPayload(payload: Record<string, unknown>): void {
  for (const key of Object.keys(payload)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new AssertionLockViolationError(`Healing payload may not contain "${key}"`, { key });
    }
  }
}

export function guardTimeoutOptions(
  options: Record<string, unknown> | undefined,
  maxTimeoutMs: number
): Record<string, unknown> | undefined {
  if (!options || typeof options.timeout !== 'number') return options;
  if (options.timeout > maxTimeoutMs) {
    throw new SnifferError(
      'ASSERTION_LOCK',
      `Timeout inflation forbidden: healing may not raise timeouts above ${maxTimeoutMs}ms`,
      { requested: options.timeout, max: maxTimeoutMs }
    );
  }
  return options;
}

/** Marks the assertion surface as sealed for a test run (audited evidence). */
export interface AssertionLockSeal {
  sealedAt: string;
  note: string;
}

export function sealAssertionLock(config: SnifferConfig): AssertionLockSeal {
  return {
    sealedAt: new Date().toISOString(),
    note: `Assertions are immutable under healing; minConfidence=${config.heal.minConfidence}, maxPerTest=${config.heal.maxPerTest}`,
  };
}
