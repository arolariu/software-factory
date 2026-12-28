import { canonicalJson } from '../../core/security/digest.js';
import { collectInventory, groupId, selectionDigest, selectInventory } from './inventory.js';
import { checkLegacyHead, legacySchemaText } from './legacy.js';
import { checkUnscopedHead, unscopedSchemaText } from './shards.js';
import { buildSnapshot, compatible, validateSnapshot } from './snapshot.js';
import type { SnapshotTree, SourcePin } from './types.js';

function readHead(tree: SnapshotTree, trusted: boolean) {
  const schema = tree.get('schema.json');
  if (schema !== legacySchemaText && schema !== unscopedSchemaText) {
    const prior = validateSnapshot(tree);
    return { manifest: prior.manifest, prior };
  }
  if (!trusted) throw new Error('INCOMPATIBLE');
  const manifest = schema === legacySchemaText ? checkLegacyHead(tree) : checkUnscopedHead(tree);
  return { manifest, prior: null };
}

export function inspectTree(tree: SnapshotTree, pin: SourcePin, author: string, trusted: boolean) {
  const { manifest, prior } = readHead(tree, trusted);
  if (manifest.repositoryId !== pin.repositoryId || (!trusted && manifest.source.ref !== pin.ref) ||
    manifest.lastIndexedBy.name !== author) throw new Error('FOREIGN_BRANCH');
  if (manifest.schemaVersion === 2 && !compatible(manifest)) {
    // Markdown parser 2 could index unchecked destinations. Rebuild trusted heads without reusing shards.
    if (trusted && (compatible(manifest, 1, 2) || compatible(manifest, 2, 2))) return { manifest, prior: null };
    throw new Error('INCOMPATIBLE');
  }
  return { manifest, prior };
}

export async function rebuildImported(
  snapshot: ReturnType<typeof validateSnapshot>, input: Parameters<typeof buildSnapshot>[0], signal: AbortSignal, check: () => void,
) {
  const pin = { ...input.pin, ...snapshot.manifest.source };
  let inventory = input.inventory;
  if (pin.ref !== input.pin.ref || snapshot.manifest.selectionDigest !== selectionDigest(inventory.groups)) {
    throw new Error('FOREIGN_BRANCH');
  }
  const selected = new Map(inventory.files.map(file => [file.path, file.blob]));
  if (snapshot.files.some(({ file }) => selected.get(file.path) !== file.blob)) throw new Error('FOREIGN_BRANCH');
  if (pin.commit !== input.pin.commit) {
    const historical = await collectInventory(input.reader, pin, signal);
    const approved = new Set(inventory.groups);
    const positions = historical.groups.filter(group => approved.has(groupId(group))).map(group => group.position);
    inventory = selectInventory(historical, positions);
    if (canonicalJson(inventory.files) !== canonicalJson(input.inventory.files)) throw new Error('FOREIGN_BRANCH');
  }
  check();
  const rebuilt = await buildSnapshot({ ...input, author: snapshot.manifest.lastIndexedBy.name, pin, inventory, prior: null }, signal);
  if (canonicalJson(rebuilt.manifest.indexMetadata) !== canonicalJson(snapshot.manifest.indexMetadata)) {
    throw new Error('FOREIGN_BRANCH');
  }
}
