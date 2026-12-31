import Type, { type Static } from 'typebox';
import Value from 'typebox/value';
import { at, strictObject } from '../../core/schemas.js';

export const INFORMATION_BRANCH = 'software-factory-information';
export const informationOid = Type.String({ pattern: '^[a-f0-9]{40}(?:[a-f0-9]{24})?$' });
export const informationSource = strictObject({
  ref: Type.String({ pattern: '^refs/heads/[^\\x00-\\x20\\x7f]+$', maxLength: 512 }),
  commit: informationOid,
});
const label = Type.String({ minLength: 1, maxLength: 256, pattern: '^[^\\x00-\\x1f\\x7f]+$' });
const count = Type.Integer({ minimum: 0, maximum: 10_000_000 });
const version = Type.Integer({ minimum: 1, maximum: 65535 });
const shard = strictObject({
  kind: Type.Literal('records'),
  path: Type.String({ pattern: '^records/[0-9]{4}\\.json$' }),
  bytes: Type.Integer({ minimum: 1, maximum: 4 * 1024 * 1024 }),
  digest: Type.String({ pattern: '^[a-f0-9]{64}$' }),
});

const provenance = {
  repositoryId: label,
  source: strictObject({
    ref: Type.String({ pattern: '^refs/heads/[^\\s\\x00-\\x1f\\x7f]+$', maxLength: 512 }),
    commit: informationOid,
  }),
  lastIndexedAt: at,
  lastIndexedBy: strictObject({ name: label }),
};
const processing = {
  policyVersion: version,
  parserVersions: strictObject({ markdown: version, typescript: version, csharp: version }),
  chunkerVersion: version,
};
const shards = Type.Array(shard, { maxItems: 4096 });
const coverage = { files: count, sections: count, symbols: count, references: count };

const languages = { typescript: version, tsx: version, csharp: version, javascript: version,
  python: version, go: version, rust: version, java: version };
export const referenceCoverage = strictObject({ resolved: count, missing: count, ambiguous: count, unsupported: count, malformed: count });
const statistic = Type.Integer({ minimum: 0, maximum: 1_000_000_000 });
const profile = strictObject({
  formats: strictObject({ markdown: count, typescript: count, tsx: count, csharp: count, javascript: count,
    python: count, go: count, rust: count, java: count }),
  scripts: strictObject({ latin: statistic, han: statistic, kana: statistic, hangul: statistic,
    thai: statistic, cyrillic: statistic, arabic: statistic, other: statistic }),
  identifiers: strictObject({ camel: count, pascal: count, snake: count, other: count }),
  passages: count, terms: statistic, distinct: statistic,
});
// Frozen wire formats identify a previously verified head; they are never published or adopted.
export const v2Manifest = strictObject({
  schemaVersion: Type.Literal(2),
  ...provenance,
  selectionDigest: Type.String({ pattern: '^[a-f0-9]{64}$' }),
  indexMetadata: strictObject({
    policyVersion: version, chunkerVersion: version, graphVersion: version,
    lexicalVersion: version, icuVersion: Type.String({ pattern: '^[0-9]+(?:\\.[0-9]+){1,3}$', maxLength: 32 }),
    typescriptVersion: Type.String({ pattern: '^[0-9]+\\.[0-9]+\\.[0-9]+$', maxLength: 32 }),
    csharpVersion: Type.String({ pattern: '^[0-9]+\\.[0-9]+\\.[0-9]+-[0-9.]+\\+[a-f0-9]{40}$', maxLength: 96 }),
    dotnetVersion: Type.String({ pattern: '^[0-9]+\\.[0-9]+\\.[0-9]+$', maxLength: 32 }),
    parserVersions: strictObject({ markdown: version, ...languages }),
    counts: strictObject({ ...coverage, skipped: count, coverage: referenceCoverage }),
    profile, shards,
  }),
});
const recipeLabel = Type.String({ minLength: 1, maxLength: 256, pattern: '^[^\\s\\x00-\\x1f\\x7f]+$' });
const structural = v2Manifest.properties.indexMetadata.properties;
export const v3Manifest = strictObject({
  ...v2Manifest.properties,
  schemaVersion: Type.Literal(3),
  indexMetadata: strictObject({
    ...structural,
    embedding: strictObject({
      modelId: recipeLabel, modelRevision: recipeLabel, tokenizerVersion: recipeLabel,
      dimensions: Type.Integer({ minimum: 1, maximum: 4096 }),
      inputRecipe: recipeLabel, pooling: recipeLabel, normalization: recipeLabel, quantization: recipeLabel,
      assetDigest: Type.String({ pattern: '^[a-f0-9]{64}$' }),
    }),
    counts: strictObject({
      ...structural.counts.properties, vectors: strictObject({ sections: count, symbols: count }),
    }),
  }),
});
export const formatId = Type.String({ pattern: '^(?!constructor$|prototype$)[a-z][a-z0-9-]{0,31}$' });
const digest = Type.String({ pattern: '^[a-f0-9]{64}$' });
const packIdentity = Type.Union([
  strictObject({ id: formatId, version, adapter: Type.Literal('markdown') }),
  strictObject({ id: formatId, version, adapter: Type.Literal('tree-sitter'), abi: version, grammarDigest: digest, rulesDigest: digest }),
]);
export const structuralManifest = strictObject({
  schemaVersion: Type.Literal(4),
  ...provenance,
  source: informationSource,
  selectionDigest: digest,
  indexMetadata: strictObject({
    policyVersion: version, chunkerVersion: version, graphVersion: version, lexicalVersion: version,
    icuVersion: structural.icuVersion,
    packs: Type.Array(packIdentity, { minItems: 1, maxItems: 64 }),
    prunedReferences: Type.Optional(Type.Array(Type.Integer({ minimum: 0, maximum: 4096 }), { maxItems: 5000 })),
    counts: strictObject({ ...coverage, skipped: count, coverage: referenceCoverage }),
    profile: strictObject({ ...profile.properties, formats: Type.Record(formatId, count, { additionalProperties: false }) }),
    shards,
  }),
});
export type StructuralManifestDto = Static<typeof structuralManifest>;
const current = structuralManifest.properties.indexMetadata.properties;
export const informationManifest = strictObject({
  ...structuralManifest.properties,
  schemaVersion: Type.Literal(5),
  indexMetadata: strictObject({
    ...current, embedding: v3Manifest.properties.indexMetadata.properties.embedding,
    counts: strictObject({ ...current.counts.properties, vectors: strictObject({ sections: count, symbols: count }) }),
  }),
});
export type InformationManifestDto = Static<typeof informationManifest>;

// Frozen for identifying a previously verified head, never for new publications.
export const legacyManifest = strictObject({
  schemaVersion: Type.Literal(1),
  ...provenance,
  indexMetadata: strictObject({
    ...processing,
    rankingVersion: version,
    embedding: strictObject({
      modelId: label, modelRevision: label, tokenizerVersion: label,
      dimensions: Type.Integer({ minimum: 1, maximum: 4096 }),
    }),
    counts: strictObject({ ...coverage, vectors: count, skipped: count }),
    shards,
  }),
});

type Historical = Static<typeof v2Manifest> | Static<typeof v3Manifest>;

function validManifest(value: Historical | StructuralManifestDto | InformationManifestDto | Static<typeof legacyManifest>) {
  const { counts, shards } = value.indexMetadata;
  const date = new Date(value.lastIndexedAt);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value.lastIndexedAt.slice(0, 10) &&
    value.lastIndexedBy.name.trim() && value.repositoryId.trim() &&
    value.source.ref !== `refs/heads/${INFORMATION_BRANCH}` &&
    !value.source.ref.startsWith('refs/heads/software-factory-artifacts-') &&
    counts.files === shards.length &&
    new Set(shards.map(({ path }) => path)).size === shards.length &&
    shards.reduce((sum, entry) => sum + entry.bytes, 0) <= 64 * 1024 * 1024;
}

function validStructural(value: Historical | StructuralManifestDto | InformationManifestDto) {
  const { references, skipped, coverage: { resolved, missing, ambiguous, unsupported, malformed } } = value.indexMetadata.counts;
  return validManifest(value) && references === resolved + missing + ambiguous + unsupported && malformed <= skipped;
}

export function parseHistoricalManifest(value: unknown, schema: 2 | 3): Historical {
  const invalid = new Error('Invalid repository information manifest');
  if (schema === 2) {
    if (!Value.Check(v2Manifest, value) || !validStructural(value)) throw invalid;
    return value;
  }
  if (!Value.Check(v3Manifest, value) || !validStructural(value)) throw invalid;
  checkVectorCounts(value.indexMetadata);
  return value;
}

function checkVectorCounts({ counts: { vectors, sections, symbols }, profile }: InformationManifestDto['indexMetadata'] |
  Static<typeof v3Manifest>['indexMetadata']) {
  if (vectors.sections < sections || vectors.symbols !== symbols || vectors.sections + vectors.symbols !== profile.passages) {
    throw new Error('Invalid repository information manifest');
  }
}

type Identity = Static<typeof packIdentity>;

function matches(pack: Identity, pin: Identity | undefined) {
  if (!pin || pack.version !== pin.version || pack.adapter !== pin.adapter) return false;
  return pack.adapter === 'markdown' || (pin.adapter === 'tree-sitter' && pack.abi === pin.abi &&
    pack.grammarDigest === pin.grammarDigest && pack.rulesDigest === pin.rulesDigest);
}

function validPruning({ prunedReferences, counts }: StructuralManifestDto['indexMetadata']) {
  if (!prunedReferences) return true;
  const pruned = prunedReferences.reduce((sum, n) => sum + n, 0);
  return prunedReferences.length > counts.files && prunedReferences.length <= counts.files + counts.skipped &&
    pruned > 0 && pruned + counts.references <= 262_144;
}

function checkPacks(value: StructuralManifestDto | InformationManifestDto, catalog: readonly Identity[]) {
  if (!validStructural(value) || !validPruning(value.indexMetadata)) {
    throw new Error('Invalid repository information manifest');
  }
  const { packs, profile: { formats, passages }, counts } = value.indexMetadata;
  const pins = new Map(catalog.map(pack => [pack.id, pack]));
  if (pins.size !== catalog.length || Object.keys(formats).length !== packs.length ||
    packs.some((pack, i) => (i > 0 && packs[i - 1]!.id >= pack.id) || !Object.hasOwn(formats, pack.id) ||
      !matches(pack, pins.get(pack.id))) || Object.values(formats).reduce((sum, n) => sum + n, 0) !== counts.files ||
    passages < counts.symbols + counts.sections) throw new Error('Invalid repository information manifest');
}

export function parseStructuralManifest(value: unknown, catalog: readonly Identity[]): StructuralManifestDto {
  if (!Value.Check(structuralManifest, value)) throw new Error('Invalid repository information manifest');
  checkPacks(value, catalog);
  return value;
}

export function parseInformationManifest(value: unknown, catalog: readonly Identity[]): InformationManifestDto {
  if (!Value.Check(informationManifest, value)) throw new Error('Invalid repository information manifest');
  checkPacks(value, catalog);
  checkVectorCounts(value.indexMetadata);
  return value;
}

export function parseLegacyManifest(value: unknown) {
  const invalid = new Error('Invalid repository information manifest');
  if (!Value.Check(legacyManifest, value) || !validManifest(value)) throw invalid;
  const { counts, embedding } = value.indexMetadata;
  if (!embedding.modelId.trim() || !embedding.modelRevision.trim() || !embedding.tokenizerVersion.trim() ||
      counts.vectors !== counts.sections + counts.symbols) throw invalid;
  return value;
}
