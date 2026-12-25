import { request as httpRequest } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type SQLite from 'better-sqlite3';
import Fastify, { type FastifyInstance, type InjectOptions } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { MarkdownGenerator } from '../../core/copilot/generation.js';
import { createSessionGuards } from '../../core/http/guards.js';
import { openMigratedFileTestDb } from '../../core/persistence/test-db.test-helper.js';
import { createOwnerAssertion } from '../settings/module.js';
import { builtInSkills } from './builtins.js';
import { MAX_SKILL_BODY_BYTES } from './constants.js';
import { createSkillsModule } from './module.js';
import { registerSkillRoutes } from './routes.js';
import { seedHistoricalSkill } from './historical-skill.test-helper.js';

const ORIGIN = 'http://localhost:3000';
const SKILLS_URL = '/api/settings/skills';
const md = (name: string, description: string) => [
  { path: 'SKILL.md', text: `---\nname: ${name}\ndescription: ${description}\n---\nBody` },
];

describe('registerSkillRoutes', () => {
  let directory: string;
  let db: SQLite.Database;
  let app: FastifyInstance;
  let generate: Mock<MarkdownGenerator>;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'factory-skill-routes-'));
    db = openMigratedFileTestDb(join(directory, 'factory.sqlite'));
    db.exec(`INSERT INTO users VALUES ('owner'), ('guest');
      INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('owner-id','owner','github','portal:github.com','42');
      INSERT INTO delegated_grants (id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
        VALUES ('owner-grant','owner','owner-id','github.com','portal','app','ref');
      INSERT INTO management_owner VALUES (1,'github','github.com','42','app');`);

    const assertOwner = createOwnerAssertion(db);
    const { skills } = createSkillsModule({ db, assertOwner, release: 'rev-1' });
    expect(builtInSkills).toHaveLength(5);

    generate = vi.fn<MarkdownGenerator>(async () => '---\nname: generated-skill\ndescription: Generated\n---\nBody');
    const guards = createSessionGuards({
      origin: ORIGIN,
      resolveRequester: (sid) => (sid === 'sess-owner' ? { id: 'owner' } : sid === 'sess-guest' ? { id: 'guest' } : null),
      verifyCsrf: (_sid, token) => token === 'csrf-ok',
    });

    app = Fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } } });
    registerSkillRoutes(app, {
      skills,
      guards,
      assertOwner,
      generate,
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

  it('exposes the original files and a closed repair code only on owner inspection', async () => {
    const { id, files } = seedHistoricalSkill(db);
    const url = `${SKILLS_URL}/${id}/versions/1`;
    const result = await inject({ method: 'GET', url, headers: headersFor() });
    expect(result.statusCode).toBe(200);
    expect(result.json()).toEqual({ version: 1, files, body: 'Body', frontmatter: null, frontmatterProblem: 'SKILL_NEEDS_REPAIR' });
    expect((await inject({ method: 'GET', url, headers: headersFor('sess-guest') })).statusCode).toBe(403);
    expect((await inject({ method: 'POST', url: SKILLS_URL, headers: headersFor(), payload: { files } })).json().code)
      .toBe('INVALID_SKILL');
  });

  it('enforces session auth, owner authorization, CSRF verification, and built-in read-only 409 guards', async () => {
    expect(MAX_SKILL_BODY_BYTES).toBe(8 * 1024 * 1024);

    const anon = await inject({ method: 'GET', url: SKILLS_URL });
    expect([anon.statusCode, anon.json().code]).toEqual([401, 'AUTH_REQUIRED']);

    const guest = await inject({ method: 'GET', url: SKILLS_URL, headers: headersFor('sess-guest', false) });
    expect([guest.statusCode, guest.json().code]).toEqual([403, 'ACCESS_DENIED']);

    const listed = await inject({ method: 'GET', url: SKILLS_URL, headers: headersFor('sess-owner', false) });
    expect(listed.statusCode).toBe(200);
    const planner = listed.json().items.find((item: { name: string }) => item.name === 'factory-planner')!;

    const noCsrf = await inject({
      method: 'POST',
      url: SKILLS_URL,
      payload: { files: md('pdf-tools', 'PDFs') },
      headers: headersFor('sess-owner', false),
    });
    expect([noCsrf.statusCode, noCsrf.json().code]).toEqual([403, 'CSRF_INVALID']);

    for (const action of ['archive', 'restore']) {
      const res = await inject({
        method: 'POST',
        url: `${SKILLS_URL}/${planner.id}/${action}`,
        headers: headersFor(),
      });
      expect([res.statusCode, res.json().code]).toEqual([409, 'BUILT_IN_READ_ONLY']);
    }
    expect(
      (
        await inject({
          method: 'POST',
          url: `${SKILLS_URL}/${planner.id}/versions`,
          payload: { baseVersion: 1, files: md('factory-planner', 'Mine.') },
          headers: headersFor(),
        })
      ).json().code,
    ).toBe('BUILT_IN_READ_ONLY');
    expect((await inject({ method: 'DELETE', url: `${SKILLS_URL}/${planner.id}`, headers: headersFor() })).json().code)
      .toBe('BUILT_IN_READ_ONLY');
  });

  it('serves CRUD, archive/restore, duplicate, 8 MiB body limit, and AI generation with client abort', async () => {
    const created = await inject({
      method: 'POST',
      url: SKILLS_URL,
      payload: { files: md('pdf-tools', 'PDFs'), note: 'v1' },
      headers: headersFor(),
    });
    expect(created.statusCode).toBe(201);
    const id = created.json().detail.skill.id as string;

    expect((await inject({ method: 'GET', url: `${SKILLS_URL}/${id}`, headers: headersFor('sess-owner', false) })).statusCode).toBe(200);
    expect((await inject({ method: 'GET', url: `${SKILLS_URL}/${id}/versions/1`, headers: headersFor('sess-owner', false) })).statusCode).toBe(200);

    const noopVer = await inject({
      method: 'POST',
      url: `${SKILLS_URL}/${id}/versions`,
      payload: { baseVersion: 1, files: md('pdf-tools', 'PDFs') },
      headers: headersFor(),
    });
    expect([noopVer.statusCode, noopVer.json().created]).toEqual([200, false]);

    const nextVer = await inject({
      method: 'POST',
      url: `${SKILLS_URL}/${id}/versions`,
      payload: { baseVersion: 1, files: md('pdf-tools', 'PDFs v2'), note: 'v2' },
      headers: headersFor(),
    });
    expect([nextVer.statusCode, nextVer.json().version]).toEqual([201, 2]);

    const page1 = await inject({ method: 'GET', url: `${SKILLS_URL}?limit=2`, headers: headersFor('sess-owner', false) });
    expect(page1.json().items).toHaveLength(2);
    const page2 = await inject({
      method: 'GET',
      url: `${SKILLS_URL}?archived=false&limit=2&cursor=${page1.json().nextCursor}`,
      headers: headersFor('sess-owner', false),
    });
    expect(page2.json().items).toHaveLength(2);

    const genRes = await inject({
      method: 'POST',
      url: `${SKILLS_URL}/generate`,
      payload: { description: 'Review PRs.' },
      headers: headersFor(),
    });
    expect(genRes.statusCode).toBe(200);

    const dup = await inject({
      method: 'POST',
      url: `${SKILLS_URL}/${id}/duplicate`,
      payload: { name: 'pdf-tools-copy' },
      headers: headersFor(),
    });
    expect(dup.statusCode).toBe(201);

    const archived = await inject({ method: 'POST', url: `${SKILLS_URL}/${id}/archive`, headers: headersFor() });
    expect([archived.statusCode, archived.json().skill.archived]).toEqual([200, true]);
    expect((await inject({ method: 'GET', url: `${SKILLS_URL}?archived=true`, headers: headersFor('sess-owner', false) })).json().items)
      .toHaveLength(1);
    const restored = await inject({ method: 'POST', url: `${SKILLS_URL}/${id}/restore`, headers: headersFor() });
    expect([restored.statusCode, restored.json().skill.archived]).toEqual([200, false]);

    // Body limit: > 8 MiB rejected with 400 INVALID_REQUEST before store runs
    const overPayload = JSON.stringify({
      baseVersion: 2,
      files: [...md('pdf-tools', 'PDFs v2'), { path: 'data.bin', base64: Buffer.alloc(6.5 * 1024 * 1024, 7).toString('base64') }],
    });
    expect(Buffer.byteLength(overPayload)).toBeGreaterThan(MAX_SKILL_BODY_BYTES);
    const overRes = await inject({
      method: 'POST',
      url: `${SKILLS_URL}/${id}/versions`,
      payload: overPayload,
      headers: { ...headersFor(), 'content-type': 'application/json' },
    });
    expect([overRes.statusCode, overRes.json().code]).toEqual([400, 'INVALID_REQUEST']);

    expect((await inject({ method: 'DELETE', url: `${SKILLS_URL}/${id}`, headers: headersFor() })).statusCode).toBe(204);

    // Client disconnect aborts generation
    const entered = Promise.withResolvers<AbortSignal>();
    generate.mockImplementationOnce((_req, _desc, signal) => {
      if (!signal) throw new Error('Missing signal');
      entered.resolve(signal);
      return new Promise<string>((_res, rej) => {
        signal.addEventListener('abort', () => rej(signal.reason), { once: true });
      });
    });
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });
    const req = httpRequest(`${origin}${SKILLS_URL}/generate`, {
      method: 'POST',
      headers: { ...headersFor(), 'content-type': 'application/json' },
    });
    req.on('error', () => {});
    req.end(JSON.stringify({ description: 'Useful skill' }));
    const sig = await entered.promise;
    req.destroy();
    await vi.waitFor(() => expect(sig.aborted).toBe(true));
  });

  it('returns 409 CAPABILITY_UNAVAILABLE when skill generation is omitted and wires generation options', async () => {
    const assertOwner = createOwnerAssertion(db);
    const { skills, generate: wiredGen } = createSkillsModule({
      db,
      assertOwner,
      generation: { token: async () => 'tok' },
    });
    expect(typeof wiredGen).toBe('function');
    const guards = createSessionGuards({
      origin: ORIGIN,
      resolveRequester: () => ({ id: 'owner' }),
      verifyCsrf: () => true,
    });
    const unconfigured = Fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } } });
    registerSkillRoutes(unconfigured, { skills, guards, assertOwner });
    try {
      const res = await unconfigured.inject({
        method: 'POST',
        url: `${SKILLS_URL}/generate`,
        payload: { description: 'Useful skill' },
        headers: headersFor(),
      });
      expect([res.statusCode, res.json().code]).toEqual([409, 'CAPABILITY_UNAVAILABLE']);
    } finally {
      await unconfigured.close();
    }
  });
});
