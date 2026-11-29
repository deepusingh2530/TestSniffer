import type { HealRequest, LocatorCandidate, SnifferConfig } from '@testsniffer/core';
import type { HealingProvider } from './types';

/**
 * LLM healing provider (OpenAI-compatible `/chat/completions`).
 *
 * Fail-closed posture:
 *  - Only runs when an API key is configured; otherwise `isAvailable()===false`
 *    and the composite provider silently uses heuristics.
 *  - Model output is UNTRUSTED: strictly schema-validated, engine whitelist,
 *    confidence clamped to <= 0.8 (pre-verification cap), then still forced
 *    through disambiguation + action + invariant verification.
 *  - Any timeout/network/parse error returns zero candidates - an LLM outage
 *    can never break or weaken the fast path.
 *  - Only the sanitized snapshot leaves the machine (redaction happens upstream).
 */

const ENGINES = new Set([
  'getByRole',
  'getByLabel',
  'getByTestId',
  'getByPlaceholder',
  'getByText',
  'getByTitle',
  'locator',
]);

const SYSTEM_PROMPT = `You propose Playwright locator candidates to re-find ONE element that a failing test tried to interact with.
Rules:
- Propose locators ONLY for locating the target control. You may NOT modify assertions, expected values, timeouts, or suggest ignoring errors/network failures.
- Prefer resilient semantic locators: getByRole, getByLabel, getByTestId, getByPlaceholder, getByText over CSS/XPath.
- Each candidate: {"engine": string, "args": [...], "confidence": number 0..1, "rationale": string}.
- confidence must be a calibrated probability the locator uniquely identifies the intended control.
- Output ONLY a JSON array. No prose, no markdown.`;

export class LlmProvider implements HealingProvider {
  readonly name = 'llm';
  private readonly cfg: SnifferConfig['llm'];

  constructor(cfg: SnifferConfig['llm']) {
    this.cfg = cfg;
  }

  isAvailable(): boolean {
    return this.cfg.enabled && Boolean(process.env[this.cfg.apiKeyEnv]);
  }

  async proposeCandidates(request: HealRequest): Promise<LocatorCandidate[]> {
    if (!this.isAvailable()) return [];

    const apiKey = process.env[this.cfg.apiKeyEnv]!;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.cfg.timeoutMs);

    try {
      const res = await fetch(`${this.cfg.baseUrl.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: this.cfg.model,
          temperature: 0,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            {
              role: 'user',
              content: JSON.stringify({
                failedLocator: request.originalSelector ?? null,
                failedWith: request.errorText.slice(0, 500),
                attemptedAction: request.action,
                pageUrl: request.snapshot.url,
                snapshot: request.snapshot,
                instruction: `Return a JSON object {"candidates": [...]} with at most ${this.cfg.maxCandidates} candidates for the control that was intended.`,
              }),
            },
          ],
        }),
      });
      if (!res.ok) {
        // Never let a provider outage surface as a test failure or a green wash.
        console.warn(`[testsniffer] LLM provider HTTP ${res.status}; falling back to heuristics`);
        return [];
      }
      const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
      const content = data.choices?.[0]?.message?.content ?? '';
      return this.parseCandidates(content);
    } catch (e) {
      console.warn(`[testsniffer] LLM provider error (${(e as Error).message}); falling back to heuristics`);
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  /** Strict, defensive parsing: bad model output yields zero candidates. */
  private parseCandidates(content: string): LocatorCandidate[] {
    let parsed: unknown;
    try {
      const trimmed = content.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
      parsed = JSON.parse(trimmed);
    } catch {
      return [];
    }
    const raw = Array.isArray(parsed)
      ? parsed
      : (parsed as { candidates?: unknown }).candidates;
    if (!Array.isArray(raw)) return [];

    const out: LocatorCandidate[] = [];
    const seen = new Set<string>();
    for (const item of raw.slice(0, this.cfg.maxCandidates)) {
      if (!item || typeof item !== 'object') continue;
      const c = item as Record<string, unknown>;
      const engine = c.engine;
      const args = c.args;
      if (typeof engine !== 'string' || !ENGINES.has(engine)) continue;
      if (!Array.isArray(args) || args.length === 0) continue;
      const first = args[0];
      if (typeof first !== 'string' && typeof first !== 'object') continue;
      // Only plain JSON values may cross the boundary.
      let serialized: string;
      try {
        serialized = JSON.stringify(args);
      } catch {
        continue;
      }
      if (serialized.length > 2000) continue;
      const key = `${engine}:${serialized}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const confidence =
        typeof c.confidence === 'number' && Number.isFinite(c.confidence)
          ? Math.min(Math.max(c.confidence, 0), 0.8) // pre-verification cap
          : 0.5;
      out.push({
        engine: engine as LocatorCandidate['engine'],
        args: args as Array<string | Record<string, unknown>>,
        confidence,
        source: 'llm',
        rationale: typeof c.rationale === 'string' ? c.rationale.slice(0, 300) : 'llm proposal',
      });
    }
    return out;
  }
}
