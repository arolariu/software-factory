import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type SQLite from 'better-sqlite3';
import Fastify, { type FastifyInstance, type InjectOptions } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SMALL_JSON_BODY_LIMIT } from '../../core/http/constants.js';
import { createSessionGuards } from '../../core/http/guards.js';
import { migrate } from '../../core/persistence/migrations.js';
import { openDatabase } from '../../core/persistence/open.js';
import { createRunStore } from '../../persistence/run-store.js';
import { openCredentialVault, type CredentialVault } from '../identity/credentials.js';
import { createMcpServersModule, type McpServerStore } from '../mcp-servers/module.js';
import { createPluginsModule, type PluginStore } from '../plugins/module.js';
import { assertInstanceOwner } from '../settings/module.js';
import { createSkillsModule, type SkillStore } from '../skills/module.js';
import { createLoadoutsModule, type RunLoadoutStore } from './module.js';
import { registerLoadoutRoutes } from './routes.js';

const ORIGIN = 'http://localhost:3000';
const LOADOUTS_URL = '/api/copilot/default-loadouts';
const PREVIEW_URL = `${LOADOUTS_URL}/preview`;

describe('registerLoadoutRoutes & pinForRun', () => {
  let directory: string;
  let db: SQLite.Database;
  let vault: CredentialVault;
  let app: FastifyInstance;
  let skills: SkillStore;
  let plugins: PluginStore;
  let servers: McpServerStore;
  let runLoadouts: RunLoadoutStore;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'factory-loadout-routes-'));
    db = openDatabase(join(directory, 'factory.sqlite'));
    migrate(db);
    db.exec(`INSERT INTO users VALUES ('owner'), ('guest');
      INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('owner-id','owner','github','portal:github.com','42');
      INSERT INTO delegated_grants (id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
        VALUES ('owner-grant','owner','owner-id','github.com','portal','app','ref');
      INSERT INTO management_owner VALUES (1,'github','github.com','42','app');
      INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
        VALUES ('repo','github','github.com','acme','7','https://github.com/acme/app');
      INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at)
        VALUES ('conn','repo','owner','owner-id',1);`);
    vault = openCredentialVault(join(directory, 'credentials.sqlite'), randomBytes(32));

    const assertOwner = (requester: { id: string }) => assertInstanceOwner(db, requester);
    skills = createSkillsModule({ db, assertOwner, release: 'rev-1' }).skills;
    servers = createMcpServersModule({ db, vault, assertOwner, release: 'rev-1' }).servers;
    plugins = createPluginsModule({ db, vault, servers, assertOwner }).plugins;
    const loadoutsMod = createLoadoutsModule({ db, skills, plugins, servers });
    runLoadouts = loadoutsMod.runLoadouts;

    const guards = createSessionGuards({
      origin: ORIGIN,
      resolveRequester: (sid) => (sid === 'sess-owner' ? { id: 'owner' } : sid === 'sess-guest' ? { id: 'guest' } : null),
      verifyCsrf: (_sid, token) => token === 'csrf-ok',
    });

    app = Fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } } });
    registerLoadoutRoutes(app, { loadouts: loadoutsMod.loadouts, guards });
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
    return response;
  }

  const headersFor = (sid = 'sess-owner', csrf = true) => ({
    cookie: `factory_session=${sid}`,
    ...(csrf && { origin: ORIGIN, 'x-csrf-token': 'csrf-ok' }),
  });

  const get = (url: string, sid?: string) =>
    inject({ method: 'GET', url, ...(sid !== undefined && { headers: headersFor(sid, false) }) });

  const put = (url: string, payload: object, { csrf = true, sid = 'sess-owner' }: { csrf?: boolean; sid?: string } = {}) =>
    inject({ method: 'PUT', url, payload, headers: headersFor(sid, csrf) });

  it('keeps default loadouts per requester, enforces auth/CSRF/body limits, and validates saves', async () => {
    for (const url of [LOADOUTS_URL, PREVIEW_URL]) {
      const anonymous = await get(url);
      expect([anonymous.statusCode, anonymous.json().code]).toEqual([401, 'AUTH_REQUIRED']);
    }

    const guestInitial = (await get(LOADOUTS_URL, 'sess-guest')).json();
    expect(guestInitial.version).toBe(0);
    expect(guestInitial.roles.planner.tools.map((tool: { name: string }) => tool.name))
      .toEqual(['ask_owner', 'get_run_context', 'report_finding', 'submit_plan']);

    expect((await inject({ method: 'PUT', url: LOADOUTS_URL, payload: guestInitial })).json().code).toBe('AUTH_REQUIRED');
    expect((await put(LOADOUTS_URL, guestInitial, { sid: 'sess-guest', csrf: false })).json().code).toBe('CSRF_INVALID');

    const guestSaved = await put(LOADOUTS_URL, guestInitial, { sid: 'sess-guest' });
    expect([guestSaved.statusCode, guestSaved.json().version]).toEqual([200, 1]);

    const ownerInitial = (await get(LOADOUTS_URL, 'sess-owner')).json();
    expect(ownerInitial.version).toBe(0);
    ownerInitial.roles.planner.tools = ownerInitial.roles.planner.tools.filter(
      (tool: { name: string }) => tool.name !== 'report_finding',
    );
    expect((await put(LOADOUTS_URL, ownerInitial, { sid: 'sess-owner' })).json().version).toBe(1);

    const ownerPreview = (await get(PREVIEW_URL, 'sess-owner')).json();
    const guestPreview = (await get(PREVIEW_URL, 'sess-guest')).json();
    expect(ownerPreview.roles.planner.tools.map((t: { name: string }) => t.name)).not.toContain('report_finding');
    expect(guestPreview.roles.planner.tools.map((t: { name: string }) => t.name)).toContain('report_finding');

    // Stale version -> 409 SETTINGS_CHANGED
    const stale = await put(LOADOUTS_URL, guestInitial, { sid: 'sess-guest' });
    expect([stale.statusCode, stale.json().code]).toEqual([409, 'SETTINGS_CHANGED']);

    // Missing required tool -> 422 REQUIRED_TOOL
    const current = guestSaved.json();
    const withoutContext = structuredClone(current);
    withoutContext.roles.planner.tools = withoutContext.roles.planner.tools.filter(
      (t: { name: string }) => t.name !== 'get_run_context',
    );
    const required = await put(LOADOUTS_URL, withoutContext, { sid: 'sess-guest' });
    expect([required.statusCode, required.json().code]).toEqual([422, 'REQUIRED_TOOL']);
    expect(required.json().fields).toEqual([{ field: 'roles.planner.tools', code: 'GET_RUN_CONTEXT' }]);

    // Unknown skill -> 422 INVALID_LOADOUT
    const unknown = structuredClone(current);
    unknown.roles.reviewer.skills.push('missing');
    const invalid = await put(LOADOUTS_URL, unknown, { sid: 'sess-guest' });
    expect([invalid.statusCode, invalid.json().code]).toEqual([422, 'INVALID_LOADOUT']);

    // Duplicate tool -> 400 INVALID_REQUEST
    const twice = structuredClone(current);
    twice.roles.planner.tools.push(twice.roles.planner.tools[0]);
    expect((await put(LOADOUTS_URL, twice, { sid: 'sess-guest' })).statusCode).toBe(400);

    // 256 KiB body limit
    const padded = (bytes: number) => {
      const text = JSON.stringify({ ...current, version: 99 });
      return inject({
        method: 'PUT',
        url: LOADOUTS_URL,
        payload: text + ' '.repeat(bytes - Buffer.byteLength(text)),
        headers: { ...headersFor('sess-guest', true), 'content-type': 'application/json' },
      });
    };
    expect((await padded(SMALL_JSON_BODY_LIMIT)).json().code).toBe('SETTINGS_CHANGED');
    expect((await padded(SMALL_JSON_BODY_LIMIT + 1)).json().code).toBe('INVALID_REQUEST');
  });

  it('reports LOCAL_MCP_UNSUPPORTED in preview and pins immutable per-run loadouts via pinForRun', async () => {
    const localServer = servers.create(
      { id: 'owner' },
      {
        name: 'local-docs',
        transport: 'local',
        settings: { command: 'npx', args: ['-y', '@acme/docs'], env: {} },
        declaredTools: [{ name: 'lookup' }],
      },
    ).detail.server;
    const remoteServer = servers.create(
      { id: 'owner' },
      {
        name: 'remote-sentry',
        transport: 'http',
        settings: { url: 'https://mcp.sentry.dev/mcp', headers: {} },
        declaredTools: [{ name: 'get_issue', description: 'Reads issue v1' }],
      },
    ).detail.server;

    const ownerDefaults = (await get(LOADOUTS_URL, 'sess-owner')).json();
    ownerDefaults.roles.implementer.tools.push({ serverId: localServer.id, name: 'lookup' });
    expect((await put(LOADOUTS_URL, ownerDefaults, { sid: 'sess-owner' })).statusCode).toBe(200);

    const blockedPreview = (await get(PREVIEW_URL, 'sess-owner')).json();
    expect(blockedPreview.roles.implementer.ready).toBe(false);
    expect(blockedPreview.roles.implementer.problems).toContainEqual({
      code: 'LOCAL_MCP_UNSUPPORTED',
      subject: 'local-docs',
    });

    // pinForRun refuses while LOCAL_MCP_UNSUPPORTED blocks implementer
    const runId = createRunStore(db, () => 1_000).createRun({
      requesterId: 'owner',
      connectionId: 'conn',
      repoId: 'repo',
      identityId: 'owner-id',
      connectionGeneration: 1,
      copilotAccountId: 'owner-grant',
      repoOwner: 'acme',
      repoName: 'app',
      providerRepoId: '7',
      defaultBranch: 'main',
      requesterLogin: 'owner',
      requesterGithubId: '42',
      workItemKey: '1',
      parentIssueNumber: 1,
      title: 'Issue 1',
      issueUrl: 'https://github.com/acme/app/issues/1',
      workMode: 'factory_managed',
      planner: { model: 'gpt-5', reasoningEffort: null },
      implementer: { model: 'gpt-5', reasoningEffort: null },
      reviewer: { model: 'claude-sonnet-4.5', reasoningEffort: null, sameFamily: false },
      merger: { model: 'claude-sonnet-4.5', reasoningEffort: null },
    });
    expect(() => runLoadouts.pinForRun({ id: 'owner' }, runId)).toThrowError(
      expect.objectContaining({
        code: 'CAPABILITY_UNAVAILABLE',
        fields: [{ field: 'roles.implementer.local-docs', code: 'LOCAL_MCP_UNSUPPORTED' }],
      }),
    );

    // Replace local server tool with remote HTTPS MCP tool and pin immutably
    const readyDefaults = (await get(LOADOUTS_URL, 'sess-owner')).json();
    readyDefaults.roles.implementer.tools = readyDefaults.roles.implementer.tools
      .filter((t: { serverId: string }) => t.serverId !== localServer.id)
      .concat([{ serverId: remoteServer.id, name: 'get_issue' }]);
    expect((await put(LOADOUTS_URL, readyDefaults, { sid: 'sess-owner' })).statusCode).toBe(200);
    expect((await get(PREVIEW_URL, 'sess-owner')).json().roles.implementer.ready).toBe(true);

    const pinned = runLoadouts.pinForRun({ id: 'owner' }, runId);
    const implementerDigest = pinned.implementer.digest;
    expect(implementerDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(runLoadouts.getDigest(runId, 'implementer')).toBe(implementerDigest);
    expect(runLoadouts.getDigest(runId, 'resolver')).toBe(implementerDigest);

    const manifestBefore = runLoadouts.getManifest(runId, 'implementer', implementerDigest);
    expect(manifestBefore?.mcpTools).toMatchObject([
      { name: 'remote-sentry__get_issue', description: 'Reads issue v1' },
    ]);

    // Mutate the server version and default loadouts after pinning -> pinned run loadout remains immutable!
    servers.addVersion(
      { id: 'owner' },
      remoteServer.id,
      {
        baseVersion: 1,
        transport: 'http',
        settings: { url: 'https://mcp.sentry.dev/mcp', headers: {} },
        declaredTools: [{ name: 'get_issue', description: 'Mutated v2 description' }],
      },
    );
    const afterDefaults = (await get(LOADOUTS_URL, 'sess-owner')).json();
    afterDefaults.roles.implementer.tools = afterDefaults.roles.implementer.tools.filter(
      (t: { serverId: string }) => t.serverId !== remoteServer.id,
    );
    expect((await put(LOADOUTS_URL, afterDefaults, { sid: 'sess-owner' })).statusCode).toBe(200);

    expect(runLoadouts.getManifest(runId, 'implementer', implementerDigest)).toEqual(manifestBefore);
    expect(runLoadouts.findPinnedMcpTool(runId, 'implementer', 'remote-sentry__get_issue')).toMatchObject({
      serverId: remoteServer.id,
      serverVersion: 1,
      serverToolName: 'get_issue',
      description: 'Reads issue v1',
    });
  });
});
