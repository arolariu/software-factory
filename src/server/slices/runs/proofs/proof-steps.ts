import { ApiFailure } from '../../../core/http/problems.js';
import { classifyChecks, gatedRunsFor, heldRunsFor, isHeldRun, runningRunsFor, touchesWorkflows } from '../checks.js';
import { isCopilotLogin, linkEvidence } from '../evidence.js';
import { followUp, implementerInstructions, marker, pieceIssueBody, plannerPrompt, reviewerPrompt } from '../instructions/shared-instructions.js';
import { parsePlan, type ReplyPiece } from '../plan.js';
import type {
  AgentTask, AgentTaskState, ChecksState, Finding, GitHubPort, IssueRef, PullInfo, RunPorts, SessionUsage,
  WorkflowRunInfo,
} from '../types.js';
import { parseVerdict } from '../verdict.js';

/** Copilot SDK session event observed during remote cloud task dispatch. */
export type CloudEvent = {
  type: string;
  id?: string;
  agentId?: string;
  timestamp?: string;
  data?: {
    producer?: string;
    clientTurnId?: string;
    messageId?: string;
    turnId?: string;
    interactionId?: string;
    parentToolCallId?: string;
    infoType?: string;
    url?: string;
    content?: string;
    toolName?: string;
    toolRequests?: readonly unknown[];
    errorType?: string;
    errorCode?: string;
    warningType?: string;
    originatingMessageId?: string;
    requestId?: string;
    mode?: string;
    aborted?: boolean;
    reason?: string;
  };
};

export interface ProofContext { ports: RunPorts; repo: { owner: string; name: string; id: string; defaultBranch: string };
  viewer: { login: string; id: string }; model: string; reviewerModel: string; newId: () => string; now: () => number;
  sleep: (ms: number) => Promise<void>; deadlineMs: number; log: (line: string) => void;
  abortSession(sessionId: string): Promise<void>;
  // Resumes the session the way every poll does, so its events also show what the polls left behind.
  sessionEvents(sessionId: string): Promise<CloudEvent[]>;
  // The models the agent tasks API reports for a task's sessions, which AgentTask leaves out.
  taskModels(taskId: string): Promise<string[]>;
  // A task's raw artifacts, which also show a branch pushed without a pull request that AgentTask leaves out.
  taskArtifacts(taskId: string): Promise<TaskArtifact[]> }
// A pull artifact names its pull request by database ID, which isn't the pull request's number.
export interface TaskArtifact { type: string; pullId: string | null; headRef: string | null }
export interface ProofReceipt { proof: number; title: string; passed: boolean; observedAt: string;
  evidence: Record<string, string | number | boolean | null>; problem: string | null }

type Evidence = ProofReceipt['evidence'];
type Prior = readonly ProofReceipt[];
interface UntilOptions { by?: number; timedOut?: string | (() => string) }
interface Probe {
  readonly ctx: ProofContext;
  readonly runId: string;
  readonly deadline: number;
  note(values: Evidence): void;
  step(label: string): void;
  until<T>(what: string, read: () => Promise<T | null>, options?: UntilOptions): Promise<T>;
}

const pollMs = 15_000;
const parallelWindowMs = 600_000;
const stopWindowMs = 300_000;
const assignmentSkewMs = 300_000;
const maxCreditRatio = 100;
const retryable: readonly string[] = ['PROVIDER_ERROR', 'RATE_LIMITED'];
const failedStates: readonly AgentTaskState[] = ['failed', 'timed_out', 'cancelled', 'waiting_for_user'];
const terminalStates: readonly string[] = ['completed', 'failed', 'timed_out', 'cancelled'];
const runningStates: readonly AgentTaskState[] = ['queued', 'in_progress'];
const succeeded: readonly (string | null)[] = ['success', 'neutral', 'skipped'];

const planSummary = 'A disposable Software Factory proof that adds short notes under proofs/.';
const throwawayIssue = {
  title: 'Software Factory proof: plan a small change',
  body: 'Add a short note under proofs/ that says which Software Factory proof created it. This issue is disposable: it ' +
    'exists only to prove Software Factory team runs.',
};

class ProofFailure extends Error {}

function check(condition: boolean, problem: string): asserts condition {
  if (!condition) throw new ProofFailure(problem);
}

const proofNote = (id: string): ReplyPiece => ({
  id, title: `Add the ${id} note`,
  scope: `Add the file proofs/${id}.md with one sentence saying that Software Factory created it. Change no other file.`,
  acceptanceChecks: [`proofs/${id}.md exists`], dependsOn: [],
});
const addLine = (id: string, line: string): Finding => ({
  severity: 'low', path: `proofs/${id}.md`, summary: `The note lacks the line "${line}".`,
  suggestion: `Add "${line}" as the last line of proofs/${id}.md.`,
});
const onlyPull = (task: AgentTask, prNumber: number) => task.pullNumbers.length === 1 && task.pullNumbers[0] === prNumber;
const countOf = (artifacts: readonly TaskArtifact[], type: string) => artifacts.filter((artifact) => artifact.type === type).length;

function priorValue(prior: Prior, proof: number, key: string) {
  return prior.findLast((receipt) => receipt.proof === proof)?.evidence[key];
}

function priorNumber(prior: Prior, proof: number, key: string): number | null {
  const value = priorValue(prior, proof, key);
  return typeof value === 'number' ? value : null;
}

function priorText(prior: Prior, proof: number, key: string): string | null {
  const value = priorValue(prior, proof, key);
  return typeof value === 'string' ? value : null;
}

// Proof 1's throwaway issue is the parent when it ran; otherwise the proof files its own.
async function parentIssue(probe: Probe, prior: Prior): Promise<number> {
  let parentNumber = priorNumber(prior, 1, 'issueNumber');
  if (parentNumber === null) {
    probe.step('creating a throwaway parent issue');
    parentNumber = (await probe.ctx.ports.github.createIssue(throwawayIssue)).number;
  }
  probe.note({ parentNumber });
  return parentNumber;
}

async function fileSubIssue(probe: Probe, parentNumber: number, piece: ReplyPiece): Promise<IssueRef> {
  const { github } = probe.ctx.ports;
  probe.step(`filing the ${piece.id} sub-issue`);
  const issue = await github.createIssue({
    title: piece.title, body: pieceIssueBody({ piece, parentNumber, marker: marker(probe.runId, `issue:${piece.id}`) }),
  });
  await github.addSubIssue(parentNumber, issue.id);
  return issue;
}

async function startSession(probe: Probe, role: string, input: { branch: string; model: string; prompt: string }) {
  const { ctx } = probe;
  if (!ctx.ports.sessions) throw new ProofFailure('Cloud sessions are no longer supported.');
  const sessionId = ctx.newId();
  const turnId = ctx.newId();
  probe.step(`starting the ${role} session`);
  const { sessionUrl } = await ctx.ports.sessions.start({ ...input, sessionId, turnId, reasoningEffort: null });
  return { sessionId, turnId, sessionUrl };
}

const implementer = ({ ctx }: Probe, piece: ReplyPiece, issueNumber: number, parentNumber: number) => ({
  branch: ctx.repo.defaultBranch, model: ctx.model,
  prompt: implementerInstructions({ workMode: 'factory_managed', piece, issueNumber, parentNumber, planSummary }),
});

async function readOpenPull(probe: Probe, prNumber: number): Promise<PullInfo> {
  probe.step(`reading pull request #${prNumber}`);
  const pull = await probe.ctx.ports.github.pull(prNumber);
  check(pull !== null && pull.state === 'open', `Pull request #${prNumber} is gone or closed`);
  return pull;
}

async function headMoved(probe: Probe, prNumber: number, headSha: string): Promise<void> {
  const pull = await probe.until(`a new commit on pull request #${prNumber}`, async () => {
    const current = await probe.ctx.ports.github.pull(prNumber);
    return current !== null && current.headSha !== headSha ? current : null;
  });
  probe.note({ headAfter: pull.headSha });
}

async function checkNothingPushed(probe: Probe, role: string, sessionId: string): Promise<void> {
  const artifacts = await probe.until(`the artifacts of the ${role}'s task`, () => probe.ctx.taskArtifacts(sessionId));
  const pullArtifacts = countOf(artifacts, 'pull');
  const branchArtifacts = countOf(artifacts, 'branch');
  probe.note({ pullArtifacts, branchArtifacts });
  check(pullArtifacts === 0 && branchArtifacts === 0, `The ${role}'s task lists a pull request or branch artifact`);
}

async function taskState({ ctx }: Probe, sessionId: string): Promise<string> {
  return (await ctx.ports.tasks.task(sessionId))?.state ?? 'missing';
}

// Classifies the head's checks the way the reviewing phase does, from one read of its workflow runs.
async function checksState(github: GitHubPort, headSha: string, runs: readonly WorkflowRunInfo[]): Promise<ChecksState> {
  const checkRuns = await github.checkRuns(headSha);
  const statuses = await github.statuses(headSha);
  return classifyChecks({
    checkRuns, statuses, heldRuns: heldRunsFor(runs, headSha).length, gatedRuns: gatedRunsFor(runs, headSha).length,
    runningRuns: runningRunsFor(runs, headSha).length,
  }).state;
}

// Which signal holds a run: an action_required conclusion or status, which the factory may approve, or a waiting deployment,
// which it never approves.
const holdSignal = (run: WorkflowRunInfo) =>
  run.conclusion === 'action_required' ? 'conclusion' : run.status === 'action_required' ? 'status' : 'waiting';

// The shape of one turn in a session's events: types, counts and order only, never content.
function turnShape(events: readonly CloudEvent[], turnId: string, text: string) {
  const root = ({ agentId, data }: CloudEvent) => !agentId && !data?.parentToolCallId;
  const userMessage = (event: CloudEvent) => event.type === 'user.message' && root(event);
  const start = events.findIndex((event) => userMessage(event) && event.data?.clientTurnId === turnId);
  const rest = events.slice(start + 1);
  const next = rest.findIndex(userMessage);
  const span = (next < 0 ? rest : rest.slice(0, next)).filter(root);
  const replies = span.filter(({ type }) => type === 'assistant.message');
  const iterations = span.filter(({ type }) => type === 'assistant.turn_start');
  const final = span.findLastIndex(({ type }) => type === 'assistant.message');
  const times = span.map(({ timestamp }) => Date.parse(timestamp ?? '')).filter((time) => !Number.isNaN(time));
  return {
    resumeEvents: events.filter(({ type }) => type === 'session.resume').length,
    assistantMessages: replies.length,
    modelTurns: iterations.length,
    missingInteractionIds: [events[start], ...replies, ...iterations]
      .filter((event) => event?.data?.interactionId === undefined).length,
    eventsOrdered: times.every((time, index) => time >= (times[index - 1] ?? time)),
    // The reply read as final is still the last one, and no model iteration started after it.
    endConfirmed: start >= 0 && span[final]?.data?.content === text &&
      !span.slice(final + 1).some(({ type }) => type === 'assistant.turn_start'),
  };
}

// Polls a session's turn until it ends, then reads the session's events again to confirm that end.
async function awaitTurn(probe: Probe, role: string, sessionId: string, turnId: string) {
  const { ctx } = probe;
  const { tasks, sessions } = ctx.ports;
  if (!sessions) throw new ProofFailure('Cloud sessions are no longer supported.');
  let pendingReads = 0;
  const turn = await probe.until(`the ${role}'s turn to end`, async () => {
    const task = await tasks.task(sessionId);
    probe.note({ taskFound: task !== null, taskState: task?.state ?? null, pendingReads });
    if (task !== null && failedStates.includes(task.state)) throw new ProofFailure(`The ${role}'s task reported ${task.state}`);
    const read = await sessions.readTurn({ sessionId, turnId });
    if (read.status === 'ended') return read;
    probe.note({ pendingReads: ++pendingReads });
    return null;
  });
  probe.note({ sdkCredits: turn.usage?.aiCredits ?? null, sdkPremiumRequests: turn.usage?.premiumRequests ?? null });
  await ctx.sleep(pollMs);
  const shape = turnShape(await probe.until(`the ${role} session's events`, () => ctx.sessionEvents(sessionId)), turnId, turn.text);
  probe.note(shape);
  check(shape.resumeEvents === 0, `Polling added ${shape.resumeEvents} session.resume events`);
  check(shape.endConfirmed, `The ${role}'s turn went on after it was read as ended`);
  const task = await probe.until(`the ${role}'s task`, () => tasks.task(sessionId),
    { timedOut: "The tasks API has no task under the session's ID" });
  probe.note({ taskFound: true, taskState: task.state });
  return { text: turn.text, task };
}

function proof(id: number, title: string, body: (probe: Probe, prior: Prior) => Promise<void>) {
  return {
    id, title,
    async run(ctx: ProofContext, prior: ProofReceipt[]): Promise<ProofReceipt> {
      const evidence: Evidence = {};
      let transientErrors = 0;
      let stage = 'starting';
      const probe: Probe = {
        ctx, runId: ctx.newId(), deadline: ctx.now() + ctx.deadlineMs,
        note(values) {
          Object.assign(evidence, values);
        },
        step(label) {
          stage = label;
          ctx.log(`Proof ${id}: ${label}`);
        },
        async until<T>(what: string, read: () => Promise<T | null>,
          { by = probe.deadline, timedOut = `Timed out waiting for ${what}` }: UntilOptions = {}) {
          probe.step(`waiting for ${what}`);
          for (;;) {
            let wait = pollMs;
            try {
              const value = await read();
              if (value !== null) return value;
            } catch (error) {
              // Reads are safe to repeat; a refused call or a broken expectation still ends the proof.
              if (!(error instanceof ApiFailure) || !retryable.includes(error.code)) throw error;
              transientErrors += 1;
              wait = Math.max(pollMs, (error.retryAfter ?? 0) * 1_000);
            }
            if (ctx.now() >= by) throw new ProofFailure(typeof timedOut === 'string' ? timedOut : timedOut());
            await ctx.sleep(wait);
          }
        },
      };
      let problem: string | null = null;
      try {
        await body(probe, prior);
      } catch (error) {
        // Provider errors and messages can quote provider text, so only the failure code is kept.
        const code = error instanceof ApiFailure ? error.code : 'unexpected error';
        problem = error instanceof ProofFailure ? error.message : `${stage.charAt(0).toUpperCase()}${stage.slice(1)} failed (${code})`;
      }
      return {
        proof: id, title, passed: problem === null, observedAt: new Date(ctx.now()).toISOString(),
        evidence: { ...evidence, transientErrors }, problem,
      };
    },
  };
}

/** Ordered live GitHub proof step definitions for `prove-team-runs`. */
export const proofs: readonly { id: number; title: string; run(ctx: ProofContext, prior: ProofReceipt[]): Promise<ProofReceipt> }[] = [
  proof(1, 'Planner session returns a valid plan', async (probe) => {
    const { ctx } = probe;
    probe.step('creating the throwaway issue');
    const issue = await ctx.ports.github.createIssue(throwawayIssue);
    probe.note({ issueNumber: issue.number, issueUrl: issue.url });
    const session = await startSession(probe, 'planner', {
      branch: ctx.repo.defaultBranch, model: ctx.model, prompt: plannerPrompt({
        repository: `${ctx.repo.owner}/${ctx.repo.name}`, issue: { ...throwawayIssue, number: issue.number }, requesterComments: [],
      }),
    });
    probe.note({ sessionId: session.sessionId, sessionUrl: session.sessionUrl, model: ctx.model });
    const { text } = await awaitTurn(probe, 'planner', session.sessionId, session.turnId);
    const parsed = parsePlan(text);
    probe.note({ planValid: parsed.ok, pieces: parsed.ok ? parsed.plan.pieces.length : null });
    if (!parsed.ok) throw new ProofFailure(`The planner's reply had no valid plan (${parsed.reason})`);
    await checkNothingPushed(probe, 'planner', session.sessionId);
  }),

  proof(2, 'Factory-managed implementer opens a linked pull request', async (probe, prior) => {
    const { ctx } = probe;
    const parentNumber = await parentIssue(probe, prior);
    const piece = proofNote('proof-2');
    const issue = await fileSubIssue(probe, parentNumber, piece);
    probe.note({ subIssueNumber: issue.number, subIssueUrl: issue.url });
    const session = await startSession(probe, 'implementer', implementer(probe, piece, issue.number, parentNumber));
    probe.note({ sessionId: session.sessionId, sessionUrl: session.sessionUrl, model: ctx.model });
    await awaitTurn(probe, 'implementer', session.sessionId, session.turnId);
    let branchArtifacts = 0;
    const task = await probe.until("a pull request on the implementer's task", async () => {
      branchArtifacts = countOf(await ctx.taskArtifacts(session.sessionId), 'branch');
      probe.note({ branchArtifacts });
      const current = await ctx.ports.tasks.task(session.sessionId);
      return current !== null && current.pullNumbers.length > 0 ? current : null;
    }, {
      timedOut: () => (branchArtifacts > 0
        ? 'The implementer pushed a branch but opened no PR' : "The implementer's task never listed a pull request"),
    });
    probe.note({ pullArtifacts: task.pullNumbers.length });
    const pull = await readOpenPull(probe, task.pullNumbers[0] as number);
    const closing = await ctx.ports.github.closingIssueNumbers(pull.number);
    probe.note({
      prNumber: pull.number, prUrl: pull.url, headSha: pull.headSha, headRef: pull.headRef, draft: pull.draft,
      closesSubIssue: closing.includes(issue.number),
    });
    const link = linkEvidence({
      task, pull, closing, expected: { issueNumber: issue.number, repoId: ctx.repo.id, requesterId: ctx.viewer.id },
    });
    if (!link.linked) throw new ProofFailure(`The pull request didn't link to the sub-issue (${link.reason})`);
    check(pull.draft, "The implementer's pull request is not a draft");
  }),

  proof(3, 'Reviewer returns a verdict without pushing', async (probe, prior) => {
    const { ctx } = probe;
    const prNumber = priorNumber(prior, 2, 'prNumber');
    check(prNumber !== null, "Proof 3 reviews Proof 2's pull request; run Proof 2 first");
    const pull = await readOpenPull(probe, prNumber);
    probe.note({ prNumber, headSha: pull.headSha });
    const session = await startSession(probe, 'reviewer', {
      branch: pull.headRef, model: ctx.reviewerModel,
      prompt: reviewerPrompt({ piece: proofNote('proof-2'), planSummary, pullNumber: prNumber, headSha: pull.headSha }),
    });
    probe.note({ sessionId: session.sessionId, sessionUrl: session.sessionUrl, reviewerModel: ctx.reviewerModel });
    const parsed = parseVerdict((await awaitTurn(probe, 'reviewer', session.sessionId, session.turnId)).text);
    probe.note({
      verdictValid: parsed.ok, verdict: parsed.ok ? parsed.verdict.verdict : null,
      findings: parsed.ok ? parsed.verdict.findings.length : null,
    });
    if (!parsed.ok) throw new ProofFailure(`The reviewer's reply had no valid verdict (${parsed.reason})`);
    const after = await readOpenPull(probe, prNumber);
    probe.note({ headAfter: after.headSha });
    check(after.headSha === pull.headSha, "The reviewer's session changed the pull request's head");
    await checkNothingPushed(probe, 'reviewer', session.sessionId);
  }),

  proof(4, 'Resumed implementer pushes to the same pull request', async (probe, prior) => {
    const { ctx } = probe;
    const sessionId = priorText(prior, 2, 'sessionId');
    const prNumber = priorNumber(prior, 2, 'prNumber');
    check(sessionId !== null && prNumber !== null, "Proof 4 resumes Proof 2's implementer; run Proof 2 first");
    const before = await readOpenPull(probe, prNumber);
    probe.note({ sessionId, prNumber, headBefore: before.headSha });
    const turnId = ctx.newId();
    probe.step('resuming the implementer with findings');
    if (!ctx.ports.sessions) throw new ProofFailure('Cloud sessions are no longer supported.');
    await ctx.ports.sessions.send({ sessionId, turnId, prompt: followUp({
      workMode: 'factory_managed', findings: [addLine('proof-2', 'Revised after review.')], failingChecks: [],
      marker: marker(probe.runId, 'mention:proof-2:1'),
    }) });
    const { task } = await awaitTurn(probe, 'implementer', sessionId, turnId);
    probe.note({ pullArtifacts: task.pullNumbers.length });
    check(onlyPull(task, prNumber), "The implementer's task lists another pull request");
    await headMoved(probe, prNumber, before.headSha);
  }),

  proof(5, 'GitHub-managed work through assignment and @copilot', async (probe, prior) => {
    const { ctx } = probe;
    const { github, tasks } = ctx.ports;
    const parentNumber = await parentIssue(probe, prior);
    const piece = proofNote('proof-5');
    const issue = await fileSubIssue(probe, parentNumber, piece);
    const dependent = await fileSubIssue(probe, parentNumber, proofNote('proof-5-after'));
    probe.step(`making #${dependent.number} depend on #${issue.number}`);
    await github.addBlockedBy(dependent.number, issue.id);
    const children = await github.subIssueIds(parentNumber);
    const dependencyAdded = (await github.blockedByIds(dependent.number)).includes(issue.id);
    const subIssuesLinked = children.includes(issue.id) && children.includes(dependent.id);
    probe.note({ subIssueNumber: issue.number, dependentNumber: dependent.number, subIssuesLinked, dependencyAdded });
    check(subIssuesLinked, `#${parentNumber} doesn't list both sub-issues`);
    check(dependencyAdded, `#${dependent.number} isn't blocked by #${issue.number}`);
    probe.step(`assigning Copilot to #${issue.number}`);
    const assignedAt = ctx.now();
    await github.assignCopilot(issue.number, {
      baseBranch: ctx.repo.defaultBranch, model: ctx.model,
      instructions: implementerInstructions({ workMode: 'github_managed', piece, issueNumber: issue.number, parentNumber, planSummary }),
    });
    probe.note({ requestedModel: ctx.model });
    await probe.until(`Copilot among #${issue.number}'s assignees`, async () =>
      ((await github.issue(issue.number))?.assigneeLogins.some(isCopilotLogin) ? true : null));
    probe.note({ copilotAssigned: true });
    const expected = { issueNumber: issue.number, repoId: ctx.repo.id, requesterId: ctx.viewer.id };
    const found = await probe.until(`Copilot's task and a pull request that closes #${issue.number}`, async () => {
      // A task can look up to 5 minutes older than the assignment when the clocks disagree.
      for (const task of await tasks.tasksSince(ctx.viewer.id, assignedAt - assignmentSkewMs)) {
        for (const number of task.pullNumbers) {
          const pull = await github.pull(number);
          const link = linkEvidence({ task, pull, closing: await github.closingIssueNumbers(number), expected });
          if (link.linked) return { task, pull: link.pull };
        }
      }
      return null;
    });
    probe.note({ taskId: found.task.id, taskUrl: found.task.url, prNumber: found.pull.number, prUrl: found.pull.url });
    const finished = await probe.until("Copilot's task to finish its first push", async () => {
      const task = await tasks.task(found.task.id);
      if (task !== null && failedStates.includes(task.state)) throw new ProofFailure(`Copilot's task reported ${task.state}`);
      return task !== null && !runningStates.includes(task.state) ? task : null;
    });
    probe.note({ taskState: finished.state });
    // Read before the @copilot follow-up, whose own session needn't use the assignment's model.
    const observedModels = await probe.until("the models of Copilot's task", () => ctx.taskModels(found.task.id));
    const modelObservable = observedModels.length > 0;
    probe.note({ observedModels: modelObservable ? observedModels.join(',') : null, modelObservable });
    const before = await readOpenPull(probe, found.pull.number);
    probe.note({ headBefore: before.headSha });
    probe.step(`mentioning @copilot on pull request #${found.pull.number}`);
    const followedUpAt = ctx.now();
    const comment = await github.createComment(found.pull.number, followUp({
      workMode: 'github_managed', findings: [addLine('proof-5', 'Revised after a comment.')], failingChecks: [],
      marker: marker(probe.runId, 'mention:proof-5:1'),
    }));
    probe.note({ commentId: comment.id });
    await headMoved(probe, found.pull.number, before.headSha);
    // Evidence only: GitHub may take the follow-up up in the task it created for the assignment, or in a new task on the pull
    // request, which the engine then has to find.
    const newer = await probe.until('the tasks created since the @copilot comment', async () =>
      (await tasks.tasksSince(ctx.viewer.id, followedUpAt - assignmentSkewMs))
        .filter(({ id, pullNumbers }) => id !== found.task.id && pullNumbers.includes(found.pull.number)));
    probe.note({ sameTask: newer.length === 0 });
    // Checked last, so a run also learns whether the @copilot follow-up works.
    check(!modelObservable || observedModels.includes(ctx.model),
      `Copilot's task ran ${observedModels.join(', ')}, not the requested ${ctx.model}`);
  }),

  proof(6, 'Tasks API reports usage for every session', async (probe, prior) => {
    const { tasks } = probe.ctx.ports;
    const sessions = [
      { role: 'planner', id: priorText(prior, 1, 'sessionId'), sdk: priorNumber(prior, 1, 'sdkCredits') },
      // Proof 4 resumes Proof 2's session, so its SDK sample is the later one.
      {
        role: 'implementer', id: priorText(prior, 2, 'sessionId'),
        sdk: priorNumber(prior, 4, 'sdkCredits') ?? priorNumber(prior, 2, 'sdkCredits'),
      },
      { role: 'reviewer', id: priorText(prior, 3, 'sessionId'), sdk: priorNumber(prior, 3, 'sdkCredits') },
      { role: 'github', id: priorText(prior, 5, 'taskId'), sdk: null },
    ].flatMap(({ id, ...session }) => (id === null ? [] : [{ ...session, id }]));
    check(sessions.length > 0, 'Proof 6 reads the usage of the sessions from Proofs 1 to 5; run them first');
    // Usage is proved in both work modes: the factory's own sessions and the task Copilot starts when assigned.
    check(sessions.some(({ role }) => role !== 'github'),
      'Proof 6 needs a factory-managed session from Proof 1, 2 or 3 too; run one of them');
    check(sessions.some(({ role }) => role === 'github'), "Proof 6 needs Proof 5's GitHub-managed task too; run Proof 5");
    const usage = await probe.until('usage from the tasks API for every session', async () => {
      const measured: SessionUsage[] = [];
      for (const { role, id, sdk } of sessions) {
        const current = (await tasks.task(id))?.usage ?? null;
        probe.note({
          [`${role}.sessionId`]: id, [`${role}.aiCredits`]: current?.aiCredits ?? null,
          [`${role}.premiumRequests`]: current?.premiumRequests ?? null, [`${role}.sdkCredits`]: sdk,
        });
        if (current !== null && (current.aiCredits !== null || current.premiumRequests !== null)) measured.push(current);
      }
      return measured.length === sessions.length ? measured : null;
    });
    // Both sources convert nano-AI units to credits, so a misread unit shows up as a ratio of 1,000 or more.
    const compared = sessions.flatMap(({ role, sdk }, index) => {
      const credits = usage[index]?.aiCredits ?? null;
      return sdk !== null && sdk > 0 && credits !== null && credits > 0
        ? [{ role, ratio: Math.max(sdk, credits) / Math.min(sdk, credits) }] : [];
    });
    probe.note({ unitsCompared: compared.length });
    // The comparison is the only check of the SDK's conversion to credits, so a run without one proves nothing about it.
    check(compared.length > 0, "No session reported usage from both sources, so the credit units weren't compared");
    const differing = compared.filter(({ ratio }) => ratio > maxCreditRatio).map(({ role }) => role);
    check(differing.length === 0, `The tasks API and SDK credits differ more than ${maxCreditRatio}-fold for: ${differing.join(', ')}`);
  }),

  proof(7, 'Three implementer sessions run in parallel', async (probe, prior) => {
    const { ctx } = probe;
    const parentNumber = await parentIssue(probe, prior);
    const filed: { piece: ReplyPiece; issue: IssueRef }[] = [];
    for (const index of [1, 2, 3]) {
      const piece = proofNote(`proof-7-${index}`);
      filed.push({ piece, issue: await fileSubIssue(probe, parentNumber, piece) });
    }
    const startedAt = ctx.now();
    const sessionIds: string[] = [];
    for (const [index, { piece, issue }] of filed.entries()) {
      const { sessionId } = await startSession(probe, `implementer ${index + 1}`, implementer(probe, piece, issue.number, parentNumber));
      sessionIds.push(sessionId);
      probe.note({ [`session${index + 1}`]: sessionId });
    }
    let most = 0;
    await probe.until('all three sessions to be in progress at once', async () => {
      const states: string[] = [];
      for (const id of sessionIds) states.push(await taskState(probe, id));
      const running = states.filter((state) => state === 'in_progress').length;
      most = Math.max(most, running);
      probe.note({ states: states.join(','), maxInProgress: most });
      return running === sessionIds.length ? true : null;
    }, {
      by: Math.min(probe.deadline, startedAt + parallelWindowMs),
      timedOut: 'Fewer than 3 sessions were in progress at once within 10 minutes',
    });
    probe.note({ allInProgressAfterMs: ctx.now() - startedAt });
  }),

  proof(8, 'A running session stops when aborted', async (probe, prior) => {
    const { ctx } = probe;
    const parentNumber = await parentIssue(probe, prior);
    const piece = proofNote('proof-8');
    const issue = await fileSubIssue(probe, parentNumber, piece);
    probe.note({ subIssueNumber: issue.number });
    const { sessionId } = await startSession(probe, 'implementer', implementer(probe, piece, issue.number, parentNumber));
    probe.note({ sessionId });
    await probe.until('the session to be in progress', async () => {
      const state = await taskState(probe, sessionId);
      check(!terminalStates.includes(state), 'The session ended before it could be stopped');
      return state === 'in_progress' ? state : null;
    });
    probe.step('aborting the session');
    const abortedAt = ctx.now();
    await ctx.abortSession(sessionId);
    await probe.until('a terminal task state after the abort', async () => {
      const state = await taskState(probe, sessionId);
      probe.note({ stateAfterAbort: state });
      return terminalStates.includes(state) ? state : null;
    }, {
      by: Math.min(probe.deadline, abortedAt + stopWindowMs),
      timedOut: 'The session was not in a terminal state 5 minutes after the abort',
    });
    probe.note({ stoppedAfterMs: ctx.now() - abortedAt });
  }),

  proof(9, 'A new session commits to an existing pull request', async (probe, prior) => {
    const { ctx } = probe;
    const prNumber = priorNumber(prior, 2, 'prNumber');
    const issueNumber = priorNumber(prior, 2, 'subIssueNumber');
    const parentNumber = priorNumber(prior, 2, 'parentNumber');
    check(prNumber !== null && issueNumber !== null && parentNumber !== null,
      "Proof 9 continues Proof 2's pull request; run Proof 2 first");
    const before = await readOpenPull(probe, prNumber);
    probe.note({ prNumber, headBefore: before.headSha, headRef: before.headRef });
    const piece = proofNote('proof-2');
    const session = await startSession(probe, 'implementer', {
      branch: before.headRef, model: ctx.model, prompt: [
        implementerInstructions({ workMode: 'factory_managed', piece, issueNumber, parentNumber, planSummary }),
        `Pull request #${prNumber} already exists for this piece, and this session starts on its head branch. ` +
          'Commit to that branch instead of opening another pull request.',
        followUp({
          workMode: 'factory_managed', findings: [addLine('proof-2', 'Continued in a new session.')], failingChecks: [],
          marker: marker(probe.runId, 'mention:proof-2:2'),
        }),
      ].join('\n\n'),
    });
    probe.note({ sessionId: session.sessionId, sessionUrl: session.sessionUrl });
    await awaitTurn(probe, 'implementer', session.sessionId, session.turnId);
    // The engine goes on with the pull request it stored, so the new commit is what counts; the task needn't list it.
    await headMoved(probe, prNumber, before.headSha);
    // Read after the commit, so a pull request opened alongside it is listed too.
    const task = await probe.until("the new session's task", () => ctx.ports.tasks.task(session.sessionId));
    probe.note({ pullArtifacts: task.pullNumbers.length });
    check(task.pullNumbers.every((number) => number === prNumber),
      `The new session's task lists pull requests other than #${prNumber}`);
  }),

  proof(10, 'Held workflow runs are approved and checks classified', async (probe, prior) => {
    const { github } = probe.ctx.ports;
    const prNumber = priorNumber(prior, 5, 'prNumber') ?? priorNumber(prior, 2, 'prNumber');
    check(prNumber !== null, 'Proof 10 needs the Copilot pull request of Proof 5 or Proof 2; run one of them first');
    probe.note({ prNumber });
    const { headSha, runs, held, gated } = await probe.until(`a held workflow run on pull request #${prNumber}`, async () => {
      const pull = await github.pull(prNumber);
      check(pull !== null && pull.state === 'open', `Pull request #${prNumber} is gone or closed`);
      const current = await github.workflowRuns(pull.headSha);
      const heldNow = heldRunsFor(current, pull.headSha);
      const gatedNow = gatedRunsFor(current, pull.headSha);
      return heldNow.length + gatedNow.length > 0 ? { headSha: pull.headSha, runs: current, held: heldNow, gated: gatedNow } : null;
    });
    const [run] = [...held, ...gated] as [WorkflowRunInfo, ...WorkflowRunInfo[]];
    probe.note({
      headSha, heldRuns: held.length, gatedRuns: gated.length, workflowRunId: run.id, runUrl: run.url, status: run.status,
      conclusion: run.conclusion, event: run.event, heldBy: holdSignal(run),
    });
    check(held.length > 0, `Pull request #${prNumber}'s runs only wait as deployments, which Software Factory never approves`);
    probe.step('reading the checks on the held head');
    const before = await checksState(github, headSha, runs);
    probe.note({ checksBeforeApproval: before });
    check(before === 'awaiting_approval', `The checks read ${before} while the runs were held`);
    probe.step(`reading the files of pull request #${prNumber}`);
    const touches = touchesWorkflows(await github.pullFiles(prNumber));
    probe.note({ touchesWorkflows: touches });
    check(!touches, "The pull request changes workflow files or its file list is incomplete, so the proof doesn't approve its runs");
    for (const { id } of held) {
      probe.step(`approving workflow run ${id}`);
      await github.approveWorkflowRun(id);
    }
    probe.note({ approvedRuns: held.length });
    const approved = new Set(held.map(({ id }) => id));
    await probe.until('the approved runs to leave the held state', async () => {
      const runs = await github.workflowRuns(headSha);
      return runs.some((entry) => approved.has(entry.id) && isHeldRun(entry)) ? null : runs;
    });
    probe.note({ heldAfterApproval: false });
    const seen: ChecksState[] = [before];
    // Right after an approval, a run's check runs may not exist yet; the running runs keep the checks pending until then.
    const settled = await probe.until('the approved runs to complete', async () => {
      const current = await github.workflowRuns(headSha);
      const state = await checksState(github, headSha, current);
      if (seen.at(-1) !== state) seen.push(state);
      probe.note({ checksStates: seen.join(',') });
      return runningRunsFor(current, headSha).length === 0 ? { runs: current, state } : null;
    });
    // Copilot's own agent runs (event "dynamic") aren't CI, and a deployment still waiting holds the checks for the requester.
    const ci = settled.runs.filter(({ event }) => event !== 'dynamic');
    const expected = gatedRunsFor(settled.runs, headSha).length > 0 ? 'awaiting_approval'
      : ci.every(({ conclusion }) => succeeded.includes(conclusion)) ? 'passed' : 'failed';
    probe.note({ checksAfterRuns: settled.state });
    check(settled.state === expected, `The checks read ${settled.state} after the runs concluded ${expected}`);
  }),
];
