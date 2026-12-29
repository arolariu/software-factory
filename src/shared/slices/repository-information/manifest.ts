import Type, { type Static } from 'typebox';
import Value from 'typebox/value';
import { at, strictObject } from '../../core/schemas.js';

export const INFORMATION_BRANCH = 'software-factory-information';
export const informationOid = Type.String({ pattern: '^[a-f0-9]{40}(?:[a-f0-9]{24})?$' });
export const informationSource = strictObject({
  ref: Type.String({ pattern: '^refs/heads/[^\\s\\x00-\\x1f\\x7f]+$', maxLength: 512 }),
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
  source: informationSource,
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

// The original structural format cannot prove which groups produced no records.
export const unscopedManifest = strictObject({
  schemaVersion: Type.Literal(2),
  ...provenance,
  indexMetadata: strictObject({ ...processing, counts: strictObject({ ...coverage, skipped: count }), shards }),
});
export const scopedManifest = strictObject({
  ...unscopedManifest.properties,
  selectionDigest: Type.String({ pattern: '^[a-f0-9]{64}$' }),
});
const languages = { typescript: version, tsx: version, csharp: version, javascript: version,
  python: version, go: version, rust: version, java: version };
export const referenceCoverage = strictObject({ resolved: count, missing: count, ambiguous: count, malformed: count });
const statistic = Type.Integer({ minimum: 0, maximum: 1_000_000_000 });
const profile = strictObject({
  formats: strictObject({ markdown: count, typescript: count, tsx: count, csharp: count, javascript: count,
    python: count, go: count, rust: count, java: count }),
  scripts: strictObject({ latin: statistic, han: statistic, kana: statistic, hangul: statistic,
    thai: statistic, cyrillic: statistic, arabic: statistic, other: statistic }),
  identifiers: strictObject({ camel: count, pascal: count, snake: count, other: count }),
  passages: count, terms: statistic, distinct: statistic,
});
export const informationManifest = strictObject({
  ...scopedManifest.properties,
  indexMetadata: strictObject({
    policyVersion: version, chunkerVersion: version, graphVersion: version,
    lexicalVersion: version, icuVersion: Type.String({ pattern: '^[0-9]+(?:\\.[0-9]+){1,3}$', maxLength: 32 }),
    parserVersions: strictObject({ markdown: version, ...languages }),
    counts: strictObject({ ...coverage, skipped: count, coverage: referenceCoverage }),
    profile, shards,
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

function validManifest(value: Static<typeof unscopedManifest> | Static<typeof legacyManifest>) {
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

export function parseInformationManifest(value: unknown): InformationManifestDto {
  if (!Value.Check(informationManifest, value) || !validManifest(value)) {
    throw new Error('Invalid repository information manifest');
  }
  const { references, skipped, coverage: { resolved, missing, ambiguous, malformed } } = value.indexMetadata.counts;
  if (references !== resolved + missing + ambiguous || malformed > skipped) throw new Error('Invalid repository information manifest');
  return value;
}

export function parsePreviousManifest(value: unknown, scoped: boolean) {
  if (!Value.Check(scoped ? scopedManifest : unscopedManifest, value) || !validManifest(value)) {
    throw new Error('Invalid repository information manifest');
  }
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
