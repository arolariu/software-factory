import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type SQLite from 'better-sqlite3';
import Fastify, { type FastifyInstance, type InjectOptions } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSessionGuards } from '../../core/http/guards.js';
import { openMigratedFileTestDb } from '../../core/persistence/test-db.test-helper.js';
import { readZipArchive, writeZipArchive } from '../../core/security/zip-archive.js';
import { openCredentialVault, type CredentialVault } from '../identity/credentials.js';
import { createMcpServerStore } from '../mcp-servers/store.js';
import { assertInstanceOwner } from '../settings/module.js';
import { MAX_PLUGIN_BODY_BYTES, MAX_PLUGIN_ZIP_BODY_BYTES } from './constants.js';
import { createPluginsModule } from './module.js';
import { registerPluginRoutes } from './routes.js';
import type { PluginMcpServerPort } from './store.js';

const ORIGIN = 'http://localhost:3000';
const PLUGINS_URL = '/api/settings/plugins';

describe('registerPluginRoutes', () => {
  let directory: string;
  let db: SQLite.Database;
  let vault: CredentialVault;
  let app: FastifyInstance;
  let received: string[];

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'factory-plugin-routes-'));
    db = openMigratedFileTestDb(join(directory, 'factory.sqlite'));
    db.exec(`INSERT INTO users VALUES ('owner'), ('guest');
      INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('owner-id','owner','github','portal:github.com','42');
      INSERT INTO delegated_grants (id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
        VALUES ('owner-grant','owner','owner-id','github.com','portal','app','ref');
      INSERT INTO management_owner VALUES (1,'github','github.com','42','app');`);
    vault = openCredentialVault(join(directory, 'credentials.sqlite'), randomBytes(32));
    received = [];

    const assertOwner = (requester: { id: string }) => assertInstanceOwner(db, requester);
    const servers = createMcpServerStore(db, vault, { assertOwner });
    const { plugins } = createPluginsModule({ db, vault, servers, assertOwner });
    const guards = createSessionGuards({
      origin: ORIGIN,
      resolveRequester: (sid) => (sid === 'sess-owner' ? { id: 'owner' } : sid === 'sess-guest' ? { id: 'guest' } : null),
      verifyCsrf: (_sid, token) => token === 'csrf-ok',
    });

    app = Fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } } });
    registerPluginRoutes(app, { plugins, guards });
  });

  afterEach(async () => {
    await app.close();
    vault.close();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });

  async function inject(options: InjectOptions) {
    const response = await app.inject(options);
    expect(response.headers['cache-control']).toBe('no-store');
    received.push(response.body);
    return response;
  }

  const headersFor = (sid = 'sess-owner', csrf = true) => ({
    cookie: `factory_session=${sid}`,
    ...(csrf && { origin: ORIGIN, 'x-csrf-token': 'csrf-ok' }),
  });

  it('enforces session auth, owner authorization, CSRF checks, and 36 MiB / 16 MiB body limits', async () => {
    expect(MAX_PLUGIN_BODY_BYTES).toBe(36 * 1024 * 1024);
    expect(MAX_PLUGIN_ZIP_BODY_BYTES).toBe(16 * 1024 * 1024);

    expect((await inject({ method: 'GET', url: PLUGINS_URL })).statusCode).toBe(401);
    expect((await inject({ method: 'GET', url: PLUGINS_URL, headers: headersFor('sess-guest', false) })).statusCode).toBe(403);
    expect(
      (
        await inject({
          method: 'POST',
          url: PLUGINS_URL,
          payload: { name: 'demo', files: [{ path: 'docs/a.md', text: 'hi' }] },
          headers: headersFor('sess-owner', false),
        })
      ).statusCode,
    ).toBe(403);

    // > 16 MiB on import-zip is rejected at the Fastify bodyLimit gate
    const overZipPayload = JSON.stringify({
      name: 'huge-zip',
      zipBase64: 'A'.repeat(MAX_PLUGIN_ZIP_BODY_BYTES + 1024),
      dryRun: true,
    });
    const overZip = await inject({
      method: 'POST',
      url: `${PLUGINS_URL}/import-zip`,
      payload: overZipPayload,
      headers: { ...headersFor('sess-guest', true), 'content-type': 'application/json' },
    });
    expect([overZip.statusCode, overZip.json().code]).toEqual([400, 'INVALID_REQUEST']);
  });

  it('serves full plugin lifecycle routes (CRUD, .zip import/export, archive/restore, secret stripping)', async () => {
    const created = await inject({
      method: 'POST',
      url: PLUGINS_URL,
      payload: {
        name: 'release-kit',
        description: 'Release workflow plugin',
        files: [
          { path: 'com.github.copilot/agents/planner.md', text: '# Planner\n' },
          { path: 'skills/semver/SKILL.md', text: '---\nname: semver\ndescription: Bump semver\n---\nBody\n' },
          {
            path: 'mcp.json',
            text: JSON.stringify({
              mcpServers: {
                tracker: { type: 'http', url: 'https://tracker.example/mcp', headers: { Authorization: 'Bearer raw-tok-999' } },
              },
            }),
          },
        ],
      },
      headers: headersFor(),
    });
    expect(created.statusCode).toBe(201);
    const pluginId = created.json().detail.plugin.id as string;
    expect(created.json().detail.mcpServers[0].server.ownerPluginId).toBe(pluginId);
    expect(created.json().strippedSecrets).toHaveLength(1);

    expect((await inject({ method: 'GET', url: `${PLUGINS_URL}/${pluginId}`, headers: headersFor('sess-owner', false) })).statusCode)
      .toBe(200);
    const v1 = await inject({
      method: 'GET',
      url: `${PLUGINS_URL}/${pluginId}/versions/1`,
      headers: headersFor('sess-owner', false),
    });
    expect(v1.statusCode).toBe(200);

    const sameVer = await inject({
      method: 'POST',
      url: `${PLUGINS_URL}/${pluginId}/versions`,
      payload: {
        baseVersion: 1,
        files: v1.json().files.map((f: { path: string; text: string; mode: string }) => ({
          path: f.path,
          text: f.text,
          mode: f.mode,
        })),
      },
      headers: headersFor(),
    });
    expect([sameVer.statusCode, sameVer.json().created]).toEqual([200, false]);

    const v2 = await inject({
      method: 'POST',
      url: `${PLUGINS_URL}/${pluginId}/versions`,
      payload: {
        baseVersion: 1,
        note: 'Add guide',
        files: [
          ...v1.json().files.map((f: { path: string; text: string; mode: string }) => ({
            path: f.path,
            text: f.text,
            mode: f.mode,
          })),
          { path: 'docs/guide.md', text: '# Guide\n' },
        ],
      },
      headers: headersFor(),
    });
    expect([v2.statusCode, v2.json().version]).toEqual([201, 2]);

    const exported = await inject({
      method: 'GET',
      url: `${PLUGINS_URL}/${pluginId}/export?version=1`,
      headers: headersFor('sess-owner', false),
    });
    expect(exported.statusCode).toBe(200);
    expect(exported.headers['content-type']).toBe('application/zip');
    expect(exported.headers['content-disposition']).toContain('release-kit-v1.zip');
    expect(readZipArchive(Uint8Array.from(exported.rawPayload)).length).toBe(3);
    expect(exported.rawPayload.toString('utf8')).not.toContain('raw-tok-999');

    const exportedLatest = await inject({
      method: 'GET',
      url: `${PLUGINS_URL}/${pluginId}/export`,
      headers: headersFor('sess-owner', false),
    });
    expect(exportedLatest.headers['content-disposition']).toContain('release-kit-v2.zip');

    const zipBytes = writeZipArchive([
      { path: 'zip-pack/docs/guide.md', bytes: new TextEncoder().encode('# Guide\n'), mode: '100644' },
    ]);
    const zipBase64 = Buffer.from(zipBytes).toString('base64');
    const preview = await inject({
      method: 'POST',
      url: `${PLUGINS_URL}/import-zip`,
      payload: { name: 'zip-pack', zipBase64, dryRun: true },
      headers: headersFor(),
    });
    expect([preview.statusCode, preview.json().isUpdate]).toEqual([200, false]);

    const imported = await inject({
      method: 'POST',
      url: `${PLUGINS_URL}/import-zip`,
      payload: { name: 'zip-pack', zipBase64, dryRun: false },
      headers: headersFor(),
    });
    expect(imported.statusCode).toBe(201);
    const zipPackId = imported.json().detail.plugin.id as string;

    const noopImport = await inject({
      method: 'POST',
      url: `${PLUGINS_URL}/import-zip`,
      payload: { pluginId: zipPackId, zipBase64, dryRun: false },
      headers: headersFor(),
    });
    expect([noopImport.statusCode, noopImport.json().created]).toEqual([200, false]);

    const page1 = await inject({ method: 'GET', url: `${PLUGINS_URL}?limit=1`, headers: headersFor('sess-owner', false) });
    expect(page1.json().items).toHaveLength(1);
    const page2 = await inject({
      method: 'GET',
      url: `${PLUGINS_URL}?archived=false&limit=1&cursor=${page1.json().nextCursor}`,
      headers: headersFor('sess-owner', false),
    });
    expect(page2.json().items).toHaveLength(1);

    expect((await inject({ method: 'POST', url: `${PLUGINS_URL}/${pluginId}/archive`, headers: headersFor() })).json().plugin.archived)
      .toBe(true);
    expect((await inject({ method: 'POST', url: `${PLUGINS_URL}/${pluginId}/restore`, headers: headersFor() })).json().plugin.archived)
      .toBe(false);
    expect((await inject({ method: 'DELETE', url: `${PLUGINS_URL}/${pluginId}`, headers: headersFor() })).statusCode).toBe(204);
    expect(received.filter((body) => body.includes('raw-tok-999'))).toEqual([]);
  });

  it('compensates vault writes when a plugin transaction fails mid-flight (Review Focus #4)', () => {
    const putRefs: string[] = [];
    const deletedRefs: string[] = [];
    const spyVault = {
      put: vi.fn((key: string, value: unknown) => {
        const ref = vault.put(key, value);
        putRefs.push(ref);
        return ref;
      }),
      delete: vi.fn((ref: string) => {
        deletedRefs.push(ref);
        vault.delete(ref);
      }),
    };
    const failingServers: PluginMcpServerPort = {
      syncOwnedServersInTx(_pluginId, _pluginName, _imported, _actor, _at, put) {
        put('mcp:srv-1:API_KEY', 'secret-val-1');
        put('mcp:srv-1:ORG_KEY', 'secret-val-2');
        throw new Error('simulated SQLite constraint failure after vault writes');
      },
      setOwnedServersArchivedInTx() {},
      listOwnedServerDetails: () => [],
      collectOwnedServerVaultRefs: () => [],
    };

    const { plugins } = createPluginsModule({
      db,
      vault: spyVault,
      servers: failingServers,
      assertOwner: (requester) => assertInstanceOwner(db, requester),
    });

    expect(() =>
      plugins.create(
        { id: 'owner' },
        {
          name: 'rollback-kit',
          files: [
            {
              path: 'mcp.json',
              text: JSON.stringify({
                mcpServers: {
                  api: { type: 'http', url: 'https://api.example/mcp', headers: { Authorization: 'Bearer literal-secret' } },
                },
              }),
            },
          ],
        },
      ),
    ).toThrow('simulated SQLite constraint failure');

    expect(putRefs).toHaveLength(2);
    expect(deletedRefs).toEqual(putRefs);
    expect(vault.get(putRefs[0]!, 'mcp:srv-1:API_KEY')).toBeNull();
    expect(vault.get(putRefs[1]!, 'mcp:srv-1:ORG_KEY')).toBeNull();
    expect(db.prepare("SELECT count(*) FROM plugins WHERE name = 'rollback-kit'").pluck().get()).toBe(0);
  });
});
