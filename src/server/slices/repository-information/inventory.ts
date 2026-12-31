import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import ignore from 'ignore';
import { INFORMATION_BRANCH } from '../../../shared/slices/repository-information/manifest.js';
import { bound } from '../../../shared/slices/repository-information/limits.js';
import type { InformationDiscoveryDto, InformationStatusDto } from '../../../shared/slices/repository-information/schemas.js';
import { SHA256_ALGORITHM } from '../../core/security/constants.js';
import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { formatFor, languagePacks } from './catalog.js';
import { eligiblePath, maxSourceBytes, policyVersion, safeText } from './policy.js';
import { SourceFailure, type SourceFile, type SourcePin, type SourceReader } from './types.js';

export { bound, IndexLimit } from '../../../shared/slices/repository-information/limits.js';

type Limit = NonNullable<InformationStatusDto['limit']>;
type Group = Omit<InformationDiscoveryDto['groups'][number], 'label' | 'requiresPack'>;

function compare(a: string, b: string) {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

export function groupId({ directory, format }: Pick<Group, 'directory' | 'format'>) {
  return sha256Hex(JSON.stringify([directory, format]));
}

export function selectionDigest(groups: readonly string[]) {
  return sha256Hex(canonicalJson(groups.toSorted()));
}

function groupFiles(files: readonly SourceFile[], policy: string, catalog: typeof languagePacks) {
  const byId = new Map<string, Group>();
  const digest = createHash(SHA256_ALGORITHM).update(policy);
  const membership = files.map(({ path, size, blob }) => {
    const directory = posix.dirname(path);
    const format = formatFor(path, catalog)!;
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
  if (bytes.byteLength !== file.size) throw new SourceFailure('UNVERIFIED', 'Incomplete source blob');
  return bytes;
}

export async function readEligible(reader: SourceReader, pin: SourcePin, file: SourceFile, signal: AbortSignal, catalog = languagePacks) {
  if (!eligiblePath(file.path, catalog) || file.size > maxSourceBytes) return null;
  return safeText(await readBytes(reader, pin, file, signal));
}

type Rules = { prefix: string; matcher: ReturnType<typeof ignore>; reopened?: Map<number, Rules> };

// A nearer rule reopened a directory. Stop this matcher propagating its exclusion
// to descendants without interpreting path text as a glob. Only use this copy below
// a reopened directory at this depth; siblings still start with the original matcher.
function reopen(rule: Rules, relative: string) {
  const depth = relative.split('/').length - 1;
  const reopened = rule.reopened ??= new Map<number, Rules>();
  let copy = reopened.get(depth);
  if (!copy) {
    copy = { prefix: rule.prefix, matcher: ignore({ ignorecase: false }).add(rule.matcher).add(`!/${'*/'.repeat(depth)}`) };
    reopened.set(depth, copy);
  }
  return copy;
}

function included(path: string, rules: Rules[]) {
  const applicable = rules.filter(rule => path.startsWith(rule.prefix));
  const first = applicable[0];
  if (!first) return true;
  if (applicable.length === 1) return !first.matcher.ignores(path.slice(first.prefix.length));
  // Decide each ancestor before consulting its own .gitignore. A child cannot reopen an excluded parent.
  for (let end = path.indexOf('/'); ; end = path.indexOf('/', end + 1)) {
    const candidate = end < 0 ? path : path.slice(0, end + 1);
    let ignored = false;
    const excluded = [];
    for (const [index, { prefix, matcher }] of applicable.entries()) {
      if (prefix.length >= candidate.length) break;
      const relative = candidate.slice(prefix.length);
      const result = matcher.test(relative);
      if (result.ignored || result.unignored) ignored = result.ignored;
      if (result.ignored && end >= 0) excluded.push({ index, relative });
    }
    if (ignored || end < 0) return !ignored;
    for (const { index, relative } of excluded) applicable[index] = reopen(applicable[index]!, relative);
  }
}

export async function collectInventory(reader: SourceReader, pin: SourcePin, signal: AbortSignal, catalog = languagePacks,
  formats?: readonly string[] | null) {
  signal.throwIfAborted();
  if (!pin.ref.startsWith('refs/heads/') || pin.ref === `refs/heads/${INFORMATION_BRANCH}` ||
    pin.ref.startsWith('refs/heads/software-factory-artifacts-')) throw new SourceFailure('STALE', 'Invalid source ref');
  const tree = await reader.list(pin, signal);
  signal.throwIfAborted();
  bound('Source entries', 'items', tree.length, 100_000);
  if (new Set(tree.map(file => file.path)).size !== tree.length) throw new Error('Unsupported repository tree');
  const ignores = tree.filter(file => /(?:^|\/)\.gitignore$/u.test(file.path)).sort((a, b) => compare(a.path, b.path));
  checkLimits(ignores, 'Ignore files', 256, 1024 * 1024);
  if (ignores.length) await reader.preload?.(ignores, signal);
  const rules: Rules[] = [];
  const policy = createHash(SHA256_ALGORITHM).update(String(policyVersion));
  for (const file of ignores) {
    const bytes = await readBytes(reader, pin, file, signal);
    if (!isUtf8(bytes) || bytes.includes(0)) throw new Error('Invalid ignore rules');
    const text = Buffer.from(bytes).toString('utf8');
    policy.update(JSON.stringify([file.path, file.blob, sha256Hex(text)]));
    rules.push({ prefix: file.path.slice(0, -'.gitignore'.length), matcher: ignore({ ignorecase: false }).add(text) });
  }
  rules.sort((a, b) => a.prefix.length - b.prefix.length);
  return eligibleInventory(tree, ignores.length, rules, catalog, formats, policy.digest('hex'));
}

function eligibleInventory(tree: readonly SourceFile[], ignoreCount: number, rules: Rules[], catalog: typeof languagePacks,
  formats: readonly string[] | null | undefined, policy: string) {
  const files: SourceFile[] = [];
  const counts = new Map<string, number>();
  const oversized: NonNullable<InformationDiscoveryDto['oversized']> = { count: 0, largestBytes: 0, maximumBytes: maxSourceBytes };
  for (const { path, blob, size } of tree) {
    if (!eligiblePath(path, catalog) || !included(path, rules)) continue;
    if (size > maxSourceBytes) {
      oversized.count++;
      oversized.largestBytes = Math.max(oversized.largestBytes, size);
    } else {
      const format = formatFor(path, catalog)!;
      counts.set(format, (counts.get(format) ?? 0) + 1);
      if (!formats || formats.includes(format)) files.push({ path, blob, size });
    }
  }
  files.sort((a, b) => compare(a.path, b.path));
  const detected = catalog.flatMap(({ id }) => counts.has(id) ? [{ format: id, files: counts.get(id)! }] : []);
  return { files, detected, ...groupFiles(files, policy, catalog), skipped: tree.length - ignoreCount - files.length,
    oversized, catalog };
}

export function selectInventory(inventory: Awaited<ReturnType<typeof collectInventory>>, selected: readonly number[]) {
  const positions = new Set(selected);
  const groups = selected.map(position => groupId(inventory.groups[position]!));
  const files = inventory.files.filter((_, index) => positions.has(inventory.membership[index]!.position));
  checkLimits(files, 'Source files', 5000, 64 * 1024 * 1024);
  const paths = new Set(files.map(file => file.path));
  const formats = new Set(selected.map(position => inventory.groups[position]!.format));
  const packs = inventory.catalog.filter(pack => formats.has(pack.id));
  return { files, groups, allowed: (path: string) => paths.has(path), catalog: inventory.catalog, packs,
    skipped: inventory.skipped + inventory.files.length - files.length };
}
