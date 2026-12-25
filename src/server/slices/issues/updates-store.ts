import { createHash, randomUUID } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import type { Requester } from '../../../shared/core/types.js';
import type { IssueUpdatedDto } from '../../../shared/slices/issues/schemas.js';
import { ApiFailure } from '../../core/http/problems.js';
import type { IssueUpdatesPort, StartedIssueUpdate } from './types.js';

interface UpdateRow {
  id: string;
  created_at: number;
  connection_id: string;
  work_item_key: string;
  request_id: string;
  request_hash: string;
  connection_generation: number;
  state: 'in_flight' | 'confirmed' | 'uncertain' | 'failed';
  provider_ref: string | null;
  result_json: string | null;
  problem_code: string | null;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, canonical(item)]),
  );
}

/** Computes a deterministic SHA-256 hex digest over canonicalized issue-update inputs. */
export const issueUpdateFingerprint = (input: unknown): string =>
  createHash('sha256').update(JSON.stringify(canonical(input))).digest('hex');

/**
 * Opens the `repository_issue_updates` SQLite idempotency ledger tracking `in_flight`,
 * `confirmed`, `uncertain`, and `failed` external issue update effects.
 */
export function createIssueUpdates(
  db: SQLite.Database,
  now: () => number = Date.now,
): IssueUpdatesPort {
  const lookup = db.prepare<{ owner: string; request: string }, UpdateRow>(`SELECT * FROM repository_issue_updates
    WHERE requester_id=@owner AND id=coalesce(
      (SELECT receipt_id FROM issue_creation_aliases WHERE requester_id=@owner AND request_id=@request),
      (SELECT id FROM repository_issue_updates WHERE requester_id=@owner AND request_id=@request))`);
  const find = (owner: string, request: string) => lookup.get({ owner, request });
  const alias = db.prepare(`INSERT INTO issue_creation_aliases(requester_id, request_id, receipt_id) VALUES (?,?,?)
    ON CONFLICT(requester_id, request_id) DO UPDATE SET receipt_id=excluded.receipt_id`);
  const redirect = db.prepare('UPDATE issue_creation_aliases SET receipt_id=? WHERE requester_id=? AND receipt_id=?');
  const insert = db.prepare(`INSERT INTO repository_issue_updates
    (id,requester_id,connection_id,work_item_key,request_id,request_hash,connection_generation,state,
      created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,'in_flight',?,?) ON CONFLICT(requester_id,request_id) DO NOTHING`);
  const confirm = db.prepare(`UPDATE repository_issue_updates
    SET state='confirmed',provider_ref=?,result_json=?,problem_code=NULL,updated_at=?
    WHERE id=? AND state IN ('in_flight','uncertain')`);
  const settle = db.prepare(`UPDATE repository_issue_updates SET state=?,problem_code=?,updated_at=?
    WHERE id=? AND state='in_flight'`);
  const interrupted = db.prepare(`UPDATE repository_issue_updates
    SET state='uncertain',problem_code='PROVIDER_ERROR',updated_at=? WHERE state='in_flight'`);
  const retry = db.prepare(`UPDATE repository_issue_updates SET state='in_flight',problem_code=NULL,updated_at=?
    WHERE id=? AND state='failed'`);
  const pending = db.prepare<[string, string, string, string | null], UpdateRow>(`SELECT * FROM repository_issue_updates
    WHERE requester_id=? AND connection_id=? AND work_item_key=? AND state IN ('in_flight','uncertain')
    AND request_hash=coalesce(?,request_hash) LIMIT 1`);

  function result(row: UpdateRow): StartedIssueUpdate {
    if (row.state === 'confirmed' && row.result_json) {
      return { state: 'confirmed', result: JSON.parse(row.result_json) as IssueUpdatedDto };
    }
    if (row.state === 'failed' && row.problem_code) {
      return { state: 'failed', code: row.problem_code as ApiFailure['code'] };
    }
    return { state: row.state === 'uncertain' ? 'uncertain' : 'pending' };
  }

  function checked(row: UpdateRow, fingerprint: string): void {
    if (row.request_hash !== fingerprint) throw new ApiFailure('REQUEST_ID_REUSED');
  }

  return {
    pendingCreation(requester, connectionId, workItemKey, fingerprint) {
      return pending.get(requester.id, connectionId, workItemKey, fingerprint ?? null)?.request_id;
    },
    begin: db.transaction(
      (
        requester: Requester,
        input: {
          connectionId: string;
          connectionGeneration: number;
          workItemKey: string;
          requestId: string;
          fingerprint: string;
        },
      ): StartedIssueUpdate => {
        const existing = find(requester.id, input.requestId);
        if (existing) {
          checked(existing, input.fingerprint);
          if (existing.state !== 'failed' || !existing.work_item_key.startsWith('create:')) return result(existing);
        }
        if (input.workItemKey.startsWith('create:')) {
          const original = pending.get(requester.id, input.connectionId, input.workItemKey, input.fingerprint);
          if (original) {
            if (existing) redirect.run(original.id, requester.id, existing.id);
            alias.run(requester.id, existing?.request_id ?? input.requestId, original.id);
            return result(original);
          }
        }
        if (existing) {
          retry.run(now(), existing.id);
          return { state: 'perform', id: existing.id };
        }
        const at = now();
        const id = randomUUID();
        insert.run(
          id,
          requester.id,
          input.connectionId,
          input.workItemKey,
          input.requestId,
          input.fingerprint,
          input.connectionGeneration,
          at,
          at,
        );
        const started = find(requester.id, input.requestId)!;
        checked(started, input.fingerprint);
        return started.id === id ? { state: 'perform', id } : result(started);
      },
    ).immediate,
    existing(
      requester: Requester,
      requestId: string,
      fingerprint: string,
    ) {
      const row = find(requester.id, requestId);
      if (!row) return undefined;
      checked(row, fingerprint);
      const current = result(row);
      return { id: row.id, createdAt: row.created_at, state: current.state, result: current };
    },
    confirm(id: string, providerRef: string, value: IssueUpdatedDto) {
      confirm.run(providerRef, JSON.stringify(value), now(), id);
    },
    fail(id: string, code: ApiFailure['code']) {
      settle.run('failed', code, now(), id);
    },
    uncertain(id: string, code: ApiFailure['code']) {
      settle.run('uncertain', code, now(), id);
    },
    recoverInterrupted() {
      return interrupted.run(now()).changes;
    },
  };
}
