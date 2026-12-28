import { canonicalJson } from '../../core/security/digest.js';
import { collectInventory } from './inventory.js';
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
  if (prior && !compatible(prior.manifest)) {
    // Markdown parser 2 could index unchecked destinations. Rebuild trusted heads without reusing shards.
    if (trusted && (compatible(prior.manifest, 1, 2) || compatible(prior.manifest, 2, 2))) return { manifest, prior: null };
    throw new Error('INCOMPATIBLE');
  }
  return { manifest, prior };
}

export async function rebuildImported(
  snapshot: ReturnType<typeof validateSnapshot>, input: Parameters<typeof buildSnapshot>[0], signal: AbortSignal, check: () => void,
) {
  const pin = { ...input.pin, ...snapshot.manifest.source };
  const inventory = { ...input.inventory };
  const selected = new Map(inventory.files.map(file => [file.path, file.blob]));
  if (snapshot.files.some(({ file }) => selected.get(file.path) !== file.blob)) throw new Error('FOREIGN_BRANCH');
  if (pin.commit !== input.pin.commit) {
    const historical = await collectInventory(input.reader, pin, signal);
    const eligible = new Map(historical.files.map(file => [file.path, file.blob]));
    if (inventory.files.some(file => eligible.get(file.path) !== file.blob)) throw new Error('FOREIGN_BRANCH');
    inventory.skipped = historical.skipped + historical.files.length - inventory.files.length;
  }
  check();
  const rebuilt = await buildSnapshot({ ...input, pin, inventory, prior: null }, signal);
  if (canonicalJson(rebuilt.manifest.indexMetadata) !== canonicalJson(snapshot.manifest.indexMetadata)) {
    throw new Error('FOREIGN_BRANCH');
  }
}
