import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { INFORMATION_BRANCH } from '../../../shared/slices/repository-information/manifest.js';
import { bound } from '../../../shared/slices/repository-information/limits.js';
import { sha256Hex } from '../../core/security/digest.js';
import { logEvent } from '../../core/telemetry/logger.js';
import { openCache, receivePack, removeCache } from './github-storage.js';
import { bareText, LocalGitFailure } from './local-git/git.js';
import { branchRef, objectId } from './local-git/refs.js';

const target = branchRef(INFORMATION_BRANCH);

interface Candidate {
  parent: string | null;
  source: string;
  sourceRef?: string | undefined;
  files: ReadonlyMap<string, string>;
  message: string;
  author: string;
  dispatch?: (() => void) | undefined;
}

function stream(ref: string, { parent, files, message, author }: Candidate) {
  if ((parent !== null && !objectId.test(parent)) || !author.trim() || /[\0\r\n<>]/u.test(author)) {
    throw new Error('Invalid commit');
  }
  const time = `${Math.floor(Date.now() / 1000)} +0000`;
  const input = [`commit ${ref}`, `author ${author} <factory@localhost.invalid> ${time}`,
    `committer Software Factory <factory@localhost.invalid> ${time}`, `data ${Buffer.byteLength(message)}`, message];
  if (parent) input.push(`from ${parent}`);
  input.push('deleteall');
  bound('Index shards', 'items', files.size - 2, 4096);
  let bytes = 0;
  for (const [path, content] of files) {
    if (!/^(?:manifest|schema|records\/\d{4})\.json$/u.test(path)) throw new Error('Invalid index path');
    const size = Buffer.byteLength(content);
    bytes += size;
    bound('Index shard', 'bytes', size, 4 * 1024 ** 2);
    bound('Index', 'bytes', bytes, 64 * 1024 ** 2);
    input.push(`M 100644 inline ${path}`, `data ${size}`, content);
  }
  return [...input, '', 'done', ''].join('\n');
}

export async function pushInformation(dir: string, candidate: Candidate, authorize: () => Promise<string | undefined>,
  guard: () => string, cachedRef: string | undefined, signal: AbortSignal) {
  const ref = 'refs/factory/index';
  const staging = join(dirname(dir), `${sha256Hex(randomUUID())}.git`);
  // Only the private staging process borrows the reviewed parent. No alternates file is written.
  const local = { alternateObjects: join(dir, 'objects') };
  const { parent, source, dispatch } = candidate;
  try {
    const input = stream(ref, candidate);
    await openCache(dirname(dir), staging);
    await receivePack(dir, signal, abort => bareText(staging, ['fast-import', '--quiet', '--done'],
      { ...local, signal: abort, input }), staging);
    const next = await bareText(staging, ['rev-parse', '--verify', ref], local);
    if (!objectId.test(next) || await bareText(staging, ['rev-list', '--parents', '-1', next], local) !==
      (parent ? `${next} ${parent}` : next)) throw new Error('HEAD_CHANGED');
    const githubToken = await authorize();
    const url = guard();
    const options = githubToken ? { githubToken } : {};
    const remote = await bareText(staging, ['ls-remote', '--symref', '--', url, 'HEAD', target], { ...options, signal });
    const branch = /^ref: ([^\t]+)\tHEAD$/mu.exec(remote)?.[1];
    if (!branch || branch !== (candidate.sourceRef ?? cachedRef)) throw new Error('SOURCE_CHANGED');
    const tips = new Map(remote.split('\n').map(line => {
      const [oid, name] = line.split('\t');
      return [name, oid];
    }));
    if (tips.get('HEAD') !== source) throw new Error('SOURCE_CHANGED');
    if ((tips.get(target) ?? null) !== parent) throw new Error('HEAD_CHANGED');
    guard();
    dispatch?.();
    // A normal fast-forward alone would recreate a concurrently deleted branch.
    // The lease permits only the exact parent verified above (or an absent root).
    await bareText(staging, ['push', '--porcelain', '--no-follow-tags', `--force-with-lease=${target}:${parent ?? ''}`,
      '--', url, `${next}:${target}`], { ...options, ...local });
    return next;
  } catch (error) {
    if (error instanceof LocalGitFailure && error.refused) throw new Error('PUSH_REFUSED');
    throw error;
  } finally {
    await removeCache(staging).catch(error => logEvent('warn', 'INDEX_REF_CLEANUP_FAILED', {}, error));
  }
}
