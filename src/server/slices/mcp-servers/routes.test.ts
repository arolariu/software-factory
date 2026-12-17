import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type SQLite from 'better-sqlite3';
import Fastify, { type FastifyInstance, type InjectOptions } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SMALL_JSON_BODY_LIMIT } from '../../core/http/constants.js';
import { createSessionGuards } from '../../core/http/guards.js';
import { migrate } from '../../core/persistence/migrations.js';
import { openDatabase } from '../../core/persistence/open.js';
import { ListingFailure, type HttpTransport, type ListingReason } from '../../core/security/network-guard.js';
import { openCredentialVault, type CredentialVault } from '../identity/credentials.js';
import { createLoadoutsModule } from '../loadouts/module.js';
import { registerLoadoutRoutes } from '../loadouts/routes.js';
import { createPluginsModule } from '../plugins/module.js';
import { assertInstanceOwner } from '../settings/module.js';
import { createSkillsModule } from '../skills/module.js';
import { MAX_MCP_IMPORT_BODY_BYTES, SUPPORTED_MCP_PROTOCOL_VERSIONS } from './constants.js';
import { createMcpServersModule } from './module.js';
import { registerMcpServerRoutes } from './routes.js';

const ORIGIN = 'http://localhost:3000';
const SERVERS_URL = '/api/settings/mcp-servers';
const LOADOUTS_URL = '/api/copilot/default-loadouts';
const local = { transport: 'local' as const, settings: { command: 'npx', args: ['-y', '@acme/docs-mcp'], env: {} } };
const remote = (url: string, headers: Record<string, string> = {}) => ({ transport: 'http' as const, settings: { url, headers } });

function scripted() {
  const server = { tools: [] as unknown[], headers: [] as Record<string, string>[] };
  const transport: HttpTransport = async ({ headers, body }) => {
    server.headers.push(headers);
    const { id, method } = JSON.parse(body) as { id?: number; method: string };
    if (id === undefined) return { status: 202, headers: {}, body: '' };
    const result =
      method === 'initialize'
        ? { protocolVersion: SUPPORTED_MCP_PROTOCOL_VERSIONS[0], capabilities: {} }
        : { tools: server.tools };
    return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id, result }) };
  };
  return { server, transport };
}

describe('registerMcpServerRoutes', () => {
  let directory: string;
  let db: SQLite.Database;
  let vault: CredentialVault;
  let app: FastifyInstance;
  let transport: HttpTransport;
  let received: string[];

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'factory-mcp-routes-'));
    db = openDatabase(join(directory, 'factory.sqlite'));
    migrate(db);
    db.exec(`INSERT INTO users VALUES ('owner'), ('guest');
      INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('owner-id','owner','github','portal:github.com','42');
      INSERT INTO delegated_grants (id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
        VALUES ('owner-grant','owner','owner-id','github.com','portal','app','ref');
      INSERT INTO management_owner VALUES (1,'github','github.com','42','app');`);
    vault = openCredentialVault(join(directory, 'credentials.sqlite'), randomBytes(32));
    transport = async () => {
      throw new Error('No MCP server is scripted.');
    };
    received = [];

    const assertOwner = (requester: { id: string }) => assertInstanceOwner(db, requester);
    const { skills } = createSkillsModule({ db, assertOwner, release: 'rev-1' });
    const { servers, listTools } = createMcpServersModule({
      db,
      vault,
      assertOwner,
      release: 'rev-1',
      transport: (req) => transport(req),
    });
    const { plugins } = createPluginsModule({ db, vault, servers, assertOwner });
    const { loadouts } = createLoadoutsModule({ db, skills, plugins, servers });

    const guards = createSessionGuards({
      origin: ORIGIN,
      resolveRequester: (sid) => (sid === 'sess-owner' ? { id: 'owner' } : sid === 'sess-guest' ? { id: 'guest' } : null),
      verifyCsrf: (_sid, token) => token === 'csrf-ok',
    });

    app = Fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } } });
    registerMcpServerRoutes(app, { servers, listTools, guards });
    registerLoadoutRoutes(app, { loadouts, guards });
    void plugins;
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

  const get = (url: string, sid?: string) =>
    inject({ method: 'GET', url, ...(sid !== undefined && { headers: headersFor(sid, false) }) });

  const send = (
    method: 'POST' | 'PUT' | 'DELETE',
    url: string,
    payload?: object,
    { csrf = true, sid = 'sess-owner' }: { csrf?: boolean; sid?: string } = {},
  ) => inject({ method, url, ...(payload && { payload }), headers: headersFor(sid, csrf) });

  const names = (page: { items: { name: string }[] }) => page.items.map((item) => item.name);
  const factoryOf = (page: { items: { id: string; name: string }[] }) =>
    page.items.find((entry) => entry.name === 'software-factory')!.id;

  it('enforces session auth, owner authorization, CSRF verification, and 1.5 MiB / 256 KiB body limits across all routes', async () => {
    expect(MAX_MCP_IMPORT_BODY_BYTES).toBe(1.5 * 1024 * 1024);
    const listed = await get(SERVERS_URL, 'sess-owner');
    expect(listed.statusCode).toBe(200);
    expect(names(listed.json())).toEqual(['software-factory']);
    const factory = factoryOf(listed.json());

    const routes: ['GET' | 'POST' | 'PUT' | 'DELETE', string, object?][] = [
      ['GET', SERVERS_URL],
      ['GET', `${SERVERS_URL}/${factory}`],
      ['POST', SERVERS_URL, { name: 'docs', ...local }],
      ['POST', `${SERVERS_URL}/${factory}/versions`, { baseVersion: 1, ...local }],
      ['POST', `${SERVERS_URL}/import`, { json: '{}', dryRun: true }],
      ['PUT', `${SERVERS_URL}/${factory}/secrets/TOKEN`, { value: 'x' }],
      ['DELETE', `${SERVERS_URL}/${factory}/secrets/TOKEN`],
      ['POST', `${SERVERS_URL}/${factory}/secrets/TOKEN/confirm`, {}],
      ['POST', `${SERVERS_URL}/${factory}/tool-listing`, {}],
      ['POST', `${SERVERS_URL}/${factory}/tool-listings/listing-1/accept`, {}],
      ['POST', `${SERVERS_URL}/${factory}/archive`, {}],
      ['POST', `${SERVERS_URL}/${factory}/restore`, {}],
      ['DELETE', `${SERVERS_URL}/${factory}`],
    ];

    for (const [method, url, payload] of routes) {
      const anonymous = await inject({ method, url, ...(payload && { payload }) });
      expect([anonymous.statusCode, anonymous.json().code], `${method} ${url}`).toEqual([401, 'AUTH_REQUIRED']);
      expect(anonymous.headers['content-type']).toContain('application/problem+json');

      const guest = await inject({ method, url, ...(payload && { payload }), headers: headersFor('sess-guest', method !== 'GET') });
      expect([guest.statusCode, guest.json().code], `${method} ${url}`).toEqual([403, 'ACCESS_DENIED']);

      if (method === 'GET') continue;
      const forged = await inject({ method, url, ...(payload && { payload }), headers: headersFor('sess-owner', false) });
      expect([forged.statusCode, forged.json().code], `${method} ${url}`).toEqual([403, 'CSRF_INVALID']);
    }

    const bodyRoutes: ['POST' | 'PUT' | 'DELETE', string, object, number][] = [
      ['POST', `${SERVERS_URL}/import`, { json: '{}', dryRun: true }, MAX_MCP_IMPORT_BODY_BYTES],
      ['POST', SERVERS_URL, { name: 'docs', ...local }, SMALL_JSON_BODY_LIMIT],
      ['POST', `${SERVERS_URL}/${factory}/versions`, { baseVersion: 1, ...local }, SMALL_JSON_BODY_LIMIT],
      ['PUT', `${SERVERS_URL}/${factory}/secrets/TOKEN`, { value: 'x' }, SMALL_JSON_BODY_LIMIT],
      ['DELETE', `${SERVERS_URL}/${factory}/secrets/TOKEN`, {}, SMALL_JSON_BODY_LIMIT],
      ['POST', `${SERVERS_URL}/${factory}/secrets/TOKEN/confirm`, {}, SMALL_JSON_BODY_LIMIT],
      ['POST', `${SERVERS_URL}/${factory}/tool-listing`, {}, SMALL_JSON_BODY_LIMIT],
      ['POST', `${SERVERS_URL}/${factory}/tool-listings/listing-1/accept`, {}, SMALL_JSON_BODY_LIMIT],
      ['POST', `${SERVERS_URL}/${factory}/archive`, {}, SMALL_JSON_BODY_LIMIT],
      ['POST', `${SERVERS_URL}/${factory}/restore`, {}, SMALL_JSON_BODY_LIMIT],
      ['DELETE', `${SERVERS_URL}/${factory}`, {}, SMALL_JSON_BODY_LIMIT],
    ];

    for (const [method, url, payload, limit] of bodyRoutes) {
      const sized = (bytes: number) => {
        const text = JSON.stringify(payload);
        return inject({
          method,
          url,
          payload: text + ' '.repeat(bytes - Buffer.byteLength(text)),
          headers: { ...headersFor('sess-guest', true), 'content-type': 'application/json' },
        });
      };
      const within = await sized(limit);
      expect([within.statusCode, within.json().code], `${method} ${url}`).toEqual([403, 'ACCESS_DENIED']);
      const over = await sized(limit + 1);
      expect([over.statusCode, over.json().code], `${method} ${url}`).toEqual([400, 'INVALID_REQUEST']);
    }
  });

  it('creates, versions, archives, restores, deletes, and guards SERVER_IN_USE, BUILT_IN_READ_ONLY, and PLUGIN_OWNED', async () => {
    const docs = { name: 'docs', ...local, declaredTools: [{ name: 'search' }] };
    const created = await send('POST', SERVERS_URL, { ...docs, note: 'First.' });
    expect(created.statusCode).toBe(201);
    const id = created.json().detail.server.id as string;

    const taken = await send('POST', SERVERS_URL, docs);
    expect([taken.statusCode, taken.json().code, taken.json().existingId]).toEqual([409, 'SERVER_NAME_TAKEN', id]);

    const invalid = await send('POST', SERVERS_URL, { ...docs, name: 'Bad' });
    expect(invalid.statusCode).toBe(422);
    expect(invalid.json()).toMatchObject({ code: 'INVALID_SERVER', fields: [{ field: 'name', code: 'NAME_INVALID' }] });
    expect((await send('POST', SERVERS_URL, { ...docs, transport: 'builtin' })).json().code).toBe('INVALID_REQUEST');

    const versionsUrl = `${SERVERS_URL}/${id}/versions`;
    const unchanged = await send('POST', versionsUrl, { baseVersion: 1, ...local, declaredTools: [{ name: 'search' }] });
    expect([unchanged.statusCode, unchanged.json().created]).toEqual([200, false]);

    const edited = await send('POST', versionsUrl, {
      baseVersion: 1,
      ...local,
      declaredTools: [{ name: 'search' }],
      timeoutMs: 30_000,
      note: 'Faster.',
    });
    expect([edited.statusCode, edited.json().version]).toEqual([201, 2]);

    const stale = await send('POST', versionsUrl, { baseVersion: 1, ...local });
    expect([stale.statusCode, stale.json().code]).toEqual([409, 'SERVER_CHANGED']);

    const archived = await send('POST', `${SERVERS_URL}/${id}/archive`, {});
    expect([archived.statusCode, archived.json().server.archived]).toEqual([200, true]);
    expect(names((await get(`${SERVERS_URL}?archived=true`, 'sess-owner')).json())).toEqual(['docs']);
    const restored = await send('POST', `${SERVERS_URL}/${id}/restore`);
    expect([restored.statusCode, restored.json().server.archived]).toEqual([200, false]);

    const first = (await get(`${SERVERS_URL}?limit=1`, 'sess-owner')).json();
    expect(names(first)).toEqual(['docs']);
    expect((await get(`${SERVERS_URL}?limit=1&cursor=${first.nextCursor}`, 'sess-owner')).json())
      .toMatchObject({ items: [{ name: 'software-factory' }], nextCursor: null });
    expect((await get(`${SERVERS_URL}?archived=yes`, 'sess-owner')).statusCode).toBe(400);

    const factory = factoryOf((await get(SERVERS_URL, 'sess-owner')).json());
    for (const action of ['archive', 'restore'] as const) {
      expect((await send('POST', `${SERVERS_URL}/${factory}/${action}`, {})).json().code).toBe('BUILT_IN_READ_ONLY');
    }
    expect((await send('POST', `${SERVERS_URL}/${factory}/versions`, { baseVersion: 1, ...local })).json().code)
      .toBe('BUILT_IN_READ_ONLY');
    expect((await send('PUT', `${SERVERS_URL}/${factory}/secrets/TOKEN`, { value: 'x' })).json().code)
      .toBe('BUILT_IN_READ_ONLY');
    expect((await send('DELETE', `${SERVERS_URL}/${factory}`)).json().code).toBe('BUILT_IN_READ_ONLY');

    // SERVER_IN_USE while referenced by default loadouts
    const defaults = (await get(LOADOUTS_URL, 'sess-owner')).json();
    defaults.roles.implementer.tools.push({ serverId: id, name: 'search' });
    expect((await send('PUT', LOADOUTS_URL, defaults)).statusCode).toBe(200);
    expect((await get(`${SERVERS_URL}/${id}`, 'sess-owner')).json().references).toEqual({ defaultLoadouts: 1 });
    expect((await send('DELETE', `${SERVERS_URL}/${id}`)).json().code).toBe('SERVER_IN_USE');

    const nextDefaults = (await get(LOADOUTS_URL, 'sess-owner')).json();
    nextDefaults.roles.implementer.tools = nextDefaults.roles.implementer.tools.filter(
      (tool: { serverId: string }) => tool.serverId !== id,
    );
    expect((await send('PUT', LOADOUTS_URL, nextDefaults)).statusCode).toBe(200);
    expect((await send('DELETE', `${SERVERS_URL}/${id}`)).statusCode).toBe(204);
    expect((await get(`${SERVERS_URL}/${id}`, 'sess-owner')).statusCode).toBe(404);

    // PLUGIN_OWNED lock on plugin-managed MCP servers while still allowing secret writes
    const assertOwner = (requester: { id: string }) => assertInstanceOwner(db, requester);
    const { servers } = createMcpServersModule({ db, vault, assertOwner });
    const { plugins } = createPluginsModule({ db, vault, servers, assertOwner });
    const pluginSaved = plugins.create(
      { id: 'owner' },
      {
        name: 'release-kit',
        files: [
          {
            path: 'mcp.json',
            text: JSON.stringify({
              mcpServers: {
                tracker: { type: 'http', url: 'https://tracker.example/mcp', headers: { Authorization: 'Bearer ${TRACKER_KEY}' } },
              },
            }),
          },
        ],
      },
    );
    const ownedServerId = pluginSaved.detail.mcpServers[0]!.server.id;
    expect((await send('DELETE', `${SERVERS_URL}/${ownedServerId}`)).json().code).toBe('PLUGIN_OWNED');
    expect((await send('PUT', `${SERVERS_URL}/${ownedServerId}/secrets/TRACKER_KEY`, { value: 'tok-999' })).statusCode).toBe(204);
    expect(plugins.detail({ id: 'owner' }, pluginSaved.detail.plugin.id).plugin.needsSecret).toBe(false);
  });

  it('imports servers, manages write-only secrets, and compensates vault writes if SQLite fails', async () => {
    const json = JSON.stringify({
      mcpServers: { sentry: { url: 'https://mcp.sentry.dev/mcp', headers: { Authorization: 'Bearer sk-secret-1' } } },
    });
    const dry = await send('POST', `${SERVERS_URL}/import`, { json, dryRun: true });
    expect(dry.statusCode).toBe(200);
    expect(dry.json()).toEqual({
      servers: [{
        name: 'sentry',
        transport: 'http',
        target: 'https://mcp.sentry.dev',
        references: ['AUTHORIZATION'],
        literalSecrets: [{ kind: 'header', key: 'Authorization', secretName: 'AUTHORIZATION' }],
        declaredTools: [],
        conflict: false,
      }],
      created: [],
    });

    const imported = await send('POST', `${SERVERS_URL}/import`, { json, dryRun: false });
    expect(imported.statusCode).toBe(200);
    const id = imported.json().created[0] as string;
    expect((await send('POST', `${SERVERS_URL}/import`, { json, dryRun: false })).json())
      .toMatchObject({ code: 'SERVER_NAME_TAKEN', existingId: id });

    const detailUrl = `${SERVERS_URL}/${id}`;
    const secretUrl = `${detailUrl}/secrets/AUTHORIZATION`;
    expect((await send('PUT', secretUrl, { value: 'Bearer sk-secret-2' })).statusCode).toBe(204);
    expect((await send('PUT', `${detailUrl}/secrets/lower`, { value: 'x' })).statusCode).toBe(400);
    expect((await send('PUT', secretUrl, { value: 'a\u0000b' })).json())
      .toMatchObject({ code: 'INVALID_SERVER', fields: [{ field: 'value', code: 'TEXT_INVALID' }] });
    expect((await send('PUT', secretUrl, { value: 'a\nb' })).json())
      .toMatchObject({ code: 'INVALID_SERVER', fields: [{ field: 'value', code: 'HEADER_INVALID' }] });
    expect((await send('PUT', `${detailUrl}/secrets/TOKEN`, { value: 'x' })).json())
      .toMatchObject({ code: 'INVALID_SERVER', fields: [{ field: 'name', code: 'SECRET_NOT_REFERENCED' }] });

    const moved = await send('POST', `${detailUrl}/versions`, {
      baseVersion: 1,
      ...remote('https://mcp.sentry.io/mcp', { Authorization: '${AUTHORIZATION}' }),
    });
    expect(moved.json().detail).toMatchObject({
      server: { incomplete: true },
      secrets: [{ name: 'AUTHORIZATION', state: 'unconfirmed', confirmedTarget: 'https://mcp.sentry.dev' }],
    });
    expect((await send('POST', `${secretUrl}/confirm`, {})).statusCode).toBe(204);
    expect((await get(detailUrl, 'sess-owner')).json()).toMatchObject({
      server: { incomplete: false },
      secrets: [{ name: 'AUTHORIZATION', state: 'set', confirmedTarget: 'https://mcp.sentry.io' }],
    });
    expect((await send('DELETE', secretUrl)).statusCode).toBe(204);
    expect((await send('DELETE', secretUrl)).statusCode).toBe(404);
    expect((await send('POST', `${secretUrl}/confirm`, {})).statusCode).toBe(404);

    expect(received.filter((body) => body.includes('sk-secret-'))).toEqual([]);
    expect(JSON.stringify(db.prepare('SELECT * FROM management_audit').all())).not.toContain('sk-secret-');

    // Vault compensation when SQLite fails after vault.put in importServers
    const putRefs: string[] = [];
    const deletedRefs: string[] = [];
    const spyVault = {
      get: <T>(ref: string, bind: string) => vault.get<T>(ref, bind),
      put: vi.fn((bind: string, val: string) => {
        const ref = vault.put(bind, val);
        putRefs.push(ref);
        return ref;
      }),
      delete: vi.fn((ref: string) => {
        deletedRefs.push(ref);
        vault.delete(ref);
      }),
    };
    db.exec(`CREATE TRIGGER fail_audit_insert BEFORE INSERT ON management_audit
      WHEN NEW.action = 'SERVER_IMPORTED'
      BEGIN SELECT RAISE(ABORT, 'simulated audit failure'); END;`);
    try {
      const { servers: rollbackServers } = createMcpServersModule({
        db,
        vault: spyVault,
        assertOwner: (requester) => assertInstanceOwner(db, requester),
      });
      expect(() =>
        rollbackServers.importServers(
          { id: 'owner' },
          {
            json: JSON.stringify({
              mcpServers: { linear: { url: 'https://mcp.linear.app/mcp', headers: { Authorization: 'Bearer sk-rollback' } } },
            }),
            dryRun: false,
          },
        ),
      ).toThrow('simulated audit failure');
      expect(putRefs).toHaveLength(1);
      expect(deletedRefs).toEqual(putRefs);
      expect(db.prepare("SELECT count(*) FROM mcp_servers WHERE name = 'linear'").pluck().get()).toBe(0);
    } finally {
      db.exec('DROP TRIGGER fail_audit_insert;');
    }
  });

  it('lists and accepts remote tools, maps TIMEOUT -> 503 and SSRF -> 502, guards mid-flight target changes, and refuses corrupt output', async () => {
    const { server, transport: answer } = scripted();
    transport = answer;
    const id = (
      await send('POST', SERVERS_URL, {
        name: 'sentry',
        ...remote('https://mcp.sentry.dev/mcp', { Authorization: 'Bearer ${TOKEN}' }),
      })
    ).json().detail.server.id as string;

    const listingUrl = `${SERVERS_URL}/${id}/tool-listing`;
    expect((await send('POST', listingUrl, {})).json())
      .toMatchObject({ code: 'SECRET_NOT_READY', fields: [{ field: 'TOKEN', code: 'UNSET' }] });
    expect((await send('PUT', `${SERVERS_URL}/${id}/secrets/TOKEN`, { value: 'abc' })).statusCode).toBe(204);

    server.tools = [{ name: 'get_issue', description: 'Gets an issue.' }];
    const listed = await send('POST', listingUrl, {});
    expect(listed.statusCode).toBe(200);
    expect(server.headers.map((h) => h['Authorization'])).toEqual(['Bearer abc', 'Bearer abc', 'Bearer abc']);

    const accepted = await send('POST', `${SERVERS_URL}/${id}/tool-listings/${listed.json().id}/accept`, {});
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json()).toMatchObject({
      server: { tools: { count: 1, source: 'listed' }, reviewPending: false },
      acceptedListing: { id: listed.json().id },
      pendingListing: null,
    });

    server.tools = [{ name: 'get_issue', description: 'Gets one issue.' }, { name: 'list_issues' }];
    const relisted = await send('POST', listingUrl, {});
    expect((await send('POST', `${SERVERS_URL}/${id}/tool-listings/${listed.json().id}/accept`, {})).json().code)
      .toBe('LISTING_SUPERSEDED');
    expect((await send('POST', `${SERVERS_URL}/${id}/tool-listings/missing/accept`, {})).json().code).toBe('NOT_FOUND');
    expect((await send('POST', `${SERVERS_URL}/${id}/tool-listings/${relisted.json().id}/accept`, {})).statusCode).toBe(200);

    // Every ListingReason maps to 503 (TIMEOUT / NETWORK_ERROR) or 502 (SSRF PRIVATE_ADDRESS and protocol/http errors)
    const expectedStatuses: Record<ListingReason, [number, string]> = {
      TIMEOUT: [503, 'TEMPORARILY_UNAVAILABLE'],
      NETWORK_ERROR: [503, 'TEMPORARILY_UNAVAILABLE'],
      PRIVATE_ADDRESS: [502, 'PROVIDER_ERROR'],
      UNSUPPORTED_PROTOCOL: [502, 'PROVIDER_ERROR'],
      REDIRECT_REFUSED: [502, 'PROVIDER_ERROR'],
      AUTH_FAILED: [502, 'PROVIDER_ERROR'],
      HTTP_ERROR: [502, 'PROVIDER_ERROR'],
      RESPONSE_TOO_LARGE: [502, 'PROVIDER_ERROR'],
      MALFORMED_RESPONSE: [502, 'PROVIDER_ERROR'],
      SERVER_ERROR: [502, 'PROVIDER_ERROR'],
      TOO_MANY_TOOLS: [502, 'PROVIDER_ERROR'],
    };
    for (const [reason, [status, code]] of Object.entries(expectedStatuses) as [ListingReason, [number, string]][]) {
      transport = async () => {
        throw new ListingFailure(reason);
      };
      const res = await send('POST', listingUrl, {});
      expect([res.statusCode, res.json().code], reason).toEqual([status, code]);
      expect(res.json().fields, reason).toEqual([{ field: 'listing', code: reason }]);
    }

    // Default guarded transport blocks SSRF against loopback IP before touching network
    const guardedModule = createMcpServersModule({
      db,
      vault,
      assertOwner: (requester) => assertInstanceOwner(db, requester),
    });
    const loopbackId = guardedModule.servers.create({ id: 'owner' }, {
      name: 'loopback',
      ...remote('https://127.0.0.1/mcp'),
    }).detail.server.id;
    await expect(guardedModule.listTools({ id: 'owner' }, loopbackId)).rejects.toMatchObject({
      code: 'PROVIDER_ERROR',
      fields: [{ field: 'listing', code: 'PRIVATE_ADDRESS' }],
    });

    // Non-ListingFailure fault reports 500 INTERNAL_ERROR without leaking internal text
    transport = async () => {
      throw new TypeError('Invalid character in header content ["Authorization"]');
    };
    const internalErr = await send('POST', listingUrl, {});
    expect([internalErr.statusCode, internalErr.json().code]).toEqual([500, 'INTERNAL_ERROR']);
    expect(internalErr.body).not.toContain('Invalid character');

    // Mid-flight target move returns 409 SERVER_CHANGED
    const requested = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    transport = async (req) => {
      requested.resolve();
      await release.promise;
      return answer(req);
    };
    const movingId = (
      await send('POST', SERVERS_URL, { name: 'moving', ...remote('https://mcp.moving.dev/mcp') })
    ).json().detail.server.id as string;
    const inflight = send('POST', `${SERVERS_URL}/${movingId}/tool-listing`, {});
    await requested.promise;
    expect(
      (await send('POST', `${SERVERS_URL}/${movingId}/versions`, { baseVersion: 1, ...remote('https://mcp.moving.io/mcp') })).statusCode,
    ).toBe(201);
    release.resolve();
    const changed = await inflight;
    expect([changed.statusCode, changed.json().code]).toEqual([409, 'SERVER_CHANGED']);

    // Output schema check catches corrupted DB server name without leaking it
    db.prepare("UPDATE mcp_servers SET name = 'Corrupt Server Name' WHERE id = ?").run(movingId);
    const corrupt = await get(`${SERVERS_URL}/${movingId}`, 'sess-owner');
    expect([corrupt.statusCode, corrupt.json().code]).toEqual([500, 'INTERNAL_ERROR']);
    expect(corrupt.body).not.toContain('Corrupt Server Name');
  });
});
