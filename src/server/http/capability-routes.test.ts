import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type SQLite from 'better-sqlite3';
import Fastify, { type FastifyInstance, type InjectOptions } from 'fastify';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createCapabilityStores } from '../capabilities/module.js';
import { openCredentialVault, type CredentialVault } from '../identity/credentials.js';
import { migrate } from '../persistence/migrations.js';
import { openDatabase } from '../persistence/open.js';
import { registerCapabilityRoutes, type CapabilityGuard } from './capability-routes.js';
import { ApiFailure } from './problems.js';

type Method = 'GET' | 'POST' | 'DELETE';

const skills = '/api/settings/skills';
const builtIns = ['factory-implementer', 'factory-planner', 'factory-reviewer'];
const md = (name: string, description: string) =>
  [{ path: 'SKILL.md', text: `---\nname: ${name}\ndescription: ${description}\n---\nBody` }];
const names = (page: { items: { name: string }[] }) => page.items.map((skill) => skill.name);

// The requester is named by `x-test-user`. A write also needs `x-test-csrf: ok`, which stands in for the CSRF token and origin.
const guard: CapabilityGuard = {
  async read(request) {
    const user = request.headers['x-test-user'];
    if (typeof user !== 'string') throw new ApiFailure('AUTH_REQUIRED');
    return { id: user };
  },
  async write(request) {
    const requester = await guard.read(request);
    if (request.headers['x-test-csrf'] !== 'ok') throw new ApiFailure('CSRF_INVALID');
    return requester;
  },
};

let directory: string;
let db: SQLite.Database;
let vault: CredentialVault;
let app: FastifyInstance;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'factory-capability-routes-'));
  db = openDatabase(join(directory, 'factory.sqlite'));
  migrate(db);
  db.exec(`INSERT INTO users VALUES ('owner');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('owner-id','owner','github','portal:github.com','42');
    INSERT INTO delegated_grants (id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
      VALUES ('owner-grant','owner','owner-id','github.com','portal','app','ref');
    INSERT INTO management_owner VALUES (1,'github','github.com','42','app');`);
  vault = openCredentialVault(join(directory, 'credentials.sqlite'), randomBytes(32));
  app = Fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } } });
  registerCapabilityRoutes(app, createCapabilityStores({ db, vault, release: 'rev-1' }), guard);
});

afterEach(async () => {
  await app.close();
  vault.close();
  db.close();
  rmSync(directory, { recursive: true });
});

// Every response, a problem or not, forbids caching.
async function inject(options: InjectOptions) {
  const response = await app.inject(options);
  expect(response.headers['cache-control'], `${options.method} ${String(options.url)}`).toBe('no-store');
  return response;
}
const get = (url: string, user?: string) => inject({ method: 'GET', url, headers: user === undefined ? {} : { 'x-test-user': user } });
// Sends as the owner, with the CSRF stand-in unless `csrf` is false.
function send(method: Method, url: string, payload?: object, { csrf = true } = {}) {
  return inject({ method, url, ...(payload && { payload }), headers: { 'x-test-user': 'owner', ...(csrf && { 'x-test-csrf': 'ok' }) } });
}
const post = (url: string, payload: object, options?: { csrf?: boolean }) => send('POST', url, payload, options);
const plannerOf = (page: { items: { id: string; name: string }[] }) => page.items.find((skill) => skill.name === 'factory-planner')!.id;

it('serves the skill store to the owner only, with no-store on every response', async () => {
  const list = await get(skills, 'owner');
  expect(list.statusCode).toBe(200);
  expect(names(list.json())).toEqual(builtIns);
  const planner = plannerOf(list.json());
  const routes: [Method, string, object?][] = [
    ['GET', skills], ['GET', `${skills}/${planner}`], ['GET', `${skills}/${planner}/versions/1`],
    ['POST', skills, { files: md('pdf-tools', 'PDFs') }],
    ['POST', `${skills}/${planner}/versions`, { baseVersion: 1, files: md('factory-planner', 'Mine.') }],
    ['POST', `${skills}/${planner}/duplicate`, { name: 'my-planner' }],
    ['POST', `${skills}/${planner}/archive`, {}], ['POST', `${skills}/${planner}/restore`, {}],
    ['DELETE', `${skills}/${planner}`],
  ];
  for (const [method, url, payload] of routes) {
    const request = { method, url, ...(payload && { payload }) };
    const anonymous = await inject(request);
    expect([anonymous.statusCode, anonymous.json().code], `${method} ${url}`).toEqual([401, 'AUTH_REQUIRED']);
    expect(anonymous.headers['content-type']).toContain('application/problem+json');
    const guest = await inject({ ...request, headers: { 'x-test-user': 'guest', 'x-test-csrf': 'ok' } });
    expect([guest.statusCode, guest.json().code], `${method} ${url}`).toEqual([403, 'ACCESS_DENIED']);
    if (method === 'GET') continue;
    const forged = await inject({ ...request, headers: { 'x-test-user': 'owner' } });
    expect([forged.statusCode, forged.json().code], `${method} ${url}`).toEqual([403, 'CSRF_INVALID']);
  }
  expect(db.prepare("SELECT count(*) FROM management_audit WHERE actor <> 'release'").pluck().get()).toBe(0);
  expect(names((await get(skills, 'owner')).json())).toEqual(builtIns);
});

it('creates, versions, refuses stale edits and reports field errors', async () => {
  expect((await post(skills, { files: md('pdf-tools', 'PDFs') }, { csrf: false })).json().code).toBe('CSRF_INVALID');
  const created = await post(skills, { files: md('pdf-tools', 'PDFs'), note: 'First.' });
  expect(created.statusCode).toBe(201);
  expect(created.json()).toMatchObject({
    version: 1, created: true, detail: { skill: { name: 'pdf-tools', origin: 'owner', latestVersion: 1 } },
  });
  const id = created.json().detail.skill.id as string;
  const taken = await post(skills, { files: md('pdf-tools', 'Again.') });
  expect(taken.statusCode).toBe(409);
  expect(taken.json()).toMatchObject({ code: 'SKILL_NAME_TAKEN', existingId: id });

  const versions = `${skills}/${id}/versions`;
  const unchanged = await post(versions, { baseVersion: 1, files: md('pdf-tools', 'PDFs') });
  expect(unchanged.statusCode).toBe(200);
  expect(unchanged.json()).toMatchObject({ version: 1, created: false, detail: { skill: { latestVersion: 1 } } });
  const edited = await post(versions, { baseVersion: 1, files: md('pdf-tools', 'New'), note: 'Reworded.' });
  expect(edited.statusCode).toBe(201);
  expect(edited.json()).toMatchObject({
    version: 2, created: true, detail: { versions: [{ version: 2, note: 'Reworded.' }, { version: 1, note: 'First.' }] },
  });
  const stale = await post(versions, { baseVersion: 1, files: md('pdf-tools', 'Stale') });
  expect([stale.statusCode, stale.json().code]).toEqual([409, 'SKILL_CHANGED']);
  expect((await post(versions, { baseVersion: 9, files: md('pdf-tools', 'New') })).json().code).toBe('SKILL_CHANGED');
  const invalid = await post(skills, { files: md('Bad', 'x') });
  expect(invalid.statusCode).toBe(422);
  expect(invalid.json()).toMatchObject({ code: 'INVALID_SKILL', fields: [{ field: 'name', code: 'NAME_INVALID' }] });
  expect((await post(skills, { files: [] })).json().code).toBe('INVALID_REQUEST');

  expect((await get(`${skills}/${id}`, 'owner')).json()).toMatchObject({ skill: { latestVersion: 2, description: 'New' } });
  expect((await get(`${versions}/1`, 'owner')).json()).toEqual({
    version: 1, files: md('pdf-tools', 'PDFs'), frontmatter: { name: 'pdf-tools', description: 'PDFs' }, body: 'Body',
  });
  expect((await get(`${versions}/3`, 'owner')).json().code).toBe('NOT_FOUND');
  expect((await get(`${skills}/missing`, 'owner')).json().code).toBe('NOT_FOUND');
  for (const version of ['0', '01', '1234567890', 'x']) {
    expect((await get(`${versions}/${version}`, 'owner')).statusCode, version).toBe(400);
  }
});

it('takes a version of up to 5 MiB as base64 and reports a larger one as a field error', async () => {
  const skillMd = md('big-assets', 'Holds a large file.');
  const limit = 5 * 1024 * 1024 - Buffer.byteLength(skillMd[0]!.text);
  const withData = (bytes: number) => ({ files: [...skillMd, { path: 'data.bin', base64: Buffer.alloc(bytes, 7).toString('base64') }] });
  const created = await post(skills, withData(limit));
  expect(created.statusCode).toBe(201);
  const versions = `${skills}/${created.json().detail.skill.id}/versions`;
  const tooLarge = await post(versions, { baseVersion: 1, ...withData(limit + 1) });
  expect(tooLarge.statusCode).toBe(422);
  expect(tooLarge.json()).toMatchObject({ code: 'INVALID_SKILL', fields: [{ field: 'files', code: 'TOTAL_TOO_LARGE' }] });
  expect((await post(versions, { baseVersion: 1, ...withData(limit - 1) })).statusCode).toBe(201);
  // The body limit still bounds the request: a larger one is refused before it's parsed.
  expect((await post(versions, { baseVersion: 2, ...withData(6.5 * 1024 * 1024) })).json().code).toBe('INVALID_REQUEST');
});

it('duplicates, archives, restores and deletes through the API', async () => {
  const planner = plannerOf((await get(skills, 'owner')).json());
  const copy = await post(`${skills}/${planner}/duplicate`, { name: 'my-planner' });
  expect(copy.statusCode).toBe(201);
  expect(copy.json()).toMatchObject({
    version: 1, created: true,
    detail: { skill: { name: 'my-planner', origin: 'owner' }, versions: [{ note: 'Duplicated from factory-planner v1' }] },
  });
  const id = copy.json().detail.skill.id as string;
  expect((await post(`${skills}/${planner}/duplicate`, { name: 'my-planner' })).json())
    .toMatchObject({ code: 'SKILL_NAME_TAKEN', existingId: id });

  const archived = await post(`${skills}/${id}/archive`, {});
  expect([archived.statusCode, archived.json().skill.archived]).toEqual([200, true]);
  expect(names((await get(`${skills}?archived=true`, 'owner')).json())).toEqual(['my-planner']);
  for (const url of [skills, `${skills}?archived=false`]) expect(names((await get(url, 'owner')).json())).toEqual(builtIns);
  // An empty body may be left out.
  const restored = await send('POST', `${skills}/${id}/restore`);
  expect([restored.statusCode, restored.json().skill.archived]).toEqual([200, false]);
  expect(names((await get(`${skills}?archived=true`, 'owner')).json())).toEqual([]);

  for (const action of ['archive', 'restore']) {
    const refused = await post(`${skills}/${planner}/${action}`, {});
    expect([refused.statusCode, refused.json().code], action).toEqual([409, 'BUILT_IN_READ_ONLY']);
  }
  expect((await post(`${skills}/${planner}/versions`, { baseVersion: 1, files: md('factory-planner', 'Mine.') })).json().code)
    .toBe('BUILT_IN_READ_ONLY');
  expect((await send('DELETE', `${skills}/${planner}`)).json().code).toBe('BUILT_IN_READ_ONLY');
  const deleted = await send('DELETE', `${skills}/${id}`);
  expect([deleted.statusCode, deleted.body]).toEqual([204, '']);
  expect((await get(`${skills}/${id}`, 'owner')).statusCode).toBe(404);
});

it('pages the list by name', async () => {
  const first = (await get(`${skills}?limit=2`, 'owner')).json();
  expect(names(first)).toEqual(builtIns.slice(0, 2));
  expect((await get(`${skills}?limit=2&cursor=${first.nextCursor}`, 'owner')).json())
    .toMatchObject({ items: [{ name: 'factory-reviewer' }], nextCursor: null });
  expect((await get(`${skills}?limit=0`, 'owner')).statusCode).toBe(400);
});

it('never sends a store result that breaks its schema', async () => {
  db.prepare("UPDATE skills SET name = 'Factory Planner' WHERE name = 'factory-planner'").run();
  const response = await get(skills, 'owner');
  expect([response.statusCode, response.json().code]).toEqual([500, 'INTERNAL_ERROR']);
  expect(response.body).not.toContain('Factory Planner');
});
