import Type from 'typebox';
import Value from 'typebox/value';
import { names, nullable, strictObject } from '../../../shared/core/schemas.js';
import { informationOid, legacyManifest, parseLegacyManifest } from '../../../shared/slices/repository-information/manifest.js';
import { canonicalJson } from '../../core/security/digest.js';
import { validStoredPath } from './policy.js';
import { checkedShards } from './shards.js';
import type { SnapshotTree } from './types.js';

// Keep the original wire schema independent of changes to structural records.
const digest = Type.String({ pattern: '^[0-9a-f]{64}$' });
const offset = Type.Integer({ minimum: 0, maximum: 512 * 1024 });
const recordSchema = strictObject({
  id: digest, sourceId: digest, title: Type.String({ maxLength: 1024 }),
  start: offset, end: offset, kind: names('section', 'declaration'),
  terms: Type.Array(Type.String({ maxLength: 64 }), { maxItems: 512 }),
  signature: Type.Optional(Type.String({ maxLength: 4096 })),
  declarationKind: Type.Optional(Type.String({ maxLength: 64 })),
  language: Type.Optional(names('typescript', 'csharp')),
});
const fileSchema = strictObject({
  file: strictObject({ path: Type.String({ maxLength: 1024 }), blob: informationOid, size: offset }),
  records: Type.Array(recordSchema, { maxItems: 4096 }),
  vectors: Type.Array(Type.String({ maxLength: 22000 }), { maxItems: 4096 }),
  links: Type.Array(strictObject({ pathId: digest, anchorId: nullable(digest) })),
  edges: Type.Array(strictObject({ state: names('missing', 'resolved', 'ambiguous'), target: nullable(digest) })),
  inbound: Type.Integer({ minimum: 0 }),
});
export const legacySchemaText = canonicalJson({ manifest: legacyManifest, shard: fileSchema });

function checkVector(encoded: string, dimensions: number) {
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length !== dimensions * 4 || bytes.toString('base64') !== encoded) throw new Error('Invalid vector length');
  for (let i = 0; i < bytes.length; i += 4) {
    if (!Number.isFinite(bytes.readFloatLE(i))) throw new Error('Invalid vector value');
  }
}

function legacyShard(text: string, dimensions: number) {
  const shard: unknown = JSON.parse(text);
  if (!Value.Check(fileSchema, shard) || !validStoredPath(shard.file.path, 1) || !/\.(?:md|cs|tsx?)$/iu.test(shard.file.path) ||
      shard.records.length !== shard.vectors.length || shard.edges.length !== shard.links.length) {
    throw new Error('Invalid information shard');
  }
  for (const record of shard.records) {
    if (record.start >= record.end || record.end > shard.file.size) throw new Error('Invalid evidence span');
  }
  for (const vector of shard.vectors) checkVector(vector, dimensions);
  return shard;
}

function checkRecipe({ embedding, parserVersions, chunkerVersion, rankingVersion, policyVersion }:
  ReturnType<typeof parseLegacyManifest>['indexMetadata']) {
  const original = embedding.modelId === '@ternlight/base' && embedding.modelRevision === '0.1.1' &&
    embedding.tokenizerVersion === '0.1.1';
  const bge = embedding.modelId === 'Xenova/bge-small-en-v1.5' &&
    embedding.modelRevision === 'ea104dacec62c0de699686887e3f920caeb4f3e3' &&
    embedding.tokenizerVersion === 'transformers.js-4.3.2:int8:cls:normalized:batch16:query-v1';
  const version = bge ? 2 : 1;
  const parsers = bge ? [[3, 2, 2]] : [[1, 1, 1], [2, 2, 2]];
  const known = parsers.some(([markdown, typescript, csharp]) => parserVersions.markdown === markdown &&
    parserVersions.typescript === typescript && parserVersions.csharp === csharp);
  if ((!original && !bge) || embedding.dimensions !== 384 || policyVersion !== 1 || rankingVersion !== version ||
    chunkerVersion !== version || !known) throw new Error('INCOMPATIBLE');
}

export function checkLegacyHead(tree: SnapshotTree) {
  const raw: unknown = JSON.parse(tree.get('manifest.json') ?? 'null');
  const manifest = parseLegacyManifest(raw);
  checkRecipe(manifest.indexMetadata);
  const { counts, embedding, shards } = manifest.indexMetadata;
  const paths = new Set<string>();
  let sections = 0, symbols = 0, references = 0;
  for (const text of checkedShards(tree, shards)) {
    const shard = legacyShard(text, embedding.dimensions);
    if (paths.has(shard.file.path)) throw new Error('Invalid information inventory');
    paths.add(shard.file.path);
    references += shard.edges.length;
    for (const record of shard.records) {
      if (record.kind === 'section') sections++;
      else symbols++;
    }
  }
  if (sections !== counts.sections || symbols !== counts.symbols || references !== counts.references) {
    throw new Error('Invalid information inventory');
  }
  return manifest;
}
