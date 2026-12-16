import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import SQLite from 'better-sqlite3';
import Fastify from 'fastify';
import Value from 'typebox/value';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { ToolListing } from '../../shared/api/capability-schemas.js';
import { ApiFailure, sendProblem } from '../http/problems.js';
import { openCredentialVault, type CredentialVault } from '../slices/identity/credentials.js';
import { migrate } from '../persistence/migrations.js';
import { ListingFailure, supportedProtocolVersions, type HttpTransport, type ListingReason } from './mcp-listing.js';
import { createCapabilityStores } from './module.js';

const owner = { id: 'owner' };
const iso = (ms: number) => new Date(ms).toISOString();
const remote = (name: string, url: string, headers: Record<string, string> = {}) =>
  ({ name, transport: 'http' as const, settings: { url, headers } });
// What `promise` rejects with, or undefined when it fulfills.
const failureOf = (promise: Promise<unknown>) => promise.then(() => undefined, (error: unknown) => error);

let directory: string;
let db: SQLite.Database;
let vault: CredentialVault;
const count = (table: string) => db.prepare(`SELECT count(*) FROM ${table}`).pluck().get();

// Answers the MCP handshake, then lists `server.tools` on one page. Records each request's method.
function scripted() {
  const server = { tools: [] as unknown[], methods: [] as string[] };
  const transport: HttpTransport = async ({ body }) => {
    const { id, method } = JSON.parse(body) as { id?: number; method: string };
    server.methods.push(method);
    if (id === undefined) return { status: 202, headers: {}, body: '' };
    const result = method === 'initialize'
      ? { protocolVersion: supportedProtocolVersions[0], capabilities: {} } : { tools: server.tools };
    return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id, result }) };
  };
  return { server, transport };
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'factory-capability-module-'));
  vault = openCredentialVault(join(directory, 'credentials.sqlite'), randomBytes(32));
  db = new SQLite(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db);
  db.exec(`INSERT INTO users VALUES ('owner');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('owner-id','owner','github','portal:github.com','42');
    INSERT INTO delegated_grants (id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref)
      VALUES ('owner-grant','owner','owner-id','github.com','portal','app','ref');
    INSERT INTO management_owner VALUES (1,'github','github.com','42','app');`);
});

afterEach(() => {
  db.close();
  vault.close();
  rmSync(directory, { recursive: true });
});

it('seeds the built-ins on creation and composes the stores on one clock', () => {
  const stores = createCapabilityStores({ db, vault, release: 'rev-1', clock: () => 1_000 });
  const skillRows = stores.skills.list(owner, {}).items;
  expect(skillRows.map(({ name, origin, sourceRelease, updatedAt }) => ({ name, origin, sourceRelease, updatedAt })))
    .toEqual(['factory-implementer', 'factory-merger', 'factory-planner', 'factory-reviewer', 'factory-visual-evidence']
      .map((name) => ({ name, origin: 'builtin', sourceRelease: 'rev-1', updatedAt: iso(1_000) })));
  expect(stores.servers.list(owner, {}).items).toMatchObject([{ name: 'software-factory', origin: 'builtin', updatedAt: iso(1_000) }]);
  expect(db.prepare('SELECT source_release FROM mcp_server_versions').pluck().all()).toEqual(['rev-1']);
  // The loadouts resolve against the same stores: each role starts with its built-in skills and the tools it requires.
  const { roles } = stores.loadouts.preview(owner);
  expect([roles.planner.ready, roles.implementer.ready, roles.reviewer.ready]).toEqual([true, true, true]);
  expect(roles.planner.skills.map((skill) => skill.name)).toEqual(['factory-planner']);
  expect(roles.implementer.skills.map((skill) => skill.name)).toEqual(['factory-implementer', 'factory-visual-evidence']);
  expect(typeof stores.runLoadouts.pinForRun).toBe('function');
  expect(typeof stores.runLoadouts.getManifest).toBe('function');
  expect(typeof stores.runLoadouts.readBlobChunk).toBe('function');
  expect(typeof stores.runLoadouts.findPinnedMcpTool).toBe('function');
  stores.loadouts.update(owner, stores.loadouts.read(owner));
  expect(db.prepare("SELECT occurred_at FROM management_audit WHERE object_type = 'default_loadouts'").pluck().all()).toEqual([1_000]);
});

it('maps each listing failure to a safe problem and records no listing', async () => {
  let failure: unknown;
  const stores = createCapabilityStores({ db, vault, release: 'rev-1', transport: async () => { throw failure; } });
  const id = stores.servers.create(owner, remote('sentry', 'https://mcp.sentry.dev/mcp')).detail.server.id;
  // Only a timeout or a failed connection may succeed when retried.
  const expected: Record<ListingReason, 'TEMPORARILY_UNAVAILABLE' | 'PROVIDER_ERROR'> = {
    TIMEOUT: 'TEMPORARILY_UNAVAILABLE', NETWORK_ERROR: 'TEMPORARILY_UNAVAILABLE',
    PRIVATE_ADDRESS: 'PROVIDER_ERROR', UNSUPPORTED_PROTOCOL: 'PROVIDER_ERROR', REDIRECT_REFUSED: 'PROVIDER_ERROR',
    AUTH_FAILED: 'PROVIDER_ERROR', HTTP_ERROR: 'PROVIDER_ERROR', RESPONSE_TOO_LARGE: 'PROVIDER_ERROR',
    MALFORMED_RESPONSE: 'PROVIDER_ERROR', SERVER_ERROR: 'PROVIDER_ERROR', TOO_MANY_TOOLS: 'PROVIDER_ERROR',
  };
  for (const [reason, code] of Object.entries(expected) as [ListingReason, string][]) {
    failure = new ListingFailure(reason);
    const problem = await failureOf(stores.listTools(owner, id));
    expect(problem, reason).toBeInstanceOf(ApiFailure);
    expect(problem, reason).toMatchObject({ code, fields: [{ field: 'listing', code: reason }] });
  }
  expect(count('mcp_tool_listings')).toBe(0);
});

it('lets any other error through, so it reports as an internal error that says nothing about it', async () => {
  // What Node throws for a header it can't send: a fault in the factory, not the server's or the network's.
  const fault = new TypeError('Invalid character in header content ["Authorization"]');
  const stores = createCapabilityStores({ db, vault, release: 'rev-1', transport: async () => { throw fault; } });
  const id = stores.servers.create(owner, remote('sentry', 'https://mcp.sentry.dev/mcp')).detail.server.id;
  expect(await failureOf(stores.listTools(owner, id))).toBe(fault);
  const app = Fastify();
  app.get('/', { errorHandler: sendProblem }, () => stores.listTools(owner, id));
  try {
    const response = await app.inject('/');
    expect([response.statusCode, response.json().code]).toEqual([500, 'INTERNAL_ERROR']);
    expect(response.body).not.toMatch(/Invalid character|Authorization/);
  } finally {
    await app.close();
  }
  expect(count('mcp_tool_listings')).toBe(0);
});

it('passes store failures through and records the tools a server lists', async () => {
  const { server, transport } = scripted();
  const stores = createCapabilityStores({ db, vault, release: 'rev-1', clock: () => 2_000, transport });
  const factory = stores.servers.list(owner, {}).items[0]!.id;
  const local = stores.servers.create(owner, {
    name: 'docs', transport: 'local', settings: { command: 'npx', args: ['-y', '@acme/docs-mcp'], env: {} },
  }).detail.server.id;
  const locked = stores.servers.create(owner, remote('locked', 'https://locked.example/mcp', { Authorization: '${TOKEN}' }))
    .detail.server.id;
  for (const id of [factory, local]) {
    expect(await failureOf(stores.listTools(owner, id))).toMatchObject({
      code: 'CAPABILITY_UNAVAILABLE', fields: [{ field: 'transport', code: 'LISTING_UNSUPPORTED' }],
    });
  }
  expect(await failureOf(stores.listTools(owner, locked))).toMatchObject({
    code: 'SECRET_NOT_READY', fields: [{ field: 'TOKEN', code: 'UNSET' }],
  });
  expect(await failureOf(stores.listTools({ id: 'guest' }, locked))).toMatchObject({ code: 'ACCESS_DENIED' });
  expect(await failureOf(stores.listTools(owner, 'missing'))).toMatchObject({ code: 'NOT_FOUND' });
  expect(server.methods).toEqual([]);

  const sentry = stores.servers.create(owner, remote('sentry', 'https://mcp.sentry.dev/mcp')).detail.server.id;
  server.tools = [{ name: 'get_issue', description: 'Gets an issue.' }, { name: 'get_issue' }];
  expect(await failureOf(stores.listTools(owner, sentry))).toMatchObject({
    code: 'PROVIDER_ERROR', fields: [{ field: 'listing', code: 'TOOL_NAME_DUPLICATE' }],
  });
  expect(count('mcp_tool_listings')).toBe(0);
  server.methods = [];
  server.tools = [{ name: 'get_issue', description: 'Gets an issue.' }];
  const listing = await stores.listTools(owner, sentry);
  expect(Value.Check(ToolListing, listing)).toBe(true);
  expect(listing).toMatchObject({
    listedAt: iso(2_000), acceptedAt: null, target: 'https://mcp.sentry.dev', source: 'listed',
    tools: [{ name: 'get_issue', description: 'Gets an issue.' }], changes: { added: ['get_issue'], removed: [], changed: [] },
  });
  expect(server.methods).toEqual(['initialize', 'notifications/initialized', 'tools/list']);
  expect(stores.servers.detail(owner, sentry).pendingListing?.id).toBe(listing.id);
});

it('refuses the listing of a server that moved to another target while it was listed', async () => {
  const { server, transport } = scripted();
  const requested = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  // Holds every reply until the test lets them through.
  const held: HttpTransport = async (request) => {
    requested.resolve();
    await answer.promise;
    return transport(request);
  };
  const stores = createCapabilityStores({ db, vault, release: 'rev-1', transport: held });
  const id = stores.servers.create(owner, remote('sentry', 'https://mcp.sentry.dev/mcp')).detail.server.id;
  server.tools = [{ name: 'get_issue' }];
  const listing = failureOf(stores.listTools(owner, id));
  await requested.promise;
  stores.servers.addVersion(owner, id, {
    baseVersion: 1, transport: 'http', settings: { url: 'https://mcp.sentry.io/mcp', headers: {} },
  });
  answer.resolve();
  const problem = await listing;
  expect(problem).toBeInstanceOf(ApiFailure);
  expect(problem).toMatchObject({ code: 'SERVER_CHANGED' });
  expect(server.methods).toEqual(['initialize', 'notifications/initialized', 'tools/list']);
  expect(count('mcp_tool_listings')).toBe(0);
});

it('lists through the guarded transport unless another is given', async () => {
  const stores = createCapabilityStores({ db, vault, release: 'rev-1' });
  // The guard refuses a private address literal before it connects, so nothing goes on the network.
  const id = stores.servers.create(owner, remote('loopback', 'https://127.0.0.1/mcp')).detail.server.id;
  expect(await failureOf(stores.listTools(owner, id))).toMatchObject({
    code: 'PROVIDER_ERROR', fields: [{ field: 'listing', code: 'PRIVATE_ADDRESS' }],
  });
});
