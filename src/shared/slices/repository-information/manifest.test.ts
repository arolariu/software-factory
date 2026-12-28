import { expect, it } from 'vitest';
import { parseInformationManifest } from './manifest.js';

const shard = { kind: 'records', path: 'records/0000.json', bytes: 128, digest: 'c'.repeat(64) };
const indexMetadata = {
  policyVersion: 1, parserVersions: { markdown: 1, typescript: 1, csharp: 1 },
  chunkerVersion: 1,
  counts: { files: 1, sections: 1, symbols: 0, references: 0, skipped: 0 },
  shards: [shard],
};
const manifest = {
  schemaVersion: 2, repositoryId: 'fixture-repo',
  selectionDigest: 'b'.repeat(64),
  source: { ref: 'refs/heads/trunk', commit: 'a'.repeat(40) },
  lastIndexedAt: '2026-12-26T12:00:00.000Z', lastIndexedBy: { name: 'Fixture Author' }, indexMetadata,
};

it('preserves source identity and Git audit fields when reading a snapshot', () => {
  expect(parseInformationManifest(manifest)).toEqual(manifest);
});

it('requires the portable selection digest even when there are no shards', () => {
  const { selectionDigest, ...rest } = manifest;
  const empty = { ...rest, indexMetadata: { ...indexMetadata, shards: [],
    counts: { ...indexMetadata.counts, files: 0, sections: 0, skipped: 2 } } };
  expect(() => parseInformationManifest(empty)).toThrow();
  expect(() => parseInformationManifest({ ...empty, selectionDigest: 'notes' })).toThrow();
  expect(() => parseInformationManifest({ ...empty, selectionDigest, scopeDigest: selectionDigest })).toThrow();
  expect(parseInformationManifest({ ...empty, selectionDigest }).selectionDigest).toBe(selectionDigest);
});

it.each([
  { schemaVersion: 1 }, { schemaVersion: 3 }, { lastIndexedAt: '2026-02-31T01:02:03Z' },
  { lastIndexedBy: { name: '  ' } }, { lastIndexedBy: { name: 'Fixture', email: 'extra' } },
  { source: { ...manifest.source, ref: 'refs/heads/software-factory-information' } },
  { source: { ...manifest.source, commit: 'a'.repeat(41) } },
  { indexMetadata: { ...indexMetadata, embedding: {} } },
  { indexMetadata: { ...indexMetadata, rankingVersion: 1 } },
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
