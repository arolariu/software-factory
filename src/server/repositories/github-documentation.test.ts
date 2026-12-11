import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createGitHubDocumentation } from './github-documentation.js';
import { selectRepositoryDocumentation } from './documentation-selection.js';

const source = { connectionId: 'connection', repositoryId: '123', host: 'github.com' };
const root = '1'.repeat(40);
const docs = '2'.repeat(40);
const adr = '3'.repeat(40);
const adrs = '4'.repeat(40);
const commit = '5'.repeat(40);
const rootAdr = '6'.repeat(40);

function blob(text: string | Uint8Array) {
  const bytes = typeof text === 'string' ? Buffer.from(text) : Buffer.from(text);
  const sha = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  return { sha, size: bytes.length, encoding: 'base64', content: bytes.toString('base64') };
}
const guide = blob('# Deployment\n\nUse the release process.');
const decision = blob('# Release decision\n\nDeploy carefully.');
const other = blob('= Architecture\n\nRelease design.');
const file = (path: string, value: ReturnType<typeof blob>, mode = '100644') =>
  ({ path, mode, type: 'blob', sha: value.sha, size: value.size });
const dir = (path: string, sha: string) => ({ path, sha, mode: '040000', type: 'tree' });
const tree = (sha: string, items: unknown[]) => ({ sha, tree: items, truncated: false });

function fixture() {
  const data = new Map<string, unknown>([
    ['', { id: 123, default_branch: 'main' }],
    ['/commits/main', { sha: commit, commit: { tree: { sha: root } } }],
    [`/git/trees/${root}`, tree(root, [dir('docs', docs), dir('adr', rootAdr), dir('adrs', adrs), dir('private', adr)])],
    [`/git/trees/${docs}`, tree(docs, [file('guide.md', guide), dir('adr', adr),
      file('linked.md', guide, '120000'), { path: 'module', mode: '160000', type: 'commit', sha: root },
      file('.hidden.md', guide)])],
    [`/git/trees/${adr}`, tree(adr, [file('decision.md', decision)])],
    [`/git/trees/${adrs}`, tree(adrs, [file('design.adoc', other)])],
    [`/git/trees/${rootAdr}`, tree(rootAdr, [file('decision.md', decision)])],
    [`/git/blobs/${guide.sha}`, guide],
    [`/git/blobs/${decision.sha}`, decision],
    [`/git/blobs/${other.sha}`, other],
  ]);
  const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    expect(String(url)).toMatch(/^https:\/\/api\.github\.com\/repositories\/123/);
    expect(init?.redirect).toBe('error');
    expect((init?.headers as Record<string, string>)['authorization']).toBe('Bearer ' + 'example');
    const path = String(url).slice('https://api.github.com/repositories/123'.length);
    return new Response(JSON.stringify(data.get(path) ?? {}), { status: data.has(path) ? 200 : 404 });
  });
  return { data, fetcher: fetcher as unknown as typeof fetch, calls: fetcher };
}

describe('GitHub documentation', () => {
  it('indexes only bounded regular documentation and reuses a verified revision', async () => {
    const f = fixture();
    const service = createGitHubDocumentation({ fetcher: f.fetcher });
    const first = await service.index(source, 'example');
    expect(first.cache).toBe('miss');
    expect(first.entries.map(({ path, kind, depth, title }) => [path, kind, depth, title])).toEqual([
      ['adr/decision.md', 'adr', 1, 'Release decision'],
      ['adrs/design.adoc', 'adr', 1, 'Architecture'],
      ['docs/adr/decision.md', 'adr', 2, 'Release decision'],
      ['docs/guide.md', 'docs', 1, 'Deployment'],
    ]);
    expect(selectRepositoryDocumentation(first.entries, 'release').length).toBe(4);
    expect(f.calls).toHaveBeenCalledTimes(11);
    const hit = await service.index(source, 'example');
    expect(hit.cache).toBe('hit');
    expect(f.calls).toHaveBeenCalledTimes(13);
    (first.entries[0] as { excerpt: string }).excerpt = 'modified by caller';
    expect((await service.index(source, 'example')).entries[0]?.excerpt).not.toBe('modified by caller');
    service.invalidate(source.connectionId, source.repositoryId);
    expect((await service.index(source, 'example')).cache).toBe('miss');
    service.invalidate(source.connectionId);
    expect((await service.index(source, 'example')).cache).toBe('miss');
    f.data.set('/commits/main', { sha: '6'.repeat(40), commit: { tree: { sha: root } } });
    expect((await service.index(source, 'example')).cache).toBe('miss');
  });

  it('never sends credentials for an invalid host or repository and rechecks access on hits', async () => {
    const f = fixture();
    const service = createGitHubDocumentation({ fetcher: f.fetcher });
    for (const bad of [{ ...source, host: 'evil.example' }, { ...source, repositoryId: '../123' },
      { ...source, repositoryId: '9007199254740992' }, { ...source, connectionId: 'bad\0id' }]) {
      expect((await service.index(bad, 'example')).cache).toBe('unavailable');
    }
    expect(f.calls).not.toHaveBeenCalled();
    expect((await service.index(source, 'example')).cache).toBe('miss');
    f.data.delete('');
    expect((await service.index(source, 'example')).cache).toBe('unavailable');
    f.data.set('', { id: 124, default_branch: 'main' });
    expect((await service.index(source, 'example')).cache).toBe('unavailable');
  });

  it('fails closed on traversal, truncated trees, malformed or tampered blobs', async () => {
    for (const broken of [
      tree(docs, [dir('../outside', adr)]),
      { ...tree(docs, []), truncated: true },
      tree(docs, [file('a.md', guide), file('a.md', guide)]),
    ]) {
      const f = fixture();
      f.data.set(`/git/trees/${docs}`, broken);
      expect((await createGitHubDocumentation({ fetcher: f.fetcher }).index(source, 'example')).cache).toBe('unavailable');
    }
    const f = fixture();
    f.data.set(`/git/blobs/${guide.sha}`, { ...guide, content: Buffer.alloc(guide.size, 65).toString('base64') });
    expect((await createGitHubDocumentation({ fetcher: f.fetcher }).index(source, 'example')).cache).toBe('unavailable');
  });

  it('skips binary and oversized blobs without fetching linked or excluded paths', async () => {
    const f = fixture();
    const binary = blob('one\0two');
    f.data.set(`/git/trees/${docs}`, tree(docs, [
      file('binary.txt', binary), file('large.md', guide),
      file('linked.md', guide, '120000'), dir('.secret', adr),
    ]));
    f.data.set(`/git/blobs/${binary.sha}`, binary);
    const result = await createGitHubDocumentation({ fetcher: f.fetcher, maxFileBytes: 20 }).index(source, 'example');
    expect(result.cache).toBe('miss');
    expect(result.entries).toEqual([]);
    expect(f.calls.mock.calls.some(([url]) => String(url).endsWith(`/git/blobs/${guide.sha}`))).toBe(false);
  });

  it('rejects redirects and enforces the deadline while a response stream stalls', async () => {
    const redirect = (() => Promise.resolve(new Response(null, { status: 302, headers: { location: 'https://evil.example' } }))) as typeof fetch;
    expect((await createGitHubDocumentation({ fetcher: redirect }).index(source, 'example')).cache).toBe('unavailable');
    let cancelled = false;
    const stalled = (() => Promise.resolve(new Response(new ReadableStream({
      pull() { return new Promise(() => {}); },
      cancel() { cancelled = true; },
    })))) as typeof fetch;
    expect((await createGitHubDocumentation({ fetcher: stalled, deadlineMs: 20 }).index(source, 'example')).cache)
      .toBe('unavailable');
    expect(cancelled).toBe(true);
  });

  it('enforces tree, request, file, byte, depth and streamed response limits', async () => {
    for (const options of [{ maxTreeEntries: 2 }, { maxRequests: 2 }, { maxFiles: 1 },
      { maxTotalBytes: 2 }, { maxResponseBytes: 10 }, { maxNetworkBytes: 30 }]) {
      const f = fixture();
      expect((await createGitHubDocumentation({ ...options, fetcher: f.fetcher }).index(source, 'example')).cache)
        .toBe('unavailable');
    }
    const f = fixture();
    const result = await createGitHubDocumentation({ fetcher: f.fetcher, maxDepth: 1, maxFileBytes: 35 })
      .index(source, 'example');
    expect(result.entries.map((entry) => entry.path)).toEqual(['adrs/design.adoc']);
    const streamFetcher = vi.fn(async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(64)); controller.close(); },
    })));
    expect((await createGitHubDocumentation({ fetcher: streamFetcher as typeof fetch, maxResponseBytes: 16 })
      .index(source, 'example')).cache).toBe('unavailable');
  });

  it('bounds stalled fetches and reads, honors cancellation and does not cache partial work', async () => {
    const f = fixture();
    let release!: () => void;
    const blocked = new Promise<Response>((resolve) => { release = () => resolve(new Response('{}')); });
    const stalled = createGitHubDocumentation({ fetcher: (() => blocked) as typeof fetch, deadlineMs: 20 });
    expect((await stalled.index(source, 'example')).cache).toBe('unavailable');
    release();
    const controller = new AbortController();
    const fetcher: typeof fetch = async (url, init) => {
      if (String(url).includes('/git/blobs/')) {
        return new Response(new ReadableStream({ pull() { return new Promise(() => {}); } }));
      }
      return f.fetcher(url, init);
    };
    const service = createGitHubDocumentation({ fetcher });
    const pending = service.index(source, 'example', controller.signal);
    await vi.waitFor(() => expect(f.calls).toHaveBeenCalledTimes(7));
    controller.abort();
    expect((await pending).cache).toBe('unavailable');
    expect((await createGitHubDocumentation({ fetcher: f.fetcher }).index(source, 'example')).cache).toBe('miss');
  });

  it('does not repopulate the cache after invalidation during retrieval', async () => {
    const f = fixture();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const fetcher: typeof fetch = async (url, init) => {
      if (String(url).endsWith(`/git/trees/${root}`)) await blocked;
      return f.fetcher(url, init);
    };
    const service = createGitHubDocumentation({ fetcher });
    const pending = service.index(source, 'example');
    await vi.waitFor(() => expect(f.calls).toHaveBeenCalledTimes(2));
    service.invalidate(source.connectionId);
    release();
    expect((await pending).cache).toBe('unavailable');
    expect((await service.index(source, 'example')).cache).toBe('miss');
  });

  it('extracts setext, rst, asciidoc, and absent headings while skipping invalid UTF-8 blobs', async () => {
    const f = fixture();
    const setext = blob('Intro\n\nSetext Title\n---\n\nDetails.');
    const rst = blob('Line\n==\nNext\nabc\nRunbook\n===\n\nSteps.');
    const plainAdoc = blob('Plain asciidoc without title.');
    const plainTxt = blob('Plain text without heading.');
    const invalidUtf8 = blob(new Uint8Array([0xc3, 0x28]));
    f.data.set(`/git/trees/${root}`, tree(root, [dir('docs', docs)]));
    f.data.set(`/git/trees/${docs}`, tree(docs, [
      file('setext.md', setext),
      file('runbook.rst', rst),
      file('plain.adoc', plainAdoc),
      file('plain.txt', plainTxt),
      file('broken.md', invalidUtf8),
    ]));
    for (const item of [setext, rst, plainAdoc, plainTxt, invalidUtf8]) {
      f.data.set(`/git/blobs/${item.sha}`, item);
    }

    const result = await createGitHubDocumentation({ fetcher: f.fetcher }).index(source, 'example');
    expect(result.cache).toBe('miss');
    expect(result.entries.map(({ path, title }) => [path, title])).toEqual([
      ['docs/plain.adoc', null],
      ['docs/plain.txt', null],
      ['docs/runbook.rst', 'Runbook'],
      ['docs/setext.md', 'Setext Title'],
    ]);
  });

  it('validates JSON shapes, object ids, blob sizes, encodings, and default fetcher fallback', async () => {
    expect((await createGitHubDocumentation().index({ ...source, host: 'evil.example' }, 'example')).cache)
      .toBe('unavailable');

    const cases: Array<(data: Map<string, unknown>) => void> = [
      (data) => data.set('', []),
      (data) => data.set('/commits/main', { sha: 'not-a-sha', commit: { tree: { sha: root } } }),
      (data) => data.set(`/git/trees/${docs}`, tree(docs, [{ path: 'bad.md', mode: '100644', type: 'blob', sha: guide.sha, size: -1 }])),
      (data) => data.set(`/git/blobs/${guide.sha}`, { ...guide, encoding: 'utf-8' }),
      (data) => data.set(`/git/blobs/${guide.sha}`, { ...guide, content: '!!!not-base64!!!' }),
    ];
    for (const mutate of cases) {
      const f = fixture();
      mutate(f.data);
      expect((await createGitHubDocumentation({ fetcher: f.fetcher }).index(source, 'example')).cache)
        .toBe('unavailable');
    }
  });

  it('validates content-length headers and swallows body/reader cancel errors', async () => {
    const failingStream = (chunk?: Uint8Array) => new ReadableStream<Uint8Array>({
      start(controller) { if (chunk) controller.enqueue(chunk); },
      cancel() { return Promise.reject(new Error('cancel failed')); },
    });

    // Valid content-length passes through normally
    const valid = fixture();
    const withValidLength: typeof fetch = async (url, init) => {
      const res = await valid.fetcher(url, init);
      const body = await res.text();
      return new Response(body, { status: res.status, headers: { 'content-length': String(Buffer.byteLength(body)) } });
    };
    expect((await createGitHubDocumentation({ fetcher: withValidLength }).index(source, 'example')).cache).toBe('miss');

    // Non-numeric content-length, > maxResponseBytes, and > remaining maxNetworkBytes
    const badHeaders = [
      { header: 'abc', options: {} },
      { header: '100', options: { maxResponseBytes: 50 } },
    ];
    for (const { header, options } of badHeaders) {
      const fetcher: typeof fetch = async () => new Response(failingStream(), { headers: { 'content-length': header } });
      expect((await createGitHubDocumentation({ ...options, fetcher }).index(source, 'example')).cache)
        .toBe('unavailable');
    }

    let requestIndex = 0;
    const networkHeaderFetcher: typeof fetch = async () => {
      requestIndex++;
      if (requestIndex === 1) return new Response(JSON.stringify({ id: 123, default_branch: 'main' }));
      return new Response(failingStream(), { headers: { 'content-length': '20' } });
    };
    expect((await createGitHubDocumentation({
      fetcher: networkHeaderFetcher,
      maxResponseBytes: 100,
      maxNetworkBytes: 45,
    }).index(source, 'example')).cache).toBe('unavailable');

    // Non-OK response with failing body.cancel()
    const errorStatusFetcher: typeof fetch = async () => new Response(failingStream(), { status: 500 });
    expect((await createGitHubDocumentation({ fetcher: errorStatusFetcher }).index(source, 'example')).cache)
      .toBe('unavailable');

    // Oversized streamed chunk causing reader.cancel() to reject in finally
    const readerCancelFetcher: typeof fetch = async () => new Response(failingStream(new Uint8Array(64)));
    expect((await createGitHubDocumentation({ fetcher: readerCancelFetcher, maxResponseBytes: 16 })
      .index(source, 'example')).cache).toBe('unavailable');

    // Late-resolved fetch with failing body.cancel() and late-rejected fetch after abort
    let resolveLate!: (value: Response) => void;
    const lateResolve = new Promise<Response>((resolve) => { resolveLate = resolve; });
    const abortResolve = new AbortController();
    const pendingResolve = createGitHubDocumentation({ fetcher: (() => lateResolve) as typeof fetch })
      .index(source, 'example', abortResolve.signal);
    abortResolve.abort();
    expect((await pendingResolve).cache).toBe('unavailable');
    resolveLate(new Response(failingStream()));

    let rejectLate!: (reason: Error) => void;
    const lateReject = new Promise<Response>((_resolve, reject) => { rejectLate = reject; });
    const abortReject = new AbortController();
    const pendingReject = createGitHubDocumentation({ fetcher: (() => lateReject) as typeof fetch })
      .index(source, 'example', abortReject.signal);
    abortReject.abort();
    expect((await pendingReject).cache).toBe('unavailable');
    rejectLate(new Error('network down'));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it('rejects a cache hit invalidated in flight and evicts the oldest entry past 32 repositories', async () => {
    const f = fixture();
    let blockCommit = false;
    let releaseCommit!: () => void;
    const commitBlocked = new Promise<void>((resolve) => { releaseCommit = resolve; });
    const fetcher: typeof fetch = async (url, init) => {
      if (blockCommit && String(url).endsWith('/commits/main')) await commitBlocked;
      return f.fetcher(url, init);
    };
    const service = createGitHubDocumentation({ fetcher });
    expect((await service.index(source, 'example')).cache).toBe('miss');

    blockCommit = true;
    const inFlightHit = service.index(source, 'example');
    await vi.waitFor(() => expect(f.calls).toHaveBeenCalledTimes(12));
    service.invalidate('other-connection');
    releaseCommit();
    expect((await inFlightHit).cache).toBe('unavailable');

    const emptyRoot = '7'.repeat(40);
    const multiFetcher: typeof fetch = async (url) => {
      const match = /\/repositories\/(\d+)(.*)$/.exec(String(url))!;
      const id = Number(match[1]);
      const path = match[2];
      if (path === '') return new Response(JSON.stringify({ id, default_branch: 'main' }));
      if (path === '/commits/main') return new Response(JSON.stringify({ sha: commit, commit: { tree: { sha: emptyRoot } } }));
      return new Response(JSON.stringify(tree(emptyRoot, [])));
    };
    const lru = createGitHubDocumentation({ fetcher: multiFetcher });
    for (let id = 1; id <= 33; id++) {
      expect((await lru.index({ ...source, repositoryId: String(id) }, 'example')).cache).toBe('miss');
    }
    expect((await lru.index({ ...source, repositoryId: '33' }, 'example')).cache).toBe('hit');
    expect((await lru.index({ ...source, repositoryId: '1' }, 'example')).cache).toBe('miss');
  });

  it('indexes an explicit branch ref separately from default_branch and invalidates all refs for the repository', async () => {
    const f = fixture();
    const releaseRoot = '8'.repeat(40);
    const releaseDocs = '9'.repeat(40);
    const releaseCommit = 'a'.repeat(40);
    const releaseGuide = blob('# Release v2\n\nRelease branch documentation.');
    f.data.set('/commits/release%2Fv2', { sha: releaseCommit, commit: { tree: { sha: releaseRoot } } });
    f.data.set(`/git/trees/${releaseRoot}`, tree(releaseRoot, [dir('docs', releaseDocs)]));
    f.data.set(`/git/trees/${releaseDocs}`, tree(releaseDocs, [file('release.md', releaseGuide)]));
    f.data.set(`/git/blobs/${releaseGuide.sha}`, releaseGuide);

    const service = createGitHubDocumentation({ fetcher: f.fetcher });
    const defaultResult = await service.index(source, 'example');
    expect(defaultResult.cache).toBe('miss');
    expect(defaultResult.entries.map((entry) => entry.path)).toContain('docs/guide.md');

    const releaseResult = await service.index({ ...source, ref: 'release/v2' }, 'example');
    expect(releaseResult.cache).toBe('miss');
    expect(releaseResult.entries.map(({ path, title }) => [path, title])).toEqual([
      ['docs/release.md', 'Release v2'],
    ]);

    // Trimmed ref hits the same release/v2 cache entry while default_branch keeps its own entry.
    expect((await service.index({ ...source, ref: ' release/v2 ' }, 'example')).cache).toBe('hit');
    expect((await service.index(source, 'example')).cache).toBe('hit');

    // Explicit ref 'main' is cached separately from omitted ref, even when default_branch is 'main'.
    expect((await service.index({ ...source, ref: 'main' }, 'example')).cache).toBe('miss');
    expect((await service.index({ ...source, ref: 'main' }, 'example')).cache).toBe('hit');

    // Invalidating by (connectionId, repositoryId) clears every cached ref for that repository.
    service.invalidate(source.connectionId, source.repositoryId);
    expect((await service.index(source, 'example')).cache).toBe('miss');
    expect((await service.index({ ...source, ref: 'release/v2' }, 'example')).cache).toBe('miss');
  });

  it('indexes *.ghe.com hosts against https://api.<host> and keeps cache entries isolated per host', async () => {
    const gheRoot = 'b'.repeat(40);
    const gheDocs = 'c'.repeat(40);
    const gheCommit = 'd'.repeat(40);
    const gheGuide = blob('# Enterprise Guide\n\nGHE docs.');
    const gheData = new Map<string, unknown>([
      ['', { id: 123, default_branch: 'main' }],
      ['/commits/main', { sha: gheCommit, commit: { tree: { sha: gheRoot } } }],
      ['/commits/release%2Fv2', { sha: gheCommit, commit: { tree: { sha: gheRoot } } }],
      [`/git/trees/${gheRoot}`, tree(gheRoot, [dir('docs', gheDocs)])],
      [`/git/trees/${gheDocs}`, tree(gheDocs, [file('ghe.md', gheGuide)])],
      [`/git/blobs/${gheGuide.sha}`, gheGuide],
    ]);
    const gheSource = { ...source, host: 'tenant.ghe.com' };
    const f = fixture();
    const seenOrigins: string[] = [];
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url);
      if (href.startsWith('https://api.tenant.ghe.com/repositories/123')) {
        seenOrigins.push('https://api.tenant.ghe.com');
        const path = href.slice('https://api.tenant.ghe.com/repositories/123'.length);
        return new Response(JSON.stringify(gheData.get(path) ?? {}), { status: gheData.has(path) ? 200 : 404 });
      }
      seenOrigins.push('https://api.github.com');
      return f.fetcher(url, init);
    });

    const service = createGitHubDocumentation({ fetcher: fetcher as unknown as typeof fetch });
    const gheResult = await service.index({ ...gheSource, ref: 'release/v2' }, 'example');
    expect(gheResult.cache).toBe('miss');
    expect(gheResult.entries.map(({ path, title }) => [path, title])).toEqual([
      ['docs/ghe.md', 'Enterprise Guide'],
    ]);
    expect(seenOrigins.every((origin) => origin === 'https://api.tenant.ghe.com')).toBe(true);

    // Same connectionId + repositoryId on github.com does not reuse tenant.ghe.com's cache entry.
    const ghResult = await service.index(source, 'example');
    expect(ghResult.cache).toBe('miss');
    expect(ghResult.entries.map((entry) => entry.path)).toContain('docs/guide.md');
    expect((await service.index({ ...gheSource, ref: 'release/v2' }, 'example')).cache).toBe('hit');
  });

  it('rejects invalid hosts and unsafe ref values without making any network requests', async () => {
    const f = fixture();
    const service = createGitHubDocumentation({ fetcher: f.fetcher });
    for (const bad of [
      { ...source, host: 'evil.example.com' },
      { ...source, host: 'ghe.com' },
      { ...source, host: 'sub.tenant.ghe.com' },
      { ...source, ref: '' },
      { ...source, ref: '   ' },
      { ...source, ref: '.' },
      { ...source, ref: '..' },
      { ...source, ref: 'release/../main' },
      { ...source, ref: 'release\\v2' },
      { ...source, ref: 'main\0extra' },
      { ...source, ref: 'main\nnext' },
      { ...source, ref: 'a'.repeat(256) },
      { ...source, ref: 123 as unknown as string },
    ]) {
      expect((await service.index(bad, 'example')).cache).toBe('unavailable');
    }
    expect(f.calls).not.toHaveBeenCalled();
  });
});
