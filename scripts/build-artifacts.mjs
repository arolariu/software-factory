#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const SHA40_PATTERN = /^[0-9a-f]{40}$/;
const RUN_URL_PATTERN =
  /^https:\/\/github\.com\/arolariu\/software-factory\/actions\/runs\/[1-9][0-9]*(?:\/attempts\/[1-9][0-9]*)?$/;
const TIMESTAMP_PATTERN = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{3})?Z$/;

function fail(name) {
  throw new Error(`Invalid ${name}`);
}

export function buildArtifacts(options = {}) {
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const rootDir = options.rootDir ? resolve(options.rootDir) : resolve(scriptDir, '..');
  const env = options.env ?? process.env;

  let revision = env['BUILD_REVISION'] ?? '';
  let builtAt = env['BUILD_TIMESTAMP'] ?? '';
  const runUrl = env['BUILD_RUN_URL'] ?? '';

  if (revision === '') {
    try {
      revision = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: rootDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      }).trim();
    } catch {
      revision = '';
    }
  }

  if (builtAt === '' && revision !== '') {
    builtAt = new Date().toISOString();
  }

  if (revision !== '' && !SHA40_PATTERN.test(revision)) {
    fail('BUILD_REVISION');
  }
  if (runUrl !== '' && !RUN_URL_PATTERN.test(runUrl)) {
    fail('BUILD_RUN_URL');
  }

  if (builtAt !== '') {
    if (!TIMESTAMP_PATTERN.test(builtAt)) {
      fail('BUILD_TIMESTAMP');
    }
    if (builtAt.length === 20) {
      builtAt = `${builtAt.slice(0, -1)}.000Z`;
    }
    const parsed = new Date(builtAt);
    if (Number.isNaN(parsed.valueOf()) || parsed.toISOString() !== builtAt) {
      fail('BUILD_TIMESTAMP');
    }
  }

  const srcMigrationsDir = join(rootDir, 'src', 'server', 'core', 'persistence', 'migrations');
  const distMigrationsDir = join(rootDir, 'dist', 'server', 'core', 'persistence', 'migrations');
  mkdirSync(distMigrationsDir, { recursive: true });
  for (const entry of readdirSync(srcMigrationsDir)) {
    if (entry.endsWith('.sql')) {
      copyFileSync(join(srcMigrationsDir, entry), join(distMigrationsDir, entry));
    }
  }

  const distAgentsDir = join(rootDir, 'dist', 'agents');
  rmSync(distAgentsDir, { recursive: true, force: true });
  cpSync(join(rootDir, 'agents'), distAgentsDir, { recursive: true });

  const metadata = {
    revision: revision !== '' ? revision : null,
    builtAt: builtAt !== '' ? builtAt : null,
    runUrl: runUrl !== '' ? runUrl : null,
  };
  writeFileSync(join(rootDir, 'dist', 'build.json'), `${JSON.stringify(metadata)}\n`, 'utf8');
  return metadata;
}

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
  try {
    buildArtifacts();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
