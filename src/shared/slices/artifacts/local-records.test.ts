import { expect, it } from 'vitest';
import { assertLocalPath, LocalManifest } from './local-records.js';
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
