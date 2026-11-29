import type { HealRequest, LocatorCandidate } from '@testsniffer/core';
import { synthesize } from '@testsniffer/playwright-core-ext';
import type { HealingProvider } from './types';

/**
 * Deterministic heuristic provider: the fast, offline, zero-cost fallback.
 * Pure function of the sanitized snapshot - no network, no randomness.
 */
export class HeuristicProvider implements HealingProvider {
  readonly name = 'heuristic';

  isAvailable(): boolean {
    return true;
  }

  async proposeCandidates(request: HealRequest): Promise<LocatorCandidate[]> {
    return synthesize(request.snapshot, {
      original: request.originalSelector,
      action: request.action,
      errorText: request.errorText,
      maxCandidates: 8,
    });
  }
}
