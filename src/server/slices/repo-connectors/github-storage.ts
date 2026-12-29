import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { mkdir, readdir, rename, rm, statfs, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { logEvent } from '../../core/telemetry/logger.js';
import { bareText, gitText, LocalGitFailure } from './local-git/git.js';

const config = '[core]\n\trepositoryformatversion = 0\n\tbare = true\n';
const gib = 1024 ** 3;
const owned = /^[a-f0-9]{64}\.git(?:\.init)?$/u;
const marker = 'factory-cache';
// Hashing every object of a cache near its 2 GiB limit can take minutes; a killed check fails the refresh.
const fullCheckTimeoutMs = 600_000;

function directory(path: string) {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) throw new Error('UNSAFE_CACHE');
}

function managed(dir: string) {
  const file = join(dir, marker);
  return owned.test(basename(dir)) && lstatSync(dir).isDirectory() && existsSync(file) &&
    lstatSync(file).isFile() && readFileSync(file, 'utf8') === basename(dir, '.init');
}

export function checkCache(dir: string) {
  directory(join(dir, '..'));
  if (!managed(dir)) throw new Error('UNSAFE_CACHE');
  for (const folder of ['', 'objects', 'objects/pack', 'objects/info', 'refs', 'refs/heads']) directory(join(dir, folder));
  const retained = lstatSync(join(dir, 'refs', 'factory'), { throwIfNoEntry: false });
  if (retained && !retained.isDirectory()) throw new Error('UNSAFE_CACHE');
  const head = join(dir, 'HEAD');
  if (!existsSync(head) || !lstatSync(head).isFile() || readFileSync(head, 'utf8').trimEnd() !== 'ref: refs/heads/main' ||
    !lstatSync(join(dir, 'config'), { throwIfNoEntry: false })?.isFile() || readFileSync(join(dir, 'config'), 'utf8') !== config ||
    ['.git', 'commondir', 'objects/info/alternates', 'objects/info/http-alternates', 'shallow', 'info/grafts']
      .some(file => existsSync(join(dir, file)))) throw new Error('UNSAFE_CACHE');
}

export async function openCache(root: string, dir: string, signal?: AbortSignal) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  directory(root);
  if (existsSync(dir)) {
    checkCache(dir);
    try {
      // Fetch checks incoming objects only. A cache hit must also verify the blobs already on disk.
      await bareText(dir, ['fsck', '--full', '--no-dangling', '--no-progress'],
        { timeout: fullCheckTimeoutMs, ...(signal && { signal }) });
    } catch (error) {
      signal?.throwIfAborted();
      if (!(error instanceof LocalGitFailure) || !error.exitCode) throw error;
      logEvent('warn', 'REPOSITORY_CACHE_DAMAGED', {}, error);
      await removeCache(dir);
    }
  }
  if (!existsSync(dir)) {
    const temp = `${dir}.init`;
    await removeCache(temp);
    await mkdir(temp, { mode: 0o700 });
    await writeFile(join(temp, marker), basename(dir), { flag: 'wx' });
    await gitText(temp, ['init', '--bare', '--template=', '--initial-branch=main', '.']);
    await writeFile(join(temp, 'config'), config);
    checkCache(temp);
    await rename(temp, dir);
  }
  checkCache(dir);
}

export async function pruneCache(root: string, keep: ReadonlySet<string>) {
  if (!existsSync(root)) return;
  directory(root);
  for (const name of await readdir(root)) {
    const path = join(root, name);
    if (owned.test(name) && !keep.has(path)) await removeCache(path);
  }
}

export async function removeCache(dir: string) {
  if (!existsSync(dir)) return;
  directory(join(dir, '..'));
  if (!managed(dir)) return;
  await rm(dir, { recursive: true, force: true, maxRetries: 3 });
}

async function packSize(dir: string) {
  const folder = join(dir, 'objects', 'pack');
  directory(join(dir, 'objects'));
  directory(folder);
  let bytes = 0;
  for (const file of await readdir(folder)) {
    // Git renames incoming packs during a transfer.
    const entry = lstatSync(join(folder, file), { throwIfNoEntry: false });
    if (entry && !entry.isFile()) throw new Error('UNSAFE_CACHE');
    bytes += entry?.size ?? 0;
  }
  return bytes;
}

/** Fetch keeps even small transfers packed. Evict only other, idle disposable clones. */
export async function checkSpace(root: string, dir: string, staging?: string) {
  const others = [];
  let size = await packSize(dir);
  if (staging) size += await packSize(staging);
  if (size > 2 * gib) throw new Error('CACHE_FULL');
  for (const name of await readdir(root)) {
    const path = join(root, name);
    if (dir === path || staging === path || name.endsWith('.init') || !managed(path)) continue;
    const bytes = await packSize(path);
    size += bytes;
    others.push({ path, bytes, time: (await stat(path)).mtimeMs });
  }
  others.sort((a, b) => a.time - b.time);
  for (;;) {
    const space = await statfs(root);
    if (size <= 8 * gib && space.bavail * space.bsize >= gib) return;
    const victim = others.shift();
    if (!victim) throw new Error('CACHE_FULL');
    await removeCache(victim.path);
    size -= victim.bytes;
  }
}

/** Sample incoming packs before Git can promote them and check the final size before use. */
export async function receivePack(dir: string, signal: AbortSignal, write: (signal: AbortSignal) => Promise<string>,
  staging?: string) {
  const check = () => checkSpace(dirname(dir), dir, staging);
  await check();
  const controller = new AbortController();
  const combined = AbortSignal.any([signal, controller.signal]);
  let pending: Promise<void> | undefined;
  const timer = setInterval(() => {
    pending ??= check().catch(error => controller.abort(error)).finally(() => { pending = undefined; });
  }, 250);
  try {
    await write(combined);
  } finally {
    clearInterval(timer);
    await pending;
    combined.throwIfAborted();
  }
  await check();
}
