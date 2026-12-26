import { expect, it } from 'vitest';
import { corpusV1, evaluationFixture } from './evaluation.test-helper.js';
import { githubPublication } from './github-publication.js';
import { githubSource } from './github-source.js';

it('reads GitHub source and information trees by the tree IDs returned for their pinned commits', async () => {
  const head = 'b'.repeat(40), tree = 'a'.repeat(40), blob = 'c'.repeat(40);
  const signal = new AbortController().signal;
  const get = async (path: string) => {
    switch (path) {
      case '': return { id: 42, default_branch: 'stable' };
      case '/commits/stable': return { sha: head };
      case `/git/commits/${head}`: return { sha: head, tree: { sha: tree } };
      case `/git/trees/${tree}?recursive=1`: return { truncated: false,
        tree: [{ path: 'manifest.json', mode: '100644', sha: blob, type: 'blob', size: 2 }] };
      case `/git/blobs/${blob}`: return { sha: blob, content: 'e30=', encoding: 'base64' };
      default: throw new Error('Unexpected GitHub endpoint');
    }
  };
  const source = githubSource('42', get);
  const pin = await source.pin(signal);
  const files = await source.list(pin, signal);
  expect(await source.read(pin, files[0]!, signal)).toEqual(Buffer.from('{}'));
  const git = githubPublication({ request: get, ref: async () => ({ sha: head, etag: null }),
    createCommitOnBranch: async () => { throw new Error('unexpected write'); } });
  expect(await git.readTree(head)).toEqual(new Map([['manifest.json', '{}']]));
});

it('measures cold and warm retrieval on corpus v1 without exposing excluded source content', async () => {
  const texts = new Map(corpusV1);
  const { service, index, owner, connectionId: id, state } = await evaluationFixture(texts);
  const signal = new AbortController().signal;
  const start = performance.now();
  const cpu = process.cpuUsage();
  const before = process.memoryUsage().rss;
  await index();
  const indexed = performance.now();
  const first = new Map(state.tree);
  const search = (text: string) => service.search(owner, id, { text }, signal);
  expect((await search('ReconcileWriter')).hits[0]?.path).toBe('Writer.ts');
  const cold = performance.now();
  const { reads, lists } = state;
  const warm = await search('stop a running task');
  const end = performance.now();
  expect(warm.hits).toHaveLength(1);
  expect((await search('cancel work or prepare a blueberry pie recipe')).hits.length).toBeGreaterThan(1);
  expect((await search('')).reason).toBe('NO_MATCH');
  expect((await search('xqzyzx')).hits).toHaveLength(0);
  expect(state).toMatchObject({ reads, lists, writes: 1 });
  expect([...state.tree.values()].join('')).not.toContain('hiddenCanary');
  texts.set('README.md', 'cancel an active operation');
  state.source = 'f'.repeat(40);
  expect((await search('cancel')).reason).toBe('STALE');
  await index();
  const changed = [...state.tree].filter(([path, body]) => first.get(path) !== body);
  expect(changed).toHaveLength(2);
  const bytes = (rows: Iterable<string>) => [...rows].reduce((n, text) => n + Buffer.byteLength(text), 0);
  console.info('Repository information v1', JSON.stringify({
    indexMs: indexed - start, coldMs: cold - indexed, warmMs: end - cold, cpuUs: process.cpuUsage(cpu),
    rssDelta: process.memoryUsage().rss - before, treeBytes: bytes(first.values()), changedBytes: bytes(changed.map(([, v]) => v)),
  }));
  texts.clear();
  state.source = 'e'.repeat(40);
  await index();
  expect((await search('cancel')).reason).toBe('EMPTY');
}, 30_000);
