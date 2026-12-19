import {
  planProblemNote,
  validatePlanDocuments,
  type PlanDocumentProblem,
} from '../../instructions/plan-v2.js';
import { proceed, refusal } from '../../effects-runner.js';
import { documentPaths } from '../github-managed/documents.js';
import { bindScope, checkPhaseDiff } from '../../instructions/phase-contract.js';
import { canStartPlanner, checkPlanFiles, holdHandoff, planBase, publishCorrection, publishPlan } from '../../phase-handoffs.js';
import type { LocalPassKind, RunRecord, RunState, SessionRecord } from '../../types.js';
import { resolvePhaseAgent, type ResolvedPhaseAgent } from './agent-binding.js';
import {
  clipNote,
  commitSubject,
  effectivePhaseCtx,
  recordPostTurnValidationFailure,
  rejectLocalScope,
  resolveWorkspacePath,
  retainOrCleanupWorkspace,
  retireLocalSession,
  workspaceRetentionMs,
  type LocalPhaseContext,
} from './context.js';
import type { LocalToolContextInput } from './factory-tools.js';
import { renderLocalInstruction, type LocalInstructionSpec } from './instructions/builders.js';
import { watchLocalPull } from './watch.js';
import { runBranchName } from './workspace/workspace.js';

const planningStates: readonly RunState[] = ['planning', 'needs_attention'];
const cleared = { attentionCode: null, attentionNote: null } as const;
const instructionTooLarge = 'Planning instructions exceed the size limit.';
const workspaceDivergedNote = 'The run branch diverged from the expected commit. Retry planning or stop the run.';
const interruptedNote = 'The local planning session was interrupted before completion.';
const missingIssueNote = 'The parent issue could not be found.';
const missingWorkspaceNote = 'The run workspace record is missing.';

const signalOpt = (signal: AbortSignal | undefined): { signal?: AbortSignal } =>
  signal === undefined ? {} : { signal };

function hold(ctx: LocalPhaseContext, code: string, note: string | null): void {
  const bounded = note === null ? null : clipNote(note);
  const run = ctx.store.run(ctx.run.id) as RunRecord;
  if (run.state === 'needs_attention' && run.attentionCode === code && run.attentionNote === bounded) return;
  ctx.store.transition(run.id, planningStates, 'needs_attention', { attentionCode: code, attentionNote: bounded });
}

function giveUp(ctx: LocalPhaseContext, row: SessionRecord, code: string, note: string | null): void {
  ctx.store.atomic(() => {
    retireLocalSession(ctx, row);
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

interface WorkspaceSnapshot {
  branchName: string;
  relativePath: string;
  baseSha: string;
  headSha: string;
}

function isPlanning(ctx: LocalPhaseContext): boolean {
  const current = ctx.store.run(ctx.run.id);
  return current !== undefined && planningStates.includes(current.state);
}

function holdStartFailure(
  ctx: LocalPhaseContext,
  ws: WorkspaceSnapshot,
  code: string,
  note: string,
): void {
  ctx.store.atomic(() => {
    const current = ctx.store.run(ctx.run.id);
    if (!current || !planningStates.includes(current.state)) return;
    ctx.store.upsertWorkspace({
      runId: current.id,
      branchName: ws.branchName,
      workspacePath: ws.relativePath,
      baseSha: ws.baseSha,
      headSha: ws.headSha,
      state: 'retained',
      retainUntil: ctx.now() + workspaceRetentionMs,
    });
    hold(ctx, code, note);
  });
}

async function ensurePlanDir(ctx: LocalPhaseContext, workspacePath: string, issueNumber: number): Promise<void> {
  await ctx.workspace.ensureDirectory?.(workspacePath, documentPaths(issueNumber).directory);
}

function isWorkspaceValidationError(error: unknown): error is Error {
  return (
    error instanceof Error &&
    (error.message.includes('WORKSPACE_ESCAPE') || error.message.includes('FORBIDDEN_PATH_MODIFIED'))
  );
}

function localPlanProblemNote(
  problem: PlanDocumentProblem,
  diagnostics: Parameters<typeof planProblemNote>[1],
  planDir: string,
): string {
  const base = planProblemNote(problem, diagnostics);
  if (problem === 'PLAN_FILE_MISSING') {
    return base.replace('The pull request has no plan.md.', `The local planner did not produce ${planDir}/plan.md.`);
  }
  if (problem === 'ADR_FILE_MISSING') {
    return base.replace('The pull request has no adr.md.', `The local planner did not produce ${planDir}/adr.md.`);
  }
  return base;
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

function plannerToolContext(
  ctx: LocalPhaseContext,
  run: RunRecord,
  issueTitle?: string,
): LocalToolContextInput {
  return {
    issueNumber: run.parentIssueNumber,
    issueTitle: issueTitle ?? run.title,
    repository: `${run.repoOwner}/${run.repoName}`,
    planSummary: ctx.store.revisions(run.id).at(-1)?.plan.summary ?? null,
  };
}

function launchPlannerTurn(
  ctx: LocalPhaseContext,
  input: {
    passKind: 'planner_initial' | 'planner_revise' | 'planner_fix' | 'planner_replan';
    workspacePath: string;
    baseSha: string;
    prompt: string;
    agent: ResolvedPhaseAgent;
    toolContext: LocalToolContextInput;
    prepareRetry?: (signal: AbortSignal) => Promise<void>;
    workspace?: WorkspaceSnapshot;
    retirePrevious?: SessionRecord;
    markCorrectionUsed?: boolean;
  },
): void {
  const agentScripts = input.agent.scripts.map((script) => script.name);
  const launched = ctx.store.atomic(() => {
    const current = ctx.store.run(ctx.run.id);
    if (!current || !planningStates.includes(current.state)) return null;
    if (input.workspace !== undefined) {
      ctx.store.upsertWorkspace({
        runId: current.id,
        branchName: input.workspace.branchName,
        workspacePath: input.workspace.relativePath,
        baseSha: input.workspace.baseSha,
        headSha: input.workspace.headSha,
        state: 'busy',
        retainUntil: null,
      });
    }
    if (input.retirePrevious !== undefined) {
      retireLocalSession(ctx, input.retirePrevious);
    }
    if (input.markCorrectionUsed) {
      ctx.store.transition(current.id, planningStates, 'planning', { ...cleared, planCorrectionUsed: true });
    }
    const created = ctx.store.addSession({
      runId: current.id,
      pieceId: null,
      role: 'planner',
      workMode: 'factory_managed',
      model: current.planner.model,
      modelSource: 'configured',
      reasoningEffort: current.planner.reasoningEffort,
      sessionId: null,
      // A recovered run keeps the session, not the private workspace. The local turn pins the actual checkout.
      headSha: input.passKind === 'planner_initial' && input.workspace ? input.workspace.baseSha : input.baseSha,
      pendingTurnId: input.passKind,
    });
    const promptSummary = plannerPromptSummary(input.passKind, current.parentIssueNumber);
    ctx.store.addLocalTurn({
      sessionRowId: created.id,
      runId: current.id,
      passKind: input.passKind,
      baseSha: input.baseSha,
      promptSummary,
      agentPackage: input.agent.packageName,
      agentName: input.agent.agentName,
      agentSkills: input.agent.skills,
      agentScripts,
    });
    return { session: created, run: current, promptSummary };
  });

  if (launched === null) return;

  ctx.supervisor.enqueue({
    runId: launched.run.id,
    sessionRowId: launched.session.id,
    pieceId: null,
    passKind: input.passKind,
    workspacePath: input.workspacePath,
    model: launched.run.planner.model,
    reasoningEffort: launched.run.planner.reasoningEffort,
    prompt: input.prompt,
    promptSummary: launched.promptSummary,
    agent: input.agent,
    toolContext: input.toolContext,
    ...(input.prepareRetry !== undefined && { prepareRetry: input.prepareRetry }),
    copilotToken: ctx.copilotToken,
  });
}

async function startPlanningTurn(ctx: LocalPhaseContext): Promise<void> {
  const run = ctx.store.run(ctx.run.id) as RunRecord;
  const branchName = runBranchName(run.parentIssueNumber, run.id);
  const existingWs = ctx.store.workspace(run.id);
  const originalBase = planBase(effectivePhaseCtx(ctx));

  if (existingWs === undefined || existingWs.state === 'cleaned') {
    const reserved = ctx.store.atomic(() => {
      if (!isPlanning(ctx)) return false;
      ctx.store.upsertWorkspace({
        runId: run.id,
        branchName,
        workspacePath: run.id,
        state: 'provisioning',
        retainUntil: null,
      });
      return true;
    });
    if (!reserved) return;
  }

  const auth = await ctx.gitAuth();
  // Before the first publication a private clone has a HEAD but the source has no run ref.
  const expected = 'cloneInto' in auth ? existingWs?.pushedSha : existingWs?.headSha;
  const ensured = await ctx.workspace.ensureWorkspace({
    runId: run.id,
    remoteUrl: ctx.remoteUrl,
    defaultBranch: run.defaultBranch,
    branchName,
    expectedHeadSha: expected ?? run.pull?.headSha ?? null,
    auth,
    ...signalOpt(ctx.signal),
  });

  if (!isPlanning(ctx)) return;
  if (!originalBase && ctx.store.sessions(run.id).some((row) => row.role === 'planner')) {
    return holdHandoff(effectivePhaseCtx(ctx), { kind: 'incomplete' }, {
      pass: 'planner_initial', branchName, baseSha: null, startSha: null, headSha: ensured.headSha,
    });
  }

  const workspace: WorkspaceSnapshot = {
    branchName,
    relativePath: ensured.relativePath,
    baseSha: originalBase ?? ensured.baseSha,
    headSha: ensured.headSha,
  };

  const restoredHead = !existingWs ? run.pull?.headSha ?? originalBase : null;
  if (ensured.diverged || (restoredHead && workspace.headSha !== restoredHead)) {
    holdStartFailure(ctx, workspace, 'WORKSPACE_DIVERGED', workspaceDivergedNote);
    return;
  }

  if (workspace.headSha !== workspace.baseSha) {
    const inherited = checkPlanFiles(run.parentIssueNumber, {
      complete: true,
      files: await ctx.workspace.diffFiles(ensured.workspacePath, workspace.baseSha, workspace.headSha, ctx.signal),
    });
    if (inherited.kind === 'outside') {
      ctx.store.atomic(() => {
        ctx.store.updateWorkspace(run.id, {
          baseSha: workspace.baseSha, headSha: workspace.headSha, state: 'retained', retainUntil: ctx.now() + workspaceRetentionMs,
        });
        holdHandoff(effectivePhaseCtx(ctx), inherited, {
          pass: run.pull ? 'planner_revise' : 'planner_initial', branchName,
          startSha: workspace.headSha, headSha: workspace.headSha, baseSha: workspace.baseSha,
        });
      });
      return;
    }
  }
  await ctx.workspace.resetToHead(ensured.workspacePath, ensured.headSha, ctx.signal);
  try {
    await ensurePlanDir(ctx, ensured.workspacePath, run.parentIssueNumber);
  } catch (error) {
    if (isWorkspaceValidationError(error)) {
      holdStartFailure(ctx, workspace, 'WORKSPACE_ERROR', clipNote(error.message));
      return;
    }
    throw error;
  }

  const visualEvidence = ctx.visualEvidenceEnabled !== false;
  let passKind: 'planner_initial' | 'planner_revise' | 'planner_replan';
  let spec: LocalInstructionSpec;
  let issueTitle = run.title;

  if (run.pull === null) {
    passKind = 'planner_initial';
    const issue = await ctx.host.issue(run.parentIssueNumber);
    if (issue === null) {
      holdStartFailure(ctx, workspace, 'PLANNING_FAILED', missingIssueNote);
      return;
    }
    issueTitle = issue.title;
    const requesterComments = await ctx.host.requesterComments(run.parentIssueNumber, run.requesterLogin);
    spec = {
      pass: 'planner_initial',
      issueNumber: run.parentIssueNumber,
      baseBranch: run.defaultBranch,
      repository: `${run.repoOwner}/${run.repoName}`,
      workspacePath: ensured.workspacePath,
      issue: {
        title: issue.title,
        body: issue.body,
        ...(issue.labels !== undefined && { labels: issue.labels }),
      },
      requesterComments,
      visualEvidence,
      retryGuidance: run.pendingFeedback?.trim() || null,
      customInstructions: run.customInstructions,
    };
  } else if (run.pendingFeedback?.trim()) {
    passKind = 'planner_revise';
    spec = {
      pass: 'planner_revise',
      issueNumber: run.parentIssueNumber,
      baseBranch: run.defaultBranch,
      workspacePath: ensured.workspacePath,
      feedback: run.pendingFeedback.trim(),
      visualEvidence,
      customInstructions: run.customInstructions,
    };
  } else {
    passKind = 'planner_replan';
    spec = {
      pass: 'planner_replan',
      issueNumber: run.parentIssueNumber,
      baseBranch: run.defaultBranch,
      workspacePath: ensured.workspacePath,
      visualEvidence,
      customInstructions: run.customInstructions,
    };
  }

  const phaseAgent = resolvePhaseAgent(passKind);
  const rendered = renderLocalInstruction({
    ...spec,
    bundledScripts: phaseAgent.scripts,
  });
  if (!rendered.ok) {
    holdStartFailure(ctx, workspace, 'PLANNING_FAILED', instructionTooLarge);
    return;
  }

  launchPlannerTurn(ctx, {
    passKind,
    workspacePath: ensured.workspacePath,
    baseSha: ensured.headSha,
    prompt: rendered.text,
    agent: phaseAgent,
    toolContext: plannerToolContext(ctx, run, issueTitle),
    prepareRetry: async (retrySignal) => {
      await ctx.workspace.resetToHead(ensured.workspacePath, ensured.headSha, retrySignal);
      await ensurePlanDir(ctx, ensured.workspacePath, run.parentIssueNumber);
    },
    workspace,
  });
}

/** Advances factory-managed local planning, plan validation, draft PR creation, and plan revisions. */
export async function factoryPlanning(ctx: LocalPhaseContext): Promise<void> {
  const pending = ctx.store.scopeHold(ctx.run.id);
  if (pending) return publishCorrection(effectivePhaseCtx(ctx), pending, runBranchName(ctx.run.parentIssueNumber, ctx.run.id));
  const watched = await watchLocalPull(ctx);
  if (watched.status === 'settled') return;

  const planner = ctx.store.activeSession(ctx.run.id, 'planner', null);
  if (planner === undefined) {
    if (!canStartPlanner(effectivePhaseCtx(ctx), watched.status === 'open' ? watched.pull : null)) return;
    await startPlanningTurn(ctx);
    return;
  }

  const turn = ctx.store.localTurn(planner.id);
  if (turn === undefined) {
    retireLocalSession(ctx, planner);
    return;
  }

  if (turn.status === 'queued' || turn.status === 'running') {
    if (ctx.supervisor.isLive(planner.id)) return;
    ctx.store.atomic(() => {
      ctx.store.updateLocalTurn(planner.id, {
        status: 'failed',
        errorCode: 'LOCAL_SESSION_INTERRUPTED',
        errorNote: interruptedNote,
        endedAt: ctx.now(),
      });
      retireLocalSession(ctx, planner);
      hold(ctx, 'PLANNING_FAILED', interruptedNote);
    });
    await retainOrCleanupWorkspace(ctx, 'retain');
    return;
  }

  if (turn.status === 'failed' || turn.status === 'timed_out' || turn.status === 'aborted') {
    const code = turn.status === 'timed_out' || turn.errorCode === 'LOCAL_SESSION_TIMEOUT'
      ? 'LOCAL_SESSION_TIMEOUT'
      : 'PLANNING_FAILED';
    giveUp(ctx, planner, code, turn.errorNote);
    await retainOrCleanupWorkspace(ctx, 'retain');
    return;
  }

  const run = ctx.store.run(ctx.run.id) as RunRecord;
  const ws = ctx.store.workspace(run.id);
  if (ws === undefined) {
    giveUp(ctx, planner, 'PLANNING_FAILED', missingWorkspaceNote);
    return;
  }
  const baseSha = planBase(effectivePhaseCtx(ctx));
  if (!baseSha) {
    return holdHandoff(effectivePhaseCtx(ctx), { kind: 'incomplete' }, {
      pass: turn.passKind, row: planner, branchName: ws.branchName, baseSha, startSha: turn.baseSha,
      headSha: turn.resultSha ?? turn.baseSha,
    });
  }

  const wsPath = resolveWorkspacePath(ctx, ws.workspacePath);
  const paths = documentPaths(run.parentIssueNumber);
  const scope = bindScope({ pass: 'planner_initial', issueNumber: run.parentIssueNumber });
  let resultSha = turn.resultSha;

  // Subcase B1: Validate working tree and commit locally before any remote push/PR side effects.
  if (resultSha === null) {
    const valid = await ctx.workspace.validateChanges(wsPath, ctx.signal);
    if (!valid.ok) return rejectLocalScope(ctx, ws, planner, turn, valid);
    const draft = checkPhaseDiff(scope, { complete: true, files: valid.files });
    if (draft.kind === 'outside') return rejectLocalScope(ctx, ws, planner, turn, draft);

    const [planText, adrText] = await Promise.all([
      ctx.workspace.readFile(wsPath, paths.plan, undefined, ctx.signal),
      ctx.workspace.readFile(wsPath, paths.adr, undefined, ctx.signal),
    ]);
    const parsed = validatePlanDocuments({
      planText,
      adrText,
      expectedIssueNumber: run.parentIssueNumber,
      planDirectory: paths.directory,
    });

    if (!parsed.ok) {
      const note = localPlanProblemNote(parsed.problem, parsed.diagnostics, paths.directory);
      const detail = parsed.diagnostics.map((d) => `${d.code} (${d.path}): ${d.message}`).join('\n');
      recordPostTurnValidationFailure(ctx, planner.id, {
        code: 'PLAN_INVALID',
        summary: note,
        detail: detail || null,
      });
      if (!run.planCorrectionUsed) {
        try {
          await ensurePlanDir(ctx, wsPath, run.parentIssueNumber);
        } catch (error) {
          if (isWorkspaceValidationError(error)) {
            await ctx.workspace.resetToHead(wsPath, turn.baseSha, ctx.signal);
            giveUp(ctx, planner, 'WORKSPACE_ERROR', clipNote(error.message));
            await retainOrCleanupWorkspace(ctx, 'retain');
            return;
          }
          throw error;
        }
        const fixAgent = resolvePhaseAgent('planner_fix');
        const fixRendered = renderLocalInstruction({
          pass: 'planner_fix',
          issueNumber: run.parentIssueNumber,
          baseBranch: run.defaultBranch,
          workspacePath: wsPath,
          bundledScripts: fixAgent.scripts,
          problem: parsed.problem,
          diagnostics: parsed.diagnostics,
          visualEvidence: ctx.visualEvidenceEnabled !== false,
          customInstructions: run.customInstructions,
        });
        if (!fixRendered.ok) {
          await ctx.workspace.resetToHead(wsPath, turn.baseSha, ctx.signal);
          giveUp(ctx, planner, 'PLANNING_FAILED', instructionTooLarge);
          await retainOrCleanupWorkspace(ctx, 'retain');
          return;
        }
        // Keep the draft files in place so planner_fix can repair them directly (validateChanges already passed).
        // Intentionally omit prepareRetry so transient retries do not wipe draft plan.md/adr.md.
        launchPlannerTurn(ctx, {
          passKind: 'planner_fix',
          workspacePath: wsPath,
          baseSha: turn.baseSha,
          prompt: fixRendered.text,
          agent: fixAgent,
          toolContext: plannerToolContext(ctx, run),
          retirePrevious: planner,
          markCorrectionUsed: true,
        });
        return;
      }

      await ctx.workspace.resetToHead(wsPath, turn.baseSha, ctx.signal);
      giveUp(ctx, planner, 'PLAN_INVALID', note);
      await retainOrCleanupWorkspace(ctx, 'retain');
      return;
    }

    if (!isPlanning(ctx)) return;
    const committed = await ctx.workspace.commitAll({
      workspacePath: wsPath,
      message: plannerCommitMessage(turn.passKind, run.parentIssueNumber),
      authorName: ctx.author.name,
      authorEmail: ctx.author.email,
      runId: run.id,
      ...signalOpt(ctx.signal),
    });
    if (committed === null) {
      recordPostTurnValidationFailure(ctx, planner.id, {
        code: 'PLAN_UNCHANGED',
        summary: 'Local planner produced no working-tree changes.',
      });
      giveUp(ctx, planner, 'PLAN_UNCHANGED', null);
      await retainOrCleanupWorkspace(ctx, 'retain');
      return;
    }

    ctx.store.atomic(() => {
      ctx.store.updateLocalTurn(planner.id, { resultSha: committed.sha });
      ctx.store.updateWorkspace(run.id, { headSha: committed.sha });
    });
    resultSha = committed.sha;
  }

  // A recovered result SHA must pass the same full-diff and document gates as a newly committed tree.
  const proposal = checkPlanFiles(run.parentIssueNumber, {
    files: await ctx.workspace.diffFiles(wsPath, baseSha, resultSha, ctx.signal), complete: true,
  });
  if (proposal.kind === 'outside') return rejectLocalScope(ctx, ws, planner, turn, proposal);
  const previous = ctx.store.revisions(run.id).at(-1)?.headSha;
  const revision = previous ? checkPlanFiles(run.parentIssueNumber, {
    files: await ctx.workspace.diffFiles(wsPath, previous, resultSha, ctx.signal), complete: true,
  }) : proposal;
  if (revision.kind === 'outside') return rejectLocalScope(ctx, ws, planner, turn, revision);
  if (!await ctx.workspace.isAncestor(wsPath, turn.baseSha, resultSha, ctx.signal)) {
    return rejectLocalScope(ctx, ws, planner, turn, { kind: 'incomplete' });
  }
  const [committedPlanText, committedAdrText] = await Promise.all([
    ctx.workspace.readFile(wsPath, paths.plan, resultSha, ctx.signal),
    ctx.workspace.readFile(wsPath, paths.adr, resultSha, ctx.signal),
  ]);
  const committedParsed = validatePlanDocuments({
    planText: committedPlanText,
    adrText: committedAdrText,
    expectedIssueNumber: run.parentIssueNumber,
    planDirectory: paths.directory,
  });
  if (!committedParsed.ok || proposal.kind !== 'ok' || revision.kind !== 'ok') {
    const note = committedParsed.ok ? 'The planning revision must change plan.md.'
      : localPlanProblemNote(committedParsed.problem, committedParsed.diagnostics, paths.directory);
    const code = committedParsed.ok ? 'PLAN_UNCHANGED' : 'PLAN_INVALID';
    recordPostTurnValidationFailure(ctx, planner.id, { code, summary: note });
    if (!ctx.effects.attempted(effectivePhaseCtx(ctx), 'push_branch', commitSubject(ws.branchName, resultSha))) {
      await ctx.workspace.resetToHead(wsPath, turn.baseSha, ctx.signal);
      ctx.store.updateWorkspace(run.id, { headSha: turn.baseSha });
    }
    giveUp(ctx, planner, code, note);
    await retainOrCleanupWorkspace(ctx, 'retain');
    return;
  }
  if (!isPlanning(ctx)) return;
  const phaseCtx = effectivePhaseCtx(ctx);
  const pushSubj = commitSubject(ws.branchName, resultSha);
  const pushResult = await ctx.effects.perform(
    phaseCtx,
    { pieceId: null, kind: 'push_branch', subject: pushSubj },
    async () => {
      await ctx.workspace.push({
        workspacePath: wsPath,
        branchName: ws.branchName,
        expectedSha: resultSha,
        auth: await ctx.gitAuth(),
        ...signalOpt(ctx.signal),
      });
      return resultSha;
    },
  );
  if (pushResult.status === 'failed') {
    giveUp(ctx, planner, 'PLANNING_FAILED', refusal({ pieceId: null, kind: 'push_branch', subject: pushSubj }, pushResult.code));
    await retainOrCleanupWorkspace(ctx, 'retain');
    return;
  }
  if (proceed(phaseCtx, pushResult) === null) return;

  ctx.store.updateWorkspace(run.id, { pushedSha: resultSha, state: 'ready', retainUntil: null });

  const failed = await publishPlan(phaseCtx, {
    branchName: ws.branchName, headSha: resultSha, plan: committedParsed.plan, row: planner, turn, baseSha,
  });
  if (failed !== null) {
    giveUp(ctx, planner, 'PLANNING_FAILED', failed);
    await retainOrCleanupWorkspace(ctx, 'retain');
  }
}
