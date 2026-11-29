#!/usr/bin/env node
/**
 * Verifies every hash-chained audit file under .testsniffer/audit/.
 * Exit code 0 = all chains intact; 1 = any break (fail-closed for CI gates).
 */
import fs from 'node:fs';
import path from 'node:path';
import { AuditLog } from '../packages/core/dist/index.js';

const dir = process.argv[2] ?? '.testsniffer/audit';
const key = process.env.TESTSNIFFER_AUDIT_HMAC_KEY;

if (!fs.existsSync(dir)) {
  console.log(`[audit] nothing to verify at ${dir}`);
  process.exit(0);
}

let failed = false;
for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort()) {
  try {
    const { records, lastHash } = AuditLog.verifyChain(path.join(dir, file), key);
    console.log(`[audit] OK   ${file}: ${records} records, last=${lastHash.slice(0, 12)}…`);
  } catch (e) {
    failed = true;
    console.error(`[audit] FAIL ${file}: ${e.message}`);
  }
}
process.exit(failed ? 1 : 0);
