import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type SQLite from 'better-sqlite3';
import { context, logs, metrics, propagation, trace } from '@opentelemetry/api';
import { InMemoryLogRecordExporter, LoggerProvider, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import { afterEach, expect, it, vi } from 'vitest';
import { ApiFailure } from '../../../core/http/problems.js';
import { openMigratedTestDb } from '../../../core/persistence/test-db.test-helper.js';
import { createRunEffects, type RunEffects } from '../store/run-effects.js';
import { createRunStore, type RunStore } from '../store/store.js';
import type { RunCapabilities } from '../capabilities.js';
import { createRunCommands } from '../commands/commands.js';
import { checkedRun, pendingPiece } from '../commands/checked-run.test-helper.js';
import { ownerControlsNextFix } from '../owner-cycle.test-helper.js';
import { reconcileDelayMs } from '../effects-runner.js';
import { createRunEngine, LOCAL_WORKSPACE_MAX_RETRIES, pollMs } from './engine.js';
import { GitExecError } from '../runtimes/factory-managed/git-exec.js';
import { createActivityEventBus, type ActivityStreamMessage } from '../activity/bus.js';
import { createActivityIngest } from '../activity/ingest.js';
import { captureCost } from '../costs.js';
import { createFakePorts, fakeBaseMainSha, seedRun, type FakePorts } from '../fake-ports.js';
import { reviewPath } from '../runtimes/github-managed/documents.js';
import { githubConflicts } from '../runtimes/github-managed/conflicts.js';
import * as ghInstructions from '../runtimes/github-managed/instructions.js';
import { githubPieces } from '../runtimes/github-managed/pieces.js';
import { githubPlanning } from '../runtimes/github-managed/planning.js';
import { githubWatch } from '../runtimes/github-managed/pull.js';
import { marker } from '../instructions/shared-instructions.js';
import type { Phase, WorkModeStrategy } from '../phase.js';
import { toPullRequestHostPort } from '../runtimes/factory-managed/host-port.js';
import type { LocalPhaseContext } from '../runtimes/factory-managed/context.js';
import type { LocalSessionSupervisor } from '../runtimes/factory-managed/sessions/supervisor.js';
import { runBranchName, type GitWorkspacePort } from '../runtimes/factory-managed/workspace/workspace.js';
import {
  RunAccessLost, type AgentTask, type EffectKind, type LocalRunAccessPorts, type PieceState, type Plan, type RunAccess,
  type RunRecord, type WorkMode,
} from '../types.js';
import { totalUsage } from '../usage.js';
import { startBackendTelemetry } from '../../../core/telemetry/sdk.js';
import * as domainTelemetry from '../../../core/telemetry/domain.js';

const databases: SQLite.Database[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  vi.restoreAllMocks();
});

type PhaseName = 'githubPlanning' | 'githubPieces' | 'githubConflicts' | 'githubWatch';
const plan: Plan = {
  summary: 'Encode the cursor, then document large imports.',
  pieces: [
    { id: 'p1', title: 'Page cursor encoding', scope: 'Encode the import cursor.', acceptanceChecks: ['Pages 10k rows'], dependsOn: [] },
    { id: 'p2', title: 'Docs for large imports', scope: 'Document the cursor.', acceptanceChecks: ['Docs name it'], dependsOn: ['p1'] },
  ],
};
const unused = () => Promise.reject(new Error('The engine tests inject their phases.'));
const strategy: WorkModeStrategy = { conflictResolution: true, start: unused, observe: unused, followUp: unused, retry: unused };
const task = (id: string, state: AgentTask['state']): AgentTask => ({
  id, state, createdAt: 0, updatedAt: 0, creatorId: '14', pullNumbers: [], url: null, usage: null, error: null,
});

function fixture(phases: Partial<Record<PhaseName, Phase>> = {}) {
  const db = openMigratedTestDb();
  databases.push(db);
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
    githubPlanning: vi.fn<Phase>(async () => {}), githubPieces: vi.fn<Phase>(async () => {}),
    githubConflicts: vi.fn<Phase>(async () => {}),
    githubWatch: vi.fn<Phase>(async () => {}), ...phases,
  };
  let ids = 0;
  const engine = createRunEngine({
    store, effects, access: { open }, offered, workModes, now, newId: () => `id-${++ids}`, phases: injected,
  });
  return {
    db, clock, store, effects, ports, open, offered, workModes, phases: injected, engine,
    run: seedRun(db, store, { workMode: 'github_managed' }),
  };
}

function approve(store: RunStore, runId: string) {
  store.appendRevision(runId, plan);
  store.decideRevision(runId, 1, 'approve', null);
  store.createPieces(runId, plan);
  store.transition(runId, ['planning'], 'working');
}

function work(store: RunStore, runId: string, states: readonly PieceState[]) {
  approve(store, runId);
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
    runId, pieceId: null, role: 'planner', workMode: 'github_managed', model: 'gpt-5', reasoningEffort: null, sessionId,
    headSha: null, pendingTurnId: null,
  });
  ports.state.tasks.push(task(sessionId, 'in_progress'));
}

const stateRows = (store: RunStore, runId: string) =>
  store.activity(runId, 20).filter(({ kind }) => kind === 'state').map(({ label }) => label);

it('exports a real planning session as a child of its run and phase', async () => {
  const spans = new InMemorySpanExporter();
  const telemetry = startBackendTelemetry({ OTEL_TRACES_SAMPLER: 'always_on' }, {
    spanProcessors: [new SimpleSpanProcessor({ exporter: spans })], instrumentations: [],
  });
  try {
    const { engine, clock, ports, run } = fixture({ githubPlanning });
    await engine.runNext();
    clock.now += pollMs.active;
    ports.copilot.openPull({ closes: 42, files: { 'README.md': 'secret-canary' } });
    await engine.runNext();
    const exported = spans.getFinishedSpans();
    const session = exported.find((span) => span.name === 'run.session')!;
    const phase = exported.find((span) => span.spanContext().spanId === session.parentSpanContext?.spanId)!;
    const advance = exported.find((span) => span.spanContext().spanId === phase.parentSpanContext?.spanId)!;
    expect([advance.name, phase.name, session.name]).toEqual(['run.advance', 'run.phase', 'run.session']);
    expect(session.attributes).toMatchObject({
      'run.id': run.id, 'run.phase': 'planning', 'session.role': 'planner', 'operation.outcome': 'success',
    });
    expect(JSON.stringify(exported)).not.toContain('secret-canary');
  } finally {
    await telemetry.shutdown();
    trace.disable(); logs.disable(); metrics.disable(); propagation.disable(); context.disable();
  }
});

it('advances one due run per call and never overlaps', async () => {
  const gate = Promise.withResolvers<void>();
  const seen: string[] = [];
  const held = vi.fn<Phase>(async (ctx) => {
    seen.push(ctx.run.id);
    await gate.promise;
  });
  const { engine, store, ports, db, clock, run: first } = fixture({ githubPlanning: held });
  await ports.github.createIssue({ title: 'Second issue', body: '' });
  clock.now += 1;
  const second = seedRun(db, store, { workMode: 'github_managed', parentIssueNumber: 43 });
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

it('serializes checked commands behind ticks and reads the current repository without dispatching', async () => {
  const { store, run, effects, ports } = fixture();
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const openRepository = vi.fn(async () => ports.github);
  const engine = createRunEngine({
    store, effects, access: { open: async () => ports, openRepository },
    phases: { githubPlanning: async () => {
      entered.resolve();
      await resume.promise;
      store.transition(run.id, ['planning'], 'awaiting_approval');
    } },
  });
  const advance = engine.runNext();
  await entered.promise;
  const checked = engine.withCurrentRun(run.id, async (ctx) => {
    expect(ctx.signal?.aborted).toBe(false);
    expect(ctx.ports.sessions).toBeUndefined();
    return [ctx.run.state, (await ctx.ports.github.repository()).id];
  });
  expect(openRepository).not.toHaveBeenCalled();
  resume.resolve();
  await advance;
  expect(await checked).toEqual(['awaiting_approval', '7']);
  expect(openRepository).toHaveBeenCalledTimes(1);
  expect(ports.calls).toEqual(['github.issue', 'github.repository']);
});

it('fails closed if ownership, the repository binding or the command scope is lost', async () => {
  const { db, store, effects, run, ports } = fixture();
  const verifyOwnershipBeforeWrite = vi.fn(async (): Promise<'owned' | 'stepped_down' | 'unverified'> => 'owned');
  const openRepository = vi.fn(async () => ports.github);
  const work = vi.fn(async () => 'ok');
  const engine = createRunEngine({
    store, effects, access: { open: unused, openRepository }, verifyOwnershipBeforeWrite,
  });
  await expect(engine.withCurrentRun('missing', work)).rejects.toThrow('ACTION_UNAVAILABLE');
  verifyOwnershipBeforeWrite.mockResolvedValueOnce('unverified');
  await expect(engine.withCurrentRun(run.id, work)).rejects.toThrow('TEMPORARILY_UNAVAILABLE');
  verifyOwnershipBeforeWrite.mockRejectedValueOnce(new ApiFailure('PROVIDER_ERROR'));
  await expect(engine.withCurrentRun(run.id, work)).rejects.toThrow('TEMPORARILY_UNAVAILABLE');
  verifyOwnershipBeforeWrite.mockResolvedValueOnce('stepped_down');
  await expect(engine.withCurrentRun(run.id, work)).rejects.toThrow('RUN_MIRRORED');
  expect(openRepository).not.toHaveBeenCalled();
  openRepository.mockRejectedValueOnce(new RunAccessLost('GENERATION_ADVANCED', 2));
  await expect(engine.withCurrentRun(run.id, work)).rejects.toThrow('ACTION_UNAVAILABLE');
  expect(store.run(run.id)?.connectionGeneration).toBe(1);
  openRepository.mockImplementationOnce(async () => {
    engine.cancelRun(run.id);
    return ports.github;
  });
  await expect(engine.withCurrentRun(run.id, work)).rejects.toThrow('RUN_MIRRORED');
  verifyOwnershipBeforeWrite.mockImplementationOnce(async () => {
    db.prepare('UPDATE runs SET ownership_epoch=2 WHERE id=?').run(run.id);
    return 'owned';
  });
  await expect(engine.withCurrentRun(run.id, work)).rejects.toThrow('ACTION_UNAVAILABLE');
  expect(work).not.toHaveBeenCalled();
  await expect(engine.withCurrentRun(run.id, work)).resolves.toBe('ok');
  db.prepare("UPDATE runs SET sync_mode='mirrored' WHERE id=?").run(run.id);
  await expect(engine.withCurrentRun(run.id, work)).rejects.toThrow('RUN_MIRRORED');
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
  expect(phases.githubPlanning).not.toHaveBeenCalled();

  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'planning', resumeState: null, attentionCode: null });
  expect(phases.githubPlanning).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    run: expect.objectContaining({ state: 'planning' }), workMode: strategy, signal: expect.any(AbortSignal),
  }));
  expect(workModes).toHaveBeenCalledWith('github_managed');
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
  expect(store.run(run.id)).toMatchObject({ state: 'working', connectionGeneration: 1 });
  expect(effects.find(run.id, 'create_issue', 'issue:p1')?.state).toBe('in_flight');
  expect(phases.githubPieces).not.toHaveBeenCalled();

  clock.now += pollMs.active;
  await engine.runNext();
  expect(effects.find(run.id, 'create_issue', 'issue:p1')).toMatchObject({
    state: 'confirmed', providerRef: '100043#43', connectionGeneration: 1,
  });
  expect(store.run(run.id)?.connectionGeneration).toBe(2);
  expect(phases.githubPieces).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    run: expect.objectContaining({ connectionGeneration: 2 }),
  }));
  expect(generations).toEqual([1, 2, 1, 2]);
});

it('fails the run when the parent issue is gone', async () => {
  const { engine, store, ports, phases, clock, db, run } = fixture();
  await ports.github.createIssue({ title: 'Second issue', body: '' });
  clock.now += 1;
  const working = seedRun(db, store, { workMode: 'github_managed', parentIssueNumber: 43 });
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

it('turns in-flight effects uncertain on restart', async () => {
  const { engine, store, effects, ports, clock, run } = fixture();
  const effect = effects.reserve({ runId: run.id, pieceId: null, kind: 'assign_copilot', subject: 'assign:plan', generation: 1 });
  effects.begin(effect.id);
  await ports.github.assignCopilot(42, { baseBranch: 'main', instructions: 'Plan.', model: 'gpt-5' });
  ports.calls.length = 0;

  engine.recoverInterrupted();
  expect(effects.find(run.id, 'assign_copilot', 'assign:plan')?.state).toBe('uncertain');
  await engine.runNext();
  expect(ports.calls).toEqual(['github.issue']);

  clock.now += pollMs.active;
  await engine.runNext();
  expect(effects.find(run.id, 'assign_copilot', 'assign:plan')).toMatchObject({
    state: 'confirmed', providerRef: 'copilot', attempts: 1,
  });
  expect(store.run(run.id)?.state).toBe('planning');
});

it('stops once no session is queued or in progress', async () => {
  const { engine, store, ports, clock, phases, run } = fixture();
  work(store, run.id, ['implementing', 'implementing']);
  const session = (role: 'planner' | 'implementer' | 'reviewer', pieceId: string | null, sessionId: string | null, headSha: string | null) =>
    store.addSession({
      runId: run.id, pieceId, role, workMode: 'github_managed', model: 'gpt-5', reasoningEffort: null, sessionId, headSha,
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
    [null, false], ['task-1', true], ['task-2', false], ['task-3', true], ['task-4', false],
  ]);
  expect(store.run(run.id)?.state).toBe('stopping');

  ports.state.tasks[0]!.state = 'cancelled';
  ports.state.tasks[2]!.state = 'failed';
  clock.now += pollMs.active;
  await engine.runNext();
  expect(store.run(run.id)?.state).toBe('stopped');
  expect(store.sessions(run.id).every(({ active }) => !active)).toBe(true);
  expect(ports.calls).toEqual(['tasks.task', 'tasks.task', 'tasks.task', 'tasks.task', 'tasks.task', 'tasks.task']);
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
    .toEqual(['Stopped', 'Stopping', 'Needs recovery', 'Working']);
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
    const stopping = index === 0 ? run : seedRun(db, store, { workMode: 'github_managed', parentIssueNumber: 42 + index });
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
    state: 'needs_recovery', resumeState: 'working', attentionCode: 'EFFECT_UNCERTAIN',
    attentionNote: "Couldn't confirm: create issue for piece p2",
  });
  expect(effects.find(run.id, 'create_issue', 'issue:p2')?.state).toBe('uncertain');
  expect(phases.githubPieces).not.toHaveBeenCalled();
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
  expect(phases.githubPieces).not.toHaveBeenCalled();
});

it('blocks only the piece whose effect cannot be reconciled', async () => {
  const githubPieces = vi.fn<Phase>(async () => {});
  const { engine, store, effects, ports, clock, run } = fixture({ githubPieces });
  work(store, run.id, ['implementing', 'blocked']);
  store.updatePiece(run.id, 'p1', { issueNumber: 43, issueId: '100043', issueUrl: 'https://github.com/org/repo/issues/43' });
  uncertain(effects, run.id, 'p1', 'assign_copilot', 'assign:p1:1');
  clock.now += reconcileDelayMs;
  ports.fault('github.issue', 'refuse', 'PROVIDER_ERROR');

  await engine.runNext();
  expect(store.pieces(run.id).map(({ pieceId, blocker }) => [pieceId, blocker])).toEqual([['p1', 'effect_uncertain'], ['p2', null]]);
  expect(githubPieces).toHaveBeenCalledOnce();
});

it('ends the run when the repository or the connection is gone', async () => {
  const { engine, store, ports, open, clock, db, run } = fixture();
  await ports.github.createIssue({ title: 'Second issue', body: '' });
  clock.now += 1;
  const removed = seedRun(db, store, { workMode: 'github_managed', parentIssueNumber: 43 });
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
  const exporter = new InMemoryLogRecordExporter();
  logs.setGlobalLoggerProvider(new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter })] }));
  try {
    const failing = vi.fn<Phase>(async () => { throw new Error('Plan text and ghu_secret'); });
    const { engine, store, clock, run } = fixture({ githubPlanning: failing });
    await engine.runNext();
    const workerErrors = () => exporter.getFinishedLogRecords().filter(
      (r) => r.severityText === 'ERROR' && r.body === 'OPERATION_FAILED' && r.attributes['error.code'] === 'TEAM_RUN_WORKER_FAILED',
    );
    expect(workerErrors()).toHaveLength(1);
    expect(JSON.stringify(exporter.getFinishedLogRecords())).not.toMatch(/Plan text|ghu_secret/);
    expect(store.run(run.id)).toMatchObject({ state: 'planning', nextPollAt: clock.now + pollMs.waiting });

    const { engine: other, open } = fixture();
    open.mockRejectedValueOnce(new ApiFailure('TEMPORARILY_UNAVAILABLE'));
    await other.runNext();
    expect(workerErrors()).toHaveLength(2);
  } finally {
    logs.disable();
  }
});

it('treats a rejected grant or a rate limit during a phase as the provider asks', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const failures = [new ApiFailure('RATE_LIMITED', 30), new ApiFailure('COPILOT_REAUTH_REQUIRED'), new ApiFailure('AUTH_REQUIRED')];
  const failing = vi.fn<Phase>(async () => { throw failures.shift(); });
  const { engine, store, clock, run } = fixture({ githubPlanning: failing });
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
    await ctx.ports.github.pull(42);
  });
  const { engine, store, ports, clock, run } = fixture({ githubPlanning: reading });
  const worker = new AbortController();
  ports.state.signal = worker.signal;
  ports.fault('github.pull', 'hang');
  const running = engine.runNext(worker.signal);
  await vi.waitFor(() => expect(ports.calls).toContain('github.pull'));
  worker.abort();
  await running;
  expect(log).not.toHaveBeenCalled();
  expect(store.run(run.id)).toMatchObject({ state: 'planning', nextPollAt: clock.now + pollMs.active });
});

it('leaves a working run as it was when the worker stops during a lookup', async () => {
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
  expect(store.run(run.id)).toMatchObject({ state: 'working', attentionCode: null });
  expect(effects.find(run.id, 'create_issue', 'issue:p1')?.state).toBe('uncertain');
  expect(phases.githubPieces).not.toHaveBeenCalled();
});

it('restores a phase hold after access recovery, never planning over it, and permits stop', async () => {
  const { engine, store, run, phases } = fixture();
  store.setScopeHold(run.id, {
    id: 'held', pass: 'planner_assignment', pieceId: null, sessionRowId: null, attempt: null,
    baseSha: fakeBaseMainSha, startSha: null, observedHeadSha: 'a'.repeat(40), branchName: 'topic',
    pullNumber: 43, cause: 'PHASE_SCOPE_INVALID', paths: ['outside.ts'],
  });
  store.block(run.id, 'needs_attention', 'PHASE_SCOPE_INVALID');
  store.block(run.id, 'needs_auth', 'REAUTH_REQUIRED');
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'PHASE_SCOPE_INVALID' });
  expect(phases.githubPlanning).not.toHaveBeenCalled();
  store.transition(run.id, ['needs_attention'], 'stopping');
  await engine.refreshRun(run.id);
  expect(store.run(run.id)?.state).toBe('stopped');
});

it('resumes a run that was awaiting approval and watches its pull request', async () => {
  const { engine, store, ports, phases, run } = fixture();
  store.transition(run.id, ['planning'], 'awaiting_approval');
  store.block(run.id, 'needs_auth', 'REAUTH_REQUIRED');
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'awaiting_approval', attentionCode: null });
  expect(ports.calls).toEqual(['github.issue', 'tasks.tasksSince', 'github.issue']);
  expect(phases.githubWatch).toHaveBeenCalledOnce();
});

it('holds a run in needs_recovery on a run-wide uncertain effect and abandons a lapsed planner session effect', async () => {
  const { engine, store, effects, ports, clock, run } = fixture();
  const planner = store.addSession({
    runId: run.id, pieceId: null, role: 'planner', workMode: 'github_managed', model: 'gpt-5', reasoningEffort: null,
    sessionId: 'session-1', headSha: null, pendingTurnId: 'turn-1',
  });
  const subject = `session:${planner.id}`;
  uncertain(effects, run.id, null, 'create_session', subject);
  const reservedAt = clock.now;

  // Held in needs_recovery while unknown, polling at parked cadence.
  clock.now += reconcileDelayMs;
  ports.fault('tasks.task', 'refuse', 'PROVIDER_ERROR');
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({
    state: 'needs_recovery', resumeState: 'planning', attentionCode: 'EFFECT_UNCERTAIN', attentionNote: "Couldn't confirm: create session",
  });
  const rows = store.activity(run.id, 20);
  ports.fault('tasks.task', 'refuse', 'PROVIDER_ERROR');
  clock.now += pollMs.parked;
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'needs_recovery', nextPollAt: clock.now + pollMs.parked });
  expect(store.activity(run.id, 20)).toEqual(rows);

  // After 10 minutes, the planner session effect is abandoned and the run resumes planning.
  ports.fault('tasks.task', 'refuse', 'PROVIDER_ERROR');
  clock.now = reservedAt + 600_000;
  store.schedule(run.id, clock.now);
  await engine.runNext();
  expect(effects.find(run.id, 'create_session', subject)).toMatchObject({ state: 'failed', problemCode: 'PROVIDER_ERROR' });
  expect(store.run(run.id)?.state).toBe('planning');
  expect(stateRows(store, run.id)).toEqual(['Planning', 'Needs recovery']);
});

it('never polls a run held on a non-planner run-wide effect, nor abandons it', async () => {
  const { engine, store, effects, ports, open, clock, run } = fixture();
  approve(store, run.id);
  uncertain(effects, run.id, null, 'create_issue', 'issue:p1');
  clock.now += reconcileDelayMs;
  ports.fault('github.findIssueByMarker', 'refuse', 'PROVIDER_ERROR');
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'needs_recovery', resumeState: 'working', attentionCode: 'EFFECT_UNCERTAIN' });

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
    runId: run.id, pieceId: 'p1', role: 'implementer', workMode: 'github_managed', model: 'gpt-5', reasoningEffort: null,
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
  const { engine, store, effects, ports, clock, run } = fixture();
  const planner = store.addSession({
    runId: run.id, pieceId: null, role: 'planner', workMode: 'github_managed', model: 'gpt-5', reasoningEffort: null,
    sessionId: 'session-1', headSha: null, pendingTurnId: 'turn-1',
  });
  uncertain(effects, run.id, null, 'create_session', `session:${planner.id}`);
  clock.now += reconcileDelayMs;
  ports.fault('tasks.task', 'refuse', 'PROVIDER_ERROR');
  await engine.runNext();
  expect(store.run(run.id)?.state).toBe('needs_recovery');

  vi.spyOn(ports.tasks, 'task').mockImplementationOnce(async () => {
    store.transition(run.id, ['needs_recovery'], 'stopping');
    throw new ApiFailure('PROVIDER_ERROR');
  });
  clock.now += pollMs.parked;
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
  store.transition(run.id, ['working'], 'stopping');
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
  expect(store.activity(run.id, 10).filter(({ kind }) => kind === 'state').map(({ label }) => label)).toEqual(['Stopping', 'Working']);
});

it('routes a GitHub-managed run to the GitHub phases by state', async () => {
  const { db, clock, phases, engine, run: gh } = fixture();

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
    withCurrentRun: engine.withCurrentRun,
  });
  const onePiece: Plan = {
    schemaVersion: 2,
    issueNumber: 42,
    summary: 'Encode the cursor.',
    goal: 'Encode the import pagination cursor.',
    nonGoals: ['No UI changes.'],
    constraints: ['Keep existing API backward compatible.'],
    risks: [{ risk: 'Invalid cursor input.', mitigation: 'Validate cursor format with tests.' }],
    pieces: [{
      id: 'p1', title: 'Page cursor encoding', scope: 'Encode the import cursor.',
      targetPaths: ['src/cursor.ts', 'src/cursor.test.ts'],
      acceptanceChecks: ['Pages 10k rows'],
      verification: ['npx vitest run src/cursor.test.ts'],
      dependsOn: [],
      visualEvidenceRequired: false,
    }],
  };
  const fence = '```';
  const tick = async () => {
    clock.now = store.run(gh.id)!.nextPollAt;
    await engine.runNext();
  };

  // 1. Planner assigns Copilot, opens a draft PR with plan.md and adr.md, and completes.
  ports.state.files.set(fakeBaseMainSha, new Map());
  await tick();
  expect(ports.state.issues[0]?.assignment).toMatchObject({ baseBranch: 'main', model: gh.planner.model });
  clock.now += 10_000;
  const { pullNumber, taskId } = ports.copilot.openPull({
    closes: 42,
    files: {
      'docs/plans/issue-42/plan.md': [
        '# Plan', '## Problem', 'Imports fail.', '## Goals', 'Encode cursor.', '## Non-goals', 'No UI.',
        '## Approach', `${fence}mermaid\nflowchart LR\n  A --> B\n${fence}`, '## Risks', 'Cursor format.',
        '## Pieces', 'One piece.', `${fence}json\n${JSON.stringify(onePiece)}\n${fence}`,
      ].join('\n\n'),
      'docs/plans/issue-42/adr.md': [
        '# ADR', '## Context', 'Imports need paging.', '## Decision', 'Encode the cursor.',
        '## Alternatives considered', 'Offset paging.', '## Consequences', 'Stable pages.',
      ].join('\n\n'),
    },
  });
  ports.copilot.task(taskId, 'completed');
  await tick();
  expect(store.run(gh.id)).toMatchObject({ state: 'awaiting_approval', pull: { number: pullNumber } });

  // 2. Requester approves revision 1.
  await commands.decide({ id: 'alice' }, gh.id, { requestId: 'approve-1', revision: 1, decision: 'approve' });
  expect(store.run(gh.id)?.state).toBe('working');

  // 3. Decision note and implement mention are posted; Copilot commits and finishes.
  await tick();
  expect(ports.state.comments.some(({ body }) => body.includes('comment:decision:1'))).toBe(true);
  expect(ports.state.comments.some(({ body }) => body.includes('mention:implement:p1:1'))).toBe(true);
  clock.now += 10_000;
  const implTask = ports.copilot.newTask(pullNumber, 'in_progress');
  await tick();
  clock.now += 10_000;
  const reviewedHead = ports.copilot.commit(pullNumber, { 'src/cursor.ts': 'export const encode = () => "c";' });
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
  const verdict = {
    schemaVersion: 2,
    pieceId: 'p1',
    round: 1,
    headSha: reviewedHead,
    verdict: 'approve',
    criteriaChecks: [{ index: 1, status: 'pass', evidence: 'Verified 10k-row paging passes.' }],
    findings: [],
  };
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

function workspaceEngine(f: ReturnType<typeof checkedRun>) {
  const { store, effects, runId, pull, ports, clock, deps: { now } } = f;
  const mode = f.session.workMode;
  ports.state.now = now;
  pull.headRef = runBranchName(42, runId);
  let prompt = '';
  let change = { path: '', text: '' };
  const files = () => [{ path: change.path, previousPath: null }];
  const workspacesRoot = join(tmpdir(), 'owner-cycle');
  let commits = 0;
  const workspace: GitWorkspacePort = {
    async ensureWorkspace() {
      return {
        workspacePath: join(workspacesRoot, runId), relativePath: runId, headSha: pull.headSha,
        baseSha: fakeBaseMainSha, diverged: false,
      };
    },
    resetToHead: async () => {},
    validateChanges: async () => ({ ok: true, files: files() }),
    diffFiles: async () => files(),
    readFile: async (_ws, path) => path === change.path ? change.text : null,
    async commitAll() {
      const sha = (++commits).toString(16).padStart(40, 'a');
      ports.state.files.set(sha, new Map(ports.state.files.get(pull.headSha)).set(change.path, change.text));
      ports.state.ancestry.set(sha, new Set([pull.headSha]));
      return { sha, files: files() };
    },
    async push({ branchName, expectedSha }) {
      ports.state.branchHeads.set(branchName, expectedSha);
      pull.headSha = expectedSha;
      return { sha: expectedSha };
    },
    isAncestor: async () => true, scanConflictMarkers: unused, syncBaseAndTestMerge: unused,
    startConflictMerge: unused, resolutionDiff: unused, abortMergeIfActive: unused, cleanup: unused,
  };
  let localAlive = true;
  const dispatches: string[] = [];
  const midTurnRetries: boolean[] = [];
  const engine = createRunEngine({
    store, effects, now, visualEvidenceEnabled: () => false,
    access: {
      open: unused, openRepository: async () => ports.github,
      openLocal: async () => ({
        github: ports.github, host: toPullRequestHostPort(ports.github), gitAuth: async () => ({ username: '', token: '' }),
        copilotToken: unused, remoteUrl: null, author: { name: 'Test', email: 'test@example.test' },
      }),
    },
    local: {
      workspace, workspacesRoot,
      supervisor: {
        enqueue(input) {
          prompt = input.prompt;
          dispatches.push(input.passKind);
          if (input.passKind === 'fix_piece') midTurnRetries.push(input.prepareRetry !== undefined);
        },
        isLive: () => localAlive, abortAll: unused, abortForRun: unused, recoverInterrupted: () => 0,
      },
    },
    byoc: {
      instructionPin: (_id, role) => ({ digest: `pin-${role}`, builtinTools: ['get_run_context'] }),
      byoc: {
        enqueueLease(input) {
          expect(input.offer.expectedHeadSha).toBe(pull.headSha);
          expect(input.offer.loadoutDigest).toBe(`pin-${input.role}`);
          prompt = input.offer.prompt;
          dispatches.push(input.passKind);
          return {
            ...input, id: `lease-${dispatches.length}`, state: 'queued', epoch: 1, resultSha: null, lastAckedSeq: 0,
            errorCode: null, errorCategory: null, errorNote: null, consecutiveDeclines: 0,
            offeredAt: null, acceptedAt: null, lapsedAt: null, lapseDeadlineAt: null, endedAt: null, createdAt: now(), updatedAt: now(),
          };
        },
        getActiveLeaseForSession: () => null, listOpenQuestions: () => [], revokeRunLeases: unused,
      },
    },
  });
  const commands = createRunCommands({ ...f.deps, withCurrentRun: engine.withCurrentRun });
  const tick = async () => {
    clock.now = Math.max(now() + 1, store.run(runId)!.nextPollAt);
    await engine.runNext();
  };
  const agent = {
    prompt: () => prompt,
    async finish(path: string, text: string) {
      change = { path, text };
      const session = store.sessions(runId).find((row) => row.active)!;
      const resultSha = mode === 'byoc' ? ports.copilot.commit(pull.number, { [path]: text }) : null;
      store.updateLocalTurn(session.id, { status: 'completed', resultSha, endedAt: now() });
      await tick();
    },
  };
  return { commands, tick, agent, dispatches, midTurnRetries, workspace, engine, interrupt: () => { localAlive = false; } };
}

it.each([
  ['factory_managed', 'clean'], ['factory_managed', 'accept'], ['byoc', 'clean'], ['byoc', 'accept'],
] as const)('owner controls the next fix through the %s engine (%s)', async (mode, outcome) => {
  const db = openMigratedTestDb();
  databases.push(db);
  const f = checkedRun(db, 'alice', mode);
  const { commands, tick, agent, dispatches, midTurnRetries } = workspaceEngine(f);
  await ownerControlsNextFix(f, commands, tick, agent, outcome);
  expect(dispatches).toEqual(['implement_piece', 'review_piece', ...Array(4).fill(['fix_piece', 'review_piece']).flat(), 'implement_piece']);
  if (mode === 'factory_managed') expect(midTurnRetries).toEqual([true, true, false, false]);
});

async function requestedWorkspaceFix(mode: 'factory_managed' | 'byoc') {
  const db = openMigratedTestDb();
  databases.push(db);
  const f = await pendingPiece(db, 'alice', true, mode);
  const engine = workspaceEngine(f);
  const receipt = await engine.commands.act({ id: 'alice' }, f.runId, f.fix);
  return { ...f, ...engine, receipt };
}

it.each([
  ['factory_managed', 'failed'], ['factory_managed', 'interrupted'], ['factory_managed', 'question'], ['factory_managed', 'not_live'],
  ['byoc', 'failed'], ['byoc', 'runner_lost'], ['byoc', 'missing'], ['byoc', 'interrupted'], ['byoc', 'question'],
] as const)('requires fresh intent for a %s owner fix at the original verified head (%s)', async (mode, reason) => {
  const { tick, store, runId, pieceId, fix, commands, dispatches, receipt, head, interrupt } = await requestedWorkspaceFix(mode);
  await tick();
  const row = store.activeSession(runId, 'implementer', pieceId)!;
  if (reason === 'runner_lost') {
    store.block(runId, 'needs_recovery', 'RUNNER_LOST');
    await commands.act({ id: 'alice' }, runId, { requestId: 'reconnect', action: 'recheck' });
  } else if (reason === 'interrupted' && mode === 'factory_managed') {
    store.updateLocalTurn(row.id, { status: 'failed', errorCode: 'LOCAL_SESSION_INTERRUPTED' });
    store.updateSession(row.id, { active: false });
  } else if (reason === 'not_live') {
    interrupt();
  } else if (reason === 'question' && mode === 'byoc') {
    store.updateLocalTurn(row.id, { status: 'completed', resultSha: head, errorCode: 'AGENT_QUESTION' });
  } else if (reason !== 'interrupted') {
    store.updateLocalTurn(row.id, {
      status: reason === 'missing' ? 'completed' : 'failed', errorCode: reason === 'question' ? 'AGENT_QUESTION' : null,
    });
  }
  await tick();
  expect(store.run(runId)).toMatchObject({ state: 'needs_attention', attentionCode: 'PIECE_DECISION_REQUIRED' });
  expect(store.reviewControl(runId, pieceId)).toMatchObject({
    automaticClosed: true, ownerCycles: 1, lastUnchangedFixAttempt: null,
    decision: { disposition: 'pending', guidance: null, reviewAttempt: 1, branchHeadSha: head },
  });
  expect(store.reviewControl(runId, pieceId)?.decision?.id).not.toBe(fix.decisionId);
  expect(store.pieces(runId)[0]).toMatchObject({ roundsUsed: 2, openFindings: 2, state: 'in_review', blocker: null });
  expect(store.rounds(runId, pieceId)[0]?.state).toBe('posted');
  expect(store.activeSession(runId, 'implementer', pieceId)).toBeUndefined();
  expect(await commands.act({ id: 'alice' }, runId, fix)).toEqual(receipt);
  await tick();
  expect(dispatches).toEqual(['fix_piece']);
});

it.each(['factory_managed', 'byoc'] as const)(
  'reconciles an uncertain %s owner publication and recovers only review after a failed turn', async (mode) => {
    const { tick, store, runId, pieceId, ports, effects, pull, dispatches, commands } = await requestedWorkspaceFix(mode);
    await tick();
    const row = store.activeSession(runId, 'implementer', pieceId)!;
    const head = ports.copilot.commit(pull.number, { 'src/p1.ts': 'new' });
    ports.state.branchHeads.set(pull.headRef, head);
    const subject = `push:${pull.headRef}:${head}`;
    uncertain(effects, runId, pieceId, 'push_branch', subject);
    store.updateLocalTurn(row.id, { status: 'failed', resultSha: head });
    ports.fault('github.branch', 'refuse', 'PROVIDER_ERROR');
    await tick();
    expect(store.pieces(runId)[0]?.blocker).toBe('effect_uncertain');
    expect(store.reviewControl(runId, pieceId)?.decision?.disposition).toBe('claimed');
    expect(dispatches).toEqual(['fix_piece']);
    await tick();
    expect(effects.find(runId, 'push_branch', subject)?.state).toBe('confirmed');
    expect(store.run(runId)?.pull?.headSha).toBe(head);
    expect(store.reviewControl(runId, pieceId)).toMatchObject({ decision: null, ownerCycles: 1, automaticClosed: true });
    expect(store.pieces(runId)[0]).toMatchObject({ state: 'in_review', roundsUsed: 2, blocker: null });
    await tick();
    expect(dispatches).toEqual(['fix_piece', 'review_piece']);
    const reviewer = store.activeSession(runId, 'reviewer', pieceId)!;
    store.updateLocalTurn(reviewer.id, { status: 'failed' });
    await tick();
    for (const action of ['skip_piece', 'retry_piece'] as const) {
      expect(() => commands.act({ id: 'alice' }, runId, { action, requestId: action, pieceId })).toThrow('ACTION_UNAVAILABLE');
    }
    await commands.act({ id: 'alice' }, runId, { action: 'retry_review', requestId: 'review', pieceId });
    await tick();
    expect(dispatches).toEqual(['fix_piece', 'review_piece', 'review_piece']);
    expect(store.rounds(runId, pieceId).at(-1)).toMatchObject({ attempt: 3, headSha: head });
  },
);

it('never re-arms an owner grant after a rejected unpublished local fix', async () => {
  const { workspace, runId, pieceId, tick, commands, store, dispatches, fix, pull } = await requestedWorkspaceFix('factory_managed');
  await tick();
  const row = store.activeSession(runId, 'implementer', pieceId)!;
  store.updateLocalTurn(row.id, { status: 'completed' });
  workspace.validateChanges = async () => ({ ok: true, files: [{ path: 'docs/plans/issue-42/plan.md', previousPath: null }] });
  await tick();
  const hold = store.scopeHold(runId)!;
  expect(hold.pass).toBe('fix_piece');
  expect(hold.branchName).toBe(pull.headRef);
  await commands.act({ id: 'alice' }, runId, { action: 'recheck_scope', holdId: hold.id, requestId: 'scope' });
  await tick();
  expect(store.reviewControl(runId, pieceId)?.decision?.disposition).toBe('pending');
  expect(store.reviewControl(runId, pieceId)?.decision?.id).not.toBe(fix.decisionId);
  expect(store.pieces(runId)[0]?.roundsUsed).toBe(2);
  expect(dispatches).toEqual(['fix_piece']);
});

it('invalidates check evidence changed during local preparation before starting any owner turn', async () => {
  const { tick, runId, store, workspace, ports, head, dispatches } = await requestedWorkspaceFix('factory_managed');
  workspace.resetToHead = async () => { ports.state.statuses.set(head, []); };
  await tick();
  expect(store.reviewControl(runId, 'p1')?.decision).toMatchObject({ disposition: 'pending', failingChecks: [] });
  expect(store.pieces(runId)[0]?.roundsUsed).toBe(2);
  expect(dispatches).toEqual([]);
});

it('withdraws the unspent grant when the branch moves during workspace preparation', async () => {
  const { tick, runId, store, workspace, ports, pull, dispatches, head } = await requestedWorkspaceFix('factory_managed');
  workspace.resetToHead = async () => { ports.copilot.commit(pull.number, { 'src/other.ts': 'revision' }); };
  await tick();
  expect(store.reviewControl(runId, 'p1')?.decision).toBeNull();
  expect(store.rounds(runId, 'p1')[0]?.state).toBe('discarded');
  expect(store.run(runId)?.pull?.headSha).toBe(head);
  expect(dispatches).toEqual([]);
});

it.each(['factory_managed', 'byoc'] as const)(
  'returns a fresh decision instead of stranding an owner authorization when %s preparation fails', async (mode) => {
    const { tick, store, runId, workspace, pull, ports, dispatches, fix } = await requestedWorkspaceFix(mode);
    if (mode === 'factory_managed') {
      const ensure = workspace.ensureWorkspace;
      workspace.ensureWorkspace = async (input) => ({ ...await ensure(input), diverged: true });
    } else {
      delete pull.baseSha;
      ports.state.branchHeads.delete('main');
    }
    await tick();
    expect(store.reviewControl(runId, 'p1')?.decision).toMatchObject({ disposition: 'pending', reviewAttempt: 1 });
    expect(store.reviewControl(runId, 'p1')?.decision?.id).not.toBe(fix.decisionId);
    expect(store.run(runId)?.attentionCode).toBe('PIECE_DECISION_REQUIRED');
    expect(dispatches).toEqual([]);
  },
);

it.each(['failed', 'unchanged'] as const)('defers %s owner turn recovery until the original push is settled', async (result) => {
  const { tick, runId, store, effects, ports, pull, engine, head, dispatches } = await requestedWorkspaceFix('byoc');
  await tick();
  const row = store.activeSession(runId, 'implementer', 'p1')!;
  const subject = `push:${pull.headRef}:${'9'.repeat(40)}`;
  uncertain(effects, runId, 'p1', 'push_branch', subject);
  store.updateLocalTurn(row.id, { status: result === 'failed' ? 'failed' : 'completed', resultSha: head });
  await engine.refreshRun(runId);
  expect(store.reviewControl(runId, 'p1')?.decision?.disposition).toBe('claimed');
  expect(store.activeSession(runId, 'implementer', 'p1')?.id).toBe(row.id);
  expect(ports.calls).not.toContain('github.branch');
  await tick();
  expect(effects.find(runId, 'push_branch', subject)?.state).toBe('reserved');
  const control = store.reviewControl(runId, 'p1')!;
  if (result === 'failed') expect(control.decision?.disposition).toBe('pending');
  else expect(control.lastUnchangedFixAttempt).toBe(1);
  expect(dispatches).toEqual(['fix_piece']);
});

it('does not count or finish a local owner turn while the publication result is uncertain', async () => {
  const { tick, runId, store, effects, workspace, agent, dispatches, engine } = await requestedWorkspaceFix('factory_managed');
  const push = workspace.push;
  let publishes = 0;
  workspace.push = async (input) => {
    ++publishes;
    await push(input);
    throw new ApiFailure('PROVIDER_ERROR');
  };
  await tick();
  await agent.finish('src/p1.ts', 'fixed');
  await engine.refreshRun(runId);
  expect(store.reviewControl(runId, 'p1')?.decision?.disposition).toBe('claimed');
  expect(effects.unsettled(runId).map((effect) => effect.state)).toEqual(['uncertain']);
  await tick();
  await tick();
  expect(store.reviewControl(runId, 'p1')).toMatchObject({ decision: null, ownerCycles: 1 });
  expect(publishes).toBe(1);
  expect(dispatches).toEqual(['fix_piece', 'review_piece']);
});

it('a late failure cannot restore owner consent after Stop during evidence recovery', async () => {
  const { tick, runId, store, commands, ports, dispatches } = await requestedWorkspaceFix('factory_managed');
  await tick();
  const row = store.activeSession(runId, 'implementer', 'p1')!;
  store.updateLocalTurn(row.id, { status: 'failed' });
  const checkRuns = ports.github.checkRuns;
  ports.github.checkRuns = async (head) => {
    commands.stop({ id: 'alice' }, runId);
    return checkRuns(head);
  };
  await tick();
  expect(store.run(runId)?.state).toBe('stopping');
  expect(store.pieces(runId)[0]?.state).toBe('revising');
  expect(store.reviewControl(runId, 'p1')?.decision?.disposition).not.toBe('pending');
  expect(dispatches).toEqual(['fix_piece']);
});

it.each(['factory_managed', 'byoc'] as const)(
  'does not request reassessment after Stop during the last %s empty comparison', async (mode) => {
    const { tick, store, workspace, runId, ports, head, commands, dispatches } = await requestedWorkspaceFix(mode);
    await tick();
    const row = store.activeSession(runId, 'implementer', 'p1')!;
    store.updateLocalTurn(row.id, { status: 'completed', resultSha: mode === 'byoc' ? head : null });
    if (mode === 'byoc') {
      const ancestry = ports.github.compareAncestry;
      ports.github.compareAncestry = (...args) => {
        commands.stop({ id: 'alice' }, runId);
        return ancestry(...args);
      };
    } else {
      workspace.validateChanges = async () => {
        commands.stop({ id: 'alice' }, runId);
        return { ok: true, headSha: head, files: [] };
      };
    }
    await tick();
    expect(store.run(runId)?.state).toBe('stopping');
    expect(store.reviewControl(runId, 'p1')?.lastUnchangedFixAttempt).toBeNull();
    expect(store.pieces(runId)[0]?.state).toBe('revising');
    expect(dispatches).toEqual(['fix_piece']);
  },
);

it('rolls back a lost unchanged-result CAS without a push or a replacement owner session', async () => {
  const { tick, store, runId, head, dispatches } = await requestedWorkspaceFix('byoc');
  await tick();
  const row = store.activeSession(runId, 'implementer', 'p1')!;
  store.updateLocalTurn(row.id, { status: 'completed', resultSha: head });
  vi.spyOn(store, 'saveReviewControl').mockReturnValueOnce(false);
  await tick();
  expect(store.activeSession(runId, 'implementer', 'p1')?.id).toBe(row.id);
  expect(store.reviewControl(runId, 'p1')?.decision?.claimedSessionId).toBe(row.id);
  await tick();
  expect(store.reviewControl(runId, 'p1')).toMatchObject({ lastUnchangedFixAttempt: 1, ownerCycles: 1, decision: null });
  await tick();
  expect(dispatches).toEqual(['fix_piece', 'review_piece']);
});

it.each(['factory_managed', 'byoc'] as const)(
  'Stop between the %s claim commit and dispatch wins over the queued turn', async (mode) => {
    const { tick, store, runId, dispatches, commands } = await requestedWorkspaceFix(mode);
    store.setActivityBus({
      publish() {
        if (store.run(runId)?.state === 'working' && store.reviewControl(runId, 'p1')?.decision?.disposition === 'claimed') {
          commands.stop({ id: 'alice' }, runId);
        }
      },
      notifyFinalized() {},
    });
    await tick();
    expect(store.run(runId)?.state).toBe('stopping');
    expect(dispatches).toEqual([]);
  },
);

function remediationFixture() {
  const f = fixture({ githubPieces });
  const { db, store, effects, ports, clock, engine, run: factory } = f;
  store.transition(factory.id, ['planning'], 'stopped');
  const run = seedRun(db, store, { workMode: 'github_managed' });
  const { pullNumber, taskId } = ports.copilot.openPull({ closes: 42, files: {} });
  ports.copilot.task(taskId, 'completed');
  const pull = ports.state.pulls[0]!;
  const v2Plan: Plan = {
    schemaVersion: 2,
    issueNumber: 42,
    summary: plan.summary,
    goal: 'Encode and page import rows.',
    nonGoals: ['No UI changes.'],
    constraints: ['Keep existing API backward compatible.'],
    risks: [{ risk: 'Cursor mismatch.', mitigation: 'Test round-trip cursor encoding.' }],
    pieces: plan.pieces.map((piece) => ({
      ...piece,
      targetPaths: [`src/${piece.id}.ts`],
      verification: [`npx vitest run src/${piece.id}.test.ts`],
      visualEvidenceRequired: false,
    })),
  };
  store.setPull(run.id, { number: pullNumber, url: pull.url, headSha: pull.headSha });
  store.appendRevision(run.id, v2Plan, { headSha: pull.headSha, outsideFiles: 0 });
  store.decideRevision(run.id, 1, 'approve', null);
  store.createPieces(run.id, v2Plan);
  store.transition(run.id, ['planning'], 'working');
  store.updatePiece(run.id, 'p1', { state: 'in_review', attempts: 1 });
  const reviewer = store.addSession({
    runId: run.id, pieceId: 'p1', role: 'reviewer', workMode: 'github_managed', model: 'auto',
    reasoningEffort: null, sessionId: taskId, headSha: pull.headSha, pendingTurnId: null,
  });
  store.updateSession(reviewer.id, { active: false });
  const round = store.addRound({ runId: run.id, pieceId: 'p1', headSha: pull.headSha, reviewerSession: reviewer.id });
  const verdict = {
    schemaVersion: 2 as const, pieceId: 'p1', round: 1, headSha: round.headSha, verdict: 'approve' as const, findings: [],
    criteriaChecks: [{ index: 1, status: 'pass' as const, evidence: 'The paging test passed.' }],
  };
  const headSha = ports.copilot.commit(pullNumber, {
    [reviewPath(42, 'p1', 1)]: `# Review\n\nChecked paging.\n\n\`\`\`json\n${JSON.stringify(verdict)}\n\`\`\``,
  });
  store.setPull(run.id, { number: pullNumber, url: pull.url, headSha });
  store.updateRound(run.id, 'p1', round.attempt, { state: 'posted', verdict });
  const decision = effects.reserve({
    runId: run.id, pieceId: null, kind: 'post_comment', subject: 'comment:decision:1', generation: 1,
  });
  effects.confirm(decision.id, 'decision-comment');
  const capabilities: RunCapabilities = { options: unused, admit: unused, offered: () => true };
  const commands = createRunCommands({
    store, effects, capabilities, access: () => 'valid', requestKey: new Uint8Array(32), now: () => clock.now,
    withCurrentRun: engine.withCurrentRun,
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

async function ownerRemediation() {
  const world = remediationFixture();
  const { run, store, tick, commands } = world;
  store.updatePiece(run.id, 'p1', { roundsUsed: 2 });
  await tick();
  const decision = store.reviewControl(run.id, 'p1')!.decision!;
  const request = {
    action: 'request_fix_review' as const, requestId: 'native', pieceId: 'p1', decisionId: decision.id,
    expectedHeadSha: decision.branchHeadSha, reviewAttempt: decision.reviewAttempt, guidance: 'Handle the bounded case.',
  };
  const receipt = await commands.act({ id: 'alice' }, run.id, request);
  return { ...world, decision, request, receipt };
}

it('reuses the native owner fix row through rate limits, uncertain delivery and restart, even after publication', async () => {
  const { db, ports, store, run, decision, request, receipt, commands, tick, effects, clock, open, pullNumber } =
    await ownerRemediation();
  const original = ports.github.createComment;
  const rows: string[] = [];
  ports.github.createComment = async (number, body) => {
    expect(db.inTransaction).toBe(false);
    const id = store.activeSession(run.id, 'implementer', 'p1')!.id;
    if (store.reviewControl(run.id, 'p1')?.decision?.claimedSessionId === id) rows.push(id);
    return original(number, body);
  };
  ports.fault('github.createComment', 'rate_limit');
  await tick();
  const claimed = store.reviewControl(run.id, 'p1')!;
  const row = store.activeSession(run.id, 'implementer', 'p1');
  expect(row?.pendingTurnId).toContain(decision.id);
  expect(claimed.decision).toMatchObject({ disposition: 'claimed', claimedSessionId: row!.id });
  const subject = row!.pendingTurnId!;
  expect(effects.find(run.id, 'post_comment', subject)).toMatchObject({ state: 'reserved', attempts: 0 });
  ports.fault('github.createComment', 'lose');
  await tick();
  expect(effects.find(run.id, 'post_comment', subject)).toMatchObject({ state: 'uncertain', attempts: 1 });
  expect(rows).toEqual([row!.id, row!.id]);
  expect(ports.state.comments.length).toBe(1);
  expect(ports.state.comments[0]!.body.includes('Handle the cursor.')).toBe(true);
  expect(await commands.act({ id: 'alice' }, run.id, request)).toEqual(receipt);
  const engine = createRunEngine({ store, effects, access: { open }, now: () => clock.now });
  engine.recoverInterrupted();
  clock.now += reconcileDelayMs;
  ports.copilot.newTask(pullNumber, 'completed');
  const result = ports.copilot.commit(pullNumber, { 'src/cursor.ts': 'corrected' });
  ports.fault('github.findCommentByMarker', 'refuse', 'PROVIDER_ERROR');
  await engine.refreshRun(run.id);
  expect(store.reviewControl(run.id, 'p1')).toEqual(claimed);
  expect(store.pieces(run.id)[0]?.blocker).toBe('effect_uncertain');
  await engine.refreshRun(run.id);
  expect(effects.find(run.id, 'post_comment', subject)?.state).toBe('confirmed');
  expect(store.pieces(run.id)[0]).toMatchObject({ state: 'revising', roundsUsed: 2 });
  await engine.refreshRun(run.id);
  expect(store.run(run.id)?.pull?.headSha).toBe(result);
  expect(store.reviewControl(run.id, 'p1')).toMatchObject({ decision: null, automaticClosed: true, ownerCycles: 1 });
  expect(store.sessions(run.id).filter((session) => session.role === 'implementer')).toHaveLength(1);
  expect(ports.state.comments.length).toBe(1);
});

it('rolls back the owner fix row if its transactional claim loses the version check', async () => {
  const { db, run, store, tick, ports } = await ownerRemediation();
  let attempted = false;
  const save = vi.spyOn(store, 'saveReviewControl').mockImplementationOnce((_run, _piece, _version, next) => {
    attempted = db.inTransaction && next.decision?.claimedSessionId === store.activeSession(run.id, 'implementer', 'p1')?.id;
    return false;
  });
  await tick();
  expect(attempted).toBe(true);
  expect(store.sessions(run.id).map((session) => session.role)).toEqual(['reviewer']);
  expect(store.reviewControl(run.id, 'p1')?.decision?.disposition).toBe('requested');
  expect(ports.calls).not.toContain('github.createComment');
  save.mockRestore();
  await tick();
  expect(store.reviewControl(run.id, 'p1')?.decision?.disposition).toBe('claimed');
});

it('withdraws a requested native fix when the same-count feedback changes before dispatch', async () => {
  const { run, store, ports, tick } = await ownerRemediation();
  ports.state.copilotReviews[0]!.findings[0]!.summary = 'Updated synthetic finding.';
  await tick();
  expect(ports.calls).not.toContain('github.createComment');
  expect(store.reviewControl(run.id, 'p1')).toMatchObject({ decision: null, automaticClosed: true, ownerCycles: 1 });
  expect(store.rounds(run.id, 'p1')[0]?.state).toBe('discarded');
  expect(store.pieces(run.id)[0]?.blocker).toBe('reviewer_failed');
});

it('reuses a deferred claim after a busy PR, then withdraws it without a write if evidence disappears', async () => {
  const { ports, tick, clock, run, store, pullNumber } = await ownerRemediation();
  ports.fault('github.createComment', 'rate_limit');
  await tick();
  const original = store.activeSession(run.id, 'implementer', 'p1')!;
  clock.now++;
  const busy = ports.copilot.newTask(pullNumber, 'waiting_for_user');
  await tick();
  expect(store.activeSession(run.id, 'implementer', 'p1')?.id).toBe(original.id);
  expect(store.reviewControl(run.id, 'p1')?.decision?.disposition).toBe('claimed');
  ports.copilot.task(busy, 'completed');
  ports.state.copilotReviews.length = 0;
  await tick();
  expect(store.pieces(run.id)[0]?.blocker).toBe('reviewer_failed');
  expect(store.rounds(run.id, 'p1')[0]?.state).toBe('posted');
  expect(store.activeSession(run.id, 'implementer', 'p1')).toBeUndefined();
  expect(ports.state.comments.length).toBe(0);
});

it('does not credit a completed task from before the authorized mention was actually sent', async () => {
  const { ports, tick, clock, run, store, pullNumber } = await ownerRemediation();
  ports.fault('github.createComment', 'rate_limit');
  await tick();
  const original = store.activeSession(run.id, 'implementer', 'p1')!;
  clock.now++;
  const intervening = ports.copilot.newTask(pullNumber, 'in_progress');
  await tick();
  ports.copilot.task(intervening, 'completed');
  await tick();
  expect(ports.state.comments.length).toBe(1);
  expect(store.activeSession(run.id, 'implementer', 'p1')?.id).toBe(original.id);
  store.schedule(run.id, clock.now + 601_000);
  await tick();
  expect(store.reviewControl(run.id, 'p1')).toMatchObject({
    ownerCycles: 1, lastUnchangedFixAttempt: null, decision: { disposition: 'pending', reviewAttempt: 1 },
  });
});

it('does not count a late completion from the preceding reviewer as an unchanged owner fix', async () => {
  const { ports, tick, clock, run, store } = await ownerRemediation();
  const reviewer = store.sessions(run.id)[0]!;
  await tick();
  clock.now++;
  ports.copilot.task(reviewer.sessionId!, 'completed');
  store.schedule(run.id, clock.now + 601_000);
  await tick();
  expect(store.reviewControl(run.id, 'p1')).toMatchObject({
    lastUnchangedFixAttempt: null, decision: { disposition: 'pending', reviewAttempt: 1 },
  });
});

it('settles an uncertain owner mention before withdrawing its binding on a changed target', async () => {
  const { tick, ports, run, store, engine } = await ownerRemediation();
  ports.fault('github.createComment', 'lose');
  await tick();
  const row = store.activeSession(run.id, 'implementer', 'p1')!;
  ports.state.pulls[0]!.baseRef = 'other';
  await engine.refreshRun(run.id);
  expect(store.scopeHold(run.id)).toBeNull();
  expect(store.reviewControl(run.id, 'p1')?.decision?.claimedSessionId).toBe(row.id);
  ports.state.pulls[0]!.baseRef = 'main';
  await tick();
  expect(store.activeSession(run.id, 'implementer', 'p1')?.id).toBe(row.id);
  expect(store.pieces(run.id)[0]?.state).toBe('revising');
  expect(ports.state.comments.length).toBe(1);
});

it('does not apply a late mention confirmation after Stop', async () => {
  const { ports, tick, run, store, commands } = await ownerRemediation();
  const send = ports.github.createComment;
  ports.github.createComment = async (...args) => {
    const result = await send(...args);
    commands.stop({ id: 'alice' }, run.id);
    return result;
  };
  await tick();
  expect(store.run(run.id)?.state).toBe('stopping');
  expect(store.rounds(run.id, 'p1')[0]?.state).toBe('posted');
  expect(store.pieces(run.id)[0]).toMatchObject({ state: 'in_review', roundsUsed: 2 });
  await tick();
  expect(store.run(run.id)?.state).toBe('stopped');
  expect(store.rounds(run.id, 'p1')[0]?.state).toBe('discarded');
});

it.each(['protected', 'incomplete'] as const)('requires original scope proof for a failed native fix (%s)', async (mode) => {
  const { ports, run, tick, store, clock, pullNumber, decision, commands } = await ownerRemediation();
  await tick();
  clock.now++;
  ports.copilot.newTask(pullNumber, 'failed');
  if (mode === 'protected') ports.copilot.commit(pullNumber, { 'docs/plans/issue-42/plan.md': 'edit' });
  else vi.spyOn(ports.github, 'compare').mockResolvedValueOnce({ files: [], complete: false });
  await tick();
  const hold = store.scopeHold(run.id)!;
  expect(hold).toMatchObject({ pass: 'fix_piece', startSha: decision.branchHeadSha });
  expect(store.reviewControl(run.id, 'p1')?.decision).toBeNull();
  if (mode === 'incomplete') {
    await commands.act({ id: 'alice' }, run.id, { action: 'recheck_scope', requestId: 'verify', holdId: hold.id });
    await tick();
    expect(store.reviewControl(run.id, 'p1')?.decision).toMatchObject({ disposition: 'pending', reviewAttempt: 1 });
    expect(store.sessions(run.id).map((session) => session.role)).toEqual(['reviewer', 'implementer']);
  }
});

it('does not create a new decision at a stale head that moved on the final owner dispatch read', async () => {
  const { tick, ports, store, run, pullNumber } = await ownerRemediation();
  const tasks = ports.tasks.tasksSince;
  const read = ports.github.pull;
  ports.tasks.tasksSince = async (...args) => {
    let reads = 0;
    ports.github.pull = (number) => {
      if (++reads === 3) ports.copilot.commit(pullNumber, { 'src/cursor.ts': 'new head' });
      return read(number);
    };
    return tasks(...args);
  };
  await tick();
  expect(store.reviewControl(run.id, 'p1')?.decision).toBeNull();
  expect(store.rounds(run.id, 'p1')[0]?.state).toBe('discarded');
  expect(ports.state.comments.length).toBe(0);
});

it('restores consent rather than sending a truncated owner fix with oversized native evidence', async () => {
  const { ports, store, run, tick, commands, pullNumber } = remediationFixture();
  const head = store.run(run.id)!.pull!.headSha;
  const ref = 'RR_large';
  ports.state.copilotReviews.push({
    pullNumber, headSha: head, providerRef: ref, state: 'completed', findings: [],
    feedback: Array.from({ length: 21 }, () => ({ source: 'review_body' as const, body: 'x'.repeat(4_000) })),
  });
  vi.mocked(ports.github.requestCopilotReview).mockResolvedValueOnce({ status: 'pending', providerRef: ref });
  store.updatePiece(run.id, 'p1', { roundsUsed: 2 });
  await tick();
  const decision = store.reviewControl(run.id, 'p1')!.decision!;
  await commands.act({ id: 'alice' }, run.id, {
    action: 'request_fix_review', pieceId: 'p1', expectedHeadSha: head, decisionId: decision.id, reviewAttempt: 1, requestId: 'large',
  });
  await tick();
  expect(store.reviewControl(run.id, 'p1')?.decision?.disposition).toBe('pending');
  expect(store.reviewControl(run.id, 'p1')?.decision?.id).not.toBe(decision.id);
  expect(ports.calls).not.toContain('github.createComment');
});

it.each(['failed', 'refused', 'not_started', 'deferred_failure', 'idle', 'interrupted', 'refusal_with_lost_read'] as const)(
  'a %s owner mention at the original head needs new consent and a distinct effect', async (outcome) => {
    const { run, store, ports, tick, clock, pullNumber, commands, decision, request, receipt, effects } = await ownerRemediation();
    if (outcome === 'refused' || outcome === 'refusal_with_lost_read') ports.fault('github.createComment', 'refuse');
    if (outcome === 'refusal_with_lost_read') {
      const send = ports.github.createComment;
      ports.github.createComment = async (...args) => {
        vi.spyOn(ports.github, 'pull').mockResolvedValueOnce(null);
        return send(...args);
      };
    }
    if (outcome === 'deferred_failure') ports.fault('github.createComment', 'rate_limit');
    await tick();
    if (outcome === 'deferred_failure') {
      ports.fault('github.createComment', 'refuse');
      await tick();
    } else if (outcome === 'failed' || outcome === 'idle') {
      clock.now++;
      const task = ports.copilot.newTask(pullNumber, 'in_progress');
      await tick();
      ports.copilot.task(task, outcome);
      await tick();
    } else if (outcome === 'interrupted' || outcome === 'refusal_with_lost_read') {
      if (outcome === 'interrupted') {
        const row = store.activeSession(run.id, 'implementer', 'p1')!;
        store.updateSession(row.id, { active: false });
      }
      await tick();
    } else if (outcome === 'not_started') {
      store.schedule(run.id, clock.now + 601_000);
      await tick();
    }
    const next = store.reviewControl(run.id, 'p1')!;
    expect(next).toMatchObject({ automaticClosed: true, ownerCycles: 1, decision: {
      disposition: 'pending', reviewAttempt: 1, guidance: null, nativeReview: decision.nativeReview,
    } });
    expect(next.decision?.id).not.toBe(decision.id);
    expect(store.run(run.id)?.attentionCode).toBe('PIECE_DECISION_REQUIRED');
    expect(await commands.act({ id: 'alice' }, run.id, request)).toEqual(receipt);
    await commands.act({ id: 'alice' }, run.id, {
      ...request, requestId: 'next', decisionId: next.decision!.id, guidance: 'This attempt only.',
    });
    await tick();
    const subjects = effects.all(run.id).filter(({ subject }) => subject.startsWith('mention:fix:')).map(({ subject }) => subject);
    expect(subjects).toHaveLength(2);
    expect(subjects[0]).toContain(decision.id);
    expect(subjects[1]).toContain(next.decision!.id);
    expect(store.reviewControl(run.id, 'p1')?.ownerCycles).toBe(2);
    expect(store.pieces(run.id)[0]?.roundsUsed).toBe(2);
  },
);

it('revalidates the disclosure again after proving an uncertain owner comment absent', async () => {
  const { tick, store, run, ports, engine, effects, decision } = await ownerRemediation();
  ports.fault('github.createComment', 'refuse', 'PROVIDER_ERROR');
  await tick();
  const row = store.activeSession(run.id, 'implementer', 'p1')!;
  await engine.refreshRun(run.id);
  expect(effects.find(run.id, 'post_comment', row.pendingTurnId!)?.state).toBe('uncertain');
  ports.state.statuses.set(decision.branchHeadSha, [{ context: 'late-check', state: 'error', url: null }]);
  await tick();
  expect(store.reviewControl(run.id, 'p1')?.decision).toMatchObject({
    disposition: 'pending', failingChecks: [{ name: 'late-check' }],
  });
  expect(store.activeSession(run.id, 'implementer', 'p1')).toBeUndefined();
  expect(ports.calls.filter((name) => name === 'github.createComment')).toHaveLength(1);
  expect(ports.state.comments.length).toBe(0);
});

it('keeps an unspent authorization without opening provider access until ownership can be freshly verified', async () => {
  const { store, effects, run, open, clock, ports } = await ownerRemediation();
  const engine = createRunEngine({
    store, effects, access: { open }, now: () => clock.now,
    verifyOwnershipBeforeWrite: async (_run, _signal, fresh) => fresh ? 'unverified' : 'owned',
  });
  open.mockClear();
  await expect(engine.refreshRun(run.id)).rejects.toThrow('TEMPORARILY_UNAVAILABLE');
  expect(open).not.toHaveBeenCalled();
  expect(store.reviewControl(run.id, 'p1')?.decision?.disposition).toBe('requested');
  expect(ports.state.comments.length).toBe(0);
});

it('recovers a published failed owner mention with review only and ignores late completion after Stop', async () => {
  for (const stop of [false, true]) {
    const { run, store, ports, commands, tick, clock, pullNumber, decision } = await ownerRemediation();
    await tick();
    clock.now++;
    const task = ports.copilot.newTask(pullNumber, 'in_progress');
    await tick();
    const head = ports.copilot.commit(pullNumber, { 'src/cursor.ts': 'edited' });
    ports.copilot.task(task, stop ? 'completed' : 'failed');
    if (stop) {
      const compare = ports.github.compare;
      ports.github.compare = async (...args) => {
        ports.github.compare = compare;
        commands.stop({ id: 'alice' }, run.id);
        return compare(...args);
      };
    }
    await tick();
    if (stop) {
      expect(store.run(run.id)).toMatchObject({ state: 'stopping', pull: { headSha: decision.branchHeadSha } });
      await tick();
      expect(store.run(run.id)?.state).toBe('stopped');
      expect(ports.state.comments.length).toBe(1);
    } else {
      expect(store.run(run.id)).toMatchObject({ state: 'working', pull: { headSha: head } });
      expect(store.reviewControl(run.id, 'p1')?.decision).toBeNull();
      await tick();
      expect(store.rounds(run.id, 'p1').at(-1)).toMatchObject({ attempt: 2, headSha: head, state: 'reviewing' });
      expect(store.sessions(run.id).filter((row) => row.role === 'implementer')).toHaveLength(1);
    }
  }
});

it('never spends a rate-limited owner grant after a protected edit, even after a scope correction', async () => {
  const { ports, store, run, tick, pullNumber, decision, commands } = await ownerRemediation();
  ports.fault('github.createComment', 'rate_limit');
  await tick();
  const path = reviewPath(42, 'p1', 1);
  ports.copilot.commit(pullNumber, { [path]: 'untrusted' });
  await tick();
  expect(store.scopeHold(run.id)?.startSha).toBe(decision.branchHeadSha);
  expect(store.reviewControl(run.id, 'p1')?.decision).toBeNull();
  ports.state.pulls[0]!.headSha = decision.branchHeadSha;
  await commands.act({ id: 'alice' }, run.id, {
    action: 'recheck_scope', requestId: 'scope', holdId: store.scopeHold(run.id)!.id,
  });
  await tick();
  expect(store.rounds(run.id, 'p1').at(-1)?.state).toBe('reviewing');
  expect(ports.state.comments.filter(({ body }) => body.includes('subject=mention:fix:')).length).toBe(0);
});

it('carries original native evidence through two verified unchanged owner cycles without another native request', async () => {
  const { ports, run, store, commands, tick, clock, pullNumber, decision, request } = await ownerRemediation();
  for (const cycle of [1, 2]) {
    await tick();
    const headSha = store.run(run.id)!.pull!.headSha;
    clock.now++;
    const task = ports.copilot.newTask(pullNumber, 'in_progress');
    await tick();
    ports.copilot.task(task, 'completed');
    await tick();
    expect(store.reviewControl(run.id, 'p1')?.decision).toBeNull();
    await tick();
    const round = cycle + 1;
    const verdict = {
      schemaVersion: 2, pieceId: 'p1', round, headSha, verdict: 'approve', findings: [],
      criteriaChecks: [{ index: 1, status: 'pass', evidence: 'Checked offsets.' }],
    };
    clock.now++;
    ports.copilot.newTask(pullNumber, 'completed');
    const nextHead = ports.copilot.commit(pullNumber, {
      [reviewPath(42, 'p1', round)]: `# Review\n\nVerified offsets.\n\n\`\`\`json\n${JSON.stringify(verdict)}\n\`\`\``,
    });
    await tick();
    await tick();
    const current = store.reviewControl(run.id, 'p1')!;
    expect(current).toMatchObject({ ownerCycles: cycle, lastUnchangedFixAttempt: cycle, decision: {
      disposition: 'pending', reviewAttempt: round, nativeReview: decision.nativeReview,
      branchHeadSha: nextHead, reviewedSha: headSha,
    } });
    await commands.act({ id: 'alice' }, run.id, {
      action: cycle === 1 ? 'request_fix_review' : 'accept_piece_risk', requestId: `native-${cycle}`, pieceId: request.pieceId,
      reviewAttempt: round, expectedHeadSha: nextHead, decisionId: current.decision!.id,
    });
  }
  expect(ports.calls.filter((name) => name === 'github.requestCopilotReview')).toHaveLength(1);
  expect(store.pieces(run.id)[0]).toMatchObject({ state: 'ready', roundsUsed: 2, openFindings: 1 });
});

it('revalidates established native feedback without a request, including when checks go green', async () => {
  const { run, store, ports, tick, commands } = remediationFixture();
  store.updatePiece(run.id, 'p1', { roundsUsed: 2 });
  await tick();
  const pending = store.reviewControl(run.id, 'p1')!.decision!;
  const action = {
    action: 'accept_piece_risk', requestId: 'risk', pieceId: 'p1', decisionId: pending.id,
    expectedHeadSha: pending.branchHeadSha, reviewAttempt: pending.reviewAttempt,
  } as const;
  const last = ports.state.copilotReviews.pop()!;
  ports.calls.length = 0;
  await expect(commands.act({ id: 'alice' }, run.id, action)).rejects.toThrow('ACTION_UNAVAILABLE');
  expect(store.reviewControl(run.id, 'p1')?.decision).toEqual(pending);
  expect(store.pieceDecisions(run.id)).toEqual([]);
  ports.state.copilotReviews.push(last);
  ports.state.statuses.set(pending.branchHeadSha, [{ context: 'build', state: 'success', url: null }]);
  await commands.act({ id: 'alice' }, run.id, { ...action, action: 'recheck_piece' });
  expect(store.run(run.id)?.attentionCode).toBe('PIECE_DECISION_REQUIRED');
  expect(store.pieces(run.id)[0]).toMatchObject({ state: 'in_review', openFindings: 1, checks: 'passed' });
  expect(store.reviewControl(run.id, 'p1')?.decision?.nativeReview).toEqual(pending.nativeReview);
  expect(ports.calls).not.toContain('github.requestCopilotReview');
  expect(ports.calls).not.toContain('github.createComment');
});

it.each(['accept_piece_risk', 'request_fix_review', 'recheck_piece'] as const)(
  'withdraws a decision after native feedback changes during %s and allows only a fresh review', async (action) => {
    const { run, store, ports, tick, commands } = remediationFixture();
    const owner = { id: 'alice' };
    const pieceId = 'p1';
    store.updatePiece(run.id, pieceId, { roundsUsed: 2 });
    await tick();
    const control = store.reviewControl(run.id, pieceId)!;
    const pending = control.decision!;
    const round = store.rounds(run.id, pieceId)[0]!;
    const review = ports.state.copilotReviews[0]!;
    if (action === 'recheck_piece') review.findings = [];
    else review.findings[0]!.summary = 'Updated synthetic finding';
    ports.calls.length = 0;

    const requestId = 'stale';
    await expect(commands.act(owner, run.id, {
      action, requestId, pieceId, decisionId: pending.id, expectedHeadSha: pending.branchHeadSha,
      reviewAttempt: pending.reviewAttempt,
    })).rejects.toThrow('ACTION_UNAVAILABLE');
    expect(store.reviewControl(run.id, pieceId)).toEqual({ ...control, version: control.version + 1, decision: null });
    expect(store.pieceDecisions(run.id)).toEqual([]);
    expect(store.run(run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'PIECES_BLOCKED', resumeState: 'working' });
    expect(store.pieces(run.id)[0]).toMatchObject({ state: 'in_review', blocker: 'reviewer_failed', openFindings: 1, roundsUsed: 2 });
    expect(store.rounds(run.id, pieceId)[0]).toMatchObject({
      state: 'discarded', verdict: round.verdict, apiReviewProviderRef: round.apiReviewProviderRef,
      apiReviewFindingCount: 1, apiReviewReason: round.apiReviewReason,
    });
    await tick();
    expect(ports.calls).not.toContain('github.createComment');
    for (const shortcut of ['retry_piece', 'skip_piece'] as const) {
      expect(() => commands.act(owner, run.id, { action: shortcut, pieceId, requestId })).toThrow('ACTION_UNAVAILABLE');
    }
    await commands.act(owner, run.id, { action: 'retry_review', pieceId, requestId });
    await tick();
    expect(store.rounds(run.id, pieceId)).toMatchObject([
      { attempt: 1, state: 'discarded' }, { attempt: 2, state: 'reviewing', headSha: pending.branchHeadSha },
    ]);
    expect(store.reviewControl(run.id, pieceId)).toMatchObject({ automaticClosed: true, ownerCycles: 0 });
    expect(store.sessions(run.id).map(({ role }) => role)).toEqual(['reviewer', 'reviewer']);
    expect(ports.calls).not.toContain('github.requestCopilotReview');
  },
);

it('polls cannot release a decision, even after restart, grant recovery, and a refresh', async () => {
  const { run, store, ports, tick, engine, clock, open, effects, offered, workModes, commands } = remediationFixture();
  store.updatePiece(run.id, 'p1', { roundsUsed: 2 });
  await tick();
  const control = store.reviewControl(run.id, 'p1');
  expect(control?.decision?.disposition).toBe('pending');
  expect(store.run(run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'PIECE_DECISION_REQUIRED' });
  const sessionCount = store.sessions(run.id).length;
  const commentCount = ports.state.comments.length;
  const phases = { githubPieces: vi.fn<Phase>(githubPieces) };
  const restarted = createRunEngine({ store, effects, access: { open }, offered, workModes, phases, now: () => clock.now });
  restarted.recoverInterrupted();
  clock.now += 3_600_000;
  expect(store.nextDue(clock.now)).toBeUndefined();
  await engine.runNext();
  await restarted.refreshRun(run.id);
  store.block(run.id, 'needs_auth', 'REAUTH_REQUIRED');
  await restarted.refreshRun(run.id);
  expect(store.run(run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'PIECE_DECISION_REQUIRED' });
  expect(store.reviewControl(run.id, 'p1')).toEqual(control);
  expect(store.pieces(run.id).map(({ state }) => state)).toEqual(['in_review', 'pending']);
  expect(phases.githubPieces).not.toHaveBeenCalled();
  expect(store.sessions(run.id)).toHaveLength(sessionCount);
  expect(ports.state.comments).toHaveLength(commentCount);
  commands.stop({ id: 'alice' }, run.id);
  await restarted.refreshRun(run.id);
  expect(store.run(run.id)?.state).toBe('stopped');
});

it('preserves a native finding during check access loss and waits for a complete listing before holding', async () => {
  const { run, store, ports, tick } = remediationFixture();
  store.updatePiece(run.id, 'p1', { roundsUsed: 2 });
  ports.fault('github.checkRuns', 'reauth');
  await tick();
  expect(store.run(run.id)?.state).toBe('needs_auth');
  expect(store.rounds(run.id, 'p1')[0]).toMatchObject({ state: 'posted', apiReviewFindingCount: 1 });
  ports.fault('github.statuses', 'refuse', 'PROVIDER_ERROR');
  await tick();
  expect(store.reviewControl(run.id, 'p1')).toBeNull();
  expect(store.pieces(run.id)[0]?.state).toBe('in_review');
  await tick();
  expect(store.run(run.id)?.attentionCode).toBe('PIECE_DECISION_REQUIRED');
  expect(store.reviewControl(run.id, 'p1')?.decision?.nativeReview?.findingCount).toBe(1);
  expect(ports.calls.filter((name) => name === 'github.requestCopilotReview')).toHaveLength(1);
});

it('can advance a restored grant generation without ever advertising a pending decision as working', async () => {
  const { run, store, engine, open, offered, tick } = remediationFixture();
  store.updatePiece(run.id, 'p1', { roundsUsed: 2 });
  await tick();
  const control = store.reviewControl(run.id, 'p1');
  const before = store.activity(run.id, 1)[0]!.id;
  open.mockRejectedValueOnce(new RunAccessLost('GENERATION_ADVANCED', 2));
  await engine.refreshRun(run.id);
  expect(store.run(run.id)).toMatchObject({ connectionGeneration: 2, attentionCode: 'PIECE_DECISION_REQUIRED' });
  store.block(run.id, 'needs_auth', 'REAUTH_REQUIRED');
  await engine.refreshRun(run.id);
  offered.mockReturnValueOnce(false);
  await engine.refreshRun(run.id);
  expect(store.run(run.id)?.attentionCode).toBe('RUNS_DISABLED');
  await engine.refreshRun(run.id);
  expect(store.run(run.id)?.attentionCode).toBe('PIECE_DECISION_REQUIRED');
  expect(store.reviewControl(run.id, 'p1')).toEqual(control);
  const transitions = store.activity(run.id, 20).filter((row) => row.kind === 'state' && row.id > before);
  expect(transitions.map(({ label }) => label)).not.toContain('Working');
});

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
  const githubPieces = vi.fn<Phase>(async () => {});
  const { engine, store, effects, ports, open, clock, run } = fixture({ githubPieces });
  work(store, run.id, ['implementing', 'filed']);
  store.updatePiece(run.id, 'p1', { issueNumber: 43, issueId: '100043', issueUrl: 'https://github.com/org/repo/issues/43' });
  uncertain(effects, run.id, 'p1', 'assign_copilot', 'assign:p1:1');
  clock.now += reconcileDelayMs;
  open.mockRejectedValueOnce(new RunAccessLost('GENERATION_ADVANCED', 2));
  ports.fault('github.issue', 'refuse', 'PROVIDER_ERROR');

  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'working', connectionGeneration: 2 });
  expect(store.pieces(run.id).map(({ blocker }) => blocker)).toEqual(['effect_uncertain', null]);
  expect(githubPieces).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    run: expect.objectContaining({ connectionGeneration: 2 }),
  }));
  expect(ports.calls.filter((call) => call === 'github.issue')).toHaveLength(2);
});

it('deduplicates safe worker failure notes and supports immediate refreshRun', async () => {
  const exporter = new InMemoryLogRecordExporter();
  logs.setGlobalLoggerProvider(new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter })] }));
  try {
    let failCount = 2;
    const planningPhase = vi.fn<Phase>(async () => {
      if (failCount-- > 0) throw new ApiFailure('PROVIDER_ERROR');
    });
    const { engine, store, clock, run } = fixture({ githubPlanning: planningPhase });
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
    const workerErrors = exporter.getFinishedLogRecords().filter(
      (r) => r.severityText === 'ERROR' && r.body === 'OPERATION_FAILED' && r.attributes['error.code'] === 'TEAM_RUN_WORKER_FAILED',
    );
    expect(workerErrors).toHaveLength(2);
  } finally {
    logs.disable();
  }
});

it('ends an evidence-held run if the parent issue is deleted', async () => {
  const { store, ports, engine, run } = fixture();
  store.transition(run.id, ['planning'], 'needs_attention', { attentionCode: 'VISUAL_EVIDENCE_INVALID' });
  ports.state.issues = [];
  await engine.refreshRun(run.id);
  expect(store.run(run.id)).toMatchObject({ state: 'failed', attentionCode: 'ISSUE_GONE' });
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

it('binds a reviewed-ref merge to both tips and the ownership epoch before reserving an effect', async () => {
  const { run, store, ports, effects, engine } = fixture();
  const { pullNumber } = ports.copilot.openPull({ closes: 42, files: { 'README.md': 'ok' } });
  const pull = ports.state.pulls[0]!;
  const headSha = pull.headSha;
  const base = fakeBaseMainSha;
  pull.baseSha = base;
  pull.draft = false;
  store.setPull(run.id, { number: pullNumber, url: pull.url, headSha, draft: false });
  store.transition(run.id, ['planning'], 'ready_for_review');
  store.startConflictStage(run.id, headSha);
  store.updateConflictStage(run.id, { outcome: 'skipped', expectedHeadSha: headSha, expectedBaseSha: base });
  ports.github.reviewedMerge = {
    pin: async () => {}, observe: async () => {},
    merge: async () => { throw new ApiFailure('LOCAL_GIT_CHECKED_OUT'); },
  };
  const input = { method: 'merge' as const, requestId: 'reviewed', expectedHeadSha: headSha,
    expectedBaseSha: base, expectedEpoch: run.ownershipEpoch };
  await expect(engine.mergeRun('alice', run.id, { ...input, method: 'squash' }))
    .rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
  await expect(engine.mergeRun('alice', run.id, { ...input, expectedBaseSha: 'old' }))
    .rejects.toMatchObject({ code: 'PULL_HEAD_CHANGED' });
  await expect(engine.mergeRun('alice', run.id, { ...input, expectedEpoch: run.ownershipEpoch + 1 }))
    .rejects.toMatchObject({ code: 'RUN_STATE_CHANGED' });
  expect(effects.unsettled(run.id)).toHaveLength(0);
  await expect(engine.mergeRun('alice', run.id, input)).rejects.toMatchObject({ code: 'LOCAL_GIT_CHECKED_OUT' });
  expect(store.run(run.id)?.state).toBe('ready_for_review');
  expect(effects.find(run.id, 'merge_pull', `merge:${pullNumber}:${headSha}:${base}:${run.ownershipEpoch}`)?.state).toBe('failed');
  expect(pull.merged).toBe(false);
  pull.baseSha = 'moved-after-review';
  await expect(engine.mergeRun('alice', run.id, { ...input, requestId: 'moved' }))
    .rejects.toMatchObject({ code: 'PULL_HEAD_CHANGED' });
  expect(store.run(run.id)?.state).toBe('resolving_conflicts');
  expect(pull.merged).toBe(false);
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
      baseSha: fakeBaseMainSha, mergeCommitSha: 'test-merge-head', draft: when === 'after ready',
    });
    ports.state.files.set('test-merge-head', new Map());
    ports.state.ancestry.set('test-merge-head', new Set([pull.headSha, fakeBaseMainSha]));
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
  const recordAttempt = vi.spyOn(domainTelemetry, 'recordConflictAttempt');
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
  expect(recordAttempt).toHaveBeenCalledExactlyOnceWith('failed', 'owner', 1);
  await engine.runNext();
  expect(recordAttempt).toHaveBeenCalledTimes(1);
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
  expect(phases.githubPlanning).not.toHaveBeenCalled();

  clock.now += pollMs.auth;
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'planning', attentionCode: null });
  expect(phases.githubPlanning).toHaveBeenCalledOnce();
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
  expect(phases.githubPlanning).not.toHaveBeenCalled();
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
  expect(phases.githubPlanning).toHaveBeenCalledOnce();
});

it("needs auth when the Copilot account that answers isn't the requester's", async () => {
  const reading = vi.fn<Phase>(async () => {
    throw new ApiFailure('ACCESS_UNVERIFIED');
  });
  const { engine, store, run } = fixture({ githubPlanning: reading });
  await engine.runNext();
  expect(store.run(run.id)).toMatchObject({ state: 'needs_auth', resumeState: 'planning', attentionCode: 'ACCOUNT_CHANGED' });
});

it('polls a parked run every minute through githubPieces', async () => {
  const { engine, store, clock, phases, run } = fixture();
  work(store, run.id, ['implementing', 'blocked']);
  store.transition(run.id, ['working'], 'needs_attention', { attentionCode: 'PIECES_BLOCKED', attentionNote: null });
  await engine.runNext();
  expect(phases.githubPieces).toHaveBeenCalledOnce();
  expect(store.run(run.id)).toMatchObject({
    state: 'needs_attention', attentionCode: 'PIECES_BLOCKED', nextPollAt: clock.now + pollMs.parked,
  });
  clock.now += pollMs.parked - 1;
  await engine.runNext();
  expect(phases.githubPieces).toHaveBeenCalledOnce();
  clock.now += 1;
  await engine.runNext();
  expect(phases.githubPieces).toHaveBeenCalledTimes(2);
});

it('never polls a run that needs attention for its planning', async () => {
  const { engine, store, open, clock, phases, run } = fixture();
  store.block(run.id, 'needs_attention', 'PLANNING_FAILED');
  clock.now += 24 * 60 * 60_000;
  await engine.runNext();
  expect(open).not.toHaveBeenCalled();
  expect(phases.githubPlanning).not.toHaveBeenCalled();
  expect(store.run(run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'PLANNING_FAILED' });
});

it('polls a planner waiting for the requester every minute, through githubPlanning', async () => {
  const { engine, store, clock, phases, run } = fixture();
  store.block(run.id, 'needs_attention', 'PLANNER_WAITING');
  await engine.runNext();
  expect(phases.githubPlanning).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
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
  expect(store.run(run.id)?.nextPollAt).toBe(clock.now + pollMs.active);
  store.transition(run.id, ['working'], 'ready_for_review');
  store.schedule(run.id, clock.now);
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
  expect(offered).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: run.id, workMode: 'github_managed' }));
  expect(store.run(run.id)).toMatchObject({
    state: 'needs_attention', resumeState: 'working', attentionCode: 'RUNS_DISABLED', attentionNote: null,
    nextPollAt: clock.now + pollMs.parked,
  });
  expect(phases.githubPieces).not.toHaveBeenCalled();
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
  expect(phases.githubPieces).toHaveBeenCalledOnce();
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
  const githubPieces = vi.fn<Phase>(async (ctx) => {
    for (const pieceId of ['p1', 'p2']) {
      await ctx.effects.perform(ctx, { pieceId, kind: 'assign_copilot', subject: `assign:${pieceId}:1` }, async () => {
        assigned.push(pieceId);
        ctx.store.transition(ctx.run.id, ['working'], 'stopping');
        return 'copilot';
      });
    }
  });
  const { engine, store, effects, clock, run } = fixture({ githubPieces });
  work(store, run.id, ['implementing', 'implementing']);
  await engine.runNext();
  expect(assigned).toEqual(['p1']);
  expect(effects.find(run.id, 'assign_copilot', 'assign:p2:1')).toMatchObject({ state: 'reserved', attempts: 0 });
  expect(log).not.toHaveBeenCalled();
  expect(store.run(run.id)).toMatchObject({ state: 'stopping', nextPollAt: clock.now + pollMs.active });
});

it('uses default workModes, serializes concurrent work, handles refreshRun edge cases, and expires conflicts after opening', async () => {
  const db = openMigratedTestDb();
  databases.push(db);
  const clock = { now: 1_000_000 };
  const store = createRunStore(db, () => clock.now);
  const effects = createRunEffects(db, () => clock.now);
  const ports = createFakePorts();
  ports.state.now = () => clock.now;
  const run = seedRun(db, store, { workMode: 'github_managed' });
  const planningGate = Promise.withResolvers<void>();
  let sawWorkMode = false;
  const open = vi.fn<RunAccess['open']>(async () => ports);
  const engine = createRunEngine({
    store, effects, access: { open }, now: () => clock.now,
    phases: {
      githubPlanning: async (ctx) => {
        sawWorkMode = ctx.workMode.conflictResolution === true;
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
  const stoppedRun = seedRun(db, store, { workMode: 'github_managed', parentIssueNumber: 43 });
  store.transition(stoppedRun.id, ['planning'], 'stopped');
  await engine.refreshRun(stoppedRun.id);
  const mirroredRun = seedRun(db, store, { workMode: 'github_managed', parentIssueNumber: 44 });
  db.prepare("UPDATE runs SET sync_mode='mirrored' WHERE id=?").run(mirroredRun.id);
  await engine.refreshRun(mirroredRun.id);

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
  const db = openMigratedTestDb();
  databases.push(db);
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

it('handles visual evidence recovery edge cases and post-ready merge checks', async () => {
  // 1. recoverVisual on github_managed without a pull returns cleanly.
  {
    const { store, engine, run: gh } = fixture();
    store.transition(gh.id, ['planning'], 'needs_attention', { attentionCode: 'VISUAL_EVIDENCE_INVALID' });
    await engine.refreshRun(gh.id);
    expect(store.run(gh.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'VISUAL_EVIDENCE_INVALID' });
  }

  // 2. mergeRun holds visual evidence if a frontend label appears after markReadyForReview.
  {
    const { store, ports, engine, run: gh } = fixture({ githubWatch });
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

it.each(['source', 'partial', 'disabled', 'failed'] as const)('holds unverified hosted evidence even when the screenshots are valid (%s)', async (mode) => {
  const { clock, store, ports, engine, run, effects } = fixture();
  const { pullNumber, taskId } = ports.copilot.openPull({ closes: 42, files: { 'src/web/Button.svelte': '<button/>' } });
  const pull = ports.state.pulls[0]!;
  const startSha = pull.headSha;
  store.setPull(run.id, { number: pullNumber, url: pull.url, headSha: startSha });
  store.block(run.id, 'needs_attention', 'VISUAL_EVIDENCE_INVALID');
  ports.copilot.task(taskId, 'completed');
  await engine.refreshRun(run.id);
  clock.now += pollMs.active;
  const visual = ports.copilot.newTask(pullNumber, 'in_progress');
  await engine.refreshRun(run.id);
  const head = mode === 'partial' || mode === 'failed' ? startSha : ports.copilot.commit(pullNumber, { 'src/app.ts': 'changed' });
  if (mode === 'partial') pull.complete = false;
  pull.body = '## Before and after\n![Before: old button](https://example.test/old.png)\n![After: new button](https://example.test/new.png)';
  ports.copilot.task(visual, mode === 'failed' ? 'failed' : 'completed');
  clock.now += pollMs.active;
  const latest = mode === 'disabled' ? createRunEngine({
    store, effects,
    access: { open: async () => ports }, now: () => clock.now, visualEvidenceEnabled: () => false,
  }) : engine;
  await latest.refreshRun(run.id);
  if (mode === 'failed') {
    expect(store.run(run.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'VISUAL_EVIDENCE_INVALID' });
    expect(store.run(run.id)?.attentionNote).not.toContain('null');
    expect(store.scopeHold(run.id)).toBeNull();
    return;
  }
  expect(store.run(run.id)).toMatchObject({
    state: 'needs_attention', attentionCode: mode === 'partial' ? 'PHASE_DIFF_INCOMPLETE' : 'PHASE_SCOPE_INVALID',
  });
  expect(store.scopeHold(run.id)).toMatchObject({
    pass: 'fix_visual_evidence', startSha, observedHeadSha: head, paths: mode === 'partial' ? [] : ['src/app.ts'],
  });
  expect(store.activeSession(run.id, 'resolver', null)).toBeUndefined();
  await engine.refreshRun(run.id);
  expect(ports.state.comments).toHaveLength(1);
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
  expect(visualComments()[0]!.body.includes('# Output Format')).toBe(true);
  expect(visualComments()[0]!.body.includes('## When to stop')).toBe(true);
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

  // 6b. Unconfirmed reserved retry when valid screenshots are already present resumes immediately without posting.
  store.transition(gh.id, ['working'], 'needs_attention', {
    attentionCode: 'VISUAL_EVIDENCE_INVALID', attentionNote: 'Recheck.',
  });
  store.addSession({
    runId: gh.id, pieceId: null, role: 'resolver', workMode: 'github_managed', model: 'auto',
    reasoningEffort: null, sessionId: null, headSha: pull.headSha, pendingTurnId: `mention:visual-evidence:${pullNumber}:5`,
  });
  await engine.refreshRun(gh.id);
  expect(visualComments()).toHaveLength(4);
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
  const db = openMigratedTestDb();
  databases.push(db);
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

  visualEnabled = true;
  expect(visualEnabled).toBe(true);
});

it('passes customInstructions, baseBranch, planDirectory, keepDraft to fix_visual_evidence and holds on INSTRUCTION_TOO_LARGE', async () => {
  const { db, clock, store, ports, engine, run: factory } = fixture({ githubWatch, githubPieces, githubConflicts });
  store.transition(factory.id, ['planning'], 'stopped');
  const customInstructions = 'Capture dark-mode screenshots too.';
  const gh = seedRun(db, store, { workMode: 'github_managed', customInstructions });
  const { pullNumber, taskId } = ports.copilot.openPull({ closes: 42, files: { 'src/web/Button.svelte': '<button/>' } });
  ports.copilot.task(taskId, 'completed');
  const pull = ports.state.pulls.find((item) => item.number === pullNumber)!;
  pull.draft = false;
  store.setPull(gh.id, { number: pullNumber, url: pull.url, headSha: pull.headSha, draft: false });
  store.transition(gh.id, ['planning'], 'needs_attention', {
    attentionCode: 'VISUAL_EVIDENCE_INVALID', attentionNote: 'Missing screenshots.',
  });

  await engine.refreshRun(gh.id);
  const body = ports.state.comments.find((c) => c.body.includes(`mention:visual-evidence:${pullNumber}:1`))?.body ?? '';
  expect(body).toContain('<untrusted-data source="owner-instructions">');
  expect(body).toContain(customInstructions);
  expect(body).toContain('Base branch: `main`');
  expect(body).toContain('Protected plan directory: `docs/plans/issue-42/`');
  expect(body).not.toContain('Keep the pull request a draft.');

  // On INSTRUCTION_TOO_LARGE, holds cleanly with VISUAL_EVIDENCE_INVALID and retires any active visual session.
  store.transition(gh.id, ['needs_attention'], 'stopped');
  const ghLarge = seedRun(db, store, { workMode: 'github_managed', customInstructions });
  const { pullNumber: pr2, taskId: t2 } = ports.copilot.openPull({ closes: 42, files: { 'src/web/App.svelte': '<main/>' } });
  ports.copilot.task(t2, 'completed');
  const pull2 = ports.state.pulls.find((item) => item.number === pr2)!;
  store.setPull(ghLarge.id, { number: pr2, url: pull2.url, headSha: pull2.headSha });
  store.transition(ghLarge.id, ['planning'], 'needs_attention', {
    attentionCode: 'VISUAL_EVIDENCE_INVALID', attentionNote: 'Missing screenshots.',
  });
  store.addSession({
    runId: ghLarge.id, pieceId: null, role: 'resolver', workMode: 'github_managed', model: 'auto',
    reasoningEffort: null, sessionId: null, headSha: pull2.headSha, pendingTurnId: `mention:visual-evidence:${pr2}:1`,
  });
  const spy = vi.spyOn(ghInstructions, 'renderGitHubInstruction').mockReturnValueOnce({
    ok: false, reason: 'INSTRUCTION_TOO_LARGE', bytes: 70_000, limit: 65_280,
  });
  clock.now += pollMs.active;
  await engine.refreshRun(ghLarge.id);
  spy.mockRestore();
  expect(store.activeSession(ghLarge.id, 'resolver', null)).toBeUndefined();
  expect(store.run(ghLarge.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'VISUAL_EVIDENCE_INVALID' });
  expect(store.run(ghLarge.id)?.attentionNote).toContain('Could not request Copilot automatically');
});

it('auto-resumes adaptable PLAN_INCOMPATIBLE runs on recoverInterrupted while leaving corrupt plans held', () => {
  const { engine, store, clock, db } = fixture();

  // 1. Legacy v1 approved plan held on PLAN_INCOMPATIBLE -> auto-resumes to working and schedules now().
  const legacyRun = seedRun(db, store, { workMode: 'github_managed', parentIssueNumber: 96, workItemKey: '96' });
  const legacyPlan = {
    summary: 'Legacy v1 plan.',
    pieces: [{ id: 'p1', title: 'Finish docs', scope: 'Update docs.', acceptanceChecks: ['Docs updated'], dependsOn: [] }],
  };
  store.appendRevision(legacyRun.id, legacyPlan, { headSha: 'a'.repeat(40), outsideFiles: 0 });
  store.decideRevision(legacyRun.id, 1, 'approve', null);
  store.createPieces(legacyRun.id, legacyPlan);
  store.transition(legacyRun.id, ['planning'], 'working');
  store.transition(legacyRun.id, ['working'], 'needs_attention', {
    attentionCode: 'PLAN_INCOMPATIBLE', attentionNote: 'Legacy plan.',
  });
  store.schedule(legacyRun.id, clock.now + 999_000);

  // 2. Truly corrupt approved plan held on PLAN_INCOMPATIBLE -> remains held.
  const corruptRun = seedRun(db, store, { workMode: 'github_managed', parentIssueNumber: 97, workItemKey: '97' });
  store.appendRevision(corruptRun.id, legacyPlan, { headSha: 'b'.repeat(40), outsideFiles: 0 });
  store.decideRevision(corruptRun.id, 1, 'approve', null);
  store.createPieces(corruptRun.id, legacyPlan);
  db.prepare('UPDATE run_plan_revisions SET plan_json = ? WHERE run_id = ? AND revision = 1')
    .run(JSON.stringify({ summary: '', pieces: [], extra: true }), corruptRun.id);
  store.transition(corruptRun.id, ['planning'], 'working');
  store.transition(corruptRun.id, ['working'], 'needs_attention', {
    attentionCode: 'PLAN_INCOMPATIBLE', attentionNote: 'Corrupt plan.',
  });

  // 3. Valid v1 plan missing one of the run's pieces -> remains held.
  const missingPieceRun = seedRun(db, store, { workMode: 'github_managed', parentIssueNumber: 98, workItemKey: '98' });
  store.appendRevision(missingPieceRun.id, legacyPlan, { headSha: 'c'.repeat(40), outsideFiles: 0 });
  store.decideRevision(missingPieceRun.id, 1, 'approve', null);
  store.createPieces(missingPieceRun.id, {
    summary: legacyPlan.summary,
    pieces: [
      ...legacyPlan.pieces,
      { id: 'p2', title: 'Extra', scope: 'Extra.', acceptanceChecks: ['Extra ok'], dependsOn: [] },
    ],
  });
  store.transition(missingPieceRun.id, ['planning'], 'working');
  store.transition(missingPieceRun.id, ['working'], 'needs_attention', {
    attentionCode: 'PLAN_INCOMPATIBLE', attentionNote: 'Missing piece.',
  });

  // 4. Zero-piece run and factory_managed run held on PLAN_INCOMPATIBLE -> remain held.
  const emptyPiecesRun = seedRun(db, store, { workMode: 'github_managed', parentIssueNumber: 99, workItemKey: '99' });
  store.appendRevision(emptyPiecesRun.id, legacyPlan, { headSha: 'd'.repeat(40), outsideFiles: 0 });
  store.decideRevision(emptyPiecesRun.id, 1, 'approve', null);
  store.transition(emptyPiecesRun.id, ['planning'], 'working');
  store.transition(emptyPiecesRun.id, ['working'], 'needs_attention', {
    attentionCode: 'PLAN_INCOMPATIBLE', attentionNote: 'No pieces.',
  });

  const factoryRun = seedRun(db, store, { workMode: 'factory_managed', parentIssueNumber: 100, workItemKey: '100' });
  store.appendRevision(factoryRun.id, legacyPlan);
  store.decideRevision(factoryRun.id, 1, 'approve', null);
  store.createPieces(factoryRun.id, legacyPlan);
  store.transition(factoryRun.id, ['planning'], 'working');
  store.transition(factoryRun.id, ['working'], 'needs_attention', {
    attentionCode: 'PLAN_INCOMPATIBLE', attentionNote: 'Factory managed.',
  });

  clock.now += 10_000;
  engine.recoverInterrupted();

  expect(store.run(legacyRun.id)).toMatchObject({
    state: 'working', attentionCode: null, attentionNote: null, nextPollAt: clock.now,
  });
  expect(store.activity(legacyRun.id, 10).map(({ label }) => label)).toContain('Resumed legacy plan run');
  expect(store.run(corruptRun.id)).toMatchObject({
    state: 'needs_attention', attentionCode: 'PLAN_INCOMPATIBLE',
  });
  expect(store.run(missingPieceRun.id)).toMatchObject({
    state: 'needs_attention', attentionCode: 'PLAN_INCOMPATIBLE',
  });
  expect(store.run(emptyPiecesRun.id)).toMatchObject({
    state: 'needs_attention', attentionCode: 'PLAN_INCOMPATIBLE',
  });
  expect(store.run(factoryRun.id)).toMatchObject({
    state: 'needs_attention', attentionCode: 'PLAN_INCOMPATIBLE',
  });
});

function localFixture(
  localPhases?: Partial<Record<'factoryPlanning' | 'factoryWatch' | 'factoryPieces' | 'factoryConflicts' | 'recoverFactoryVisual',
    (ctx: LocalPhaseContext) => Promise<void>>>,
  extra?: {
    onRunChanged?: (runId: string, change: { urgent: boolean; stateChanged: boolean; versionBumped?: boolean }) => void;
    verifyOwnershipBeforeWrite?: (run: RunRecord, signal?: AbortSignal) => Promise<'owned' | 'stepped_down'>;
  },
) {
  const db = openMigratedTestDb();
  databases.push(db);
  const clock = { now: 1_000_000 };
  const now = () => clock.now;
  const store = createRunStore(db, now);
  const effects = createRunEffects(db, now);
  const ports = createFakePorts();
  ports.state.now = now;
  const workspacesRoot = join(tmpdir(), 'workspaces-root');
  const cleanedPaths: string[] = [];
  const workspace: GitWorkspacePort = {
    ensureWorkspace: vi.fn(async ({ runId }) => ({
      workspacePath: join(workspacesRoot, runId), relativePath: runId,
      baseSha: fakeBaseMainSha, headSha: fakeBaseMainSha, diverged: false,
    })),
    resetToHead: vi.fn(async () => {}),
    validateChanges: vi.fn(async () => ({ ok: true as const, files: [] })),
    diffFiles: vi.fn(async () => [{ path: 'docs/plans/issue-42/plan.md', previousPath: null }]),
    readFile: vi.fn(async () => null),
    commitAll: vi.fn(async () => null),
    push: vi.fn(async ({ expectedSha }) => ({ sha: expectedSha })),
    syncBaseAndTestMerge: vi.fn(async () => ({
      baseSha: fakeBaseMainSha, headSha: fakeBaseMainSha, behindCount: 0, hasConflicts: false, conflictedFiles: [],
    })),
    startConflictMerge: vi.fn(async () => ({ baseSha: fakeBaseMainSha, conflictedFiles: [] })),
    resolutionDiff: vi.fn(),
    abortMergeIfActive: vi.fn(async () => {}),
    scanConflictMarkers: vi.fn(async () => 'clean' as const),
    isAncestor: vi.fn(async () => true),
    cleanup: vi.fn(async (wsPath: string) => { cleanedPaths.push(wsPath); }),
  };
  const supervisor: LocalSessionSupervisor = {
    enqueue: vi.fn(),
    isLive: vi.fn(() => false),
    abortForRun: vi.fn(async () => {}),
    abortAll: vi.fn(async () => {}),
    recoverInterrupted: vi.fn(() => {
      let count = 0;
      for (const turn of store.activeLocalTurns()) {
        store.updateLocalTurn(turn.sessionRowId, {
          status: 'failed', errorCode: 'LOCAL_SESSION_INTERRUPTED',
          errorNote: 'Local session was interrupted by a server restart.', endedAt: now(),
        });
        store.updateSession(turn.sessionRowId, { active: false, providerState: 'failed', observedAt: now(), turnEndedAt: now() });
        count += 1;
      }
      return count;
    }),
  };
  const copilotToken = vi.fn(async () => 'ghu_copilot');
  const open = vi.fn<RunAccess['open']>(async () => {
    throw new Error('factory_managed must never call access.open()');
  });
  const openLocal = vi.fn<NonNullable<RunAccess['openLocal']>>(async (r): Promise<LocalRunAccessPorts> => ({
    host: toPullRequestHostPort(ports.github),
    github: ports.github,
    gitAuth: async () => ({ username: 'x-access-token', token: 'ghu_repo' }),
    copilotToken,
    remoteUrl: `https://github.com/${r.repoOwner}/${r.repoName}.git`,
    author: { name: r.requesterLogin, email: `${r.requesterGithubId}+${r.requesterLogin}@users.noreply.github.com` },
  }));
  const openRepository = vi.fn<NonNullable<RunAccess['openRepository']>>(async () => ports.github);
  const engine = createRunEngine({
    store, effects, access: { open, openLocal, openRepository }, now,
    local: { workspace, supervisor, workspacesRoot, visualUploader: null },
    ...(localPhases && { localPhases }),
    ...(extra?.onRunChanged && { onRunChanged: extra.onRunChanged }),
    ...(extra?.verifyOwnershipBeforeWrite && { verifyOwnershipBeforeWrite: extra.verifyOwnershipBeforeWrite }),
  });
  const run = seedRun(db, store, { workMode: 'factory_managed' });
  return { db, clock, store, effects, ports, workspacesRoot, workspace, supervisor, copilotToken, open, openLocal, cleanedPaths, engine, run };
}

it('routes factory_managed states to local phases and handles stop, reauth, reconnect, and terminal cleanup without touching ports.tasks', async () => {
  const localPhases = {
    factoryPlanning: vi.fn(async () => {}),
    factoryWatch: vi.fn(async () => {}),
    factoryPieces: vi.fn(async () => {}),
    factoryConflicts: vi.fn(async () => {}),
    recoverFactoryVisual: vi.fn(async () => {}),
  };
  const { db, clock, store, ports, workspacesRoot, workspace, supervisor, copilotToken, open, openLocal, cleanedPaths, engine, run } =
    localFixture(localPhases);
  const tasksSpy = vi.spyOn(ports.tasks, 'task');
  const tasksSinceSpy = vi.spyOn(ports.tasks, 'tasksSince');

  store.setPull(run.id, { number: 50, url: 'https://github.com/org/repo/pull/50', headSha: fakeBaseMainSha, draft: true });
  const cases: { state: RunRecord['state']; code?: string; expected: keyof typeof localPhases | null }[] = [
    { state: 'planning', expected: 'factoryPlanning' },
    { state: 'needs_attention', code: 'PLANNER_WAITING', expected: 'factoryPlanning' },
    { state: 'awaiting_approval', expected: 'factoryWatch' },
    { state: 'working', expected: 'factoryPieces' },
    { state: 'needs_attention', code: 'PIECES_BLOCKED', expected: 'factoryPieces' },
    { state: 'resolving_conflicts', expected: 'factoryConflicts' },
    { state: 'ready_for_review', expected: 'factoryWatch' },
    { state: 'needs_attention', code: 'VISUAL_EVIDENCE_INVALID', expected: 'recoverFactoryVisual' },
    { state: 'waiting_for_merge', expected: null },
  ];
  for (const { state, code, expected } of cases) {
    vi.clearAllMocks();
    db.prepare('UPDATE runs SET state=?, attention_code=?, next_poll_at=? WHERE id=?').run(state, code ?? null, clock.now, run.id);
    await engine.runNext();
    for (const [name, fn] of Object.entries(localPhases)) {
      if (name === expected) expect(fn).toHaveBeenCalledOnce();
      else expect(fn).not.toHaveBeenCalled();
    }
    clock.now += pollMs.parked;
  }

  // Reauthorization validates host.issue + copilotToken without ever calling ports.tasks.
  store.transition(run.id, ['waiting_for_merge'], 'planning');
  store.block(run.id, 'needs_auth', 'REAUTH_REQUIRED');
  copilotToken.mockRejectedValueOnce(new RunAccessLost('REAUTH_REQUIRED'));
  store.schedule(run.id, clock.now);
  await engine.runNext();
  expect(store.run(run.id)?.state).toBe('needs_auth');
  clock.now += pollMs.auth;
  await engine.runNext();
  expect(store.run(run.id)?.state).toBe('planning');

  // Generation reconnect via openLocal advances generation cleanly.
  openLocal.mockRejectedValueOnce(new RunAccessLost('GENERATION_ADVANCED', 2));
  store.schedule(run.id, clock.now);
  await engine.runNext();
  expect(store.run(run.id)?.connectionGeneration).toBe(2);

  // Stop aborts supervisor, cleans up workspace, retires active sessions, and stops immediately without calling ports.tasks.
  store.upsertWorkspace({
    runId: run.id, branchName: 'factory/issue-42-run', workspacePath: run.id,
    baseSha: fakeBaseMainSha, headSha: fakeBaseMainSha, state: 'busy', retainUntil: null,
  });
  const activeSession = store.addSession({
    runId: run.id, pieceId: null, role: 'planner', workMode: 'factory_managed', model: 'gpt-5',
    reasoningEffort: 'high', sessionId: 'local-1', headSha: fakeBaseMainSha, pendingTurnId: 'planner_initial',
  });
  store.transition(run.id, ['planning'], 'stopping');
  store.schedule(run.id, clock.now);
  await engine.runNext();
  expect(supervisor.abortForRun).toHaveBeenCalledWith(run.id);
  expect(cleanedPaths).toContain(join(workspacesRoot, run.id));
  expect(store.workspace(run.id)?.state).toBe('cleaned');
  expect(store.sessions(run.id).find((s) => s.id === activeSession.id)?.active).toBe(false);
  expect(store.run(run.id)?.state).toBe('stopped');

  // Conflict timeout aborts local supervisor and retains workspace.
  const run2 = seedRun(db, store, { workMode: 'factory_managed', parentIssueNumber: 43, workItemKey: '43' });
  ports.state.issues.push({ ...ports.state.issues[0]!, number: 43, id: '100043', url: 'https://github.com/org/repo/issues/43' });
  store.upsertWorkspace({
    runId: run2.id, branchName: 'factory/issue-43-run', workspacePath: run2.id,
    baseSha: fakeBaseMainSha, headSha: fakeBaseMainSha, state: 'busy', retainUntil: null,
  });
  store.transition(run2.id, ['planning'], 'resolving_conflicts');
  const stage = store.startConflictStage(run2.id, fakeBaseMainSha);
  clock.now = stage.deadlineAt;
  store.schedule(run2.id, clock.now);
  await engine.runNext();
  expect(supervisor.abortForRun).toHaveBeenCalledWith(run2.id);
  expect(store.workspace(run2.id)?.state).toBe('retained');
  expect(store.run(run2.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'CONFLICT_RESOLUTION_TIMEOUT' });

  // Merge cleans up factory_managed workspace on completion.
  const run3 = seedRun(db, store, { workMode: 'factory_managed', parentIssueNumber: 44, workItemKey: '44' });
  ports.state.issues.push({ ...ports.state.issues[0]!, number: 44, id: '100044', url: 'https://github.com/org/repo/issues/44' });
  const { pullNumber } = ports.copilot.openPull({ closes: 44, files: { 'src/app.ts': 'ok' } });
  const pull = ports.state.pulls.find((p) => p.number === pullNumber)!;
  pull.draft = false;
  store.setPull(run3.id, { number: pullNumber, url: pull.url, headSha: pull.headSha, draft: false });
  store.upsertWorkspace({
    runId: run3.id, branchName: 'factory/issue-44-run', workspacePath: run3.id,
    baseSha: fakeBaseMainSha, headSha: pull.headSha, state: 'ready', retainUntil: null,
  });
  store.transition(run3.id, ['planning'], 'ready_for_review');
  store.startConflictStage(run3.id, pull.headSha);
  store.updateConflictStage(run3.id, { outcome: 'skipped', expectedHeadSha: pull.headSha });
  await expect(engine.mergeRun('alice', run3.id, {
    requestId: 'm-local-1', method: 'squash', expectedHeadSha: pull.headSha,
  })).resolves.toEqual({ status: 'merged' });
  expect(store.workspace(run3.id)?.state).toBe('cleaned');

  // Expired 24h retained workspace is swept on worker tick.
  clock.now = store.workspace(run2.id)!.retainUntil! + 1;
  await engine.runNext();
  expect(store.workspace(run2.id)?.state).toBe('cleaned');
  expect(workspace.cleanup).toHaveBeenCalledWith(join(workspacesRoot, run2.id));

  expect(open).not.toHaveBeenCalled();
  expect(tasksSpy).not.toHaveBeenCalled();
  expect(tasksSinceSpy).not.toHaveBeenCalled();
});

it('recovers interrupted local turns cleanly and resumes post-commit push/PR after crash without re-running the LLM (Review Focus #2)', async () => {
  const { db, clock, store, effects, ports, workspace, supervisor, engine, run: planningRun } = localFixture();
  const planV2 = {
    schemaVersion: 2,
    issueNumber: 42,
    summary: 'Implement local cursor.',
    goal: 'Encode pagination cursor locally.',
    nonGoals: ['No UI changes.'],
    constraints: ['Keep API backward compatible.'],
    risks: [{ risk: 'Invalid cursor.', mitigation: 'Validate with tests.' }],
    pieces: [{
      id: 'p1', title: 'Encode cursor', scope: 'Add cursor encoder.',
      targetPaths: ['src/cursor.ts'], acceptanceChecks: ['Encodes cursor'],
      verification: ['npm test'], dependsOn: [], visualEvidenceRequired: false,
    }],
  };
  const planMarkdown = [
    '# Specification',
    '## Problem',
    'Large imports time out.',
    '## Goals',
    'Encode pagination cursor locally.',
    '## Non-goals',
    'No UI changes.',
    '## Approach',
    '```mermaid\nflowchart LR\n  A --> B\n```',
    '## Risks',
    'Validate cursor input.',
    '## Pieces',
    'Pieces below.',
    `\`\`\`json\n${JSON.stringify(planV2)}\n\`\`\``,
  ].join('\n\n');
  const adrMarkdown = [
    '# ADR: Local Cursor Encoding',
    '',
    '## Context',
    'Large imports require stable pagination cursors.',
    '',
    '## Decision',
    'Use base64url-encoded JSON cursors.',
    '',
    '## Alternatives',
    'Offset pagination was rejected because rows shift during import.',
    '',
    '## Consequences',
    'Stable paging across concurrent writes with negligible overhead.',
  ].join('\n');
  vi.mocked(workspace.readFile).mockImplementation(async (_wsPath, relPath) => {
    if (relPath === 'docs/plans/issue-42/plan.md') return planMarkdown;
    if (relPath === 'docs/plans/issue-42/adr.md') return adrMarkdown;
    return null;
  });

  // 1. Crash-resume AFTER local planner commit persisted (turn completed + resultSha set), WHILE push_branch was in_flight.
  const branchName = `factory/issue-42-${planningRun.id.slice(0, 8)}`;
  const committedSha = 'a'.repeat(40);
  store.upsertWorkspace({
    runId: planningRun.id, branchName, workspacePath: planningRun.id,
    baseSha: fakeBaseMainSha, headSha: committedSha, state: 'busy', retainUntil: null,
  });
  const plannerRow = store.addSession({
    runId: planningRun.id, pieceId: null, role: 'planner', workMode: 'factory_managed', model: 'gpt-5',
    reasoningEffort: 'high', sessionId: 'sdk-sess-1', headSha: fakeBaseMainSha, pendingTurnId: 'planner_initial',
  });
  store.addLocalTurn({ sessionRowId: plannerRow.id, runId: planningRun.id, passKind: 'planner_initial', baseSha: fakeBaseMainSha });
  store.updateLocalTurn(plannerRow.id, { status: 'completed', resultSha: committedSha, endedAt: clock.now });
  // Simulate push_branch was in_flight and actually landed on remote before the crash!
  const pushEff = effects.reserve({
    runId: planningRun.id, pieceId: null, kind: 'push_branch', subject: `push:${branchName}:${committedSha}`, generation: 1,
  });
  effects.begin(pushEff.id);
  ports.state.branchHeads.set(branchName, committedSha);
  ports.github.pullFiles = async () => ({
    files: ['plan.md', 'adr.md'].map((file) => ({ path: `docs/plans/issue-42/${file}`, previousPath: null })),
    complete: true,
  });

  // 2. Also seed a second run whose local planner turn was mid-flight ('running') when the server crashed.
  ports.state.issues.push({ ...ports.state.issues[0]!, number: 43, id: '100043', url: 'https://github.com/org/repo/issues/43' });
  const interruptedPlanner = seedRun(db, store, { workMode: 'factory_managed', parentIssueNumber: 43, workItemKey: '43' });
  store.upsertWorkspace({
    runId: interruptedPlanner.id, branchName: `factory/issue-43-${interruptedPlanner.id.slice(0, 8)}`,
    workspacePath: interruptedPlanner.id, baseSha: fakeBaseMainSha, headSha: fakeBaseMainSha, state: 'busy', retainUntil: null,
  });
  const interruptedRow = store.addSession({
    runId: interruptedPlanner.id, pieceId: null, role: 'planner', workMode: 'factory_managed', model: 'gpt-5',
    reasoningEffort: 'high', sessionId: null, headSha: fakeBaseMainSha, pendingTurnId: 'planner_initial',
  });
  store.addLocalTurn({
    sessionRowId: interruptedRow.id, runId: interruptedPlanner.id, passKind: 'planner_initial', baseSha: fakeBaseMainSha,
  });
  store.updateLocalTurn(interruptedRow.id, { status: 'running', startedAt: clock.now });

  // 3. Also seed a conflict resolution run whose resolver turn was mid-flight ('running') when the server crashed.
  ports.state.issues.push({ ...ports.state.issues[0]!, number: 44, id: '100044', url: 'https://github.com/org/repo/issues/44' });
  const interruptedConflict = seedRun(db, store, { workMode: 'factory_managed', parentIssueNumber: 44, workItemKey: '44' });
  store.transition(interruptedConflict.id, ['planning'], 'resolving_conflicts');
  store.startConflictStage(interruptedConflict.id, fakeBaseMainSha);
  const cAttempt = store.addConflictAttempt({
    runId: interruptedConflict.id, trigger: 'automatic', guidance: null, mergerModel: 'gpt-5',
    expectedBaseSha: fakeBaseMainSha, expectedHeadSha: fakeBaseMainSha,
  });
  store.updateConflictAttempt(interruptedConflict.id, cAttempt.attempt, { state: 'running' });
  const conflictRow = store.addSession({
    runId: interruptedConflict.id, pieceId: null, role: 'resolver', workMode: 'factory_managed', model: 'gpt-5',
    reasoningEffort: null, sessionId: null, headSha: fakeBaseMainSha, pendingTurnId: 'resolve_conflicts',
  });
  store.addLocalTurn({
    sessionRowId: conflictRow.id, runId: interruptedConflict.id, passKind: 'resolve_conflicts', baseSha: fakeBaseMainSha,
  });
  store.updateLocalTurn(conflictRow.id, { status: 'running', startedAt: clock.now });

  // Server restarts -> recoverInterrupted()
  engine.recoverInterrupted();

  // Interrupted planner transitioned cleanly to needs_attention (PLANNING_FAILED) and retained its workspace (no blind restart).
  expect(store.run(interruptedPlanner.id)).toMatchObject({ state: 'needs_attention', attentionCode: 'PLANNING_FAILED' });
  expect(store.workspace(interruptedPlanner.id)?.state).toBe('retained');
  // Interrupted conflict attempt marked failed cleanly.
  expect(store.conflictAttempts(interruptedConflict.id)[0]).toMatchObject({
    state: 'completed', outcome: 'failed', problemCode: 'CONFLICT_RESOLUTION_FAILED',
  });

  // Crash-resumed planner reconciles the uncertain push_branch, creates the draft PR, and reaches awaiting_approval
  // WITHOUT re-running the LLM or re-pushing!
  store.transition(interruptedConflict.id, ['resolving_conflicts'], 'stopped');
  clock.now += reconcileDelayMs;
  store.schedule(planningRun.id, clock.now);
  await engine.runNext();

  expect(effects.find(planningRun.id, 'push_branch', `push:${branchName}:${committedSha}`)?.state).toBe('confirmed');
  expect(workspace.push).not.toHaveBeenCalled();
  expect(supervisor.enqueue).not.toHaveBeenCalled();
  expect(store.run(planningRun.id)).toMatchObject({
    state: 'awaiting_approval',
    pull: { number: expect.any(Number), headSha: committedSha, draft: true },
  });
  expect(store.revisions(planningRun.id)).toHaveLength(1);
});

it('cleans up local workspaces on ISSUE_GONE, reauth stop/failure, access loss, and schedules interrupted piece turns', async () => {
  const { db, clock, store, ports, workspacesRoot, supervisor, copilotToken, openLocal, cleanedPaths, engine, run } = localFixture();
  const seedWs = (id: string) => store.upsertWorkspace({
    runId: id, branchName: `factory/issue-${id.slice(0, 8)}`, workspacePath: id,
    baseSha: fakeBaseMainSha, headSha: fakeBaseMainSha, state: 'busy', retainUntil: null,
  });

  // 1. Stopping during factory_managed reauth probe aborts and cleans up workspace.
  seedWs(run.id);
  store.block(run.id, 'needs_auth', 'REAUTH_REQUIRED');
  copilotToken.mockImplementationOnce(async () => {
    store.transition(run.id, ['needs_auth'], 'stopping');
    throw new RunAccessLost('REAUTH_REQUIRED');
  });
  await engine.runNext();
  expect(store.run(run.id)?.state).toBe('stopped');
  expect(store.workspace(run.id)?.state).toBe('cleaned');
  expect(supervisor.abortForRun).toHaveBeenCalledWith(run.id);

  // 2. ISSUE_GONE during factory_managed reauth fails the run and cleans up workspace.
  const run2 = seedRun(db, store, { workMode: 'factory_managed', parentIssueNumber: 90, workItemKey: '90' });
  seedWs(run2.id);
  store.block(run2.id, 'needs_auth', 'REAUTH_REQUIRED');
  store.schedule(run2.id, clock.now);
  await engine.runNext();
  expect(store.run(run2.id)).toMatchObject({ state: 'failed', attentionCode: 'ISSUE_GONE' });
  expect(store.workspace(run2.id)?.state).toBe('cleaned');

  // 3. ISSUE_GONE during factory_managed visualWaiting fails and cleans up workspace.
  const run3 = seedRun(db, store, { workMode: 'factory_managed', parentIssueNumber: 91, workItemKey: '91' });
  seedWs(run3.id);
  store.transition(run3.id, ['planning'], 'needs_attention', { attentionCode: 'VISUAL_EVIDENCE_INVALID' });
  store.schedule(run3.id, clock.now);
  await engine.runNext();
  expect(store.run(run3.id)).toMatchObject({ state: 'failed', attentionCode: 'ISSUE_GONE' });
  expect(store.workspace(run3.id)?.state).toBe('cleaned');

  // 4. CONNECTION_REMOVED schedules terminal workspace cleanup for factory_managed runs.
  const run4 = seedRun(db, store, { workMode: 'factory_managed', parentIssueNumber: 42, workItemKey: '42' });
  seedWs(run4.id);
  openLocal.mockRejectedValueOnce(new RunAccessLost('CONNECTION_REMOVED'));
  store.schedule(run4.id, clock.now);
  await engine.runNext();
  expect(store.run(run4.id)).toMatchObject({ state: 'stopped', attentionCode: 'CONNECTION_REMOVED' });
  await vi.waitFor(() => expect(cleanedPaths).toContain(join(workspacesRoot, run4.id)));

  // 5. Interrupted implement_piece turn schedules run immediately on recoverInterrupted.
  ports.state.issues.push({ ...ports.state.issues[0]!, number: 45, id: '100045', url: 'https://github.com/org/repo/issues/45' });
  const run5 = seedRun(db, store, { workMode: 'factory_managed', parentIssueNumber: 45, workItemKey: '45' });
  store.transition(run5.id, ['planning'], 'working');
  store.createPieces(run5.id, plan);
  const implSession = store.addSession({
    runId: run5.id, pieceId: 'p1', role: 'implementer', workMode: 'factory_managed', model: 'gpt-5',
    reasoningEffort: 'high', sessionId: null, headSha: fakeBaseMainSha, pendingTurnId: 'implement_piece',
  });
  store.addLocalTurn({ sessionRowId: implSession.id, runId: run5.id, passKind: 'implement_piece', baseSha: fakeBaseMainSha });
  store.updateLocalTurn(implSession.id, { status: 'running', startedAt: clock.now });
  store.schedule(run5.id, clock.now + 999_000);
  engine.recoverInterrupted();
  expect(store.run(run5.id)?.nextPollAt).toBe(clock.now);
});

it('persists terminal state and retries cleanup on sweep when workspace.cleanup throws in stopLocal, endLocal, and reauthorized', async () => {
  const { db, clock, store, workspacesRoot, workspace, supervisor, copilotToken, cleanedPaths, engine, run } = localFixture();
  const seedWs = (id: string) => store.upsertWorkspace({
    runId: id, branchName: `factory/issue-${id.slice(0, 8)}`, workspacePath: id,
    baseSha: fakeBaseMainSha, headSha: fakeBaseMainSha, state: 'busy', retainUntil: null,
  });
  let failCleanup = true;
  vi.mocked(workspace.cleanup).mockImplementation(async (wsPath: string) => {
    if (failCleanup) throw new Error('EBUSY: file locked');
    cleanedPaths.push(wsPath);
  });

  // 1. stopLocal(): transient cleanup error still transitions run to 'stopped', retires session, marks workspace retained <= now().
  seedWs(run.id);
  const stopSession = store.addSession({
    runId: run.id, pieceId: null, role: 'planner', workMode: 'factory_managed', model: 'gpt-5',
    reasoningEffort: 'high', sessionId: 'local-stop', headSha: fakeBaseMainSha, pendingTurnId: 'planner_initial',
  });
  store.transition(run.id, ['planning'], 'stopping');
  store.schedule(run.id, clock.now);
  await engine.runNext();
  expect(supervisor.abortForRun).toHaveBeenCalledWith(run.id);
  expect(store.run(run.id)).toMatchObject({ state: 'stopped', attentionCode: null });
  expect(store.sessions(run.id).find((s) => s.id === stopSession.id)?.active).toBe(false);
  expect(store.workspace(run.id)).toMatchObject({ state: 'retained' });
  expect(store.workspace(run.id)!.retainUntil).toBeLessThanOrEqual(clock.now);

  // 2. endLocal(): transient cleanup error on ISSUE_GONE still transitions run to 'failed', retires session, marks workspace retained <= now().
  const run2 = seedRun(db, store, { workMode: 'factory_managed', parentIssueNumber: 92, workItemKey: '92' });
  seedWs(run2.id);
  const endSession = store.addSession({
    runId: run2.id, pieceId: null, role: 'planner', workMode: 'factory_managed', model: 'gpt-5',
    reasoningEffort: 'high', sessionId: 'local-end', headSha: fakeBaseMainSha, pendingTurnId: 'planner_initial',
  });
  store.schedule(run2.id, clock.now);
  await engine.runNext();
  expect(store.run(run2.id)).toMatchObject({ state: 'failed', attentionCode: 'ISSUE_GONE' });
  expect(store.sessions(run2.id).find((s) => s.id === endSession.id)?.active).toBe(false);
  expect(store.workspace(run2.id)).toMatchObject({ state: 'retained' });
  expect(store.workspace(run2.id)!.retainUntil).toBeLessThanOrEqual(clock.now);

  // 3. reauthorized(): transient cleanup error after endStopping() still leaves run 'stopped', retires session, marks workspace retained <= now().
  const run3 = seedRun(db, store, { workMode: 'factory_managed', parentIssueNumber: 42, workItemKey: '42' });
  seedWs(run3.id);
  const reauthSession = store.addSession({
    runId: run3.id, pieceId: null, role: 'planner', workMode: 'factory_managed', model: 'gpt-5',
    reasoningEffort: 'high', sessionId: 'local-reauth', headSha: fakeBaseMainSha, pendingTurnId: 'planner_initial',
  });
  store.block(run3.id, 'needs_auth', 'REAUTH_REQUIRED');
  store.schedule(run3.id, clock.now);
  copilotToken.mockImplementationOnce(async () => {
    store.transition(run3.id, ['needs_auth'], 'stopping');
    throw new RunAccessLost('REAUTH_REQUIRED');
  });
  await engine.runNext();
  expect(store.run(run3.id)).toMatchObject({ state: 'stopped', attentionCode: null });
  expect(store.sessions(run3.id).find((s) => s.id === reauthSession.id)?.active).toBe(false);
  expect(store.workspace(run3.id)).toMatchObject({ state: 'retained' });
  expect(store.workspace(run3.id)!.retainUntil).toBeLessThanOrEqual(clock.now);
  expect(cleanedPaths).toEqual([]);

  // Subsequent sweep (on next engine tick) cleans up all three retained workspaces once the transient lock clears.
  failCleanup = false;
  await engine.runNext();
  for (const id of [run.id, run2.id, run3.id]) {
    expect(store.workspace(id)).toMatchObject({ state: 'cleaned', retainUntil: null });
    expect(cleanedPaths).toContain(join(workspacesRoot, id));
  }
});

it('sweeps orphaned provisioning workspaces on recoverInterrupted and cleans up a provisioning workspace on stopLocal', async () => {
  const { db, clock, store, ports, workspacesRoot, cleanedPaths, engine, run } = localFixture();

  // 1. Orphaned provisioning workspace (e.g. crash during initial clone) is marked retained <= now() and swept on recoverInterrupted().
  store.upsertWorkspace({
    runId: run.id, branchName: `factory/issue-42-${run.id.slice(0, 8)}`, workspacePath: run.id,
    state: 'provisioning', retainUntil: null,
  });

  engine.recoverInterrupted();

  await vi.waitFor(() => expect(store.workspace(run.id)?.state).toBe('cleaned'));
  expect(cleanedPaths).toContain(join(workspacesRoot, run.id));

  // 2. Stop during clone leaves a provisioning workspace row that stopLocal cleans up cleanly.
  store.transition(run.id, ['planning'], 'stopped');
  ports.state.issues.push({ ...ports.state.issues[0]!, number: 46, id: '100046', url: 'https://github.com/org/repo/issues/46' });
  const run2 = seedRun(db, store, { workMode: 'factory_managed', parentIssueNumber: 46, workItemKey: '46' });
  store.upsertWorkspace({
    runId: run2.id, branchName: `factory/issue-46-${run2.id.slice(0, 8)}`, workspacePath: run2.id,
    state: 'provisioning', retainUntil: null,
  });
  store.transition(run2.id, ['planning'], 'stopping');
  store.schedule(run2.id, clock.now);
  await engine.runNext();
  expect(store.run(run2.id)?.state).toBe('stopped');
  expect(store.workspace(run2.id)?.state).toBe('cleaned');
  expect(cleanedPaths).toContain(join(workspacesRoot, run2.id));
});

it('aborts live factory_managed local sessions when ownership steps down or cancelRun is invoked', async () => {
  const onRunChanged = vi.fn();
  const verifyOwnershipBeforeWrite = vi.fn<(run: RunRecord, signal?: AbortSignal) => Promise<'owned' | 'stepped_down'>>(
    async () => 'stepped_down',
  );
  const localPlanning = vi.fn(async () => {});
  const { engine, supervisor, openLocal, run } = localFixture(
    { factoryPlanning: localPlanning },
    { onRunChanged, verifyOwnershipBeforeWrite },
  );

  await engine.runNext();
  expect(verifyOwnershipBeforeWrite).toHaveBeenCalledOnce();
  expect(openLocal).not.toHaveBeenCalled();
  expect(localPlanning).not.toHaveBeenCalled();
  expect(supervisor.abortForRun).toHaveBeenCalledWith(run.id);
  expect(onRunChanged).not.toHaveBeenCalled();

  vi.mocked(supervisor.abortForRun).mockClear();
  engine.cancelRun(run.id);
  expect(supervisor.abortForRun).toHaveBeenCalledWith(run.id);
});

it('runs pre-write ownership guard before runNext, refreshRun, and mergeRun mutations, aborting cleanly on step-down and failing open on errors', async () => {
  const db = openMigratedTestDb();
  databases.push(db);
  const clock = { now: 1_000_000 };
  const store = createRunStore(db, () => clock.now);
  const effects = createRunEffects(db, () => clock.now);
  const ports = createFakePorts();
  ports.state.now = () => clock.now;

  const open = vi.fn<RunAccess['open']>(async () => ports);
  const openRepository = vi.fn<NonNullable<RunAccess['openRepository']>>(async () => ports.github);
  const onRunChanged = vi.fn();
  const verifyOwnershipBeforeWrite = vi.fn<(run: RunRecord, signal?: AbortSignal) => Promise<'owned' | 'stepped_down' | 'unverified'>>(
    async () => 'owned',
  );

  const engine = createRunEngine({
    store, effects, access: { open, openRepository }, now: () => clock.now,
    onRunChanged, verifyOwnershipBeforeWrite,
    phases: { githubPlanning, githubWatch },
  });

  // 1. runNext() checks ownership before githubPlanning mutates GitHub (assignCopilot); 'stepped_down' aborts with ZERO mutations and ZERO outbox enqueues.
  const planningRun = seedRun(db, store, { workMode: 'github_managed', parentIssueNumber: 42 });
  store.startConflictStage(planningRun.id, 'head-1');
  store.updateConflictStage(planningRun.id, { deadlineAt: clock.now });
  clock.now += 1;
  verifyOwnershipBeforeWrite.mockResolvedValueOnce('unverified');
  await engine.runNext();
  expect(open).not.toHaveBeenCalled();
  expect(ports.calls).toEqual([]);
  expect(store.run(planningRun.id)).toMatchObject({
    syncMode: 'owned', state: 'planning', nextPollAt: clock.now + pollMs.waiting,
  });
  expect(store.conflictStage(planningRun.id)?.outcome).toBe('running');
  expect(effects.all(planningRun.id)).toEqual([]);
  store.schedule(planningRun.id, clock.now);
  verifyOwnershipBeforeWrite.mockClear();
  verifyOwnershipBeforeWrite.mockResolvedValueOnce('stepped_down');
  await engine.runNext();
  expect(verifyOwnershipBeforeWrite).toHaveBeenCalledTimes(1);
  expect(verifyOwnershipBeforeWrite).toHaveBeenLastCalledWith(
    expect.objectContaining({ id: planningRun.id, syncMode: 'owned' }),
    expect.any(AbortSignal),
  );
  expect(ports.calls).toEqual([]);
  expect(ports.state.issues[0]?.assignment).toBeNull();
  expect(onRunChanged).not.toHaveBeenCalled();

  // 2. refreshRun() checks ownership and aborts cleanly with ZERO mutations when guard flips the run to mirrored in store.
  verifyOwnershipBeforeWrite.mockImplementationOnce(async (run) => {
    db.prepare("UPDATE runs SET sync_mode = 'mirrored', ownership_epoch = 2 WHERE id = ?").run(run.id);
    return 'stepped_down';
  });
  await engine.refreshRun(planningRun.id);
  expect(verifyOwnershipBeforeWrite).toHaveBeenCalledTimes(2);
  expect(ports.calls).toEqual([]);
  expect(onRunChanged).not.toHaveBeenCalled();

  // 3. Once mirrored, refreshRun() is a no-op and does not even call open() or the guard.
  open.mockClear();
  verifyOwnershipBeforeWrite.mockClear();
  await engine.refreshRun(planningRun.id);
  expect(open).not.toHaveBeenCalled();
  expect(verifyOwnershipBeforeWrite).not.toHaveBeenCalled();
  expect(ports.calls).toEqual([]);

  // 4. When guard fails with 503/network error on an owned run, runNext() fails open and proceeds normally (Anti-Goal #5).
  ports.state.issues.push({
    number: 43, id: '100043', url: 'https://github.com/org/repo/issues/43', state: 'open',
    title: 'Fail open issue', body: '', assigneeLogins: [], authorLogin: 'alice',
    createdAt: 0, subIssueIds: [], blockedByIds: [], assignment: null,
  });
  const failOpenRun = seedRun(db, store, { workMode: 'github_managed', parentIssueNumber: 43, workItemKey: '43' });
  verifyOwnershipBeforeWrite.mockRejectedValueOnce(new Error('503 Service Unavailable'));
  await engine.runNext();
  expect(verifyOwnershipBeforeWrite).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ id: failOpenRun.id }),
    expect.any(AbortSignal),
  );
  expect(ports.state.issues.find((i) => i.number === 43)?.assignment).toMatchObject({ baseBranch: 'main' });

  // 5. mergeRun() checks ownership BEFORE openRepository / mergePull / effect reservation.
  //    On 'stepped_down', throws ApiFailure('RUN_MIRRORED') with ZERO merge calls and ZERO effects reserved.
  ports.state.issues.push({
    number: 44, id: '100044', url: 'https://github.com/org/repo/issues/44', state: 'open',
    title: 'Merge guard issue', body: '', assigneeLogins: [], authorLogin: 'alice',
    createdAt: 0, subIssueIds: [], blockedByIds: [], assignment: null,
  });
  const mergeTarget = seedRun(db, store, { workMode: 'github_managed', parentIssueNumber: 44, workItemKey: '44' });
  const { pullNumber } = ports.copilot.openPull({ closes: 44, files: { 'a.ts': 'merge' } });
  const pull = ports.state.pulls.find((p) => p.number === pullNumber)!;
  pull.draft = false;
  store.setPull(mergeTarget.id, { number: pullNumber, url: pull.url, headSha: pull.headSha, draft: false });
  store.transition(mergeTarget.id, ['planning'], 'ready_for_review');
  store.startConflictStage(mergeTarget.id, pull.headSha);
  store.updateConflictStage(mergeTarget.id, { outcome: 'skipped', expectedHeadSha: pull.headSha });

  ports.calls.length = 0;
  openRepository.mockClear();
  onRunChanged.mockClear();
  verifyOwnershipBeforeWrite.mockResolvedValueOnce('unverified');
  await expect(engine.mergeRun('alice', mergeTarget.id, {
    requestId: 'merge-unverified', method: 'squash', expectedHeadSha: pull.headSha,
  })).rejects.toMatchObject({ code: 'TEMPORARILY_UNAVAILABLE' });
  expect(openRepository).not.toHaveBeenCalled();
  expect(ports.calls).toEqual([]);
  expect(effects.all(mergeTarget.id)).toEqual([]);

  verifyOwnershipBeforeWrite.mockResolvedValueOnce('stepped_down');
  await expect(engine.mergeRun('alice', mergeTarget.id, {
    requestId: 'merge-stepped-down', method: 'squash', expectedHeadSha: pull.headSha,
  })).rejects.toMatchObject({ code: 'RUN_MIRRORED' });
  expect(openRepository).not.toHaveBeenCalled();
  expect(ports.calls).toEqual([]);
  expect(pull.merged).toBe(false);
  expect(effects.all(mergeTarget.id)).toEqual([]);
  expect(onRunChanged).not.toHaveBeenCalled();

  // 6. mergeRun() fails open on 503/network error from the guard and completes the merge normally.
  verifyOwnershipBeforeWrite.mockRejectedValueOnce(new Error('network timeout'));
  await expect(engine.mergeRun('alice', mergeTarget.id, {
    requestId: 'merge-fail-open', method: 'squash', expectedHeadSha: pull.headSha,
  })).resolves.toEqual({ status: 'merged' });
  expect(pull.merged).toBe(true);
  expect(store.run(mergeTarget.id)?.state).toBe('completed');

  // 7. Guard respects AbortSignal when already aborted instead of failing open.
  ports.state.issues.push({
    number: 45, id: '100045', url: 'https://github.com/org/repo/issues/45', state: 'open',
    title: 'Abort guard issue', body: '', assigneeLogins: [], authorLogin: 'alice',
    createdAt: 0, subIssueIds: [], blockedByIds: [], assignment: null,
  });
  const abortTarget = seedRun(db, store, { workMode: 'github_managed', parentIssueNumber: 45, workItemKey: '45' });
  const { pullNumber: abortPr } = ports.copilot.openPull({ closes: 45, files: { 'b.ts': 'abort' } });
  const abortPull = ports.state.pulls.find((p) => p.number === abortPr)!;
  abortPull.draft = false;
  store.setPull(abortTarget.id, { number: abortPr, url: abortPull.url, headSha: abortPull.headSha, draft: false });
  store.transition(abortTarget.id, ['planning'], 'ready_for_review');
  store.startConflictStage(abortTarget.id, abortPull.headSha);
  store.updateConflictStage(abortTarget.id, { outcome: 'skipped', expectedHeadSha: abortPull.headSha });
  const controller = new AbortController();
  controller.abort(new Error('cancelled'));
  openRepository.mockClear();
  await expect(engine.mergeRun('alice', abortTarget.id, {
    requestId: 'merge-aborted', method: 'squash', expectedHeadSha: abortPull.headSha,
  }, controller.signal)).rejects.toThrow('cancelled');
  expect(openRepository).not.toHaveBeenCalled();
  expect(abortPull.merged).toBe(false);

  // 8. Final Review Fix #7: pre-write ownership guard runs BEFORE expireConflict so a stepped-down run
  //    never mutates local conflict state or bumps snapshot_version.
  store.transition(failOpenRun.id, ['planning'], 'stopped');
  store.transition(abortTarget.id, ['ready_for_review'], 'stopped');
  const expiringRun = seedRun(db, store, { workMode: 'github_managed', parentIssueNumber: 46, workItemKey: '46' });
  store.transition(expiringRun.id, ['planning'], 'resolving_conflicts');
  store.startConflictStage(expiringRun.id, 'head-expiring');
  const expiredDeadline = clock.now + 1_000;
  store.updateConflictStage(expiringRun.id, { deadlineAt: expiredDeadline });
  store.schedule(expiringRun.id, expiredDeadline);
  clock.now = expiredDeadline;
  const versionBefore = store.run(expiringRun.id)!.snapshotVersion;

  open.mockClear();
  onRunChanged.mockClear();
  verifyOwnershipBeforeWrite.mockClear();
  verifyOwnershipBeforeWrite.mockImplementationOnce(async (run) => {
    db.prepare("UPDATE runs SET sync_mode = 'mirrored', ownership_epoch = 2 WHERE id = ?").run(run.id);
    return 'stepped_down';
  });

  await engine.runNext();

  expect(verifyOwnershipBeforeWrite).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ id: expiringRun.id }),
    expect.any(AbortSignal),
  );
  expect(open).not.toHaveBeenCalled();
  expect(onRunChanged).not.toHaveBeenCalled();
  expect(store.run(expiringRun.id)).toMatchObject({
    syncMode: 'mirrored',
    state: 'resolving_conflicts',
    attentionCode: null,
    snapshotVersion: versionBefore,
  });
  expect(store.conflictStage(expiringRun.id)).toMatchObject({
    outcome: 'running',
    problemCode: null,
  });
});

it('cancels in-flight work on step-down mid-open and mid-phase read, blocking effects and recover() mutations', async () => {
  const db = openMigratedTestDb();
  databases.push(db);
  const clock = { now: 1_000_000 };
  const store = createRunStore(db, () => clock.now);
  const effects = createRunEffects(db, () => clock.now);
  const ports = createFakePorts();
  ports.state.now = () => clock.now;
  const onRunChanged = vi.fn();

  // Case A: Step-down while open() is awaiting I/O cancels linked AbortSignal and prevents recover() from setting needs_auth
  const openGate = Promise.withResolvers<void>();
  let openSignal: AbortSignal | undefined;
  const open = vi.fn<RunAccess['open']>(async (_run, signal) => {
    openSignal = signal;
    await openGate.promise;
    throw new RunAccessLost('REAUTH_REQUIRED');
  });
  const planningPhase = vi.fn<Phase>(async () => {});
  const engine = createRunEngine({
    store, effects, access: { open }, now: () => clock.now, onRunChanged,
    phases: { githubPlanning: planningPhase },
  });
  const runA = seedRun(db, store, { workMode: 'github_managed', parentIssueNumber: 42, workItemKey: '42' });

  const tickA = engine.runNext();
  await vi.waitFor(() => expect(openSignal).toBeDefined());
  expect(openSignal!.aborted).toBe(false);
  db.prepare("UPDATE runs SET sync_mode = 'mirrored', ownership_epoch = 2 WHERE id = ?").run(runA.id);
  engine.cancelRun(runA.id);
  expect(openSignal!.aborted).toBe(true);
  openGate.resolve();
  await tickA;

  expect(planningPhase).not.toHaveBeenCalled();
  expect(store.run(runA.id)).toMatchObject({ syncMode: 'mirrored', state: 'planning', attentionCode: null });
  expect(onRunChanged).not.toHaveBeenCalled();

  // Case B: Step-down mid-phase provider read cancels signal and prevents effects-runner.perform() from dispatching act()
  const readGate = Promise.withResolvers<void>();
  let phaseSignal: AbortSignal | undefined;
  const effectAct = vi.fn(async () => 'created');
  const readThenAct: Phase = async (ctx) => {
    phaseSignal = ctx.signal;
    await readGate.promise;
    await ctx.effects.perform(ctx, { pieceId: null, kind: 'create_issue', subject: 'issue:p1' }, effectAct);
  };
  const openOk = vi.fn<RunAccess['open']>(async () => ports);
  const engineB = createRunEngine({
    store, effects, access: { open: openOk }, now: () => clock.now, onRunChanged,
    phases: { githubPlanning: readThenAct },
  });
  await ports.github.createIssue({ title: 'Second issue', body: '' });
  const runB = seedRun(db, store, { workMode: 'github_managed', parentIssueNumber: 43, workItemKey: '43' });

  const tickB = engineB.runNext();
  await vi.waitFor(() => expect(phaseSignal).toBeDefined());
  expect(phaseSignal!.aborted).toBe(false);
  db.prepare("UPDATE runs SET sync_mode = 'mirrored', ownership_epoch = 2 WHERE id = ?").run(runB.id);
  engineB.cancelRun(runB.id);
  expect(phaseSignal!.aborted).toBe(true);
  readGate.resolve();
  await tickB;

  expect(effectAct).not.toHaveBeenCalled();
  expect(effects.all(runB.id)).toEqual([]);
  expect(store.run(runB.id)).toMatchObject({ syncMode: 'mirrored', state: 'planning', attentionCode: null });
  expect(onRunChanged).not.toHaveBeenCalled();
});

it('cancels in-flight executeMerge on step-down while github.pull() is awaiting I/O and throws RUN_MIRRORED without mark_ready or merge_pull', async () => {
  const db = openMigratedTestDb();
  databases.push(db);
  const clock = { now: 1_000_000 };
  const store = createRunStore(db, () => clock.now);
  const effects = createRunEffects(db, () => clock.now);
  const ports = createFakePorts();
  ports.state.now = () => clock.now;
  const onRunChanged = vi.fn();

  const run = seedRun(db, store, { workMode: 'github_managed', parentIssueNumber: 42, workItemKey: '42' });
  const { pullNumber } = ports.copilot.openPull({ closes: 42, files: { 'src/a.ts': 'ok' } });
  const pull = ports.state.pulls.find((p) => p.number === pullNumber)!;
  pull.draft = true;
  store.setPull(run.id, { number: pullNumber, url: pull.url, headSha: pull.headSha, draft: true });
  store.transition(run.id, ['planning'], 'ready_for_review');
  store.startConflictStage(run.id, pull.headSha);
  store.updateConflictStage(run.id, { outcome: 'skipped', expectedHeadSha: pull.headSha });

  const pullGate = Promise.withResolvers<void>();
  let mergeSignal: AbortSignal | undefined;
  const originalPull = ports.github.pull.bind(ports.github);
  vi.spyOn(ports.github, 'pull').mockImplementationOnce(async (num) => {
    await pullGate.promise;
    return originalPull(num);
  });
  const markReadySpy = vi.spyOn(ports.github, 'markReadyForReview');
  const mergePullSpy = vi.spyOn(ports.github, 'mergePull');

  const engine = createRunEngine({
    store, effects,
    access: {
      open: async (_r, signal) => { mergeSignal = signal; return ports; },
      openRepository: async (_r, signal) => { mergeSignal = signal; return ports.github; },
    },
    now: () => clock.now,
    onRunChanged,
  });

  const merging = engine.mergeRun('alice', run.id, {
    requestId: 'req-merge-stepdown', method: 'squash', expectedHeadSha: pull.headSha,
  });
  await vi.waitFor(() => expect(mergeSignal).toBeDefined());
  expect(mergeSignal!.aborted).toBe(false);

  // Background hydration flips the run to mirrored and cancels in-flight work while github.pull() is awaiting I/O
  db.prepare("UPDATE runs SET sync_mode = 'mirrored', ownership_epoch = 2 WHERE id = ?").run(run.id);
  engine.cancelRun(run.id);
  expect(mergeSignal!.aborted).toBe(true);
  pullGate.resolve();

  await expect(merging).rejects.toMatchObject({ code: 'RUN_MIRRORED' });
  expect(markReadySpy).not.toHaveBeenCalled();
  expect(mergePullSpy).not.toHaveBeenCalled();
  expect(pull.draft).toBe(true);
  expect(pull.merged).toBe(false);
  expect(effects.all(run.id)).toEqual([]);
  expect(onRunChanged).not.toHaveBeenCalled();
});

it('drives BYOC runs through byocPhaseFor, revokes leases on stop, keeps visualEvidenceEnabled=false, and preserves active BYOC turns across recoverInterrupted', async () => {
  const db = openMigratedTestDb();
  databases.push(db);
  const clock = { now: 1_000_000 };
  const store = createRunStore(db, () => clock.now);
  const effects = createRunEffects(db, () => clock.now);
  const ports = createFakePorts();
  ports.state.now = () => clock.now;

  const runnerId = '11111111-1111-4111-8111-111111111111';
  db.exec(`
    INSERT INTO users VALUES ('alice');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES ('identity','alice','github','github.com','14');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('repo','github','github.com','5','7','https://github.com/org/repo');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES ('conn','repo','alice','identity',1);
    INSERT INTO runners (id,user_id,name,public_key,platform,arch,version,protocol_version,state,is_default,capacity,created_at,updated_at)
      VALUES ('${runnerId}','alice','dev-box','pk-1','linux','x64','1.0.0',1,'paired',1,2,1,1);
  `);

  const run = seedRun(db, store, { workMode: 'byoc', runnerId });
  const seenVisual: boolean[] = [];
  const byocPlanningSpy = vi.fn(async (ctx) => {
    seenVisual.push(ctx.phaseCtx.visualEvidenceEnabled === true);
    const sess = store.addSession({
      runId: run.id, pieceId: null, role: 'planner', workMode: 'byoc', model: 'gpt-5',
      reasoningEffort: null, sessionId: null, headSha: fakeBaseMainSha, pendingTurnId: 'planner_initial',
    });
    store.addLocalTurn({ sessionRowId: sess.id, runId: run.id, passKind: 'planner_initial', baseSha: fakeBaseMainSha });
  });
  const revokeRunLeases = vi.fn(async () => {});
  const onTerminal = vi.fn();
  const bus = createActivityEventBus();
  const activityIngest = createActivityIngest({ store, bus, now: () => clock.now });

  const engine = createRunEngine({
    store,
    effects,
    activityIngest,
    access: {
      open: async () => { throw new Error('BYOC must use openRepository, never portal Copilot open'); },
      openRepository: async () => ports.github,
    },
    visualEvidenceEnabled: () => true,
    byoc: {
      byoc: {
        enqueueLease: vi.fn(() => { throw new Error('unused'); }),
        getActiveLeaseForSession: vi.fn(() => null),
        revokeRunLeases,
        listOpenQuestions: vi.fn(() => []),
      },
      instructionPin: () => ({ digest: 'digest-1', builtinTools: ['get_run_context'] }),
      onTerminal,
    },
    byocPhases: { byocPlanning: byocPlanningSpy },
    now: () => clock.now,
  });

  await engine.runNext();
  expect(byocPlanningSpy).toHaveBeenCalledTimes(1);
  expect(seenVisual).toEqual([false]);

  // recoverInterrupted must NOT kill active BYOC turns.
  engine.recoverInterrupted();
  const plannerSess = store.activeSession(run.id, 'planner', null)!;
  expect(store.localTurn(plannerSess.id)!.status).toBe('queued');

  // RUNNER_LOST in needs_recovery must NOT auto-resume on poll.
  store.transition(run.id, ['planning'], 'needs_recovery', { attentionCode: 'RUNNER_LOST', attentionNote: 'Offline' });
  store.schedule(run.id, clock.now);
  expect(store.nextDue(clock.now)).toBeUndefined();

  // Stopping revokes leases, transitions to stopped, finalizes activity, and notifies onTerminal.
  store.transition(run.id, ['needs_recovery'], 'stopping');
  store.schedule(run.id, clock.now);
  await engine.runNext();
  expect(revokeRunLeases).toHaveBeenCalledWith(run.id, 'RUN_STOPPED');
  expect(onTerminal).toHaveBeenCalledWith(run.id);
  expect(store.run(run.id)!.state).toBe('stopped');
  expect(store.run(run.id)!.activityFinalizedAt).toBe(clock.now);
});

it('mirrors engine lifecycle observations, immediately finalizes mergeRun/ACCESS_LOST/ISSUE_GONE/factory_managed, and drains deferred github_managed finalizations with 5s/15s/30s backoff', async () => {
  const db = openMigratedTestDb();
  databases.push(db);
  const clock = { now: 10_000_000 };
  const now = () => clock.now;
  const store = createRunStore(db, now);
  const effects = createRunEffects(db, now);
  const bus = createActivityEventBus();
  const activityIngest = createActivityIngest({ store, bus, now });
  const ports = createFakePorts();
  ports.state.now = now;
  const doneEvents: ActivityStreamMessage[] = [];

  const open = vi.fn<RunAccess['open']>(async () => ports);
  const openLocal = vi.fn<NonNullable<RunAccess['openLocal']>>(async () => ({
    github: ports.github,
    host: toPullRequestHostPort(ports.github),
    remoteUrl: 'https://github.com/org/repo.git',
    gitAuth: async () => ({ username: 'x-access-token', token: 'tok' }),
    copilotToken: async () => 'ghu_tok',
    author: { name: 'Alice', email: 'alice@example.com' },
  }));
  const workspace: GitWorkspacePort = {
    ensureWorkspace: vi.fn(async ({ runId }) => ({
      workspacePath: join(tmpdir(), runId), relativePath: runId,
      baseSha: fakeBaseMainSha, headSha: fakeBaseMainSha, diverged: false,
    })),
    resetToHead: vi.fn(async () => {}),
    validateChanges: vi.fn(async () => ({ ok: true as const, files: [] })),
    diffFiles: vi.fn(async () => []),
    readFile: vi.fn(async () => null),
    commitAll: vi.fn(async () => null),
    push: vi.fn(async ({ expectedSha }) => ({ sha: expectedSha })),
    syncBaseAndTestMerge: vi.fn(async () => ({
      baseSha: fakeBaseMainSha, headSha: fakeBaseMainSha, behindCount: 0, hasConflicts: false, conflictedFiles: [],
    })),
    startConflictMerge: vi.fn(async () => ({ baseSha: fakeBaseMainSha, conflictedFiles: [] })),
    resolutionDiff: vi.fn(),
    abortMergeIfActive: vi.fn(async () => {}),
    scanConflictMarkers: vi.fn(async () => 'clean' as const),
    isAncestor: vi.fn(async () => true),
    cleanup: vi.fn(async () => {}),
  };
  const supervisor: LocalSessionSupervisor = {
    enqueue: vi.fn(),
    isLive: vi.fn(() => false),
    abortForRun: vi.fn(async () => {}),
    abortAll: vi.fn(async () => {}),
    recoverInterrupted: vi.fn(() => 0),
  };

  const engine = createRunEngine({
    store,
    effects,
    access: { open, openLocal },
    activityIngest,
    local: { workspace, supervisor, workspacesRoot: tmpdir() },
    now,
    phases: {
      githubPlanning: async (ctx) => {
        ctx.store.addActivity(ctx.run.id, 'note', 'Engine observation note');
        ctx.store.setPull(ctx.run.id, { number: 43, url: 'https://github.com/org/repo/pull/43', headSha: 'a'.repeat(40) });
      },
      githubWatch,
    },
    localPhases: {
      factoryWatch: async (lctx) => {
        lctx.store.transition(lctx.run.id, ['ready_for_review'], 'completed', { attentionCode: null, attentionNote: null });
      },
    },
  });

  const ensureIssue = (number: number) => {
    if (!ports.state.issues.some((i) => i.number === number)) {
      ports.state.issues.push({
        number,
        id: String(100_000 + number),
        url: `https://github.com/org/repo/issues/${number}`,
        state: 'open',
        title: `Issue #${number}`,
        body: '',
        assigneeLogins: [],
        authorLogin: 'alice',
        createdAt: 0,
        subIssueIds: [],
        blockedByIds: [],
        assignment: null,
      });
    }
  };
  for (const num of [43, 44, 45, 46, 47, 48, 49]) ensureIssue(num);

  // 1. Engine mirrors engine.* lifecycle events (note, pull_head_changed, checks_updated, review_verdict)
  const rObs = seedRun(db, store, { workMode: 'github_managed', parentIssueNumber: 42 });
  store.createPieces(rObs.id, plan);
  const revSess = store.addSession({
    runId: rObs.id, pieceId: 'p1', role: 'reviewer', workMode: 'github_managed',
    model: 'claude-sonnet-4', reasoningEffort: null, sessionId: 'rev-1', headSha: 'a'.repeat(40), pendingTurnId: null,
  });
  const obsRound = store.addRound({ runId: rObs.id, pieceId: 'p1', headSha: 'a'.repeat(40), reviewerSession: revSess.id });
  await engine.refreshRun(rObs.id);
  const obsEvents = store.activityEvents(rObs.id, { minLevel: 'trace', limit: 100 });
  expect(obsEvents.some((e) => e.sdkType === 'engine.note' && e.title.includes('Engine observation note'))).toBe(true);
  expect(obsEvents.some((e) => e.sdkType === 'engine.pull_head_changed' && e.payload['headSha'] === 'a'.repeat(40))).toBe(true);

  // Exercise checks_updated + review_verdict mirroring via a custom phase update
  const rChecks = seedRun(db, store, { workMode: 'github_managed', parentIssueNumber: 49 });
  store.createPieces(rChecks.id, plan);
  const revSess2 = store.addSession({
    runId: rChecks.id, pieceId: 'p1', role: 'reviewer', workMode: 'github_managed',
    model: 'claude-sonnet-4', reasoningEffort: null, sessionId: 'rev-2', headSha: 'b'.repeat(40), pendingTurnId: null,
  });
  const round2 = store.addRound({ runId: rChecks.id, pieceId: 'p1', headSha: 'b'.repeat(40), reviewerSession: revSess2.id });
  expect(obsRound.attempt).toBe(1);
  const checksEngine = createRunEngine({
    store, effects, access: { open }, activityIngest, now,
    phases: {
      githubPlanning: async (ctx) => {
        ctx.store.updatePiece(ctx.run.id, 'p1', {
          prNumber: 99, prUrl: 'https://github.com/org/repo/pull/99', headSha: 'b'.repeat(40),
          checks: 'passed', checksPassed: 3, checksTotal: 3,
        });
        ctx.store.updateRound(ctx.run.id, 'p1', round2.attempt, {
          state: 'posted',
          verdict: { verdict: 'approve', findings: [] },
        });
      },
    },
  });
  await checksEngine.refreshRun(rChecks.id);
  const checkEvents = store.activityEvents(rChecks.id, { minLevel: 'trace', limit: 100 });
  expect(checkEvents.some((e) => e.sdkType === 'engine.checks_updated' && e.status === 'succeeded')).toBe(true);
  expect(checkEvents.some((e) => e.sdkType === 'engine.review_verdict' && e.status === 'succeeded')).toBe(true);

  // 2. Immediate finalization on ISSUE_GONE
  const rGone = seedRun(db, store, { workMode: 'github_managed', parentIssueNumber: 999 });
  bus.subscribe(rGone.id, (m) => { if (m.type === 'done') doneEvents.push(m); });
  await engine.refreshRun(rGone.id);
  expect(store.run(rGone.id)).toMatchObject({ state: 'failed', attentionCode: 'ISSUE_GONE' });
  expect(store.run(rGone.id)?.activityFinalizedAt).toBe(clock.now);
  expect(doneEvents.some((m) => m.type === 'done' && m.runId === rGone.id && m.finalized)).toBe(true);

  // 3. Immediate finalization on ACCESS_LOST (CONNECTION_REMOVED)
  const rAccess = seedRun(db, store, { workMode: 'github_managed', parentIssueNumber: 43 });
  bus.subscribe(rAccess.id, (m) => { if (m.type === 'done') doneEvents.push(m); });
  open.mockRejectedValueOnce(new RunAccessLost('CONNECTION_REMOVED'));
  await expect(engine.refreshRun(rAccess.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(store.run(rAccess.id)).toMatchObject({ state: 'stopped', attentionCode: 'CONNECTION_REMOVED' });
  expect(store.run(rAccess.id)?.activityFinalizedAt).toBe(clock.now);
  expect(doneEvents.some((m) => m.type === 'done' && m.runId === rAccess.id && m.finalized)).toBe(true);

  // 4. Immediate finalization on mergeRun
  const rMerge = seedRun(db, store, { workMode: 'github_managed', parentIssueNumber: 44 });
  const { pullNumber } = ports.copilot.openPull({ closes: 44, files: { 'src/x.ts': 'export const x = 1;' } });
  const mergePull = ports.state.pulls.find((p) => p.number === pullNumber)!;
  mergePull.draft = false;
  store.setPull(rMerge.id, { number: pullNumber, url: mergePull.url, headSha: mergePull.headSha, draft: false });
  store.transition(rMerge.id, ['planning'], 'ready_for_review');
  store.startConflictStage(rMerge.id, mergePull.headSha);
  store.updateConflictStage(rMerge.id, { outcome: 'skipped', expectedHeadSha: mergePull.headSha });
  bus.subscribe(rMerge.id, (m) => { if (m.type === 'done') doneEvents.push(m); });
  await expect(engine.mergeRun('alice', rMerge.id, {
    requestId: 'merge-fin-1', method: 'squash', expectedHeadSha: mergePull.headSha,
  })).resolves.toEqual({ status: 'merged' });
  expect(store.run(rMerge.id)?.activityFinalizedAt).toBe(clock.now);
  expect(doneEvents.some((m) => m.type === 'done' && m.runId === rMerge.id && m.state === 'completed')).toBe(true);

  // 5. Immediate finalization on completed factory_managed run when no live session remains
  const rLocal = seedRun(db, store, { workMode: 'factory_managed', parentIssueNumber: 45 });
  store.transition(rLocal.id, ['planning'], 'ready_for_review');
  bus.subscribe(rLocal.id, (m) => { if (m.type === 'done') doneEvents.push(m); });
  await engine.refreshRun(rLocal.id);
  expect(store.run(rLocal.id)?.state).toBe('completed');
  expect(store.run(rLocal.id)?.activityFinalizedAt).toBe(clock.now);
  expect(doneEvents.some((m) => m.type === 'done' && m.runId === rLocal.id && m.state === 'completed')).toBe(true);

  // 6. Deferred finalization: transient task observation failure retries 3 times with 5s/15s/30s backoff, then force-finalizes with warn engine.finalization_incomplete
  const rDefer = seedRun(db, store, { workMode: 'github_managed', parentIssueNumber: 46 });
  store.addSession({
    runId: rDefer.id, pieceId: null, role: 'planner', workMode: 'github_managed',
    model: 'gpt-5', reasoningEffort: null, sessionId: 'gh-task-defer', headSha: null, pendingTurnId: null,
  });
  store.transition(rDefer.id, ['planning'], 'completed');
  expect(store.run(rDefer.id)?.activityFinalizedAt).toBeNull();
  bus.subscribe(rDefer.id, (m) => { if (m.type === 'done') doneEvents.push(m); });

  const taskSpy = vi.spyOn(ports.tasks, 'task').mockRejectedValue(new ApiFailure('PROVIDER_ERROR'));

  // Attempt 1 fails -> backoff 5s
  await engine.advanceFinalizations();
  expect(taskSpy).toHaveBeenCalledTimes(1);
  expect(store.run(rDefer.id)?.activityFinalizedAt).toBeNull();

  // Before 5s backoff elapses -> skipped
  clock.now += 4_999;
  await engine.advanceFinalizations();
  expect(taskSpy).toHaveBeenCalledTimes(1);
  expect(store.run(rDefer.id)?.activityFinalizedAt).toBeNull();

  // At +5s -> attempt 2 fails -> backoff 15s
  clock.now += 1;
  await engine.advanceFinalizations();
  expect(taskSpy).toHaveBeenCalledTimes(2);
  expect(store.run(rDefer.id)?.activityFinalizedAt).toBeNull();

  // Before 15s backoff elapses -> skipped
  clock.now += 14_999;
  await engine.advanceFinalizations();
  expect(taskSpy).toHaveBeenCalledTimes(2);

  // At +15s -> attempt 3 fails -> exhausted -> force-finalizes with warn engine.finalization_incomplete
  clock.now += 1;
  await engine.advanceFinalizations();
  expect(taskSpy).toHaveBeenCalledTimes(3);
  expect(store.run(rDefer.id)?.activityFinalizedAt).toBe(clock.now);
  expect(store.activityEvents(rDefer.id, { minLevel: 'warn' })).toEqual(expect.arrayContaining([
    expect.objectContaining({ sdkType: 'engine.finalization_incomplete', level: 2, category: 'lifecycle' }),
  ]));
  expect(doneEvents.some((m) => m.type === 'done' && m.runId === rDefer.id && m.finalized)).toBe(true);

  // 7. Permanent ACCESS_LOST during advanceFinalizations force-finalizes immediately with warn engine.finalization_incomplete
  taskSpy.mockRestore();
  const rPerm = seedRun(db, store, { workMode: 'github_managed', parentIssueNumber: 47 });
  store.addSession({
    runId: rPerm.id, pieceId: null, role: 'planner', workMode: 'github_managed',
    model: 'gpt-5', reasoningEffort: null, sessionId: 'gh-task-perm', headSha: null, pendingTurnId: null,
  });
  store.transition(rPerm.id, ['planning'], 'stopped');
  open.mockRejectedValueOnce(new RunAccessLost('ACCESS_LOST'));
  await engine.advanceFinalizations();
  expect(store.run(rPerm.id)?.activityFinalizedAt).toBe(clock.now);
  expect(store.activityEvents(rPerm.id, { minLevel: 'warn' })).toEqual(expect.arrayContaining([
    expect.objectContaining({ sdkType: 'engine.finalization_incomplete', level: 2 }),
  ]));

  // 8. After restart downtime > 60s, advanceFinalizations starts a fresh recovery window and attempts at least one drain;
  //    if that fails transiently and then 60s elapse within the recovery window, it force-finalizes with FINALIZATION_TIMEOUT
  const rTimeout = seedRun(db, store, { workMode: 'github_managed', parentIssueNumber: 48 });
  store.addSession({
    runId: rTimeout.id, pieceId: null, role: 'planner', workMode: 'github_managed',
    model: 'gpt-5', reasoningEffort: null, sessionId: 'gh-task-timeout', headSha: null, pendingTurnId: null,
  });
  store.transition(rTimeout.id, ['planning'], 'stopped');
  clock.now += 120_000; // simulates >60s downtime before restart
  const timeoutSpy = vi.spyOn(ports.tasks, 'task').mockRejectedValueOnce(new Error('transient after restart'));
  await engine.advanceFinalizations();
  expect(timeoutSpy).toHaveBeenCalledTimes(1);
  expect(store.run(rTimeout.id)?.activityFinalizedAt).toBeNull();
  clock.now += 60_000;
  await engine.advanceFinalizations();
  expect(store.run(rTimeout.id)?.activityFinalizedAt).toBe(clock.now);
  expect(store.activityEvents(rTimeout.id, { minLevel: 'warn' })).toEqual(expect.arrayContaining([
    expect.objectContaining({ sdkType: 'engine.finalization_incomplete', level: 2 }),
  ]));
  timeoutSpy.mockRestore();

  // 9. github_managed terminal transition during refreshRun whose initial final observation fails transiently,
  //    then succeeds on retry via advanceFinalizations() (capturing github.* observations and finalizing cleanly)
  ensureIssue(50);
  const rRecover = seedRun(db, store, { workMode: 'github_managed', parentIssueNumber: 50 });
  const recTaskId = ports.copilot.newTask(44, 'completed');
  const recTask = ports.state.tasks.find((t) => t.id === recTaskId)!;
  recTask.model = 'claude-sonnet-5';
  recTask.usage = { aiCredits: 1.25, premiumRequests: 1 };
  store.createPieces(rRecover.id, plan);
  store.addSession({
    runId: rRecover.id, pieceId: 'p1', role: 'implementer', workMode: 'github_managed',
    model: 'auto', reasoningEffort: null, sessionId: recTaskId, headSha: null, pendingTurnId: null,
  });
  const recEngine = createRunEngine({
    store, effects, access: { open }, activityIngest, now,
    phases: {
      githubPlanning: async (ctx) => {
        ctx.store.transition(ctx.run.id, ['planning'], 'completed');
      },
    },
  });
  const onceFail = vi.spyOn(ports.tasks, 'task').mockRejectedValueOnce(new ApiFailure('PROVIDER_ERROR'));
  await recEngine.refreshRun(rRecover.id);
  expect(store.run(rRecover.id)?.state).toBe('completed');
  expect(store.run(rRecover.id)?.activityFinalizedAt).toBeNull();
  onceFail.mockRestore();

  // After 5s backoff, advanceFinalizations() succeeds and emits github.* observations without finalization_incomplete
  clock.now += 5_000;
  await recEngine.advanceFinalizations();
  expect(store.run(rRecover.id)?.activityFinalizedAt).toBe(clock.now);
  const recEvents = store.activityEvents(rRecover.id, { minLevel: 'trace', limit: 50 });
  expect(recEvents.some((e) => e.sdkType === 'github.task_state')).toBe(true);
  expect(recEvents.some((e) => e.sdkType === 'github.model_resolved')).toBe(true);
  expect(recEvents.some((e) => e.sdkType === 'github.usage_observed')).toBe(true);
  expect(recEvents.some((e) => e.sdkType === 'engine.finalization_incomplete')).toBe(false);

  // 10. Stopping path persists providerState and deduplicates unchanged github.task_state polls while capturing transitions
  ensureIssue(51);
  const rStopGh = seedRun(db, store, { workMode: 'github_managed', parentIssueNumber: 51 });
  const stopTaskId = ports.copilot.newTask(44, 'in_progress');
  const stopSession = store.addSession({
    runId: rStopGh.id, pieceId: null, role: 'planner', workMode: 'github_managed',
    model: 'gpt-5', reasoningEffort: null, sessionId: stopTaskId, headSha: null, pendingTurnId: 'assign:plan:1',
  });
  store.updateSession(stopSession.id, { providerState: 'in_progress' });
  store.appendActivityEvent({
    runId: rStopGh.id,
    pieceId: null,
    sessionRowId: stopSession.id,
    runtimeSource: 'github_managed',
    eventId: `github:task:${stopTaskId}`,
    sourceVersion: `github:task_state:${stopSession.id}:${stopTaskId}:t1:in_progress`,
    sdkType: 'github.task_state',
    category: 'lifecycle',
    level: 3,
    status: 'running',
    title: 'GitHub task in progress',
    payload: { taskId: stopTaskId, state: 'in_progress' },
    occurredAt: clock.now,
  });
  store.transition(rStopGh.id, ['planning'], 'stopping');
  await engine.refreshRun(rStopGh.id);
  // First unchanged poll during stopping does NOT duplicate in_progress
  expect(
    store.activityEvents(rStopGh.id, { minLevel: 'trace', limit: 50 })
      .filter((e) => e.sdkType === 'github.task_state')
      .map((e) => e.payload['state']),
  ).toEqual(['in_progress']);
  // Transition to queued -> back to in_progress during stopping records both
  ports.copilot.task(stopTaskId, 'queued');
  await engine.refreshRun(rStopGh.id);
  ports.copilot.task(stopTaskId, 'in_progress');
  await engine.refreshRun(rStopGh.id);
  expect(
    store.activityEvents(rStopGh.id, { minLevel: 'trace', limit: 50 })
      .filter((e) => e.sdkType === 'github.task_state')
      .map((e) => e.payload['state']),
  ).toEqual(['in_progress', 'queued', 'in_progress']);

  // 11. Connection removal (immediate finalization) defers finalization while a factory_managed session is still live
  let localLive = true;
  const liveRun = seedRun(db, store, { workMode: 'factory_managed', parentIssueNumber: 52 });
  const liveSess = store.addSession({
    runId: liveRun.id, pieceId: null, role: 'planner', workMode: 'factory_managed',
    model: 'gpt-5', reasoningEffort: null, sessionId: null, headSha: null, pendingTurnId: null,
  });
  store.addLocalTurn({
    sessionRowId: liveSess.id, runId: liveRun.id, passKind: 'planner_initial', baseSha: 'a'.repeat(40),
  });
  const liveEngine = createRunEngine({
    store,
    effects,
    access: {
      open: vi.fn(async () => { throw new RunAccessLost('CONNECTION_REMOVED'); }),
      openLocal: vi.fn(async () => { throw new RunAccessLost('CONNECTION_REMOVED'); }),
    },
    local: {
      workspace: {
        provision: vi.fn(),
        prepareBranch: vi.fn(),
        hasChanges: vi.fn(),
        commitAll: vi.fn(),
        push: vi.fn(),
        cleanup: vi.fn(async () => {}),
        ensureDirectory: vi.fn(),
        readFile: vi.fn(),
        listFiles: vi.fn(),
        diffNameOnly: vi.fn(),
        headSha: vi.fn(),
        resetHard: vi.fn(),
      } as unknown as NonNullable<Parameters<typeof createRunEngine>[0]['local']>['workspace'],
      supervisor: {
        enqueue: vi.fn(),
        isLive: vi.fn(() => localLive),
        abortForRun: vi.fn(async () => {}),
        abortAll: vi.fn(async () => {}),
        recoverInterrupted: vi.fn(() => 0),
      },
      workspacesRoot: '/tmp/ws',
      visualUploader: null,
    },
    activityIngest,
    now: () => clock.now,
  });
  await liveEngine.refreshRun(liveRun.id).catch(() => {});
  expect(store.run(liveRun.id)?.state).toBe('stopped');
  expect(store.run(liveRun.id)?.activityFinalizedAt).toBeNull();
  localLive = false;
  await liveEngine.advanceFinalizations();
  expect(store.run(liveRun.id)?.activityFinalizedAt).toBe(clock.now);

  // 12. Ownership epoch step-down during an awaited final drain aborts writes and never emits stale terminal done
  ensureIssue(53);
  const rEpoch = seedRun(db, store, { workMode: 'github_managed', parentIssueNumber: 53 });
  const epochTaskId = ports.copilot.newTask(44, 'completed');
  store.addSession({
    runId: rEpoch.id, pieceId: null, role: 'planner', workMode: 'github_managed',
    model: 'gpt-5', reasoningEffort: null, sessionId: epochTaskId, headSha: null, pendingTurnId: null,
  });
  store.transition(rEpoch.id, ['planning'], 'stopped');
  const epochDone: ActivityStreamMessage[] = [];
  const unsubEpoch = bus.subscribe(rEpoch.id, (m) => epochDone.push(m));
  const realTask = ports.tasks.task.bind(ports.tasks);
  const epochSpy = vi.spyOn(ports.tasks, 'task').mockImplementationOnce(async (id) => {
    // Simulate remote takeover flipping the run to active mirrored at a higher epoch while awaiting GitHub
    db.prepare("UPDATE runs SET sync_mode='mirrored', ownership_epoch=ownership_epoch+1, state='working' WHERE id=?").run(rEpoch.id);
    return realTask(id);
  });
  await engine.advanceFinalizations();
  epochSpy.mockRestore();
  unsubEpoch();
  expect(store.run(rEpoch.id)?.activityFinalizedAt).toBeNull();
  expect(store.activityEvents(rEpoch.id, { minLevel: 'trace', limit: 50 }).some((e) => e.sdkType === 'github.task_state')).toBe(false);
  expect(epochDone.some((m) => m.type === 'done')).toBe(false);

  // 13. advanceFinalizations bounds per-tick provider drains (default 3) so a backlog cannot stall active runs
  const backlogIds: string[] = [];
  for (let i = 0; i < 5; i += 1) {
    ensureIssue(60 + i);
    const bRun = seedRun(db, store, { workMode: 'github_managed', parentIssueNumber: 60 + i });
    const bTask = ports.copilot.newTask(44, 'completed');
    store.addSession({
      runId: bRun.id, pieceId: null, role: 'planner', workMode: 'github_managed',
      model: 'gpt-5', reasoningEffort: null, sessionId: bTask, headSha: null, pendingTurnId: null,
    });
    store.transition(bRun.id, ['planning'], 'stopped');
    backlogIds.push(bRun.id);
  }
  await engine.advanceFinalizations();
  const finalizedAfterTick1 = backlogIds.filter((id) => store.run(id)?.activityFinalizedAt !== null);
  expect(finalizedAfterTick1).toHaveLength(3);
  await engine.advanceFinalizations();
  const finalizedAfterTick2 = backlogIds.filter((id) => store.run(id)?.activityFinalizedAt !== null);
  expect(finalizedAfterTick2).toHaveLength(5);
});

it('prunes debug and trace activity events after 30 days while retaining error, warn, and info events', async () => {
  const { db, clock, store, engine, run } = fixture();
  store.transition(run.id, ['planning'], 'completed');
  store.markActivityFinalized(run.id, clock.now);

  for (const [level, sdkType] of [
    [1, 'session.error'],
    [2, 'session.warning'],
    [3, 'tool.execution_start'],
    [4, 'assistant.reasoning'],
    [5, 'tool.shell_output'],
  ] as const) {
    store.appendActivityEvent({
      runId: run.id,
      runtimeSource: 'factory_managed',
      eventId: `ev-${level}`,
      sdkType,
      category: 'lifecycle',
      level,
      status: 'info',
      title: `Event level ${level}`,
      payload: {},
      occurredAt: clock.now,
    });
  }

  // Advance 31 days and trigger retention sweep via recoverInterrupted() / runNext()
  clock.now += 31 * 86_400_000;
  engine.recoverInterrupted();

  const remaining = store.activityEvents(run.id, { minLevel: 'trace', limit: 50 });
  expect(remaining.filter((e) => e.sdkType !== 'engine.state_changed').map((e) => e.level)).toEqual([1, 2, 3]);
  expect(remaining.every((e) => e.level <= 3)).toBe(true);
  expect(db.prepare('SELECT count(*) AS c FROM run_activity_events WHERE run_id = ? AND level >= 4').get(run.id)).toEqual({ c: 0 });
});

it('persists terminal engine.state_changed before setting activity_finalized_at or notifying done across async workspace cleanup', async () => {
  const db = openMigratedTestDb();
  databases.push(db);
  const clock = { now: 20_000_000 };
  const now = () => clock.now;
  const store = createRunStore(db, now);
  const effects = createRunEffects(db, now);
  const bus = createActivityEventBus();
  const baseIngest = createActivityIngest({ store, bus, now });

  const finalizeSnapshots: Array<{ runId: string; state: string; finalizedBefore: number | null; stateChangedTitles: string[] }> = [];
  const activityIngest = {
    record: baseIngest.record,
    recordMany: baseIngest.recordMany,
    finalize(runId: string, state: string, at?: number): void {
      const events = store.activityEvents(runId, { minLevel: 'trace', limit: 100 });
      finalizeSnapshots.push({
        runId,
        state,
        finalizedBefore: store.run(runId)?.activityFinalizedAt ?? null,
        stateChangedTitles: events.filter((e) => e.sdkType === 'engine.state_changed').map((e) => e.title),
      });
      baseIngest.finalize(runId, state, at);
    },
  };

  const ports = createFakePorts();
  ports.state.now = now;
  const open = vi.fn<RunAccess['open']>(async () => ports);
  const openLocal = vi.fn<NonNullable<RunAccess['openLocal']>>(async () => ({
    github: ports.github,
    host: toPullRequestHostPort(ports.github),
    remoteUrl: 'https://github.com/org/repo.git',
    gitAuth: async () => ({ username: 'x-access-token', token: 'tok' }),
    copilotToken: async () => 'ghu_tok',
    author: { name: 'Alice', email: 'alice@example.com' },
  }));

  let cleanupStarted: (() => void) | null = null;
  let releaseCleanup: (() => void) | null = null;
  const armCleanupGate = () => {
    const started = new Promise<void>((resolve) => { cleanupStarted = resolve; });
    const release = new Promise<void>((resolve) => { releaseCleanup = resolve; });
    return { started, release: () => releaseCleanup?.(), gate: release };
  };
  let activeCleanupGate: Promise<void> = Promise.resolve();

  const workspace: GitWorkspacePort = {
    ensureWorkspace: vi.fn(async ({ runId }) => ({
      workspacePath: join(tmpdir(), runId), relativePath: runId,
      baseSha: fakeBaseMainSha, headSha: fakeBaseMainSha, diverged: false,
    })),
    resetToHead: vi.fn(async () => {}),
    validateChanges: vi.fn(async () => ({ ok: true as const, files: [] })),
    diffFiles: vi.fn(async () => []),
    readFile: vi.fn(async () => null),
    commitAll: vi.fn(async () => null),
    push: vi.fn(async ({ expectedSha }) => ({ sha: expectedSha })),
    syncBaseAndTestMerge: vi.fn(async () => ({
      baseSha: fakeBaseMainSha, headSha: fakeBaseMainSha, behindCount: 0, hasConflicts: false, conflictedFiles: [],
    })),
    startConflictMerge: vi.fn(async () => ({ baseSha: fakeBaseMainSha, conflictedFiles: [] })),
    resolutionDiff: vi.fn(),
    abortMergeIfActive: vi.fn(async () => {}),
    scanConflictMarkers: vi.fn(async () => 'clean' as const),
    isAncestor: vi.fn(async () => true),
    cleanup: vi.fn(async () => {
      cleanupStarted?.();
      await activeCleanupGate;
    }),
  };
  const supervisor: LocalSessionSupervisor = {
    enqueue: vi.fn(),
    isLive: vi.fn(() => false),
    abortForRun: vi.fn(async () => {}),
    abortAll: vi.fn(async () => {}),
    recoverInterrupted: vi.fn(() => 0),
  };

  const engine = createRunEngine({
    store,
    effects,
    access: { open, openLocal },
    activityIngest,
    local: { workspace, supervisor, workspacesRoot: tmpdir() },
    now,
  });

  const seedWs = (id: string) => store.upsertWorkspace({
    runId: id, branchName: `factory/issue-${id.slice(0, 8)}`, workspacePath: id,
    baseSha: fakeBaseMainSha, headSha: fakeBaseMainSha, state: 'busy', retainUntil: null,
  });

  // 1. finishMerged (mergeRun) with pending async cleanupWorkspace
  const rMerge = seedRun(db, store, { workMode: 'factory_managed', parentIssueNumber: 42 });
  seedWs(rMerge.id);
  const { pullNumber } = ports.copilot.openPull({ closes: 42, files: { 'src/m.ts': 'export const m = 1;' } });
  const mergePull = ports.state.pulls.find((p) => p.number === pullNumber)!;
  mergePull.draft = false;
  store.setPull(rMerge.id, { number: pullNumber, url: mergePull.url, headSha: mergePull.headSha, draft: false });
  store.transition(rMerge.id, ['planning'], 'ready_for_review');
  store.startConflictStage(rMerge.id, mergePull.headSha);
  store.updateConflictStage(rMerge.id, { outcome: 'skipped', expectedHeadSha: mergePull.headSha });

  const mergeMessages: ActivityStreamMessage[] = [];
  bus.subscribe(rMerge.id, (m) => mergeMessages.push(m));
  const mergeGate = armCleanupGate();
  activeCleanupGate = mergeGate.gate;
  const mergePromise = engine.mergeRun('alice', rMerge.id, {
    requestId: 'merge-async-cleanup-1', method: 'squash', expectedHeadSha: mergePull.headSha,
  });
  await mergeGate.started;

  expect(store.run(rMerge.id)?.state).toBe('completed');
  expect(store.run(rMerge.id)?.activityFinalizedAt).toBeNull();
  expect(mergeMessages.some((m) => m.type === 'done')).toBe(false);

  mergeGate.release();
  await expect(mergePromise).resolves.toEqual({ status: 'merged' });
  expect(store.run(rMerge.id)?.activityFinalizedAt).toBe(clock.now);
  expect(store.workspace(rMerge.id)?.state).toBe('cleaned');
  expect(finalizeSnapshots[0]).toMatchObject({ runId: rMerge.id, state: 'completed', finalizedBefore: null });
  expect(finalizeSnapshots[0]!.stateChangedTitles).toContain('Completed');
  const mergeStateIdx = mergeMessages.findIndex((m) => m.type === 'event' && m.event.sdkType === 'engine.state_changed');
  const mergeDoneIdx = mergeMessages.findIndex((m) => m.type === 'done');
  expect(mergeStateIdx).toBeGreaterThanOrEqual(0);
  expect(mergeDoneIdx).toBeGreaterThan(mergeStateIdx);

  // 2. stopLocal with pending async cleanupWorkspace
  const rStop = seedRun(db, store, { workMode: 'factory_managed', parentIssueNumber: 42 });
  seedWs(rStop.id);
  store.transition(rStop.id, ['planning'], 'stopping');

  const stopMessages: ActivityStreamMessage[] = [];
  bus.subscribe(rStop.id, (m) => stopMessages.push(m));
  const stopGate = armCleanupGate();
  activeCleanupGate = stopGate.gate;
  const stopPromise = engine.refreshRun(rStop.id);
  await stopGate.started;

  expect(store.run(rStop.id)?.state).toBe('stopped');
  expect(store.run(rStop.id)?.activityFinalizedAt).toBeNull();
  expect(stopMessages.some((m) => m.type === 'done')).toBe(false);

  stopGate.release();
  await stopPromise;
  expect(store.run(rStop.id)?.activityFinalizedAt).toBe(clock.now);
  expect(store.workspace(rStop.id)?.state).toBe('cleaned');
  expect(finalizeSnapshots[1]).toMatchObject({ runId: rStop.id, state: 'stopped', finalizedBefore: null });
  expect(finalizeSnapshots[1]!.stateChangedTitles).toContain('Stopped');
  const stopStateIdx = stopMessages.findIndex((m) => m.type === 'event' && m.event.sdkType === 'engine.state_changed');
  const stopDoneIdx = stopMessages.findIndex((m) => m.type === 'done');
  expect(stopStateIdx).toBeGreaterThanOrEqual(0);
  expect(stopDoneIdx).toBeGreaterThan(stopStateIdx);

  // 3. endLocal (ISSUE_GONE) with pending async cleanupWorkspace
  const rEnd = seedRun(db, store, { workMode: 'factory_managed', parentIssueNumber: 998 });
  seedWs(rEnd.id);

  const endMessages: ActivityStreamMessage[] = [];
  bus.subscribe(rEnd.id, (m) => endMessages.push(m));
  const endGate = armCleanupGate();
  activeCleanupGate = endGate.gate;
  const endPromise = engine.refreshRun(rEnd.id);
  await endGate.started;

  expect(store.run(rEnd.id)).toMatchObject({ state: 'failed', attentionCode: 'ISSUE_GONE' });
  expect(store.run(rEnd.id)?.activityFinalizedAt).toBeNull();
  expect(endMessages.some((m) => m.type === 'done')).toBe(false);

  endGate.release();
  await endPromise;
  expect(store.run(rEnd.id)?.activityFinalizedAt).toBe(clock.now);
  expect(store.workspace(rEnd.id)?.state).toBe('cleaned');
  expect(finalizeSnapshots[2]).toMatchObject({ runId: rEnd.id, state: 'failed', finalizedBefore: null });
  expect(finalizeSnapshots[2]!.stateChangedTitles).toContain('Failed');
  const endStateIdx = endMessages.findIndex((m) => m.type === 'event' && m.event.sdkType === 'engine.state_changed');
  const endDoneIdx = endMessages.findIndex((m) => m.type === 'done');
  expect(endStateIdx).toBeGreaterThanOrEqual(0);
  expect(endDoneIdx).toBeGreaterThan(endStateIdx);
});

it('classifies local git/workspace failures separately from GitHub PROVIDER_ERROR and escalates to WORKSPACE_ERROR after bounded retries', async () => {
  const db = openMigratedTestDb();
  databases.push(db);
  const store = createRunStore(db);
  const effects = createRunEffects(db);
  const ports = createFakePorts();
  for (const num of [43, 44, 45]) {
    ports.state.issues.push({ ...ports.state.issues[0]!, number: num, id: String(num), url: `https://github.com/org/repo/issues/${num}` });
  }
  const clock = { now: 1_700_000_000_000 };
  const now = () => clock.now;
  const bus = createActivityEventBus();
  const activityIngest = createActivityIngest({ store, bus, now });

  const lockedCleanError = new GitExecError('Command failed: git clean -fd', {
    code: 1,
    subcommand: 'clean',
    stdout: '',
    stderr: [
      'warning: failed to remove .visual-evidence-after-vite.err.log: Invalid argument',
      'warning: failed to remove .visual-evidence-after-vite.log: Invalid argument',
    ].join('\n'),
  });

  let mode: 'locked' | 'succeed' | 'remote' | 'fs_ebusy' | 'escape' = 'locked';
  const factoryPiecesPhase = vi.fn(async () => {
    if (mode === 'locked') throw lockedCleanError;
    if (mode === 'remote') {
      throw new GitExecError('fatal: Could not resolve host: github.com', {
        code: 128,
        subcommand: 'fetch',
        stdout: '',
        stderr: 'fatal: Could not resolve host: github.com',
      });
    }
    if (mode === 'fs_ebusy') {
      throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    }
    if (mode === 'escape') {
      throw new Error('WORKSPACE_ESCAPE: Refusing to traverse symlink');
    }
  });

  const localWorkspace = {
    ensureWorkspace: vi.fn(),
    resetToHead: vi.fn(),
    ensureDirectory: vi.fn(),
    validateChanges: vi.fn(),
    diffFiles: vi.fn(),
    readFile: vi.fn(),
    commitAll: vi.fn(),
    push: vi.fn(),
    syncBaseAndTestMerge: vi.fn(),
    startConflictMerge: vi.fn(),
    resolutionDiff: vi.fn(),
    scanConflictMarkers: vi.fn(),
    cleanup: vi.fn(async () => {}),
  } as unknown as GitWorkspacePort;

  const supervisor = {
    abortForRun: vi.fn(async () => {}),
    isLive: vi.fn(() => false),
  } as unknown as LocalSessionSupervisor;

  const openLocal = async (): Promise<LocalRunAccessPorts> => ({
    github: ports.github,
    host: toPullRequestHostPort(ports.github),
    remoteUrl: 'https://github.com/org/repo.git',
    gitAuth: async () => ({ username: 'x-access-token', token: 'tok' }),
    copilotToken: async () => 'cop',
    author: { name: 'Factory', email: 'factory@example.com' },
  });

  const engine = createRunEngine({
    store,
    effects,
    access: { open: async () => ports, openLocal },
    local: { workspace: localWorkspace, supervisor, workspacesRoot: join(tmpdir(), 'sf-ws-test') },
    localPhases: { factoryPieces: factoryPiecesPhase },
    activityIngest,
    now,
  });

  // 1. Local git clean lock error retries twice with an accurate local note, resets on success, then escalates on 3rd consecutive failure.
  const rLocked = seedRun(db, store, { workMode: 'factory_managed', parentIssueNumber: 42 });
  store.transition(rLocked.id, ['planning'], 'working');
  store.schedule(rLocked.id, clock.now);
  store.upsertWorkspace({
    runId: rLocked.id,
    branchName: 'factory/issue-42-abcd1234',
    workspacePath: rLocked.id,
    baseSha: fakeBaseMainSha,
    headSha: fakeBaseMainSha,
    pushedSha: null,
    state: 'ready',
    retainUntil: null,
  });

  await engine.runNext();
  expect(store.run(rLocked.id)).toMatchObject({ state: 'working', attentionCode: null });
  const firstNotes = store.activity(rLocked.id, 10).filter(({ kind }) => kind === 'note');
  expect(firstNotes.map(({ label }) => label)).toEqual([
    'Local workspace git clean failed because files are locked (.visual-evidence-after-vite.err.log, .visual-evidence-after-vite.log); retrying automatically',
  ]);
  expect(firstNotes[0]!.label).not.toContain('GitHub status check failed');

  clock.now += pollMs.waiting;
  await engine.runNext();
  expect(store.run(rLocked.id)?.state).toBe('working');

  // A successful tick clears the streak so 2 more failures don't immediately escalate.
  mode = 'succeed';
  clock.now += pollMs.waiting;
  await engine.runNext();
  expect(store.run(rLocked.id)?.state).toBe('working');

  // Now fail LOCAL_WORKSPACE_MAX_RETRIES consecutive times -> escalates to needs_attention (WORKSPACE_ERROR) and retains workspace.
  mode = 'locked';
  for (let i = 0; i < LOCAL_WORKSPACE_MAX_RETRIES; i += 1) {
    clock.now += pollMs.active;
    await engine.runNext();
  }
  expect(store.run(rLocked.id)).toMatchObject({
    state: 'needs_attention',
    resumeState: 'working',
    attentionCode: 'WORKSPACE_ERROR',
    attentionNote:
      'Local workspace git clean failed because files are locked (.visual-evidence-after-vite.err.log, .visual-evidence-after-vite.log). Close any process using the workspace, then recheck or retry.',
  });
  expect(store.workspace(rLocked.id)?.state).toBe('retained');
  expect(store.nextDue(clock.now + 1_000_000)).toBeUndefined();
  const errorEvents = store.activityEvents(rLocked.id, { minLevel: 'error' });
  expect(errorEvents.some((e) => e.sdkType === 'engine.workspace_error')).toBe(true);
  const warnEvents = store.activityEvents(rLocked.id, { minLevel: 'warn' });
  expect(warnEvents.some((e) => e.sdkType === 'engine.workspace_retry')).toBe(true);

  // 2. Remote git fetch error keeps retrying automatically with an accurate remote-git note (never escalates to WORKSPACE_ERROR).
  const rRemote = seedRun(db, store, { workMode: 'factory_managed', parentIssueNumber: 43 });
  store.transition(rRemote.id, ['planning'], 'working');
  store.schedule(rRemote.id, clock.now);
  mode = 'remote';
  for (let i = 0; i < LOCAL_WORKSPACE_MAX_RETRIES + 1; i += 1) {
    clock.now += pollMs.waiting;
    await engine.runNext();
  }
  expect(store.run(rRemote.id)).toMatchObject({ state: 'working', attentionCode: null });
  expect(store.activity(rRemote.id, 10).filter(({ kind }) => kind === 'note').map(({ label }) => label)).toEqual([
    'Git remote fetch failed; retrying automatically',
  ]);

  // 3. Local filesystem EBUSY and WORKSPACE_ESCAPE errors also escalate to WORKSPACE_ERROR after bounded retries.
  const rFs = seedRun(db, store, { workMode: 'factory_managed', parentIssueNumber: 44 });
  store.transition(rFs.id, ['planning'], 'working');
  mode = 'fs_ebusy';
  for (let i = 0; i < LOCAL_WORKSPACE_MAX_RETRIES; i += 1) {
    clock.now += pollMs.waiting;
    await engine.refreshRun(rFs.id).catch(() => {});
  }
  expect(store.run(rFs.id)).toMatchObject({
    state: 'needs_attention',
    attentionCode: 'WORKSPACE_ERROR',
    attentionNote: 'Local workspace filesystem operation failed (EBUSY). Close any process using the workspace, then recheck or retry.',
  });

  const rEsc = seedRun(db, store, { workMode: 'factory_managed', parentIssueNumber: 45 });
  store.transition(rEsc.id, ['planning'], 'working');
  mode = 'escape';
  for (let i = 0; i < LOCAL_WORKSPACE_MAX_RETRIES; i += 1) {
    clock.now += pollMs.waiting;
    await engine.refreshRun(rEsc.id).catch(() => {});
  }
  expect(store.run(rEsc.id)).toMatchObject({
    state: 'needs_attention',
    attentionCode: 'WORKSPACE_ERROR',
    attentionNote: 'Local workspace validation failed. Close any process using the workspace, then recheck or retry.',
  });
});

it('handles rejected revokeRunLeases during cancelRun for BYOC runs without unhandled rejection', async () => {
  const db = openMigratedTestDb();
  databases.push(db);
  const store = createRunStore(db);
  const effects = createRunEffects(db);
  const ports = createFakePorts();
  const runnerId = '11111111-1111-4111-8111-111111111111';
  const baseRun = seedRun(db, store, { workMode: 'factory_managed', parentIssueNumber: 42 });
  db.prepare(`
    INSERT INTO runners (
      id, user_id, public_key, name, platform, arch, version, protocol_version,
      state, is_default, metadata_revision, capacity, running_sessions, parked_sessions,
      engine_available, copilot_token_lent, created_at, updated_at
    ) VALUES (?, ?, ?, 'cancel-box', 'linux', 'x64', '0.2.0', 1, 'paired', 1, 1, 2, 0, 0, 1, 0, 1, 1)
  `).run(runnerId, baseRun.requesterId, 'c'.repeat(64));
  const run = seedRun(db, store, { workMode: 'byoc', runnerId, parentIssueNumber: 43 });
  const revokeRunLeases = vi.fn(async () => {
    throw new Error('gateway unavailable');
  });
  const engine = createRunEngine({
    store,
    effects,
    access: { open: async () => ports },
    byoc: {
      byoc: {
        enqueueLease: vi.fn(),
        getActiveLeaseForSession: vi.fn(),
        revokeRunLeases,
        listOpenQuestions: vi.fn(() => []),
      },
      instructionPin: () => ({ digest: 'd'.repeat(64), builtinTools: ['get_run_context'] }),
    },
  });

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    engine.cancelRun(run.id);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(revokeRunLeases).toHaveBeenCalledWith(run.id, 'RUN_CANCELLED');
    expect(unhandled).toEqual([]);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});
