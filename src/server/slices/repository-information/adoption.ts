import { canonicalJson } from '../../core/security/digest.js';
import { buildSnapshot, validateSnapshot } from './snapshot.js';
import type { SnapshotTree, SourcePin } from './types.js';

export function inspectTree(tree: SnapshotTree, pin: SourcePin, author: string, trusted = false) {
  const snapshot = validateSnapshot(tree);
  const { manifest } = snapshot;
  if (manifest.repositoryId !== pin.repositoryId || (!trusted && manifest.source.ref !== pin.ref) ||
    manifest.lastIndexedBy.name !== author) throw new Error('FOREIGN_BRANCH');
  return snapshot;
}

function derived(snapshot: ReturnType<typeof validateSnapshot>) {
  const { shards: _shards, embedding: _embedding, ...versions } = snapshot.manifest.indexMetadata;
  return canonicalJson({ versions, files: snapshot.files.map(({ vectors: _vectors, ...file }) => file) });
}

export async function rebuildImported(
  snapshot: ReturnType<typeof validateSnapshot>, input: Parameters<typeof buildSnapshot>[0], signal: AbortSignal,
) {
  const pin = { ...input.pin, ...snapshot.manifest.source };
  const rebuilt = await buildSnapshot({ ...input, pin, prior: null }, signal);
  const local = validateSnapshot(rebuilt.tree);
  if (derived(local) !== derived(snapshot)) throw new Error('FOREIGN_BRANCH');
  if (canonicalJson(snapshot.manifest.indexMetadata.embedding) !== canonicalJson(input.model.descriptor)) {
    throw new Error('INCOMPATIBLE');
  }
  return { manifest: snapshot.manifest, files: local.files };
}
