import { expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { corpusV1, evaluationFixture } from './evaluation.test-helper.js';
import { githubPublication } from './github-publication.js';
import { githubSource } from './github-source.js';
import { createRepositoryInformationModule } from './module.js';
import { validateSnapshot } from './snapshot.js';
import { sha256Hex } from '../../core/security/digest.js';

vi.setConfig({ testTimeout: 300_000 });

it('indexes a scripted GitHub default branch, detects stale evidence and publishes a guarded refresh', async () => {
  const { deps, owner, connectionId: id } = await evaluationFixture();
  const files = new Map<string, string>();
  const blobs = new Map<string, string>();
  const oid = (text: string) => sha256Hex(text).slice(0, 40);
  let text = '# Catalog\nPrevious revision';
  let head: string | null = null;
  let message = '';
  let parents: { sha: string }[] = [];
  let writes = 0;
  let sourceReads = 0;
  const blob = (value: string) => createHash('sha1').update(`blob ${Buffer.byteLength(value)}\0${value}`).digest('hex');
  function tree(entries: Map<string, string>) {
    return { truncated: false, tree: [...entries].map(([path, content]) => {
      const sha = blob(content);
      blobs.set(sha, content);
      return { path, sha, type: 'blob', mode: '100644', size: Buffer.byteLength(content) };
    }) };
  }
  async function get(path: string) {
    const source = oid(text);
    if (path === '') return { id: 42, default_branch: 'stable' };
    if (path === '/git/ref/heads/stable') return { ref: 'refs/heads/stable', object: { type: 'commit', sha: source } };
    if (path === `/git/commits/${source}`) return { sha: source, tree: { sha: oid(`tree-${source}`) } };
    if (path === `/git/trees/${oid(`tree-${source}`)}?recursive=1`) return tree(new Map([
      ['README.md', text], ['child/other.md', 'unapproved'], ['Root.ts', 'unapproved'],
    ]));
    if (path === `/git/commits/${head}`) return { sha: head, tree: { sha: oid(message) }, parents, message, author: { name: 'Fixture' } };
    if (path === `/git/trees/${oid(message)}?recursive=1`) return tree(files);
    const sha = path.slice('/git/blobs/'.length);
    if (!blobs.has(sha) || sha === blob('unapproved')) throw new Error('Unexpected GitHub request');
    if (sha === blob(text)) sourceReads++;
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
  const service = createRepositoryInformationModule({ ...deps, access: async () =>
    ({ git, reader, generation: 1, host: 'github.com', author: 'Fixture', writable: true }) });
  async function index(requestId: string) {
    const status = await service.discover(owner, id, new AbortController().signal);
    expect(status.groups.map(group => group.approved)).toEqual([requestId !== 'first', false, false]);
    return service.start(owner, id, { requestId, generation: 1, expectedSource: status.source,
      discovery: status.fingerprint, selected: [0],
      expectedHead: status.head, action: status.head ? 'reindex' : 'index' });
  }
  expect((await index('first')).state).toBe('current');
  const signal = new AbortController().signal;
  const result = await service.candidates(owner, id, { text: 'catalog' }, signal);
  const selection = { snapshot: result.snapshot!, id: result.candidates[0]!.id };
  const before = sourceReads;
  await expect(service.resolve(owner, id, selection, signal)).resolves.toMatchObject({
    ...selection, blob: blob(text), path: 'README.md', commit: oid(text), text,
  });
  expect(sourceReads - before).toBe(1);
  text = '# Catalog\nRequest scopedApproval.\n';
  await expect(service.resolve(owner, id, selection, signal)).rejects.toMatchObject({ code: 'STALE' });
  expect((await service.status(owner, id)).state).toBe('stale');
  expect((await index('refresh')).audit?.source.commit).toBe(oid(text));
  expect(validateSnapshot(files).files).toMatchObject([{
    file: { path: 'README.md', blob: blob(text) },
    records: [{ title: 'Catalog', start: 0, end: Buffer.byteLength(text),
      terms: ['catalog', 'request', 'scopedApproval', 'scopedapproval', 'scoped', 'approval'] }],
  }]);
  expect((await index('unchanged')).head).toBe(oid('refresh'));
  expect(writes).toBe(2);
  service.stop();
});

it('reads GitHub source and information trees by the tree IDs returned for their pinned commits', async () => {
  const head = 'b'.repeat(40), tree = 'a'.repeat(40), blob = 'c'.repeat(40);
  const signal = new AbortController().signal;
  const get = async (path: string) => {
    switch (path) {
      case '': return { id: 42, default_branch: 'stable' };
      case '/git/ref/heads/stable': return { ref: 'refs/heads/stable', object: { type: 'commit', sha: head } };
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

it('publishes derived evidence and refreshes only changed shards, including deletion to empty', async () => {
  const texts = new Map(corpusV1);
  const { service, index, owner, connectionId: id, state } = await evaluationFixture(texts);
  expect((await index()).counts).toEqual({ files: 4, sections: 3, symbols: 1, references: 0, skipped: 0,
    vectors: { sections: 3, symbols: 1 },
    coverage: { resolved: 0, ambiguous: 0, missing: 0, unsupported: 0, malformed: 0 } });
  const first = new Map(state.tree);
  const { files } = validateSnapshot(first);
  expect(files.find(f => f.file.path === 'Writer.ts')?.records).toMatchObject([{ signature: 'ReconcileWriter()' }]);
  expect([...state.tree.values()].join('')).not.toContain('hiddenCanary');
  texts.set('README.md', 'cancel an active operation');
  state.source = 'f'.repeat(40);
  expect((await service.status(owner, id)).state).toBe('stale');
  await index();
  const changed = [...state.tree].filter(([path, body]) => first.get(path) !== body);
  expect(changed).toHaveLength(2);
  expect(validateSnapshot(state.tree).files[0]!.records[0]!.terms).toContain('active');
  texts.clear();
  state.source = 'e'.repeat(40);
  await expect(index()).rejects.toThrow('INVALID_REQUEST');
  expect(state.writes).toBe(2);
  texts.set('notes/blank.md', ' ');
  expect((await index()).state).toBe('empty');
  expect(validateSnapshot(state.tree).files).toEqual([]);
});
