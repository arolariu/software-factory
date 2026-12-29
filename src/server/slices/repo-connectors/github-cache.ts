import { existsSync } from 'node:fs';
import { mkdtemp, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Requester } from '../../../shared/core/types.js';
import type { VerifiedSourceDto } from '../../../shared/slices/repo-connectors/schemas.js';
import type { GitHubCacheStatusDto } from '../../../shared/slices/repositories/schemas.js';
import { INFORMATION_BRANCH } from '../../../shared/slices/repository-information/manifest.js';
import { ApiFailure } from '../../core/http/problems.js';
import { sha256Hex } from '../../core/security/digest.js';
import { recordRepositoryCacheHit } from '../../core/telemetry/domain.js';
import { logEvent } from '../../core/telemetry/logger.js';
import type { RefreshForRun } from '../runs/types.js';
import { listTree, readBatch, readInformation } from './github-objects.js';
import { pushInformation } from './github-pack.js';
import { publishSnapshot, readSnapshot } from './github-snapshot.js';
import { checkCache, checkSpace, openCache, pruneCache, receivePack, removeCache } from './github-storage.js';
import { bareText, gitText, LocalGitFailure } from './local-git/git.js';
import { branchRef, objectId } from './local-git/refs.js';
import { contains } from './local-git/repository.js';

interface Binding { generation: number; repositoryId: string; subject: string; url: string; unverified?: boolean }
type Status = Omit<GitHubCacheStatusDto, 'generation'>;
interface Entry {
  dir: string;
  generation: number;
  controller: AbortController;
  status: Status;
  pending?: Promise<void> | undefined;
  started?: boolean;
  source?: string;
  ref?: string;
  head?: string | null;
}
const infoRef = branchRef(INFORMATION_BRANCH);

// Stops one caller waiting without cancelling work that other callers share.
function untilAborted<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) return stop();
    signal.addEventListener('abort', stop, { once: true });
    work.then(
      value => { signal.removeEventListener('abort', stop); resolve(value); },
      error => { signal.removeEventListener('abort', stop); reject(error); },
    );
  });
}

function cacheProblem(error: unknown): NonNullable<Status['problem']> {
  if (error instanceof LocalGitFailure && error.transient) return error.transient;
  if (error instanceof Error && error.message === 'CACHE_FULL') return 'CACHE_FULL';
  if (error instanceof Error && error.message === 'SOURCE_CHANGED') return 'SOURCE_CHANGED';
  return 'FETCH_FAILED';
}

function cacheUnavailable(error: unknown, root: string) {
  if (error instanceof LocalGitFailure) return true;
  if (!(error instanceof Error)) return false;
  if (['HEAD_CHANGED', 'UNSAFE_CACHE', 'INVALID_SNAPSHOT', 'CACHE_FULL', 'SOURCE_CHANGED'].includes(error.message)) return true;
  // Storage failures outside the disposable copy (for example, in the vault) must still block launch.
  return 'syscall' in error && 'path' in error && typeof error.path === 'string' && contains(root, error.path);
}

async function seedClone(dir: string, path: string, source: VerifiedSourceDto, remote: string, signal: AbortSignal, guard: () => void) {
  const temp = await mkdtemp(join(dirname(path), '.factory-seed-'));
  try {
    const { branch, sha } = source;
    const tracking = `refs/remotes/origin/${branch}`;
    await gitText(temp, ['init', '--template=', `--initial-branch=${branch}`, '.'], { signal });
    await gitText(temp, ['remote', 'add', '--no-tags', '-t', branch, 'origin', remote], { signal });
    // A local fetch copies objects, without clone's hardlinks or a dependency on the cache.
    await gitText(temp, ['-c', 'fetch.fsckObjects=true', 'fetch', '--no-tags', '--no-write-fetch-head',
      '--', dir, `refs/factory/${sha}:${tracking}`], { signal });
    if (await gitText(temp, ['rev-parse', '--verify', tracking], { signal }) !== sha) throw new Error('SOURCE_CHANGED');
    await gitText(temp, ['update-ref', branchRef(branch), sha], { signal });
    if (await gitText(temp, ['remote', 'get-url', 'origin'], { signal }) !== remote) throw new Error('Invalid origin');
    signal.throwIfAborted();
    guard();
    await rename(temp, path);
    return true;
  } catch (error) {
    await rm(temp, { recursive: true, force: true, maxRetries: 3 });
    signal.throwIfAborted();
    guard();
    if (!(error instanceof LocalGitFailure)) throw error;
    logEvent('warn', 'REPOSITORY_SEED_FAILED', {}, error);
    return false;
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

async function refresh(entry: Entry, url: string, token: string | undefined) {
  const { dir, controller: { signal } } = entry;
  const options = { signal, ...(token && { githubToken: token }) };
  const remote = await bareText(dir, ['ls-remote', '--symref', '--', url, 'HEAD', infoRef], options);
  const branch = /^ref: refs\/heads\/(.+)\tHEAD$/mu.exec(remote)?.[1];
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
  const observed = { branch, source, ref, hit };
  if (!head) return { ...observed, information: 'absent', head: null } as const;
  try {
    if (!objectId.test(head)) throw new Error('HEAD_CHANGED');
    await fetch(infoRef, head);
    return { ...observed, information: 'ready', head } as const;
  } catch (error) {
    signal.throwIfAborted();
    logEvent('warn', 'INFORMATION_FETCH_FAILED', {}, error);
    return { ...observed, information: 'failed', head: null } as const;
  }
}

export function createGitHubCache(root: string, current: (owner: Requester, id: string) => Binding | undefined,
  authorize: (owner: Requester, id: string) => Promise<string | undefined>, key: Uint8Array, now = Date.now) {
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
    const digest = sha256Hex(JSON.stringify([owner.id, id, value.repositoryId, value.subject, value.url]));
    return { ...value, dir: join(root, `${digest}.git`) };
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
  async function verifiedSnapshot(entry: Entry, signal: AbortSignal) {
    try {
      return await readSnapshot(entry, key, signal);
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof SyntaxError) && !cacheUnavailable(error, root)) throw error;
      logEvent('warn', 'REPOSITORY_SNAPSHOT_INVALID', {}, error);
      return undefined;
    }
  }
  function prepare(owner: Requester, id: string, generation?: number) {
    const entry = get(owner, id);
    if (generation !== undefined && generation !== entry.generation) throw new ApiFailure('ACCESS_DENIED');
    if (entry.pending) return entry.pending;
    entry.pending = queue(async () => {
      entry.started = true;
      const started = now();
      let opened = false;
      try {
        if (generation !== undefined) guard(owner, id, entry);
        const token = await authorize(owner, id);
        const url = guard(owner, id, entry);
        await openCache(root, entry.dir, entry.controller.signal);
        await checkSpace(root, entry.dir);
        guard(owner, id, entry);
        opened = true;
        const { information, hit, source, ref, head, branch } = await refresh(entry, url, token);
        await checkSpace(root, entry.dir);
        // The same Git URL can name a different GitHub repository by the time the transfer finishes.
        guard(owner, id, entry);
        await authorize(owner, id);
        guard(owner, id, entry);
        const verified = { branch, sha: source, verifiedAt: now() };
        await publishSnapshot(entry, key, verified, entry.controller.signal, () => guard(owner, id, entry));
        guard(owner, id, entry);
        entry.source = source;
        entry.ref = ref;
        entry.head = head;
        entry.status = { state: 'ready', information, verified };
        if (hit) recordRepositoryCacheHit();
        logEvent('info', 'REPOSITORY_CACHE_READY', { duration_ms: now() - started, 'cache.hit': hit });
      } catch (error) {
        const problem = cacheProblem(error);
        const failed: Status = { state: 'failed', information: 'unknown', problem };
        try {
          if (problem === 'CACHE_FULL') await removeCache(entry.dir);
          else if (opened && !entry.controller.signal.aborted) {
            guard(owner, id, entry);
            const verified = await verifiedSnapshot(entry, entry.controller.signal);
            guard(owner, id, entry);
            if (verified) failed.verified = verified;
          }
        } finally {
          entry.status = failed;
        }
        throw error;
      } finally {
        entry.started = false;
        entry.pending = undefined;
      }
    });
    return entry.pending;
  }

  const refreshForRun: RefreshForRun = async (owner, id, generation, signal) => {
    signal?.throwIfAborted();
    const entry = get(owner, id);
    if (generation !== entry.generation) throw new ApiFailure('ACCESS_DENIED');
    guard(owner, id, entry);
    // A queued read has not observed the remote yet. Wait out a started read (already logged by queue)
    // so concurrent launches can share the next one, never the one that preceded them.
    if (entry.started && entry.pending) {
      await untilAborted(Promise.allSettled([entry.pending]), signal);
      guard(owner, id, entry);
    }
    try {
      await untilAborted(prepare(owner, id, generation), signal);
    } catch (error) {
      signal?.throwIfAborted();
      guard(owner, id, entry);
      const { verified, problem } = entry.status;
      if (error instanceof LocalGitFailure && error.transient && verified) {
        return { kind: 'stale', source: verified, reason: error.transient };
      }
      if (cacheUnavailable(error, root)) {
        return { kind: 'unavailable', reason: problem ?? 'FETCH_FAILED' };
      }
      throw error;
    }
    signal?.throwIfAborted();
    guard(owner, id, entry);
    if (!entry.status.verified) throw new Error('CACHE_UNAVAILABLE');
    return { kind: 'fresh', source: entry.status.verified };
  };

  function bind(owner: Requester, id: string, generation: number) {
    const entry = get(owner, id);
    if (generation !== entry.generation) throw new ApiFailure('ACCESS_DENIED');
    async function use<T>(work: (dir: string) => Promise<T>, source?: string, head?: string) {
      guard(owner, id, entry);
      if (!existsSync(entry.dir) || entry.status.state !== 'ready' ||
        (source && entry.source !== source) || (head && entry.head !== head)) await prepare(owner, id);
      return queue(async () => {
        guard(owner, id, entry);
        checkCache(entry.dir);
        if (entry.status.state !== 'ready') throw new Error('CACHE_UNAVAILABLE');
        if (source) await requireReachable(entry.dir, source, entry.source, 'SOURCE_CHANGED');
        if (head) await requireReachable(entry.dir, head, entry.head, 'HEAD_CHANGED');
        const value = await work(entry.dir);
        guard(owner, id, entry);
        return value;
      });
    }
    return {
      async seed(path: string, branch: string, remote: string, signal?: AbortSignal, expected?: VerifiedSourceDto) {
        if (guard(owner, id, entry) !== remote) throw new ApiFailure('ACCESS_DENIED');
        try {
          if (!expected) await prepare(owner, id);
        } catch (error) {
          guard(owner, id, entry);
          if (error instanceof LocalGitFailure || entry.status.problem === 'CACHE_FULL') return false;
          throw error;
        }
        return untilAborted(queue(async () => {
          guard(owner, id, entry);
          const abort = signal ? AbortSignal.any([signal, entry.controller.signal]) : entry.controller.signal;
          abort.throwIfAborted();
          if (!existsSync(entry.dir)) return false;
          const verified = await verifiedSnapshot(entry, abort);
          guard(owner, id, entry);
          if (!verified) {
            entry.status = { state: 'failed', information: 'unknown', problem: 'FETCH_FAILED' };
            return false;
          }
          if (expected && (expected.sha !== verified.sha || expected.branch !== verified.branch ||
            expected.verifiedAt !== verified.verifiedAt)) return false;
          if (branch !== verified.branch) return false;
          return seedClone(entry.dir, path, verified, remote, abort, () => guard(owner, id, entry));
        }), signal);
      },
      list: (commit: string, signal: AbortSignal) => use(dir => listTree(dir, commit, signal), commit),
      batch: (files: Parameters<typeof readBatch>[1], signal: AbortSignal) => use(dir => readBatch(dir, files, signal)),
      readTree: (head: string) => use(dir => readInformation(dir, head, entry.controller.signal), undefined, head),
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
    bind, prepare, refreshForRun, retire, stop,
    status(owner: Requester, id: string): GitHubCacheStatusDto {
      const entry = get(owner, id);
      if (entry.status.verified && !existsSync(entry.dir)) entry.status = { state: 'idle', information: 'unknown' };
      if (entry.pending) return { generation: entry.generation, ...entry.status, state: 'preparing' };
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
