import Value from 'typebox/value';
import { describe, expect, it } from 'vitest';
import {
  ARTIFACT_BRANCH_PREFIX,
  ARTIFACT_MANIFEST_PATH,
  ARTIFACT_MANIFEST_SCHEMA_VERSION,
  ARTIFACT_MANIFEST_SUPPORTED_VERSIONS,
  ArtifactManifest,
  ArtifactManifestV1,
  ArtifactManifestV2,
  RUN_METADATA_SCHEMA_PATH,
  WORK_ITEM_METADATA_SCHEMA_PATH,
  artifactBranchName,
  artifactBranchReasons,
  artifactBranchStates,
  artifactNamespaces,
  assertArtifactPath,
  branchMetadataSchemaPath,
  branchMetadataSchemaPaths,
  buildArtifactManifest,
  fallbackOwnerAliasFromHash,
  isBranchMetadataSchemaPath,
  parseArtifactManifest,
  runSnapshotPath,
  sanitizeOwnerAlias,
  workItemMetadataPath,
} from './artifacts.js';

describe('shared artifact contracts', () => {
  it('exposes the canonical artifact branch constants and enums', () => {
    expect(ARTIFACT_BRANCH_PREFIX).toBe('software-factory-artifacts-');
    expect(ARTIFACT_MANIFEST_PATH).toBe('manifest.json');
    expect(ARTIFACT_MANIFEST_SCHEMA_VERSION).toBe(2);
    expect(ARTIFACT_MANIFEST_SUPPORTED_VERSIONS).toEqual([1, 2]);
    expect(WORK_ITEM_METADATA_SCHEMA_PATH).toBe('work-items/schema.json');
    expect(RUN_METADATA_SCHEMA_PATH).toBe('runs/schema.json');
    expect(branchMetadataSchemaPaths).toEqual(['work-items/schema.json', 'runs/schema.json']);
    expect(artifactNamespaces).toEqual(['attachments', 'work-items', 'runs', 'jobs', 'workers']);
    expect(artifactBranchStates).toEqual(['pending', 'provisioning', 'ready', 'drifted', 'unavailable', 'needs_recovery']);
    expect(artifactBranchReasons).toEqual([
      'MISSING_WRITE_PERMISSION',
      'EMPTY_REPOSITORY',
      'RULESET_BLOCKED',
      'PLATFORM_UNSUPPORTED',
      'EXTERNAL_COMMITS_DETECTED',
      'FOREIGN_BRANCH_CONTENT',
      'BRANCH_DELETED',
      'OWNER_ALIAS_UNAVAILABLE',
      'PROVISIONING_UNCERTAIN',
    ]);
  });

  it('sanitizes owner aliases to [a-z0-9-] capped at 39 chars', () => {
    expect(sanitizeOwnerAlias('Arolariu')).toBe('arolariu');
    expect(sanitizeOwnerAlias('  Alex__Olariu!  ')).toBe('alex-olariu');
    expect(sanitizeOwnerAlias('a'.repeat(50))).toHaveLength(39);
    expect(sanitizeOwnerAlias(`${'a'.repeat(38)}-b`)).toBe('a'.repeat(38));
    expect(sanitizeOwnerAlias('---!!!---')).toBeNull();
    expect(sanitizeOwnerAlias('')).toBeNull();
    expect(fallbackOwnerAliasFromHash('abcdef0123456789')).toBe('owner-abcdef01');
    expect(fallbackOwnerAliasFromHash('  ABCDEF0199  ')).toBe('owner-abcdef01');
    expect(() => fallbackOwnerAliasFromHash('abc123')).toThrow(TypeError);
    expect(() => fallbackOwnerAliasFromHash('zzzzzzzz')).toThrow(TypeError);
  });

  it('builds owner-scoped branch names and rejects invalid aliases', () => {
    expect(artifactBranchName('arolariu')).toBe('software-factory-artifacts-arolariu');
    expect(artifactBranchName('a')).toBe('software-factory-artifacts-a');
    for (const invalid of ['Bad/Alias', '', '-leading', 'trailing-', 'a--b', 'a'.repeat(40)]) {
      expect(() => artifactBranchName(invalid)).toThrow(TypeError);
    }
  });

  it('validates namespace-prefixed POSIX paths and rejects traversal', () => {
    expect(assertArtifactPath('attachments', 'attachments/a.png')).toBe('attachments/a.png');
    expect(assertArtifactPath('work-items', 'work-items/42.json')).toBe('work-items/42.json');
    expect(assertArtifactPath('runs', 'runs/run-abc_1.json')).toBe('runs/run-abc_1.json');
    expect(assertArtifactPath('jobs', 'jobs/nightly.yaml')).toBe('jobs/nightly.yaml');
    expect(assertArtifactPath('workers', 'workers/worker-1/skills/lint/SKILL.md')).toBe('workers/worker-1/skills/lint/SKILL.md');
    expect(workItemMetadataPath('42')).toBe('work-items/42.json');
    expect(workItemMetadataPath('9999999999999999')).toBe('work-items/9999999999999999.json');
    expect(runSnapshotPath('run-abc_1')).toBe('runs/run-abc_1.json');
    expect(runSnapshotPath('550e8400-e29b-41d4-a716-446655440000')).toBe('runs/550e8400-e29b-41d4-a716-446655440000.json');
    expect(branchMetadataSchemaPath('work-items')).toBe(WORK_ITEM_METADATA_SCHEMA_PATH);
    expect(branchMetadataSchemaPath('runs')).toBe(RUN_METADATA_SCHEMA_PATH);
    expect(isBranchMetadataSchemaPath(WORK_ITEM_METADATA_SCHEMA_PATH)).toBe(true);
    expect(isBranchMetadataSchemaPath(RUN_METADATA_SCHEMA_PATH)).toBe(true);
    expect(isBranchMetadataSchemaPath('work-items/42.json')).toBe(false);
    for (const bad of [
      'jobs/x.yaml',
      'attachments/../jobs/x.yaml',
      '/attachments/a.png',
      'attachments\\a.png',
      'attachments/sub\\a.png',
      'attachments/./a.png',
      'attachments/a\0.png',
      'attachments/',
      'attachments//a.png',
      'attachments/a.png/',
    ]) {
      expect(() => assertArtifactPath('attachments', bad)).toThrow(TypeError);
    }
    for (const badWorkItem of [
      'work-items/0.json',
      'work-items/01.json',
      'work-items/abc.json',
      'work-items/42.txt',
      'work-items/42/nested.json',
      'work-items/../42.json',
      'work-items/12345678901234567.json',
    ]) {
      expect(() => assertArtifactPath('work-items', badWorkItem), badWorkItem).toThrow(TypeError);
    }
    for (const badKey of ['', '0', '01', 'abc', '42/nested', '12345678901234567']) {
      expect(() => workItemMetadataPath(badKey), badKey).toThrow(TypeError);
    }
    for (const badRun of [
      'runs/../x.json',
      'runs/a/b.json',
      'runs/-leading.json',
      'runs/_leading.json',
      'runs/run-1.txt',
      'runs/run.with.dot.json',
      `runs/${'a'.repeat(129)}.json`,
    ]) {
      expect(() => assertArtifactPath('runs', badRun), badRun).toThrow(TypeError);
    }
    for (const badRunId of ['', '-leading', '_leading', 'a/b', 'run.dot', 'a'.repeat(129)]) {
      expect(() => runSnapshotPath(badRunId), badRunId).toThrow(TypeError);
    }
    expect(() => runSnapshotPath('schema')).toThrow(TypeError);
    expect(() => assertArtifactPath('work-items', WORK_ITEM_METADATA_SCHEMA_PATH))
      .toThrow('not a metadata record path');
    expect(() => assertArtifactPath('runs', RUN_METADATA_SCHEMA_PATH))
      .toThrow('not a metadata record path');
    expect(() => assertArtifactPath('unknown' as never, 'unknown/a.txt')).toThrow(TypeError);
  });

  it('builds manifest v2 and validates both v1 and v2 against owner, provider, and repositoryId', () => {
    const manifest = buildArtifactManifest({
      ownerAlias: 'arolariu', provider: 'github', repositoryId: '42', createdAt: '2026-12-09T00:00:00.000Z',
    });
    expect(Value.Check(ArtifactManifest, manifest)).toBe(true);
    expect(Value.Check(ArtifactManifestV2, manifest)).toBe(true);
    expect(Value.Check(ArtifactManifestV1, manifest)).toBe(false);
    expect(manifest).toEqual({
      schemaVersion: 2,
      kind: 'software-factory-artifacts',
      ownerAlias: 'arolariu',
      provider: 'github',
      repositoryId: '42',
      namespaces: {
        attachments: { path: 'attachments', immutability: 'append-only' },
        workItems: { path: 'work-items', immutability: 'versioned-metadata' },
        runs: { path: 'runs', immutability: 'versioned-metadata' },
        jobs: { path: 'jobs', immutability: 'versioned-reviewed' },
        workers: { path: 'workers', immutability: 'versioned-hash-pinned' },
      },
      createdAt: '2026-12-09T00:00:00.000Z',
    });

    const v1Manifest = {
      schemaVersion: 1,
      kind: 'software-factory-artifacts',
      ownerAlias: 'arolariu',
      provider: 'github',
      repositoryId: '42',
      namespaces: {
        attachments: { path: 'attachments', immutability: 'append-only' },
        jobs: { path: 'jobs', immutability: 'versioned-reviewed' },
        workers: { path: 'workers', immutability: 'versioned-hash-pinned' },
      },
      createdAt: '2026-12-09T00:00:00.000Z',
    };
    expect(Value.Check(ArtifactManifestV1, v1Manifest)).toBe(true);
    expect(Value.Check(ArtifactManifest, v1Manifest)).toBe(true);

    expect(() => buildArtifactManifest({
      ownerAlias: 'arolariu', provider: 'github', repositoryId: '', createdAt: '2026-12-09T00:00:00.000Z',
    })).toThrow(TypeError);
    expect(() => buildArtifactManifest({
      ownerAlias: 'arolariu', provider: 'github', repositoryId: '42', createdAt: 'not-a-timestamp',
    })).toThrow(TypeError);

    const v2Text = JSON.stringify(manifest);
    const v1Text = JSON.stringify(v1Manifest);
    const expected = { ownerAlias: 'arolariu', provider: 'github' as const, repositoryId: '42' };
    expect(parseArtifactManifest(v2Text, expected)).toEqual(manifest);
    expect(parseArtifactManifest(v1Text, expected)).toEqual(v1Manifest);
    expect(parseArtifactManifest(v2Text, { ownerAlias: 'other', provider: 'github', repositoryId: '42' })).toBeNull();
    expect(parseArtifactManifest(v2Text, { ownerAlias: 'arolariu', provider: 'azure_devops', repositoryId: '42' })).toBeNull();
    expect(parseArtifactManifest(v2Text, { ownerAlias: 'arolariu', provider: 'github', repositoryId: '99' })).toBeNull();
    expect(parseArtifactManifest('{bad', expected)).toBeNull();
    expect(parseArtifactManifest(JSON.stringify({ ...manifest, schemaVersion: 3 }), expected)).toBeNull();
    expect(parseArtifactManifest(JSON.stringify({ ...v1Manifest, schemaVersion: 2 }), expected)).toBeNull();
    expect(parseArtifactManifest(JSON.stringify({ ...manifest, schemaVersion: 1 }), expected)).toBeNull();
    expect(parseArtifactManifest(JSON.stringify({ ...manifest, kind: 'other' }), expected)).toBeNull();
    expect(parseArtifactManifest(JSON.stringify({ ...manifest, extra: true }), expected)).toBeNull();
    expect(parseArtifactManifest(JSON.stringify({ ...v1Manifest, extra: true }), expected)).toBeNull();
  });
});
