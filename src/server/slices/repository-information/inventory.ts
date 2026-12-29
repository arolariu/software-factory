import { isUtf8 } from 'node:buffer';
import ignore from 'ignore';
import { INFORMATION_BRANCH } from '../../../shared/slices/repository-information/manifest.js';
import type { InformationStatusDto } from '../../../shared/slices/repository-information/schemas.js';
import { sha256Hex } from '../../core/security/digest.js';
import { eligiblePath, maxSourceBytes, policyVersion, safeText } from './policy.js';
import type { SourceFile, SourcePin, SourceReader } from './types.js';

type Limit = NonNullable<InformationStatusDto['limit']>;
export class IndexLimit extends Error {
  readonly limit: Limit;
  constructor(limit: Limit) {
    super('LIMIT_EXCEEDED');
    this.limit = limit;
  }
}

export function bound(resource: Limit['resource'], unit: Limit['unit'], actual: number, maximum: number) {
  if (actual > maximum) throw new IndexLimit({ resource, unit, actual, maximum });
}

function checkLimits(files: readonly SourceFile[], name: Limit['resource'], count: number, bytes: number) {
  bound(name, 'items', files.length, count);
  bound(name, 'bytes', files.reduce((sum, file) => sum + file.size, 0), bytes);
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
  bound('Source entries', 'items', tree.length, 100_000);
  if (new Set(tree.map(file => file.path)).size !== tree.length) {
    throw new Error('Unsupported repository tree');
  }
  const ignores = tree.filter(file => /(?:^|\/)\.gitignore$/u.test(file.path));
  checkLimits(ignores, 'Ignore files', 256, 1024 * 1024);
  await reader.preload?.(ignores, signal);
  const rules: { prefix: string; matcher: ReturnType<typeof ignore> }[] = [];
  for (const file of ignores) {
    const bytes = await readBytes(reader, pin, file, signal);
    if (!isUtf8(bytes) || bytes.includes(0)) throw new Error('Invalid ignore rules');
    rules.push({ prefix: file.path.slice(0, -'.gitignore'.length), matcher: ignore().add(Buffer.from(bytes).toString('utf8')) });
  }
  const allowed = (path: string) => eligiblePath(path) &&
    !rules.some(({ prefix, matcher }) => path.startsWith(prefix) && matcher.ignores(path.slice(prefix.length)));
  const files = tree.filter(({ path, size }) => size <= maxSourceBytes && allowed(path));
  checkLimits(files, 'Source files', 5000, 64 * 1024 * 1024);
  await reader.preload?.(files, signal);
  files.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  ignores.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  const policy = sha256Hex(JSON.stringify([policyVersion, ignores.map(({ path, blob }) => [path, blob])]));
  return { files, policy, allowed, skipped: tree.length - ignores.length - files.length };
}
