import { isUtf8 } from 'node:buffer';
import { bound } from '../../../shared/slices/repository-information/limits.js';
import { gitBytes } from './local-git/git.js';
import { objectId } from './local-git/refs.js';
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
  return contents;
}

export async function readBatch(dir: string, files: readonly BlobInfo[], signal: AbortSignal, bare = true) {
  signal.throwIfAborted();
  if (!files.length) return [];
  if (files.length > 5000 || files.some(f => !objectId.test(f.blob) || !Number.isSafeInteger(f.size) || f.size < 0) ||
    files.reduce((n, f) => n + f.size, 0) > 66 * 1024 ** 2) throw new Error('LIMIT_EXCEEDED');
  const bytes = await gitBytes(dir, ['cat-file', '--batch'], {
    input: files.map(f => `${f.blob}\n`).join(''), signal, limit: 67 * 1024 ** 2, bare,
  });
  return decodeBatch(bytes, files);
}

export async function listTree(dir: string, oid: string, signal: AbortSignal, information = false, bare = true) {
  if (!objectId.test(oid)) throw new Error('Invalid object');
  const bytes = await gitBytes(dir, ['ls-tree', '-rlz', oid], { signal, limit: 16 * 1024 ** 2, bare });
  if (!isUtf8(bytes)) throw new Error('Invalid tree');
  const lines = bytes.toString().split('\0').filter(Boolean);
  if (information) bound('Index shards', 'items', lines.length - 2, 4096);
  else bound('Source entries', 'items', lines.length, 100_000);
  return lines.flatMap(line => {
    const entry = parseTree(line);
    if (information && (!entry || !line.startsWith('100644 ') || entry.size > 4 * 1024 ** 2 ||
      !/^(?:manifest|schema|records\/\d{4})\.json$/u.test(entry.path))) throw new Error('FOREIGN_BRANCH');
    return entry ? [{ blob: entry.sha, path: entry.path, size: entry.size }] : [];
  });
}

export async function readInformation(dir: string, oid: string, signal: AbortSignal, bare = true) {
  const entries = await listTree(dir, oid, signal, true, bare);
  const data = await readBatch(dir, entries, signal, bare);
  const tree = new Map(entries.map((entry, i) => [entry.path, data[i]!.toString()]));
  if (tree.size !== entries.length || !data.every(isUtf8)) throw new Error('FOREIGN_BRANCH');
  return tree;
}
