#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';

const SHA40_PATTERN = /^[0-9a-f]{40}$/;
const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const RUN_URL_PATTERN =
  /^https:\/\/github\.com\/arolariu\/software-factory\/actions\/runs\/[1-9][0-9]*(?:\/attempts\/[1-9][0-9]*)?$/;
const TIMESTAMP_PATTERN = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{3})?Z$/;

function fail(name) {
  throw new Error(`Invalid ${name}`);
}

function cleanServerBuildOutputs(rootDir = resolve(import.meta.dirname, '..')) {
  for (const dir of ['server', 'shared']) {
    rmSync(join(rootDir, 'dist', dir), { recursive: true, force: true });
  }
}

// A normal install includes every grammar. Give the built server a nearer, runtime-only copy.
function stageParser(root) {
  const name = 'node_modules/@vscode/tree-sitter-wasm';
  const folder = join(root, 'dist', name);
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(join(folder, 'wasm'), { recursive: true });
  for (const file of ['LICENSE', 'package.json', 'wasm/tree-sitter.js', 'wasm/tree-sitter.wasm']) {
    copyFileSync(join(root, name, file), join(folder, file));
  }
}

export function buildArtifacts(options = {}) {
  const rootDir = options.rootDir ? resolve(options.rootDir) : resolve(import.meta.dirname, '..');
  const env = options.env ?? process.env;

  let revision = env['BUILD_REVISION'] ?? '';
  let builtAt = env['BUILD_TIMESTAMP'] ?? '';
  const runUrl = env['BUILD_RUN_URL'] ?? '';

  if (revision === '') {
    // Source archives and container build contexts may have neither Git nor a checkout.
    const git = spawnSync('git', ['rev-parse', 'HEAD'], {
      cwd: rootDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    if (git.error && git.error.code !== 'ENOENT') throw git.error;
    if (git.status === 0) revision = git.stdout.trim();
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

  const { version } = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8'));
  if (typeof version !== 'string' || !VERSION_PATTERN.test(version)) {
    fail('package.json version');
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

  for (const folder of ['schema', 'migrations']) {
    const source = join(rootDir, 'src', 'server', 'core', 'persistence', folder);
    const target = join(rootDir, 'dist', 'server', 'core', 'persistence', folder);
    const files = existsSync(source) ? readdirSync(source).filter((entry) => entry.endsWith('.sql')) : [];
    if (folder === 'schema' && files.length === 0) throw new Error('No SQL schema found in the build inputs.');
    // A new database is built from every file here, so a file deleted from src must not survive.
    rmSync(target, { recursive: true, force: true });
    mkdirSync(target, { recursive: true });
    for (const entry of files) copyFileSync(join(source, entry), join(target, entry));
  }

  const distAgentsDir = join(rootDir, 'dist', 'agents');
  rmSync(distAgentsDir, { recursive: true, force: true });
  cpSync(join(rootDir, 'agents'), distAgentsDir, { recursive: true });
  stageParser(rootDir);

  const metadata = {
    version,
    revision: revision !== '' ? revision : null,
    builtAt: builtAt !== '' ? builtAt : null,
    runUrl: runUrl !== '' ? runUrl : null,
  };
  writeFileSync(join(rootDir, 'dist', 'build.json'), `${JSON.stringify(metadata)}\n`, 'utf8');
  return metadata;
}

if (import.meta.main) {
  try {
    if (process.argv[2] === '--clean-server') cleanServerBuildOutputs();
    else buildArtifacts();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
