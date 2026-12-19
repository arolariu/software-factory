import { expect, it } from 'vitest';
import { assertLocalPath, LocalHistory, LocalManifest } from './local-records.js';
import Value from 'typebox/value';

it('keeps local paths closed and rejects hosted or path-bearing manifests', () => {
  expect(assertLocalPath('history/run-1/reviews/p1/1.json')).toBe('history/run-1/reviews/p1/1.json');
  for (const invalid of ['.git/config', 'runs/../a', 'jobs/one.yaml', 'work-items/0.json', 'comments/1/2.json\n']) {
    expect(() => assertLocalPath(invalid)).toThrow();
  }
  const local = { schemaVersion: 1, kind: 'software-factory-classic-git', provider: 'local_git',
    repositoryId: '7cc6f49d-d28e-4500-9d41-a308a47ae88c', ownerAlias: 'fixture', ownerMarker: '2'.repeat(64) };
  expect(Value.Check(LocalManifest, local)).toBe(true);
  expect(Value.Check(LocalManifest, { ...local, directory: 'machine-root' })).toBe(false);
  expect(Value.Check(LocalManifest, { ...local, provider: 'github' })).toBe(false);
});

it('admits immutable piece choices only at their own history path, without private text', () => {
  const path = 'history/run-a/piece-decisions/guide/decision-34.json';
  expect(assertLocalPath(path)).toBe(path);
  for (const bad of [path.replace('guide', '..'), path.replace('decision-34', 'a/b'), path.replace('guide/', '')]) {
    expect(() => assertLocalPath(bad)).toThrow();
  }
  const choice = {
    schemaVersion: 1, kind: 'piece_decision', runId: 'run-a', pieceId: 'guide', id: 'decision-34',
    ownershipEpoch: 2, version: 6, reviewAttempt: 34, requestId: 'ack-1', action: 'accept', decidedAt: 123,
    reviewedSha: 'b'.repeat(40), branchHeadSha: 'c'.repeat(40), evidenceDigest: 'd'.repeat(64), reason: 'fix_limit',
  };
  expect(Value.Check(LocalHistory, choice)).toBe(true);
  for (const other of [{ guidance: 'private' }, { action: 'approve' }, { evidenceDigest: 'none' }, { id: '../d' }]) {
    expect(Value.Check(LocalHistory, { ...choice, ...other })).toBe(false);
  }
});
