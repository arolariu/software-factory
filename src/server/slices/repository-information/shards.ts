import Type, { type Static } from 'typebox';
import Value from 'typebox/value';
import { names, nullable, strictObject } from '../../../shared/core/schemas.js';
import { informationManifest, informationOid, parseInformationManifest, parseStructuralManifest, structuralManifest,
  type InformationManifestDto } from '../../../shared/slices/repository-information/manifest.js';
import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { validDeclaration } from './declarations.js';
import { resolveGraph } from './graph.js';
import { bound } from './inventory.js';
import { evidenceId, validTerms } from './lexical.js';
import { compilerFor, validStoredPath, maxSourceBytes, sourceFormat } from './policy.js';
import { profileFor } from './profile.js';
import { checkVectors } from './vectors.js';
import type { EvidenceRecord, ResolvedGraph, SnapshotTree } from './types.js';

const digest = Type.String({ pattern: '^[0-9a-f]{64}$' });
const offset = Type.Integer({ minimum: 0, maximum: maxSourceBytes });
const span = { start: offset, end: offset };
const record = {
  id: digest, sourceId: digest, title: Type.String({ minLength: 1, maxLength: 1024 }), ...span,
  terms: Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: 512 }),
  frequencies: Type.Array(Type.Integer({ minimum: 1, maximum: 65536 }), { maxItems: 512 }),
  length: Type.Integer({ minimum: 0, maximum: 65536 }),
};
const recordSchema = Type.Union([
  strictObject({ ...record, kind: Type.Literal('section'), anchorId: nullable(digest) }),
  strictObject({
    ...record, kind: Type.Literal('declaration'), signature: Type.String({ minLength: 1, maxLength: 4096 }),
    terms: Type.Array(Type.String({ minLength: 1, maxLength: 256 }), { maxItems: 512 }),
    declarationKind: Type.String({ minLength: 1, maxLength: 64 }),
    language: names('typescript', 'tsx', 'javascript', 'csharp', 'python', 'go', 'rust', 'java'),
  }),
]);
const resolution = { state: names('missing', 'resolved', 'ambiguous', 'unsupported'), target: nullable(digest) };
const structuralFile = strictObject({
  file: strictObject({ path: Type.String({ maxLength: 1024 }), blob: informationOid, size: offset }),
  records: Type.Array(recordSchema, { maxItems: 4096 }),
  links: Type.Array(strictObject({ ...span, kind: names('link', 'import'), pathId: digest, anchorId: nullable(digest) }),
    { maxItems: 4096 }),
  bindings: Type.Optional(Type.Array(strictObject({ ...span, ...resolution }), { minItems: 1, maxItems: 4096 })),
  edges: Type.Array(strictObject({ ...span, source: digest, kind: names('contains', 'defines', 'link', 'import', 'call'),
    ...resolution }), { maxItems: 8192 }),
  inbound: Type.Integer({ minimum: 0 }),
});
type StructuralFile = Static<typeof structuralFile>;
export const structuralSchemaText = canonicalJson({ manifest: structuralManifest, shard: structuralFile });
const fileSchema = strictObject({
  ...structuralFile.properties,
  vectors: Type.Array(strictObject({ id: digest, data: Type.String({ minLength: 1, maxLength: 21848 }) }), { maxItems: 4096 }),
});
export type IndexedFile = Static<typeof fileSchema>;
export const schemaText = canonicalJson({ manifest: informationManifest, shard: fileSchema });

function structuralCounts(files: readonly StructuralFile[], skipped: number, coverage: ResolvedGraph['coverage'], malformed: number) {
  const counts = { files: files.length, sections: 0, symbols: 0, references: 0, skipped, coverage: { ...coverage, malformed } };
  for (const file of files) {
    counts.references += file.links.length + (file.bindings?.length ?? 0);
    for (const [index, record] of file.records.entries()) {
      if (record.kind === 'declaration') counts.symbols++;
      else if (record.sourceId !== file.records[index - 1]?.sourceId) counts.sections++;
    }
  }
  return counts;
}

export function countsFor(files: readonly IndexedFile[], skipped: number, coverage: ResolvedGraph['coverage'], malformed: number) {
  const counts = structuralCounts(files, skipped, coverage, malformed);
  const total = files.reduce((sum, file) => sum + file.vectors.length, 0);
  return { ...counts, vectors: { sections: total - counts.symbols, symbols: counts.symbols } };
}

function validRecord(record: EvidenceRecord, format: ReturnType<typeof sourceFormat>) {
  const { terms, frequencies, length, title } = record;
  if (terms.length !== frequencies.length || new Set(terms).size !== terms.length ||
      length !== frequencies.reduce((sum, n) => sum + n, 0) || /[\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(title) ||
      !validTerms(terms, record.kind === 'declaration' ? record.signature : undefined)) return false;
  if (record.kind === 'section') return format === 'markdown';
  return record.language === format && validDeclaration(format, record.declarationKind) &&
    /^[\p{L}_$][\p{L}\p{M}\p{N}_$.]*$/u.test(title) && (record.signature === title ||
      (record.signature.startsWith(`${title}(`) && /^\([\p{L}\p{M}\p{N}_$.,:<>?[\] |&]*\)$/u.test(record.signature.slice(title.length))));
}

function checkFile(value: StructuralFile, policyVersion: number) {
  if (!validStoredPath(value.file.path, policyVersion) ||
    (!value.records.length && !value.links.length && !value.bindings)) throw new Error('Invalid information shard');
  const format = sourceFormat(value.file.path);
  let offset = 0;
  for (const record of value.records) {
    const { start, end, sourceId, id } = record;
    if (start < offset || start >= end || end > value.file.size || end - start > 4096 ||
        !validRecord(record, format) || id !== evidenceId(sourceId, value.file.blob, start, end)) {
      throw new Error('Invalid evidence span');
    }
    offset = end;
  }
  if (format === 'markdown') checkSections(value.records);
  checkLinks(value, format!);
  checkBindings(value);
}

function checkSections(records: EvidenceRecord[]) {
  const seen = new Set<string>();
  let previous;
  for (const record of records) {
    if (record.kind !== 'section') throw new Error('Invalid section');
    if (previous?.sourceId === record.sourceId) {
      if (record.start !== previous.end || previous.anchorId !== record.anchorId ||
        previous.title !== record.title) throw new Error('Invalid continuation');
    } else if (seen.has(record.sourceId)) throw new Error('Invalid section');
    seen.add(record.sourceId);
    previous = record;
  }
}

function checkLinks(value: StructuralFile, format: string) {
  let offset = 0;
  for (const link of value.links) {
    const valid = link.kind === 'link' ? format === 'markdown' :
      !link.anchorId && ['typescript', 'tsx', 'javascript'].includes(format);
    if (!valid || offset > link.start || link.start >= link.end || link.end > value.file.size) throw new Error('Invalid reference');
    offset = link.end;
  }
}

function checkBindings(value: StructuralFile) {
  if (!value.bindings) return;
  if (!compilerFor(value.file.path)) throw new Error('Invalid binding');
  bound('References', 'items', value.links.length + value.bindings.length, 4096);
  let lastStart = -1, lastEnd = -1;
  for (const { start, end, state, target } of value.bindings) {
    if (start < lastStart || (start === lastStart && end <= lastEnd) || start >= end || end > value.file.size ||
        (state === 'resolved') !== (target !== null)) throw new Error('Invalid binding');
    lastStart = start;
    lastEnd = end;
  }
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

function checkedGraph(files: StructuralFile[]) {
  const paths = new Set(files.map(file => sha256Hex(file.file.path)));
  const graph = resolveGraph(files);
  if (paths.size !== files.length) throw new Error('Invalid information inventory');
  for (const [i, { edges, inbound, links }] of files.entries()) {
    const expected = graph.entries[i]!;
    if ((i && Buffer.compare(Buffer.from(files[i - 1]!.file.path), Buffer.from(files[i]!.file.path)) >= 0) ||
      links.some(link => !paths.has(link.pathId)) || inbound !== expected.inbound ||
      canonicalJson(edges) !== canonicalJson(expected.edges)) throw new Error('FOREIGN_BRANCH');
  }
  return graph;
}

function readManifest(tree: SnapshotTree, schema: string): unknown {
  if (tree.get('schema.json') !== schema) throw new Error('Foreign branch content');
  checkIndexBytes([...tree.values()].reduce((sum, text) => sum + Buffer.byteLength(text), 0));
  return JSON.parse(tree.get('manifest.json') ?? 'null');
}

export function checkStructuralHead(tree: SnapshotTree) {
  const manifest = parseStructuralManifest(readManifest(tree, structuralSchemaText));
  const { shards, counts, profile, policyVersion } = manifest.indexMetadata;
  bound('References', 'items', counts.references, 262_144);
  const files = checkedShards(tree, shards).map(text => {
    const file: unknown = JSON.parse(text);
    if (!Value.Check(structuralFile, file)) throw new Error('Invalid information shard');
    checkFile(file, policyVersion);
    return file;
  });
  const graph = checkedGraph(files);
  const expected = structuralCounts(files, counts.skipped, graph.coverage, counts.coverage.malformed);
  if (canonicalJson(expected) !== canonicalJson(counts) ||
    canonicalJson(profileFor(files)) !== canonicalJson(profile)) throw new Error('Invalid information inventory');
  return manifest;
}

export function validateSnapshot(tree: SnapshotTree) {
  const manifest = parseInformationManifest(readManifest(tree, schemaText));
  const { shards, counts, profile, policyVersion, embedding } = manifest.indexMetadata;
  bound('References', 'items', counts.references, 262_144);
  const seen = new Set<string>();
  const files = checkedShards(tree, shards).map((text, i) => {
    const file: unknown = JSON.parse(text);
    if (!Value.Check(fileSchema, file) || shards[i]!.path !== `records/${String(i).padStart(4, '0')}.json`) {
      throw new Error('Invalid information shard');
    }
    checkFile(file, policyVersion);
    checkVectors(file, embedding.dimensions, seen);
    return file;
  });
  const graph = checkedGraph(files);
  const expected = countsFor(files, counts.skipped, graph.coverage, counts.coverage.malformed);
  if (canonicalJson(expected) !== canonicalJson(counts) ||
    canonicalJson(profileFor(files)) !== canonicalJson(profile)) throw new Error('Invalid information inventory');
  return { manifest, files, graph };
}
