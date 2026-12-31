import Type from 'typebox';
import { ApiFailure } from '../../core/http/problems.js';
import { payload } from '../../core/provider/github-rest.js';
import type { SourceFile, SourceReader } from './types.js';

const sha = Type.String({ pattern: '^[0-9a-f]{40}$' });
const repositorySchema = Type.Object({
  id: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  default_branch: Type.Optional(Type.Unknown()),
  permissions: Type.Optional(Type.Unknown()),
});
const treeSchema = Type.Object({
  truncated: Type.Literal(false),
  tree: Type.Array(Type.Object({
    path: Type.String(), mode: Type.String(), type: Type.String(), sha,
    size: Type.Optional(Type.Integer({ minimum: 0 })),
  }), { maxItems: 100_000 }),
});

export function githubSourceMetadata(value: unknown) {
  const { id, default_branch, permissions } = payload(repositorySchema, value);
  const push = permissions && typeof permissions === 'object' && 'push' in permissions ? permissions.push : undefined;
  const name = typeof default_branch === 'string' ? default_branch : '';
  const branch = name ? name.split('/') : null;
  const valid = branch?.every(part => part && part !== '.' && part !== '..');
  const observation = {
    ...(typeof push === 'boolean' && { writable: push }),
    ...(valid && { ref: `refs/heads/${name}` }),
  };
  return { repositoryId: String(id), observation, branch };
}

export function githubSource(repositoryId: string, get: (path: string, signal: AbortSignal) => Promise<unknown>, objects?: {
  verify?(): void;
  list(commit: string, signal: AbortSignal): Promise<readonly SourceFile[]>;
  batch(files: readonly SourceFile[], signal: AbortSignal): Promise<readonly Uint8Array[]>;
}, verified?: ReturnType<typeof githubSourceMetadata>): SourceReader {
  const blobs = new Map<string, Uint8Array>();
  return {
    async preload(files, signal) {
      signal.throwIfAborted();
      if (!objects || !files.length) return;
      const data = await objects.batch(files, signal);
      if (data.length !== files.length) throw new Error('CACHE_UNAVAILABLE');
      files.forEach((file, i) => blobs.set(file.blob, data[i]!));
    },
    async pin(signal, observed) {
      const repo = verified ?? githubSourceMetadata(await get('', signal));
      if (repo.repositoryId !== repositoryId) throw new Error('Repository binding changed');
      if (!verified) observed?.(repo.observation);
      if (!repo.branch) throw new ApiFailure('PROVIDER_ERROR');
      const { ref } = repo.observation;
      if (!ref) throw new Error('Invalid source ref');
      const target = payload(Type.Object({ ref: Type.String(), object: Type.Object({ type: Type.Literal('commit'), sha }) }),
        await get(`/git/ref/heads/${repo.branch.map(encodeURIComponent).join('/')}`, signal));
      if (target.ref !== ref) throw new Error('Source ref changed');
      return { repositoryId, ref, commit: target.object.sha };
    },
    async list(pin, signal) {
      if (objects) return objects.list(pin.commit, signal);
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
      signal.throwIfAborted();
      objects?.verify?.();
      if (objects) return blobs.get(file.blob) ?? (await objects.batch([file], signal))[0]!;
      const blob = payload(Type.Object({ sha, encoding: Type.Literal('base64'), content: Type.String() }),
        await get(`/git/blobs/${file.blob}`, signal));
      if (blob.sha !== file.blob) throw new Error('Source blob mismatch');
      return Buffer.from(blob.content, 'base64');
    },
  };
}
