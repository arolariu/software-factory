import { ApiFailure } from '../../../core/http/problems.js';
import { classifyChecks, gatedRunsFor, heldRunsFor, isHeldRun, runningRunsFor, touchesWorkflows } from '../checks.js';
import { isCopilotLogin, linkEvidence } from '../evidence.js';
import {
  followUp, implementerInstructions, marker, pieceIssueBody, type PieceBrief,
} from '../instructions/shared-instructions.js';
import type {
  AgentTaskState, ChecksState, Finding, GitHubPort, IssueRef, PullInfo, RunPorts, WorkflowRunInfo,
} from '../types.js';

export interface ProofContext { ports: RunPorts; repo: { owner: string; name: string; id: string; defaultBranch: string };
  viewer: { login: string; id: string }; model: string; newId: () => string; now: () => number;
  sleep: (ms: number) => Promise<void>; deadlineMs: number; log: (line: string) => void;
  // The models the agent tasks API reports for a task's sessions, which AgentTask leaves out.
  taskModels(taskId: string): Promise<string[]> }
export interface ProofReceipt { proof: number; title: string; passed: boolean; observedAt: string;
  evidence: Record<string, string | number | boolean | null>; problem: string | null }

type Evidence = ProofReceipt['evidence'];
type Prior = readonly ProofReceipt[];
interface Probe {
  readonly ctx: ProofContext;
  readonly runId: string;
  note(values: Evidence): void;
  step(label: string): void;
  until<T>(what: string, read: () => Promise<T | null>): Promise<T>;
}

const pollMs = 15_000;
const assignmentSkewMs = 300_000;
const retryable: readonly string[] = ['PROVIDER_ERROR', 'RATE_LIMITED'];
const failedStates: readonly AgentTaskState[] = ['failed', 'timed_out', 'cancelled', 'waiting_for_user'];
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

const proofNote = (id: string): PieceBrief => ({
  id, title: `Add the ${id} note`,
  scope: `Add the file proofs/${id}.md with one sentence saying that Software Factory created it. Change no other file.`,
  acceptanceChecks: [`proofs/${id}.md exists`],
});
const addLine = (id: string, line: string): Finding => ({
  severity: 'low', path: `proofs/${id}.md`, summary: `The note lacks the line "${line}".`,
  suggestion: `Add "${line}" as the last line of proofs/${id}.md.`,
});

async function fileSubIssue(probe: Probe, parentNumber: number, piece: PieceBrief): Promise<IssueRef> {
  const { github } = probe.ctx.ports;
  probe.step(`filing the ${piece.id} sub-issue`);
  const issue = await github.createIssue({
    title: piece.title, body: pieceIssueBody({ piece, parentNumber, marker: marker(probe.runId, `issue:${piece.id}`) }),
  });
  await github.addSubIssue(parentNumber, issue.id);
  return issue;
}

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

function proof(id: number, title: string, body: (probe: Probe, prior: Prior) => Promise<void>) {
  return {
    id, title,
    async run(ctx: ProofContext, prior: ProofReceipt[]): Promise<ProofReceipt> {
      const evidence: Evidence = {};
      let transientErrors = 0;
      let stage = 'starting';
      const deadline = ctx.now() + ctx.deadlineMs;
      const probe: Probe = {
        ctx, runId: ctx.newId(),
        note(values) {
          Object.assign(evidence, values);
        },
        step(label) {
          stage = label;
          ctx.log(`Proof ${id}: ${label}`);
        },
        async until<T>(what: string, read: () => Promise<T | null>) {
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
            if (ctx.now() >= deadline) throw new ProofFailure(`Timed out waiting for ${what}`);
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
  proof(5, 'GitHub-managed work through assignment and @copilot', async (probe) => {
    const { ctx } = probe;
    const { github, tasks } = ctx.ports;
    probe.step('creating a throwaway parent issue');
    const { number: parentNumber } = await github.createIssue(throwawayIssue);
    probe.note({ parentNumber });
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
      instructions: implementerInstructions({ piece, issueNumber: issue.number, parentNumber, planSummary }),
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
      findings: [addLine('proof-5', 'Revised after a comment.')], failingChecks: [],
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

  proof(10, 'Held workflow runs are approved and checks classified', async (probe, prior) => {
    const { github } = probe.ctx.ports;
    const prNumber = prior.findLast((receipt) => receipt.proof === 5)?.evidence['prNumber'];
    check(typeof prNumber === 'number', 'Proof 10 needs the pull request of Proof 5; run both in one command');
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
