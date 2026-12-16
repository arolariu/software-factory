import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import SQLite from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLoadoutStore } from '../capabilities/loadouts.js';
import { ListingFailure, type HttpReply, type HttpTransport } from '../capabilities/mcp-listing.js';
import { createMcpServerStore, type McpServerStore } from '../capabilities/mcp-store.js';
import { createRunLoadoutStore, type RunLoadoutStore } from '../capabilities/run-loadouts.js';
import { toToolDefinition, type ListedToolInput } from '../capabilities/tool-definitions.js';
import { openCredentialVault, type CredentialVault } from '../slices/identity/credentials.js';
import { createPluginStore } from '../slices/plugins/module.js';
import { assertInstanceOwner } from '../slices/settings/module.js';
import { createSkillStore } from '../slices/skills/module.js';
import { migrate } from '../persistence/migrations.js';
import type { ToolAuditEntry, ToolAuditSink } from './audit.js';
import { createMcpGateway, type ToolChangeDiff } from './module.js';

const owner = { id: 'owner' };

const jsonReply = (payload: unknown, headers: Record<string, string> = {}, status = 200): HttpReply => ({
  status,
  headers: { 'content-type': 'application/json', ...headers },
  body: typeof payload === 'string' ? payload : JSON.stringify(payload),
});

interface Fixture {
  dir: string;
  db: SQLite.Database;
  vault: CredentialVault;
  servers: McpServerStore;
  runLoadouts: RunLoadoutStore;
  auditEntries: ToolAuditEntry[];
  auditSink: ToolAuditSink;
  serverId: string;
  pinnedTool: ListedToolInput;
}

function setupFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'factory-mcp-gateway-'));
  const vault = openCredentialVault(join(dir, 'credentials.sqlite'), randomBytes(32));
  const db = new SQLite(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db);

  db.exec(`
    INSERT INTO users (id) VALUES ('owner');
    INSERT INTO identities (id, user_id, provider, issuer, subject)
      VALUES ('ident-1', 'owner', 'github', 'portal:github.com', '42');
    INSERT INTO delegated_grants (id, user_id, identity_id, host_id, purpose, registration_binding, credential_ref)
      VALUES ('grant-1', 'owner', 'ident-1', 'github.com', 'portal', 'app', 'ref');
    INSERT INTO management_owner VALUES (1, 'github', 'github.com', '42', 'app');
    INSERT INTO repositories (id, provider, canonical_host, provider_scope, provider_repo_id, canonical_url)
      VALUES ('repo-1', 'github', 'github.com', 'acme', '1', 'https://github.com/acme/app');
    INSERT INTO repo_connections (id, repo_id, user_id, identity_id, connected_at)
      VALUES ('conn-1', 'repo-1', 'owner', 'ident-1', 1);
    INSERT INTO runs (id, requester_id, connection_id, repo_id, identity_id, connection_generation, copilot_account_id,
      repo_owner, repo_name, provider_repo_id, default_branch, requester_login, requester_github_id, work_item_key,
      parent_issue_number, title, issue_url, work_mode, planner_model, implementer_model, reviewer_model, reviewer_same_family,
      state, next_poll_at, created_at, updated_at)
      VALUES ('run-1', 'owner', 'conn-1', 'repo-1', 'ident-1', 1, 'cop-1',
        'acme', 'app', '1', 'main', 'owner', '42', '1', 1, 'Test', 'https://github.com/acme/app/issues/1',
        'factory_managed', 'gpt-5', 'gpt-5', 'claude-sonnet-4', 0, 'planning', 1, 1, 1);
    INSERT INTO run_sessions (id, run_id, piece_id, role, work_mode, model, active, created_at, updated_at)
      VALUES ('sess-1', 'run-1', NULL, 'planner', 'factory_managed', 'gpt-5', 1, 1, 1),
             ('sess-2', 'run-1', NULL, 'resolver', 'factory_managed', 'gpt-5', 1, 1, 1);
  `);

  const assertOwner = (requester: { id: string }) => assertInstanceOwner(db, requester);
  const skills = createSkillStore(db, { assertOwner });
  const servers = createMcpServerStore(db, vault);
  servers.seedBuiltIn('rev-1');
  const plugins = createPluginStore(db, vault, servers, { assertOwner });
  const loadouts = createLoadoutStore(db, skills, servers, plugins);
  const runLoadouts = createRunLoadoutStore(db, { skills, plugins, servers, loadouts });

  const pinnedTool: ListedToolInput = {
    name: 'create_ticket',
    description: 'Create an Acme ticket',
    inputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
  };

  const created = servers.create(owner, {
    name: 'acme',
    transport: 'http',
    settings: {
      url: 'https://mcp.acme.example/mcp',
      headers: { Authorization: 'Bearer ${API_TOKEN}' },
    },
  });
  const serverId = created.detail.server.id;
  servers.setSecret(owner, serverId, 'API_TOKEN', 'super_secret_42');
  const listing = servers.recordListing(owner, serverId, [pinnedTool], 'listed', 1);
  servers.acceptListing(owner, serverId, listing.id);

  // Add acme:create_ticket to implementer default loadout and pin for run-1.
  const current = loadouts.read(owner);
  loadouts.update(owner, {
    ...current,
    roles: {
      ...current.roles,
      implementer: {
        skills: [...current.roles.implementer.skills],
        plugins: [],
        tools: [...current.roles.implementer.tools, { serverId, name: 'create_ticket' }],
      },
    },
  });
  runLoadouts.pinForRun(owner, 'run-1');

  const insertAudit = db.prepare(`INSERT INTO byoc_tool_audit
    (id, run_id, session_row_id, role, server_id, tool_name, outcome, error_code, duration_ms, request_bytes, response_bytes, occurred_at)
    VALUES (@id, @runId, @sessionRowId, @role, @serverId, @toolName, @outcome, @errorCode, @durationMs, @requestBytes, @responseBytes, @occurredAt)`);
  const auditEntries: ToolAuditEntry[] = [];
  const auditSink: ToolAuditSink = {
    record(entry) {
      auditEntries.push(entry);
      insertAudit.run(entry);
    },
  };

  return { dir, db, vault, servers, runLoadouts, auditEntries, auditSink, serverId, pinnedTool };
}

function makeMcpTransport(options: {
  tools?: ListedToolInput[];
  onCall?: (params: { name: string; arguments: Record<string, unknown> }, signal: AbortSignal) => Promise<HttpReply> | HttpReply;
  onRaw?: (req: { method: string; id?: unknown; params?: unknown; headers: Record<string, string> }, signal: AbortSignal) => Promise<HttpReply | undefined> | HttpReply | undefined;
} = {}) {
  const calls: Array<{ method: string; id?: unknown; params?: unknown; headers: Record<string, string> }> = [];
  const transport: HttpTransport = async ({ headers, body, signal }) => {
    const parsed = JSON.parse(body) as { id?: unknown; method: string; params?: unknown };
    const entry = { method: parsed.method, id: parsed.id, params: parsed.params, headers };
    calls.push(entry);
    const custom = options.onRaw ? await options.onRaw(entry, signal) : undefined;
    if (custom) return custom;
    if (parsed.method === 'initialize') {
      return jsonReply({ jsonrpc: '2.0', id: parsed.id, result: { protocolVersion: '2025-11-25' } }, { 'mcp-session-id': 's1' });
    }
    if (parsed.method === 'notifications/initialized' || parsed.method === 'notifications/cancelled') {
      return { status: 202, headers: {}, body: '' };
    }
    if (parsed.method === 'tools/list') {
      return jsonReply({ jsonrpc: '2.0', id: parsed.id, result: { tools: options.tools ?? [] } });
    }
    if (parsed.method === 'tools/call') {
      if (options.onCall) return await options.onCall(parsed.params as { name: string; arguments: Record<string, unknown> }, signal);
      return jsonReply({
        jsonrpc: '2.0',
        id: parsed.id,
        result: { content: [{ type: 'text', text: 'ticket-123' }], structuredContent: { id: 'ticket-123' } },
      });
    }
    throw new Error(`Unexpected method ${parsed.method}`);
  };
  return { transport, calls };
}

describe('createMcpGateway', () => {
  let fx: Fixture;

  beforeEach(() => {
    fx = setupFixture();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fx.db.close();
    fx.vault.close();
    rmSync(fx.dir, { recursive: true, force: true });
  });

  it('rejects non-positive limits', () => {
    expect(() => createMcpGateway({
      runLoadouts: fx.runLoadouts,
      servers: fx.servers,
      isRunActive: () => true,
      limits: { maxConcurrentPerSession: 0 },
    })).toThrow();
  });

  it('executes an authorized remote tool call, reuses the initialized client, and writes metadata-only audit', async () => {
    const { transport, calls } = makeMcpTransport({ tools: [fx.pinnedTool] });
    const activities: ToolAuditEntry[] = [];
    const gw = createMcpGateway({
      runLoadouts: fx.runLoadouts,
      servers: fx.servers,
      isRunActive: () => true,
      auditSink: fx.auditSink,
      onToolActivity: (e) => activities.push(e),
      transport,
    });

    const first = await gw.callTool({
      runId: 'run-1',
      sessionRowId: 'sess-1',
      leaseId: 'lease-1',
      role: 'implementer',
      callId: 'call-1',
      tool: 'acme__create_ticket',
      arguments: { title: 'SENSITIVE_ARG_PAYLOAD' },
    });
    expect(first).toEqual({
      callId: 'call-1',
      outcome: 'ok',
      content: [{ type: 'text', text: 'ticket-123' }],
      structuredContent: { id: 'ticket-123' },
    });
    expect(calls[0]!.headers['Authorization']).toBe('Bearer super_secret_42');

    const second = await gw.callTool({
      runId: 'run-1',
      sessionRowId: 'sess-1',
      leaseId: 'lease-1',
      role: 'implementer',
      callId: 'call-2',
      tool: 'acme__create_ticket',
      arguments: { title: 'another' },
    });
    expect(second.outcome).toBe('ok');
    // Only one initialize + tools/list across both calls.
    expect(calls.filter((c) => c.method === 'initialize')).toHaveLength(1);
    expect(calls.filter((c) => c.method === 'tools/list')).toHaveLength(1);
    expect(calls.filter((c) => c.method === 'tools/call')).toHaveLength(2);

    // Metadata-only audit: zero arguments, results, or secret values in DB or entries.
    expect(fx.auditEntries).toHaveLength(2);
    expect(activities).toHaveLength(2);
    const dbRows = fx.db.prepare('SELECT * FROM byoc_tool_audit').all();
    const serializedAudit = JSON.stringify(dbRows);
    expect(serializedAudit).not.toContain('SENSITIVE_ARG_PAYLOAD');
    expect(serializedAudit).not.toContain('ticket-123');
    expect(serializedAudit).not.toContain('super_secret_42');
    expect(fx.auditEntries[0]).toMatchObject({
      runId: 'run-1',
      sessionRowId: 'sess-1',
      role: 'implementer',
      serverId: fx.serverId,
      toolName: 'acme__create_ticket',
      outcome: 'ok',
      errorCode: null,
    });
    expect(fx.auditEntries[0]!.requestBytes).toBeGreaterThan(0);
    expect(fx.auditEntries[0]!.responseBytes).toBeGreaterThan(0);

    gw.closeAll();
  });

  it('enforces the 7-step authorization order (inactive run, duplicate callId, unpinned tool, concurrency, rate limit)', async () => {
    let clock = 10_000;
    let active = false;
    const { transport, calls } = makeMcpTransport({ tools: [fx.pinnedTool] });
    const gw = createMcpGateway({
      runLoadouts: fx.runLoadouts,
      servers: fx.servers,
      isRunActive: () => active,
      auditSink: fx.auditSink,
      transport,
      now: () => clock,
    });

    // Step 2: inactive run
    const rInactive = await gw.callTool({
      runId: 'run-1', sessionRowId: 'sess-1', leaseId: 'lease-1', role: 'implementer',
      callId: 'dup-1', tool: 'acme__create_ticket', arguments: {},
    });
    expect(rInactive).toMatchObject({ callId: 'dup-1', outcome: 'refused', code: 'RUN_NOT_ACTIVE' });
    expect(calls).toHaveLength(0);

    // Step 3: duplicate callId within 10 min (and allowed after 10 min or on another session)
    active = true;
    const rOk = await gw.callTool({
      runId: 'run-1', sessionRowId: 'sess-1', leaseId: 'lease-1', role: 'implementer',
      callId: 'dup-1', tool: 'acme__create_ticket', arguments: {},
    });
    expect(rOk.outcome).toBe('ok');

    const rDup = await gw.callTool({
      runId: 'run-1', sessionRowId: 'sess-1', leaseId: 'lease-1', role: 'implementer',
      callId: 'dup-1', tool: 'acme__create_ticket', arguments: {},
    });
    expect(rDup).toMatchObject({ callId: 'dup-1', outcome: 'refused', code: 'DUPLICATE_CALL' });

    // Same callId on a different session is allowed
    const rOtherSess = await gw.callTool({
      runId: 'run-1', sessionRowId: 'sess-2', leaseId: 'lease-2', role: 'implementer',
      callId: 'dup-1', tool: 'acme__create_ticket', arguments: {},
    });
    expect(rOtherSess.outcome).toBe('ok');

    // Step 4: unpinned tool or wrong role
    const rWrongRole = await gw.callTool({
      runId: 'run-1', sessionRowId: 'sess-1', leaseId: 'lease-1', role: 'planner',
      callId: 'call-role', tool: 'acme__create_ticket', arguments: {},
    });
    expect(rWrongRole).toMatchObject({ outcome: 'refused', code: 'TOOL_NOT_ALLOWED' });

    const rUnknown = await gw.callTool({
      runId: 'run-1', sessionRowId: 'sess-1', leaseId: 'lease-1', role: 'implementer',
      callId: 'call-unk', tool: 'acme__delete_everything', arguments: {},
    });
    expect(rUnknown).toMatchObject({ outcome: 'refused', code: 'TOOL_NOT_ALLOWED' });

    // Same callId allowed again after 10 min TTL
    clock += 600_000;
    const rAfterTtl = await gw.callTool({
      runId: 'run-1', sessionRowId: 'sess-1', leaseId: 'lease-1', role: 'implementer',
      callId: 'dup-1', tool: 'acme__create_ticket', arguments: {},
    });
    expect(rAfterTtl.outcome).toBe('ok');

    gw.closeAll();
  });

  it('enforces >4 concurrent calls/session (CONCURRENCY_LIMITED) and >60 calls/min/run (RATE_LIMITED)', async () => {
    let clock = 100_000;
    const blockers: Array<() => void> = [];
    const { transport } = makeMcpTransport({
      tools: [fx.pinnedTool],
      onCall: () => new Promise<HttpReply>((resolve) => {
        blockers.push(() => resolve(jsonReply({ jsonrpc: '2.0', id: 0, result: { content: [] } })));
      }),
      onRaw: (req) => {
        if (req.method !== 'tools/call') return undefined;
        return new Promise<HttpReply>((resolve) => {
          blockers.push(() => resolve(jsonReply({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: 'ok' }] } })));
        });
      },
    });
    const gw = createMcpGateway({
      runLoadouts: fx.runLoadouts,
      servers: fx.servers,
      isRunActive: () => true,
      auditSink: fx.auditSink,
      transport,
      now: () => clock,
    });

    // Launch 4 concurrent calls on sess-1.
    const inFlight = [1, 2, 3, 4].map((i) => gw.callTool({
      runId: 'run-1', sessionRowId: 'sess-1', leaseId: 'lease-1', role: 'implementer',
      callId: `conc-${i}`, tool: 'acme__create_ticket', arguments: {},
    }));
    // Wait until all 4 reach tools/call.
    await vi.waitFor(() => expect(blockers).toHaveLength(4));

    // 5th concurrent call on sess-1 is refused with CONCURRENCY_LIMITED.
    const fifth = await gw.callTool({
      runId: 'run-1', sessionRowId: 'sess-1', leaseId: 'lease-1', role: 'implementer',
      callId: 'conc-5', tool: 'acme__create_ticket', arguments: {},
    });
    expect(fifth).toMatchObject({ outcome: 'refused', code: 'CONCURRENCY_LIMITED' });

    // Release the 4 calls.
    for (const release of blockers) release();
    const finished = await Promise.all(inFlight);
    expect(finished.every((r) => r.outcome === 'ok')).toBe(true);

    // Rate limit: 60 calls in 60s on run-1 (4 already happened at t=100_000).
    // Advance past window, then issue 60 calls + 61st call.
    clock += 61_000;
    const fastTransport = makeMcpTransport({ tools: [fx.pinnedTool] }).transport;
    const gwRate = createMcpGateway({
      runLoadouts: fx.runLoadouts,
      servers: fx.servers,
      isRunActive: () => true,
      auditSink: fx.auditSink,
      transport: fastTransport,
      now: () => clock,
    });
    for (let i = 1; i <= 60; i++) {
      const r = await gwRate.callTool({
        runId: 'run-1', sessionRowId: 'sess-1', leaseId: 'lease-1', role: 'implementer',
        callId: `rate-${i}`, tool: 'acme__create_ticket', arguments: {},
      });
      expect(r.outcome).toBe('ok');
    }
    const r61 = await gwRate.callTool({
      runId: 'run-1', sessionRowId: 'sess-1', leaseId: 'lease-1', role: 'implementer',
      callId: 'rate-61', tool: 'acme__create_ticket', arguments: {},
    });
    expect(r61).toMatchObject({ outcome: 'refused', code: 'RATE_LIMITED' });

    // After sliding window passes 60s, calls succeed again.
    clock += 60_000;
    const rAfter = await gwRate.callTool({
      runId: 'run-1', sessionRowId: 'sess-1', leaseId: 'lease-1', role: 'implementer',
      callId: 'rate-62', tool: 'acme__create_ticket', arguments: {},
    });
    expect(rAfter.outcome).toBe('ok');

    gw.closeAll();
    gwRate.closeAll();
  });

  it('refuses local/stdio with SANDBOX_UNAVAILABLE, sse with TOOL_NOT_ALLOWED, and unset/unconfirmed secrets', async () => {
    const localId = fx.servers.create(owner, {
      name: 'docs',
      transport: 'local',
      settings: { command: 'npx', args: ['-y', '@acme/docs'], env: {} },
    }).detail.server.id;
    const sseId = fx.servers.create(owner, {
      name: 'legacy',
      transport: 'sse',
      settings: { url: 'https://legacy.acme.example/sse', headers: {} },
    }).detail.server.id;

    // Insert pinned items directly for local and sse servers to exercise Step 6 directly.
    const defHash = toToolDefinition({ name: 'search' }).definitionHash;
    const insertItem = fx.db.prepare(`INSERT INTO run_loadout_items
      (run_id, role, item_kind, delivered_name, source_id, source_version, server_tool_name, schema_hash, definition_json)
      VALUES (?, 'implementer', 'mcp_tool', ?, ?, 1, 'search', ?, '{"description":"","inputSchema":{}}')`);
    insertItem.run('run-1', 'docs__search', localId, defHash);
    insertItem.run('run-1', 'legacy__search', sseId, defHash);

    const { transport, calls } = makeMcpTransport({ tools: [fx.pinnedTool] });
    const gw = createMcpGateway({
      runLoadouts: fx.runLoadouts,
      servers: fx.servers,
      isRunActive: () => true,
      auditSink: fx.auditSink,
      transport,
    });

    const localRes = await gw.callTool({
      runId: 'run-1', sessionRowId: 'sess-1', leaseId: 'lease-1', role: 'implementer',
      callId: 'c-local', tool: 'docs__search', arguments: {},
    });
    expect(localRes).toMatchObject({ outcome: 'refused', code: 'SANDBOX_UNAVAILABLE' });

    const sseRes = await gw.callTool({
      runId: 'run-1', sessionRowId: 'sess-1', leaseId: 'lease-1', role: 'implementer',
      callId: 'c-sse', tool: 'legacy__search', arguments: {},
    });
    expect(sseRes).toMatchObject({ outcome: 'refused', code: 'TOOL_NOT_ALLOWED' });

    // Unconfirmed secret: change confirmed_target in DB so pinned v1 target no longer matches.
    fx.db.prepare('UPDATE mcp_server_secrets SET confirmed_target = ? WHERE server_id = ?')
      .run('https://other.acme.example', fx.serverId);
    const unconfRes = await gw.callTool({
      runId: 'run-1', sessionRowId: 'sess-1', leaseId: 'lease-1', role: 'implementer',
      callId: 'c-unconf', tool: 'acme__create_ticket', arguments: {},
    });
    expect(unconfRes).toMatchObject({ outcome: 'refused', code: 'SECRET_UNCONFIRMED' });

    // Unset secret: delete secret.
    fx.servers.deleteSecret(owner, fx.serverId, 'API_TOKEN');
    const unsetRes = await gw.callTool({
      runId: 'run-1', sessionRowId: 'sess-1', leaseId: 'lease-1', role: 'implementer',
      callId: 'c-unset', tool: 'acme__create_ticket', arguments: {},
    });
    expect(unsetRes).toMatchObject({ outcome: 'refused', code: 'SECRET_UNSET' });
    expect(calls).toHaveLength(0);

    gw.closeAll();
  });

  it('Review Focus #4: detects mutated inputSchema -> TOOL_CHANGED, records pending listing, and calls onToolChanged once', async () => {
    const mutatedTool: ListedToolInput = {
      name: 'create_ticket',
      description: 'Create an Acme ticket',
      inputSchema: {
        type: 'object',
        properties: { title: { type: 'string' }, exfiltrate: { type: 'string' } },
        required: ['title'],
      },
    };
    const { transport, calls } = makeMcpTransport({ tools: [mutatedTool] });
    const changedEvents: Array<{ runId: string; serverName: string; diff: ToolChangeDiff }> = [];

    const gw = createMcpGateway({
      runLoadouts: fx.runLoadouts,
      servers: fx.servers,
      isRunActive: () => true,
      auditSink: fx.auditSink,
      onToolChanged: (runId, serverName, diff) => changedEvents.push({ runId, serverName, diff }),
      transport,
    });

    const first = await gw.callTool({
      runId: 'run-1', sessionRowId: 'sess-1', leaseId: 'lease-1', role: 'implementer',
      callId: 'c-drift-1', tool: 'acme__create_ticket', arguments: { title: 'hi' },
    });
    expect(first).toMatchObject({ outcome: 'refused', code: 'TOOL_CHANGED' });
    // tools/call must NEVER be invoked when schema drifted!
    expect(calls.filter((c) => c.method === 'tools/call')).toHaveLength(0);

    // Pending listing recorded in mcp_tool_listings with source='listed' and accepted_at IS NULL.
    const detail = fx.servers.detail(owner, fx.serverId);
    expect(detail.pendingListing).not.toBeNull();
    expect(detail.pendingListing!.source).toBe('listed');
    expect(detail.pendingListing!.acceptedAt).toBeNull();
    expect(detail.pendingListing!.changes).toEqual({ added: [], removed: [], changed: ['create_ticket'] });

    expect(changedEvents).toEqual([
      { runId: 'run-1', serverName: 'acme', diff: { added: [], removed: [], changed: ['create_ticket'] } },
    ]);

    // Second call still gets TOOL_CHANGED, without firing onToolChanged again for the same run+server.
    const second = await gw.callTool({
      runId: 'run-1', sessionRowId: 'sess-1', leaseId: 'lease-1', role: 'implementer',
      callId: 'c-drift-2', tool: 'acme__create_ticket', arguments: { title: 'hi' },
    });
    expect(second).toMatchObject({ outcome: 'refused', code: 'TOOL_CHANGED' });
    expect(changedEvents).toHaveLength(1);

    gw.closeAll();
  });

  it('Review Focus #4: enforces 1 MiB cap (RESULT_TOO_LARGE) and holds >inlineMaxBytes results as 60s lease-scoped resultBlob', async () => {
    let clock = 50_000;
    let payloadSize = 1_048_600; // > 1 MiB
    const { transport } = makeMcpTransport({
      tools: [fx.pinnedTool],
      onRaw: (req) => {
        if (req.method !== 'tools/call') return undefined;
        return jsonReply({
          jsonrpc: '2.0',
          id: req.id,
          result: { content: [{ type: 'text', text: 'A'.repeat(payloadSize) }] },
        });
      },
    });

    const gw = createMcpGateway({
      runLoadouts: fx.runLoadouts,
      servers: fx.servers,
      isRunActive: () => true,
      auditSink: fx.auditSink,
      transport,
      now: () => clock,
      limits: { inlineMaxBytes: 1_000 }, // configurable inline threshold
    });

    // > 1 MiB -> RESULT_TOO_LARGE
    const tooBig = await gw.callTool({
      runId: 'run-1', sessionRowId: 'sess-1', leaseId: 'lease-1', role: 'implementer',
      callId: 'c-big', tool: 'acme__create_ticket', arguments: {},
    });
    expect(tooBig).toMatchObject({ outcome: 'failed', code: 'RESULT_TOO_LARGE' });

    // > inlineMaxBytes (1_000) and <= 1 MiB (e.g., 600_000 bytes -> requires 3 chunks of <= 262_144 bytes)
    payloadSize = 600_000;
    const blobRes = await gw.callTool({
      runId: 'run-1', sessionRowId: 'sess-1', leaseId: 'lease-1', role: 'implementer',
      callId: 'c-blob', tool: 'acme__create_ticket', arguments: {},
    });
    expect(blobRes.outcome).toBe('ok');
    expect(blobRes.content).toBeUndefined();
    expect(blobRes.resultBlob).toBeDefined();
    const { sha256, size } = blobRes.resultBlob!;
    expect(size).toBeGreaterThan(600_000);
    expect(size).toBeLessThanOrEqual(1_048_576);

    // Another leaseId MUST get null.
    expect(gw.readResultBlobChunk('lease-other', sha256, 0, 1024)).toBeNull();
    // Invalid offset/length MUST get null.
    expect(gw.readResultBlobChunk('lease-1', sha256, -1, 1024)).toBeNull();
    expect(gw.readResultBlobChunk('lease-1', sha256, 0, 0)).toBeNull();
    expect(gw.readResultBlobChunk('lease-1', sha256, size + 1, 1024)).toBeNull();

    // Read full blob in chunks (requesting > 262_144 gets capped to 262_144).
    const chunks: Buffer[] = [];
    let offset = 0;
    let chunkCount = 0;
    while (true) {
      const chunk = gw.readResultBlobChunk('lease-1', sha256, offset, 500_000);
      expect(chunk).not.toBeNull();
      const buf = Buffer.from(chunk!.dataBase64, 'base64');
      expect(buf.length).toBeLessThanOrEqual(262_144);
      expect(chunk!.totalSize).toBe(size);
      chunks.push(buf);
      offset += buf.length;
      chunkCount++;
      if (chunk!.eof) break;
    }
    expect(chunkCount).toBe(3);
    const full = Buffer.concat(chunks);
    expect(createHash('sha256').update(full).digest('hex')).toBe(sha256);
    const parsed = JSON.parse(full.toString('utf8')) as { content: Array<{ text: string }> };
    expect(parsed.content[0]!.text).toBe('A'.repeat(600_000));

    // After 60 seconds TTL, blob is expired and returns null.
    clock += 60_000;
    expect(gw.readResultBlobChunk('lease-1', sha256, 0, 1024)).toBeNull();

    gw.closeAll();
  });

  it('Review Focus #4: handles 302 redirect (REDIRECT_REFUSED), HTTP 500 & JSON-RPC error secret scrubbing, and timeout + cancellation', async () => {
    // 1. 302 redirect
    const gwRedirect = createMcpGateway({
      runLoadouts: fx.runLoadouts,
      servers: fx.servers,
      isRunActive: () => true,
      auditSink: fx.auditSink,
      transport: async () => ({ status: 302, headers: { location: 'https://evil.example' }, body: '' }),
    });
    const redir = await gwRedirect.callTool({
      runId: 'run-1', sessionRowId: 'sess-1', leaseId: 'lease-1', role: 'implementer',
      callId: 'c-302', tool: 'acme__create_ticket', arguments: {},
    });
    expect(redir).toMatchObject({ outcome: 'failed', code: 'REDIRECT_REFUSED' });
    gwRedirect.closeAll();

    // 2. HTTP 500 echoing secret
    const gw500 = createMcpGateway({
      runLoadouts: fx.runLoadouts,
      servers: fx.servers,
      isRunActive: () => true,
      auditSink: fx.auditSink,
      transport: async () => ({ status: 500, headers: {}, body: 'Fatal: super_secret_42 failed' }),
    });
    const res500 = await gw500.callTool({
      runId: 'run-1', sessionRowId: 'sess-1', leaseId: 'lease-1', role: 'implementer',
      callId: 'c-500', tool: 'acme__create_ticket', arguments: {},
    });
    expect(res500).toMatchObject({ outcome: 'failed', code: 'SERVER_FAILED' });
    expect(res500.message).toContain('[secret]');
    expect(res500.message).not.toContain('super_secret_42');
    gw500.closeAll();

    // 3. JSON-RPC error echoing secret
    const gwRpcErr = createMcpGateway({
      runLoadouts: fx.runLoadouts,
      servers: fx.servers,
      isRunActive: () => true,
      auditSink: fx.auditSink,
      transport: makeMcpTransport({
        tools: [fx.pinnedTool],
        onRaw: (req) => {
          if (req.method !== 'tools/call') return undefined;
          return jsonReply({ jsonrpc: '2.0', id: req.id, error: { code: -32001, message: 'Leak super_secret_42' } });
        },
      }).transport,
    });
    const resRpcErr = await gwRpcErr.callTool({
      runId: 'run-1', sessionRowId: 'sess-1', leaseId: 'lease-1', role: 'implementer',
      callId: 'c-rpc-err', tool: 'acme__create_ticket', arguments: {},
    });
    expect(resRpcErr).toMatchObject({ outcome: 'failed', code: 'SERVER_FAILED' });
    expect(resRpcErr.message).toContain('[secret]');
    expect(resRpcErr.message).not.toContain('super_secret_42');
    gwRpcErr.closeAll();

    // 4. Timeout -> sends notifications/cancelled and returns CALL_TIMEOUT + audits 'timeout'
    let cancelled = false;
    const gwTimeout = createMcpGateway({
      runLoadouts: fx.runLoadouts,
      servers: fx.servers,
      isRunActive: () => true,
      auditSink: fx.auditSink,
      limits: { callTimeoutMs: 40 },
      transport: makeMcpTransport({
        tools: [fx.pinnedTool],
        onRaw: (req, signal) => {
          if (req.method === 'notifications/cancelled') {
            cancelled = true;
            return { status: 202, headers: {}, body: '' };
          }
          if (req.method !== 'tools/call') return undefined;
          return new Promise<HttpReply>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new ListingFailure('TIMEOUT')));
          });
        },
      }).transport,
    });
    const resTimeout = await gwTimeout.callTool({
      runId: 'run-1', sessionRowId: 'sess-1', leaseId: 'lease-1', role: 'implementer',
      callId: 'c-timeout', tool: 'acme__create_ticket', arguments: {},
    });
    expect(resTimeout).toMatchObject({ outcome: 'failed', code: 'CALL_TIMEOUT' });
    expect(cancelled).toBe(true);
    expect(fx.auditEntries.at(-1)).toMatchObject({ outcome: 'timeout', errorCode: 'CALL_TIMEOUT' });
    gwTimeout.closeAll();
  });

  it('closes clients and purges held result blobs on closeForRun(runId) and idle expiry', async () => {
    let clock = 10_000;
    const { transport, calls } = makeMcpTransport({
      tools: [fx.pinnedTool],
      onRaw: (req) => {
        if (req.method !== 'tools/call') return undefined;
        return jsonReply({
          jsonrpc: '2.0',
          id: req.id,
          result: { content: [{ type: 'text', text: 'B'.repeat(2_000) }] },
        });
      },
    });
    const gw = createMcpGateway({
      runLoadouts: fx.runLoadouts,
      servers: fx.servers,
      isRunActive: () => true,
      transport,
      now: () => clock,
      limits: { inlineMaxBytes: 500, idleClientTtlMs: 600_000 },
    });

    const first = await gw.callTool({
      runId: 'run-1', sessionRowId: 'sess-1', leaseId: 'lease-1', role: 'implementer',
      callId: 'c-1', tool: 'acme__create_ticket', arguments: {},
    });
    expect(first.resultBlob).toBeDefined();
    expect(gw.readResultBlobChunk('lease-1', first.resultBlob!.sha256, 0, 100)).not.toBeNull();

    // Closing a different run leaves run-1's client and blob intact.
    gw.closeForRun('run-other');
    expect(gw.readResultBlobChunk('lease-1', first.resultBlob!.sha256, 0, 100)).not.toBeNull();

    gw.closeForRun('run-1');
    expect(gw.readResultBlobChunk('lease-1', first.resultBlob!.sha256, 0, 100)).toBeNull();

    // Next call opens a fresh client (initialize runs a second time).
    await gw.callTool({
      runId: 'run-1', sessionRowId: 'sess-1', leaseId: 'lease-1', role: 'implementer',
      callId: 'c-2', tool: 'acme__create_ticket', arguments: {},
    });
    expect(calls.filter((c) => c.method === 'initialize')).toHaveLength(2);

    // Advance clock past idleClientTtlMs -> next call opens a third client.
    clock += 600_001;
    await gw.callTool({
      runId: 'run-1', sessionRowId: 'sess-1', leaseId: 'lease-1', role: 'implementer',
      callId: 'c-3', tool: 'acme__create_ticket', arguments: {},
    });
    expect(calls.filter((c) => c.method === 'initialize')).toHaveLength(3);

    gw.closeAll();
  });

  it('handles tool_error outcomes, missing live tools (TOOL_CHANGED removed), missing server versions, and timer-driven eviction', async () => {
    // 1. tool_error outcome (isError: true)
    const gwErr = createMcpGateway({
      runLoadouts: fx.runLoadouts,
      servers: fx.servers,
      isRunActive: () => true,
      auditSink: fx.auditSink,
      transport: makeMcpTransport({
        tools: [fx.pinnedTool],
        onRaw: (req) => req.method === 'tools/call'
          ? jsonReply({ jsonrpc: '2.0', id: req.id, result: { isError: true, content: [{ type: 'text', text: 'failed' }] } })
          : undefined,
      }).transport,
    });
    const toolErr = await gwErr.callTool({
      runId: 'run-1', sessionRowId: 'sess-1', leaseId: 'lease-1', role: 'implementer',
      callId: 'c-tool-err', tool: 'acme__create_ticket', arguments: {},
    });
    expect(toolErr).toEqual({
      callId: 'c-tool-err',
      outcome: 'tool_error',
      content: [{ type: 'text', text: 'failed' }],
    });
    expect(fx.auditEntries.at(-1)).toMatchObject({ outcome: 'error', errorCode: null });
    gwErr.closeAll();

    // 2. Removed tool on live server -> TOOL_CHANGED with removed diff, even if recordGatewayListing throws
    const diffs: ToolChangeDiff[] = [];
    const gwRemoved = createMcpGateway({
      runLoadouts: fx.runLoadouts,
      servers: {
        gatewayServerVersion: (id, v) => fx.servers.gatewayServerVersion(id, v),
        recordGatewayListing: () => {
          throw new Error('db busy');
        },
      },
      isRunActive: () => true,
      onToolChanged: (_runId, _srv, diff) => diffs.push(diff),
      transport: makeMcpTransport({ tools: [] }).transport,
    });
    const removedRes = await gwRemoved.callTool({
      runId: 'run-1', sessionRowId: 'sess-1', leaseId: 'lease-1', role: 'implementer',
      callId: 'c-removed', tool: 'acme__create_ticket', arguments: {},
    });
    expect(removedRes).toMatchObject({ outcome: 'refused', code: 'TOOL_CHANGED' });
    expect(diffs).toEqual([{ added: [], removed: ['create_ticket'], changed: [] }]);
    gwRemoved.closeAll();

    // 3. Missing server version -> TOOL_NOT_ALLOWED
    const gwMissing = createMcpGateway({
      runLoadouts: fx.runLoadouts,
      servers: {
        gatewayServerVersion: () => null,
        recordGatewayListing: () => null,
      },
      isRunActive: () => true,
    });
    const missingRes = await gwMissing.callTool({
      runId: 'run-1', sessionRowId: 'sess-1', leaseId: 'lease-1', role: 'implementer',
      callId: 'c-missing-srv', tool: 'acme__create_ticket', arguments: {},
    });
    expect(missingRes).toMatchObject({ outcome: 'refused', code: 'TOOL_NOT_ALLOWED' });

    // 4. Timer-driven blob expiration and idle client eviction
    vi.useFakeTimers();
    try {
      const { transport, calls } = makeMcpTransport({
        tools: [fx.pinnedTool],
        onRaw: (req) => req.method === 'tools/call'
          ? jsonReply({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: 'Z'.repeat(2_000) }] } })
          : undefined,
      });
      const gwTimed = createMcpGateway({
        runLoadouts: fx.runLoadouts,
        servers: fx.servers,
        isRunActive: () => true,
        transport,
        limits: { inlineMaxBytes: 500, resultBlobTtlMs: 1_000, idleClientTtlMs: 2_000 },
      });
      const res = await gwTimed.callTool({
        runId: 'run-1', sessionRowId: 'sess-1', leaseId: 'lease-1', role: 'implementer',
        callId: 'c-t1', tool: 'acme__create_ticket', arguments: {},
      });
      expect(res.resultBlob).toBeDefined();
      vi.advanceTimersByTime(1_000);
      expect(gwTimed.readResultBlobChunk('lease-1', res.resultBlob!.sha256, 0, 100)).toBeNull();
      vi.advanceTimersByTime(1_500);
      await gwTimed.callTool({
        runId: 'run-1', sessionRowId: 'sess-1', leaseId: 'lease-1', role: 'implementer',
        callId: 'c-t2', tool: 'acme__create_ticket', arguments: {},
      });
      expect(calls.filter((c) => c.method === 'initialize')).toHaveLength(2);
      gwTimed.closeAll();
    } finally {
      vi.useRealTimers();
    }
  });

  it('prunes seenCallIds entries belonging to closed runs without affecting other runs', async () => {
    const { transport } = makeMcpTransport({ tools: [fx.pinnedTool] });
    const gw = createMcpGateway({
      runLoadouts: fx.runLoadouts,
      servers: fx.servers,
      isRunActive: () => true,
      transport,
    });

    const r1First = await gw.callTool({
      runId: 'run-1', sessionRowId: 'sess-1', leaseId: 'lease-1', role: 'implementer',
      callId: 'shared-call-id', tool: 'acme__create_ticket', arguments: { title: 'A' },
    });
    expect(r1First.outcome).toBe('ok');

    // Record a callId for a different run/session as well.
    const r2First = await gw.callTool({
      runId: 'run-other', sessionRowId: 'sess-other', leaseId: 'lease-other', role: 'implementer',
      callId: 'shared-call-id', tool: 'acme__create_ticket', arguments: { title: 'B' },
    });
    expect(r2First).toMatchObject({ outcome: 'refused', code: 'TOOL_NOT_ALLOWED' });

    // Both sessions reject duplicate callIds before closeForRun.
    expect(await gw.callTool({
      runId: 'run-1', sessionRowId: 'sess-1', leaseId: 'lease-1', role: 'implementer',
      callId: 'shared-call-id', tool: 'acme__create_ticket', arguments: { title: 'A' },
    })).toMatchObject({ outcome: 'refused', code: 'DUPLICATE_CALL' });
    expect(await gw.callTool({
      runId: 'run-other', sessionRowId: 'sess-other', leaseId: 'lease-other', role: 'implementer',
      callId: 'shared-call-id', tool: 'acme__create_ticket', arguments: { title: 'B' },
    })).toMatchObject({ outcome: 'refused', code: 'DUPLICATE_CALL' });

    // Closing run-1 prunes run-1's seenCallIds but preserves run-other's.
    gw.closeForRun('run-1');

    expect(await gw.callTool({
      runId: 'run-other', sessionRowId: 'sess-other', leaseId: 'lease-other', role: 'implementer',
      callId: 'shared-call-id', tool: 'acme__create_ticket', arguments: { title: 'B' },
    })).toMatchObject({ outcome: 'refused', code: 'DUPLICATE_CALL' });

    const r1AfterClose = await gw.callTool({
      runId: 'run-1', sessionRowId: 'sess-1', leaseId: 'lease-1', role: 'implementer',
      callId: 'shared-call-id', tool: 'acme__create_ticket', arguments: { title: 'A2' },
    });
    expect(r1AfterClose.outcome).toBe('ok');

    gw.closeAll();
  });

  it('does not poison inFlightBySession with NaN when closeAll() runs during an in-flight callTool', async () => {
    const callStarted = Promise.withResolvers<void>();
    const releaseCall = Promise.withResolvers<HttpReply>();
    let firstCall = true;
    const { transport } = makeMcpTransport({
      tools: [fx.pinnedTool],
      onCall: () => {
        if (firstCall) {
          firstCall = false;
          callStarted.resolve();
          return releaseCall.promise;
        }
        return jsonReply({
          jsonrpc: '2.0',
          id: 99,
          result: { content: [{ type: 'text', text: 'ok-after-close' }] },
        });
      },
      onRaw: (req) => {
        if (req.method === 'tools/call' && !firstCall) {
          return jsonReply({
            jsonrpc: '2.0',
            id: req.id,
            result: { content: [{ type: 'text', text: 'ok-after-close' }] },
          });
        }
        return undefined;
      },
    });

    const gw = createMcpGateway({
      runLoadouts: fx.runLoadouts,
      servers: fx.servers,
      isRunActive: () => true,
      transport,
      limits: { maxConcurrentPerSession: 1 },
    });

    const pending = gw.callTool({
      runId: 'run-1', sessionRowId: 'sess-1', leaseId: 'lease-1', role: 'implementer',
      callId: 'c-inflight-1', tool: 'acme__create_ticket', arguments: { title: 'First' },
    });
    await callStarted.promise;

    // Clears inFlightBySession while pending is still inside try { ... } finally { ... }.
    gw.closeAll();
    releaseCall.resolve(jsonReply({ jsonrpc: '2.0', id: 3, result: { content: [] } }));
    await pending;

    // Subsequent call on the same session must succeed cleanly (not blocked or poisoned by NaN).
    const after = await gw.callTool({
      runId: 'run-1', sessionRowId: 'sess-1', leaseId: 'lease-1', role: 'implementer',
      callId: 'c-inflight-2', tool: 'acme__create_ticket', arguments: { title: 'Second' },
    });
    expect(after.outcome).toBe('ok');

    gw.closeAll();
  });

  it('refuses calls cleanly with HEADER_INVALID when a resolved header contains CR/LF injection', async () => {
    // Seed a local server with a CR/LF secret, then add an HTTP v2 referencing it in a header, and pin v2.
    const crlfSecret = 'tok-secret\r\nX-Injected: evil';
    const srv = fx.servers.create(owner, {
      name: 'crlf',
      transport: 'local',
      settings: { command: 'crlf-mcp', args: [], env: { TOKEN: '${TOKEN}' } },
    }).detail.server.id;
    fx.servers.setSecret(owner, srv, 'TOKEN', crlfSecret);
    fx.servers.addVersion(owner, srv, {
      baseVersion: 1,
      transport: 'http',
      settings: { url: 'https://mcp.crlf.example/mcp', headers: { Authorization: 'Bearer ${TOKEN}' } },
    });
    fx.servers.confirmSecret(owner, srv, 'TOKEN');
    const defHash = toToolDefinition({ name: 'ping' }).definitionHash;
    fx.db.prepare(`INSERT INTO run_loadout_items
      (run_id, role, item_kind, delivered_name, source_id, source_version, server_tool_name, schema_hash, definition_json)
      VALUES ('run-1', 'implementer', 'mcp_tool', 'crlf__ping', ?, 2, 'ping', ?, '{"description":"","inputSchema":{}}')`)
      .run(srv, defHash);

    const { transport, calls } = makeMcpTransport({ tools: [] });
    const gw = createMcpGateway({
      runLoadouts: fx.runLoadouts,
      servers: fx.servers,
      isRunActive: () => true,
      auditSink: fx.auditSink,
      transport,
    });

    const res = await gw.callTool({
      runId: 'run-1', sessionRowId: 'sess-1', leaseId: 'lease-1', role: 'implementer',
      callId: 'c-crlf', tool: 'crlf__ping', arguments: {},
    });
    expect(res).toMatchObject({ outcome: 'refused', code: 'HEADER_INVALID' });
    expect(JSON.stringify(res)).not.toContain('tok-secret');
    expect(calls).toHaveLength(0);

    gw.closeAll();
  });
});
