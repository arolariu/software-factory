#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

export function stripTsgoNoErrorTruncation(argv) {
  const entry = argv[1];
  if (typeof entry === 'string' && entry.replaceAll('\\', '/').endsWith('@typescript/native/bin/tsc')) {
    let idx = argv.indexOf('--noErrorTruncation');
    while (idx !== -1) {
      argv.splice(idx, 1);
      idx = argv.indexOf('--noErrorTruncation');
    }
  }
  return argv;
}

stripTsgoNoErrorTruncation(process.argv);

const selfPath = fileURLToPath(import.meta.url);
const isMain =
  process.argv[1] !== undefined &&
  (() => {
    try {
      return realpathSync(resolve(process.argv[1])) === realpathSync(selfPath);
    } catch {
      return false;
    }
  })();

if (isMain) {
  const repoRoot = resolve(dirname(selfPath), '..');
  const svelteCheckBin = resolve(repoRoot, 'node_modules', 'svelte-check', 'bin', 'svelte-check');
  const importFlag = `--import ${pathToFileURL(selfPath).href}`;
  const existingOpts = process.env['NODE_OPTIONS']?.trim();
  const nodeOptions = existingOpts ? `${existingOpts} ${importFlag}` : importFlag;

  const result = spawnSync(process.execPath, [svelteCheckBin, ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: { ...process.env, NODE_OPTIONS: nodeOptions },
  });

  if (result.error) {
    process.stderr.write(`${result.error.message}\n`);
    process.exit(1);
  }
  process.exit(result.status ?? 1);
}
