import { randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type SQLite from 'better-sqlite3';
import Fastify, { type FastifyInstance, type InjectOptions } from 'fastify';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ListingFailure, supportedProtocolVersions, type HttpTransport } from '../capabilities/mcp-listing.js';
import type { AgentGenerator } from '../capabilities/agent-generation.js';
import { createCapabilityStores } from '../capabilities/module.js';
import { createSkillGenerator, type SkillGenerator } from '../capabilities/skill-generation.js';
import { readZipArchive, writeZipArchive } from '../capabilities/zip-archive.js';
import { openCredentialVault, type CredentialVault } from '../slices/identity/credentials.js';
import { migrate } from '../persistence/migrations.js';
import { openDatabase } from '../persistence/open.js';
import type { CloudEvent } from '../tasks/cloud-launch.js';
import { registerCapabilityRoutes, type CapabilityGuard } from './capability-routes.js';
import { ApiFailure } from './problems.js';

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';
interface SendOptions { csrf?: boolean; user?: string }
interface Tool { serverId: string; name: string }

const skills = '/api/settings/skills';
const servers = '/api/settings/mcp-servers';
const loadouts = '/api/copilot/default-loadouts';
const builtIns = ['factory-implementer', 'factory-merger', 'factory-planner', 'factory-reviewer', 'factory-visual-evidence'];
const md = (name: string, description: string) =>
  [{ path: 'SKILL.md', text: `---\nname: ${name}\ndescription: ${description}\n---\nBody` }];
const names = (page: { items: { name: string }[] }) => page.items.map((item) => item.name);
const local = { transport: 'local', settings: { command: 'npx', args: ['-y', '@acme/docs-mcp'], env: {} } };
const remote = (url: string, headers: Record<string, string> = {}) => ({ transport: 'http', settings: { url, headers } });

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

// Answers the MCP handshake, then lists `server.tools` on one page. Records the headers of every request.
function scripted() {
  const server = { tools: [] as unknown[], headers: [] as Record<string, string>[] };
  const transport: HttpTransport = async ({ headers, body }) => {
    server.headers.push(headers);
    const { id, method } = JSON.parse(body) as { id?: number; method: string };
    if (id === undefined) return { status: 202, headers: {}, body: '' };
    const result = method === 'initialize'
      ? { protocolVersion: supportedProtocolVersions[0], capabilities: {} } : { tools: server.tools };
    return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id, result }) };
  };
  return { server, transport };
}

let directory: string;
let db: SQLite.Database;
let vault: CredentialVault;
let app: FastifyInstance;
// Every tool listing goes through `transport`, which a test scripts, so nothing reaches the network.
let transport: HttpTransport;
// The body of every response, so a test can check everything that was ever sent.
let received: string[];
let generate: ReturnType<typeof vi.fn>;
let generateAgent: ReturnType<typeof vi.fn>;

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
  transport = async () => {
    throw new Error('No MCP server is scripted.');
  };
  received = [];
  generate = vi.fn(async () => '---\nname: generated-skill\ndescription: Generated\n---\nBody');
  generateAgent = vi.fn(async () => '---\nname: generated-agent\ndescription: Generated agent\nphase: review\nmodel: factory-default\n---\nBody');
  app = Fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } } });
  const stores = createCapabilityStores({ db, vault, release: 'rev-1', transport: (request) => transport(request) });
  registerCapabilityRoutes(app, stores, guard, generate as SkillGenerator, generateAgent as AgentGenerator);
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
  received.push(response.body);
  return response;
}
const get = (url: string, user?: string) => inject({ method: 'GET', url, headers: user === undefined ? {} : { 'x-test-user': user } });
// Sends as the owner unless `user` names another requester, with the CSRF stand-in unless `csrf` is false.
function send(method: Method, url: string, payload?: object, { csrf = true, user = 'owner' }: SendOptions = {}) {
  return inject({ method, url, ...(payload && { payload }), headers: { 'x-test-user': user, ...(csrf && { 'x-test-csrf': 'ok' }) } });
}
const post = (url: string, payload: object, options?: SendOptions) => send('POST', url, payload, options);
const put = (url: string, payload: object, options?: SendOptions) => send('PUT', url, payload, options);
const plannerOf = (page: { items: { id: string; name: string }[] }) => page.items.find((skill) => skill.name === 'factory-planner')!.id;
const factoryOf = (page: { items: { id: string; name: string }[] }) =>
  page.items.find((server) => server.name === 'software-factory')!.id;

it('generates a validated proposal without writing a skill', async () => {
  const before = (await get(skills, 'owner')).json().items.length;
  const response = await post(`${skills}/generate`, { description: 'Help review TypeScript pull requests.' });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({
    skillMd: '---\nname: generated-skill\ndescription: Generated\n---\nBody',
  });
  expect(generate).toHaveBeenCalledExactlyOnceWith(
    { id: 'owner' }, 'Help review TypeScript pull requests.', expect.any(AbortSignal),
  );
  expect((await get(skills, 'owner')).json().items).toHaveLength(before);
});

it('validates model output through the route and persists only the explicitly saved edit', async () => {
  let output = '```markdown\n---\nname: generated-skill\ndescription: Generated\n---\nBody\n```';
  const stop = vi.fn(async () => {});
  const generator = createSkillGenerator({
    token: async () => 'fixture',
    create: async () => ({
      start: async () => {},
      forceStop: stop,
      getAuthStatus: async () => ({ isAuthenticated: true, authType: 'token' }),
      listModels: async () => [],
      createSession: async () => {
        let emit: (event: CloudEvent) => void;
        return {
          on(handler) { emit = handler; return () => {}; },
          async send() {
            queueMicrotask(() => {
              emit({ type: 'assistant.message', data: { originatingMessageId: 'message', content: output, toolRequests: [] } });
              emit({ type: 'session.idle', data: {} });
            });
            return 'message';
          },
        };
      },
    }),
  });
  generate.mockImplementation(generator);
  const before = (await get(skills, 'owner')).json().items;
  const proposal = await post(`${skills}/generate`, { description: 'Make a useful skill' });
  expect(proposal.statusCode).toBe(200);
  expect((await get(skills, 'owner')).json().items).toEqual(before);
  const edited = `${proposal.json().skillMd}\nReviewed by the owner.`;
  const saved = await post(skills, { files: [{ path: 'SKILL.md', text: edited }] });
  expect(saved.statusCode).toBe(201);
  const id = saved.json().detail.skill.id as string;
  const version = await get(`${skills}/${id}/versions/1`, 'owner');
  expect(version.json().files).toEqual([{ path: 'SKILL.md', text: edited }]);

  output = '---\nname: Bad Name\ndescription: Invalid\n---\nBody';
  const invalid = await post(`${skills}/generate`, { description: 'Make another skill' });
  expect(invalid.statusCode).toBe(422);
  expect(invalid.json()).toMatchObject({ code: 'INVALID_SKILL', fields: [{ field: 'name', code: 'NAME_INVALID' }] });
  expect((await get(skills, 'owner')).json().items).toHaveLength(before.length + 1);
  expect(stop).toHaveBeenCalledTimes(2);
});

it('requires owner authentication and CSRF before generating, and validates the description shape', async () => {
  expect((await post(`${skills}/generate`, { description: 'Useful skill' }, { user: 'owner', csrf: false })).json().code)
    .toBe('CSRF_INVALID');
  expect((await inject({ method: 'POST', url: `${skills}/generate`, payload: { description: 'Useful skill' } })).json().code)
    .toBe('AUTH_REQUIRED');
  expect((await post(`${skills}/generate`, { description: 'Useful skill' }, { user: 'guest' })).json().code)
    .toBe('ACCESS_DENIED');
  for (const description of ['', ' \n\t ', 'x'.repeat(8_001)]) {
    expect((await post(`${skills}/generate`, { description })).json().code).toBe('INVALID_REQUEST');
  }
  expect(generate).not.toHaveBeenCalled();
});

it('aborts generation when the client closes the response connection', async () => {
  const entered = Promise.withResolvers<AbortSignal>();
  generate.mockImplementationOnce((_requester, _description, signal: AbortSignal) => {
    entered.resolve(signal);
    return new Promise<string>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const request = httpRequest(`${origin}${skills}/generate`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-test-user': 'owner',
      'x-test-csrf': 'ok',
    },
  });
  request.on('error', () => {});
  request.end(JSON.stringify({ description: 'Useful skill' }));
  const signal = await entered.promise;
  request.destroy();
  await vi.waitFor(() => expect(signal.aborted).toBe(true));
});

it('returns generation problems without persisting or leaking provider text', async () => {
  generate.mockRejectedValueOnce(new ApiFailure('INVALID_SKILL', undefined, [
    { field: 'name', code: 'NAME_INVALID' },
  ]));
  const invalid = await post(`${skills}/generate`, { description: 'Useful skill' });
  expect(invalid.statusCode).toBe(422);
  expect(invalid.json()).toMatchObject({ code: 'INVALID_SKILL', fields: [{ field: 'name', code: 'NAME_INVALID' }] });
  generate.mockRejectedValueOnce(new ApiFailure('PROVIDER_ERROR'));
  const provider = await post(`${skills}/generate`, { description: 'Useful skill' });
  expect(provider.statusCode).toBe(502);
  expect(provider.json().code).toBe('PROVIDER_ERROR');
  expect(received.join('')).not.toContain('private provider detail');
  expect((await get(skills, 'owner')).json().items.every(({ name }: { name: string }) => name !== 'generated-skill')).toBe(true);
});

it('returns CAPABILITY_UNAVAILABLE when skill generation is not configured', async () => {
  const unconfigured = Fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } } });
  const stores = createCapabilityStores({ db, vault, release: 'rev-1', transport: (request) => transport(request) });
  registerCapabilityRoutes(unconfigured, stores, guard);
  try {
    const response = await unconfigured.inject({
      method: 'POST',
      url: `${skills}/generate`,
      payload: { description: 'Help review TypeScript pull requests.' },
      headers: { 'x-test-user': 'owner', 'x-test-csrf': 'ok' },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().code).toBe('CAPABILITY_UNAVAILABLE');
  } finally {
    await unconfigured.close();
  }
});

it('serves the skill and MCP server stores to the owner only, with no-store on every response', async () => {
  const list = await get(skills, 'owner');
  expect(list.statusCode).toBe(200);
  expect(names(list.json())).toEqual(builtIns);
  const planner = plannerOf(list.json());
  const factory = factoryOf((await get(servers, 'owner')).json());
  const routes: [Method, string, object?][] = [
    ['GET', skills], ['GET', `${skills}/${planner}`], ['GET', `${skills}/${planner}/versions/1`],
    ['POST', skills, { files: md('pdf-tools', 'PDFs') }],
    ['POST', `${skills}/${planner}/versions`, { baseVersion: 1, files: md('factory-planner', 'Mine.') }],
    ['POST', `${skills}/${planner}/duplicate`, { name: 'my-planner' }],
    ['POST', `${skills}/${planner}/archive`, {}], ['POST', `${skills}/${planner}/restore`, {}],
    ['DELETE', `${skills}/${planner}`],
    ['GET', servers], ['GET', `${servers}/${factory}`], ['POST', servers, { name: 'docs', ...local }],
    ['POST', `${servers}/${factory}/versions`, { baseVersion: 1, ...local }],
    ['POST', `${servers}/import`, { json: '{}', dryRun: true }],
    ['PUT', `${servers}/${factory}/secrets/TOKEN`, { value: 'x' }], ['DELETE', `${servers}/${factory}/secrets/TOKEN`],
    ['POST', `${servers}/${factory}/secrets/TOKEN/confirm`, {}], ['POST', `${servers}/${factory}/tool-listing`, {}],
    ['POST', `${servers}/${factory}/tool-listings/listing-1/accept`, {}],
    ['POST', `${servers}/${factory}/archive`, {}], ['POST', `${servers}/${factory}/restore`, {}],
    ['DELETE', `${servers}/${factory}`],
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
  expect(names((await get(servers, 'owner')).json())).toEqual(['software-factory']);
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

it('serves factory-managed agents and full CRUD, duplicate, generate, and delete for custom agents', async () => {
  const agentsUrl = '/api/settings/agents';
  const listed = await get(agentsUrl, 'owner');
  expect(listed.statusCode).toBe(200);
  expect(names(listed.json())).toEqual(['planner', 'implementer', 'reviewer', 'merger']);
  const plannerId = listed.json().items[0].id as string;

  // Factory defaults are read-only and non-removable.
  expect((await send('DELETE', `${agentsUrl}/${plannerId}`)).json().code).toBe('BUILT_IN_READ_ONLY');
  expect((await post(`${agentsUrl}/${plannerId}/versions`, {
    baseVersion: 1,
    agentMd: '---\nname: planner\ndescription: Changed\nphase: planning\n---\nBody',
  })).json().code).toBe('BUILT_IN_READ_ONLY');

  // Generate with AI returns a validated proposal without saving.
  const generated = await post(`${agentsUrl}/generate`, { description: 'Review security boundaries.' });
  expect(generated.statusCode).toBe(200);
  expect(generated.json().agentMd).toContain('name: generated-agent');

  // Create, read detail & version, edit, duplicate, and delete a custom agent.
  const customMd = '---\nname: security-auditor\ndescription: Audits auth\nphase: review\nmodel: factory-default\n---\nCheck tokens.';
  const created = await post(agentsUrl, { agentMd: customMd, note: 'Initial commit' });
  expect(created.statusCode).toBe(201);
  const customId = created.json().detail.agent.id as string;

  expect((await get(`${agentsUrl}/${customId}`, 'owner')).statusCode).toBe(200);
  expect((await get(`${agentsUrl}/${customId}/versions/1`, 'owner')).json()).toMatchObject({
    version: 1,
    frontmatter: { name: 'security-auditor', phase: 'review', model: null },
  });

  const same = await post(`${agentsUrl}/${customId}/versions`, { baseVersion: 1, agentMd: customMd });
  expect(same.statusCode).toBe(200);
  expect(same.json().created).toBe(false);

  const edited = await post(`${agentsUrl}/${customId}/versions`, {
    baseVersion: 1,
    agentMd: `${customMd}\nCheck vault writes.`,
    note: 'Add vault rule',
  });
  expect(edited.statusCode).toBe(201);
  expect(edited.json().version).toBe(2);

  const dup = await post(`${agentsUrl}/${plannerId}/duplicate`, { name: 'my-planner' });
  expect(dup.statusCode).toBe(201);
  expect(dup.json().detail.agent).toMatchObject({ name: 'my-planner', origin: 'owner', sourceAgent: 'planner', model: null });

  expect((await send('DELETE', `${agentsUrl}/${customId}`)).statusCode).toBe(204);
  expect((await get(`${agentsUrl}/${customId}`, 'owner')).statusCode).toBe(404);

  // Unconfigured generator returns CAPABILITY_UNAVAILABLE.
  const unconfigured = Fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } } });
  const stores = createCapabilityStores({ db, vault, release: 'rev-1', transport: (request) => transport(request) });
  registerCapabilityRoutes(unconfigured, stores, guard);
  try {
    const res = await unconfigured.inject({
      method: 'POST',
      url: `${agentsUrl}/generate`,
      payload: { description: 'Review SQL.' },
      headers: { 'x-test-user': 'owner', 'x-test-csrf': 'ok' },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('CAPABILITY_UNAVAILABLE');
  } finally {
    await unconfigured.close();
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
  const second = (await get(`${skills}?limit=2&cursor=${first.nextCursor}`, 'owner')).json();
  expect(second).toMatchObject({ items: [{ name: 'factory-planner' }, { name: 'factory-reviewer' }], nextCursor: expect.any(String) });
  expect((await get(`${skills}?limit=2&cursor=${second.nextCursor}`, 'owner')).json())
    .toMatchObject({ items: [{ name: 'factory-visual-evidence' }], nextCursor: null });
  expect((await get(`${skills}?limit=0`, 'owner')).statusCode).toBe(400);
});

it('never sends a store result that breaks its schema', async () => {
  db.prepare("UPDATE skills SET name = 'Factory Planner' WHERE name = 'factory-planner'").run();
  const response = await get(skills, 'owner');
  expect([response.statusCode, response.json().code]).toEqual([500, 'INTERNAL_ERROR']);
  expect(response.body).not.toContain('Factory Planner');
});

it('creates and versions MCP servers, refusing taken names, stale bases, invalid definitions and the built-in', async () => {
  const docs = { name: 'docs', ...local };
  expect((await post(servers, docs, { csrf: false })).json().code).toBe('CSRF_INVALID');
  const created = await post(servers, { ...docs, note: 'First.' });
  expect(created.statusCode).toBe(201);
  expect(created.json()).toMatchObject({
    version: 1, created: true, detail: { server: { name: 'docs', origin: 'owner', transport: 'local', latestVersion: 1 } },
  });
  const id = created.json().detail.server.id as string;
  const taken = await post(servers, docs);
  expect(taken.statusCode).toBe(409);
  expect(taken.json()).toMatchObject({ code: 'SERVER_NAME_TAKEN', existingId: id });
  const invalid = await post(servers, { ...docs, name: 'Bad' });
  expect(invalid.statusCode).toBe(422);
  expect(invalid.json()).toMatchObject({ code: 'INVALID_SERVER', fields: [{ field: 'name', code: 'NAME_INVALID' }] });
  expect((await post(servers, { ...docs, transport: 'builtin' })).json().code).toBe('INVALID_REQUEST');

  const versions = `${servers}/${id}/versions`;
  const unchanged = await post(versions, { baseVersion: 1, ...local });
  expect(unchanged.statusCode).toBe(200);
  expect(unchanged.json()).toMatchObject({ version: 1, created: false, detail: { server: { latestVersion: 1 } } });
  const edited = await post(versions, { baseVersion: 1, ...local, timeoutMs: 30_000, note: 'Faster.' });
  expect(edited.statusCode).toBe(201);
  expect(edited.json()).toMatchObject({
    version: 2, created: true,
    detail: { versions: [{ version: 2, timeoutMs: 30_000, note: 'Faster.' }, { version: 1, timeoutMs: 60_000, note: 'First.' }] },
  });
  const stale = await post(versions, { baseVersion: 1, ...local });
  expect([stale.statusCode, stale.json().code]).toEqual([409, 'SERVER_CHANGED']);
  const hasty = await post(versions, { baseVersion: 2, ...local, timeoutMs: 999 });
  expect(hasty.statusCode).toBe(422);
  expect(hasty.json()).toMatchObject({ code: 'INVALID_SERVER', fields: [{ field: 'timeoutMs', code: 'TIMEOUT_INVALID' }] });
  const factory = factoryOf((await get(servers, 'owner')).json());
  const builtIn = await post(`${servers}/${factory}/versions`, { baseVersion: 1, ...local });
  expect([builtIn.statusCode, builtIn.json().code]).toEqual([409, 'BUILT_IN_READ_ONLY']);

  expect((await get(`${servers}/${id}`, 'owner')).json())
    .toMatchObject({ server: { latestVersion: 2 }, references: { defaultLoadouts: 0 } });
  expect((await get(`${servers}/missing`, 'owner')).json().code).toBe('NOT_FOUND');
});

it('archives, restores and deletes MCP servers, but never the built-in or a server a loadout uses', async () => {
  const factory = factoryOf((await get(servers, 'owner')).json());
  const id = (await post(servers, { name: 'docs', ...local, declaredTools: [{ name: 'search' }] })).json().detail.server.id as string;
  const archived = await post(`${servers}/${id}/archive`, {});
  expect([archived.statusCode, archived.json().server.archived]).toEqual([200, true]);
  expect(names((await get(`${servers}?archived=true`, 'owner')).json())).toEqual(['docs']);
  for (const url of [servers, `${servers}?archived=false`]) {
    expect(names((await get(url, 'owner')).json()), url).toEqual(['software-factory']);
  }
  // An empty body may be left out.
  const restored = await send('POST', `${servers}/${id}/restore`);
  expect([restored.statusCode, restored.json().server.archived]).toEqual([200, false]);
  const first = (await get(`${servers}?limit=1`, 'owner')).json();
  expect(names(first)).toEqual(['docs']);
  expect((await get(`${servers}?limit=1&cursor=${first.nextCursor}`, 'owner')).json())
    .toMatchObject({ items: [{ name: 'software-factory' }], nextCursor: null });
  expect((await get(`${servers}?archived=yes`, 'owner')).statusCode).toBe(400);

  for (const action of ['archive', 'restore']) {
    const refused = await post(`${servers}/${factory}/${action}`, {});
    expect([refused.statusCode, refused.json().code], action).toEqual([409, 'BUILT_IN_READ_ONLY']);
  }
  expect((await put(`${servers}/${factory}/secrets/TOKEN`, { value: 'x' })).json().code).toBe('BUILT_IN_READ_ONLY');
  expect((await send('DELETE', `${servers}/${factory}`)).json().code).toBe('BUILT_IN_READ_ONLY');

  // A server a default loadout uses stays until the loadout drops it.
  const defaults = (await get(loadouts, 'owner')).json();
  defaults.roles.implementer.tools.push({ serverId: id, name: 'search' });
  const saved = await put(loadouts, defaults);
  expect(saved.statusCode).toBe(200);
  expect((await get(`${servers}/${id}`, 'owner')).json().references).toEqual({ defaultLoadouts: 1 });
  const inUse = await send('DELETE', `${servers}/${id}`);
  expect([inUse.statusCode, inUse.json().code]).toEqual([409, 'SERVER_IN_USE']);
  const dropped = saved.json();
  dropped.roles.implementer.tools = dropped.roles.implementer.tools.filter((tool: Tool) => tool.serverId !== id);
  expect((await put(loadouts, dropped)).statusCode).toBe(200);
  const deleted = await send('DELETE', `${servers}/${id}`);
  expect([deleted.statusCode, deleted.body]).toEqual([204, '']);
  expect((await get(`${servers}/${id}`, 'owner')).statusCode).toBe(404);
});

it('imports, sets and confirms secrets without ever echoing a value', async () => {
  const json = JSON.stringify({
    mcpServers: { sentry: { url: 'https://mcp.sentry.dev/mcp', headers: { Authorization: 'Bearer sk-1' } } },
  });
  const dry = await post(`${servers}/import`, { json, dryRun: true });
  expect(dry.statusCode).toBe(200);
  expect(dry.json()).toEqual({
    servers: [{
      name: 'sentry', transport: 'http', target: 'https://mcp.sentry.dev', references: ['AUTHORIZATION'],
      literalSecrets: [{ kind: 'header', key: 'Authorization', secretName: 'AUTHORIZATION' }], declaredTools: [], conflict: false,
    }],
    created: [],
  });
  expect(names((await get(servers, 'owner')).json())).toEqual(['software-factory']);
  const imported = await post(`${servers}/import`, { json, dryRun: false });
  expect(imported.statusCode).toBe(200);
  const id = imported.json().created[0] as string;
  expect(names((await get(servers, 'owner')).json())).toEqual(['sentry', 'software-factory']);
  const again = await post(`${servers}/import`, { json, dryRun: false });
  expect(again.statusCode).toBe(409);
  expect(again.json()).toMatchObject({ code: 'SERVER_NAME_TAKEN', existingId: id });
  const insecure = JSON.stringify({
    mcpServers: { tracker: { url: 'http://tracker.example/mcp', headers: { Authorization: 'Bearer sk-1' } } },
  });
  const refused = await post(`${servers}/import`, { json: insecure, dryRun: true });
  expect(refused.statusCode).toBe(422);
  expect(refused.json()).toMatchObject({ code: 'INVALID_SERVER', fields: [{ field: 'servers.tracker.url', code: 'URL_INVALID' }] });

  const detailUrl = `${servers}/${id}`;
  const secret = `${detailUrl}/secrets/AUTHORIZATION`;
  expect((await get(detailUrl, 'owner')).json()).toMatchObject({
    server: { name: 'sentry', incomplete: false, secrets: { total: 1, ready: 1 } },
    versions: [{ settings: { url: 'https://mcp.sentry.dev/mcp', headers: { Authorization: '${AUTHORIZATION}' } } }],
    secrets: [{ name: 'AUTHORIZATION', state: 'set', referenced: true, confirmedTarget: 'https://mcp.sentry.dev' }],
  });
  const set = await put(secret, { value: 'Bearer sk-2' });
  expect([set.statusCode, set.body]).toEqual([204, '']);
  const detail = await get(detailUrl, 'owner');
  expect(detail.json().secrets).toMatchObject([{ name: 'AUTHORIZATION', state: 'set' }]);
  expect(detail.body).not.toContain('sk-');
  expect((await put(`${detailUrl}/secrets/lower`, { value: 'x' })).statusCode).toBe(400);
  const control = await put(secret, { value: 'a\u0000b' });
  expect(control.statusCode).toBe(422);
  expect(control.json()).toMatchObject({ code: 'INVALID_SERVER', fields: [{ field: 'value', code: 'TEXT_INVALID' }] });
  // The secret goes into a header, which can't hold a line break.
  const multiline = await put(secret, { value: 'a\nb' });
  expect(multiline.statusCode).toBe(422);
  expect(multiline.json()).toMatchObject({ code: 'INVALID_SERVER', fields: [{ field: 'value', code: 'HEADER_INVALID' }] });
  const unreferenced = await put(`${detailUrl}/secrets/TOKEN`, { value: 'x' });
  expect(unreferenced.json()).toMatchObject({ code: 'INVALID_SERVER', fields: [{ field: 'name', code: 'SECRET_NOT_REFERENCED' }] });

  // A version that moves the server to another origin needs the secret confirmed for it.
  const moved = await post(`${detailUrl}/versions`, {
    baseVersion: 1, ...remote('https://mcp.sentry.io/mcp', { Authorization: '${AUTHORIZATION}' }),
  });
  expect(moved.statusCode).toBe(201);
  expect(moved.json().detail).toMatchObject({
    server: { incomplete: true },
    secrets: [{ name: 'AUTHORIZATION', state: 'unconfirmed', confirmedTarget: 'https://mcp.sentry.dev' }],
  });
  const confirmed = await post(`${secret}/confirm`, {});
  expect([confirmed.statusCode, confirmed.body]).toEqual([204, '']);
  expect((await get(detailUrl, 'owner')).json()).toMatchObject({
    server: { incomplete: false }, secrets: [{ name: 'AUTHORIZATION', state: 'set', confirmedTarget: 'https://mcp.sentry.io' }],
  });
  const deleted = await send('DELETE', secret);
  expect([deleted.statusCode, deleted.body]).toEqual([204, '']);
  expect((await get(detailUrl, 'owner')).json()).toMatchObject({
    server: { incomplete: true }, secrets: [{ name: 'AUTHORIZATION', state: 'unset', confirmedTarget: null }],
  });
  for (const missing of [await send('DELETE', secret), await post(`${secret}/confirm`, {})]) {
    expect([missing.statusCode, missing.json().code]).toEqual([404, 'NOT_FOUND']);
  }

  // No response, error or not, and no audit row ever held a value.
  expect(received.filter((body) => body.includes('sk-'))).toEqual([]);
  expect(JSON.stringify(db.prepare('SELECT * FROM management_audit').all())).not.toContain('sk-');
});

it('lists through the injected transport, then accepts the listing', async () => {
  const { server, transport: answer } = scripted();
  transport = answer;
  const id = (await post(servers, { name: 'sentry', ...remote('https://mcp.sentry.dev/mcp', { Authorization: 'Bearer ${TOKEN}' }) }))
    .json().detail.server.id as string;
  const listing = `${servers}/${id}/tool-listing`;
  const notReady = await post(listing, {});
  expect(notReady.statusCode).toBe(409);
  expect(notReady.json()).toMatchObject({ code: 'SECRET_NOT_READY', fields: [{ field: 'TOKEN', code: 'UNSET' }] });
  expect((await put(`${servers}/${id}/secrets/TOKEN`, { value: 'abc' })).statusCode).toBe(204);

  server.tools = [{ name: 'get_issue', description: 'Gets an issue.' }];
  const listed = await post(listing, {});
  expect(listed.statusCode).toBe(200);
  expect(listed.json()).toMatchObject({
    acceptedAt: null, target: 'https://mcp.sentry.dev', source: 'listed', tools: [{ name: 'get_issue' }],
    changes: { added: ['get_issue'], removed: [], changed: [] },
  });
  // The secret goes to the server it's set for, in each request of the listing.
  expect(server.headers.map((headers) => headers['Authorization'])).toEqual(['Bearer abc', 'Bearer abc', 'Bearer abc']);
  const accept = (listingId: string) => post(`${servers}/${id}/tool-listings/${listingId}/accept`, {});
  const accepted = await accept(listed.json().id);
  expect(accepted.statusCode).toBe(200);
  expect(accepted.json()).toMatchObject({
    server: { tools: { count: 1, source: 'listed' }, reviewPending: false },
    acceptedListing: { id: listed.json().id }, pendingListing: null,
  });
  expect(accepted.json().acceptedListing.tools[0].definitionHash).toMatch(/^[0-9a-f]{64}$/);

  // A newer listing supersedes an older one, which can't be accepted any more.
  server.tools = [{ name: 'get_issue', description: 'Gets one issue.' }, { name: 'list_issues' }];
  const relisted = await post(listing, {});
  expect(relisted.json().changes).toEqual({ added: ['list_issues'], removed: [], changed: ['get_issue'] });
  const superseded = await accept(listed.json().id);
  expect([superseded.statusCode, superseded.json().code]).toEqual([409, 'LISTING_SUPERSEDED']);
  expect((await accept('missing')).json().code).toBe('NOT_FOUND');
  expect((await accept(relisted.json().id)).json()).toMatchObject({ server: { tools: { count: 2 } }, pendingListing: null });

  const docs = (await post(servers, { name: 'docs', ...local })).json().detail.server.id as string;
  const unsupported = await post(`${servers}/${docs}/tool-listing`, {});
  expect(unsupported.statusCode).toBe(409);
  expect(unsupported.json()).toMatchObject({
    code: 'CAPABILITY_UNAVAILABLE', fields: [{ field: 'transport', code: 'LISTING_UNSUPPORTED' }],
  });
  transport = async () => {
    throw new ListingFailure('TIMEOUT');
  };
  const timedOut = await post(listing, {});
  expect(timedOut.statusCode).toBe(503);
  expect(timedOut.json()).toMatchObject({ code: 'TEMPORARILY_UNAVAILABLE', fields: [{ field: 'listing', code: 'TIMEOUT' }] });
  transport = async () => ({ status: 401, headers: {}, body: '' });
  const refused = await post(listing, {});
  expect(refused.statusCode).toBe(502);
  expect(refused.json()).toMatchObject({ code: 'PROVIDER_ERROR', fields: [{ field: 'listing', code: 'AUTH_FAILED' }] });
});

it('refuses the listing of a server that moved to another target while it was listed', async () => {
  const { server, transport: answer } = scripted();
  server.tools = [{ name: 'get_issue' }];
  const requested = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  // Holds every reply until the test lets them through.
  transport = async (request) => {
    requested.resolve();
    await release.promise;
    return answer(request);
  };
  const id = (await post(servers, { name: 'sentry', ...remote('https://mcp.sentry.dev/mcp') })).json().detail.server.id as string;
  const listing = post(`${servers}/${id}/tool-listing`, {});
  await requested.promise;
  expect((await post(`${servers}/${id}/versions`, { baseVersion: 1, ...remote('https://mcp.sentry.io/mcp') })).statusCode).toBe(201);
  release.resolve();
  const changed = await listing;
  expect([changed.statusCode, changed.json().code]).toEqual([409, 'SERVER_CHANGED']);
  expect(server.headers).toHaveLength(3);
  expect((await get(`${servers}/${id}`, 'owner')).json()).toMatchObject({ pendingListing: null, acceptedListing: null });
});

it('keeps default loadouts per requester and previews them', async () => {
  // Defaults are stored against the requester's user.
  db.exec("INSERT INTO users VALUES ('guest')");
  const mine = (await get(loadouts, 'guest')).json();
  expect(mine.version).toBe(0);
  expect(mine.roles.planner.tools.map((tool: Tool) => tool.name))
    .toEqual(['ask_owner', 'get_run_context', 'report_finding', 'submit_plan']);
  const saved = await put(loadouts, mine, { user: 'guest' });
  expect([saved.statusCode, saved.json().version]).toEqual([200, 1]);
  const owners = (await get(loadouts, 'owner')).json();
  expect(owners.version).toBe(0);
  expect((await get(`${loadouts}/preview`, 'guest')).json().roles.planner.ready).toBe(true);

  // The owner's defaults and preview are their own.
  owners.roles.planner.tools = owners.roles.planner.tools.filter((tool: Tool) => tool.name !== 'report_finding');
  expect((await put(loadouts, owners)).json().version).toBe(1);
  const plannerTools = async (user: string) =>
    (await get(`${loadouts}/preview`, user)).json().roles.planner.tools.map((tool: Tool) => tool.name);
  expect(await plannerTools('owner')).not.toContain('report_finding');
  expect(await plannerTools('guest')).toContain('report_finding');
  expect((await get(loadouts, 'guest')).json()).toEqual(saved.json());

  const current = saved.json();
  const stale = await put(loadouts, mine, { user: 'guest' });
  expect([stale.statusCode, stale.json().code]).toEqual([409, 'SETTINGS_CHANGED']);
  const withoutContext = structuredClone(current);
  withoutContext.roles.planner.tools = withoutContext.roles.planner.tools.filter((tool: Tool) => tool.name !== 'get_run_context');
  const required = await put(loadouts, withoutContext, { user: 'guest' });
  expect(required.statusCode).toBe(422);
  expect(required.json()).toMatchObject({ code: 'REQUIRED_TOOL', fields: [{ field: 'roles.planner.tools', code: 'GET_RUN_CONTEXT' }] });
  const unknown = structuredClone(current);
  unknown.roles.reviewer.skills.push('missing');
  const invalid = await put(loadouts, unknown, { user: 'guest' });
  expect(invalid.statusCode).toBe(422);
  expect(invalid.json()).toMatchObject({
    code: 'INVALID_LOADOUT', fields: [{ field: 'roles.reviewer.skills[1]', code: 'SKILL_UNKNOWN' }],
  });
  // A tool chosen twice is refused with the request, before the store sees it.
  const twice = structuredClone(current);
  twice.roles.planner.tools.push(twice.roles.planner.tools[0]);
  const duplicate = await put(loadouts, twice, { user: 'guest' });
  expect([duplicate.statusCode, duplicate.json().code]).toEqual([400, 'INVALID_REQUEST']);
  expect((await get(loadouts, 'guest')).json()).toEqual(current);

  // Any signed-in requester has defaults, and a write still needs the CSRF stand-in.
  for (const url of [loadouts, `${loadouts}/preview`]) {
    const anonymous = await get(url);
    expect([anonymous.statusCode, anonymous.json().code], url).toEqual([401, 'AUTH_REQUIRED']);
  }
  expect((await inject({ method: 'PUT', url: loadouts, payload: current })).json().code).toBe('AUTH_REQUIRED');
  const forged = await put(loadouts, current, { user: 'guest', csrf: false });
  expect([forged.statusCode, forged.json().code]).toEqual([403, 'CSRF_INVALID']);
});

it('caps request bodies at 1.5 MiB on an import and at 256 KiB on every other server and loadout route', async () => {
  const factory = factoryOf((await get(servers, 'owner')).json());
  const defaults = (await get(loadouts, 'guest')).json();
  const routes: [Method, string, object, number][] = [
    ['POST', `${servers}/import`, { json: '{}', dryRun: true }, 1.5 * 1024 * 1024],
    ['POST', servers, { name: 'docs', ...local }, 256 * 1024],
    ['POST', `${servers}/${factory}/versions`, { baseVersion: 1, ...local }, 256 * 1024],
    ['PUT', `${servers}/${factory}/secrets/TOKEN`, { value: 'x' }, 256 * 1024],
    ['DELETE', `${servers}/${factory}/secrets/TOKEN`, {}, 256 * 1024],
    ['POST', `${servers}/${factory}/secrets/TOKEN/confirm`, {}, 256 * 1024],
    ['POST', `${servers}/${factory}/tool-listing`, {}, 256 * 1024],
    ['POST', `${servers}/${factory}/tool-listings/listing-1/accept`, {}, 256 * 1024],
    ['POST', `${servers}/${factory}/archive`, {}, 256 * 1024],
    ['POST', `${servers}/${factory}/restore`, {}, 256 * 1024],
    ['DELETE', `${servers}/${factory}`, {}, 256 * 1024],
    ['PUT', loadouts, { ...defaults, version: 1 }, 256 * 1024],
  ];
  // Each body is valid JSON, padded with whitespace to `bytes`. The guest's body within the limit is parsed and validated, then
  // refused by the store, which writes nothing: by the owner check, or for loadouts, by the stale version.
  for (const [method, url, payload, limit] of routes) {
    const sized = (bytes: number) => {
      const text = JSON.stringify(payload);
      return inject({
        method, url, payload: text + ' '.repeat(bytes - Buffer.byteLength(text)),
        headers: { 'content-type': 'application/json', 'x-test-user': 'guest', 'x-test-csrf': 'ok' },
      });
    };
    const within = await sized(limit);
    expect([within.statusCode, within.json().code], `${method} ${url}`)
      .toEqual(url === loadouts ? [409, 'SETTINGS_CHANGED'] : [403, 'ACCESS_DENIED']);
    const over = await sized(limit + 1);
    expect([over.statusCode, over.json().code], `${method} ${url}`).toEqual([400, 'INVALID_REQUEST']);
  }
  expect(db.prepare("SELECT count(*) FROM management_audit WHERE actor <> 'release'").pluck().get()).toBe(0);
});

it('serves full plugin lifecycle routes (CRUD, .zip import/export, inline secrets, PLUGIN_OWNED lock) to the owner only', async () => {
  const pluginsUrl = '/api/settings/plugins';

  expect((await inject({ method: 'GET', url: pluginsUrl })).statusCode).toBe(401);
  expect((await inject({ method: 'GET', url: pluginsUrl, headers: { 'x-test-user': 'guest' } })).statusCode).toBe(403);
  expect((await post(pluginsUrl, { name: 'demo', files: [{ path: 'docs/a.md', text: 'hi' }] }, { csrf: false })).statusCode).toBe(403);

  const created = await post(pluginsUrl, {
    name: 'release-kit',
    description: 'Release workflow plugin',
    files: [
      { path: 'com.github.copilot/agents/planner.md', text: '# Planner\n' },
      { path: 'skills/semver/SKILL.md', text: '---\nname: semver\ndescription: Bump semver\n---\nBody\n' },
      {
        path: 'mcp.json',
        text: JSON.stringify({
          mcpServers: {
            tracker: { type: 'http', url: 'https://tracker.example/mcp', headers: { Authorization: 'Bearer ${TRACKER_KEY}' } },
          },
        }),
      },
    ],
    note: 'First scaffold',
  });
  expect(created.statusCode).toBe(201);
  const pluginId = created.json().detail.plugin.id as string;
  const ownedServerId = created.json().detail.mcpServers[0].server.id as string;
  expect(created.json().detail.plugin.needsSecret).toBe(true);

  expect((await send('DELETE', `${servers}/${ownedServerId}`)).json().code).toBe('PLUGIN_OWNED');
  expect((await put(`${servers}/${ownedServerId}/secrets/TRACKER_KEY`, { value: 'tok-999' })).statusCode).toBe(204);
  expect((await get(`${pluginsUrl}/${pluginId}`, 'owner')).json().plugin.needsSecret).toBe(false);

  expect(names((await get(pluginsUrl, 'owner')).json())).toEqual(['release-kit']);
  const v1 = await get(`${pluginsUrl}/${pluginId}/versions/1`, 'owner');
  expect(v1.statusCode).toBe(200);
  expect(v1.json().files.map((f: { path: string }) => f.path)).toEqual([
    'com.github.copilot/agents/planner.md', 'mcp.json', 'skills/semver/SKILL.md',
  ]);

  const same = await post(`${pluginsUrl}/${pluginId}/versions`, {
    baseVersion: 1,
    files: v1.json().files.map((f: { path: string; text: string; mode: string }) => ({ path: f.path, text: f.text, mode: f.mode })),
  });
  expect([same.statusCode, same.json().created]).toEqual([200, false]);

  const v2 = await post(`${pluginsUrl}/${pluginId}/versions`, {
    baseVersion: 1,
    note: 'Add runbook',
    files: [
      ...v1.json().files.map((f: { path: string; text: string; mode: string }) => ({ path: f.path, text: f.text, mode: f.mode })),
      { path: 'docs/runbook.md', text: '# Runbook\n' },
    ],
  });
  expect([v2.statusCode, v2.json().version]).toEqual([201, 2]);
  expect((await post(`${pluginsUrl}/${pluginId}/versions`, { baseVersion: 1, files: [{ path: 'docs/x.md', text: 'x' }] })).json().code)
    .toBe('PLUGIN_CHANGED');

  const exported = await get(`${pluginsUrl}/${pluginId}/export`, 'owner');
  expect(exported.statusCode).toBe(200);
  expect(exported.headers['content-type']).toBe('application/zip');
  expect(exported.headers['content-disposition']).toContain('release-kit-v2.zip');
  const entries = readZipArchive(Uint8Array.from(exported.rawPayload));
  expect(entries.some((e) => e.path === 'docs/runbook.md')).toBe(true);
  expect(exported.rawPayload.toString('utf8')).not.toContain('tok-999');

  const zipBytes = writeZipArchive([
    { path: 'zip-pack/docs/guide.md', bytes: new TextEncoder().encode('# Guide\n'), mode: '100644' },
    {
      path: 'zip-pack/mcp.json',
      bytes: new TextEncoder().encode(JSON.stringify({
        mcpServers: { api: { type: 'http', url: 'https://api.example/mcp', headers: { 'X-Key': 'raw-secret-777' } } },
      })),
      mode: '100644',
    },
  ]);
  const zipBase64 = Buffer.from(zipBytes).toString('base64');
  const preview = await post(`${pluginsUrl}/import-zip`, { name: 'zip-pack', zipBase64, dryRun: true });
  expect(preview.statusCode).toBe(200);
  expect(preview.json().strippedSecrets).toHaveLength(1);
  const imported = await post(`${pluginsUrl}/import-zip`, { name: 'zip-pack', zipBase64, dryRun: false });
  expect(imported.statusCode).toBe(201);
  expect(received.filter((body) => body.includes('raw-secret-777'))).toEqual([]);

  expect((await post(`${pluginsUrl}/${pluginId}/archive`, {})).json().plugin.archived).toBe(true);
  expect((await post(`${pluginsUrl}/${pluginId}/restore`, {})).json().plugin.archived).toBe(false);
  // Plugins larger than 8 MiB (up to 25 MiB unpacked) can be saved via JSON create/add-version routes
  const bigPlugin = await post(pluginsUrl, {
    name: 'large-docs-kit',
    files: [
      { path: 'docs/part1.md', text: 'a'.repeat(4_500_000) },
      { path: 'docs/part2.md', text: 'b'.repeat(4_500_000) },
    ],
  });
  expect(bigPlugin.statusCode).toBe(201);
  const removed = await send('DELETE', `${pluginsUrl}/${pluginId}`);
  expect([removed.statusCode, removed.body]).toEqual([204, '']);
  expect((await get(`${pluginsUrl}/${pluginId}`, 'owner')).statusCode).toBe(404);
});
