import Type, { type Static } from 'typebox';
import Value from 'typebox/value';
import { names, nullable, strictObject } from '../../../shared/core/schemas.js';
import { informationManifest, informationOid, parseInformationManifest, parseUnscopedManifest, unscopedManifest,
  type InformationManifestDto } from '../../../shared/slices/repository-information/manifest.js';
import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { bound } from './inventory.js';
import { evidenceId } from './lexical.js';
import { validStoredPath, maxSourceBytes } from './policy.js';
import type { SnapshotTree } from './types.js';

const digest = Type.String({ pattern: '^[0-9a-f]{64}$' });
const offset = Type.Integer({ minimum: 0, maximum: maxSourceBytes });
const record = {
  id: digest, sourceId: digest, title: Type.String({ maxLength: 1024 }),
  start: offset, end: offset,
  terms: Type.Array(Type.String({ maxLength: 64 }), { maxItems: 512 }),
};
const recordSchema = Type.Union([
  strictObject({ ...record, kind: Type.Literal('section') }),
  strictObject({
    ...record, kind: Type.Literal('declaration'), signature: Type.String({ minLength: 1, maxLength: 4096 }),
    declarationKind: Type.String({ minLength: 1, maxLength: 64 }), language: names('typescript', 'csharp'),
  }),
]);
const fileSchema = strictObject({
  file: strictObject({ path: Type.String({ maxLength: 1024 }), blob: informationOid, size: offset }),
  records: Type.Array(recordSchema, { minItems: 1, maxItems: 4096 }),
  links: Type.Array(strictObject({ pathId: digest, anchorId: nullable(digest) })),
  edges: Type.Array(strictObject({ state: names('missing', 'resolved', 'ambiguous'), target: nullable(digest) })),
  inbound: Type.Integer({ minimum: 0 }),
});
export type IndexedFile = Static<typeof fileSchema>;
export const schemaText = canonicalJson({ manifest: informationManifest, shard: fileSchema });
export const unscopedSchemaText = canonicalJson({ manifest: unscopedManifest, shard: fileSchema });

export function countsFor(files: readonly IndexedFile[], skipped: number) {
  const counts = { files: files.length, sections: 0, symbols: 0, references: 0, skipped };
  for (const file of files) {
    counts.references += file.edges.length;
    for (const [index, record] of file.records.entries()) {
      if (record.kind === 'declaration') counts.symbols++;
      else if (record.sourceId !== file.records[index - 1]?.sourceId) counts.sections++;
    }
  }
  return counts;
}

function parseFile(text: string, policyVersion: number) {
  const value: unknown = JSON.parse(text);
  if (!Value.Check(fileSchema, value) || !validStoredPath(value.file.path, policyVersion) || value.edges.length !== value.links.length) {
    throw new Error('Invalid information shard');
  }
  const markdown = /\.md$/iu.test(value.file.path);
  let offset = 0;
  for (const record of value.records) {
    const { start, end, sourceId, id } = record;
    if (start < offset || start >= end || end > value.file.size || end - start > 4096 ||
        markdown !== (record.kind === 'section') || (markdown && start !== offset) ||
        id !== evidenceId(sourceId, value.file.blob, start, end)) throw new Error('Invalid evidence span');
    offset = end;
  }
  if (markdown && offset !== value.file.size) throw new Error('Incomplete section coverage');
  return value;
}

export function checkedShards(tree: SnapshotTree, shards: InformationManifestDto['indexMetadata']['shards']) {
  if (tree.size !== shards.length + 2) throw new Error('Foreign branch content');
  return shards.map(shard => {
    const text = tree.get(shard.path);
    if (!text || Buffer.byteLength(text) !== shard.bytes || sha256Hex(text) !== shard.digest) {
      throw new Error('Invalid information shard digest');
    }
    return text;
  });
}

export function checkIndexBytes(bytes: number) {
  bound('Index', 'bytes', bytes, 64 * 1024 ** 2);
}

function readSnapshot<T extends Static<typeof unscopedManifest>>(tree: SnapshotTree, schema: string, parse: (value: unknown) => T) {
  if (tree.get('schema.json') !== schema) throw new Error('Foreign branch content');
  checkIndexBytes([...tree.values()].reduce((sum, text) => sum + Buffer.byteLength(text), 0));
  const raw: unknown = JSON.parse(tree.get('manifest.json') ?? 'null');
  const manifest = parse(raw);
  const { shards, counts } = manifest.indexMetadata;
  const files = checkedShards(tree, shards).map(text => parseFile(text, manifest.indexMetadata.policyVersion));
  if (new Set(files.map(f => f.file.path)).size !== files.length ||
    canonicalJson(countsFor(files, counts.skipped)) !== canonicalJson(counts)) throw new Error('Invalid information inventory');
  return { manifest, files };
}

export function validateSnapshot(tree: SnapshotTree) {
  return readSnapshot(tree, schemaText, parseInformationManifest);
}

export function checkUnscopedHead(tree: SnapshotTree) {
  return readSnapshot(tree, unscopedSchemaText, parseUnscopedManifest).manifest;
}
