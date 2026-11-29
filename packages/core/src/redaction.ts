import { RedactionError } from './errors';
import type { SnifferConfig } from './config';

/**
 * Zero-trust "redact before persistence and before any egress" (invariant #4).
 *
 * - Deterministic rule engine (no model in the loop, no secrets leaving).
 * - `verifyRedacted` is the fail-closed gate: if any known secret value is
 *   still present in the outgoing payload, we throw instead of shipping it.
 */

export interface RedactionRule {
  name: string;
  pattern: RegExp;
  replacement: string;
}

export const DEFAULT_RULES: RedactionRule[] = [
  { name: 'jwt', pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, replacement: '«REDACTED:jwt»' },
  { name: 'bearer', pattern: /\b(bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, replacement: '«REDACTED:bearer»' },
  { name: 'aws-access-key', pattern: /\b(AKIA|ASIA)[0-9A-Z]{16}\b/g, replacement: '«REDACTED:aws-key»' },
  { name: 'aws-secret', pattern: /\baws[_-]?secret[_-]?access[_-]?key["'\s:=]+["']?[A-Za-z0-9/+=]{40}["']?/gi, replacement: '«REDACTED:aws-secret»' },
  { name: 'github-token', pattern: /\b(gh[pousr]_[A-Za-z0-9]{20,})\b/g, replacement: '«REDACTED:github-token»' },
  { name: 'private-key', pattern: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/g, replacement: '«REDACTED:private-key»' },
  { name: 'credit-card', pattern: /\b(?:4[0-9]{12}(?:[0-9]{3})?|5[1-5][0-9]{14}|3[47][0-9]{13}|6(?:011|5[0-9]{2})[0-9]{12})\b/g, replacement: '«REDACTED:card»' },
  { name: 'authorization-header', pattern: /\b(authorization["'\s:=]+)(?:bearer\s+)?[^\s"',;]{8,}/gi, replacement: '$1«REDACTED:authorization»' },
  { name: 'cookie-header', pattern: /\b(cookie|set-cookie)["'\s:=]+[^\n]{8,}/gi, replacement: '$1«REDACTED:cookie»' },
  { name: 'json-secret-keys', pattern: /\b(("?(?:password|passwd|pwd|secret|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|session[_-]?token|auth[_-]?token|client[_-]?secret)["']?\s*[:=]\s*)"[^"]{3,}")/gi, replacement: '$2"«REDACTED:secret»"' },
  { name: 'query-secret', pattern: /\b((?:token|key|secret|password|signature|sig)=)[^&\s"']{4,}/gi, replacement: '$1«REDACTED:query-secret»' },
];

export const PII_RULES: RedactionRule[] = [
  { name: 'email', pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, replacement: '«REDACTED:email»' },
  { name: 'indian-pan', pattern: /\b[A-Z]{5}[0-9]{4}[A-Z]\b/g, replacement: '«REDACTED:pan»' },
  { name: 'indian-aadhaar', pattern: /\b[2-9][0-9]{11}\b/g, replacement: '«REDACTED:id-number»' },
];

export interface Redactor {
  redactText(input: string): string;
  redactValue<T>(input: T): T;
  /** Fail-closed gate: throws `RedactionError` if any known secret survives. */
  verify(output: string, knownSecrets: Iterable<string>): void;
}

function compile(rules: RedactionRule[]): RedactionRule[] {
  // Fresh RegExp objects per instance: `lastIndex` on /g must never leak across runs.
  return rules.map((r) => ({ ...r, pattern: new RegExp(r.pattern.source, r.pattern.flags) }));
}

export function createRedactor(config: SnifferConfig['redaction']): Redactor {
  const disabled = new Set(config.disabledPatterns);
  const extra: RedactionRule[] = config.extraPatterns.map((source, i) => ({
    name: `extra-${i}`,
    pattern: new RegExp(source, 'g'),
    replacement: '«REDACTED:custom»',
  }));
  const rules = compile([...DEFAULT_RULES, ...(config.redactPii ? PII_RULES : []), ...extra]).filter(
    (r) => !disabled.has(r.name)
  );

  const redactText = (input: string): string => {
    if (!config.enabled) return input;
    let out = input;
    for (const rule of rules) {
      rule.pattern.lastIndex = 0;
      out = out.replace(rule.pattern, rule.replacement);
    }
    return out;
  };

  const redactValue = <T>(input: T): T => {
    if (!config.enabled) return input;
    if (typeof input === 'string') return redactText(input) as unknown as T;
    if (Array.isArray(input)) return input.map((v) => redactValue(v)) as unknown as T;
    if (input && typeof input === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
        out[k] = redactValue(v);
      }
      return out as T;
    }
    return input;
  };

  const verify = (output: string, knownSecrets: Iterable<string>): void => {
    if (!config.enabled || !config.failClosed) return;
    const leaks: string[] = [];
    for (const secret of knownSecrets) {
      if (secret && secret.length >= 4 && output.includes(secret)) leaks.push(secret.slice(0, 4) + '…');
    }
    if (leaks.length > 0) {
      throw new RedactionError('Fail-closed redaction verification failed: known secrets present in egress payload', {
        leaks,
      });
    }
  };

  return { redactText, redactValue, verify };
}
