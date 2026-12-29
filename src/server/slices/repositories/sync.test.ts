import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { context, logs, metrics, propagation, trace } from '@opentelemetry/api';
import { InMemoryLogRecordExporter, LoggerProvider, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { AggregationTemporality, InMemoryMetricExporter, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ApiFailure } from '../../core/http/problems.js';
import { openMigratedFileTestDb } from '../../core/persistence/test-db.test-helper.js';
import { openDatabase } from '../../core/persistence/open.js';
import { startBackendTelemetry } from '../../core/telemetry/sdk.js';
import { createIssueUpdates } from '../issues/module.js';
import {
  createRepositoryService, defaultRepositoryAutoSyncPolicy, parseRepositoryAutoSyncPolicy,
  type RepositoryAutoSyncPolicy,
} from './sync.js';
import type { RepositoryAccess, RepositoryProvider } from './types.js';

const requester = { id: 'user' };
const row = (key: string) => ({
  key, title: `Issue ${key}`, url: `https://github.com/org/repo/issues/${key}`, state: 'open' as const,
  author: null, createdAt: '2026-11-27T00:00:00Z', assignees: [], revision: null, linkedPr: null,
  launch: { available: false as const, reasonCode: 'CAPABILITY_UNAVAILABLE' },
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
const editWorkItem = vi.fn<NonNullable<RepositoryProvider['editWorkItem']>>();
const normalizeWorkItemChanges = vi.fn<NonNullable<RepositoryProvider['normalizeWorkItemChanges']>>();
const updateWorkItem = vi.fn<NonNullable<RepositoryProvider['updateWorkItem']>>();
const findUpdatedWorkItem = vi.fn<NonNullable<RepositoryProvider['findUpdatedWorkItem']>>();

function seedConnection() {
  db.exec(`INSERT INTO users VALUES ('user');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('identity','user','github','github.com','42');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url) VALUES ('repo','github','github.com','16','17','https://github.com/org/repo');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('conn','repo','user','identity',0);`);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'factory-sync-'));
  db = openMigratedFileTestDb(join(root, 'db.sqlite'));
  seedConnection();
  current = { ...connection };
  grant = 'valid';
  clock = 1_800_000_000_000;
  vi.clearAllMocks();
  issues.mockReset().mockResolvedValue([row('1'), row('2')]);
  pullRequests.mockReset().mockResolvedValue([]);
  issue.mockReset();
  editWorkItem.mockReset();
  normalizeWorkItemChanges.mockReset().mockImplementation((changes) => changes);
  updateWorkItem.mockReset();
  findUpdatedWorkItem.mockReset();
});
afterEach(() => { db.close(); rmSync(root, { recursive: true }); });

it('updates one issue through a sparse revision-checked effect and replays a confirmed request id', async () => {
  const editable = {
    available: true as const,
    revision: 'rev-1',
    fields: [
      { name: 'title' as const, required: true, generation: 'available' as const, value: 'Old title' },
      {
        name: 'description' as const, required: false, generation: 'available' as const,
        value: { format: 'markdown' as const, content: 'Old body' },
      },
      {
        name: 'labels' as const, required: false, generation: 'available' as const,
        value: ['bug'], options: ['bug', 'frontend'],
      },
      {
        name: 'assignees' as const, required: false, generation: 'unavailable' as const, value: [],
        options: [{ id: 'u1', displayName: 'Alice' }],
      },
    ],
  };
  const updated = { ...row('1'), title: 'New title', revision: 'rev-2', assignees: [{ id: 'u1', displayName: 'Alice' }] };
  editWorkItem.mockResolvedValue(editable);
  updateWorkItem.mockResolvedValue(updated);
  const api = service();
  const input = {
    requestId: 'update-1', expectedRevision: 'rev-1',
    changes: { title: 'New title', labels: ['frontend'], assignees: ['u1'] },
  };

  await expect(api.updateIssue(requester, 'conn', '1', input)).resolves.toEqual({ issue: updated });
  expect(updateWorkItem).toHaveBeenCalledExactlyOnceWith('1', 'rev-1', input.changes);
  expect(db.prepare(`SELECT state,provider_ref,problem_code FROM repository_issue_updates
    WHERE requester_id=? AND request_id=?`).get('user', 'update-1')).toEqual({
    state: 'confirmed', provider_ref: 'conn:1:rev-2', problem_code: null,
  });
  expect(db.prepare("SELECT count(*) AS n FROM repository_sync WHERE connection_id='conn'").get()).toEqual({ n: 1 });

  await expect(api.updateIssue(requester, 'conn', '1', input)).resolves.toEqual({ issue: updated });
  expect(updateWorkItem).toHaveBeenCalledTimes(1);
  await expect(api.updateIssue(requester, 'conn', '1', { ...input, changes: { title: 'Other' } }))
    .rejects.toMatchObject({ code: 'REQUEST_ID_REUSED' });
});

it('marks only a recorded failed issue update as terminal on replay', async () => {
  editWorkItem.mockResolvedValue({
    available: true, revision: 'rev-1',
    fields: [{ name: 'title', required: true, generation: 'available', value: 'Old title' }],
  });
  updateWorkItem.mockRejectedValue(new ApiFailure('RATE_LIMITED'));
  const api = service();
  const input = { requestId: 'update-failed', expectedRevision: 'rev-1', changes: { title: 'New title' } };
  await expect(api.updateIssue(requester, 'conn', '1', input))
    .rejects.toMatchObject({ code: 'RATE_LIMITED', effectState: undefined });
  await expect(api.updateIssue(requester, 'conn', '1', input))
    .rejects.toMatchObject({ code: 'RATE_LIMITED', effectState: 'failed' });
  expect(updateWorkItem).toHaveBeenCalledTimes(1);
});

it('rejects stale, unsupported, unknown, and no-op issue changes before the provider write', async () => {
  editWorkItem.mockResolvedValue({
    available: true,
    revision: 'rev-1',
    fields: [
      { name: 'title', required: true, generation: 'available', value: 'Old title' },
      { name: 'labels', required: false, generation: 'available', value: ['bug'], options: ['bug'] },
    ],
  });
  const api = service();
  await expect(api.updateIssue(requester, 'conn', '1', {
    requestId: 'stale', expectedRevision: 'old', changes: { title: 'New' },
  })).rejects.toMatchObject({ code: 'ISSUE_CHANGED' });
  await expect(api.updateIssue(requester, 'conn', '1', {
    requestId: 'empty', expectedRevision: 'rev-1', changes: { title: '   ' },
  })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  await expect(api.updateIssue(requester, 'conn', '1', {
    requestId: 'unknown', expectedRevision: 'rev-1', changes: { labels: ['invented'] },
  })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  await expect(api.updateIssue(requester, 'conn', '1', {
    requestId: 'no-op', expectedRevision: 'rev-1', changes: { title: 'Old title' },
  })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  await expect(api.updateIssue(requester, 'conn', '1', {
    requestId: 'mixed-no-op', expectedRevision: 'rev-1', changes: { title: 'Old title', labels: [] },
  })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  normalizeWorkItemChanges.mockImplementationOnce((changes) => ({
    ...changes, title: 'Old title',
  }));
  await expect(api.updateIssue(requester, 'conn', '1', {
    requestId: 'canonical-no-op', expectedRevision: 'rev-1', changes: { title: 'Unnormalized title' },
  })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  normalizeWorkItemChanges.mockImplementationOnce(() => ({}));
  await expect(api.updateIssue(requester, 'conn', '1', {
    requestId: 'empty-canonical', expectedRevision: 'rev-1', changes: { title: 'New title' },
  })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  expect(updateWorkItem).not.toHaveBeenCalled();
  expect(db.prepare('SELECT count(*) AS n FROM repository_issue_updates').get()).toEqual({ n: 0 });
});

it('returns and replays a confirmed update when the connection generation changes during the write', async () => {
  editWorkItem.mockResolvedValue({
    available: true, revision: 'rev-1',
    fields: [{ name: 'title', required: true, generation: 'available', value: 'Old title' }],
  });
  const updated = { ...row('1'), title: 'New title', revision: 'rev-2' };
  updateWorkItem.mockImplementationOnce(async () => {
    current = { ...current, generation: 2 };
    return updated;
  });
  const api = service();
  const input = { requestId: 'generation-race', expectedRevision: 'rev-1', changes: { title: 'New title' } };

  await expect(api.updateIssue(requester, 'conn', '1', input)).resolves.toEqual({ issue: updated });
  await expect(api.updateIssue(requester, 'conn', '1', input)).resolves.toEqual({ issue: updated });
  expect(updateWorkItem).toHaveBeenCalledTimes(1);
  expect(db.prepare(`SELECT state,connection_generation FROM repository_issue_updates
    WHERE requester_id=? AND request_id=?`).get('user', 'generation-race')).toEqual({
    state: 'confirmed', connection_generation: 1,
  });
});

it('never blindly retries an uncertain issue update and confirms it by provider reconciliation', async () => {
  editWorkItem.mockResolvedValue({
    available: true, revision: 'rev-1',
    fields: [{ name: 'title', required: true, generation: 'available', value: 'Old title' }],
  });
  updateWorkItem.mockRejectedValue(new Error('response lost'));
  findUpdatedWorkItem.mockResolvedValueOnce(null).mockResolvedValueOnce({
    ...row('1'), title: 'New title', revision: 'rev-2',
  });
  const api = service();
  const input = { requestId: 'uncertain-1', expectedRevision: 'rev-1', changes: { title: 'New title' } } as const;

  await expect(api.updateIssue(requester, 'conn', '1', input)).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  await expect(api.updateIssue(requester, 'conn', '1', input)).rejects.toMatchObject({ code: 'ISSUE_UPDATE_UNCERTAIN' });
  expect(updateWorkItem).toHaveBeenCalledTimes(1);
  await expect(api.updateIssue(requester, 'conn', '1', input)).resolves.toMatchObject({
    issue: { title: 'New title', revision: 'rev-2' },
  });
  expect(updateWorkItem).toHaveBeenCalledTimes(1);
  expect(findUpdatedWorkItem).toHaveBeenCalledTimes(2);
  expect(db.prepare(`SELECT state FROM repository_issue_updates
    WHERE requester_id=? AND request_id=?`).get('user', 'uncertain-1')).toEqual({ state: 'confirmed' });
});

function service(provider = () => ({
  issues, pullRequests, issue, editWorkItem, normalizeWorkItemChanges, updateWorkItem, findUpdatedWorkItem,
}),
  automaticSync: RepositoryAutoSyncPolicy = defaultRepositoryAutoSyncPolicy) {
  return createRepositoryService({
    db, cursorKey: Buffer.alloc(32), now: () => clock, automaticSync,
    access: { resolve, readGrant, verify, deny, recordVerification },
    provider,
    issueUpdates: createIssueUpdates(db, () => clock),
  });
}

it.each(['never', 'queued', 'running'] as const)('keeps interrupted passive jobs read-only until promoted: %s', async promotion => {
  const inspect = vi.fn();
  const ensure = vi.fn();
  const api = createRepositoryService({
    db, cursorKey: Buffer.alloc(32), now: () => clock,
    access: { resolve, readGrant, verify, deny, recordVerification },
    provider: () => ({ issues, pullRequests, issue }), artifactBranchHooks: { inspect, ensure, hasBranch: () => true },
  });
  db.exec(`INSERT INTO repository_sync(id,connection_id,user_id,generation,state,created_at,snapshot_only)
    VALUES ('job','conn','user',1,'running',1,1)`);
  api.recoverInterrupted();
  expect(db.prepare('SELECT state,snapshot_only FROM repository_sync').get()).toEqual({ state: 'queued', snapshot_only: 1 });
  if (promotion === 'queued') api.sync(requester, 'conn');
  if (promotion === 'running') issues.mockImplementationOnce(async () => {
    api.sync(requester, 'conn');
    api.sync(requester, 'conn');
    return [];
  });
  await api.runNextOperation();
  expect(inspect).toHaveBeenCalledTimes(promotion === 'queued' ? 1 : 0);
  expect(await api.runNextOperation()).toBe(promotion === 'running');
  expect(inspect).toHaveBeenCalledTimes(promotion === 'never' ? 0 : 1);
  expect(ensure).not.toHaveBeenCalled();
  expect(await api.runNextOperation()).toBe(false);
});

it('refuses to reconcile local snapshots and evicts both sources on tracker drift', async () => {
  const local = { ...connection, grantId: null, provider: 'local_git' as const, identityId: 'actor',
    targetBranch: 'main', runModes: ['factory_managed'] as const };
  const inspect = vi.fn();
  const readLocalSnapshot = vi.fn(async () => Promise.allSettled([issues(), pullRequests()]));
  const api = createRepositoryService({
    db, cursorKey: Buffer.alloc(32), now: () => clock,
    access: { resolve: () => local, readGrant, verify, deny, recordVerification },
    provider: () => { throw new Error('ordinary provider'); }, readLocalSnapshot,
    artifactBranchHooks: { inspect, ensure: vi.fn() },
  });
  const run = async () => {
    db.exec(`INSERT INTO repository_sync(id,connection_id,user_id,generation,state,created_at,snapshot_only)
      VALUES (hex(randomblob(16)),'conn','user',1,'queued',1,1)`);
    await api.runNextOperation();
    return api.issues(requester, 'conn', { state: 'open' }).freshness;
  };
  expect(await run()).toBe('current');
  readLocalSnapshot.mockRejectedValueOnce(new ApiFailure('ARTIFACT_BRANCH_NEEDS_RECOVERY'));
  expect(await run()).toBe('stale');
  readLocalSnapshot.mockRejectedValueOnce(new ApiFailure('LOCAL_GIT_DRIFT'));
  expect(await run()).toBe('not_synced');
  expect(db.prepare('SELECT count(*) FROM repository_sources').pluck().get()).toBe(0);
  expect(verify).not.toHaveBeenCalled();
  expect(inspect).not.toHaveBeenCalled();
});

it('coalesces two visible queues without a second pass and honors per-source retry advice', async () => {
  const api = service();
  const due = (source: 'work_items' | 'pull_requests' = 'work_items') =>
    api.refreshSnapshot(requester, 'conn', { generation: 1, source });
  expect(due()).toEqual({ state: 'not_synced', checkAfterMs: null });
  api.sync(requester, 'conn');
  await api.runNextOperation();
  clock--;
  expect(due).toThrow('ACCESS_UNVERIFIED');
  clock += 300_000;
  expect(due()).toEqual({ state: 'current', checkAfterMs: 1, fetchedAt: new Date(clock - 299_999).toISOString() });
  expect(issues).toHaveBeenCalledTimes(1);
  clock++;
  const queued = due();
  expect(queued.state).toBe('queued');
  const joined = { ...queued, state: 'joined' };
  expect(due('pull_requests')).toEqual(joined);
  const pending = Promise.withResolvers<never>();
  issues.mockReturnValueOnce(pending.promise);
  const running = api.runNextOperation();
  expect(due()).toEqual(joined);
  clock += 10_000;
  pending.reject(new ApiFailure('PROVIDER_ERROR', 90));
  await running;
  expect(await api.runNextOperation()).toBe(false);
  expect(due()).toEqual({ state: 'deferred', checkAfterMs: 90_000 });
  expect(due('pull_requests')).toEqual({ state: 'current', checkAfterMs: 300_000, fetchedAt: new Date(clock).toISOString() });
  clock += 589_999;
  expect(api.issues(requester, 'conn', { state: 'open' })).toMatchObject({ freshness: 'stale', expiresInMs: 1 });
  clock++;
  expect(() => api.issues(requester, 'conn', { state: 'open' })).toThrow('ACCESS_UNVERIFIED');
  expect(due().state).toBe('queued');
});

it('keeps enterprise hosts outside passive refresh', () => {
  current = { ...connection, target: { ...connection.target, host: 'example.ghe.com' } };
  expect(service().refreshSnapshot(requester, 'conn', { generation: 1, source: 'work_items' })).toEqual({
    state: 'disabled', checkAfterMs: null,
  });
});

it('guards admission even with passive Sync disabled', () => {
  const api = service(undefined, { enabled: false, cooldownMs: 10 });
  const due = (generation = 1, owner = requester) => api.refreshSnapshot(owner, 'conn', { generation, source: 'work_items' });
  expect(due()).toEqual({ state: 'disabled', checkAfterMs: null });
  expect(() => due(2)).toThrow('ACCESS_UNVERIFIED');
  expect(() => due(1, { id: 'other' })).toThrow('NOT_FOUND');
  grant = 'unverified';
  expect(() => due()).toThrow('ACCESS_UNVERIFIED');
  grant = 'denied';
  expect(() => due()).toThrow('ACCESS_DENIED');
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
  const exporter = new InMemoryLogRecordExporter();
  logs.setGlobalLoggerProvider(new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter })] }));
  try {
    issues.mockRejectedValue(new ApiFailure('PROVIDER_ERROR'));
    pullRequests.mockRejectedValue(new ApiFailure('PROVIDER_ERROR'));
    expect(api.issues(requester, 'conn', { state: 'open' }).freshness).toBe('unavailable');
    expect(api.pullRequests(requester, 'conn', { state: 'active' }).freshness).toBe('not_synced');
    await Promise.resolve();
    const queuedRow = db.prepare<[], { id: string }>('SELECT id FROM repository_sync').get()!;
    expect(queuedRow).toBeDefined();
    expect(exporter.getFinishedLogRecords()).toContainEqual(expect.objectContaining({
      severityText: 'INFO',
      body: 'AUTOMATIC_REPOSITORY_SYNC_QUEUED',
      attributes: expect.objectContaining({
        'connection.id': 'conn',
        'operation.id': queuedRow.id,
        'reason.code': 'unavailable',
      }),
    }));
    api.issues(requester, 'conn', { state: 'open' });
    api.issues(requester, 'conn', { state: 'open' });
    await Promise.resolve();
    expect(db.prepare('SELECT count(*) AS count FROM repository_sync').get()).toEqual({ count: 1 });
    await api.runNextOperation();
    expect(exporter.getFinishedLogRecords()).toContainEqual(expect.objectContaining({
      severityText: 'ERROR',
      body: 'OPERATION_FAILED',
      attributes: expect.objectContaining({
        'error.code': 'AUTOMATIC_REPOSITORY_SYNC_FAILED',
        'connection.id': 'conn',
        'operation.id': queuedRow.id,
        'reason.code': 'PROVIDER_ERROR',
      }),
    }));
    api.issues(requester, 'conn', { state: 'open' });
    await Promise.resolve();
    expect(db.prepare('SELECT count(*) AS count FROM repository_sync').get()).toEqual({ count: 1 });
    clock += defaultRepositoryAutoSyncPolicy.cooldownMs;
    api.issues(requester, 'conn', { state: 'open' });
    await Promise.resolve();
    expect(db.prepare('SELECT count(*) AS count FROM repository_sync').get()).toEqual({ count: 2 });
  } finally {
    logs.disable();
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
  const exporter = new InMemoryLogRecordExporter();
  logs.setGlobalLoggerProvider(new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter })] }));
  try {
    expect(api.issues(requester, 'conn', { state: 'open' }).freshness).toBe('unavailable');
    current = { ...current, id: 'changed' };
    await Promise.resolve();
    expect(exporter.getFinishedLogRecords()).toContainEqual(expect.objectContaining({
      severityText: 'ERROR',
      body: 'OPERATION_FAILED',
      attributes: expect.objectContaining({
        'error.code': 'AUTOMATIC_REPOSITORY_SYNC_QUEUE_FAILED',
        'connection.id': 'conn',
      }),
    }));
    expect(db.prepare('SELECT count(*) AS count FROM repository_sync').get()).toEqual({ count: 0 });
  } finally {
    logs.disable();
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

  it('does not refresh an expired work-item snapshot after a live issue read or a failed refresh', async () => {
    const api = service();
    api.sync(requester, 'conn');
    await api.runNextOperation();
    clock += 900_000;
    expect(() => api.issues(requester, 'conn', { state: 'open' })).toThrow('ACCESS_UNVERIFIED');
    issue.mockResolvedValueOnce({
      issue: row('1'), description: { format: 'text', content: '' }, edit: { available: false, reasonCode: 'NOT_SUPPORTED' },
      fields: [], related: [], comments: { items: [], nextCursor: null },
    });
    grant = 'unverified';
    await api.issue(requester, 'conn', '1', {});
    expect(grant).toBe('valid');
    expect(() => api.issues(requester, 'conn', { state: 'open' })).toThrow('ACCESS_UNVERIFIED');
    issues.mockRejectedValueOnce(new ApiFailure('PROVIDER_ERROR'));
    api.sync(requester, 'conn');
    await api.runNextOperation();
    expect(() => api.issues(requester, 'conn', { state: 'open' })).toThrow('ACCESS_UNVERIFIED');
    expect(api.pullRequests(requester, 'conn', { state: 'active' }).items).toEqual([]);
  });
it('refreshes metadata but not identical rows and atomically replaces changed lists', async () => {
  const api = service();
  const refresh = async () => {
    clock++;
    api.sync(requester, 'conn');
    await api.runNextOperation();
    return api.issues(requester, 'conn', { state: 'open' });
  };
  await refresh();
  const cursor = api.issues(requester, 'conn', { state: 'open', limit: '1' }).nextCursor!;
  db.exec(`CREATE TEMP TABLE writes(n INTEGER);
    ${['INSERT', 'DELETE', 'UPDATE'].map(op => `CREATE TEMP TRIGGER count_${op} AFTER ${op} ON repository_rows
      BEGIN INSERT INTO writes VALUES(1); END;`).join('\n')}`);
  const writes = () => db.prepare('SELECT count(*) FROM writes').pluck().get();
  expect((await refresh()).fetchedAt).toBe(new Date(clock).toISOString());
  expect(writes()).toBe(0);
  expect(() => api.issues(requester, 'conn', { state: 'open', cursor })).toThrow('SNAPSHOT_CHANGED');
  issues.mockRejectedValueOnce(new ApiFailure('PROVIDER_ERROR'));
  expect((await refresh()).freshness).toBe('stale');
  expect((await refresh()).freshness).toBe('current');
  expect(writes()).toBe(0);
  current = { ...current, generation: 2 };
  await refresh();
  expect(writes()).toBe(4);
  issues.mockResolvedValue([row('2'), row('1')]);
  expect((await refresh()).items).toEqual([row('2'), row('1')]);
  const changed = [row('2'), { ...row('1'), title: 'Changed' }];
  issues.mockResolvedValue(changed);
  const saved = await refresh();
  expect(saved.items).toEqual(changed);
  db.exec(`CREATE TEMP TRIGGER interrupt BEFORE INSERT ON repository_rows WHEN NEW.ordinal=1
    BEGIN SELECT RAISE(ABORT,'interrupted'); END`);
  issues.mockResolvedValue([row('3'), row('4')]);
  expect(await refresh()).toMatchObject({ items: changed, freshness: 'stale', fetchedAt: saved.fetchedAt });
  issues.mockResolvedValue([]);
  expect((await refresh()).items).toEqual([]);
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

it('indexes each issue into one derived view and moves it on subsequent Sync', async () => {
  const api = service();
  const archived = { ...row('1'), state: 'closed' as const, closeReason: 'not_planned' as const };
  const legacy = { ...row('2'), state: 'closed' as const };
  const completed = { ...row('3'), state: 'closed' as const, closeReason: 'completed' as const };
  issues.mockResolvedValueOnce([archived, legacy, completed]);
  api.sync(requester, 'conn');
  await api.runNextOperation();

  expect(api.issues(requester, 'conn', { state: 'archived' }).items).toEqual([archived]);
  expect(api.issues(requester, 'conn', { state: 'closed' }).items).toEqual([legacy, completed]);
  expect(api.issues(requester, 'conn', { state: 'open' }).items).toEqual([]);

  const reopened = { ...archived, state: 'open' as const, closeReason: 'reopened' as const };
  issues.mockResolvedValueOnce([reopened, legacy, completed]);
  api.sync(requester, 'conn');
  await api.runNextOperation();
  expect(api.issues(requester, 'conn', { state: 'open' }).items).toEqual([reopened]);
  expect(api.issues(requester, 'conn', { state: 'archived' }).items).toEqual([]);

  const reclassified = { ...archived, closeReason: 'completed' as const };
  issues.mockResolvedValueOnce([reclassified, legacy, completed]);
  api.sync(requester, 'conn');
  await api.runNextOperation();
  expect(api.issues(requester, 'conn', { state: 'closed' }).items).toEqual([reclassified, legacy, completed]);
  expect(api.issues(requester, 'conn', { state: 'archived' }).items).toEqual([]);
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
    return {
      issues, pullRequests, issue, editWorkItem, normalizeWorkItemChanges, updateWorkItem, findUpdatedWorkItem,
    };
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

  it('forgets the results of a Sync that starts again', async () => {
    const api = service();
    const { operationId } = api.sync(requester, 'conn');
    expect(api.read(requester, operationId)).not.toHaveProperty('sources');
    await api.runNextOperation();
    const results = () => api.read(requester, operationId).sources?.map(({ name, state }) => [name, state]);
    expect(results()).toEqual([['work_items', 'updated'], ['pull_requests', 'updated'], ['sessions', 'unavailable']]);
    db.prepare("UPDATE repository_sync SET state='queued' WHERE id=?").run(operationId);
    issues.mockRejectedValueOnce(new ApiFailure('PROVIDER_ERROR'));
    await api.runNextOperation();
    expect(results()).toEqual([['work_items', 'unchanged'], ['pull_requests', 'updated'], ['sessions', 'unavailable']]);
  });

  it('only resolves the selected issue, uses scoped comment cursors and re-verifies expired access', async () => {
    const api = service();
    const detail = {
      issue: row('1'), description: { format: 'text' as const, content: '' },
      edit: { available: false as const, reasonCode: 'CAPABILITY_UNAVAILABLE' }, fields: [], related: [],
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

  it('keeps the provider origin and indexes merged PRs with closed PRs', async () => {
    const api = service();
    pullRequests.mockResolvedValueOnce([{
      key: 'test-pr', state: 'merged', origin: 'mine', title: 'PR', url: 'https://github.com/org/repo/pull/1',
      sourceBranch: 'topic', targetBranch: 'main', draft: false, author: null, session: null,
    }]);
    api.sync(requester, 'conn');
    await api.runNextOperation();
    expect(api.pullRequests(requester, 'conn', { state: 'closed' }).items?.[0]).toMatchObject({ state: 'merged', origin: 'mine' });
    expect(api.pullRequests(requester, 'conn', { state: 'active' }).items).toEqual([]);
  });

it('omits obsolete checks from cached pull requests written before the schema change', async () => {
  const api = service();
  const pull = {
    key: '1', state: 'active' as const, origin: 'mine' as const, title: 'PR',
    url: 'https://github.com/org/repo/pull/1', sourceBranch: 'topic', targetBranch: 'main',
    draft: false, author: null, session: null,
  };
  pullRequests.mockResolvedValueOnce([pull]);
  api.sync(requester, 'conn');
  await api.runNextOperation();
  db.prepare("UPDATE repository_rows SET payload_json=? WHERE connection_id=? AND source='pull_requests'")
    .run(JSON.stringify({ ...pull, checks: { headRevision: 'old' } }), 'conn');
  expect(api.pullRequests(requester, 'conn', { state: 'active' }).items).toEqual([pull]);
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

  it('guards microtask auto-sync races, live generation drift, queued denials, and abort during error', async () => {
    // 1. Auto-sync microtask backs off when a manual Sync queues the job first (`!queued.created`)
    markUnavailable();
    const api = service();
    api.issues(requester, 'conn', { state: 'open' });
    api.sync(requester, 'conn');
    await Promise.resolve();
    await Promise.resolve();
    expect(db.prepare("SELECT count(*) AS count FROM repository_sync WHERE state='queued'").get()).toEqual({ count: 1 });

    // 2. Queued sync job rejected when grant flips to denied before runNextOperation
    grant = 'denied';
    await api.runNextOperation();
    expect(db.prepare("SELECT state, problem_code FROM repository_sync").get()).toEqual({
      state: 'failed', problem_code: 'ACCESS_DENIED',
    });

    // 3. live() detects generation drift mid-request
    grant = 'valid';
    issue.mockImplementationOnce(async () => {
      current = { ...current, generation: 2 };
      return {
        issue: row('1'), description: { format: 'text' as const, content: '' },
        edit: { available: false, reasonCode: 'CAPABILITY_UNAVAILABLE' }, fields: [], related: [],
        comments: { items: [], nextCursor: null },
      };
    });
    await expect(api.issue(requester, 'conn', '1', {})).rejects.toThrow('ACCESS_UNVERIFIED');

    // 4. runNextOperation returns true without failing job when signal aborts before catch completes
    const stop = new AbortController();
    const op = api.sync(requester, 'conn');
    verify.mockImplementationOnce(async () => {
      stop.abort();
      throw new Error('aborted during verify');
    });
    expect(await api.runNextOperation(stop.signal)).toBe(true);
    expect(api.read(requester, op.operationId).state).toBe('running');
  });

  it('validates issue edit fields and replays pending, confirmed, failed, and uncertain update ledger states', async () => {
    const api = service();
    const fullEdit = {
      available: true as const,
      revision: 'rev-1',
      fields: [
        { name: 'title' as const, required: true, generation: 'available' as const, value: 'Old' },
        { name: 'description' as const, required: false, generation: 'available' as const, value: { format: 'markdown' as const, content: 'Old body' } },
        { name: 'labels' as const, required: false, generation: 'available' as const, value: ['bug'], options: ['bug', 'feat'] },
        { name: 'assignees' as const, required: false, generation: 'unavailable' as const, value: [{ id: '42', displayName: 'Me' }], options: [{ id: '42', displayName: 'Me' }, { id: '43', displayName: 'Other' }] },
      ],
    };

    // Unavailable edit rejects with CAPABILITY_UNAVAILABLE.
    editWorkItem.mockResolvedValueOnce({ available: false, reasonCode: 'READ_ONLY' });
    await expect(api.updateIssue(requester, 'conn', '1', { requestId: 'r-unavail', expectedRevision: 'rev-1', changes: { title: 'New' } }))
      .rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });

    // Field validation: unavailable field, NO_CHANGES on description/labels/assignees, unknown/duplicate assignees.
    editWorkItem.mockResolvedValue({ ...fullEdit, fields: [fullEdit.fields[0]!] });
    await expect(api.updateIssue(requester, 'conn', '1', { requestId: 'r-missing', expectedRevision: 'rev-1', changes: { body: 'x' } }))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    editWorkItem.mockResolvedValue(fullEdit);
    await expect(api.updateIssue(requester, 'conn', '1', { requestId: 'r-same-body', expectedRevision: 'rev-1', changes: { body: 'Old body' } }))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(api.updateIssue(requester, 'conn', '1', { requestId: 'r-same-lbl', expectedRevision: 'rev-1', changes: { labels: ['bug'] } }))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(api.updateIssue(requester, 'conn', '1', { requestId: 'r-same-asg', expectedRevision: 'rev-1', changes: { assignees: ['42'] } }))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(api.updateIssue(requester, 'conn', '1', { requestId: 'r-bad-asg', expectedRevision: 'rev-1', changes: { assignees: ['999'] } }))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(api.updateIssue(requester, 'conn', '1', { requestId: 'r-dup-asg', expectedRevision: 'rev-1', changes: { assignees: ['42', '42'] } }))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    // Successful update + confirmed replay + failed replay + uncertain verification recovery & failure.
    const savedRow = { ...row('1'), title: 'New', revision: 'rev-2' };
    updateWorkItem.mockResolvedValueOnce(savedRow);
    expect(await api.updateIssue(requester, 'conn', '1', { requestId: 'r-ok', expectedRevision: 'rev-1', changes: { title: 'New', body: 'New body', labels: ['feat'], assignees: ['43'] } }))
      .toEqual({ issue: savedRow });
    expect(await api.updateIssue(requester, 'conn', '1', { requestId: 'r-ok', expectedRevision: 'rev-1', changes: { title: 'New', body: 'New body', labels: ['feat'], assignees: ['43'] } }))
      .toEqual({ issue: savedRow });

    updateWorkItem.mockRejectedValueOnce(new ApiFailure('ISSUE_CHANGED'));
    await expect(api.updateIssue(requester, 'conn', '1', { requestId: 'r-fail', expectedRevision: 'rev-1', changes: { title: 'Fail' } }))
      .rejects.toMatchObject({ code: 'ISSUE_CHANGED' });
    await expect(api.updateIssue(requester, 'conn', '1', { requestId: 'r-fail', expectedRevision: 'rev-1', changes: { title: 'Fail' } }))
      .rejects.toMatchObject({ code: 'ISSUE_CHANGED' });

    // Uncertain update: initial provider error marks uncertain, retry verifies via findUpdatedWorkItem.
    updateWorkItem.mockRejectedValueOnce(new ApiFailure('PROVIDER_ERROR'));
    await expect(api.updateIssue(requester, 'conn', '1', { requestId: 'r-unc', expectedRevision: 'rev-1', changes: { title: 'Uncertain' } }))
      .rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
    findUpdatedWorkItem.mockResolvedValueOnce(null);
    await expect(api.updateIssue(requester, 'conn', '1', { requestId: 'r-unc', expectedRevision: 'rev-1', changes: { title: 'Uncertain' } }))
      .rejects.toMatchObject({ code: 'ISSUE_UPDATE_UNCERTAIN' });
    findUpdatedWorkItem.mockResolvedValueOnce({ ...row('1'), title: 'Uncertain', revision: null });
    expect(await api.updateIssue(requester, 'conn', '1', { requestId: 'r-unc', expectedRevision: 'rev-1', changes: { title: 'Uncertain' } }))
      .toMatchObject({ issue: { title: 'Uncertain' } });

    // Pending in-flight duplicate request rejects with ISSUE_UPDATE_PENDING.
    const pendingGate = Promise.withResolvers<ReturnType<typeof row>>();
    updateWorkItem.mockImplementationOnce(() => pendingGate.promise);
    const firstPending = api.updateIssue(requester, 'conn', '1', { requestId: 'r-pend', expectedRevision: 'rev-1', changes: { title: 'InFlight' } });
    await vi.waitFor(() => expect(updateWorkItem).toHaveBeenCalledTimes(4));
    await expect(api.updateIssue(requester, 'conn', '1', { requestId: 'r-pend', expectedRevision: 'rev-1', changes: { title: 'InFlight' } }))
      .rejects.toMatchObject({ code: 'ISSUE_UPDATE_PENDING' });
    pendingGate.resolve({ ...row('1'), title: 'InFlight', revision: null });
    expect(await firstPending).toMatchObject({ issue: { title: 'InFlight' } });

    // Non-string / non-array runtime field values reject with INVALID_VALUE.
    for (const badChanges of [
      { title: 123 as unknown as string },
      { body: 123 as unknown as string },
      { labels: ['ok', 1 as unknown as string] },
      { assignees: ['42', 1 as unknown as string] },
    ]) {
      await expect(api.updateIssue(requester, 'conn', '1', {
        requestId: `r-bad-${Math.random()}`, expectedRevision: 'rev-1', changes: badChanges,
      })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    }

    // Provider without edit capabilities (or omitted issueUpdates port) rejects with CAPABILITY_UNAVAILABLE.
    const noLedgerApi = createRepositoryService({
      db, cursorKey: Buffer.alloc(32), now: () => clock, automaticSync: defaultRepositoryAutoSyncPolicy,
      access: { resolve, readGrant, verify, deny, recordVerification },
      provider: () => ({ issues, pullRequests, issue }),
    });
    await expect(noLedgerApi.updateIssue(requester, 'conn', '1', {
      requestId: 'r-no-ledger', expectedRevision: 'rev-1', changes: { title: 'X' },
    })).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
    const readOnlyApi = createRepositoryService({
      db, cursorKey: Buffer.alloc(32), now: () => clock, automaticSync: defaultRepositoryAutoSyncPolicy,
      access: { resolve, readGrant, verify, deny, recordVerification },
      provider: () => ({ issues, pullRequests, issue }),
      issueUpdates: createIssueUpdates(db, () => clock),
    });
    await expect(readOnlyApi.updateIssue(requester, 'conn', '1', {
      requestId: 'r-ro', expectedRevision: 'rev-1', changes: { title: 'X' },
    })).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });

    // Concurrent same-requestId race after initial findExisting exercises started.state replay branches.
    const confirmedRow = { ...row('1'), title: 'RaceConfirmed', revision: 'rev-9' };
    let raced = false;
    editWorkItem.mockImplementation(async () => {
      if (!raced) {
        raced = true;
        updateWorkItem.mockResolvedValueOnce(confirmedRow);
        await api.updateIssue(requester, 'conn', '1', { requestId: 'r-race-ok', expectedRevision: 'rev-1', changes: { title: 'RaceConfirmed' } });
      }
      return fullEdit;
    });
    expect(await api.updateIssue(requester, 'conn', '1', { requestId: 'r-race-ok', expectedRevision: 'rev-1', changes: { title: 'RaceConfirmed' } }))
      .toEqual({ issue: confirmedRow });

    raced = false;
    editWorkItem.mockImplementation(async () => {
      if (!raced) {
        raced = true;
        updateWorkItem.mockRejectedValueOnce(new ApiFailure('ISSUE_CHANGED'));
        await api.updateIssue(requester, 'conn', '1', { requestId: 'r-race-fail', expectedRevision: 'rev-1', changes: { title: 'RaceFail' } }).catch(() => {});
      }
      return fullEdit;
    });
    await expect(api.updateIssue(requester, 'conn', '1', { requestId: 'r-race-fail', expectedRevision: 'rev-1', changes: { title: 'RaceFail' } }))
      .rejects.toMatchObject({ code: 'ISSUE_CHANGED' });

    raced = false;
    editWorkItem.mockImplementation(async () => {
      if (!raced) {
        raced = true;
        updateWorkItem.mockRejectedValueOnce(new ApiFailure('PROVIDER_ERROR'));
        await api.updateIssue(requester, 'conn', '1', { requestId: 'r-race-unc', expectedRevision: 'rev-1', changes: { title: 'RaceUnc' } }).catch(() => {});
      }
      return fullEdit;
    });
    findUpdatedWorkItem.mockResolvedValueOnce(null);
    await expect(api.updateIssue(requester, 'conn', '1', { requestId: 'r-race-unc', expectedRevision: 'rev-1', changes: { title: 'RaceUnc' } }))
      .rejects.toMatchObject({ code: 'ISSUE_UPDATE_UNCERTAIN' });

    raced = false;
    editWorkItem.mockImplementation(async () => {
      if (!raced) {
        raced = true;
        updateWorkItem.mockRejectedValueOnce(new ApiFailure('PROVIDER_ERROR'));
        await api.updateIssue(requester, 'conn', '1', { requestId: 'r-race-unc2', expectedRevision: 'rev-1', changes: { title: 'RaceUnc2' } }).catch(() => {});
      }
      return fullEdit;
    });
    findUpdatedWorkItem.mockResolvedValueOnce({ ...row('1'), title: 'RaceUnc2', revision: 'rev-10' });
    expect(await api.updateIssue(requester, 'conn', '1', { requestId: 'r-race-unc2', expectedRevision: 'rev-1', changes: { title: 'RaceUnc2' } }))
      .toMatchObject({ issue: { title: 'RaceUnc2' } });

    // A failed sync row with NULL problem_code reads cleanly as failed.
    const op = api.sync(requester, 'conn');
    db.prepare("UPDATE repository_sync SET state='failed', problem_code=NULL WHERE id=?").run(op.operationId);
    expect(api.read(requester, op.operationId).state).toBe('failed');
  });

it('runs read-only inspect on automatic sync only when a branch row exists, and ensure/inspect on explicit sync', async () => {
  const inspect = vi.fn(async () => undefined);
  const ensure = vi.fn(async () => undefined);
  const api = createRepositoryService({
    db, cursorKey: Buffer.alloc(32), now: () => clock, automaticSync: { enabled: true, cooldownMs: 1 },
    access: { resolve, readGrant, verify, deny, recordVerification },
    provider: () => ({ issues, pullRequests, issue }),
    artifactBranchHooks: { inspect, ensure },
  });

  // 1. Automatic background sync with NO artifact_branches row: calls neither inspect nor ensure.
  db.prepare("INSERT INTO repository_sources VALUES ('conn','work_items',1,NULL,NULL,1)").run();
  expect(api.issues(requester, 'conn', { state: 'open' }).freshness).toBe('unavailable');
  await new Promise<void>((resolveTick) => setTimeout(resolveTick, 0));
  expect(await api.runNextOperation()).toBe(true);
  expect(inspect).not.toHaveBeenCalled();
  expect(ensure).not.toHaveBeenCalled();

  // 2. Explicit owner sync with NO artifact_branches row: calls ensure (not inspect), and failure is non-fatal.
  ensure.mockRejectedValueOnce(new Error('transient artifact error'));
  const explicit1 = api.sync(requester, 'conn');
  expect(await api.runNextOperation()).toBe(true);
  expect(api.read(requester, explicit1.operationId).state).toBe('completed');
  expect(ensure).toHaveBeenCalledExactlyOnceWith(requester, 'conn');
  expect(inspect).not.toHaveBeenCalled();

  // Seed an artifact_branches row for 'conn'.
  db.prepare(`INSERT INTO artifact_branches
    (connection_id, user_id, host, owner_alias, branch_name, manifest_version, state,
     last_factory_commit_sha, observed_head_sha, created_at, updated_at)
    VALUES ('conn', 'user', 'github.com', 'octo', 'software-factory-artifacts-octo', 1, 'ready',
            '${'a'.repeat(40)}', '${'a'.repeat(40)}', 1, 1)`).run();

  // 3. Explicit owner sync with an existing artifact_branches row: calls inspect (not ensure), non-fatal on failure.
  inspect.mockRejectedValueOnce(new Error('inspect network failure'));
  const explicit2 = api.sync(requester, 'conn');
  expect(await api.runNextOperation()).toBe(true);
  expect(api.read(requester, explicit2.operationId).state).toBe('completed');
  expect(inspect).toHaveBeenCalledExactlyOnceWith(requester, 'conn');
  expect(ensure).toHaveBeenCalledTimes(1);

  // 4. Automatic background sync with an existing artifact_branches row: calls ONLY inspect (never ensure).
  clock += 100;
  db.prepare("UPDATE repository_sources SET revision=NULL, fetched_at=NULL, failed=1 WHERE connection_id='conn' AND source='work_items'").run();
  expect(api.issues(requester, 'conn', { state: 'open' }).freshness).toBe('unavailable');
  await new Promise<void>((resolveTick) => setTimeout(resolveTick, 0));
  expect(await api.runNextOperation()).toBe(true);
  expect(inspect).toHaveBeenCalledTimes(2);
  expect(inspect).toHaveBeenLastCalledWith(requester, 'conn');
  expect(ensure).toHaveBeenCalledTimes(1);
});

it('persists explicit artifact-branch provisioning intent across restart recovery and keeps issue-update/automatic syncs read-only', async () => {
  const inspect = vi.fn(async () => undefined);
  const ensure = vi.fn(async () => undefined);
  const updateWorkItem = vi.fn(async () => ({ ...row('1'), title: 'Updated', revision: 'rev-2' }));
  const editWorkItem = vi.fn(async () => ({
    available: true as const, revision: 'rev-1',
    fields: [{ name: 'title' as const, required: true, generation: 'available' as const, value: 'Old' }],
  }));
  const makeApi = () => createRepositoryService({
    db, cursorKey: Buffer.alloc(32), now: () => clock, automaticSync: { enabled: true, cooldownMs: 1 },
    access: { resolve, readGrant, verify, deny, recordVerification },
    provider: () => ({
      issues, pullRequests, issue, editWorkItem, updateWorkItem,
      normalizeWorkItemChanges: (changes) => changes,
      findUpdatedWorkItem: async () => null,
    }),
    artifactBranchHooks: { inspect, ensure },
    issueUpdates: createIssueUpdates(db, () => clock),
  });

  // 1. Sync queued by updateIssue (no artifact_branches row) must NOT call ensure.
  const api1 = makeApi();
  await api1.updateIssue(requester, 'conn', '1', {
    requestId: 'upd-1', expectedRevision: 'rev-1', changes: { title: 'Updated' },
  });
  expect(await api1.runNextOperation()).toBe(true);
  expect(ensure).not.toHaveBeenCalled();
  expect(inspect).not.toHaveBeenCalled();

  // 2. Automatic sync interrupted while running and recovered in a fresh process must stay read-only (no ensure).
  db.prepare("UPDATE repository_sources SET revision=NULL, fetched_at=NULL, failed=1 WHERE connection_id='conn' AND source='work_items'").run();
  expect(api1.issues(requester, 'conn', { state: 'open' }).freshness).toBe('unavailable');
  await new Promise<void>((resolveTick) => setTimeout(resolveTick, 0));
  db.prepare("UPDATE repository_sync SET state='running' WHERE state='queued'").run();

  const api2 = makeApi();
  api2.recoverInterrupted();
  expect(await api2.runNextOperation()).toBe(true);
  expect(ensure).not.toHaveBeenCalled();
  expect(inspect).not.toHaveBeenCalled();

  // 3. Explicit owner Sync upgrades a queued read-only job and preserves provisioning intent across restart recovery.
  const bg = api2.sync(requester, 'conn', { provisionArtifactBranch: false });
  const upgraded = api2.sync(requester, 'conn');
  expect(upgraded.operationId).toBe(bg.operationId);
  db.prepare("UPDATE repository_sync SET state='running' WHERE id=?").run(upgraded.operationId);

  const api3 = makeApi();
  api3.recoverInterrupted();
  expect(await api3.runNextOperation()).toBe(true);
  expect(ensure).toHaveBeenCalledExactlyOnceWith(requester, 'conn');
});

it('annotates synced issues with createdInFactory from work_item_metadata', async () => {
  const { createMetadataStore } = await import('../artifacts/metadata-store.js');
  const metadata = createMetadataStore(db, () => clock);
  metadata.upsertWorkItem({
    connectionId: 'conn',
    workItemKey: '1',
    userId: 'user',
    repoId: 'repo',
    createdInFactory: true,
    origin: 'composer',
    issueUrl: 'https://github.com/org/repo/issues/1',
    title: 'Issue 1',
  });
  const api = createRepositoryService({
    db, cursorKey: Buffer.alloc(32), now: () => clock, automaticSync: defaultRepositoryAutoSyncPolicy,
    access: { resolve, readGrant, verify, deny, recordVerification },
    provider: () => ({ issues, pullRequests, issue }),
    metadata,
  });
  api.sync(requester, 'conn');
  await api.runNextOperation();
  const list = api.issues(requester, 'conn', { state: 'open' });
  expect(list.items?.[0]?.createdInFactory).toBe(true);
  expect(list.items?.[1]?.createdInFactory).toBeUndefined();
});

it('records failure outcome on repo.sync spans and metrics for both caught errors and all-sources-failed results', async () => {
  const spans = new InMemorySpanExporter();
  const reader = new PeriodicExportingMetricReader({
    exporter: new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE),
    exportIntervalMillis: 60_000,
  });
  const telemetry = startBackendTelemetry({ OTEL_TRACES_SAMPLER: 'always_on' }, {
    spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
    metricReaders: [reader],
    instrumentations: [],
  });
  try {
    const api = service();

    // 1. Caught error path via failJob(...)
    verify.mockRejectedValueOnce(new ApiFailure('PROVIDER_ERROR'));
    api.sync(requester, 'conn');
    expect(await api.runNextOperation()).toBe(true);

    // 2. storeResults returning outcome.state === 'failed' (all sources rejected)
    issues.mockRejectedValueOnce(new ApiFailure('PROVIDER_ERROR'));
    pullRequests.mockRejectedValueOnce(new ApiFailure('PROVIDER_ERROR'));
    api.sync(requester, 'conn');
    expect(await api.runNextOperation()).toBe(true);

    const syncSpans = spans.getFinishedSpans().filter((s) => s.name === 'repo.sync');
    expect(syncSpans).toHaveLength(2);
    for (const span of syncSpans) {
      expect(span.status.code).toBe(2);
      expect(span.attributes['operation.outcome']).toBe('failure');
    }

    const collected = await reader.collect();
    const allMetrics = collected.resourceMetrics.scopeMetrics.flatMap((sm) => sm.metrics);
    const syncDuration = allMetrics.find((m) => m.descriptor.name === 'factory.repo.sync.duration');
    const domainOps = allMetrics.find((m) => m.descriptor.name === 'factory.domain.operations');
    expect(syncDuration?.dataPoints).toHaveLength(1);
    expect(syncDuration?.dataPoints[0]?.attributes['operation.outcome']).toBe('failure');
    const syncOpPoints = domainOps?.dataPoints.filter((dp) => dp.attributes['operation.name'] === 'repo.sync') ?? [];
    expect(syncOpPoints).toHaveLength(1);
    expect(syncOpPoints[0]?.attributes['operation.outcome']).toBe('failure');
    expect(syncOpPoints[0]?.value).toBe(2);
  } finally {
    await telemetry.shutdown();
    trace.disable();
    logs.disable();
    metrics.disable();
    propagation.disable();
    context.disable();
  }
});
