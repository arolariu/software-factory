import Type from 'typebox';
import { checkInformationSizes } from '../../../shared/slices/repository-information/limits.js';
import { INFORMATION_BRANCH } from '../../../shared/slices/repository-information/manifest.js';
import { payload } from '../../core/provider/github-rest.js';
import type { GitDataApiClient } from '../artifacts/module.js';
import type { SnapshotTree } from './types.js';

const sha = Type.String({ pattern: '^[a-f0-9]{40}$' });
const object = Type.Object({ sha });
const treeSchema = Type.Object({
  truncated: Type.Literal(false),
  tree: Type.Array(Type.Object({ path: Type.String(), mode: Type.String(), type: Type.String(), sha,
    size: Type.Optional(Type.Integer({ minimum: 0 })) }), { maxItems: 4100 }),
});

type Client = Pick<GitDataApiClient, 'request' | 'ref' | 'createCommitOnBranch'>;

async function readTree(api: Client, head: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const commit = payload(Type.Object({ sha, tree: object }), await api.request(`/git/commits/${head}`));
  signal?.throwIfAborted();
  if (commit.sha !== head) throw new Error('HEAD_CHANGED');
  const { tree } = payload(treeSchema, await api.request(`/git/trees/${commit.tree.sha}?recursive=1`));
  const entries = tree.flatMap(entry => {
    if (entry.type === 'tree' && entry.mode === '040000' && entry.path === 'records') return [];
    if (entry.type !== 'blob' || entry.mode !== '100644' || entry.size === undefined) throw new Error('FOREIGN_BRANCH');
    return [{ path: entry.path, size: entry.size, blob: entry.sha }];
  });
  checkInformationSizes(entries);
  const result = new Map<string, string>();
  for (const entry of entries) {
    signal?.throwIfAborted();
    const blob = payload(Type.Object({ sha, encoding: Type.Literal('base64'), content: Type.String() }),
      await api.request(`/git/blobs/${entry.blob}`));
    signal?.throwIfAborted();
    const bytes = Buffer.from(blob.content, 'base64');
    if (blob.sha !== entry.blob || bytes.length !== entry.size) throw new Error('Invalid information blob');
    result.set(entry.path, bytes.toString());
  }
  return result;
}

export function githubPublication(api: Client, objects?: {
  readTree(head: string, signal?: AbortSignal): Promise<Map<string, string>>;
  publish(candidate: { parent: string | null; source: string; files: SnapshotTree; author: string;
    message: string; dispatch: (() => void) | undefined; sourceRef: string | undefined }): Promise<string>;
}, author?: string) {
  return {
    async head() {
      const ref = await api.ref(INFORMATION_BRANCH);
      if (ref === 'not_modified') throw new Error('Missing information head');
      return ref?.sha ?? null;
    },
    readTree: (head: string, signal?: AbortSignal) => objects ? objects.readTree(head, signal) : readTree(api, head, signal),
    async commit(head: string) {
      const value = payload(Type.Object({
        sha, parents: Type.Array(object), message: Type.String(), author: Type.Object({ name: Type.String() }),
      }), await api.request(`/git/commits/${head}`));
      if (value.sha !== head) throw new Error('HEAD_CHANGED');
      return { parents: value.parents.map(p => p.sha), author: value.author.name, message: value.message.trimEnd() };
    },
    async write(parent: string | null, source: string, files: SnapshotTree, message: string, previous: SnapshotTree,
      dispatch?: () => void, sourceRef?: string) {
      const changes = [...files].filter(([path, text]) => previous.get(path) !== text);
      const deletions = [...previous.keys()].filter(path => !files.has(path)).map(path => ({ path }));
      const large = changes.length + deletions.length > 1000 ||
        changes.reduce((n, [, text]) => n + Buffer.byteLength(text), 0) > 10 * 1024 * 1024;
      if (objects && author && (!parent || large)) return objects.publish({ parent, source, sourceRef, files, author, message, dispatch });
      if (large) throw new Error('LIMIT_EXCEEDED');
      if (parent) {
        const additions = changes.map(([path, text]) => ({ path, contentsBase64: Buffer.from(text).toString('base64') }));
        dispatch?.();
        const result = await api.createCommitOnBranch({
          branch: INFORMATION_BRANCH, expectedHeadOid: parent, message, additions, deletions,
        });
        return result.commitSha;
      }
      const tree = changes.map(([path, content]) => ({ path, mode: '100644', type: 'blob', content }));
      const root = payload(object, await api.request('/git/trees', 'POST', { tree }));
      const commit = payload(object, await api.request('/git/commits', 'POST', { tree: root.sha, message, parents: [] }));
      dispatch?.();
      await api.request('/git/refs', 'POST', { ref: `refs/heads/${INFORMATION_BRANCH}`, sha: commit.sha });
      return commit.sha;
    },
  };
}
