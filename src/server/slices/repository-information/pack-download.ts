import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, opendir, rename, rmdir, statfs, unlink, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { maxLanguageBytes, maxPackStorageBytes } from '../../../shared/slices/repository-information/limits.js';
import type { PackFile } from './types.js';

const reserve = 64 * 1024 ** 2;
const batch = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const staging = '.stage-';

function requireValid(valid: boolean): asserts valid {
  if (!valid) throw new Error('INVALID_PACK');
}

function checkModel({ source, name, license, revision, url, bytes }: PackFile) {
  requireValid(/^[a-z0-9-]+\/[a-z0-9-]+$/u.test(source) && /^[a-f0-9]{40}$/u.test(revision) &&
    ['MIT', 'Apache-2.0'].includes(license) && bytes <= 600 * 1024 ** 2 &&
    /^(?:config\.json|tokenizer(?:_config)?\.json|special_tokens_map\.json|onnx\/model(?:_quint8_avx2)?\.onnx)$/u.test(name) &&
    url === `https://huggingface.co/${source}/resolve/${revision}/${name}`);
}

/** Match the entire pinned path, not merely the hostname. Language hosts never redirect. */
export function checkPin(file: PackFile) {
  const { name, source, revision, url, bytes, license, sha256 } = file;
  requireValid(Number.isSafeInteger(bytes) && bytes > 0 && /^[a-f0-9]{64}$/u.test(sha256));
  if (file.kind === 'model') return checkModel(file);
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

/** Inspection and seeding use bounded buffers. Only a live encoder or parser needs the whole payload. */
export async function verified(path: string, file: Pick<PackFile, 'bytes' | 'sha256'>, signal?: AbortSignal,
  output?: Buffer | FileHandle) {
  signal?.throwIfAborted();
  await directory(dirname(path));
  const before = await regular(path);
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await handle.stat({ bigint: true });
    requireValid(info.isFile() && info.nlink === 1n && info.ino === before.ino &&
      info.dev === before.dev && info.size === BigInt(file.bytes));
    const digest = createHash('sha256');
    const bytes = Buffer.alloc(Math.min(file.bytes, 1024 ** 2));
    for (let offset = 0; offset < file.bytes;) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, 0, Math.min(bytes.length, file.bytes - offset));
      requireValid(bytesRead > 0);
      const chunk = bytes.subarray(0, bytesRead);
      digest.update(chunk);
      if (Buffer.isBuffer(output)) output.set(chunk, offset);
      else if (output) await output.writeFile(chunk);
      offset += bytesRead;
    }
    const after = await regular(path);
    requireValid(after.ino === info.ino && after.dev === info.dev && after.size === info.size &&
      digest.digest('hex') === file.sha256);
  } finally { await handle.close(); }
}

export async function discard(stage: string) {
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
  const sizes = new Map<string, number>();
  let bytes = 0, language = 0;
  for (const name of await entries(root)) {
    if (name.startsWith(staging) && batch.test(name.slice(staging.length))) continue;
    requireValid(batch.test(name));
    const dir = join(root, name);
    for (const key of await entries(dir)) {
      requireValid(pins.has(key) && !paths.has(key));
      const path = join(dir, key);
      const size = Number((await regular(path)).size);
      bytes += size;
      if (!pins.get(key)!.kind) language += size;
      paths.set(key, path);
      sizes.set(key, size);
    }
  }
  return { paths, sizes, bytes, language };
}

function checkResponse(response: Response, file: PackFile, url: string) {
  const length = response.headers.get('content-length');
  const encoding = response.headers.get('content-encoding');
  if (response.status !== 200 || response.redirected || (response.url && response.url !== url) ||
    (length !== null && length !== String(file.bytes)) || (encoding && encoding !== 'identity') || !response.body) {
    void response.body?.cancel().catch(() => {});
    throw new Error('INVALID_PACK');
  }
  return response.body.getReader();
}

export const modelHosts = Object.freeze(['huggingface.co', 'cas-bridge.xethub.hf.co', 'cdn-lfs.hf.co', 'cdn-lfs-us-1.hf.co']);

async function transport<T>(signal: AbortSignal, read: () => Promise<T>) {
  try { return await read(); }
  catch (error) {
    signal.throwIfAborted();
    if (error instanceof Error && (error.name === 'TimeoutError' || error.message === 'INVALID_PACK')) throw error;
    throw new Error('PACK_DOWNLOAD_FAILED');
  }
}

async function request(url: string, file: PackFile, fetcher: typeof fetch, signal: AbortSignal) {
  signal.throwIfAborted();
  requireValid(process.env['NODE_TLS_REJECT_UNAUTHORIZED'] !== '0');
  const response = await fetcher(url, {
    signal, credentials: 'omit', redirect: file.kind ? 'manual' : 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
    headers: { 'accept-encoding': 'identity' },
  });
  if (!file.kind || ![301, 302, 303, 307, 308].includes(response.status)) return checkResponse(response, file, url);
  await response.body?.cancel();
  const location = response.headers.get('location');
  requireValid(!response.redirected && (!response.url || response.url === url) && !!location && location.length <= 16_384);
  const next = new URL(location!, url);
  requireValid(next.protocol === 'https:' && !next.username && !next.password && !next.port && !next.hash &&
    modelHosts.includes(next.hostname));
  return next.href;
}

async function stream(file: PackFile, reader: ReturnType<typeof checkResponse>, signal: AbortSignal, output: FileHandle) {
  const stop = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', stop, { once: true });
  try {
    const digest = createHash('sha256');
    let received = 0;
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await transport(signal, () => reader.read());
      signal.throwIfAborted();
      if (done) break;
      requireValid(received + value.byteLength <= file.bytes);
      await output.writeFile(value);
      received += value.byteLength;
      digest.update(value);
    }
    requireValid(received === file.bytes && digest.digest('hex') === file.sha256);
  } finally {
    signal.removeEventListener('abort', stop);
    stop();
  }
}

export function createDownload(root: string, fetcher: typeof fetch, signal: AbortSignal) {
  // A new writer may resume a validated redirect only for the same approved source.
  let source: string, url: string, hops = 0;
  return async (file: PackFile, authorize: <T>(send: () => Promise<T>) => Promise<T>) => {
    if (source !== file.url) {
      source = url = file.url;
      hops = 0;
    }
    const stage = join(root, staging + randomUUID());
    await directory(root);
    await mkdir(stage, { mode: 0o700 });
    try {
      const path = join(stage, file.sha256);
      await using output = await open(path, 'wx', 0o600);
      while (hops < 6) {
        signal.throwIfAborted();
        const response = await authorize(() => transport(signal, () => request(url, file, fetcher, signal)));
        if (typeof response !== 'string') {
          await stream(file, response, signal, output);
          return path;
        }
        url = response;
        hops++;
      }
      throw new Error('INVALID_PACK');
    } catch (error) {
      await discard(stage);
      throw error;
    }
  };
}

async function space(root: string, total: number, allocation: number) {
  const available = await statfs(root);
  if (total > maxPackStorageBytes || available.bavail * available.bsize < allocation + reserve) throw new Error('PACK_FULL');
}

async function exact(folder: string, expected: string[]) {
  const actual = await entries(folder);
  requireValid(actual.length === expected.length && expected.every(name => actual.includes(name)));
}

async function seedInventory(source: string, files: readonly PackFile[], extras: readonly string[]) {
  const names = files.map(file => file.name);
  const graphs = names.filter(name => name.startsWith('onnx/'));
  if (graphs.length) await exact(join(source, 'onnx'), graphs.map(name => name.slice(5)));
  await exact(source, [...new Set(names.map(name => name.split('/')[0]!)), ...extras]);
}

/** Only a complete verified batch becomes visible, via a single same-volume rename. */
export async function publishBatch(root: string, input:
  { acquire(file: PackFile): Promise<string>; staged(file: PackFile): boolean; check(): void } |
  { source: string; extras: readonly string[] },
  files: readonly PackFile[], current: Awaited<ReturnType<typeof inventory>>, signal: AbortSignal) {
  const missing = files.filter(file => !current.paths.has(file.sha256));
  if ('source' in input) {
    await seedInventory(input.source, files, input.extras);
    for (const file of files) {
      if (current.paths.has(file.sha256)) await verified(join(input.source, file.name), file, signal);
    }
  }
  if (!missing.length) return;
  const extra = missing.reduce((sum, file) => sum + file.bytes, 0);
  if (current.language + missing.reduce((sum, file) => sum + (file.kind ? 0 : file.bytes), 0) > maxLanguageBytes) {
    throw new Error('PACK_FULL');
  }
  // A previous writer can leave verified files for this waiter to rename on the same volume.
  const allocation = 'source' in input ? extra : missing.reduce((sum, file) => sum + (input.staged(file) ? 0 : file.bytes), 0);
  await space(root, current.bytes + extra, allocation);
  const id = randomUUID(), stage = join(root, staging + id);
  await directory(root);
  await mkdir(stage, { mode: 0o700 });
  const moved = new Map<string, string>();
  try {
    for (const file of missing) {
      signal.throwIfAborted();
      const path = join(stage, file.sha256);
      await directory(stage);
      if ('acquire' in input) {
        const from = await input.acquire(file);
        signal.throwIfAborted();
        await directory(stage);
        await rename(from, path);
        moved.set(path, from);
      } else {
        await using output = await open(path, 'wx', 0o600);
        await verified(join(input.source, file.name), file, signal, output);
      }
    }
    await exact(stage, missing.map(file => file.sha256));
    for (const file of files) {
      await verified(current.paths.get(file.sha256) ?? join(stage, file.sha256), file, signal);
    }
    await space(root, current.bytes + extra, 0);
    await directory(root);
    if ('check' in input) input.check();
    signal.throwIfAborted();
    await rename(stage, join(root, id));
  } catch (error) {
    // A second approved waiter can still claim a completed transfer from an aborted batch.
    for (const [path, from] of moved) await rename(path, from);
    await discard(stage);
    throw error;
  }
}
