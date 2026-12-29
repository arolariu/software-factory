import Type, { type Static } from 'typebox';
import Value from 'typebox/value';
import { names, nullable, strictObject } from '../../../shared/core/schemas.js';
import { informationManifest, informationOid, parseInformationManifest } from '../../../shared/slices/repository-information/manifest.js';
import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { eligiblePath, maxSourceBytes } from './policy.js';
import type { SnapshotTree } from './types.js';

const digest = Type.String({ pattern: '^[0-9a-f]{64}$' });
const offset = Type.Integer({ minimum: 0, maximum: maxSourceBytes });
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
export type IndexedFile = Static<typeof fileSchema>;
export const schemaText = canonicalJson({ manifest: informationManifest, shard: fileSchema });

export function decodeVector(encoded: string, dimensions: number) {
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length !== dimensions * 4 || bytes.toString('base64') !== encoded) throw new Error('Invalid vector length');
  const vector = Float32Array.from({ length: dimensions }, (_, i) => bytes.readFloatLE(i * 4));
  if (!vector.every(Number.isFinite)) throw new Error('Invalid vector value');
  return vector;
}

export function countsFor(files: readonly IndexedFile[], skipped: number) {
  const counts = { files: files.length, sections: 0, symbols: 0, references: 0, vectors: 0, skipped };
  for (const file of files) {
    counts.references += file.edges.length;
    counts.vectors += file.vectors.length;
    for (const record of file.records) counts[record.kind === 'section' ? 'sections' : 'symbols']++;
  }
  return counts;
}

function parseFile(text: string, dimensions: number) {
  const value: unknown = JSON.parse(text);
  if (!Value.Check(fileSchema, value) || !eligiblePath(value.file.path) ||
      value.records.length !== value.vectors.length || value.edges.length !== value.links.length) {
    throw new Error('Invalid information shard');
  }
  for (const record of value.records) {
    if (record.start >= record.end || record.end > value.file.size) throw new Error('Invalid evidence span');
  }
  for (const vector of value.vectors) decodeVector(vector, dimensions);
  return value;
}

export function validateSnapshot(tree: SnapshotTree) {
  const raw: unknown = JSON.parse(tree.get('manifest.json') ?? 'null');
  const manifest = parseInformationManifest(raw);
  const { shards, embedding, counts } = manifest.indexMetadata;
  if (tree.size !== shards.length + 2 || tree.get('schema.json') !== schemaText) throw new Error('Foreign branch content');
  const files = shards.map(shard => {
    const text = tree.get(shard.path);
    if (!text || Buffer.byteLength(text) !== shard.bytes || sha256Hex(text) !== shard.digest) {
      throw new Error('Invalid information shard digest');
    }
    return parseFile(text, embedding.dimensions);
  });
  if (new Set(files.map(f => f.file.path)).size !== files.length ||
    canonicalJson(countsFor(files, counts.skipped)) !== canonicalJson(counts)) throw new Error('Invalid information inventory');
  return { manifest, files };
}
