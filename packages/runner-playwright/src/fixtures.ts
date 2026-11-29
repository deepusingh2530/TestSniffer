import { test as base, expect } from '@playwright/test';
import { SnifferSession, type SessionInit } from './session';

/**
 * TestSniffer fixtures.
 *
 * - `sniffer`  : per-test heal session (budgets, audit chain, redaction, provider).
 * - Assertions stay on Playwright's own `expect` - the Assertion-Lock means
 *   `expect` is never routed through healing (invariant #2).
 *
 * Session-level config overrides can be passed via project metadata:
 *   use: { ... }, metadata: { testSniffer: { heal: { maxPerTest: 1 } } }
 */

type SnifferFixtures = {
  sniffer: SnifferSession;
};

type MaybeMeta = { metadata?: { testSniffer?: SessionInit } };

export const test = base.extend<SnifferFixtures>({
  sniffer: async ({ page }, use, testInfo) => {
    const init = ((testInfo as unknown as MaybeMeta).metadata?.testSniffer ?? {}) as SessionInit;
    const session = new SnifferSession(page, testInfo, init);
    await use(session);
  },
});

export { expect };
export { SnifferSession } from './session';
export { guardLocator, isHealableLocatorError } from './guard';
