import fs from 'node:fs';
import { SnifferError } from './errors';

/**
 * Configuration with fail-closed defaults. Any invalid value either clamps to
 * the safe side or throws - we never widen a safety limit silently.
 */
export interface SnifferConfig {
  enabled: boolean;
  tenantId: string;
  heal: {
    /** Hard per-test heal budget (invariant #3). */
    maxPerTest: number;
    /** Max heals for a single step/action (invariant #3). */
    maxPerStep: number;
    /** Confidence required to accept a heal at all. */
    minConfidence: number;
    /** Confidence required to auto-apply without human review (PR patch eligibility). */
    autoApplyConfidence: number;
    /**
     * Bounds the FAST PATH only: when the author did not pass an explicit
     * timeout, the guarded action fails after this many ms so healing has room
     * to run inside the test timeout. Bounding != inflating (guardrail only
     * forbids raising timeouts, never lowering an unbounded wait).
     */
    fastPathTimeoutMs: number;
    /** Per-action timeout used during candidate verification (never inflated afterwards). */
    verificationTimeoutMs: number;
    /** Wall-clock budget for verifying all candidates of one heal attempt. */
    verificationDeadlineMs: number;
  };
  snapshot: {
    nodeBudget: number;
    byteBudget: number;
  };
  redaction: {
    enabled: boolean;
    failClosed: boolean;
    /** Extra regex sources (strings) applied to all egress/persistence. */
    extraPatterns: string[];
    /** Patterns to disable by name (enterprise opt-out, audited by caller). */
    disabledPatterns: string[];
    /** Also redact emails / long digit runs. */
    redactPii: boolean;
  };
  audit: {
    /** Directory for hash-chained JSONL files (one chain per worker - no cross-process races). */
    dir: string;
    /** Fail closed if a signature key is unavailable. */
    requiredSignature: boolean;
    hmacKeyEnv: string;
  };
  llm: {
    enabled: boolean;
    baseUrl: string;
    model: string;
    apiKeyEnv: string;
    timeoutMs: number;
    maxCandidates: number;
  };
}

export const DEFAULT_CONFIG: SnifferConfig = {
  enabled: true,
  tenantId: 'default',
  heal: {
    maxPerTest: 2,
    maxPerStep: 1,
    minConfidence: 0.85,
    autoApplyConfidence: 0.85,
    fastPathTimeoutMs: 5_000,
    verificationTimeoutMs: 2500,
    verificationDeadlineMs: 8000,
  },
  snapshot: {
    nodeBudget: 400,
    byteBudget: 64 * 1024,
  },
  redaction: {
    enabled: true,
    failClosed: true,
    extraPatterns: [],
    disabledPatterns: [],
    redactPii: true,
  },
  audit: {
    dir: '.testsniffer/audit',
    requiredSignature: false,
    hmacKeyEnv: 'TESTSNIFFER_AUDIT_HMAC_KEY',
  },
  llm: {
    enabled: true,
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    apiKeyEnv: 'TESTSNIFFER_LLM_API_KEY',
    timeoutMs: 8000,
    maxCandidates: 5,
  },
};

type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] };

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function merge<T>(base: T, patch: DeepPartial<T> | undefined): T {
  // Deep clone so validation/clamping can never mutate DEFAULT_CONFIG.
  if (!patch) return structuredClone(base);
  const out = structuredClone(base) as Record<string, unknown>;
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    const current = out[k];
    out[k] = isObject(current) && isObject(v) ? merge(current, v) : v;
  }
  return out as T;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export function validateConfig(config: SnifferConfig): SnifferConfig {  if (config.heal.maxPerTest < 0 || !Number.isInteger(config.heal.maxPerTest)) {
    throw new SnifferError('CONFIG_INVALID', 'heal.maxPerTest must be a non-negative integer');
  }
  if (config.heal.maxPerStep !== 1 && config.heal.maxPerStep !== 0) {
    // Fail-closed: allow only "no healing" or the invariant of one heal per step.
    throw new SnifferError('CONFIG_INVALID', 'heal.maxPerStep must be 0 (disabled) or 1');
  }
  if (config.heal.minConfidence > 1 || config.heal.minConfidence < 0) {
    throw new SnifferError('CONFIG_INVALID', 'heal.minConfidence must be within [0, 1]');
  }
  if (config.heal.autoApplyConfidence < config.heal.minConfidence) {
    throw new SnifferError(
      'CONFIG_INVALID',
      'heal.autoApplyConfidence must be >= heal.minConfidence (never auto-apply below the acceptance floor)'
    );
  }
  if (config.snapshot.nodeBudget < 1 || config.snapshot.byteBudget < 1024) {
    throw new SnifferError('CONFIG_INVALID', 'snapshot budgets are too small to be useful/safe');
  }
  if (!Number.isFinite(config.heal.fastPathTimeoutMs) || config.heal.fastPathTimeoutMs < 1000) {
    throw new SnifferError('CONFIG_INVALID', 'heal.fastPathTimeoutMs must be >= 1000');
  }
  if (
    !Number.isFinite(config.heal.verificationDeadlineMs) ||
    config.heal.verificationDeadlineMs < config.heal.verificationTimeoutMs
  ) {
    throw new SnifferError(
      'CONFIG_INVALID',
      'heal.verificationDeadlineMs must be >= heal.verificationTimeoutMs'
    );
  }
  config.heal.minConfidence = clamp(config.heal.minConfidence, 0, 1);
  config.heal.autoApplyConfidence = clamp(config.heal.autoApplyConfidence, 0, 1);
  if (config.audit.requiredSignature && !process.env[config.audit.hmacKeyEnv]) {
    throw new SnifferError(
      'CONFIG_INVALID',
      `Fail-closed: audit.requiredSignature=true but ${config.audit.hmacKeyEnv} is not set`
    );
  }
  return config;
}

/**
 * `TESTSNIFFER_CONFIG` resolution (fail-closed): either inline JSON or a path
 * to a JSON file. Invalid content throws instead of silently using defaults -
 * a typo in a safety threshold must never degrade into "wider limits".
 */
function envOverrides(): DeepPartial<SnifferConfig> | undefined {
  const raw = process.env.TESTSNIFFER_CONFIG;
  if (!raw || !raw.trim()) return undefined;
  try {
    return JSON.parse(raw) as DeepPartial<SnifferConfig>;
  } catch {
    try {
      return JSON.parse(fs.readFileSync(raw, 'utf8')) as DeepPartial<SnifferConfig>;
    } catch (e) {
      throw new SnifferError(
        'CONFIG_INVALID',
        `TESTSNIFFER_CONFIG is neither valid JSON nor a readable JSON file: ${(e as Error).message}`
      );
    }
  }
}

/** Deep-merge two override patches (right side wins). */
function mergePatch<T>(
  a: DeepPartial<T> | undefined,
  b: DeepPartial<T> | undefined
): DeepPartial<T> | undefined {
  if (!a) return b;
  if (!b) return a;
  const out: Record<string, unknown> = { ...a };
  for (const [k, v] of Object.entries(b)) {
    if (v === undefined) continue;
    const cur = out[k];
    out[k] = isObject(cur) && isObject(v) ? mergePatch(cur, v) : v;
  }
  return out as DeepPartial<T>;
}

/**
 * Load configuration: DEFAULT_CONFIG <- TESTSNIFFER_CONFIG (env/file) <- overrides.
 * Everything passes through `validateConfig` (fail-closed).
 *
 * If a patch raises `minConfidence` but leaves `autoApplyConfidence` unset, the
 * auto-apply floor tracks it upward (never downward) — you can't accidentally
 * keep an auto-apply threshold below the acceptance floor.
 */
export function loadConfig(overrides?: DeepPartial<SnifferConfig>): SnifferConfig {
  const rawPatch = mergePatch(envOverrides(), overrides);
  let patch = rawPatch ? (structuredClone(rawPatch) as DeepPartial<SnifferConfig>) : undefined;
  const healPatch = patch?.heal;
  if (
    healPatch &&
    typeof healPatch.minConfidence === 'number' &&
    healPatch.autoApplyConfidence === undefined
  ) {
    healPatch.autoApplyConfidence = Math.max(DEFAULT_CONFIG.heal.autoApplyConfidence, healPatch.minConfidence);
  }
  return validateConfig(merge(DEFAULT_CONFIG, patch));
}
