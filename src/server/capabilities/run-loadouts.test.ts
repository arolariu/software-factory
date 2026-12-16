import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import SQLite from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { ApiFailure } from '../http/problems.js';
import { openCredentialVault, type CredentialVault } from '../slices/identity/credentials.js';
import { createPluginStore, type PluginStore } from '../slices/plugins/module.js';
import { assertInstanceOwner } from '../slices/settings/module.js';
import { createSkillStore, type SkillStore } from '../slices/skills/module.js';
import { migrate } from '../persistence/migrations.js';
import { createRunStore } from '../persistence/run-store.js';
import { builtInSkills } from './builtins.js';
import { createLoadoutStore, type LoadoutStore } from './loadouts.js';
import { createMcpServerStore, type McpServerStore } from './mcp-store.js';
import { createRunLoadoutStore, type RunLoadoutStore } from './run-loadouts.js';
import { canonicalJson } from './tool-definitions.js';

const owner = { id: 'owner' };
const sha256Pattern = /^[0-9a-f]{64}$/;
const md = (name: string, description: string, body = 'Body') =>
  [{ path: 'SKILL.md', text: `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n` }];
const remote = (url: string, headers: Record<string, string> = {}) =>
  ({ transport: 'http' as const, settings: { url, headers } });
const local = (declaredTools: { name: string }[]) =>
  ({ transport: 'local' as const, settings: { command: 'npx', args: ['-y', '@acme/local-mcp'], env: {} }, declaredTools });

let directory: string;
let db: SQLite.Database;
let vault: CredentialVault;
let skillStore: SkillStore;
let serverStore: McpServerStore;
let pluginStore: PluginStore;
let loadoutStore: LoadoutStore;
let runLoadouts: RunLoadoutStore;

let issueSeq = 100;
function insertRun(): string {
  const runs = createRunStore(db, () => 1_000);
  const issue = ++issueSeq;
  return runs.createRun({
    requesterId: 'owner',
    connectionId: 'conn',
    repoId: 'repo',
    identityId: 'owner-id',
    connectionGeneration: 1,
    copilotAccountId: 'copilot',
    repoOwner: 'org',
    repoName: 'repo',
    providerRepoId: '7',
    defaultBranch: 'main',
    requesterLogin: 'owner',
    requesterGithubId: '42',
    workItemKey: String(issue),
    parentIssueNumber: issue,
    title: `Issue ${issue}`,
    issueUrl: `https://github.com/org/repo/issues/${issue}`,
    workMode: 'factory_managed',
    planner: { model: 'claude-opus-4', reasoningEffort: null },
    implementer: { model: 'gpt-5', reasoningEffort: null },
    reviewer: { model: 'claude-sonnet-4', reasoningEffort: null, sameFamily: false },
    merger: { model: 'claude-sonnet-4', reasoningEffort: null },
  });
}

const count = (table: string) => db.prepare(`SELECT count(*) FROM ${table}`).pluck().get();

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'factory-run-loadouts-'));
  vault = openCredentialVault(join(directory, 'credentials.sqlite'), randomBytes(32));
  db = new SQLite(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db);
  db.exec(`INSERT INTO users VALUES ('owner');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('owner-id','owner','github','portal:github.com','42');
    INSERT INTO delegated_grants (id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
      VALUES ('owner-grant','owner','owner-id','github.com','portal','app','ref');
    INSERT INTO management_owner VALUES (1,'github','github.com','42','app');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('repo','github','github.com','org','7','https://github.com/org/repo');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at)
      VALUES ('conn','repo','owner','owner-id',1);`);
  let seq = 0;
  const newId = () => `id-${++seq}`;
  const assertOwner = (requester: { id: string }) => assertInstanceOwner(db, requester);
  skillStore = createSkillStore(db, { assertOwner, clock: () => 1, newId });
  serverStore = createMcpServerStore(db, vault, { clock: () => 1, newId });
  pluginStore = createPluginStore(db, vault, serverStore, { assertOwner, clock: () => 1, newId });
  skillStore.seedBuiltIns(builtInSkills, 'rev-1');
  serverStore.seedBuiltIn('rev-1');
  loadoutStore = createLoadoutStore(db, skillStore, serverStore, pluginStore, { clock: () => 1_000 });
  runLoadouts = createRunLoadoutStore(db, {
    skills: skillStore,
    plugins: pluginStore,
    servers: serverStore,
    loadouts: loadoutStore,
    now: () => 5_000,
  });
});

afterEach(() => {
  db.close();
  vault.close();
  rmSync(directory, { recursive: true });
});

it('pins standalone skills, plugin skills/agents/rules (stripping hooks and lsp), namespaced remote HTTP MCP tools, and zero secrets', () => {
  const customSkill = skillStore.create(owner, {
    files: [
      ...md('repo-guide', 'Repository conventions.', '# Guide'),
      { path: 'scripts/check.sh', text: '#!/bin/sh\necho ok\n' },
    ],
  }).detail.skill.id;

  const pluginSecret = 'super-secret-plugin-token-999';
  const plugin = pluginStore.create(owner, {
    name: 'release-kit',
    description: 'Release helpers',
    files: [
      { path: 'skills/semver/SKILL.md', text: '---\nname: semver\ndescription: Semver bump.\n---\nBump\n' },
      { path: 'com.github.copilot/agents/auditor.md', text: '# Auditor\n' },
      { path: 'com.github.copilot/rules/style.md', text: '# Style rules\n' },
      { path: 'com.github.copilot/hooks/pre-tool.sh', text: '#!/bin/sh\nexit 0\n' },
      { path: 'com.github.copilot/lsp.json', text: '{"servers":{}}\n' },
      { path: 'hooks/legacy-hook.sh', text: '#!/bin/sh\nexit 0\n' },
      { path: '.lsp.json', text: '{"legacy":true}\n' },
      {
        path: 'mcp.json',
        text: JSON.stringify({
          mcpServers: {
            tracker: { type: 'http', url: 'https://tracker.example/mcp', headers: { Authorization: `Bearer ${pluginSecret}` } },
          },
        }),
      },
    ],
  }).detail.plugin.id;

  const sentrySecret = 'bearer-sentry-secret-xyz-123';
  const sentryId = serverStore.create(owner, {
    name: 'sentry',
    ...remote('https://mcp.sentry.dev/mcp', { Authorization: 'Bearer ${SENTRY_TOKEN}' }),
  }).detail.server.id;
  serverStore.setSecret(owner, sentryId, 'SENTRY_TOKEN', sentrySecret);
  const listing = serverStore.recordListing(owner, sentryId, [
    { name: 'get.issue', description: 'Gets an issue.', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } },
    { name: 'list-issues', description: 'Lists issues.' },
  ]);
  serverStore.acceptListing(owner, sentryId, listing.id);

  const defaults = loadoutStore.read(owner);
  loadoutStore.update(owner, {
    ...defaults,
    roles: {
      ...defaults.roles,
      implementer: {
        skills: [...defaults.roles.implementer.skills, customSkill],
        plugins: [plugin],
        tools: [
          ...defaults.roles.implementer.tools,
          { serverId: sentryId, name: 'get.issue' },
          { serverId: sentryId, name: 'list-issues' },
        ],
      },
    },
  });

  const runId = insertRun();
  expect(runLoadouts.getDigest(runId, 'implementer')).toBeNull();
  const pinned = runLoadouts.pinForRun(owner, runId);
  expect(pinned.planner.digest).toMatch(sha256Pattern);
  expect(pinned.implementer.digest).toMatch(sha256Pattern);
  expect(pinned.reviewer.digest).toMatch(sha256Pattern);
  expect(runLoadouts.getDigest(runId, 'planner')).toBe(pinned.planner.digest);
  expect(runLoadouts.getDigest(runId, 'implementer')).toBe(pinned.implementer.digest);
  expect(runLoadouts.getDigest(runId, 'resolver')).toBe(pinned.implementer.digest);
  expect(runLoadouts.getDigest(runId, 'reviewer')).toBe(pinned.reviewer.digest);

  const manifest = runLoadouts.getManifest(runId, 'implementer', pinned.implementer.digest);
  expect(manifest).not.toBeNull();
  expect(manifest!.digest).toBe(pinned.implementer.digest);
  expect(manifest!.builtinTools).toEqual(['ask_owner', 'get_run_context', 'report_finding', 'report_progress']);

  const paths = manifest!.files.map((file) => file.path);
  expect(paths).toContain('skills/factory-implementer/SKILL.md');
  expect(paths).toContain('skills/repo-guide/SKILL.md');
  expect(paths).toContain('skills/repo-guide/scripts/check.sh');
  expect(paths).toContain('plugin/.claude-plugin/plugin.json');
  expect(paths).toContain('plugin/skills/release-kit-semver/SKILL.md');
  expect(paths).toContain('plugin/agents/release-kit-auditor.md');
  expect(paths).toContain('plugin/rules/release-kit-style.md');
  // Hooks, LSP configs, and mcp.json are stripped.
  for (const forbidden of ['hooks/', '.lsp.json', 'lsp.json', 'mcp.json']) {
    expect(paths.some((p) => p.includes(forbidden)), forbidden).toBe(false);
  }

  // Deterministic generated plugin manifest has name "factory-loadout-implementer".
  const pluginManifestFile = manifest!.files.find((f) => f.path === 'plugin/.claude-plugin/plugin.json')!;
  const pluginManifestChunk = runLoadouts.readBlobChunk(runId, 'implementer', pluginManifestFile.sha256, 0, 262_144)!;
  const pluginManifestJson = JSON.parse(Buffer.from(pluginManifestChunk.dataBase64, 'base64').toString('utf8')) as {
    name: string;
  };
  expect(pluginManifestJson.name).toBe('factory-loadout-implementer');

  // Remote HTTP MCP tools are namespaced and sanitized as <server>__<tool>.
  // getManifest emits the delivered-name canonical SHA-256 (matching Rust's ShimToolSpec::verify),
  // while findPinnedMcpTool retains the remote serverToolName definitionHash for McpGateway verification.
  const getIssueListed = listing.tools.find((t) => t.name === 'get.issue')!;
  const listIssuesListed = listing.tools.find((t) => t.name === 'list-issues')!;
  const deliveredHash = (name: string, description: string, inputSchema: unknown) =>
    createHash('sha256').update(Buffer.from(canonicalJson({ name, description, inputSchema }), 'utf8')).digest('hex');
  const getIssueDeliveredHash = deliveredHash('sentry__get_issue', 'Gets an issue.', getIssueListed.inputSchema);
  const listIssuesDeliveredHash = deliveredHash('sentry__list-issues', 'Lists issues.', listIssuesListed.inputSchema);
  expect(getIssueDeliveredHash).not.toBe(getIssueListed.definitionHash);
  expect(listIssuesDeliveredHash).not.toBe(listIssuesListed.definitionHash);
  expect(manifest!.mcpTools).toEqual([
    {
      name: 'sentry__get_issue',
      description: 'Gets an issue.',
      inputSchema: getIssueListed.inputSchema,
      schemaHash: getIssueDeliveredHash,
    },
    {
      name: 'sentry__list-issues',
      description: 'Lists issues.',
      inputSchema: listIssuesListed.inputSchema,
      schemaHash: listIssuesDeliveredHash,
    },
  ]);

  expect(runLoadouts.findPinnedMcpTool(runId, 'implementer', 'sentry__get_issue')).toEqual({
    deliveredName: 'sentry__get_issue',
    serverId: sentryId,
    serverVersion: 1,
    serverToolName: 'get.issue',
    schemaHash: getIssueListed.definitionHash,
    description: 'Gets an issue.',
    inputSchema: getIssueListed.inputSchema,
  });
  expect(runLoadouts.findPinnedMcpTool(runId, 'planner', 'sentry__get_issue')).toBeNull();
  expect(runLoadouts.findPinnedMcpTool(runId, 'implementer', 'unknown__tool')).toBeNull();

  // Resolver reuses implementer's pinned loadout.
  expect(runLoadouts.getManifest(runId, 'resolver', pinned.implementer.digest)).toEqual(manifest);
  expect(runLoadouts.findPinnedMcpTool(runId, 'resolver', 'sentry__get_issue')?.serverToolName).toBe('get.issue');

  // Wrong digest returns null.
  expect(runLoadouts.getManifest(runId, 'implementer', '0'.repeat(64))).toBeNull();

  // Zero vault secrets in run_loadout_items or run_loadout_blobs.
  const allItems = JSON.stringify(db.prepare('SELECT * FROM run_loadout_items').all());
  const allBlobs = db.prepare<[], { content: Buffer }>('SELECT content FROM run_loadout_blobs').all()
    .map((row) => row.content.toString('utf8')).join('\n');
  for (const secret of [pluginSecret, sentrySecret]) {
    expect(allItems).not.toContain(secret);
    expect(allBlobs).not.toContain(secret);
  }

  // Determinism & content-addressed blob deduplication across runs.
  const blobsBefore = count('run_loadout_blobs');
  const secondRunId = insertRun();
  const secondPinned = runLoadouts.pinForRun(owner, secondRunId);
  expect(secondPinned).toEqual(pinned);
  expect(count('run_loadout_blobs')).toBe(blobsBefore);

  // Immutability: updating the skill later does not alter the pinned run's manifest or blobs.
  skillStore.addVersion(owner, customSkill, { baseVersion: 1, files: md('repo-guide', 'Changed after pin.', '# New') });
  const afterUpdate = runLoadouts.getManifest(runId, 'implementer', pinned.implementer.digest)!;
  expect(afterUpdate).toEqual(manifest);
  const guideFile = afterUpdate.files.find((f) => f.path === 'skills/repo-guide/SKILL.md')!;
  const guideChunk = runLoadouts.readBlobChunk(runId, 'implementer', guideFile.sha256, 0, 262_144)!;
  expect(Buffer.from(guideChunk.dataBase64, 'base64').toString('utf8')).toContain('# Guide');
});

it('fails with CAPABILITY_UNAVAILABLE and problem codes when any role preview is not ready', () => {
  const localServer = serverStore.create(owner, { name: 'local-docs', ...local([{ name: 'search' }]) }).detail.server.id;
  const plugin = pluginStore.create(owner, {
    name: 'old-kit',
    files: [{ path: 'com.github.copilot/rules/r.md', text: '# Rule\n' }],
  }).detail.plugin.id;
  const defaults = loadoutStore.read(owner);
  loadoutStore.update(owner, {
    ...defaults,
    roles: {
      ...defaults.roles,
      planner: { ...defaults.roles.planner, plugins: [plugin] },
      implementer: {
        ...defaults.roles.implementer,
        tools: [...defaults.roles.implementer.tools, { serverId: localServer, name: 'search' }],
      },
    },
  });
  pluginStore.archive(owner, plugin);

  const runId = insertRun();
  let caught: unknown;
  try {
    runLoadouts.pinForRun(owner, runId);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ApiFailure);
  expect(caught).toMatchObject({
    code: 'CAPABILITY_UNAVAILABLE',
    fields: expect.arrayContaining([
      expect.objectContaining({ code: 'PLUGIN_ARCHIVED' }),
      expect.objectContaining({ code: 'LOCAL_MCP_UNSUPPORTED' }),
    ]),
  });
  expect([count('run_loadouts'), count('run_loadout_items'), count('run_loadout_blobs')]).toEqual([0, 0, 0]);
});

it('rejects remote HTTP MCP tool names exceeding 64 chars or colliding after sanitization', () => {
  const longServer = serverStore.create(owner, {
    name: 'a'.repeat(40),
    ...remote('https://long.example/mcp'),
  }).detail.server.id;
  const longListing = serverStore.recordListing(owner, longServer, [{ name: 'b'.repeat(30) }]);
  serverStore.acceptListing(owner, longServer, longListing.id);

  const defaults = loadoutStore.read(owner);
  const withLong = loadoutStore.update(owner, {
    ...defaults,
    roles: {
      ...defaults.roles,
      implementer: {
        ...defaults.roles.implementer,
        tools: [...defaults.roles.implementer.tools, { serverId: longServer, name: 'b'.repeat(30) }],
      },
    },
  });
  expect(() => runLoadouts.pinForRun(owner, insertRun())).toThrow(expect.objectContaining({
    code: 'CAPABILITY_UNAVAILABLE',
  }));

  // Reset to colliding tools: bar.baz and bar_baz both sanitize to clash__bar_baz.
  const clashServer = serverStore.create(owner, {
    name: 'clash',
    ...remote('https://clash.example/mcp'),
  }).detail.server.id;
  const clashListing = serverStore.recordListing(owner, clashServer, [{ name: 'bar.baz' }, { name: 'bar_baz' }]);
  serverStore.acceptListing(owner, clashServer, clashListing.id);

  loadoutStore.update(owner, {
    ...withLong,
    roles: {
      ...withLong.roles,
      implementer: {
        ...defaults.roles.implementer,
        tools: [
          ...defaults.roles.implementer.tools,
          { serverId: clashServer, name: 'bar.baz' },
          { serverId: clashServer, name: 'bar_baz' },
        ],
      },
    },
  });
  expect(() => runLoadouts.pinForRun(owner, insertRun())).toThrow(expect.objectContaining({
    code: 'CAPABILITY_UNAVAILABLE',
    fields: [expect.objectContaining({ code: 'LOADOUT_NAME_CONFLICT' })],
  }));
});

it('rejects path traversal and absolute paths in skill or plugin files', () => {
  const traversalStore = createRunLoadoutStore(db, {
    skills: {
      ...skillStore,
      readVersion: () => ({
        version: 1,
        files: [{ path: '../escape.md', text: 'bad' }],
        frontmatter: { name: 'factory-planner', description: 'd' },
        body: '',
      }),
    },
    plugins: pluginStore,
    servers: serverStore,
    loadouts: loadoutStore,
  });
  expect(() => traversalStore.pinForRun(owner, insertRun())).toThrow(expect.objectContaining({
    code: 'CAPABILITY_UNAVAILABLE',
    fields: [expect.objectContaining({ code: 'UNSAFE_PATH' })],
  }));

  const absoluteStore = createRunLoadoutStore(db, {
    skills: {
      ...skillStore,
      readVersion: () => ({
        version: 1,
        files: [{ path: '/etc/passwd', text: 'bad' }],
        frontmatter: { name: 'factory-planner', description: 'd' },
        body: '',
      }),
    },
    plugins: pluginStore,
    servers: serverStore,
    loadouts: loadoutStore,
  });
  expect(() => absoluteStore.pinForRun(owner, insertRun())).toThrow(expect.objectContaining({
    code: 'CAPABILITY_UNAVAILABLE',
    fields: [expect.objectContaining({ code: 'UNSAFE_PATH' })],
  }));

  // Empty path and ill-formed lone surrogate both fail with UNSAFE_PATH.
  const emptyPathStore = createRunLoadoutStore(db, {
    skills: {
      ...skillStore,
      readVersion: () => ({
        version: 1,
        files: [{ path: '', text: 'bad' }],
        frontmatter: { name: 'factory-planner', description: 'd' },
        body: '',
      }),
    },
    plugins: pluginStore,
    servers: serverStore,
    loadouts: loadoutStore,
  });
  expect(() => emptyPathStore.pinForRun(owner, insertRun())).toThrow(expect.objectContaining({
    code: 'CAPABILITY_UNAVAILABLE',
    fields: [{ field: 'path', code: 'UNSAFE_PATH' }],
  }));

  const loneSurrogateStore = createRunLoadoutStore(db, {
    skills: {
      ...skillStore,
      readVersion: () => ({
        version: 1,
        files: [{ path: '\uD800.md', text: 'bad' }],
        frontmatter: { name: 'factory-planner', description: 'd' },
        body: '',
      }),
    },
    plugins: pluginStore,
    servers: serverStore,
    loadouts: loadoutStore,
  });
  expect(() => loneSurrogateStore.pinForRun(owner, insertRun())).toThrow(expect.objectContaining({
    code: 'CAPABILITY_UNAVAILABLE',
    fields: [expect.objectContaining({ code: 'UNSAFE_PATH' })],
  }));

  // Empty base64 fallback and preview roles with omitted plugins array pin cleanly.
  const emptyBytesStore = createRunLoadoutStore(db, {
    skills: {
      ...skillStore,
      readVersion: () => ({
        version: 1,
        files: [{ path: 'empty.bin' } as unknown as { path: string; base64: string }],
        frontmatter: { name: 'factory-planner', description: 'd' },
        body: '',
      }),
    },
    plugins: pluginStore,
    servers: serverStore,
    loadouts: {
      ...loadoutStore,
      preview: (req) => {
        const base = loadoutStore.preview(req);
        return {
          ...base,
          roles: {
            planner: { ...base.roles.planner, plugins: undefined as unknown as [] },
            implementer: { ...base.roles.implementer, plugins: undefined as unknown as [] },
            reviewer: { ...base.roles.reviewer, plugins: undefined as unknown as [] },
          },
        };
      },
    },
  });
  const emptyRunId = insertRun();
  const emptyPinned = emptyBytesStore.pinForRun(owner, emptyRunId);
  const emptyManifest = emptyBytesStore.getManifest(emptyRunId, 'planner', emptyPinned.planner.digest)!;
  expect(emptyManifest.files.find((f) => f.path.endsWith('/empty.bin'))?.size).toBe(0);
});

it('serves 256 KiB chunks via readBlobChunk and refuses unpinned or cross-role/cross-run hashes', () => {
  const payload = Buffer.alloc(600_000, 0x42);
  const expectedSha = createHash('sha256').update(payload).digest('hex');
  const bigSkill = skillStore.create(owner, {
    files: [
      ...md('big-skill', 'Has a 600 KB binary asset.'),
      { path: 'assets/data.bin', base64: payload.toString('base64') },
    ],
  }).detail.skill.id;

  const defaults = loadoutStore.read(owner);
  loadoutStore.update(owner, {
    ...defaults,
    roles: {
      ...defaults.roles,
      implementer: {
        ...defaults.roles.implementer,
        skills: [...defaults.roles.implementer.skills, bigSkill],
      },
    },
  });

  const runId = insertRun();
  const pinned = runLoadouts.pinForRun(owner, runId);
  const manifest = runLoadouts.getManifest(runId, 'implementer', pinned.implementer.digest)!;
  const asset = manifest.files.find((f) => f.path === 'skills/big-skill/assets/data.bin')!;
  expect(asset).toMatchObject({ sha256: expectedSha, size: 600_000 });

  // Requesting 500 KiB must be capped at 262,144 bytes per chunk.
  const chunks: Buffer[] = [];
  let offset = 0;
  let reads = 0;
  while (true) {
    const chunk = runLoadouts.readBlobChunk(runId, 'implementer', expectedSha, offset, 500_000);
    expect(chunk).not.toBeNull();
    const raw = Buffer.from(chunk!.dataBase64, 'base64');
    expect(raw.length).toBeLessThanOrEqual(262_144);
    expect(chunk!.totalSize).toBe(600_000);
    chunks.push(raw);
    offset += raw.length;
    reads += 1;
    if (chunk!.eof) break;
  }
  expect(reads).toBe(3); // 262_144 + 262_144 + 75_712 = 600_000
  expect(Buffer.concat(chunks).equals(payload)).toBe(true);

  // Cross-role isolation: planner does not have big-skill.
  expect(runLoadouts.readBlobChunk(runId, 'planner', expectedSha, 0, 1024)).toBeNull();

  // Cross-run isolation: another run without big-skill cannot read it.
  loadoutStore.update(owner, { ...defaults, version: 1 });
  const otherRunId = insertRun();
  runLoadouts.pinForRun(owner, otherRunId);
  expect(runLoadouts.readBlobChunk(otherRunId, 'implementer', expectedSha, 0, 1024)).toBeNull();

  // Unknown hash or invalid bounds return null.
  expect(runLoadouts.readBlobChunk(runId, 'implementer', 'f'.repeat(64), 0, 1024)).toBeNull();
  expect(runLoadouts.readBlobChunk(runId, 'implementer', expectedSha, -1, 1024)).toBeNull();
  expect(runLoadouts.readBlobChunk(runId, 'implementer', expectedSha, 0, 0)).toBeNull();
  expect(runLoadouts.readBlobChunk(runId, 'implementer', expectedSha, 600_001, 1024)).toBeNull();
});

it('handles bare plugin agents/rules, declared HTTP tools, non-HTTP transport refusal, and file path collisions', () => {
  const barePlugin = pluginStore.create(owner, {
    name: 'bare-kit',
    files: [
      { path: 'agents/helper.md', text: '# Helper\n' },
      { path: 'rules/lint.md', text: '# Lint\n' },
      { path: 'docs/notes.md', text: '# Not delivered\n' },
    ],
  }).detail.plugin.id;
  const declaredHttp = serverStore.create(owner, {
    name: 'declared',
    ...remote('https://declared.example/mcp'),
    declaredTools: [{ name: 'ping', description: 'Checks health.' }],
  }).detail.server.id;

  const defaults = loadoutStore.read(owner);
  const saved = loadoutStore.update(owner, {
    ...defaults,
    roles: {
      ...defaults.roles,
      planner: {
        ...defaults.roles.planner,
        plugins: [barePlugin],
        tools: [...defaults.roles.planner.tools, { serverId: declaredHttp, name: 'ping' }],
      },
    },
  });

  const runId = insertRun();
  const pinned = runLoadouts.pinForRun(owner, runId);
  const manifest = runLoadouts.getManifest(runId, 'planner', pinned.planner.digest)!;
  expect(manifest.files.map((f) => f.path)).toContain('plugin/agents/bare-kit-helper.md');
  expect(manifest.files.map((f) => f.path)).toContain('plugin/rules/bare-kit-lint.md');
  expect(manifest.files.map((f) => f.path)).not.toContain('plugin/docs/bare-kit-notes.md');
  expect(manifest.mcpTools).toEqual([
    expect.objectContaining({ name: 'declared__ping', description: 'Checks health.' }),
  ]);

  // Non-HTTP (SSE) remote server is refused by pinForRun.
  const sseServer = serverStore.create(owner, {
    name: 'legacy-sse',
    transport: 'sse',
    settings: { url: 'https://sse.example/sse', headers: {} },
    declaredTools: [{ name: 'stream' }],
  }).detail.server.id;
  loadoutStore.update(owner, {
    ...saved,
    roles: {
      ...saved.roles,
      reviewer: {
        ...saved.roles.reviewer,
        tools: [...saved.roles.reviewer.tools, { serverId: sseServer, name: 'stream' }],
      },
    },
  });
  expect(() => runLoadouts.pinForRun(owner, insertRun())).toThrow(expect.objectContaining({
    code: 'CAPABILITY_UNAVAILABLE',
    fields: [expect.objectContaining({ code: 'LOCAL_MCP_UNSUPPORTED' })],
  }));

  // Case-insensitive file path collision inside a role is rejected.
  const collisionStore = createRunLoadoutStore(db, {
    skills: {
      ...skillStore,
      readVersion: () => ({
        version: 1,
        files: [
          { path: 'SKILL.md', text: 'a' },
          { path: 'skill.md', text: 'b' },
        ],
        frontmatter: { name: 'factory-planner', description: 'd' },
        body: '',
      }),
    },
    plugins: pluginStore,
    servers: serverStore,
    loadouts: loadoutStore,
  });
  loadoutStore.update(owner, { ...defaults, version: saved.version + 1 });
  expect(() => collisionStore.pinForRun(owner, insertRun())).toThrow(expect.objectContaining({
    code: 'CAPABILITY_UNAVAILABLE',
    fields: [expect.objectContaining({ code: 'LOADOUT_NAME_CONFLICT' })],
  }));
});

it('adapts delivered BYOC built-in skills and plugin markdown to file artifacts and ask_owner while preserving SkillStore for Factory-managed', () => {
  const customPlugin = pluginStore.create(owner, {
    name: 'team-pack',
    files: [
      { path: 'agents/guide.md', text: '# Guide\nCall `ask_requester` and submit the plan with `submit_plan`.\n' },
      { path: 'rules/review.md', text: '# Rule\nUse `ask_requester` and submit the head-bound verdict with `submit_review`.\n' },
    ],
  }).detail.plugin.id;

  const defaults = loadoutStore.read(owner);
  loadoutStore.update(owner, {
    ...defaults,
    roles: {
      ...defaults.roles,
      planner: { ...defaults.roles.planner, plugins: [customPlugin] },
    },
  });

  const runId = insertRun();
  const pinned = runLoadouts.pinForRun(owner, runId);

  const readFileText = (role: 'planner' | 'implementer' | 'reviewer', path: string) => {
    const manifest = runLoadouts.getManifest(runId, role, pinned[role].digest)!;
    const entry = manifest.files.find((f) => f.path === path);
    expect(entry, `missing ${path}`).toBeDefined();
    const chunk = runLoadouts.readBlobChunk(runId, role, entry!.sha256, 0, 262_144)!;
    return Buffer.from(chunk.dataBase64, 'base64').toString('utf8');
  };

  const byocPlanner = readFileText('planner', 'skills/factory-planner/SKILL.md');
  expect(byocPlanner).toContain('ask_owner');
  expect(byocPlanner).toContain('docs/plans/issue-<N>/plan.md');
  expect(byocPlanner).not.toContain('submit_plan');
  expect(byocPlanner).not.toContain('ask_requester');

  const byocReviewer = readFileText('reviewer', 'skills/factory-reviewer/SKILL.md');
  expect(byocReviewer).toContain('ask_owner');
  expect(byocReviewer).toContain('docs/plans/issue-<N>/reviews/');
  expect(byocReviewer).not.toContain('submit_review');
  expect(byocReviewer).not.toContain('ask_requester');

  const byocImpl = readFileText('implementer', 'skills/factory-implementer/SKILL.md');
  expect(byocImpl).toContain('ask_owner');
  expect(byocImpl).not.toContain('ask_requester');

  const byocPluginAgent = readFileText('planner', 'plugin/agents/team-pack-guide.md');
  expect(byocPluginAgent).toContain('ask_owner');
  expect(byocPluginAgent).not.toContain('ask_requester');
  expect(byocPluginAgent).not.toContain('submit_plan');

  const byocPluginRule = readFileText('planner', 'plugin/rules/team-pack-review.md');
  expect(byocPluginRule).toContain('ask_owner');
  expect(byocPluginRule).not.toContain('ask_requester');
  expect(byocPluginRule).not.toContain('submit_review');

  // Factory-managed SkillStore remains completely untouched with tool-based instructions.
  const plannerSkillId = defaults.roles.planner.skills[0]!;
  const storedPlanner = skillStore.readVersion(owner, plannerSkillId, 1).files.find((f) => f.path === 'SKILL.md')!;
  const storedText = 'text' in storedPlanner ? storedPlanner.text : Buffer.from(storedPlanner.base64, 'base64').toString('utf8');
  expect(storedText).toContain('submit_plan');
  expect(storedText).toContain('ask_requester');
});
