import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createRedactor,
  RedactionError,
  loadConfig,
  AuditLog,
  guardHealPayload,
  guardTimeoutOptions,
  AssertionLockViolationError,
  SnifferError,
} from '../packages/core/dist/index.js';
import { gateByIntent, synthesize } from '../packages/playwright-core-ext/dist/index.js';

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
