import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import SQLite from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrate } from '../../core/persistence/migrations.js';
import { createToolAuditStore } from '../runners/store/audit-store.js';
import {
  buildToolAuditEntry,
  recordToolAudit,
  sanitizeErrorMessage,
  scrubSecrets,
  toAuditOutcome,
  type ToolAuditEntry,
  type ToolAuditSink,
} from './audit.js';

describe('mcp-gateway audit helpers & SQL-free ToolAuditSink seam', () => {
  it('keeps mcp-gateway implementation files 100% SQL-free (ADR 0021)', () => {
    const sliceDir = resolve(import.meta.dirname);
    for (const file of ['constants.ts', 'audit.ts', 'remote-client.ts', 'module.ts']) {
      const source = readFileSync(resolve(sliceDir, file), 'utf8');
      expect(source).not.toMatch(/better-sqlite3/);
      expect(source).not.toMatch(/\b(?:INSERT\s+INTO|SELECT\s+\*\s+FROM|UPDATE\s+byoc_|DELETE\s+FROM)\b/i);
    }
  });

  it('maps wire ToolCallOutcome to byoc_tool_audit outcome', () => {
    expect(toAuditOutcome('ok')).toBe('ok');
    expect(toAuditOutcome('refused', 'TOOL_NOT_ALLOWED')).toBe('refused');
    expect(toAuditOutcome('tool_error')).toBe('error');
    expect(toAuditOutcome('failed', 'SERVER_FAILED')).toBe('error');
    expect(toAuditOutcome('failed', 'CALL_TIMEOUT')).toBe('timeout');
  });

  it('scrubs every occurrence of resolved secrets longest-first', () => {
    const scrubbed = scrubSecrets(
      'auth failed for super_secret_42 and secret and super_secret_42 again',
      ['secret', 'super_secret_42', '', 'super_secret_42'],
    );
    expect(scrubbed).toBe('auth failed for [secret] and [secret] and [secret] again');
    expect(scrubbed).not.toContain('super_secret_42');
    expect(scrubbed).not.toContain('secret_42');
    expect(scrubSecrets('plain text', [])).toBe('plain text');
    expect(scrubSecrets('plain text', ['', ''])).toBe('plain text');
    expect(scrubSecrets('', ['secret'])).toBe('');
  });

  it('sanitizes error messages by scrubbing secrets, removing control chars, and capping length', () => {
    const msg = sanitizeErrorMessage('HTTP 500:\r\nfailed token=super_secret_42\u0000\tend', ['super_secret_42'], 40);
    expect(msg).not.toContain('super_secret_42');
    expect(msg).toContain('[secret]');
    expect(msg).not.toMatch(/[\u0000-\u001F\u007F]/);
    expect(msg.length).toBeLessThanOrEqual(40);
    expect(sanitizeErrorMessage('short ok', [])).toBe('short ok');
  });

  it('builds strictly metadata-only audit entries with clamped bounds', () => {
    const extraInput = {
      id: 'audit-1',
      runId: 'run-1',
      sessionRowId: 'sess-1',
      role: 'implementer' as const,
      serverId: '',
      toolName: 'x'.repeat(300),
      outcome: 'refused' as const,
      errorCode: 'E'.repeat(120),
      durationMs: -5.7,
      requestBytes: 123.9,
      responseBytes: -1,
      occurredAt: 1_700_000_000_000,
      arguments: { secret: 'super_secret_42' },
      result: { secret: 'super_secret_42' },
    };

    const entry = buildToolAuditEntry(extraInput);
    expect(Object.keys(entry).sort()).toEqual([
      'durationMs',
      'errorCode',
      'id',
      'occurredAt',
      'outcome',
      'requestBytes',
      'responseBytes',
      'role',
      'runId',
      'serverId',
      'sessionRowId',
      'toolName',
    ]);
    expect(entry.serverId).toBe('unknown');
    expect(entry.toolName).toHaveLength(256);
    expect(entry.errorCode).toHaveLength(80);
    expect(entry.durationMs).toBe(0);
    expect(entry.requestBytes).toBe(123);
    expect(entry.responseBytes).toBe(0);
    expect(JSON.stringify(entry)).not.toContain('super_secret_42');
    expect(JSON.stringify(entry)).not.toContain('arguments');
    expect(JSON.stringify(entry)).not.toContain('result');
  });

  it('invokes injected ToolAuditSink and tolerates missing sink', () => {
    const record = vi.fn<(entry: ToolAuditEntry) => void>();
    const sink: ToolAuditSink = { record };

    const entry = recordToolAudit(sink, {
      id: 'audit-2',
      runId: 'run-1',
      sessionRowId: 'sess-1',
      role: 'planner',
      serverId: 'srv-1',
      toolName: 'acme__search',
      outcome: 'ok',
      errorCode: null,
      durationMs: 42,
      requestBytes: 18,
      responseBytes: 256,
      occurredAt: 1000,
    });

    expect(record).toHaveBeenCalledExactlyOnceWith(entry);
    expect(() => recordToolAudit(undefined, { ...entry, errorCode: '' })).not.toThrow();
    expect(buildToolAuditEntry({ ...entry, errorCode: '', toolName: '' })).toMatchObject({
      errorCode: null,
      toolName: 'unknown',
    });
  });

  describe('Runners ToolAuditSink SQLite persistence (byoc_tool_audit)', () => {
    let db: SQLite.Database;

    beforeEach(() => {
      db = new SQLite(':memory:');
      db.pragma('foreign_keys = ON');
      migrate(db);
      db.exec(`
        INSERT INTO users (id) VALUES ('owner');
        INSERT INTO identities (id, user_id, provider, issuer, subject)
          VALUES ('ident-1', 'owner', 'github', 'portal:github.com', '42');
        INSERT INTO delegated_grants (id, user_id, identity_id, host_id, purpose, registration_binding, credential_ref)
          VALUES ('grant-1', 'owner', 'ident-1', 'github.com', 'portal', 'app', 'ref');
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
          VALUES ('sess-1', 'run-1', NULL, 'planner', 'factory_managed', 'gpt-5', 1, 1, 1);
      `);
    });

    afterEach(() => {
      db.close();
    });

    it('persists metadata-only entries via runners audit-store ToolAuditSink into STRICT byoc_tool_audit', () => {
      const auditStore = createToolAuditStore(db);

      recordToolAudit(auditStore, {
        id: 'audit-sql-1',
        runId: 'run-1',
        sessionRowId: 'sess-1',
        role: 'implementer',
        serverId: 'srv-1',
        toolName: 'acme__create_ticket',
        outcome: toAuditOutcome('failed', 'CALL_TIMEOUT'),
        errorCode: 'CALL_TIMEOUT',
        durationMs: 60_000,
        requestBytes: 120,
        responseBytes: 0,
        occurredAt: 5000,
      });

      expect(auditStore.listToolAuditForRun('run-1')).toEqual([
        {
          id: 'audit-sql-1',
          runId: 'run-1',
          sessionRowId: 'sess-1',
          role: 'implementer',
          serverId: 'srv-1',
          toolName: 'acme__create_ticket',
          outcome: 'timeout',
          errorCode: 'CALL_TIMEOUT',
          durationMs: 60_000,
          requestBytes: 120,
          responseBytes: 0,
          occurredAt: 5000,
        },
      ]);
    });
  });
});
