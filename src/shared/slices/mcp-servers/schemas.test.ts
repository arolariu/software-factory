import Value from 'typebox/value';
import { describe, expect, it } from 'vitest';
import {
  MAX_IMPORT_SERVERS_JSON_CHARS,
  MAX_MCP_SECRET_VALUE_LENGTH,
  MAX_MCP_SERVER_NOTE_LENGTH,
  MAX_MCP_TIMEOUT_MS,
  MIN_MCP_TIMEOUT_MS,
} from './constants.js';
import {
  AddServerVersion,
  CreateServer,
  ImportServers,
  McpServerPage,
  McpServerSaved,
  SetSecret,
} from './schemas.js';

const at = '1970-01-01T00:00:01.000Z';

const serverRow = {
  id: 'id-1',
  name: 'sentry',
  origin: 'owner',
  archived: false,
  latestVersion: 1,
  transport: 'http',
  target: 'https://mcp.sentry.dev',
  tools: { count: 1, source: 'listed' },
  secrets: { total: 1, ready: 1 },
  reviewPending: false,
  incomplete: false,
  listingNeeded: false,
  updatedAt: at,
};

const serverVersion = {
  version: 1,
  transport: 'http',
  settings: { url: 'https://mcp.sentry.dev/mcp', headers: { Authorization: 'Bearer ${AUTHORIZATION}' } },
  timeoutMs: 60_000,
  target: 'https://mcp.sentry.dev',
  declaredTools: [],
  author: 'owner',
  note: null,
  createdAt: at,
  sourceRelease: null,
};

const tool = {
  name: 'get_issue',
  description: '',
  inputSchema: {},
  readOnly: null,
  definitionHash: 'b'.repeat(64),
  hiddenCharacters: 0,
};

const listing = {
  id: 'id-2',
  listedAt: at,
  acceptedAt: at,
  target: 'https://mcp.sentry.dev',
  source: 'listed',
  tools: [tool],
  changes: { added: [], removed: [], changed: [] },
};

const secret = {
  name: 'AUTHORIZATION',
  state: 'set',
  referenced: true,
  confirmedTarget: 'https://mcp.sentry.dev',
  changedAt: at,
};

const serverSaved = {
  detail: {
    server: serverRow,
    versions: [serverVersion],
    secrets: [secret],
    acceptedListing: listing,
    pendingListing: null,
    references: { defaultLoadouts: 0 },
  },
  version: 1,
  created: true,
};

const withServerDetail = (detail: object) => ({
  ...serverSaved,
  detail: { ...serverSaved.detail, ...detail },
});

describe('mcp-servers shared schemas', () => {
  it('accepts a saved server with local, remote or built-in settings, and refuses any extra property', () => {
    expect(MIN_MCP_TIMEOUT_MS).toBe(1_000);
    expect(MAX_MCP_TIMEOUT_MS).toBe(600_000);
    expect(Value.Check(McpServerSaved, serverSaved)).toBe(true);

    const builtIn = {
      ...serverVersion,
      transport: 'builtin',
      settings: {},
      declaredTools: [{ name: 'submit_plan', description: 'Submits a plan.', roles: ['planner'] }],
    };
    const local = {
      ...serverVersion,
      transport: 'local',
      settings: { command: 'npx', args: ['-y', 'docs'], env: { TOKEN: '${TOKEN}' } },
    };
    expect(Value.Check(McpServerSaved, withServerDetail({ versions: [builtIn, local] }))).toBe(true);

    for (const settings of [
      { url: 'https://x.example', headers: {}, command: 'x' },
      { command: 'npx', args: [] },
      { headers: {} },
    ]) {
      expect(Value.Check(McpServerSaved, withServerDetail({ versions: [{ ...serverVersion, settings }] }))).toBe(false);
    }

    expect(Value.Check(McpServerSaved, { ...serverSaved, extra: true })).toBe(false);
    expect(
      Value.Check(McpServerSaved, withServerDetail({ server: { ...serverRow, tools: { count: 1, source: 'listed', extra: 1 } } })),
    ).toBe(false);
    expect(Value.Check(McpServerSaved, withServerDetail({ secrets: [{ ...secret, name: 'lower' }] }))).toBe(false);
    expect(
      Value.Check(McpServerSaved, withServerDetail({ acceptedListing: { ...listing, tools: [{ ...tool, definitionHash: 'x' }] } })),
    ).toBe(false);
    expect(
      Value.Check(McpServerSaved, withServerDetail({ pendingListing: { ...listing, changes: { added: [], removed: [] } } })),
    ).toBe(false);
    expect(
      Value.Check(McpServerSaved, withServerDetail({ versions: [{ ...builtIn, declaredTools: [{ name: 'x', roles: ['owner'] }] }] })),
    ).toBe(false);
  });

  it('requires listingNeeded in every server row and detail', () => {
    for (const listingNeeded of [false, true]) {
      expect(Value.Check(McpServerPage, { items: [{ ...serverRow, listingNeeded }], nextCursor: null })).toBe(true);
      expect(Value.Check(McpServerSaved, withServerDetail({ server: { ...serverRow, listingNeeded } }))).toBe(true);
    }
    for (const listingNeeded of [undefined, 'yes', 1]) {
      expect(Value.Check(McpServerPage, { items: [{ ...serverRow, listingNeeded }], nextCursor: null })).toBe(false);
      expect(Value.Check(McpServerSaved, withServerDetail({ server: { ...serverRow, listingNeeded } }))).toBe(false);
    }
  });

  it('leaves server definitions to the validator, while bounding notes, imports and secret values', () => {
    const settings = { command: 'npx', args: [], env: {} };
    expect(Value.Check(CreateServer, { name: 'Not A Name', transport: 'local', settings, timeoutMs: 1 })).toBe(true);
    expect(Value.Check(CreateServer, { name: 'docs', transport: 'builtin', settings: {} })).toBe(false);
    expect(Value.Check(CreateServer, { name: 'docs', transport: 'local', settings, note: 'a\u0000b' })).toBe(false);

    expect(
      Value.Check(AddServerVersion, { baseVersion: 1, transport: 'local', settings, note: 'n'.repeat(MAX_MCP_SERVER_NOTE_LENGTH) }),
    ).toBe(true);
    expect(
      Value.Check(AddServerVersion, { baseVersion: 1, transport: 'local', settings, note: 'n'.repeat(MAX_MCP_SERVER_NOTE_LENGTH + 1) }),
    ).toBe(false);
    expect(Value.Check(AddServerVersion, { baseVersion: 0, transport: 'local', settings })).toBe(false);

    const keepPlain = [{ server: 'docs', kind: 'env', key: 'LOG_LEVEL' }];
    expect(Value.Check(ImportServers, { json: 'x'.repeat(MAX_IMPORT_SERVERS_JSON_CHARS), dryRun: true, keepPlain })).toBe(true);
    expect(Value.Check(ImportServers, { json: 'x'.repeat(MAX_IMPORT_SERVERS_JSON_CHARS + 1), dryRun: true })).toBe(false);
    expect(Value.Check(ImportServers, { json: '{}', dryRun: true, keepPlain: [{ ...keepPlain[0], kind: 'arg' }] })).toBe(false);

    expect(Value.Check(SetSecret, { value: 'x'.repeat(MAX_MCP_SECRET_VALUE_LENGTH) })).toBe(true);
    expect(Value.Check(SetSecret, { value: '' })).toBe(false);
    expect(Value.Check(SetSecret, { value: 'x'.repeat(MAX_MCP_SECRET_VALUE_LENGTH + 1) })).toBe(false);
  });
});
