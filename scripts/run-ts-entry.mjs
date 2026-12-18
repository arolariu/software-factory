#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = process.env['FACTORY_REPO_ROOT']
  ? resolve(process.env['FACTORY_REPO_ROOT'])
  : resolve(scriptDir, '..');
const tsLoaderUrl = pathToFileURL(resolve(scriptDir, 'ts-loader.mjs')).href;

const rawArgs = process.argv.slice(2);
let useDist = process.env['FACTORY_USE_DIST'] === '1';

const dashDashIdx = rawArgs.indexOf('--');
const headArgs = dashDashIdx === -1 ? rawArgs : rawArgs.slice(0, dashDashIdx);
const tailArgs = dashDashIdx === -1 ? [] : rawArgs.slice(dashDashIdx);
const filteredHead = [];
for (const token of headArgs) {
  if (token === '--dist') {
    useDist = true;
  } else {
    filteredHead.push(token);
  }
}

const entryRel = filteredHead[0];
if (!entryRel) {
  process.stderr.write('Usage: node scripts/run-ts-entry.mjs [--dist] <entry-without-ext> [...args]\n');
  process.exit(2);
}

const forwardArgs = [...filteredHead.slice(1), ...tailArgs];
const normalizedEntry = entryRel.replace(/\.(?:ts|js)$/, '');
const srcTarget = resolve(repoRoot, 'src', `${normalizedEntry}.ts`);
const distTarget = resolve(repoRoot, 'dist', `${normalizedEntry}.js`);

const runFromSrc = !useDist && existsSync(srcTarget);
const nodeArgs = runFromSrc
  ? ['--import', tsLoaderUrl, srcTarget, ...forwardArgs]
  : [distTarget, ...forwardArgs];

const child = spawn(process.execPath, nodeArgs, {
  stdio: 'inherit',
  env: process.env,
});

// Ctrl+C reaches the child through the same terminal. Stay alive for its cleanup.
process.on('SIGINT', () => {});
process.on('SIGTERM', () => {
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
});

child.on('error', (err) => {
  process.stderr.write(`${err.message}\n`);
  process.exit(1);
});
child.on('close', (code) => {
  process.exit(code ?? 1);
});
