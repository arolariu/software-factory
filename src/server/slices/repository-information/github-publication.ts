import Type from 'typebox';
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

async function readTree(api: Client, head: string) {
  const commit = payload(Type.Object({ sha, tree: object }), await api.request(`/git/commits/${head}`));
  if (commit.sha !== head) throw new Error('HEAD_CHANGED');
  const { tree } = payload(treeSchema, await api.request(`/git/trees/${commit.tree.sha}?recursive=1`));
  const result = new Map<string, string>();
  let total = 0;
  for (const entry of tree) {
    if (entry.type === 'tree' && entry.mode === '040000' && entry.path === 'records') continue;
    if (entry.type !== 'blob' || entry.mode !== '100644' || entry.size === undefined || entry.size > 4 * 1024 ** 2 ||
        !/^(?:manifest|schema|records\/\d{4})\.json$/u.test(entry.path) ||
        result.has(entry.path)) throw new Error('FOREIGN_BRANCH');
    const blob = payload(Type.Object({ sha, encoding: Type.Literal('base64'), content: Type.String() }),
      await api.request(`/git/blobs/${entry.sha}`));
    const bytes = Buffer.from(blob.content, 'base64');
    total += bytes.length;
    if (blob.sha !== entry.sha || bytes.length !== entry.size || total > 66 * 1024 * 1024) {
      throw new Error('Invalid information blob');
    }
    result.set(entry.path, bytes.toString());
  }
  return result;
}

export function githubPublication(api: Client, objects?: {
  readTree(head: string): Promise<Map<string, string>>;
  publish(candidate: { parent: string | null; source: string; files: SnapshotTree; author: string;
    message: string; dispatch: (() => void) | undefined; sourceRef: string | undefined }): Promise<string>;
}, author?: string) {
  return {
    async head() {
      const ref = await api.ref(INFORMATION_BRANCH);
      if (ref === 'not_modified') throw new Error('Missing information head');
      return ref?.sha ?? null;
    },
    readTree: (head: string) => objects ? objects.readTree(head) : readTree(api, head),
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
