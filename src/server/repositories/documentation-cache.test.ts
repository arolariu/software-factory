import { type BigIntStats, chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createRepositoryDocumentationCache, type RepositoryDocumentationSource } from './documentation-cache.js';

type AnyFn = (...args: unknown[]) => unknown;
const fsMocks = vi.hoisted(() => ({
  lstat: undefined as AnyFn | undefined,
  open: undefined as AnyFn | undefined,
  opendir: undefined as AnyFn | undefined,
  realpath: undefined as AnyFn | undefined,
  actual: {} as { lstat: AnyFn; open: AnyFn; opendir: AnyFn; realpath: AnyFn },
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  fsMocks.actual = {
    lstat: actual.lstat as AnyFn,
    open: actual.open as AnyFn,
    opendir: actual.opendir as AnyFn,
    realpath: actual.realpath as AnyFn,
  };
  return {
    ...actual,
    lstat: (...args: unknown[]) => (fsMocks.lstat ?? fsMocks.actual.lstat)(...args),
    open: (...args: unknown[]) => (fsMocks.open ?? fsMocks.actual.open)(...args),
    opendir: (...args: unknown[]) => (fsMocks.opendir ?? fsMocks.actual.opendir)(...args),
    realpath: (...args: unknown[]) => (fsMocks.realpath ?? fsMocks.actual.realpath)(...args),
  };
});

let root: string;
let source: RepositoryDocumentationSource;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'factory-documentation-cache-'));
  source = { connectionId: 'connection-1', repositoryId: 'repository-1', revision: 'rev-1', workingCopyPath: root };
});

afterEach(() => {
  fsMocks.lstat = undefined;
  fsMocks.open = undefined;
  fsMocks.opendir = undefined;
  fsMocks.realpath = undefined;
  rmSync(root, { recursive: true, force: true });
});

function write(path: string, value: string | Uint8Array) {
  const target = join(root, path);
  mkdirSync(join(target, '..'), { recursive: true });
  writeFileSync(target, value);
}

it('discovers and fingerprints only supported text in docs, adrs, and docs/adr', async () => {
  write('docs/guide.md', '# Guide\n\nRepository guidance.');
  write('docs/nested/runbook.rst', 'Runbook\n=======\n\nSteps.');
  write('docs/nested/reference.rst', 'Reference\n*********\n\nDetails.');
  write('docs/reference.adoc', '= Reference\n\nContent.');
  write('docs/adr/0001.md', '# Use two runtimes\n\nDecision.');
  write('adrs/0002.txt', 'ADR heading\n\nAnother decision.');
  write('docs/.hidden.md', '# Hidden');
  write('docs/source.ts', 'export const secret = true;');
  write('README.md', '# Outside docs');
  write('src/private.md', '# Outside docs');

  const result = await createRepositoryDocumentationCache().index(source);

  expect(result.cache).toBe('miss');
  expect(result.entries.map(({ path }) => path)).toEqual([
    'adrs/0002.txt',
    'docs/adr/0001.md',
    'docs/guide.md',
    'docs/nested/reference.rst',
    'docs/nested/runbook.rst',
    'docs/reference.adoc',
  ]);
  expect(result.entries.map(({ kind }) => kind)).toEqual(['adr', 'adr', 'docs', 'docs', 'docs', 'docs']);
  expect(result.entries[2]).toMatchObject({
    path: 'docs/guide.md',
    title: 'Guide',
    excerpt: '# Guide\n\nRepository guidance.',
    depth: 1,
  });
  expect(result.entries.find(({ path }) => path === 'docs/nested/runbook.rst')?.title).toBe('Runbook');
  expect(result.entries.find(({ path }) => path === 'docs/nested/reference.rst')?.title).toBe('Reference');
  expect(result.entries.find(({ path }) => path === 'docs/reference.adoc')?.title).toBe('Reference');
  expect(result.entries.every(({ fingerprint }) => /^[a-f0-9]{64}$/.test(fingerprint))).toBe(true);
});

it('ignores links, binaries, and oversized or malformed files without throwing', async () => {
  const outside = join(root, 'outside.md');
  writeFileSync(outside, '# Outside');
  mkdirSync(join(root, 'docs'));
  symlinkSync(outside, join(root, 'docs', 'linked.md'));
  symlinkSync(join(root, 'docs'), join(root, 'adrs'));
  write('docs/binary.md', new Uint8Array([0x23, 0, 0x41]));
  write('docs/invalid.md', new Uint8Array([0xc3, 0x28]));
  write('docs/control.md', new Uint8Array([0x01, 0x02, 0x03]));
  write('docs/oversized.md', 'x'.repeat(65));
  write('docs/valid.txt', 'valid');

  const result = await createRepositoryDocumentationCache({ maxFileBytes: 32 }).index(source);

  expect(result.entries.map(({ path }) => path)).toEqual(['docs/valid.txt']);
  expect(result.cache).toBe('miss');
});

it('does not follow a linked docs ancestor when discovering compatibility ADRs', async () => {
  write('src/adr/private.md', '# Not documentation');
  write('adrs/public.md', '# Allowed decision');
  symlinkSync(join(root, 'src'), join(root, 'docs'), 'dir');

  const result = await createRepositoryDocumentationCache().index(source);

  expect(result.entries.map(({ path }) => path)).toEqual(['adrs/public.md']);
});

it('returns an unavailable empty index when an allowed root or file is unreadable', async () => {
  mkdirSync(join(root, 'docs'));
  write('docs/valid.txt', 'valid');
  chmodSync(join(root, 'docs', 'valid.txt'), 0);

  try {
    const result = await createRepositoryDocumentationCache().index(source);
    if (process.platform === 'win32' || process.getuid?.() === 0) return;
    expect(result).toMatchObject({ entries: [], cache: 'unavailable' });
  } finally {
    chmodSync(join(root, 'docs', 'valid.txt'), 0o600);
  }
});

it('returns an unavailable empty index for missing, non-directory, empty, and over-limit trees', async () => {
  const cache = createRepositoryDocumentationCache({ maxFiles: 2, maxTotalBytes: 12, maxDepth: 1 });
  const missing = await cache.index({ ...source, workingCopyPath: join(root, 'missing') });
  expect(missing).toEqual({ entries: [], cache: 'unavailable', durationMs: expect.any(Number) });

  const empty = await cache.index(source);
  expect(empty.cache).toBe('miss');
  expect(empty.entries).toEqual([]);

  write('not-a-directory', 'file');
  await expect(cache.index({ ...source, workingCopyPath: join(root, 'not-a-directory') }))
    .resolves.toMatchObject({ entries: [], cache: 'unavailable' });

  write('docs/a.md', '1234567');
  write('docs/b.md', '1234567');
  await expect(cache.index({ ...source, revision: 'too-many-bytes' }))
    .resolves.toMatchObject({ entries: [], cache: 'unavailable' });
  rmSync(join(root, 'docs', 'b.md'));
  write('docs/c.md', 'c');
  write('docs/d.md', 'd');
  await expect(cache.index({ ...source, revision: 'too-many-files' }))
    .resolves.toMatchObject({ entries: [], cache: 'unavailable' });
});

it('caps traversal depth and preserves deterministic normalized paths', async () => {
  write('docs/top.md', 'top');
  write('docs/one/two.md', 'two');
  write('docs/one/two/too-deep.md', 'deep');

  const result = await createRepositoryDocumentationCache({ maxDepth: 1 }).index(source);

  expect(result.entries.map(({ path }) => path)).toEqual(['docs/one/two.md', 'docs/top.md']);
});

it('bounds directory enumeration before sorting unsupported or nested entries', async () => {
  write('docs/a.md', 'a');
  write('docs/b.ts', 'b');
  write('docs/c.md', 'c');

  await expect(createRepositoryDocumentationCache({
    maxFiles: 10,
    maxDirectoryEntries: 2,
  }).index(source)).resolves.toMatchObject({ entries: [], cache: 'unavailable' });
});

it('reuses the index for unchanged metadata and invalidates on revision, file change, and refresh', async () => {
  write('docs/guide.md', '# Guide\n\nFirst.');
  const cache = createRepositoryDocumentationCache();
  const first = await cache.index(source);
  const hit = await cache.index(source);

  expect(hit.cache).toBe('hit');
  expect(hit.entries).toBe(first.entries);

  write('docs/guide.md', '# Changed\n\nSecond.');
  const changed = await cache.index(source);
  expect(changed.cache).toBe('miss');
  expect(changed.entries[0]?.title).toBe('Changed');
  expect(changed.entries[0]?.fingerprint).not.toBe(first.entries[0]?.fingerprint);

  const revisionChanged = await cache.index({ ...source, revision: 'rev-2' });
  expect(revisionChanged.cache).toBe('miss');
  const revisionHit = await cache.index({ ...source, revision: 'rev-2' });
  expect(revisionHit.cache).toBe('hit');

  cache.invalidate('connection-1', 'repository-1');
  await expect(cache.index({ ...source, revision: 'rev-2' })).resolves.toMatchObject({ cache: 'miss' });
  cache.invalidate('connection-1');
  await expect(cache.index({ ...source, revision: 'rev-2' })).resolves.toMatchObject({ cache: 'miss' });
});

it('does not repopulate an invalidated cache from an older in-flight index', async () => {
  for (let index = 0; index < 50; index++) write(`docs/file-${index}.md`, `# File ${index}`);
  const cache = createRepositoryDocumentationCache({ deadlineMs: 10_000 });
  const pending = cache.index(source);
  cache.invalidate(source.connectionId, source.repositoryId);

  await expect(pending).resolves.toMatchObject({ cache: 'unavailable' });
  await expect(cache.index(source)).resolves.toMatchObject({ cache: 'miss' });
});

it('keeps repository caches isolated by connection and repository identity', async () => {
  write('docs/guide.md', '# Guide');
  const cache = createRepositoryDocumentationCache();

  await expect(cache.index(source)).resolves.toMatchObject({ cache: 'miss' });
  await expect(cache.index({ ...source, connectionId: 'connection-2' })).resolves.toMatchObject({ cache: 'miss' });
  await expect(cache.index({ ...source, repositoryId: 'repository-2' })).resolves.toMatchObject({ cache: 'miss' });
  await expect(cache.index(source)).resolves.toMatchObject({ cache: 'hit' });
});

it('falls back cleanly on cancellation and the retrieval deadline', async () => {
  write('docs/guide.md', '# Guide');
  const aborted = new AbortController();
  aborted.abort();
  await expect(createRepositoryDocumentationCache().index(source, aborted.signal))
    .resolves.toMatchObject({ entries: [], cache: 'unavailable' });

  for (let index = 0; index < 500; index++) write(`docs/file-${index}.md`, `# File ${index}`);
  const timed = await createRepositoryDocumentationCache({ maxFiles: 600, deadlineMs: 1 }).index(source);
  expect(timed).toMatchObject({ entries: [], cache: 'unavailable' });
});

it('cancels an active file read, closes its handle, and rebuilds on the next request', async () => {
  write('docs/guide.md', '# Guide');
  write('docs/other.md', '# Other');
  const abort = new AbortController();
  let activeReadsStarted!: () => void;
  const readsStarted = new Promise<void>((resolve) => { activeReadsStarted = resolve; });
  let closesStarted!: () => void;
  const allClosesStarted = new Promise<void>((resolve) => { closesStarted = resolve; });
  let releaseCloses!: () => void;
  const closeRelease = new Promise<void>((resolve) => { releaseCloses = resolve; });
  let blockRead = true;
  let readCount = 0;
  let closeCount = 0;
  const closes: ReturnType<typeof vi.fn>[] = [];
  const cache = createRepositoryDocumentationCache({
    readConcurrency: 2,
    openFile: async (path) => {
      const handle = await open(path);
      if (!blockRead) return handle;
      const close = vi.fn(async () => {
        closeCount++;
        if (closeCount === 2) closesStarted();
        await closeRelease;
        await handle.close();
      });
      closes.push(close);
      return {
        stat: (input) => handle.stat(input),
        read: async (buffer) => {
          readCount++;
          if (readCount === 2) activeReadsStarted();
          await new Promise(() => {});
          return { bytesRead: 0, buffer };
        },
        close,
      };
    },
  });

  const pending = cache.index(source, abort.signal);
  await readsStarted;
  abort.abort();
  await allClosesStarted;

  await expect(pending).resolves.toMatchObject({ entries: [], cache: 'unavailable' });
  expect(closes).toHaveLength(2);
  for (const close of closes) expect(close).toHaveBeenCalledTimes(1);

  releaseCloses();
  await Promise.resolve();
  blockRead = false;
  await expect(cache.index(source)).resolves.toMatchObject({
    cache: 'miss',
    entries: [
      expect.objectContaining({ path: 'docs/guide.md', title: 'Guide' }),
      expect.objectContaining({ path: 'docs/other.md', title: 'Other' }),
    ],
  });
});

it('handles plain asciidoc, horizontal rules, combined file limits, and selective connection invalidation', async () => {
  write('docs/plain.adoc', 'Plain asciidoc without title.');
  write('docs/rule.md', 'Intro\n\n---\n\n# Real Heading');
  write('adrs/0001.md', '# Decision');

  const cache = createRepositoryDocumentationCache();
  const indexed = await cache.index(source);
  expect(indexed.entries.map(({ path, title }) => [path, title])).toEqual([
    ['adrs/0001.md', 'Decision'],
    ['docs/plain.adoc', null],
    ['docs/rule.md', 'Real Heading'],
  ]);

  await expect(createRepositoryDocumentationCache({ maxFiles: 2 }).index(source))
    .resolves.toMatchObject({ entries: [], cache: 'unavailable' });

  const otherSource = { ...source, connectionId: 'connection-2' };
  expect((await cache.index(otherSource)).cache).toBe('miss');
  cache.invalidate(source.connectionId);
  expect((await cache.index(otherSource)).cache).toBe('hit');
  expect((await cache.index(source)).cache).toBe('miss');
});

it('handles read-time TOCTOU changes, missing/loop/permission errors, and close failures', async () => {
  write('docs/guide.md', '# Guide');

  // Opened path escapes root after open
  let realpathCalls = 0;
  fsMocks.realpath = async (target: unknown, ...rest: unknown[]) => {
    const resolved = await fsMocks.actual.realpath(target, ...rest) as string;
    if (String(target).endsWith('guide.md') && ++realpathCalls === 2) return resolve(root, '..', 'outside.md');
    return resolved;
  };
  await expect(createRepositoryDocumentationCache().index(source)).resolves.toMatchObject({ cache: 'miss', entries: [] });
  fsMocks.realpath = undefined;

  // fstat inode mismatch skips candidate
  const inodeChanged = createRepositoryDocumentationCache({
    openFile: async (path) => {
      const handle = await open(path);
      return {
        stat: async (opts) => {
          const stats = await handle.stat(opts);
          return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { ino: stats.ino + 1n });
        },
        read: (b, o, l, p) => handle.read(b, o, l, p),
        close: () => handle.close(),
      };
    },
  });
  await expect(inodeChanged.index(source)).resolves.toMatchObject({ cache: 'miss', entries: [] });

  // File grows past maxFileBytes during read
  const grewDuringRead = createRepositoryDocumentationCache({
    maxFileBytes: 16,
    openFile: async (path) => {
      const handle = await open(path);
      return {
        stat: (opts) => handle.stat(opts),
        read: async (buffer, offset, length) => {
          buffer.fill(0x61, offset, offset + length);
          return { bytesRead: length, buffer };
        },
        close: () => handle.close(),
      };
    },
  });
  await expect(grewDuringRead.index(source)).resolves.toMatchObject({ cache: 'miss', entries: [] });

  // ENOENT and ELOOP skip the file; EACCES makes the index unavailable
  for (const code of ['ENOENT', 'ELOOP']) {
    const skipped = createRepositoryDocumentationCache({
      openFile: async () => { throw Object.assign(new Error(code), { code }); },
    });
    await expect(skipped.index(source)).resolves.toMatchObject({ cache: 'miss', entries: [] });
  }
  const denied = createRepositoryDocumentationCache({
    openFile: async () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); },
  });
  await expect(denied.index(source)).resolves.toMatchObject({ cache: 'unavailable', entries: [] });

  // Handle close rejects cleanly
  const closeRejects = createRepositoryDocumentationCache({
    openFile: async (path) => {
      const handle = await open(path);
      return {
        stat: (opts) => handle.stat(opts),
        read: (b, o, l, p) => handle.read(b, o, l, p),
        close: async () => {
          await handle.close();
          throw new Error('close failed');
        },
      };
    },
  });
  await expect(closeRejects.index(source)).resolves.toMatchObject({
    cache: 'miss',
    entries: [expect.objectContaining({ path: 'docs/guide.md' })],
  });

  // Abort while boundedClose is awaiting close()
  const closeAbort = new AbortController();
  let closeStarted!: () => void;
  const closingStarted = new Promise<void>((resolve) => { closeStarted = resolve; });
  let releaseClose!: () => void;
  const closeReleased = new Promise<void>((resolve) => { releaseClose = resolve; });
  const closeAborted = createRepositoryDocumentationCache({
    openFile: async (path) => {
      const handle = await open(path);
      return {
        stat: (opts) => handle.stat(opts),
        read: (b, o, l, p) => handle.read(b, o, l, p),
        close: async () => {
          closeStarted();
          await closeReleased;
          await handle.close();
        },
      };
    },
  });
  const pendingClose = closeAborted.index(source, closeAbort.signal);
  await closingStarted;
  closeAbort.abort();
  await expect(pendingClose).resolves.toMatchObject({ cache: 'unavailable', entries: [] });
  releaseClose();
});

it('cleans up late opens, late opendirs, and directory close errors on abort or failure', async () => {
  write('docs/guide.md', '# Guide');

  // Late-resolved open whose close() rejects
  let resolveOpen!: (handle: { close: () => Promise<void> }) => void;
  let openEntered!: () => void;
  const openCalled = new Promise<void>((resolve) => { openEntered = resolve; });
  fsMocks.open = () => {
    openEntered();
    return new Promise((resolve) => { resolveOpen = resolve; });
  };
  const abortOpenResolve = new AbortController();
  const pendingOpenResolve = createRepositoryDocumentationCache().index(source, abortOpenResolve.signal);
  await openCalled;
  abortOpenResolve.abort();
  await expect(pendingOpenResolve).resolves.toMatchObject({ cache: 'unavailable', entries: [] });
  resolveOpen({ close: () => Promise.reject(new Error('late close failed')) });

  // Late-rejected open after abort
  let rejectOpen!: (reason: Error) => void;
  let openRejectEntered!: () => void;
  const openRejectCalled = new Promise<void>((resolve) => { openRejectEntered = resolve; });
  fsMocks.open = () => {
    openRejectEntered();
    return new Promise((_resolve, reject) => { rejectOpen = reject; });
  };
  const abortOpenReject = new AbortController();
  const pendingOpenReject = createRepositoryDocumentationCache().index(source, abortOpenReject.signal);
  await openRejectCalled;
  abortOpenReject.abort();
  await expect(pendingOpenReject).resolves.toMatchObject({ cache: 'unavailable', entries: [] });
  rejectOpen(new Error('late open failed'));
  fsMocks.open = undefined;

  // Late-resolved opendir whose close() rejects
  let resolveOpendir!: (dir: { close: () => Promise<void> }) => void;
  let opendirEntered!: () => void;
  const opendirCalled = new Promise<void>((resolve) => { opendirEntered = resolve; });
  fsMocks.opendir = () => {
    opendirEntered();
    return new Promise((resolve) => { resolveOpendir = resolve; });
  };
  const abortDirResolve = new AbortController();
  const pendingDirResolve = createRepositoryDocumentationCache().index(source, abortDirResolve.signal);
  await opendirCalled;
  abortDirResolve.abort();
  await expect(pendingDirResolve).resolves.toMatchObject({ cache: 'unavailable', entries: [] });
  resolveOpendir({ close: () => Promise.reject(new Error('late dir close failed')) });

  // Late-rejected opendir after abort
  let rejectOpendir!: (reason: Error) => void;
  let opendirRejectEntered!: () => void;
  const opendirRejectCalled = new Promise<void>((resolve) => { opendirRejectEntered = resolve; });
  fsMocks.opendir = () => {
    opendirRejectEntered();
    return new Promise((_resolve, reject) => { rejectOpendir = reject; });
  };
  const abortDirReject = new AbortController();
  const pendingDirReject = createRepositoryDocumentationCache().index(source, abortDirReject.signal);
  await opendirRejectCalled;
  abortDirReject.abort();
  await expect(pendingDirReject).resolves.toMatchObject({ cache: 'unavailable', entries: [] });
  rejectOpendir(new Error('late opendir failed'));

  // readDirectoryNames finally swallows directory.close() rejection
  fsMocks.opendir = async () => ({
    read: async () => null,
    close: () => Promise.reject(new Error('dir close failed')),
  });
  await expect(createRepositoryDocumentationCache().index(source)).resolves.toMatchObject({ cache: 'miss', entries: [] });
  await new Promise((resolve) => setTimeout(resolve, 0));
});

it('handles discovery TOCTOU escapes, root identity changes, and stat failures', async () => {
  write('docs/guide.md', '# Guide');
  write('docs/gone.md', '# Gone');

  // Root lstat non-missing error returns unavailable
  fsMocks.lstat = async () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); };
  await expect(createRepositoryDocumentationCache().index(source)).resolves.toMatchObject({ cache: 'unavailable', entries: [] });

  // Root identity changes between lstat(workingCopyPath) and lstat(root)
  let rootStatCalls = 0;
  fsMocks.lstat = async (target: unknown, ...rest: unknown[]) => {
    const stats = await fsMocks.actual.lstat(target, ...rest) as BigIntStats;
    if (String(target) === root && ++rootStatCalls === 2) {
      return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { ino: stats.ino + 1n });
    }
    return stats;
  };
  await expect(createRepositoryDocumentationCache().index(source)).resolves.toMatchObject({ cache: 'unavailable', entries: [] });

  // Non-missing lstat failure on docs (hits both docs and docs/adr parent lstat checks)
  fsMocks.lstat = async (target: unknown, ...rest: unknown[]) => {
    if (String(target) === resolve(root, 'docs')) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    return fsMocks.actual.lstat(target, ...rest);
  };
  await expect(createRepositoryDocumentationCache().index(source)).resolves.toMatchObject({ cache: 'unavailable', entries: [] });

  // Child lstat ENOENT skips file; EACCES returns unavailable
  fsMocks.lstat = async (target: unknown, ...rest: unknown[]) => {
    if (String(target).endsWith('gone.md')) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return fsMocks.actual.lstat(target, ...rest);
  };
  await expect(createRepositoryDocumentationCache().index(source)).resolves.toMatchObject({
    cache: 'miss',
    entries: [expect.objectContaining({ path: 'docs/guide.md' })],
  });

  fsMocks.lstat = async (target: unknown, ...rest: unknown[]) => {
    if (String(target).endsWith('gone.md')) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    return fsMocks.actual.lstat(target, ...rest);
  };
  await expect(createRepositoryDocumentationCache().index(source)).resolves.toMatchObject({ cache: 'unavailable', entries: [] });
  fsMocks.lstat = undefined;

  // Resolved directory escapes root
  fsMocks.realpath = async (target: unknown, ...rest: unknown[]) => {
    if (String(target) === resolve(root, 'docs')) return resolve(root, '..', 'outside');
    return fsMocks.actual.realpath(target, ...rest);
  };
  await expect(createRepositoryDocumentationCache().index(source)).resolves.toMatchObject({ cache: 'miss', entries: [] });

  // Resolved file escapes root during discovery
  fsMocks.realpath = async (target: unknown, ...rest: unknown[]) => {
    if (String(target).endsWith('guide.md')) return resolve(root, '..', 'outside.md');
    return fsMocks.actual.realpath(target, ...rest);
  };
  await expect(createRepositoryDocumentationCache().index(source)).resolves.toMatchObject({
    cache: 'miss',
    entries: [expect.objectContaining({ path: 'docs/gone.md' })],
  });
  fsMocks.realpath = undefined;

  // Malicious absolute entry name resolving outside root is skipped
  fsMocks.opendir = async (target: unknown, ...rest: unknown[]) => {
    if (String(target) === resolve(root, 'docs')) {
      const entries = [{ name: resolve(root, '..', 'outside.md') }, { name: 'guide.md' }];
      let index = 0;
      return {
        read: async () => entries[index++] ?? null,
        close: async () => {},
      };
    }
    return fsMocks.actual.opendir(target, ...rest);
  };
  await expect(createRepositoryDocumentationCache().index(source)).resolves.toMatchObject({
    cache: 'miss',
    entries: [expect.objectContaining({ path: 'docs/guide.md' })],
  });
});
