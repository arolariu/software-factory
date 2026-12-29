import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import ignore from 'ignore';
import { INFORMATION_BRANCH } from '../../../shared/slices/repository-information/manifest.js';
import { bound } from '../../../shared/slices/repository-information/limits.js';
import type { InformationDiscoveryDto, InformationStatusDto } from '../../../shared/slices/repository-information/schemas.js';
import { SHA256_ALGORITHM } from '../../core/security/constants.js';
import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { eligiblePath, maxSourceBytes, policyVersion, safeText, sourceFormat } from './policy.js';
import type { SourceFile, SourcePin, SourceReader } from './types.js';

export { bound, IndexLimit } from '../../../shared/slices/repository-information/limits.js';

type Limit = NonNullable<InformationStatusDto['limit']>;
type Group = InformationDiscoveryDto['groups'][number];

function compare(a: string, b: string) {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

export function groupId({ directory, format }: Pick<Group, 'directory' | 'format'>) {
  return sha256Hex(JSON.stringify([directory, format]));
}

export function selectionDigest(groups: readonly string[]) {
  return sha256Hex(canonicalJson(groups.toSorted()));
}

function groupFiles(files: readonly SourceFile[], policy: string) {
  const byId = new Map<string, Group>();
  const digest = createHash(SHA256_ALGORITHM).update(policy);
  const membership = files.map(({ path, size, blob }) => {
    const directory = posix.dirname(path);
    const format = sourceFormat(path)!;
    const id = groupId({ directory, format });
    const group = byId.get(id) ?? { directory, format, files: 0, bytes: 0, position: 0, approved: false };
    group.files++;
    group.bytes += size;
    byId.set(id, group);
    digest.update(JSON.stringify([id, path, size, blob]));
    return group;
  });
  const groups = [...byId.values()].sort((a, b) => compare(a.directory, b.directory) || compare(a.format, b.format));
  groups.forEach((group, position) => { group.position = position; });
  return { groups, membership, digest: digest.digest('hex') };
}

function checkLimits(files: readonly SourceFile[], resource: Limit['resource'], count: number, bytes: number) {
  bound(resource, 'items', files.length, count);
  bound(resource, 'bytes', files.reduce((sum, file) => sum + file.size, 0), bytes);
}

async function readBytes(reader: SourceReader, pin: SourcePin, file: SourceFile, signal: AbortSignal) {
  signal.throwIfAborted();
  const bytes = await reader.read(pin, file, signal);
  signal.throwIfAborted();
  if (bytes.byteLength !== file.size) throw new Error('Incomplete source blob');
  return bytes;
}

export async function readEligible(reader: SourceReader, pin: SourcePin, file: SourceFile, signal: AbortSignal) {
  if (!eligiblePath(file.path) || file.size > maxSourceBytes) return null;
  return safeText(await readBytes(reader, pin, file, signal));
}

export async function collectInventory(reader: SourceReader, pin: SourcePin, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!pin.ref.startsWith('refs/heads/') || pin.ref === `refs/heads/${INFORMATION_BRANCH}` ||
    pin.ref.startsWith('refs/heads/software-factory-artifacts-')) throw new Error('Invalid source ref');
  const tree = await reader.list(pin, signal);
  signal.throwIfAborted();
  bound('Source entries', 'items', tree.length, 100_000);
  if (new Set(tree.map(file => file.path)).size !== tree.length) throw new Error('Unsupported repository tree');
  const ignores = tree.filter(file => /(?:^|\/)\.gitignore$/u.test(file.path)).sort((a, b) => compare(a.path, b.path));
  checkLimits(ignores, 'Ignore files', 256, 1024 * 1024);
  if (ignores.length) await reader.preload?.(ignores, signal);
  const rules: { prefix: string; matcher: ReturnType<typeof ignore> }[] = [];
  const policy = createHash(SHA256_ALGORITHM).update(String(policyVersion));
  for (const file of ignores) {
    const bytes = await readBytes(reader, pin, file, signal);
    if (!isUtf8(bytes) || bytes.includes(0)) throw new Error('Invalid ignore rules');
    const text = Buffer.from(bytes).toString('utf8');
    policy.update(JSON.stringify([file.path, file.blob, sha256Hex(text)]));
    rules.push({ prefix: file.path.slice(0, -'.gitignore'.length), matcher: ignore().add(text) });
  }
  const allowed = (path: string) => eligiblePath(path) &&
    !rules.some(({ prefix, matcher }) => path.startsWith(prefix) && matcher.ignores(path.slice(prefix.length)));
  const files: SourceFile[] = [];
  const incompleteCsharp = new Set<string>();
  const oversized: NonNullable<InformationDiscoveryDto['oversized']> = { count: 0, largestBytes: 0, maximumBytes: maxSourceBytes };
  for (const { path, blob, size } of tree) {
    const eligible = allowed(path);
    if ((!eligible || size > maxSourceBytes) && path.endsWith('.cs')) incompleteCsharp.add(posix.dirname(path));
    if (!eligible) continue;
    if (size > maxSourceBytes) {
      oversized.count++;
      oversized.largestBytes = Math.max(oversized.largestBytes, size);
    } else files.push({ path, blob, size });
  }
  files.sort((a, b) => compare(a.path, b.path));
  return { files, ...groupFiles(files, policy.digest('hex')), skipped: tree.length - ignores.length - files.length,
    oversized, incompleteCsharp };
}

export function selectInventory(inventory: Awaited<ReturnType<typeof collectInventory>>, selected: readonly number[]) {
  const positions = new Set(selected);
  const groups = selected.map(position => groupId(inventory.groups[position]!));
  const files = inventory.files.filter((_, index) => positions.has(inventory.membership[index]!.position));
  checkLimits(files, 'Source files', 5000, 64 * 1024 * 1024);
  const paths = new Set(files.map(file => file.path));
  return { files, groups, allowed: (path: string) => paths.has(path), incompleteCsharp: inventory.incompleteCsharp,
    skipped: inventory.skipped + inventory.files.length - files.length };
}
