import { isUtf8 } from 'node:buffer';
import { bound, checkInformationSizes } from '../../../shared/slices/repository-information/limits.js';
import { gitBytes, streamTree } from './local-git/git.js';
import { blobId, objectId } from './local-git/refs.js';
import { parseTree } from './local-git/source.js';

interface BlobInfo { blob: string; size: number }

export function decodeBatch(bytes: Buffer, files: readonly BlobInfo[]) {
  let offset = 0;
  const contents = files.map(({ blob, size }) => {
    const header = `${blob} blob ${size}\n`;
    if (bytes.toString('latin1', offset, offset + header.length) !== header) throw new Error('Invalid Git batch');
    offset += header.length;
    const data = bytes.subarray(offset, offset + size);
    offset += size;
    if (bytes[offset++] !== 10) throw new Error('Incomplete Git batch');
    return data;
  });
  if (offset !== bytes.length) throw new Error('Unexpected Git data');
  if (contents.some((data, i) => blobId(data) !== files[i]!.blob)) throw new Error('Invalid Git blob');
  return contents;
}

export async function readBatch(dir: string, files: readonly BlobInfo[], signal: AbortSignal, bare = true) {
  signal.throwIfAborted();
  bound('Source files', 'items', files.length, 5000);
  if (files.some(f => !objectId.test(f.blob) || !Number.isSafeInteger(f.size) || f.size < 0)) throw new Error('LIMIT_EXCEEDED');
  bound('Source files', 'bytes', files.reduce((n, f) => n + f.size, 0), 64 * 1024 ** 2);
  return readBlobs(dir, files, signal, bare);
}

async function readBlobs(dir: string, files: readonly BlobInfo[], signal: AbortSignal, bare: boolean) {
  if (!files.length) return [];
  // Source selections and information trees have separate preflight budgets. Allow framing above the larger v1 budget.
  const bytes = await gitBytes(dir, ['cat-file', '--batch'], {
    input: files.map(f => `${f.blob}\n`).join(''), signal, limit: 67 * 1024 ** 2, bare,
  });
  return decodeBatch(bytes, files);
}

async function treeLines(dir: string, oid: string, signal: AbortSignal, information: boolean, bare: boolean) {
  const maximum = information ? 4096 + 2 : 100_000;
  // Allow the full 1024 UTF-16 units per source path at three UTF-8 bytes each, plus Git framing.
  const capacity = maximum * (information ? 128 : 3 * 1024 + 128);
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const lines: string[] = [];
  let bytes = 0, count = 0, partial = '';
  await streamTree(dir, oid, bare, signal, chunk => {
    bytes += chunk.length;
    for (let i = chunk.indexOf(0); i !== -1; i = chunk.indexOf(0, i + 1)) count++;
    if (count > maximum || bytes > capacity) return;
    const fields = decoder.decode(chunk, { stream: true }).split('\0');
    fields[0] = partial + fields[0]!;
    partial = fields.pop()!;
    for (const line of fields) lines.push(line);
  });
  if (information) bound('Index shards', 'items', count - 2, 4096);
  else bound('Source entries', 'items', count, maximum);
  bound(information ? 'Index shards' : 'Source entries', 'bytes', bytes, capacity);
  if (partial || decoder.decode()) throw new Error('Invalid tree');
  return lines;
}

export async function listTree(dir: string, oid: string, signal: AbortSignal, information = false, bare = true) {
  if (!objectId.test(oid)) throw new Error('Invalid object');
  const lines = await treeLines(dir, oid, signal, information, bare);
  const entries = lines.flatMap(line => {
    const entry = parseTree(line);
    if (information && (!entry || !line.startsWith('100644 '))) throw new Error('FOREIGN_BRANCH');
    return entry ? [{ blob: entry.sha, path: entry.path, size: entry.size }] : [];
  });
  if (information) checkInformationSizes(entries);
  return entries;
}

export async function readInformation(dir: string, oid: string, signal: AbortSignal, bare = true) {
  const entries = await listTree(dir, oid, signal, true, bare);
  const data = await readBlobs(dir, entries, signal, bare);
  if (!data.every(isUtf8)) throw new Error('FOREIGN_BRANCH');
  return new Map(entries.map((entry, i) => [entry.path, data[i]!.toString()]));
}
