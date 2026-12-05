import { randomUUID } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import type { IssueActionPlan } from '../../shared/api/issue-actions.js';
import { ApiFailure, PartialWriteFailure } from '../http/problems.js';
import type { RepositoryIssueEffect, RepositoryProvider } from './provider.js';

type EffectRow = {
  id: string; connection_id: string; request_id: string; connection_generation: number; issue_key: string;
  expected_revision: string; plan_json: string; state: RepositoryIssueEffect['state']; provider_ref: string | null;
  stage: RepositoryIssueEffect['stage']; problem_code: string | null; attempts: number; reserved_at: number; updated_at: number;
};

const toEffect = (row: EffectRow): RepositoryIssueEffect => ({
  id: row.id, connectionId: row.connection_id, requestId: row.request_id,
  connectionGeneration: row.connection_generation, issueKey: row.issue_key, expectedRevision: row.expected_revision,
  plan: JSON.parse(row.plan_json) as IssueActionPlan, state: row.state, stage: row.stage, providerRef: row.provider_ref,
  problemCode: row.problem_code, reservedAt: row.reserved_at, updatedAt: row.updated_at,
});

const refused = new Set(['ACCESS_DENIED', 'AUTH_REQUIRED', 'NOT_FOUND', 'INVALID_REQUEST', 'ISSUE_CHANGED',
  'CAPABILITY_UNAVAILABLE']);

export function createRepositoryIssueEffects(db: SQLite.Database, now: () => number = Date.now) {
  const insert = db.prepare(`INSERT INTO repository_issue_effects
    (id,connection_id,request_id,connection_generation,issue_key,expected_revision,plan_json,state,
      reserved_at,updated_at)
    VALUES (?,?,?,?,?,?,?,'reserved',?,?)
    ON CONFLICT(connection_id,request_id) DO NOTHING`);
  const byRequest = db.prepare<[string, string], EffectRow>(
    'SELECT * FROM repository_issue_effects WHERE connection_id=? AND request_id=?',
  );
  const byId = db.prepare<[string], EffectRow>('SELECT * FROM repository_issue_effects WHERE id=?');
  const begin = db.prepare<[number, string], EffectRow>(`UPDATE repository_issue_effects
    SET state='in_flight',attempts=attempts+1,problem_code=NULL,updated_at=?
    WHERE id=? AND state='reserved' RETURNING *`);
  const confirm = db.prepare(`UPDATE repository_issue_effects
    SET state='confirmed',provider_ref=?,problem_code=NULL,updated_at=? WHERE id=? AND state='in_flight'`);
  const settleConfirmed = db.prepare(`UPDATE repository_issue_effects
    SET state='confirmed',provider_ref=?,problem_code=NULL,updated_at=? WHERE id=?`);
  const fail = db.prepare(`UPDATE repository_issue_effects
    SET state='failed',problem_code=?,updated_at=? WHERE id=? AND state='in_flight'`);
  const uncertain = db.prepare(`UPDATE repository_issue_effects
    SET state='uncertain',problem_code=?,updated_at=? WHERE id=? AND state='in_flight'`);
  const release = db.prepare(`UPDATE repository_issue_effects
    SET state='reserved',problem_code=NULL,updated_at=? WHERE id=? AND state='uncertain'`);
  const markDuplicateComment = db.prepare(`UPDATE repository_issue_effects
    SET state='reserved',stage='duplicate_comment_confirmed',problem_code=NULL,updated_at=?
    WHERE id=? AND state='uncertain'`);
  const interrupted = db.prepare(`UPDATE repository_issue_effects
    SET state='uncertain',problem_code='PROVIDER_ERROR',updated_at=? WHERE state='in_flight'`);

  const read = (id: string) => {
    const row = byId.get(id);
    return row && toEffect(row);
  };
  const find = (connectionId: string, requestId: string) => {
    const row = byRequest.get(connectionId, requestId);
    return row && toEffect(row);
  };

  const reserve = db.transaction((input: {
    connectionId: string; requestId: string; connectionGeneration: number; issueKey: string;
    expectedRevision: string; plan: IssueActionPlan;
  }) => {
    const plan = JSON.stringify(input.plan);
    const at = now();
    insert.run(randomUUID(), input.connectionId, input.requestId, input.connectionGeneration, input.issueKey,
      input.expectedRevision, plan, at, at);
    const effect = toEffect(byRequest.get(input.connectionId, input.requestId) as EffectRow);
    if (effect.connectionGeneration !== input.connectionGeneration || effect.issueKey !== input.issueKey ||
      effect.expectedRevision !== input.expectedRevision || JSON.stringify(effect.plan) !== plan) {
      throw new ApiFailure('REQUEST_ID_REUSED');
    }
    return effect;
  }).immediate;

  type EffectInput = Parameters<typeof reserve>[0];
  function assertReplay(effect: Pick<RepositoryIssueEffect, 'connectionGeneration' | 'issueKey' | 'expectedRevision' | 'plan'>, input: EffectInput) {
    if (effect.connectionGeneration !== input.connectionGeneration || effect.issueKey !== input.issueKey ||
      effect.expectedRevision !== input.expectedRevision || JSON.stringify(effect.plan) !== JSON.stringify(input.plan)) {
      throw new ApiFailure('REQUEST_ID_REUSED');
    }
  }

  async function reconcile(provider: RepositoryProvider, effect: RepositoryIssueEffect) {
    const result = await provider.reconcileIssueAction(effect);
    if (result.state === 'confirmed') {
      settleConfirmed.run(result.providerRef, now(), effect.id);
      return { ...(read(effect.id) as RepositoryIssueEffect), issue: result.issue };
    }
    if (result.state === 'duplicate_comment_confirmed') markDuplicateComment.run(now(), effect.id);
    else if (result.state === 'absent') release.run(now(), effect.id);
    return read(effect.id) as RepositoryIssueEffect;
  }

  const inFlight = new Map<string, { input: EffectInput; promise: Promise<RepositoryIssueEffect> }>();
  const performNow = async (
    provider: RepositoryProvider,
    input: EffectInput,
    options: { capabilityChecked?: boolean } = {},
  ) => {
    const prior = find(input.connectionId, input.requestId);
    if (prior) assertReplay(prior, input);
    if (prior?.state === 'confirmed') return prior;
    if (prior?.state === 'uncertain') {
      const reconciled = await reconcile(provider, prior);
      if (reconciled.stage !== 'duplicate_comment_confirmed') return reconciled;
    }
    if (prior?.state === 'failed') throw new ApiFailure(prior.problemCode === 'RATE_LIMITED' ? 'RATE_LIMITED' :
      refused.has(prior.problemCode ?? '') ? prior.problemCode as ApiFailure['code'] : 'PROVIDER_ERROR');
    if (prior?.state === 'in_flight') throw new ApiFailure('PROVIDER_ERROR');
    if (!options.capabilityChecked) {
      const capability = await provider.issueActionCapability();
      if (!capability.available) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    }
    const effect = reserve(input);
    const begun = begin.get(now(), effect.id);
    if (!begun) throw new ApiFailure('PROVIDER_ERROR');
    const active = toEffect(begun);
    try {
      const result = await provider.applyIssueAction(active);
      confirm.run(result.providerRef, now(), active.id);
      return { ...(read(active.id) as RepositoryIssueEffect), issue: result.issue };
    } catch (error) {
      const code = error instanceof ApiFailure ? error.code : 'PROVIDER_ERROR';
      if (code === 'RATE_LIMITED') {
        uncertain.run(code, now(), active.id);
        return { ...(read(active.id) as RepositoryIssueEffect), retryAfter: error instanceof ApiFailure ? error.retryAfter : undefined };
      }
      if (refused.has(code) && !(error instanceof PartialWriteFailure) &&
        active.stage !== 'duplicate_comment_confirmed') {
        fail.run(code, now(), active.id);
        if (error instanceof ApiFailure) throw error;
        throw new ApiFailure('PROVIDER_ERROR');
      }
      uncertain.run(code, now(), active.id);
      return read(active.id) as RepositoryIssueEffect;
    }
  };

  return {
    reserve,
    find,
    async perform(
      provider: RepositoryProvider,
      input: EffectInput,
      options: { capabilityChecked?: boolean } = {},
    ) {
      const key = JSON.stringify([input.connectionId, input.requestId]);
      const existing = inFlight.get(key);
      if (existing) {
        assertReplay({
          connectionGeneration: existing.input.connectionGeneration, issueKey: existing.input.issueKey,
          expectedRevision: existing.input.expectedRevision, plan: existing.input.plan,
        }, input);
        return existing.promise;
      }
      const promise = performNow(provider, input, options);
      inFlight.set(key, { input, promise });
      try {
        return await promise;
      } finally {
        if (inFlight.get(key)?.promise === promise) inFlight.delete(key);
      }
    },
    reconcile,
    read,
    recoverInterrupted(): number { return interrupted.run(now()).changes; },
  };
}

export type RepositoryIssueEffects = ReturnType<typeof createRepositoryIssueEffects>;
