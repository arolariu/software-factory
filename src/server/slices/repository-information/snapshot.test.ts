import { expect, it } from 'vitest';
import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { buildSnapshot, validateSnapshot } from './snapshot.js';
import { openLocalModel } from './embeddings.js';
import type { SourceReader } from './types.js';

const signal = new AbortController().signal;
const pin = { repositoryId: '42', ref: 'refs/heads/main', commit: 'b'.repeat(40) };
const texts = new Map([['README.md', '# Home\n[Guide](docs/a.md#guide)'], ['docs/a.md', '# Guide\nUnique paragraph']]);
const reader: SourceReader = {
  pin: async () => pin,
  list: async () => [...texts].map(([path, text]) => ({ path, blob: sha256Hex(text).slice(0, 40), size: Buffer.byteLength(text) })),
  read: async (_, file) => Buffer.from(texts.get(file.path)!),
};

it('indexes a large mixed inventory, omitting empty, malformed and binary inputs', async () => {
  const model = await openLocalModel();
  const entries = new Map(Array.from({ length: 128 }, (_, i) => [`docs/empty-${i}.md`, ' ']));
  entries.set('README.md', '# Home');
  entries.set('docs/binary.md', '\0');
  entries.set('empty.ts', '// no declarations');
  entries.set('broken.ts', 'function {');
  const mixed: SourceReader = {
    pin: reader.pin,
    list: async () => [...entries].map(([path, text]) => ({ path, blob: sha256Hex(text).slice(0, 40), size: text.length })),
    read: async (_, file) => Buffer.from(entries.get(file.path)!),
  };
  const result = await buildSnapshot({ reader: mixed, pin, author: 'Fixture', model, prior: null, now: () => new Date(0) }, signal);
  expect(result.manifest.indexMetadata.counts).toMatchObject({ files: 1, vectors: 1, skipped: 131 });
  expect(validateSnapshot(result.tree).files[0]?.file.path).toBe('README.md');
});

it('rejects internally inconsistent evidence even when the shard digest is recomputed', async () => {
  const model = {
    countTokens: (text: string) => text.length,
    descriptor: { modelId: 'fixture', modelRevision: '1', tokenizerVersion: '1', dimensions: 2 },
    embed: async (inputs: readonly string[]) => inputs.map(() => Float32Array.of(1, 0)),
  };
  const { tree, manifest } = await buildSnapshot({ reader, pin, author: 'Fixture', model, prior: null, now: () => new Date(0) }, signal);
  const { files } = validateSnapshot(tree);
  const file = files[0]!;
  const record = file.records[0]!;
  const shard = manifest.indexMetadata.shards[0]!;
  for (const change of [
    { file: { ...file.file, path: 'vendor/doc.md' } }, { vectors: [] }, { links: [] },
    { vectors: ['bad'] }, { vectors: [Buffer.from('0000807f00000000', 'hex').toString('base64')] },
    { records: [{ ...record, start: record.end }] }, { records: [{ ...record, end: file.file.size + 1 }] },
    { file: files[1]!.file }, { unexpected: true },
  ]) {
    const text = canonicalJson({ ...file, ...change });
    const altered = { ...shard, digest: sha256Hex(text), bytes: Buffer.byteLength(text) };
    const metadata = { ...manifest.indexMetadata, shards: [altered, ...manifest.indexMetadata.shards.slice(1)] };
    const copy = new Map(tree).set(shard.path, text).set('manifest.json', canonicalJson({ ...manifest, indexMetadata: metadata }));
    expect(() => validateSnapshot(copy)).toThrow();
  }
  expect(() => validateSnapshot(new Map())).toThrow();
  expect(() => validateSnapshot(new Map(tree).set('schema.json', '{}'))).toThrow();
});

it('reuses unchanged vectors, drops ignored files, updates references and matches a clean rebuild', async () => {
  const embedded: string[] = [];
  const model = {
    countTokens: (text: string) => text.length,
    descriptor: { modelId: 'fixture', modelRevision: '1', tokenizerVersion: '1', dimensions: 2 },
    embed: async (inputs: readonly string[]) => {
      embedded.push(...inputs);
      return inputs.map(() => Float32Array.of(1, 0));
    },
  };
  const input = { reader, pin, author: 'Fixture', model, prior: null, now: () => new Date(0) };
  const first = await buildSnapshot(input, signal);
  const prior = validateSnapshot(first.tree);
  expect(prior.files.flatMap(f => f.edges).map(e => e.state)).toEqual(['resolved']);
  expect([...first.tree.values()].join('')).not.toContain('Unique paragraph');
  expect((await buildSnapshot({ ...input, prior }, signal)).kind).toBe('unchanged');
  const moved = { ...input, pin: { ...pin, commit: 'c'.repeat(40) } };
  const refreshed = await buildSnapshot({ ...moved, prior }, signal);
  expect(refreshed.kind).toBe('prepared');
  expect(validateSnapshot(refreshed.tree).files[0]!.edges[0]?.target).toBe(prior.files[1]!.records[0]!.id);
  expect(embedded).toHaveLength(2);
  texts.set('.gitignore', 'docs/a.md');
  texts.set('docs/b.md', '# Replacement');
  const next = await buildSnapshot({ ...moved, prior }, signal);
  expect(embedded.slice(2)).toEqual(['# Replacement']);
  const filtered = validateSnapshot(next.tree);
  expect(filtered.files.flatMap(f => f.edges)).toEqual([]);
  expect(filtered.files.flatMap(f => f.links)).toEqual([]);
  expect(filtered.manifest.indexMetadata.counts.references).toBe(0);
  expect(next.tree).toEqual((await buildSnapshot(moved, signal)).tree);
  texts.delete('.gitignore');
  const restored = await buildSnapshot({ ...input, prior: filtered }, signal);
  expect(validateSnapshot(restored.tree).files.flatMap(f => f.edges).map(e => e.state)).toEqual(['resolved']);
  texts.set('.gitignore', 'docs/a.md');
  model.descriptor.tokenizerVersion = '2';
  embedded.length = 0;
  await buildSnapshot({ ...moved, prior: validateSnapshot(next.tree) }, signal);
  expect(embedded).toHaveLength(2);
  for (const path of ['records/0000.json', 'extra.js', 'manifest.json']) {
    expect(() => validateSnapshot(new Map(first.tree).set(path, '{}'))).toThrow();
  }
});
