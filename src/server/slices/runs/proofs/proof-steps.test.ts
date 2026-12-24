import { expect, it, vi } from 'vitest';
import { ApiFailure } from '../../../core/http/problems.js';
import { classifyChecks } from '../checks.js';
import { createFakePorts, type FakePull, type FakeState } from '../fake-ports.test-helper.js';
import type { AgentTask } from '../types.js';
import { proofs, type ProofContext, type ProofReceipt } from './proof-steps.js';

// The real checks reader, which a test can make disagree once.
vi.mock('../checks.js', async (importOriginal) => {
  const checks = await importOriginal<typeof import('../checks.js')>();
  return { ...checks, classifyChecks: vi.fn(checks.classifyChecks) };
});

const t0 = Date.parse('2026-11-28T10:00:00.000Z');
const minute = 60_000;

// How the simulated GitHub and Copilot behave; each failing case changes one of these.
interface World {
  closesIssues: boolean; reportedModels: 'assigned' | readonly string[]; holdsRuns: boolean;
  heldBy: 'conclusion' | 'status' | 'waiting'; deployment: boolean; followUpTask: boolean; checksWhileQueued: boolean;
  agentRun: boolean; ciConclusion: string; taskClockSkewMs: number; onTick: (state: FakeState) => void;
}
const calm: World = {
  closesIssues: true, reportedModels: 'assigned', holdsRuns: true, heldBy: 'conclusion', deployment: false, followUpTask: false,
  checksWhileQueued: true, agentRun: false, ciConclusion: 'success', taskClockSkewMs: 0, onTick: () => {},
};

const passed = (proof: number, evidence: ProofReceipt['evidence']): ProofReceipt =>
  ({ proof, title: `Proof ${proof}`, passed: true, observedAt: '2026-11-28T09:00:00.000Z', evidence, problem: null });

// The fake ports, plus a simulated Copilot that acts whenever the proof sleeps: assigned issues get a task with a pull request,
// @copilot comments push, and approved workflow runs finish.
function setup(overrides: Partial<World> = {}) {
  const world = { ...calm, ...overrides };
  const fakes = createFakePorts();
  const { state } = fakes;
  const lines: string[] = [];
  const handled = new Set<string>();
  let clock = t0;
  let ids = 0;
  let shas = 0;
  state.now = () => clock;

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
  function openPull(issueNumber: number): number {
    const number = Math.max(...[...state.issues, ...state.pulls].map((item) => item.number)) + 1;
    const pull: FakePull = {
      number, url: `https://github.com/org/repo/pull/${number}`, headSha: `sha-${++shas}`,
      headRef: `copilot/issue-${issueNumber}`, headRepoId: '7', baseRef: 'main', state: 'open', merged: false, draft: true,
      authorLogin: 'Copilot',
      files: [{ path: `proofs/issue-${issueNumber}.md`, previousPath: null }], complete: true,
      closingIssueNumbers: world.closesIssues ? [issueNumber] : [],
    };
    state.pulls.push(pull);
    hold(pull);
    return number;
  }
  function tick() {
    for (const task of state.tasks) {
      if (task.state === 'in_progress' && task.updatedAt < clock) task.state = 'idle';
    }
    for (const issue of state.issues) {
      if (issue.assignment === null || handled.has(`issue:${issue.number}`)) continue;
      handled.add(`issue:${issue.number}`);
      const task: AgentTask = {
        id: `copilot-${issue.number}`, state: 'in_progress', createdAt: clock - world.taskClockSkewMs, updatedAt: clock,
        creatorId: '14', pullNumbers: [openPull(issue.number)],
        url: `https://github.com/org/repo/copilot/tasks/copilot-${issue.number}`, usage: null,
        error: 'ghu_leaked provider detail',
      };
      state.tasks.push(task);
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

  const ctx: ProofContext = {
    ports: fakes, repo: { owner: 'org', name: 'repo', id: '7', defaultBranch: 'main' }, viewer: { login: 'alice', id: '14' },
    model: 'gpt-5', newId: () => `id-${++ids}`, now: () => clock,
    async sleep(ms) {
      clock += ms;
      tick();
    },
    deadlineMs: 30 * minute, log: (line) => { lines.push(line); },
    // A GitHub-managed task's sessions report the model of the assignment that started it, unless the world says otherwise.
    async taskModels(taskId) {
      if (world.reportedModels !== 'assigned') return [...world.reportedModels];
      const model = state.issues.find(({ number }) => `copilot-${number}` === taskId)?.assignment?.model;
      return model === undefined ? [] : [model];
    },
  };
  const run = (id: number, prior: ProofReceipt[] = []) =>
    (proofs.find((entry) => entry.id === id) as (typeof proofs)[number]).run(ctx, prior);
  return { ctx, fakes, state, lines, run, openPull };
}
type Harness = ReturnType<typeof setup>;
// The receipt of a passed Proof 5 whose pull request, #43, is open.
const proofFive = (harness: Harness) => passed(5, { prNumber: harness.openPull(42) });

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
  ['GitHub refuses the parent issue', {}, (harness) => { harness.fakes.fault('github.createIssue', 'refuse'); },
    'Creating a throwaway parent issue failed (ACCESS_DENIED)'],
  ['a read is refused while waiting', {}, (harness) => { harness.fakes.fault('tasks.task', 'refuse'); },
    "Waiting for Copilot's task to finish its first push failed (ACCESS_DENIED)"],
  ['a call fails with an unknown error', {}, (harness) => {
    harness.ctx.ports = { ...harness.fakes, github: { ...harness.fakes.github, assignCopilot: async () => {
      throw new Error('private detail');
    } } };
  }, 'Assigning Copilot to #44 failed (unexpected error)'],
  ['Copilot ignores the @copilot comment', {}, (harness) => {
    harness.ctx.ports = { ...harness.fakes, github: { ...harness.fakes.github, createComment: async () => ({ id: '9001' }) } };
  }, 'Timed out waiting for a new commit on pull request #46'],
])('fails Proof 5 when %s', async (_case, world, prepare, problem) => {
  const harness = setup(world);
  prepare(harness);
  const receipt = await harness.run(5);
  expect(receipt).toMatchObject({ proof: 5, passed: false, problem });
  expect(JSON.stringify(receipt)).not.toContain('private');
});

it('keeps polling through lost reads and rate limits, waiting at least as long as GitHub asks', async () => {
  const calm = await setup().run(5);
  const harness = setup();
  let limited = false;
  harness.ctx.ports = { ...harness.fakes, tasks: { ...harness.fakes.tasks, async tasksSince(...input) {
    if (!limited) {
      limited = true;
      throw new ApiFailure('RATE_LIMITED', 60);
    }
    return harness.fakes.tasks.tasksSince(...input);
  } } };
  harness.fakes.fault('tasks.task', 'lose');
  const receipt = await harness.run(5);
  expect(receipt).toMatchObject({ passed: true, evidence: { transientErrors: 2 } });
  // The first wait takes GitHub's 60 seconds instead of the usual 15.
  expect(Date.parse(receipt.observedAt) - Date.parse(calm.observedAt)).toBe(45_000);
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
  const receipt = await harness.run(10, [proofFive(harness)]);
  expect(receipt).toMatchObject({ proof: 10, passed: true, evidence: {
    prNumber: 43, headSha: 'sha-1', heldRuns: 1, workflowRunId: '900', runUrl: 'https://github.com/org/repo/actions/runs/900',
    event: 'pull_request', checksBeforeApproval: 'awaiting_approval', touchesWorkflows: false, approvedRuns: 1,
    heldAfterApproval: false, ...evidence,
  } });
  expect(harness.fakes.calls.filter((call) => call === 'github.approveWorkflowRun')).toHaveLength(1);
  expect(harness.state.workflowRuns[0]?.status).toBe('completed');
});

it('reads a queued run with no check runs yet as pending, not none', async () => {
  const harness = setup({ checksWhileQueued: false });
  expect(await harness.run(10, [proofFive(harness)])).toMatchObject({ proof: 10, passed: true, evidence: {
    checksBeforeApproval: 'awaiting_approval', checksStates: 'awaiting_approval,pending,passed', checksAfterRuns: 'passed',
  } });
});

it('reads the checks as awaiting approval while a deployment still waits on the head', async () => {
  const harness = setup({ deployment: true });
  expect(await harness.run(10, [proofFive(harness)])).toMatchObject({ proof: 10, passed: true, evidence: {
    heldRuns: 1, gatedRuns: 1, heldBy: 'conclusion', approvedRuns: 1, checksStates: 'awaiting_approval',
    checksAfterRuns: 'awaiting_approval',
  } });
  expect(harness.state.workflowRuns.map(({ id, status }) => [id, status])).toEqual([['900', 'completed'], ['901', 'waiting']]);
});

it('records a run held only as a waiting deployment, and approves nothing', async () => {
  const harness = setup({ heldBy: 'waiting' });
  expect(await harness.run(10, [proofFive(harness)])).toMatchObject({
    proof: 10, passed: false, evidence: { heldRuns: 0, gatedRuns: 1, heldBy: 'waiting', status: 'waiting', conclusion: null },
    problem: "Pull request #43's runs only wait as deployments, which Software Factory never approves",
  });
  expect(harness.fakes.calls).not.toContain('github.approveWorkflowRun');
});

it('fails Proof 10, and approves nothing, when the checks miss the held run', async () => {
  const harness = setup();
  const fifth = proofFive(harness);
  vi.mocked(classifyChecks).mockReturnValueOnce({ state: 'pending', passed: 0, total: 1, failing: [] });
  expect(await harness.run(10, [fifth])).toMatchObject({
    proof: 10, passed: false, evidence: { checksBeforeApproval: 'pending' },
    problem: 'The checks read pending while the runs were held',
  });
  expect(harness.fakes.calls).not.toContain('github.approveWorkflowRun');
});

it.each<[string, Partial<World>, (harness: Harness) => void, string]>([
  ['no run is held', { holdsRuns: false }, () => {}, 'Timed out waiting for a held workflow run on pull request #43'],
  ['the approval does not take', {}, (harness) => {
    harness.ctx.ports = { ...harness.fakes, github: { ...harness.fakes.github, approveWorkflowRun: async () => {} } };
  }, 'Timed out waiting for the approved runs to leave the held state'],
  ["the checks disagree with the runs' outcome", { onTick: (state) => {
    for (const { headSha } of state.workflowRuns) state.statuses.set(headSha, [{ context: 'external', state: 'failure', url: null }]);
  } }, () => {}, 'The checks read failed after the runs concluded passed'],
])('fails Proof 10 when %s', async (_case, world, prepare, problem) => {
  const harness = setup(world);
  const fifth = proofFive(harness);
  prepare(harness);
  expect(await harness.run(10, [fifth])).toMatchObject({ proof: 10, passed: false, problem });
});

it('does not approve a held run on a pull request that changes workflows', async () => {
  const harness = setup();
  const fifth = proofFive(harness);
  harness.state.pulls[0]!.files = [{ path: 'docs/ci.md', previousPath: '.github/workflows/ci.yml' }];
  expect(await harness.run(10, [fifth])).toMatchObject({
    proof: 10, passed: false, evidence: { touchesWorkflows: true },
    problem: "The pull request changes workflow files or its file list is incomplete, so the proof doesn't approve its runs",
  });
  expect(harness.fakes.calls).not.toContain('github.approveWorkflowRun');
});

it('fails Proof 10 at once without Proof 5', async () => {
  const { run, fakes } = setup();
  expect(await run(10)).toMatchObject({
    proof: 10, passed: false, problem: 'Proof 10 needs the pull request of Proof 5; run both in one command',
    evidence: { transientErrors: 0 },
  });
  expect(fakes.calls).toEqual([]);
});

it.each(['missing', 'closed'])("fails Proof 10 when Proof 5's pull request is %s", async (condition) => {
  const harness = setup();
  const fifth = proofFive(harness);
  if (condition === 'missing') harness.state.pulls = [];
  else harness.state.pulls[0]!.state = 'closed';
  expect(await harness.run(10, [fifth])).toMatchObject({ proof: 10, passed: false, problem: 'Pull request #43 is gone or closed' });
  expect(harness.fakes.calls).not.toContain('github.approveWorkflowRun');
});

it('receipts never contain prompt text or tokens', async () => {
  const { ctx, state, lines } = setup();
  const receipts: ProofReceipt[] = [];
  for (const proof of proofs) receipts.push(await proof.run(ctx, [...receipts]));
  expect(receipts.map(({ proof, passed: ok, problem }) => ({ proof, ok, problem })))
    .toEqual([5, 10].map((proof) => ({ proof, ok: true, problem: null })));
  const output = `${JSON.stringify(receipts)}\n${lines.join('\n')}`;
  const protectedText = [
    ...state.issues.flatMap(({ body, assignment }) => [body, assignment?.instructions ?? '']),
    ...state.comments.map(({ body }) => body),
  ];
  const fragments = protectedText.flatMap((text) => text.split('\n')).map((line) => line.trim())
    .filter((line) => line.length >= 16);
  expect(fragments.length).toBeGreaterThan(20);
  for (const fragment of fragments) expect(output).not.toContain(fragment);
  expect(output).not.toContain('ghu_');
  expect(lines).toContain("Proof 5: waiting for Copilot's task to finish its first push");
});
