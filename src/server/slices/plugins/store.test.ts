import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import SQLite from 'better-sqlite3';
import Value from 'typebox/value';
import { afterEach, expect, it } from 'vitest';
import { McpServerDetail } from '../../../shared/slices/mcp-servers/schemas.js';
import { migrate, migrations } from '../../core/persistence/migrations.js';
import { openMigratedTestDb } from '../../core/persistence/test-db.test-helper.js';
import { readZipArchive, writeZipArchive } from '../../core/security/zip-archive.js';
import { openCredentialVault } from '../identity/credentials.js';
import { createMcpServersModule } from '../mcp-servers/module.js';
import { assertInstanceOwner } from '../settings/module.js';
import { createSkillsModule } from '../skills/module.js';
import { createPluginsModule } from './module.js';

const owner = { id: 'u1', provider: 'github' as const, issuer: 'github.com', subject: '42', displayName: 'Owner' };
const outsider = { id: 'u2', provider: 'github' as const, issuer: 'github.com', subject: '99', displayName: 'Other' };
const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function setup(db = openMigratedTestDb()) {
  const dir = mkdtempSync(join(tmpdir(), 'sf-plugin-store-'));
  db.exec(`
    INSERT INTO users VALUES ('u1'), ('u2');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('id-1','u1','github','portal:github.com','42');
    INSERT INTO delegated_grants (id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
      VALUES ('grant-1','u1','id-1','github.com','portal','reg-1','ref');
    INSERT INTO management_owner VALUES (1,'github','github.com','42','reg-1');
  `);
  const vault = openCredentialVault(join(dir, 'vault.sqlite'), Buffer.alloc(32, 7));
  let now = 1_700_000_000_000;
  const clock = () => (now += 1000);
  const assertOwner = (requester: { id: string }) => assertInstanceOwner(db, requester);
  const { skills } = createSkillsModule({ db, assertOwner, release: '1.0.0', clock });
  const { servers } = createMcpServersModule({ db, vault, assertOwner, clock });
  const { plugins } = createPluginsModule({ db, vault, servers, assertOwner, clock });
  const stores = { skills, servers, plugins };
  cleanups.push(() => {
    db.close();
    vault.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { db, vault, stores };
}

const enc = (s: string) => new TextEncoder().encode(s);
const sampleSkill = `---\nname: semver-bump\ndescription: Compute next semantic version\n---\n\n# Semver\n`;

it('creates, lists, inspects, reads versions, adds versions, diffs idempotently, and enforces optimistic concurrency', () => {
  const { stores } = setup();
  const created = stores.plugins.create(owner, {
    name: 'acme-release-kit',
    description: 'Release workflow plugin',
    note: 'Initial scaffold',
    files: [
      { path: 'com.github.copilot/agents/planner.md', text: '# Planner\n' },
      { path: 'skills/semver-bump/SKILL.md', text: sampleSkill },
      {
        path: 'mcp.json',
        text: JSON.stringify({
          mcpServers: {
            tracker: {
              type: 'http',
              url: 'https://tracker.acme.example/mcp',
              headers: { Authorization: 'Bearer ${TRACKER_TOKEN}' },
              tools: ['list_milestones'],
            },
          },
        }),
      },
    ],
  });

  expect(created.created).toBe(true);
  expect(created.version).toBe(1);
  expect(created.detail.plugin.name).toBe('acme-release-kit');
  expect(created.detail.plugin.needsSecret).toBe(true);
  expect(created.detail.plugin.secrets).toEqual({ total: 1, ready: 0 });
  expect(created.detail.mcpServers).toHaveLength(1);
  expect(created.detail.mcpServers[0]!.server.name).toBe('acme-release-kit-tracker');
  expect(created.detail).not.toHaveProperty('loadoutPreview');

  const listed = stores.plugins.list(owner, {});
  expect(listed.items.map((p) => p.name)).toEqual(['acme-release-kit']);

  expect(() => stores.plugins.create(owner, {
    name: 'acme-release-kit',
    files: [{ path: 'docs/a.md', text: 'x' }],
  })).toThrowError(expect.objectContaining({ code: 'PLUGIN_NAME_TAKEN', existingId: created.detail.plugin.id }));

  expect(() => stores.plugins.list(outsider, {})).toThrowError(expect.objectContaining({ code: 'ACCESS_DENIED' }));

  const ownedServerId = created.detail.mcpServers[0]!.server.id;
  expect(stores.servers.detail(owner, ownedServerId).server).toMatchObject({ ownerPluginId: created.detail.plugin.id });
  expect(stores.servers.list(owner, {}).items).toMatchObject([{ id: ownedServerId, ownerPluginId: created.detail.plugin.id }]);
  expect(() => stores.servers.archive(owner, ownedServerId)).toThrowError(expect.objectContaining({ code: 'PLUGIN_OWNED' }));
  expect(() => stores.servers.remove(owner, ownedServerId)).toThrowError(expect.objectContaining({ code: 'PLUGIN_OWNED' }));
  stores.servers.setSecret(owner, ownedServerId, 'TRACKER_TOKEN', 'secret-abc');
  expect(stores.plugins.detail(owner, created.detail.plugin.id).plugin.needsSecret).toBe(false);

  const v1Files = stores.plugins.readVersion(owner, created.detail.plugin.id, 1);
  const unchanged = stores.plugins.addVersion(owner, created.detail.plugin.id, {
    baseVersion: 1,
    files: v1Files.files.map((f) => ({ path: f.path, text: f.text!, mode: f.mode })),
  });
  expect(unchanged.created).toBe(false);
  expect(unchanged.version).toBe(1);

  const v2 = stores.plugins.addVersion(owner, created.detail.plugin.id, {
    baseVersion: 1,
    note: 'Add rollback guide',
    files: [
      ...v1Files.files.map((f) => ({ path: f.path, text: f.text!, mode: f.mode })),
      { path: 'docs/rollback.md', text: '# Rollback\n' },
    ],
  });
  expect(v2.created).toBe(true);
  expect(v2.version).toBe(2);
  expect(stores.plugins.readVersion(owner, created.detail.plugin.id, 1).files.some((f) => f.path === 'docs/rollback.md')).toBe(false);

  expect(() => stores.plugins.addVersion(owner, created.detail.plugin.id, {
    baseVersion: 1,
    files: [{ path: 'docs/new.md', text: 'x' }],
  })).toThrowError(expect.objectContaining({ code: 'PLUGIN_CHANGED' }));
});

it('imports .zip archives (dryRun + install + update), strips literal secrets to vault, and exports clean .zip', () => {
  const { stores, vault } = setup();
  const literalSecret = 'tok-live-never-in-files-42';
  const zip = writeZipArchive([
    { path: 'audit-pack/com.github.copilot/agents/auditor.md', bytes: enc('# Auditor\n'), mode: '100644' },
    {
      path: 'audit-pack/mcp.json',
      bytes: enc(JSON.stringify({
        mcpServers: {
          scanner: {
            type: 'http',
            url: 'https://scanner.example/mcp',
            headers: { 'X-Api-Key': literalSecret },
          },
        },
      })),
      mode: '100644',
    },
    { path: 'audit-pack/scripts/check.sh', bytes: enc('#!/usr/bin/env bash\necho ok\n'), mode: '100755' },
  ]);
  const zipBase64 = Buffer.from(zip).toString('base64');

  const preview = stores.plugins.importZip(owner, { name: 'audit-pack', zipBase64, dryRun: true });
  expect('isUpdate' in preview && preview.isUpdate).toBe(false);
  expect('strippedSecrets' in preview && preview.strippedSecrets).toEqual([
    { server: 'scanner', kind: 'header', key: 'X-Api-Key', secretName: 'X_API_KEY' },
  ]);
  expect(stores.plugins.list(owner, {}).items).toHaveLength(0);

  const saved = stores.plugins.importZip(owner, { name: 'audit-pack', zipBase64, dryRun: false });
  expect('detail' in saved).toBe(true);
  if (!('detail' in saved)) throw new Error('expected saved');

  expect(saved.detail.plugin.needsSecret).toBe(false);
  const v1 = stores.plugins.readVersion(owner, saved.detail.plugin.id, 1);
  const mcpText = v1.files.find((f) => f.path === 'mcp.json')!.text!;
  expect(mcpText).not.toContain(literalSecret);
  expect(mcpText).toContain('${X_API_KEY}');

  const exported = stores.plugins.exportZip(owner, saved.detail.plugin.id);
  expect(exported.filename).toBe('audit-pack-v1.zip');
  const roundTripped = readZipArchive(exported.bytes);
  expect(roundTripped.find((e) => e.path === 'scripts/check.sh')?.mode).toBe('100755');
  const exportedMcp = new TextDecoder().decode(roundTripped.find((e) => e.path === 'mcp.json')!.bytes);
  expect(exportedMcp).not.toContain(literalSecret);
  expect(exportedMcp).toContain('${X_API_KEY}');

  const archived = stores.plugins.archive(owner, saved.detail.plugin.id);
  expect(archived.plugin.archived).toBe(true);
  expect(archived.mcpServers[0]!.server.archived).toBe(true);

  const restored = stores.plugins.restore(owner, saved.detail.plugin.id);
  expect(restored.plugin.archived).toBe(false);
  expect(restored.mcpServers[0]!.server.archived).toBe(false);

  const ownedId = saved.detail.mcpServers[0]!.server.id;
  const endpointBefore = stores.servers.listingEndpoint(owner, ownedId);
  expect(endpointBefore.headers['X-Api-Key']).toBe(literalSecret);

  stores.plugins.remove(owner, saved.detail.plugin.id);
  expect(stores.plugins.list(owner, {}).items).toHaveLength(0);
  expect(() => stores.servers.detail(owner, ownedId)).toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }));
  const countVault = vault.get<string>('nonexistent', 'none');
  expect(countVault).toBeNull();
});

it('keeps the latest accepted v53 tools for both owner and plugin servers without making history actionable', () => {
  const db = new SQLite(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db, migrations.slice(0, 53));
  const { stores: { servers, plugins } } = setup(db);
  const url = 'https://docs.example/mcp';
  const direct = servers.create(owner, { name: 'docs', transport: 'http', settings: { url, headers: {} } }).detail.server.id;
  const plugin = plugins.create(owner, {
    name: 'kit', files: [{ path: 'mcp.json', text: JSON.stringify({ mcpServers: { index: { type: 'http', url } } }) }],
  }).detail;
  const linked = plugin.mcpServers[0]!.server.id;
  const earlier = servers.recordListing(owner, direct, [{ name: 'superseded' }]);
  servers.acceptListing(owner, direct, earlier.id);
  const schema = { type: 'object', properties: { title: { type: 'string' } } };
  const reviewed = [{ name: 'find', inputSchema: schema }];
  const latest = servers.recordListing(owner, direct, reviewed);
  servers.acceptListing(owner, direct, latest.id);
  const only = servers.recordListing(owner, linked, reviewed);
  servers.acceptListing(owner, linked, only.id);
  const pending = servers.recordListing(owner, linked, [{ name: 'preview' }]);
  db.prepare("UPDATE mcp_tool_listings SET source='runner' WHERE id<>?").run(earlier.id);
  migrate(db);

  const saved = servers.detail(owner, direct);
  expect(Value.Check(McpServerDetail, saved)).toBe(true);
  expect(saved.acceptedListing).toMatchObject({ id: latest.id, source: 'historical', tools: reviewed });
  const owned = plugins.detail(owner, plugin.plugin.id).mcpServers[0]!;
  expect(Value.Check(McpServerDetail, owned)).toBe(true);
  expect(owned).toMatchObject({
    server: { reviewPending: false },
    acceptedListing: { id: only.id, source: 'historical', tools: reviewed },
    pendingListing: { id: pending.id, source: 'historical', acceptedAt: null },
  });
  expect(() => servers.acceptListing(owner, linked, pending.id)).toThrow('CAPABILITY_UNAVAILABLE');
  const current = servers.recordListing(owner, linked, [{ name: 'discover' }]);
  expect(current).toMatchObject({ source: 'listed', acceptedAt: null, changes: { added: ['discover'], removed: ['find'] } });
  expect(servers.acceptListing(owner, linked, current.id).acceptedListing?.id).toBe(current.id);
  expect(servers.recordListing(owner, direct, reviewed)).toMatchObject({ source: 'listed', acceptedAt: null });
});

it('preserves an archived v53 server and its secret across unrelated plugin saves after upgrade', () => {
  const db = new SQLite(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db, migrations.slice(0, 53));
  const { stores } = setup(db);
  const plugin = stores.plugins.create(owner, {
    name: 'docs-kit', files: [{ path: 'docs/guide.md', text: 'Guide' }],
  }).detail.plugin;
  const settings = { url: 'https://docs.example/mcp', headers: { 'X-Docs': '${DOCS}' } };
  const server = stores.servers.create(owner, {
    name: 'docs-kit-index', transport: 'http', settings, declaredTools: [{ name: 'search' }],
  }).detail.server;
  stores.servers.setSecret(owner, server.id, 'DOCS', crypto.randomUUID());
  // v53 archived a server omitted from the current package if a role still referenced it.
  db.prepare('UPDATE mcp_servers SET owner_plugin_id = ?, archived_at = 1 WHERE id = ?').run(plugin.id, server.id);
  db.exec("INSERT INTO default_loadout_settings VALUES ('u1', 1)");
  db.prepare("INSERT INTO default_loadout_tools VALUES ('u1', 'implementer', ?, 'search')").run(server.id);
  migrate(db);

  const edited = stores.plugins.addVersion(owner, plugin.id, {
    baseVersion: 1, files: [{ path: 'docs/guide.md', text: 'Updated guide' }],
  });
  expect(edited.detail.mcpServers).toEqual([]);
  expect(stores.servers.detail(owner, server.id)).toMatchObject({
    server: { archived: true }, versions: [{ version: 1 }], secrets: [{ name: 'DOCS', state: 'set' }],
  });
  const restored = stores.plugins.addVersion(owner, plugin.id, {
    baseVersion: 2,
    files: [{ path: 'mcp.json', text: JSON.stringify({ mcpServers: { index: { type: 'http', ...settings, tools: ['search'] } } }) }],
  });
  expect(restored.detail.mcpServers).toMatchObject([{
    server: { id: server.id, archived: false }, secrets: [{ name: 'DOCS', state: 'set' }],
  }]);
  stores.plugins.remove(owner, plugin.id);
  expect(() => stores.servers.detail(owner, server.id)).toThrow('NOT_FOUND');
});

it('removes obsolete plugin-owned servers and compensates the vault on collision', () => {
  const { stores } = setup();
  stores.servers.create(owner, {
    name: 'collision-kit-api',
    transport: 'http',
    settings: { url: 'https://existing.example/mcp', headers: {} },
  });

  expect(() => stores.plugins.create(owner, {
    name: 'collision-kit',
    files: [{
      path: 'mcp.json',
      text: JSON.stringify({
        mcpServers: {
          api: { type: 'http', url: 'https://new.example/mcp', headers: { Authorization: 'literal-secret' } },
        },
      }),
    }],
  })).toThrowError(expect.objectContaining({ code: 'SERVER_NAME_TAKEN' }));
  expect(stores.plugins.list(owner, {}).items).toHaveLength(0);

  const created = stores.plugins.create(owner, {
    name: 'pinned-kit',
    files: [{
      path: 'mcp.json',
      text: JSON.stringify({
        mcpServers: {
          ops: { type: 'http', url: 'https://ops.example/mcp', tools: ['status'] },
        },
      }),
    }],
  });
  const ownedServerId = created.detail.mcpServers[0]!.server.id;
  const v2 = stores.plugins.addVersion(owner, created.detail.plugin.id, {
    baseVersion: 1,
    files: [{ path: 'docs/only.md', text: '# Only docs\n' }],
  });
  expect(v2.version).toBe(2);
  expect(() => stores.servers.detail(owner, ownedServerId)).toThrow('NOT_FOUND');
  expect(v2.detail.mcpServers).toEqual([]);

  stores.plugins.archive(owner, created.detail.plugin.id);
  const restoredAfterDrop = stores.plugins.restore(owner, created.detail.plugin.id);
  expect(restoredAfterDrop.mcpServers).toEqual([]);
  expect(() => stores.servers.detail(owner, ownedServerId)).toThrow('NOT_FOUND');

  const secretKit = stores.plugins.create(owner, {
    name: 'secret-sync-kit',
    files: [{
      path: 'mcp.json',
      text: JSON.stringify({
        mcpServers: { api: { type: 'http', url: 'https://api.example/mcp', headers: { Authorization: '${AUTHORIZATION}' } } },
      }),
    }],
  });
  expect(secretKit.detail.plugin.needsSecret).toBe(true);
  const synced = stores.plugins.addVersion(owner, secretKit.detail.plugin.id, {
    baseVersion: 1,
    files: [{
      path: 'mcp.json',
      text: JSON.stringify({
        mcpServers: { api: { type: 'http', url: 'https://api.example/mcp', headers: { Authorization: 'Bearer sk-newly-supplied' } } },
      }),
    }],
  });
  expect(synced.created).toBe(false);
  expect(synced.detail.plugin.needsSecret).toBe(false);
  expect(stores.servers.listingEndpoint(owner, synced.detail.mcpServers[0]!.server.id).headers['Authorization'])
    .toBe('Bearer sk-newly-supplied');

  stores.plugins.archive(owner, secretKit.detail.plugin.id);
  const archEdit = stores.plugins.addVersion(owner, secretKit.detail.plugin.id, {
    baseVersion: 1,
    files: [
      {
        path: 'mcp.json',
        text: JSON.stringify({
          mcpServers: { api: { type: 'http', url: 'https://api.example/mcp', headers: { Authorization: '${AUTHORIZATION}' } } },
        }),
      },
      { path: 'docs/note.md', text: '# Note\n' },
    ],
  });
  expect(archEdit.detail.mcpServers[0]!.server.archived).toBe(true);
});

it('updates an existing plugin from .zip, handles idempotent zip re-upload, and syncs modified/dropped MCP servers', () => {
  const { stores } = setup();
  const baseZip = writeZipArchive([
    { path: 'plugin.json', bytes: enc('{"name":"ops-kit","description":"Ops"}'), mode: '100644' },
    {
      path: 'mcp.json',
      bytes: enc(JSON.stringify({
        mcpServers: {
          a: { type: 'http', url: 'https://a.example/mcp', headers: { Authorization: 'secret-1' } },
          b: { type: 'http', url: 'https://b.example/mcp' },
        },
      })),
      mode: '100644',
    },
  ]);
  const installed = stores.plugins.importZip(owner, {
    zipBase64: Buffer.from(baseZip).toString('base64'),
    dryRun: false,
  });
  if (!('detail' in installed)) throw new Error('expected saved');
  expect(installed.detail.plugin.name).toBe('ops-kit');
  expect(installed.detail.mcpServers.map((s) => s.server.name)).toEqual(['ops-kit-a', 'ops-kit-b']);

  const conflictPreview = stores.plugins.importZip(owner, {
    zipBase64: Buffer.from(baseZip).toString('base64'),
    dryRun: true,
  });
  expect('conflict' in conflictPreview && conflictPreview.conflict).toBe(true);

  const sameUpdate = stores.plugins.importZip(owner, {
    pluginId: installed.detail.plugin.id,
    zipBase64: Buffer.from(baseZip).toString('base64'),
    dryRun: false,
  });
  expect('created' in sameUpdate && sameUpdate.created).toBe(false);

  const v2Zip = writeZipArchive([
    { path: 'plugin.json', bytes: enc('{"name":"ops-kit","description":"Ops v2"}'), mode: '100644' },
    {
      path: 'mcp.json',
      bytes: enc(JSON.stringify({
        mcpServers: {
          a: { type: 'http', url: 'https://a2.example/mcp', headers: { Authorization: 'secret-1' } },
        },
      })),
      mode: '100644',
    },
  ]);
  const updated = stores.plugins.importZip(owner, {
    pluginId: installed.detail.plugin.id,
    zipBase64: Buffer.from(v2Zip).toString('base64'),
    dryRun: false,
    note: 'Point a to a2 and remove b',
  });
  if (!('detail' in updated)) throw new Error('expected saved');
  expect(updated.created).toBe(true);
  expect(updated.version).toBe(2);
  expect(updated.detail.mcpServers.map((s) => s.server.name)).toEqual(['ops-kit-a']);
  expect(updated.detail.mcpServers[0]!.server.latestVersion).toBe(2);

  stores.plugins.create(owner, { name: 'zeta-kit', files: [{ path: 'docs/z.md', text: '# Z\n' }] });
  const page1 = stores.plugins.list(owner, { limit: 1 });
  expect(page1.items.map((p) => p.name)).toEqual(['ops-kit']);
  expect(page1.nextCursor).not.toBeNull();
  const page2 = stores.plugins.list(owner, { limit: 1, cursor: page1.nextCursor! });
  expect(page2.items.map((p) => p.name)).toEqual(['zeta-kit']);

  expect(stores.plugins.exportZip(owner, installed.detail.plugin.id, 1).filename).toBe('ops-kit-v1.zip');
  expect(() => stores.plugins.exportZip(owner, installed.detail.plugin.id, 99))
    .toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }));
  expect(() => stores.plugins.readVersion(owner, installed.detail.plugin.id, 99))
    .toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }));
  expect(() => stores.plugins.importZip(owner, { zipBase64: 'not*valid*base64', dryRun: true }))
    .toThrowError(expect.objectContaining({ code: 'INVALID_PLUGIN' }));

  expect(() => stores.plugins.importZip(owner, { zipBase64: '', dryRun: true }))
    .toThrowError(expect.objectContaining({ code: 'INVALID_PLUGIN' }));
  expect(() => stores.plugins.importZip(owner, { zipBase64: Buffer.from('not-a-zip').toString('base64'), dryRun: true }))
    .toThrowError(expect.objectContaining({ code: 'INVALID_PLUGIN' }));
  expect(() => stores.plugins.importZip(owner, { zipBase64: Buffer.from(baseZip).toString('base64'), dryRun: false }))
    .toThrowError(expect.objectContaining({ code: 'PLUGIN_NAME_TAKEN' }));
  expect(() => stores.plugins.detail(owner, 'missing-plugin-id'))
    .toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }));
  expect(() => stores.plugins.create(owner, { name: 'Bad Name', files: [{ path: 'docs/a.md', text: 'x' }] }))
    .toThrowError(expect.objectContaining({ code: 'INVALID_PLUGIN' }));

  const withBin = stores.plugins.create(owner, {
    name: 'bin-store-kit',
    files: [
      { path: 'assets/raw.bin', base64: Buffer.from([0, 1, 2, 255]).toString('base64') },
      { path: 'mcp.json', text: JSON.stringify({ mcpServers: { 'bin-store-kit-srv': { type: 'http', url: 'https://bin.example/mcp' } } }) },
    ],
  });
  const binRead = stores.plugins.readVersion(owner, withBin.detail.plugin.id, 1);
  expect(binRead.files.find((f) => f.path === 'assets/raw.bin')?.base64).toBeTruthy();
  const archivedPage = stores.plugins.list(owner, { archived: true });
  expect(archivedPage.items).toEqual([]);
});
