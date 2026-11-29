import type { Page, Locator } from '@playwright/test';
import type { CheckRecord, DomSnapshot, LocatorCandidate } from '@testsniffer/core';
import { SnifferError } from '@testsniffer/core';

/**
 * Candidate verification (section 2.C step 1-3).
 *
 * Every candidate must pass BOTH:
 *   1. target disambiguation (strict uniqueness in the target frame), and
 *   2. the intended interaction under real Playwright actionability checks,
 *   3. post-action state invariants (no new page errors / 5xx / custom checks).
 *
 * The first fully-verified candidate wins; otherwise the caller fails loudly
 * with full evidence. Confidence is capped below 1.0: verification proves the
 * *interaction* worked, not that it was the author's intent.
 */

export interface InvariantCheck {
  name: string;
  run: () => Promise<{ passed: boolean; detail?: string }>;
}

export interface VerifyOptions {
  /** Action to execute: click | fill | check | uncheck | selectOption | press | hover | focus */
  action: string;
  /** Original args the test passed (sans timeout). */
  args?: unknown[];
  timeoutMs: number;
  /** Wall-clock budget across ALL candidates (default 8000ms). */
  deadlineMs?: number;
  invariants?: InvariantCheck[];
  /** Hard cap on accepted confidence (default 0.95). */
  cap?: number;
}

export interface VerifyFailure {
  candidate: LocatorCandidate;
  reason: string;
}

export interface VerifySuccess {
  candidate: LocatorCandidate;
  locator: Locator;
  confidence: number;
  checks: CheckRecord[];
}

export function compileCandidate(page: Page, candidate: LocatorCandidate): Locator {
  const [first, second] = candidate.args;
  switch (candidate.engine) {
    case 'getByRole':
      return page.getByRole(first as Parameters<Page['getByRole']>[0], (second ?? {}) as Parameters<Page['getByRole']>[1]);
    case 'getByLabel':
      return page.getByLabel(first as string, (second ?? {}) as Parameters<Page['getByLabel']>[1]);
    case 'getByTestId':
      return page.getByTestId(first as string);
    case 'getByPlaceholder':
      return page.getByPlaceholder(first as string, (second ?? {}) as Parameters<Page['getByPlaceholder']>[1]);
    case 'getByText':
      return page.getByText(first as string, (second ?? {}) as Parameters<Page['getByText']>[1]);
    case 'getByTitle':
      return page.getByTitle(first as string, (second ?? {}) as Parameters<Page['getByTitle']>[1]);
    case 'locator':
      return page.locator(first as string);
    default:
      throw new SnifferError('CONFIG_INVALID', `Unknown locator engine: ${String(candidate.engine)}`);
  }
}

async function performAction(
  locator: Locator,
  action: string,
  args: unknown[],
  timeout: number
): Promise<void> {
  const fn = (locator as unknown as Record<string, (...a: unknown[]) => Promise<void>>)[action];
  if (!fn) throw new SnifferError('CONFIG_INVALID', `Unsupported heal action: ${action}`);
  // Merge so author options (position, force, ...) survive while the
  // verification timeout always wins - never inflated, never swallowed.
  const last = args[args.length - 1];
  const callArgs =
    last && typeof last === 'object' && !Array.isArray(last)
      ? [...args.slice(0, -1), { ...(last as Record<string, unknown>), timeout }]
      : [...args, { timeout }];
  await fn.apply(locator, callArgs);
}

export interface VerifyResult {
  best?: VerifySuccess;
  failures: VerifyFailure[];
}

export async function verifyCandidates(
  page: Page,
  candidates: LocatorCandidate[],
  options: VerifyOptions
): Promise<VerifyResult> {
  const cap = options.cap ?? 0.95;
  const deadline = Date.now() + (options.deadlineMs ?? 8000);
  const failures: VerifyFailure[] = [];
  const sharedChecks: CheckRecord[] = [];

  for (const candidate of candidates) {
    if (Date.now() > deadline) {
      failures.push({ candidate, reason: 'deadline-exceeded' });
      continue;
    }
    const label = `${candidate.engine}(${candidate.args.map((a) => JSON.stringify(a)).join(', ')})`;

    // 1. Disambiguation: strict uniqueness (or explicit absence).
    let locator: Locator;
    try {
      locator = compileCandidate(page, candidate);
    } catch (e) {
      failures.push({ candidate, reason: `compile-failed: ${(e as Error).message}` });
      continue;
    }
    let count = 0;
    try {
      count = await locator.count();
    } catch (e) {
      failures.push({ candidate, reason: `count-failed: ${(e as Error).message}` });
      continue;
    }
    if (count === 0) {
      failures.push({ candidate, reason: 'no-match' });
      continue;
    }
    if (count > 1) {
      failures.push({ candidate, reason: `ambiguous (${count} matches)` });
      continue;
    }

    // 2. The intended interaction with Playwright's actionability checks intact.
    try {
      await performAction(locator, options.action, options.args ?? [], options.timeoutMs);
    } catch (e) {
      failures.push({ candidate, reason: `action-failed: ${(e as Error).message.split('\n')[0]}` });
      continue;
    }

    // 3. Post-action state invariants.
    const checks: CheckRecord[] = [{ name: `unique:${label}`, passed: true }];
    let invariantsPassed = true;
    for (const inv of options.invariants ?? []) {
      try {
        const res = await inv.run();
        checks.push({ name: inv.name, passed: res.passed, detail: res.detail });
        if (!res.passed) invariantsPassed = false;
      } catch (e) {
        checks.push({ name: inv.name, passed: false, detail: (e as Error).message });
        invariantsPassed = false;
      }
    }
    if (!invariantsPassed) {
      failures.push({ candidate, reason: 'post-action-invariants-failed' });
      continue;
    }

    const confidence = Math.min(candidate.confidence, cap);
    return {
      best: {
        candidate: { ...candidate, confidence },
        locator,
        confidence,
        checks: [...checks, ...sharedChecks],
      },
      failures,
    };
  }

  return { failures };
}

/** Human-readable evidence bundle for a failed heal (invariant #3: fail loudly). */
export function describeFailures(failures: VerifyFailure[]): string {
  return failures
    .map((f) => `- ${f.candidate.engine}(${f.candidate.args.map((a) => JSON.stringify(a)).join(', ')}): ${f.reason}`)
    .join('\n');
}

export type { DomSnapshot };
