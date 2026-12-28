import { canonicalJson } from '../../core/security/digest.js';
import { checkLegacyHead, legacySchemaText } from './legacy.js';
import { buildSnapshot, compatible, validateSnapshot } from './snapshot.js';
import type { SnapshotTree, SourcePin } from './types.js';

export function inspectTree(tree: SnapshotTree, pin: SourcePin, author: string, trusted: boolean) {
  const legacy = tree.get('schema.json') === legacySchemaText;
  if (legacy && !trusted) throw new Error('INCOMPATIBLE');
  // An admitted v1 permits a clean rebuild only. Never reuse records or adopt an unknown v1.
  const prior = legacy ? null : validateSnapshot(tree);
  const manifest = prior?.manifest ?? checkLegacyHead(tree);
  if (manifest.repositoryId !== pin.repositoryId || (!trusted && manifest.source.ref !== pin.ref) ||
    manifest.lastIndexedBy.name !== author) throw new Error('FOREIGN_BRANCH');
  if (prior && !compatible(prior.manifest)) throw new Error('INCOMPATIBLE');
  return { manifest, prior };
}

export async function rebuildImported(
  snapshot: ReturnType<typeof validateSnapshot>, input: Parameters<typeof buildSnapshot>[0], signal: AbortSignal,
) {
  const pin = { ...input.pin, ...snapshot.manifest.source };
  const rebuilt = await buildSnapshot({ ...input, pin, prior: null }, signal);
  if (canonicalJson(rebuilt.manifest.indexMetadata) !== canonicalJson(snapshot.manifest.indexMetadata)) {
    throw new Error('FOREIGN_BRANCH');
  }
}
