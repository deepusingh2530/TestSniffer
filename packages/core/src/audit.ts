import { createHash, createHmac } from 'node:crypto';
import fs from 'node:fs';
import { AuditIntegrityError } from './errors';
import type { AuditKind, AuditRecord } from './types';

/**
 * Immutable, hash-chained, append-only audit log (invariant #5).
 *
 * - One JSONL chain per process/worker: concurrent Playwright workers never
 *   contend on `prevHash`, and each chain is independently verifiable.
 * - Records are canonical-JSON hashed: sha256(prevHash + canonical(record)).
 * - When an HMAC key is configured every record is also signed.
 * - `verifyChain` recomputes the full chain and throws on the first break.
 */
const GENESIS = '0'.repeat(64);

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export interface AuditLogOptions {
  dir: string;
  /** Unique chain file name (e.g. `w0-12345.jsonl`). */
  file: string;
  hmacKey?: string;
  tenantId?: string;
  actor?: string;
}

export class AuditLog {
  readonly path: string;
  private readonly hmacKey?: string;
  private readonly tenantId: string;
  private readonly actor: string;
  private seq = 0;
  private prevHash = GENESIS;

  constructor(private readonly opts: AuditLogOptions) {
    this.path = `${opts.dir}/${opts.file}`;
    this.hmacKey = opts.hmacKey;
    this.tenantId = opts.tenantId ?? 'default';
    this.actor = opts.actor ?? 'testsniffer';
    // Resume an existing chain (same worker writes across many tests).
    if (fs.existsSync(this.path)) {
      const lines = fs.readFileSync(this.path, 'utf8').split('\n').filter(Boolean);
      if (lines.length > 0) {
        const last = JSON.parse(lines[lines.length - 1]) as AuditRecord;
        this.seq = last.seq;
        this.prevHash = last.hash;
      }
    }
  }

  append(
    kind: AuditKind,
    outcome: string,
    payload: Record<string, unknown>,
    opts: { redact?: (input: string) => string } = {}
  ): AuditRecord {
    const body = opts.redact ? JSON.parse(opts.redact(JSON.stringify(payload))) : payload;
    const base = {
      seq: this.seq + 1,
      timestamp: new Date().toISOString(),
      kind,
      tenantId: this.tenantId,
      actor: this.actor,
      outcome,
      payload: body,
      prevHash: this.prevHash,
      ...(this.hmacKey ? { signatureAlgorithm: 'HMAC-SHA256' as const } : {}),
    };
    const hash = createHash('sha256').update(this.prevHash + canonicalJson(base)).digest('hex');
    const record: AuditRecord = {
      ...base,
      hash,
      ...(this.hmacKey
        ? { signature: createHmac('sha256', this.hmacKey).update(hash).digest('hex') }
        : {}),
    };
    fs.mkdirSync(this.opts.dir, { recursive: true });
    fs.appendFileSync(this.path, JSON.stringify(record) + '\n', { encoding: 'utf8', mode: 0o600 });
    this.seq = record.seq;
    this.prevHash = hash;
    return record;
  }

  /** Recompute the chain of an audit file. Throws `AuditIntegrityError` on any break. */
  static verifyChain(filePath: string, hmacKey?: string): { records: number; lastHash: string } {
    if (!fs.existsSync(filePath)) {
      throw new AuditIntegrityError('Audit file missing', { filePath });
    }
    const lines = fs.readFileSync(filePath, 'utf8').split('\n').filter(Boolean);
    let prev = GENESIS;
    let count = 0;
    for (const line of lines) {
      let rec: AuditRecord;
      try {
        rec = JSON.parse(line) as AuditRecord;
      } catch {
        throw new AuditIntegrityError('Corrupt audit record', { filePath, seq: count + 1 });
      }
      if (rec.prevHash !== prev) {
        throw new AuditIntegrityError('Chain break: prevHash mismatch', { filePath, seq: rec.seq });
      }
      const { hash, signature, ...base } = rec;
      const expected = createHash('sha256').update(prev + canonicalJson(base)).digest('hex');
      if (expected !== hash) {
        throw new AuditIntegrityError('Chain break: hash mismatch (record tampered?)', {
          filePath,
          seq: rec.seq,
        });
      }
      if (hmacKey) {
        const expectedSig =
          rec.signatureAlgorithm === 'HMAC-SHA256'
            ? createHmac('sha256', hmacKey).update(hash).digest('hex')
            : rec.signatureAlgorithm === undefined
              ? createHash('sha256').update(`${hmacKey}:${hash}`).digest('hex')
              : undefined;
        if (!expectedSig || signature !== expectedSig) {
          throw new AuditIntegrityError('Signature mismatch', { filePath, seq: rec.seq });
        }
      }
      prev = hash;
      count++;
    }
    return { records: count, lastHash: prev };
  }
}
