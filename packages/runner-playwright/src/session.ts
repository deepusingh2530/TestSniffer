import { createHash } from 'node:crypto';
import path from 'node:path';
import type { Locator, Page, TestInfo } from '@playwright/test';
import {
  AuditLog,
  createRedactor,
  guardHealPayload,
  loadConfig,
  sealAssertionLock,
  type AuditKind,
  type AuditRecord,
  type DomSnapshot,
  type HealRequest,
  type Redactor,
  type SnifferConfig,
} from '@testsniffer/core';
import {
  captureSnapshot,
  describeFailures,
  verifyCandidates,
  type InvariantCheck,
  type VerifyFailure,
} from '@testsniffer/playwright-core-ext';
import { CompositeProvider, type HealingProvider } from '@testsniffer/providers';
import { guardLocator } from './guard';

/** Post-verification evidence boost: uniqueness + action + invariants all held. */
const VERIFICATION_EVIDENCE_BOOST = 0.3;

interface Telemetry {
  pageErrors: string[];
  consoleErrors: string[];
  http5xx: Array<{ url: string; status: number }>;
}

export interface SessionInit {
  config?: Partial<SnifferConfig>;
}

/**
 * One heal session per test (invariants #1 / #3 / #4 / #5):
 *  - fast path untouched; healing only entered from `wrap()` on locator miss,
 *  - per-test heal budget (max 2) with one heal attempt per step,
 *  - redaction BEFORE provider egress and BEFORE audit persistence,
 *  - hash-chained audit record for every attempt (accepted or rejected).
 */
export class SnifferSession {
  readonly config: SnifferConfig;
  readonly redactor: Redactor;
  readonly audit: AuditLog;
  readonly provider: HealingProvider;
  readonly assertionSeal: ReturnType<typeof sealAssertionLock>;
  healsUsed = 0;
  readonly records: AuditRecord[] = [];

  private readonly telemetry: Telemetry = { pageErrors: [], consoleErrors: [], http5xx: [] };

  constructor(
    private readonly page: Page,
    private readonly testInfo: TestInfo,
    init: SessionInit = {}
  ) {
    this.config = loadConfig(init.config);
    this.redactor = createRedactor(this.config.redaction);
    const hmacKey = process.env[this.config.audit.hmacKeyEnv];
    this.audit = new AuditLog({
      dir: this.config.audit.dir,
      file: `w${testInfo.workerIndex}-${process.pid}.jsonl`,
      hmacKey,
      tenantId: this.config.tenantId,
      actor: `worker:${testInfo.workerIndex}`,
    });
    this.provider = new CompositeProvider(this.config.llm);
    this.assertionSeal = sealAssertionLock(this.config);

    page.on('pageerror', (err) => this.telemetry.pageErrors.push(err.message.slice(0, 300)));
    page.on('console', (msg) => {
      if (msg.type() === 'error') this.telemetry.consoleErrors.push(msg.text().slice(0, 300));
    });
    page.on('response', (res) => {
      if (res.status() >= 500) {
        this.telemetry.http5xx.push({ url: res.url().slice(0, 200), status: res.status() });
      }
    });
  }

  /** Wrap a locator so its actions gain the heal fallback (fast path first). */
  wrap(locator: Locator): Locator {
    return guardLocator(locator, this);
  }

  private recordAudit(kind: AuditKind, outcome: string, payload: Record<string, unknown>): AuditRecord {
    const safePayload = this.redactor.redactValue({ ...this.auditMetadata(), ...payload });
    guardHealPayload(safePayload);
    const rec = this.audit.append(kind, outcome, safePayload);
    this.records.push(rec);
    return rec;
  }

  private auditMetadata(): Record<string, unknown> {
    const runId = process.env.TESTSNIFFER_RUN_ID;
    return {
      ...(runId ? { runId } : {}),
      testId: this.testInfo.testId,
      testFile: path.relative(this.testInfo.config.rootDir, this.testInfo.file),
      project: this.testInfo.project.name,
      retry: this.testInfo.retry,
    };
  }

  /**
   * The exception path: snapshot -> providers -> disambiguate -> act ->
   * post-action invariants -> audit. Returns a verified locator, or null with a
   * rejection reason - the caller must then rethrow the original failure loudly
   * (never a silent green).
   */
  async heal(
    original: Locator,
    action: string,
    args: unknown[],
    error: Error
  ): Promise<{ locator: Locator | null; performed: boolean; rejection?: string; evidence: string }> {
    if (!this.config.enabled || this.healsUsed >= this.config.heal.maxPerTest) {
      const rejection = 'heal-budget-exhausted';
      const evidence = this.rejectionEvidence(rejection, [], error);
      this.recordAudit('heal_rejected', rejection, {
        test: this.testTitle(),
        action,
        healsUsed: this.healsUsed,
        maxPerTest: this.config.heal.maxPerTest,
        error: error.message.slice(0, 500),
      });
      return { locator: null, performed: false, rejection, evidence };
    }
    this.healsUsed += 1;

    // 1. Bounded, sanitized snapshot of the active document.
    const rawSnapshot = await captureSnapshot(this.page, {
      nodeBudget: this.config.snapshot.nodeBudget,
      byteBudget: this.config.snapshot.byteBudget,
    });
    // Redaction BEFORE any egress (model) and BEFORE persistence (audit).
    const snapshot: DomSnapshot = this.redactor.redactValue(rawSnapshot);
    const snapshotHash = createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');

    const request: HealRequest = {
      action,
      errorText: error.message,
      originalSelector: safeSelector(original),
      snapshot,
    };

    // 2. Candidates from providers (heuristic baseline + optional LLM).
    //    Pre-filter below the acceptance floor: candidates that could never
    //    clear minConfidence are never EXECUTED (no side effects on the page
    //    from verification attempts that cannot be accepted anyway).
    const candidates = (await this.provider.proposeCandidates(request)).filter(
      (c) => c.confidence + VERIFICATION_EVIDENCE_BOOST >= this.config.heal.minConfidence
    );

    // 3. Post-action invariants measured against a fresh telemetry baseline.
    await this.page.waitForTimeout(75).catch(() => undefined);
    const baseline = {
      pageErrors: this.telemetry.pageErrors.length,
      consoleErrors: this.telemetry.consoleErrors.length,
      http5xx: this.telemetry.http5xx.length,
    };
    const invariants: InvariantCheck[] = [
      {
        name: 'no-new-page-errors',
        run: async () => {
          const added = this.telemetry.pageErrors.slice(baseline.pageErrors);
          return { passed: added.length === 0, detail: added.join('; ') || undefined };
        },
      },
      {
        name: 'no-new-console-errors',
        run: async () => {
          const added = this.telemetry.consoleErrors.slice(baseline.consoleErrors);
          return { passed: added.length === 0, detail: added.join('; ') || undefined };
        },
      },
      {
        name: 'no-new-http-5xx',
        run: async () => {
          const added = this.telemetry.http5xx.slice(baseline.http5xx);
          return { passed: added.length === 0, detail: JSON.stringify(added) || undefined };
        },
      },
    ];

    const result = await verifyCandidates(this.page, candidates, {
      action,
      args,
      timeoutMs: this.config.heal.verificationTimeoutMs,
      deadlineMs: this.config.heal.verificationDeadlineMs,
      invariants,
    });

    const evidence = {
      test: this.testTitle(),
      action,
      originalSelector: request.originalSelector ?? '<unknown>',
      error: error.message.slice(0, 500),
      snapshotHash,
      snapshotBudget: snapshot.budget,
      snapshot,
      candidatesConsidered: candidates.length,
      failures: result.failures.map((f) => ({
        engine: f.candidate.engine,
        args: f.candidate.args,
        reason: f.reason,
      })),
    };

    // 4. Confidence gate (fail-closed: ambiguous or unverified => loud failure).
    if (
      result.best &&
      result.best.confidence + VERIFICATION_EVIDENCE_BOOST >= this.config.heal.minConfidence
    ) {
      const confidence = Math.min(result.best.confidence + VERIFICATION_EVIDENCE_BOOST, 0.95);
      this.recordAudit('locator_heal', 'healed', {
        ...evidence,
        healedTo: result.best.candidate,
        confidence,
        checks: result.best.checks,
      });
      // Verification already executed the intended action on the verified
      // locator (with invariants checked). All healable actions are void, so
      // re-running the action would double-click/toggle - the verified
      // execution IS the caller's action.
      return { locator: result.best.locator, performed: true, evidence: '' };
    }

    const rejection = result.best
      ? `heal-rejected-low-confidence (${(result.best.confidence + VERIFICATION_EVIDENCE_BOOST).toFixed(2)} < ${this.config.heal.minConfidence})`
      : candidates.length === 0
        ? 'heal-rejected-no-candidates'
        : result.failures.some((f) => f.reason.startsWith('ambiguous'))
          ? 'heal-rejected-ambiguous'
          : 'heal-rejected-verification';
    const evidenceText = this.rejectionEvidence(rejection, result.failures, error);
    this.recordAudit('heal_rejected', rejection, {
      ...evidence,
      ...(result.best ? { confidence: result.best.confidence + VERIFICATION_EVIDENCE_BOOST } : {}),
    });
    return { locator: null, performed: false, rejection, evidence: evidenceText };
  }

  private testTitle(): string {
    const p = this.testInfo.titlePath;
    return Array.isArray(p) ? p.join(' › ') : String(p);
  }

  private rejectionEvidence(rejection: string, failures: VerifyFailure[], error: Error): string {
    const detail = failures.length > 0 ? describeFailures(failures) : '  (no candidates produced)';
    return (
      `[testsniffer] heal rejected: ${rejection} (fail-closed, never guess to turn red into green)\n` +
      `Original failure: ${error.message.split('\n')[0]}\n` +
      `Candidates evaluated:\n${detail}`
    );
  }
}

function safeSelector(locator: Locator): string {
  try {
    const internal = (locator as unknown as Record<string, unknown>)._selector;
    if (typeof internal === 'string' && internal) return internal.slice(0, 300);
  } catch {
    /* internal API unavailable - degrade gracefully */
  }
  return '<unknown>';
}
