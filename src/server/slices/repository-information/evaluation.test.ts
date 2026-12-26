import { expect, it } from 'vitest';
import { corpusV1, evaluationFixture } from './evaluation.test-helper.js';
import { githubPublication } from './github-publication.js';
import { githubSource } from './github-source.js';
import { createRepositoryInformationModule } from './module.js';
import { sha256Hex } from '../../core/security/digest.js';

it('retrieves supported answers in corpus v2 and abstains on absent names despite matching workflows', async () => {
  const texts = new Map([
    ['docs/catalog.md', '# Import\n' + 'pending queue '.repeat(260) + '\n\nSynchronize issues with ExampleDesk using the import queue.'],
    ['docs/runs.md', '# Job control\nCancel ongoing work.'],
    ['src/jobs.ts', 'export function cancelQueuedJob() {}\nexport function synchronizeIssues() {}'],
    ['src/catalog.ts', 'export function openImportQueue() {}\nexport function or() {}\nexport function load_queue() {}'],
  ]);
  const { service, index, owner, connectionId: id } = await evaluationFixture(texts);
  const signal = new AbortController().signal;
  const search = (text: string) => service.search(owner, id, { text }, signal);
  expect((await index()).state).toBe('current');
  for (const name of ['cancelQueuedJob', 'synchronizeIssues', 'openImportQueue', 'load_queue', 'or']) {
    expect((await search(name)).hits[0]).toMatchObject({ title: name, support: 'direct' });
  }
  for (const [text, answer] of [
    ['cancel the queued job', 'cancelQueuedJob()'],
    ['open the import queue', 'openImportQueue()'],
    ['how to synchronize issues with ExampleDesk', 'Synchronize issues with ExampleDesk'],
  ] as const) {
    const result = await search(text);
    expect(result.support).toBe('direct');
    const spans: string[] = [];
    expect(result.hits.length).toBeLessThanOrEqual(8);
    for (const hit of result.hits) {
      const selection = await service.resolve(owner, id, { snapshot: result.snapshot!, id: hit.id }, signal);
      expect(selection).toMatchObject({ path: hit.path, start: hit.start, end: hit.end });
      if (hit.kind === 'section') expect(selection.text).toBe(Buffer.from(texts.get(hit.path)!).subarray(hit.start, hit.end).toString());
      spans.push(selection.text);
    }
    expect(spans.some(span => span.includes(answer))).toBe(true);
  }
  for (const text of ['how to synchronize issues with Nimbus', 'how to synchronize issues with nimbus',
    'synchronize issues with `missingAdapter`', 'nimbus import queue',
    'how to bake a sourdough loaf', 'zzzzzzzz', 'the and to', 'how to open the ZETA import queue', 'Nimbus import queue']) {
    expect((await search(text)).hits).toHaveLength(0);
  }
  expect((await service.search(owner, id, { text: 'sync with Nimbus', expanded: ['synchronizeIssues'] }, signal)).reason)
    .toBe('BELOW_THRESHOLD');
  expect.soft((await search('queue_load')).hits.length).toBe(0);
  expect.soft((await search('which jobs require a nursing degree')).hits.length).toBe(0);
  expect((await search('" OR NOT * : ( )')).reason).toBe('NO_MATCH');
  service.stop();
});

it('indexes a scripted GitHub default branch, refuses stale evidence and resolves a guarded refresh', async () => {
  const { deps, owner, connectionId: id } = await evaluationFixture();
  const signal = new AbortController().signal;
  const files = new Map<string, string>();
  const blobs = new Map<string, string>();
  const oid = (text: string) => sha256Hex(text).slice(0, 40);
  let text = '# Catalog\nPrevious revision';
  let head: string | null = null;
  let message = '';
  let parents: { sha: string }[] = [];
  let writes = 0;
  function tree(entries: Map<string, string>) {
    return { truncated: false, tree: [...entries].map(([path, content]) => {
      const sha = oid(content);
      blobs.set(sha, content);
      return { path, sha, type: 'blob', mode: '100644', size: Buffer.byteLength(content) };
    }) };
  }
  async function get(path: string) {
    const source = oid(text);
    if (path === '') return { id: 42, default_branch: 'stable' };
    if (path === '/commits/stable') return { sha: source };
    if (path === `/git/commits/${source}`) return { sha: source, tree: { sha: oid(`tree-${source}`) } };
    if (path === `/git/trees/${oid(`tree-${source}`)}?recursive=1`) return tree(new Map([['README.md', text]]));
    if (path === `/git/commits/${head}`) return { sha: head, tree: { sha: oid(message) }, parents, message, author: { name: 'Fixture' } };
    if (path === `/git/trees/${oid(message)}?recursive=1`) return tree(files);
    const sha = path.slice('/git/blobs/'.length);
    if (!blobs.has(sha)) throw new Error('Unexpected GitHub request');
    return { sha, encoding: 'base64', content: Buffer.from(blobs.get(sha)!).toString('base64') };
  }
  const git = githubPublication({
    ref: async () => head ? { sha: head, etag: null } : null,
    async request(path, method, body) {
      if (method !== 'POST') return get(path);
      if (path === '/git/trees') {
        for (const item of (body as { tree: { path: string; content: string }[] }).tree) files.set(item.path, item.content);
        return { sha: oid('root-tree') };
      }
      if (path === '/git/commits') {
        message = (body as { message: string }).message;
        return { sha: oid('root') };
      }
      expect(path).toBe('/git/refs');
      expect(body).toEqual({ ref: 'refs/heads/software-factory-information', sha: oid('root') });
      head = oid('root');
      writes++;
      return {};
    },
    async createCommitOnBranch(update) {
      expect(update.expectedHeadOid).toBe(head);
      parents = [{ sha: update.expectedHeadOid }];
      message = update.message;
      for (const item of update.additions ?? []) files.set(item.path, Buffer.from(item.contentsBase64, 'base64').toString());
      for (const item of update.deletions ?? []) files.delete(item.path);
      head = oid('refresh');
      writes++;
      return { commitSha: head };
    },
  });
  const reader = githubSource('42', get);
  const service = createRepositoryInformationModule({ db: deps.db, access: async () =>
    ({ git, reader, generation: 1, host: 'github.com', author: 'Fixture', writable: true }) });
  async function index(requestId: string) {
    const status = await service.status(owner, id);
    return service.start(owner, id, { requestId, generation: 1, expectedSource: status.source!,
      expectedHead: status.head, action: status.head ? 'reindex' : 'index' });
  }
  expect((await index('first')).state).toBe('current');
  text = '# Catalog\nRequest scopedApproval.\n';
  const search = () => service.search(owner, id, { text: 'scopedApproval' }, signal);
  expect((await search()).reason).toBe('STALE');
  expect((await index('refresh')).audit?.source.commit).toBe(oid(text));
  const result = await search();
  expect(await service.resolve(owner, id, { snapshot: result.snapshot!, id: result.hits[0]!.id }, signal))
    .toMatchObject({ text, commit: oid(text), path: 'README.md' });
  expect((await index('unchanged')).head).toBe(oid('refresh'));
  expect(writes).toBe(2);
});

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
