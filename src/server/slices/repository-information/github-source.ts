import Type from 'typebox';
import { ApiFailure } from '../../core/http/problems.js';
import { payload } from '../../core/provider/github-rest.js';
import { SourceFailure, type SourceFile, type SourceReader } from './types.js';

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

function defaultRef(name: unknown) {
  if (typeof name !== 'string' || !name) return null;
  const parts = name.split('/');
  // Git excludes ASCII spaces and control bytes, not Unicode whitespace.
  if (/[\x00-\x20\x7f\\~^:?*[]/u.test(name) || name.includes('..') || name.includes('@{') || name.endsWith('.') ||
    parts.some(part => !part || part.startsWith('.') || part.endsWith('.lock'))) {
    return false as const;
  }
  return { ref: `refs/heads/${name}`, path: `/git/ref/heads/${parts.map(encodeURIComponent).join('/')}` };
}

export function githubSourceMetadata(value: unknown) {
  const { id, default_branch, permissions } = payload(repositorySchema, value);
  const push = permissions && typeof permissions === 'object' && !Array.isArray(permissions) &&
    'push' in permissions ? permissions.push : undefined;
  const source = defaultRef(default_branch);
  const observation = {
    ...(typeof push === 'boolean' && { writable: push }),
    ...(source && { ref: source.ref }),
  };
  return { repositoryId: String(id), observation, source };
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
      signal.throwIfAborted();
      const repo = verified ?? githubSourceMetadata(await get('', signal));
      if (repo.repositoryId !== repositoryId) throw new SourceFailure('STALE', 'Repository binding changed');
      if (!verified) observed?.(repo.observation);
      if (repo.source === false) throw new SourceFailure('STALE', 'Invalid source ref');
      if (!repo.source) throw new ApiFailure('PROVIDER_ERROR');
      const { ref, path } = repo.source;
      signal.throwIfAborted();
      const target = payload(Type.Object({ ref: Type.String(), object: Type.Object({ type: Type.Literal('commit'), sha }) }),
        await get(path, signal));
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
