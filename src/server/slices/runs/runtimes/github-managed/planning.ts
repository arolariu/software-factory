import Value from 'typebox/value';
import { VerifiedSource } from '../../../../../shared/slices/repo-connectors/schemas.js';
import type { PlanningBaseDto } from '../../../../../shared/slices/runs/schemas.js';
import { recordStalePlanningBase } from '../../../../core/telemetry/domain.js';
import { planProblemNote } from '../../instructions/plan-v2.js';
import { proceed, refusal } from '../../effects-runner.js';
import { isCopilotLogin, linkEvidence } from '../../evidence.js';
import type { Phase, PhaseContext } from '../../phase.js';
import { confirmPlanningAccess, refreshPlanningBase, requirePlanningAccess } from '../../planning-base.js';
import { verifiedSessionUrl } from '../../session-url.js';
import type { EffectKind, Plan, PullInfo, RunAttentionCode, RunRecord, RunState, SessionRecord } from '../../types.js';
import { progressOf, requestEffect, takeUpMs } from './copilot-sessions.js';
import { classifyChanges, documentPaths, readPlan } from './documents.js';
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
function hold(ctx: PhaseContext, code: RunAttentionCode, note: string | null): void {
  const run = ctx.store.run(ctx.run.id) as RunRecord;
  if (run.state === 'needs_attention' && run.attentionCode === code && run.attentionNote === note) return;
  ctx.store.transition(run.id, planningStates, 'needs_attention', { attentionCode: code, attentionNote: note });
}

// Ends the planner's request: its row is retired in the same step as the run is held.
function giveUp(ctx: PhaseContext, row: SessionRecord, code: RunAttentionCode, note: string | null, observedFailure = false): void {
  ctx.store.atomic(() => {
    retire(ctx, row, observedFailure ? 'failure' : undefined);
    hold(ctx, code, note);
  });
}

// Reserves the planner's assignment of Copilot to the parent issue, its request while the run has no pull request.
function assignment(ctx: PhaseContext, subject: string): SessionRecord {
  return reserve(ctx, {
    role: 'planner', pieceId: null, subject, model: ctx.run.planner.model, headSha: null,
  });
}

async function assignmentBase(ctx: PhaseContext): Promise<PlanningBaseDto | null> {
  const result = await refreshPlanningBase(ctx);
  if (!result) return null;
  if (result.kind === 'fresh') return { ...result.source, quality: 'fresh', source: 'cache', reason: null };
  if (result.kind === 'stale') return { ...result.source, quality: 'stale', source: 'cache', reason: result.reason };
  const branch = ctx.run.defaultBranch;
  const tip = await ctx.ports.github.branch(branch);
  requirePlanningAccess(ctx);
  const source = { branch, sha: tip?.sha, verifiedAt: ctx.now() };
  if (!Value.Check(VerifiedSource, source)) {
    hold(ctx, 'PLANNING_FAILED', 'Could not verify the default branch on GitHub. Check the branch and retry planning.');
    return null;
  }
  return { ...source, quality: 'fresh', source: 'origin', reason: result.reason };
}

async function prepareAssignment(ctx: PhaseContext, subject: string, unassign: string) {
  const { effects, ports, run } = ctx;
  // An attempted effect can only be settled by its ledger. Do not refresh, or remove our own assignment.
  if (effects.attempted(ctx, 'assign_copilot', subject)) return { remove: false };
  const removing = effects.attempted(ctx, 'unassign_copilot', unassign);
  if (removing && effects.confirmedAt(ctx, 'unassign_copilot', unassign) === null) return { remove: true };
  const base = ports.planning ? await assignmentBase(ctx) : undefined;
  if (base === null) return;
  const issue = !removing || base ? await ports.github.issue(run.parentIssueNumber) : null;
  if (base) {
    await confirmPlanningAccess(ctx);
    if (issue?.state !== 'open') {
      hold(ctx, 'PLANNING_FAILED', 'The parent issue is missing or closed. Check the issue on GitHub and retry planning.');
      return;
    }
  }
  return { base, remove: removing || issue?.assigneeLogins.some(isCopilotLogin) };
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
async function assign(ctx: PhaseContext, pending?: SessionRecord): Promise<void> {
  const { run, ports: { github } } = ctx;
  const subject = pending?.pendingTurnId ?? `assign:plan:${plannerRows(ctx) + 1}`;
  const rendered = renderGitHubInstruction({
    pass: 'planner_assignment',
    issueNumber: run.parentIssueNumber,
    baseBranch: run.defaultBranch,
    visualEvidence: ctx.visualEvidenceEnabled !== false,
    customInstructions: run.customInstructions,
  });
  if (!rendered.ok) {
    giveUp(ctx, pending ?? assignment(ctx, subject), 'PLANNING_FAILED', instructionTooLarge);
    return;
  }
  const unassign = subject.replace('assign:', 'unassign:');
  const prepared = await prepareAssignment(ctx, subject, unassign);
  if (!prepared) return;
  if (prepared.base) requirePlanningAccess(ctx);
  const row = pending ?? assignment(ctx, subject);
  if (prepared.remove) {
    const unassigned = await performed(ctx, row, 'unassign_copilot', unassign, async () => {
      await github.unassignCopilot(run.parentIssueNumber);
      return 'unassigned';
    });
    if (!unassigned) return;
    if (prepared.base) await confirmPlanningAccess(ctx);
  }
  if (prepared.base) {
    requirePlanningAccess(ctx);
    ctx.store.setPlanningBase(run, prepared.base);
    requirePlanningAccess(ctx);
  }
  await performed(ctx, row, 'assign_copilot', subject, async () => {
    if (prepared.base?.quality === 'stale') recordStalePlanningBase();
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
  if (read.ok && !ctx.effects.attempted(ctx, 'post_comment', subject)) return accept(ctx, pull, read.plan);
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
        recordHead(ctx, pull);
        store.updateSession(row.id, { sessionId: task.id, sessionUrl });
      });
      return { row: { ...row, sessionId: task.id, sessionUrl }, pull };
    }
  }
  return null;
}

// The plan becomes the next revision, read at the head, with how many files outside the plan documents the pull request
// changes. The planner's request ends, if it has a row, and the run awaits approval.
async function accept(ctx: PhaseContext, pull: PullInfo, plan: Plan): Promise<void> {
  const { run, store } = ctx;
  const { files } = await ctx.ports.github.pullFiles(pull.number);
  const outsideFiles = classifyChanges(files, run.parentIssueNumber).other.length;
  store.atomic(() => {
    store.appendRevision(run.id, plan, { headSha: pull.headSha, outsideFiles });
    recordHead(ctx, pull);
    const row = store.activeSession(run.id, 'planner', null);
    if (row !== undefined) retire(ctx, row);
    store.transition(run.id, planningStates, 'awaiting_approval', cleared);
  });
}

// Whether plan.md changed since the last revision was read (falling back to the request row's head when no revision has one).
// Comparing from the last revision lets a retry accept a plan that a late session already updated. A comparison that GitHub
// can't list in full can't tell, so it doesn't hold the plan back.
async function planChanged(ctx: PhaseContext, row: SessionRecord, pull: PullInfo): Promise<boolean> {
  const base = ctx.store.revisions(ctx.run.id).at(-1)?.headSha ?? (row.headSha as string);
  const { files, complete } = await ctx.ports.github.compare(base, pull.headSha);
  const { plan } = documentPaths(ctx.run.parentIssueNumber);
  return !complete || files.some(({ path, previousPath }) => path === plan || previousPath === plan);
}

// Reads the plan at the head once the request's session ended. A revise request whose session left plan.md as it was gives no
// revision. A missing or invalid plan gets one request to fix it, asked for at once; a second problem holds the run. Once the
// run is planning with its correction used, nextMention asks for the fix while it waits to be posted.
async function conclude(ctx: PhaseContext, row: SessionRecord, pull: PullInfo): Promise<void> {
  const { store } = ctx;
  const run = store.run(ctx.run.id) as RunRecord;
  if ((row.pendingTurnId as string).startsWith('mention:revise:') && !(await planChanged(ctx, row, pull))) {
    return giveUp(ctx, row, 'PLAN_UNCHANGED', null);
  }
  const read = await readPlan(ctx, pull.headSha);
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
  if (progress.kind === 'failed') return giveUp(ctx, row, 'PLANNING_FAILED', progress.note, true);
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
  const watched = await watchPull(ctx);
  if (watched.status === 'settled') return;
  const pull = watched.status === 'open' ? watched.pull : null;
  const row = ctx.store.activeSession(ctx.run.id, 'planner', null);
  if (row === undefined) return pull === null ? assign(ctx) : ask(ctx, pull, nextMention(ctx));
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
