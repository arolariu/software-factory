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

function blob(text: string) {
  const bytes = Buffer.from(text);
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
});
