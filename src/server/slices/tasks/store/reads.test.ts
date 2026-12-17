import SQLite from 'better-sqlite3';
import Value from 'typebox/value';
import { expect, it } from 'vitest';
import {
  ActiveSessionsResponse,
  StatisticsResponse,
  TaskDetailResponse,
} from '../../../../shared/slices/tasks/schemas.js';
import { migrate } from '../../../core/persistence/migrations.js';
import { createTaskReads } from './reads.js';
import { createTaskUsage } from './usage.js';

const requester = { id: 'alice' };
const observationAt = 20;

function fixture(now = () => observationAt) {
  const db = new SQLite(':memory:');
  db.pragma('foreign_keys=ON');
  migrate(db);
  db.exec(`
    INSERT INTO users VALUES ('alice'), ('bob');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES
      ('a','alice','github','github.com','1'), ('b','bob','github','github.com','2');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url,name) VALUES
      ('r','github','github.com','1','10','https://github.com/org/public','Published'),
      ('h','github','github.com','1','11','https://github.com/org/hidden','Hidden');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES
      ('alice-r','r','alice','a',0), ('alice-h','h','alice','a',0), ('bob-r','r','bob','b',0);
    INSERT INTO tasks (id,connection_id,repo_id,requester_id,repo_identity_id,copilot_identity_id,work_item_key,
      start_request_id,runtime_kind,runtime_scope,sdk_session_id,state,created_at,updated_at) VALUES
      ('ask','alice-r','r','alice','a','a','1','ask','github_cloud','staging','s1','waiting_input',10,20),
      ('queued','alice-r','r','alice','a','a','2','queued','github_cloud','staging',NULL,'queued',12,20),
      ('done','alice-r','r','alice','a','a','3','done','github_cloud','staging','s3','completed',5,20),
      ('unknown','alice-r','r','alice','a','a','4','unknown','github_cloud','staging','s4','running',11,20),
      ('hidden','alice-h','h','alice','a','a','5','hidden','github_cloud','staging','s5','running',13,20),
      ('foreign','bob-r','r','bob','b','b','6','foreign','github_cloud','staging','s6','running',14,20),
      ('older','alice-r','r','alice','a','a','7','older','github_cloud','staging',NULL,'failed',1,20);
    INSERT INTO task_observations (task_id,title,issue_url,session_state,observed_at,question_id,question_text)
      VALUES ('ask','Review the tests','https://github.com/org/public/issues/1','waiting_input',20,'q1','Which tests?');
    INSERT INTO task_observations (task_id,terminal_at,credits) VALUES ('done',1795737600000,4);
  `);
  const grants = new Map<string, 'valid' | 'denied' | 'unverified'>([
    ['alice-r', 'valid'],
    ['alice-h', 'denied'],
  ]);
  return {
    db,
    grants,
    reads: createTaskReads(db, new Uint8Array(32), (connectionId) => grants.get(connectionId) ?? 'denied', now),
  };
}

it('projects only owned, authorized, mapped nonterminal sessions and separates observed state', () => {
  const { db, reads } = fixture();
  try {
    const summary = reads.activeSessions(requester);
    expect(Value.Check(ActiveSessionsResponse, summary)).toBe(true);
    expect(summary.repositories).toEqual([{ id: 'r', name: 'Published', provider: 'github' }]);
    expect(summary.unchecked).toEqual([]);
    expect(summary.sessions.map(({ sessionId, owner, state }) => [sessionId, owner, state])).toEqual([
      ['unknown', { kind: 'task', taskId: 'unknown' }, 'unverified'],
      ['ask', { kind: 'task', taskId: 'ask' }, 'waiting_input'],
    ]);
    expect(summary.sessions[1]).toEqual({
      sessionId: 'ask',
      owner: { kind: 'task', taskId: 'ask' },
      repoId: 'r',
      workItemKey: '1',
      title: 'Review the tests',
      issueUrl: 'https://github.com/org/public/issues/1',
      state: 'waiting_input',
      blocker: null,
    });
    expect(reads.task(requester, 'ask')).toMatchObject({
      task: { state: 'waiting_input', title: 'Review the tests' },
      sessionState: 'waiting_input',
      observedAt: '1970-01-01T00:00:00.020Z',
      pendingQuestion: { id: 'q1', text: 'Which tests?' },
      actions: { answer: { available: false } },
    });
    expect(reads.task(requester, 'queued').sessionState).toBeNull();
    expect(reads.task(requester, 'unknown').sessionState).toBe('unverified');
    db.exec("UPDATE task_observations SET session_state='stopped' WHERE task_id='ask'");
    expect(reads.activeSessions(requester).sessions.map((row) => row.sessionId)).toEqual(['unknown']);
    expect(reads.task(requester, 'ask')).toMatchObject({ sessionState: null, pendingQuestion: null });
    expect(() => reads.task(requester, 'foreign')).toThrow('NOT_FOUND');
    expect(() => reads.task(requester, 'hidden')).toThrow('ACCESS_DENIED');
    db.exec("UPDATE repo_connections SET retired_at=30 WHERE id='alice-r'");
    expect(() => reads.task(requester, 'ask')).toThrow('NOT_FOUND');
  } finally {
    db.close();
  }
});

it('omits stale questions and does not let stale or absent observations hide local blockers', () => {
  let at = observationAt + 15 * 60_000;
  const { db, reads } = fixture(() => at);
  try {
    expect(reads.task(requester, 'ask')).toMatchObject({ sessionState: 'unverified', pendingQuestion: null });
    expect(reads.activeSessions(requester).sessions.map(({ state }) => state)).toEqual(['unverified', 'unverified']);
    db.exec("UPDATE tasks SET state='needs_recovery' WHERE id='ask'; UPDATE tasks SET state='needs_auth' WHERE id='unknown';");
    at = observationAt;
    expect(reads.activeSessions(requester).sessions.map(({ owner, state, blocker }) => [owner, state, blocker])).toEqual([
      [{ kind: 'task', taskId: 'unknown' }, 'needs_auth', null],
      [{ kind: 'task', taskId: 'ask' }, 'needs_recovery', 'recovery'],
    ]);
    expect(reads.task(requester, 'ask')).toMatchObject({
      task: { state: 'needs_recovery' },
      sessionState: 'waiting_input',
      pendingQuestion: null,
    });
  } finally {
    db.close();
  }
});

it('drops an unchecked connection out of cross-repository reads alone, and names it', () => {
  const { db, grants, reads } = fixture();
  try {
    grants.set('alice-h', 'unverified');
    const summary = reads.activeSessions(requester);
    expect(Value.Check(ActiveSessionsResponse, summary)).toBe(true);
    expect(summary.repositories).toEqual([{ id: 'r', name: 'Published', provider: 'github' }]);
    expect(summary.unchecked).toEqual([{ id: 'h', connectionId: 'alice-h', name: 'Hidden', provider: 'github' }]);
    expect(summary.sessions.map(({ sessionId }) => sessionId)).toEqual(['unknown', 'ask']);
    const stats = reads.statistics(requester);
    expect(Value.Check(StatisticsResponse, stats)).toBe(true);
    expect(stats).toMatchObject({
      activeTasks: 3,
      repositories: [{ repoId: 'r' }],
      unchecked: [{ id: 'h', connectionId: 'alice-h' }],
    });
    grants.set('alice-r', 'unverified');
    expect(() => reads.task(requester, 'ask')).toThrow('ACCESS_UNVERIFIED');
    expect(() => reads.tasks(requester, 'alice-r', { state: 'active' })).toThrow('ACCESS_UNVERIFIED');
  } finally {
    db.close();
  }
});

it('uses the reservation scope without disclosing another requester’s task ID', () => {
  const { db, reads } = fixture();
  try {
    expect(reads.issueTask(requester, 'alice-r', '2')).toEqual({ taskId: 'queued', busy: true });
    expect(reads.issueTask(requester, 'alice-r', '6')).toEqual({ taskId: null, busy: true });
    expect(reads.issueTask(requester, 'alice-r', '3')).toEqual({ taskId: null, busy: false });
    expect(() => reads.issueTask(requester, 'alice-h', '5')).toThrow('ACCESS_DENIED');
  } finally {
    db.close();
  }
});

it('projects only a GitHub Copilot link for the exact authorized SDK session', () => {
  const { db, reads } = fixture();
  try {
    db.exec("INSERT INTO task_starts VALUES ('ask','hash',1,'account')");
    const change = db.prepare("UPDATE tasks SET session_url=? WHERE id='ask'");
    const valid = 'https://github.com/copilot/tasks/s1';
    change.run(valid);
    expect(reads.task(requester, 'ask').sessionUrl).toBe(valid);
    expect(Value.Check(TaskDetailResponse, reads.task(requester, 'ask'))).toBe(true);
    change.run('https://github.com/copilot/tasks/s3');
    expect(reads.task(requester, 'ask').sessionUrl).toBeUndefined();
    change.run('https://other.example/copilot/tasks/s1');
    expect(reads.task(requester, 'ask').sessionUrl).toBeUndefined();
    change.run(valid);
    db.exec("UPDATE tasks SET runtime_kind='ado_worktree' WHERE id='ask'");
    expect(reads.task(requester, 'ask').sessionUrl).toBeUndefined();
    db.exec("UPDATE tasks SET runtime_kind='github_cloud',sdk_session_id='invalid/id' WHERE id='ask'");
    change.run('https://github.com/copilot/tasks/invalid%2Fid');
    expect(reads.task(requester, 'ask').sessionUrl).toBeUndefined();
    db.exec("UPDATE tasks SET sdk_session_id='s1' WHERE id='ask'; UPDATE repo_connections SET generation=2 WHERE id='alice-r'");
    change.run(valid);
    expect(reads.task(requester, 'ask').sessionUrl).toBeUndefined();
  } finally {
    db.close();
  }
});

it('uses terminal timestamps and preserves unknown usage instead of counting it as zero', () => {
  const { db, reads } = fixture();
  try {
    const stats = reads.statistics(requester);
    expect(Value.Check(StatisticsResponse, stats)).toBe(true);
    expect(stats).toMatchObject({
      activeTasks: 3,
      completed: 1,
      failed: 1,
      stopped: 0,
      credits: { measured: 4, unmeasuredTasks: 4 },
      repositories: [{ repoId: 'r', name: 'Published', completed: 1 }],
      weekly: [{ weekStart: '2026-11-23', completed: 1, credits: 4 }],
    });
    db.exec("INSERT INTO task_observations (task_id,terminal_at) VALUES ('older',1795737600000)");
    expect(reads.statistics(requester)).toMatchObject({ credits: { measured: 4 }, weekly: [{ credits: null }] });
    db.exec("UPDATE task_observations SET credits=NULL WHERE task_id='done'");
    expect(reads.statistics(requester)).toMatchObject({ credits: { measured: null }, weekly: [{ credits: null }] });
  } finally {
    db.close();
  }
});

it('falls back to the canonical repository URL when a legacy repository row has no name', () => {
  const { db, reads } = fixture();
  try {
    db.exec("UPDATE repositories SET name='' WHERE id='r'");
    const stats = reads.statistics(requester);
    expect(Value.Check(StatisticsResponse, stats)).toBe(true);
    expect(stats.repositories).toMatchObject([{ repoId: 'r', name: 'https://github.com/org/public' }]);
    expect(reads.activeSessions(requester).repositories).toEqual([
      { id: 'r', name: 'https://github.com/org/public', provider: 'github' },
    ]);
  } finally {
    db.close();
  }
});

it('projects exact SDK usage separately from legacy credit totals, only for the current requester and session', () => {
  const { db, grants, reads } = fixture();
  try {
    db.exec("INSERT INTO task_starts VALUES ('ask','hash',1,'account')");
    const meter = createTaskUsage(db, (connectionId) => grants.get(connectionId) ?? 'denied');
    expect(meter.target({ id: 'bob' }, 'ask')).toBeUndefined();
    expect(meter.target(requester, 'queued')).toBeUndefined();
    const captured = meter.target(requester, 'ask');
    if (!captured) throw new Error('Expected a verified usage target');
    expect(meter.record(captured, { totalPremiumRequestCost: 1.25, totalNanoAiu: 0, aiCreditsStatus: 'unavailable' }, 10)).toBe(
      true,
    );
    expect(meter.record(captured, { modelMetrics: {} }, 11)).toBe(false);
    expect(reads.task(requester, 'ask').sdkUsage).toEqual({
      observedAt: '1970-01-01T00:00:00.010Z',
      nanoAiu: null,
      premiumRequests: 1.25,
    });
    const total = { totalNanoAiu: 33, aiCreditsStatus: 'complete' };
    for (const mismatch of [
      { sessionId: 'other' },
      { requesterId: 'bob' },
      { connectionId: 'alice-h' },
      { scope: 'different-host' },
      { copilotAccountId: 'different-account' },
      { generation: 2 },
    ]) {
      expect(meter.record({ ...captured, ...mismatch }, total, 12)).toBe(false);
    }
    expect(meter.record(captured, null, 12)).toBe(false);
    expect(meter.record(captured, total, -1)).toBe(false);
    expect(meter.record(captured, { ...total, totalNanoAiu: 9007199254740992 }, 12)).toBe(false);
    expect(meter.record(captured, { ...total, aiCreditsStatus: 'partial' }, 12)).toBe(false);
    expect(meter.record(captured, { ...total, totalNanoAiu: 0 }, 12)).toBe(true);
    expect(meter.record(captured, total, 11)).toBe(false);
    const measured = reads.task(requester, 'ask');
    expect(Value.Check(TaskDetailResponse, measured)).toBe(true);
    expect(measured.sdkUsage).toEqual({
      observedAt: '1970-01-01T00:00:00.012Z',
      nanoAiu: 0,
      premiumRequests: null,
    });
    expect(reads.statistics(requester).credits.measured).toBe(4);
    grants.set('alice-r', 'unverified');
    expect(meter.record(captured, total, 13)).toBe(false);
    grants.set('alice-r', 'valid');
    db.exec("UPDATE repo_connections SET generation=2 WHERE id='alice-r'");
    expect(meter.record(captured, total, 13)).toBe(false);
    expect(reads.task(requester, 'ask').sdkUsage).toBeUndefined();
  } finally {
    db.close();
  }
});

it('pages active tasks and invalidates a cursor when its source changes', () => {
  const { db, reads } = fixture();
  try {
    const first = reads.tasks(requester, 'alice-r', { state: 'active', limit: '1' });
    expect(first.items.map((row) => row.taskId)).toEqual(['queued']);
    if (!first.nextCursor) throw new Error('Missing continuation');
    const query = { state: 'active', limit: '1', cursor: first.nextCursor } as const;
    expect(reads.tasks(requester, 'alice-r', query).items[0]?.taskId).toBe('unknown');
    expect(() => reads.tasks(requester, 'foreign', query)).toThrow('NOT_FOUND');
    db.exec("UPDATE tasks SET state='stopped' WHERE id='queued'");
    expect(() => reads.tasks(requester, 'alice-r', query)).toThrow('SNAPSHOT_CHANGED');
    expect(reads.statistics(requester).stopped).toBe(1);
    expect(reads.tasks(requester, 'alice-r', { state: 'active' }).nextCursor).toBeNull();
  } finally {
    db.close();
  }
});

it('counts draft pull requests and keeps an incomplete week null even when later tasks have measured credits', () => {
  const { db, reads } = fixture();
  try {
    db.exec(`
      UPDATE tasks SET draft_pr_key='17' WHERE id='ask';
      INSERT INTO task_observations (task_id,terminal_at) VALUES ('older',1795737600000);
      INSERT INTO tasks (id,connection_id,repo_id,requester_id,repo_identity_id,copilot_identity_id,work_item_key,
        start_request_id,runtime_kind,runtime_scope,sdk_session_id,state,created_at,updated_at)
        VALUES ('zz-later','alice-r','r','alice','a','a','8','zz-later','github_cloud','staging','s8','completed',6,20);
      INSERT INTO task_observations (task_id,terminal_at,credits) VALUES ('zz-later',1795737600000,7);
    `);
    expect(reads.statistics(requester)).toMatchObject({
      draftPrs: 1,
      completed: 2,
      credits: { measured: 11 },
      weekly: [{ weekStart: '2026-11-23', completed: 2, credits: null }],
    });
  } finally {
    db.close();
  }
});
