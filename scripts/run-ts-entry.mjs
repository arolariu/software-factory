#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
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
let idx = 0;

if (rawArgs[idx] === '--dist') {
  useDist = true;
  idx += 1;
}

const entryRel = rawArgs[idx];
if (!entryRel) {
  process.stderr.write('Usage: node scripts/run-ts-entry.mjs [--dist] <entry-without-ext> [...args]\n');
  process.exit(2);
}
idx += 1;

if (rawArgs[idx] === '--dist') {
  useDist = true;
  idx += 1;
}

const forwardArgs = rawArgs.slice(idx);
const normalizedEntry = entryRel.replace(/\.(?:ts|js)$/, '');
const srcTarget = resolve(repoRoot, 'src', `${normalizedEntry}.ts`);
const distTarget = resolve(repoRoot, 'dist', `${normalizedEntry}.js`);

const runFromSrc = !useDist && existsSync(srcTarget);
const nodeArgs = runFromSrc
  ? ['--import', tsLoaderUrl, srcTarget, ...forwardArgs]
  : [distTarget, ...forwardArgs];

const result = spawnSync(process.execPath, nodeArgs, {
  stdio: 'inherit',
  env: process.env,
});

if (result.error) {
  process.stderr.write(`${result.error.message}\n`);
  process.exit(1);
}
process.exit(result.status ?? 1);
