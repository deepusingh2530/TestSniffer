import type { HealRequest, LocatorCandidate } from '@testsniffer/core';

/**
 * Pluggable healing provider interface.
 *
 * Providers ONLY propose locator candidates. They never see assertions, never
 * modify test code, and their output is untrusted until the verifier in
 * `@testsniffer/playwright-core-ext` approves it (defense in depth for LLMs).
 */
export interface HealingProvider {
  readonly name: string;
  /** Whether this provider can be used in the current environment. */
  isAvailable(): boolean;
  proposeCandidates(request: HealRequest): Promise<LocatorCandidate[]>;
}
