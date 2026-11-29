import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, createHmac } from 'node:crypto';

import {
  createRedactor,
  RedactionError,
  loadConfig,
  AuditLog,
  canonicalJson,
  guardHealPayload,
  guardTimeoutOptions,
  AssertionLockViolationError,
  SnifferError,
} from '../packages/core/dist/index.js';
import { gateByIntent, synthesize } from '../packages/playwright-core-ext/dist/index.js';
import { readEvidence } from '../packages/mcp/dist/index.js';
import { diagnose } from '../packages/mcp/dist/doctor.js';
import { createLocatorFixSuggestion } from '../packages/mcp/dist/fix-suggestion.js';

const cfg = loadConfig();

test('redaction scrubs secrets and PII before any egress', () => {
  const r = createRedactor(cfg.redaction);
  const input = [
    'Authorization: Bearer supersecrettoken123456',
    'jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefgh12345',
    '{"password": "hunter2secret", "api_key": "sk-live-abcdef123456"}',
    'user: alice@example.com card: 4111111111111111',
  ].join('\n');
  const out = r.redactText(input);
  assert.ok(!out.includes('supersecrettoken12345'), 'bearer token leaked');
  assert.ok(!out.includes('hunter2secret'), 'password leaked');
  assert.ok(!out.includes('alice@example.com'), 'email leaked');
  assert.ok(!out.includes('4111111111111111'), 'card number leaked');
  assert.ok(!out.includes('eyJhbGciOiJIUzI1NiJ9'), 'jwt leaked');
});

test('redaction verification fails closed on known secrets', () => {
  const r = createRedactor(cfg.redaction);
  assert.throws(() => r.verify('prefix leaked-value-here suffix', ['leaked-value-here']), RedactionError);
  assert.doesNotThrow(() => r.verify('clean output', ['leaked-value-here']));
});

test('config rejects unsafe thresholds (fail-closed validation)', () => {
  assert.throws(() => loadConfig({ heal: { minConfidence: 1.5 } }), SnifferError);
  assert.throws(() => loadConfig({ heal: { autoApplyConfidence: 0.5, minConfidence: 0.9 } }), SnifferError);
  assert.throws(() => loadConfig({ heal: { maxPerStep: 3 } }), SnifferError);
});

test('TESTSNIFFER_CONFIG env/file overrides load, and invalid content fails closed', () => {
  const prev = process.env.TESTSNIFFER_CONFIG;
  try {
    process.env.TESTSNIFFER_CONFIG = JSON.stringify({ heal: { maxPerTest: 5, minConfidence: 0.9 } });
    const c = loadConfig();
    assert.equal(c.heal.maxPerTest, 5);
    assert.equal(c.heal.minConfidence, 0.9);
    assert.equal(c.heal.autoApplyConfidence >= c.heal.minConfidence, true, 'defaults still validated');

    process.env.TESTSNIFFER_CONFIG = '{ not json';
    assert.throws(() => loadConfig(), SnifferError);

    delete process.env.TESTSNIFFER_CONFIG;
    assert.equal(loadConfig().heal.maxPerTest, 2, 'defaults restored');
  } finally {
    if (prev === undefined) delete process.env.TESTSNIFFER_CONFIG;
    else process.env.TESTSNIFFER_CONFIG = prev;
  }
});

test('audit chain verifies and detects tampering', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sniffer-audit-'));
  const log = new AuditLog({ dir, file: 'test.jsonl', hmacKey: 'k' });
  log.append('locator_heal', 'healed', { confidence: 0.92, target: 'button' });
  log.append('heal_rejected', 'heal-rejected-ambiguous', { failures: 1 });
  const { records } = AuditLog.verifyChain(path.join(dir, 'test.jsonl'), 'k');
  assert.equal(records, 2);

  // Tamper with record 1 payload -> chain must break.
  const file = path.join(dir, 'test.jsonl');
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  const rec = JSON.parse(lines[0]);
  rec.payload.confidence = 0.99;
  lines[0] = JSON.stringify(rec);
  fs.writeFileSync(file, lines.join('\n'));
  assert.throws(() => AuditLog.verifyChain(file, 'k'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('audit signatures use HMAC-SHA256 and legacy signatures remain verifiable', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sniffer-hmac-'));
  const key = 'audit-test-key';
  const modernPath = path.join(dir, 'modern.jsonl');
  const log = new AuditLog({ dir, file: 'modern.jsonl', hmacKey: key });
  const record = log.append('locator_heal', 'healed', { test: 'example' });
  assert.equal(record.signatureAlgorithm, 'HMAC-SHA256');
  assert.equal(record.signature, createHmac('sha256', key).update(record.hash).digest('hex'));
  assert.doesNotThrow(() => AuditLog.verifyChain(modernPath, key));

  const legacyPath = path.join(dir, 'legacy.jsonl');
  const prevHash = '0'.repeat(64);
  const base = {
    seq: 1,
    timestamp: new Date().toISOString(),
    kind: 'locator_heal',
    tenantId: 'default',
    actor: 'testsniffer',
    outcome: 'healed',
    payload: {},
    prevHash,
  };
  const hash = createHash('sha256').update(prevHash + canonicalJson(base)).digest('hex');
  const signature = createHash('sha256').update(`${key}:${hash}`).digest('hex');
  fs.writeFileSync(legacyPath, `${JSON.stringify({ ...base, hash, signature })}\n`);
  assert.doesNotThrow(() => AuditLog.verifyChain(legacyPath, key));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('MCP evidence joins run results and audit events without returning snapshots', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sniffer-evidence-'));
  const env = {
    audit: process.env.TESTSNIFFER_AUDIT_DIR,
    results: process.env.TESTSNIFFER_RESULTS_DIR,
    key: process.env.TESTSNIFFER_AUDIT_HMAC_KEY,
  };
  delete process.env.TESTSNIFFER_AUDIT_DIR;
  delete process.env.TESTSNIFFER_RESULTS_DIR;
  delete process.env.TESTSNIFFER_AUDIT_HMAC_KEY;
  try {
    const auditDir = path.join(root, '.testsniffer', 'audit');
    const resultsDir = path.join(root, '.testsniffer', 'results');
    fs.mkdirSync(auditDir, { recursive: true });
    fs.mkdirSync(resultsDir, { recursive: true });
    const log = new AuditLog({ dir: auditDir, file: 'worker.jsonl' });
    log.append('heal_rejected', 'heal-rejected-ambiguous', {
      runId: 'run-1',
      testId: 'test-1',
      test: 'Login alice@example.com',
      testFile: 'tests/login.spec.ts',
      project: 'chromium',
      retry: 0,
      action: 'click',
      originalSelector: 'getByTestId("old-submit")',
      error: 'locator timed out',
      snapshotHash: 'abc123',
      snapshot: { value: 'snapshot-must-not-leave' },
      failures: [{ engine: 'getByRole', args: ['button', { name: 'Submit' }], reason: 'ambiguous' }],
    });
    fs.writeFileSync(
      path.join(resultsDir, 'run-run-1.json'),
      JSON.stringify({
        schemaVersion: 1,
        runId: 'run-1',
        startedAt: '2026-01-01T00:00:00.000Z',
        endedAt: '2026-01-01T00:00:01.000Z',
        status: 'failed',
        durationMs: 1000,
        tests: [
          {
            id: 'test-1',
            title: 'Login alice@example.com',
            file: 'tests/login.spec.ts',
            project: 'chromium',
            status: 'failed',
            outcome: 'unexpected',
            attemptStatus: 'failed',
            expectedStatus: 'passed',
            durationMs: 1000,
            retry: 0,
          },
          {
            id: 'expected-failure',
            title: 'Expected failure',
            file: 'tests/expected.spec.ts',
            project: 'chromium',
            status: 'passed',
            outcome: 'expected',
            attemptStatus: 'failed',
            expectedStatus: 'failed',
            durationMs: 50,
            retry: 0,
          },
        ],
      })
    );

    const result = readEvidence({ projectRoot: root });
    assert.equal(result.integrity, 'verified');
    assert.equal(result.totals.tests, 2);
    assert.equal(result.totals.passed, 1);
    assert.equal(result.totals.failed, 1);
    assert.equal(result.totals.rejected, 1);
    assert.equal(result.events[0].runId, 'run-1');
    assert.equal(result.events[0].testId, 'test-1');
    assert.equal(result.runs[0].testCount, 2);
    const serialized = JSON.stringify(result);
    assert.ok(!serialized.includes('snapshot-must-not-leave'));
    assert.ok(!serialized.includes('alice@example.com'));
  } finally {
    if (env.audit === undefined) delete process.env.TESTSNIFFER_AUDIT_DIR;
    else process.env.TESTSNIFFER_AUDIT_DIR = env.audit;
    if (env.results === undefined) delete process.env.TESTSNIFFER_RESULTS_DIR;
    else process.env.TESTSNIFFER_RESULTS_DIR = env.results;
    if (env.key === undefined) delete process.env.TESTSNIFFER_AUDIT_HMAC_KEY;
    else process.env.TESTSNIFFER_AUDIT_HMAC_KEY = env.key;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('MCP hides events from an invalid audit stream and rejects paths outside the project', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sniffer-invalid-evidence-'));
  const prevAudit = process.env.TESTSNIFFER_AUDIT_DIR;
  try {
    delete process.env.TESTSNIFFER_AUDIT_DIR;
    const auditDir = path.join(root, '.testsniffer', 'audit');
    fs.mkdirSync(auditDir, { recursive: true });
    const log = new AuditLog({ dir: auditDir, file: 'worker.jsonl' });
    log.append('locator_heal', 'healed', { action: 'click' });
    const file = path.join(auditDir, 'worker.jsonl');
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    record.payload.action = 'tampered';
    fs.writeFileSync(file, `${JSON.stringify(record)}\n`);
    const result = readEvidence({ projectRoot: root });
    assert.equal(result.integrity, 'invalid');
    assert.equal(result.events.length, 0);

    process.env.TESTSNIFFER_AUDIT_DIR = '../outside';
    assert.throws(() => readEvidence({ projectRoot: root }), /inside the project root/);
  } finally {
    if (prevAudit === undefined) delete process.env.TESTSNIFFER_AUDIT_DIR;
    else process.env.TESTSNIFFER_AUDIT_DIR = prevAudit;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('doctor preflight reports actionable checks without printing configuration values', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sniffer-doctor-'));
  const previous = {
    config: process.env.TESTSNIFFER_CONFIG,
    audit: process.env.TESTSNIFFER_AUDIT_DIR,
    results: process.env.TESTSNIFFER_RESULTS_DIR,
  };
  try {
    fs.writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({
        devDependencies: {
          '@playwright/test': '^1.60.0',
          '@testsniffer/mcp': '^0.1.0',
        },
      })
    );
    fs.writeFileSync(
      path.join(root, 'playwright.config.ts'),
      `export default { reporter: [['@testsniffer/mcp/reporter']] };`
    );
    process.env.TESTSNIFFER_CONFIG = '{ invalid config never-print-this';
    delete process.env.TESTSNIFFER_AUDIT_DIR;
    delete process.env.TESTSNIFFER_RESULTS_DIR;

    const report = diagnose(root);
    const serialized = JSON.stringify(report);
    assert.equal(report.status, 'needs_attention');
    assert.ok(report.checks.some((check) => check.name === 'Run reporter' && check.status === 'pass'));
    assert.ok(report.checks.some((check) => check.name === 'TestSniffer config' && check.status === 'fail'));
    assert.ok(
      report.checks.some((check) => check.name === '@testsniffer/runner-playwright' && check.status === 'fail')
    );
    assert.ok(!serialized.includes('never-print-this'));
    assert.ok(!serialized.includes(root));
  } finally {
    if (previous.config === undefined) delete process.env.TESTSNIFFER_CONFIG;
    else process.env.TESTSNIFFER_CONFIG = previous.config;
    if (previous.audit === undefined) delete process.env.TESTSNIFFER_AUDIT_DIR;
    else process.env.TESTSNIFFER_AUDIT_DIR = previous.audit;
    if (previous.results === undefined) delete process.env.TESTSNIFFER_RESULTS_DIR;
    else process.env.TESTSNIFFER_RESULTS_DIR = previous.results;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('locator fix suggestions are review-only and only come from healed events', () => {
  const event = {
    id: 'worker.jsonl#2',
    timestamp: '2026-01-01T00:00:00.000Z',
    kind: 'locator_heal',
    outcome: 'healed',
    testFile: 'tests/login.spec.ts',
    test: 'login',
    originalSelector: 'getByTestId("old-submit")',
    acceptedLocator: '{"engine":"getByRole","args":["button",{"name":"Submit"}]}',
    failures: [],
    contentTrust: 'untrusted_test_artifact',
  };
  const suggestion = createLocatorFixSuggestion(event);
  assert.equal(suggestion?.autoApply, false);
  assert.equal(suggestion?.status, 'human_review_required');
  assert.equal(suggestion?.testFile, 'tests/login.spec.ts');
  assert.equal(createLocatorFixSuggestion({ ...event, outcome: 'heal-rejected' }), undefined);
  assert.equal(createLocatorFixSuggestion({ ...event, acceptedLocator: undefined }), undefined);
});

test('assertion-lock rejects forbidden heal payload keys', () => {
  assert.throws(() => guardHealPayload({ expect: 'toBeVisible' }), AssertionLockViolationError);
  assert.throws(() => guardHealPayload({ ignoreStatusCodes: true }), AssertionLockViolationError);
  assert.throws(() => guardTimeoutOptions({ timeout: 60_000 }, 5_000), SnifferError);
  assert.doesNotThrow(() => guardTimeoutOptions({ timeout: 1_000 }, 5_000));
});

test('intent gate penalizes candidates unrelated to the failing selector', () => {
  const gated = gateByIntent(
    [
      { engine: 'getByRole', args: ['navigation', { name: 'Main menu' }], confidence: 0.7, rationale: 'x' },
      { engine: 'getByTestId', args: ['submit-btn'], confidence: 0.7, rationale: 'x' },
    ],
    '[data-testid="submit-btn"]'
  );
  assert.ok(gated[1].confidence >= 0.7, 'matching testid must keep confidence');
  assert.ok(gated[0].confidence <= 0.4, 'unrelated navigation must be penalized below floor');
  // Selector plumbing words carry no intent and must not gate anything.
  const noIntent = gateByIntent(
    [{ engine: 'getByRole', args: ['button', { name: 'Go' }], confidence: 0.7, rationale: 'x' }],
    '[role="button"]'
  );
  assert.equal(noIntent[0].confidence, 0.7, 'meta-only selector => no penalty');
});

test('synthesize ranks semantic locators above structural ones', () => {
  const snapshot = {
    capturedAt: new Date().toISOString(),
    url: 'file:///app/index.html',
    title: 'App',
    budget: { nodeLimit: 400, byteLimit: 65536, nodes: 2, bytes: 100, truncated: false },
    elements: [
      {
        path: 'body > main > button',
        tag: 'button',
        role: 'button',
        name: 'Sign in',
        visible: true,
        enabled: true,
        editable: false,
        landmarks: ['main'],
        attributes: { id: 'signIn', type: 'submit' },
      },
      {
        path: 'body > main > button:nth-of-type(2)',
        tag: 'button',
        visible: true,
        enabled: true,
        editable: false,
        landmarks: [],
        attributes: {},
      },
    ],
  };
  const cands = synthesize(snapshot, {
    original: '[data-testid="submit-btn"]',
    action: 'click',
    errorText: "Timeout 5000ms exceeded waiting for locator('[data-testid=\"submit-btn\"]')",
  });
  assert.ok(cands.length > 0, 'candidates produced');
  assert.equal(cands[0].engine, 'getByRole', 'semantic candidate must rank first');
  assert.ok(cands.every((c) => c.confidence <= 0.8), 'pre-verification cap respected');
  const structural = cands.find((c) => String(c.args[0]).includes(':nth-of-type'));
  if (structural) assert.ok(structural.confidence < cands[0].confidence);
});
