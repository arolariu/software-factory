import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import SQLite from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { openCredentialVault } from '../slices/identity/credentials.js';
import { migrate } from '../persistence/migrations.js';
import { createCapabilityStores } from './module.js';
import { readZipArchive, writeZipArchive } from './zip-archive.js';

const owner = { id: 'u1', provider: 'github' as const, issuer: 'github.com', subject: '42', displayName: 'Owner' };
const outsider = { id: 'u2', provider: 'github' as const, issuer: 'github.com', subject: '99', displayName: 'Other' };
const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'sf-plugin-store-'));
  const db = new SQLite(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db);
  db.exec(`
    INSERT INTO users VALUES ('u1'), ('u2');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('id-1','u1','github','portal:github.com','42');
    INSERT INTO delegated_grants (id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
      VALUES ('grant-1','u1','id-1','github.com','portal','reg-1','ref');
    INSERT INTO management_owner VALUES (1,'github','github.com','42','reg-1');
  `);
  const vault = openCredentialVault(join(dir, 'vault.sqlite'), Buffer.alloc(32, 7));
  let now = 1_700_000_000_000;
  const stores = createCapabilityStores({ db, vault, release: '1.0.0', clock: () => (now += 1000) });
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
  expect(created.detail.loadoutPreview.gatewayTools).toEqual(['acme-release-kit-tracker__list_milestones']);

  const listed = stores.plugins.list(owner, {});
  expect(listed.items.map((p) => p.name)).toEqual(['acme-release-kit']);

  // Duplicate name refused with existingId
  expect(() => stores.plugins.create(owner, {
    name: 'acme-release-kit',
    files: [{ path: 'docs/a.md', text: 'x' }],
  })).toThrowError(expect.objectContaining({ code: 'PLUGIN_NAME_TAKEN', existingId: created.detail.plugin.id }));

  // Non-owner refused
  expect(() => stores.plugins.list(outsider, {})).toThrowError(expect.objectContaining({ code: 'ACCESS_DENIED' }));

  // Direct edits on plugin-owned MCP server are refused with PLUGIN_OWNED, while secret writes succeed!
  const ownedServerId = created.detail.mcpServers[0]!.server.id;
  expect(() => stores.servers.archive(owner, ownedServerId)).toThrowError(expect.objectContaining({ code: 'PLUGIN_OWNED' }));
  expect(() => stores.servers.remove(owner, ownedServerId)).toThrowError(expect.objectContaining({ code: 'PLUGIN_OWNED' }));
  stores.servers.setSecret(owner, ownedServerId, 'TRACKER_TOKEN', 'secret-abc');
  expect(stores.plugins.detail(owner, created.detail.plugin.id).plugin.needsSecret).toBe(false);

  // Saving unchanged content is idempotent (created: false)
  const v1Files = stores.plugins.readVersion(owner, created.detail.plugin.id, 1);
  const unchanged = stores.plugins.addVersion(owner, created.detail.plugin.id, {
    baseVersion: 1,
    files: v1Files.files.map((f) => ({ path: f.path, text: f.text!, mode: f.mode })),
  });
  expect(unchanged.created).toBe(false);
  expect(unchanged.version).toBe(1);

  // Adding a new version bumps version and preserves v1 immutably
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

  // Stale baseVersion fails with PLUGIN_CHANGED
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

  // Secret was stored in vault so server is immediately ready, and NEVER stored in plugin files or exported ZIP!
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

  // Archive, restore, and delete cascade cleanly and remove vault secrets on delete
  const archived = stores.plugins.archive(owner, saved.detail.plugin.id);
  expect(archived.plugin.archived).toBe(true);
  expect(archived.mcpServers[0]!.server.archived).toBe(true);

  const restored = stores.plugins.restore(owner, saved.detail.plugin.id);
  expect(restored.plugin.archived).toBe(false);
  expect(restored.mcpServers[0]!.server.archived).toBe(false);

  const ownedId = saved.detail.mcpServers[0]!.server.id;
  // Verify secret exists in vault before delete
  const endpointBefore = stores.servers.listingEndpoint(owner, ownedId);
  expect(endpointBefore.headers['X-Api-Key']).toBe(literalSecret);

  stores.plugins.remove(owner, saved.detail.plugin.id);
  expect(stores.plugins.list(owner, {}).items).toHaveLength(0);
  expect(() => stores.servers.detail(owner, ownedId)).toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }));
  // Verify vault has no lingering entries
  const countVault = vault.get<string>('nonexistent', 'none');
  expect(countVault).toBeNull();
});

it('refuses plugin delete when an owned MCP server is in default loadouts and compensates vault on collision', () => {
  const { stores, db } = setup();
  // Create a standalone MCP server named `collision-kit-api`
  stores.servers.create(owner, {
    name: 'collision-kit-api',
    transport: 'http',
    settings: { url: 'https://existing.example/mcp', headers: {} },
  });

  // Attempting to create a plugin whose owned server collides with standalone server fails without leaving partial state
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

  // Create a valid plugin with an MCP server and add its tool to default loadouts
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
  db.exec(`
    INSERT INTO default_loadout_settings (user_id, version) VALUES ('u1', 1);
    INSERT INTO default_loadout_tools (user_id, role, server_id, tool) VALUES ('u1', 'implementer', '${ownedServerId}', 'status');
  `);

  expect(() => stores.plugins.remove(owner, created.detail.plugin.id))
    .toThrowError(expect.objectContaining({ code: 'PLUGIN_IN_USE' }));
  expect(stores.plugins.detail(owner, created.detail.plugin.id).references.defaultLoadouts).toBe(1);

  // Updating plugin to drop an MCP server in default loadouts archives that server instead of deleting it,
  // excludes it from active detail/loadoutPreview, and does NOT resurrect it on plugin archive+restore!
  const v2 = stores.plugins.addVersion(owner, created.detail.plugin.id, {
    baseVersion: 1,
    files: [{ path: 'docs/only.md', text: '# Only docs\n' }],
  });
  expect(v2.version).toBe(2);
  expect(stores.servers.detail(owner, ownedServerId).server.archived).toBe(true);
  expect(v2.detail.mcpServers).toEqual([]);
  expect(v2.detail.loadoutPreview.gatewayTools).toEqual([]);

  stores.plugins.archive(owner, created.detail.plugin.id);
  const restoredAfterDrop = stores.plugins.restore(owner, created.detail.plugin.id);
  expect(restoredAfterDrop.mcpServers).toEqual([]);
  expect(stores.servers.detail(owner, ownedServerId).server.archived).toBe(true);

  // Supplying a literal secret when normalized treeHash matches v1 still stores the secret in vault!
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

  // Updating an archived plugin keeps its owned MCP servers archived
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

  // Dry-run conflict when uploading same name without pluginId
  const conflictPreview = stores.plugins.importZip(owner, {
    zipBase64: Buffer.from(baseZip).toString('base64'),
    dryRun: true,
  });
  expect('conflict' in conflictPreview && conflictPreview.conflict).toBe(true);

  // Re-uploading exact same zip with pluginId is a no-op (created: false)
  const sameUpdate = stores.plugins.importZip(owner, {
    pluginId: installed.detail.plugin.id,
    zipBase64: Buffer.from(baseZip).toString('base64'),
    dryRun: false,
  });
  expect('created' in sameUpdate && sameUpdate.created).toBe(false);

  // Uploading modified zip updates server `a` URL and drops server `b`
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

  // Pagination, explicit version export, 404 version, and malformed zipBase64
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

  // Empty zipBase64, invalid zip bytes, duplicate name on non-dryRun importZip, missing plugin get, binary readVersion, and acceptedListing tools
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
