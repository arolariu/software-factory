import Type, { type Static } from 'typebox';
import Value from 'typebox/value';
import { names, nullable, strictObject } from '../../../shared/core/schemas.js';
import { formatId, informationManifest, informationOid, legacyManifest, parseInformationManifest, parseStructuralManifest, structuralManifest,
  type InformationManifestDto, type StructuralManifestDto } from '../../../shared/slices/repository-information/manifest.js';
import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { formatFor, languagePacks, packIdentities } from './catalog.js';
import { resolveGraph } from './graph.js';
import { bound } from './inventory.js';
import { evidenceId, validTerms } from './lexical.js';
import { validStoredPath, maxSourceBytes } from './policy.js';
import { profileFor } from './profile.js';
import { checkVectors } from './vectors.js';
import type { FileFacts, LanguagePack, ResolvedGraph, SnapshotTree } from './types.js';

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
  strictObject({ ...record, kind: Type.Literal('section'), anchorId: nullable(digest), digest }),
  strictObject({
    ...record, kind: Type.Literal('declaration'), signature: Type.String({ minLength: 1, maxLength: 4096 }),
    terms: Type.Array(Type.String({ minLength: 1, maxLength: 256 }), { maxItems: 512 }),
    declarationKind: Type.String({ pattern: '^[a-z][a-z0-9_]{0,63}$' }),
    language: formatId,
  }),
]);
const resolution = { state: names('missing', 'resolved', 'ambiguous', 'unsupported'), target: nullable(digest) };
const structuralFile = strictObject({
  file: strictObject({ path: Type.String({ maxLength: 1024 }), blob: informationOid, size: offset }),
  records: Type.Array(recordSchema, { maxItems: 4096 }),
  links: Type.Array(strictObject({ ...span, kind: names('link', 'import'), pathId: digest, anchorId: nullable(digest) }),
    { maxItems: 4096 }),
  edges: Type.Array(strictObject({ ...span, source: digest, kind: names('contains', 'defines', 'link', 'import'),
    ...resolution }), { maxItems: 8192 }),
  inbound: Type.Integer({ minimum: 0 }),
});
const fileSchema = strictObject({
  ...structuralFile.properties,
  vectors: Type.Array(strictObject({ id: digest, data: Type.String({ minLength: 1, maxLength: 21848 }) }), { maxItems: 4096 }),
});
export type IndexedFile = Static<typeof fileSchema>;
// Preserve the exact published schema bytes unless the Git ref requires the wider character set.
function schemaTexts(manifest: typeof informationManifest | typeof structuralManifest, shard: typeof structuralFile | typeof fileSchema) {
  const source = legacyManifest.properties.source;
  const original = canonicalJson({ manifest: strictObject({ ...manifest.properties, source }), shard });
  const expanded = canonicalJson({ manifest, shard });
  return {
    matches: (text?: string) => text === original || text === expanded,
    forRef: (ref: string) => Value.Check(source.properties.ref, ref) ? original : expanded,
  };
}
export const structuralSchemaText = schemaTexts(structuralManifest, structuralFile);
export const schemaText = schemaTexts(informationManifest, fileSchema);

export function countsFor(files: readonly FileFacts[], skipped: number, coverage: ResolvedGraph['coverage'], malformed: number) {
  const counts = { files: files.length, sections: 0, symbols: 0, references: 0, skipped, coverage: { ...coverage, malformed } };
  for (const file of files) {
    counts.references += file.links.length;
    for (const [index, record] of file.records.entries()) {
      if (record.kind === 'declaration') counts.symbols++;
      else if (record.sourceId !== file.records[index - 1]?.sourceId) counts.sections++;
    }
  }
  return counts;
}

function validRecord(record: FileFacts['records'][number], pack: LanguagePack) {
  const { terms, frequencies, length, title } = record;
  if (terms.length !== frequencies.length || new Set(terms).size !== terms.length ||
      length !== frequencies.reduce((sum, n) => sum + n, 0) || /[\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(title) ||
      !validTerms(terms, record.kind === 'declaration' ? record.signature : undefined)) return false;
  if (record.kind === 'section') return pack.adapter === 'markdown';
  return pack.adapter === 'tree-sitter' && record.language === pack.id &&
    /^[\p{L}_$][\p{L}\p{M}\p{N}_$.]*$/u.test(title) && (record.signature === title ||
      (record.signature.startsWith(`${title}(`) && /^\([\p{L}\p{M}\p{N}_$.,:<>?[\] |&]*\)$/u.test(record.signature.slice(title.length))));
}

export function checkFacts(value: FileFacts, policyVersion: number, packs: readonly LanguagePack[], seen: Set<string>) {
  const format = formatFor(value.file.path, packs);
  const pack = packs.find(item => item.id === format);
  if (!pack || !validStoredPath(value.file.path, policyVersion, packs)) throw new Error('Invalid information shard');
  let offset = 0;
  for (const record of value.records) {
    const { start, end, sourceId, id } = record;
    if (start < offset || start >= end || end > value.file.size || end - start > 4096 ||
        !validRecord(record, pack) || id !== evidenceId(sourceId, value.file.blob, start, end) || seen.has(id)) {
      throw new Error('Invalid evidence span');
    }
    offset = end;
    seen.add(id);
  }
  if (pack.adapter === 'markdown') checkSections(value.records);
  checkLinks(value, pack);
}

function checkSections(records: FileFacts['records']) {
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

function checkLinks(value: FileFacts, pack: LanguagePack) {
  let offset = 0;
  for (const link of value.links) {
    const valid = link.kind === 'link' ? pack.adapter === 'markdown' : !link.anchorId && pack.imports;
    if (!valid || offset > link.start || link.start >= link.end || link.end > value.file.size) throw new Error('Invalid reference');
    offset = link.end;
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

export function checkedGraph(files: (FileFacts & Pick<IndexedFile, 'edges' | 'inbound'>)[]) {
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

function readManifest(tree: SnapshotTree): unknown {
  checkIndexBytes([...tree.values()].reduce((sum, text) => sum + Buffer.byteLength(text), 0));
  return JSON.parse(tree.get('manifest.json') ?? 'null');
}

function validateFiles<T extends Static<typeof structuralFile>>(tree: SnapshotTree, catalog: readonly LanguagePack[],
  manifest: InformationManifestDto | StructuralManifestDto, read: (value: unknown) => T) {
  const schema = manifest.schemaVersion === 4 ? structuralSchemaText : schemaText;
  if (tree.get('schema.json') !== schema.forRef(manifest.source.ref)) throw new Error('Foreign branch content');
  if (tree.get('manifest.json') !== canonicalJson(manifest)) throw new Error('Foreign branch content');
  const { shards, counts, profile, policyVersion } = manifest.indexMetadata;
  const packs = catalog.filter(pack => Object.hasOwn(profile.formats, pack.id));
  bound('References', 'items', counts.references, 262_144);
  const seen = new Set<string>();
  const files = checkedShards(tree, shards).map((text, i) => {
    const file = read(JSON.parse(text));
    if ((!file.records.length && !file.links.length) ||
      shards[i]!.path !== `records/${String(i).padStart(4, '0')}.json`) throw new Error('Invalid information shard');
    checkFacts(file, policyVersion, packs, seen);
    return file;
  });
  const graph = checkedGraph(files);
  const facts = countsFor(files, counts.skipped, graph.coverage, counts.coverage.malformed);
  const expected = manifest.schemaVersion === 4 ? facts :
    { ...facts, vectors: { sections: seen.size - facts.symbols, symbols: facts.symbols } };
  if (canonicalJson(expected) !== canonicalJson(counts) ||
    canonicalJson(profileFor(files, packs)) !== canonicalJson(profile)) throw new Error('Invalid information inventory');
  return { files, graph };
}

export function validateStructure(tree: SnapshotTree, catalog = languagePacks) {
  const manifest = parseStructuralManifest(readManifest(tree), packIdentities(catalog));
  const result = validateFiles(tree, catalog, manifest, file => {
    if (!Value.Check(structuralFile, file)) throw new Error('Invalid information shard');
    return file;
  });
  return { manifest, ...result };
}

export function validateSnapshot(tree: SnapshotTree, catalog = languagePacks) {
  const manifest = parseInformationManifest(readManifest(tree), packIdentities(catalog));
  const result = validateFiles(tree, catalog, manifest, file => {
    if (!Value.Check(fileSchema, file)) throw new Error('Invalid information shard');
    return file;
  });
  for (const file of result.files) checkVectors(file, manifest.indexMetadata.embedding.dimensions);
  return { manifest, ...result };
}
