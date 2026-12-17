import SQLite from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { migrate } from '../../../../core/persistence/migrations.js';
import { createRunEffects } from '../../store/run-effects.js';
import { createRunStore } from '../../store/store.js';
import { createActivityEventBus, type ActivityStreamMessage } from '../../activity/bus.js';
import { createActivityIngest } from '../../activity/ingest.js';
import { createEffectsRunner } from '../../effects-runner.js';
import { createFakePorts, seedRun } from '../../fake-ports.js';
import type { PhaseContext, WorkModeStrategy } from '../../phase.js';
import type { AgentTask, Plan, SessionRecord, SessionRole } from '../../types.js';
import { progressOf, requestEffect, takeUpMs } from './copilot-sessions.js';
import { mention, reserve, retire } from './mentions.js';

const databases: SQLite.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

const plan: Plan = {
  summary: 'Stream rows, then page them.',
  pieces: [
    { id: 'p1', title: 'Stream rows', scope: 'Yield rows one at a time.', acceptanceChecks: ['Memory stays flat'], dependsOn: [] },
    { id: 'p2', title: 'Page results', scope: 'Return 100 rows a page.', acceptanceChecks: ['Pages hold 100 rows'], dependsOn: ['p1'] },
  ],
};
const unused = () => Promise.reject(new Error('GitHub-managed runs never use the work mode.'));
const workMode: WorkModeStrategy = { start: unused, observe: unused, followUp: unused, retry: unused };
const taskUrl = (id: string) => `https://github.com/org/repo/copilot/tasks/${id}`;

// A GitHub-managed run with the plan's pieces, still planning. Copilot's pull request will be #43.
function fixture() {
  const db = new SQLite(':memory:');
  databases.push(db);
  db.pragma('foreign_keys=ON');
  migrate(db);
  const clock = { now: 1_000_000 };
  const now = () => clock.now;
  const store = createRunStore(db, now);
  const ports = createFakePorts();
  ports.state.now = now;
  const run = seedRun(db, store, { workMode: 'github_managed' });
  store.createPieces(run.id, plan);
  const runner = createEffectsRunner({ effects: createRunEffects(db, now), store, now });
  const ctx = (): PhaseContext =>
    ({ run: store.run(run.id)!, ports, store, effects: runner, workMode, now, newId: () => 'unused', signal: undefined });
  const row = (id: string) => store.sessions(run.id).find((candidate) => candidate.id === id)!;
  const task = (id: string) => ports.state.tasks.find((candidate) => candidate.id === id)!;
  const pull = async () => (await ports.github.pull(43))!;
  const progress = async (id: string) => progressOf(ctx(), row(id), await pull());

  // Copilot opens its draft pull request with a task in progress, and the run records the pull request.
  function open(): string {
    const { taskId } = ports.copilot.openPull({ closes: 42, files: { 'docs/plans/issue-42/plan.md': '# Plan' } });
    const { number, url, headSha } = ports.state.pulls[0]!;
    store.setPull(run.id, { number, url, headSha });
    return taskId;
  }
  // The planner's request: Copilot is assigned to the parent issue.
  async function assign(): Promise<SessionRecord> {
    const planner = reserve(ctx(), { role: 'planner', pieceId: null, subject: 'assign:plan:1', model: 'gpt-5', headSha: null });
    await runner.perform(ctx(), { pieceId: null, kind: 'assign_copilot', subject: 'assign:plan:1' }, async () => {
      await ports.github.assignCopilot(42, { baseBranch: 'main', instructions: 'Plan issue #42.', model: 'gpt-5' });
      return 'copilot';
    });
    return planner;
  }
  // The planner's session runs in the task that opened the pull request, and is followed to its end. Returns the task.
  async function planned(): Promise<string> {
    const planner = await assign();
    clock.now += 60_000;
    const taskId = open();
    expect(await progress(planner.id)).toEqual({ kind: 'working' });
    clock.now += 120_000;
    ports.copilot.task(taskId, 'idle');
    expect(await progress(planner.id)).toEqual({ kind: 'ended' });
    retire(ctx(), row(planner.id));
    clock.now += 60_000;
    return taskId;
  }
  // Mentions Copilot on the pull request for a piece's work, and returns the request's row.
  async function request(role: SessionRole, subject: string, pieceId = 'p1'): Promise<SessionRecord> {
    await mention(ctx(), await pull(), { role, pieceId, subject, body: `@copilot Work on piece ${pieceId}.` });
    return store.activeSession(run.id, role, pieceId)!;
  }
  return { clock, ports, run, store, runner, ctx, row, task, pull, progress, open, assign, planned, request };
}

it('waits while no task has taken the request up', async () => {
  const { clock, ports, planned, request, progress, row } = fixture();
  const taskId = await planned();
  // A task last updated as the request is reserved hasn't taken it up: only activity after the reservation counts.
  ports.copilot.task(taskId, 'completed');
  const implementer = await request('implementer', 'mention:implement:p1:1');
  clock.now += 30_000;
  expect(await progress(implementer.id)).toEqual({ kind: 'waiting' });
  expect(row(implementer.id)).toEqual(implementer);
});

it('fails a request that no session takes up within 10 minutes', async () => {
  const { clock, ctx, ports, runner, planned, request, progress } = fixture();
  await planned();
  // The mention's response is lost, and reconciliation confirms it 5 minutes later: the limit counts from then.
  ports.fault('github.createComment', 'lose');
  const implementer = await request('implementer', 'mention:implement:p1:1');
  clock.now += 300_000;
  await expect(runner.settle(ctx())).resolves.toEqual([]);
  clock.now += takeUpMs - 1;
  expect(await progress(implementer.id)).toEqual({ kind: 'waiting' });
  clock.now += 1;
  expect(await progress(implementer.id)).toEqual({ kind: 'failed', note: "Copilot didn't start on the request within 10 minutes" });
});

it('follows the task that took the request up and records it on the row', async () => {
  const { clock, assign, open, progress, row, task } = fixture();
  const planner = await assign();
  clock.now += 60_000;
  const taskId = open();
  const startedAt = clock.now;
  task(taskId).usage = { aiCredits: 1.5, premiumRequests: null };
  clock.now += 30_000;
  expect(await progress(planner.id)).toEqual({ kind: 'working' });
  expect(row(planner.id)).toEqual({
    ...planner, sessionId: taskId, sessionUrl: taskUrl(taskId), providerState: 'in_progress', observedAt: clock.now,
    readMarker: startedAt, usageSource: 'tasks_api', usage: { aiCredits: 1.5, premiumRequests: null }, updatedAt: clock.now,
  });

  // A link that isn't the task's own in the run's repository isn't kept.
  task(taskId).url = `https://github.com/other/repo/copilot/tasks/${taskId}`;
  clock.now += 30_000;
  expect(await progress(planner.id)).toEqual({ kind: 'working' });
  expect(row(planner.id)).toMatchObject({ sessionId: taskId, sessionUrl: null });
});

it('keeps the latest of two reads of the same task', async () => {
  const { clock, ports, planned, request, progress, row } = fixture();
  const taskId = await planned();
  const implementer = await request('implementer', 'mention:implement:p1:1');
  clock.now += 30_000;
  // The session starts in the planner's task between the read of that task and the listing, which reads it again.
  const listed = ports.tasks.tasksSince;
  vi.spyOn(ports.tasks, 'tasksSince').mockImplementationOnce(async (creatorId, since) => {
    ports.copilot.task(taskId, 'in_progress');
    return listed(creatorId, since);
  });
  expect(await progress(implementer.id)).toEqual({ kind: 'working' });
  expect(row(implementer.id)).toMatchObject({ sessionId: taskId, providerState: 'in_progress', readMarker: clock.now });
});

it('ends a session seen working once its task is idle', async () => {
  const { clock, ports, planned, request, progress, row } = fixture();
  const taskId = await planned();
  const implementer = await request('implementer', 'mention:implement:p1:1');
  clock.now += 30_000;
  ports.copilot.task(taskId, 'in_progress');
  expect(await progress(implementer.id)).toEqual({ kind: 'working' });
  clock.now += 120_000;
  ports.copilot.task(taskId, 'idle');
  clock.now += 30_000;
  expect(await progress(implementer.id)).toEqual({ kind: 'ended' });
  const endedAt = clock.now;
  expect(row(implementer.id)).toMatchObject({ providerState: 'idle', observedAt: endedAt, turnEndedAt: endedAt });

  clock.now += 30_000;
  expect(await progress(implementer.id)).toEqual({ kind: 'ended' });
  expect(row(implementer.id)).toMatchObject({ observedAt: clock.now, turnEndedAt: endedAt });
});

it('ends a session that ran between two reads when the head moved', async () => {
  const { clock, ports, planned, request, progress, row } = fixture();
  const taskId = await planned();
  const implementer = await request('implementer', 'mention:implement:p1:1');
  clock.now += 30_000;
  expect(await progress(implementer.id)).toEqual({ kind: 'waiting' });
  // Between two reads, GitHub reports the planner's ended session as completed, and a session starts in a new task, commits
  // and ends.
  clock.now += 10_000;
  ports.copilot.task(taskId, 'completed');
  const followUp = ports.copilot.newTask(43, 'in_progress');
  clock.now += 10_000;
  ports.copilot.commit(43, { 'src/rows.ts': 'export const rows = [];' });
  ports.copilot.task(followUp, 'idle');
  clock.now += 10_000;
  expect(await progress(implementer.id)).toEqual({ kind: 'ended' });
  expect(row(implementer.id)).toMatchObject({ sessionId: followUp, providerState: 'idle', readMarker: null, turnEndedAt: clock.now });
});

it('discounts a finished state from before the request until 10 minutes pass', async () => {
  const { clock, ports, planned, request, progress, row } = fixture();
  const taskId = await planned();
  const implementer = await request('implementer', 'mention:implement:p1:1');
  // GitHub reports the planner's ended session as completed after the mention, before any session takes the mention up.
  clock.now += 10_000;
  ports.copilot.task(taskId, 'completed');
  clock.now += 20_000;
  expect(await progress(implementer.id)).toEqual({ kind: 'working' });
  expect(row(implementer.id)).toMatchObject({ sessionId: taskId, providerState: 'completed', readMarker: null, turnEndedAt: null });
  clock.now = implementer.createdAt + takeUpMs - 1;
  expect(await progress(implementer.id)).toEqual({ kind: 'working' });
  clock.now += 1;
  expect(await progress(implementer.id)).toEqual({ kind: 'ended' });
  expect(row(implementer.id)).toMatchObject({ turnEndedAt: clock.now });
});

it('follows a follow-up session in the task GitHub used before', async () => {
  const { clock, ports, run, store, planned, request, progress, row, task } = fixture();
  const taskId = await planned();
  // Twenty minutes on, the next request's session runs in the planner's task, which the listing of tasks created since the
  // request no longer reaches.
  clock.now += 20 * 60_000;
  const implementer = await request('implementer', 'mention:implement:p1:1');
  clock.now += 30_000;
  ports.copilot.task(taskId, 'in_progress');
  task(taskId).usage = { aiCredits: 2.5, premiumRequests: null };
  const listing = vi.spyOn(ports.tasks, 'tasksSince');
  expect(await progress(implementer.id)).toEqual({ kind: 'working' });
  await expect(listing.mock.results[0]!.value).resolves.toEqual([]);
  expect(row(implementer.id)).toMatchObject({
    sessionId: taskId, providerState: 'in_progress', usageSource: 'tasks_api', usage: { aiCredits: 2.5, premiumRequests: null },
  });
  expect(store.sessions(run.id).map(({ role, sessionId }) => ({ role, sessionId }))).toEqual([
    { role: 'planner', sessionId: taskId }, { role: 'implementer', sessionId: taskId },
  ]);

  clock.now += 120_000;
  ports.copilot.task(taskId, 'idle');
  expect(await progress(implementer.id)).toEqual({ kind: 'ended' });
});

it('attributes a confirmed reused task only its incremental usage', async () => {
  const { clock, ports, run, store, assign, open, request, progress, row, task, ctx } = fixture();
  const planner = await assign();
  clock.now += 60_000;
  const taskId = open();
  task(taskId).usage = { aiCredits: 1, premiumRequests: 1 };
  await progress(planner.id);
  clock.now += 120_000;
  ports.copilot.task(taskId, 'idle');
  await progress(planner.id);
  retire(ctx(), row(planner.id));
  clock.now += 60_000;
  const implementer = await request('implementer', 'mention:implement:p1:1');
  clock.now += 30_000;
  ports.copilot.task(taskId, 'in_progress');
  task(taskId).usage = { aiCredits: 2, premiumRequests: 3 };
  await progress(implementer.id);
  expect(store.costCheckpoints(run.id)).toMatchObject([
    { runSessionId: planner.id, usage: { aiCredits: 1, premiumRequests: 1 } },
    { runSessionId: implementer.id, usage: { aiCredits: 1, premiumRequests: 2 } },
  ]);
});

it('follows a follow-up session that GitHub reports as a new task', async () => {
  const { clock, ports, run, store, assign, open, request, progress, row, task, ctx } = fixture();
  const planner = await assign();
  clock.now += 60_000;
  const taskId = open();
  task(taskId).usage = { aiCredits: 1, premiumRequests: 1 };
  await progress(planner.id);
  clock.now += 120_000;
  ports.copilot.task(taskId, 'idle');
  await progress(planner.id);
  retire(ctx(), row(planner.id));
  clock.now += 60_000;
  const implementer = await request('implementer', 'mention:implement:p1:1');
  // GitHub reports the planner's ended session as completed after the mention. The row follows that task until a session runs.
  clock.now += 10_000;
  ports.copilot.task(taskId, 'completed');
  task(taskId).usage = { aiCredits: 2, premiumRequests: 2 };
  clock.now += 20_000;
  expect(await progress(implementer.id)).toEqual({ kind: 'working' });
  expect(row(implementer.id)).toMatchObject({ sessionId: taskId, providerState: 'completed', usage: null, usageSource: null });
  expect(store.costCheckpoints(run.id)).toMatchObject([
    { runSessionId: planner.id, usage: { aiCredits: 1, premiumRequests: 1 } },
  ]);
  // The mention's session then runs in a new task.
  clock.now += 30_000;
  const followUp = ports.copilot.newTask(43, 'queued');
  task(followUp).usage = { aiCredits: 3, premiumRequests: null };
  expect(await progress(implementer.id)).toEqual({ kind: 'working' });
  expect(row(implementer.id)).toMatchObject({ sessionId: followUp, sessionUrl: taskUrl(followUp), providerState: 'queued' });

  clock.now += 60_000;
  ports.copilot.task(followUp, 'in_progress');
  expect(await progress(implementer.id)).toEqual({ kind: 'working' });
  clock.now += 60_000;
  ports.copilot.task(followUp, 'completed');
  expect(await progress(implementer.id)).toEqual({ kind: 'ended' });
  expect(store.sessions(run.id).map(({ role, sessionId }) => ({ role, sessionId }))).toEqual([
    { role: 'planner', sessionId: taskId }, { role: 'implementer', sessionId: followUp },
  ]);
  expect(store.costCheckpoints(run.id)).toMatchObject([
    { runSessionId: planner.id, sourceId: taskId, usage: { aiCredits: 1, premiumRequests: 1 } },
    { runSessionId: implementer.id, sourceId: followUp, usage: { aiCredits: 3, premiumRequests: null } },
  ]);
});

it("finds a new task that GitHub's clock dates before the request", async () => {
  const { clock, ports, planned, request, progress, row, task } = fixture();
  await planned();
  const implementer = await request('implementer', 'mention:implement:p1:1');
  clock.now += 30_000;
  // GitHub's clock runs two minutes behind ours.
  const followUp = ports.copilot.newTask(43, 'in_progress');
  Object.assign(task(followUp), { createdAt: clock.now - 120_000, updatedAt: clock.now - 120_000 });
  expect(await progress(implementer.id)).toEqual({ kind: 'working' });
  expect(row(implementer.id)).toMatchObject({ sessionId: followUp, providerState: 'in_progress' });
});

it('stays with a running session when GitHub updates an older task on the pull request', async () => {
  for (const late of ['completed', 'cancelled'] as const) {
    const { clock, ports, planned, request, progress, row } = fixture();
    const taskId = await planned();
    const implementer = await request('implementer', 'mention:implement:p1:1');
    clock.now += 10_000;
    const followUp = ports.copilot.newTask(43, 'in_progress');
    clock.now += 20_000;
    expect(await progress(implementer.id)).toEqual({ kind: 'working' });
    // While the mention's session runs, GitHub reports a late state of the planner's ended session.
    clock.now += 10_000;
    ports.copilot.task(taskId, late);
    clock.now += 20_000;
    expect(await progress(implementer.id)).toEqual({ kind: 'working' });
    expect(row(implementer.id)).toMatchObject({ sessionId: followUp, providerState: 'in_progress', turnEndedAt: null });
  }
});

it("ends a session in the request's own task when GitHub then updates an older task", async () => {
  const { clock, ports, planned, request, progress, row } = fixture();
  const taskId = await planned();
  const implementer = await request('implementer', 'mention:implement:p1:1');
  clock.now += 10_000;
  const followUp = ports.copilot.newTask(43, 'in_progress');
  clock.now += 20_000;
  expect(await progress(implementer.id)).toEqual({ kind: 'working' });
  // The session ends, and before the next read GitHub reports the planner's older task as cancelled.
  clock.now += 60_000;
  ports.copilot.task(followUp, 'idle');
  clock.now += 10_000;
  ports.copilot.task(taskId, 'cancelled');
  clock.now += 20_000;
  expect(await progress(implementer.id)).toEqual({ kind: 'ended' });
  expect(row(implementer.id)).toMatchObject({ sessionId: followUp, providerState: 'idle', turnEndedAt: clock.now });
});

it('reports a session that waits or fails at once in a new task, after the row followed an older one', async () => {
  const error = "The session couldn't start: its setup steps failed.";
  for (const state of ['waiting_for_user', 'failed'] as const) {
    const { clock, ports, planned, request, progress, row, task } = fixture();
    const taskId = await planned();
    const implementer = await request('implementer', 'mention:implement:p1:1');
    // GitHub reports the planner's ended session as completed after the mention, so the row first follows that task.
    clock.now += 10_000;
    ports.copilot.task(taskId, 'completed');
    clock.now += 20_000;
    expect(await progress(implementer.id)).toEqual({ kind: 'working' });
    expect(row(implementer.id)).toMatchObject({ sessionId: taskId, readMarker: null });
    // The mention's session then starts in a new task, and waits for the requester or fails before any read sees it working.
    clock.now += 10_000;
    const followUp = ports.copilot.newTask(43, state);
    task(followUp).error = state === 'failed' ? error : null;
    clock.now += 20_000;
    expect(await progress(implementer.id)).toEqual(
      state === 'failed' ? { kind: 'failed', note: error } : { kind: 'agent_waiting', url: taskUrl(followUp) });
    expect(row(implementer.id)).toMatchObject({ sessionId: followUp, providerState: state });
  }
});

it('keeps a request working while another session runs on the pull request', async () => {
  const { clock, ports, planned, request, progress, row } = fixture();
  await planned();
  const implementer = await request('implementer', 'mention:implement:p1:1');
  clock.now += 10_000;
  const followUp = ports.copilot.newTask(43, 'in_progress');
  clock.now += 20_000;
  expect(await progress(implementer.id)).toEqual({ kind: 'working' });
  // The developer mentions Copilot on the pull request too. Of the two running tasks, the row follows the one updated last.
  clock.now += 10_000;
  const other = ports.copilot.newTask(43, 'in_progress');
  clock.now += 20_000;
  expect(await progress(implementer.id)).toEqual({ kind: 'working' });
  expect(row(implementer.id)).toMatchObject({ sessionId: other });
  // The developer's session ends while the request's session still runs.
  clock.now += 10_000;
  ports.copilot.task(other, 'idle');
  clock.now += 20_000;
  expect(await progress(implementer.id)).toEqual({ kind: 'working' });
  expect(row(implementer.id)).toMatchObject({ sessionId: followUp });
  clock.now += 60_000;
  ports.copilot.task(followUp, 'idle');
  expect(await progress(implementer.id)).toEqual({ kind: 'ended' });
});

it('ignores tasks of other requesters and other pull requests', async () => {
  const { clock, ports, planned, request, progress, row } = fixture();
  await planned();
  const implementer = await request('implementer', 'mention:implement:p1:1');
  clock.now += 30_000;
  // Copilot works for the requester on another pull request and on a task without one, and for someone else on this one.
  ports.copilot.openPull({ closes: 7, files: { 'src/other.ts': 'export {};' } });
  const stranger: AgentTask = {
    id: 'stranger-task', state: 'in_progress', createdAt: clock.now, updatedAt: clock.now, creatorId: '99', pullNumbers: [43],
    url: taskUrl('stranger-task'), usage: null, error: null,
  };
  ports.state.tasks.push({ ...stranger, id: 'unlinked-task', creatorId: '14', pullNumbers: [] });
  // The listing isn't trusted to hold only the requester's tasks.
  const listed = ports.tasks.tasksSince;
  vi.spyOn(ports.tasks, 'tasksSince').mockImplementation(async (creatorId, since) => [...await listed(creatorId, since), stranger]);
  expect(await progress(implementer.id)).toEqual({ kind: 'waiting' });
  expect(row(implementer.id)).toEqual(implementer);
});

it('reports a task waiting for the requester, and a failed task with its error', async () => {
  const { clock, ports, planned, request, progress, row, task } = fixture();
  await planned();
  const implementer = await request('implementer', 'mention:implement:p1:1');
  clock.now += 30_000;
  const followUp = ports.copilot.newTask(43, 'waiting_for_user');
  expect(await progress(implementer.id)).toEqual({ kind: 'agent_waiting', url: taskUrl(followUp) });
  expect(row(implementer.id)).toMatchObject({ sessionId: followUp, sessionUrl: taskUrl(followUp), providerState: 'waiting_for_user' });

  clock.now += 60_000;
  task(followUp).error = "The session couldn't push to the branch.";
  ports.copilot.task(followUp, 'failed');
  expect(await progress(implementer.id)).toEqual({ kind: 'failed', note: "The session couldn't push to the branch." });
  expect(row(implementer.id)).toMatchObject({ providerState: 'failed' });

  // A session that ends without an error is named by its state.
  clock.now += 60_000;
  const reviewer = await request('reviewer', 'mention:review:p1:1');
  clock.now += 30_000;
  ports.copilot.newTask(43, 'timed_out');
  expect(await progress(reviewer.id)).toEqual({ kind: 'failed', note: "Copilot's session ended as timed_out" });
});

it('hydrates summary-only tasks from tasks.task(id) to capture usage and resolved model, and degrades cleanly on 404', async () => {
  const { clock, ports, planned, request, progress, row, task } = fixture();
  await planned();
  const implementer = await request('implementer', 'mention:implement:p1:1');
  clock.now += 30_000;
  const followUp = ports.copilot.newTask(43, 'completed');
  // Simulate head movement so completed ends immediately on first poll.
  ports.state.pulls[0]!.headSha = 'new-head-sha';
  task(followUp).usage = { aiCredits: 18.1427, premiumRequests: null };
  task(followUp).model = 'claude-sonnet-5.5';
  task(followUp).hasSessionDetail = true;

  const origList = ports.tasks.tasksSince;
  vi.spyOn(ports.tasks, 'tasksSince').mockImplementation(async (creatorId, since) =>
    (await origList(creatorId, since)).map((item) =>
      item.id === followUp ? { ...item, usage: null, model: null, error: null, hasSessionDetail: false } : item,
    ));
  const detailSpy = vi.spyOn(ports.tasks, 'task');

  expect(await progress(implementer.id)).toEqual({ kind: 'ended' });
  expect(detailSpy).toHaveBeenCalledWith(followUp);
  expect(row(implementer.id)).toMatchObject({
    sessionId: followUp,
    model: 'claude-sonnet-5.5',
    usageSource: 'tasks_api',
    usage: { aiCredits: 18.1427, premiumRequests: null },
  });

  // If detail hydration returns null (404), fall back to the list record without failing the tick.
  clock.now += 60_000;
  const reviewer = await request('reviewer', 'mention:review:p1:1');
  clock.now += 30_000;
  const gone = ports.copilot.newTask(43, 'in_progress');
  vi.spyOn(ports.tasks, 'tasksSince').mockResolvedValueOnce([{
    ...task(gone), usage: null, model: null, hasSessionDetail: false,
  }]);
  detailSpy.mockResolvedValueOnce(null);
  expect(await progress(reviewer.id)).toEqual({ kind: 'working' });

  // When a follow-up row first observes an earlier task's model and then moves to a new task,
  // configured role model ('auto') allows updating to the new task's resolved model.
  clock.now += 60_000;
  const secondTask = ports.copilot.newTask(43, 'in_progress');
  task(secondTask).model = 'gpt-5.4';
  task(secondTask).usage = { aiCredits: 4.2, premiumRequests: null };
  task(secondTask).hasSessionDetail = true;
  expect(await progress(reviewer.id)).toEqual({ kind: 'working' });
  expect(row(reviewer.id)).toMatchObject({ model: 'gpt-5.4', usage: { aiCredits: 4.2, premiumRequests: null } });
  clock.now += 30_000;
  const thirdTask = ports.copilot.newTask(43, 'in_progress');
  task(thirdTask).model = 'claude-opus-4.5';
  task(thirdTask).usage = null;
  task(thirdTask).hasSessionDetail = true;
  expect(await progress(reviewer.id)).toEqual({ kind: 'working' });
  expect(row(reviewer.id)).toMatchObject({ model: 'claude-opus-4.5', usageSource: null, usage: null });
});

it('keeps visual-evidence resolver sessions on auto model instead of merger.model on task switch', async () => {
  const { clock, ctx, ports, planned, progress, row, task } = fixture();
  await planned();
  const pull = ports.state.pulls[0]!;
  const posted = await mention(ctx(), pull, {
    role: 'resolver', pieceId: null, subject: 'mention:visual-evidence:43:1', body: '@copilot Add screenshots.',
  });
  expect(posted.status).toBe('sent');
  const visual = (posted as Extract<typeof posted, { status: 'sent' }>).row;
  expect(row(visual.id)).toMatchObject({ model: 'auto' });
  clock.now += 10_000;
  const firstTask = ports.copilot.newTask(43, 'in_progress');
  task(firstTask).model = null;
  expect(await progress(visual.id)).toEqual({ kind: 'working' });
  clock.now += 10_000;
  const nextTask = ports.copilot.newTask(43, 'in_progress');
  task(nextTask).model = null;
  expect(await progress(visual.id)).toEqual({ kind: 'working' });
  expect(row(visual.id)).toMatchObject({ sessionId: nextTask, model: 'auto' });
  expect(row(visual.id)?.modelSource).toBeUndefined();
});

it("reads only the run's three most recently observed tasks again", async () => {
  const { clock, ports, ctx, store, open, row, request, progress } = fixture();
  // The planner's task opened the pull request and was found, but never observed.
  const planner = reserve(ctx(), { role: 'planner', pieceId: null, subject: 'assign:plan:1', model: 'gpt-5', headSha: null });
  const planned = open();
  ports.copilot.task(planned, 'idle');
  store.updateSession(planner.id, { sessionId: planned });
  retire(ctx(), row(planner.id));
  // Four requests on piece p1 were observed in turn. GitHub ran the first fix in the planner's task.
  const earlier: [SessionRole, string, string | null][] = [
    ['implementer', 'mention:implement:p1:1', null], ['reviewer', 'mention:review:p1:1', null],
    ['implementer', 'mention:fix:p1:1', planned], ['reviewer', 'mention:review:p1:2', null],
  ];
  for (const [role, subject, reused] of earlier) {
    clock.now += 60_000;
    const earlierRow = await request(role, subject);
    clock.now += 60_000;
    store.updateSession(earlierRow.id, { sessionId: reused ?? ports.copilot.newTask(43, 'completed'), observedAt: clock.now });
    retire(ctx(), row(earlierRow.id));
  }
  clock.now += 60_000;
  const implementer = await request('implementer', 'mention:implement:p2:1', 'p2');
  // GitHub no longer returns one of the tasks that are read again.
  ports.state.tasks.splice(ports.state.tasks.findIndex(({ id }) => id === 'copilot-task-3'), 1);
  const reads = vi.spyOn(ports.tasks, 'task');
  clock.now += 30_000;
  expect(await progress(implementer.id)).toEqual({ kind: 'waiting' });
  expect(reads.mock.calls).toEqual([['copilot-task-4'], ['copilot-task-1'], ['copilot-task-3']]);
});

it('names the effect that makes a request: an assignment for an assign: subject, else a comment', () => {
  expect(requestEffect('assign:plan:2')).toEqual({ kind: 'assign_copilot', subject: 'assign:plan:2' });
  expect(requestEffect('mention:revise:2')).toEqual({ kind: 'post_comment', subject: 'mention:revise:2' });
});

it('falls back to reservation time when the request effect was never confirmed', async () => {
  const { clock, ctx, planned, pull, progress } = fixture();
  await planned();
  const implementer = reserve(ctx(), {
    role: 'implementer', pieceId: 'p1', subject: 'mention:implement:p1:1', model: 'auto', headSha: (await pull()).headSha,
  });
  clock.now = implementer.createdAt + takeUpMs - 1;
  expect(await progress(implementer.id)).toEqual({ kind: 'waiting' });
  clock.now += 1;
  expect(await progress(implementer.id)).toEqual({
    kind: 'failed', note: "Copilot didn't start on the request within 10 minutes",
  });
});

it('keeps the listed task summary when fetching session detail returns null', async () => {
  const { clock, ports, run, planned, request, progress, row } = fixture();
  await planned();
  const implementer = await request('implementer', 'mention:implement:p1:1');
  clock.now += 30_000;
  const summary: AgentTask = {
    id: 'copilot-task-summary', state: 'in_progress', createdAt: clock.now, updatedAt: clock.now,
    creatorId: run.requesterGithubId, pullNumbers: [43], url: taskUrl('copilot-task-summary'),
    usage: null, error: null, hasSessionDetail: false,
  };
  vi.spyOn(ports.tasks, 'tasksSince').mockResolvedValueOnce([summary]);
  vi.spyOn(ports.tasks, 'task').mockResolvedValue(null);
  expect(await progress(implementer.id)).toEqual({ kind: 'working' });
  expect(row(implementer.id)).toMatchObject({
    sessionId: 'copilot-task-summary', providerState: 'in_progress', readMarker: clock.now,
  });
});

it('resets a resolver row to the configured merger model when switching to a task with no model', async () => {
  const { clock, ctx, ports, run, store, planned, pull, progress, row } = fixture();
  const oldTaskId = await planned();
  const resolver = reserve(ctx(), {
    role: 'resolver', pieceId: null, subject: 'mention:resolve-conflicts:43:1', model: run.merger.model,
    headSha: (await pull()).headSha,
  });

  store.updateSession(resolver.id, { sessionId: oldTaskId, model: 'claude-sonnet-4', modelSource: 'provider' });
  clock.now += 30_000;
  const nextTaskId = ports.copilot.newTask(43, 'in_progress');
  ports.state.tasks.find(({ id }) => id === nextTaskId)!.model = null;
  expect(await progress(resolver.id)).toEqual({ kind: 'working' });
  expect(row(resolver.id)).toMatchObject({
    sessionId: nextTaskId, model: run.merger.model, modelSource: 'configured',
  });
});

it('clears reviewer model provenance when a new task has no provider model', async () => {
  const { clock, ctx, ports, store, planned, pull, progress, row } = fixture();
  const oldTaskId = await planned();
  const reviewer = reserve(ctx(), {
    role: 'reviewer', pieceId: 'p1', subject: 'mention:review:p1:1', model: 'auto',
    headSha: (await pull()).headSha,
  });
  store.updateSession(reviewer.id, { sessionId: oldTaskId, model: 'old-model', modelSource: 'provider' });
  clock.now += 30_000;
  const nextTaskId = ports.copilot.newTask(43, 'in_progress');
  ports.state.tasks.find(({ id }) => id === nextTaskId)!.model = null;
  expect(await progress(reviewer.id)).toEqual({ kind: 'working' });
  expect(row(reviewer.id)).toMatchObject({ sessionId: nextTaskId, model: 'old-model', modelSource: 'configured' });
});

it('emits deduplicated github.* activity events on progressOf and inserts zero duplicates on identical polls', async () => {
  const { clock, ctx, ports, run, store, planned, request, pull, row, task } = fixture();
  const bus = createActivityEventBus();
  const activityIngest = createActivityIngest({ store, bus, now: () => clock.now });
  const published: ActivityStreamMessage[] = [];
  const unsub = bus.subscribe(run.id, (msg) => published.push(msg));
  const ctxWithIngest = (): PhaseContext => ({ ...ctx(), activityIngest });
  const progressWithIngest = async (id: string) => progressOf(ctxWithIngest(), row(id), await pull());

  await planned();
  const implementer = await request('implementer', 'mention:implement:p1:1');
  clock.now += 10_000;
  const followUp = ports.copilot.newTask(43, 'in_progress');
  task(followUp).model = 'claude-sonnet-5';
  task(followUp).usage = { aiCredits: 2.5, premiumRequests: 1 };
  task(followUp).hasSessionDetail = true;
  clock.now += 10_000;

  // Poll 1: observes in_progress, resolvedModel, usage, and linked PR #43
  expect(await progressWithIngest(implementer.id)).toEqual({ kind: 'working' });
  const afterFirst = store.activityEvents(run.id, { minLevel: 'trace', limit: 100 });
  expect(afterFirst.map((e) => e.sdkType)).toEqual(expect.arrayContaining([
    'github.task_state',
    'github.model_resolved',
    'github.usage_observed',
    'github.artifact_linked',
  ]));
  expect(afterFirst.find((e) => e.sdkType === 'github.task_state')).toMatchObject({
    runtimeSource: 'github_managed',
    level: 3,
    category: 'lifecycle',
    status: 'running',
    pieceId: 'p1',
    sessionRowId: implementer.id,
  });
  expect(afterFirst.find((e) => e.sdkType === 'github.model_resolved')?.payload).toMatchObject({ model: 'claude-sonnet-5' });
  expect(afterFirst.find((e) => e.sdkType === 'github.usage_observed')).toMatchObject({
    level: 4,
    category: 'usage',
    payload: expect.objectContaining({ aiCredits: 2.5, premiumRequests: 1 }),
  });
  expect(afterFirst.find((e) => e.sdkType === 'github.artifact_linked')?.payload).toMatchObject({ pullNumber: 43 });

  // Poll 2: identical poll inserts zero duplicates and publishes zero new bus messages
  const countAfterFirst = afterFirst.length;
  const publishedAfterFirst = published.length;
  clock.now += 30_000;
  expect(await progressWithIngest(implementer.id)).toEqual({ kind: 'working' });
  expect(store.activityEvents(run.id, { minLevel: 'trace', limit: 100 })).toHaveLength(countAfterFirst);
  expect(published).toHaveLength(publishedAfterFirst);

  // State round-trip in_progress -> waiting_for_user -> in_progress even with unchanged updatedAt (fallback to createdAt)
  const fixedUpdatedAt = task(followUp).updatedAt;
  task(followUp).state = 'waiting_for_user';
  task(followUp).updatedAt = fixedUpdatedAt;
  expect(await progressWithIngest(implementer.id)).toEqual({ kind: 'agent_waiting', url: expect.any(String) });

  task(followUp).state = 'in_progress';
  task(followUp).updatedAt = fixedUpdatedAt;
  expect(await progressWithIngest(implementer.id)).toEqual({ kind: 'working' });

  const stateSeq = store
    .activityEvents(run.id, { minLevel: 'trace', limit: 100 })
    .filter((e) => e.sdkType === 'github.task_state' && e.sessionRowId === implementer.id)
    .map((e) => e.payload['state']);
  expect(stateSeq).toEqual(['in_progress', 'waiting_for_user', 'in_progress']);

  // Poll 3: usage delta + waiting_for_user (warn)
  clock.now += 30_000;
  task(followUp).usage = { aiCredits: 4.0, premiumRequests: 2 };
  ports.copilot.task(followUp, 'waiting_for_user');
  expect(await progressWithIngest(implementer.id)).toEqual({ kind: 'agent_waiting', url: taskUrl(followUp) });
  const afterWaiting = store.activityEvents(run.id, { minLevel: 'trace', limit: 100 });
  expect(afterWaiting.filter((e) => e.sdkType === 'github.usage_observed')).toHaveLength(2);
  expect(afterWaiting.some((e) => e.sdkType === 'github.task_state' && e.level === 2 && e.payload['state'] === 'waiting_for_user')).toBe(true);

  // Poll 4: task failed with error -> github.task_state (error) + github.task_error (error)
  clock.now += 30_000;
  task(followUp).error = 'Push rejected by branch protection';
  ports.copilot.task(followUp, 'failed');
  expect(await progressWithIngest(implementer.id)).toEqual({ kind: 'failed', note: 'Push rejected by branch protection' });
  const afterFailed = store.activityEvents(run.id, { minLevel: 'trace', limit: 100 });
  expect(afterFailed.some((e) => e.sdkType === 'github.task_state' && e.level === 1 && e.category === 'error')).toBe(true);
  expect(afterFailed.some((e) => e.sdkType === 'github.task_error' && e.level === 1 && e.category === 'error')).toBe(true);
  unsub();
});