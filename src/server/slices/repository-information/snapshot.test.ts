import { expect, it } from 'vitest';
import { sha256Hex } from '../../core/security/digest.js';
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

it('reuses unchanged vectors, drops ignored files, updates references and matches a clean rebuild', async () => {
  const embedded: string[] = [];
  const model = {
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
  expect((await buildSnapshot({ ...moved, prior }, signal)).kind).toBe('prepared');
  expect(embedded).toHaveLength(2);
  texts.set('.gitignore', 'docs/a.md');
  texts.set('docs/b.md', '# Replacement');
  const next = await buildSnapshot({ ...moved, prior }, signal);
  expect(embedded.slice(2)).toEqual(['# Replacement']);
  expect(validateSnapshot(next.tree).files.flatMap(f => f.edges).map(e => e.state)).toEqual(['missing']);
  expect(next.tree).toEqual((await buildSnapshot(moved, signal)).tree);
  model.descriptor.tokenizerVersion = '2';
  embedded.length = 0;
  await buildSnapshot({ ...moved, prior: validateSnapshot(next.tree) }, signal);
  expect(embedded).toHaveLength(2);
  for (const path of ['records/0000.json', 'extra.js', 'manifest.json']) {
    expect(() => validateSnapshot(new Map(first.tree).set(path, '{}'))).toThrow();
  }
});
