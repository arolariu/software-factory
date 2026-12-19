import {
  planProblemNote,
  type PlanDocumentProblem,
} from '../../instructions/plan-v2.js';
import { documentPaths } from '../github-managed/documents.js';
import { bindScope, type DiffResult } from '../../instructions/phase-contract.js';
import {
  canStartPlanner, checkPlanFiles, comparePlanRevision, compareTurn, holdHandoff, planBase, publishCorrection, publishPlan, validPull,
} from '../../phase-handoffs.js';
import type { LocalPassKind, LocalTurnRecord, PullInfo, RunRecord, RunState, SessionRecord } from '../../types.js';
import {
  BYOC_LEASE_TIMEOUT_SECS,
  byocBranchName,
  clipNote,
  effectiveByocPhaseCtx,
  recordByocValidationFailure,
  retireByocSession,
  type ByocPhaseContext,
  type InstructionPin,
} from './context.js';
import { readPlanDocumentsFromGitHub, validatePushedCompare } from './github-validator.js';
import { renderByocInstruction, type ByocInstructionSpec } from './instructions.js';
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
      headSha: input.passKind === 'planner_initial' ? input.baseSha : input.turnBaseSha,
      pendingTurnId: input.passKind,
    });
    // A pre-PR ref can equal the default SHA. Retain the read of that ref after the lease ends.
    if (input.passKind === 'planner_initial' && input.headMustExist) {
      ctx.store.updateSession(created.id, { readMarker: ctx.now() });
    }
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
      prompt: input.prompt,
      loadoutDigest: input.pin.digest,
      author: ctx.author,
      commitMessage: plannerCommitMessage(input.passKind, launched.run.parentIssueNumber),
      pushBranch: true,
      timeoutSecs: ctx.timeoutSecs ?? BYOC_LEASE_TIMEOUT_SECS,
    },
  });
}

function expectedPlannerHead(row: SessionRecord, turn: LocalTurnRecord): string | null {
  if (turn.resultSha && turn.resultSha !== turn.baseSha) return turn.resultSha;
  // Each initial lease records its own default SHA, not necessarily the original proposal base.
  const startedWithoutRef = turn.passKind === 'planner_initial' && row.readMarker === null && turn.baseSha === row.headSha;
  return startedWithoutRef ? null : turn.baseSha;
}

// A missing or failed lease result says nothing about writes already visible on the branch.
async function retryBranchProblem(
  ctx: ByocPhaseContext, branchName: string, baseSha: string | null, headSha: string | undefined,
  pull: PullInfo | null, expectedHeadSha: string | null | undefined,
): Promise<DiffResult | null> {
  if (!headSha) return !pull && expectedHeadSha === null ? null : { kind: 'incomplete' };
  if (pull && (!validPull(ctx.run, pull) || pull.headRef !== branchName || pull.headSha !== headSha)) {
    return { kind: 'incomplete' };
  }
  const scope = bindScope({ pass: 'planner_initial', issueNumber: ctx.run.parentIssueNumber });
  const diff = await compareTurn(ctx.github, scope, baseSha, headSha);
  if (diff.kind === 'outside' || diff.kind === 'incomplete') return diff;
  if (headSha !== expectedHeadSha) return { kind: 'incomplete' };
  return (await ctx.github.branch(branchName))?.sha === headSha ? null : { kind: 'incomplete' };
}

async function startPlanningLease(ctx: ByocPhaseContext, pull: PullInfo | null): Promise<void> {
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

  const prior = ctx.store.sessions(run.id).findLast((row) => row.role === 'planner');
  if (prior) {
    const phase = effectiveByocPhaseCtx(ctx);
    const baseSha = planBase(phase);
    const turn = ctx.store.localTurn(prior.id);
    // An explicit recheck can publish a corrected PR without rewriting the rejected turn.
    const expected = run.pull?.headSha ?? (turn && expectedPlannerHead(prior, turn));
    const problem = await retryBranchProblem(ctx, branchName, baseSha, existingBranch?.sha, pull, expected);
    if (problem) {
      const observed = existingBranch?.sha ?? pull?.headSha ?? expected ?? prior.headSha ?? defaultBranchInfo.sha;
      return holdHandoff(phase, problem, {
        pass: turn?.passKind ?? 'planner_initial', row: prior, startSha: turn?.baseSha ?? prior.headSha,
        branchName, baseSha, headSha: observed,
      });
    }
  }

  const headMustExist = run.pull !== null || existingBranch !== null;
  const expectedHeadSha = run.pull?.headSha ?? existingBranch?.sha ?? null;
  const turnBaseSha = expectedHeadSha ?? defaultBranchInfo.sha;

  let passKind: 'planner_initial' | 'planner_revise' | 'planner_replan';
  let spec: ByocInstructionSpec;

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
  const rendered = renderByocInstruction(spec, pin, allowedWritePrefixes);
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
  const pending = ctx.store.scopeHold(ctx.run.id);
  if (pending) return publishCorrection(effectiveByocPhaseCtx(ctx), pending, byocBranchName(ctx.run.parentIssueNumber, ctx.run.id));
  const watched = await watchByocPull(ctx);
  if (watched.status === 'settled') return;
  const pull = watched.status === 'open' ? watched.pull : null;

  const planner = ctx.store.activeSession(ctx.run.id, 'planner', null);
  if (planner === undefined) {
    if (!canStartPlanner(effectiveByocPhaseCtx(ctx), pull)) return;
    await startPlanningLease(ctx, pull);
    return;
  }

  const turn = ctx.store.localTurn(planner.id);
  if (turn === undefined) {
    retireByocSession(ctx, planner);
    return;
  }

  const interrupted = turn.status === 'queued' || turn.status === 'running';
  if (interrupted && ctx.byoc.getActiveLeaseForSession(planner.id) !== null) return;
  const phaseCtx = effectiveByocPhaseCtx(ctx);
  const { run } = phaseCtx;
  const branchName = byocBranchName(run.parentIssueNumber, run.id);
  const baseSha = planBase(phaseCtx);
  const resultSha = turn.resultSha;
  if (turn.status !== 'completed' || resultSha === null || resultSha === turn.baseSha) {
    const observed = await ctx.github.branch(branchName);
    const expected = expectedPlannerHead(planner, turn);
    const problem = await retryBranchProblem(ctx, branchName, baseSha, observed?.sha, pull, expected);
    ctx.store.atomic(() => {
      const current = ctx.store.run(run.id);
      if (phaseCtx.signal?.aborted || current?.state !== run.state || current.syncMode !== 'owned' ||
          current.ownershipEpoch !== run.ownershipEpoch || ctx.store.activeSession(run.id, 'planner', null)?.id !== planner.id) return;
      if (interrupted) {
        ctx.store.updateLocalTurn(planner.id, {
          status: 'failed', errorCode: 'BYOC_SESSION_INTERRUPTED', errorNote: interruptedNote, endedAt: ctx.now(),
        });
      }
      if (problem) {
        return holdHandoff(phaseCtx, problem, {
          row: planner, pass: turn.passKind, startSha: turn.baseSha, baseSha, branchName,
          headSha: observed?.sha ?? pull?.headSha ?? resultSha ?? turn.baseSha,
        });
      }
      if (interrupted) return giveUp(ctx, planner, 'PLANNING_FAILED', interruptedNote);
      if (turn.status !== 'completed') {
        const code = turn.status === 'timed_out' || turn.errorCode === 'LOCAL_SESSION_TIMEOUT'
          ? 'LOCAL_SESSION_TIMEOUT'
          : 'PLANNING_FAILED';
        return giveUp(ctx, planner, code, turn.errorNote);
      }
      recordByocValidationFailure(ctx, planner.id, {
        code: 'PLAN_UNCHANGED', summary: 'BYOC planner produced no pushed changes.',
      });
      giveUp(ctx, planner, 'PLAN_UNCHANGED', null);
    });
    return;
  }

  const paths = documentPaths(run.parentIssueNumber);
  const allowedWritePrefixes = [`${paths.directory}/`];
  const reject = (result: DiffResult) => ctx.store.atomic(() => {
    recordByocValidationFailure(ctx, planner.id, {
      code: result.kind === 'incomplete' ? 'COMPARE_INCOMPLETE' : 'FORBIDDEN_PATH_MODIFIED',
      summary: 'The planner push did not verify against the original planning scope.',
    });
    holdHandoff(phaseCtx, result, {
      row: planner, pass: turn.passKind, startSha: turn.baseSha, baseSha, branchName, headSha: resultSha,
    });
  });
  const scope = bindScope({ pass: 'planner_initial', issueNumber: run.parentIssueNumber });
  const valid = await validatePushedCompare(ctx.github, turn.baseSha, resultSha, allowedWritePrefixes, { scope });
  if (!valid.ok) {
    return reject(valid.code === 'FORBIDDEN_PATH_MODIFIED' ? { kind: 'outside', paths: valid.paths } : { kind: 'incomplete' });
  }
  if (!baseSha || await ctx.github.compareAncestry(baseSha, resultSha) !== 'ahead') return reject({ kind: 'incomplete' });
  const proposal = checkPlanFiles(run.parentIssueNumber, baseSha === turn.baseSha
    ? { complete: true, files: valid.files } : await ctx.github.compare(baseSha, resultSha));
  if (proposal.kind === 'outside' || proposal.kind === 'incomplete') return reject(proposal);

  const parsed = await readPlanDocumentsFromGitHub(ctx.github, run.parentIssueNumber, resultSha);
  if ((await ctx.github.branch(branchName))?.sha !== resultSha) return reject({ kind: 'incomplete' });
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
      const fixRendered = renderByocInstruction({
        pass: 'planner_fix',
        issueNumber: run.parentIssueNumber,
        baseBranch: run.defaultBranch,
        workspacePath: null,
        problem: parsed.problem,
        diagnostics: parsed.diagnostics,
        visualEvidence: false,
        customInstructions: run.customInstructions,
      }, pin, allowedWritePrefixes);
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

  const previous = ctx.store.revisions(run.id).at(-1);
  const revision = previous ? await comparePlanRevision(ctx.github, run.parentIssueNumber, previous.headSha, resultSha) : proposal;
  if (revision.kind === 'incomplete') return reject(revision);
  if (proposal.kind === 'empty' || revision.kind === 'empty') return giveUp(ctx, planner, 'PLAN_UNCHANGED', null);
  const failed = await publishPlan(phaseCtx, { branchName, headSha: resultSha, plan: parsed.plan, row: planner, turn, baseSha });
  if (failed !== null) giveUp(ctx, planner, 'PLANNING_FAILED', failed);
}
