import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createGitHubCache } from './github-cache.js';
import { decodeBatch, listTree, readBatch, readInformation } from './github-objects.js';
import { checkCache, checkSpace, openCache, receivePack } from './github-storage.js';
import { githubPublication } from '../repository-information/github-publication.js';
import { githubSource } from '../repository-information/github-source.js';

vi.setConfig({ testTimeout: 300_000 });

vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>();
  return { ...fs, statfs: vi.fn(fs.statfs) };
});

function fixture() {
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
  });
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
  for (const item of [{ blob: '--help', size: 0 }, { blob, size: NaN }, { blob, size: -1 }]) {
    await expect(readBatch('', [item], signal)).rejects.toThrow('LIMIT_EXCEEDED');
  }
  await expect(readBatch('absent', [{ blob, size: 67_108_864 }, entry], signal)).rejects.toMatchObject({
    message: 'LIMIT_EXCEEDED', limit: { resource: 'Source files', unit: 'bytes', actual: 67_108_865, maximum: 67_108_864 },
  });
  await expect(readBatch('', Array(5001).fill(entry), signal)).rejects.toMatchObject({
    message: 'LIMIT_EXCEEDED', limit: { resource: 'Source files', unit: 'items', actual: 5001, maximum: 5000 },
  });
  await expect(listTree('', 'HEAD', signal)).rejects.toThrow('Invalid object');
  expect(() => decodeBatch(Buffer.from('wrong\n'), [entry])).toThrow('Invalid Git batch');
  expect(() => decodeBatch(Buffer.from(`${blob} blob 1\nx\ntrailing`), [entry])).toThrow('Unexpected Git data');
});

it('accepts 100,000 long paths and counts all additional entries even when they are not regular files', async () => {
  const { owner, cache, git, root } = fixture();
  const signal = new AbortController().signal;
  const objects = cache.bind(owner, 'id', 1);
  const tree = (input: string) => execFileSync('git', ['mktree'], { cwd: root, input, encoding: 'utf8' }).trim();
  const blob = git('rev-parse', 'HEAD:README.md');
  const leaf = tree(Array.from({ length: 1000 }, (_, i) => `100644 blob ${blob}\tfile-${i}.txt\n`).join(''));
  const prefix = 'd'.repeat(140);
  const paths = Array.from({ length: 100 }, (_, i) => `040000 tree ${leaf}\t${prefix}-${i}\n`).join('');
  function publish(input: string) {
    const commit = git('commit-tree', tree(input), '-p', 'HEAD', '-m', 'long paths');
    git('update-ref', 'refs/heads/main', commit);
    return commit;
  }
  const files = await objects.list(publish(paths), signal);
  expect(files).toHaveLength(100_000);
  expect(files[0]).toEqual({ blob, path: `${prefix}-0/file-0.txt`, size: 6 });
  const over = publish(`${paths}120000 blob ${blob}\tlink\n120000 blob ${blob}\tother\n`);
  await expect(objects.list(over, signal)).rejects.toMatchObject({
    message: 'LIMIT_EXCEEDED', limit: { resource: 'Source entries', unit: 'items', actual: 100_002, maximum: 100_000 },
  });
  expect(cache.status(owner, 'id').state).toBe('ready');
});

it('never sends a GitHub credential over local transport, including on publication', async () => {
  const { owner, root, dir, binding, git } = fixture();
  let authenticated = true;
  const cache = createGitHubCache(dir, () => binding, async () => authenticated ? 'synthetic' : undefined);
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
});

it('does not expose preloaded bytes after grant revocation or cancellation', async () => {
  const { owner, cache, git, revoke } = fixture();
  const objects = cache.bind(owner, 'id', 1);
  const reader = githubSource('12', async () => { throw new Error('Unexpected REST read'); }, objects);
  const pin = { repositoryId: '12', ref: 'refs/heads/main', commit: git('rev-parse', 'HEAD') };
  const signal = new AbortController().signal;
  const files = await reader.list(pin, signal);
  await reader.preload!(files, signal);
  await expect(reader.read(pin, files[0]!, AbortSignal.abort())).rejects.toThrow();
  revoke();
  await expect(reader.read(pin, files[0]!, signal)).rejects.toThrow('ACCESS_DENIED');
});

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
  await expect(objects.seed(join(root, 'run'), 'ignored', root, signal)).rejects.toThrow();
  await expect(objects.seed(join(root, 'run'), 'main', root, AbortSignal.abort())).rejects.toThrow();
  expect(existsSync(join(root, 'run'))).toBe(false);
  expect(readdirSync(root).some(name => name.startsWith('.factory-seed-'))).toBe(false);
  const index = await objects.publish({ ...old, source: git('rev-parse', 'HEAD') });
  await expect(objects.list(index, signal)).rejects.toThrow('SOURCE_CHANGED');
  await expect(objects.list('0'.repeat(40), signal)).rejects.toThrow('LOCAL_GIT_UNAVAILABLE');
  git('switch', '-q', 'software-factory-information');
  await expect(cache.prepare(owner, 'id')).rejects.toThrow('SOURCE_CHANGED');
});

it('stops a retiring binding while live verification is in flight', async () => {
  const { dir, owner, binding } = fixture();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const cache = createGitHubCache(dir, () => binding, async () => {
    started.resolve();
    await release.promise;
    return undefined;
  });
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
});

it('does not retain a missing copy as ready and rejects an alternate object store', async () => {
  const { cache, owner, local, root } = fixture();
  await cache.prepare(owner, 'id');
  writeFileSync(join(local(), 'objects', 'info', 'alternates'), root);
  await expect(cache.prepare(owner, 'id')).rejects.toThrow('UNSAFE_CACHE');
  await cache.retire('id');
  await cache.prepare(owner, 'id');
  rmSync(local(), { recursive: true });
  expect(cache.status(owner, 'id').state).toBe('idle');
});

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
});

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
});

it('rejects a renamed source at the same commit before dispatch, and rejects untrusted pack inputs', async () => {
  const { cache, owner, git } = fixture();
  const objects = cache.bind(owner, 'id', 1);
  const source = git('rev-parse', 'HEAD');
  const candidate = { source, parent: null, author: 'Fixture', message: 'index', files: new Map([['manifest.json', '{}']]) };
  await cache.prepare(owner, 'id');
  await expect(objects.publish({ ...candidate, author: 'wrong\nname' })).rejects.toThrow('Invalid commit');
  await expect(objects.publish({ ...candidate, files: new Map([['other', '']]) })).rejects.toThrow('Invalid index path');
  await expect(objects.publish({ ...candidate, files: new Map([['schema.json', 'x'.repeat(4194305)]]) })).rejects.toThrow('LIMIT_EXCEEDED');
  const large = new Map(Array.from({ length: 16 }, (_, i) => [`records/${String(i).padStart(4, '0')}.json`, 'x'.repeat(4194304)]));
  large.set('manifest.json', 'x');
  await expect(objects.publish({ ...candidate, files: large })).rejects.toMatchObject({
    limit: { resource: 'Index', actual: 67_108_865, maximum: 67_108_864, unit: 'bytes' },
  });
  git('branch', '-m', 'trunk');
  const dispatch = vi.fn();
  await expect(objects.publish({ ...candidate, dispatch })).rejects.toThrow('SOURCE_CHANGED');
  expect(dispatch).not.toHaveBeenCalled();
});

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
});
it('prepares the exact default branch including trailing non-ASCII whitespace', async () => {
  const { owner, cache, git, local } = fixture();
  git('branch', '-m', 'reviewed\u00a0');
  await cache.prepare(owner, 'id');
  expect(git('--git-dir', local(), 'rev-parse', '--verify', 'refs/heads/reviewed\u00a0')).toBe(git('rev-parse', 'HEAD'));
});

it('coalesces preparation, follows the default branch and fetches the optional information ref only', async () => {
  const { git, root, local, cache, owner, checks } = fixture();
  const first = git('rev-parse', 'HEAD');
  git('branch', 'software-factory-information');
  await Promise.all([cache.prepare(owner, 'id'), cache.prepare(owner, 'id')]);
  expect(checks()).toBe(1);
  expect(cache.status(owner, 'id')).toMatchObject({ state: 'ready', information: 'ready' });
  expect(git('--git-dir', local(), 'for-each-ref', '--format=%(refname)').split('\n')).toEqual([
    'refs/heads/main', 'refs/heads/software-factory-information',
  ]);
  git('branch', '-D', 'software-factory-information');
  writeFileSync(join(root, 'README.md'), 'second\n');
  git('commit', '-qam', 'second');
  await cache.prepare(owner, 'id');
  expect(cache.status(owner, 'id')).toMatchObject({ state: 'ready', information: 'absent' });
  expect(git('--git-dir', local(), 'rev-parse', 'main^')).toBe(first);
  expect(git('--git-dir', local(), 'for-each-ref', '--format=%(refname)')).toBe('refs/heads/main');
  const objects = cache.bind(owner, 'id', 1);
  const signal = new AbortController().signal;
  const files = await objects.list(git('rev-parse', 'HEAD'), signal);
  expect(files).toHaveLength(1);
  expect((await objects.batch(files, signal))[0]?.toString()).toBe('second\n');
  await cache.retire('id');
  expect(readdirSync(join(root, 'repositories'))).toEqual([]);
});

it('rejects cache reuse after config edits or a changed binding', async () => {
  const { cache, local, owner, revoke } = fixture();
  await cache.prepare(owner, 'id');
  appendFileSync(join(local(), 'config'), '\n[remote "extra"]\nurl = unexpected\n');
  await expect(cache.prepare(owner, 'id')).rejects.toThrow();
  expect(cache.status(owner, 'id').state).toBe('failed');
  revoke();
  expect(() => cache.bind(owner, 'id', 1)).toThrow();
});

it('rejects a missing bare HEAD instead of discovering an enclosing checkout', async () => {
  const { cache, owner, local, git } = fixture();
  await cache.prepare(owner, 'id');
  rmSync(join(local(), 'HEAD'));
  expect(() => checkCache(local())).toThrow('UNSAFE_CACHE');
  await expect(cache.prepare(owner, 'id')).rejects.toThrow('UNSAFE_CACHE');
  expect(git('branch', '--list', 'ignored')).toBe('ignored');
});

it('rejects a substituted blob of the same size and repairs it on refresh', async () => {
  const { cache, owner, local, git } = fixture();
  const signal = new AbortController().signal;
  const objects = cache.bind(owner, 'id', 1);
  const pinned = await objects.list(git('rev-parse', 'HEAD'), signal);
  const blob = git('rev-parse', 'HEAD:README.md');
  const pack = join(local(), 'objects', 'pack');
  const bytes = readFileSync(join(pack, readdirSync(pack).find(name => name.endsWith('.pack'))!));
  for (const name of readdirSync(pack)) rmSync(join(pack, name));
  execFileSync('git', ['--git-dir', local(), 'unpack-objects'], { input: bytes });
  const folder = join(local(), 'objects', blob.slice(0, 2));
  rmSync(join(folder, blob.slice(2)), { force: true });
  writeFileSync(join(folder, blob.slice(2)), deflateSync('blob 6\0other\n'));
  expect(() => decodeBatch(Buffer.from(`${blob} blob 6\nother\n\n`), pinned)).toThrow('Invalid Git blob');
  await expect(objects.batch(pinned, signal)).rejects.toThrow('CACHE_UNAVAILABLE');
  await cache.prepare(owner, 'id');
  expect((await objects.batch(pinned, signal))[0]?.toString()).toBe('first\n');
});

it('rebuilds an owned copy whose advertised tip lost its object pack', async () => {
  const { cache, owner, local, git } = fixture();
  await cache.prepare(owner, 'id');
  const signal = new AbortController().signal;
  const objects = cache.bind(owner, 'id', 1);
  const source = git('rev-parse', 'HEAD');
  const pinned = await objects.list(source, signal);
  const pack = join(local(), 'objects', 'pack');
  for (const name of readdirSync(pack)) rmSync(join(pack, name));
  await expect(objects.batch(pinned, signal)).rejects.toThrow('CACHE_UNAVAILABLE');
  expect(cache.status(owner, 'id').state).toBe('failed');
  await cache.prepare(owner, 'id');
  expect((await objects.batch(pinned, signal))[0]?.toString()).toBe('first\n');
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
  const next = createGitHubCache(dir, () => undefined, async () => undefined);
  await next.sweep(owner, []);
  expect(readdirSync(dir).sort()).toEqual([foreign, 'other']);
  await next.close();
});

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
  await expect(objects.readTree(source)).rejects.toThrow('CACHE_UNAVAILABLE');
  await expect(objects.readTree(head)).rejects.toThrow('HEAD_CHANGED');
  rmSync(lock);
  git('branch', '-D', branch);
  await expect(objects.readTree(head)).rejects.toThrow('HEAD_CHANGED');
  expect(cache.status(owner, 'id').information).toBe('absent');
});

it('seeds a private source-only clone that survives eviction without alternates', async () => {
  const { cache, owner, git, root } = fixture();
  git('branch', 'software-factory-information');
  const run = join(root, 'run');
  const objects = cache.bind(owner, 'id', 1);
  expect(await objects.seed(run, 'main', root)).toBe(true);
  const pack = join(run, '.git', 'objects', 'pack');
  const packs = readdirSync(pack).filter(name => name.endsWith('.pack'));
  expect(packs.length).toBeGreaterThan(0);
  for (const name of packs) expect(statSync(join(pack, name)).nlink).toBe(1);
  await cache.retire('id');
  expect(git('-C', run, 'rev-parse', 'origin/main')).toBe(git('rev-parse', 'HEAD'));
  expect(git('-C', run, 'remote', 'get-url', 'origin')).toBe(root);
  expect(git('-C', run, 'branch', '-a')).not.toContain('information');
  expect(readdirSync(join(run, '.git', 'objects', 'info'))).not.toContain('alternates');
  git('-C', run, 'fsck', '--full');
});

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
});
