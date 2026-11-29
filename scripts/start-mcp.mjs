#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(process.env.CLAUDE_PROJECT_DIR ?? process.cwd());
const serverPath = path.join(root, 'packages', 'mcp', 'dist', 'server.js');
const coreEntry = path.join(root, 'packages', 'core', 'dist', 'index.js');

let canStart = true;
if (!fs.existsSync(serverPath) || !fs.existsSync(coreEntry)) {
  const build = spawnSync('pnpm', ['--silent', '--filter', '@testsniffer/mcp...', 'build'], {
    cwd: root,
    encoding: 'utf8',
  });
  if (build.error || build.status !== 0) {
    if (build.stdout) process.stderr.write(build.stdout);
    if (build.stderr) process.stderr.write(build.stderr);
    if (build.error) process.stderr.write(`${build.error.message}\n`);
    process.exitCode = build.status ?? 1;
    canStart = false;
  }
}

if (canStart) {
  const server = spawn(process.execPath, [serverPath], {
    cwd: root,
    env: process.env,
    stdio: 'inherit',
  });

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => server.kill(signal));
  }

  server.on('error', (error) => {
    process.stderr.write(`[testsniffer-mcp] ${error.message}\n`);
    process.exitCode = 1;
  });
  server.on('exit', (code, signal) => {
    process.exitCode = code ?? (signal ? 1 : 0);
  });
}
