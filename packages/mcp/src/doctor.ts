#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '@testsniffer/core';
import { readEvidence } from './evidence';

type CheckStatus = 'pass' | 'warn' | 'fail' | 'info';

interface DoctorCheck {
  status: CheckStatus;
  name: string;
  message: string;
}

interface DoctorReport {
  status: 'ready' | 'needs_attention';
  checks: DoctorCheck[];
  evidence?: {
    integrity: string;
    runs: number;
    failed: number;
    flaky: number;
    healed: number;
    rejected: number;
  };
}

const configNames = [
  'playwright.config.ts',
  'playwright.config.mts',
  'playwright.config.cts',
  'playwright.config.js',
  'playwright.config.mjs',
  'playwright.config.cjs',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function add(
  checks: DoctorCheck[],
  status: CheckStatus,
  name: string,
  message: string
): void {
  checks.push({ status, name, message });
}

export function diagnose(projectRoot = process.cwd()): DoctorReport {
  const root = path.resolve(projectRoot);
  const checks: DoctorCheck[] = [];

  const majorNodeVersion = Number.parseInt(process.versions.node.split('.')[0] ?? '0', 10);
  add(
    checks,
    majorNodeVersion >= 20 ? 'pass' : 'fail',
    'Node.js',
    majorNodeVersion >= 20
      ? 'Supported Node.js version detected.'
      : 'Node.js 20 or newer is required.'
  );

  let manifest: Record<string, unknown> | undefined;
  const manifestPath = path.join(root, 'package.json');
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (!isRecord(parsed)) throw new Error('Invalid package manifest');
    manifest = parsed;
  } catch {
    add(checks, 'fail', 'Project manifest', 'Could not read a valid package.json in this directory.');
  }

  if (manifest) {
    const dependencies = [
      manifest.dependencies,
      manifest.devDependencies,
      manifest.peerDependencies,
    ].filter(isRecord);
    for (const [name, required] of [
      ['@playwright/test', true],
      ['@testsniffer/runner-playwright', true],
      ['@testsniffer/mcp', false],
    ] as const) {
      const declared = dependencies.some((group) => typeof group[name] === 'string');
      add(
        checks,
        declared ? 'pass' : required ? 'fail' : 'info',
        name,
        declared
          ? 'Declared in package.json.'
          : required
            ? `Not declared in package.json; install it with your package manager.`
            : 'Optional package is not installed.'
      );
    }
  }

  const configPath = configNames
    .map((name) => path.join(root, name))
    .find((candidate) => {
      try {
        return fs.statSync(candidate).isFile();
      } catch {
        return false;
      }
    });

  if (!configPath) {
    add(
      checks,
      'warn',
      'Playwright config',
      'No playwright.config file found at the project root.'
    );
  } else {
    add(checks, 'pass', 'Playwright config', `${path.basename(configPath)} found.`);
    try {
      const configSource = fs.readFileSync(configPath, 'utf8');
      if (configSource.includes('@testsniffer/mcp/reporter')) {
        add(checks, 'pass', 'Run reporter', 'TestSniffer run reporter is configured.');
      } else {
        add(
          checks,
          'info',
          'Run reporter',
          'Optional: add @testsniffer/mcp/reporter to persist run summaries for trend and failure analysis.'
        );
      }
    } catch {
      add(checks, 'warn', 'Run reporter', 'Could not read the Playwright config file.');
    }
  }

  try {
    loadConfig();
    add(checks, 'pass', 'TestSniffer config', 'Configuration is valid.');
  } catch {
    add(
      checks,
      'fail',
      'TestSniffer config',
      'Configuration could not be loaded; check TESTSNIFFER_CONFIG without sharing its contents.'
    );
  }

  try {
    const evidence = readEvidence({ projectRoot: root, limit: 1 });
    const evidenceSummary = {
      integrity: evidence.integrity,
      runs: evidence.totals.runs,
      failed: evidence.totals.failed,
      flaky: evidence.totals.flaky,
      healed: evidence.totals.healed,
      rejected: evidence.totals.rejected,
    };
    if (evidence.integrity === 'invalid') {
      add(checks, 'fail', 'Audit evidence', 'An audit stream failed integrity validation.');
    } else if (evidence.integrity === 'incomplete') {
      add(checks, 'warn', 'Evidence files', 'Some evidence files could not be fully validated.');
    } else if (evidence.integrity === 'empty' && evidence.totals.runs === 0) {
      add(checks, 'info', 'Evidence', 'No run evidence yet; run your Playwright suite to populate it.');
    } else {
      add(
        checks,
        'pass',
        'Evidence',
        `Integrity: ${evidence.integrity}; ${evidence.totals.runs} run summaries found.`
      );
    }

    return {
      status: checks.some((check) => check.status === 'fail') ? 'needs_attention' : 'ready',
      checks,
      evidence: evidenceSummary,
    };
  } catch {
    add(
      checks,
      'fail',
      'Evidence paths',
      'Evidence could not be read safely; keep audit and results directories inside the project.'
    );
    return {
      status: 'needs_attention',
      checks,
    };
  }
}

function githubEscape(value: string): string {
  return value.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
}

function main(args: string[]): void {
  if (args.includes('--help')) {
    process.stdout.write(
      'Usage: testsniffer-doctor [--json | --github-actions] [--help]\n' +
        'Run local TestSniffer and Playwright preflight checks.\n'
    );
    return;
  }

  const json = args.includes('--json');
  const githubActions = args.includes('--github-actions');
  if (
    args.some((arg) => arg !== '--json' && arg !== '--github-actions') ||
    (json && githubActions)
  ) {
    process.stderr.write('Invalid options. Use --help for usage.\n');
    process.exitCode = 2;
    return;
  }

  const report = diagnose();

  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`TestSniffer doctor: ${report.status}\n`);
    for (const check of report.checks) {
      process.stdout.write(`${check.status.toUpperCase()} ${check.name}: ${check.message}\n`);
    }
    if (report.evidence) {
      const { failed, flaky, healed, rejected } = report.evidence;
      process.stdout.write(
        `Evidence totals: ${failed} failed, ${flaky} flaky, ${healed} healed, ${rejected} rejected.\n`
      );
    }
  }

  if (githubActions) {
    for (const check of report.checks) {
      if (check.status === 'fail') {
        process.stdout.write(`::error::${githubEscape(`${check.name}: ${check.message}`)}\n`);
      } else if (check.status === 'warn') {
        process.stdout.write(`::warning::${githubEscape(`${check.name}: ${check.message}`)}\n`);
      }
    }
  }

  if (report.status !== 'ready') process.exitCode = 1;
}

if (require.main === module) {
  main(process.argv.slice(2));
}
