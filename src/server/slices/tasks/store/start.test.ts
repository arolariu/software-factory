import SQLite from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { ApiFailure } from '../../../core/http/problems.js';
import { migrate } from '../../../core/persistence/migrations.js';
import { createSupervisedLaunch } from '../supervised-launch.js';
import { createTaskStarts, type StartClaim } from './start.js';

const requester = { id: 'alice' };
const input = { startRequestId: 'once', workItemKey: '7', copilotAccountId: 'copilot' };
const binding = { connectionId: 'conn', repoId: 'repo', identityId: 'identity', generation: 1, scope: 'github.com:org:7' };
const databases: SQLite.Database[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

function fixture() {
  const db = new SQLite(':memory:');
  databases.push(db);
  db.pragma('foreign_keys=ON');
  migrate(db);
  db.exec(`
    INSERT INTO users VALUES ('alice'), ('bob');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('identity','alice','github','github.com','14');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('repo','github','github.com','5','7','https://github.com/org/repo');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('conn','repo','alice','identity',1);
  `);
  return db;
}

it('denies the default gate and stale verification without reserving any task', () => {
  const db = fixture();
  expect(() => createTaskStarts(db).reserve(requester, binding.connectionId, input)).toThrow('CAPABILITY_UNAVAILABLE');
  const starts = createTaskStarts(db, () => binding);
  expect(() => starts.reserve({ id: 'bob' }, binding.connectionId, input)).toThrow('ACCESS_UNVERIFIED');
  expect(() => starts.reserve(requester, binding.connectionId, { ...input, workItemKey: '0' })).toThrow('INVALID_REQUEST');
  db.exec("UPDATE repo_connections SET generation=2 WHERE id='conn'");
  expect(() => starts.reserve(requester, binding.connectionId, input)).toThrow('ACCESS_UNVERIFIED');
  expect(db.prepare('SELECT count(*) AS n FROM tasks').get()).toEqual({ n: 0 });
});

it('replays identical requests without duplicating tasks and rejects conflicting requests', () => {
  const db = fixture();
  let generation = 1;
  const starts = createTaskStarts(db, () => ({ ...binding, generation }), () => 10);
  const accepted = starts.reserve(requester, binding.connectionId, input);
  expect(accepted.state).toBe('queued');
  expect(starts.reserve(requester, binding.connectionId, { ...input, overrides: {} })).toEqual(accepted);
  expect(() => starts.reserve(requester, binding.connectionId, { ...input, copilotAccountId: 'other' })).toThrow(
    'REQUEST_ID_REUSED',
  );
  expect(() => starts.reserve(requester, binding.connectionId, { ...input, startRequestId: 'twice' })).toThrow(
    'TASK_ALREADY_ACTIVE',
  );
  generation = 2;
  db.exec("UPDATE repo_connections SET generation=2 WHERE id='conn'");
  expect(starts.reserve(requester, binding.connectionId, input)).toEqual(accepted);
  expect(db.prepare('SELECT connection_generation FROM task_starts').get()).toEqual({ connection_generation: 1 });
  expect(db.prepare('SELECT count(*) AS n FROM tasks').get()).toEqual({ n: 1 });
});

it('preserves selected model and reasoning across a restarted worker and binds them to the receipt', () => {
  const db = fixture();
  const starts = createTaskStarts(db, () => binding);
  const configured = { ...input, overrides: { model: 'gpt-test', reasoningEffort: 'high' } };
  const { taskId } = starts.reserve(requester, binding.connectionId, configured);
  expect(
    starts.reserve(requester, binding.connectionId, {
      ...configured,
      overrides: { reasoningEffort: 'high', model: 'gpt-test' },
    }),
  ).toEqual({ taskId, state: 'queued' });
  expect(() => starts.reserve(requester, binding.connectionId, input)).toThrow('REQUEST_ID_REUSED');
  expect(() =>
    starts.reserve(requester, binding.connectionId, {
      ...configured,
      overrides: { ...configured.overrides, extraInstructions: 'not approved' },
    }),
  ).toThrow('CAPABILITY_UNAVAILABLE');
  const restarted = createTaskStarts(db, () => binding);
  const claim = restarted.claim(taskId);
  if (!claim) throw new Error('Expected claimed start');
  expect(claim.overrides).toEqual(configured.overrides);
  expect(restarted.confirm({ ...claim, overrides: { model: 'gpt-test', reasoningEffort: 'low' } }, 'linked-session')).toBe(false);
  expect(restarted.confirm(claim, 'linked-session')).toBe(true);
});

it('allows a model default but refuses free-form launch options without reserving work', () => {
  const db = fixture();
  const starts = createTaskStarts(db, () => binding);
  for (const overrides of [
    { reasoningEffort: 'high' },
    { model: 'not/a/model' },
    { model: 'm1', reasoningEffort: 'not valid' },
  ]) {
    expect(() => starts.reserve(requester, binding.connectionId, { ...input, overrides })).toThrow('INVALID_REQUEST');
  }
  expect(() => starts.reserve(requester, binding.connectionId, { ...input, overrides: { featureBranch: 'feature' } })).toThrow(
    'CAPABILITY_UNAVAILABLE',
  );
  expect(db.prepare('SELECT count(*) AS n FROM tasks').get()).toEqual({ n: 0 });
  const { taskId } = starts.reserve(requester, binding.connectionId, { ...input, overrides: { model: 'm1' } });
  expect(starts.claim(taskId)?.overrides).toEqual({ model: 'm1' });
});

it('confirms only the exact claimed start; recovery never retries ambiguous work', () => {
  const db = fixture();
  const starts = createTaskStarts(db, () => binding);
  const { taskId } = starts.reserve(requester, binding.connectionId, input);
  expect(createTaskStarts(db).claim(taskId)).toBeUndefined();
  const claim = starts.claim(taskId);
  expect(claim).toMatchObject({
    taskId,
    requesterId: requester.id,
    scope: binding.scope,
    copilotAccountId: input.copilotAccountId,
  });
  if (!claim) throw new Error('Expected claimed start');
  expect(starts.claim(taskId)).toBeUndefined();
  expect(starts.confirm({ ...claim, requestedSessionId: 'foreign' }, 'actual')).toBe(false);
  const restarted = createTaskStarts(db, () => binding);
  expect(restarted.recoverInterrupted()).toBe(1);
  expect(restarted.recoverInterrupted()).toBe(0);
  expect(restarted.claim(taskId)).toBeUndefined();
  expect(restarted.recovery(requester, taskId)).toEqual(claim);
  expect(restarted.recovery({ id: 'bob' }, taskId)).toBeUndefined();
  expect(restarted.confirm(restarted.recovery(requester, taskId)!, 'actual', 'https://github.com/copilot/tasks/different')).toBe(
    true,
  );
  expect(restarted.confirm(claim, 'duplicate')).toBe(false);
  expect(db.prepare('SELECT state, sdk_session_id, session_url FROM tasks WHERE id=?').get(taskId)).toEqual({
    state: 'running',
    sdk_session_id: 'actual',
    session_url: null,
  });
  expect(db.prepare('SELECT session_state FROM task_observations WHERE task_id=?').get(taskId)).toEqual({
    session_state: 'running',
  });
});

it('does not claim queued work after a reconnect changes its generation', () => {
  const db = fixture();
  const starts = createTaskStarts(db, () => binding);
  const { taskId } = starts.reserve(requester, binding.connectionId, input);
  db.exec("UPDATE repo_connections SET generation=2 WHERE id='conn'");
  expect(starts.claim(taskId)).toBeUndefined();
  expect(db.prepare('SELECT state, sdk_session_id FROM tasks WHERE id=?').get(taskId)).toEqual({
    state: 'failed',
    sdk_session_id: null,
  });
});

it('preserves verified terminal observations and rejects a receipt from an obsolete connection', () => {
  const db = fixture();
  const starts = createTaskStarts(db, () => binding, () => 50);
  const { taskId } = starts.reserve(requester, binding.connectionId, input);
  const claim = starts.claim(taskId)!;
  db.exec("UPDATE repo_connections SET generation=2 WHERE id='conn'");
  expect(starts.confirm(claim, 'actual')).toBe(false);
  expect(starts.fail({ ...claim, requestedSessionId: 'forged' })).toBe(false);
  db.exec("UPDATE repo_connections SET generation=1 WHERE id='conn'");
  db.prepare("INSERT INTO task_observations (task_id,session_state,observed_at,terminal_at) VALUES (?,'completed',20,21)").run(
    taskId,
  );
  expect(starts.confirm(claim, 'actual')).toBe(true);
  expect(db.prepare('SELECT state FROM tasks WHERE id=?').get(taskId)).toEqual({ state: 'completed' });
  expect(db.prepare('SELECT session_state,observed_at,terminal_at FROM task_observations WHERE task_id=?').get(taskId)).toEqual({
    session_state: 'completed',
    observed_at: 20,
    terminal_at: 21,
  });
});

it('releases a claimed start only after an exact definitive rejection', () => {
  const db = fixture();
  const starts = createTaskStarts(db, () => binding);
  const { taskId } = starts.reserve(requester, binding.connectionId, input);
  const claim = starts.claim(taskId)!;
  expect(starts.fail({ ...claim, workItemKey: '8' })).toBe(false);
  expect(starts.fail(claim)).toBe(true);
  expect(starts.confirm(claim, 'late')).toBe(false);
  expect(starts.reserve(requester, binding.connectionId, { ...input, startRequestId: 'replacement' }).taskId).not.toBe(taskId);
});

it('does not turn a verified stopped observation into a failure during start reconciliation', () => {
  const db = fixture();
  const starts = createTaskStarts(db, () => binding);
  const { taskId } = starts.reserve(requester, binding.connectionId, input);
  const claim = starts.claim(taskId)!;
  db.prepare("INSERT INTO task_observations (task_id,session_state,terminal_at) VALUES (?,'stopped',25)").run(taskId);
  expect(starts.fail(claim)).toBe(true);
  expect(db.prepare('SELECT state FROM tasks WHERE id=?').get(taskId)).toEqual({ state: 'stopped' });
  expect(db.prepare('SELECT terminal_at FROM task_observations WHERE task_id=?').get(taskId)).toEqual({ terminal_at: 25 });
});

it('runs a durable request once and accepts only its exact receipt and measured usage', async () => {
  const db = fixture();
  let calls = 0;
  const launcher = createSupervisedLaunch(
    db,
    {
      authorize: async () => binding,
      async launch(claim) {
        calls++;
        expect(db.inTransaction).toBe(false);
        expect(db.prepare('SELECT state FROM tasks WHERE id=?').get(claim.taskId)).toEqual({ state: 'starting' });
        return {
          claim,
          sessionId: 'remote-1',
          sessionUrl: 'https://github.com/copilot/tasks/remote-1',
          usage: { aiCreditsStatus: 'complete', totalNanoAiu: 750, totalPremiumRequestCost: 0.5 },
        };
      },
    },
    () => 'valid',
  );
  const { taskId } = await launcher.reserve(requester, binding.connectionId, input);
  expect(calls).toBe(0);
  await Promise.all([launcher.runNext(), launcher.runNext()]);
  expect(calls).toBe(1);
  expect(await launcher.reserve(requester, binding.connectionId, input)).toMatchObject({ taskId });
  await launcher.runNext();
  expect(calls).toBe(1);
  expect(db.prepare('SELECT state,sdk_session_id,session_url FROM tasks WHERE id=?').get(taskId)).toEqual({
    state: 'running',
    sdk_session_id: 'remote-1',
    session_url: 'https://github.com/copilot/tasks/remote-1',
  });
  expect(db.prepare('SELECT nano_aiu,premium_requests FROM task_sdk_usage WHERE task_id=?').get(taskId)).toEqual({
    nano_aiu: 750,
    premium_requests: 0.5,
  });
});

it('does not launch if fresh admission no longer verifies the queued account and connection', async () => {
  const db = fixture();
  let allowed = true;
  const launcher = createSupervisedLaunch(
    db,
    {
      authorize: async () => (allowed ? binding : undefined),
      launch: async () => {
        throw new Error('Must not contact the runtime');
      },
    },
    () => 'valid',
  );
  const { taskId } = await launcher.reserve(requester, binding.connectionId, input);
  allowed = false;
  await launcher.runNext();
  expect(db.prepare('SELECT state,sdk_session_id FROM tasks WHERE id=?').get(taskId)).toEqual({
    state: 'failed',
    sdk_session_id: null,
  });
});

it('does not fall back to a second launch path when prepared admission denies the task', async () => {
  const db = fixture();
  const authorize = vi.fn(async () => binding);
  const prepare = vi.fn(async () => undefined);
  const launch = vi.fn();
  const launcher = createSupervisedLaunch(db, { authorize, prepare, launch }, () => 'valid');
  const { taskId } = await launcher.reserve(requester, binding.connectionId, input);
  await launcher.runNext();
  expect(prepare).toHaveBeenCalledOnce();
  expect(authorize).toHaveBeenCalledOnce();
  expect(launch).not.toHaveBeenCalled();
  expect(db.prepare('SELECT state FROM tasks WHERE id=?').get(taskId)).toEqual({ state: 'failed' });
});

it('denies a reservation without a verified grant and defers queued work when the worker is stopped', async () => {
  const db = fixture();
  let allowed = false;
  let connection: 'valid' | 'unverified' = 'valid';
  let scope = binding.scope;
  const launcher = createSupervisedLaunch(
    db,
    {
      authorize: async () => (allowed ? { ...binding, scope } : undefined),
      launch: async () => {
        throw new Error('Must not contact the runtime');
      },
    },
    () => connection,
  );
  await expect(launcher.reserve(requester, binding.connectionId, input)).rejects.toThrow('CAPABILITY_UNAVAILABLE');
  allowed = true;
  connection = 'unverified';
  await expect(launcher.reserve(requester, binding.connectionId, input)).rejects.toThrow('ACCESS_UNVERIFIED');
  connection = 'valid';
  const { taskId } = await launcher.reserve(requester, binding.connectionId, input);
  await launcher.runNext(AbortSignal.abort());
  expect(db.prepare('SELECT state FROM tasks WHERE id=?').get(taskId)).toEqual({ state: 'queued' });
  scope = 'different-repository';
  await launcher.runNext();
  expect(db.prepare('SELECT state FROM tasks WHERE id=?').get(taskId)).toEqual({ state: 'failed' });
});

it('holds a task whose pre-dispatch verification failed without starving the next queued task', async () => {
  const db = fixture();
  let at = 1;
  let dispatch = false;
  const seen: string[] = [];
  const launcher = createSupervisedLaunch(
    db,
    {
      async authorize(_requester, _connection, candidate) {
        if (dispatch && candidate.workItemKey === '7') throw new Error('Rejected by provider');
        return binding;
      },
      async launch(claim) {
        seen.push(claim.workItemKey);
        return { claim, sessionId: 'remote-8' };
      },
    },
    () => 'valid',
    () => at,
  );
  const held = await launcher.reserve(requester, binding.connectionId, input);
  const allowed = await launcher.reserve(requester, binding.connectionId, {
    ...input,
    workItemKey: '8',
    startRequestId: 'next',
  });
  db.prepare('UPDATE tasks SET created_at=1 WHERE id=?').run(held.taskId);
  db.prepare('UPDATE tasks SET created_at=2 WHERE id=?').run(allowed.taskId);
  dispatch = true;
  await launcher.runNext();
  await launcher.runNext();
  expect(seen).toEqual(['8']);
  expect(db.prepare('SELECT state FROM tasks WHERE id=?').get(held.taskId)).toEqual({ state: 'queued' });
  expect(db.prepare('SELECT state FROM tasks WHERE id=?').get(allowed.taskId)).toEqual({ state: 'running' });
  at += 1000;
  await launcher.runNext();
  at += 2000;
  await launcher.runNext();
  expect(db.prepare('SELECT state FROM tasks WHERE id=?').get(held.taskId)).toEqual({ state: 'failed' });
  expect(seen).toEqual(['8']);
});

it('replays a durable receipt without rechecking mutable upstream admission', async () => {
  const db = fixture();
  const authorize = vi.fn(async (): Promise<typeof binding | undefined> => binding);
  let permitted: 'valid' | 'denied' = 'valid';
  let consent = true;
  const launcher = createSupervisedLaunch(db, { authorize, canReplay: () => consent, launch: vi.fn() }, () => permitted);
  const accepted = await launcher.reserve(requester, binding.connectionId, input);
  authorize.mockRejectedValue(new Error('provider is down'));
  await expect(launcher.reserve(requester, binding.connectionId, input)).resolves.toEqual(accepted);
  await expect(launcher.reserve(requester, binding.connectionId, { ...input, workItemKey: '8' })).rejects.toThrow(
    'REQUEST_ID_REUSED',
  );
  expect(authorize).toHaveBeenCalledOnce();
  permitted = 'denied';
  await expect(launcher.reserve(requester, binding.connectionId, input)).rejects.toThrow('ACCESS_DENIED');
  permitted = 'valid';
  db.exec("UPDATE repo_connections SET retired_at=30 WHERE id='conn'");
  await expect(launcher.reserve(requester, binding.connectionId, input)).rejects.toThrow('ACCESS_UNVERIFIED');
  db.exec("UPDATE repo_connections SET retired_at=NULL WHERE id='conn'");
  consent = false;
  authorize.mockResolvedValueOnce(undefined);
  await expect(launcher.reserve(requester, binding.connectionId, input)).rejects.toThrow('CAPABILITY_UNAVAILABLE');
});

it('honors provider backoff before retrying an unclaimed task', async () => {
  const db = fixture();
  let at = 0;
  const authorize = vi.fn(async () => binding);
  const launch = vi.fn(async (claim: Readonly<StartClaim>) => ({ claim, sessionId: 'session' }));
  const launcher = createSupervisedLaunch(db, { authorize, launch }, () => 'valid', () => at);
  await launcher.reserve(requester, binding.connectionId, input);
  authorize.mockRejectedValueOnce(new ApiFailure('RATE_LIMITED', 5));
  await launcher.runNext();
  at = 4_999;
  await launcher.runNext();
  expect(authorize).toHaveBeenCalledTimes(2);
  expect(launch).not.toHaveBeenCalled();
  at = 5_000;
  await launcher.runNext();
  expect(launch).toHaveBeenCalledOnce();
});

it.each([
  'proof-denied',
  'cache-denied',
  'cache-unverified',
  'shutdown-during-admission',
  'aborted-provider-request',
  'long-backoff',
] as const)('does not dispatch when queued admission ends in %s', async (scenario) => {
  const db = fixture();
  const stop = new AbortController();
  let access: 'valid' | 'unverified' | 'denied' = 'valid';
  const authorize = vi.fn(async () => binding);
  const launch = vi.fn();
  const launcher = createSupervisedLaunch(db, { authorize, launch }, () => access);
  const { taskId } = await launcher.reserve(requester, binding.connectionId, input);
  if (scenario === 'proof-denied') authorize.mockRejectedValueOnce(new ApiFailure('COPILOT_REAUTH_REQUIRED'));
  if (scenario === 'cache-denied') access = 'denied';
  if (scenario === 'cache-unverified') access = 'unverified';
  if (scenario === 'long-backoff') authorize.mockRejectedValueOnce(new ApiFailure('RATE_LIMITED', 120));
  if (scenario === 'shutdown-during-admission') {
    authorize.mockImplementationOnce(async () => {
      stop.abort();
      return binding;
    });
  }
  if (scenario === 'aborted-provider-request') {
    authorize.mockImplementationOnce(async () => {
      stop.abort();
      throw new Error('Interrupted');
    });
  }
  await launcher.runNext(stop.signal);
  expect(launch).not.toHaveBeenCalled();
  expect(db.prepare('SELECT state FROM tasks WHERE id=?').get(taskId)).toEqual({
    state: scenario === 'proof-denied' || scenario === 'cache-denied' || scenario === 'long-backoff' ? 'failed' : 'queued',
  });
});

it('does not drop the reserved model when repeating admission on an unprepared worker', async () => {
  const db = fixture();
  const authorize = vi.fn(async () => binding);
  const launch = vi.fn(async (claim: Readonly<StartClaim>) => ({ claim, sessionId: 'session' }));
  const launcher = createSupervisedLaunch(db, { authorize, launch }, () => 'valid');
  const configured = { ...input, overrides: { model: 'custom', reasoningEffort: 'low' } };
  await launcher.reserve(requester, binding.connectionId, configured);
  await launcher.runNext();
  expect(authorize.mock.calls[1]).toEqual([requester, binding.connectionId, configured, undefined]);
  expect(launch.mock.calls[0]?.[0].overrides).toEqual(configured.overrides);
});

it('releases legacy pre-dispatch holds on restart without starting them', async () => {
  const db = fixture();
  const launch = vi.fn();
  const launcher = createSupervisedLaunch(db, { authorize: async () => binding, launch }, () => 'valid');
  const { taskId } = await launcher.reserve(requester, binding.connectionId, input);
  db.prepare("UPDATE tasks SET state='needs_auth' WHERE id=?").run(taskId);
  launcher.recoverInterrupted();
  await launcher.runNext();
  expect(launch).not.toHaveBeenCalled();
  expect(db.prepare('SELECT state FROM tasks WHERE id=?').get(taskId)).toEqual({ state: 'failed' });
  await expect(launcher.reserve(requester, binding.connectionId, { ...input, startRequestId: 'again' })).resolves.toMatchObject({
    state: 'queued',
  });
});

it('keeps confirmed delivery when shutdown interrupts only usage sampling', async () => {
  const db = fixture();
  const stop = new AbortController();
  const launcher = createSupervisedLaunch(
    db,
    {
      authorize: async () => binding,
      async launch(claim) {
        stop.abort();
        return { claim, sessionId: 'verified-remote' };
      },
    },
    () => 'valid',
  );
  const { taskId } = await launcher.reserve(requester, binding.connectionId, input);
  await launcher.runNext(stop.signal);
  expect(db.prepare('SELECT state,sdk_session_id FROM tasks WHERE id=?').get(taskId)).toEqual({
    state: 'running',
    sdk_session_id: 'verified-remote',
  });
});

it.each([false, true])(
  'rejects a rotated prepared proof at the durable boundary (dispatch already began: %s)',
  async (began) => {
    const db = fixture();
    let valid = began;
    const dispatch = vi.fn(async (claim: Readonly<StartClaim>) => {
      valid = false;
      return { claim, sessionId: 'late' };
    });
    const launcher = createSupervisedLaunch(
      db,
      {
        authorize: async () => binding,
        prepare: async () => ({ binding, stillAuthorized: () => valid, dispatch }),
        launch: vi.fn(),
      },
      () => 'valid',
    );
    const { taskId } = await launcher.reserve(requester, binding.connectionId, input);
    await launcher.runNext();
    expect(dispatch).toHaveBeenCalledTimes(began ? 1 : 0);
    expect(db.prepare('SELECT state,sdk_session_id FROM tasks WHERE id=?').get(taskId)).toEqual({
      state: began ? 'needs_recovery' : 'failed',
      sdk_session_id: null,
    });
  },
);

it.each([
  'wrong-receipt',
  'invalid-session-id',
  'connection-changed',
  'access-lost',
  'runtime-error',
  'interrupted',
] as const)('requires recovery without retrying when launch ends with %s', async (fault) => {
  const db = fixture();
  const controller = new AbortController();
  let access: 'valid' | 'denied' = 'valid';
  let calls = 0;
  const launcher = createSupervisedLaunch(
    db,
    {
      authorize: async () => binding,
      async launch(claim) {
        calls++;
        if (fault === 'runtime-error') throw new Error('Sensitive provider failure');
        if (fault === 'interrupted') {
          controller.abort();
          throw new Error('Unconfirmed');
        }
        if (fault === 'connection-changed') db.exec("UPDATE repo_connections SET generation=2 WHERE id='conn'");
        if (fault === 'access-lost') access = 'denied';
        return {
          claim: fault === 'wrong-receipt' ? { ...claim, copilotAccountId: 'another' } : claim,
          sessionId: fault === 'invalid-session-id' ? 'https://other.example/session' : 'remote-1',
        };
      },
    },
    () => access,
  );
  const { taskId } = await launcher.reserve(requester, binding.connectionId, input);
  await launcher.runNext(controller.signal);
  await launcher.runNext();
  expect(calls).toBe(1);
  expect(db.prepare('SELECT state,sdk_session_id FROM tasks WHERE id=?').get(taskId)).toEqual({
    state: 'needs_recovery',
    sdk_session_id: null,
  });
  expect(db.prepare('SELECT count(*) AS n FROM task_sdk_usage').get()).toEqual({ n: 0 });
});
