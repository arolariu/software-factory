import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { collectInventory, groupId, selectionDigest, selectInventory } from './inventory.js';
import { checkLegacyHead, legacySchemaText } from './legacy.js';
import { checkHistoricalHead, v2SchemaText, v3SchemaText } from './historical.js';
import { defaultRecipe, recipes } from './model-catalog.js';
import { structuralSchemaText, validateStructure } from './shards.js';
import { buildSnapshot, compatible, reproduceStructure, validateSnapshot } from './snapshot.js';
import type { BuildResult, PassageEncoder, SnapshotTree, SourcePin } from './types.js';

// The former bundled encoder is recognized only for a locally trusted, explicit rebuild.
const previousGranite = {
  ...defaultRecipe.descriptor,
  tokenizerVersion: 'transformers.js@4.3.2:4f2842d568e2724370aec203652a42ac783c7937f8347a1a2cc7506d71f1582f',
  inputRecipe: 'no-prefix:query-single:passage-file-batch16:specials-included:max512',
  quantization: 'model_quint8_avx2:onnxruntime-node@1.30.0:cpu',
  assetDigest: 'fbdac4c1249bd587500f4b6c953c1ffa6e93bb60846fd00682ab562cf403e8d6',
};

function readHead(tree: SnapshotTree, trusted: boolean) {
  const schema = tree.get('schema.json');
  if (structuralSchemaText.matches(schema)) {
    const structure = validateStructure(tree);
    return { manifest: structure.manifest, structure, prior: null };
  }
  if (schema !== legacySchemaText && schema !== v2SchemaText && schema !== v3SchemaText) {
    const prior = validateSnapshot(tree);
    return { manifest: prior.manifest, prior };
  }
  if (!trusted) throw new Error('INCOMPATIBLE');
  const manifest = schema === legacySchemaText ? checkLegacyHead(tree) : checkHistoricalHead(tree, schema === v2SchemaText ? 2 : 3);
  return { manifest, prior: null };
}

export function inspectTree(tree: SnapshotTree, pin: SourcePin, author: string, trusted: boolean,
  descriptor: PassageEncoder['descriptor']) {
  const { manifest, prior, structure } = readHead(tree, trusted);
  if (manifest.repositoryId !== pin.repositoryId || (!trusted && manifest.source.ref !== pin.ref) ||
    manifest.lastIndexedBy.name !== author) throw new Error('FOREIGN_BRANCH');
  const supported = prior ?? structure;
  if (supported && !compatible(supported.manifest, descriptor)) {
    if (trusted && (compatible(supported.manifest, descriptor, 'rebuild') ||
      compatible(supported.manifest, previousGranite, 'rebuild') ||
      recipes.some(recipe => compatible(supported.manifest, recipe.descriptor, 'rebuild')))) return { manifest, prior: null };
    throw new Error('INCOMPATIBLE');
  }
  return { manifest, prior, structure };
}

type Imported = ReturnType<typeof validateSnapshot> | ReturnType<typeof validateStructure>;
type Verification = Omit<Parameters<typeof buildSnapshot>[0], 'encoder'> & { encoder?: PassageEncoder };

// Diagnose a rejected index only. Substituting the supplied vectors must account for every differing byte.
function onlyVectorsDiffer(snapshot: Imported, { manifest, files }: BuildResult) {
  const { indexMetadata } = manifest;
  const shards = indexMetadata.shards.map((shard, i) => {
    if (shard.digest === snapshot.manifest.indexMetadata.shards[i]?.digest) return shard;
    const original = snapshot.files[i];
    if (!original || !('vectors' in original)) return shard;
    const digest = sha256Hex(canonicalJson({ ...files[i], vectors: original.vectors }));
    return { ...shard, digest };
  });
  return canonicalJson({ ...manifest, indexMetadata: { ...indexMetadata, shards } }) === canonicalJson(snapshot.manifest);
}

export async function rebuildImported(
  snapshot: Imported, input: Verification, signal: AbortSignal, check: () => void,
) {
  const pin = { ...input.pin, ...snapshot.manifest.source };
  let inventory = input.inventory;
  if (pin.ref !== input.pin.ref || snapshot.manifest.selectionDigest !== selectionDigest(inventory.groups)) {
    throw new Error('FOREIGN_BRANCH');
  }
  const selected = new Map(inventory.files.map(file => [file.path, file.blob]));
  if (snapshot.files.some(({ file }) => selected.get(file.path) !== file.blob)) throw new Error('FOREIGN_BRANCH');
  if (pin.commit !== input.pin.commit) {
    const historical = await collectInventory(input.reader, pin, signal, inventory.catalog);
    const approved = new Set(inventory.groups);
    const positions = historical.groups.filter(group => approved.has(groupId(group))).map(group => group.position);
    inventory = selectInventory(historical, positions);
    if (canonicalJson(inventory.files) !== canonicalJson(input.inventory.files)) throw new Error('FOREIGN_BRANCH');
  }
  check();
  const selectedInput = { ...input, author: snapshot.manifest.lastIndexedBy.name, pin, inventory, prior: null,
    now: () => new Date(snapshot.manifest.lastIndexedAt) };
  const structural = snapshot.manifest.schemaVersion === 4;
  if (!structural && !input.encoder) throw new Error('INCOMPATIBLE');
  const rebuilt = structural ? null : await buildSnapshot({ ...selectedInput, encoder: input.encoder!,
    reproduceGraph5: snapshot.manifest.indexMetadata.graphVersion === 5 }, signal);
  const tree = rebuilt?.tree ?? await reproduceStructure(selectedInput, signal);
  // The canonical manifest includes every ordered shard digest, including the exact vector bytes.
  if (tree.get('manifest.json') !== canonicalJson(snapshot.manifest)) {
    throw new Error(rebuilt && onlyVectorsDiffer(snapshot, rebuilt) ? 'INCOMPATIBLE' : 'FOREIGN_BRANCH');
  }
}
