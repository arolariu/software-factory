import type SQLite from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { openMigratedTestDb } from '../../../../core/persistence/test-db.test-helper.js';
import { RECONCILE_DELAY_MS } from '../../constants.js';
import { createRunEffects } from '../../store/run-effects.js';
import { createRunStore, type NewRun } from '../../store/store.js';
import { createEffectsRunner, RunStopping } from '../../effects-runner.js';
import { createFakePorts, seedRun } from '../../fake-ports.test-helper.js';
import { marker } from '../../instructions/shared-instructions.js';
import { planProblemNote, validatePlanDocuments } from '../../instructions/plan-v2.js';
import type { PhaseContext } from '../../phase.js';
import { RunAccessLost, type Plan, type RefreshOutcome } from '../../types.js';
import { takeUpMs } from './copilot-sessions.js';
import * as ghInstructions from './instructions.js';
import { renderGitHubInstruction, type GitHubInstructionSpec } from './instructions.js';
import { githubPlanning } from './planning.js';
import * as domainTelemetry from '../../../../core/telemetry/domain.js';

const databases: SQLite.Database[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const db of databases.splice(0)) db.close();
});

const fence = '```';
const plan: Plan = {
  schemaVersion: 2,
  issueNumber: 42,
  summary: 'Stream rows, then page them.',
  goal: 'Stream CSV rows incrementally and expose paged results.',
  nonGoals: ['No portal UI changes.'],
  constraints: ['Keep existing API routes backward compatible.'],
  risks: [{ risk: 'Backpressure stalls.', mitigation: 'Test slow consumers.' }],
  pieces: [
    {
      id: 'p1', title: 'Stream rows', scope: 'Yield rows one at a time.',
      targetPaths: ['src/rows.ts', 'src/rows.test.ts'],
      acceptanceChecks: ['Memory stays flat'],
      verification: ['npx vitest run src/rows.test.ts'],
      dependsOn: [],
      visualEvidenceRequired: false,
    },
    {
      id: 'p2', title: 'Page results', scope: 'Return 100 rows a page.',
      targetPaths: ['src/pages.ts', 'src/pages.test.ts'],
      acceptanceChecks: ['Pages hold 100 rows'],
      verification: ['npx vitest run src/pages.test.ts'],
      dependsOn: ['p1'],
      visualEvidenceRequired: false,
    },
  ],
};
const revised: Plan = { ...plan, summary: 'Stream rows; leave paging for later.', pieces: plan.pieces.slice(0, 1) };
const planPath = 'docs/plans/issue-42/plan.md';
const adrPath = 'docs/plans/issue-42/adr.md';
const planBody = [
  '# Specification',
  '## Problem',
  'Imports time out.',
  '## Goals',
  'Stream rows.',
  '## Non-goals',
  'No UI.',
  '## Approach',
  `${fence}mermaid\nflowchart LR\n  A --> B\n${fence}`,
  '## Risks',
  'Backpressure.',
  '## Pieces',
  'Pieces below.',
].join('\n\n');
const planDocument = (block: unknown) => `${planBody}\n\n${fence}json\n${JSON.stringify(block)}\n${fence}\n`;
const adr = [
  '# Decision',
  '## Context',
  'Imports buffer all rows.',
  '## Decision',
  'Stream the rows, then page them.',
  '## Alternatives considered',
  'Larger heap.',
  '## Consequences',
  'Flat memory.',
].join('\n\n');
const documents = { [planPath]: planDocument(plan), [adrPath]: adr };
const renderText = (spec: GitHubInstructionSpec) => {
  const result = renderGitHubInstruction(spec);
  if (!result.ok) throw new Error('Expected rendered instruction to fit');
  return result.text;
};
const taskUrl = (id: string) => `https://github.com/org/repo/copilot/tasks/${id}`;
// What the run's activity says while a request waits for a Copilot session on the pull request.
const runningNote = 'Waiting for the Copilot session on the pull request to finish before asking again.';
const waitingNote = 'A Copilot session on the pull request is waiting for you on GitHub. Factory asks again once it ends.';

// A GitHub-managed run of issue #42, planning. The first pull request that Copilot opens is #43.
function fixture(patch: Partial<NewRun> = {}, options: { visualEvidenceEnabled?: boolean } = {}) {
  const db = openMigratedTestDb();
  databases.push(db);
  const clock = { now: 1_000_000 };
  const now = () => clock.now;
  const store = createRunStore(db, now);
  const effects = createRunEffects(db, now);
  const ports = createFakePorts();
  ports.state.now = now;
  const run = seedRun(db, store, { workMode: 'github_managed', ...patch });
  const runner = createEffectsRunner({ effects, store, now });
  const ctx = (): PhaseContext => ({
    run: store.run(run.id)!, ports, store, effects: runner, now, newId: () => 'unused', signal: undefined,
    ...(options.visualEvidenceEnabled !== undefined && { visualEvidenceEnabled: options.visualEvidenceEnabled }),
  });
  const tick = () => githubPlanning(ctx());
  const current = () => store.run(run.id)!;
  const planner = () => store.activeSession(run.id, 'planner', null);
  const issue = () => ports.state.issues.find(({ number }) => number === 42)!;
  const task = (id: string) => ports.state.tasks.find((candidate) => candidate.id === id)!;
  const head = () => ports.state.pulls.find(({ number }) => number === 43)!.headSha;
  // The bodies of the comments posted under a subject.
  const posted = (subject: string) =>
    ports.state.comments.filter(({ body }) => body.endsWith(marker(run.id, subject))).map(({ body }) => body);
  // The run's notes, latest first.
  const notes = () => store.activity(run.id, 50).filter(({ kind }) => kind === 'note');
  const open = (files: Record<string, string> = documents) => ports.copilot.openPull({ closes: 42, files }).taskId;

  // Copilot, once assigned, opens its draft pull request #43 holding `files`, and the run finds it. Returns the task.
  async function opened(files: Record<string, string> = documents): Promise<string> {
    await tick();
    clock.now += 60_000;
    const taskId = open(files);
    await tick();
    return taskId;
  }
  // The planner's session then ends, and the run reads the plan.
  async function planned(files: Record<string, string> = documents): Promise<string> {
    const taskId = await opened(files);
    clock.now += 120_000;
    ports.copilot.task(taskId, 'idle');
    await tick();
    return taskId;
  }
  // A session for the latest request works in the task, commits any `changes` (null deletes a file), and ends.
  async function work(taskId: string, changes?: Record<string, string | null>): Promise<void> {
    clock.now += 30_000;
    ports.copilot.task(taskId, 'in_progress');
    await tick();
    clock.now += 60_000;
    if (changes !== undefined) ports.copilot.commit(43, changes);
    ports.copilot.task(taskId, 'idle');
    await tick();
  }
  // What the run commands record for the developer's Request changes and Retry planning.
  function requestChanges(feedback: string) {
    store.decideRevision(run.id, store.revisions(run.id).length, 'request_changes', feedback);
    store.transition(run.id, ['awaiting_approval'], 'planning', { pendingFeedback: feedback });
  }
  function retryPlanning() {
    store.transition(run.id, ['needs_attention'], 'planning', { attentionCode: null, attentionNote: null, planCorrectionUsed: false });
  }
  return {
    db, clock, effects, ports, run, runner, store, ctx, tick, current, planner, issue, task, head, posted, notes, open, opened,
    planned, work, requestChanges, retryPlanning,
  };
}

function cachedRun(outcome: RefreshOutcome, branch = 'main') {
  const f = fixture({ defaultBranch: branch });
  f.ports.state.repository.defaultBranch = branch;
  const refresh = vi.fn(async () => {
    f.ports.calls.push('refresh');
    return outcome;
  });
  const check = vi.fn(() => {});
  const ctx = () => ({ ...f.ctx(), ports: { ...f.ports, planning: { refresh, check } } });
  return { ...f, ctx, tick: () => githubPlanning(ctx()), refresh, check };
}

it('refreshes before assignment, never pins a cloud SHA, and records moving PR tips separately', async () => {
  const source = { branch: 'trunk', sha: 'a'.repeat(40), verifiedAt: 900_000 };
  const f = cachedRun({ kind: 'fresh', source }, 'trunk');
  const assign = f.ports.github.assignCopilot;
  const observation = { ...source, source: 'cache', quality: 'fresh', reason: null };
  f.ports.github.assignCopilot = async (number, input) => {
    expect(f.current().planningBase).toEqual(observation);
    expect(input).toEqual({ baseBranch: 'trunk', model: 'gpt-5', instructions: expect.any(String) });
    expect(input.instructions).not.toContain(source.sha);
    await assign(number, input);
  };
  await f.tick();
  expect(f.ports.calls).toEqual(['refresh', 'github.repository', 'github.issue', 'github.assignCopilot']);
  expect(f.planner()?.headSha).toBeNull();
  expect(f.effects.find(f.run.id, 'assign_copilot', 'assign:plan:1')?.state).toBe('confirmed');
  f.clock.now += 15_000;
  f.open();
  const pull = f.ports.state.pulls[0]!;
  pull.baseSha = 'b'.repeat(40);
  await f.tick();
  expect(f.current().planningBase).toEqual({ ...observation,
    pullBase: { source: 'github_pr_base', branch: 'trunk', sha: pull.baseSha, verifiedAt: f.clock.now },
  });
  const first = f.current().planningBase;
  f.clock.now += 15_000;
  await f.tick();
  expect(f.current().planningBase).toEqual(first);
  pull.baseSha = 'c'.repeat(40);
  await f.tick();
  expect(f.current().planningBase).toEqual({ ...observation,
    pullBase: { source: 'github_pr_base', branch: 'trunk', sha: pull.baseSha, verifiedAt: f.clock.now },
  });
  expect(f.refresh).toHaveBeenCalledOnce();
});

it('does not refresh or repeat a lost assignment while it is uncertain or once reconciled', async () => {
  const source = { branch: 'main', sha: 'a'.repeat(40), verifiedAt: 1 };
  const f = cachedRun({ kind: 'stale', source, reason: 'PROVIDER_UNAVAILABLE' });
  f.ports.fault('github.assignCopilot', 'lose');
  await f.tick();
  expect(f.current().planningBase).toEqual({ ...source, source: 'cache', quality: 'stale', reason: 'PROVIDER_UNAVAILABLE' });
  expect(f.effects.find(f.run.id, 'assign_copilot', 'assign:plan:1')?.state).toBe('uncertain');
  await f.tick();
  f.clock.now += RECONCILE_DELAY_MS;
  await f.runner.settle(f.ctx());
  await f.tick();
  expect(f.refresh).toHaveBeenCalledOnce();
  expect(f.ports.calls.filter(call => call === 'github.assignCopilot')).toHaveLength(1);
  expect(f.ports.calls).not.toContain('github.unassignCopilot');
  expect(f.effects.find(f.run.id, 'assign_copilot', 'assign:plan:1')?.state).toBe('confirmed');
});

it('verifies GitHub live if the cache is unavailable and holds when no matching branch can be verified', async () => {
  const f = cachedRun({ kind: 'unavailable', reason: 'CACHE_FULL' });
  f.ports.state.branchHeads.set('main', 'd'.repeat(40));
  await f.tick();
  expect(f.current().planningBase).toEqual({
    quality: 'fresh', source: 'origin', branch: 'main', sha: 'd'.repeat(40), verifiedAt: f.clock.now, reason: 'CACHE_FULL',
  });
  expect(f.issue().assignment?.baseBranch).toBe('main');
  for (const reason of ['FETCH_FAILED', 'SOURCE_CHANGED'] as const) {
    const missing = cachedRun({ kind: 'unavailable', reason });
    if (reason === 'FETCH_FAILED') missing.ports.state.branchHeads.clear();
    await missing.tick();
    expect(missing.current()).toMatchObject({ state: 'needs_attention', attentionCode: 'PLANNING_FAILED' });
    expect(missing.issue().assignment).toBeNull();
    expect(missing.planner()).toBeUndefined();
  }
});

it('checks the live admitted branch instead of assigning from a stale copy of the former default', async () => {
  const old = { branch: 'main', sha: 'a'.repeat(40), verifiedAt: 1 };
  const f = cachedRun({ kind: 'stale', source: old, reason: 'NETWORK' }, 'trunk');
  f.ports.state.branchHeads.set('trunk', 'b'.repeat(40));
  await f.tick();
  expect(f.issue().assignment?.baseBranch).toBe('trunk');
  expect(f.current().planningBase).toEqual({
    quality: 'fresh', source: 'origin', branch: 'trunk', sha: 'b'.repeat(40), verifiedAt: f.clock.now, reason: 'NETWORK',
  });
});

it('does not let an old cache bypass a provider outage, a closed issue, repository replacement or a changed default', async () => {
  const old = { kind: 'stale', source: { branch: 'main', sha: 'a'.repeat(40), verifiedAt: 1 }, reason: 'NETWORK' } as const;
  const outage = cachedRun(old);
  outage.ports.fault('github.repository', 'lose');
  await expect(outage.tick()).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  const closed = cachedRun(old);
  closed.issue().state = 'closed';
  await closed.tick();
  expect(closed.current().state).toBe('needs_attention');
  const replaced = cachedRun(old);
  replaced.ports.state.repository.id = '8';
  await expect(replaced.tick()).rejects.toMatchObject({ code: 'TARGET_GONE' });
  const moved = cachedRun(old);
  moved.ports.state.repository.defaultBranch = 'stable';
  await moved.tick();
  expect(moved.current()).toMatchObject({ state: 'needs_attention', defaultBranch: 'main', attentionNote: expect.stringMatching(/default branch/i) });
  for (const f of [outage, closed, replaced, moved]) {
    expect(f.issue().assignment).toBeNull();
    expect(f.current().planningBase).toBeUndefined();
    expect(f.effects.all(f.run.id)).toEqual([]);
  }
});

it.each(['stop', 'epoch', 'generation', 'access'])('prevents all assignment effects on %s during refresh', async change => {
  const f = cachedRun({ kind: 'unavailable', reason: 'CACHE_FULL' });
  f.issue().assigneeLogins = ['Copilot'];
  f.refresh.mockImplementationOnce(async () => {
    if (change === 'stop') f.store.transition(f.run.id, ['planning'], 'stopping');
    if (change === 'epoch') f.db.prepare('UPDATE runs SET ownership_epoch=2 WHERE id=?').run(f.run.id);
    if (change === 'generation') f.store.advanceGeneration(f.run.id, 2);
    if (change === 'access') f.check.mockImplementation(() => { throw new RunAccessLost('ACCESS_LOST'); });
    return { kind: 'unavailable', reason: 'NETWORK' };
  });
  await expect(f.tick()).rejects.toBeInstanceOf(change === 'access' ? RunAccessLost : RunStopping);
  expect(f.planner()).toBeUndefined();
  expect(f.effects.all(f.run.id)).toEqual([]);
  expect(f.current().planningBase).toBeUndefined();
  expect(f.issue().assigneeLogins).toEqual(['Copilot']);
});

it('checks access again between unassignment and assigning a new planner', async () => {
  const f = cachedRun({ kind: 'unavailable', reason: 'CACHE_FULL' });
  f.issue().assigneeLogins = ['Copilot'];
  const unassign = f.ports.github.unassignCopilot;
  f.ports.github.unassignCopilot = async number => {
    await unassign(number);
    f.check.mockImplementation(() => { throw new RunAccessLost('ACCESS_LOST'); });
  };
  await expect(f.tick()).rejects.toBeInstanceOf(RunAccessLost);
  expect(f.effects.find(f.run.id, 'unassign_copilot', 'unassign:plan:1')?.state).toBe('confirmed');
  expect(f.effects.find(f.run.id, 'assign_copilot', 'assign:plan:1')).toBeUndefined();
});

it("assigns Copilot to the parent issue with the planner's instructions and model", async () => {
  const { effects, ports, run, tick, planner, issue } = fixture({ planner: { model: 'claude-sonnet-4', reasoningEffort: null } });
  await tick();
  expect(issue().assignment).toEqual({
    baseBranch: 'main',
    instructions: renderText({
      pass: 'planner_assignment', issueNumber: 42, baseBranch: 'main', visualEvidence: true, customInstructions: null,
    }),
    model: 'claude-sonnet-4',
  });
  expect(effects.find(run.id, 'assign_copilot', 'assign:plan:1')).toMatchObject({
    pieceId: null, state: 'confirmed', providerRef: 'copilot',
  });
  expect(effects.find(run.id, 'unassign_copilot', 'unassign:plan:1')).toBeUndefined();
  expect(ports.calls).toEqual(['github.issue', 'github.assignCopilot']);
  expect(planner()).toMatchObject({
    role: 'planner', pieceId: null, workMode: 'github_managed', model: 'claude-sonnet-4', sessionId: null, headSha: null,
    pendingTurnId: 'assign:plan:1',
  });
});

it("adds persisted custom instructions to Copilot's assignment", async () => {
  const customInstructions = 'Use a cursor-keyset design.';
  const { tick, issue } = fixture({ customInstructions });
  await tick();
  expect(issue().assignment?.instructions).toBe(renderText({
    pass: 'planner_assignment', issueNumber: 42, baseBranch: 'main', visualEvidence: true, customInstructions,
  }));
});

it('unassigns Copilot first when it is already assigned', async () => {
  const { effects, ports, run, tick, issue } = fixture();
  issue().assigneeLogins = ['alice', 'copilot-swe-agent[bot]'];
  await tick();
  expect(ports.calls).toEqual(['github.issue', 'github.unassignCopilot', 'github.assignCopilot']);
  expect(effects.find(run.id, 'unassign_copilot', 'unassign:plan:1')).toMatchObject({
    pieceId: null, state: 'confirmed', providerRef: 'unassigned',
  });
  expect(effects.find(run.id, 'assign_copilot', 'assign:plan:1')).toMatchObject({ state: 'confirmed' });
  expect(issue().assigneeLogins).toEqual(['alice', 'Copilot']);
});

it('assigns Copilot only once its unassignment is confirmed', async () => {
  const { clock, ctx, effects, ports, run, runner, tick, issue } = fixture();
  issue().assigneeLogins = ['Copilot'];
  // The unassignment lands, but its response is lost: the run waits, though Copilot is no longer assigned.
  ports.fault('github.unassignCopilot', 'lose');
  await tick();
  clock.now += 1_000;
  await tick();
  expect(effects.find(run.id, 'unassign_copilot', 'unassign:plan:1')).toMatchObject({ state: 'uncertain' });
  // Reconciliation confirms it, and the next tick assigns Copilot.
  clock.now += RECONCILE_DELAY_MS;
  await expect(runner.settle(ctx())).resolves.toEqual([]);
  await tick();
  expect(ports.calls).toEqual(['github.issue', 'github.unassignCopilot', 'github.issue', 'github.assignCopilot']);
  expect(effects.find(run.id, 'assign_copilot', 'assign:plan:1')).toMatchObject({ state: 'confirmed' });
  expect(issue().assigneeLogins).toEqual(['Copilot']);
});

it("never unassigns Copilot from the run's own assignment", async () => {
  const { clock, ctx, effects, ports, run, runner, tick, issue } = fixture();
  // The assignment lands, but its response is lost: Copilot is among the assignees while the assignment is uncertain.
  ports.fault('github.assignCopilot', 'lose');
  await tick();
  clock.now += 1_000;
  await tick();
  expect(effects.find(run.id, 'assign_copilot', 'assign:plan:1')).toMatchObject({ state: 'uncertain' });
  // Reconciliation confirms it, and later ticks look for Copilot's pull request.
  clock.now += RECONCILE_DELAY_MS;
  await expect(runner.settle(ctx())).resolves.toEqual([]);
  await tick();
  clock.now += 30_000;
  await tick();
  expect(ports.calls).toEqual(['github.issue', 'github.assignCopilot', 'github.issue', 'tasks.tasksSince', 'tasks.tasksSince']);
  expect(effects.find(run.id, 'unassign_copilot', 'unassign:plan:1')).toBeUndefined();
  expect(issue().assignment).toEqual({
    baseBranch: 'main',
    instructions: renderText({
      pass: 'planner_assignment', issueNumber: 42, baseBranch: 'main', visualEvidence: true, customInstructions: null,
    }),
    model: 'gpt-5',
  });
});

it("finds Copilot's pull request and records it on the run", async () => {
  const { clock, ports, tick, current, planner, open, task, head } = fixture();
  await tick();
  clock.now += 60_000;
  const taskId = open();
  // GitHub's clock runs behind ours, so it dates the task before the assignment.
  task(taskId).createdAt -= 120_000;
  // Reading the session then fails, but the pull request and its task are already recorded.
  ports.fault('tasks.task', 'lose');
  await expect(tick()).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  expect(current()).toMatchObject({
    state: 'planning', pull: { number: 43, url: 'https://github.com/org/repo/pull/43', headSha: head() },
  });
  expect(planner()).toMatchObject({
    pendingTurnId: 'assign:plan:1', sessionId: taskId, sessionUrl: taskUrl(taskId), providerState: null,
  });
  // The next tick follows the task's session.
  clock.now += 30_000;
  await tick();
  expect(planner()).toMatchObject({ sessionId: taskId, providerState: 'in_progress', observedAt: clock.now });
});

it("ignores pull requests that don't close the parent issue or belong to another requester", async () => {
  const { clock, ports, tick, current, planner, open, task } = fixture();
  await tick();
  clock.now += 60_000;
  // Copilot works for the requester on another issue (#43) and for someone else on this one (#44). This issue's other pull
  // requests come from another repository (#45) or were closed (#46), and one that GitHub no longer returns (#99).
  ports.copilot.openPull({ closes: 7, files: { 'src/other.ts': 'export {};' } });
  const stranger = open();
  task(stranger).creatorId = '99';
  open();
  ports.state.pulls[2]!.headRepoId = '8';
  task(open()).pullNumbers.unshift(99);
  ports.state.pulls[3]!.state = 'closed';
  // The listing isn't trusted to hold only the requester's tasks.
  const listed = ports.tasks.tasksSince;
  vi.spyOn(ports.tasks, 'tasksSince')
    .mockImplementation(async (creatorId, since) => [...await listed(creatorId, since), task(stranger)]);
  await tick();
  expect(current().pull).toBeNull();
  expect(planner()).toMatchObject({ sessionId: null });

  clock.now += 60_000;
  const taskId = open();
  await tick();
  expect(current().pull).toMatchObject({ number: 47 });
  expect(planner()).toMatchObject({ sessionId: taskId });
});

it("takes the newest task's pull request when several close the parent issue", async () => {
  const { clock, tick, current, planner, open } = fixture();
  // One of the requester's tasks opened a pull request for the issue a minute before the assignment; Copilot's follows it.
  open();
  clock.now += 60_000;
  await tick();
  clock.now += 60_000;
  const taskId = open();
  await tick();
  expect(current().pull).toMatchObject({ number: 44 });
  expect(planner()).toMatchObject({ sessionId: taskId });
});

it('never adopts a pull request that an earlier run recorded', async () => {
  const { db, clock, ctx, ports, run, store, opened } = fixture();
  // An earlier run of the issue recorded Copilot's pull request #43 and was stopped. The pull request stays open.
  await opened();
  store.transition(run.id, ['planning'], 'stopped');
  // A minute later the developer starts a new run of the issue. Its discovery lists the earlier run's task, two minutes old.
  clock.now += 60_000;
  const next = seedRun(db, store, { workMode: 'github_managed' });
  const tick = () => githubPlanning({ ...ctx(), run: store.run(next.id)! });
  await tick();
  clock.now += 60_000;
  await tick();
  expect(store.run(next.id)?.pull).toBeNull();

  // Copilot opens pull request #44 for the new assignment, and the new run records that one.
  clock.now += 60_000;
  const taskId = ports.copilot.openPull({ closes: 42, files: documents }).taskId;
  await tick();
  expect(store.run(next.id)?.pull).toMatchObject({ number: 44 });
  expect(store.activeSession(next.id, 'planner', null)).toMatchObject({ sessionId: taskId });
  expect(store.run(run.id)?.pull).toMatchObject({ number: 43 });
});

it('holds the run when no pull request appears within 10 minutes, and assigns Copilot again on retry', async () => {
  const { clock, effects, ports, run, store, tick, current, planner, retryPlanning } = fixture();
  await tick();
  const assigned = planner()!;
  clock.now += takeUpMs - 1;
  await tick();
  expect(current().state).toBe('planning');
  clock.now += 1;
  await tick();
  expect(current()).toMatchObject({
    state: 'needs_attention', attentionCode: 'PLANNING_FAILED', attentionNote: "Copilot's pull request wasn't found.",
  });
  expect(store.sessions(run.id)).toEqual([{ ...assigned, active: false, pendingTurnId: null, updatedAt: clock.now }]);

  // Retry planning asks under the next attempt's subjects. Copilot is still assigned, so it is unassigned first.
  retryPlanning();
  ports.calls.splice(0);
  await tick();
  expect(ports.calls).toEqual(['github.issue', 'github.unassignCopilot', 'github.assignCopilot']);
  expect(effects.find(run.id, 'unassign_copilot', 'unassign:plan:2')).toMatchObject({ state: 'confirmed' });
  expect(effects.find(run.id, 'assign_copilot', 'assign:plan:2')).toMatchObject({ state: 'confirmed' });
  expect(planner()).toMatchObject({ pendingTurnId: 'assign:plan:2' });
});

it('reads a valid plan as the next revision at its head', async () => {
  const { clock, ports, run, store, tick, current, planner, opened } = fixture();
  // Copilot opens its pull request with the ADR, then commits the plan.
  const taskId = await opened({ [adrPath]: adr });
  clock.now += 60_000;
  const headSha = ports.copilot.commit(43, { [planPath]: planDocument(plan) });
  ports.copilot.task(taskId, 'idle');
  await tick();
  expect(store.revisions(run.id)).toEqual([{
    runId: run.id, revision: 1, plan, headSha, outsideFiles: 0, decision: null, feedback: null, decidedAt: null,
    createdAt: clock.now,
  }]);
  expect(current()).toMatchObject({ state: 'awaiting_approval', attentionCode: null, pull: { number: 43, headSha } });
  expect(planner()).toBeUndefined();
});

it('counts the files the pull request changes outside the plan documents', async () => {
  const { run, store, current, planned } = fixture();
  await planned({ ...documents, 'src/rows.ts': 'export const rows = [];' });
  expect(store.revisions(run.id)).toEqual([expect.objectContaining({ revision: 1, plan, outsideFiles: 1 })]);
  expect(current().state).toBe('awaiting_approval');
});

it('asks Copilot once to fix a missing or invalid plan, then holds it', async () => {
  const { ports, run, store, current, planner, planned, posted, work, head } = fixture();
  const taskId = await planned({ [adrPath]: adr });
  const subject = 'mention:plan-fix:2';
  const missingRead = validatePlanDocuments({
    planText: null, adrText: adr, expectedIssueNumber: 42, planDirectory: 'docs/plans/issue-42',
  });
  expect(missingRead.ok).toBe(false);
  expect(posted(subject)).toEqual([
    `${renderText({
      pass: 'planner_fix', issueNumber: 42, baseBranch: 'main', keepDraft: true, visualEvidence: true,
      problem: 'PLAN_FILE_MISSING', diagnostics: missingRead.ok ? [] : missingRead.diagnostics, customInstructions: null,
    })}\n\n${marker(run.id, subject)}`,
  ]);
  expect(current()).toMatchObject({ state: 'planning', planCorrectionUsed: true });
  expect(store.sessions(run.id)).toEqual([
    expect.objectContaining({ pendingTurnId: null, active: false }),
    expect.objectContaining({ pendingTurnId: subject, model: 'auto', headSha: head(), active: true }),
  ]);

  // The fix's session writes a plan without pieces.
  const emptyPiecesDoc = planDocument({ ...plan, pieces: [] });
  const invalidRead = validatePlanDocuments({
    planText: emptyPiecesDoc, adrText: adr, expectedIssueNumber: 42, planDirectory: 'docs/plans/issue-42',
  });
  await work(taskId, { [planPath]: emptyPiecesDoc });
  expect(current()).toMatchObject({
    state: 'needs_attention',
    attentionCode: 'PLAN_INVALID',
    attentionNote: planProblemNote('PLAN_PIECE_COUNT', invalidRead.ok ? [] : invalidRead.diagnostics),
  });
  expect(current().attentionNote).toContain('$.pieces:');
  expect(store.revisions(run.id)).toEqual([]);
  expect(ports.state.comments).toHaveLength(1);
  expect(planner()).toBeUndefined();
});

it('holds a failed planner session, and one waiting for the requester until it works again', async () => {
  const { clock, ports, run, store, tick, current, planner, opened, task } = fixture();
  const taskId = await opened();
  // The session asks the requester a question.
  clock.now += 60_000;
  ports.copilot.task(taskId, 'waiting_for_user');
  await tick();
  const held = current();
  expect(held).toMatchObject({
    state: 'needs_attention', resumeState: 'planning', attentionCode: 'PLANNER_WAITING', attentionNote: null,
  });
  expect(planner()).toMatchObject({ sessionId: taskId, providerState: 'waiting_for_user' });
  const activity = store.activity(run.id, 50);
  clock.now += 60_000;
  await tick();
  expect(current()).toEqual(held);
  expect(store.activity(run.id, 50)).toEqual(activity);

  // The requester answers on GitHub, and the session works again.
  clock.now += 60_000;
  ports.copilot.task(taskId, 'in_progress');
  await tick();
  expect(current()).toMatchObject({ state: 'planning', resumeState: null, attentionCode: null, attentionNote: null });

  // The session then fails.
  clock.now += 60_000;
  task(taskId).error = "The session couldn't push to the branch.";
  ports.copilot.task(taskId, 'failed');
  await tick();
  expect(current()).toMatchObject({
    state: 'needs_attention', attentionCode: 'PLANNING_FAILED', attentionNote: "The session couldn't push to the branch.",
  });
  expect(planner()).toBeUndefined();
});

it('revises the plan on the same pull request', async () => {
  const { run, store, tick, current, planner, planned, posted, work, head, requestChanges, retryPlanning } = fixture();
  const taskId = await planned();
  requestChanges('Leave paging for later.');
  await tick();
  expect(posted('mention:revise:2')).toEqual([
    `${renderText({
      pass: 'planner_revise', issueNumber: 42, baseBranch: 'main', keepDraft: true, visualEvidence: true,
      feedback: 'Leave paging for later.', customInstructions: null,
    })}\n\n${marker(run.id, 'mention:revise:2')}`,
  ]);
  // The session revises plan.md, which becomes revision 2 at the new head.
  await work(taskId, { [planPath]: planDocument(revised) });
  expect(store.revisions(run.id)).toEqual([
    expect.objectContaining({ revision: 1, plan }),
    expect.objectContaining({ revision: 2, plan: revised, headSha: head(), outsideFiles: 0 }),
  ]);
  expect(current()).toMatchObject({ state: 'awaiting_approval', pendingFeedback: null, pull: { headSha: head() } });

  // A session that leaves plan.md as it is gives no revision, and the feedback stays for Retry planning.
  requestChanges('Name the cursor format.');
  await tick();
  await work(taskId, { [adrPath]: `${adr}\n\nAn opaque cursor.` });
  expect(current()).toMatchObject({
    state: 'needs_attention', attentionCode: 'PLAN_UNCHANGED', attentionNote: null, pendingFeedback: 'Name the cursor format.',
  });
  expect(store.revisions(run.id)).toHaveLength(2);
  expect(planner()).toBeUndefined();
  retryPlanning();
  await tick();
  expect(posted('mention:revise:4')).toEqual([
    `${renderText({
      pass: 'planner_revise', issueNumber: 42, baseBranch: 'main', keepDraft: true, visualEvidence: true,
      feedback: 'Name the cursor format.', customInstructions: null,
    })}\n\n${marker(run.id, 'mention:revise:4')}`,
  ]);
});

it("reads a revision when GitHub can't list what its session changed", async () => {
  const { ports, run, store, tick, current, planned, work, requestChanges } = fixture();
  const taskId = await planned();
  requestChanges('Name the cursor format.');
  await tick();
  vi.spyOn(ports.github, 'compare').mockResolvedValueOnce({ files: [], complete: false });
  await work(taskId, { [adrPath]: `${adr}\n\nAn opaque cursor.` });
  expect(store.revisions(run.id)).toEqual([
    expect.objectContaining({ revision: 1, plan }), expect.objectContaining({ revision: 2, plan }),
  ]);
  expect(current().state).toBe('awaiting_approval');
});

it('counts a revision that moved plan.md away as a change to the plan', async () => {
  const { ports, run, tick, current, planned, posted, work, requestChanges } = fixture();
  const taskId = await planned();
  requestChanges('Keep each version of the plan.');
  await tick();
  // GitHub reports the move as a rename, so the plan changed, and the head has no plan.md to read.
  const moved = 'docs/plans/issue-42/plan-v1.md';
  vi.spyOn(ports.github, 'compare').mockResolvedValueOnce({ files: [{ path: moved, previousPath: planPath }], complete: true });
  await work(taskId, { [planPath]: null, [moved]: planDocument(plan) });
  const missingRead = validatePlanDocuments({
    planText: null, adrText: adr, expectedIssueNumber: 42, planDirectory: 'docs/plans/issue-42',
  });
  expect(posted('mention:plan-fix:3')).toEqual([
    `${renderText({
      pass: 'planner_fix', issueNumber: 42, baseBranch: 'main', keepDraft: true, visualEvidence: true,
      problem: 'PLAN_FILE_MISSING', diagnostics: missingRead.ok ? [] : missingRead.diagnostics, customInstructions: null,
    })}\n\n${marker(run.id, 'mention:plan-fix:3')}`,
  ]);
  expect(current()).toMatchObject({ state: 'planning', planCorrectionUsed: true, pendingFeedback: 'Keep each version of the plan.' });
});

it('asks Copilot on the existing pull request when planning is retried', async () => {
  const { clock, effects, ports, run, store, tick, current, planner, opened, posted, work, head, retryPlanning } = fixture();
  const taskId = await opened();
  clock.now += 60_000;
  ports.copilot.task(taskId, 'cancelled');
  await tick();
  expect(current()).toMatchObject({ attentionCode: 'PLANNING_FAILED', attentionNote: "Copilot's session ended as cancelled" });

  retryPlanning();
  ports.calls.splice(0);
  await tick();
  const subject = 'mention:replan:2';
  expect(posted(subject)).toEqual([
    `${renderText({
      pass: 'planner_replan', issueNumber: 42, baseBranch: 'main', keepDraft: true, visualEvidence: true, customInstructions: null,
    })}\n\n${marker(run.id, subject)}`,
  ]);
  // Before it posts, the mention looks for a session running on the pull request, starting with the planner's task.
  expect(ports.calls).toEqual(['github.pull', 'tasks.task', 'tasks.tasksSince', 'github.createComment']);
  expect(planner()).toMatchObject({ pendingTurnId: subject, model: 'auto', headSha: head() });
  expect(effects.find(run.id, 'assign_copilot', 'assign:plan:2')).toBeUndefined();

  // The session only completes the ADR. Unlike a revision, it needn't change plan.md, which becomes revision 1.
  await work(taskId, { [adrPath]: `${adr}\n\nPaging first was considered.` });
  expect(store.revisions(run.id)).toEqual([expect.objectContaining({ revision: 1, plan, headSha: head() })]);
  expect(current().state).toBe('awaiting_approval');
});

it('a retry after the take-up limit waits for a late session to end before asking again', async () => {
  const { clock, ports, run, store, tick, current, planner, planned, posted, notes, requestChanges, retryPlanning } = fixture();
  await planned();
  requestChanges('Leave paging for later.');
  await tick();
  expect(posted('mention:revise:2')).toHaveLength(1);
  const recordFinished = vi.spyOn(domainTelemetry, 'recordSessionFinished');
  // No session takes the request up within 10 minutes.
  clock.now += takeUpMs;
  await tick();
  expect(current()).toMatchObject({
    state: 'needs_attention', attentionCode: 'PLANNING_FAILED', attentionNote: "Copilot didn't start on the request within 10 minutes",
  });
  expect(recordFinished).toHaveBeenCalledExactlyOnceWith('planner', 'failure', 'github_managed');

  // Copilot then takes it up late. Twenty minutes on, while that session still runs, the developer retries planning: nothing is
  // posted, and no row is reserved, tick after tick.
  clock.now += 60_000;
  const late = ports.copilot.newTask(43, 'in_progress');
  clock.now += 20 * 60_000;
  retryPlanning();
  await tick();
  clock.now += 30_000;
  await tick();
  expect(posted('mention:revise:3')).toEqual([]);
  expect(store.sessions(run.id)).toHaveLength(2);
  expect(current().state).toBe('planning');
  expect(notes()).toEqual([expect.objectContaining({ pieceId: null, label: runningNote })]);

  // Once the late session ends, the revision is asked for again, from a new row.
  clock.now += 120_000;
  ports.copilot.task(late, 'idle');
  await tick();
  expect(posted('mention:revise:3')).toEqual([
    `${renderText({
      pass: 'planner_revise', issueNumber: 42, baseBranch: 'main', keepDraft: true, visualEvidence: true,
      feedback: 'Leave paging for later.', customInstructions: null,
    })}\n\n${marker(run.id, 'mention:revise:3')}`,
  ]);
  expect(planner()).toMatchObject({ pendingTurnId: 'mention:revise:3', createdAt: clock.now });
});

it('accepts a revision already applied by a late session without looping on PLAN_UNCHANGED', async () => {
  const { clock, ports, run, store, tick, current, planned, work, head, requestChanges, retryPlanning } = fixture();
  await planned();
  requestChanges('Leave paging for later.');
  await tick();
  clock.now += takeUpMs;
  await tick();
  expect(current()).toMatchObject({ state: 'needs_attention', attentionCode: 'PLANNING_FAILED' });

  // A late session commits the revised plan before the developer retries planning.
  clock.now += 60_000;
  const late = ports.copilot.newTask(43, 'in_progress');
  ports.copilot.commit(43, { [planPath]: planDocument(revised) });
  ports.copilot.task(late, 'idle');

  // On retry, Copilot sees the feedback is already applied and makes no further commit, yet the plan changed since revision 1.
  clock.now += 60_000;
  retryPlanning();
  await tick();
  const retryTask = ports.copilot.newTask(43, 'in_progress');
  await tick();
  await work(retryTask);
  expect(store.revisions(run.id)).toEqual([
    expect.objectContaining({ revision: 1, plan }),
    expect.objectContaining({ revision: 2, plan: revised, headSha: head(), outsideFiles: 0 }),
  ]);
  expect(current()).toMatchObject({ state: 'awaiting_approval', attentionCode: null, pendingFeedback: null });
});

it('accepts a plan fixed by hand before Copilot was asked to fix it', async () => {
  const { clock, effects, ports, run, store, tick, current, planner, planned } = fixture();
  // GitHub rate-limits the request to fix the missing plan, so it waits to be posted.
  ports.fault('github.createComment', 'rate_limit');
  await planned({ [adrPath]: adr });
  expect(effects.find(run.id, 'post_comment', 'mention:plan-fix:2')).toMatchObject({ state: 'reserved' });
  // Meanwhile the developer pushes a valid plan, so no fix is needed.
  clock.now += 5_000;
  const headSha = ports.copilot.commit(43, { [planPath]: planDocument(plan) });
  await tick();
  expect(ports.state.comments).toEqual([]);
  expect(store.revisions(run.id)).toEqual([expect.objectContaining({ revision: 1, plan, headSha, outsideFiles: 0 })]);
  expect(current()).toMatchObject({ state: 'awaiting_approval', planCorrectionUsed: false, pull: { headSha } });
  expect(planner()).toBeUndefined();
});

it('names the problem at the head in a pending plan fix, and never withdraws one that may have been posted', async () => {
  const { clock, ctx, ports, run, runner, store, tick, current, planner, planned, posted, work, head } = fixture();
  ports.fault('github.createComment', 'rate_limit');
  const taskId = await planned({ [adrPath]: adr });
  // The developer pushes a plan without its block, so the request names that problem. It's posted, but the response is lost.
  clock.now += 5_000;
  ports.copilot.commit(43, { [planPath]: planBody });
  ports.fault('github.createComment', 'lose');
  await tick();
  const subject = 'mention:plan-fix:2';
  const noBlockRead = validatePlanDocuments({
    planText: planBody, adrText: adr, expectedIssueNumber: 42, planDirectory: 'docs/plans/issue-42',
  });
  expect(posted(subject)).toEqual([
    `${renderText({
      pass: 'planner_fix', issueNumber: 42, baseBranch: 'main', keepDraft: true, visualEvidence: true,
      problem: 'NO_PLAN_BLOCK', diagnostics: noBlockRead.ok ? [] : noBlockRead.diagnostics, customInstructions: null,
    })}\n\n${marker(run.id, subject)}`,
  ]);

  // A valid plan pushed now doesn't withdraw the request, which Copilot may be acting on.
  clock.now += 1_000;
  ports.copilot.commit(43, { [planPath]: planDocument(plan) });
  await tick();
  expect(store.revisions(run.id)).toEqual([]);
  expect(planner()).toMatchObject({ pendingTurnId: subject });

  // Reconciliation finds the request on the pull request, and the plan is read once its session ends.
  clock.now += RECONCILE_DELAY_MS;
  await expect(runner.settle(ctx())).resolves.toEqual([]);
  await work(taskId);
  expect(posted(subject)).toHaveLength(1);
  expect(store.revisions(run.id)).toEqual([expect.objectContaining({ revision: 1, plan, headSha: head() })]);
  expect(current().state).toBe('awaiting_approval');
});

// The planner's session ends without a plan while the developer's own session on the pull request waits for them, so the fix
// of the plan waits too. Returns the developer's task with the fixture.
async function fixWaiting() {
  const setup = fixture();
  const { clock, ports, tick, opened } = setup;
  const taskId = await opened({ [adrPath]: adr });
  clock.now += 30_000;
  const theirs = ports.copilot.newTask(43, 'waiting_for_user');
  clock.now += 30_000;
  ports.copilot.task(taskId, 'idle');
  await tick();
  return { ...setup, theirs };
}

it("waits for a session on the pull request before asking to fix the plan, then names the head's problem", async () => {
  const { clock, ports, run, store, tick, current, planner, posted, notes, theirs } = await fixWaiting();
  expect(ports.state.comments).toEqual([]);
  expect(current()).toMatchObject({ state: 'planning', planCorrectionUsed: true });
  expect(notes()).toEqual([expect.objectContaining({ pieceId: null, label: waitingNote })]);
  // The developer answers, and their session works on: still nothing is posted, and no row is reserved. The run says it now
  // waits for that session to finish.
  clock.now += 30_000;
  ports.copilot.task(theirs, 'in_progress');
  await tick();
  expect(ports.state.comments).toEqual([]);
  expect(store.sessions(run.id)).toEqual([expect.objectContaining({ active: false })]);
  expect(notes().map(({ label }) => label)).toEqual([runningNote, waitingNote]);

  // Their session leaves a plan without its block and ends. The fix names that problem, from a new row.
  clock.now += 60_000;
  ports.copilot.commit(43, { [planPath]: planBody });
  ports.copilot.task(theirs, 'idle');
  await tick();
  const noBlockRead = validatePlanDocuments({
    planText: planBody, adrText: adr, expectedIssueNumber: 42, planDirectory: 'docs/plans/issue-42',
  });
  expect(posted('mention:plan-fix:2')).toEqual([
    `${renderText({
      pass: 'planner_fix', issueNumber: 42, baseBranch: 'main', keepDraft: true, visualEvidence: true,
      problem: 'NO_PLAN_BLOCK', diagnostics: noBlockRead.ok ? [] : noBlockRead.diagnostics, customInstructions: null,
    })}\n\n${marker(run.id, 'mention:plan-fix:2')}`,
  ]);
  expect(planner()).toMatchObject({ pendingTurnId: 'mention:plan-fix:2', createdAt: clock.now });
});

it('needs no plan fix once the session it waited for wrote a valid plan', async () => {
  const { clock, ports, run, store, tick, current, planner, theirs } = await fixWaiting();
  clock.now += 60_000;
  const headSha = ports.copilot.commit(43, { [planPath]: planDocument(plan) });
  ports.copilot.task(theirs, 'idle');
  await tick();
  expect(ports.state.comments).toEqual([]);
  expect(store.revisions(run.id)).toEqual([expect.objectContaining({ revision: 1, plan, headSha })]);
  expect(current()).toMatchObject({ state: 'awaiting_approval', planCorrectionUsed: false });
  expect(planner()).toBeUndefined();
});

it('asks to fix a revised plan, not to revise it again, when the fix waits', async () => {
  const { clock, ports, run, tick, current, planned, posted, requestChanges } = fixture();
  const taskId = await planned();
  requestChanges('Leave paging for later.');
  await tick();
  // The revision's session works while the developer's own session on the pull request comes to wait for them.
  clock.now += 30_000;
  ports.copilot.task(taskId, 'in_progress');
  await tick();
  const theirs = ports.copilot.newTask(43, 'waiting_for_user');
  // The revision's session leaves a plan without pieces and ends, so the fix waits.
  clock.now += 60_000;
  const emptyRevised = planDocument({ ...revised, pieces: [] });
  ports.copilot.commit(43, { [planPath]: emptyRevised });
  ports.copilot.task(taskId, 'idle');
  await tick();
  expect(ports.state.comments).toHaveLength(1);
  expect(current()).toMatchObject({ state: 'planning', planCorrectionUsed: true, pendingFeedback: 'Leave paging for later.' });

  // Once their session ends, the fix is asked for under the subject it waited with.
  clock.now += 60_000;
  ports.copilot.task(theirs, 'idle');
  await tick();
  const emptyRead = validatePlanDocuments({
    planText: emptyRevised, adrText: adr, expectedIssueNumber: 42, planDirectory: 'docs/plans/issue-42',
  });
  expect(posted('mention:plan-fix:3')).toEqual([
    `${renderText({
      pass: 'planner_fix', issueNumber: 42, baseBranch: 'main', keepDraft: true, visualEvidence: true,
      problem: 'PLAN_PIECE_COUNT', diagnostics: emptyRead.ok ? [] : emptyRead.diagnostics, customInstructions: null,
    })}\n\n${marker(run.id, 'mention:plan-fix:3')}`,
  ]);
  expect(ports.state.comments).toHaveLength(2);
});

it('holds the run when GitHub refuses a request', async () => {
  const assigning = fixture();
  assigning.ports.fault('github.assignCopilot', 'refuse');
  await assigning.tick();
  expect(assigning.current()).toMatchObject({
    state: 'needs_attention', attentionCode: 'PLANNING_FAILED', attentionNote: 'Refused: assign Copilot (ACCESS_DENIED)',
  });
  expect(assigning.store.sessions(assigning.run.id)).toEqual([expect.objectContaining({ active: false, pendingTurnId: null })]);

  const unassigning = fixture();
  unassigning.issue().assigneeLogins = ['Copilot'];
  unassigning.ports.fault('github.unassignCopilot', 'refuse');
  await unassigning.tick();
  expect(unassigning.current()).toMatchObject({
    attentionCode: 'PLANNING_FAILED', attentionNote: 'Refused: unassign Copilot (ACCESS_DENIED)',
  });
  expect(unassigning.ports.calls).toEqual(['github.issue', 'github.unassignCopilot']);
  expect(unassigning.planner()).toBeUndefined();

  const revising = fixture();
  await revising.planned();
  revising.requestChanges('Leave paging for later.');
  revising.ports.fault('github.createComment', 'refuse');
  await revising.tick();
  expect(revising.current()).toMatchObject({
    attentionCode: 'PLANNING_FAILED', attentionNote: 'Refused: post comment (ACCESS_DENIED)',
    pendingFeedback: 'Leave paging for later.',
  });
  expect(revising.planner()).toBeUndefined();
});

it('stops planning once the pull request is closed', async () => {
  const { ports, tick, current, planner, opened } = fixture();
  await opened();
  ports.state.pulls[0]!.state = 'closed';
  ports.calls.splice(0);
  await tick();
  expect(current()).toMatchObject({ state: 'needs_attention', attentionCode: 'PULL_CLOSED' });
  expect(ports.calls).toEqual(['github.pull']);
  expect(planner()).toBeUndefined();
});

it('omits visual evidence and includes itemized diagnostics in conclude() plan fix when visualEvidenceEnabled is false', async () => {
  const { posted, planned } = fixture({}, { visualEvidenceEnabled: false });
  const incompletePlan = '# Plan\n\n## Problem\nMissing headings and diagram.';
  await planned({ [planPath]: incompletePlan, [adrPath]: adr });
  const fix = posted('mention:plan-fix:2')[0]!;
  expect(fix).toContain('Validation diagnostics:');
  expect(fix).toContain('Missing required heading "## Goals"');
  expect(fix).toContain('Missing non-empty ```mermaid diagram block.');
  expect(fix.toLowerCase()).not.toContain('screenshot');
  expect(fix).not.toContain('## Before and after');
});

it('holds the run with PLANNING_FAILED when instruction rendering exceeds the byte limit', async () => {
  const assigning = fixture();
  vi.spyOn(ghInstructions, 'renderGitHubInstruction').mockReturnValueOnce({
    ok: false, reason: 'INSTRUCTION_TOO_LARGE', bytes: 40_000, limit: 32_768,
  });
  await assigning.tick();
  expect(assigning.current()).toMatchObject({
    state: 'needs_attention', attentionCode: 'PLANNING_FAILED',
  });
  expect(assigning.planner()).toBeUndefined();

  const fixing = fixture();
  const taskId = await fixing.opened({ [adrPath]: adr });
  vi.spyOn(ghInstructions, 'renderGitHubInstruction').mockReturnValueOnce({
    ok: false, reason: 'INSTRUCTION_TOO_LARGE', bytes: 70_000, limit: 65_280,
  });
  fixing.clock.now += 60_000;
  fixing.ports.copilot.task(taskId, 'idle');
  await fixing.tick();
  expect(fixing.current()).toMatchObject({ state: 'needs_attention', attentionCode: 'PLANNING_FAILED' });
  expect(fixing.planner()).toBeUndefined();

  const revising = fixture();
  await revising.planned();
  revising.requestChanges('Split piece p1.');
  vi.spyOn(ghInstructions, 'renderGitHubInstruction').mockReturnValueOnce({
    ok: false, reason: 'INSTRUCTION_TOO_LARGE', bytes: 70_000, limit: 65_280,
  });
  await revising.tick();
  expect(revising.current()).toMatchObject({ state: 'needs_attention', attentionCode: 'PLANNING_FAILED' });
  expect(revising.planner()).toBeUndefined();
});

it('falls back to planner_replan when a pre-existing pendingFeedback is whitespace-only', async () => {
  const fresh = fixture();
  await fresh.planned();
  fresh.requestChanges('   \n\t  ');
  await fresh.tick();
  expect(fresh.posted('mention:replan:2')).toEqual([
    `${renderText({
      pass: 'planner_replan', issueNumber: 42, baseBranch: 'main', keepDraft: true, visualEvidence: true,
      customInstructions: null,
    })}\n\n${marker(fresh.run.id, 'mention:replan:2')}`,
  ]);

  const reserved = fixture();
  await reserved.planned();
  reserved.requestChanges('   \n\t  ');
  reserved.store.addSession({
    runId: reserved.run.id, pieceId: null, role: 'planner', workMode: 'github_managed',
    model: reserved.run.planner.model, reasoningEffort: null, sessionId: null,
    headSha: reserved.head(), pendingTurnId: 'mention:revise:2',
  });
  await reserved.tick();
  expect(reserved.posted('mention:revise:2')).toEqual([
    `${renderText({
      pass: 'planner_replan', issueNumber: 42, baseBranch: 'main', keepDraft: true, visualEvidence: true,
      customInstructions: null,
    })}\n\n${marker(reserved.run.id, 'mention:revise:2')}`,
  ]);

  // Oversized rendered instruction spec fails cleanly both with an active planner session and without one.
  const oversize = fixture();
  await oversize.planned();
  oversize.requestChanges('Revise plan.');
  vi.spyOn(ghInstructions, 'renderGitHubInstruction').mockReturnValueOnce({
    ok: false, reason: 'INSTRUCTION_TOO_LARGE', bytes: 70_000, limit: 65_536,
  });
  await oversize.tick();
  expect(oversize.store.run(oversize.run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'PLANNING_FAILED' });

  const oversizeActive = fixture();
  await oversizeActive.planned();
  oversizeActive.requestChanges('Revise plan.');
  oversizeActive.store.addSession({
    runId: oversizeActive.run.id, pieceId: null, role: 'planner', workMode: 'github_managed',
    model: oversizeActive.run.planner.model, reasoningEffort: null, sessionId: null,
    headSha: oversizeActive.head(), pendingTurnId: 'mention:revise:2',
  });
  vi.spyOn(ghInstructions, 'renderGitHubInstruction').mockReturnValueOnce({
    ok: false, reason: 'INSTRUCTION_TOO_LARGE', bytes: 70_000, limit: 65_536,
  });
  await oversizeActive.tick();
  expect(oversizeActive.store.run(oversizeActive.run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'PLANNING_FAILED' });

  // Incomplete compare response does not hold back an updated plan revision.
  const incompleteCmp = fixture();
  await incompleteCmp.planned();
  incompleteCmp.requestChanges('Revise plan.');
  await incompleteCmp.tick();
  incompleteCmp.clock.now += 10_000;
  const revTask = incompleteCmp.ports.copilot.newTask(43, 'completed');
  incompleteCmp.ports.copilot.commit(43, { 'src/other.ts': 'export const x = 1;' });
  vi.spyOn(incompleteCmp.ports.github, 'compare').mockResolvedValueOnce({ files: [], complete: false });
  await incompleteCmp.tick();
  expect(revTask).toBeTruthy();
  expect(incompleteCmp.store.run(incompleteCmp.run.id)?.state).toBe('awaiting_approval');

  // Renamed plan.md (matching previousPath) also counts as a changed plan.
  const renamedCmp = fixture();
  await renamedCmp.planned();
  renamedCmp.requestChanges('Revise plan.');
  await renamedCmp.tick();
  renamedCmp.clock.now += 10_000;
  renamedCmp.ports.copilot.newTask(43, 'completed');
  renamedCmp.ports.copilot.commit(43, { 'src/other.ts': 'export const y = 2;' });
  vi.spyOn(renamedCmp.ports.github, 'compare').mockResolvedValueOnce({
    files: [{ path: 'docs/plans/issue-42/plan-new.md', previousPath: 'docs/plans/issue-42/plan.md' }],
    complete: true,
  });
  await renamedCmp.tick();
  expect(renamedCmp.store.run(renamedCmp.run.id)?.state).toBe('awaiting_approval');
});
