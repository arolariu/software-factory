import { planProblemNote } from '../../instructions/plan-v2.js';
import { proceed, refusal } from '../../effects-runner.js';
import { isCopilotLogin, linkEvidence } from '../../evidence.js';
import type { Phase, PhaseContext } from '../../phase.js';
import { canStartPlanner, comparePlanRevision, holdHandoff, planBase, verifyPlanDiff } from '../../phase-handoffs.js';
import { verifiedSessionUrl } from '../../session-url.js';
import type { EffectKind, Plan, PullInfo, RunRecord, RunState, SessionRecord } from '../../types.js';
import { progressOf, requestEffect, takeUpMs } from './copilot-sessions.js';
import { readPlan } from './documents.js';
import { renderGitHubInstruction, type GitHubInstructionSpec } from './instructions.js';
import { mention, reserve, retire } from './mentions.js';
import { recordHead, watchPull } from './pull.js';

// A planner waiting for the requester leaves its run in needs_attention, where planning still follows it.
const planningStates: readonly RunState[] = ['planning', 'needs_attention'];
const cleared = { attentionCode: null, attentionNote: null } as const;
// GitHub's clock may run behind ours, so discovery lists the requester's tasks from this long before the request's row.
const discoveryWindowMs = 300_000;
const pullNotFound = "Copilot's pull request wasn't found.";
const instructionTooLarge = 'Planning instructions exceed the size limit.';

// The planner's attempts so far: each request of the planner has a row of its own.
const plannerRows = ({ run, store }: PhaseContext) => store.sessions(run.id).filter(({ role }) => role === 'planner').length;

// Holds the run on the requester. A run already held for the same reason stays as it is: no transition, no activity row.
function hold(ctx: PhaseContext, code: string, note: string | null): void {
  const run = ctx.store.run(ctx.run.id) as RunRecord;
  if (run.state === 'needs_attention' && run.attentionCode === code && run.attentionNote === note) return;
  ctx.store.transition(run.id, planningStates, 'needs_attention', { attentionCode: code, attentionNote: note });
}

// Ends the planner's request: its row is retired in the same step as the run is held.
function giveUp(ctx: PhaseContext, row: SessionRecord, code: string, note: string | null, observedFailure = false): void {
  ctx.store.atomic(() => {
    retire(ctx, row, observedFailure ? 'failure' : undefined);
    hold(ctx, code, note);
  });
}

// Reserves the planner's assignment of Copilot to the parent issue, its request while the run has no pull request.
async function assignment(ctx: PhaseContext): Promise<void> {
  const base = await ctx.ports.github.branch(ctx.run.defaultBranch);
  if (!base) return hold(ctx, 'PLANNING_FAILED', 'The repository default branch could not be read.');
  if (ctx.store.run(ctx.run.id)?.state !== 'planning') return;
  return assign(ctx, reserve(ctx, {
    role: 'planner', pieceId: null, subject: `assign:plan:${plannerRows(ctx) + 1}`, model: ctx.run.planner.model, headSha: base.sha,
  }));
}

// The subject of the planner's next mention on the pull request, numbered by its attempt: a fix of the plan once it was found
// missing or invalid, a revision with the requester's feedback, or the plan written again. mention() reserves a row only once
// it posts, so waiting for a running session leaves no row.
function nextMention(ctx: PhaseContext): string {
  const { planCorrectionUsed, pendingFeedback } = ctx.run;
  const k = plannerRows(ctx) + 1;
  if (planCorrectionUsed) return `mention:plan-fix:${k}`;
  return pendingFeedback?.trim() ? `mention:revise:${k}` : `mention:replan:${k}`;
}

// Performs an effect of the assignment and reports whether it confirmed. A refused one ends the request and holds the run.
async function performed(ctx: PhaseContext, row: SessionRecord, kind: EffectKind, subject: string,
  act: () => Promise<string>): Promise<boolean> {
  const result = await ctx.effects.perform(ctx, { pieceId: null, kind, subject }, act);
  if (result.status !== 'failed') return proceed(ctx, result) !== null;
  giveUp(ctx, row, 'PLANNING_FAILED', refusal({ kind, subject, pieceId: null }, result.code));
  return false;
}

// Assigns Copilot to the parent issue with the planner's instructions and model. Copilot already assigned there starts no new
// task, so it is unassigned first, but never once the run's own assignment was attempted: that may have landed.
async function assign(ctx: PhaseContext, row: SessionRecord): Promise<void> {
  const { run, effects, ports: { github } } = ctx;
  const rendered = renderGitHubInstruction({
    pass: 'planner_assignment',
    issueNumber: run.parentIssueNumber,
    baseBranch: run.defaultBranch,
    visualEvidence: ctx.visualEvidenceEnabled !== false,
    customInstructions: run.customInstructions,
  });
  if (!rendered.ok) {
    giveUp(ctx, row, 'PLANNING_FAILED', instructionTooLarge);
    return;
  }
  const subject = row.pendingTurnId as string;
  const unassign = subject.replace('assign:', 'unassign:');
  const assigned = async () =>
    (await github.issue(run.parentIssueNumber))?.assigneeLogins.some((login) => isCopilotLogin(login)) === true;
  if (!effects.attempted(ctx, 'assign_copilot', subject) &&
    (effects.attempted(ctx, 'unassign_copilot', unassign) || await assigned())) {
    const unassigned = await performed(ctx, row, 'unassign_copilot', unassign, async () => {
      await github.unassignCopilot(run.parentIssueNumber);
      return 'unassigned';
    });
    if (!unassigned) return;
  }
  await performed(ctx, row, 'assign_copilot', subject, async () => {
    await github.assignCopilot(run.parentIssueNumber, {
      baseBranch: run.defaultBranch,
      instructions: rendered.text,
      model: row.model,
    });
    return 'copilot';
  });
}

// Posts a planner mention on the pull request. A refused one, whose row mention() retires, holds the run.
async function post(ctx: PhaseContext, pull: PullInfo, subject: string, body: string): Promise<void> {
  const posted = await mention(ctx, pull, { role: 'planner', pieceId: null, subject, body });
  if (posted.status === 'failed') hold(ctx, 'PLANNING_FAILED', posted.note);
}

async function postSpec(ctx: PhaseContext, pull: PullInfo, subject: string, spec: GitHubInstructionSpec): Promise<void> {
  const rendered = renderGitHubInstruction(spec);
  if (!rendered.ok) {
    const active = ctx.store.activeSession(ctx.run.id, 'planner', null);
    if (active !== undefined) giveUp(ctx, active, 'PLANNING_FAILED', instructionTooLarge);
    else hold(ctx, 'PLANNING_FAILED', instructionTooLarge);
    return;
  }
  await post(ctx, pull, subject, rendered.text);
}

// Asks Copilot on the pull request, with the mention's body built afresh each time. A plan fix names the problem with the plan
// at the head. A plan that reads valid there by now needs no fix while the request was never attempted; once it was, the
// ledger never posts it again, so any problem's body will do.
async function ask(ctx: PhaseContext, pull: PullInfo, subject: string): Promise<void> {
  const { run } = ctx;
  const issueNumber = run.parentIssueNumber;
  const visualEvidence = ctx.visualEvidenceEnabled !== false;
  const feedback = run.pendingFeedback?.trim() ?? '';
  if (subject.startsWith('mention:revise:') && feedback.length > 0) {
    return postSpec(ctx, pull, subject, {
      pass: 'planner_revise',
      issueNumber,
      baseBranch: run.defaultBranch,
      keepDraft: pull.draft,
      visualEvidence,
      feedback,
      customInstructions: run.customInstructions,
    });
  }
  if (subject.startsWith('mention:replan:') || subject.startsWith('mention:revise:')) {
    return postSpec(ctx, pull, subject, {
      pass: 'planner_replan',
      issueNumber,
      baseBranch: run.defaultBranch,
      keepDraft: pull.draft,
      visualEvidence,
      customInstructions: run.customInstructions,
    });
  }
  const read = await readPlan(ctx, pull.headSha);
  if (read.ok && !ctx.effects.attempted(ctx, 'post_comment', subject)) {
    const row = ctx.store.activeSession(run.id, 'planner', null);
    if (await checked(ctx, pull, row, true)) accept(ctx, pull, read.plan);
    return;
  }
  await postSpec(ctx, pull, subject, {
    pass: 'planner_fix',
    issueNumber,
    baseBranch: run.defaultBranch,
    keepDraft: pull.draft,
    visualEvidence,
    problem: read.ok ? 'PLAN_FILE_MISSING' : read.problem,
    diagnostics: read.ok ? [] : read.diagnostics,
    customInstructions: run.customInstructions,
  });
}

// The pull request that Copilot opened for the assignment: among the requester's tasks listed since the request's row that the
// run doesn't know yet, newest first, the first open pull request that is evidence for the parent issue. A pull request that
// any run of the repository recorded is never adopted: an earlier run's stays open for the developer, and its task may still
// be listed. The pull request is recorded on the run, and its task on the row.
async function discover(ctx: PhaseContext, row: SessionRecord): Promise<{ row: SessionRecord; pull: PullInfo } | null> {
  const { run, store, ports: { github, tasks } } = ctx;
  const known = new Set(store.sessions(run.id).map(({ sessionId }) => sessionId));
  const recorded = new Set(store.recordedPulls(run.repoId));
  const listed = await tasks.tasksSince(run.requesterGithubId, row.createdAt - discoveryWindowMs);
  const expected = { issueNumber: run.parentIssueNumber, repoId: run.providerRepoId, requesterId: run.requesterGithubId };
  for (const task of listed.filter(({ id }) => !known.has(id)).sort((a, b) => b.createdAt - a.createdAt)) {
    for (const number of task.pullNumbers.filter((candidate) => !recorded.has(candidate))) {
      const pull = await github.pull(number);
      if (pull === null || pull.state === 'closed') continue;
      if (!linkEvidence({ task, pull, closing: await github.closingIssueNumbers(number), expected }).linked) continue;
      const sessionUrl = verifiedSessionUrl(run, { sessionId: task.id, sessionUrl: task.url });
      store.atomic(() => {
        store.setPull(run.id, {
          number: pull.number, url: pull.url, headSha: pull.headSha, draft: pull.draft,
        });
        store.updateSession(row.id, { sessionId: task.id, sessionUrl });
      });
      return { row: { ...row, sessionId: task.id, sessionUrl }, pull };
    }
  }
  return null;
}

function accept(ctx: PhaseContext, pull: PullInfo, plan: Plan): void {
  const { run, store } = ctx;
  store.atomic(() => {
    store.appendRevision(run.id, plan, { headSha: pull.headSha, outsideFiles: 0 });
    recordHead(ctx, pull);
    const row = store.activeSession(run.id, 'planner', null);
    if (row !== undefined) retire(ctx, row);
    store.transition(run.id, planningStates, 'awaiting_approval', cleared);
  });
}

async function checked(ctx: PhaseContext, pull: PullInfo, row: SessionRecord | undefined, valid: boolean): Promise<boolean> {
  const { store, run, ports: { github } } = ctx;
  const subject = row?.pendingTurnId ?? '';
  const pass = subject.startsWith('assign:') ? 'planner_assignment' : subject.startsWith('mention:revise:')
    ? 'planner_revise' : subject.startsWith('mention:replan:') ? 'planner_replan' : 'planner_fix';
  const baseSha = planBase(ctx);
  const latest = store.revisions(run.id).at(-1);
  const revision = valid && latest ? await comparePlanRevision(github, run.parentIssueNumber, latest.headSha, pull.headSha) : null;
  const proposal = await verifyPlanDiff(github, run, pull, baseSha);
  const current = store.run(run.id);
  if (!current || !planningStates.includes(current.state) || current.ownershipEpoch !== run.ownershipEpoch || current.syncMode !== 'owned') return false;
  const rejected = [revision, proposal].find((result) => result?.kind === 'outside' || result?.kind === 'incomplete');
  if (rejected) {
    holdHandoff(ctx, rejected, { pass, pull, baseSha, startSha: row?.headSha ?? latest?.headSha ?? null, ...(row && { row }) });
    return false;
  }
  if (valid && (revision?.kind === 'empty' || proposal.kind === 'empty')) {
    if (row) giveUp(ctx, row, 'PLAN_UNCHANGED', null);
    else hold(ctx, 'PLAN_UNCHANGED', null);
    return false;
  }
  return true;
}

// Reads the plan at the head once the request's session ended. A revise request whose session left plan.md as it was gives no
// revision. A missing or invalid plan gets one request to fix it, asked for at once; a second problem holds the run. Once the
// run is planning with its correction used, nextMention asks for the fix while it waits to be posted.
async function conclude(ctx: PhaseContext, row: SessionRecord, pull: PullInfo): Promise<void> {
  const { store } = ctx;
  const run = store.run(ctx.run.id) as RunRecord;
  const read = await readPlan(ctx, pull.headSha);
  if (!await checked(ctx, pull, row, read.ok)) return;
  if (read.ok) return accept(ctx, pull, read.plan);
  if (run.planCorrectionUsed) return giveUp(ctx, row, 'PLAN_INVALID', planProblemNote(read.problem, read.diagnostics));
  const rendered = renderGitHubInstruction({
    pass: 'planner_fix',
    issueNumber: run.parentIssueNumber,
    baseBranch: run.defaultBranch,
    keepDraft: pull.draft,
    visualEvidence: ctx.visualEvidenceEnabled !== false,
    problem: read.problem,
    diagnostics: read.diagnostics,
    customInstructions: run.customInstructions,
  });
  if (!rendered.ok) return giveUp(ctx, row, 'PLANNING_FAILED', instructionTooLarge);
  const subject = `mention:plan-fix:${plannerRows(ctx) + 1}`;
  store.atomic(() => {
    retire(ctx, row);
    store.transition(run.id, planningStates, 'planning', { ...cleared, planCorrectionUsed: true });
  });
  await post(ctx, pull, subject, rendered.text);
}

// Follows the session that took the planner's confirmed request up.
async function follow(ctx: PhaseContext, row: SessionRecord, pull: PullInfo): Promise<void> {
  const progress = await progressOf(ctx, row, pull);
  if (progress.kind === 'agent_waiting') return hold(ctx, 'PLANNER_WAITING', null);
  if (progress.kind === 'failed') {
    if (await checked(ctx, pull, row, false)) giveUp(ctx, row, 'PLANNING_FAILED', progress.note, true);
    return;
  }
  if (progress.kind === 'ended') return conclude(ctx, row, pull);
  // The session works, or waits to be taken up: a run held while it waited for the requester plans again.
  const run = ctx.store.run(ctx.run.id) as RunRecord;
  if (run.state === 'needs_attention' && run.attentionCode === 'PLANNER_WAITING') {
    ctx.store.transition(run.id, ['needs_attention'], 'planning', cleared);
  }
}

/**
 * Plans a GitHub-managed run in Copilot's pull request. Copilot, assigned to the parent issue, opens the pull request and
 * commits the plan documents to it; later requests are @copilot mentions there. A request repeats each tick until its own
 * effect is confirmed, and its session is then followed until Factory reads plan.md at the pull request's head.
 */
export const githubPlanning: Phase = async (ctx) => {
  if (ctx.store.scopeHold(ctx.run.id)) return;
  const watched = await watchPull(ctx);
  if (watched.status === 'settled') return;
  const pull = watched.status === 'open' ? watched.pull : null;
  const row = ctx.store.activeSession(ctx.run.id, 'planner', null);
  if (row === undefined) {
    if (!canStartPlanner(ctx, pull)) return;
    return pull === null ? assignment(ctx) : ask(ctx, pull, nextMention(ctx));
  }
  const subject = row.pendingTurnId as string;
  const { kind } = requestEffect(subject);
  const requestedAt = ctx.effects.confirmedAt(ctx, kind, subject);
  if (requestedAt === null) {
    // A mention's row is only ever reserved once the run has its pull request.
    return kind === 'assign_copilot' ? assign(ctx, row) : ask(ctx, pull as PullInfo, subject);
  }
  if (pull !== null) return follow(ctx, row, pull);
  const found = await discover(ctx, row);
  if (found !== null) return follow(ctx, found.row, found.pull);
  if (ctx.now() - requestedAt >= takeUpMs) giveUp(ctx, row, 'PLANNING_FAILED', pullNotFound);
};
