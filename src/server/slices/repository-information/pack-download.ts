import { createHash, hash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, opendir, rename, rmdir, statfs, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { maxPackStorageBytes } from '../../../shared/slices/repository-information/limits.js';
import type { PackFile } from './types.js';

const reserve = 64 * 1024 ** 2;
const batch = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const staging = '.stage-';

function requireValid(valid: boolean): asserts valid {
  if (!valid) throw new Error('INVALID_PACK');
}

/** Match the entire pinned path, not merely the hostname. Language hosts never redirect. */
export function checkPin(file: PackFile) {
  const { name, source, revision, url, bytes, license, sha256 } = file;
  requireValid(Number.isSafeInteger(bytes) && bytes > 0 && /^[a-f0-9]{64}$/u.test(sha256));
  if (source === '@vscode/tree-sitter-wasm') {
    requireValid(license === 'MIT' && /^\d+\.\d+\.\d+$/u.test(revision) && bytes <= 8 * 1024 * 1024 &&
      /^tree-sitter-[a-z][a-z0-9-]{0,31}\.wasm$/u.test(name) &&
      url === `https://cdn.jsdelivr.net/npm/${source}@${revision}/wasm/${name}`);
  } else {
    requireValid(source === 'arolariu/software-factory' && license === 'UNLICENSED' && bytes <= 16_384 &&
      /^[a-z][a-z0-9-]{0,31}\.json$/u.test(name) && /^[a-f0-9]{40}$/u.test(revision) &&
      url === `https://raw.githubusercontent.com/${source}/${revision}/catalog/languages/${name}`);
  }
}

async function directory(path: string) {
  requireValid((await lstat(path)).isDirectory());
}

async function entries(path: string) {
  await directory(path);
  const names: string[] = [];
  for await (const entry of await opendir(path)) {
    requireValid(names.length < 129);
    names.push(entry.name);
  }
  return names;
}

async function regular(path: string) {
  const info = await lstat(path, { bigint: true });
  requireValid(info.isFile() && info.nlink === 1n);
  return info;
}

/** Hand out the bytes we verified, not a path which could subsequently change. */
export async function verified(path: string, file: PackFile, signal?: AbortSignal) {
  signal?.throwIfAborted();
  await directory(dirname(path));
  const before = await regular(path);
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await handle.stat({ bigint: true });
    requireValid(info.isFile() && info.nlink === 1n && info.ino === before.ino &&
      info.dev === before.dev && info.size === BigInt(file.bytes));
    const bytes = Buffer.alloc(file.bytes);
    for (let offset = 0; offset < bytes.length;) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset);
      requireValid(bytesRead > 0);
      offset += bytesRead;
    }
    const after = await regular(path);
    requireValid(after.ino === info.ino && after.dev === info.dev && after.size === info.size &&
      hash('sha256', bytes) === file.sha256);
    return bytes;
  } finally { await handle.close(); }
}

async function discard(stage: string) {
  for (const name of await entries(stage)) {
    requireValid(/^[a-f0-9]{64}$/u.test(name));
    const path = join(stage, name);
    await regular(path);
    await unlink(path);
  }
  await rmdir(stage);
}

export async function prepareStorage(root: string) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  for (const name of await entries(root)) {
    if (name.startsWith(staging) && batch.test(name.slice(staging.length))) await discard(join(root, name));
  }
}

export async function inventory(root: string, pins: ReadonlyMap<string, PackFile>) {
  const paths = new Map<string, string>();
  let bytes = 0;
  for (const name of await entries(root)) {
    if (name.startsWith(staging) && batch.test(name.slice(staging.length))) continue;
    requireValid(batch.test(name));
    const dir = join(root, name);
    for (const key of await entries(dir)) {
      requireValid(pins.has(key) && !paths.has(key));
      const path = join(dir, key);
      bytes += Number((await regular(path)).size);
      paths.set(key, path);
    }
  }
  if (bytes > maxPackStorageBytes) throw new Error('PACK_FULL');
  return { paths, bytes };
}

function checkResponse(response: Response, file: PackFile) {
  const length = response.headers.get('content-length');
  const encoding = response.headers.get('content-encoding');
  if (response.status !== 200 || response.redirected || (response.url && response.url !== file.url) ||
    (length !== null && length !== String(file.bytes)) || (encoding && encoding !== 'identity') || !response.body) {
    void response.body?.cancel().catch(() => {});
    throw new Error('INVALID_PACK');
  }
  return response.body.getReader();
}

async function download(file: PackFile, path: string, fetcher: typeof fetch, signal: AbortSignal) {
  const response = await fetcher(file.url, {
    signal, credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
    headers: { 'accept-encoding': 'identity' },
  });
  const reader = checkResponse(response, file);
  const stop = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', stop, { once: true });
  try {
    signal.throwIfAborted();
    await directory(dirname(path));
    const output = await open(path, 'wx', 0o600);
    try {
      let received = 0;
      const digest = createHash('sha256');
      for (;;) {
        signal.throwIfAborted();
        const { done, value } = await reader.read();
        signal.throwIfAborted();
        if (done) break;
        received += value.byteLength;
        requireValid(received <= file.bytes);
        digest.update(value);
        await output.writeFile(value);
      }
      requireValid(received === file.bytes && digest.digest('hex') === file.sha256);
    } finally { await output.close(); }
  } finally {
    signal.removeEventListener('abort', stop);
    stop();
  }
}

async function space(root: string, occupied: number, extra: number) {
  const available = await statfs(root);
  if (occupied + extra > maxPackStorageBytes || available.bavail * available.bsize < extra + reserve) throw new Error('PACK_FULL');
}

async function exact(folder: string, expected: string[]) {
  const actual = await entries(folder);
  requireValid(actual.length === expected.length && expected.every(name => actual.includes(name)));
}

/** Only a complete verified batch becomes visible, via a single same-volume rename. */
export async function publishBatch(root: string, input: { fetcher: typeof fetch } | { source: string },
  files: readonly PackFile[], current: Awaited<ReturnType<typeof inventory>>, signal: AbortSignal) {
  const missing = files.filter(file => !current.paths.has(file.sha256));
  if ('source' in input) {
    await exact(input.source, files.map(file => file.name));
    for (const file of files) {
      if (current.paths.has(file.sha256)) await verified(join(input.source, file.name), file, signal);
    }
  }
  if (!missing.length) return;
  const extra = missing.reduce((sum, file) => sum + file.bytes, 0);
  await space(root, current.bytes, extra);
  const id = randomUUID(), stage = join(root, staging + id);
  await directory(root);
  await mkdir(stage, { mode: 0o700 });
  try {
    for (const file of missing) {
      signal.throwIfAborted();
      const path = join(stage, file.sha256);
      if ('fetcher' in input) await download(file, path, input.fetcher, signal);
      else {
        const data = await verified(join(input.source, file.name), file, signal);
        await directory(stage);
        await writeFile(path, data, { flag: 'wx', mode: 0o600, signal });
      }
    }
    await exact(stage, missing.map(file => file.sha256));
    for (const file of files) {
      await verified(current.paths.get(file.sha256) ?? join(stage, file.sha256), file, signal);
    }
    await space(root, current.bytes + extra, 0);
    await directory(root);
    signal.throwIfAborted();
    await rename(stage, join(root, id));
  } catch (error) {
    await discard(stage);
    throw error;
  }
}
