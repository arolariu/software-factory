import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ApiFailure, PartialWriteFailure } from '../http/problems.js';
import { migrate } from '../persistence/migrations.js';
import { openDatabase } from '../persistence/open.js';
import {
  createRepositoryService, defaultRepositoryAutoSyncPolicy, parseRepositoryAutoSyncPolicy,
  type RepositoryAutoSyncPolicy,
} from './sync.js';
import type { RepositoryAccess, RepositoryProvider } from './provider.js';

const requester = { id: 'user' };
const row = (key: string) => ({
  key, title: `Issue ${key}`, url: `https://github.com/org/repo/issues/${key}`, state: 'open' as const,
  author: null, createdAt: '2026-11-27T00:00:00Z', assignees: [], revision: null, taskId: null, linkedPr: null,
  launch: { available: false as const, reasonCode: 'CAPABILITY_UNAVAILABLE' },
  workflowStatus: null, triage: { available: false as const, reasonCode: 'CAPABILITY_UNAVAILABLE' },
});
const connection: RepositoryAccess = {
  id: 'conn', repoId: 'repo', generation: 1, grantId: 'grant', provider: 'github',
  repositoryId: '17', scope: '16', target: { host: 'github.com', scope: 'org', project: null, name: 'repo' },
};
let root: string;
let db: ReturnType<typeof openDatabase>;
let current: RepositoryAccess;
let grant: 'valid' | 'denied' | 'unverified';
let clock: number;
const resolve = vi.fn((id: string, owner: { id: string }) => id === current.id && owner.id === requester.id ? current : undefined);
const readGrant = vi.fn(() => grant);
const verify = vi.fn(async () => undefined);
const deny = vi.fn(() => { grant = 'denied'; });
const recordVerification = vi.fn(() => { grant = 'valid'; });
const issues = vi.fn<RepositoryProvider['issues']>();
const pullRequests = vi.fn<RepositoryProvider['pullRequests']>();
const issue = vi.fn<RepositoryProvider['issue']>();
const checks = vi.fn<RepositoryProvider['checks']>();
const issueActionCapability = vi.fn<RepositoryProvider['issueActionCapability']>(
  async () => ({ available: false, reasonCode: 'PLATFORM_UNSUPPORTED' }),
);
const applyIssueAction = vi.fn<RepositoryProvider['applyIssueAction']>();
const reconcileIssueAction = vi.fn<RepositoryProvider['reconcileIssueAction']>();

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'factory-sync-'));
  db = openDatabase(join(root, 'db.sqlite'));
  migrate(db);
  db.exec(`INSERT INTO users VALUES ('user');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('identity','user','github','github.com','42');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url) VALUES ('repo','github','github.com','16','17','https://github.com/org/repo');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('conn','repo','user','identity',0);`);
  current = { ...connection };
  grant = 'valid';
  clock = 1_800_000_000_000;
  vi.clearAllMocks();
  issues.mockReset().mockResolvedValue([row('1'), row('2')]);
  pullRequests.mockReset().mockResolvedValue([]);
  issue.mockReset();
  checks.mockReset();
  issueActionCapability.mockReset().mockResolvedValue({ available: true });
  applyIssueAction.mockReset().mockResolvedValue({ providerRef: '999#99', issue: row('99') });
  reconcileIssueAction.mockReset().mockResolvedValue({ state: 'absent' });
});
afterEach(() => { db.close(); rmSync(root, { recursive: true }); });

const readProvider = () => ({
  issues, pullRequests, issue, checks, issueActionCapability, applyIssueAction, reconcileIssueAction,
});

function service(provider = readProvider,
  automaticSync: RepositoryAutoSyncPolicy = defaultRepositoryAutoSyncPolicy) {
  return createRepositoryService({
    db, cursorKey: Buffer.alloc(32), now: () => clock, automaticSync,
    access: { resolve, readGrant, verify, deny, recordVerification },
    provider,
  });
}

it('reserves issue actions through the live connection and replays by request id', async () => {
  const api = service();
  const input = { requestId: 'request-1', expectedRevision: 'revision-1', action: 'done' as const };
  applyIssueAction.mockResolvedValue({ providerRef: '999#99', issue: row('99') });
  issue.mockResolvedValue({
    issue: row('99'), description: { format: 'text', content: '' }, fields: [], related: [],
    comments: { items: [], nextCursor: null },
  });
  const first = await api.issueAction(requester, 'conn', '99', input);
  const replay = await api.issueAction(requester, 'conn', '99', input);
  expect(first).toEqual({ issue: { ...row('99'), triage: { available: true } } });
  expect(replay).toEqual(first);
  expect(applyIssueAction).toHaveBeenCalledTimes(1);
  expect(issueActionCapability).toHaveBeenCalledTimes(2);
});

it('validates the requester and current connection access before an issue action', async () => {
  const api = service();
  const input = { requestId: 'request-2', expectedRevision: 'revision-1', action: 'todo' as const };
  await expect(api.issueAction({ id: 'other' }, 'conn', '99', input)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  grant = 'denied';
  await expect(api.issueAction(requester, 'conn', '99', input)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(applyIssueAction).not.toHaveBeenCalled();
  expect(db.prepare('SELECT count(*) AS count FROM repository_issue_effects').get()).toEqual({ count: 0 });
});

it('checks live access and effective capability before reserving an issue action', async () => {
  const api = service();
  const input = { requestId: 'request-capability', expectedRevision: 'revision-1', action: 'todo' as const };
  current = { ...connection, provider: 'azure_devops' };
  issueActionCapability.mockResolvedValueOnce({ available: false, reasonCode: 'PLATFORM_UNSUPPORTED' });
  await expect(api.issueAction(requester, 'conn', '99', input))
    .rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
  expect(db.prepare('SELECT count(*) AS count FROM repository_issue_effects').get()).toEqual({ count: 0 });

  current = { ...connection };
  grant = 'unverified';
  verify.mockRejectedValueOnce(new ApiFailure('ACCESS_DENIED'));
  await expect(api.issueAction(requester, 'conn', '99', { ...input, requestId: 'request-access' }))
    .rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(issueActionCapability).toHaveBeenCalledTimes(1);
  expect(applyIssueAction).not.toHaveBeenCalled();
  current = { ...connection, id: 'removed' };
  await expect(api.issueAction(requester, 'conn', '99', { ...input, requestId: 'request-removed' }))
    .rejects.toMatchObject({ code: 'NOT_FOUND' });
});

it('maps all seven issue actions and rejects duplicate syntax before a provider effect', async () => {
  const api = service();
  const actions = [
    ['backlog', undefined], ['todo', undefined], ['in-review', undefined],
    ['done', undefined], ['not-planned', undefined], ['duplicate', undefined],
    ['duplicate-of', '#51'],
  ] as const;
  for (const [index, [action, duplicateOf]] of actions.entries()) {
    applyIssueAction.mockResolvedValueOnce({ providerRef: `ref-${index}`, issue: row('99') });
    await api.issueAction(requester, 'conn', '99', {
      requestId: `action-${index}`, expectedRevision: 'revision-1', action,
      ...(duplicateOf === undefined ? {} : { duplicateOf }),
    } as Parameters<typeof api.issueAction>[3]);
  }
  expect(applyIssueAction.mock.calls.map(([effect]) => effect.plan)).toEqual([
    { kind: 'set_status', status: 'backlog', label: 'status: backlog' },
    { kind: 'set_status', status: 'todo', label: 'status: todo' },
    { kind: 'set_status', status: 'in-review', label: 'status: in-review' },
    { kind: 'close', reason: 'completed', duplicateOf: null },
    { kind: 'close', reason: 'not_planned', duplicateOf: null },
    { kind: 'close', reason: 'duplicate', duplicateOf: null },
    { kind: 'close', reason: 'duplicate', duplicateOf: 51 },
  ]);
  const calls = applyIssueAction.mock.calls.length;
  await expect(api.issueAction(requester, 'conn', '99', {
    requestId: 'invalid-reference', expectedRevision: 'revision-1', action: 'duplicate-of', duplicateOf: '99',
  })).rejects.toMatchObject({
    code: 'INVALID_REQUEST', fields: [{ field: 'duplicateOf', code: 'DUPLICATE_REFERENCE_SELF' }],
  });
  expect(applyIssueAction).toHaveBeenCalledTimes(calls);
});

it('patches status and close results into the affected snapshots and preserves idempotent receipts', async () => {
  const api = service();
  api.sync(requester, 'conn');
  await api.runNextOperation();
  const statusRow = { ...row('1'), workflowStatus: 'todo' as const, revision: 'revision-2',
    triage: { available: true as const } };
  applyIssueAction.mockResolvedValueOnce({ providerRef: '1#1', issue: statusRow });
  const statusInput = { requestId: 'status', expectedRevision: 'revision-1', action: 'todo' as const };
  await api.issueAction(requester, 'conn', '1', statusInput);
  expect(api.issues(requester, 'conn', { state: 'open' }).items).toContainEqual(statusRow);
  issue.mockResolvedValueOnce({
    issue: statusRow, description: { format: 'text', content: '' }, fields: [], related: [],
    comments: { items: [], nextCursor: null },
  });
  expect(await api.issueAction(requester, 'conn', '1', statusInput)).toEqual({
    issue: statusRow,
  });

  const closedRow = { ...statusRow, state: 'closed' as const, revision: 'revision-3' };
  applyIssueAction.mockResolvedValueOnce({ providerRef: '2#1', issue: closedRow });
  const closeInput = { requestId: 'close', expectedRevision: 'revision-2', action: 'done' as const };
  await api.issueAction(requester, 'conn', '1', closeInput);
  expect(api.issues(requester, 'conn', { state: 'open' }).items).not.toContainEqual(closedRow);
  expect(api.issues(requester, 'conn', { state: 'closed' }).items).toContainEqual(closedRow);
  issue.mockResolvedValueOnce({
    issue: closedRow, description: { format: 'text', content: '' }, fields: [], related: [],
    comments: { items: [], nextCursor: null },
  });
  expect(await api.issueAction(requester, 'conn', '1', closeInput)).toEqual({ issue: closedRow });
  expect(applyIssueAction).toHaveBeenCalledTimes(2);
});

it('serializes a sync save and issue-action patch for the same connection', async () => {
  const api = service();
  let releaseSync = () => {};
  issues.mockImplementationOnce(() => new Promise((resolve) => {
    releaseSync = () => resolve([row('1'), row('2')]);
  }));
  api.sync(requester, 'conn');
  const syncing = api.runNextOperation();
  await vi.waitFor(() => expect(issues).toHaveBeenCalledTimes(1));

  const updated = {
    ...row('1'), revision: 'revision-2', workflowStatus: 'todo' as const, triage: { available: true as const },
  };
  applyIssueAction.mockResolvedValueOnce({ providerRef: '1#1', issue: updated });
  const acting = api.issueAction(requester, 'conn', '1', {
    requestId: 'concurrent-sync', expectedRevision: 'revision-1', action: 'todo',
  });
  await Promise.resolve();
  expect(applyIssueAction).not.toHaveBeenCalled();

  releaseSync();
  await Promise.all([syncing, acting]);
  expect(api.issues(requester, 'conn', { state: 'open' }).items).toContainEqual(updated);
  expect(applyIssueAction).toHaveBeenCalledTimes(1);
});

it('invalidates snapshot cursors without clearing the source fetched time or failed state', async () => {
  const api = service();
  api.sync(requester, 'conn');
  await api.runNextOperation();
  db.prepare(`UPDATE repository_sources SET failed=1 WHERE connection_id=? AND source='work_items'`).run('conn');
  const before = db.prepare(`SELECT revision,fetched_at,failed FROM repository_sources
    WHERE connection_id=? AND source='work_items'`).get('conn');
  const updated = { ...row('1'), workflowStatus: 'todo' as const, triage: { available: true as const } };
  applyIssueAction.mockResolvedValueOnce({ providerRef: '1#1', issue: updated });

  await api.issueAction(requester, 'conn', '1', {
    requestId: 'preserve-source-state', expectedRevision: 'revision-1', action: 'todo',
  });

  const after = db.prepare(`SELECT revision,fetched_at,failed FROM repository_sources
    WHERE connection_id=? AND source='work_items'`).get('conn') as typeof before & {
      revision: string; fetched_at: number; failed: number;
    };
  expect(after.revision).not.toBe((before as { revision: string }).revision);
  expect(after.fetched_at).toBe((before as { fetched_at: number }).fetched_at);
  expect(after.failed).toBe(1);
  expect(api.issues(requester, 'conn', { state: 'open' })).toMatchObject({ freshness: 'stale' });
});

it('authoritatively reloads a persisted confirmed replay instead of using a stale cached row', async () => {
  const api = service();
  api.sync(requester, 'conn');
  await api.runNextOperation();
  db.prepare(`INSERT INTO repository_issue_effects
    (id,connection_id,request_id,connection_generation,issue_key,expected_revision,plan_json,state,
      provider_ref,attempts,reserved_at,updated_at)
    VALUES ('effect-confirmed','conn','confirmed-replay',1,'1','revision-1',
      '{"kind":"set_status","status":"todo","label":"status: todo"}','confirmed','1#1',1,1,1)`).run();
  const authoritative = {
    ...row('1'), revision: 'revision-authoritative', workflowStatus: 'todo' as const,
    triage: { available: false as const, reasonCode: 'CAPABILITY_UNAVAILABLE' },
  };
  issue.mockResolvedValueOnce({
    issue: authoritative, description: { format: 'text', content: '' }, fields: [], related: [],
    comments: { items: [], nextCursor: null },
  });

  await expect(api.issueAction(requester, 'conn', '1', {
    requestId: 'confirmed-replay', expectedRevision: 'revision-1', action: 'todo',
  })).resolves.toEqual({ issue: { ...authoritative, triage: { available: true } } });
  expect(issue).toHaveBeenCalledWith('1', 1, null);
  expect(issueActionCapability).toHaveBeenCalledTimes(1);
  expect(applyIssueAction).not.toHaveBeenCalled();
  expect(api.issues(requester, 'conn', { state: 'open' }).items).toContainEqual({
    ...authoritative, triage: { available: true },
  });
});

it('rejects a confirmed replay when its current issue-action capability is unavailable', async () => {
  const api = service();
  db.prepare(`INSERT INTO repository_issue_effects
    (id,connection_id,request_id,connection_generation,issue_key,expected_revision,plan_json,state,
      provider_ref,attempts,reserved_at,updated_at)
    VALUES ('effect-unavailable','conn','unavailable-replay',1,'1','revision-1',
      '{"kind":"set_status","status":"todo","label":"status: todo"}','confirmed','1#1',1,1,1)`).run();
  issueActionCapability.mockResolvedValueOnce({ available: false, reasonCode: 'PLATFORM_UNSUPPORTED' });

  await expect(api.issueAction(requester, 'conn', '1', {
    requestId: 'unavailable-replay', expectedRevision: 'revision-1', action: 'todo',
  })).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
  expect(issueActionCapability).toHaveBeenCalledTimes(1);
  expect(issue).not.toHaveBeenCalled();
  expect(applyIssueAction).not.toHaveBeenCalled();
  expect(reconcileIssueAction).not.toHaveBeenCalled();
});

it('returns safe stale and rate-limit failures without patching the snapshot', async () => {
  const api = service();
  api.sync(requester, 'conn');
  await api.runNextOperation();
  applyIssueAction.mockRejectedValueOnce(new ApiFailure('ISSUE_CHANGED'));
  await expect(api.issueAction(requester, 'conn', '1', {
    requestId: 'stale', expectedRevision: 'old', action: 'todo',
  })).rejects.toMatchObject({ code: 'ISSUE_CHANGED' });
  applyIssueAction.mockRejectedValueOnce(new ApiFailure('RATE_LIMITED', 19));
  await expect(api.issueAction(requester, 'conn', '1', {
    requestId: 'limited', expectedRevision: 'revision', action: 'todo',
  })).rejects.toMatchObject({ code: 'RATE_LIMITED', retryAfter: 19 });
  expect(api.issues(requester, 'conn', { state: 'open' }).items).toEqual([row('1'), row('2')]);
});

it.each(['ACCESS_DENIED', 'NOT_FOUND', 'INVALID_REQUEST', 'PROVIDER_ERROR'] as const)(
  'returns the original %s code while retaining a partial write for reconciliation',
  async (code) => {
    const api = service();
    applyIssueAction.mockRejectedValueOnce(new PartialWriteFailure(code));
    await expect(api.issueAction(requester, 'conn', '99', {
      requestId: `partial-${code}`, expectedRevision: 'revision', action: 'todo',
    })).rejects.toMatchObject({ code });
    expect(db.prepare(`SELECT state,problem_code FROM repository_issue_effects
      WHERE request_id=?`).get(`partial-${code}`)).toEqual({ state: 'uncertain', problem_code: code });
    expect(reconcileIssueAction).not.toHaveBeenCalled();
  },
);

it('recovers interrupted repository issue effects without touching their provider', () => {
  const api = service();
  db.prepare(`INSERT INTO repository_issue_effects
    (id,connection_id,request_id,connection_generation,issue_key,expected_revision,plan_json,state,
      attempts,reserved_at,updated_at)
    VALUES ('effect','conn','request','1','99','revision','{\"kind\":\"close\",\"reason\":\"completed\",\"duplicateOf\":null}',
      'in_flight',1,1,1)`).run();
  api.recoverInterrupted();
  expect(db.prepare(`SELECT state,problem_code FROM repository_issue_effects WHERE id='effect'`).get())
    .toEqual({ state: 'uncertain', problem_code: 'PROVIDER_ERROR' });
  expect(applyIssueAction).not.toHaveBeenCalled();
});

it('defaults automatic Sync to enabled with a positive cooldown and accepts explicit configuration', () => {
  expect(parseRepositoryAutoSyncPolicy({})).toEqual(defaultRepositoryAutoSyncPolicy);
  expect(parseRepositoryAutoSyncPolicy({
    FACTORY_REPOSITORY_AUTO_SYNC: 'false',
    FACTORY_REPOSITORY_AUTO_SYNC_COOLDOWN_MS: '2500',
  })).toEqual({ enabled: false, cooldownMs: 2500 });
  expect(parseRepositoryAutoSyncPolicy({
    FACTORY_REPOSITORY_AUTO_SYNC: '1',
    FACTORY_REPOSITORY_AUTO_SYNC_COOLDOWN_MS: '1',
  })).toEqual({ enabled: true, cooldownMs: 1 });
});

it.each([
  { FACTORY_REPOSITORY_AUTO_SYNC: '' },
  { FACTORY_REPOSITORY_AUTO_SYNC: 'yes' },
  { FACTORY_REPOSITORY_AUTO_SYNC: 'constructor' },
  { FACTORY_REPOSITORY_AUTO_SYNC: 'toString' },
  { FACTORY_REPOSITORY_AUTO_SYNC: '__proto__' },
  { FACTORY_REPOSITORY_AUTO_SYNC_COOLDOWN_MS: '' },
  { FACTORY_REPOSITORY_AUTO_SYNC_COOLDOWN_MS: '0' },
  { FACTORY_REPOSITORY_AUTO_SYNC_COOLDOWN_MS: '-1' },
  { FACTORY_REPOSITORY_AUTO_SYNC_COOLDOWN_MS: '1.5' },
  { FACTORY_REPOSITORY_AUTO_SYNC_COOLDOWN_MS: '3e3' },
  { FACTORY_REPOSITORY_AUTO_SYNC_COOLDOWN_MS: '9007199254740992' },
])('rejects invalid automatic Sync configuration %j', (env) => {
  expect(() => parseRepositoryAutoSyncPolicy(env)).toThrow(/^FACTORY_REPOSITORY_AUTO_SYNC/);
});

it('passes the configured policy to the repository service without changing manual Sync', async () => {
  const automaticSync = { enabled: false, cooldownMs: 5000 };
  const api = service(undefined, automaticSync);
  expect(api.automaticSyncPolicy).toBe(automaticSync);
  const operation = api.sync(requester, 'conn');
  expect(api.read(requester, operation.operationId).state).toBe('queued');
  await api.runNextOperation();
  expect(api.read(requester, operation.operationId).state).toBe('completed');
});

function markUnavailable() {
  db.prepare('INSERT INTO repository_sources VALUES (?,?,?,?,?,1)')
    .run('conn', 'work_items', connection.generation, null, null);
}

it('returns an unavailable snapshot before the automatically queued Sync finishes', async () => {
  markUnavailable();
  const api = service();
  let release: (() => void) | undefined;
  issues.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve([row('1')]); }));
  const snapshot = api.issues(requester, 'conn', { state: 'open' });
  expect(snapshot).toMatchObject({ freshness: 'unavailable', items: null });
  await vi.waitFor(() => expect(db.prepare("SELECT count(*) AS count FROM repository_sync WHERE state='queued'").get())
    .toEqual({ count: 1 }));
  const operation = db.prepare("SELECT id FROM repository_sync WHERE state='queued'").pluck().get() as string;
  const running = api.runNextOperation();
  await vi.waitFor(() => expect(release).toBeDefined());
  expect(api.read(requester, operation).state).toBe('running');
  expect(api.issues(requester, 'conn', { state: 'open' }).freshness).toBe('syncing');
  await Promise.resolve();
  expect(db.prepare('SELECT count(*) AS count FROM repository_sync').get()).toEqual({ count: 1 });
  release!();
  await running;
  expect(api.read(requester, operation).state).toBe('completed');
  expect(api.issues(requester, 'conn', { state: 'open' })).toMatchObject({
    freshness: 'current', items: [row('1')],
  });
});

it('deduplicates automatic recovery while queued or running and honors the cooldown after failure', async () => {
  markUnavailable();
  const api = service();
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    issues.mockRejectedValue(new ApiFailure('PROVIDER_ERROR'));
    pullRequests.mockRejectedValue(new ApiFailure('PROVIDER_ERROR'));
    expect(api.issues(requester, 'conn', { state: 'open' }).freshness).toBe('unavailable');
    expect(api.pullRequests(requester, 'conn', { state: 'active' }).freshness).toBe('not_synced');
    await Promise.resolve();
    expect(db.prepare('SELECT count(*) AS count FROM repository_sync').get()).toEqual({ count: 1 });
    api.issues(requester, 'conn', { state: 'open' });
    api.issues(requester, 'conn', { state: 'open' });
    await Promise.resolve();
    expect(db.prepare('SELECT count(*) AS count FROM repository_sync').get()).toEqual({ count: 1 });
    await api.runNextOperation();
    expect(logged).toHaveBeenCalledWith('Automatic repository Sync failed.', expect.objectContaining({
      connectionId: 'conn', reason: 'unavailable', reasonCode: 'PROVIDER_ERROR',
    }));
    api.issues(requester, 'conn', { state: 'open' });
    await Promise.resolve();
    expect(db.prepare('SELECT count(*) AS count FROM repository_sync').get()).toEqual({ count: 1 });
    clock += defaultRepositoryAutoSyncPolicy.cooldownMs;
    api.issues(requester, 'conn', { state: 'open' });
    await Promise.resolve();
    expect(db.prepare('SELECT count(*) AS count FROM repository_sync').get()).toEqual({ count: 2 });
  } finally {
    logged.mockRestore();
  }
});

it('does not automatically recover not-synced or access-denied sources', async () => {
  const api = service();
  expect(api.issues(requester, 'conn', { state: 'open' }).freshness).toBe('not_synced');
  await Promise.resolve();
  expect(db.prepare('SELECT count(*) AS count FROM repository_sync').get()).toEqual({ count: 0 });
  markUnavailable();
  grant = 'denied';
  expect(() => api.issues(requester, 'conn', { state: 'open' })).toThrow('ACCESS_DENIED');
  await Promise.resolve();
  expect(db.prepare('SELECT count(*) AS count FROM repository_sync').get()).toEqual({ count: 0 });
});

it('can disable automatic recovery without disabling manual Sync', async () => {
  markUnavailable();
  const api = service(undefined, { enabled: false, cooldownMs: 100 });
  expect(api.issues(requester, 'conn', { state: 'open' }).freshness).toBe('unavailable');
  await Promise.resolve();
  expect(db.prepare('SELECT count(*) AS count FROM repository_sync').get()).toEqual({ count: 0 });
  const operation = api.sync(requester, 'conn');
  expect(api.read(requester, operation.operationId).state).toBe('queued');
});

it('catches an automatic queue failure without changing the unavailable report', async () => {
  markUnavailable();
  const api = service();
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    expect(api.issues(requester, 'conn', { state: 'open' }).freshness).toBe('unavailable');
    current = { ...current, id: 'changed' };
    await Promise.resolve();
    expect(logged).toHaveBeenCalledWith('Automatic repository Sync could not be queued.', {
      connectionId: 'conn', reason: 'unavailable',
    });
    expect(db.prepare('SELECT count(*) AS count FROM repository_sync').get()).toEqual({ count: 0 });
  } finally {
    logged.mockRestore();
  }
});

  it('immediately hides cached rows when one provider source denies access before its sibling settles', async () => {
    const api = service();
    api.sync(requester, 'conn');
    await api.runNextOperation();
    let release: () => void = () => {};
    pullRequests.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve([]); }));
    issues.mockRejectedValueOnce(new ApiFailure('ACCESS_DENIED'));
    api.sync(requester, 'conn');
    const running = api.runNextOperation();
    try {
      await vi.waitFor(() => expect(deny).toHaveBeenCalled());
      expect(() => api.issues(requester, 'conn', { state: 'open' })).toThrow('ACCESS_DENIED');
    } finally {
      release();
      await running;
    }
  });

  it('does not refresh an expired work-item snapshot after live Git checks or after a failed work-item refresh', async () => {
    const api = service();
    api.sync(requester, 'conn');
    await api.runNextOperation();
    clock += 900_000;
    expect(() => api.issues(requester, 'conn', { state: 'open' })).toThrow('ACCESS_UNVERIFIED');
    checks.mockResolvedValueOnce({
      headRevision: 'head', availability: { available: false, reasonCode: 'CAPABILITY_UNAVAILABLE' }, passed: null, total: null, items: null,
    });
    grant = 'unverified';
    await api.checks(requester, 'conn', '1', { headRevision: 'head' });
    expect(grant).toBe('valid');
    expect(() => api.issues(requester, 'conn', { state: 'open' })).toThrow('ACCESS_UNVERIFIED');
    issues.mockRejectedValueOnce(new ApiFailure('PROVIDER_ERROR'));
    api.sync(requester, 'conn');
    await api.runNextOperation();
    expect(() => api.issues(requester, 'conn', { state: 'open' })).toThrow('ACCESS_UNVERIFIED');
    expect(api.pullRequests(requester, 'conn', { state: 'active' }).items).toEqual([]);
  });
it('coalesces explicit Sync, reads indexed cached pages without a provider, and rejects a stale cursor', async () => {
  const api = service();
  expect(api.issues(requester, 'conn', { state: 'open' }).freshness).toBe('not_synced');
  expect(issues).not.toHaveBeenCalled();
  const first = api.sync(requester, 'conn');
  expect(api.sync(requester, 'conn')).toEqual(first);
  expect(api.read(requester, first.operationId).state).toBe('queued');
  expect(await api.runNextOperation()).toBe(true);
  const page = api.issues(requester, 'conn', { state: 'open', limit: '1' });
  expect(page.items).toEqual([row('1')]);
  expect(page.nextCursor).toBeTruthy();
  if (!page.nextCursor) throw new Error('Expected cursor');
  expect(api.issues(requester, 'conn', { state: 'open', cursor: page.nextCursor }).items).toEqual([row('2')]);
  expect(api.read(requester, first.operationId).state).toBe('completed');
  expect(issues).toHaveBeenCalledTimes(1);
  issues.mockResolvedValueOnce([]);
  api.sync(requester, 'conn');
  await api.runNextOperation();
  expect(api.issues(requester, 'conn', { state: 'open' }).items).toEqual([]);
  const cursor = page.nextCursor;
  expect(() => api.issues(requester, 'conn', { state: 'open', cursor })).toThrow('SNAPSHOT_CHANGED');
});

it('hydrates issue rows persisted before the workflow-status contract', async () => {
  const api = service();
  api.sync(requester, 'conn');
  await api.runNextOperation();
  const legacy = { ...row('1') } as Partial<ReturnType<typeof row>>;
  delete legacy.workflowStatus;
  delete legacy.triage;
  db.prepare('UPDATE repository_rows SET payload=? WHERE connection_id=? AND source=? AND view_state=? AND ordinal=?')
    .run(JSON.stringify(legacy), 'conn', 'work_items', 'open', 0);

  expect(api.issues(requester, 'conn', { state: 'open', limit: '1' }).items).toEqual([{
    ...legacy,
    workflowStatus: null,
    triage: { available: false, reasonCode: 'CAPABILITY_UNAVAILABLE' },
  }]);
});

it('retains the last complete source on a partial fetch but hides it after a confirmed denial', async () => {
  const api = service();
  api.sync(requester, 'conn');
  await api.runNextOperation();
  issues.mockRejectedValueOnce(new ApiFailure('PROVIDER_ERROR'));
  const partial = api.sync(requester, 'conn');
  await api.runNextOperation();
  expect(api.read(requester, partial.operationId).state).toBe('partial');
  expect(api.issues(requester, 'conn', { state: 'open' })).toMatchObject({ freshness: 'stale', items: [row('1'), row('2')] });
  issues.mockRejectedValueOnce(new ApiFailure('ACCESS_DENIED'));
  api.sync(requester, 'conn');
  await api.runNextOperation();
  expect(() => api.issues(requester, 'conn', { state: 'open' })).toThrow('ACCESS_DENIED');
});

it.each([false, true])('marks both sources failed when Sync setup fails (previous snapshot: %s)', async (previous) => {
  let failProvider = false;
  const api = service(() => {
    if (failProvider) throw new ApiFailure('PROVIDER_ERROR');
    return readProvider();
  });
  if (previous) {
    api.sync(requester, 'conn');
    await api.runNextOperation();
    failProvider = true;
  } else verify.mockRejectedValueOnce(new ApiFailure('PROVIDER_ERROR'));
  const operation = api.sync(requester, 'conn');
  await api.runNextOperation();
  expect(api.read(requester, operation.operationId)).toMatchObject({
    state: 'failed', problemCode: 'PROVIDER_ERROR', sources: [
      { name: 'work_items', state: previous ? 'unchanged' : 'failed' },
      { name: 'pull_requests', state: previous ? 'unchanged' : 'failed' },
      { name: 'sessions', state: 'unavailable' },
    ],
  });
  const freshness = previous ? 'stale' : 'unavailable';
  expect(api.issues(requester, 'conn', { state: 'open' })).toMatchObject({ freshness, items: previous ? [row('1'), row('2')] : null });
  expect(api.pullRequests(requester, 'conn', { state: 'active' })).toMatchObject({ freshness, items: previous ? [] : null });
});

it('does not publish delayed pages or renew verification after the connection generation changes', async () => {
  const api = service();
  const result = api.sync(requester, 'conn');
  issues.mockImplementationOnce(async () => {
    current = { ...current, generation: 2 };
    return [row('1')];
  });
  await api.runNextOperation();
  expect(recordVerification).not.toHaveBeenCalled();
  expect(api.issues(requester, 'conn', { state: 'open' })).toMatchObject({ freshness: 'not_synced', items: null });
  expect(() => api.read(requester, result.operationId)).toThrow('NOT_FOUND');
  expect(db.prepare('SELECT state FROM repository_sync WHERE id=?').get(result.operationId)).toEqual({ state: 'failed' });
});

  it('rejects unknown, denied, expired, or differently scoped cached reads without a provider request', async () => {
    const api = service();
    expect(await api.runNextOperation()).toBe(false);
    expect(() => api.read(requester, 'missing')).toThrow('NOT_FOUND');
    expect(() => api.issues({ id: 'other' }, 'conn', { state: 'open' })).toThrow('NOT_FOUND');
    expect(() => api.issues(requester, 'conn', { state: 'open', cursor: 'arbitrary' })).toThrow('SNAPSHOT_CHANGED');
    const op = api.sync(requester, 'conn');
    expect(() => api.read({ id: 'other' }, op.operationId)).toThrow('NOT_FOUND');
    await api.runNextOperation();
    const cursor = api.issues(requester, 'conn', { state: 'open', limit: '1' }).nextCursor ?? '';
    for (const tampered of ['malformed', `${cursor}.extra`, `${cursor.split('.')[0]}.xyz`, `${cursor.slice(0, -4)}zzzz`]) {
      expect(() => api.issues(requester, 'conn', { state: 'open', cursor: tampered })).toThrow('SNAPSHOT_CHANGED');
    }
    expect(() => api.issues(requester, 'conn', { state: 'closed', cursor })).toThrow('SNAPSHOT_CHANGED');
    grant = 'unverified';
    expect(() => api.issues(requester, 'conn', { state: 'open' })).toThrow('ACCESS_UNVERIFIED');
    grant = 'denied';
    expect(() => api.sync(requester, 'conn')).toThrow('ACCESS_DENIED');
    expect(verify).toHaveBeenCalledTimes(1);
  });

  it('recovers interrupted read-only Sync and represents complete failure as unavailable', async () => {
    const api = service();
    const job = api.sync(requester, 'conn');
    db.prepare("UPDATE repository_sync SET state='running' WHERE id=?").run(job.operationId);
    api.recoverInterrupted();
    expect(api.read(requester, job.operationId).state).toBe('queued');
    issues.mockRejectedValueOnce(new Error('private'));
    pullRequests.mockRejectedValueOnce(new ApiFailure('PROVIDER_ERROR'));
    await api.runNextOperation();
    expect(api.issues(requester, 'conn', { state: 'open' })).toMatchObject({ freshness: 'unavailable', items: null });
    expect(api.read(requester, job.operationId).state).toBe('failed');
    expect(recordVerification).not.toHaveBeenCalled();
    const later = api.sync(requester, 'conn');
    current = { ...current, generation: 2 };
    await api.runNextOperation();
    expect(db.prepare('SELECT state FROM repository_sync WHERE id=?').get(later.operationId)).toEqual({ state: 'failed' });
  });

  it('only resolves the selected issue, uses scoped comment cursors and re-verifies expired access', async () => {
    const api = service();
    const detail = {
      issue: row('1'), description: { format: 'text' as const, content: '' }, fields: [], related: [],
      comments: { items: [], nextCursor: 'second-page' },
    };
    issue.mockResolvedValueOnce(detail).mockResolvedValueOnce({ ...detail, comments: { items: [], nextCursor: null } });
    grant = 'unverified';
    const first = await api.issue(requester, 'conn', '1', { limit: '1' });
    expect(verify).toHaveBeenCalledTimes(1);
    expect(recordVerification).toHaveBeenCalledTimes(1);
    const nextCursor = first.comments.nextCursor ?? '';
    await expect(api.issue(requester, 'conn', '2', { limit: '1', commentCursor: nextCursor })).rejects.toThrow('SNAPSHOT_CHANGED');
    expect((await api.issue(requester, 'conn', '1', { limit: '1', commentCursor: nextCursor })).comments.nextCursor).toBeNull();
    expect(issue).toHaveBeenLastCalledWith('1', 1, 'second-page');
    grant = 'unverified';
    verify.mockRejectedValueOnce(new ApiFailure('PROVIDER_ERROR'));
    await expect(api.issue(requester, 'conn', '1', {})).rejects.toThrow('ACCESS_UNVERIFIED');
    verify.mockRejectedValueOnce(new ApiFailure('ACCESS_DENIED'));
    await expect(api.issue(requester, 'conn', '1', {})).rejects.toThrow('ACCESS_DENIED');
    expect(deny).toHaveBeenCalledWith('conn', requester, 1);
  });

  it('validates check results against the requested revision and pages details without changing totals', async () => {
    const api = service();
    const check = (id: string) => ({ id, name: id, state: 'passed' as const, url: null });
    checks.mockResolvedValue({
      headRevision: 'head', availability: { available: true }, passed: 2, total: 2,
      items: { items: [check('one'), check('two')], nextCursor: null },
    });
    await expect(api.checks(requester, 'conn', '1', { headRevision: 'other' })).rejects.toThrow('PR_REVISION_CHANGED');
    const first = await api.checks(requester, 'conn', '1', { headRevision: 'head', limit: '1' });
    expect(first.items?.items).toEqual([check('one')]);
    const second = await api.checks(requester, 'conn', '1', { headRevision: 'head', cursor: first.items?.nextCursor ?? '' });
    expect(second.items?.items).toEqual([check('two')]);
    expect(second.total).toBe(2);
    checks.mockResolvedValueOnce({
      headRevision: 'head', availability: { available: true }, passed: 1, total: 1,
      items: { items: [check('two')], nextCursor: null },
    });
    await expect(api.checks(requester, 'conn', '1', { headRevision: 'head', cursor: first.items?.nextCursor ?? '' }))
      .rejects.toThrow('SNAPSHOT_CHANGED');
    checks.mockResolvedValueOnce({
      headRevision: 'head', availability: { available: false, reasonCode: 'CAPABILITY_UNAVAILABLE' }, passed: null, total: null, items: null,
    });

    await expect(api.checks(requester, 'conn', '1', { headRevision: 'head', cursor: first.items?.nextCursor ?? '' }))
      .rejects.toThrow('SNAPSHOT_CHANGED');
    checks.mockResolvedValueOnce({
      headRevision: 'head', availability: { available: false, reasonCode: 'CAPABILITY_UNAVAILABLE' }, passed: null, total: null, items: null,
    });
    expect((await api.checks(requester, 'conn', '1', { headRevision: 'head' })).total).toBeNull();
  });

it('leaves interrupted work recoverable and does not claim new work during shutdown', async () => {
  const api = service();
  const op = api.sync(requester, 'conn');
  const stop = new AbortController();
  issues.mockImplementationOnce(async () => { stop.abort(); return []; });
  expect(await api.runNextOperation(stop.signal)).toBe(true);
  expect(api.read(requester, op.operationId).state).toBe('running');
  expect(await api.runNextOperation(stop.signal)).toBe(false);
  api.recoverInterrupted();
  expect(await api.runNextOperation()).toBe(true);
  expect(api.read(requester, op.operationId).state).toBe('completed');
});

it('does not fetch a claimed sync after shutdown wins the connection lock', async () => {
  const api = service();
  let releaseAction = () => {};
  applyIssueAction.mockImplementationOnce(() => new Promise((resolve) => {
    releaseAction = () => resolve({ providerRef: '1#1', issue: row('1') });
  }));
  const action = api.issueAction(requester, 'conn', '1', {
    requestId: 'lock-shutdown', expectedRevision: 'revision', action: 'todo',
  });
  await vi.waitFor(() => expect(applyIssueAction).toHaveBeenCalledTimes(1));

  const op = api.sync(requester, 'conn');
  const stop = new AbortController();
  const syncing = api.runNextOperation(stop.signal);
  await Promise.resolve();
  stop.abort();
  releaseAction();
  await Promise.all([action, syncing]);

  expect(issues).not.toHaveBeenCalled();
  expect(pullRequests).not.toHaveBeenCalled();
  expect(api.read(requester, op.operationId).state).toBe('running');
});

  it('uses the exact task publication key for Factory provenance and indexes merged PRs with closed PRs', async () => {
    const api = service();
    db.exec(`INSERT INTO tasks (id,connection_id,repo_id,requester_id,repo_identity_id,copilot_identity_id,work_item_key,
      start_request_id,runtime_kind,runtime_scope,state,created_at,updated_at,draft_pr_key)
      VALUES ('task','conn','repo','user','identity','identity','42','req','github_cloud','github.com','completed',0,0,'test-pr')`);
    pullRequests.mockResolvedValueOnce([{
      key: 'test-pr', state: 'merged', origin: 'mine', title: 'PR', url: 'https://github.com/org/repo/pull/1',
      sourceBranch: 'topic', targetBranch: 'main', draft: false, author: null, checks: null, session: null,
    }]);
    api.sync(requester, 'conn');
    await api.runNextOperation();
    expect(api.pullRequests(requester, 'conn', { state: 'closed' }).items?.[0]).toMatchObject({ state: 'merged', origin: 'factory' });
    expect(api.pullRequests(requester, 'conn', { state: 'active' }).items).toEqual([]);
  });

  it('keeps the returned sync operation pending through a follow-up fetch requested mid-sync', async () => {
    const api = service();
    let releaseFirst: (() => void) | undefined;
    issues
      .mockImplementationOnce(() => new Promise((resolve) => { releaseFirst = () => resolve([row('1')]); }))
      .mockResolvedValueOnce([row('1'), row('2'), row('3')]);
    const first = api.sync(requester, 'conn');
    const running = api.runNextOperation();
    await vi.waitFor(() => expect(releaseFirst).toBeDefined());
    expect(api.sync(requester, 'conn')).toEqual(first);
    releaseFirst!();
    await running;
    // Returned operation stays queued (pending) until the follow-up fetch finishes.
    expect(api.read(requester, first.operationId).state).toBe('queued');
    expect(await api.runNextOperation()).toBe(true);
    expect(api.read(requester, first.operationId).state).toBe('completed');
    expect(api.issues(requester, 'conn', { state: 'open' }).items?.map((item) => item.key)).toEqual(['1', '2', '3']);
  });
