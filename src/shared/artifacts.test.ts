import Value from 'typebox/value';
import { describe, expect, it } from 'vitest';
import {
  ARTIFACT_BRANCH_PREFIX,
  ARTIFACT_MANIFEST_PATH,
  ARTIFACT_MANIFEST_SCHEMA_VERSION,
  ArtifactManifest,
  artifactBranchName,
  artifactBranchReasons,
  artifactBranchStates,
  artifactNamespaces,
  assertArtifactPath,
  buildArtifactManifest,
  fallbackOwnerAliasFromHash,
  parseArtifactManifest,
  sanitizeOwnerAlias,
} from './artifacts.js';

describe('shared artifact contracts', () => {
  it('exposes the canonical artifact branch constants and enums', () => {
    expect(ARTIFACT_BRANCH_PREFIX).toBe('software-factory-artifacts-');
    expect(ARTIFACT_MANIFEST_PATH).toBe('manifest.json');
    expect(ARTIFACT_MANIFEST_SCHEMA_VERSION).toBe(1);
    expect(artifactNamespaces).toEqual(['attachments', 'jobs', 'workers']);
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
    expect(assertArtifactPath('jobs', 'jobs/nightly.yaml')).toBe('jobs/nightly.yaml');
    expect(assertArtifactPath('workers', 'workers/worker-1/skills/lint/SKILL.md')).toBe('workers/worker-1/skills/lint/SKILL.md');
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
    expect(() => assertArtifactPath('unknown' as never, 'unknown/a.txt')).toThrow(TypeError);
  });

  it('builds and validates manifest.json against owner, provider, and repositoryId', () => {
    const manifest = buildArtifactManifest({
      ownerAlias: 'arolariu', provider: 'github', repositoryId: '42', createdAt: '2026-12-09T00:00:00.000Z',
    });
    expect(Value.Check(ArtifactManifest, manifest)).toBe(true);
    expect(manifest).toEqual({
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
    });

    expect(() => buildArtifactManifest({
      ownerAlias: 'arolariu', provider: 'github', repositoryId: '', createdAt: '2026-12-09T00:00:00.000Z',
    })).toThrow(TypeError);
    expect(() => buildArtifactManifest({
      ownerAlias: 'arolariu', provider: 'github', repositoryId: '42', createdAt: 'not-a-timestamp',
    })).toThrow(TypeError);

    const text = JSON.stringify(manifest);
    expect(parseArtifactManifest(text, { ownerAlias: 'arolariu', provider: 'github', repositoryId: '42' })).toEqual(manifest);
    expect(parseArtifactManifest(text, { ownerAlias: 'other', provider: 'github', repositoryId: '42' })).toBeNull();
    expect(parseArtifactManifest(text, { ownerAlias: 'arolariu', provider: 'azure_devops', repositoryId: '42' })).toBeNull();
    expect(parseArtifactManifest(text, { ownerAlias: 'arolariu', provider: 'github', repositoryId: '99' })).toBeNull();
    expect(parseArtifactManifest('{bad', { ownerAlias: 'arolariu', provider: 'github', repositoryId: '42' })).toBeNull();
    expect(parseArtifactManifest(
      JSON.stringify({ ...manifest, schemaVersion: 2 }),
      { ownerAlias: 'arolariu', provider: 'github', repositoryId: '42' },
    )).toBeNull();
    expect(parseArtifactManifest(
      JSON.stringify({ ...manifest, kind: 'other' }),
      { ownerAlias: 'arolariu', provider: 'github', repositoryId: '42' },
    )).toBeNull();
    expect(parseArtifactManifest(
      JSON.stringify({ ...manifest, extra: true }),
      { ownerAlias: 'arolariu', provider: 'github', repositoryId: '42' },
    )).toBeNull();
  });
});
