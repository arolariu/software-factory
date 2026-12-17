import SQLite from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { migrate } from '../../../../core/persistence/migrations.js';
import { createRunEffects } from '../../store/run-effects.js';
import { createRunStore } from '../../store/store.js';
import { createEffectsRunner, reconcileDelayMs } from '../../effects-runner.js';
import { createFakePorts, seedRun } from '../../fake-ports.js';
import { marker } from '../../instructions/shared-instructions.js';
import type { PhaseContext, WorkModeStrategy } from '../../phase.js';
import type { Plan } from '../../types.js';
import { autoModel, mention, reserve, type Posted } from './mentions.js';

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
const implement = (attempt: number) =>
  ({ role: 'implementer', pieceId: 'p1', subject: `mention:implement:p1:${attempt}`, body: '@copilot Implement piece p1.' }) as const;
const rowOf = (posted: Posted) => (posted as Exclude<Posted, { status: 'pending' }>).row;
// What the run's activity says while a request waits for a session on the pull request, by the session's state.
const waitNotes = {
  in_progress: 'Waiting for the Copilot session on the pull request to finish before asking again.',
  waiting_for_user: 'A Copilot session on the pull request is waiting for you on GitHub. Factory asks again once it ends.',
} as const;

// A GitHub-managed run with the plan's pieces, whose planner's session opened Copilot's draft pull request #43 and has ended.
async function fixture() {
  const db = new SQLite(':memory:');
  databases.push(db);
  db.pragma('foreign_keys=ON');
  migrate(db);
  const clock = { now: 1_000_000 };
  const now = () => clock.now;
  const store = createRunStore(db, now);
  const effects = createRunEffects(db, now);
  const ports = createFakePorts();
  ports.state.now = now;
  const run = seedRun(db, store, { workMode: 'github_managed' });
  store.createPieces(run.id, plan);
  const runner = createEffectsRunner({ effects, store, now });
  const ctx = (): PhaseContext =>
    ({ run: store.run(run.id)!, ports, store, effects: runner, workMode, now, newId: () => 'unused', signal: undefined });
  const { taskId } = ports.copilot.openPull({ closes: 42, files: { 'docs/plans/issue-42/plan.md': '# Plan' } });
  ports.copilot.task(taskId, 'idle');
  const { number, url, headSha } = ports.state.pulls[0]!;
  store.setPull(run.id, { number, url, headSha });
  const pull = (await ports.github.pull(number))!;
  ports.calls.splice(0);
  return { clock, effects, ports, run, runner, store, ctx, pull };
}

it("posts a mention with the run's marker on the pull request from a reserved row", async () => {
  const { ctx, effects, ports, run, store, pull } = await fixture();
  const request = implement(1);
  const posted = await mention(ctx(), pull, request);
  const row = store.activeSession(run.id, 'implementer', 'p1');
  expect(row).toMatchObject({
    role: 'implementer', pieceId: 'p1', workMode: 'github_managed', model: 'auto', reasoningEffort: null, sessionId: null,
    headSha: pull.headSha, pendingTurnId: request.subject, active: true,
  });
  expect(posted).toEqual({ status: 'sent', row });
  expect(ports.state.comments).toEqual([
    { id: '9001', issueNumber: 43, authorLogin: 'alice', body: `@copilot Implement piece p1.\n\n${marker(run.id, request.subject)}` },
  ]);
  expect(effects.find(run.id, 'post_comment', request.subject)).toMatchObject({ pieceId: 'p1', state: 'confirmed', providerRef: '9001' });
  // Before it posts, the mention looks for a session running on the pull request.
  expect(ports.calls).toEqual(['tasks.tasksSince', 'github.createComment']);
});

it('waits to post while a Copilot session runs on the pull request', async () => {
  for (const state of ['in_progress', 'waiting_for_user'] as const) {
    const { clock, ctx, ports, run, store, pull } = await fixture();
    const request = implement(1);
    const notes = () => store.activity(run.id, 50).filter(({ kind }) => kind === 'note');
    // The request is reserved, but GitHub rate-limits its post. Before the post is retried, a session starts on the pull
    // request, or one waits there for the requester.
    ports.fault('github.createComment', 'rate_limit');
    expect(await mention(ctx(), pull, request)).toEqual({ status: 'pending' });
    const reserved = store.activeSession(run.id, 'implementer', 'p1')!;
    clock.now += 5_000;
    const session = ports.copilot.newTask(43, state);
    expect(await mention(ctx(), pull, request)).toEqual({ status: 'pending' });
    expect(ports.state.comments).toEqual([]);
    expect(store.activeSession(run.id, 'implementer', 'p1')).toBeUndefined();
    expect(store.sessions(run.id)).toEqual([expect.objectContaining({ id: reserved.id, active: false, pendingTurnId: null })]);
    // The piece's activity says why, once: a second look while the session still runs adds nothing, even after the run's own
    // activity moved on.
    expect(notes()).toEqual([{
      id: expect.any(Number), runId: run.id, pieceId: 'p1', kind: 'note', label: waitNotes[state], occurredAt: clock.now,
    }]);
    store.transition(run.id, ['planning'], 'working');
    clock.now += 30_000;
    expect(await mention(ctx(), pull, request)).toEqual({ status: 'pending' });
    expect(notes()).toHaveLength(1);

    // Once that session ends, the mention is posted from a new row.
    clock.now += 60_000;
    ports.copilot.task(session, 'idle');
    const posted = await mention(ctx(), pull, request);
    expect(posted).toEqual({
      status: 'sent', row: expect.objectContaining({ pendingTurnId: request.subject, active: true, createdAt: clock.now }),
    });
    expect(rowOf(posted).id).not.toBe(reserved.id);
    expect(ports.state.comments).toEqual([expect.objectContaining({ body: expect.stringContaining(marker(run.id, request.subject)) })]);
    expect(notes()).toHaveLength(1);
  }
});

it('says a request waits for the requester when any running session waits for them', async () => {
  const { clock, ctx, ports, run, store, pull } = await fixture();
  // A session waits for the requester, and a newer one works.
  ports.copilot.newTask(43, 'waiting_for_user');
  clock.now += 1_000;
  ports.copilot.newTask(43, 'in_progress');
  expect(await mention(ctx(), pull, implement(1))).toEqual({ status: 'pending' });
  expect(store.activity(run.id, 1)).toEqual([expect.objectContaining({ kind: 'note', label: waitNotes.waiting_for_user })]);
});

it("leaves another request's row as it is while a mention waits", async () => {
  const { ctx, ports, run, store, pull } = await fixture();
  // The first request's session runs when a second request for the piece comes.
  const first = rowOf(await mention(ctx(), pull, implement(1)));
  ports.copilot.newTask(43, 'in_progress');
  expect(await mention(ctx(), pull, implement(2))).toEqual({ status: 'pending' });
  expect(store.sessions(run.id)).toEqual([first]);
});

it('keeps a mention that may have been posted when a session starts', async () => {
  const { clock, ctx, ports, run, runner, store, pull } = await fixture();
  const request = implement(1);
  // GitHub posts the mention, but the response is lost, and Copilot takes the mention up before reconciliation confirms it.
  ports.fault('github.createComment', 'lose');
  expect(await mention(ctx(), pull, request)).toEqual({ status: 'pending' });
  const row = store.activeSession(run.id, 'implementer', 'p1')!;
  clock.now += 5_000;
  ports.copilot.newTask(43, 'in_progress');
  expect(await mention(ctx(), pull, request)).toEqual({ status: 'pending' });
  clock.now += reconcileDelayMs;
  await expect(runner.settle(ctx())).resolves.toEqual([]);
  expect(await mention(ctx(), pull, request)).toEqual({ status: 'sent', row });
  expect(store.sessions(run.id)).toEqual([row]);
  expect(ports.state.comments).toHaveLength(1);
});

it('repeats a pending mention from the same row without posting twice', async () => {
  const { clock, ctx, ports, run, runner, store, pull } = await fixture();
  const request = implement(1);
  // GitHub rate-limits the first post, so the mention waits and the run polls again once the limit passes.
  ports.fault('github.createComment', 'rate_limit');
  expect(await mention(ctx(), pull, request)).toEqual({ status: 'pending' });
  expect(store.run(run.id)?.nextPollAt).toBe(clock.now + 5_000);
  const row = store.activeSession(run.id, 'implementer', 'p1')!;

  // The next post reaches GitHub, but its response is lost.
  clock.now += 5_000;
  ports.fault('github.createComment', 'lose');
  expect(await mention(ctx(), pull, request)).toEqual({ status: 'pending' });
  clock.now += 1_000;
  expect(await mention(ctx(), pull, request)).toEqual({ status: 'pending' });

  // Reconciliation finds its marker on the pull request, and the mention is sent from the same row.
  clock.now += reconcileDelayMs;
  await expect(runner.settle(ctx())).resolves.toEqual([]);
  expect(await mention(ctx(), pull, request)).toEqual({ status: 'sent', row });
  expect(store.sessions(run.id)).toEqual([row]);
  expect(ports.state.comments).toEqual([expect.objectContaining({ body: expect.stringContaining(marker(run.id, request.subject)) })]);
  expect(ports.calls.filter((call) => call === 'github.createComment')).toHaveLength(2);
});

it('retires the row and names the refusal when GitHub refuses the comment', async () => {
  const { ctx, ports, run, store, pull } = await fixture();
  ports.fault('github.createComment', 'refuse');
  const posted = await mention(ctx(), pull,
    { role: 'reviewer', pieceId: 'p1', subject: 'mention:review:p1:1', body: '@copilot Review piece p1.' });
  expect(posted).toEqual({
    status: 'failed', row: expect.objectContaining({ role: 'reviewer', pieceId: 'p1', pendingTurnId: 'mention:review:p1:1' }),
    note: 'Refused: post comment for piece p1 (ACCESS_DENIED)',
  });
  expect(store.sessions(run.id)).toEqual([{ ...rowOf(posted), active: false, pendingTurnId: null }]);
  expect(store.activeSession(run.id, 'reviewer', 'p1')).toBeUndefined();
  expect(ports.state.comments).toEqual([]);
});

it('retires an older active row of the same role and piece for a new request', async () => {
  const { clock, ctx, run, store, pull } = await fixture();
  const first = rowOf(await mention(ctx(), pull, implement(1)));
  const reviewer = reserve(ctx(), { role: 'reviewer', pieceId: 'p1', subject: 'mention:review:p1:1', model: autoModel, headSha: pull.headSha });
  const other = reserve(ctx(), { role: 'implementer', pieceId: 'p2', subject: 'mention:implement:p2:1', model: autoModel, headSha: pull.headSha });
  clock.now += 60_000;
  const second = await mention(ctx(), pull, implement(2));
  expect(second).toEqual({ status: 'sent', row: expect.objectContaining({ pendingTurnId: 'mention:implement:p1:2', active: true }) });
  expect(store.sessions(run.id)).toEqual([
    { ...first, active: false, pendingTurnId: null, updatedAt: clock.now }, reviewer, other, rowOf(second),
  ]);
});
