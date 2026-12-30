import Type from 'typebox';
import { payload } from '../../core/provider/github-rest.js';
import { SourceFailure, type SourceFile, type SourceReader } from './types.js';

const sha = Type.String({ pattern: '^[0-9a-f]{40}$' });
const branchName = Type.String({ minLength: 1 });
const treeSchema = Type.Object({
  truncated: Type.Literal(false),
  tree: Type.Array(Type.Object({
    path: Type.String(), mode: Type.String(), type: Type.String(), sha,
    size: Type.Optional(Type.Integer({ minimum: 0 })),
  }), { maxItems: 100_000 }),
});

export function githubSource(repositoryId: string, get: (path: string, signal: AbortSignal) => Promise<unknown>, objects?: {
  verify?(): void;
  list(commit: string, signal: AbortSignal): Promise<readonly SourceFile[]>;
  batch(files: readonly SourceFile[], signal: AbortSignal): Promise<readonly Uint8Array[]>;
}, verified?: { defaultBranch: string | null }): SourceReader {
  const blobs = new Map<string, Uint8Array>();
  return {
    async preload(files, signal) {
      signal.throwIfAborted();
      if (!objects || !files.length) return;
      const data = await objects.batch(files, signal);
      if (data.length !== files.length) throw new Error('CACHE_UNAVAILABLE');
      files.forEach((file, i) => blobs.set(file.blob, data[i]!));
    },
    async pin(signal) {
      let name: string;
      if (verified) {
        // The access check already matched this repository ID. A missing default is not a reason to retry.
        name = payload(branchName, verified.defaultBranch);
      } else {
        const repo = payload(Type.Object({ id: Type.Integer(), default_branch: branchName }), await get('', signal));
        if (String(repo.id) !== repositoryId) throw new SourceFailure('STALE', 'Repository binding changed');
        name = repo.default_branch;
      }
      const branch = name.split('/');
      if (branch.some(part => !part || part === '.' || part === '..')) throw new SourceFailure('STALE', 'Invalid source ref');
      const ref = `refs/heads/${name}`;
      const target = payload(Type.Object({ ref: Type.String(), object: Type.Object({ type: Type.Literal('commit'), sha }) }),
        await get(`/git/ref/heads/${branch.map(encodeURIComponent).join('/')}`, signal));
      if (target.ref !== ref) throw new SourceFailure('STALE', 'Source ref changed');
      return { repositoryId, ref, commit: target.object.sha };
    },
    async list(pin, signal) {
      if (objects) return objects.list(pin.commit, signal);
      const commit = payload(Type.Object({ sha, tree: Type.Object({ sha }) }), await get(`/git/commits/${pin.commit}`, signal));
      if (commit.sha !== pin.commit) throw new SourceFailure('STALE', 'Source revision changed');
      const { tree } = payload(treeSchema, await get(`/git/trees/${commit.tree.sha}?recursive=1`, signal));
      return tree.flatMap(entry => {
        if (entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode)) return [];
        if (entry.size === undefined) throw new Error('Missing source size');
        return [{ path: entry.path, blob: entry.sha, size: entry.size }];
      });
    },
    async read(_pin, file, signal) {
      signal.throwIfAborted();
      objects?.verify?.();
      if (objects) return blobs.get(file.blob) ?? (await objects.batch([file], signal))[0]!;
      const blob = payload(Type.Object({ sha, encoding: Type.Literal('base64'), content: Type.String() }),
        await get(`/git/blobs/${file.blob}`, signal));
      if (blob.sha !== file.blob) throw new SourceFailure('UNVERIFIED', 'Source blob mismatch');
      return Buffer.from(blob.content, 'base64');
    },
  };
}
