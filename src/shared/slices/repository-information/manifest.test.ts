import { expect, it } from 'vitest';
import { parseInformationManifest } from './manifest.js';

const shard = { kind: 'records', path: 'records/0000.json', bytes: 128, digest: 'c'.repeat(64) };
const embedding = {
  modelId: 'fixture', modelRevision: 'a'.repeat(40), tokenizerVersion: 'fixture@1', dimensions: 384,
  inputRecipe: 'file-local', pooling: 'cls', normalization: 'l2', quantization: 'int8', assetDigest: 'd'.repeat(64),
};
const markdown = { id: 'markdown', version: 4, adapter: 'markdown' } as const;
const syntax = { id: 'syntax', version: 1, adapter: 'tree-sitter', abi: 15,
  grammarDigest: 'd'.repeat(64), rulesDigest: 'a'.repeat(64) } as const;
const read = (value: unknown) => parseInformationManifest(value, [syntax, markdown]);
const indexMetadata = {
  policyVersion: 4, packs: [markdown, syntax], embedding,
  chunkerVersion: 4, lexicalVersion: 2, graphVersion: 5, icuVersion: '78.3',
  counts: { files: 1, sections: 1, symbols: 0, references: 0, skipped: 0, vectors: { sections: 1, symbols: 0 },
    coverage: { resolved: 0, ambiguous: 0, missing: 0, unsupported: 0, malformed: 0 } },
  profile: {
    formats: { markdown: 1, syntax: 0 },
    identifiers: { camel: 0, pascal: 0, snake: 0, other: 0 },
    scripts: { han: 0, latin: 1, cyrillic: 0, arabic: 0, kana: 0, hangul: 0, thai: 0, other: 0 },
    terms: 1, distinct: 1, passages: 1,
  },
  shards: [shard],
};
const manifest = {
  schemaVersion: 5, repositoryId: 'fixture-repo',
  selectionDigest: 'b'.repeat(64),
  source: { ref: 'refs/heads/trunk', commit: 'a'.repeat(40) },
  lastIndexedAt: '2026-12-26T12:00:00.000Z', lastIndexedBy: { name: 'Fixture Author' }, indexMetadata,
};

it('preserves source identity and Git audit fields when reading a snapshot', () => {
  expect(read(manifest)).toEqual(manifest);
});

it('requires sorted unique supported identities, exact pins and matching format counts', () => {
  for (const packs of [[syntax, markdown], [markdown, syntax, syntax], [markdown], [markdown, { ...syntax, id: 'unknown' }],
    [markdown, { ...syntax, rulesDigest: syntax.grammarDigest }], [markdown, { ...syntax, abi: 14 }]]) {
    expect(() => read({ ...manifest, indexMetadata: { ...indexMetadata, packs } })).toThrow();
  }
  for (const formats of [{ markdown: 1 }, { markdown: 1, syntax: 1 }, { markdown: 1, unknown: 0 }, { markdown: 1, syntax: 0, extra: 0 }]) {
    expect(() => read({ ...manifest, indexMetadata: { ...indexMetadata, profile: { ...indexMetadata.profile, formats } } })).toThrow();
  }
});

it('requires the portable selection digest even when there are no shards', () => {
  const { selectionDigest, ...rest } = manifest;
  const empty = { ...rest, indexMetadata: { ...indexMetadata, shards: [],
    profile: { ...indexMetadata.profile, formats: { markdown: 0, syntax: 0 }, passages: 0 },
    counts: { ...indexMetadata.counts, files: 0, sections: 0, skipped: 2, vectors: { sections: 0, symbols: 0 } } } };
  expect(() => read(empty)).toThrow();
  expect(() => read({ ...empty, selectionDigest: 'notes' })).toThrow();
  expect(() => read({ ...empty, selectionDigest, scopeDigest: selectionDigest })).toThrow();
  expect(read({ ...empty, selectionDigest }).selectionDigest).toBe(selectionDigest);
});

it('admits only bounded counts of pruned references for approved inventory positions', () => {
  const counts = { ...indexMetadata.counts, skipped: 64, references: 1, coverage: { ...indexMetadata.counts.coverage, resolved: 1 } };
  const withPruned = (prunedReferences: unknown) => ({ ...manifest, indexMetadata: { ...indexMetadata, counts, prunedReferences } });
  expect(read(withPruned([1, 0]))).toEqual(withPruned([1, 0]));
  for (const bad of [[1], [0, 0], [0, -1], [4097, 0], [0, 'hidden.js'], Array(66).fill(1), Array(64).fill(4096)]) {
    expect(() => read(withPruned(bad))).toThrow();
  }
});

it.each([
  { schemaVersion: 1 }, { schemaVersion: 2 }, { schemaVersion: 3 }, { schemaVersion: 4 }, { lastIndexedAt: '2026-02-31T01:02:03Z' },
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
  expect(() => read({ ...manifest, ...patch })).toThrow('Invalid repository information manifest');
});
