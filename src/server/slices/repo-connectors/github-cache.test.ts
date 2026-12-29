import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createSessionGuards } from '../../core/http/guards.js';
import { ApiFailure } from '../../core/http/problems.js';
import { createGitHubCache } from './github-cache.js';
import { registerGitHubCacheRoutes } from './routes.js';
import * as gitProcess from './local-git/git.js';
import { decodeBatch, listTree, readBatch, readInformation } from './github-objects.js';
import { checkCache, checkSpace, openCache, receivePack } from './github-storage.js';
import { githubPublication } from '../repository-information/github-publication.js';

vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>();
  return { ...fs, statfs: vi.fn(fs.statfs) };
});

const cacheKey = Buffer.alloc(32, 7);

function fixture(now = Date.now) {
  const root = mkdtempSync(join(tmpdir(), 'factory-cache-'));
  const dir = join(root, 'repositories');
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Factory',
    '-c', 'user.email=factory@localhost.invalid', '-c', 'commit.gpgsign=false', ...args],
  { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  writeFileSync(join(root, 'README.md'), 'first\n');
  git('add', 'README.md');
  git('commit', '-qm', 'first');
  git('branch', 'ignored');
  const owner = { id: 'owner' };
  const binding = { generation: 1, repositoryId: '12', subject: '3', url: root, unverified: false };
  let active = true;
  let checks = 0;
  const cache = createGitHubCache(dir, () => active ? binding : undefined, async () => {
    checks++;
    return undefined;
  }, cacheKey, now);
  onTestFinished(async () => {
    await cache.close();
    rmSync(root, { recursive: true, force: true });
  });
  const local = () => join(dir, readdirSync(dir)[0]!);
  return { git, root, dir, local, cache, owner, binding, checks: () => checks, revoke: () => { active = false; } };
}

it('rejects out-of-bounds batch selections and malformed or trailing bytes', async () => {
  const blob = 'a'.repeat(40);
  const signal = new AbortController().signal;
  const entry = { blob, size: 1 };
  expect(await readBatch('', [], signal)).toEqual([]);
  for (const item of [{ blob: '--help', size: 0 }, { blob, size: NaN }, { blob, size: -1 }, { blob, size: 70 * 1024 ** 2 }]) {
    await expect(readBatch('', [item], signal)).rejects.toThrow('LIMIT_EXCEEDED');
  }
  await expect(readBatch('', Array(5001).fill(entry), signal)).rejects.toThrow('LIMIT_EXCEEDED');
  await expect(listTree('', 'HEAD', signal)).rejects.toThrow('Invalid object');
  expect(() => decodeBatch(Buffer.from('wrong\n'), [entry])).toThrow('Invalid Git batch');
  expect(() => decodeBatch(Buffer.from(`${blob} blob 1\nx\ntrailing`), [entry])).toThrow('Unexpected Git data');
});

it('never sends a GitHub credential over local transport, including on publication', async () => {
  const { owner, root, dir, binding, git } = fixture();
  let authenticated = true;
  const cache = createGitHubCache(dir, () => binding, async () => authenticated ? 'synthetic' : undefined, cacheKey);
  try {
    const objects = cache.bind(owner, 'id', 1);
    expect(await objects.seed(join(root, 'run'), 'main', root)).toBe(false);
    authenticated = false;
    await cache.prepare(owner, 'id');
    authenticated = true;
    const source = git('rev-parse', 'HEAD');
    await expect(objects.publish({ source, parent: null, author: 'Fixture', files: new Map(), message: 'index' }))
      .rejects.toThrow('LOCAL_GIT_UNAVAILABLE');
    expect(git('branch', '--list', 'software-factory-information')).toBe('');
    await cache.retire('id');
    await cache.retire('id');
  } finally { await cache.close(); }
}, 30_000);

it('cancels a transfer when available space drops while receiving a pack', async () => {
  const { cache, owner, dir, local } = fixture();
  await cache.prepare(owner, 'id');
  const space = await statfs(dir);
  space.bavail = 0;
  try {
    const transfer = receivePack(local(), AbortSignal.timeout(5000), async signal => {
      vi.mocked(statfs).mockResolvedValue(space);
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    });
    await expect(transfer).rejects.toThrow('CACHE_FULL');
  } finally { vi.mocked(statfs).mockReset(); }
});

it('reads reachable history but refuses unrelated commits and a reserved default branch', async () => {
  const { cache, owner, git, root } = fixture();
  const objects = cache.bind(owner, 'id', 1);
  const signal = new AbortController().signal;
  const source = git('rev-parse', 'HEAD');
  git('commit', '--allow-empty', '-qm', 'later');
  expect(await objects.list(source, signal)).toHaveLength(1);
  const old = { source, parent: null, author: 'Fixture', message: 'index', files: new Map() };
  await expect(objects.publish(old)).rejects.toThrow('SOURCE_CHANGED');
  expect(await objects.seed(join(root, 'run'), 'ignored', root, signal)).toBe(false);
  await expect(objects.seed(join(root, 'run'), 'main', root, AbortSignal.abort())).rejects.toThrow();
  expect(existsSync(join(root, 'run'))).toBe(false);
  expect(readdirSync(root).some(name => name.startsWith('.factory-seed-'))).toBe(false);
  const index = await objects.publish({ ...old, source: git('rev-parse', 'HEAD') });
  await expect(objects.list(index, signal)).rejects.toThrow('SOURCE_CHANGED');
  await expect(objects.list('0'.repeat(40), signal)).rejects.toThrow('LOCAL_GIT_UNAVAILABLE');
  git('switch', '-q', 'software-factory-information');
  await expect(cache.prepare(owner, 'id')).rejects.toThrow('SOURCE_CHANGED');
}, 45_000);

it('stops a retiring binding while live verification is in flight', async () => {
  const { dir, owner, binding } = fixture();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const cache = createGitHubCache(dir, () => binding, async () => {
    started.resolve();
    await release.promise;
    return undefined;
  }, cacheKey);
  const pending = cache.prepare(owner, 'id');
  await started.promise;
  const closing = cache.close();
  release.resolve();
  await expect(pending).rejects.toThrow('ACCESS_DENIED');
  await closing;
  expect(existsSync(dir)).toBe(false);
});

it('refuses unmanaged storage, a broken directory layout and non-file packs', async () => {
  const { cache, owner, dir, local } = fixture();
  await cache.prepare(owner, 'id');
  const repo = local();
  const pack = join(repo, 'objects', 'pack', 'other');
  mkdirSync(pack);
  await expect(checkSpace(dir, repo)).rejects.toThrow('UNSAFE_CACHE');
  rmSync(pack, { recursive: true });
  rmSync(join(repo, 'objects', 'info'), { recursive: true });
  writeFileSync(join(repo, 'objects', 'info'), '');
  expect(() => checkCache(repo)).toThrow('UNSAFE_CACHE');
  await cache.retire('id');
  mkdirSync(repo);
  await expect(cache.prepare(owner, 'id')).rejects.toThrow('UNSAFE_CACHE');
});

it('retires an old principal and never seeds or reads a stale generation or an unverified grant', async () => {
  const { cache, owner, binding, root, local, dir, git } = fixture();
  await cache.prepare(owner, 'id');
  const saved = local();
  const objects = cache.bind(owner, 'id', 1);
  const signal = new AbortController().signal;
  await expect(objects.seed(join(root, 'other'), 'main', 'other')).rejects.toThrow('ACCESS_DENIED');
  await expect(readInformation(saved, git('rev-parse', 'HEAD'), signal)).rejects.toThrow('FOREIGN_BRANCH');
  binding.unverified = true;
  await expect(objects.batch([], signal)).rejects.toThrow('ACCESS_UNVERIFIED');
  await expect(objects.seed(join(root, 'run'), 'main', root)).rejects.toThrow('ACCESS_UNVERIFIED');
  binding.unverified = false;
  binding.generation++;
  expect(() => cache.bind(owner, 'id', 1)).toThrow('ACCESS_DENIED');
  await expect(objects.batch([], signal)).rejects.toThrow('ACCESS_DENIED');
  binding.subject = '4';
  await cache.sweep(owner, ['id']);
  expect(existsSync(saved)).toBe(false);
  await cache.prepare(owner, 'id');
  await cache.sweep(owner, ['id']);
  expect(readdirSync(dir)).toHaveLength(1);
  await cache.sweep(owner, []);
  expect(readdirSync(dir)).toEqual([]);
}, 30_000);

it('does not retain a missing copy as ready and rejects an alternate object store', async () => {
  const { cache, owner, local, root } = fixture();
  await cache.prepare(owner, 'id');
  writeFileSync(join(local(), 'objects', 'info', 'alternates'), root);
  await expect(cache.prepare(owner, 'id')).rejects.toThrow('UNSAFE_CACHE');
  await cache.retire('id');
  await cache.prepare(owner, 'id');
  rmSync(local(), { recursive: true });
  expect(cache.status(owner, 'id').state).toBe('idle');
}, 30_000);

it('evicts disposable copies under disk pressure and reports insufficient free space', async () => {
  const { cache, owner, dir, local } = fixture();
  await cache.prepare(owner, 'id');
  const active = local();
  for (const char of ['a', 'b']) await openCache(dir, join(dir, `${char.repeat(64)}.git`));
  const space = await statfs(dir);
  space.bavail = 0;
  const probe = vi.mocked(statfs).mockResolvedValue(space);
  try {
    await expect(checkSpace(dir, active)).rejects.toThrow('CACHE_FULL');
    expect(readdirSync(dir)).toHaveLength(1);
    await expect(cache.prepare(owner, 'id')).rejects.toThrow('CACHE_FULL');
    expect(cache.status(owner, 'id')).toMatchObject({ state: 'failed', problem: 'CACHE_FULL' });
    expect(readdirSync(dir)).toEqual([]);
  } finally { probe.mockReset(); }
}, 30_000);

it('checks free space before staging and discards rejected packs instead of accumulating unreachable data', async () => {
  const { cache, owner, local, git, dir } = fixture();
  const objects = cache.bind(owner, 'id', 1);
  const source = git('rev-parse', 'HEAD');
  const files = new Map([['manifest.json', '{}']]);
  const candidate = { source, parent: null, author: 'Fixture', message: 'index', files };
  await cache.prepare(owner, 'id');
  const before = git('--git-dir', local(), 'count-objects', '-v');
  const space = await statfs(dir);
  space.bavail = 0;
  const probe = vi.mocked(statfs).mockResolvedValue(space);
  try {
    await expect(objects.publish(candidate)).rejects.toThrow('CACHE_FULL');
  } finally { probe.mockReset(); }
  expect(git('branch', '--list', 'software-factory-information')).toBe('');
  await expect(objects.publish({ ...candidate, dispatch() { throw new Error('cancel'); } })).rejects.toThrow('cancel');
  expect(git('--git-dir', local(), 'count-objects', '-v')).toBe(before);
}, 30_000);

it('rejects a renamed source at the same commit before dispatch, and rejects untrusted pack inputs', async () => {
  const { cache, owner, git } = fixture();
  const objects = cache.bind(owner, 'id', 1);
  const source = git('rev-parse', 'HEAD');
  const candidate = { source, parent: null, author: 'Fixture', message: 'index', files: new Map([['manifest.json', '{}']]) };
  await cache.prepare(owner, 'id');
  await expect(objects.publish({ ...candidate, author: 'wrong\nname' })).rejects.toThrow('Invalid commit');
  await expect(objects.publish({ ...candidate, files: new Map([['other', '']]) })).rejects.toThrow('Invalid index path');
  await expect(objects.publish({ ...candidate, files: new Map([['schema.json', 'x'.repeat(4194305)]]) })).rejects.toThrow('LIMIT_EXCEEDED');
  git('branch', '-m', 'trunk');
  const dispatch = vi.fn();
  await expect(objects.publish({ ...candidate, dispatch })).rejects.toThrow('SOURCE_CHANGED');
  expect(dispatch).not.toHaveBeenCalled();
}, 30_000);

it('honors an exact head lease if the remote changes between dispatch and push', async () => {
  const { cache, owner, git } = fixture();
  const objects = cache.bind(owner, 'id', 1);
  const source = git('rev-parse', 'HEAD');
  const branch = 'software-factory-information';
  const candidate = { source, parent: null, author: 'Fixture', message: 'index', files: new Map([['manifest.json', '{}']]) };
  await expect(objects.publish({ ...candidate, dispatch() { git('branch', branch); } })).rejects.toThrow('PUSH_REFUSED');
  expect(git('rev-parse', branch)).toBe(source);
  await expect(objects.publish({ ...candidate, parent: source, dispatch() { git('branch', '-D', branch); } }))
    .rejects.toThrow('PUSH_REFUSED');
  expect(git('branch', '--list', branch)).toBe('');
}, 30_000);
it('coalesces preparation, follows the default branch and fetches the optional information ref only', async () => {
  const { git, root, local, cache, owner, checks } = fixture();
  const first = git('rev-parse', 'HEAD');
  git('branch', 'software-factory-information');
  await Promise.all([cache.prepare(owner, 'id'), cache.prepare(owner, 'id')]);
  expect(checks()).toBe(2); // One shared transfer, authorized before and after.
  expect(cache.status(owner, 'id')).toMatchObject({ state: 'ready', information: 'ready' });
  expect(git('--git-dir', local(), 'for-each-ref', '--format=%(refname)', 'refs/heads').split('\n')).toEqual([
    'refs/heads/main', 'refs/heads/software-factory-information',
  ]);
  git('branch', '-D', 'software-factory-information');
  writeFileSync(join(root, 'README.md'), 'second\n');
  git('commit', '-qam', 'second');
  await cache.prepare(owner, 'id');
  expect(cache.status(owner, 'id')).toMatchObject({ state: 'ready', information: 'absent' });
  expect(git('--git-dir', local(), 'rev-parse', 'main^')).toBe(first);
  expect(git('--git-dir', local(), 'for-each-ref', '--format=%(refname)', 'refs/heads')).toBe('refs/heads/main');
  expect(git('--git-dir', local(), 'for-each-ref', '--format=%(objectname)', 'refs/factory')).toBe(git('rev-parse', 'HEAD'));
  const objects = cache.bind(owner, 'id', 1);
  const signal = new AbortController().signal;
  const files = await objects.list(git('rev-parse', 'HEAD'), signal);
  expect(files).toHaveLength(1);
  expect((await objects.batch(files, signal))[0]?.toString()).toBe('second\n');
  await cache.retire('id');
  expect(readdirSync(join(root, 'repositories'))).toEqual([]);
}, 30_000);

function interruptSourceRead(failure: Error, after?: () => void) {
  const bare = gitProcess.bareText;
  const spy = vi.spyOn(gitProcess, 'bareText').mockImplementation(async (dir, args, options) => {
    if (args[0] !== 'ls-remote') return bare(dir, args, options);
    after?.();
    throw failure;
  });
  onTestFinished(() => spy.mockRestore());
}

it('keeps verified evidence on the owner API throughout retry, sanitizes failures and clears evicted copies', async () => {
  const { cache, owner, git, local } = fixture(() => 1234);
  const app = Fastify();
  const origin = 'https://factory.example';
  const headers = { cookie: 'factory_session=session', origin, 'x-csrf-token': 'guard' };
  registerGitHubCacheRoutes(app, createSessionGuards({
    origin, resolveRequester: () => owner, verifyCsrf: (_, value) => value === 'guard',
  }), cache);
  const url = '/api/connections/id/github-cache';
  const read = async () => (await app.inject({ url, headers })).json();
  const verified = { branch: 'main', sha: git('rev-parse', 'HEAD'), verifiedAt: 1234 };
  const checking = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await cache.prepare(owner, 'id');
  const bare = gitProcess.bareText;
  const spy = vi.spyOn(gitProcess, 'bareText').mockImplementation(async (dir, args, options) => {
    if (args[0] === 'ls-remote') {
      throw Object.assign(new gitProcess.LocalGitFailure(128, false, 'NETWORK'), { message: 'private diagnostic' });
    }
    if (args.includes('--connectivity-only') && args.includes(verified.sha)) {
      checking.resolve();
      await release.promise;
    }
    return bare(dir, args, options);
  });
  try {
    expect(await read()).toEqual({ generation: 1, state: 'ready', information: 'absent', verified });
    const retry = await app.inject({ method: 'POST', headers, url, payload: { generation: 1 } });
    expect(retry.statusCode).toBe(202);
    expect(retry.json()).toMatchObject({ state: 'preparing', verified });
    await checking.promise;
    expect(await read()).toMatchObject({ state: 'preparing', verified });
    release.resolve();
    await vi.waitFor(async () => expect(await read()).toEqual({
      generation: 1, state: 'failed', information: 'unknown', problem: 'NETWORK', verified,
    }));
    rmSync(local(), { recursive: true });
    expect(await read()).toEqual({ generation: 1, state: 'idle', information: 'unknown' });
  } finally {
    release.resolve();
    spy.mockRestore();
    await app.close();
  }
});

it('recovers the protected non-main tip after a partial fetch and can seed that exact old commit', async () => {
  const { cache, owner, git, root, local, binding, dir } = fixture(() => 1000);
  git('branch', '-m', 'trunk');
  const source = { branch: 'trunk', sha: git('rev-parse', 'HEAD'), verifiedAt: 1000 };
  await cache.prepare(owner, 'id');
  expect(cache.status(owner, 'id').verified).toEqual(source);
  const preparing = cache.prepare(owner, 'id');
  expect(cache.status(owner, 'id')).toMatchObject({ state: 'preparing', verified: source });
  await preparing;
  await cache.close();
  git('commit', '--allow-empty', '-qm', 'unpublished');
  git('--git-dir', local(), 'fetch', '-q', root, '+refs/heads/trunk:refs/heads/trunk');
  writeFileSync(join(local(), 'factory-verified.tmp'), '{');
  const restarted = createGitHubCache(dir, () => binding, async () => undefined, cacheKey, () => 10 ** 12);
  onTestFinished(() => restarted.close());
  interruptSourceRead(new gitProcess.LocalGitFailure(128, false, 'NETWORK'));
  const result = await restarted.refreshForRun(owner, 'id', 1);
  expect(result).toEqual({ kind: 'stale', source, reason: 'NETWORK' });
  expect(restarted.status(owner, 'id')).toMatchObject({ state: 'failed', verified: source, problem: 'NETWORK' });
  const seed = restarted.bind(owner, 'id', 1).seed;
  const path = join(root, 'private');
  expect(await seed(path, 'trunk', root, undefined, source)).toBe(true);
  expect(git('-C', path, 'rev-parse', 'origin/trunk')).toBe(source.sha);
  expect(git('-C', path, 'remote', 'get-url', 'origin')).toBe(root);
  expect(existsSync(join(path, '.git', 'objects', 'info', 'alternates'))).toBe(false);
  expect(await seed(join(root, 'forged'), 'trunk', root, undefined, { ...source, sha: git('rev-parse', 'HEAD') })).toBe(false);
  await restarted.retire('id');
  git('-C', path, 'fsck', '--full');
});

it('cannot manufacture a stale source from a changed record, missing ref, damaged objects or evicted cache', async () => {
  const { cache, owner, git, local } = fixture(() => 1234);
  const refresh = () => cache.refreshForRun(owner, 'id', 1);
  await cache.prepare(owner, 'id');
  const record = join(local(), 'factory-verified');
  const original = readFileSync(record, 'utf8');
  const sha = git('rev-parse', 'HEAD');
  interruptSourceRead(new gitProcess.LocalGitFailure(128, false, 'PROVIDER_UNAVAILABLE'));
  for (const broken of ['{', 'x'.repeat(8192), original.replace('1234', '1235')]) {
    writeFileSync(record, broken);
    expect((await refresh()).kind).toBe('unavailable');
    expect(cache.status(owner, 'id').verified).toBeUndefined();
  }
  writeFileSync(record, original);
  git('--git-dir', local(), 'update-ref', '-d', `refs/factory/${sha}`);
  expect((await refresh()).kind).toBe('unavailable');
  git('--git-dir', local(), 'symbolic-ref', `refs/factory/${sha}`, 'refs/heads/main');
  expect((await refresh()).kind).toBe('unavailable');
  git('--git-dir', local(), 'update-ref', '--no-deref', `refs/factory/${sha}`, sha);
  expect((await refresh()).kind).toBe('stale');
  const packs = join(local(), 'objects', 'pack');
  for (const name of readdirSync(packs)) rmSync(join(packs, name));
  expect((await refresh()).kind).toBe('unavailable');
  rmSync(local(), { recursive: true });
  expect((await refresh()).kind).toBe('unavailable');
});

it('does not use a prior generation, unchecked grant, cancelled refresh or unknown failure to authorize stale work', async () => {
  const { cache, owner, binding, revoke } = fixture();
  await cache.prepare(owner, 'id');
  const refresh = (signal?: AbortSignal) => cache.refreshForRun(owner, 'id', binding.generation, signal);
  await expect(refresh(AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
  binding.unverified = true;
  await expect(refresh()).rejects.toThrow('ACCESS_UNVERIFIED');
  binding.unverified = false;
  interruptSourceRead(new gitProcess.LocalGitFailure(128));
  expect((await refresh()).kind).toBe('unavailable');
  vi.restoreAllMocks();
  interruptSourceRead(new gitProcess.LocalGitFailure(128, false, 'RATE_LIMITED'));
  binding.generation++;
  expect((await refresh()).kind).toBe('unavailable');
  binding.repositoryId = '13';
  expect((await refresh()).kind).toBe('unavailable');
  revoke();
  await expect(refresh()).rejects.toThrow('ACCESS_DENIED');
});

it('rechecks the grant and binding even if a failed source read could use a verified snapshot', async () => {
  const { cache, owner, binding, dir } = fixture();
  await cache.prepare(owner, 'id');
  const denied = createGitHubCache(dir, () => binding, async () => { throw new ApiFailure('ACCESS_DENIED'); }, cacheKey);
  onTestFinished(() => denied.close());
  await expect(denied.refreshForRun(owner, 'id', 1)).rejects.toThrow('ACCESS_DENIED');
  interruptSourceRead(new gitProcess.LocalGitFailure(128, false, 'NETWORK'), () => { binding.subject = 'changed'; });
  await expect(cache.refreshForRun(owner, 'id', 1)).rejects.toThrow('ACCESS_DENIED');
});

it('does not certify a replacement repository at the same URL during a successful transfer', async () => {
  const { cache, owner, binding, dir, git, local } = fixture();
  await cache.prepare(owner, 'id');
  await cache.close();
  const record = join(local(), 'factory-verified');
  const original = readFileSync(record, 'utf8');
  const first = git('rev-parse', 'HEAD');
  git('commit', '--allow-empty', '-qm', 'replacement');
  let providerId = binding.repositoryId;
  const restarted = createGitHubCache(dir, () => binding, async () => {
    if (providerId !== binding.repositoryId) throw new ApiFailure('ACCESS_DENIED');
    return undefined;
  }, cacheKey);
  onTestFinished(() => restarted.close());
  const bare = gitProcess.bareText;
  const spy = vi.spyOn(gitProcess, 'bareText').mockImplementation(async (path, args, options) => {
    if (args.includes('fetch')) providerId = '13';
    return bare(path, args, options);
  });
  onTestFinished(() => spy.mockRestore());

  await expect(restarted.refreshForRun(owner, 'id', 1)).rejects.toThrow('ACCESS_DENIED');
  expect(git('--git-dir', local(), 'rev-parse', 'main')).toBe(git('rev-parse', 'HEAD'));
  expect(readFileSync(record, 'utf8')).toBe(original);
  expect(git('--git-dir', local(), 'for-each-ref', '--format=%(objectname)', 'refs/factory')).toBe(first);
  expect(restarted.status(owner, 'id').state).toBe('failed');
});

it('shares one post-launch read between concurrent launches but never uses a pre-launch observation', async () => {
  const { cache, owner, git } = fixture();
  await cache.prepare(owner, 'id');
  const observed = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const bare = gitProcess.bareText;
  const spy = vi.spyOn(gitProcess, 'bareText').mockImplementation(async (dir, args, options) => {
    const value = await bare(dir, args, options);
    if (args[0] === 'ls-remote') {
      observed.resolve();
      await release.promise;
    }
    return value;
  });
  onTestFinished(() => spy.mockRestore());
  const background = cache.prepare(owner, 'id');
  await observed.promise;
  git('commit', '--allow-empty', '-qm', 'new base');
  const first = cache.refreshForRun(owner, 'id', 1);
  const second = cache.refreshForRun(owner, 'id', 1);
  release.resolve();
  await background;
  const fresh = { kind: 'fresh', source: { sha: git('rev-parse', 'HEAD') } };
  expect(await Promise.all([first, second])).toMatchObject([fresh, fresh]);
  expect(spy.mock.calls.filter(([, args]) => args[0] === 'ls-remote')).toHaveLength(2);
});

it('leaves a moving tip to direct verification without treating it as a renamed default or publishing partial work', async () => {
  const { git, cache, owner } = fixture();
  await cache.prepare(owner, 'id');
  const verified = cache.status(owner, 'id').verified;
  git('commit', '--allow-empty', '-qm', 'before fetch');
  const bare = gitProcess.bareText;
  const spy = vi.spyOn(gitProcess, 'bareText').mockImplementation(async (dir, args, options) => {
    const value = await bare(dir, args, options);
    if (args[0] === 'ls-remote') git('commit', '--allow-empty', '-qm', 'after observation');
    return value;
  });
  onTestFinished(() => spy.mockRestore());
  expect(await cache.refreshForRun(owner, 'id', 1)).toEqual({ kind: 'unavailable', reason: 'FETCH_FAILED' });
  expect(cache.status(owner, 'id')).toMatchObject({ state: 'failed', verified });
});

it('declines a damaged cache without blocking an independent direct clone or reporting a usable copy', async () => {
  const { cache, owner, local, binding, root } = fixture();
  const launch = await cache.refreshForRun(owner, 'id', 1);
  if (launch.kind !== 'fresh') throw new Error('Missing test source');
  writeFileSync(join(local(), 'factory-verified'), '{');
  const path = join(root, 'workspace');
  expect(await cache.bind(owner, 'id', 1).seed(path, 'main', binding.url, undefined, launch.source)).toBe(false);
  expect(existsSync(path)).toBe(false);
  expect(cache.status(owner, 'id').verified).toBeUndefined();
  rmSync(join(local(), 'config'));
  expect(await cache.refreshForRun(owner, 'id', 1)).toEqual({ kind: 'unavailable', reason: 'FETCH_FAILED' });
  rmSync(join(local(), 'objects', 'info'), { recursive: true });
  expect(await cache.refreshForRun(owner, 'id', 1)).toEqual({ kind: 'unavailable', reason: 'FETCH_FAILED' });
  expect(cache.status(owner, 'id').verified).toBeUndefined();
});

it('allows independent origin verification when cache storage is blocked, but not when authorization fails', async () => {
  const { cache, owner, binding, dir, root } = fixture();
  writeFileSync(dir, 'not a managed directory');
  expect(await cache.refreshForRun(owner, 'id', 1)).toEqual({ kind: 'unavailable', reason: 'FETCH_FAILED' });
  expect(cache.status(owner, 'id')).toEqual({
    generation: 1, state: 'failed', information: 'unknown', problem: 'FETCH_FAILED',
  });
  expect(readFileSync(dir, 'utf8')).toBe('not a managed directory');

  const denied = createGitHubCache(dir, () => binding, async () => {
    readFileSync(join(root, 'missing-authorization'));
    return undefined;
  }, cacheKey);
  onTestFinished(() => denied.close());
  await expect(denied.refreshForRun(owner, 'id', 1)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('allows a direct clone when the verified pack cannot be copied, without leaving a partial workspace', async () => {
  const { cache, owner, root, local } = fixture();
  const launch = await cache.refreshForRun(owner, 'id', 1);
  if (launch.kind !== 'fresh') throw new Error('Missing test source');
  const path = join(root, 'workspace');
  const git = gitProcess.gitText;
  const spy = vi.spyOn(gitProcess, 'gitText').mockImplementation(async (dir, args, options) => {
    if (args.includes('fetch') && args.includes(local())) throw new gitProcess.LocalGitFailure(128);
    return git(dir, args, options);
  });
  onTestFinished(() => spy.mockRestore());
  expect(await cache.bind(owner, 'id', 1).seed(path, 'main', root, undefined, launch.source)).toBe(false);
  expect(existsSync(path)).toBe(false);
  expect(readdirSync(root).some(name => name.startsWith('.factory-seed-'))).toBe(false);
});

it('rejects cache reuse after config edits or a changed binding', async () => {
  const { cache, local, owner, revoke } = fixture();
  await cache.prepare(owner, 'id');
  appendFileSync(join(local(), 'config'), '\n[remote "extra"]\nurl = unexpected\n');
  await expect(cache.prepare(owner, 'id')).rejects.toThrow();
  expect(cache.status(owner, 'id').state).toBe('failed');
  revoke();
  expect(() => cache.bind(owner, 'id', 1)).toThrow();
}, 20_000);

it('rejects a missing bare HEAD instead of discovering an enclosing checkout', async () => {
  const { cache, owner, local, git } = fixture();
  await cache.prepare(owner, 'id');
  rmSync(join(local(), 'HEAD'));
  expect(() => checkCache(local())).toThrow('UNSAFE_CACHE');
  await expect(cache.prepare(owner, 'id')).rejects.toThrow('UNSAFE_CACHE');
  expect(git('branch', '--list', 'ignored')).toBe('ignored');
});

it('rebuilds an owned copy whose advertised tip lost its object pack', async () => {
  const { cache, owner, local, git } = fixture();
  await cache.prepare(owner, 'id');
  const pack = join(local(), 'objects', 'pack');
  for (const name of readdirSync(pack)) rmSync(join(pack, name));
  await cache.prepare(owner, 'id');
  const files = await cache.bind(owner, 'id', 1).list(git('rev-parse', 'HEAD'), new AbortController().signal);
  expect(files).toHaveLength(1);
});

it('releases a cancelled launch at once while the shared refresh finishes for others', async () => {
  const { cache, owner } = fixture();
  await cache.prepare(owner, 'id');
  const observed = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const bare = gitProcess.bareText;
  const spy = vi.spyOn(gitProcess, 'bareText').mockImplementation(async (dir, args, options) => {
    if (args[0] === 'ls-remote') {
      observed.resolve();
      await release.promise;
    }
    return bare(dir, args, options);
  });
  onTestFinished(() => spy.mockRestore());
  const background = cache.prepare(owner, 'id');
  await observed.promise;
  const cancelled = new AbortController();
  const launch = cache.refreshForRun(owner, 'id', 1, cancelled.signal);
  const waiting = cache.refreshForRun(owner, 'id', 1);
  cancelled.abort();
  await expect(launch).rejects.toMatchObject({ name: 'AbortError' });
  release.resolve();
  await background;
  expect(await waiting).toMatchObject({ kind: 'fresh' });
});

it('releases a cancelled seed queued behind other cache work without creating its workspace', async () => {
  const { cache, owner, root } = fixture();
  const launch = await cache.refreshForRun(owner, 'id', 1);
  if (launch.kind !== 'fresh') throw new Error('Missing test source');
  const observed = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const bare = gitProcess.bareText;
  const spy = vi.spyOn(gitProcess, 'bareText').mockImplementation(async (dir, args, options) => {
    if (args[0] === 'ls-remote') {
      observed.resolve();
      await release.promise;
    }
    return bare(dir, args, options);
  });
  onTestFinished(() => spy.mockRestore());
  const background = cache.prepare(owner, 'id');
  await observed.promise;
  const cancelled = new AbortController();
  const path = join(root, 'cancelled-seed');
  const seeding = cache.bind(owner, 'id', 1).seed(path, 'main', root, cancelled.signal, launch.source);
  cancelled.abort();
  await expect(seeding).rejects.toMatchObject({ name: 'AbortError' });
  release.resolve();
  await background;
  expect(existsSync(path)).toBe(false);
});

it('gives the full check of a large existing cache more time than an ordinary Git call', async () => {
  const { cache, owner } = fixture();
  await cache.prepare(owner, 'id');
  const bare = gitProcess.bareText;
  const checks: (number | undefined)[] = [];
  const spy = vi.spyOn(gitProcess, 'bareText').mockImplementation(async (dir, args, options) => {
    if (args[0] === 'fsck') checks.push(args.includes('--full') ? options?.timeout ?? 60_000 : -1);
    return bare(dir, args, options);
  });
  onTestFinished(() => spy.mockRestore());
  await cache.refreshForRun(owner, 'id', 1);
  expect(checks).toEqual([600_000]);
});

it('repairs damaged cached blob contents before reporting an unchanged tip as verified', async () => {
  const { cache, owner, root, git, local } = fixture();
  await cache.prepare(owner, 'id');
  writeFileSync(join(root, 'README.md'), 'second\n');
  git('commit', '-qam', 'second');
  git('--git-dir', local(), '-c', 'fetch.unpackLimit=100', 'fetch', '-q', root, '+refs/heads/main:refs/heads/main');
  const sha = git('rev-parse', 'HEAD');
  const blob = git('rev-parse', 'HEAD:README.md');
  const file = join(local(), 'objects', blob.slice(0, 2), blob.slice(2));
  rmSync(file);
  writeFileSync(file, 'damaged blob');

  const launch = await cache.refreshForRun(owner, 'id', 1);
  expect(launch).toMatchObject({ kind: 'fresh', source: { sha } });
  if (launch.kind !== 'fresh') throw new Error('Expected a repaired source');
  const path = join(root, 'workspace');
  expect(await cache.bind(owner, 'id', 1).seed(path, 'main', root, undefined, launch.source)).toBe(true);
  expect(git('-C', path, 'show', 'origin/main:README.md')).toBe('second');
});

it('stops preparation on disconnect and rejects forged batch sizes', async () => {
  const { cache, owner, revoke } = fixture();
  const pending = cache.prepare(owner, 'id');
  revoke();
  await expect(pending).rejects.toThrow();
  const blob = 'a'.repeat(40);
  expect(() => decodeBatch(Buffer.from(`${blob} blob 2\nx\n`), [{ blob, size: 2 }])).toThrow();
});

it('sweeps only retired factory clones after restart', async () => {
  const { cache, owner, dir } = fixture();
  await cache.prepare(owner, 'id');
  await cache.close();
  writeFileSync(join(dir, 'other'), '');
  const foreign = `${'f'.repeat(64)}.git`;
  mkdirSync(join(dir, foreign));
  writeFileSync(join(dir, foreign, 'other'), '');
  const next = createGitHubCache(dir, () => undefined, async () => undefined, cacheKey);
  await next.sweep(owner, []);
  expect(readdirSync(dir).sort()).toEqual([foreign, 'other']);
  await next.close();
}, 20_000);

it('never serves the old information tree after deletion or a failed fetch of its replacement', async () => {
  const { git, cache, owner, local, root } = fixture();
  const objects = cache.bind(owner, 'id', 1);
  const source = git('rev-parse', 'HEAD');
  const branch = 'software-factory-information';
  const head = await objects.publish({ source, parent: null, author: 'Fixture', message: 'index',
    files: new Map([['manifest.json', '{}']]) });
  expect(await objects.readTree(head)).toEqual(new Map([['manifest.json', '{}']]));
  git('branch', '-f', branch, source);
  const lock = join(local(), 'refs', 'heads', `${branch}.lock`);
  writeFileSync(lock, '');
  await cache.prepare(owner, 'id');
  expect(cache.status(owner, 'id')).toMatchObject({ state: 'ready', information: 'failed' });
  expect(await objects.seed(join(root, 'run'), 'main', root)).toBe(true);
  await expect(objects.readTree(head)).rejects.toThrow('HEAD_CHANGED');
  rmSync(lock);
  git('branch', '-D', branch);
  await expect(objects.readTree(head)).rejects.toThrow('HEAD_CHANGED');
  expect(cache.status(owner, 'id').information).toBe('absent');
}, 30_000);

it('seeds a private source-only clone that survives eviction without alternates', async () => {
  const { cache, owner, git, root } = fixture();
  git('branch', 'software-factory-information');
  const run = join(root, 'run');
  const objects = cache.bind(owner, 'id', 1);
  expect(await objects.seed(run, 'main', root)).toBe(true);
  await cache.retire('id');
  expect(git('-C', run, 'rev-parse', 'origin/main')).toBe(git('rev-parse', 'HEAD'));
  expect(git('-C', run, 'remote', 'get-url', 'origin')).toBe(root);
  expect(git('-C', run, 'branch', '-a')).not.toContain('information');
  expect(readdirSync(join(run, '.git', 'objects', 'info'))).not.toContain('alternates');
  git('-C', run, 'fsck', '--full');
}, 30_000);

it('publishes a complete 22 MiB root and a guarded update, never replacing a deleted or moved parent', async () => {
  const { cache, owner, git } = fixture();
  const source = git('rev-parse', 'HEAD');
  const branch = 'software-factory-information';
  const objects = cache.bind(owner, 'id', 1);
  const unexpected = async (): Promise<never> => { throw new Error('No JSON publication'); };
  const writer = githubPublication({ ref: unexpected, request: unexpected, createCommitOnBranch: unexpected }, objects, 'Fixture');
  const files = new Map([['manifest.json', '{}'], ['schema.json', '{}']]);
  for (let i = 0; i < 1024; i++) files.set(`records/${String(i).padStart(4, '0')}.json`, `${i}${'x'.repeat(22 * 1024)}`);
  let dispatched = 0;
  const write = (parent: string | null) => writer.write(parent, source, files, 'snapshot', new Map(), () => { dispatched++; });
  const head = await write(null);
  expect(git('rev-list', '--parents', '-1', branch)).toBe(head);
  expect(git('log', '-1', '--format=%an', branch)).toBe('Fixture');
  expect(await writer.readTree(head)).toEqual(files);
  const next = await write(head);
  expect(git('rev-list', '--parents', '-1', branch)).toBe(`${next} ${head}`);
  await expect(write(head)).rejects.toThrow('HEAD_CHANGED');
  git('branch', '-D', branch);
  await expect(write(next)).rejects.toThrow('HEAD_CHANGED');
  expect(git('branch', '--list', branch)).toBe('');
  expect(git('rev-parse', 'HEAD')).toBe(source);
  expect(dispatched).toBe(2);
}, 60_000);
