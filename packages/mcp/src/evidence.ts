import fs from 'node:fs';
import path from 'node:path';
import { AuditLog, DEFAULT_CONFIG, createRedactor, type AuditRecord } from '@testsniffer/core';

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 50 * 1024 * 1024;
const MAX_FILES = 200;
const MAX_RECORDS = 10_000;
const MAX_EVENTS = 500;
const MAX_TESTS_PER_RUN = 10_000;
const redactor = createRedactor({
  ...DEFAULT_CONFIG.redaction,
  enabled: true,
  failClosed: true,
  disabledPatterns: [],
});

export type IntegrityStatus = 'verified' | 'invalid' | 'incomplete' | 'empty';

export interface PublicEvent {
  id: string;
  runId?: string;
  testId?: string;
  test?: string;
  testFile?: string;
  project?: string;
  retry?: number;
  timestamp: string;
  kind: string;
  outcome: string;
  action?: string;
  originalSelector?: string;
  error?: string;
  snapshotHash?: string;
  candidatesConsidered?: number;
  confidence?: number;
  acceptedLocator?: string;
  failures: Array<{ locator: string; reason: string }>;
  contentTrust: 'untrusted_test_artifact';
}

export interface PublicTest {
  id: string;
  title: string;
  file: string;
  project: string;
  status: string;
  outcome: string;
  attemptStatus: string;
  expectedStatus: string;
  durationMs: number;
  retry: number;
  contentTrust: 'untrusted_test_artifact';
}

export interface PublicRun {
  runId: string;
  startedAt: string;
  endedAt: string;
  status: string;
  durationMs: number;
  testCount: number;
  passed: number;
  failed: number;
  flaky: number;
  skipped: number;
  tests: PublicTest[];
}

export interface EvidenceResult {
  generatedAt: string;
  integrity: IntegrityStatus;
  integrityNote: string;
  auditStreams: Array<{
    file: string;
    status: 'verified' | 'invalid' | 'incomplete';
    records: number;
    signatureStatus: 'verified' | 'present-unverified' | 'unsigned' | 'invalid';
    detail?: string;
  }>;
  runs: PublicRun[];
  events: PublicEvent[];
  totals: {
    runs: number;
    tests: number;
    passed: number;
    failed: number;
    flaky: number;
    skipped: number;
    healed: number;
    rejected: number;
  };
}

interface ReadOptions {
  projectRoot?: string;
  limit?: number;
  outcome?: 'all' | 'healed' | 'rejected';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function safeText(value: unknown, maxLength = 500): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  return redactor.redactText(value).slice(0, maxLength);
}

function safeJson(value: unknown, maxLength = 300): string {
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    serialized = '[unavailable]';
  }
  return redactor.redactText(serialized).slice(0, maxLength);
}

function safeDir(root: string, configuredPath: string): string {
  const resolvedRoot = fs.realpathSync(root);
  const candidate = path.resolve(resolvedRoot, configuredPath);
  const relative = path.relative(resolvedRoot, candidate);
  if (
    !relative ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error('Evidence directory must be inside the project root');
  }
  if (!fs.existsSync(candidate)) return candidate;
  const realCandidate = fs.realpathSync(candidate);
  const realRelative = path.relative(resolvedRoot, realCandidate);
  if (realRelative === '..' || realRelative.startsWith(`..${path.sep}`) || path.isAbsolute(realRelative)) {
    throw new Error('Evidence directory resolves outside the project root');
  }
  if (!fs.statSync(realCandidate).isDirectory()) throw new Error('Evidence path is not a directory');
  return realCandidate;
}

function readFiles(directory: string, extension: string, bytesRead: { value: number }) {
  if (!fs.existsSync(directory)) return { files: [] as string[], issues: [] as string[] };
  const names = fs.readdirSync(directory).filter((name) => name.endsWith(extension)).sort();
  const issues: string[] = [];
  const files: string[] = [];
  for (const name of names.slice(0, MAX_FILES)) {
    const file = path.join(directory, name);
    const stat = fs.lstatSync(file);
    if (!stat.isFile()) {
      issues.push(`${name}: not a regular file`);
      continue;
    }
    if (stat.size > MAX_FILE_BYTES || bytesRead.value + stat.size > MAX_TOTAL_BYTES) {
      issues.push(`${name}: exceeded evidence size limit`);
      continue;
    }
    bytesRead.value += stat.size;
    files.push(file);
  }
  if (names.length > MAX_FILES) issues.push('Additional files omitted by file-count limit');
  return { files, issues };
}

function projectEvent(record: AuditRecord, file: string): PublicEvent {
  const payload = isRecord(record.payload) ? record.payload : {};
  const rawFailures = Array.isArray(payload.failures) ? payload.failures : [];
  const failures = rawFailures.slice(0, 8).map((value) => {
    const failure = isRecord(value) ? value : {};
    return {
      locator: safeJson({ engine: failure.engine, args: failure.args }, 300),
      reason: safeText(failure.reason, 300) ?? 'No reason provided',
    };
  });
  const healedTo = isRecord(payload.healedTo) ? payload.healedTo : undefined;
  const args = healedTo?.args;

  const event: PublicEvent = {
    id: `${path.basename(file)}#${record.seq}`,
    timestamp: safeText(record.timestamp, 40) ?? '',
    kind: safeText(record.kind, 40) ?? 'unknown',
    outcome: safeText(record.outcome, 120) ?? 'unknown',
    failures,
    contentTrust: 'untrusted_test_artifact',
  };

  const fields: Array<[keyof PublicEvent, unknown, number?]> = [
    ['runId', payload.runId, 120],
    ['testId', payload.testId, 160],
    ['test', payload.test, 300],
    ['testFile', payload.testFile, 300],
    ['project', payload.project, 120],
    ['action', payload.action, 80],
    ['originalSelector', payload.originalSelector, 300],
    ['error', payload.error, 500],
    ['snapshotHash', payload.snapshotHash, 80],
  ];
  for (const [key, value, maxLength] of fields) {
    const text = safeText(value, maxLength);
    if (text !== undefined) (event[key] as string | undefined) = text;
  }
  if (typeof payload.retry === 'number' && Number.isInteger(payload.retry)) event.retry = payload.retry;
  if (typeof payload.candidatesConsidered === 'number') {
    event.candidatesConsidered = payload.candidatesConsidered;
  }
  if (typeof payload.confidence === 'number' && Number.isFinite(payload.confidence)) {
    event.confidence = payload.confidence;
  }
  if (healedTo) event.acceptedLocator = safeJson({ engine: healedTo.engine, args }, 300);
  return event;
}

function validRun(value: unknown): value is Record<string, unknown> & { tests: unknown[] } {
  return (
    isRecord(value) &&
    value.schemaVersion === 1 &&
    typeof value.runId === 'string' &&
    typeof value.startedAt === 'string' &&
    typeof value.endedAt === 'string' &&
    typeof value.status === 'string' &&
    typeof value.durationMs === 'number' &&
    Array.isArray(value.tests) &&
    value.tests.length <= MAX_TESTS_PER_RUN
  );
}

function projectRun(value: Record<string, unknown> & { tests: unknown[] }): PublicRun {
  const tests: PublicTest[] = [];
  const parsedTests: PublicTest[] = [];
  for (const item of value.tests) {
    if (!isRecord(item) || typeof item.id !== 'string' || typeof item.status !== 'string') continue;
    let outcome = 'unexpected';
    if (typeof item.outcome === 'string') outcome = item.outcome;
    else if (item.status === 'skipped') outcome = 'skipped';
    else if (typeof item.expectedStatus === 'string') {
      outcome = item.status === item.expectedStatus ? 'expected' : 'unexpected';
    } else if (item.status === 'passed') outcome = 'expected';
    parsedTests.push({
      id: safeText(item.id, 160) ?? 'unknown',
      title: safeText(item.title, 300) ?? 'Untitled test',
      file: safeText(item.file, 300) ?? '',
      project: safeText(item.project, 120) ?? '',
      status:
        outcome === 'expected'
          ? 'passed'
          : outcome === 'flaky'
            ? 'flaky'
            : outcome === 'skipped'
              ? 'skipped'
              : 'failed',
      outcome: safeText(outcome, 40) ?? 'unknown',
      attemptStatus: safeText(item.attemptStatus, 40) ?? safeText(item.status, 40) ?? 'unknown',
      expectedStatus: safeText(item.expectedStatus, 40) ?? 'unknown',
      durationMs: typeof item.durationMs === 'number' ? item.durationMs : 0,
      retry: typeof item.retry === 'number' ? item.retry : 0,
      contentTrust: 'untrusted_test_artifact',
    });
  }
  const failedTests = parsedTests.filter(
    (test) => test.status === 'failed' || test.status === 'flaky'
  );
  const passed = parsedTests.filter((test) => test.status === 'passed').length;
  const flaky = parsedTests.filter((test) => test.status === 'flaky').length;
  const failed = parsedTests.filter((test) => test.status === 'failed').length;
  const skipped = parsedTests.filter((test) => test.status === 'skipped').length;
  tests.push(...failedTests.slice(0, 100));
  return {
    runId: safeText(value.runId, 120) ?? 'unknown',
    startedAt: safeText(value.startedAt, 40) ?? '',
    endedAt: safeText(value.endedAt, 40) ?? '',
    status: safeText(value.status, 40) ?? 'unknown',
    durationMs: typeof value.durationMs === 'number' ? value.durationMs : 0,
    testCount: value.tests.length,
    passed,
    failed,
    flaky,
    skipped,
    tests,
  };
}

export function readEvidence(options: ReadOptions = {}): EvidenceResult {
  const projectRoot =
    options.projectRoot ?? process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
  const root = path.resolve(projectRoot);
  const auditDir = safeDir(root, process.env.TESTSNIFFER_AUDIT_DIR ?? '.testsniffer/audit');
  const resultsDir = safeDir(root, process.env.TESTSNIFFER_RESULTS_DIR ?? '.testsniffer/results');
  const bytesRead = { value: 0 };
  const auditFiles = readFiles(auditDir, '.jsonl', bytesRead);
  const allResultFiles = readFiles(resultsDir, '.json', bytesRead);
  const resultFiles = { ...allResultFiles, files: allResultFiles.files.slice(-20) };
  const issues = [...auditFiles.issues, ...resultFiles.issues];
  const auditStreams: EvidenceResult['auditStreams'] = [];
  const events: PublicEvent[] = [];
  let totalRecords = 0;
  const hmacKey = process.env.TESTSNIFFER_AUDIT_HMAC_KEY;

  for (const file of auditFiles.files) {
    const name = path.basename(file);
    try {
      AuditLog.verifyChain(file, hmacKey);
      const text = fs.readFileSync(file, 'utf8');
      const lines = text.split('\n').filter(Boolean);
      if (totalRecords + lines.length > MAX_RECORDS) throw new Error('Record-count limit exceeded');
      const parsed = lines.map((line) => JSON.parse(line) as AuditRecord);
      totalRecords += parsed.length;
      auditStreams.push({
        file: name,
        status: 'verified',
        records: parsed.length,
        signatureStatus:
          parsed.length === 0 || !parsed.some((record) => record.signature)
            ? 'unsigned'
            : hmacKey
              ? 'verified'
              : 'present-unverified',
      });
      for (const record of parsed) events.push(projectEvent(record, file));
    } catch {
      auditStreams.push({
        file: name,
        status: 'invalid',
        records: 0,
        signatureStatus: 'invalid',
        detail: 'Audit integrity validation failed; records hidden',
      });
    }
  }

  const runs: PublicRun[] = [];
  for (const file of resultFiles.files) {
    try {
      const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!validRun(value)) throw new Error('Invalid run report');
      runs.push(projectRun(value));
    } catch {
      issues.push(`${path.basename(file)}: invalid result report`);
    }
  }

  events.sort((a, b) => b.timestamp.localeCompare(a.timestamp) || b.id.localeCompare(a.id));
  runs.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  const outcome = options.outcome ?? 'all';
  const filteredEvents =
    outcome === 'healed'
      ? events.filter((event) => event.outcome === 'healed')
      : outcome === 'rejected'
        ? events.filter((event) => event.outcome !== 'healed')
        : events;
  const limit = Math.max(1, Math.min(options.limit ?? 100, MAX_EVENTS));
  const integrity: IntegrityStatus =
    auditStreams.some((stream) => stream.status === 'invalid')
      ? 'invalid'
      : issues.length > 0
        ? 'incomplete'
        : auditStreams.length > 0
          ? 'verified'
          : 'empty';
  const integrityNote =
    auditStreams.length === 0
      ? 'No audit streams were found. Playwright run summaries are local reports, not hash-chained evidence.'
      : hmacKey
        ? 'Audit hash chains and configured keyed signatures were checked; Playwright run summaries are not hash-chained.'
        : 'Audit hash chains were checked without a signing key; Playwright run summaries are not hash-chained.';
  return {
    generatedAt: new Date().toISOString(),
    integrity,
    integrityNote,
    auditStreams: [...auditStreams, ...issues.map((detail) => ({
      file: detail.split(':')[0] ?? 'unknown',
      status: 'incomplete' as const,
      records: 0,
      signatureStatus: 'unsigned' as const,
      detail: safeText(detail, 200),
    }))],
    runs: runs.slice(0, 100),
    events: filteredEvents.slice(0, limit),
    totals: {
      runs: runs.length,
      tests: runs.reduce((total, run) => total + run.testCount, 0),
      passed: runs.reduce((total, run) => total + run.passed, 0),
      failed: runs.reduce((total, run) => total + run.failed, 0),
      flaky: runs.reduce((total, run) => total + run.flaky, 0),
      skipped: runs.reduce((total, run) => total + run.skipped, 0),
      healed: events.filter((event) => event.outcome === 'healed').length,
      rejected: events.filter((event) => event.outcome !== 'healed').length,
    },
  };
}

export function findEvent(id: string, projectRoot = process.cwd()): PublicEvent | undefined {
  return readEvidence({ projectRoot, limit: MAX_EVENTS }).events.find((event) => event.id === id);
}
