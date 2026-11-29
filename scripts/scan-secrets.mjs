#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(process.argv[2] ?? '.');
const ignoredDirs = new Set([
  '.git',
  'node_modules',
  'dist',
  'test-results',
  'playwright-report',
  '.testsniffer',
]);
const ignoredFiles = new Set(['pnpm-lock.yaml', 'scan-secrets.mjs']);
const patterns = [
  [/-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/, 'private key'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'AWS access key'],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/, 'GitHub token'],
  [/\bsk-(?:live-|proj-)?[A-Za-z0-9_-]{20,}\b/, 'API key'],
  [/(?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret)\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{16,}/i, 'credential assignment'],
];

const findings = [];
function scanDir(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!ignoredDirs.has(entry.name)) scanDir(full);
      continue;
    }
    if (!entry.isFile() || ignoredFiles.has(entry.name)) continue;
    let text;
    try {
      text = fs.readFileSync(full, 'utf8');
    } catch {
      continue;
    }
    for (const [pattern, label] of patterns) {
      if (pattern.test(text)) {
        findings.push(`${path.relative(root, full)}: ${label}`);
        break;
      }
    }
  }
}

scanDir(root);
if (findings.length) {
  console.error('[secret scan] FAIL');
  for (const finding of findings) console.error(`- ${finding}`);
  process.exit(1);
}
console.log('[secret scan] OK: no common credentials or private keys found');
