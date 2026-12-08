import SQLite from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { ApiFailure } from '../http/problems.js';
import { migrate } from '../persistence/migrations.js';
import { createRunEffects, type RunEffects } from '../persistence/run-effects.js';
import { createRunStore, type RunStore } from '../persistence/run-store.js';
import type { RunCapabilities } from './capabilities.js';
import { createRunCommands } from './commands.js';
import { reconcileDelayMs } from './effects-runner.js';
import { createRunEngine, pollMs } from './engine.js';
import { captureCost } from './costs.js';
import { createFakePorts, seedRun, type FakePorts } from './fake-ports.js';
import { reviewPath } from './github-managed/documents.js';
import { githubConflicts } from './github-managed/conflicts.js';
import { githubPieces } from './github-managed/pieces.js';
import { githubPlanning } from './github-managed/planning.js';
import { githubWatch } from './github-managed/pull.js';
import { marker, plannerPrompt, plannerRevisionPrompt } from './instructions.js';
import type { Phase, WorkModeStrategy } from './phase.js';
import { planning } from './phases/planning.js';
import {
  RunAccessLost, type AgentTask, type EffectKind, type PieceState, type Plan, type RunAccess, type RunRecord, type WorkMode,
} from './types.js';
import { totalUsage } from './usage.js';

const databases: SQLite.Database[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  vi.restoreAllMocks();
});

type PhaseName = 'planning' | 'filing' | 'implementing' | 'reviewing' | 'githubPlanning' | 'githubPieces'
  | 'githubConflicts' | 'githubWatch';
const plan: Plan = {
  summary: 'Encode the cursor, then document large imports.',
  pieces: [
    { id: 'p1', title: 'Page cursor encoding', scope: 'Encode the import cursor.', acceptanceChecks: ['Pages 10k rows'], dependsOn: [] },
    { id: 'p2', title: 'Docs for large imports', scope: 'Document the cursor.', acceptanceChecks: ['Docs name it'], dependsOn: ['p1'] },
  ],
};
const unused = () => Promise.reject(new Error('The engine tests inject their phases.'));
const strategy: WorkModeStrategy = { start: unused, observe: unused, followUp: unused, retry: unused };
const task = (id: string, state: AgentTask['state']): AgentTask => ({
  id, state, createdAt: 0, updatedAt: 0, creatorId: '14', pullNumbers: [], url: null, usage: null, error: null,
});
const reply = ({ summary, pieces }: Plan) => `${summary}\n\n\`\`\`json\n${JSON.stringify({ pieces })}\n\`\`\``;
const firstPrompt = plannerPrompt({
  repository: 'org/repo', requesterComments: [],
  issue: { number: 42, title: 'Fix pagination on large imports', body: 'Imports over 10,000 rows time out.' },
});

function fixture(phases: Partial<Record<PhaseName, Phase>> = {}) {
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
  const open = vi.fn<RunAccess['open']>(async () => ports);
  const offered = vi.fn((_run: RunRecord) => true);
  const workModes = vi.fn((_mode: WorkMode) => strategy);
  const injected = {
    planning: vi.fn<Phase>(async () => {}), filing: vi.fn<Phase>(async () => {}),
    implementing: vi.fn<Phase>(async () => {}), reviewing: vi.fn<Phase>(async () => {}),
    githubPlanning: vi.fn<Phase>(async () => {}), githubPieces: vi.fn<Phase>(async () => {}),
    githubConflicts: vi.fn<Phase>(async () => {}),
    githubWatch: vi.fn<Phase>(async () => {}), ...phases,
  };
  let ids = 0;
  const engine = createRunEngine({
    store, effects, access: { open }, offered, workModes, now, newId: () => `id-${++ids}`, phases: injected,
  });
  return { db, clock, store, effects, ports, open, offered, workModes, phases: injected, engine, run: seedRun(db, store) };
}

function approve(store: RunStore, runId: string) {
  store.appendRevision(runId, plan);
  store.decideRevision(runId, 1, 'approve', null);
  store.createPieces(runId, plan);
  store.transition(runId, ['planning'], 'filing');
}

function work(store: RunStore, runId: string, states: readonly PieceState[]) {
  approve(store, runId);
  store.transition(runId, ['filing'], 'working');
  states.forEach((state, index) => store.updatePiece(runId, `p${index + 1}`, { state }));
}

function uncertain(effects: RunEffects, runId: string, pieceId: string | null, kind: EffectKind, subject: string) {
  const effect = effects.reserve({ runId, pieceId, kind, subject, generation: 1 });
  effects.begin(effect.id);
  effects.uncertain(effect.id, 'PROVIDER_ERROR');
}

// An active planner session whose task GitHub reports in progress.
function runningPlanner(store: RunStore, ports: FakePorts, runId: string, sessionId: string) {
  store.addSession({
    runId, pieceId: null, role: 'planner', workMode: 'factory_managed', model: 'gpt-5', reasoningEffort: 'high', sessionId,
    headSha: null, pendingTurnId: null,
  });
  ports.state.tasks.push(task(sessionId, 'in_progress'));
}

// The planner's start fails before it acts, and so does the next tick's lookup of it: the run is held on the start, which was
// reserved at the fixture's first tick.
async function heldOnPlannerStart({ engine, ports, clock }: ReturnType<typeof fixture>) {
  ports.fault('sessions.start', 'refuse', 'PROVIDER_ERROR');
  await engine.runNext();
  ports.fault('tasks.task', 'refuse', 'PROVIDER_ERROR');
  clock.now += pollMs.active;
  await engine.runNext();
}

const stateRows = (store: RunStore, runId: string) =>
  store.activity(runId, 20).filter(({ kind }) => kind === 'state').map(({ label }) => label);

function stopWithPull(disposition: 'abandon' | 'draft' | 'close') {
  const f = fixture();
  const { pullNumber } = f.ports.copilot.openPull({ closes: 42, files: {} });
  const pull = f.ports.state.pulls.find(({ number }) => number === pullNumber)!;
  f.store.setPull(f.run.id, { number: pull.number, url: pull.url, headSha: pull.headSha, headRef: pull.headRef });
  f.store.recordStop(f.run.id, disposition, pull.headRef);
  f.store.transition(f.run.id, ['planning'], 'stopping');
  return { ...f, pull };
}

it.each(['abandon', 'draft', 'close'] as const)('performs %s cleanup only after the run is stopped', async (disposition) => {
  const { engine, store, ports, run, pull } = stopWithPull(disposition);
  pull.draft = false;
  await engine.runNext();
  expect(store.run(run.id)?.state).toBe('stopped');
  expect(ports.calls).not.toContain('github.closePull');
  expect(ports.calls).not.toContain('github.draftPull');
  expect(ports.calls).not.toContain('github.deleteBranch');
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'stopped', stopCleanupState: 'succeeded' });
  expect(ports.calls.filter((call) => ['github.closePull', 'github.draftPull', 'github.deleteBranch'].includes(call)))
    .toEqual(disposition === 'abandon' ? ['github.closePull', 'github.deleteBranch']
      : disposition === 'draft' ? ['github.draftPull'] : ['github.closePull']);
  expect(pull.state).toBe(disposition === 'draft' ? 'open' : 'closed');
  expect(pull.draft).toBe(disposition === 'draft');
  expect(ports.state.branches.has(pull.headRef)).toBe(disposition !== 'abandon');
});

it('reconciles an interrupted close without sending it again before deleting the branch', async () => {
  const { engine, store, effects, ports, run, pull, clock } = stopWithPull('abandon');
  await engine.runNext();
  ports.fault('github.closePull', 'lose');
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'stopped', stopCleanupState: 'pending' });
  expect(ports.state.branches.has(pull.headRef)).toBe(true);
  expect(effects.find(run.id, 'close_pull', 'stop:close_pull')?.state).toBe('uncertain');
  engine.recoverInterrupted();
  clock.now += reconcileDelayMs;
  await engine.runNext();
  expect(ports.calls.filter((call) => call === 'github.closePull')).toHaveLength(1);
  expect(store.run(run.id)).toMatchObject({ state: 'stopped', stopCleanupState: 'succeeded' });
  expect(ports.state.branches.has(pull.headRef)).toBe(false);
});

it.each([
  ['draft', 'github.draftPull', 'draft_pull', 'draft'],
  ['abandon', 'github.deleteBranch', 'delete_branch', 'branch'],
] as const)('reconciles a lost %s %s response after restart without repeating the write', async (disposition, write, kind, part) => {
  const { engine, store, effects, ports, run, pull, clock } = stopWithPull(disposition);
  pull.draft = false;
  await engine.runNext();
  ports.fault(write, 'lose');
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'stopped', stopCleanupState: 'pending' });
  expect(effects.find(run.id, kind, `stop:${kind}`)?.state).toBe('uncertain');
  expect(part === 'draft' ? pull.draft : ports.state.branches.has(pull.headRef)).toBe(part === 'draft');
  engine.recoverInterrupted();
  clock.now += reconcileDelayMs;
  await engine.runNext();
  expect(ports.calls.filter((call) => call === write)).toHaveLength(1);
  expect(effects.find(run.id, kind, `stop:${kind}`)?.state).toBe('confirmed');
  expect(store.run(run.id)).toMatchObject({ state: 'stopped', stopCleanupState: 'succeeded' });
});

it('keeps the run stopped and the branch intact when draft conversion is refused', async () => {
  const { engine, store, ports, run, pull } = stopWithPull('draft');
  pull.draft = false;
  await engine.runNext();
  ports.fault('github.draftPull', 'refuse');
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'stopped', stopCleanupState: 'failed',
    stopCleanupMessage: expect.stringContaining('draft') });
  expect(pull).toMatchObject({ state: 'open', draft: false });
  expect(ports.state.branches.has(pull.headRef)).toBe(true);
  expect(ports.calls.filter((call) => ['github.closePull', 'github.draftPull', 'github.deleteBranch'].includes(call)))
    .toEqual(['github.draftPull']);
});

it('preserves stopped state and the branch when closing is refused', async () => {
  const { engine, store, ports, run, pull } = stopWithPull('abandon');
  await engine.runNext();
  ports.fault('github.closePull', 'refuse');
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'stopped', stopCleanupState: 'failed',
    stopCleanupMessage: expect.stringContaining('close pull request') });
  expect(ports.state.branches.has(pull.headRef)).toBe(true);
  expect(ports.calls).not.toContain('github.deleteBranch');
});

it('does not modify merged pull requests or delete their branches', async () => {
  const { engine, store, ports, run, pull } = stopWithPull('abandon');
  Object.assign(pull, { state: 'closed', merged: true });
  await engine.runNext();
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'stopped', stopCleanupState: 'succeeded' });
  expect(ports.calls).not.toContain('github.closePull');
  expect(ports.calls).not.toContain('github.deleteBranch');
});

it('treats a closed pull request and missing branch as already abandoned', async () => {
  const { engine, store, ports, run, pull } = stopWithPull('abandon');
  pull.state = 'closed';
  ports.state.branches.delete(pull.headRef);
  await engine.runNext();
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'stopped', stopCleanupState: 'succeeded' });
  expect(ports.calls).not.toContain('github.closePull');
  expect(ports.calls).not.toContain('github.deleteBranch');
});

it('deletes the recorded branch when the pull request is already missing', async () => {
  const { engine, store, ports, run, pull } = stopWithPull('abandon');
  ports.state.pulls.splice(ports.state.pulls.indexOf(pull), 1);
  await engine.runNext();
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'stopped', stopCleanupState: 'succeeded' });
  expect(ports.state.branches.has(pull.headRef)).toBe(false);
  expect(ports.calls).not.toContain('github.closePull');
});

it('stops without cleanup when there is no pull request', async () => {
  const { engine, store, ports, run } = fixture();
  store.recordStop(run.id, null, null);
  store.transition(run.id, ['planning'], 'stopping');
  await engine.runNext();
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'stopped', stopCleanupState: 'succeeded' });
  expect(ports.calls).not.toContain('github.closePull');
  expect(ports.calls).not.toContain('github.draftPull');
  expect(ports.calls).not.toContain('github.deleteBranch');
});

it('reports branch deletion failure separately after closing the pull request', async () => {
  const { engine, store, ports, run, pull } = stopWithPull('abandon');
  await engine.runNext();
  ports.fault('github.deleteBranch', 'refuse');
  await engine.runNext();
  expect(pull.state).toBe('closed');
  expect(ports.state.branches.has(pull.headRef)).toBe(true);
  expect(store.run(run.id)).toMatchObject({ state: 'stopped', stopCleanupState: 'failed',
    stopCleanupMessage: expect.stringContaining('delete branch') });
});

it('does not retry an uncertain close if reconciliation finds it absent', async () => {
  const { engine, store, effects, ports, run, clock } = stopWithPull('close');
  await engine.runNext();
  ports.fault('github.closePull', 'refuse', 'PROVIDER_ERROR');
  await engine.runNext();
  clock.now += reconcileDelayMs;
  await engine.runNext();
  expect(ports.calls.filter((call) => call === 'github.closePull')).toHaveLength(1);
  expect(effects.find(run.id, 'close_pull', 'stop:close_pull')?.state).toBe('failed');
  expect(store.run(run.id)).toMatchObject({ state: 'stopped', stopCleanupState: 'failed',
    stopCleanupMessage: expect.stringContaining('confirm close pull request') });
});

it('does not delete a branch whose pull request now names a different head', async () => {
  const { engine, store, ports, run, pull } = stopWithPull('abandon');
  pull.headRef = 'other-branch';
  await engine.runNext();
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'stopped', stopCleanupState: 'failed',
    stopCleanupMessage: expect.stringContaining('delete branch') });
  expect(ports.calls).not.toContain('github.deleteBranch');
});

it('does not apply draft while a ready-for-review effect remains uncertain', async () => {
  const { engine, store, effects, ports, run, pull, clock } = stopWithPull('draft');
  pull.draft = false;
  uncertain(effects, run.id, null, 'mark_ready', `pull:${pull.number}`);
  await engine.runNext();
  await engine.runNext();
  expect(ports.calls).not.toContain('github.draftPull');
  clock.now += reconcileDelayMs;
  await engine.runNext();
  expect(pull.draft).toBe(false);
  expect(ports.calls).not.toContain('github.draftPull');
  expect(store.run(run.id)?.stopCleanupState).toBe('failed');
});

it('does not perform cleanup when an earlier ready write remains unconfirmed', async () => {
  const { engine, store, effects, ports, run, pull, clock } = stopWithPull('draft');
  uncertain(effects, run.id, null, 'mark_ready', `pull:${pull.number}`);
  await engine.runNext();
  await engine.runNext();
  clock.now += reconcileDelayMs;
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'stopped', stopCleanupState: 'failed',
    stopCleanupMessage: expect.stringContaining('mark pull request ready') });
  expect(ports.calls).not.toContain('github.draftPull');
});

it.each(['REAUTH_REQUIRED', 'CONNECTION_REMOVED'] as const)(
  'does not clean up when %s prevents verifying active sessions', async (code) => {
    const { engine, store, ports, open, run, pull, clock } = stopWithPull('abandon');
    runningPlanner(store, ports, run.id, 'active-session');
    open.mockRejectedValueOnce(new RunAccessLost(code));
    await engine.runNext();
    clock.now += pollMs.active;
    await engine.runNext();
    expect(store.run(run.id)).toMatchObject({ state: 'stopped', stopCleanupState: 'failed',
      stopCleanupMessage: expect.stringContaining('session termination') });
    expect(ports.state.tasks.at(-1)?.state).toBe('in_progress');
    expect(ports.state.branches.has(pull.headRef)).toBe(true);
    expect(ports.calls).not.toContain('github.closePull');
    expect(ports.calls).not.toContain('github.deleteBranch');
  },
);

it('does not clean up when an active session task cannot be found', async () => {
  const { engine, store, ports, run } = stopWithPull('draft');
  runningPlanner(store, ports, run.id, 'missing-session');
  ports.state.tasks.pop();
  await engine.runNext();
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'stopped', stopCleanupState: 'failed',
    stopCleanupMessage: expect.stringContaining('session termination') });
  expect(ports.calls).not.toContain('github.draftPull');
});

it('waits for a session waiting for the user before cleanup', async () => {
  const { engine, store, ports, run, clock } = stopWithPull('close');
  runningPlanner(store, ports, run.id, 'waiting-session');
  ports.state.tasks.at(-1)!.state = 'waiting_for_user';
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'stopping', stopCleanupState: 'pending' });
  expect(ports.calls).not.toContain('github.closePull');
  ports.state.tasks.at(-1)!.state = 'completed';
  clock.now += pollMs.active;
  await engine.runNext();
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'stopped', stopCleanupState: 'succeeded' });
  expect(ports.calls).toContain('github.closePull');
});

it('waits for a GitHub-managed follow-up rather than trusting its old completed task', async () => {
  const { engine, store, ports, run, pull, clock } = stopWithPull('close');
  const oldTask = ports.state.tasks[0]!;
  oldTask.state = 'completed';
  store.addSession({
    runId: run.id, pieceId: null, role: 'planner', workMode: 'github_managed', model: 'gpt-5', reasoningEffort: null,
    sessionId: oldTask.id, headSha: pull.headSha, pendingTurnId: 'mention:follow-up',
  });
  await engine.runNext();
  expect(store.run(run.id)?.state).toBe('stopping');
  expect(ports.calls).not.toContain('github.closePull');
  clock.now += pollMs.active;
  const followUp = ports.copilot.newTask(pull.number, 'in_progress');
  await engine.runNext();
  expect(store.run(run.id)?.state).toBe('stopping');
  clock.now += pollMs.active;
  ports.copilot.task(followUp, 'completed');
  await engine.runNext();
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'stopped', stopCleanupState: 'succeeded' });
  expect(ports.calls).toContain('github.closePull');
});

it('keeps a closed pull request session active until stop verifies its end', async () => {
  const { db, engine, store, ports, run: factory, clock } = fixture({ githubPieces });
  store.transition(factory.id, ['planning'], 'stopped');
  const run = seedRun(db, store, { workMode: 'github_managed' });
  ports.copilot.openPull({ closes: 42, files: {} });
  const pull = ports.state.pulls[0]!;
  store.setPull(run.id, { number: pull.number, url: pull.url, headSha: pull.headSha, headRef: pull.headRef });
  store.transition(run.id, ['planning'], 'working');
  const session = store.addSession({
    runId: run.id, pieceId: null, role: 'planner', workMode: 'github_managed', model: 'auto', reasoningEffort: null,
    sessionId: ports.state.tasks[0]!.id, headSha: pull.headSha, pendingTurnId: 'mention:follow-up',
  });
  pull.state = 'closed';
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'PULL_CLOSED' });
  expect(store.sessions(run.id)[0]).toMatchObject({ id: session.id, active: true });
  store.recordStop(run.id, 'abandon', pull.headRef);
  store.transition(run.id, ['needs_attention'], 'stopping');
  store.schedule(run.id, clock.now);
  clock.now += pollMs.active;
  ports.copilot.task(session.sessionId!, 'in_progress');
  await engine.runNext();
  expect(store.run(run.id)?.state).toBe('stopping');
  expect(ports.calls).not.toContain('github.deleteBranch');
  clock.now += pollMs.active;
  ports.copilot.task(session.sessionId!, 'completed');
  await engine.runNext();
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'stopped', stopCleanupState: 'succeeded' });
  expect(ports.state.branches.has(pull.headRef)).toBe(false);
});

it('discovers and waits for a GitHub-managed request without a task id', async () => {
  const { engine, store, ports, run, pull, clock } = stopWithPull('abandon');
  ports.state.tasks[0]!.state = 'completed';
  store.addSession({
    runId: run.id, pieceId: null, role: 'planner', workMode: 'github_managed', model: 'auto', reasoningEffort: null,
    sessionId: null, headSha: pull.headSha, pendingTurnId: 'mention:follow-up',
  });
  clock.now += pollMs.active;
  const id = ports.copilot.newTask(pull.number, 'in_progress');
  await engine.runNext();
  expect(store.run(run.id)?.state).toBe('stopping');
  expect(store.sessions(run.id)[0]).toMatchObject({ sessionId: id, active: true });
  expect(ports.calls).not.toContain('github.deleteBranch');
  clock.now += pollMs.active;
  ports.copilot.task(id, 'completed');
  await engine.runNext();
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'stopped', stopCleanupState: 'succeeded' });
});

it.each(['completed', 'failed', 'cancelled', 'timed_out'] as const)(
  'cleans up after an observed GitHub-managed session ends as %s', async (state) => {
    const { engine, store, ports, run, pull, clock } = stopWithPull('close');
    const running = ports.state.tasks[0]!;
    store.addSession({
      runId: run.id, pieceId: null, role: 'planner', workMode: 'github_managed', model: 'gpt-5', reasoningEffort: null,
      sessionId: running.id, headSha: pull.headSha, pendingTurnId: 'mention:follow-up',
    });
    clock.now += pollMs.active;
    ports.copilot.task(running.id, 'in_progress');
    await engine.runNext();
    expect(store.run(run.id)?.state).toBe('stopping');
    clock.now += pollMs.active;
    ports.copilot.task(running.id, state);
    await engine.runNext();
    await engine.runNext();
    expect(store.run(run.id)).toMatchObject({ state: 'stopped', stopCleanupState: 'succeeded' });
    expect(ports.calls).toContain('github.closePull');
  },
);

it('does not treat a changed pull head as proof that an unseen follow-up ended', async () => {
  const { engine, store, ports, run, pull, clock } = stopWithPull('close');
  const oldTask = ports.state.tasks[0]!;
  oldTask.state = 'completed';
  store.addSession({
    runId: run.id, pieceId: null, role: 'planner', workMode: 'github_managed', model: 'gpt-5', reasoningEffort: null,
    sessionId: oldTask.id, headSha: pull.headSha, pendingTurnId: 'mention:follow-up',
  });
  store.createPieces(run.id, plan);
  store.addSession({
    runId: run.id, pieceId: 'p1', role: 'implementer', workMode: 'factory_managed', model: 'gpt-5', reasoningEffort: null,
    sessionId: 'other-task', headSha: null, pendingTurnId: null,
  });
  ports.state.tasks.push(task('other-task', 'in_progress'));
  clock.now += pollMs.active;
  oldTask.updatedAt = clock.now;
  pull.headSha = 'a-new-head';
  await engine.runNext();
  expect(store.run(run.id)?.state).toBe('stopping');
  ports.state.tasks.at(-1)!.state = 'completed';
  clock.now += pollMs.active;
  await engine.runNext();
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'stopped', stopCleanupState: 'failed',
    stopCleanupMessage: expect.stringContaining('session termination') });
  expect(ports.calls).not.toContain('github.closePull');
});

it.each([
  ['merge_pull', 'abandon', 'closePull'],
  ['mark_ready', 'draft', 'draftPull'],
] as const)('does not clean up with an attempted %s write in %s disposition', async (kind, disposition, write) => {
  const { engine, store, effects, ports, run, pull, clock } = stopWithPull(disposition);
  const subject = kind === 'merge_pull' ? `merge:${pull.number}:${pull.headSha}` : `ready:${pull.number}:request`;
  uncertain(effects, run.id, null, kind, subject);
  clock.now += reconcileDelayMs;
  await engine.runNext();
  expect(effects.find(run.id, kind, subject)?.state).toBe('uncertain');
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'stopped', stopCleanupState: 'failed' });
  expect(ports.calls).not.toContain(`github.${write}`);
  expect(ports.calls).not.toContain('github.deleteBranch');
});

it.each(['merge_pull', 'mark_ready'] as const)('blocks cleanup on a previously released %s attempt', async (kind) => {
  const { engine, store, effects, ports, run, pull, clock } = stopWithPull('abandon');
  const subject = kind === 'merge_pull' ? `merge:${pull.number}:${pull.headSha}` : `ready:${pull.number}:request`;
  uncertain(effects, run.id, null, kind, subject);
  effects.release(effects.find(run.id, kind, subject)!.id);
  clock.now += reconcileDelayMs;
  await engine.runNext();
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'stopped', stopCleanupState: 'failed' });
  expect(ports.calls).not.toContain('github.closePull');
  expect(ports.calls).not.toContain('github.deleteBranch');
});

it('blocks cleanup when an uncertain merge is followed by a refused retry', async () => {
  const { engine, store, effects, ports, run, pull, clock } = stopWithPull('abandon');
  const subject = `merge:${pull.number}:${pull.headSha}`;
  uncertain(effects, run.id, null, 'merge_pull', subject);
  const id = effects.find(run.id, 'merge_pull', subject)!.id;
  effects.release(id);
  effects.begin(id);
  effects.fail(id, 'ACCESS_DENIED');
  clock.now += reconcileDelayMs;
  await engine.runNext();
  await engine.runNext();
  expect(store.run(run.id)?.stopCleanupState).toBe('failed');
  expect(ports.calls).not.toContain('github.closePull');
  expect(ports.calls).not.toContain('github.deleteBranch');
});

it('rechecks a confirmed close rather than claiming success after the pull reopens', async () => {
  const { engine, store, effects, ports, run } = stopWithPull('close');
  await engine.runNext();
  const effect = effects.reserve({ runId: run.id, pieceId: null, kind: 'close_pull', subject: 'stop:close_pull', generation: 1 });
  effects.begin(effect.id);
  effects.confirm(effect.id, 'satisfied');
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ stopCleanupState: 'failed',
    stopCleanupMessage: expect.stringContaining('state changed') });
  expect(ports.calls).not.toContain('github.closePull');
});

it('persists a recovered same-repository head before closing and deleting it', async () => {
  const { engine, store, ports, run, pull } = stopWithPull('abandon');
  store.recordStop(run.id, 'abandon', null);
  const close = ports.github.closePull;
  vi.spyOn(ports.github, 'closePull').mockImplementation(async (number) => {
    expect(store.run(run.id)?.stopPullBranch).toBe(pull.headRef);
    await close(number);
  });
  await engine.runNext();
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ stopPullBranch: pull.headRef, stopCleanupState: 'succeeded' });
  expect(ports.state.branches.has(pull.headRef)).toBe(false);
});

it('does not recover a branch from a fork', async () => {
  const { engine, store, ports, run, pull } = stopWithPull('abandon');
  store.recordStop(run.id, 'abandon', null);
  pull.headRepoId = 'other-repository';
  await engine.runNext();
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ stopPullBranch: null, stopCleanupState: 'failed' });
  expect(ports.calls).not.toContain('github.deleteBranch');
});

it.each([
  ['draft', 'draft_pull', 'missing', 'confirmed', 'succeeded'],
  ['draft', 'draft_pull', 'closed', 'failed', 'failed'],
  ['draft', 'draft_pull', 'merged', 'confirmed', 'succeeded'],
  ['close', 'close_pull', 'merged', 'confirmed', 'succeeded'],
] as const)('settles interrupted %s cleanup (%s) when the pull is %s', async (disposition, kind, state, effectState, cleanupState) => {
  const { engine, store, effects, ports, run, pull, clock } = stopWithPull(disposition);
  pull.draft = false;
  await engine.runNext();
  const effect = effects.reserve({ runId: run.id, pieceId: null, kind, subject: `stop:${kind}`, generation: 1 });
  effects.begin(effect.id);
  engine.recoverInterrupted();
  if (state === 'missing') ports.state.pulls.splice(ports.state.pulls.indexOf(pull), 1);
  if (state === 'closed') pull.state = 'closed';
  if (state === 'merged') Object.assign(pull, { state: 'closed', merged: true });
  await engine.runNext();
  expect(store.run(run.id)?.stopCleanupState).toBe('pending');
  clock.now += reconcileDelayMs;
  await engine.runNext();
  expect(effects.find(run.id, kind, `stop:${kind}`)?.state).toBe(effectState);
  expect(store.run(run.id)).toMatchObject({ state: 'stopped', stopCleanupState: cleanupState });
  expect(ports.calls).not.toContain(`github.${kind === 'draft_pull' ? 'draftPull' : 'closePull'}`);
});

it('settles an interrupted branch deletion when the pull merges during cleanup', async () => {
  const { engine, store, effects, ports, run, pull, clock } = stopWithPull('abandon');
  pull.state = 'closed';
  await engine.runNext();
  const deletion = effects.reserve({ runId: run.id, pieceId: null, kind: 'delete_branch',
    subject: 'stop:delete_branch', generation: 1 });
  effects.begin(deletion.id);
  engine.recoverInterrupted();
  clock.now += reconcileDelayMs;
  const readPull = ports.github.pull;
  let reads = 0;
  ports.github.pull = async (number) => {
    if (++reads === 3) Object.assign(pull, { state: 'closed', merged: true });
    return readPull(number);
  };
  await engine.runNext();
  expect(effects.find(run.id, 'delete_branch', 'stop:delete_branch')?.state).toBe('failed');
  expect(store.run(run.id)).toMatchObject({ state: 'stopped', stopCleanupState: 'failed',
    stopCleanupMessage: expect.stringContaining('delete branch') });
  expect(ports.calls).not.toContain('github.deleteBranch');
});

it('reports lost access while reconciling an uncertain cleanup write', async () => {
  const { engine, store, ports, open, run, clock } = stopWithPull('close');
  await engine.runNext();
  ports.fault('github.closePull', 'lose');
  await engine.runNext();
  open.mockRejectedValue(new RunAccessLost('CONNECTION_REMOVED'));
  clock.now += reconcileDelayMs;
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'stopped', stopCleanupState: 'failed',
    stopCleanupMessage: expect.stringContaining('confirm close pull request') });
});

it('honors provider delay when an uncertain effect cannot be read due to rate limiting', async () => {
  const { engine, store, ports, run, clock } = stopWithPull('close');
  await engine.runNext();
  ports.fault('github.closePull', 'lose');
  await engine.runNext();
  clock.now += reconcileDelayMs;
  ports.fault('github.pull', 'rate_limit');
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'stopped', stopCleanupState: 'pending', nextPollAt: clock.now + 5_000 });
});

it('honors provider delay when confirming a completed write is rate limited', async () => {
  const { engine, store, ports, run, clock } = stopWithPull('close');
  const closePull = ports.github.closePull;
  ports.github.closePull = async (number) => {
    await closePull(number);
    ports.fault('github.pull', 'rate_limit');
  };
  await engine.runNext();
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'stopped', stopCleanupState: 'pending', nextPollAt: clock.now + 5_000 });
});

it('preserves the branch if its pull request is reopened before deletion', async () => {
  const { engine, store, ports, run, pull } = stopWithPull('abandon');
  const branchExists = ports.github.branchExists;
  ports.github.branchExists = async (branch) => {
    const exists = await branchExists(branch);
    pull.state = 'open';
    return exists;
  };
  await engine.runNext();
  await engine.runNext();
  expect(ports.calls).not.toContain('github.deleteBranch');
  expect(store.run(run.id)).toMatchObject({ state: 'stopped', stopCleanupState: 'failed',
    stopCleanupMessage: expect.stringContaining('delete branch') });
});

it('defers a rate-limited write until its advertised retry delay', async () => {
  const { engine, store, ports, run, clock } = stopWithPull('close');
  await engine.runNext();
  ports.fault('github.closePull', 'rate_limit');
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'stopped', stopCleanupState: 'pending', nextPollAt: clock.now + 5_000 });
  clock.now += 5_000;
  await engine.runNext();
  expect(store.run(run.id)?.stopCleanupState).toBe('succeeded');
  expect(ports.calls.filter((call) => call === 'github.closePull')).toHaveLength(2);
});

it('advances one due run per call and never overlaps', async () => {
  const gate = Promise.withResolvers<void>();
  const seen: string[] = [];
  const held = vi.fn<Phase>(async (ctx) => {
    seen.push(ctx.run.id);
    await gate.promise;
  });
  const { engine, store, ports, db, clock, run: first } = fixture({ planning: held });
  await ports.github.createIssue({ title: 'Second issue', body: '' });
  clock.now += 1;
  const second = seedRun(db, store, { parentIssueNumber: 43 });
  clock.now += 1;

  const running = engine.runNext();
  expect(engine.runNext()).toBe(running);
  await vi.waitFor(() => expect(seen).toEqual([first.id]));
  gate.resolve();
  await running;
  expect(store.run(first.id)?.nextPollAt).toBe(clock.now + pollMs.active);
  expect(store.run(second.id)?.nextPollAt).toBe(second.createdAt);

  await engine.runNext();
  await engine.runNext();
  expect(seen).toEqual([first.id, second.id]);
  expect(store.run(second.id)?.nextPollAt).toBe(clock.now + pollMs.active);
});

it('blocks needs_auth when the grant is revoked and resumes after reconnect', async () => {
  const { engine, store, clock, open, workModes, phases, run } = fixture();
  for (const code of ['REAUTH_REQUIRED', 'ACCESS_LOST', 'ACCOUNT_CHANGED'] as const) {
    open.mockRejectedValueOnce(new RunAccessLost(code));
    await engine.runNext();
    expect(store.run(run.id)).toMatchObject({
      state: 'needs_auth', resumeState: 'planning', attentionCode: code, nextPollAt: clock.now + pollMs.auth,
    });
    await engine.runNext();
    expect(open).toHaveBeenCalledOnce();
    open.mockClear();
    clock.now += pollMs.auth;
  }
  expect(phases.planning).not.toHaveBeenCalled();

  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'planning', resumeState: null, attentionCode: null });
  expect(phases.planning).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    run: expect.objectContaining({ state: 'planning' }), workMode: strategy, signal: undefined,
  }));
  expect(workModes).toHaveBeenCalledWith('factory_managed');
  expect(store.activity(run.id, 10).map(({ label }) => label)).toEqual(['Planning', 'Needs auth']);
});

it('reconciles in-flight effects before advancing the generation', async () => {
  const { engine, store, effects, ports, open, clock, phases, run } = fixture();
  approve(store, run.id);
  const effect = effects.reserve({ runId: run.id, pieceId: null, kind: 'create_issue', subject: 'issue:p1', generation: 1 });
  effects.begin(effect.id);
  await ports.github.createIssue({ title: 'Page cursor encoding', body: marker(run.id, 'issue:p1') });
  const generations: number[] = [];
  open.mockImplementation(async (opened) => {
    generations.push(opened.connectionGeneration);
    if (opened.connectionGeneration < 2) throw new RunAccessLost('GENERATION_ADVANCED', 2);
    return ports;
  });

  clock.now += 9_999;
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'filing', connectionGeneration: 1 });
  expect(effects.find(run.id, 'create_issue', 'issue:p1')?.state).toBe('in_flight');
  expect(phases.filing).not.toHaveBeenCalled();

  clock.now += pollMs.active;
  await engine.runNext();
  expect(effects.find(run.id, 'create_issue', 'issue:p1')).toMatchObject({
    state: 'confirmed', providerRef: '100043#43', connectionGeneration: 1,
  });
  expect(store.run(run.id)?.connectionGeneration).toBe(2);
  expect(phases.filing).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    run: expect.objectContaining({ connectionGeneration: 2 }),
  }));
  expect(generations).toEqual([1, 2, 1, 2]);
});

it('fails the run when the parent issue is gone', async () => {
  const { engine, store, ports, phases, clock, db, run } = fixture();
  await ports.github.createIssue({ title: 'Second issue', body: '' });
  clock.now += 1;
  const working = seedRun(db, store, { parentIssueNumber: 43 });
  work(store, working.id, ['implementing', 'blocked']);
  ports.state.issues = [];
  ports.calls.length = 0;

  await engine.runNext();
  await engine.runNext();
  for (const { id } of [run, working]) {
    expect(store.run(id)).toMatchObject({ state: 'failed', resumeState: null, attentionCode: 'ISSUE_GONE' });
  }
  for (const phase of Object.values(phases)) expect(phase).not.toHaveBeenCalled();
  clock.now += pollMs.auth;
  await engine.runNext();
  expect(ports.calls).toEqual(['github.issue', 'github.issue']);
});

it('aborts a hung provider call and leaves the effect uncertain', async () => {
  const { engine, store, effects, ports, clock, run } = fixture({ planning });
  ports.fault('sessions.start', 'hang');
  const worker = new AbortController();
  const running = engine.runNext(worker.signal);
  await vi.waitFor(() => expect(ports.calls).toContain('sessions.start'));
  worker.abort();
  await running;
  const planner = store.activeSession(run.id, 'planner', null)!;
  expect(effects.find(run.id, 'create_session', `session:${planner.id}`)).toMatchObject({
    state: 'uncertain', problemCode: 'PROVIDER_ERROR',
  });
  expect(store.run(run.id)).toMatchObject({ state: 'planning', nextPollAt: clock.now + pollMs.active });
  expect(ports.state.sessions).toEqual([]);

  clock.now += pollMs.active;
  await engine.runNext();
  expect(effects.find(run.id, 'create_session', `session:${planner.id}`)).toMatchObject({ state: 'confirmed', attempts: 2 });
  expect(ports.state.sessions.map(({ id }) => id)).toEqual([planner.sessionId]);
});

it('turns in-flight effects uncertain on restart', async () => {
  const { engine, store, effects, ports, clock, run } = fixture({ planning });
  const planner = store.addSession({
    runId: run.id, pieceId: null, role: 'planner', workMode: 'factory_managed', model: 'gpt-5', reasoningEffort: 'high',
    sessionId: 'session-1', headSha: null, pendingTurnId: 'turn-1',
  });
  const subject = `session:${planner.id}`;
  const effect = effects.reserve({ runId: run.id, pieceId: null, kind: 'create_session', subject, generation: 1 });
  effects.begin(effect.id);
  await ports.sessions.start({ sessionId: 'session-1', branch: 'main', model: 'gpt-5', reasoningEffort: 'high', prompt: 'Plan.', turnId: 'turn-1' });
  ports.calls.length = 0;

  engine.recoverInterrupted();
  expect(effects.find(run.id, 'create_session', subject)?.state).toBe('uncertain');
  await engine.runNext();
  expect(ports.calls).toEqual(['github.issue']);

  clock.now += pollMs.active;
  await engine.runNext();
  expect(effects.find(run.id, 'create_session', subject)).toMatchObject({ state: 'confirmed', providerRef: 'session-1', attempts: 1 });
  expect(ports.state.sessions).toHaveLength(1);
  expect(store.run(run.id)?.state).toBe('planning');
});

it('stops once no session is queued, in progress or waiting for the user', async () => {
  const { engine, store, ports, clock, phases, run } = fixture();
  work(store, run.id, ['implementing', 'implementing']);
  const session = (role: 'planner' | 'implementer' | 'reviewer', pieceId: string | null, sessionId: string | null, headSha: string | null) =>
    store.addSession({
      runId: run.id, pieceId, role, workMode: 'factory_managed', model: 'gpt-5', reasoningEffort: 'high', sessionId, headSha,
      pendingTurnId: null,
    });
  session('planner', null, null, null);
  session('implementer', 'p1', 'task-1', null);
  session('implementer', 'p2', 'task-2', null);
  session('reviewer', 'p1', 'task-3', 'abc');
  session('reviewer', 'p2', 'task-4', 'def');
  ports.state.tasks.push(task('task-1', 'in_progress'), task('task-2', 'completed'), task('task-3', 'queued'));
  store.transition(run.id, ['working'], 'stopping');

  await engine.runNext();
  expect(store.sessions(run.id).map(({ sessionId, active }) => [sessionId, active])).toEqual([
    [null, true], ['task-1', true], ['task-2', false], ['task-3', true], ['task-4', true],
  ]);
  expect(store.run(run.id)?.state).toBe('stopping');

  ports.state.tasks[0]!.state = 'cancelled';
  ports.state.tasks[2]!.state = 'failed';
  clock.now += pollMs.active;
  await engine.runNext();
  expect(store.run(run.id)?.state).toBe('stopped');
  expect(store.sessions(run.id).every(({ active }) => !active)).toBe(true);
  expect(ports.calls).toEqual(['tasks.task', 'tasks.task', 'tasks.task', 'tasks.task', 'tasks.task', 'tasks.task', 'tasks.task']);
  for (const phase of Object.values(phases)) expect(phase).not.toHaveBeenCalled();
});

it.each([
  { confirmed: false, state: 'completed' as const, expected: null },
  { confirmed: true, state: 'completed' as const, expected: 1 },
  { confirmed: false, state: 'in_progress' as const, expected: 1 },
])('attributes reused task usage while stopping only when take-up is established: $state, $confirmed',
async ({ confirmed, state, expected }) => {
  const { engine, store, ports, clock, db } = fixture();
  const run = seedRun(db, store, { workMode: 'github_managed', parentIssueNumber: 43 });
  work(store, run.id, ['implementing']);
  const planner = store.addSession({ runId: run.id, pieceId: null, role: 'planner', workMode: 'github_managed',
    model: 'gpt-5', reasoningEffort: null, sessionId: 'shared', headSha: null, pendingTurnId: null });
  captureCost(store, planner, 'tasks_api', 'shared', { aiCredits: 1, premiumRequests: 1 }, clock.now);
  store.updateSession(planner.id, { active: false });
  clock.now++;
  const implementer = store.addSession({ runId: run.id, pieceId: 'p1', role: 'implementer', workMode: 'github_managed',
    model: 'gpt-5', reasoningEffort: null, sessionId: 'shared', headSha: null, pendingTurnId: null });
  if (confirmed) store.updateSession(implementer.id, { readMarker: clock.now });
  ports.state.tasks.push({ ...task('shared', state), usage: { aiCredits: 2, premiumRequests: 2 } });
  store.transition(run.id, ['working'], 'stopping');
  await engine.runNext();
  await engine.runNext();
  const rows = store.costCheckpoints(run.id);
  expect(rows[0]).toMatchObject({ runSessionId: planner.id, usage: { aiCredits: 1, premiumRequests: 1 } });
  expect(rows).toHaveLength(expected === null ? 1 : 2);
  if (expected !== null) expect(rows[1]).toMatchObject({
    runSessionId: implementer.id, usage: { aiCredits: expected, premiumRequests: expected },
  });
});

it('stops a run from needs_recovery without bouncing back while its effects stay unknown', async () => {
  const { engine, store, effects, ports, clock, run } = fixture();
  approve(store, run.id);
  store.updatePiece(run.id, 'p1', { issueNumber: 43, issueId: '100043', issueUrl: 'https://github.com/org/repo/issues/43' });
  runningPlanner(store, ports, run.id, 'session-1');
  uncertain(effects, run.id, null, 'create_issue', 'issue:p2');
  clock.now += 5_000;
  // These two are due for reconciliation only once the run is stopping.
  uncertain(effects, run.id, 'p1', 'assign_copilot', 'assign:p1:1');
  uncertain(effects, run.id, null, 'post_comment', 'comment:plan');
  await ports.github.createComment(42, `Plan\n\n${marker(run.id, 'comment:plan')}`);
  for (let lookup = 0; lookup < 3; lookup += 1) ports.fault('github.findIssueByMarker', 'refuse', 'PROVIDER_ERROR');
  for (let lookup = 0; lookup < 2; lookup += 1) ports.fault('github.issue', 'refuse', 'PROVIDER_ERROR');
  clock.now += 5_000;
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'needs_recovery', attentionCode: 'EFFECT_UNCERTAIN' });

  // As the stop command does: the run moves to stopping and is due at once.
  store.transition(run.id, ['needs_recovery'], 'stopping');
  store.schedule(run.id, clock.now);
  clock.now += 5_000;
  await engine.runNext();
  expect(store.run(run.id)?.state).toBe('stopping');
  expect(store.pieces(run.id).map(({ blocker }) => blocker)).toEqual([null, null]);
  expect(effects.find(run.id, 'post_comment', 'comment:plan')).toMatchObject({ state: 'confirmed', providerRef: '9001' });
  expect(effects.unsettled(run.id).map(({ subject, state }) => [subject, state])).toEqual([
    ['issue:p2', 'uncertain'], ['assign:p1:1', 'uncertain'],
  ]);

  ports.state.tasks[0]!.state = 'completed';
  clock.now += pollMs.active;
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'stopped', attentionCode: null, attentionNote: null });
  expect(store.sessions(run.id).map(({ active }) => active)).toEqual([false]);
  expect(store.activity(run.id, 10).filter(({ kind }) => kind === 'state').map(({ label }) => label))
    .toEqual(['Stopped', 'Stopping', 'Needs recovery', 'Filing']);
  expect(ports.calls.filter((call) => call === 'github.findIssueByMarker')).toHaveLength(3);
});

it('ends a stopping run that loses its access and deactivates its sessions', async () => {
  const { engine, store, ports, open, clock, db, run } = fixture();
  const losses = [
    () => open.mockRejectedValueOnce(new RunAccessLost('REAUTH_REQUIRED')),
    () => open.mockRejectedValueOnce(new RunAccessLost('ACCESS_LOST')),
    () => open.mockRejectedValueOnce(new RunAccessLost('ACCOUNT_CHANGED')),
    () => open.mockRejectedValueOnce(new RunAccessLost('TARGET_GONE')),
    () => ports.fault('tasks.task', 'reauth'),
    () => ports.fault('tasks.task', 'refuse', 'COPILOT_REAUTH_REQUIRED'),
  ];
  for (const [index, lose] of losses.entries()) {
    const stopping = index === 0 ? run : seedRun(db, store, { parentIssueNumber: 42 + index });
    runningPlanner(store, ports, stopping.id, `session-${index}`);
    store.transition(stopping.id, ['planning'], 'stopping');
    lose();
    await engine.runNext();
    expect(store.run(stopping.id)).toMatchObject({ state: 'stopped', attentionCode: null, attentionNote: null });
    expect(store.sessions(stopping.id).map(({ active }) => active)).toEqual([false]);
    clock.now += 1;
  }
  // The sessions finish on their own.
  expect(ports.state.tasks.map(({ state }) => state)).toEqual(Array(losses.length).fill('in_progress'));
});

it('advances the generation of a stopping run without waiting for uncertain effects', async () => {
  const { engine, store, effects, ports, open, run } = fixture();
  runningPlanner(store, ports, run.id, 'session-1');
  uncertain(effects, run.id, null, 'post_comment', 'comment:plan');
  store.transition(run.id, ['planning'], 'stopping');
  open.mockRejectedValueOnce(new RunAccessLost('GENERATION_ADVANCED', 2));
  await engine.runNext();
  expect(open.mock.calls.map(([opened]) => opened.connectionGeneration)).toEqual([1, 2]);
  expect(store.run(run.id)).toMatchObject({ state: 'stopping', connectionGeneration: 2 });
  expect(effects.find(run.id, 'post_comment', 'comment:plan')?.state).toBe('uncertain');
  expect(ports.calls).toEqual(['tasks.task']);
});

it('blocks needs_recovery naming an effect that cannot be reconciled', async () => {
  const { engine, store, effects, ports, clock, phases, run } = fixture();
  approve(store, run.id);
  uncertain(effects, run.id, null, 'create_issue', 'issue:p2');
  clock.now += reconcileDelayMs;
  ports.fault('github.findIssueByMarker', 'refuse', 'PROVIDER_ERROR');

  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({
    state: 'needs_recovery', resumeState: 'filing', attentionCode: 'EFFECT_UNCERTAIN',
    attentionNote: "Couldn't confirm: create issue for piece p2",
  });
  expect(effects.find(run.id, 'create_issue', 'issue:p2')?.state).toBe('uncertain');
  expect(phases.filing).not.toHaveBeenCalled();
});

it('keeps the old generation while an effect made under it cannot be reconciled', async () => {
  const { engine, store, effects, ports, open, clock, phases, run } = fixture();
  approve(store, run.id);
  uncertain(effects, run.id, null, 'post_comment', 'comment:plan');
  clock.now += reconcileDelayMs;
  open.mockRejectedValueOnce(new RunAccessLost('GENERATION_ADVANCED', 2));
  ports.fault('github.findCommentByMarker', 'refuse', 'PROVIDER_ERROR');

  await engine.runNext();
  expect(open.mock.calls.map(([opened]) => opened.connectionGeneration)).toEqual([1, 2]);
  expect(store.run(run.id)).toMatchObject({
    state: 'needs_recovery', attentionCode: 'EFFECT_UNCERTAIN', attentionNote: "Couldn't confirm: post comment",
    connectionGeneration: 1,
  });
  expect(phases.filing).not.toHaveBeenCalled();
});

it('blocks only the piece whose effect cannot be reconciled', async () => {
  const order: string[] = [];
  const implementing = vi.fn<Phase>(async () => { order.push('implementing'); });
  const reviewing = vi.fn<Phase>(async () => { order.push('reviewing'); });
  const { engine, store, effects, ports, clock, run } = fixture({ implementing, reviewing });
  work(store, run.id, ['implementing', 'blocked']);
  store.updatePiece(run.id, 'p1', { issueNumber: 43, issueId: '100043', issueUrl: 'https://github.com/org/repo/issues/43' });
  uncertain(effects, run.id, 'p1', 'assign_copilot', 'assign:p1:1');
  clock.now += reconcileDelayMs;
  ports.fault('github.issue', 'refuse', 'PROVIDER_ERROR');

  await engine.runNext();
  expect(store.pieces(run.id).map(({ pieceId, blocker }) => [pieceId, blocker])).toEqual([['p1', 'effect_uncertain'], ['p2', null]]);
  expect(order).toEqual(['implementing', 'reviewing']);
  expect(store.run(run.id)).toMatchObject({
    state: 'needs_attention', resumeState: 'working', attentionCode: 'PIECES_BLOCKED', attentionNote: null,
  });
});

it('moves a working run to the state its pieces imply', async () => {
  const order: string[] = [];
  const implementing = vi.fn<Phase>(async () => { order.push('implementing'); });
  const reviewing = vi.fn<Phase>(async () => { order.push('reviewing'); });
  const { engine, store, clock, run } = fixture({ implementing, reviewing });
  work(store, run.id, []);
  const steps = [
    [['implementing', 'blocked'], 'working'],
    [['ready', 'blocked'], 'waiting_for_merge'],
    [['merged', 'ready'], 'ready_for_review'],
    [['merged', 'closed'], 'completed'],
  ] as const;
  for (const [states, expected] of steps) {
    states.forEach((state, index) => store.updatePiece(run.id, `p${index + 1}`, { state }));
    await engine.runNext();
    expect(store.run(run.id)?.state).toBe(expected);
    clock.now = store.run(run.id)!.nextPollAt;
  }
  expect(order).toEqual(steps.flatMap(() => ['implementing', 'reviewing']));
  expect(store.activity(run.id, 4).map(({ label }) => label)).toEqual(['Completed', 'Ready for review', 'Waiting for merge', 'Working']);
});

it('ends the run when the repository or the connection is gone', async () => {
  const { engine, store, ports, open, clock, db, run } = fixture();
  await ports.github.createIssue({ title: 'Second issue', body: '' });
  clock.now += 1;
  const removed = seedRun(db, store, { parentIssueNumber: 43 });
  open.mockRejectedValueOnce(new RunAccessLost('TARGET_GONE')).mockRejectedValueOnce(new RunAccessLost('CONNECTION_REMOVED'));
  await engine.runNext();
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'failed', attentionCode: 'REPOSITORY_GONE' });
  expect(store.run(removed.id)).toMatchObject({ state: 'stopped', attentionCode: 'CONNECTION_REMOVED' });
});

it('leaves a run needing auth when its generation cannot be read', async () => {
  const { engine, store, open, run } = fixture();
  open.mockRejectedValueOnce(new RunAccessLost('GENERATION_ADVANCED'));
  await engine.runNext();
  expect(open).toHaveBeenCalledOnce();
  expect(store.run(run.id)).toMatchObject({ state: 'needs_auth', attentionCode: 'GENERATION_ADVANCED', connectionGeneration: 1 });
});

it('logs an unexpected phase error without details and retries later', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const failing = vi.fn<Phase>(async () => { throw new Error('Plan text and ghu_secret'); });
  const { engine, store, clock, run } = fixture({ planning: failing });
  await engine.runNext();
  expect(log).toHaveBeenCalledExactlyOnceWith('Team run worker failed.');
  expect(store.run(run.id)).toMatchObject({ state: 'planning', nextPollAt: clock.now + pollMs.waiting });

  const { engine: other, open } = fixture();
  open.mockRejectedValueOnce(new ApiFailure('TEMPORARILY_UNAVAILABLE'));
  await other.runNext();
  expect(log).toHaveBeenCalledTimes(2);
});

it('treats a rejected grant or a rate limit during a phase as the provider asks', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const failures = [new ApiFailure('RATE_LIMITED', 30), new ApiFailure('COPILOT_REAUTH_REQUIRED'), new ApiFailure('AUTH_REQUIRED')];
  const failing = vi.fn<Phase>(async () => { throw failures.shift(); });
  const { engine, store, clock, run } = fixture({ planning: failing });
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'planning', nextPollAt: clock.now + 30_000 });
  clock.now += 30_000;
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'needs_auth', attentionCode: 'REAUTH_REQUIRED', nextPollAt: clock.now + pollMs.auth });
  clock.now += pollMs.auth;
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'needs_auth', attentionCode: 'REAUTH_REQUIRED', resumeState: 'planning' });
  expect(log).not.toHaveBeenCalled();
});

it('stays quiet when the worker stops mid-read', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const reading = vi.fn<Phase>(async (ctx) => {
    await ctx.ports.sessions.readTurn({ sessionId: 'session-1', turnId: 'turn-1' }, ctx.signal);
  });
  const { engine, store, ports, clock, run } = fixture({ planning: reading });
  ports.fault('sessions.readTurn', 'hang');
  const worker = new AbortController();
  const running = engine.runNext(worker.signal);
  await vi.waitFor(() => expect(ports.calls).toContain('sessions.readTurn'));
  worker.abort();
  await running;
  expect(log).not.toHaveBeenCalled();
  expect(store.run(run.id)).toMatchObject({ state: 'planning', nextPollAt: clock.now + pollMs.active });
});

it('leaves a filing run as it was when the worker stops during a lookup', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const { engine, store, effects, ports, clock, phases, run } = fixture();
  approve(store, run.id);
  uncertain(effects, run.id, null, 'create_issue', 'issue:p1');
  clock.now += reconcileDelayMs;
  const worker = new AbortController();
  ports.state.signal = worker.signal;
  ports.fault('github.findIssueByMarker', 'hang');
  const running = engine.runNext(worker.signal);
  await vi.waitFor(() => expect(ports.calls).toContain('github.findIssueByMarker'));
  worker.abort();
  await running;
  expect(log).not.toHaveBeenCalled();
  expect(store.run(run.id)).toMatchObject({ state: 'filing', attentionCode: null });
  expect(effects.find(run.id, 'create_issue', 'issue:p1')?.state).toBe('uncertain');
  expect(phases.filing).not.toHaveBeenCalled();
});

it('resumes a run that was awaiting approval without running a phase', async () => {
  const { engine, store, ports, phases, run } = fixture();
  store.transition(run.id, ['planning'], 'awaiting_approval');
  store.block(run.id, 'needs_auth', 'REAUTH_REQUIRED');
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'awaiting_approval', attentionCode: null });
  expect(ports.calls).toEqual(['github.issue', 'tasks.tasksSince']);
  for (const phase of Object.values(phases)) expect(phase).not.toHaveBeenCalled();
});

it('holds a run in needs_recovery on a planner start it cannot confirm, naming the start', async () => {
  const f = fixture({ planning });
  const { store, effects, ports, run } = f;
  await heldOnPlannerStart(f);
  const planner = store.activeSession(run.id, 'planner', null)!;
  expect(store.run(run.id)).toMatchObject({
    state: 'needs_recovery', resumeState: 'planning', attentionCode: 'EFFECT_UNCERTAIN', attentionNote: "Couldn't confirm: create session",
  });
  expect(effects.find(run.id, 'create_session', `session:${planner.id}`)?.state).toBe('uncertain');
  expect(ports.state.sessions).toEqual([]);
  expect(stateRows(store, run.id)).toEqual(['Needs recovery']);
});

it('leaves a run held on its planner as it is, polling it every minute, while the effect stays unknown', async () => {
  const f = fixture({ planning });
  const { engine, store, ports, clock, run } = f;
  await heldOnPlannerStart(f);
  const held = store.run(run.id)!;
  const rows = store.activity(run.id, 20);
  ports.fault('tasks.task', 'refuse', 'PROVIDER_ERROR');
  ports.calls.length = 0;
  clock.now += pollMs.active;
  await engine.runNext();
  expect(ports.calls).toEqual(['tasks.task']);
  expect(store.run(run.id)).toEqual({ ...held, nextPollAt: clock.now + pollMs.parked });
  expect(store.activity(run.id, 20)).toEqual(rows);
});

it('resumes a held run once its planner start is confirmed, and planning goes on', async () => {
  const { engine, store, effects, ports, clock, run } = fixture({ planning });
  ports.fault('sessions.start', 'lose');
  await engine.runNext();
  ports.fault('tasks.task', 'refuse', 'PROVIDER_ERROR');
  clock.now += pollMs.active;
  await engine.runNext();
  expect(store.run(run.id)?.state).toBe('needs_recovery');

  ports.calls.length = 0;
  clock.now += pollMs.active;
  await engine.runNext();
  const planner = store.activeSession(run.id, 'planner', null)!;
  expect(effects.find(run.id, 'create_session', `session:${planner.id}`)).toMatchObject({ state: 'confirmed', providerRef: 'id-1' });
  expect(store.run(run.id)).toMatchObject({
    state: 'planning', resumeState: null, attentionCode: null, attentionNote: null, nextPollAt: clock.now + pollMs.active,
  });
  expect(ports.calls).toEqual(['tasks.task', 'github.issue', 'tasks.task', 'sessions.readTurn']);
  expect(stateRows(store, run.id)).toEqual(['Planning', 'Needs recovery']);

  ports.state.sessions[0]!.turns.set('id-2', { status: 'ended', text: reply(plan), activity: [], usage: null });
  ports.state.tasks[0]!.updatedAt += 1;
  clock.now += pollMs.active;
  await engine.runNext();
  expect(store.run(run.id)?.state).toBe('awaiting_approval');
  expect(ports.state.sessions).toHaveLength(1);
});

it('abandons a planner start still unknown 10 minutes after its reservation, and fails planning', async () => {
  const f = fixture({ planning });
  const { engine, store, effects, ports, clock, run } = f;
  const reservedAt = clock.now;
  await heldOnPlannerStart(f);
  const subject = `session:${store.activeSession(run.id, 'planner', null)!.id}`;
  ports.fault('tasks.task', 'refuse', 'PROVIDER_ERROR');
  clock.now = reservedAt + 599_999;
  await engine.runNext();
  expect(store.run(run.id)?.state).toBe('needs_recovery');
  expect(effects.find(run.id, 'create_session', subject)?.state).toBe('uncertain');

  ports.fault('tasks.task', 'refuse', 'PROVIDER_ERROR');
  clock.now = reservedAt + 600_000;
  store.schedule(run.id, clock.now);
  await engine.runNext();
  expect(effects.find(run.id, 'create_session', subject)).toMatchObject({ state: 'failed', problemCode: 'PROVIDER_ERROR' });
  expect(store.run(run.id)).toMatchObject({
    state: 'needs_attention', attentionCode: 'PLANNING_FAILED', attentionNote: 'Refused: create session (PROVIDER_ERROR)',
  });
  expect(store.sessions(run.id).map(({ active }) => active)).toEqual([false]);
  expect(ports.calls.filter((call) => call === 'sessions.start')).toHaveLength(1);
  expect(stateRows(store, run.id)).toEqual(['Needs attention', 'Planning', 'Needs recovery']);
});

it('starts a new planner when a feedback resume is still unknown 10 minutes after its reservation', async () => {
  const { engine, store, effects, ports, clock, run } = fixture({ planning });
  await engine.runNext();
  ports.state.sessions[0]!.turns.set('id-2', { status: 'ended', text: reply(plan), activity: [], usage: null });
  clock.now += pollMs.active;
  await engine.runNext();
  expect(store.run(run.id)?.state).toBe('awaiting_approval');

  // The requester asks for changes after the planner session has expired: every call to it fails, but none is refused.
  const feedback = 'Leave the docs for later.';
  store.decideRevision(run.id, 1, 'request_changes', feedback);
  store.transition(run.id, ['awaiting_approval'], 'planning', { pendingFeedback: feedback });
  store.schedule(run.id, clock.now);
  ports.fault('sessions.send', 'refuse', 'PROVIDER_ERROR');
  await engine.runNext();
  const reservedAt = clock.now;
  const resume = `turn:${store.sessions(run.id)[0]!.id}:revision-2`;
  expect(effects.find(run.id, 'resume_session', resume)?.state).toBe('uncertain');
  ports.fault('sessions.readTurn', 'refuse', 'PROVIDER_ERROR');
  clock.now += pollMs.active;
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({
    state: 'needs_recovery', attentionCode: 'EFFECT_UNCERTAIN', attentionNote: "Couldn't confirm: resume session",
  });

  ports.fault('sessions.readTurn', 'refuse', 'PROVIDER_ERROR');
  clock.now = reservedAt + 600_000;
  await engine.runNext();
  expect(effects.find(run.id, 'resume_session', resume)).toMatchObject({ state: 'failed', problemCode: 'PROVIDER_ERROR' });
  expect(store.sessions(run.id).map(({ sessionId, active }) => [sessionId, active])).toEqual([['id-1', false], ['id-3', true]]);
  expect(ports.state.sessions[1]?.prompts).toEqual([
    { turnId: 'id-4', prompt: `${firstPrompt}\n\n${plannerRevisionPrompt({ feedback, previous: plan })}` },
  ]);
  expect(store.run(run.id)).toMatchObject({ state: 'planning', pendingFeedback: feedback, attentionCode: null });
  expect(stateRows(store, run.id)).toEqual(['Planning', 'Needs recovery', 'Planning', 'Awaiting approval']);

  // The new planner's plan is the next revision.
  ports.state.sessions[1]!.turns.set('id-4', { status: 'ended', text: reply(plan), activity: [], usage: null });
  clock.now += pollMs.active;
  await engine.runNext();
  expect(store.revisions(run.id).map(({ revision }) => revision)).toEqual([1, 2]);
});

it('never polls a run held on a filing write, nor abandons the write', async () => {
  const { engine, store, effects, ports, open, clock, run } = fixture();
  approve(store, run.id);
  uncertain(effects, run.id, null, 'create_issue', 'issue:p1');
  clock.now += reconcileDelayMs;
  ports.fault('github.findIssueByMarker', 'refuse', 'PROVIDER_ERROR');
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'needs_recovery', resumeState: 'filing', attentionCode: 'EFFECT_UNCERTAIN' });

  open.mockClear();
  clock.now += 24 * 60 * 60_000;
  await engine.runNext();
  expect(open).not.toHaveBeenCalled();

  // As Recheck does: the run resumes at once and, while the write's outcome stays unknown, is held on it again.
  store.resume(run.id);
  store.schedule(run.id, clock.now);
  ports.fault('github.findIssueByMarker', 'refuse', 'PROVIDER_ERROR');
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({
    state: 'needs_recovery', attentionCode: 'EFFECT_UNCERTAIN', attentionNote: "Couldn't confirm: create issue for piece p1",
  });
  expect(effects.find(run.id, 'create_issue', 'issue:p1')?.state).toBe('uncertain');
});

it("never abandons a piece's session effect, however long it stays unknown", async () => {
  const { engine, store, effects, ports, clock, run } = fixture();
  work(store, run.id, ['implementing', 'blocked']);
  const row = store.addSession({
    runId: run.id, pieceId: 'p1', role: 'implementer', workMode: 'factory_managed', model: 'gpt-5', reasoningEffort: 'high',
    sessionId: 'session-1', headSha: null, pendingTurnId: 'turn-1',
  });
  uncertain(effects, run.id, 'p1', 'create_session', `session:${row.id}`);
  clock.now += 600_000;
  ports.fault('tasks.task', 'refuse', 'PROVIDER_ERROR');
  await engine.runNext();
  expect(effects.find(run.id, 'create_session', `session:${row.id}`)?.state).toBe('uncertain');
  expect(store.pieces(run.id).map(({ blocker }) => blocker)).toEqual(['effect_uncertain', null]);
});

it('lets a stop that lands while a run held on its planner is settled win', async () => {
  const f = fixture({ planning });
  const { engine, store, ports, clock, run } = f;
  await heldOnPlannerStart(f);
  vi.spyOn(ports.tasks, 'task').mockImplementationOnce(async () => {
    store.transition(run.id, ['needs_recovery'], 'stopping');
    throw new ApiFailure('PROVIDER_ERROR');
  });
  clock.now += pollMs.active;
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'stopped', attentionCode: null, attentionNote: null });
  expect(stateRows(store, run.id)).toEqual(['Stopped', 'Stopping', 'Needs recovery']);
});

it('never blocks a run that was stopped while a lookup hung', async () => {
  const { engine, store, effects, ports, open, clock, run } = fixture();
  approve(store, run.id);
  store.updatePiece(run.id, 'p1', { issueNumber: 43, issueId: '100043', issueUrl: 'https://github.com/org/repo/issues/43' });
  runningPlanner(store, ports, run.id, 'session-1');
  uncertain(effects, run.id, null, 'create_issue', 'issue:p2');
  uncertain(effects, run.id, 'p1', 'assign_copilot', 'assign:p1:1');
  clock.now += reconcileDelayMs;
  const lookup = new AbortController();
  ports.state.signal = lookup.signal;
  ports.fault('github.findIssueByMarker', 'hang');
  ports.fault('github.issue', 'refuse', 'PROVIDER_ERROR');

  const running = engine.runNext();
  await vi.waitFor(() => expect(ports.calls).toContain('github.findIssueByMarker'));
  // The requester stops the run while the tick awaits the lookup.
  store.transition(run.id, ['filing'], 'stopping');
  lookup.abort();
  await running;
  expect(store.run(run.id)).toMatchObject({ state: 'stopping', attentionCode: null });
  expect(store.pieces(run.id).map(({ blocker }) => blocker)).toEqual([null, null]);
  expect(ports.calls).toEqual(['github.findIssueByMarker', 'github.issue', 'tasks.task']);

  // An access loss that names no new generation doesn't block it either.
  open.mockRejectedValueOnce(new RunAccessLost('GENERATION_ADVANCED'));
  clock.now += pollMs.active;
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'stopping', attentionCode: null, nextPollAt: clock.now + pollMs.active });
  expect(store.activity(run.id, 10).filter(({ kind }) => kind === 'state').map(({ label }) => label)).toEqual(['Stopping', 'Filing']);
});

it('routes a GitHub-managed run to the GitHub phases by state', async () => {
  const { db, clock, store, phases, engine, run: factory } = fixture();
  store.transition(factory.id, ['planning'], 'stopped');
  const gh = seedRun(db, store, { workMode: 'github_managed' });

  const cases: {
    state: RunRecord['state']; code?: string;
    expected: 'githubPlanning' | 'githubPieces' | 'githubConflicts' | 'githubWatch' | null;
  }[] = [
    { state: 'planning', expected: 'githubPlanning' },
    { state: 'needs_attention', code: 'PLANNER_WAITING', expected: 'githubPlanning' },
    { state: 'awaiting_approval', expected: 'githubWatch' },
    { state: 'working', expected: 'githubPieces' },
    { state: 'needs_attention', code: 'PIECES_BLOCKED', expected: 'githubPieces' },
    { state: 'resolving_conflicts', expected: 'githubConflicts' },
    { state: 'ready_for_review', expected: 'githubWatch' },
    { state: 'waiting_for_merge', expected: null },
  ];
  for (const { state, code, expected } of cases) {
    vi.clearAllMocks();
    db.prepare('UPDATE runs SET state=?, attention_code=?, next_poll_at=? WHERE id=?').run(state, code ?? null, clock.now, gh.id);
    await engine.runNext();
    for (const name of ['planning', 'filing', 'implementing', 'reviewing'] as const) {
      expect(phases[name]).not.toHaveBeenCalled();
    }
    for (const name of ['githubPlanning', 'githubPieces', 'githubConflicts', 'githubWatch'] as const) {
      if (name === expected) expect(phases[name]).toHaveBeenCalledOnce();
      else expect(phases[name]).not.toHaveBeenCalled();
    }
    clock.now += pollMs.parked;
  }
});

it('polls a run awaiting approval at the parked rate', async () => {
  const { db, clock, store, phases, engine, run: factory } = fixture();
  store.transition(factory.id, ['planning'], 'stopped');
  const gh = seedRun(db, store, { workMode: 'github_managed' });
  store.transition(gh.id, ['planning'], 'awaiting_approval');
  store.schedule(gh.id, clock.now);
  await engine.runNext();
  expect(phases.githubWatch).toHaveBeenCalledOnce();
  expect(store.run(gh.id)?.nextPollAt).toBe(clock.now + pollMs.parked);
});

it('takes a GitHub-managed run from assignment to a merged pull request', async () => {
  const { db, clock, store, effects, ports, engine, run: factory } = fixture({
    githubPlanning, githubPieces, githubWatch,
  });
  store.transition(factory.id, ['planning'], 'stopped');
  const gh = seedRun(db, store, { workMode: 'github_managed' });
  const capabilities: RunCapabilities = { options: unused, admit: unused, offered: () => true };
  const commands = createRunCommands({
    store, effects, capabilities, access: () => 'valid', requestKey: new Uint8Array(32), now: () => clock.now,
  });
  const onePiece: Plan = {
    summary: 'Encode the cursor.',
    pieces: [{ id: 'p1', title: 'Page cursor encoding', scope: 'Encode the import cursor.', acceptanceChecks: ['Pages 10k rows'], dependsOn: [] }],
  };
  const fence = '```';
  const tick = async () => {
    clock.now = store.run(gh.id)!.nextPollAt;
    await engine.runNext();
  };

  // 1. Planner assigns Copilot, opens a draft PR with plan.md and adr.md, and completes.
  await tick();
  expect(ports.state.issues[0]?.assignment).toMatchObject({ baseBranch: 'main', model: gh.planner.model });
  clock.now += 10_000;
  const { pullNumber, taskId } = ports.copilot.openPull({
    closes: 42,
    files: {
      'docs/plans/issue-42/plan.md': `# Plan\n\n${fence}json\n${JSON.stringify(onePiece)}\n${fence}\n`,
      'docs/plans/issue-42/adr.md': '# ADR\n\nEncode the cursor.',
    },
  });
  ports.copilot.task(taskId, 'completed');
  await tick();
  expect(store.run(gh.id)).toMatchObject({ state: 'awaiting_approval', pull: { number: pullNumber } });

  // 2. Requester approves revision 1.
  commands.decide({ id: 'alice' }, gh.id, { requestId: 'approve-1', revision: 1, decision: 'approve' });
  expect(store.run(gh.id)?.state).toBe('working');

  // 3. Decision note and implement mention are posted; Copilot commits and finishes.
  await tick();
  expect(ports.state.comments.some(({ body }) => body.includes('comment:decision:1'))).toBe(true);
  expect(ports.state.comments.some(({ body }) => body.includes('mention:implement:p1:1'))).toBe(true);
  clock.now += 10_000;
  const implTask = ports.copilot.newTask(pullNumber, 'in_progress');
  await tick();
  clock.now += 10_000;
  ports.copilot.commit(pullNumber, { 'src/cursor.ts': 'export const encode = () => "c";' });
  ports.copilot.task(implTask, 'idle');
  await tick();
  expect(store.pieces(gh.id)[0]?.state).toBe('in_review');

  // 4. Review mention is posted; Copilot writes the approval review file and finishes.
  await tick();
  expect(ports.state.comments.some(({ body }) => body.includes('mention:review:p1:1'))).toBe(true);
  clock.now += 10_000;
  const reviewTask = ports.copilot.newTask(pullNumber, 'in_progress');
  await tick();
  clock.now += 10_000;
  const verdict = { verdict: 'approve', findings: [] };
  ports.copilot.commit(pullNumber, {
    [reviewPath(42, 'p1', 1)]: `# Review\n\n${fence}json\n${JSON.stringify(verdict)}\n${fence}\n`,
  });
  ports.copilot.task(reviewTask, 'idle');
  await tick();

  // 5. The clean mention review schedules native Copilot code review and waits for it.
  await tick();
  expect(store.pieces(gh.id)[0]?.state).toBe('in_review');
  ports.copilot.completeReview(pullNumber, ports.state.pulls[0]!.headSha, []);
  await tick();
  expect(store.pieces(gh.id)[0]?.state).toBe('ready');
  // With no checks, the PR is marked ready and the run enters ready_for_review.
  await tick();
  expect(ports.state.pulls[0]?.draft).toBe(true);
  expect(store.run(gh.id)?.state).toBe('ready_for_review');

  // 6. Merging the pull request completes the run.
  Object.assign(ports.state.pulls[0]!, { state: 'closed', merged: true });
  await tick();
  expect(store.run(gh.id)?.state).toBe('completed');
});

function remediationFixture() {
  const f = fixture({ githubPieces });
  const { db, store, effects, ports, clock, engine, run: factory } = f;
  store.transition(factory.id, ['planning'], 'stopped');
  const run = seedRun(db, store, { workMode: 'github_managed' });
  const { pullNumber, taskId } = ports.copilot.openPull({ closes: 42, files: {} });
  ports.copilot.task(taskId, 'completed');
  const pull = ports.state.pulls[0]!;
  store.setPull(run.id, { number: pullNumber, url: pull.url, headSha: pull.headSha });
  store.appendRevision(run.id, plan, { headSha: pull.headSha, outsideFiles: 0 });
  store.decideRevision(run.id, 1, 'approve', null);
  store.createPieces(run.id, plan);
  store.transition(run.id, ['planning'], 'working');
  store.updatePiece(run.id, 'p1', { state: 'in_review', attempts: 1 });
  const reviewer = store.addSession({
    runId: run.id, pieceId: 'p1', role: 'reviewer', workMode: 'github_managed', model: 'auto',
    reasoningEffort: null, sessionId: taskId, headSha: pull.headSha, pendingTurnId: null,
  });
  store.updateSession(reviewer.id, { active: false });
  const round = store.addRound({ runId: run.id, pieceId: 'p1', headSha: pull.headSha, reviewerSession: reviewer.id });
  store.updateRound(run.id, 'p1', round.attempt, { state: 'posted', verdict: { verdict: 'approve', findings: [] } });
  const decision = effects.reserve({
    runId: run.id, pieceId: null, kind: 'post_comment', subject: 'comment:decision:1', generation: 1,
  });
  effects.confirm(decision.id, 'decision-comment');
  const capabilities: RunCapabilities = { options: unused, admit: unused, offered: () => true };
  const commands = createRunCommands({
    store, effects, capabilities, access: () => 'valid', requestKey: new Uint8Array(32), now: () => clock.now,
  });
  const request = ports.github.requestCopilotReview;
  vi.spyOn(ports.github, 'requestCopilotReview').mockImplementation(async (input) => {
    const result = await request(input);
    if (result.status === 'pending') {
      ports.copilot.completeReview(pullNumber, pull.headSha, [
        { severity: 'high', path: 'src/cursor.ts', summary: 'Handle the cursor.', suggestion: 'Validate the cursor.' },
      ]);
    }
    return result;
  });
  const tick = async () => {
    clock.now = store.run(run.id)!.nextPollAt;
    await engine.runNext();
  };
  return { ...f, run, pullNumber, commands, tick };
}

it('does not post remediation when stop arrives during the native review read', async () => {
  const { run, store, ports, commands, tick, db } = remediationFixture();
  const observe = ports.github.observeCopilotReview;
  const observed = vi.spyOn(ports.github, 'observeCopilotReview').mockImplementation(async (input) => {
    const result = await observe(input);
    commands.stop({ id: 'alice' }, run.id);
    return result;
  });

  await tick();
  expect(observed).toHaveBeenCalledOnce();
  expect(store.run(run.id)?.state).toBe('stopping');
  expect(ports.state.comments).toEqual([]);
  expect(db.prepare("SELECT attempts FROM run_effects WHERE run_id=? AND subject LIKE 'mention:fix:%'")
    .all(run.id).every((effect) => (effect as { attempts: number }).attempts === 0)).toBe(true);
  await tick();
  expect(store.run(run.id)?.state).toBe('stopped');
  expect(ports.state.comments).toEqual([]);
  expect(ports.state.pulls[0]).toMatchObject({ state: 'open', merged: false });
});

it.each(['completed', 'failed', 'unmeasured', 'detached'] as const)('stops remediation with outcome: %s', async (outcome) => {
  const { run, store, ports, commands, tick, clock, pullNumber, db } = remediationFixture();
  const tracked = outcome !== 'detached';
  await tick();
  const row = store.activeSession(run.id, 'implementer', 'p1')!;
  expect(row.pendingTurnId).toMatch(/^mention:fix:p1:1:/);
  expect(ports.state.comments).toHaveLength(1);
  clock.now += 1;
  const taskId = ports.copilot.newTask(pullNumber, 'in_progress');
  if (tracked) {
    await tick();
    expect(store.activeSession(run.id, 'implementer', 'p1')).toMatchObject({ id: row.id, sessionId: taskId });
  }
  const effectsBefore = db.prepare('SELECT kind, subject, state, attempts FROM run_effects WHERE run_id=? ORDER BY rowid').all(run.id);
  const sessionsBefore = store.sessions(run.id).length;
  commands.stop({ id: 'alice' }, run.id);
  await tick();
  expect(store.run(run.id)?.state).toBe(tracked ? 'stopping' : 'stopped');
  expect(store.sessions(run.id).find(({ id }) => id === row.id)?.active).toBe(tracked);
  if (tracked) {
    const task = ports.state.tasks.find(({ id }) => id === taskId)!;
    task.model = 'provider-model';
    task.usage = outcome === 'unmeasured' ? null : { aiCredits: 1.5, premiumRequests: null };
    if (outcome === 'completed') ports.copilot.commit(pullNumber, { 'src/change.ts': 'export const changed = true;' });
    ports.copilot.task(taskId, outcome === 'unmeasured' ? 'failed' : outcome);
    await tick();
    expect(store.run(run.id)?.state).toBe('stopped');
    const recorded = store.sessions(run.id).find(({ id }) => id === row.id)!;
    expect(recorded).toMatchObject({
      active: false, providerState: outcome === 'unmeasured' ? 'failed' : outcome, model: 'provider-model',
      usageSource: outcome === 'unmeasured' ? null : 'tasks_api',
      usage: outcome === 'unmeasured' ? null : { aiCredits: 1.5, premiumRequests: null },
    });
    expect(totalUsage([recorded])).toEqual({
      aiCredits: outcome === 'unmeasured' ? null : 1.5, premiumRequests: null,
      unmeasuredSessions: outcome === 'unmeasured' ? 1 : 0,
    });
  }
  const expected = outcome === 'completed' ? 'succeeded' : outcome === 'unmeasured' ? 'failed' : outcome;
  expect(store.rounds(run.id, 'p1')[0]?.state).toBe(
    outcome === 'completed' ? 'concluded' : outcome === 'detached' ? 'discarded' : 'failed',
  );
  expect(store.activity(run.id, 100).map(({ label }) => label)).toContain(`Copilot remediation: ${expected}`);
  expect(store.sessions(run.id)).toHaveLength(sessionsBefore);
  expect(db.prepare('SELECT kind, subject, state, attempts FROM run_effects WHERE run_id=? ORDER BY rowid').all(run.id))
    .toEqual(effectsBefore);
  expect(ports.state.comments).toHaveLength(1);
  expect(ports.state.pulls[0]).toMatchObject({ state: 'open', merged: false });
});

it.each(['confirmed', 'uncertain'] as const)('detaches a %s remediation before round transition after restart', async (state) => {
  const { run, store, effects, ports, commands, tick, clock, open, offered, workModes } = remediationFixture();
  await tick();
  const row = store.activeSession(run.id, 'implementer', 'p1')!;
  const effect = effects.find(run.id, 'post_comment', row.pendingTurnId!)!;
  store.updateRound(run.id, 'p1', 1, { state: 'posted' });
  if (state === 'uncertain') {
    effects.release(effect.id);
    effects.begin(effect.id);
    effects.uncertain(effect.id, 'PROVIDER_ERROR');
  }
  commands.stop({ id: 'alice' }, run.id);
  const restarted = createRunEngine({
    store, effects, access: { open }, offered, workModes, now: () => clock.now, newId: () => 'restart',
  });
  clock.now = store.run(run.id)!.nextPollAt;
  await restarted.runNext();
  expect(store.run(run.id)?.state).toBe('stopped');
  expect(store.rounds(run.id, 'p1')[0]?.state).toBe('discarded');
  expect(store.activity(run.id, 100).map(({ label }) => label)).toContain('Copilot remediation: detached');
  expect(store.sessions(run.id).find(({ id }) => id === row.id)?.active).toBe(false);
  expect(ports.state.comments).toHaveLength(1);
});

it.each(['ACCESS_LOST', 'CONNECTION_REMOVED'] as const)('detaches tracked remediation on stop after %s', async (code) => {
  const { run, store, ports, commands, tick, clock, pullNumber, open } = remediationFixture();
  await tick();
  clock.now += 1;
  ports.copilot.newTask(pullNumber, 'in_progress');
  await tick();
  commands.stop({ id: 'alice' }, run.id);
  open.mockRejectedValueOnce(new RunAccessLost(code));
  await tick();
  expect(store.run(run.id)?.state).toBe('stopped');
  expect(store.rounds(run.id, 'p1')[0]?.state).toBe('discarded');
  expect(store.activity(run.id, 100).map(({ label }) => label)).toContain('Copilot remediation: detached');
  expect(store.activeSession(run.id, 'implementer', 'p1')).toBeUndefined();
});

it.each(['github.pull', 'github.compare'] as const)('preserves terminal usage if %s fails while stopping', async (target) => {
  const { run, store, ports, commands, tick, clock, pullNumber } = remediationFixture();
  await tick();
  const row = store.activeSession(run.id, 'implementer', 'p1')!;
  clock.now += 1;
  const taskId = ports.copilot.newTask(pullNumber, 'in_progress');
  await tick();
  commands.stop({ id: 'alice' }, run.id);
  ports.copilot.commit(pullNumber, { 'src/change.ts': 'export const changed = true;' });
  ports.copilot.task(taskId, 'completed');
  const task = ports.state.tasks.find(({ id }) => id === taskId)!;
  task.model = 'provider-model';
  task.usage = { aiCredits: 1.5, premiumRequests: null };
  const pull = ports.github.pull;
  let observedBeforePull = false;
  vi.spyOn(ports.github, 'pull').mockImplementation(async (number) => {
    const recorded = store.sessions(run.id).find(({ id }) => id === row.id);
    observedBeforePull = recorded?.active === true && recorded.providerState === 'completed' &&
      recorded.model === 'provider-model' && recorded.usage?.aiCredits === 1.5;
    return pull(number);
  });
  ports.fault(target, 'refuse', 'PROVIDER_ERROR');
  await tick();
  expect(observedBeforePull).toBe(true);
  expect(store.run(run.id)?.state).toBe('stopped');
  expect(store.sessions(run.id).find(({ id }) => id === row.id)).toMatchObject({
    active: false, providerState: 'completed', model: 'provider-model', usage: task.usage,
  });
  expect(store.rounds(run.id, 'p1')[0]?.state).toBe('discarded');
  expect(store.activity(run.id, 100).map(({ label }) => label)).toContain('Copilot remediation: detached');
});

it.each(['closed_pull', 'unchanged_head', 'empty_compare'] as const)(
  'classifies a completed remediation during stop when %s',
  async (scenario) => {
    const { run, store, ports, commands, tick, clock, pullNumber } = remediationFixture();
    await tick();
    clock.now += 1;
    const taskId = ports.copilot.newTask(pullNumber, 'in_progress');
    await tick();
    commands.stop({ id: 'alice' }, run.id);
    if (scenario === 'closed_pull') {
      ports.state.pulls[0]!.state = 'closed';
    } else if (scenario === 'empty_compare') {
      ports.copilot.commit(pullNumber, { 'src/a.ts': 'export const a = 1;' });
      vi.spyOn(ports.github, 'compare').mockResolvedValueOnce({ files: [], complete: true });
    }
    ports.copilot.task(taskId, 'completed');
    await tick();
    expect(store.run(run.id)?.state).toBe('stopped');
    const expectedRound = scenario === 'closed_pull' ? 'discarded' : 'failed';
    const expectedNote = scenario === 'closed_pull' ? 'Copilot remediation: detached' : 'Copilot remediation: failed';
    expect(store.rounds(run.id, 'p1')[0]?.state).toBe(expectedRound);
    expect(store.activity(run.id, 100).map(({ label }) => label)).toContain(expectedNote);
  },
);

it('stops cleanly when an active implementer session has no pendingTurnId or legacy null finding count', async () => {
  const { run, store, ports, commands, tick, pullNumber } = remediationFixture();
  const pull = ports.state.pulls[0]!;
  store.updateRound(run.id, 'p1', 1, {
    state: 'followed_up', apiReviewStatus: 'completed', apiReviewHeadSha: pull.headSha,
    apiReviewProviderRef: 'RR_legacy_null', apiReviewFindingCount: null,
  });
  const session = store.addSession({
    runId: run.id, pieceId: 'p1', role: 'implementer', workMode: 'github_managed', model: 'auto',
    reasoningEffort: null, sessionId: ports.copilot.newTask(pullNumber, 'completed'), headSha: pull.headSha, pendingTurnId: null,
  });
  commands.stop({ id: 'alice' }, run.id);
  await tick();
  expect(store.run(run.id)?.state).toBe('stopped');
  expect(store.sessions(run.id).find(({ id }) => id === session.id)?.active).toBe(false);
  expect(store.rounds(run.id, 'p1')[0]?.state).toBe('followed_up');
});

it('advances the generation past an unknown piece effect, blocking only that piece', async () => {
  const implementing = vi.fn<Phase>(async () => {});
  const { engine, store, effects, ports, open, clock, run } = fixture({ implementing });
  work(store, run.id, ['implementing', 'filed']);
  store.updatePiece(run.id, 'p1', { issueNumber: 43, issueId: '100043', issueUrl: 'https://github.com/org/repo/issues/43' });
  uncertain(effects, run.id, 'p1', 'assign_copilot', 'assign:p1:1');
  clock.now += reconcileDelayMs;
  open.mockRejectedValueOnce(new RunAccessLost('GENERATION_ADVANCED', 2));
  ports.fault('github.issue', 'refuse', 'PROVIDER_ERROR');

  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'working', connectionGeneration: 2 });
  expect(store.pieces(run.id).map(({ blocker }) => blocker)).toEqual(['effect_uncertain', null]);
  expect(implementing).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    run: expect.objectContaining({ connectionGeneration: 2 }),
  }));
  expect(ports.calls.filter((call) => call === 'github.issue')).toHaveLength(2);
});

it('deduplicates safe worker failure notes and supports immediate refreshRun', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  let failCount = 2;
  const planningPhase = vi.fn<Phase>(async () => {
    if (failCount-- > 0) throw new ApiFailure('PROVIDER_ERROR');
  });
  const { engine, store, clock, run } = fixture({ planning: planningPhase });
  await engine.runNext();
  clock.now += pollMs.waiting;
  await engine.runNext();
  // Two identical failures produce one deduplicated activity note.
  const notes = store.activity(run.id, 10).filter(({ kind }) => kind === 'note');
  expect(notes.map(({ label }) => label)).toEqual(['GitHub status check failed (PROVIDER_ERROR); retrying automatically']);

  // refreshRun advances immediately even before nextPollAt arrives.
  store.schedule(run.id, clock.now + 60_000);
  await engine.refreshRun(run.id);
  expect(planningPhase).toHaveBeenCalledTimes(3);
  expect(log).toHaveBeenCalledTimes(2);
});

it('ends an evidence-held run if the parent issue is deleted', async () => {
  const { store, ports, engine, run } = fixture();
  store.transition(run.id, ['planning'], 'needs_attention', { attentionCode: 'VISUAL_EVIDENCE_INVALID' });
  ports.state.issues = [];
  await engine.refreshRun(run.id);
  expect(store.run(run.id)).toMatchObject({ state: 'failed', attentionCode: 'ISSUE_GONE' });
});

it('rechecks a ready piece when a frontend label is added and removed', async () => {
  const { store, ports, engine, run } = fixture();
  work(store, run.id, ['ready', 'ready']);
  ports.state.issues.push({ ...ports.state.issues[0]!, number: 43, id: '100043',
    url: 'https://github.com/org/repo/issues/43', labels: ['ux'] });
  const { pullNumber } = ports.copilot.openPull({ closes: 43, files: { 'src/server/example.ts': 'ok' } });
  const pull = ports.state.pulls.find((item) => item.number === pullNumber)!;
  store.updatePiece(run.id, 'p1', { issueNumber: 43, issueId: '100043', issueUrl: 'https://github.com/org/repo/issues/43',
    prNumber: pullNumber, prUrl: pull.url, headSha: pull.headSha, headRef: pull.headRef });
  await engine.refreshRun(run.id);
  expect(store.run(run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'VISUAL_EVIDENCE_INVALID' });
  ports.state.issues[1]!.labels = [];
  await engine.refreshRun(run.id);
  expect(store.run(run.id)).toMatchObject({ state: 'working', attentionCode: null });
  await engine.refreshRun(run.id);
  expect(store.run(run.id)?.state).toBe('ready_for_review');
});

it('rechecks a ready piece when a UI file is added and removed', async () => {
  const { store, ports, engine, run } = fixture();
  work(store, run.id, ['ready', 'ready']);
  ports.state.issues.push({ ...ports.state.issues[0]!, number: 43, id: '100043',
    url: 'https://github.com/org/repo/issues/43', labels: [] });
  const { pullNumber } = ports.copilot.openPull({ closes: 43, files: { 'src/server/example.ts': 'ok' } });
  const pull = ports.state.pulls.find((item) => item.number === pullNumber)!;
  store.updatePiece(run.id, 'p1', { issueNumber: 43, issueId: '100043', issueUrl: 'https://github.com/org/repo/issues/43',
    prNumber: pullNumber, prUrl: pull.url, headSha: pull.headSha, headRef: pull.headRef });
  pull.files.push({ path: 'src/web/View.svelte', previousPath: null });
  await engine.refreshRun(run.id);
  expect(store.run(run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'VISUAL_EVIDENCE_INVALID' });
  pull.files = pull.files.filter(({ path }) => path !== 'src/web/View.svelte');
  await engine.refreshRun(run.id);
  expect(store.run(run.id)).toMatchObject({ state: 'working', attentionCode: null });
  await engine.refreshRun(run.id);
  expect(store.run(run.id)?.state).toBe('ready_for_review');
});

it('blocks merge on a newly added frontend label and automatically rechecks corrected evidence', async () => {
  const { db, clock, store, ports, engine, run: factory } = fixture({ githubWatch, githubPieces, githubConflicts });
  store.transition(factory.id, ['planning'], 'stopped');
  const run = seedRun(db, store, { workMode: 'github_managed' });
  const { pullNumber } = ports.copilot.openPull({ closes: 42, files: { 'README.md': 'ok' } });
  const pull = ports.state.pulls.find((item) => item.number === pullNumber)!;
  store.setPull(run.id, { number: pullNumber, url: pull.url, headSha: pull.headSha });
  store.transition(run.id, ['planning'], 'ready_for_review');
  store.startConflictStage(run.id, pull.headSha);
  store.updateConflictStage(run.id, { outcome: 'skipped', expectedHeadSha: pull.headSha });
  ports.state.issues[0]!.labels = ['UI'];

  await expect(engine.mergeRun('alice', run.id, { requestId: 'missing', method: 'squash', expectedHeadSha: pull.headSha }))
    .rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
  expect(store.run(run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'VISUAL_EVIDENCE_INVALID' });
  expect(pull.draft).toBe(true);
  expect(ports.calls).not.toContain('github.mergePull');

  store.schedule(run.id, clock.now + pollMs.parked);
  clock.now += pollMs.parked - 1;
  await engine.runNext();
  expect(store.run(run.id)?.attentionCode).toBe('VISUAL_EVIDENCE_INVALID');
  clock.now += 1;
  await engine.runNext();
  expect(store.run(run.id)?.attentionCode).toBe('VISUAL_EVIDENCE_INVALID');
  // Automatic 1-shot @copilot regression fix starts on the first recovery tick and polls at active cadence.
  expect(store.run(run.id)?.nextPollAt).toBe(clock.now + pollMs.active);

  pull.body = '## Before and after\n![Before: old view](https://example.test/old.png)\n' +
    '![After: new view](https://example.test/new.png)';
  clock.now += pollMs.active;
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'working', attentionCode: null });
});

it('rechecks an externally merged frontend pull before completing the run', async () => {
  const { db, store, ports, engine, run: factory } = fixture({ githubWatch, githubPieces, githubConflicts });
  store.transition(factory.id, ['planning'], 'stopped');
  const run = seedRun(db, store, { workMode: 'github_managed' });
  const { pullNumber } = ports.copilot.openPull({ closes: 42, files: { 'README.md': 'ok' } });
  const pull = ports.state.pulls.find((item) => item.number === pullNumber)!;
  store.setPull(run.id, { number: pullNumber, url: pull.url, headSha: pull.headSha });
  store.transition(run.id, ['planning'], 'ready_for_review');
  ports.state.issues[0]!.labels = ['frontend'];
  Object.assign(pull, { state: 'closed', merged: true });

  await engine.refreshRun(run.id);
  expect(store.run(run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'VISUAL_EVIDENCE_INVALID' });
  pull.body = '## Before and after\n![Before: old view](https://example.test/old.png)\n' +
    '![After: new view](https://example.test/new.png)';
  await engine.refreshRun(run.id);
  expect(store.run(run.id)?.state).toBe('completed');
});

it('holds an owner merge of an externally merged pull until visual evidence is corrected', async () => {
  const { db, store, ports, engine, run: factory } = fixture({ githubWatch, githubPieces, githubConflicts });
  store.transition(factory.id, ['planning'], 'stopped');
  const run = seedRun(db, store, { workMode: 'github_managed' });
  const { pullNumber } = ports.copilot.openPull({ closes: 42, files: { 'README.md': 'ok' } });
  const pull = ports.state.pulls.find((item) => item.number === pullNumber)!;
  store.setPull(run.id, { number: pullNumber, url: pull.url, headSha: pull.headSha });
  store.transition(run.id, ['planning'], 'ready_for_review');
  ports.state.issues[0]!.labels = ['frontend'];
  Object.assign(pull, { state: 'closed', merged: true });

  await expect(engine.mergeRun('alice', run.id, { requestId: 'external', method: 'squash', expectedHeadSha: pull.headSha }))
    .rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
  expect(store.run(run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'VISUAL_EVIDENCE_INVALID' });
  pull.body = '## Before and after\n![Before: old view](https://example.test/old.png)\n' +
    '![After: new view](https://example.test/new.png)';
  await engine.refreshRun(run.id);
  expect(store.run(run.id)?.state).toBe('completed');
});

it('merges a ready_for_review pull request through the ledger, guards stale sha, retries refusals, and reconciles uncertain merges', async () => {
  const { db, clock, store, effects, ports, engine, run: factory } = fixture({ githubWatch });
  store.transition(factory.id, ['planning'], 'stopped');
  const gh = seedRun(db, store, { workMode: 'github_managed' });
  const { pullNumber } = ports.copilot.openPull({ closes: 42, files: { 'README.md': 'ok' } });
  const headSha = ports.state.pulls[0]!.headSha;
  store.setPull(gh.id, { number: pullNumber, url: ports.state.pulls[0]!.url, headSha });
  store.transition(gh.id, ['planning'], 'ready_for_review');
  store.startConflictStage(gh.id, headSha);
  store.updateConflictStage(gh.id, { outcome: 'skipped', expectedHeadSha: headSha });

  // 1. Stale head SHA fails with PULL_HEAD_CHANGED and writes no receipt or merge.
  await expect(engine.mergeRun('alice', gh.id, { requestId: 'm-stale', method: 'squash', expectedHeadSha: 'wrong-sha' }))
    .rejects.toMatchObject({ code: 'PULL_HEAD_CHANGED' });
  expect(ports.state.pulls[0]!.merged).toBe(false);

  // 2. Refused merge records a note, stays ready_for_review, and a retry on the SAME headSha succeeds.
  ports.fault('github.mergePull', 'refuse', 'INVALID_REQUEST');
  await expect(engine.mergeRun('alice', gh.id, { requestId: 'm-refuse', method: 'squash', expectedHeadSha: headSha }))
    .rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  expect(store.run(gh.id)?.state).toBe('ready_for_review');
  expect(effects.find(gh.id, 'merge_pull', `merge:${pullNumber}:${headSha}`)?.state).toBe('failed');

  // 3. Uncertain merge enters needs_recovery and blocks duplicate PUT /merge until Recheck reconciles.
  ports.fault('github.mergePull', 'lose');
  await expect(engine.mergeRun('alice', gh.id, { requestId: 'm-uncertain', method: 'squash', expectedHeadSha: headSha }))
    .resolves.toEqual({ status: 'uncertain' });
  expect(store.run(gh.id)).toMatchObject({ state: 'needs_recovery', attentionCode: 'EFFECT_UNCERTAIN' });
  expect(ports.state.pulls[0]!.merged).toBe(true);
  // Replay of same requestId returns uncertain without hitting GitHub again.
  const callsBeforeReplay = ports.calls.length;
  await expect(engine.mergeRun('alice', gh.id, { requestId: 'm-uncertain', method: 'squash', expectedHeadSha: headSha }))
    .resolves.toEqual({ status: 'uncertain' });
  expect(ports.calls.length).toBe(callsBeforeReplay);

  // Recheck reconciles merge_pull -> confirmed and githubWatch moves run to completed!
  clock.now += reconcileDelayMs;
  store.resume(gh.id);
  await engine.refreshRun(gh.id);
  expect(effects.find(gh.id, 'merge_pull', `merge:${pullNumber}:${headSha}`)?.state).toBe('confirmed');
  expect(store.run(gh.id)?.state).toBe('completed');

  // 4. Clean one-shot merge on a fresh ready_for_review draft PR marks ready and completes immediately.
  const gh2 = seedRun(db, store, { workMode: 'github_managed', parentIssueNumber: 42 });
  const { pullNumber: pr2 } = ports.copilot.openPull({ closes: 42, files: { 'a.ts': '1' } });
  const pull2 = ports.state.pulls.find((p) => p.number === pr2)!;
  store.setPull(gh2.id, { number: pr2, url: pull2.url, headSha: pull2.headSha });
  store.transition(gh2.id, ['planning'], 'ready_for_review');
  store.startConflictStage(gh2.id, pull2.headSha);
  store.updateConflictStage(gh2.id, { outcome: 'skipped', expectedHeadSha: pull2.headSha });
  await expect(engine.mergeRun('alice', gh2.id, { requestId: 'm-ok', method: 'rebase', expectedHeadSha: pull2.headSha }))
    .resolves.toEqual({ status: 'merged' });
  expect(pull2.draft).toBe(false);
  expect(pull2.merged).toBe(true);
  expect(store.run(gh2.id)?.state).toBe('completed');
  // Replaying confirmed requestId returns merged without calling GitHub.
  const callsAfter = ports.calls.length;
  await expect(engine.mergeRun('alice', gh2.id, { requestId: 'm-ok', method: 'rebase', expectedHeadSha: pull2.headSha }))
    .resolves.toEqual({ status: 'merged' });
  expect(ports.calls.length).toBe(callsAfter);

  // 5. A conflicted or indeterminate pull request is never marked ready or merged, even with a stale skipped stage.
  const gh3 = seedRun(db, store, { workMode: 'github_managed', parentIssueNumber: 44 });
  const { pullNumber: pr3 } = ports.copilot.openPull({ closes: 44, files: { 'a.ts': '1' } });
  const pull3 = ports.state.pulls.find((candidate) => candidate.number === pr3)!;
  store.setPull(gh3.id, { number: pr3, url: pull3.url, headSha: pull3.headSha });
  store.transition(gh3.id, ['planning'], 'ready_for_review');
  store.startConflictStage(gh3.id, pull3.headSha);
  store.updateConflictStage(gh3.id, { outcome: 'skipped', expectedHeadSha: pull3.headSha });
  Object.assign(pull3, { mergeable: false, mergeableState: 'dirty' });
  await expect(engine.mergeRun('alice', gh3.id, {
    requestId: 'm-conflict', method: 'squash', expectedHeadSha: pull3.headSha,
  })).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
  expect(pull3.draft).toBe(true);
  expect(pull3.merged).toBe(false);
  Object.assign(pull3, { mergeable: null, mergeableState: 'unknown' });
  await expect(engine.mergeRun('alice', gh3.id, {
    requestId: 'm-unknown', method: 'squash', expectedHeadSha: pull3.headSha,
  })).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
  expect(pull3.merged).toBe(false);

  const gh4 = seedRun(db, store, { workMode: 'github_managed', parentIssueNumber: 45 });
  const { pullNumber: pr4 } = ports.copilot.openPull({ closes: 45, files: { 'a.ts': '1' } });
  const pull4 = ports.state.pulls.find((candidate) => candidate.number === pr4)!;
  const validatedHead = pull4.headSha;
  store.setPull(gh4.id, { number: pr4, url: pull4.url, headSha: validatedHead });
  store.transition(gh4.id, ['planning'], 'ready_for_review');
  store.startConflictStage(gh4.id, validatedHead);
  store.updateConflictStage(gh4.id, { outcome: 'skipped', expectedHeadSha: validatedHead });
  const changedHead = ports.copilot.commit(pr4, { 'a.ts': '2' });
  await expect(engine.mergeRun('alice', gh4.id, {
    requestId: 'm-new-head', method: 'squash', expectedHeadSha: changedHead,
  })).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
  expect(store.run(gh4.id)?.state).toBe('resolving_conflicts');
  expect(store.conflictStage(gh4.id)).toMatchObject({
    outcome: 'running', attempts: 0, expectedBaseSha: null, expectedHeadSha: changedHead, manualRecheck: true,
  });
});

it.each(['before ready', 'after ready'] as const)(
  'revalidates when test-merge evidence changes %s is observed',
  async (when) => {
    const { db, store, ports, engine, run: factory } = fixture({ githubConflicts });
    store.transition(factory.id, ['planning'], 'stopped');
    const run = seedRun(db, store, { workMode: 'github_managed' });
    const { pullNumber } = ports.copilot.openPull({ closes: 42, files: { 'src/a.ts': 'merged\n' } });
    const pull = ports.state.pulls[0]!;
    Object.assign(pull, {
      baseSha: 'base-main', mergeCommitSha: 'test-merge-head', draft: when === 'after ready',
    });
    ports.state.files.set('test-merge-head', new Map());
    ports.state.ancestry.set('test-merge-head', new Set([pull.headSha, 'base-main']));
    ports.state.checkRuns.set('test-merge-head', [{
      name: 'required-test', status: 'completed', conclusion: 'success', url: null,
    }]);
    const readBranch = ports.github.branch;
    ports.github.branch = async (ref) => ({
      ...(await readBranch(ref))!,
      requiredChecks: [{ context: 'required-test', appId: null }],
    });
    store.setPull(run.id, { number: pullNumber, url: pull.url, headSha: pull.headSha, draft: pull.draft });
    store.transition(run.id, ['planning'], 'resolving_conflicts');
    store.startConflictStage(run.id, pull.headSha);
    store.updateConflictStage(run.id, { manualRecheck: true });

    await engine.runNext();

    expect(store.run(run.id)?.state).toBe('ready_for_review');
    expect(pull.merged).toBe(false);
    if (when === 'before ready') {
      pull.mergeCommitSha = 'test-merge-next';
    } else {
      ports.github.markReadyForReview = async () => {
        pull.draft = false;
        pull.mergeCommitSha = 'test-merge-next';
      };
    }

    await expect(engine.mergeRun('alice', run.id, {
      requestId: `m-evidence-${when}`, method: 'squash', expectedHeadSha: pull.headSha,
    })).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });

    expect(pull.merged).toBe(false);
    expect(store.run(run.id)?.state).toBe('resolving_conflicts');
    expect(store.conflictStage(run.id)).toMatchObject({
      outcome: 'running', expectedHeadSha: pull.headSha, manualRecheck: true,
      testMergeBaseSha: null, testMergeSha: null,
    });
  },
);

it('does not merge a resolved pull request after its target or head repository changes', async () => {
  for (const change of [{ baseRef: 'release' }, { headRepoId: 'other' }]) {
    const { db, store, ports, engine, run: factory } = fixture({ githubWatch });
    store.transition(factory.id, ['planning'], 'stopped');
    const gh = seedRun(db, store, { workMode: 'github_managed' });
    const { pullNumber } = ports.copilot.openPull({ closes: 42, files: { 'a.ts': '1' } });
    const pull = ports.state.pulls.find((candidate) => candidate.number === pullNumber)!;
    store.setPull(gh.id, { number: pullNumber, url: pull.url, headSha: pull.headSha });
    store.transition(gh.id, ['planning'], 'ready_for_review');
    store.startConflictStage(gh.id, pull.headSha);
    store.updateConflictStage(gh.id, { outcome: 'resolved', expectedBaseSha: 'base-main' });
    Object.assign(pull, change);

    await expect(engine.mergeRun('alice', gh.id, {
      requestId: 'm-target', method: 'squash', expectedHeadSha: pull.headSha,
    })).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
    expect(pull.draft).toBe(true);
    expect(pull.merged).toBe(false);
    expect(store.run(gh.id)?.state).toBe('resolving_conflicts');
    expect(store.conflictStage(gh.id)?.outcome).toBe('running');
  }
});

it('rechecks the resolved target after marking the pull request ready', async () => {
  const { db, store, ports, engine, run: factory } = fixture({ githubWatch });
  store.transition(factory.id, ['planning'], 'stopped');
  const gh = seedRun(db, store, { workMode: 'github_managed' });
  const { pullNumber } = ports.copilot.openPull({ closes: 42, files: { 'a.ts': '1' } });
  const pull = ports.state.pulls.find((candidate) => candidate.number === pullNumber)!;
  store.setPull(gh.id, { number: pullNumber, url: pull.url, headSha: pull.headSha });
  store.transition(gh.id, ['planning'], 'ready_for_review');
  store.startConflictStage(gh.id, pull.headSha);
  store.updateConflictStage(gh.id, { outcome: 'resolved', expectedBaseSha: 'base-main' });
  vi.spyOn(ports.github, 'markReadyForReview').mockImplementation(async () => {
    pull.draft = false;
    pull.baseRef = 'release';
  });

  await expect(engine.mergeRun('alice', gh.id, {
    requestId: 'm-target-after-ready', method: 'squash', expectedHeadSha: pull.headSha,
  })).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
  expect(pull.merged).toBe(false);
  expect(store.run(gh.id)?.state).toBe('resolving_conflicts');
  expect(store.conflictStage(gh.id)?.outcome).toBe('running');
});

it('handles rate limits (429), RunAccessLost/RunStopping, and early Recheck within reconcileDelayMs during merge', async () => {
  const { db, clock, store, ports, open, engine, run: factory } = fixture({ githubWatch });
  store.transition(factory.id, ['planning'], 'stopped');
  const gh = seedRun(db, store, { workMode: 'github_managed' });
  const { pullNumber } = ports.copilot.openPull({ closes: 42, files: { 'a.ts': '1' } });
  const pull = ports.state.pulls[0]!;
  pull.draft = false;
  store.setPull(gh.id, { number: pullNumber, url: pull.url, headSha: pull.headSha });
  store.transition(gh.id, ['planning'], 'ready_for_review');
  store.startConflictStage(gh.id, pull.headSha);
  store.updateConflictStage(gh.id, { outcome: 'skipped', expectedHeadSha: pull.headSha });

  // 1. Rate-limited merge throws RATE_LIMITED (429), not 202 deferred
  ports.fault('github.mergePull', 'rate_limit');
  await expect(engine.mergeRun('alice', gh.id, { requestId: 'm-rate', method: 'squash', expectedHeadSha: pull.headSha }))
    .rejects.toMatchObject({ code: 'RATE_LIMITED', retryAfter: 5 });

  // 2. Early Recheck within reconcileDelayMs keeps run in needs_recovery instead of reverting to ready_for_review
  ports.fault('github.mergePull', 'refuse', 'PROVIDER_ERROR');
  await expect(engine.mergeRun('alice', gh.id, { requestId: 'm-early', method: 'squash', expectedHeadSha: pull.headSha }))
    .resolves.toEqual({ status: 'uncertain' });
  clock.now += 2_000;
  store.resume(gh.id);
  await engine.refreshRun(gh.id);
  expect(store.run(gh.id)).toMatchObject({ state: 'needs_recovery', attentionCode: 'EFFECT_UNCERTAIN' });

  // 3. RunAccessLost during merge transitions to needs_auth and throws typed ApiFailure (not raw RunAccessLost -> 500)
  clock.now += reconcileDelayMs;
  store.resume(gh.id);
  await engine.refreshRun(gh.id);
  expect(store.run(gh.id)?.state).toBe('ready_for_review');
  open.mockRejectedValueOnce(new RunAccessLost('REAUTH_REQUIRED'));
  await expect(engine.mergeRun('alice', gh.id, { requestId: 'm-auth', method: 'squash', expectedHeadSha: pull.headSha }))
    .rejects.toMatchObject({ code: 'GRANT_REAUTH_REQUIRED' });
  expect(store.run(gh.id)).toMatchObject({ state: 'needs_auth', attentionCode: 'REAUTH_REQUIRED' });

  // 4. Re-drafted PR after a failed merge gets a fresh per-request mark_ready effect and completes even if Stop races mid-merge
  store.resume(gh.id);
  pull.draft = true;
  ports.fault('github.mergePull', 'refuse', 'INVALID_REQUEST');
  await expect(engine.mergeRun('alice', gh.id, { requestId: 'm-draft-1', method: 'squash', expectedHeadSha: pull.headSha }))
    .rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  expect(pull.draft).toBe(false);
  expect(store.run(gh.id)?.pull?.draft).toBe(false);
  // Owner converts PR back to draft; next merge request marks it ready again!
  pull.draft = true;
  const origMerge = ports.github.mergePull;
  vi.spyOn(ports.github, 'mergePull').mockImplementationOnce(async (num, inp) => {
    store.transition(gh.id, ['ready_for_review'], 'stopping');
    return origMerge(num, inp);
  });
  await expect(engine.mergeRun('alice', gh.id, { requestId: 'm-draft-2', method: 'squash', expectedHeadSha: pull.headSha }))
    .resolves.toEqual({ status: 'merged' });
  expect(pull.draft).toBe(false);
  expect(store.run(gh.id)?.state).toBe('completed');

  // 5. Explicit refreshRun surfaces provider failure instead of silently succeeding
  const ghErr = seedRun(db, store, { workMode: 'github_managed' });
  open.mockRejectedValueOnce(new ApiFailure('PROVIDER_ERROR'));
  await expect(engine.refreshRun(ghErr.id)).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
});

it('expires conflict resolution locally before opening provider access', async () => {
  const { clock, store, open, phases, engine, run } = fixture();
  store.transition(run.id, ['planning'], 'resolving_conflicts');
  store.startConflictStage(run.id, 'head-1');
  const deadline = clock.now + 1_000;
  store.updateConflictStage(run.id, { deadlineAt: deadline });
  store.schedule(run.id, clock.now + 60_000);
  clock.now = deadline;

  await engine.runNext();

  expect(open).not.toHaveBeenCalled();
  expect(phases.githubConflicts).not.toHaveBeenCalled();
  expect(store.run(run.id)).toMatchObject({
    state: 'needs_attention', attentionCode: 'CONFLICT_RESOLUTION_TIMEOUT',
  });

  expect(store.conflictStage(run.id)).toMatchObject({
    outcome: 'failed', problemCode: 'CONFLICT_RESOLUTION_TIMEOUT',
  });
});

it('retires the resolver row when conflict resolution expires', async () => {
  const { clock, store, engine, run } = fixture();
  store.transition(run.id, ['planning'], 'resolving_conflicts');
  store.startConflictStage(run.id, 'head-1');
  store.addConflictAttempt({
    runId: run.id, trigger: 'owner', guidance: null, mergerModel: run.merger.model,
    expectedBaseSha: null, expectedHeadSha: 'head-1',
  });
  store.updateConflictAttempt(run.id, 1, { state: 'running' });
  const resolver = store.addSession({
    runId: run.id, pieceId: null, role: 'resolver', workMode: 'github_managed', model: run.merger.model,
    reasoningEffort: null, sessionId: 'resolver-1', headSha: 'head-1', pendingTurnId: 'mention:resolve-conflicts:42:1:base:head-1',
  });
  const deadline = clock.now + 1_000;
  store.updateConflictStage(run.id, { deadlineAt: deadline });
  store.schedule(run.id, deadline);
  clock.now = deadline;

  await engine.runNext();

  expect(store.activeSession(run.id, 'resolver', null)).toBeUndefined();
  expect(store.sessions(run.id).find(({ id }) => id === resolver.id)?.active).toBe(false);
});

it('wakes a resolving run no later than its copied conflict deadline after rate limiting', async () => {
  const { clock, store, ports, engine, run } = fixture();
  store.transition(run.id, ['planning'], 'resolving_conflicts');
  store.startConflictStage(run.id, 'head-1');
  const deadline = clock.now + 1_000;
  store.updateConflictStage(run.id, { deadlineAt: deadline });
  ports.fault('github.issue', 'rate_limit');

  await engine.runNext();

  expect(store.run(run.id)?.nextPollAt).toBe(deadline);
});

it('expires conflict resolution before reauthorization without clearing the auth blocker', async () => {
  const { db, clock, store, phases, engine, run: factory } = fixture();
  store.transition(factory.id, ['planning'], 'stopped');
  const run = seedRun(db, store, { workMode: 'github_managed' });
  store.transition(run.id, ['planning'], 'resolving_conflicts');
  store.startConflictStage(run.id, 'head-1');
  const deadline = clock.now + 1_000;
  store.updateConflictStage(run.id, { deadlineAt: deadline });
  store.transition(run.id, ['resolving_conflicts'], 'needs_auth', {
    attentionCode: 'REAUTH_REQUIRED', attentionNote: null,
  });
  store.schedule(run.id, deadline + 60_000);
  clock.now = deadline;

  await engine.runNext();

  expect(phases.githubConflicts).not.toHaveBeenCalled();
  expect(store.run(run.id)).toMatchObject({
    state: 'needs_auth', attentionCode: 'REAUTH_REQUIRED',
  });
  expect(store.conflictStage(run.id)).toMatchObject({
    outcome: 'failed', problemCode: 'CONFLICT_RESOLUTION_TIMEOUT',
  });
});

it.each([
  ['working', null, 'needs_attention', 'CONFLICT_RESOLUTION_TIMEOUT'],
  ['needs_auth', 'REAUTH_REQUIRED', 'needs_auth', 'REAUTH_REQUIRED'],
  ['needs_attention', 'RUNS_DISABLED', 'needs_attention', 'RUNS_DISABLED'],
  ['needs_recovery', 'EFFECT_UNCERTAIN', 'needs_recovery', 'EFFECT_UNCERTAIN'],
  ['stopping', null, 'stopping', null],
] as const)(
  'expires a conflict stage without clearing the %s run state',
  async (initialState, initialCode, expectedState, expectedCode) => {
    const { clock, effects, store, open, ports, engine, run } = fixture();
    store.transition(run.id, ['planning'], 'resolving_conflicts');
    store.startConflictStage(run.id, 'head-1');
    if (initialState === 'working') {
      store.transition(run.id, ['resolving_conflicts'], 'working');
    } else if (initialState === 'stopping') {
      store.transition(run.id, ['resolving_conflicts'], 'stopping');
    } else {
      store.block(run.id, initialState, initialCode as string);
    }
    const resolver = store.addSession({
      runId: run.id, pieceId: null, role: 'resolver', workMode: 'github_managed',
      model: 'auto', reasoningEffort: null, sessionId: 'resolver-task',
      headSha: 'head-1', pendingTurnId: 'mention:resolve-conflicts:42:1:base-main:head-1',
    });
    uncertain(effects, run.id, null, 'post_comment', resolver.pendingTurnId as string);
    ports.state.tasks.push(task('resolver-task', 'in_progress'));
    const deadline = clock.now + 1_000;
    store.updateConflictStage(run.id, { deadlineAt: deadline });
    store.schedule(run.id, deadline + 60_000);
    clock.now = deadline;

    await engine.runNext();

    expect(open).not.toHaveBeenCalled();
    expect(store.run(run.id)).toMatchObject({
      state: expectedState, attentionCode: expectedCode,
    });
    expect(store.conflictStage(run.id)).toMatchObject({
      outcome: 'failed', problemCode: 'CONFLICT_RESOLUTION_TIMEOUT',
    });
    expect(store.sessions(run.id).find(({ id }) => id === resolver.id)).toMatchObject({ id: resolver.id, active: false });
    expect(effects.find(run.id, 'post_comment', resolver.pendingTurnId as string)?.state).toBe('uncertain');
  },
);

it.each(['needs_auth', 'RUNS_DISABLED', 'stopping'] as const)(
  'caps backoff at the conflict deadline while %s',
  async (held) => {
    const { clock, store, offered, open, ports, engine, run } = fixture();
    store.transition(run.id, ['planning'], 'resolving_conflicts');
    store.startConflictStage(run.id, 'head-1');
    const deadline = clock.now + 1_000;
    store.updateConflictStage(run.id, { deadlineAt: deadline });
    if (held === 'needs_auth') {
      store.block(run.id, 'needs_auth', 'REAUTH_REQUIRED');
      open.mockRejectedValueOnce(new ApiFailure('RATE_LIMITED', 5));
    } else if (held === 'RUNS_DISABLED') {
      store.block(run.id, 'needs_attention', 'RUNS_DISABLED');
      offered.mockReturnValue(false);
    } else {
      store.transition(run.id, ['resolving_conflicts'], 'stopping');
      store.addSession({
        runId: run.id, pieceId: null, role: 'resolver', workMode: 'github_managed',
        model: 'auto', reasoningEffort: null, sessionId: 'resolver-task',
        headSha: 'head-1', pendingTurnId: 'mention:resolve-conflicts:42:1:base-main:head-1',
      });
      ports.state.tasks.push(task('resolver-task', 'in_progress'));
    }

    await engine.runNext();

    expect(store.run(run.id)?.nextPollAt).toBe(deadline);
  },
);

it.each(['baseRef', 'headRepoId'] as const)(
  'revalidates a resolved conflict stage when the live %s changes',
  async (field) => {
    const { db, store, ports, engine, run: factory } = fixture({ githubWatch });
    store.transition(factory.id, ['planning'], 'stopped');
    const run = seedRun(db, store, { workMode: 'github_managed' });
    const { pullNumber } = ports.copilot.openPull({ closes: 42, files: { 'a.ts': '1' } });
    const pull = ports.state.pulls[0]!;
    store.setPull(run.id, { number: pullNumber, url: pull.url, headSha: pull.headSha });
    store.transition(run.id, ['planning'], 'ready_for_review');
    store.startConflictStage(run.id, pull.headSha);
    store.updateConflictStage(run.id, {
      outcome: 'resolved', attempts: 1, expectedBaseSha: 'base-main', expectedHeadSha: pull.headSha,
    });
    if (field === 'baseRef') pull.baseRef = 'release';
    else pull.headRepoId = 'fork';

    await expect(engine.mergeRun('alice', run.id, {
      requestId: `m-${field}`, method: 'squash', expectedHeadSha: pull.headSha,
    })).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });

    expect(pull.merged).toBe(false);
    expect(store.run(run.id)?.state).toBe('resolving_conflicts');
  },
);

it('allows a clean skipped stage to merge on a retargeted pull request', async () => {
  const { db, store, ports, engine, run: factory } = fixture({ githubWatch });
  store.transition(factory.id, ['planning'], 'stopped');
  const run = seedRun(db, store, { workMode: 'github_managed' });
  const { pullNumber } = ports.copilot.openPull({ closes: 42, files: { 'a.ts': '1' } });
  const pull = ports.state.pulls[0]!;
  Object.assign(pull, { baseRef: 'release', headRepoId: 'fork', draft: false });
  store.setPull(run.id, { number: pullNumber, url: pull.url, headSha: pull.headSha });
  store.transition(run.id, ['planning'], 'ready_for_review');
  store.startConflictStage(run.id, pull.headSha);
  store.updateConflictStage(run.id, { outcome: 'skipped', expectedHeadSha: pull.headSha });

  await expect(engine.mergeRun('alice', run.id, {
    requestId: 'm-skipped-target', method: 'squash', expectedHeadSha: pull.headSha,
  })).resolves.toEqual({ status: 'merged' });

  expect(store.run(run.id)?.state).toBe('completed');
});

it('rechecks the target and head repository again after marking a repaired pull request ready', async () => {
  const { db, store, ports, engine, run: factory } = fixture({ githubWatch });
  store.transition(factory.id, ['planning'], 'stopped');
  const run = seedRun(db, store, { workMode: 'github_managed' });
  const { pullNumber } = ports.copilot.openPull({ closes: 42, files: { 'a.ts': '1' } });
  const pull = ports.state.pulls[0]!;
  store.setPull(run.id, { number: pullNumber, url: pull.url, headSha: pull.headSha });
  store.transition(run.id, ['planning'], 'ready_for_review');
  store.startConflictStage(run.id, pull.headSha);
  store.updateConflictStage(run.id, {
    outcome: 'resolved', attempts: 1, expectedBaseSha: 'base-main', expectedHeadSha: pull.headSha,
  });
  const markReady = ports.github.markReadyForReview;
  ports.github.markReadyForReview = async (number) => {
    await markReady(number);
    pull.baseRef = 'release';
  };

  await expect(engine.mergeRun('alice', run.id, {
    requestId: 'm-ready-target', method: 'squash', expectedHeadSha: pull.headSha,
  })).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });

  expect(pull.draft).toBe(false);
  expect(pull.merged).toBe(false);
  expect(store.run(run.id)?.state).toBe('resolving_conflicts');
});

it('unblocks a piece once a later tick confirms its effect', async () => {
  const { engine, store, effects, ports, clock, run } = fixture();
  work(store, run.id, ['implementing', 'filed']);
  await ports.github.assignCopilot(run.parentIssueNumber, { baseBranch: 'main', instructions: 'Write the plan.', model: 'gpt-5' });
  uncertain(effects, run.id, 'p1', 'assign_copilot', 'assign:p1:1');
  clock.now += reconcileDelayMs;
  ports.fault('github.issue', 'refuse', 'PROVIDER_ERROR');

  await engine.runNext();
  expect(store.pieces(run.id)[0]?.blocker).toBe('effect_uncertain');
  clock.now += pollMs.active;
  await engine.runNext();
  expect(store.pieces(run.id)[0]?.blocker).toBeNull();
  expect(effects.find(run.id, 'assign_copilot', 'assign:p1:1')).toMatchObject({ state: 'confirmed', providerRef: 'copilot' });
});

it('resumes a run waiting on auth only once both grants answer', async () => {
  const { engine, store, ports, open, clock, phases, run } = fixture();
  open.mockRejectedValueOnce(new RunAccessLost('REAUTH_REQUIRED'));
  await engine.runNext();
  const blocked = store.activity(run.id, 10);
  expect(blocked.map(({ label }) => label)).toEqual(['Needs auth']);

  // Each grant still reads, but GitHub refuses the token.
  ports.fault('github.issue', 'reauth');
  clock.now += pollMs.auth;
  await engine.runNext();
  ports.fault('tasks.tasksSince', 'refuse', 'COPILOT_REAUTH_REQUIRED');
  clock.now += pollMs.auth;
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({
    state: 'needs_auth', attentionCode: 'REAUTH_REQUIRED', nextPollAt: clock.now + pollMs.auth,
  });
  expect(store.activity(run.id, 10)).toEqual(blocked);
  expect(phases.planning).not.toHaveBeenCalled();

  clock.now += pollMs.auth;
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'planning', attentionCode: null });
  expect(phases.planning).toHaveBeenCalledOnce();
  expect(ports.calls).toEqual([
    'github.issue', 'github.issue', 'tasks.tasksSince', 'github.issue', 'tasks.tasksSince', 'github.issue',
  ]);
});

it('fails a run waiting on auth whose issue is gone', async () => {
  const { engine, store, ports, run } = fixture();
  store.block(run.id, 'needs_auth', 'REAUTH_REQUIRED');
  ports.state.issues = [];
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'failed', attentionCode: 'ISSUE_GONE' });
  expect(ports.calls).toEqual(['github.issue']);
});

it('keeps a run waiting on auth while its probe is rate limited', async () => {
  const { engine, store, ports, clock, phases, run } = fixture();
  store.block(run.id, 'needs_auth', 'REAUTH_REQUIRED');
  ports.fault('tasks.tasksSince', 'rate_limit');
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'needs_auth', attentionCode: 'REAUTH_REQUIRED', nextPollAt: clock.now + 5_000 });
  expect(phases.planning).not.toHaveBeenCalled();
});

it('ends a run that was stopped while its auth probe was refused', async () => {
  const { engine, store, ports, run } = fixture();
  runningPlanner(store, ports, run.id, 'session-1');
  store.block(run.id, 'needs_auth', 'REAUTH_REQUIRED');
  vi.spyOn(ports.tasks, 'tasksSince').mockImplementationOnce(async () => {
    store.transition(run.id, ['needs_auth'], 'stopping');
    throw new ApiFailure('AUTH_REQUIRED');
  });
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'stopped', attentionCode: null });
  expect(store.sessions(run.id).map(({ active }) => active)).toEqual([false]);
});

it('needs auth, without logging, when the parent issue read is refused', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const { engine, store, ports, clock, phases, run } = fixture();
  ports.fault('github.issue', 'refuse');
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'needs_auth', attentionCode: 'ACCESS_LOST', nextPollAt: clock.now + pollMs.auth });
  expect(log).not.toHaveBeenCalled();

  clock.now += pollMs.auth;
  await engine.runNext();
  expect(store.run(run.id)?.state).toBe('planning');
  expect(phases.planning).toHaveBeenCalledOnce();
});

it("needs auth when the Copilot account that answers isn't the requester's", async () => {
  const reading = vi.fn<Phase>(async (ctx) => {
    await ctx.ports.sessions.readTurn({ sessionId: 'session-1', turnId: 'turn-1' }, ctx.signal);
  });
  const { engine, store, ports, run } = fixture({ planning: reading });
  ports.fault('sessions.readTurn', 'refuse', 'ACCESS_UNVERIFIED');
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'needs_auth', resumeState: 'planning', attentionCode: 'ACCOUNT_CHANGED' });
});

it('polls a parked run every minute, leaving it untouched while its pieces still wait on the requester', async () => {
  const order: string[] = [];
  const implementing = vi.fn<Phase>(async () => { order.push('implementing'); });
  const reviewing = vi.fn<Phase>(async () => { order.push('reviewing'); });
  const { engine, store, clock, run } = fixture({ implementing, reviewing });
  work(store, run.id, ['implementing', 'blocked']);
  store.updatePiece(run.id, 'p1', { blocker: 'workflow_approval' });
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({
    state: 'needs_attention', attentionCode: 'PIECES_BLOCKED', nextPollAt: clock.now + pollMs.active,
  });

  const parkedRun = store.run(run.id)!;
  const rows = store.activity(run.id, 20);
  clock.now += pollMs.active;
  await engine.runNext();
  expect(store.run(run.id)).toEqual({ ...parkedRun, nextPollAt: clock.now + pollMs.parked });
  expect(store.activity(run.id, 20)).toEqual(rows);
  clock.now += pollMs.parked - 1;
  await engine.runNext();
  expect(order).toEqual(['implementing', 'reviewing', 'implementing', 'reviewing']);
  clock.now += 1;
  await engine.runNext();
  expect(order).toHaveLength(6);
});

it('returns a parked run to working once a phase clears its last blocker', async () => {
  const reviewing = vi.fn<Phase>(async (ctx) => { ctx.store.updatePiece(ctx.run.id, 'p1', { blocker: null }); });
  const { engine, store, run } = fixture({ reviewing });
  work(store, run.id, ['implementing', 'blocked']);
  store.updatePiece(run.id, 'p1', { blocker: 'workflow_approval' });
  store.transition(run.id, ['working'], 'needs_attention', { attentionCode: 'PIECES_BLOCKED', attentionNote: null });
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'working', resumeState: null, attentionCode: null, attentionNote: null });
  expect(store.activity(run.id, 2).map(({ label }) => label)).toEqual(['Working', 'Needs attention']);
});

it('leaves a parked run that is stopped during its tick to stop', async () => {
  const reviewing = vi.fn<Phase>(async (ctx) => {
    ctx.store.updatePiece(ctx.run.id, 'p1', { blocker: null });
    ctx.store.transition(ctx.run.id, ['needs_attention'], 'stopping');
  });
  const { engine, store, run } = fixture({ reviewing });
  work(store, run.id, ['implementing', 'blocked']);
  store.updatePiece(run.id, 'p1', { blocker: 'workflow_approval' });
  store.transition(run.id, ['working'], 'needs_attention', { attentionCode: 'PIECES_BLOCKED', attentionNote: null });
  await engine.runNext();
  expect(store.run(run.id)?.state).toBe('stopping');
});

it('never polls a run that needs attention for its planning', async () => {
  const { engine, store, open, clock, phases, run } = fixture();
  store.block(run.id, 'needs_attention', 'PLANNING_FAILED');
  clock.now += 24 * 60 * 60_000;
  await engine.runNext();
  expect(open).not.toHaveBeenCalled();
  expect(phases.planning).not.toHaveBeenCalled();
  expect(store.run(run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'PLANNING_FAILED' });
});

it('polls a planner waiting for the requester every minute, through planning', async () => {
  const { engine, store, clock, phases, run } = fixture();
  store.block(run.id, 'needs_attention', 'PLANNER_WAITING');
  await engine.runNext();
  expect(phases.planning).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    run: expect.objectContaining({ state: 'needs_attention', attentionCode: 'PLANNER_WAITING' }),
  }));
  expect(store.run(run.id)).toMatchObject({
    state: 'needs_attention', attentionCode: 'PLANNER_WAITING', nextPollAt: clock.now + pollMs.parked,
  });
});

it('polls an active run every 30 seconds, and one that waits on merges or reviews every minute', async () => {
  const { engine, store, clock, run } = fixture();
  work(store, run.id, ['ready', 'blocked']);
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'waiting_for_merge', nextPollAt: clock.now + 30_000 });
  clock.now += pollMs.active;
  await engine.runNext();
  expect(store.run(run.id)?.nextPollAt).toBe(clock.now + 60_000);
  store.updatePiece(run.id, 'p2', { state: 'ready' });
  clock.now += pollMs.parked;
  await engine.runNext();
  expect(store.run(run.id)?.state).toBe('ready_for_review');
  clock.now += pollMs.parked;
  await engine.runNext();
  expect(store.run(run.id)?.nextPollAt).toBe(clock.now + pollMs.parked);
});

it('holds a run quietly while team runs are no longer offered, and resumes it once they are', async () => {
  const { engine, store, effects, ports, clock, offered, phases, run } = fixture();
  work(store, run.id, ['implementing', 'blocked']);
  uncertain(effects, run.id, null, 'post_comment', 'comment:plan');
  offered.mockReturnValue(false);
  clock.now += reconcileDelayMs;
  await engine.runNext();
  expect(offered).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: run.id, workMode: 'factory_managed' }));
  expect(store.run(run.id)).toMatchObject({
    state: 'needs_attention', resumeState: 'working', attentionCode: 'RUNS_DISABLED', attentionNote: null,
    nextPollAt: clock.now + pollMs.parked,
  });
  expect(phases.implementing).not.toHaveBeenCalled();
  expect(ports.calls).toEqual([]);

  const held = store.run(run.id);
  const rows = store.activity(run.id, 20);
  clock.now += pollMs.parked;
  await engine.runNext();
  expect(store.run(run.id)).toEqual({ ...held, nextPollAt: clock.now + pollMs.parked });
  expect(store.activity(run.id, 20)).toEqual(rows);

  offered.mockReturnValue(true);
  clock.now += pollMs.parked;
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'working', resumeState: null, attentionCode: null });
  expect(phases.implementing).toHaveBeenCalledOnce();
});

it('never holds a stopping run while team runs are off', async () => {
  const { engine, store, offered, run } = fixture();
  store.transition(run.id, ['planning'], 'stopping');
  offered.mockReturnValue(false);
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'stopped', attentionCode: null });
});

it('makes no new effect once a stop lands mid-tick, and ends the tick quietly', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const assigned: string[] = [];
  const implementing = vi.fn<Phase>(async (ctx) => {
    for (const pieceId of ['p1', 'p2']) {
      await ctx.effects.perform(ctx, { pieceId, kind: 'assign_copilot', subject: `assign:${pieceId}:1` }, async () => {
        assigned.push(pieceId);
        ctx.store.transition(ctx.run.id, ['working'], 'stopping');
        return 'copilot';
      });
    }
  });
  const { engine, store, effects, clock, phases, run } = fixture({ implementing });
  work(store, run.id, ['implementing', 'implementing']);
  await engine.runNext();
  expect(assigned).toEqual(['p1']);
  expect(effects.find(run.id, 'assign_copilot', 'assign:p2:1')).toMatchObject({ state: 'reserved', attempts: 0 });
  expect(phases.reviewing).not.toHaveBeenCalled();
  expect(log).not.toHaveBeenCalled();
  expect(store.run(run.id)).toMatchObject({ state: 'stopping', nextPollAt: clock.now + pollMs.active });
});

it('uses default workModes, serializes concurrent work, handles refreshRun edge cases, and expires conflicts after opening', async () => {
  const db = new SQLite(':memory:');
  databases.push(db);
  db.pragma('foreign_keys=ON');
  migrate(db);
  const clock = { now: 1_000_000 };
  const store = createRunStore(db, () => clock.now);
  const effects = createRunEffects(db, () => clock.now);
  const ports = createFakePorts();
  ports.state.now = () => clock.now;
  const run = seedRun(db, store);
  const planningGate = Promise.withResolvers<void>();
  let sawWorkMode = false;
  const open = vi.fn<RunAccess['open']>(async () => ports);
  // Omit workModes to exercise the default createWorkMode factory.
  const engine = createRunEngine({
    store, effects, access: { open }, now: () => clock.now,
    phases: {
      planning: async (ctx) => {
        sawWorkMode = typeof ctx.workMode.start === 'function';
        await planningGate.promise;
      },
    },
  });

  // Concurrent refreshRun waits on serialize() while runNext() is in flight.
  const tick = engine.runNext();
  await vi.waitFor(() => expect(sawWorkMode).toBe(true));
  const refreshed = engine.refreshRun(run.id);
  planningGate.resolve();
  await Promise.all([tick, refreshed]);
  expect(open).toHaveBeenCalledTimes(2);

  // refreshRun is a no-op on missing or terminal runs.
  await engine.refreshRun('missing-run');
  const stoppedRun = seedRun(db, store, { parentIssueNumber: 43 });
  store.transition(stoppedRun.id, ['planning'], 'stopped');
  await engine.refreshRun(stoppedRun.id);

  // refreshRun maps RunAccessLost to ApiFailure, plain Error to PROVIDER_ERROR, and swallows aborted errors.
  vi.spyOn(console, 'error').mockImplementation(() => {});
  open.mockRejectedValueOnce(new RunAccessLost('ACCESS_LOST'));
  await expect(engine.refreshRun(run.id)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  store.resume(run.id);
  open.mockRejectedValueOnce(new Error('unexpected crash'));
  await expect(engine.refreshRun(run.id)).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  const abort = new AbortController();
  abort.abort();
  open.mockRejectedValueOnce(new Error('aborted'));
  await expect(engine.refreshRun(run.id, abort.signal)).resolves.toBeUndefined();

  // Conflict stage expires during the second expireConflict check (after open() advances the clock past deadlineAt).
  store.transition(run.id, ['planning'], 'resolving_conflicts');
  store.startConflictStage(run.id, 'head-1');
  const deadline = clock.now + 5_000;
  store.updateConflictStage(run.id, { deadlineAt: deadline });
  open.mockImplementationOnce(async () => {
    clock.now = deadline;
    return ports;
  });
  await engine.refreshRun(run.id);
  expect(store.run(run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'CONFLICT_RESOLUTION_TIMEOUT' });
});

it('exercises openRepository merge paths, generation reconnects, mark_ready failures/uncertainties, and merge edge guards', async () => {
  const db = new SQLite(':memory:');
  databases.push(db);
  db.pragma('foreign_keys=ON');
  migrate(db);
  const clock = { now: 1_000_000 };
  const store = createRunStore(db, () => clock.now);
  const effects = createRunEffects(db, () => clock.now);
  const ports = createFakePorts();
  ports.state.now = () => clock.now;
  const open = vi.fn<RunAccess['open']>(async () => ports);
  const openRepository = vi.fn<NonNullable<RunAccess['openRepository']>>(async () => ports.github);
  const engine = createRunEngine({
    store, effects, access: { open, openRepository }, now: () => clock.now,
    phases: { githubWatch },
  });

  const makeReadyRun = (issue: number, draft = true) => {
    if (!ports.state.issues.some(({ number }) => number === issue)) {
      ports.state.issues.push({
        number: issue, id: String(100_000 + issue), url: `https://github.com/org/repo/issues/${issue}`,
        state: 'open', title: `Issue ${issue}`, body: '', assigneeLogins: [], authorLogin: 'alice',
        createdAt: 0, subIssueIds: [], blockedByIds: [], assignment: null,
      });
    }
    const run = seedRun(db, store, { workMode: 'github_managed', parentIssueNumber: issue });
    const { pullNumber } = ports.copilot.openPull({ closes: issue, files: { 'a.ts': String(issue) } });
    const pull = ports.state.pulls.find((p) => p.number === pullNumber)!;
    pull.draft = draft;
    store.setPull(run.id, { number: pullNumber, url: pull.url, headSha: pull.headSha, draft });
    store.transition(run.id, ['planning'], 'ready_for_review');
    store.startConflictStage(run.id, pull.headSha);
    store.updateConflictStage(run.id, { outcome: 'skipped', expectedHeadSha: pull.headSha });
    return { run, pull };
  };

  // 1. Happy path merge via openRepository deactivates active sessions and never calls access.open.
  const r1 = makeReadyRun(42, false);
  const activeSess = store.addSession({
    runId: r1.run.id, pieceId: null, role: 'planner', workMode: 'github_managed',
    model: 'gpt-5', reasoningEffort: null, sessionId: 'sess-active', headSha: null, pendingTurnId: null,
  });
  await expect(engine.mergeRun('alice', r1.run.id, {
    requestId: 'm-repo-1', method: 'squash', expectedHeadSha: r1.pull.headSha,
  })).resolves.toEqual({ status: 'merged' });
  expect(open).not.toHaveBeenCalled();
  expect(openRepository).toHaveBeenCalledOnce();
  expect(store.sessions(r1.run.id).find((s) => s.id === activeSess.id)?.active).toBe(false);

  // 2. openRepository handles non-GENERATION_ADVANCED RunAccessLost, clean GENERATION_ADVANCED reconnect,
  //    waiting unsettled effect, and unknown session effects via repoPorts stubs.
  const r2 = makeReadyRun(43, false);
  openRepository.mockRejectedValueOnce(new RunAccessLost('REAUTH_REQUIRED'));
  await expect(engine.mergeRun('alice', r2.run.id, {
    requestId: 'm-repo-reauth', method: 'squash', expectedHeadSha: r2.pull.headSha,
  })).rejects.toMatchObject({ code: 'GRANT_REAUTH_REQUIRED' });
  store.resume(r2.run.id);

  // GENERATION_ADVANCED while an unsettled effect is within reconcileDelayMs -> TEMPORARILY_UNAVAILABLE.
  uncertain(effects, r2.run.id, null, 'post_comment', 'comment:wait');
  openRepository.mockRejectedValueOnce(new RunAccessLost('GENERATION_ADVANCED', 2));
  await expect(engine.mergeRun('alice', r2.run.id, {
    requestId: 'm-repo-wait', method: 'squash', expectedHeadSha: r2.pull.headSha,
  })).rejects.toMatchObject({ code: 'TEMPORARILY_UNAVAILABLE' });

  // GENERATION_ADVANCED past reconcileDelayMs with unsettled create_session + resume_session effects ->
  // repoPorts.tasks.task and repoPorts.sessions.readTurn reject with CAPABILITY_UNAVAILABLE so settle holds the run.
  const s2 = store.addSession({
    runId: r2.run.id, pieceId: null, role: 'planner', workMode: 'factory_managed',
    model: 'gpt-5', reasoningEffort: null, sessionId: 'sess-2', headSha: null, pendingTurnId: 'turn-2',
  });
  effects.abandon(effects.find(r2.run.id, 'post_comment', 'comment:wait')!.id, 'PROVIDER_ERROR');
  uncertain(effects, r2.run.id, null, 'create_session', `session:${s2.id}`);
  uncertain(effects, r2.run.id, null, 'resume_session', `turn:${s2.id}:turn-2`);
  clock.now += reconcileDelayMs;
  openRepository.mockRejectedValueOnce(new RunAccessLost('GENERATION_ADVANCED', 2));
  await expect(engine.mergeRun('alice', r2.run.id, {
    requestId: 'm-repo-unsettled', method: 'squash', expectedHeadSha: r2.pull.headSha,
  })).rejects.toMatchObject({ code: 'TEMPORARILY_UNAVAILABLE' });
  // Abandon those effects, resume, and verify clean GENERATION_ADVANCED advances generation and merges.
  for (const eff of effects.unsettled(r2.run.id)) effects.abandon(eff.id, 'PROVIDER_ERROR');
  store.resume(r2.run.id);
  openRepository.mockRejectedValueOnce(new RunAccessLost('GENERATION_ADVANCED', 2));
  await expect(engine.mergeRun('alice', r2.run.id, {
    requestId: 'm-repo-gen2', method: 'squash', expectedHeadSha: r2.pull.headSha,
  })).resolves.toEqual({ status: 'merged' });
  expect(store.run(r2.run.id)?.connectionGeneration).toBe(2);

  // 3. Pending mark_ready effect blocks mergeRun and triggers awaitingMergeReconcile in settled().
  const r3 = makeReadyRun(44, true);
  uncertain(effects, r3.run.id, null, 'mark_ready', `ready:${r3.pull.number}:old`);
  await expect(engine.mergeRun('alice', r3.run.id, {
    requestId: 'm-pending', method: 'squash', expectedHeadSha: r3.pull.headSha,
  })).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
  clock.now += 2_000;
  await engine.refreshRun(r3.run.id);
  expect(store.run(r3.run.id)).toMatchObject({ state: 'needs_recovery', attentionCode: 'EFFECT_UNCERTAIN' });
  effects.abandon(effects.find(r3.run.id, 'mark_ready', `ready:${r3.pull.number}:old`)!.id, 'PROVIDER_ERROR');
  store.resume(r3.run.id);

  // 4. mark_ready failed, deferred (429), and uncertain paths.
  ports.fault('github.markReadyForReview', 'refuse', 'INVALID_REQUEST');
  await expect(engine.mergeRun('alice', r3.run.id, {
    requestId: 'm-mr-fail', method: 'squash', expectedHeadSha: r3.pull.headSha,
  })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  ports.fault('github.markReadyForReview', 'rate_limit');
  await expect(engine.mergeRun('alice', r3.run.id, {
    requestId: 'm-mr-rate', method: 'squash', expectedHeadSha: r3.pull.headSha,
  })).rejects.toMatchObject({ code: 'RATE_LIMITED', retryAfter: 5 });
  ports.fault('github.markReadyForReview', 'lose');
  await expect(engine.mergeRun('alice', r3.run.id, {
    requestId: 'm-mr-uncertain', method: 'squash', expectedHeadSha: r3.pull.headSha,
  })).resolves.toEqual({ status: 'uncertain' });
  expect(store.run(r3.run.id)).toMatchObject({ state: 'needs_recovery', attentionCode: 'EFFECT_UNCERTAIN' });

  // 5. Pull already merged on GitHub completes immediately; closed unmerged pull throws ACTION_UNAVAILABLE.
  const r4 = makeReadyRun(45, false);
  r4.pull.state = 'closed';
  r4.pull.merged = true;
  await expect(engine.mergeRun('alice', r4.run.id, {
    requestId: 'm-already-merged', method: 'squash', expectedHeadSha: r4.pull.headSha,
  })).resolves.toEqual({ status: 'merged' });

  const r5 = makeReadyRun(46, false);
  r5.pull.state = 'closed';
  r5.pull.merged = false;
  await expect(engine.mergeRun('alice', r5.run.id, {
    requestId: 'm-closed', method: 'squash', expectedHeadSha: r5.pull.headSha,
  })).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });

  // 6. Stale expectedHeadSha where pull.headSha also diverged from liveStage triggers revalidate + PULL_HEAD_CHANGED.
  const r6 = makeReadyRun(47, false);
  const oldSha = r6.pull.headSha;
  ports.copilot.commit(r6.pull.number, { 'a.ts': 'moved' });
  await expect(engine.mergeRun('alice', r6.run.id, {
    requestId: 'm-moved', method: 'squash', expectedHeadSha: oldSha,
  })).rejects.toMatchObject({ code: 'PULL_HEAD_CHANGED' });
  expect(store.run(r6.run.id)?.state).toBe('resolving_conflicts');

  // 7. After mark_ready, head SHA changes (PULL_HEAD_CHANGED) or PR closes (ACTION_UNAVAILABLE).
  const r7 = makeReadyRun(48, true);
  const origMarkReady = ports.github.markReadyForReview;
  vi.spyOn(ports.github, 'markReadyForReview').mockImplementationOnce(async (num) => {
    await origMarkReady(num);
    ports.copilot.commit(num, { 'a.ts': 'post-ready' });
  });
  await expect(engine.mergeRun('alice', r7.run.id, {
    requestId: 'm-post-ready-sha', method: 'squash', expectedHeadSha: r7.pull.headSha,
  })).rejects.toMatchObject({ code: 'PULL_HEAD_CHANGED' });

  const r8 = makeReadyRun(49, true);
  vi.spyOn(ports.github, 'markReadyForReview').mockImplementationOnce(async (num) => {
    await origMarkReady(num);
    r8.pull.state = 'closed';
  });
  await expect(engine.mergeRun('alice', r8.run.id, {
    requestId: 'm-post-ready-closed', method: 'squash', expectedHeadSha: r8.pull.headSha,
  })).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });

  // 8. RunStopping during mergeRun maps to ACTION_UNAVAILABLE; finishMerged failing transition throws ACTION_UNAVAILABLE.
  const r9 = makeReadyRun(50, false);
  const origPull = ports.github.pull;
  vi.spyOn(ports.github, 'pull').mockImplementationOnce(async (num) => {
    store.transition(r9.run.id, ['ready_for_review'], 'stopping');
    return origPull(num);
  });
  await expect(engine.mergeRun('alice', r9.run.id, {
    requestId: 'm-stopping', method: 'squash', expectedHeadSha: r9.pull.headSha,
  })).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });

  const r10 = makeReadyRun(51, false);
  const origMerge = ports.github.mergePull;
  vi.spyOn(ports.github, 'mergePull').mockImplementationOnce(async (num, inp) => {
    store.transition(r10.run.id, ['ready_for_review'], 'failed');
    return origMerge(num, inp);
  });
  await expect(engine.mergeRun('alice', r10.run.id, {
    requestId: 'm-finish-fail', method: 'squash', expectedHeadSha: r10.pull.headSha,
  })).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
});

it('handles visual evidence holds during work, recovery edge cases, and post-ready merge checks', async () => {
  // 1. work() returns early if reviewing transitions the run to VISUAL_EVIDENCE_INVALID.
  {
    const reviewing = vi.fn<Phase>(async (ctx) => {
      ctx.store.transition(ctx.run.id, ['working'], 'needs_attention', {
        attentionCode: 'VISUAL_EVIDENCE_INVALID', attentionNote: 'Missing screenshots.',
      });
    });
    const { store, engine, run } = fixture({ reviewing });
    work(store, run.id, ['ready', 'ready']);
    await engine.refreshRun(run.id);
    expect(store.run(run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'VISUAL_EVIDENCE_INVALID' });
  }

  // 2. work() skips ready pieces whose pull request is closed.
  {
    const { store, ports, engine, run } = fixture();
    work(store, run.id, ['ready', 'ready']);
    const { pullNumber } = ports.copilot.openPull({ closes: 42, files: { 'src/a.ts': 'ok' } });
    const pull = ports.state.pulls[0]!;
    pull.state = 'closed';
    store.updatePiece(run.id, 'p1', { prNumber: pullNumber, prUrl: pull.url, headSha: pull.headSha, headRef: pull.headRef });
    await engine.refreshRun(run.id);
    expect(store.run(run.id)?.state).toBe('ready_for_review');
  }

  // 3. recoverVisual on github_managed without a pull returns cleanly.
  {
    const { db, store, engine, run: factory } = fixture();
    store.transition(factory.id, ['planning'], 'stopped');
    const gh = seedRun(db, store, { workMode: 'github_managed' });
    store.transition(gh.id, ['planning'], 'needs_attention', { attentionCode: 'VISUAL_EVIDENCE_INVALID' });
    await engine.refreshRun(gh.id);
    expect(store.run(gh.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'VISUAL_EVIDENCE_INVALID' });
  }

  // 4. recoverVisual on factory_managed skips closed ready PRs and keeps holding when an in_review posted round lacks evidence.
  {
    const { store, ports, engine, run } = fixture();
    work(store, run.id, ['ready', 'in_review']);
    const p1Pr = ports.copilot.openPull({ closes: 42, files: { 'src/a.ts': 'ok' } });
    const closedPull = ports.state.pulls.find((p) => p.number === p1Pr.pullNumber)!;
    closedPull.state = 'closed';
    store.updatePiece(run.id, 'p1', {
      prNumber: p1Pr.pullNumber, prUrl: closedPull.url, headSha: closedPull.headSha, headRef: closedPull.headRef,
    });
    const p2Pr = ports.copilot.openPull({ closes: 42, files: { 'src/web/Button.svelte': '<button/>' } });
    const openPull = ports.state.pulls.find((p) => p.number === p2Pr.pullNumber)!;
    store.updatePiece(run.id, 'p2', {
      prNumber: p2Pr.pullNumber, prUrl: openPull.url, headSha: openPull.headSha, headRef: openPull.headRef,
    });
    const reviewer = store.addSession({
      runId: run.id, pieceId: 'p2', role: 'reviewer', workMode: 'factory_managed', model: 'gpt-5',
      reasoningEffort: null, sessionId: 'rev-1', headSha: openPull.headSha, pendingTurnId: null,
    });
    const round = store.addRound({ runId: run.id, pieceId: 'p2', headSha: openPull.headSha, reviewerSession: reviewer.id });
    store.updateRound(run.id, 'p2', round.attempt, { state: 'posted' });
    store.transition(run.id, ['working'], 'needs_attention', { attentionCode: 'VISUAL_EVIDENCE_INVALID' });

    await engine.refreshRun(run.id);
    expect(store.run(run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'VISUAL_EVIDENCE_INVALID' });

    openPull.body = '## Before and after\n![Before: old button](https://example.test/old.png)\n![After: new button](https://example.test/new.png)';
    await engine.refreshRun(run.id);
    expect(store.run(run.id)).toMatchObject({ state: 'working', attentionCode: null });
  }

  // 5. mergeRun holds visual evidence if a frontend label appears after markReadyForReview.
  {
    const { db, store, ports, engine, run: factory } = fixture({ githubWatch });
    store.transition(factory.id, ['planning'], 'stopped');
    const gh = seedRun(db, store, { workMode: 'github_managed' });
    const { pullNumber } = ports.copilot.openPull({ closes: 42, files: { 'src/a.ts': 'ok' } });
    const pull = ports.state.pulls[0]!;
    store.setPull(gh.id, { number: pullNumber, url: pull.url, headSha: pull.headSha });
    store.transition(gh.id, ['planning'], 'ready_for_review');
    store.startConflictStage(gh.id, pull.headSha);
    store.updateConflictStage(gh.id, { outcome: 'skipped', expectedHeadSha: pull.headSha });
    const origMarkReady = ports.github.markReadyForReview;
    vi.spyOn(ports.github, 'markReadyForReview').mockImplementationOnce(async (num) => {
      await origMarkReady(num);
      ports.state.issues[0]!.labels = ['frontend'];
    });

    await expect(engine.mergeRun('alice', gh.id, {
      requestId: 'm-visual-after-ready', method: 'squash', expectedHeadSha: pull.headSha,
    })).rejects.toMatchObject({ code: 'ACTION_UNAVAILABLE' });
    expect(store.run(gh.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'VISUAL_EVIDENCE_INVALID' });
    expect(pull.merged).toBe(false);
  }
});

it('automatically triggers one bounded @copilot visual-evidence pass, handles failure/waiting/recheck, and supports manual retry', async () => {
  const { db, clock, store, ports, engine, run: factory } = fixture({ githubWatch, githubPieces, githubConflicts });
  store.transition(factory.id, ['planning'], 'stopped');
  const gh = seedRun(db, store, { workMode: 'github_managed' });
  const { pullNumber, taskId: initialTask } = ports.copilot.openPull({ closes: 42, files: { 'src/web/Button.svelte': '<button/>' } });
  const pull = ports.state.pulls.find((item) => item.number === pullNumber)!;
  store.setPull(gh.id, { number: pullNumber, url: pull.url, headSha: pull.headSha });
  store.transition(gh.id, ['planning'], 'needs_attention', {
    attentionCode: 'VISUAL_EVIDENCE_INVALID', attentionNote: 'Frontend work must include a "## Before and after" section.',
  });

  // 0. While an existing Copilot task is still running on the PR, mention() waits cleanly at active cadence.
  const visualComments = () => ports.state.comments.filter((c) => c.body.includes(`mention:visual-evidence:${pullNumber}:`));
  await engine.refreshRun(gh.id);
  expect(visualComments()).toHaveLength(0);
  expect(store.run(gh.id)?.nextPollAt).toBe(clock.now + pollMs.active);

  // 1. Once the PR is idle, first tick posts one automatic @copilot mention and schedules at active cadence.
  ports.copilot.task(initialTask, 'completed');
  clock.now += pollMs.active;
  await engine.refreshRun(gh.id);
  expect(visualComments()).toHaveLength(1);
  expect(visualComments()[0]!.body).toContain('@copilot ');
  expect(store.activeSession(gh.id, 'resolver', null)?.pendingTurnId).toBe(`mention:visual-evidence:${pullNumber}:1`);
  expect(store.run(gh.id)?.nextPollAt).toBe(clock.now + pollMs.active);

  // 2. While Copilot task runs, engine follows it without posting another comment.
  clock.now += 1_000;
  const taskId = ports.copilot.newTask(pullNumber, 'in_progress');
  clock.now += pollMs.active;
  await engine.refreshRun(gh.id);
  expect(visualComments()).toHaveLength(1);
  expect(store.activeSession(gh.id, 'resolver', null)?.sessionId).toBe(taskId);

  // 3. When Copilot finishes without updating the PR body, session retires and stays parked with no second auto-mention.
  ports.copilot.task(taskId, 'completed');
  clock.now += pollMs.active;
  await engine.refreshRun(gh.id);
  expect(store.activeSession(gh.id, 'resolver', null)).toBeUndefined();
  expect(store.run(gh.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'VISUAL_EVIDENCE_INVALID' });
  expect(store.run(gh.id)?.attentionNote).toContain('Copilot finished without valid before/after screenshots');
  // Another tick does NOT post a second automatic mention and uses parked cadence.
  clock.now += pollMs.parked;
  await engine.refreshRun(gh.id);
  expect(visualComments()).toHaveLength(1);

  // 4. Manual retry reserves :2; if Copilot enters waiting_for_user, session retires with waiting note.
  store.addSession({
    runId: gh.id, pieceId: null, role: 'resolver', workMode: 'github_managed', model: 'auto',
    reasoningEffort: null, sessionId: null, headSha: pull.headSha, pendingTurnId: `mention:visual-evidence:${pullNumber}:2`,
  });
  await engine.refreshRun(gh.id);
  expect(visualComments()).toHaveLength(2);
  clock.now += 1_000;
  const task2 = ports.copilot.newTask(pullNumber, 'waiting_for_user');
  clock.now += pollMs.active;
  await engine.refreshRun(gh.id);
  expect(store.activeSession(gh.id, 'resolver', null)).toBeUndefined();
  expect(store.run(gh.id)?.attentionNote).toContain('waiting for input');

  // 5. Manual retry :3 fails on provider task failure -> retires with failure note.
  ports.copilot.task(task2, 'completed');
  store.addSession({
    runId: gh.id, pieceId: null, role: 'resolver', workMode: 'github_managed', model: 'auto',
    reasoningEffort: null, sessionId: null, headSha: pull.headSha, pendingTurnId: `mention:visual-evidence:${pullNumber}:3`,
  });
  await engine.refreshRun(gh.id);
  expect(visualComments()).toHaveLength(3);
  clock.now += 1_000;
  ports.copilot.newTask(pullNumber, 'failed');
  clock.now += pollMs.active;
  await engine.refreshRun(gh.id);
  expect(store.activeSession(gh.id, 'resolver', null)).toBeUndefined();
  expect(store.run(gh.id)?.attentionNote).toContain('Copilot failed');

  // 6. Manual retry :4 waits while another PR session runs, then posts, tracks progress/cost, and resumes on completion.
  const otherTask = ports.copilot.newTask(pullNumber, 'in_progress');
  store.addSession({
    runId: gh.id, pieceId: null, role: 'resolver', workMode: 'github_managed', model: 'auto',
    reasoningEffort: null, sessionId: null, headSha: pull.headSha, pendingTurnId: `mention:visual-evidence:${pullNumber}:4`,
  });
  await engine.refreshRun(gh.id);
  // Must keep the reserved :4 session alive while another task is running (finding #1).
  expect(visualComments()).toHaveLength(3);
  expect(store.activeSession(gh.id, 'resolver', null)?.pendingTurnId).toBe(`mention:visual-evidence:${pullNumber}:4`);

  ports.copilot.task(otherTask, 'completed');
  clock.now += pollMs.active;
  await engine.refreshRun(gh.id);
  expect(visualComments()).toHaveLength(4);
  const s4Id = store.activeSession(gh.id, 'resolver', null)!.id;
  clock.now += 1_000;
  const task4 = ports.copilot.newTask(pullNumber, 'in_progress');
  ports.state.tasks.find((t) => t.id === task4)!.usage = { aiCredits: 2.5, premiumRequests: null };
  // Updating PR body while Copilot is still in_progress must NOT prematurely retire or transition (finding #3).
  pull.body = '## Before and after\n![Before: old button](https://example.test/old.png)\n![After: new button](https://example.test/new.png)';
  clock.now += pollMs.active;
  await engine.refreshRun(gh.id);
  expect(store.activeSession(gh.id, 'resolver', null)?.id).toBe(s4Id);
  expect(store.run(gh.id)?.state).toBe('needs_attention');

  // Once Copilot finishes, progressOf captures sessionId/usage, retires the session, and resumes to working.
  ports.copilot.task(task4, 'completed');
  clock.now += pollMs.active;
  await engine.refreshRun(gh.id);
  expect(store.activeSession(gh.id, 'resolver', null)).toBeUndefined();
  expect(store.sessions(gh.id).find((s) => s.id === s4Id)).toMatchObject({
    sessionId: task4, providerState: 'completed', usage: { aiCredits: 2.5, premiumRequests: null },
  });
  expect(store.run(gh.id)).toMatchObject({ state: 'working', attentionCode: null });

  // 7. Refused createComment on automatic pass retires cleanly and parks with a note;
  //    rate-limited createComment preserves Retry-After (finding #4);
  //    uncertain createComment does NOT invoke progressOf (finding #2);
  //    externally merged PR retires any active visual session (finding #5).
  store.transition(gh.id, ['working'], 'completed');
  const ghRefused = seedRun(db, store, { workMode: 'github_managed' });
  const { pullNumber: pr2, taskId: t2 } = ports.copilot.openPull({ closes: 42, files: { 'src/web/App.svelte': '<main/>' } });
  ports.copilot.task(t2, 'completed');
  const pull2 = ports.state.pulls.find((item) => item.number === pr2)!;
  store.setPull(ghRefused.id, { number: pr2, url: pull2.url, headSha: pull2.headSha });
  store.transition(ghRefused.id, ['planning'], 'needs_attention', {
    attentionCode: 'VISUAL_EVIDENCE_INVALID', attentionNote: 'Missing screenshots.',
  });
  ports.fault('github.createComment', 'rate_limit');
  await engine.refreshRun(ghRefused.id);
  // Preserves fake-ports' 5s Retry-After instead of overwriting with pollMs.active (30s).
  expect(store.run(ghRefused.id)?.nextPollAt).toBe(clock.now + 5_000);

  ports.fault('github.createComment', 'refuse', 'INVALID_REQUEST');
  await engine.refreshRun(ghRefused.id);
  expect(store.activeSession(ghRefused.id, 'resolver', null)).toBeUndefined();
  expect(store.run(ghRefused.id)?.attentionNote).toContain('Could not request Copilot');

  // Uncertain effect within reconcileDelayMs keeps session pending without calling progressOf.
  const uncertainSession = store.addSession({
    runId: ghRefused.id, pieceId: null, role: 'resolver', workMode: 'github_managed', model: 'auto',
    reasoningEffort: null, sessionId: null, headSha: pull2.headSha, pendingTurnId: `mention:visual-evidence:${pr2}:2`,
  });
  ports.fault('github.createComment', 'lose');
  await engine.refreshRun(ghRefused.id);
  const tasksSpy = vi.spyOn(ports.tasks, 'tasksSince');
  clock.now += 1_000;
  await engine.refreshRun(ghRefused.id);
  expect(tasksSpy).not.toHaveBeenCalled();
  expect(store.activeSession(ghRefused.id, 'resolver', null)?.id).toBe(uncertainSession.id);

  // Externally merging the PR retires the active visual session cleanly instead of leaving it active forever.
  Object.assign(pull2, { state: 'closed', merged: true });
  await engine.refreshRun(ghRefused.id);
  expect(store.activeSession(ghRefused.id, 'resolver', null)).toBeUndefined();
  expect(store.run(ghRefused.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'VISUAL_EVIDENCE_INVALID' });
});

it('immediately unblocks held VISUAL_EVIDENCE_INVALID runs without posting @copilot when visualEvidenceEnabled is false', async () => {
  const db = new SQLite(':memory:');
  databases.push(db);
  db.pragma('foreign_keys=ON');
  migrate(db);
  const clock = { now: 1_000_000 };
  const store = createRunStore(db, () => clock.now);
  const effects = createRunEffects(db, () => clock.now);
  const ports = createFakePorts();
  ports.state.now = () => clock.now;
  let visualEnabled = false;
  const engine = createRunEngine({
    store, effects, access: { open: async () => ports }, now: () => clock.now,
    visualEvidenceEnabled: () => visualEnabled,
    phases: { githubWatch },
  });

  // 1. github_managed run held on VISUAL_EVIDENCE_INVALID with an active visual session unblocks immediately.
  const gh = seedRun(db, store, { workMode: 'github_managed' });
  const { pullNumber, taskId } = ports.copilot.openPull({ closes: 42, files: { 'src/web/Button.svelte': '<button/>' } });
  ports.copilot.task(taskId, 'completed');
  const pull = ports.state.pulls.find((p) => p.number === pullNumber)!;
  store.setPull(gh.id, { number: pullNumber, url: pull.url, headSha: pull.headSha });
  store.transition(gh.id, ['planning'], 'needs_attention', {
    attentionCode: 'VISUAL_EVIDENCE_INVALID', attentionNote: 'Missing screenshots.',
  });
  store.addSession({
    runId: gh.id, pieceId: null, role: 'resolver', workMode: 'github_managed', model: 'auto',
    reasoningEffort: null, sessionId: null, headSha: pull.headSha, pendingTurnId: `mention:visual-evidence:${pullNumber}:1`,
  });

  await engine.refreshRun(gh.id);
  expect(store.activeSession(gh.id, 'resolver', null)).toBeUndefined();
  expect(store.run(gh.id)).toMatchObject({ state: 'working', attentionCode: null, attentionNote: null });
  expect(store.activity(gh.id, 10).map(({ label }) => label)).toContain('Visual evidence check disabled');
  expect(ports.state.comments).toHaveLength(0);

  // 2. factory_managed run held on VISUAL_EVIDENCE_INVALID unblocks immediately without checking PRs.
  ports.state.issues.push({
    number: 43, id: '100043', url: 'https://github.com/org/repo/issues/43', state: 'open',
    title: 'UI fix', body: '', assigneeLogins: [], authorLogin: 'alice', createdAt: 0,
    subIssueIds: [], blockedByIds: [], assignment: null,
  });
  const factory = seedRun(db, store, { workMode: 'factory_managed', parentIssueNumber: 43 });
  work(store, factory.id, ['ready', 'ready']);
  store.transition(factory.id, ['working'], 'needs_attention', {
    attentionCode: 'VISUAL_EVIDENCE_INVALID', attentionNote: 'Missing screenshots.',
  });
  const pullSpy = vi.spyOn(ports.github, 'pull');
  await engine.refreshRun(factory.id);
  expect(store.run(factory.id)).toMatchObject({ state: 'working', attentionCode: null, attentionNote: null });
  expect(pullSpy).not.toHaveBeenCalled();

  visualEnabled = true;
  expect(visualEnabled).toBe(true);
});
