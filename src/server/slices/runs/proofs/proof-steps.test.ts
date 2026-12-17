import { expect, it, vi } from 'vitest';
import { ApiFailure } from '../../../core/http/problems.js';
import type { CloudEvent } from '../../tasks/module.js';
import { classifyChecks } from '../checks.js';
import { createFakePorts, type FakePull, type FakeSession, type FakeState } from '../fake-ports.js';
import type { AgentTask, SessionUsage } from '../types.js';
import { proofs, type ProofContext, type ProofReceipt } from './proof-steps.js';

// The real checks reader, which a test can make disagree once.
vi.mock('../checks.js', async (importOriginal) => {
  const checks = await importOriginal<typeof import('../checks.js')>();
  return { ...checks, classifyChecks: vi.fn(checks.classifyChecks) };
});

const t0 = Date.parse('2026-11-28T10:00:00.000Z');
const minute = 60_000;
const fenced = (value: unknown) => `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;
const validPlan = `Add one note under proofs/ and nothing else.\n\n${fenced({ pieces: [{
  id: 'note', title: 'Add the note', scope: 'Add proofs/note.md with one sentence.', acceptanceChecks: ['The note exists'],
  dependsOn: [],
}] })}`;
const validVerdict = `The note needs its proof name.\n\n${fenced({ verdict: 'changes_requested', findings: [{
  severity: 'low', path: 'proofs/proof-2.md', summary: 'The note does not name its proof.', suggestion: 'Name the proof.',
}] })}`;
const credits: SessionUsage = { aiCredits: 1.5, premiumRequests: null };

// How the simulated GitHub and Copilot behave; each failing case changes one of these.
interface World {
  plannerReply: string; reviewerReply: string; sdkUsage: SessionUsage | null; taskUsage: SessionUsage | null;
  opens: 'draft' | 'ready' | 'branch' | 'nothing'; closesIssues: boolean;
  branchSessions: 'push' | 'unlisted' | 'open' | 'pushAndOpen'; reviewerPushes: boolean;
  followUps: 'push' | 'stall' | 'open'; reportedModels: 'assigned' | readonly string[]; holdsRuns: boolean;
  heldBy: 'conclusion' | 'status' | 'waiting'; deployment: boolean; followUpTask: boolean; checksWhileQueued: boolean;
  agentRun: boolean; ciConclusion: string; taskClockSkewMs: number;
  resumeEvents: number; continuesAfterEnd: false | 'started' | 'replied'; laterTurn: boolean; messyEvents: boolean;
  abortStops: boolean; onTick: (state: FakeState) => void;
}
const calm: World = {
  plannerReply: validPlan, reviewerReply: validVerdict, sdkUsage: credits, taskUsage: credits, opens: 'draft',
  closesIssues: true, branchSessions: 'push', reviewerPushes: false, followUps: 'push', reportedModels: 'assigned',
  holdsRuns: true, heldBy: 'conclusion', deployment: false, followUpTask: false, checksWhileQueued: true, agentRun: false,
  ciConclusion: 'success', taskClockSkewMs: 0, resumeEvents: 0, continuesAfterEnd: false, laterTurn: false, messyEvents: false,
  abortStops: true, onTick: () => {},
};

const passed = (proof: number, evidence: ProofReceipt['evidence']): ProofReceipt =>
  ({ proof, title: `Proof ${proof}`, passed: true, observedAt: '2026-11-28T09:00:00.000Z', evidence, problem: null });
const agentTask = (id: string, usage: SessionUsage | null): AgentTask =>
  ({ id, state: 'idle', createdAt: t0, updatedAt: t0, creatorId: '14', pullNumbers: [], url: null, usage, error: null });

// The fake ports, plus a simulated Copilot that acts whenever the proof sleeps: pending turns end, implementers open or push
// to pull requests, assigned issues get a GitHub-managed task, @copilot comments push, and approved workflow runs finish.
function setup(overrides: Partial<World> = {}) {
  const world = { ...calm, ...overrides };
  const fakes = createFakePorts();
  const { state } = fakes;
  const lines: string[] = [];
  const handled = new Set<string>();
  // Raw branch artifacts per task ID; pull artifacts come from each task's pull numbers.
  const branches = new Map<string, string[]>();
  let clock = t0;
  let ids = 0;
  let shas = 0;
  state.now = () => clock;

  const taskOf = (id: string) => state.tasks.find((task) => task.id === id) as AgentTask;
  const roleOf = ({ prompts }: FakeSession) => {
    const first = prompts[0]?.prompt ?? '';
    return first.includes('You are the planner') ? 'planner' : first.includes('You are the reviewer') ? 'reviewer' : 'implementer';
  };
  function hold(pull: FakePull) {
    if (!world.holdsRuns) return;
    const id = String(900 + state.workflowRuns.length);
    const status = { conclusion: 'completed', status: 'action_required', waiting: 'waiting' }[world.heldBy];
    state.workflowRuns.push({
      id, status, conclusion: world.heldBy === 'conclusion' ? 'action_required' : null,
      event: 'pull_request', headSha: pull.headSha, pullNumbers: [pull.number], url: `https://github.com/org/repo/actions/runs/${id}`,
    });
    if (world.deployment) {
      state.workflowRuns.push({
        id: String(900 + state.workflowRuns.length), status: 'waiting', conclusion: null, event: 'push', headSha: pull.headSha,
        pullNumbers: [pull.number], url: null,
      });
    }
    if (world.checksWhileQueued) state.checkRuns.set(pull.headSha, [{ name: 'ci', status: 'queued', conclusion: null, url: null }]);
    if (world.agentRun) {
      state.workflowRuns.push({
        id: String(900 + state.workflowRuns.length), status: 'in_progress', conclusion: null, event: 'dynamic',
        headSha: pull.headSha, pullNumbers: [], url: null,
      });
    }
  }
  function push(pull: FakePull) {
    pull.headSha = `sha-${++shas}`;
    hold(pull);
  }
  function openPull(issueNumber: number, task: AgentTask, headRef: string) {
    const number = Math.max(...[...state.issues, ...state.pulls].map((item) => item.number)) + 1;
    const pull: FakePull = {
      number, url: `https://github.com/org/repo/pull/${number}`, headSha: `sha-${++shas}`, headRef, headRepoId: '7',
      baseRef: 'main', state: 'open', merged: false, draft: world.opens !== 'ready', authorLogin: 'Copilot',
      files: [{ path: `proofs/issue-${issueNumber}.md`, previousPath: null }], complete: true,
      closingIssueNumbers: world.closesIssues ? [issueNumber] : [],
    };
    state.pulls.push(pull);
    task.pullNumbers.push(number);
    hold(pull);
  }
  function implement(session: FakeSession, task: AgentTask) {
    const own = state.pulls.find(({ number }) => task.pullNumbers.includes(number));
    const onBranch = state.pulls.find(({ headRef }) => headRef === session.branch);
    const issueNumber = Number(/Closes #(\d+)/.exec(session.prompts[0]?.prompt ?? '')?.[1]);
    if (own) {
      if (world.followUps === 'push') push(own);
      if (world.followUps === 'open') openPull(issueNumber, task, `${own.headRef}-again`);
    } else if (onBranch) {
      if (world.branchSessions !== 'open') push(onBranch);
      if (world.branchSessions === 'push') task.pullNumbers.push(onBranch.number);
      if (world.branchSessions === 'open' || world.branchSessions === 'pushAndOpen') {
        openPull(issueNumber, task, `${onBranch.headRef}-again`);
      }
    } else if (world.opens === 'branch') {
      branches.set(task.id, [`copilot/issue-${issueNumber}`]);
    } else if (world.opens !== 'nothing') {
      openPull(issueNumber, task, `copilot/issue-${issueNumber}`);
    }
  }
  function tick() {
    for (const session of state.sessions) {
      const task = taskOf(session.id);
      if (['queued', 'completed', 'cancelled'].includes(task.state)) continue;
      for (const [turnId, turn] of session.turns) {
        if (turn.status !== 'pending') continue;
        const role = roleOf(session);
        const text = role === 'planner' ? world.plannerReply : role === 'reviewer' ? world.reviewerReply : 'Done.';
        session.turns.set(turnId, { status: 'ended', text, activity: [], usage: world.sdkUsage });
        const reviewed = state.pulls.find(({ headRef }) => headRef === session.branch);
        if (role === 'implementer') implement(session, task);
        else if (role === 'reviewer' && world.reviewerPushes && reviewed) push(reviewed);
        Object.assign(task, { state: 'idle', updatedAt: clock, usage: world.taskUsage });
      }
    }
    for (const task of state.tasks) {
      if (task.id.startsWith('copilot-') && task.state === 'in_progress' && task.updatedAt < clock) {
        Object.assign(task, { state: 'idle', usage: world.taskUsage });
      }
    }
    for (const issue of state.issues) {
      if (issue.assignment === null || handled.has(`issue:${issue.number}`)) continue;
      handled.add(`issue:${issue.number}`);
      const task: AgentTask = {
        id: `copilot-${issue.number}`, state: 'in_progress', createdAt: clock - world.taskClockSkewMs, updatedAt: clock,
        creatorId: '14', pullNumbers: [], url: `https://github.com/org/repo/copilot/tasks/copilot-${issue.number}`, usage: null,
        error: 'ghu_leaked provider detail',
      };
      state.tasks.push(task);
      openPull(issue.number, task, `copilot/issue-${issue.number}`);
    }
    for (const comment of state.comments) {
      const pull = state.pulls.find(({ number }) => number === comment.issueNumber);
      if (!pull || !comment.body.startsWith('@copilot ') || handled.has(`comment:${comment.id}`)) continue;
      handled.add(`comment:${comment.id}`);
      push(pull);
      if (world.followUpTask) {
        state.tasks.push({
          id: `copilot-${pull.number}-follow-up`, state: 'in_progress', createdAt: clock, updatedAt: clock, creatorId: '14',
          pullNumbers: [pull.number], url: null, usage: null, error: null,
        });
      }
    }
    for (const run of state.workflowRuns) {
      if (run.event === 'dynamic' || (run.status !== 'queued' && run.status !== 'in_progress')) continue;
      Object.assign(run, run.status === 'in_progress' ? { status: 'completed', conclusion: world.ciConclusion } : { status: 'in_progress' });
      state.checkRuns.set(run.headSha, [{ name: 'ci', status: run.status, conclusion: run.conclusion, url: null }]);
    }
    world.onTick(state);
  }
  // Each turn takes two model iterations: one that reads with a tool, then a final reply that requests none. The first
  // iteration's end carries no timestamp.
  function events({ prompts, turns }: FakeSession): CloudEvent[] {
    let seconds = 0;
    const at = () => new Date(t0 + ++seconds * 1_000).toISOString();
    const log: CloudEvent[] = Array.from({ length: world.resumeEvents }, () => ({ type: 'session.resume', timestamp: at() }));
    prompts.forEach(({ turnId }, index) => {
      const interactionId = `interaction-${index}`;
      const turn = turns.get(turnId);
      log.push({ type: 'user.message', timestamp: at(), data: { clientTurnId: turnId, interactionId } });
      if (turn?.status !== 'ended') return;
      log.push(
        { type: 'assistant.turn_start', timestamp: at(), data: { ...(!world.messyEvents && { interactionId }), turnId: '0' } },
        { type: 'assistant.message', timestamp: world.messyEvents ? new Date(t0).toISOString() : at(), data: {
          interactionId, turnId: '0', content: 'Reading the repository.', toolRequests: [{ name: 'view' }],
        } },
        { type: 'assistant.turn_end', data: { turnId: '0' } },
        { type: 'assistant.turn_start', timestamp: at(), data: { interactionId, turnId: '1' } },
        { type: 'assistant.message', timestamp: at(), data: { interactionId, turnId: '1', content: turn.text, toolRequests: [] } },
        { type: 'assistant.turn_end', timestamp: at(), data: { turnId: '1' } },
        { type: 'assistant.message', agentId: 'explorer', timestamp: at(), data: { interactionId, content: 'Sub-agent notes.' } },
      );
      if (world.continuesAfterEnd) log.push({ type: 'assistant.turn_start', timestamp: at(), data: { interactionId, turnId: '2' } });
      if (world.continuesAfterEnd === 'replied') {
        log.push({ type: 'assistant.message', timestamp: at(), data: { interactionId, turnId: '2', content: 'Revised reply.' } });
      }
      if (world.laterTurn) {
        log.push(
          { type: 'user.message', timestamp: at(), data: { clientTurnId: `${turnId}-later`, interactionId: 'later' } },
          { type: 'assistant.turn_start', timestamp: at(), data: { interactionId: 'later', turnId: '0' } },
          { type: 'assistant.message', timestamp: at(), data: { interactionId: 'later', turnId: '0', content: 'Later reply.' } },
        );
      }
    });
    return log;
  }

  const ctx: ProofContext = {
    ports: fakes, repo: { owner: 'org', name: 'repo', id: '7', defaultBranch: 'main' }, viewer: { login: 'alice', id: '14' },
    model: 'gpt-5', reviewerModel: 'claude-sonnet-4', newId: () => `id-${++ids}`, now: () => clock,
    async sleep(ms) {
      clock += ms;
      tick();
    },
    deadlineMs: 30 * minute, log: (line) => { lines.push(line); },
    async abortSession(sessionId) {
      if (world.abortStops) taskOf(sessionId).state = 'cancelled';
    },
    sessionEvents: async (sessionId) => events(state.sessions.find(({ id }) => id === sessionId) as FakeSession),
    // A GitHub-managed task's sessions report the model of the assignment that started it, unless the world says otherwise.
    async taskModels(taskId) {
      if (world.reportedModels !== 'assigned') return [...world.reportedModels];
      const model = state.issues.find(({ number }) => `copilot-${number}` === taskId)?.assignment?.model;
      return model === undefined ? [] : [model];
    },
    // The API identifies a pull artifact by the pull request's database ID, not its number.
    taskArtifacts: async (taskId) => [
      ...taskOf(taskId).pullNumbers.map((number) => ({ type: 'pull', pullId: String(5_000 + number), headRef: null })),
      ...(branches.get(taskId) ?? []).map((headRef) => ({ type: 'branch', pullId: null, headRef })),
    ],
  };
  const run = (id: number, prior: ProofReceipt[] = []) =>
    (proofs.find((entry) => entry.id === id) as (typeof proofs)[number]).run(ctx, prior);
  // Routes session starts through a hook, so a case can change each new session's task as it starts.
  const onStart = (change: (task: AgentTask, index: number) => void) => {
    let started = 0;
    ctx.ports = { ...fakes, sessions: { ...fakes.sessions, async start(input, signal) {
      const result = await fakes.sessions.start(input, signal);
      change(taskOf(input.sessionId), started++);
      return result;
    } } };
  };
  return { ctx, fakes, state, lines, branches, run, onStart };
}
type Harness = ReturnType<typeof setup>;
const proofTwo = (harness: Harness) => harness.run(2, [passed(1, { issueNumber: 42 })]);

it('passes Proof 1 when the planner ends with a valid plan and its task has no pull request or branch', async () => {
  const { run, state } = setup();
  const receipt = await run(1);
  expect(receipt).toEqual({
    proof: 1, title: 'Planner session returns a valid plan', passed: true, observedAt: '2026-11-28T10:00:30.000Z',
    problem: null, evidence: {
      issueNumber: 43, issueUrl: 'https://github.com/org/repo/issues/43', sessionId: 'id-2',
      sessionUrl: 'https://github.com/copilot/tasks/id-2', model: 'gpt-5', taskState: 'idle', taskFound: true, pendingReads: 1,
      sdkCredits: 1.5, sdkPremiumRequests: null, resumeEvents: 0, assistantMessages: 2, modelTurns: 2,
      missingInteractionIds: 0, eventsOrdered: true, endConfirmed: true, planValid: true, pieces: 1, pullArtifacts: 0,
      branchArtifacts: 0, transientErrors: 0,
    },
  });
  expect(state.sessions).toEqual([expect.objectContaining({ id: 'id-2', branch: 'main', model: 'gpt-5', reasoningEffort: null })]);
  expect(state.sessions[0]?.prompts[0]?.prompt).toContain('plan the work for issue #43');
});

it.each<[string, Partial<World>, (harness: Harness) => void, string]>([
  ['the reply has no plan', { plannerReply: 'No plan today.' }, () => {}, "The planner's reply had no valid plan (NO_PLAN_BLOCK)"],
  ['its task lists a pull request', { onTick: (state) => { state.tasks[0]!.pullNumbers = [99]; } }, () => {},
    "The planner's task lists a pull request or branch artifact"],
  ['its task lists a branch', {}, (harness) => { harness.branches.set('id-2', ['copilot/plan']); },
    "The planner's task lists a pull request or branch artifact"],
  ['polling added resume events', { resumeEvents: 2 }, () => {}, 'Polling added 2 session.resume events'],
  ['the turn started another iteration after it was read as ended', { continuesAfterEnd: 'started' }, () => {},
    "The planner's turn went on after it was read as ended"],
  ['the turn replied again after it was read as ended', { continuesAfterEnd: 'replied' }, () => {},
    "The planner's turn went on after it was read as ended"],
  ['its task failed', { onTick: (state) => { state.tasks[0]!.state = 'failed'; } }, () => {}, "The planner's task reported failed"],
  ['its task waits for the user', { onTick: (state) => { state.tasks[0]!.state = 'waiting_for_user'; } }, () => {},
    "The planner's task reported waiting_for_user"],
  ['no task has the session ID', {}, (harness) => {
    harness.ctx.ports = { ...harness.fakes, tasks: { ...harness.fakes.tasks, task: async () => null } };
  }, "The tasks API has no task under the session's ID"],
  ['GitHub refuses the issue', {}, (harness) => { harness.fakes.fault('github.createIssue', 'refuse'); },
    'Creating the throwaway issue failed (ACCESS_DENIED)'],
  ['a read is refused while waiting', {}, (harness) => { harness.fakes.fault('tasks.task', 'refuse'); },
    "Waiting for the planner's turn to end failed (ACCESS_DENIED)"],
  ['the session fails to start with an SDK error', {}, (harness) => {
    harness.ctx.ports = { ...harness.fakes, sessions: { ...harness.fakes.sessions, start: async () => {
      throw new Error('private SDK detail');
    } } };
  }, 'Starting the planner session failed (unexpected error)'],
])('fails Proof 1 when %s', async (_case, world, prepare, problem) => {
  const harness = setup(world);
  prepare(harness);
  const receipt = await harness.run(1);
  expect(receipt).toMatchObject({ proof: 1, passed: false, problem });
  expect(JSON.stringify(receipt)).not.toContain('private');
});

it('keeps polling through lost reads and rate limits, waiting at least as long as GitHub asks', async () => {
  const harness = setup();
  let limited = false;
  harness.ctx.ports = { ...harness.fakes, sessions: { ...harness.fakes.sessions, async readTurn(input, signal) {
    if (!limited) {
      limited = true;
      throw new ApiFailure('RATE_LIMITED', 60);
    }
    return harness.fakes.sessions.readTurn(input, signal);
  } } };
  harness.fakes.fault('tasks.task', 'lose');
  expect(await harness.run(1)).toMatchObject({
    passed: true, observedAt: '2026-11-28T10:01:30.000Z', evidence: { transientErrors: 2, pendingReads: 0 },
  });
});

it('records split, unordered and unattributed turn events without failing on them', async () => {
  const { run } = setup({ messyEvents: true });
  expect(await run(1)).toMatchObject({
    passed: true, evidence: { assistantMessages: 2, modelTurns: 2, missingInteractionIds: 1, eventsOrdered: false },
  });
});

it('confirms the end of a turn that a later turn follows', async () => {
  const { run } = setup({ laterTurn: true });
  expect(await run(1)).toMatchObject({ passed: true, evidence: { assistantMessages: 2, modelTurns: 2, endConfirmed: true } });
});

it('records an unmeasured SDK usage sample as null, never zero', async () => {
  const { run } = setup({ sdkUsage: null });
  expect(await run(1)).toMatchObject({ passed: true, evidence: { sdkCredits: null, sdkPremiumRequests: null } });
});

it('passes Proof 2 when the implementer opens a draft pull request that closes its sub-issue', async () => {
  const harness = setup();
  const receipt = await proofTwo(harness);
  expect(receipt).toMatchObject({ proof: 2, passed: true, problem: null, evidence: {
    parentNumber: 42, subIssueNumber: 43, subIssueUrl: 'https://github.com/org/repo/issues/43', sessionId: 'id-2',
    model: 'gpt-5', taskFound: true, endConfirmed: true, branchArtifacts: 0, pullArtifacts: 1, prNumber: 44,
    prUrl: 'https://github.com/org/repo/pull/44', headSha: 'sha-1', headRef: 'copilot/issue-43', draft: true,
    closesSubIssue: true,
  } });
  expect(harness.state.issues.find(({ number }) => number === 42)?.subIssueIds).toEqual(['100043']);
  expect(harness.state.sessions[0]).toMatchObject({ branch: 'main', model: 'gpt-5' });
  expect(harness.state.sessions[0]?.prompts[0]?.prompt).toContain('"Closes #43"');
});

it.each<[string, Partial<World>, string, ProofReceipt['evidence']]>([
  ['its pull request does not close the sub-issue', { closesIssues: false },
    "The pull request didn't link to the sub-issue (not_closing)", { prNumber: 44, closesSubIssue: false }],
  ['its pull request is not a draft', { opens: 'ready' }, "The implementer's pull request is not a draft",
    { prNumber: 44, closesSubIssue: true, draft: false }],
  ['the session pushes only a branch', { opens: 'branch' }, 'The implementer pushed a branch but opened no PR',
    { branchArtifacts: 1 }],
  ['the session pushes nothing', { opens: 'nothing' }, "The implementer's task never listed a pull request",
    { branchArtifacts: 0 }],
])('fails Proof 2 when %s', async (_case, world, problem, evidence) => {
  expect(await proofTwo(setup(world))).toMatchObject({ proof: 2, passed: false, problem, evidence });
});

it('passes Proof 3 when a reviewer on the pull request branch returns a verdict and pushes nothing', async () => {
  const harness = setup();
  const receipt = await harness.run(3, [await proofTwo(harness)]);
  expect(receipt).toMatchObject({ proof: 3, passed: true, evidence: {
    prNumber: 44, headSha: 'sha-1', sessionId: 'id-5', reviewerModel: 'claude-sonnet-4', endConfirmed: true,
    verdictValid: true, verdict: 'changes_requested', findings: 1, headAfter: 'sha-1', pullArtifacts: 0, branchArtifacts: 0,
  } });
  expect(harness.state.sessions[1]).toMatchObject({ branch: 'copilot/issue-43', model: 'claude-sonnet-4' });
  expect(harness.state.sessions[1]?.prompts[0]?.prompt).toContain('Review pull request #44 at head commit sha-1');
});

it.each<[string, Partial<World>, (harness: Harness) => void, string]>([
  ['the reviewer pushes', { reviewerPushes: true }, () => {}, "The reviewer's session changed the pull request's head"],
  ['the reply has no verdict', { reviewerReply: 'Looks fine.' }, () => {},
    "The reviewer's reply had no valid verdict (NO_VERDICT_BLOCK)"],
  ["the reviewer's task lists a branch", {}, (harness) => { harness.branches.set('id-5', ['copilot/review-notes']); },
    "The reviewer's task lists a pull request or branch artifact"],
])('fails Proof 3 when %s', async (_case, world, prepare, problem) => {
  const harness = setup(world);
  const second = await proofTwo(harness);
  prepare(harness);
  expect(await harness.run(3, [second])).toMatchObject({ proof: 3, passed: false, problem });
});

it('passes Proof 4 when resuming the implementer with findings moves the head of the same pull request', async () => {
  const harness = setup();
  const receipt = await harness.run(4, [await proofTwo(harness)]);
  expect(receipt).toMatchObject({ proof: 4, passed: true, evidence: {
    sessionId: 'id-2', prNumber: 44, headBefore: 'sha-1', pendingReads: 1, endConfirmed: true, headAfter: 'sha-2',
    pullArtifacts: 1,
  } });
  expect(harness.state.sessions).toHaveLength(1);
  expect(harness.state.sessions[0]?.prompts[1]?.prompt).toMatch(/^Please revise this pull request\./);
});

it.each<[string, World['followUps'], string]>([
  ['pushes nothing', 'stall', 'Timed out waiting for a new commit on pull request #44'],
  ['opens another pull request', 'open', "The implementer's task lists another pull request"],
])('fails Proof 4 when the resumed implementer %s', async (_case, followUps, problem) => {
  const harness = setup({ followUps });
  expect(await harness.run(4, [await proofTwo(harness)])).toMatchObject({
    proof: 4, passed: false, problem, evidence: { headBefore: 'sha-1' },
  });
});

it('passes Proof 5 when GitHub-managed work is assigned, linked on evidence and steered with @copilot', async () => {
  const { run, state } = setup();
  const receipt = await run(5);
  expect(receipt).toMatchObject({ proof: 5, passed: true, evidence: {
    parentNumber: 43, subIssueNumber: 44, dependentNumber: 45, subIssuesLinked: true, dependencyAdded: true,
    requestedModel: 'gpt-5', copilotAssigned: true, taskId: 'copilot-44',
    taskUrl: 'https://github.com/org/repo/copilot/tasks/copilot-44', prNumber: 46, prUrl: 'https://github.com/org/repo/pull/46',
    taskState: 'idle', observedModels: 'gpt-5', modelObservable: true, headBefore: 'sha-1', commentId: '9001', headAfter: 'sha-2',
    sameTask: true,
  } });
  const [, , sub, dependent] = state.issues;
  expect(sub?.assignment).toMatchObject({ baseBranch: 'main', model: 'gpt-5' });
  expect(sub?.assignment?.instructions).toContain('issue #44');
  expect(sub?.assignment?.instructions).not.toContain('Open a draft pull request');
  expect(dependent?.blockedByIds).toEqual(['100044']);
  expect(state.comments).toEqual([expect.objectContaining({ issueNumber: 46, body: expect.stringMatching(/^@copilot /) })]);
});

it.each<[string, Partial<World>, (harness: Harness) => void, string]>([
  ["Copilot's pull request does not close the sub-issue", { closesIssues: false }, () => {},
    "Timed out waiting for Copilot's task and a pull request that closes #44"],
  ['GitHub refuses the assignment', {}, (harness) => { harness.fakes.fault('github.assignCopilot', 'refuse'); },
    'Assigning Copilot to #44 failed (ACCESS_DENIED)'],
  ['Copilot never shows among the assignees', {}, (harness) => {
    harness.ctx.ports = { ...harness.fakes, github: { ...harness.fakes.github, async issue(issueNumber) {
      const issue = await harness.fakes.github.issue(issueNumber);
      return issue && { ...issue, assigneeLogins: [] };
    } } };
  }, "Timed out waiting for Copilot among #44's assignees"],
  ["Copilot's task fails", { onTick: (state) => {
    for (const task of state.tasks) if (task.id === 'copilot-44') task.state = 'failed';
  } }, () => {}, "Copilot's task reported failed"],
  ['the parent does not list the sub-issues', {}, (harness) => {
    harness.ctx.ports = { ...harness.fakes, github: { ...harness.fakes.github, subIssueIds: async () => ['100044'] } };
  }, "#43 doesn't list both sub-issues"],
  ['the dependency is not recorded', {}, (harness) => {
    harness.ctx.ports = { ...harness.fakes, github: { ...harness.fakes.github, blockedByIds: async () => [] } };
  }, "#45 isn't blocked by #44"],
])('fails Proof 5 when %s', async (_case, world, prepare, problem) => {
  const harness = setup(world);
  prepare(harness);
  expect(await harness.run(5)).toMatchObject({ proof: 5, passed: false, problem });
});

it("finds Copilot's task when GitHub's clock runs up to 5 minutes behind the assignment", async () => {
  const { run } = setup({ taskClockSkewMs: 4 * minute });
  expect(await run(5)).toMatchObject({ proof: 5, passed: true, evidence: { taskId: 'copilot-44', prNumber: 46 } });
});

it('records, without failing, that GitHub took the @copilot follow-up up in a new task', async () => {
  expect(await setup({ followUpTask: true }).run(5)).toMatchObject({
    proof: 5, passed: true, evidence: { taskId: 'copilot-44', headAfter: 'sha-2', sameTask: false },
  });
});

it.each<[string, readonly string[], Partial<ProofReceipt>]>([
  ['reports the requested model among others', ['gpt-5-mini', 'gpt-5'], {
    passed: true, problem: null, evidence: { requestedModel: 'gpt-5', observedModels: 'gpt-5-mini,gpt-5', modelObservable: true },
  }],
  ['reports another model', ['claude-opus-4'], {
    passed: false, problem: "Copilot's task ran claude-opus-4, not the requested gpt-5",
    evidence: { requestedModel: 'gpt-5', observedModels: 'claude-opus-4', modelObservable: true, headAfter: 'sha-2' },
  }],
  ['reports no models', [], {
    passed: true, problem: null, evidence: { requestedModel: 'gpt-5', observedModels: null, modelObservable: false },
  }],
])('checks the model of GitHub-managed work when its task %s', async (_case, reportedModels, receipt) => {
  expect(await setup({ reportedModels }).run(5)).toMatchObject({ proof: 5, ...receipt });
});

const sessionReceipts = [
  passed(1, { sessionId: 'planner-1', sdkCredits: 1.5 }), passed(2, { sessionId: 'implementer-1', sdkCredits: 0.5 }),
  passed(3, { sessionId: 'reviewer-1', sdkCredits: null }), passed(4, { sessionId: 'implementer-1', sdkCredits: 2 }),
  passed(5, { taskId: 'copilot-1' }),
];
const usages = (planner: SessionUsage | null) => [
  agentTask('planner-1', planner), agentTask('implementer-1', { aiCredits: 2.5, premiumRequests: null }),
  agentTask('reviewer-1', { aiCredits: null, premiumRequests: 1 }), agentTask('copilot-1', { aiCredits: 3, premiumRequests: null }),
];

it('passes Proof 6 when the tasks API reports usage for every earlier session in the SDK units', async () => {
  const { run, state } = setup();
  state.tasks.push(...usages(credits));
  expect(await run(6, sessionReceipts)).toMatchObject({ proof: 6, passed: true, evidence: {
    'planner.sessionId': 'planner-1', 'planner.aiCredits': 1.5, 'planner.sdkCredits': 1.5, 'implementer.aiCredits': 2.5,
    'implementer.sdkCredits': 2, 'reviewer.premiumRequests': 1, 'reviewer.sdkCredits': null, 'github.sessionId': 'copilot-1',
    'github.aiCredits': 3, unitsCompared: 2,
  } });
});

it.each<[string, SessionUsage | null, string, ProofReceipt['evidence']]>([
  ['a session never reports usage', null, 'Timed out waiting for usage from the tasks API for every session',
    { 'planner.aiCredits': null }],
  ['the credits are in another unit', { aiCredits: 1.5e-9, premiumRequests: null },
    'The tasks API and SDK credits differ more than 100-fold for: planner', { unitsCompared: 2 }],
])('fails Proof 6 when %s', async (_case, planner, problem, evidence) => {
  const { run, state } = setup();
  state.tasks.push(...usages(planner));
  expect(await run(6, sessionReceipts)).toMatchObject({ proof: 6, passed: false, problem, evidence });
});

it('fails Proof 6 when no session reported usage from both sources', async () => {
  const { run, state } = setup();
  state.tasks.push(...usages(credits));
  const unsampled = sessionReceipts.map((receipt) => receipt.proof === 5 ? receipt
    : { ...receipt, evidence: { ...receipt.evidence, sdkCredits: null } });
  expect(await run(6, unsampled)).toMatchObject({
    proof: 6, passed: false, problem: "No session reported usage from both sources, so the credit units weren't compared",
    evidence: { 'planner.aiCredits': 1.5, 'github.aiCredits': 3, unitsCompared: 0 },
  });
});

it.each<[string, ProofReceipt[], string]>([
  ['only factory-managed sessions ran, as with --proofs 1,6', [passed(1, { sessionId: 'planner-1', sdkCredits: 1.5 })],
    "Proof 6 needs Proof 5's GitHub-managed task too; run Proof 5"],
  ['only GitHub-managed work ran', [passed(5, { taskId: 'copilot-1' })],
    'Proof 6 needs a factory-managed session from Proof 1, 2 or 3 too; run one of them'],
])('fails Proof 6 at once when %s', async (_case, prior, problem) => {
  const { run, fakes } = setup();
  expect(await run(6, prior)).toMatchObject({ proof: 6, passed: false, problem });
  expect(fakes.calls).toEqual([]);
});

it('passes Proof 7 when three implementer sessions are in progress at once', async () => {
  const { run, state } = setup();
  expect(await run(7)).toMatchObject({ proof: 7, passed: true, observedAt: '2026-11-28T10:00:00.000Z', evidence: {
    parentNumber: 43, session1: 'id-2', session2: 'id-4', session3: 'id-6', states: 'in_progress,in_progress,in_progress',
    maxInProgress: 3, allInProgressAfterMs: 0,
  } });
  expect(state.sessions.map(({ prompts }) => /issue #(\d+)/.exec(prompts[0]?.prompt ?? '')?.[1])).toEqual(['44', '45', '46']);
});

it.each<[string, (harness: Harness) => void, ProofReceipt['evidence']]>([
  ['the sessions run one at a time', (harness) => {
    harness.onStart((task, index) => {
      if (index > 0) task.state = 'queued';
    });
  }, { maxInProgress: 1, states: 'idle,queued,queued' }],
  ['the tasks API has no task under the session IDs', (harness) => {
    harness.ctx.ports = { ...harness.fakes, tasks: { ...harness.fakes.tasks, task: async () => null } };
  }, { maxInProgress: 0, states: 'missing,missing,missing' }],
])('fails Proof 7 after 10 minutes when %s', async (_case, prepare, evidence) => {
  const harness = setup();
  prepare(harness);
  expect(await harness.run(7)).toMatchObject({
    proof: 7, passed: false, observedAt: '2026-11-28T10:10:00.000Z',
    problem: 'Fewer than 3 sessions were in progress at once within 10 minutes', evidence,
  });
});

it('passes Proof 8 when aborting a running session ends its task', async () => {
  const harness = setup({ onTick: (state) => {
    for (const task of state.tasks) if (task.state === 'queued') task.state = 'in_progress';
  } });
  harness.onStart((task) => {
    task.state = 'queued';
  });
  expect(await harness.run(8)).toMatchObject({ proof: 8, passed: true, observedAt: '2026-11-28T10:00:15.000Z', evidence: {
    parentNumber: 43, subIssueNumber: 44, sessionId: 'id-2', stateAfterAbort: 'cancelled', stoppedAfterMs: 0,
  } });
});

it.each<[string, Partial<World>, (harness: Harness) => void, string, string]>([
  ['the abort changes nothing', { abortStops: false }, () => {},
    'The session was not in a terminal state 5 minutes after the abort', '2026-11-28T10:05:00.000Z'],
  ['the session ends before it is aborted', {}, (harness) => {
    harness.onStart((task) => {
      task.state = 'completed';
    });
  }, 'The session ended before it could be stopped', '2026-11-28T10:00:00.000Z'],
])('fails Proof 8 when %s', async (_case, world, prepare, problem, observedAt) => {
  const harness = setup(world);
  prepare(harness);
  expect(await harness.run(8)).toMatchObject({ proof: 8, passed: false, problem, observedAt });
});

it.each<[string, World['branchSessions'], number]>([
  ['lists that pull request', 'push', 1],
  ['lists no pull request', 'unlisted', 0],
])('passes Proof 9 when a new session on the pull request branch commits to it and its task %s', async (_case, branchSessions,
  pullArtifacts) => {
  const harness = setup({ branchSessions });
  const receipt = await harness.run(9, [await proofTwo(harness)]);
  expect(receipt).toMatchObject({ proof: 9, passed: true, evidence: {
    prNumber: 44, headBefore: 'sha-1', headRef: 'copilot/issue-43', sessionId: 'id-5', endConfirmed: true, headAfter: 'sha-2',
    pullArtifacts,
  } });
  expect(harness.state.sessions[1]).toMatchObject({ branch: 'copilot/issue-43', model: 'gpt-5' });
  expect(harness.state.sessions[1]?.prompts[0]?.prompt).toContain('Pull request #44 already exists');
});

it.each<[string, World['branchSessions'], string]>([
  ['commits to it but opens another pull request', 'pushAndOpen', "The new session's task lists pull requests other than #44"],
  ['opens another pull request instead of committing to it', 'open', 'Timed out waiting for a new commit on pull request #44'],
])('fails Proof 9 when the new session %s', async (_case, branchSessions, problem) => {
  const harness = setup({ branchSessions });
  expect(await harness.run(9, [await proofTwo(harness)])).toMatchObject({ proof: 9, passed: false, problem });
});

it.each<[string, Partial<World>, ProofReceipt['evidence']]>([
  ['its conclusion', {}, {
    status: 'completed', conclusion: 'action_required', heldBy: 'conclusion', checksStates: 'awaiting_approval,pending,passed',
    checksAfterRuns: 'passed',
  }],
  ['its status', { heldBy: 'status' }, {
    status: 'action_required', conclusion: null, heldBy: 'status', checksStates: 'awaiting_approval,pending,passed',
    checksAfterRuns: 'passed',
  }],
  ['its conclusion, then fails CI', { ciConclusion: 'failure' }, {
    heldBy: 'conclusion', checksStates: 'awaiting_approval,pending,failed', checksAfterRuns: 'failed',
  }],
  ["its conclusion, beside Copilot's own agent run", { agentRun: true }, {
    heldBy: 'conclusion', checksStates: 'awaiting_approval,pending,passed', checksAfterRuns: 'passed',
  }],
])('passes Proof 10 when a run held by %s is approved once and the checks follow it', async (_case, world, evidence) => {
  const harness = setup(world);
  const receipt = await harness.run(10, [await proofTwo(harness)]);
  expect(receipt).toMatchObject({ proof: 10, passed: true, evidence: {
    prNumber: 44, headSha: 'sha-1', heldRuns: 1, workflowRunId: '900', runUrl: 'https://github.com/org/repo/actions/runs/900',
    event: 'pull_request', checksBeforeApproval: 'awaiting_approval', touchesWorkflows: false, approvedRuns: 1,
    heldAfterApproval: false, ...evidence,
  } });
  expect(harness.fakes.calls.filter((call) => call === 'github.approveWorkflowRun')).toHaveLength(1);
  expect(harness.state.workflowRuns[0]?.status).toBe('completed');
});

it('reads a queued run with no check runs yet as pending, not none', async () => {
  const harness = setup({ checksWhileQueued: false });
  expect(await harness.run(10, [await proofTwo(harness)])).toMatchObject({ proof: 10, passed: true, evidence: {
    checksBeforeApproval: 'awaiting_approval', checksStates: 'awaiting_approval,pending,passed', checksAfterRuns: 'passed',
  } });
});

it('reads the checks as awaiting approval while a deployment still waits on the head', async () => {
  const harness = setup({ deployment: true });
  expect(await harness.run(10, [await proofTwo(harness)])).toMatchObject({ proof: 10, passed: true, evidence: {
    heldRuns: 1, gatedRuns: 1, heldBy: 'conclusion', approvedRuns: 1, checksStates: 'awaiting_approval',
    checksAfterRuns: 'awaiting_approval',
  } });
  expect(harness.state.workflowRuns.map(({ id, status }) => [id, status])).toEqual([['900', 'completed'], ['901', 'waiting']]);
});

it('records a run held only as a waiting deployment, and approves nothing', async () => {
  const harness = setup({ heldBy: 'waiting' });
  expect(await harness.run(10, [await proofTwo(harness)])).toMatchObject({
    proof: 10, passed: false, evidence: { heldRuns: 0, gatedRuns: 1, heldBy: 'waiting', status: 'waiting', conclusion: null },
    problem: "Pull request #44's runs only wait as deployments, which Software Factory never approves",
  });
  expect(harness.fakes.calls).not.toContain('github.approveWorkflowRun');
});

it('fails Proof 10, and approves nothing, when the checks miss the held run', async () => {
  const harness = setup();
  const second = await proofTwo(harness);
  vi.mocked(classifyChecks).mockReturnValueOnce({ state: 'pending', passed: 0, total: 1, failing: [] });
  expect(await harness.run(10, [second])).toMatchObject({
    proof: 10, passed: false, evidence: { checksBeforeApproval: 'pending' },
    problem: 'The checks read pending while the runs were held',
  });
  expect(harness.fakes.calls).not.toContain('github.approveWorkflowRun');
});

it("approves the held run on Proof 5's GitHub-managed pull request when both earlier proofs ran", async () => {
  const harness = setup();
  const second = await proofTwo(harness);
  const fifth = await harness.run(5, [second]);
  expect([second.evidence['prNumber'], fifth.evidence['prNumber']]).toEqual([44, 48]);
  expect(await harness.run(10, [second, fifth])).toMatchObject({ proof: 10, passed: true, evidence: { prNumber: 48 } });
});

it.each<[string, Partial<World>, (harness: Harness) => void, string]>([
  ['no run is held', { holdsRuns: false }, () => {}, 'Timed out waiting for a held workflow run on pull request #44'],
  ['the approval does not take', {}, (harness) => {
    harness.ctx.ports = { ...harness.fakes, github: { ...harness.fakes.github, approveWorkflowRun: async () => {} } };
  }, 'Timed out waiting for the approved runs to leave the held state'],
  ["the checks disagree with the runs' outcome", { onTick: (state) => {
    for (const { headSha } of state.workflowRuns) state.statuses.set(headSha, [{ context: 'external', state: 'failure', url: null }]);
  } }, () => {}, 'The checks read failed after the runs concluded passed'],
])('fails Proof 10 when %s', async (_case, world, prepare, problem) => {
  const harness = setup(world);
  const second = await proofTwo(harness);
  prepare(harness);
  expect(await harness.run(10, [second])).toMatchObject({ proof: 10, passed: false, problem });
});

it('does not approve a held run on a pull request that changes workflows', async () => {
  const harness = setup();
  const second = await proofTwo(harness);
  harness.state.pulls[0]!.files = [{ path: 'docs/ci.md', previousPath: '.github/workflows/ci.yml' }];
  expect(await harness.run(10, [second])).toMatchObject({
    proof: 10, passed: false, evidence: { touchesWorkflows: true },
    problem: "The pull request changes workflow files or its file list is incomplete, so the proof doesn't approve its runs",
  });
  expect(harness.fakes.calls).not.toContain('github.approveWorkflowRun');
});

it.each<[number, string]>([
  [3, "Proof 3 reviews Proof 2's pull request; run Proof 2 first"],
  [4, "Proof 4 resumes Proof 2's implementer; run Proof 2 first"],
  [6, 'Proof 6 reads the usage of the sessions from Proofs 1 to 5; run them first'],
  [9, "Proof 9 continues Proof 2's pull request; run Proof 2 first"],
  [10, 'Proof 10 needs the Copilot pull request of Proof 5 or Proof 2; run one of them first'],
])('fails Proof %i at once without the proofs it builds on', async (id, problem) => {
  const { run, fakes } = setup();
  expect(await run(id)).toMatchObject({ proof: id, passed: false, problem, evidence: { transientErrors: 0 } });
  expect(fakes.calls).toEqual([]);
});

it.each<[number, 'missing' | 'closed']>([[3, 'missing'], [4, 'closed'], [9, 'missing'], [10, 'closed']])(
  'fails Proof %i when the pull request it builds on is %s', async (id, condition) => {
    const { run, state } = setup();
    if (condition === 'closed') {
      state.pulls.push({
        number: 77, url: 'https://github.com/org/repo/pull/77', headSha: 'sha-old', headRef: 'copilot/old', headRepoId: '7',
        baseRef: 'main', state: 'closed', merged: false, draft: false, authorLogin: 'Copilot', files: [], complete: true,
        closingIssueNumbers: [],
      });
    }
    const earlier = passed(2, { prNumber: 77, sessionId: 'session-77', subIssueNumber: 43, parentNumber: 42 });
    expect(await run(id, [earlier])).toMatchObject({ proof: id, passed: false, problem: 'Pull request #77 is gone or closed' });
    expect(state.sessions).toEqual([]);
  });

it('receipts never contain prompt text or tokens', async () => {
  const { ctx, state, lines } = setup();
  const receipts: ProofReceipt[] = [];
  for (const proof of proofs) receipts.push(await proof.run(ctx, [...receipts]));
  expect(receipts.map(({ proof, passed: ok, problem }) => ({ proof, ok, problem })))
    .toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((proof) => ({ proof, ok: true, problem: null })));
  const output = `${JSON.stringify(receipts)}\n${lines.join('\n')}`;
  const protectedText = [
    ...state.sessions.flatMap(({ prompts }) => prompts.map(({ prompt }) => prompt)),
    ...state.issues.flatMap(({ body, assignment }) => [body, assignment?.instructions ?? '']),
    ...state.comments.map(({ body }) => body), validPlan, validVerdict,
  ];
  const fragments = protectedText.flatMap((text) => text.split('\n')).map((line) => line.trim())
    .filter((line) => line.length >= 16);
  expect(fragments.length).toBeGreaterThan(100);
  for (const fragment of fragments) expect(output).not.toContain(fragment);
  expect(output).not.toContain('ghu_');
  expect(lines).toContain("Proof 1: waiting for the planner's turn to end");
});
