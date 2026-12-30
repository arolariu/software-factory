import { posix } from 'node:path';
import Type, { type Static } from 'typebox';
import Value from 'typebox/value';
import { names, nullable, strictObject } from '../../../shared/core/schemas.js';
import { informationOid, parseHistoricalManifest, v2Manifest, v3Manifest } from '../../../shared/slices/repository-information/manifest.js';
import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { languagePacks } from './catalog.js';
import { bound } from './inventory.js';
import { profileFor } from './profile.js';
import { checkFacts, checkedGraph, checkedShards, checkIndexBytes, countsFor } from './shards.js';
import type { SnapshotTree } from './types.js';

// Frozen v2/v3 schema.json bytes. Validate only to recognize an already trusted parent.
const digest = Type.String({ pattern: '^[0-9a-f]{64}$' });
const offset = Type.Integer({ minimum: 0, maximum: 524_288 });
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
const v2File = strictObject({
  file: strictObject({ path: Type.String({ maxLength: 1024 }), blob: informationOid, size: offset }),
  records: Type.Array(recordSchema, { maxItems: 4096 }),
  links: Type.Array(strictObject({ ...span, kind: names('link', 'import'), pathId: digest, anchorId: nullable(digest) }),
    { maxItems: 4096 }),
  bindings: Type.Optional(Type.Array(strictObject({ ...span, ...resolution }), { minItems: 1, maxItems: 4096 })),
  edges: Type.Array(strictObject({ ...span, source: digest, kind: names('contains', 'defines', 'link', 'import', 'call'),
    ...resolution }), { maxItems: 8192 }),
  inbound: Type.Integer({ minimum: 0 }),
});
const v3File = strictObject({
  ...v2File.properties,
  vectors: Type.Array(strictObject({ id: digest, data: Type.String({ minLength: 1, maxLength: 21848 }) }), { maxItems: 4096 }),
});
type HistoricalFile = Static<typeof v2File>;
export const v2SchemaText = canonicalJson({ manifest: v2Manifest, shard: v2File });
export const v3SchemaText = canonicalJson({ manifest: v3Manifest, shard: v3File });
const parsers = { typescript: 5, tsx: 5, javascript: 1, csharp: 6, python: 2, go: 2, rust: 2, java: 2 };
const formats = languagePacks.filter(pack => pack.id === 'markdown' || Object.hasOwn(parsers, pack.id));

// Old snapshots did not pin any capture data, so only their original vocabulary is recognizable.
const javascript = ['class_declaration', 'method_definition', 'function_declaration', 'generator_function_declaration',
  'variable_declarator'];
const typescript = [...javascript, 'abstract_class_declaration', 'interface_declaration', 'enum_declaration',
  'type_alias_declaration', 'method_signature', 'abstract_method_signature', 'function_signature'];
const kinds = {
  javascript, typescript, tsx: typescript,
  csharp: ['class_declaration', 'interface_declaration', 'enum_declaration', 'struct_declaration',
    'record_declaration', 'namespace_declaration', 'method_declaration', 'constructor_declaration', 'property_declaration'],
  python: ['function_definition', 'class_definition'],
  go: ['type_spec', 'function_declaration', 'method_declaration'],
  rust: ['struct_item', 'enum_item', 'function_item', 'trait_item', 'function_signature_item', 'mod_item', 'type_item'],
  java: ['class_declaration', 'record_declaration', 'interface_declaration', 'enum_declaration',
    'constructor_declaration', 'method_declaration'],
};

function compatible({ schemaVersion, indexMetadata }: ReturnType<typeof parseHistoricalManifest>) {
  const { policyVersion, counts: _counts, profile: _profile, shards: _shards, icuVersion: _icu, ...recipe } = indexMetadata;
  if (![3, 4].includes(policyVersion)) return false;
  const csharp = schemaVersion === 2 && policyVersion === 3 && recipe.parserVersions.csharp === 5 ? 5 : parsers.csharp;
  const expected = {
    parserVersions: { ...parsers, csharp, markdown: schemaVersion + 2 }, graphVersion: 4, lexicalVersion: 2,
    chunkerVersion: schemaVersion + 1, typescriptVersion: '6.0.3', dotnetVersion: '10.0.16',
    csharpVersion: '5.0.0-2.25567.12+6c4a46a31302167b425d5e0a31ea83c9a9aa1d09',
    ...(schemaVersion === 3 && { embedding: {
      modelId: 'ibm-granite/granite-embedding-97m-multilingual-r2', modelRevision: 'd0638e6c9b1f30388df3fd3187951b547c422883',
      tokenizerVersion: 'transformers.js@4.3.2:4f2842d568e2724370aec203652a42ac783c7937f8347a1a2cc7506d71f1582f',
      dimensions: 384, inputRecipe: 'no-prefix:query-single:passage-file-batch16:specials-included:max512',
      pooling: 'cls', normalization: 'l2', quantization: 'model_quint8_avx2:onnxruntime-node@1.30.0:cpu',
      assetDigest: 'fbdac4c1249bd587500f4b6c953c1ffa6e93bb60846fd00682ab562cf403e8d6',
    } }),
  };
  return canonicalJson(recipe) === canonicalJson(expected);
}

function readFile(text: string, version: 2 | 3) {
  const file: unknown = JSON.parse(text);
  const invalid = new Error('Invalid information shard');
  if (version === 2) {
    if (!Value.Check(v2File, file)) throw invalid;
    return file;
  }
  if (!Value.Check(v3File, file) || file.vectors.length !== file.records.length) throw invalid;
  for (const [i, { id, data }] of file.vectors.entries()) {
    const bytes = Buffer.from(data, 'base64');
    if (id !== file.records[i]!.id || bytes.length !== 384 * 4 || bytes.toString('base64') !== data) throw invalid;
    let squared = 0;
    for (let j = 0; j < bytes.length; j += 4) squared += bytes.readFloatLE(j) ** 2;
    if (!Number.isFinite(squared) || Math.abs(Math.sqrt(squared) - 1) > 1e-5) throw invalid;
  }
  return file;
}

function scope(path: string) {
  if (path.endsWith('.cs')) return `cs:${posix.dirname(path)}`;
  return /\.tsx?$/u.test(path) && !path.endsWith('.d.ts') ? 'ts' : null;
}

function verifyCalls(files: HistoricalFile[], coverage: Static<typeof v2Manifest>['indexMetadata']['counts']['coverage']) {
  const targets = new Map<string, HistoricalFile>();
  for (const file of files) {
    const callable = file.file.path.endsWith('.cs') ? ['method_declaration'] :
      ['function_declaration', 'function_signature', 'generator_function_declaration'];
    for (const entry of file.records) {
      if (entry.kind !== 'declaration') continue;
      if (!kinds[entry.language].includes(entry.declarationKind)) throw new Error('Invalid historical declaration');
      if (callable.includes(entry.declarationKind)) targets.set(entry.id, file);
    }
  }
  let count = 0;
  for (const file of files) {
    if (!file.bindings) continue;
    bound('References', 'items', file.links.length + file.bindings.length, 4096);
    const source = sha256Hex(file.file.path);
    const calls = file.edges.splice(file.records.length + file.links.length);
    const expected = file.bindings.map(binding => ({ kind: 'call', source, ...binding }));
    if (!scope(file.file.path) || canonicalJson(calls) !== canonicalJson(expected)) throw new Error('Invalid historical calls');
    checkTargets(file, targets);
    for (const binding of file.bindings) coverage[binding.state]++;
    count += file.bindings.length;
  }
  return count;
}

function checkTargets(file: HistoricalFile, targets: Map<string, HistoricalFile>) {
  let lastStart = -1, lastEnd = -1;
  for (const { start, end, state, target } of file.bindings!) {
    if (start < lastStart || (start === lastStart && end <= lastEnd) || start >= end || end > file.file.size ||
      (state === 'resolved') !== (target !== null)) throw new Error('Invalid historical call');
    if (target) {
      const dest = targets.get(target);
      if (!dest || scope(dest.file.path) !== scope(file.file.path)) throw new Error('Invalid historical target');
      dest.inbound--;
    }
    lastStart = start;
    lastEnd = end;
  }
}

export function checkHistoricalHead(tree: SnapshotTree, version: 2 | 3) {
  checkIndexBytes([...tree.values()].reduce((sum, text) => sum + Buffer.byteLength(text), 0));
  const raw: unknown = JSON.parse(tree.get('manifest.json') ?? 'null');
  const manifest = parseHistoricalManifest(raw, version);
  if (!compatible(manifest)) throw new Error('INCOMPATIBLE');
  const { counts, shards, profile, policyVersion } = manifest.indexMetadata;
  bound('References', 'items', counts.references, 262_144);
  const seen = new Set<string>();
  const files = checkedShards(tree, shards).map((text, i) => {
    const file = readFile(text, version);
    if ((!file.records.length && !file.links.length && !file.bindings) ||
        shards[i]!.path !== `records/${String(i).padStart(4, '0')}.json`) throw new Error('Invalid information shard');
    checkFacts(file, policyVersion, formats, seen);
    return file;
  });
  const expected = countsFor(files, counts.skipped, { resolved: 0, missing: 0, ambiguous: 0, unsupported: 0 }, counts.coverage.malformed);
  expected.references += verifyCalls(files, expected.coverage);
  const structural = files.map(file => ({ ...file, edges: file.edges.map(edge => {
    if (edge.kind === 'call') throw new Error('Unexpected historical call');
    return { ...edge, kind: edge.kind };
  }) }));
  const { coverage } = checkedGraph(structural);
  for (const key of Object.keys(coverage) as (keyof typeof coverage)[]) expected.coverage[key] += coverage[key];
  const vectors = version === 3 ? { vectors: { symbols: expected.symbols, sections: seen.size - expected.symbols } } : {};
  if (canonicalJson({ ...expected, ...vectors }) !== canonicalJson(counts) ||
      canonicalJson(profileFor(files, formats)) !== canonicalJson(profile)) throw new Error('Invalid information inventory');
  return manifest;
}
