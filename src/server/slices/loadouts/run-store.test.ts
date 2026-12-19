import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type SQLite from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { ApiFailure } from '../../core/http/problems.js';
import { openMigratedTestDb } from '../../core/persistence/test-db.test-helper.js';
import { createRunStore } from '../runs/store/store.js';
import { openCredentialVault, type CredentialVault } from '../identity/credentials.js';
import {
  canonicalJson,
  createMcpServerStore,
  type McpServerStore,
} from '../mcp-servers/module.js';
import { createPluginStore, type PluginStore } from '../plugins/module.js';
import { assertInstanceOwner } from '../settings/module.js';
import { builtInSkills, createSkillStore, type SkillStore } from '../skills/module.js';
import { createLoadoutStore, type LoadoutStore } from './default-store.js';
import { createRunLoadoutStore, type RunLoadoutStore } from './run-store.js';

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
  db = openMigratedTestDb();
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
  serverStore = createMcpServerStore(db, vault, { assertOwner, clock: () => 1, newId });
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
  for (const forbidden of ['hooks/', '.lsp.json', 'lsp.json', 'mcp.json']) {
    expect(paths.some((p) => p.includes(forbidden)), forbidden).toBe(false);
  }

  const pluginManifestFile = manifest!.files.find((f) => f.path === 'plugin/.claude-plugin/plugin.json')!;
  const pluginManifestChunk = runLoadouts.readBlobChunk(runId, 'implementer', pluginManifestFile.sha256, 0, 262_144)!;
  const pluginManifestJson = JSON.parse(Buffer.from(pluginManifestChunk.dataBase64, 'base64').toString('utf8')) as {
    name: string;
  };
  expect(pluginManifestJson.name).toBe('factory-loadout-implementer');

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

  expect(runLoadouts.getManifest(runId, 'resolver', pinned.implementer.digest)).toEqual(manifest);
  expect(runLoadouts.findPinnedMcpTool(runId, 'resolver', 'sentry__get_issue')?.serverToolName).toBe('get.issue');
  expect(runLoadouts.getManifest(runId, 'implementer', '0'.repeat(64))).toBeNull();

  const allItems = JSON.stringify(db.prepare('SELECT * FROM run_loadout_items').all());
  const allBlobs = db.prepare<[], { content: Buffer }>('SELECT content FROM run_loadout_blobs').all()
    .map((row) => row.content.toString('utf8')).join('\n');
  for (const secret of [pluginSecret, sentrySecret]) {
    expect(allItems).not.toContain(secret);
    expect(allBlobs).not.toContain(secret);
  }

  const blobsBefore = count('run_loadout_blobs');
  const secondRunId = insertRun();
  const secondPinned = runLoadouts.pinForRun(owner, secondRunId);
  expect(secondPinned).toEqual(pinned);
  expect(count('run_loadout_blobs')).toBe(blobsBefore);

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
      readVersion: () => ({
        files: [{ path: '../escape.md', text: 'bad' }],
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
      readVersion: () => ({
        files: [{ path: '/etc/passwd', text: 'bad' }],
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

  const emptyPathStore = createRunLoadoutStore(db, {
    skills: {
      readVersion: () => ({
        files: [{ path: '', text: 'bad' }],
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
      readVersion: () => ({
        files: [{ path: '\uD800.md', text: 'bad' }],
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

  const emptyBytesStore = createRunLoadoutStore(db, {
    skills: {
      readVersion: () => ({
        files: [...md('guide', 'Valid'), { path: 'empty.bin' }],
      }),
    },
    plugins: pluginStore,
    servers: serverStore,
    loadouts: {
      preview: (req) => {
        const base = loadoutStore.preview(req);
        const { plugins: _pp, ...planner } = base.roles.planner;
        const { plugins: _ip, ...implementer } = base.roles.implementer;
        const { plugins: _rp, ...reviewer } = base.roles.reviewer;
        return {
          ...base,
          roles: {
            planner,
            implementer,
            reviewer,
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
  expect(reads).toBe(3);
  expect(Buffer.concat(chunks).equals(payload)).toBe(true);

  expect(runLoadouts.readBlobChunk(runId, 'planner', expectedSha, 0, 1024)).toBeNull();

  loadoutStore.update(owner, { ...defaults, version: 1 });
  const otherRunId = insertRun();
  runLoadouts.pinForRun(owner, otherRunId);
  expect(runLoadouts.readBlobChunk(otherRunId, 'implementer', expectedSha, 0, 1024)).toBeNull();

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

  const collisionStore = createRunLoadoutStore(db, {
    skills: {
      readVersion: () => ({
        files: [
          ...md('guide', 'Valid'),
          { path: 'skill.md', text: 'b' },
        ],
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

it.each(['standalone', 'missing', 'plugin'])('rechecks %s YAML during pinning even after a ready preview', (kind) => {
  const invalid = '---\nname: guide\ndescription: Example\nextra: &ignored text\n---\nBody';
  const id = pluginStore.create(owner, { name: 'team-pack', files: [{ path: 'rules/example.md', text: 'Example' }] }).detail.plugin.id;
  const defaults = loadoutStore.read(owner);
  defaults.roles.reviewer.plugins = [id];
  loadoutStore.update(owner, defaults);
  const runId = insertRun();
  const late = createRunLoadoutStore(db, {
    loadouts: loadoutStore, servers: serverStore,
    skills: kind === 'plugin' ? skillStore : {
      readVersion: () => ({ files: kind === 'missing' ? [] : [{ path: 'SKILL.md', text: invalid }] }),
    },
    plugins: kind === 'plugin' ? { readVersion: () => ({ files: [
      { path: 'skills/guide/SKILL.md', partKind: 'skill', mode: '100644', text: invalid },
    ] }) } : pluginStore,
  });
  expect(() => late.pinForRun(owner, runId)).toThrow(expect.objectContaining({
    code: 'CAPABILITY_UNAVAILABLE',
    fields: [expect.objectContaining({ code: kind === 'plugin' ? 'PLUGIN_SKILL_NEEDS_REPAIR' : 'SKILL_NEEDS_REPAIR' })],
  }));
  expect(count('run_loadouts')).toBe(0);
  expect(count('run_loadout_blobs')).toBe(0);
  expect(runLoadouts.pinForRun(owner, runId).reviewer.digest).toMatch(sha256Pattern);
});

it('adapts delivered BYOC built-in skills and plugin markdown to file artifacts and ask_owner while preserving SkillStore for Factory-managed', () => {
  const source = '\uFEFF---\r\nname: guide\r\ndescription: ", submit_plan" # ask_requester\r\n...\r\nask_requester\n';
  const guide = skillStore.create(owner, { files: [{ path: 'SKILL.md', text: source }] }).detail.skill.id;
  const customPlugin = pluginStore.create(owner, {
    name: 'team-pack',
    files: [
      { path: 'skills/guide/SKILL.md', text: source },
      { path: 'skills/guide/docs/SKILL.md', text: 'ask_requester' },
      { path: 'agents/guide.md', text: '# Guide\nCall `ask_requester` and submit the plan with `submit_plan`.\n' },
      { path: 'rules/review.md', text: '# Rule\nUse `ask_requester` and submit the head-bound verdict with `submit_review`.\n' },
    ],
  }).detail.plugin.id;

  const defaults = loadoutStore.read(owner);
  loadoutStore.update(owner, {
    ...defaults,
    roles: {
      ...defaults.roles,
      planner: { ...defaults.roles.planner, skills: [...defaults.roles.planner.skills, guide], plugins: [customPlugin] },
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

  const delivered = '\uFEFF---\r\nname: guide\r\ndescription: ", submit_plan" # ask_requester\r\n...\r\nask_owner\n';
  expect(readFileText('planner', 'skills/guide/SKILL.md')).toBe(delivered);
  // Plugin import already strips a leading BOM before computing the immutable tree hash.
  expect(pluginStore.readVersion(owner, customPlugin, 1).files).toContainEqual(
    expect.objectContaining({ path: 'skills/guide/SKILL.md', text: source.slice(1) }),
  );
  expect(readFileText('planner', 'plugin/skills/team-pack-guide/SKILL.md')).toBe(delivered.slice(1));
  expect(readFileText('planner', 'plugin/skills/team-pack-guide/docs/SKILL.md')).toBe('ask_owner');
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

  const plannerSkillId = defaults.roles.planner.skills[0]!;
  const storedPlanner = skillStore.readVersion(owner, plannerSkillId, 1).files.find((f) => f.path === 'SKILL.md')!;
  const storedText = 'text' in storedPlanner ? storedPlanner.text : Buffer.from(storedPlanner.base64, 'base64').toString('utf8');
  expect(storedText).toContain('submit_plan');
  expect(storedText).toContain('ask_requester');
});
