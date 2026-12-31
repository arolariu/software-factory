import { expect, it } from 'vitest';
import { sha256Hex } from '../../core/security/digest.js';
import { githubPublication } from './github-publication.js';
import { publication, treeDigest } from './publication.js';

it('rejects unlisted, duplicate, oversized or substituted GitHub information blobs', async () => {
  const head = 'b'.repeat(40), sha = 'a'.repeat(40);
  const file = { sha, path: 'manifest.json', size: 2, type: 'blob', mode: '100644' };
  let tree: object[] = [];
  let content = 'e30=';
  let reads = 0;
  const git = githubPublication({
    ref: async () => 'not_modified',
    async request(path) {
      if (path.startsWith('/git/commits/')) return { sha: head, tree: { sha } };
      if (path.startsWith('/git/trees/')) return { tree, truncated: false };
      reads++;
      return { sha, content, encoding: 'base64' };
    },
    async createCommitOnBranch() { throw new Error('unexpected write'); },
  });
  await expect(git.head()).rejects.toThrow();
  await expect(git.readTree(sha)).rejects.toThrow('HEAD_CHANGED');
  for (const entry of [{ type: 'commit' }, { mode: '100755' }, { path: 'local.txt' }, { size: undefined },
    { type: 'tree', mode: '040000', path: 'other' }]) {
    tree = [{ ...file, ...entry }];
    await expect(git.readTree(head)).rejects.toThrow();
  }
  tree = [file, { ...file, path: 'records/0000.json', size: 4_194_305 }];
  await expect(git.readTree(head)).rejects.toMatchObject({
    message: 'LIMIT_EXCEEDED', limit: { resource: 'Index shard', actual: 4_194_305, maximum: 4_194_304 },
  });
  expect(reads).toBe(0);
  tree = [file, file];
  await expect(git.readTree(head)).rejects.toThrow('FOREIGN_BRANCH');
  tree = [{ ...file, type: 'tree', mode: '040000', path: 'records' }, file];
  content = 'YQ==';
  await expect(git.readTree(head)).rejects.toThrow('Invalid information blob');
});

it('stops GitHub tree hydration before requesting another blob after cancellation', async () => {
  const controller = new AbortController();
  const sha = 'a'.repeat(40);
  let reads = 0;
  const git = githubPublication({
    ref: async () => 'not_modified',
    async request(path) {
      if (path.startsWith('/git/commits/')) return { sha, tree: { sha } };
      if (path.startsWith('/git/trees/')) return { truncated: false, tree:
        ['manifest.json', 'schema.json'].map(path => ({ sha, path, size: 2, type: 'blob', mode: '100644' })) };
      reads++;
      controller.abort();
      return { sha, content: 'e30=', encoding: 'base64' };
    },
    async createCommitOnBranch() { throw new Error('unexpected write'); },
  });
  await expect(git.readTree(sha, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(reads).toBe(1);
});

it('sends only changed paths on GitHub and refuses an oversized diff before dispatch', async () => {
  const parent = 'b'.repeat(40), next = 'c'.repeat(40);
  const changes: unknown[] = [];
  const git = githubPublication({
    ref: async () => ({ sha: parent, etag: null }),
    async request() { return { sha: next, message: 'test\n', author: { name: 'Fixture' }, parents: [{ sha: parent }] }; },
    async createCommitOnBranch(input) { changes.push(input); return { commitSha: next }; },
  });
  const previous = new Map([['a', '1'], ['b', '2'], ['c', '3']]);
  const files = new Map([['a', '1'], ['b', '3']]);
  expect(await git.write(parent, parent, files, 'test', previous)).toBe(next);
  expect(await git.commit(next)).toEqual({ message: 'test', author: 'Fixture', parents: [parent] });
  await expect(git.commit(parent)).rejects.toThrow('HEAD_CHANGED');
  const many = new Map(Array.from({ length: 1001 }, (_, i) => [String(i), '']));
  await expect(git.write(parent, parent, many, 'test', previous)).rejects.toThrow('LIMIT_EXCEEDED');
  await expect(git.write(parent, parent, new Map([['a', 'x'.repeat(11 * 1024 ** 2)]]), 'test', previous))
    .rejects.toThrow('LIMIT_EXCEEDED');
  expect(changes).toMatchObject([{ expectedHeadOid: parent, additions: [{ path: 'b' }], deletions: [{ path: 'c' }] }]);
});

it('retains signed conditional updates for a small diff even with the pack transport available', async () => {
  const parent = 'a'.repeat(40);
  const head = 'b'.repeat(40);
  const unexpected = async (): Promise<never> => { throw new Error('Unexpected pack or REST write'); };
  const git = githubPublication({
    ref: unexpected, request: unexpected,
    async createCommitOnBranch(input) {
      expect(input.expectedHeadOid).toBe(parent);
      expect(input.additions?.map(entry => entry.path)).toEqual(['manifest.json']);
      return { commitSha: head };
    },
  }, { publish: unexpected, readTree: unexpected }, 'Fixture');
  const previous = new Map([['records/0001.json', 'unchanged']]);
  expect(await git.write(parent, 'c'.repeat(40), new Map(previous).set('manifest.json', '{}'), 'index', previous)).toBe(head);
});

it.each([[1000, 10 * 1024 ** 2, false], [1001, 0, true], [3, 10 * 1024 ** 2 + 1, true]] as const)(
  'routes %i paths and %i added bytes at the conditional publication boundary', async (count, bytes, large) => {
    const parent = 'b'.repeat(40), source = 'c'.repeat(40);
    const unexpected = async (): Promise<never> => { throw new Error('Unexpected REST write'); };
    const git = githubPublication({
      ref: unexpected, request: unexpected, async createCommitOnBranch(input) {
        expect(input.expectedHeadOid).toBe(parent);
        return { commitSha: 'conditional' };
      },
    }, { readTree: unexpected, async publish(candidate) {
      expect(candidate.parent).toBe(parent);
      expect(candidate.source).toBe(source);
      return 'pack';
    } }, 'Fixture');
    const files = new Map(Array.from({ length: count }, (_, i) => [
      `records/${String(i).padStart(4, '0')}.json`, 'x'.repeat(Math.max(0, Math.min(4 * 1024 ** 2, bytes - i * 4 * 1024 ** 2))),
    ]));
    expect(await git.write(parent, source, files, 'update', new Map())).toBe(large ? 'pack' : 'conditional');
  });

it('creates a GitHub root with no parents and never changes an existing ref to initialize it', async () => {
  const head = 'a'.repeat(40);
  const requests: unknown[] = [];
  const git = githubPublication({
    async ref() { return null; },
    async request(path, method, body) {
      requests.push({ path, method, body });
      return { sha: head };
    },
    async createCommitOnBranch() { throw new Error('unexpected update'); },
  });
  await git.write(null, 'b'.repeat(40), new Map([['manifest.json', '{}']]), 'create', new Map());
  expect(requests).toMatchObject([
    { path: '/git/trees', method: 'POST' },
    { path: '/git/commits', method: 'POST', body: { parents: [] } },
    { path: '/git/refs', method: 'POST', body: { ref: 'refs/heads/software-factory-information', sha: head } },
  ]);
});

it('requires the expected GitHub parent and does not retry a conflicting write', async () => {
  const head = 'a'.repeat(40);
  const calls: string[] = [];
  const git = githubPublication({
    async ref() { return { sha: head, etag: null }; },
    async request() { throw new Error('unexpected mutation'); },
    async createCommitOnBranch(input) {
      calls.push(input.expectedHeadOid);
      throw new Error('conflict');
    },
  });
  const tree = new Map([['manifest.json', '{}']]);
  await expect(git.write(head, 'b'.repeat(40), tree, 'update', new Map())).rejects.toThrow('conflict');
  expect(calls).toEqual([head]);
});

it('confirms a lost acknowledgement by marker, parent and exact contents, not author alone', async () => {
  const tree = new Map([['manifest.json', '{}']]);
  const receipt = { parent: null, source: 'a'.repeat(40), digest: treeDigest(tree), marker: 'b'.repeat(64), authorHash: sha256Hex('Fixture') };
  let message = '';
  const head = 'c'.repeat(40);
  const transport = {
    head: async () => message ? head : null, readTree: async () => tree,
    commit: async () => ({ parents: [], message, author: 'Fixture' }),
    async write(_old: string | null, _source: string, _tree: ReadonlyMap<string, string>, value: string) {
      message = value;
      throw new Error('reply lost');
    },
  };
  const git = publication(transport);
  await expect(git.publish(receipt, tree, new Map())).rejects.toThrow('reply lost');
  expect(await git.reconcile(receipt)).toBe(head);
  expect(await git.reconcile({ ...receipt, parent: 'd'.repeat(40) })).toBeNull();
  expect(await git.reconcile({ ...receipt, digest: 'e'.repeat(64) })).toBeNull();
  expect(await git.reconcile({ ...receipt, authorHash: sha256Hex('Other') })).toBeNull();
  expect(await git.reconcile({ ...receipt, marker: 'other' })).toBeNull();
  const later = 'd'.repeat(40);
  const following = publication({ ...transport, head: async () => later, commit: async oid => oid === later
    ? { parents: [head], message: 'another writer', author: 'Fixture' } : transport.commit() });
  expect(await following.reconcile(receipt)).toBe(head);
  const merged = publication({ ...transport, commit: async () => ({ parents: [head, later], message, author: 'Fixture' }) });
  expect(await merged.reconcile(receipt)).toBeNull();
  await expect(following.publish(receipt, tree, new Map())).rejects.toThrow('HEAD_CHANGED');
});
