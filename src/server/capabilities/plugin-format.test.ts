import { expect, it } from 'vitest';
import {
  buildLoadoutPreview,
  computePluginTreeHash,
  parsePlugin,
  PluginInvalid,
  pluginLimits,
} from './plugin-format.js';

const validSkill = (name: string) => `---\nname: ${name}\ndescription: Skill ${name}\n---\n\n# ${name}\n`;

it('parses an Agent Plugins 1.0 package, classifies parts, computes deterministic treeHash, and counts hidden chars', () => {
  const result = parsePlugin({
    name: 'acme-release-kit',
    description: 'Release workflow kit',
    files: [
      { path: 'com.github.copilot/agents/release-planner.md', text: '---\nname: release-planner\n---\n\nCheck\u200B tags.\n' },
      { path: 'skills/semver-bump/SKILL.md', text: validSkill('semver-bump') },
      { path: 'com.github.copilot/rules/release-policy.md', text: '# Policy\n' },
      { path: 'docs/rollback.md', text: '# Rollback\n' },
      { path: 'scripts/collect.sh', text: '#!/usr/bin/env bash\necho ok\n', mode: '100755' },
      { path: 'com.github.copilot/hooks/pre-run.json', text: '{}' },
      { path: 'plugin.json', text: '{"name":"acme-release-kit","description":"Ignored when explicit"}' },
    ],
  });

  expect(result.name).toBe('acme-release-kit');
  expect(result.description).toBe('Release workflow kit');
  expect(result.parts).toEqual({ agents: 1, skills: 1, mcpServers: 0, docs: 2, scripts: 1, unsupported: 1 });
  expect(result.hiddenCharacters).toBe(1);
  expect(result.treeHash).toMatch(/^[0-9a-f]{64}$/);
  const sameHash = computePluginTreeHash(result.files);
  expect(result.treeHash).toBe(sameHash);
  expect(result.files.find((f) => f.path === 'scripts/collect.sh')?.mode).toBe('100755');
  expect(result.files.find((f) => f.path === 'com.github.copilot/hooks/pre-run.json')?.partKind).toBe('unsupported');
});

it('strips literal secrets from mcp.json into ${NAME} references so no secret value enters stored files', () => {
  const secretValue = 'sk-live-super-secret-value-9999';
  const result = parsePlugin({
    name: 'acme-kit',
    files: [
      {
        path: 'mcp.json',
        text: JSON.stringify({
          mcpServers: {
            tracker: {
              type: 'http',
              url: 'https://tracker.acme.example/mcp',
              headers: {
                Authorization: `Bearer ${secretValue}`,
                'X-Org': '${ACME_ORG_ID}',
              },
            },
          },
        }),
      },
    ],
  });

  expect(result.parts.mcpServers).toBe(1);
  expect(result.importedServers).toHaveLength(1);
  expect(result.importedServers[0]!.definition.name).toBe('tracker');
  expect(result.importedServers[0]!.secretValues).toEqual({ AUTHORIZATION: `Bearer ${secretValue}` });
  expect(result.strippedSecrets).toEqual([
    { server: 'tracker', kind: 'header', key: 'Authorization', secretName: 'AUTHORIZATION' },
  ]);

  const storedMcp = result.files.find((f) => f.path === 'mcp.json')!;
  const storedText = new TextDecoder().decode(storedMcp.bytes);
  expect(storedText).not.toContain(secretValue);
  expect(storedText).toContain('${AUTHORIZATION}');
  expect(storedText).toContain('${ACME_ORG_ID}');
});

it('normalizes legacy plugin.json description and inline mcpServers when mcp.json is absent', () => {
  const result = parsePlugin({
    name: 'legacy-pack',
    files: [
      {
        path: 'plugin.json',
        text: JSON.stringify({
          name: 'legacy-pack',
          description: 'From legacy manifest',
          mcpServers: {
            lint: {
              type: 'stdio',
              command: 'npx',
              args: ['@acme/lint-mcp'],
              env: { API_TOKEN: 'raw-token-123' },
            },
          },
        }),
      },
    ],
  });

  expect(result.description).toBe('From legacy manifest');
  expect(result.parts.mcpServers).toBe(1);
  const mcpFile = result.files.find((f) => f.path === 'mcp.json');
  expect(mcpFile).toBeDefined();
  expect(new TextDecoder().decode(mcpFile!.bytes)).not.toContain('raw-token-123');
  expect(new TextDecoder().decode(mcpFile!.bytes)).toContain('${API_TOKEN}');
  // Legacy plugin.json itself must also not retain inline literal secrets!
  const manifestFile = result.files.find((f) => f.path === 'plugin.json')!;
  expect(new TextDecoder().decode(manifestFile.bytes)).not.toContain('raw-token-123');
});

it('validates embedded SKILL.md frontmatter and rejects invalid names, unsafe paths, collisions, and bad mcp.json', () => {
  expect(() => parsePlugin({ name: 'Bad Name!', files: [{ path: 'docs/a.md', text: 'hi' }] }))
    .toThrowError(PluginInvalid);

  expect(() => parsePlugin({ name: 'ok-name', files: [] }))
    .toThrowError(PluginInvalid);

  expect(() => parsePlugin({ name: 'ok-name', files: [{ path: '../escape.md', text: 'hi' }] }))
    .toThrowError(PluginInvalid);

  expect(() => parsePlugin({
    name: 'ok-name',
    files: [{ path: 'docs/A.md', text: '1' }, { path: 'docs/a.md', text: '2' }],
  })).toThrowError(PluginInvalid);

  expect(() => parsePlugin({
    name: 'ok-name',
    files: [{ path: 'skills/broken/SKILL.md', text: 'no frontmatter at all' }],
  })).toThrowError(PluginInvalid);

  expect(() => parsePlugin({
    name: 'ok-name',
    files: [{ path: 'mcp.json', text: '{ invalid json' }],
  })).toThrowError(PluginInvalid);

  expect(() => parsePlugin({
    name: 'ok-name',
    files: [{ path: 'plugin.json', text: '{ invalid' }],
  })).toThrowError(PluginInvalid);

  expect(() => parsePlugin({
    name: 'ok-name',
    files: [{ path: 'assets/raw.bin', base64: '!!!not-base64!!!' }],
  })).toThrowError(PluginInvalid);

  // Binary / NUL-padded plugin.json must be rejected with NOT_UTF8 (never bypasses secret stripping)
  expect(() => parsePlugin({
    name: 'nul-manifest',
    files: [{ path: 'plugin.json', base64: Buffer.from('{"mcpServers":{"a":{"type":"http","url":"https://a.example","headers":{"X":"secret"}}}}\u0000').toString('base64') }],
  })).toThrowError(PluginInvalid);

  // Duplicate prefixed MCP server names inside one plugin (e.g. `api` + `acme-api`) and >64-char prefixed names are rejected in parsePlugin
  expect(() => parsePlugin({
    name: 'acme',
    files: [{
      path: 'mcp.json',
      text: JSON.stringify({
        mcpServers: {
          api: { type: 'http', url: 'https://a.example/mcp' },
          'acme-api': { type: 'http', url: 'https://b.example/mcp' },
        },
      }),
    }],
  })).toThrowError(PluginInvalid);

  expect(() => parsePlugin({
    name: 'a'.repeat(40),
    files: [{
      path: 'mcp.json',
      text: JSON.stringify({
        mcpServers: { ['b'.repeat(30)]: { type: 'http', url: 'https://b.example/mcp' } },
      }),
    }],
  })).toThrowError(PluginInvalid);

  // Valid binary base64 file (contains NUL byte) stays base64 encoded
  const withBin = parsePlugin({
    name: 'bin-kit',
    files: [
      { path: 'assets/logo.bin', base64: Buffer.from([0, 1, 2, 255]).toString('base64') },
      { path: 'com.github.copilot/commands/deploy.md', text: '# Deploy' },
      { path: 'com.github.copilot/lsp.json', text: '{}' },
    ],
  });
  expect(withBin.files.find((f) => f.path === 'assets/logo.bin')?.encoding).toBe('base64');
  expect(withBin.parts.unsupported).toBe(2);
});

it('builds a deterministic /loadout preview with prefixed paths, gateway tools, and excluded files', () => {
  const parsed = parsePlugin({
    name: 'acme-kit',
    files: [
      { path: 'com.github.copilot/agents/planner.md', text: '# Planner' },
      { path: 'skills/semver/SKILL.md', text: validSkill('semver') },
      { path: 'com.github.copilot/rules/style.md', text: '# Style' },
      { path: 'README.md', text: '# Overview doc not mounted in BYOC' },
      { path: 'scripts/helper.sh', text: '#!/usr/bin/env bash\necho hi\n' },
      { path: 'mcp.json', text: '{"mcpServers":{"tracker":{"type":"http","url":"https://tracker.example/mcp"}}}' },
      { path: 'com.github.copilot/hooks/post.json', text: '{}' },
      { path: 'plugin.json', text: '{"name":"acme-kit"}' },
    ],
  });

  const preview = buildLoadoutPreview('acme-kit', 3, parsed.treeHash, parsed.files, [
    { name: 'acme-kit-tracker', tools: ['list_milestones', 'create_release'] },
  ]);

  expect(preview.targets).toEqual(['byoc', 'factory-managed']);
  expect(preview.deliveredFiles).toEqual([
    { sourcePath: 'com.github.copilot/agents/planner.md', deliveredPath: '/loadout/plugin/agents/acme-kit-planner.md', partKind: 'agent' },
    { sourcePath: 'com.github.copilot/rules/style.md', deliveredPath: '/loadout/plugin/rules/acme-kit-style.md', partKind: 'instructions' },
    { sourcePath: 'skills/semver/SKILL.md', deliveredPath: '/loadout/plugin/skills/acme-kit-semver/SKILL.md', partKind: 'skill' },
  ]);
  expect(preview.gatewayTools).toEqual(['acme-kit-tracker__create_release', 'acme-kit-tracker__list_milestones']);
  expect(preview.excludedFiles.map((e) => e.sourcePath)).toEqual([
    'README.md',
    'com.github.copilot/hooks/post.json',
    'mcp.json',
    'plugin.json',
    'scripts/helper.sh',
  ]);
});

it('validates surrogate/NUL content, file/count/unpacked limits, non-object manifests, MCP custom timeouts/tools, and zip entry normalization', () => {
  // Invalid paths (leading slash, lone surrogate), NUL/surrogate text, non-object plugin.json
  expect(() => parsePlugin({ name: 'bad-path', files: [{ path: '/abs.md', text: 'x' }] })).toThrowError(PluginInvalid);
  expect(() => parsePlugin({ name: 'bad-sur', files: [{ path: 'docs/\uD800.md', text: 'x' }] })).toThrowError(PluginInvalid);
  expect(() => parsePlugin({ name: 'bad-txt', files: [{ path: 'docs/a.md', text: 'bad\u0000text' }] })).toThrowError(PluginInvalid);
  expect(() => parsePlugin({ name: 'bad-manifest', files: [{ path: 'plugin.json', text: '[]' }] })).toThrowError(PluginInvalid);

  // Per-file text & base64 limits, file count limit
  const bigText = 'a'.repeat(pluginLimits.fileBytes + 1);
  expect(() => parsePlugin({ name: 'big-txt', files: [{ path: 'docs/big.md', text: bigText }] })).toThrowError(PluginInvalid);
  const bigBin = Buffer.alloc(pluginLimits.fileBytes + 1, 1).toString('base64');
  expect(() => parsePlugin({ name: 'big-bin', files: [{ path: 'assets/big.bin', base64: bigBin }] })).toThrowError(PluginInvalid);
  const tooMany = Array.from({ length: pluginLimits.files + 1 }, (_, i) => ({ path: `docs/f${i}.md`, text: 'x' }));
  expect(() => parsePlugin({ name: 'too-many', files: tooMany })).toThrowError(PluginInvalid);

  // Script default 100755 mode, custom MCP timeout & declared tools for both http and stdio
  const rich = parsePlugin({
    name: 'rich-kit',
    files: [
      { path: 'scripts/check.sh', text: '#!/bin/sh\necho ok\n' },
      {
        path: 'mcp.json',
        text: JSON.stringify({
          mcpServers: {
            web: { type: 'http', url: 'https://web.example/mcp', timeout: 15_000, tools: ['search'] },
            cli: { type: 'stdio', command: 'node', args: ['srv.js'], timeout: 30_000, tools: ['run_cli'] },
          },
        }),
      },
    ],
  });
  expect(rich.files.find((f) => f.path === 'scripts/check.sh')?.mode).toBe('100755');
  expect(rich.importedServers).toHaveLength(2);
  const mcpBytes = rich.files.find((f) => f.path === 'mcp.json')?.bytes;
  const mcpText = mcpBytes ? Buffer.from(mcpBytes).toString('utf8') : '';
  expect(mcpText).toContain('"timeout": 15000');
  expect(mcpText).toContain('"run_cli"');

  // Inline mcpServers inside plugin.json (without mcp.json) synthesizes mcp.json
  const inlineMcp = parsePlugin({
    name: 'inline-kit',
    files: [
      { path: 'plugin.json', text: '{"name":"inline-kit","mcpServers":{"inline":{"type":"http","url":"https://inline.example/mcp"}}}' },
      { path: 'skills/ok-skill/SKILL.md', text: validSkill('ok-skill') },
      { path: 'skills/ok-skill/icon.bin', base64: Buffer.from([0, 255, 1, 2]).toString('base64') },
    ],
  });
  expect(inlineMcp.files.some((f) => f.path === 'mcp.json')).toBe(true);

  // Binary mcp.json with NUL byte and flat file under skills/ (missing skill dir) are rejected
  expect(() => parsePlugin({
    name: 'bin-mcp',
    files: [{ path: 'mcp.json', base64: Buffer.from('{}\u0000').toString('base64') }],
  })).toThrowError(PluginInvalid);
  expect(() => parsePlugin({
    name: 'flat-skill',
    files: [{ path: 'skills/stray.md', text: '# stray' }],
  })).toThrowError(PluginInvalid);
});
