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

export const informationManifest = strictObject({
  schemaVersion: Type.Literal(1),
  repositoryId: label,
  source: informationSource,
  lastIndexedAt: at,
  lastIndexedBy: strictObject({ name: label }),
  indexMetadata: strictObject({
    policyVersion: version,
    parserVersions: strictObject({ markdown: version, typescript: version, csharp: version }),
    chunkerVersion: version,
    rankingVersion: version,
    embedding: strictObject({
      modelId: label, modelRevision: label, tokenizerVersion: label,
      dimensions: Type.Integer({ minimum: 1, maximum: 4096 }),
    }),
    counts: strictObject({
      files: count, sections: count, symbols: count, references: count, vectors: count, skipped: count,
    }),
    shards: Type.Array(shard, { maxItems: 4096 }),
  }),
});
export type InformationManifestDto = Static<typeof informationManifest>;

export function parseInformationManifest(value: unknown): InformationManifestDto {
  const invalid = new Error('Invalid repository information manifest');
  if (!Value.Check(informationManifest, value)) throw invalid;
  const { counts, shards, embedding } = value.indexMetadata;
  const date = new Date(value.lastIndexedAt);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value.lastIndexedAt.slice(0, 10) ||
      !value.lastIndexedBy.name.trim() || !value.repositoryId.trim() ||
      !embedding.modelId.trim() || !embedding.modelRevision.trim() || !embedding.tokenizerVersion.trim() ||
      value.source.ref === `refs/heads/${INFORMATION_BRANCH}` ||
      value.source.ref.startsWith('refs/heads/software-factory-artifacts-') ||
      counts.vectors !== counts.sections + counts.symbols ||
      (counts.files === 0) !== (shards.length === 0) ||
      new Set(shards.map(({ path }) => path)).size !== shards.length ||
      shards.reduce((sum, entry) => sum + entry.bytes, 0) > 64 * 1024 * 1024) throw invalid;
  return value;
}
