import Type from 'typebox';
import { payload } from '../../core/provider/github-rest.js';
import type { SourceReader } from './types.js';

const sha = Type.String({ pattern: '^[0-9a-f]{40}$' });
const treeSchema = Type.Object({
  truncated: Type.Literal(false),
  tree: Type.Array(Type.Object({
    path: Type.String(), mode: Type.String(), type: Type.String(), sha,
    size: Type.Optional(Type.Integer({ minimum: 0 })),
  }), { maxItems: 100_000 }),
});

export function githubSource(repositoryId: string, get: (path: string, signal: AbortSignal) => Promise<unknown>): SourceReader {
  return {
    async pin(signal) {
      const repo = payload(Type.Object({ id: Type.Integer(), default_branch: Type.String({ minLength: 1 }) }),
        await get('', signal));
      if (String(repo.id) !== repositoryId) throw new Error('Repository binding changed');
      const commit = payload(Type.Object({ sha }), await get(`/commits/${encodeURIComponent(repo.default_branch)}`, signal));
      return { repositoryId, ref: `refs/heads/${repo.default_branch}`, commit: commit.sha };
    },
    async list(pin, signal) {
      const commit = payload(Type.Object({ sha, tree: Type.Object({ sha }) }), await get(`/git/commits/${pin.commit}`, signal));
      if (commit.sha !== pin.commit) throw new Error('Source revision changed');
      const { tree } = payload(treeSchema, await get(`/git/trees/${commit.tree.sha}?recursive=1`, signal));
      return tree.flatMap(entry => {
        if (entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode)) return [];
        if (entry.size === undefined) throw new Error('Missing source size');
        return [{ path: entry.path, blob: entry.sha, size: entry.size }];
      });
    },
    async read(_pin, file, signal) {
      const blob = payload(Type.Object({ sha, encoding: Type.Literal('base64'), content: Type.String() }),
        await get(`/git/blobs/${file.blob}`, signal));
      if (blob.sha !== file.blob) throw new Error('Source blob mismatch');
      return Buffer.from(blob.content, 'base64');
    },
  };
}
