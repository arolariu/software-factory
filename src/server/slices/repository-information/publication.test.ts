import { expect, it } from 'vitest';
import { sha256Hex } from '../../core/security/digest.js';
import { githubPublication } from './github-publication.js';
import { publication, treeDigest } from './publication.js';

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
});
