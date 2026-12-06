import SQLite from 'better-sqlite3';
import { expect, it, vi } from 'vitest';
import { planIssueAction } from '../../shared/api/issue-actions.js';
import { ApiFailure, PartialWriteFailure } from '../http/problems.js';
import { migrate } from '../persistence/migrations.js';
import { createRepositoryIssueEffects } from './issue-effects.js';
import type { IssueRow, RepositoryProvider } from './provider.js';

const row: IssueRow = {
  key: '99', title: 'Issue', url: 'https://github.com/org/repo/issues/99', state: 'open', author: null,
  createdAt: '2026-12-04T00:00:00Z', assignees: [], revision: 'revision-1', taskId: null, linkedPr: null,
  launch: { available: false, reasonCode: 'DISABLED' }, workflowStatus: 'todo',
  triage: { available: true },
};

function fixture() {
  const db = new SQLite(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db);
  db.exec(`INSERT INTO users VALUES ('user');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('identity','user','github','github.com','42');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('repo','github','github.com','org','17','https://github.com/org/repo');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at)
      VALUES ('connection','repo','user','identity',1)`);
  const provider = {
    issueActionCapability: vi.fn<RepositoryProvider['issueActionCapability']>(async () => ({ available: true })),
    applyIssueAction: vi.fn<RepositoryProvider['applyIssueAction']>(async () => ({ providerRef: '999#99', issue: row })),
    reconcileIssueAction: vi.fn<RepositoryProvider['reconcileIssueAction']>(async () => ({ state: 'absent' })),
    issues: vi.fn(), pullRequests: vi.fn(), issue: vi.fn(), checks: vi.fn(),
  } satisfies RepositoryProvider;
  return { db, effects: createRepositoryIssueEffects(db, () => 100), provider };
}

function input(requestId = 'request-1') {
  const planned = planIssueAction('todo', '99');
  if (!planned.valid) throw new Error('fixture action is invalid');
  return {
    connectionId: 'connection', requestId, connectionGeneration: 1, issueKey: '99',
    expectedRevision: 'revision-1', plan: planned.plan,
  };
}

it('reserves and confirms a mapped issue action, and replays the request without another provider write', async () => {
  const { db, effects, provider } = fixture();
  try {
    const first = await effects.perform(provider, input());
    const replay = await effects.perform(provider, input());
    expect(first).toMatchObject({ state: 'confirmed', providerRef: '999#99' });
    expect(replay).toMatchObject({ state: 'confirmed', providerRef: '999#99' });
    expect(provider.issueActionCapability).toHaveBeenCalledTimes(1);
    expect(provider.applyIssueAction).toHaveBeenCalledTimes(1);
    expect(db.prepare('SELECT count(*) AS count FROM repository_issue_effects').get()).toEqual({ count: 1 });
  } finally { db.close(); }
});

it('binds an idempotency id to its connection, issue, revision and mapped plan', async () => {
  const { db, effects } = fixture();
  try {
    effects.reserve(input());
    expect(() => effects.reserve({ ...input(), expectedRevision: 'revision-2' })).toThrow('REQUEST_ID_REUSED');
    expect(() => effects.reserve({ ...input(), issueKey: '100' })).toThrow('REQUEST_ID_REUSED');
    const planned = planIssueAction('done', '99');
    if (!planned.valid) throw new Error('fixture action is invalid');
    expect(() => effects.reserve({ ...input(), plan: planned.plan })).toThrow('REQUEST_ID_REUSED');
  } finally { db.close(); }
});

it.each(['connectionGeneration', 'issueKey', 'expectedRevision', 'plan'] as const)(
  'refuses a mismatched %s replay of a confirmed effect before returning its receipt',
  async (field) => {
    const { db, effects, provider } = fixture();
    try {
      await effects.perform(provider, input());
      const changed = field === 'plan' ? { ...input(), plan: { kind: 'close', reason: 'completed', duplicateOf: null } as const } :
        { ...input(), [field]: field === 'connectionGeneration' ? 2 : 'changed' };
      await expect(effects.perform(provider, changed)).rejects.toMatchObject({ code: 'REQUEST_ID_REUSED' });
      expect(provider.issueActionCapability).toHaveBeenCalledTimes(1);
      expect(provider.applyIssueAction).toHaveBeenCalledTimes(1);
    } finally { db.close(); }
  },
);

it('refuses a mismatched replay of an uncertain effect before reconciliation', async () => {
  const { db, effects, provider } = fixture();
  try {
    provider.applyIssueAction.mockRejectedValueOnce(new ApiFailure('PROVIDER_ERROR'));
    await effects.perform(provider, input());
    await expect(effects.perform(provider, { ...input(), expectedRevision: 'changed' }))
      .rejects.toMatchObject({ code: 'REQUEST_ID_REUSED' });
    expect(provider.reconcileIssueAction).not.toHaveBeenCalled();
  } finally { db.close(); }
});

it('keeps uncertain writes unsettled and only reconciles on a repeat', async () => {
  const { db, effects, provider } = fixture();
  try {
    provider.applyIssueAction.mockRejectedValueOnce(new ApiFailure('PROVIDER_ERROR'));
    expect(await effects.perform(provider, input())).toMatchObject({ state: 'uncertain' });
    expect(provider.reconcileIssueAction).not.toHaveBeenCalled();
    const repeated = await effects.perform(provider, input());
    expect(repeated).toMatchObject({ state: 'reserved' });
    expect(provider.applyIssueAction).toHaveBeenCalledTimes(1);
    expect(provider.reconcileIssueAction).toHaveBeenCalledTimes(1);
  } finally { db.close(); }
});

it.each(['ACCESS_DENIED', 'NOT_FOUND', 'INVALID_REQUEST', 'PROVIDER_ERROR'] as const)(
  'keeps a partial %s failure uncertain so the original code can be reconciled',
  async (code) => {
    const { db, effects, provider } = fixture();
    try {
      provider.applyIssueAction.mockRejectedValueOnce(new PartialWriteFailure(code));
      expect(await effects.perform(provider, input())).toMatchObject({
        state: 'uncertain', problemCode: code,
      });
    } finally { db.close(); }
  },
);

it('turns interrupted writes uncertain and records safe refusals without retrying them', async () => {
  const { db, effects, provider } = fixture();
  try {
    const reserved = effects.reserve(input('interrupted'));
    const asInFlight = db.prepare(`UPDATE repository_issue_effects
      SET state='in_flight',attempts=1,provider_ref=NULL WHERE id=?`);
    asInFlight.run(reserved.id);
    expect(effects.recoverInterrupted()).toBe(1);
    expect(effects.read(reserved.id)).toMatchObject({ state: 'uncertain', problemCode: 'PROVIDER_ERROR' });

    provider.applyIssueAction.mockRejectedValueOnce(new ApiFailure('INVALID_REQUEST'));
    await expect(effects.perform(provider, input('refused'))).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(effects.find('connection', 'refused')).toMatchObject({ state: 'failed', problemCode: 'INVALID_REQUEST' });
  } finally { db.close(); }
});

it('keeps unsupported providers unavailable without starting an effect', async () => {
  const { db, effects, provider } = fixture();
  try {
    provider.issueActionCapability.mockResolvedValueOnce({ available: false, reasonCode: 'PLATFORM_UNSUPPORTED' });
    await expect(effects.perform(provider, input())).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
    expect(provider.applyIssueAction).not.toHaveBeenCalled();
    expect(effects.find('connection', 'request-1')).toBeUndefined();
  } finally { db.close(); }
});

it('accepts a route-level capability check without checking it again', async () => {
  const { db, effects, provider } = fixture();
  try {
    await expect(effects.perform(provider, input(), { capabilityChecked: true }))
      .resolves.toMatchObject({ state: 'confirmed' });
    expect(provider.issueActionCapability).not.toHaveBeenCalled();
    expect(provider.applyIssueAction).toHaveBeenCalledTimes(1);
  } finally { db.close(); }
});

it('marks a rate-limited write uncertain and reconciles before it can be repeated', async () => {
  const { db, effects, provider } = fixture();
  try {
    provider.applyIssueAction.mockRejectedValueOnce(new ApiFailure('RATE_LIMITED', 12));
    expect(await effects.perform(provider, input())).toMatchObject({ state: 'uncertain', problemCode: 'RATE_LIMITED' });
    expect(await effects.perform(provider, input())).toMatchObject({ state: 'reserved' });
    expect(provider.reconcileIssueAction).toHaveBeenCalledTimes(1);
    expect(provider.applyIssueAction).toHaveBeenCalledTimes(1);
    expect(db.prepare(`SELECT attempts FROM repository_issue_effects WHERE request_id='request-1'`).get())
      .toEqual({ attempts: 1 });
  } finally { db.close(); }
});

it('persists a confirmed duplicate-comment stage and retries only the missing close', async () => {
  const { db, effects, provider } = fixture();
  try {
    const duplicate = planIssueAction('duplicate-of', '99', '#50');
    if (!duplicate.valid) throw new Error('fixture action is invalid');
    const duplicateInput = { ...input(), plan: duplicate.plan };
    provider.applyIssueAction
      .mockRejectedValueOnce(new ApiFailure('PROVIDER_ERROR'))
      .mockResolvedValueOnce({ providerRef: '999#99', issue: row });
    provider.reconcileIssueAction.mockResolvedValueOnce({ state: 'duplicate_comment_confirmed' });

    expect(await effects.perform(provider, duplicateInput)).toMatchObject({ state: 'uncertain' });
    expect(await effects.perform(provider, duplicateInput)).toMatchObject({ state: 'confirmed' });
    expect(provider.applyIssueAction).toHaveBeenCalledTimes(2);
    expect(provider.applyIssueAction.mock.calls[1]?.[0]).toMatchObject({
      stage: 'duplicate_comment_confirmed',
    });
    expect(effects.find('connection', 'request-1')).toMatchObject({
      stage: 'duplicate_comment_confirmed', state: 'confirmed',
    });
  } finally { db.close(); }
});

it('keeps a refused recovery close retryable with its durable comment stage', async () => {
  const { db, effects, provider } = fixture();
  try {
    const duplicate = planIssueAction('duplicate-of', '99', '#50');
    if (!duplicate.valid) throw new Error('fixture action is invalid');
    const duplicateInput = { ...input(), plan: duplicate.plan };
    provider.applyIssueAction
      .mockRejectedValueOnce(new ApiFailure('PROVIDER_ERROR'))
      .mockRejectedValueOnce(new ApiFailure('ACCESS_DENIED'));
    provider.reconcileIssueAction.mockResolvedValue({ state: 'duplicate_comment_confirmed' });

    await effects.perform(provider, duplicateInput);
    expect(await effects.perform(provider, duplicateInput)).toMatchObject({
      state: 'uncertain', problemCode: 'ACCESS_DENIED', stage: 'duplicate_comment_confirmed',
    });
    expect(provider.applyIssueAction.mock.calls[1]?.[0]).toMatchObject({
      stage: 'duplicate_comment_confirmed',
    });
  } finally { db.close(); }
});

it('coalesces concurrent submissions with the same request id onto one provider write', async () => {
  const { db, effects, provider } = fixture();
  try {
    let release: (() => void) | undefined;
    provider.applyIssueAction.mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve({ providerRef: '999#99', issue: row });
    }));
    const first = effects.perform(provider, input());
    const second = effects.perform(provider, input());
    await vi.waitFor(() => expect(provider.applyIssueAction).toHaveBeenCalledTimes(1));
    release?.();
    const [one, two] = await Promise.all([first, second]);
    expect(one).toEqual(two);
    expect(one).toMatchObject({ state: 'confirmed' });
    expect(provider.issueActionCapability).toHaveBeenCalledTimes(1);
  } finally { db.close(); }
});

it('never returns a persisted in-flight row as a completed action receipt', async () => {
  const { db, effects, provider } = fixture();
  try {
    const reserved = effects.reserve(input());
    db.prepare(`UPDATE repository_issue_effects SET state='in_flight',attempts=1 WHERE id=?`).run(reserved.id);
    await expect(effects.perform(provider, input())).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
    expect(provider.applyIssueAction).not.toHaveBeenCalled();
  } finally { db.close(); }
});
