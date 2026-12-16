import Value from 'typebox/value';
import { describe, expect, it } from 'vitest';
import {
  AddPluginVersion,
  CreatePlugin,
  ImportPluginZip,
  PluginListQuery,
  PluginPage,
  PluginSaved,
  PluginVersionFiles,
  PluginZipPreview,
} from './schemas.js';

const at = '1970-01-01T00:00:01.000Z';
const sha = 'a'.repeat(64);
const parts = { agents: 1, skills: 1, mcpServers: 0, docs: 1, scripts: 0, unsupported: 0 };

describe('plugins shared schemas', () => {
  it('validates plugin rows, details, saved envelopes, and zip previews strictly', () => {
    const plugin = {
      id: 'plug-1',
      name: 'release-kit',
      description: 'Release workflow kit',
      sourceKind: 'authored' as const,
      archived: false,
      latestVersion: 1,
      treeHash: sha,
      parts,
      secrets: { total: 0, ready: 0 },
      needsSecret: false,
      hiddenCharacters: 0,
      updatedAt: at,
    };
    const versionSummary = {
      version: 1,
      treeHash: sha,
      sourceKind: 'authored' as const,
      sourceArchiveSha256: null,
      description: 'Release workflow kit',
      author: 'owner' as const,
      note: 'Initial',
      createdAt: at,
      hiddenCharacters: 0,
      parts,
      files: [{ path: 'docs/a.md', mode: '100644' as const, encoding: 'text' as const, bytes: 10, partKind: 'doc' as const }],
    };
    const loadoutPreview = {
      manifestVersion: 1 as const,
      plugin: 'release-kit',
      version: 1,
      treeHash: sha,
      targets: ['byoc' as const, 'factory-managed' as const],
      deliveredFiles: [{ sourcePath: 'skills/s/SKILL.md', deliveredPath: '/loadout/plugin/skills/release-kit-s/SKILL.md', partKind: 'skill' as const }],
      excludedFiles: [{ sourcePath: 'docs/a.md', reason: 'Not mounted' }],
      gatewayTools: [],
    };
    const saved = {
      detail: {
        plugin,
        versions: [versionSummary],
        mcpServers: [],
        loadoutPreview,
        references: { defaultLoadouts: 0 },
      },
      version: 1,
      created: true,
      strippedSecrets: [{ server: 'api', kind: 'header' as const, key: 'Authorization', secretName: 'AUTHORIZATION' }],
    };

    expect(Value.Check(PluginPage, { items: [plugin], nextCursor: null })).toBe(true);
    expect(Value.Check(PluginSaved, saved)).toBe(true);
    expect(Value.Check(PluginSaved, { ...saved, extra: true })).toBe(false);

    const preview = {
      name: 'release-kit',
      description: 'Release workflow kit',
      isUpdate: false,
      targetPluginId: null,
      nextVersion: 1,
      treeHash: sha,
      archiveSha256: sha,
      hiddenCharacters: 0,
      parts,
      files: versionSummary.files,
      strippedSecrets: [],
      conflict: false,
    };
    expect(Value.Check(PluginZipPreview, preview)).toBe(true);
    expect(Value.Check(PluginZipPreview, { ...preview, extra: 1 })).toBe(false);
  });

  it('validates create, add-version, zip import, list query, and version files schemas', () => {
    const files = [{ path: 'docs/a.md', text: '# Doc\n' }];
    expect(Value.Check(PluginListQuery, { archived: 'false', limit: '50' })).toBe(true);
    expect(Value.Check(PluginListQuery, { archived: 'invalid' })).toBe(false);
    expect(Value.Check(CreatePlugin, { name: 'kit', description: 'Desc', files, note: 'v1' })).toBe(true);
    expect(Value.Check(CreatePlugin, { name: 'kit', files: [] })).toBe(false);
    expect(Value.Check(CreatePlugin, { name: 'kit', description: 'a\u0000b', files })).toBe(false);
    expect(Value.Check(AddPluginVersion, { baseVersion: 1, files })).toBe(true);
    expect(Value.Check(AddPluginVersion, { baseVersion: 0, files })).toBe(false);
    expect(Value.Check(ImportPluginZip, { zipBase64: 'UEs=', dryRun: true })).toBe(true);
    expect(Value.Check(ImportPluginZip, { zipBase64: '', dryRun: true })).toBe(false);
    expect(
      Value.Check(PluginVersionFiles, {
        version: 1,
        treeHash: sha,
        description: 'Desc',
        files: [{ path: 'docs/a.md', mode: '100644', partKind: 'doc', text: '# Doc\n' }],
      }),
    ).toBe(true);
  });
});
