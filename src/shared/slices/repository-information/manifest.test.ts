import { expect, it } from 'vitest';
import { parseInformationManifest } from './manifest.js';

const shard = { kind: 'records', path: 'records/0000.json', bytes: 128, digest: 'c'.repeat(64) };
const embedding = {
  modelId: 'fixture', modelRevision: 'a'.repeat(40), tokenizerVersion: 'fixture@1', dimensions: 384,
  inputRecipe: 'file-local', pooling: 'cls', normalization: 'l2', quantization: 'int8', assetDigest: 'd'.repeat(64),
};
const indexMetadata = {
  embedding,
  policyVersion: 3, parserVersions: { markdown: 4, typescript: 3, tsx: 3, javascript: 1,
    csharp: 3, python: 1, go: 1, rust: 1, java: 1 },
  chunkerVersion: 3, lexicalVersion: 2, graphVersion: 4, icuVersion: '78.3', typescriptVersion: '6.0.3',
  csharpVersion: '5.0.0-2.25567.12+6c4a46a31302167b425d5e0a31ea83c9a9aa1d09', dotnetVersion: '10.0.16',
  counts: { files: 1, sections: 1, symbols: 0, references: 0, skipped: 0, vectors: { sections: 1, symbols: 0 },
    coverage: { resolved: 0, ambiguous: 0, missing: 0, unsupported: 0, malformed: 0 } },
  profile: {
    formats: { markdown: 1, typescript: 0, tsx: 0, javascript: 0, csharp: 0, python: 0, go: 0, rust: 0, java: 0 },
    identifiers: { camel: 0, pascal: 0, snake: 0, other: 0 },
    scripts: { han: 0, latin: 1, cyrillic: 0, arabic: 0, kana: 0, hangul: 0, thai: 0, other: 0 },
    terms: 1, distinct: 1, passages: 1,
  },
  shards: [shard],
};
const manifest = {
  schemaVersion: 3, repositoryId: 'fixture-repo',
  selectionDigest: 'b'.repeat(64),
  source: { ref: 'refs/heads/trunk', commit: 'a'.repeat(40) },
  lastIndexedAt: '2026-12-26T12:00:00.000Z', lastIndexedBy: { name: 'Fixture Author' }, indexMetadata,
};

it('preserves source identity and Git audit fields when reading a snapshot', () => {
  expect(parseInformationManifest(manifest)).toEqual(manifest);
});

it('requires the portable selection digest even when there are no shards', () => {
  const { selectionDigest, ...rest } = manifest;
  const empty = { ...rest, indexMetadata: { ...indexMetadata, shards: [], profile: { ...indexMetadata.profile, passages: 0 },
    counts: { ...indexMetadata.counts, files: 0, sections: 0, skipped: 2, vectors: { sections: 0, symbols: 0 } } } };
  expect(() => parseInformationManifest(empty)).toThrow();
  expect(() => parseInformationManifest({ ...empty, selectionDigest: 'notes' })).toThrow();
  expect(() => parseInformationManifest({ ...empty, selectionDigest, scopeDigest: selectionDigest })).toThrow();
  expect(parseInformationManifest({ ...empty, selectionDigest }).selectionDigest).toBe(selectionDigest);
});

it.each([
  { schemaVersion: 1 }, { schemaVersion: 2 }, { schemaVersion: 4 }, { lastIndexedAt: '2026-02-31T01:02:03Z' },
  { lastIndexedBy: { name: '  ' } }, { lastIndexedBy: { name: 'Fixture', email: 'extra' } },
  { source: { ...manifest.source, ref: 'refs/heads/software-factory-information' } },
  { source: { ...manifest.source, commit: 'a'.repeat(41) } },
  { indexMetadata: { ...indexMetadata, embedding: {} } },
  { indexMetadata: { ...indexMetadata, embedding: undefined } },
  { indexMetadata: { ...indexMetadata, embedding: { ...embedding, inputRecipe: ' ' } } },
  { indexMetadata: { ...indexMetadata, embedding: { ...embedding, assetDigest: 'bad' } } },
  { indexMetadata: { ...indexMetadata, embedding: { ...embedding, dimensions: 0 } } },
  { indexMetadata: { ...indexMetadata, counts: { ...indexMetadata.counts, vectors: { sections: 0, symbols: 1 } } } },
  { indexMetadata: { ...indexMetadata, counts: { ...indexMetadata.counts, vectors: { sections: 2, symbols: 0 } } } },
  { indexMetadata: { ...indexMetadata, rankingVersion: 1 } },
  { indexMetadata: { ...indexMetadata, icuVersion: 'not-a-version' } },
  { indexMetadata: { ...indexMetadata, typescriptVersion: '6.0' } },
  { indexMetadata: { ...indexMetadata, csharpVersion: '5.0.0' } },
  { indexMetadata: { ...indexMetadata, dotnetVersion: '10' } },
  { indexMetadata: { ...indexMetadata, counts: { ...indexMetadata.counts, references: 1 } } },
  { indexMetadata: { ...indexMetadata, counts: { ...indexMetadata.counts, files: 2 } } },
  { indexMetadata: { ...indexMetadata, counts: { ...indexMetadata.counts, vectors: 2 } } },
  { indexMetadata: { ...indexMetadata, shards: [shard, shard] } },
  { indexMetadata: { ...indexMetadata, shards: [{ ...shard, digest: 'invalid' }] } },
  { indexMetadata: { ...indexMetadata, shards: [{ ...shard, path: 'records/../0000.json' }] } },
  { indexMetadata: { ...indexMetadata, shards: Array.from({ length: 17 }, (_, i) => ({
    ...shard, path: `records/${String(i).padStart(4, '0')}.json`, bytes: 4 * 1024 * 1024,
  })) } },
])('rejects malformed audit, provenance or ambiguous shard data %#', (patch) => {
  expect(() => parseInformationManifest({ ...manifest, ...patch })).toThrow('Invalid repository information manifest');
});
