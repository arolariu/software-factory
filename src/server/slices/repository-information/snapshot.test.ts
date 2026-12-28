import { expect, it } from 'vitest';
import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { buildSnapshot, validateSnapshot } from './snapshot.js';
import type { SourceReader } from './types.js';

const signal = new AbortController().signal;
const pin = { repositoryId: '42', ref: 'refs/heads/main', commit: 'b'.repeat(40) };
const texts = new Map([['README.md', '# Home\n[Guide](docs/a.md)'], ['docs/a.md', '# Guide\nUnique paragraph']]);
const reader: SourceReader = {
  pin: async () => pin,
  list: async () => [...texts].map(([path, text]) => ({ path, blob: sha256Hex(text).slice(0, 40), size: Buffer.byteLength(text) })),
  read: async (_, file) => Buffer.from(texts.get(file.path)!),
};

const input = { reader, pin, author: 'Fixture', prior: null, now: () => new Date(0) };

it('publishes structural evidence offline without vectors', async () => {
  const first = await buildSnapshot(input, signal);
  const { manifest, files } = validateSnapshot(first.tree);
  const file = files[0]!;
  expect(manifest.schemaVersion).toBe(2);
  expect(file).not.toHaveProperty('vectors');
  expect(manifest.indexMetadata).not.toHaveProperty('embedding');
  expect(manifest.indexMetadata.counts).toEqual({ files: 2, sections: 2, symbols: 0, references: 1, skipped: 0 });
  const rebuilt = await buildSnapshot(input, signal);
  expect(rebuilt.tree).toEqual(first.tree);
});

it('preloads only eligible blobs that still require extraction', async () => {
  const batches: string[][] = [];
  const preloading: SourceReader = {
    ...reader, list: async (...args) => [...await reader.list(...args), { path: 'vendor/x.ts', blob: pin.commit, size: 0 }],
    preload: async files => { batches.push(files.map(f => f.path)); },
  };
  const first = await buildSnapshot({ ...input, reader: preloading }, signal);
  await buildSnapshot({ ...input, reader: preloading, prior: validateSnapshot(first.tree) }, signal);
  expect(batches).toEqual([['README.md', 'docs/a.md']]);
});

it('respects cancellation between listing and preloading', async () => {
  const controller = new AbortController();
  const cancelled: SourceReader = {
    ...reader,
    list: async (...args) => { controller.abort(); return reader.list(...args); },
    preload: async () => { throw new Error('preloaded after cancellation'); },
  };
  await expect(buildSnapshot({ ...input, reader: cancelled }, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
});

it('counts long sections once and rejects oversize spans even with a consistent ID and digest', async () => {
  const text = '# Large\n' + 'x'.repeat(4100);
  const long: SourceReader = { ...reader,
    list: async () => [{ path: 'README.md', blob: pin.commit, size: text.length }], read: async () => Buffer.from(text) };
  const { tree, manifest } = await buildSnapshot({ ...input, reader: long }, signal);
  const file = validateSnapshot(tree).files[0]!;
  expect(file.records).toHaveLength(2);
  expect(manifest.indexMetadata.counts.sections).toBe(1);
  const record = file.records[0]!;
  const id = sha256Hex(JSON.stringify([record.sourceId, pin.commit, 0, text.length]));
  const body = canonicalJson({ ...file, records: [{ ...record, end: text.length, id }] });
  const shard = manifest.indexMetadata.shards[0]!;
  shard.digest = sha256Hex(body);
  shard.bytes = Buffer.byteLength(body);
  const copy = new Map(tree).set(shard.path, body).set('manifest.json', canonicalJson(manifest));
  expect(() => validateSnapshot(copy)).toThrow('Invalid evidence span');
});

it('rejects internally inconsistent evidence even when the shard digest is recomputed', async () => {
  const { tree, manifest } = await buildSnapshot(input, signal);
  const { files } = validateSnapshot(tree);
  const file = files[0]!;
  const record = file.records[0]!;
  const shard = manifest.indexMetadata.shards[0]!;
  for (const change of [
    { file: { ...file.file, path: 'vendor/doc.md' } }, { vectors: [] }, { links: [] },
    { records: [{ ...record, id: '0'.repeat(64) }] }, { records: [{ ...record, signature: 'not a section' }] },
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
  expect(() => validateSnapshot(new Map(tree).set(shard.path, ' '.repeat(shard.bytes)))).toThrow('digest');
});

it('reuses unchanged evidence, drops ignored files, updates references and matches a clean rebuild', async () => {
  const first = await buildSnapshot(input, signal);
  const prior = validateSnapshot(first.tree);
  expect(prior.files.flatMap(f => f.edges).map(e => e.state)).toEqual(['resolved']);
  expect([...first.tree.values()].join('')).not.toContain('Unique paragraph');
  const noRead = { ...reader, read: async () => { throw new Error('unexpected read'); } };
  expect((await buildSnapshot({ ...input, reader: noRead, prior }, signal)).kind).toBe('unchanged');
  const moved = { ...input, pin: { ...pin, commit: 'c'.repeat(40) } };
  expect((await buildSnapshot({ ...moved, prior }, signal)).kind).toBe('prepared');
  texts.set('.gitignore', 'docs/a.md');
  texts.set('docs/b.md', '# Replacement');
  const next = await buildSnapshot({ ...moved, prior }, signal);
  const filtered = validateSnapshot(next.tree);
  expect(filtered.files.flatMap(f => f.edges)).toEqual([]);
  expect(filtered.files.flatMap(f => f.links)).toEqual([]);
  expect(filtered.manifest.indexMetadata.counts.references).toBe(0);
  expect(next.tree).toEqual((await buildSnapshot(moved, signal)).tree);
  texts.delete('.gitignore');
  const restored = await buildSnapshot({ ...input, prior: filtered }, signal);
  expect(validateSnapshot(restored.tree).files.flatMap(f => f.edges).map(e => e.state)).toEqual(['resolved']);
  texts.delete('docs/b.md');
  const rebound = await buildSnapshot({ ...input, prior, pin: { ...pin, repositoryId: '43' } }, signal);
  expect(rebound.kind).toBe('prepared');
  expect(rebound.manifest.repositoryId).toBe('43');
  for (const path of ['records/0000.json', 'extra.js', 'manifest.json']) {
    expect(() => validateSnapshot(new Map(first.tree).set(path, '{}'))).toThrow();
  }
});
