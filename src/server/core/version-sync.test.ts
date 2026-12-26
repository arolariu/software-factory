import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { VERSION_PATTERN } from '../../shared/core/constants.js';
import { bash } from './bash.test-helper.js';

const root = resolve(import.meta.dirname, '../../..');
const script = join(root, 'scripts/set-version.sh');
const crates = ['app', 'protocol', 'supervisor', 'vault-key'] as const;
const crateNames = crates.map((crate) => `factory-desktop-${crate}`);

/** Every file that names the product's version, with the number of lines `set-version.sh` changes in it. */
const versioned: ReadonlyArray<{ file: string; lines: number }> = [
  { file: 'package.json', lines: 1 },
  { file: 'package-lock.json', lines: 2 },
  { file: 'src-tauri/app/tauri.conf.json', lines: 1 },
  ...crates.map((crate) => ({ file: `src-tauri/${crate}/Cargo.toml`, lines: 1 })),
  { file: 'src-tauri/Cargo.lock', lines: crates.length },
];

const lines = (text: string) => text.replaceAll('\r\n', '\n').split('\n');
const read = (base: string, file: string) => readFileSync(join(base, file), 'utf8');
const hash = (base: string, file: string) => createHash('sha256').update(readFileSync(join(base, file))).digest('hex');

/** The versions a file declares, in file order. */
function versionsIn(base: string, file: string): string[] {
  const text = read(base, file);
  if (file === 'package.json' || file === 'src-tauri/app/tauri.conf.json') {
    return [(JSON.parse(text) as { version: string }).version];
  }
  if (file === 'package-lock.json') {
    const lock = JSON.parse(text) as { version: string; packages: { '': { version: string } } };
    return [lock.version, lock.packages[''].version];
  }
  if (file === 'src-tauri/Cargo.lock') {
    return [...text.matchAll(/^name = "(factory-desktop-[a-z-]+)"\r?\nversion = "([^"]+)"/gm)]
      .filter(([, name]) => crateNames.includes(name!))
      .map(([, , version]) => version!);
  }
  return [/^version = "([^"]+)"/m.exec(text)![1]!];
}

let temp: string | undefined;

afterEach(() => {
  if (temp) rmSync(temp, { recursive: true, force: true });
  temp = undefined;
});

function copyOfVersionedFiles(): string {
  temp = mkdtempSync(join(tmpdir(), 'factory-version-'));
  for (const { file } of versioned) {
    mkdirSync(dirname(join(temp, file)), { recursive: true });
    copyFileSync(join(root, file), join(temp, file));
  }
  return temp;
}

const run = (...args: string[]) => spawnSync(bash, [script, ...args], { encoding: 'utf8' });

it('keeps one version in every file that names it', () => {
  const found = versioned.flatMap(({ file }) => versionsIn(root, file));
  expect(found).toHaveLength(versioned.reduce((sum, { lines: count }) => sum + count, 0));
  expect(new Set(found).size).toBe(1);
  expect(found[0]).toMatch(VERSION_PATTERN);
});

it('sets every version at once and refuses a bad one', () => {
  const base = copyOfVersionedFiles();
  const before = new Map(versioned.map(({ file }) => [file, lines(read(base, file))]));
  // A version that the checkout can't have yet, so that every file changes, also at a release.
  const current = versionsIn(root, 'package.json')[0]!;
  const next = `${Number(current.split('.')[0]) + 1}.0.0`;

  const done = run(next, base);
  expect(done.status, done.stderr).toBe(0);
  for (const { file, lines: expected } of versioned) {
    expect(versionsIn(base, file).every((version) => version === next), file).toBe(true);
    const after = lines(read(base, file));
    const old = before.get(file)!;
    expect(after.length, file).toBe(old.length);
    expect(after.filter((line, index) => line !== old[index]).length, file).toBe(expected);
  }

  const kept = new Map(versioned.map(({ file }) => [file, hash(base, file)]));
  for (const bad of ['v0.5.0', '0.5', '0.5.0-rc1', '01.5.0', '']) {
    const refused = run(bad, base);
    expect(refused.status, bad).toBe(1);
    expect(refused.stderr, bad).toMatch(/version/i);
    for (const { file } of versioned) expect(hash(base, file), `${bad} ${file}`).toBe(kept.get(file));
  }
});
