import { existsSync } from 'node:fs';
import { mkdtemp, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Requester } from '../../../shared/core/types.js';
import type { GitHubCacheStatusDto } from '../../../shared/slices/repositories/schemas.js';
import { INFORMATION_BRANCH } from '../../../shared/slices/repository-information/manifest.js';
import { ApiFailure } from '../../core/http/problems.js';
import { sha256Hex } from '../../core/security/digest.js';
import { logEvent } from '../../core/telemetry/logger.js';
import { listTree, readBatch, readInformation } from './github-objects.js';
import { pushInformation } from './github-pack.js';
import { checkCache, checkSpace, openCache, pruneCache, receivePack, removeCache } from './github-storage.js';
import { bareText, gitText, LocalGitFailure } from './local-git/git.js';
import { branchRef, objectId } from './local-git/refs.js';

interface Binding { generation: number; repositoryId: string; subject: string; url: string; unverified?: boolean }
type Status = Omit<GitHubCacheStatusDto, 'generation'>;
interface Entry {
  dir: string;
  generation: number;
  controller: AbortController;
  status: Status;
  pending?: Promise<void> | undefined;
  source?: string;
  ref?: string;
  head?: string | null;
  unavailableHead?: string | null;
}
const infoRef = branchRef(INFORMATION_BRANCH);

function unavailable(entry: Entry): never {
  entry.status = { state: 'failed', information: 'unknown', problem: 'FETCH_FAILED' };
  throw new Error('CACHE_UNAVAILABLE');
}

async function seedClone(dir: string, path: string, branch: string, remote: string, signal: AbortSignal, guard: () => void) {
  const temp = await mkdtemp(join(dirname(path), '.factory-seed-'));
  try {
    await gitText(dirname(path), ['clone', '--no-local', '--no-checkout', '--no-tags', '--single-branch',
      '--branch', branch, '--', dir, temp], { signal });
    await gitText(temp, ['remote', 'set-url', 'origin', remote], { signal });
    if (await gitText(temp, ['remote', 'get-url', 'origin'], { signal }) !== remote) throw new Error('Invalid origin');
    signal.throwIfAborted();
    guard();
    await rename(temp, path);
    return true;
  } catch (error) {
    await rm(temp, { recursive: true, force: true, maxRetries: 3 });
    throw error;
  }
}

// Adoption and receipt reconciliation may read an older commit, but only
// when it is still reachable from the corresponding refreshed branch.
async function requireReachable(dir: string, oid: string, tip: string | null | undefined, reason: string) {
  if (!tip || !objectId.test(oid)) throw new Error(reason);
  if (oid === tip) return;
  try {
    await bareText(dir, ['merge-base', '--is-ancestor', oid, tip]);
  } catch (error) {
    if (error instanceof LocalGitFailure && error.exitCode === 1) throw new Error(reason);
    throw error;
  }
}

async function refreshInformation(entry: Entry, head: string | null, fetch: (target: string, oid: string) => Promise<void>) {
  entry.head = null;
  entry.unavailableHead = null;
  if (!head) return 'absent' as const;
  try {
    if (!objectId.test(head)) throw new Error('HEAD_CHANGED');
    await fetch(infoRef, head);
    entry.head = head;
    return 'ready' as const;
  } catch (error) {
    entry.controller.signal.throwIfAborted();
    if (!(error instanceof Error && error.message === 'HEAD_CHANGED')) entry.unavailableHead = head;
    logEvent('warn', 'INFORMATION_FETCH_FAILED', {}, error);
    return 'failed' as const;
  }
}

async function refresh(entry: Entry, url: string, token: string | undefined) {
  const { dir, controller: { signal } } = entry;
  const options = { signal, ...(token && { githubToken: token }) };
  const remote = await bareText(dir, ['ls-remote', '--symref', '--', url, 'HEAD', infoRef], options);
  const branch = /^ref: refs\/heads\/([^\r\n\t]+)\tHEAD$/mu.exec(remote)?.[1];
  const source = /^([a-f0-9]{40})\tHEAD$/mu.exec(remote)?.[1];
  if (!branch || !source || branch === INFORMATION_BRANCH) throw new Error('SOURCE_CHANGED');
  const ref = branchRef(branch);
  const head = remote.split('\n').find(row => row.endsWith(`\t${infoRef}`))?.split('\t')[0] ?? null;
  const current = (await bareText(dir, ['for-each-ref', '--format=%(objectname)%09%(refname)', 'refs/heads'])).split('\n');
  const hit = current.includes(`${source}\t${ref}`);
  async function fetch(target: string, oid: string) {
    if (current.includes(`${oid}\t${target}`)) return;
    await receivePack(dir, signal, abort => bareText(dir, ['-c', 'fetch.unpackLimit=1', '-c', 'fetch.fsckObjects=true',
      'fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--', url, `+${target}:${target}`],
    { ...options, signal: abort }));
    if (await bareText(dir, ['rev-parse', '--verify', target]) !== oid) throw new Error('HEAD_CHANGED');
  }
  for (const line of current) {
    const old = line.split('\t')[1];
    if (old && old !== ref && !(old === infoRef && head)) await bareText(dir, ['update-ref', '-d', old]);
  }
  await fetch(ref, source);
  entry.source = source;
  entry.ref = ref;
  return { information: await refreshInformation(entry, head, fetch), hit };
}

export function createGitHubCache(root: string, current: (owner: Requester, id: string) => Binding | undefined,
  authorize: (owner: Requester, id: string) => Promise<string | undefined>) {
  const entries = new Map<string, Entry>();
  let closed = false;
  let tail = Promise.resolve();

  function queue<T>(work: () => Promise<T>) {
    const result = tail.then(work);
    tail = result.then(() => {}, error => logEvent('warn', 'REPOSITORY_CACHE_FAILED', {}, error));
    return result;
  }
  function binding(owner: Requester, id: string) {
    const value = current(owner, id);
    if (!value || closed) throw new ApiFailure('ACCESS_DENIED');
    const key = sha256Hex(JSON.stringify([owner.id, id, value.repositoryId, value.subject, value.url]));
    return { ...value, dir: join(root, `${key}.git`) };
  }
  function get(owner: Requester, id: string) {
    const { dir, generation } = binding(owner, id);
    const old = entries.get(id);
    if (old && old.dir === dir && old.generation === generation) return old;
    old?.controller.abort();
    if (old && old.dir !== dir) void queue(() => removeCache(old.dir)).catch(() => {});
    const entry: Entry = { dir, generation, controller: new AbortController(), status: { state: 'idle', information: 'unknown' } };
    entries.set(id, entry);
    return entry;
  }
  function guard(owner: Requester, id: string, entry: Entry) {
    const live = binding(owner, id);
    if (live.unverified) throw new ApiFailure('ACCESS_UNVERIFIED');
    if (entry !== entries.get(id) || entry.generation !== live.generation || entry.dir !== live.dir) {
      throw new ApiFailure('ACCESS_DENIED');
    }
    return live.url;
  }
  function prepare(owner: Requester, id: string) {
    const entry = get(owner, id);
    if (entry.pending) return entry.pending;
    entry.pending = queue(async () => {
      const started = Date.now();
      try {
        const token = await authorize(owner, id);
        const url = guard(owner, id, entry);
        await openCache(root, entry.dir, entry.status.state === 'failed');
        await checkSpace(root, entry.dir);
        const { information, hit } = await refresh(entry, url, token);
        await checkSpace(root, entry.dir);
        guard(owner, id, entry);
        entry.status = { state: 'ready', information };
        logEvent('info', 'REPOSITORY_CACHE_READY', { duration_ms: Date.now() - started, 'cache.hit': hit });
      } catch (error) {
        const problem = error instanceof Error && error.message === 'CACHE_FULL' ? 'CACHE_FULL' : 'FETCH_FAILED';
        entry.status = { state: 'failed', information: 'unknown', problem };
        if (problem === 'CACHE_FULL') await removeCache(entry.dir);
        throw error;
      } finally {
        entry.pending = undefined;
      }
    });
    return entry.pending;
  }

  function bind(owner: Requester, id: string, generation: number) {
    const entry = get(owner, id);
    if (generation !== entry.generation) throw new ApiFailure('ACCESS_DENIED');
    async function use<T>(work: (dir: string) => Promise<T>, source?: string, head?: string) {
      guard(owner, id, entry);
      if (!existsSync(entry.dir) || entry.status.state !== 'ready' ||
        (source && entry.source !== source) || (head && entry.head !== head)) await prepare(owner, id);
      return queue(async () => {
        guard(owner, id, entry);
        try {
          checkCache(entry.dir);
        } catch {
          unavailable(entry);
        }
        if (entry.status.state !== 'ready') throw new Error('CACHE_UNAVAILABLE');
        if (head && head === entry.unavailableHead) throw new Error('CACHE_UNAVAILABLE');
        if (source) await requireReachable(entry.dir, source, entry.source, 'SOURCE_CHANGED');
        if (head) await requireReachable(entry.dir, head, entry.head, 'HEAD_CHANGED');
        const value = await work(entry.dir);
        guard(owner, id, entry);
        return value;
      });
    }
    function read<T>(work: (dir: string) => Promise<T>, signal: AbortSignal, source?: string, head?: string) {
      return use(dir => work(dir).catch((error: unknown) => {
        signal.throwIfAborted();
        if (error instanceof Error && ['LIMIT_EXCEEDED', 'FOREIGN_BRANCH'].includes(error.message)) throw error;
        unavailable(entry);
      }), source, head);
    }
    return {
      verify() { guard(owner, id, entry); },
      async seed(path: string, branch: string, remote: string, signal?: AbortSignal) {
        if (guard(owner, id, entry) !== remote) throw new ApiFailure('ACCESS_DENIED');
        try {
          await prepare(owner, id);
        } catch (error) {
          guard(owner, id, entry);
          if (error instanceof LocalGitFailure || entry.status.problem === 'CACHE_FULL') return false;
          throw error;
        }
        return use(async dir => {
          const abort = signal ? AbortSignal.any([signal, entry.controller.signal]) : entry.controller.signal;
          if (await bareText(dir, ['rev-parse', '--verify', branchRef(branch)]) !== entry.source) {
            throw new Error('SOURCE_CHANGED');
          }
          return seedClone(dir, path, branch, remote, abort, () => guard(owner, id, entry));
        });
      },
      list: (commit: string, signal: AbortSignal) => read(dir => listTree(dir, commit, signal), signal, commit),
      batch: (files: Parameters<typeof readBatch>[1], signal: AbortSignal) => read(dir => readBatch(dir, files, signal), signal),
      readTree(head: string, signal?: AbortSignal) {
        const abort = signal ? AbortSignal.any([signal, entry.controller.signal]) : entry.controller.signal;
        abort.throwIfAborted();
        return read(dir => readInformation(dir, head, abort), abort, undefined, head);
      },
      publish: (candidate: Parameters<typeof pushInformation>[1]) =>
        use(dir => pushInformation(dir, candidate, () => authorize(owner, id), () => guard(owner, id, entry),
          entry.ref, entry.controller.signal),
          candidate.source, candidate.parent ?? undefined),
    };
  }
  function retire(id: string) {
    const entry = entries.get(id);
    entries.delete(id);
    entry?.controller.abort();
    return queue(async () => { if (entry) await removeCache(entry.dir); });
  }
  function stop() {
    for (const entry of entries.values()) entry.controller.abort();
    entries.clear();
  }
  return {
    bind, prepare, retire, stop,
    status(owner: Requester, id: string): GitHubCacheStatusDto {
      const entry = get(owner, id);
      if (entry.pending) return { generation: entry.generation, state: 'preparing', information: 'unknown' };
      if (entry.status.state === 'ready' && !existsSync(entry.dir)) entry.status = { state: 'idle', information: 'unknown' };
      return { generation: entry.generation, ...entry.status };
    },
    sweep(owner: Requester, ids: readonly string[]) {
      const keep = new Set(ids.map(id => get(owner, id).dir));
      for (const id of entries.keys()) if (!ids.includes(id)) void retire(id).catch(() => {});
      return queue(() => pruneCache(root, keep));
    },
    close() {
      closed = true;
      stop();
      return tail;
    },
  };
}
