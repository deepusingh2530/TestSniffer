import type { HealRequest, LocatorCandidate, SnifferConfig } from '@testsniffer/core';
import { gateByIntent } from '@testsniffer/playwright-core-ext';
import { HeuristicProvider } from './heuristic';
import { LlmProvider } from './llm';
import type { HealingProvider } from './types';

/**
 * Composite provider: heuristic-first baseline, LLM proposals merged on top.
 * Deterministic dedup + sort, so ordering is stable run-to-run.
 */
class CompositeProvider implements HealingProvider {
  readonly name = 'composite';
  private readonly providers: HealingProvider[];

  constructor(config: SnifferConfig['llm']) {
    const heuristic = new HeuristicProvider();
    const llm = new LlmProvider(config);
    this.providers = llm.isAvailable() ? [heuristic, llm] : [heuristic];
  }

  isAvailable(): boolean {
    return true;
  }

  async proposeCandidates(request: HealRequest): Promise<LocatorCandidate[]> {
    const merged: LocatorCandidate[] = [];
    const seen = new Set<string>();
    for (const provider of this.providers) {
      let proposed: LocatorCandidate[] = [];
      try {
        proposed = await provider.proposeCandidates(request);
      } catch {
        proposed = []; // provider failure never blocks the chain
      }
      for (const c of proposed) {
        const key = `${c.engine}:${JSON.stringify(c.args)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        // Heuristic candidates are gated element-aware inside synthesize();
        // external (LLM) proposals get the argument-level intent gate here.
        const gated = provider.name === 'llm' ? gateByIntent([c], request.originalSelector)[0] : c;
        merged.push(gated);
      }
    }
    merged.sort((a, b) => b.confidence - a.confidence || (a.source === 'heuristic' ? -1 : 1));
    return merged;
  }
}

export * from './types';
export * from './heuristic';
export * from './llm';
export { CompositeProvider };
