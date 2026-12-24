import { request as httpRequest } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type SQLite from 'better-sqlite3';
import Fastify, { type FastifyInstance, type InjectOptions } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { MarkdownGenerator } from '../../core/copilot/generation.js';
import { createSessionGuards } from '../../core/http/guards.js';
import { SMALL_JSON_BODY_LIMIT } from '../../core/http/constants.js';
import { openMigratedFileTestDb } from '../../core/persistence/test-db.test-helper.js';
import { assertInstanceOwner } from '../settings/module.js';
import { builtInAgents } from './builtins.js';
import { createAgentsModule } from './module.js';
import { registerAgentRoutes } from './routes.js';

const ORIGIN = 'http://localhost:3000';
const AGENTS_URL = '/api/settings/agents';

describe('registerAgentRoutes', () => {
  let directory: string;
  let db: SQLite.Database;
  let app: FastifyInstance;
  let generateAgent: Mock<MarkdownGenerator>;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'factory-agent-routes-'));
    db = openMigratedFileTestDb(join(directory, 'factory.sqlite'));
    db.exec(`INSERT INTO users VALUES ('owner'), ('guest');
      INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('owner-id','owner','github','portal:github.com','42');
      INSERT INTO delegated_grants (id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
        VALUES ('owner-grant','owner','owner-id','github.com','portal','app','ref');
      INSERT INTO management_owner VALUES (1,'github','github.com','42','app');`);

    const assertOwner = (requester: { id: string }) => assertInstanceOwner(db, requester);
    const { agents } = createAgentsModule({
      db,
      assertOwner,
      release: 'rev-1',
    });
    expect(builtInAgents).toHaveLength(4);

    generateAgent = vi.fn<MarkdownGenerator>(
      async () => '---\nname: generated-agent\ndescription: Generated agent\nphase: review\nmodel: factory-default\n---\nBody',
    );
    const guards = createSessionGuards({
      origin: ORIGIN,
      resolveRequester: (sid) => (sid === 'sess-owner' ? { id: 'owner' } : sid === 'sess-guest' ? { id: 'guest' } : null),
      verifyCsrf: (_sid, token) => token === 'csrf-ok',
    });

    app = Fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } } });
    registerAgentRoutes(app, {
      agents,
      guards,
      assertOwner,
      generateAgent,
    });
  });

  afterEach(async () => {
    await app.close();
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

  it('enforces session auth, owner authorization, CSRF verification, and built-in read-only 409 guards', async () => {
    const anon = await inject({ method: 'GET', url: AGENTS_URL });
    expect([anon.statusCode, anon.json().code]).toEqual([401, 'AUTH_REQUIRED']);

    const guest = await inject({ method: 'GET', url: AGENTS_URL, headers: headersFor('sess-guest', false) });
    expect([guest.statusCode, guest.json().code]).toEqual([403, 'ACCESS_DENIED']);

    const listed = await inject({ method: 'GET', url: AGENTS_URL, headers: headersFor('sess-owner', false) });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().items.map((item: { name: string }) => item.name)).toEqual([
      'planner',
      'implementer',
      'reviewer',
      'merger',
    ]);
    const plannerId = listed.json().items[0].id as string;

    const noCsrf = await inject({
      method: 'DELETE',
      url: `${AGENTS_URL}/${plannerId}`,
      headers: headersFor('sess-owner', false),
    });
    expect([noCsrf.statusCode, noCsrf.json().code]).toEqual([403, 'CSRF_INVALID']);

    const delBuiltIn = await inject({
      method: 'DELETE',
      url: `${AGENTS_URL}/${plannerId}`,
      headers: headersFor('sess-owner', true),
    });
    expect([delBuiltIn.statusCode, delBuiltIn.json().code]).toEqual([409, 'BUILT_IN_READ_ONLY']);

    const editBuiltIn = await inject({
      method: 'POST',
      url: `${AGENTS_URL}/${plannerId}/versions`,
      payload: { baseVersion: 1, agentMd: '---\nname: planner\ndescription: Changed\nphase: planning\n---\nBody' },
      headers: headersFor('sess-owner', true),
    });
    expect([editBuiltIn.statusCode, editBuiltIn.json().code]).toEqual([409, 'BUILT_IN_READ_ONLY']);
  });

  it('serves full CRUD, version reads, duplicate, AI generation, client abort, and SMALL_JSON_BODY_LIMIT ceiling', async () => {
    const listed = await inject({ method: 'GET', url: AGENTS_URL, headers: headersFor('sess-owner', false) });
    const plannerId = listed.json().items[0].id as string;

    const generated = await inject({
      method: 'POST',
      url: `${AGENTS_URL}/generate`,
      payload: { description: 'Review security boundaries.' },
      headers: headersFor(),
    });
    expect(generated.statusCode).toBe(200);
    expect(generated.json().agentMd).toContain('name: generated-agent');

    const customMd = '---\nname: security-auditor\ndescription: Audits auth\nphase: review\nmodel: factory-default\n---\nCheck tokens.';
    const created = await inject({
      method: 'POST',
      url: AGENTS_URL,
      payload: { agentMd: customMd, note: 'Initial' },
      headers: headersFor(),
    });
    expect(created.statusCode).toBe(201);
    const customId = created.json().detail.agent.id as string;

    expect((await inject({ method: 'GET', url: `${AGENTS_URL}/${customId}`, headers: headersFor('sess-owner', false) })).statusCode).toBe(200);
    expect((await inject({ method: 'GET', url: `${AGENTS_URL}/${customId}/versions/1`, headers: headersFor('sess-owner', false) })).json())
      .toMatchObject({ version: 1, frontmatter: { name: 'security-auditor', phase: 'review', model: null } });

    const noop = await inject({
      method: 'POST',
      url: `${AGENTS_URL}/${customId}/versions`,
      payload: { baseVersion: 1, agentMd: customMd },
      headers: headersFor(),
    });
    expect([noop.statusCode, noop.json().created]).toEqual([200, false]);

    const updated = await inject({
      method: 'POST',
      url: `${AGENTS_URL}/${customId}/versions`,
      payload: { baseVersion: 1, agentMd: `${customMd}\nVerify CSRF.`, note: 'v2' },
      headers: headersFor(),
    });
    expect([updated.statusCode, updated.json().version]).toEqual([201, 2]);

    const dup = await inject({
      method: 'POST',
      url: `${AGENTS_URL}/${plannerId}/duplicate`,
      payload: { name: 'my-planner' },
      headers: headersFor(),
    });
    expect(dup.statusCode).toBe(201);
    expect(dup.json().detail.agent).toMatchObject({ name: 'my-planner', origin: 'owner', sourceAgent: 'planner' });

    const page1 = await inject({ method: 'GET', url: `${AGENTS_URL}?limit=2`, headers: headersFor('sess-owner', false) });
    expect(page1.json().items).toHaveLength(2);
    const page2 = await inject({
      method: 'GET',
      url: `${AGENTS_URL}?limit=2&cursor=${page1.json().nextCursor}`,
      headers: headersFor('sess-owner', false),
    });
    expect(page2.json().items).toHaveLength(2);

    expect((await inject({ method: 'DELETE', url: `${AGENTS_URL}/${customId}`, headers: headersFor() })).statusCode).toBe(204);

    // Enforce SMALL_JSON_BODY_LIMIT (256 KiB)
    const baseText = JSON.stringify({ agentMd: customMd });
    const overLimit = baseText + ' '.repeat(SMALL_JSON_BODY_LIMIT + 1 - Buffer.byteLength(baseText));
    const rejected = await inject({
      method: 'POST',
      url: AGENTS_URL,
      payload: overLimit,
      headers: { ...headersFor('sess-guest', true), 'content-type': 'application/json' },
    });
    expect([rejected.statusCode, rejected.json().code]).toEqual([400, 'INVALID_REQUEST']);

    // Client disconnect aborts generation
    const entered = Promise.withResolvers<AbortSignal>();
    generateAgent.mockImplementationOnce((_req, _desc, signal) => {
      if (!signal) throw new Error('Missing signal');
      entered.resolve(signal);
      return new Promise<string>((_res, rej) => {
        signal.addEventListener('abort', () => rej(signal.reason), { once: true });
      });
    });
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });
    const req = httpRequest(`${origin}${AGENTS_URL}/generate`, {
      method: 'POST',
      headers: { ...headersFor(), 'content-type': 'application/json' },
    });
    req.on('error', () => {});
    req.end(JSON.stringify({ description: 'Review SQL.' }));
    const sig = await entered.promise;
    req.destroy();
    await vi.waitFor(() => expect(sig.aborted).toBe(true));
  });

  it('returns 409 CAPABILITY_UNAVAILABLE when generateAgent is omitted and wires gitDir/generation options', async () => {
    const assertOwner = (requester: { id: string }) => assertInstanceOwner(db, requester);
    const { agents, git, generateAgent: wiredGen } = createAgentsModule({
      db,
      assertOwner,
      agentsGitDir: join(directory, 'agents-git'),
      generation: { token: async () => 'tok' },
    });
    expect(git).toBeDefined();
    expect(typeof wiredGen).toBe('function');
    const guards = createSessionGuards({
      origin: ORIGIN,
      resolveRequester: () => ({ id: 'owner' }),
      verifyCsrf: () => true,
    });
    const unconfigured = Fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } } });
    registerAgentRoutes(unconfigured, { agents, guards, assertOwner });
    try {
      const res = await unconfigured.inject({
        method: 'POST',
        url: `${AGENTS_URL}/generate`,
        payload: { description: 'Review SQL.' },
        headers: headersFor(),
      });
      expect([res.statusCode, res.json().code]).toEqual([409, 'CAPABILITY_UNAVAILABLE']);
    } finally {
      await unconfigured.close();
    }
  });
});
