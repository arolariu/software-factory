import {
  chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createRepositoryDocumentationCache, type RepositoryDocumentationSource } from './documentation-cache.js';

let root: string;
let source: RepositoryDocumentationSource;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'factory-documentation-cache-'));
  source = { connectionId: 'connection-1', repositoryId: 'repository-1', revision: 'rev-1', workingCopyPath: root };
});

afterEach(() => {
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
  const cache = createRepositoryDocumentationCache();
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
