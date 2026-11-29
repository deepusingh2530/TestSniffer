import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { FullResult, Reporter, TestCase, TestResult } from '@playwright/test/reporter';
import { DEFAULT_CONFIG, createRedactor } from '@testsniffer/core';

const redactor = createRedactor({
  ...DEFAULT_CONFIG.redaction,
  enabled: true,
  failClosed: true,
  disabledPatterns: [],
});

interface TestRunEntry {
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
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  return typeof error.code === 'string' ? error.code : undefined;
}

function assertDirectory(directory: string): void {
  const stat = fs.lstatSync(directory);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error('TestSniffer result path must contain only real directories');
  }
}

function ensureEvidenceDirectory(rootDir: string, configuredPath: string): string {
  const outputDir = path.resolve(rootDir, configuredPath);
  const relative = path.relative(rootDir, outputDir);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('TestSniffer result directory must be inside the Playwright project root');
  }

  let current = rootDir;
  for (const component of relative.split(path.sep)) {
    current = path.join(current, component);
    try {
      assertDirectory(current);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
      try {
        fs.mkdirSync(current, { mode: 0o700 });
      } catch (createError) {
        if (errorCode(createError) !== 'EEXIST') throw createError;
      }
      assertDirectory(current);
    }
  }
  fs.chmodSync(outputDir, 0o700);
  return outputDir;
}

export default class TestSnifferReporter implements Reporter {
  private rootDir = process.cwd();
  private startedAt = '';
  private runId = '';
  private readonly tests = new Map<string, TestRunEntry>();
  private readonly originalRunId = process.env.TESTSNIFFER_RUN_ID;

  onBegin(): void {
    this.rootDir = fs.realpathSync(process.cwd());
    this.startedAt = new Date().toISOString();
    this.runId = process.env.TESTSNIFFER_RUN_ID ?? `${Date.now()}-${randomUUID()}`;
    process.env.TESTSNIFFER_RUN_ID = this.runId;
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    const previous = this.tests.get(test.id);
    if (previous && previous.retry > result.retry) return;
    this.tests.set(test.id, {
      id: test.id,
      title: test.titlePath().join(' › '),
      file: path.relative(this.rootDir, test.location.file),
      project: test.parent.project()?.name ?? '',
      status:
        test.outcome() === 'expected'
          ? 'passed'
          : test.outcome() === 'flaky'
            ? 'flaky'
            : test.outcome() === 'skipped'
              ? 'skipped'
              : 'failed',
      outcome: test.outcome(),
      attemptStatus: result.status,
      expectedStatus: test.expectedStatus,
      durationMs: result.duration,
      retry: result.retry,
    });
  }

  onEnd(result: FullResult): void {
    const endedAt = new Date().toISOString();
    const started = Date.parse(this.startedAt);
    const report = redactor.redactValue({
      schemaVersion: 1,
      runId: this.runId,
      startedAt: this.startedAt,
      endedAt,
      status: result.status,
      durationMs: Number.isFinite(started) ? Math.max(0, Date.now() - started) : 0,
      tests: [...this.tests.values()],
    });
    const configuredDir = process.env.TESTSNIFFER_RESULTS_DIR ?? '.testsniffer/results';
    try {
      const outputDir = ensureEvidenceDirectory(this.rootDir, configuredDir);
      const filename = `run-${this.runId.replace(/[^A-Za-z0-9._-]/g, '_')}.json`;
      const target = path.join(outputDir, filename);
      if (fs.existsSync(target)) throw new Error(`TestSniffer report already exists: ${filename}`);
      const temporary = `${target}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, `${JSON.stringify(report)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      });
      try {
        fs.renameSync(temporary, target);
      } catch (error) {
        if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
        throw error;
      }
    } finally {
      if (this.originalRunId === undefined) delete process.env.TESTSNIFFER_RUN_ID;
      else process.env.TESTSNIFFER_RUN_ID = this.originalRunId;
    }
  }
}
