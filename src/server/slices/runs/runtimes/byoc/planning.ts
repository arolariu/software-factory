import { ApiFailure } from '../../../../core/http/problems.js';
import {
  planProblemNote,
  type PlanDocumentProblem,
} from '../../instructions/plan-v2.js';
import { proceed, refusal } from '../../effects-runner.js';
import { renderLocalInstruction, type LocalInstructionSpec } from '../factory-managed/instructions/builders.js';
import { classifyChanges, documentPaths } from '../github-managed/documents.js';
import { marker, neutralizeGitHubText } from '../../instructions/shared-instructions.js';
import type { LocalPassKind, PullInfo, RunRecord, RunState, SessionRecord } from '../../types.js';
import {
  appendByocToolGuidance,
  BYOC_LEASE_TIMEOUT_SECS,
  byocBranchName,
  clipNote,
  effectiveByocPhaseCtx,
  formatForbiddenPathsNote,
  pullMarkerSubject,
  pullSubject,
  recordByocHead,
  recordByocValidationFailure,
  retireByocSession,
  type ByocPhaseContext,
  type InstructionPin,
} from './context.js';
import { readPlanDocumentsFromGitHub, validatePushedCompare } from './github-validator.js';
import { watchByocPull } from './watch.js';

const planningStates: readonly RunState[] = ['planning', 'needs_attention'];
const cleared = { attentionCode: null, attentionNote: null } as const;
const instructionTooLarge = 'Planning instructions exceed the size limit.';
const interruptedNote = 'The BYOC planning session was interrupted before completion.';
const missingIssueNote = 'The parent issue could not be found.';
const missingBaseBranchNote = 'The repository default branch could not be read.';

function hold(ctx: ByocPhaseContext, code: string, note: string | null): void {
  const bounded = note === null ? null : clipNote(note);
  const run = ctx.store.run(ctx.run.id) as RunRecord;
  if (run.state === 'needs_attention' && run.attentionCode === code && run.attentionNote === bounded) return;
  ctx.store.transition(run.id, planningStates, 'needs_attention', { attentionCode: code, attentionNote: bounded });
}

function giveUp(ctx: ByocPhaseContext, row: SessionRecord, code: string, note: string | null): void {
  ctx.store.atomic(() => {
    retireByocSession(ctx, row);
    hold(ctx, code, note);
  });
}

function plannerCommitMessage(passKind: LocalPassKind, issueNumber: number): string {
  switch (passKind) {
    case 'planner_revise':
      return `docs(plan): revise plan for issue #${issueNumber}`;
    case 'planner_fix':
      return `docs(plan): fix plan documents for issue #${issueNumber}`;
    case 'planner_replan':
      return `docs(plan): replan issue #${issueNumber}`;
    default:
      return `docs(plan): create plan for issue #${issueNumber}`;
  }
}

function plannerPromptSummary(passKind: LocalPassKind, issueNumber: number): string {
  switch (passKind) {
    case 'planner_revise':
      return `Revise implementation plan for issue #${issueNumber}`;
    case 'planner_fix':
      return `Fix plan documents for issue #${issueNumber}`;
    case 'planner_replan':
      return `Replan issue #${issueNumber}`;
    default:
      return `Create implementation plan and ADR for issue #${issueNumber}`;
  }
}

function buildPullBody(run: RunRecord, planSummary: string, branchName: string): string {
  const summary = neutralizeGitHubText(planSummary.trim());
  const tag = marker(run.id, pullMarkerSubject(branchName));
  return [
    `Closes #${run.parentIssueNumber}`,
    '',
    '## Summary',
    '',
    summary,
    '',
    tag,
  ].join('\n');
}

function byocPlanProblemNote(
  problem: PlanDocumentProblem,
  diagnostics: Parameters<typeof planProblemNote>[1],
  planDir: string,
): string {
  const base = planProblemNote(problem, diagnostics);
  if (problem === 'PLAN_FILE_MISSING') {
    return base.replace('The pull request has no plan.md.', `The BYOC planner did not produce ${planDir}/plan.md.`);
  }
  if (problem === 'ADR_FILE_MISSING') {
    return base.replace('The pull request has no adr.md.', `The BYOC planner did not produce ${planDir}/adr.md.`);
  }
  return base;
}

function launchPlannerLease(
  ctx: ByocPhaseContext,
  input: {
    passKind: 'planner_initial' | 'planner_revise' | 'planner_fix' | 'planner_replan';
    branchName: string;
    baseSha: string;
    turnBaseSha: string;
    expectedHeadSha: string | null;
    headMustExist: boolean;
    allowedWritePrefixes: string[];
    prompt: string;
    pin: InstructionPin;
    retirePrevious?: SessionRecord;
    markCorrectionUsed?: boolean;
  },
): void {
  const launched = ctx.store.atomic(() => {
    const current = ctx.store.run(ctx.run.id);
    if (!current || !planningStates.includes(current.state) || !current.runnerId) return null;
    if (input.retirePrevious !== undefined) {
      retireByocSession(ctx, input.retirePrevious);
    }
    if (input.markCorrectionUsed) {
      ctx.store.transition(current.id, planningStates, 'planning', { ...cleared, planCorrectionUsed: true });
    }
    const created = ctx.store.addSession({
      runId: current.id,
      pieceId: null,
      role: 'planner',
      workMode: 'byoc',
      model: current.planner.model,
      modelSource: 'configured',
      reasoningEffort: current.planner.reasoningEffort,
      sessionId: null,
      headSha: input.turnBaseSha,
      pendingTurnId: input.passKind,
    });
    const promptSummary = plannerPromptSummary(input.passKind, current.parentIssueNumber);
    ctx.store.addLocalTurn({
      sessionRowId: created.id,
      runId: current.id,
      passKind: input.passKind,
      baseSha: input.turnBaseSha,
      promptSummary,
    });
    return { session: created, run: current };
  });

  if (launched === null) return;

  ctx.byoc.enqueueLease({
    runId: launched.run.id,
    sessionRowId: launched.session.id,
    runnerId: launched.run.runnerId as string,
    role: 'planner',
    passKind: input.passKind,
    offer: {
      repoUrl: ctx.remoteUrl,
      defaultBranch: launched.run.defaultBranch,
      branchName: input.branchName,
      baseSha: input.baseSha,
      expectedHeadSha: input.expectedHeadSha,
      headMustExist: input.headMustExist,
      allowedWritePrefixes: input.allowedWritePrefixes,
      model: launched.run.planner.model,
      reasoningEffort: launched.run.planner.reasoningEffort ?? '',
      instructions: '',
      prompt: appendByocToolGuidance(input.prompt, 'planner', input.allowedWritePrefixes),
      loadoutDigest: input.pin.digest,
      author: ctx.author,
      commitMessage: plannerCommitMessage(input.passKind, launched.run.parentIssueNumber),
      pushBranch: true,
      timeoutSecs: ctx.timeoutSecs ?? BYOC_LEASE_TIMEOUT_SECS,
    },
  });
}

async function startPlanningLease(ctx: ByocPhaseContext): Promise<void> {
  const run = ctx.store.run(ctx.run.id) as RunRecord;
  const branchName = byocBranchName(run.parentIssueNumber, run.id);
  const paths = documentPaths(run.parentIssueNumber);
  const allowedWritePrefixes = [`${paths.directory}/`];

  const [defaultBranchInfo, existingBranch] = await Promise.all([
    ctx.github.branch(run.defaultBranch),
    ctx.github.branch(branchName),
  ]);
  if (defaultBranchInfo === null) {
    hold(ctx, 'PLANNING_FAILED', missingBaseBranchNote);
    return;
  }

  const headMustExist = run.pull !== null || existingBranch !== null;
  const expectedHeadSha = run.pull?.headSha ?? existingBranch?.sha ?? null;
  const turnBaseSha = expectedHeadSha ?? defaultBranchInfo.sha;

  let passKind: 'planner_initial' | 'planner_revise' | 'planner_replan';
  let spec: LocalInstructionSpec;

  if (run.pull === null) {
    passKind = 'planner_initial';
    const issue = await ctx.github.issue(run.parentIssueNumber);
    if (issue === null) {
      hold(ctx, 'PLANNING_FAILED', missingIssueNote);
      return;
    }
    const requesterComments = await ctx.github.requesterComments(run.parentIssueNumber, run.requesterLogin);
    spec = {
      pass: 'planner_initial',
      issueNumber: run.parentIssueNumber,
      baseBranch: run.defaultBranch,
      repository: `${run.repoOwner}/${run.repoName}`,
      workspacePath: null,
      issue: {
        title: issue.title,
        body: issue.body,
        ...(issue.labels !== undefined && { labels: issue.labels }),
      },
      requesterComments,
      visualEvidence: false,
      customInstructions: run.customInstructions,
    };
  } else if (run.pendingFeedback?.trim()) {
    passKind = 'planner_revise';
    spec = {
      pass: 'planner_revise',
      issueNumber: run.parentIssueNumber,
      baseBranch: run.defaultBranch,
      workspacePath: null,
      feedback: run.pendingFeedback.trim(),
      visualEvidence: false,
      customInstructions: run.customInstructions,
    };
  } else {
    passKind = 'planner_replan';
    spec = {
      pass: 'planner_replan',
      issueNumber: run.parentIssueNumber,
      baseBranch: run.defaultBranch,
      workspacePath: null,
      visualEvidence: false,
      customInstructions: run.customInstructions,
    };
  }

  const pin = ctx.instructionPin(run.id, 'planner');
  const rendered = renderLocalInstruction(spec);
  if (!rendered.ok) {
    hold(ctx, 'PLANNING_FAILED', instructionTooLarge);
    return;
  }

  launchPlannerLease(ctx, {
    passKind,
    pin,
    branchName,
    baseSha: defaultBranchInfo.sha,
    turnBaseSha,
    expectedHeadSha,
    headMustExist,
    allowedWritePrefixes,
    prompt: rendered.text,
  });
}

/** Advances BYOC initial planning, revision, and plan-fix leases. */
export async function byocPlanning(ctx: ByocPhaseContext): Promise<void> {
  if (ctx.run.pull !== null) {
    const watched = await watchByocPull(ctx);
    if (watched.status !== 'open') return;
  }

  const planner = ctx.store.activeSession(ctx.run.id, 'planner', null);
  if (planner === undefined) {
    await startPlanningLease(ctx);
    return;
  }

  const turn = ctx.store.localTurn(planner.id);
  if (turn === undefined) {
    retireByocSession(ctx, planner);
    return;
  }

  const activeLease = ctx.byoc.getActiveLeaseForSession(planner.id);

  if (turn.status === 'queued' || turn.status === 'running') {
    if (activeLease !== null) return;
    ctx.store.atomic(() => {
      ctx.store.updateLocalTurn(planner.id, {
        status: 'failed',
        errorCode: 'BYOC_SESSION_INTERRUPTED',
        errorNote: interruptedNote,
        endedAt: ctx.now(),
      });
      retireByocSession(ctx, planner);
      hold(ctx, 'PLANNING_FAILED', interruptedNote);
    });
    return;
  }

  if (turn.status === 'failed' || turn.status === 'timed_out' || turn.status === 'aborted') {
    const code = turn.status === 'timed_out' || turn.errorCode === 'LOCAL_SESSION_TIMEOUT'
      ? 'LOCAL_SESSION_TIMEOUT'
      : 'PLANNING_FAILED';
    giveUp(ctx, planner, code, turn.errorNote);
    return;
  }

  const run = ctx.store.run(ctx.run.id) as RunRecord;
  const branchName = byocBranchName(run.parentIssueNumber, run.id);
  const paths = documentPaths(run.parentIssueNumber);
  const allowedWritePrefixes = [`${paths.directory}/`];

  const resultSha = turn.resultSha;
  if (resultSha === null || resultSha === turn.baseSha) {
    recordByocValidationFailure(ctx, planner.id, {
      code: 'PLAN_UNCHANGED',
      summary: 'BYOC planner produced no pushed changes.',
    });
    giveUp(ctx, planner, 'PLAN_UNCHANGED', null);
    return;
  }

  const valid = await validatePushedCompare(ctx.github, turn.baseSha, resultSha, allowedWritePrefixes);
  if (!valid.ok) {
    const note = valid.code === 'FORBIDDEN_PATH_MODIFIED'
      ? formatForbiddenPathsNote(valid.code, valid.paths)
      : 'GitHub compare could not list all changed files for the planner push.';
    recordByocValidationFailure(ctx, planner.id, { code: valid.code, summary: note });
    giveUp(ctx, planner, 'PLANNING_FAILED', note);
    return;
  }

  const parsed = await readPlanDocumentsFromGitHub(ctx.github, run.parentIssueNumber, resultSha);
  if (!parsed.ok) {
    const note = byocPlanProblemNote(parsed.problem, parsed.diagnostics, paths.directory);
    const detail = parsed.diagnostics.map((d) => `${d.code} (${d.path}): ${d.message}`).join('\n');
    recordByocValidationFailure(ctx, planner.id, {
      code: 'PLAN_INVALID',
      summary: note,
      detail: detail || null,
    });
    if (!run.planCorrectionUsed) {
      const defaultBranchInfo = await ctx.github.branch(run.defaultBranch);
      if (defaultBranchInfo === null) {
        giveUp(ctx, planner, 'PLANNING_FAILED', missingBaseBranchNote);
        return;
      }
      const pin = ctx.instructionPin(run.id, 'planner');
      const fixRendered = renderLocalInstruction({
        pass: 'planner_fix',
        issueNumber: run.parentIssueNumber,
        baseBranch: run.defaultBranch,
        workspacePath: null,
        problem: parsed.problem,
        diagnostics: parsed.diagnostics,
        visualEvidence: false,
        customInstructions: run.customInstructions,
      });
      if (!fixRendered.ok) {
        giveUp(ctx, planner, 'PLANNING_FAILED', instructionTooLarge);
        return;
      }
      launchPlannerLease(ctx, {
        passKind: 'planner_fix',
        pin,
        branchName,
        baseSha: defaultBranchInfo.sha,
        turnBaseSha: resultSha,
        expectedHeadSha: resultSha,
        headMustExist: true,
        allowedWritePrefixes,
        prompt: fixRendered.text,
        retirePrevious: planner,
        markCorrectionUsed: true,
      });
      return;
    }
    giveUp(ctx, planner, 'PLAN_INVALID', note);
    return;
  }

  const phaseCtx = effectiveByocPhaseCtx(ctx);
  let pull: PullInfo;
  if (run.pull === null) {
    const pullSubj = pullSubject(branchName);
    const createResult = await ctx.effects.perform(
      phaseCtx,
      { pieceId: null, kind: 'create_pull', subject: pullSubj },
      async () => {
        const created = await ctx.github.createPull({
          title: neutralizeGitHubText(run.title),
          body: buildPullBody(run, parsed.plan.summary, branchName),
          head: branchName,
          base: run.defaultBranch,
          draft: true,
        });
        return String(created.number);
      },
    );
    if (createResult.status === 'failed') {
      giveUp(ctx, planner, 'PLANNING_FAILED', refusal({ pieceId: null, kind: 'create_pull', subject: pullSubj }, createResult.code));
      return;
    }
    const prNumberRef = proceed(phaseCtx, createResult);
    if (prNumberRef === null) return;

    const fetched = await ctx.github.pull(Number(prNumberRef));
    if (fetched === null) throw new ApiFailure('PROVIDER_ERROR');
    pull = fetched;
  } else {
    const fetched = await ctx.github.pull(run.pull.number);
    if (fetched === null) throw new ApiFailure('PROVIDER_ERROR');
    pull = fetched;
  }

  const outsideFiles = classifyChanges(valid.files, run.parentIssueNumber).other.length;

  ctx.store.atomic(() => {
    ctx.store.appendRevision(run.id, parsed.plan, { headSha: resultSha, outsideFiles });
    recordByocHead(ctx, { ...pull, headSha: resultSha });
    retireByocSession(ctx, planner);
    ctx.store.transition(run.id, planningStates, 'awaiting_approval', {
      attentionCode: null,
      attentionNote: null,
      pendingFeedback: null,
      planCorrectionUsed: false,
    });
  });
}
