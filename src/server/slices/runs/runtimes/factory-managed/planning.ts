import { ApiFailure } from '../../../../core/http/problems.js';
import {
  planProblemNote,
  validatePlanDocuments,
  type PlanDocumentProblem,
} from '../../instructions/plan-v2.js';
import { proceed, refusal } from '../../effects-runner.js';
import { classifyChanges, documentPaths } from '../github-managed/documents.js';
import { marker, neutralizeGitHubText } from '../../instructions/shared-instructions.js';
import type { LocalPassKind, PullInfo, RunAttentionCode, RunRecord, RunState, SessionRecord } from '../../types.js';
import { resolvePhaseAgent, type ResolvedPhaseAgent } from './agent-binding.js';
import {
  clipNote,
  commitSubject,
  effectivePhaseCtx,
  formatForbiddenPathsNote,
  pullMarkerSubject,
  pullSubject,
  recordLocalHead,
  recordPostTurnValidationFailure,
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

function hold(ctx: LocalPhaseContext, code: RunAttentionCode, note: string | null): void {
  const bounded = note === null ? null : clipNote(note);
  const run = ctx.store.run(ctx.run.id) as RunRecord;
  if (run.state === 'needs_attention' && run.attentionCode === code && run.attentionNote === bounded) return;
  ctx.store.transition(run.id, planningStates, 'needs_attention', { attentionCode: code, attentionNote: bounded });
}

function giveUp(ctx: LocalPhaseContext, row: SessionRecord, code: RunAttentionCode, note: string | null): void {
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
  code: RunAttentionCode,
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
      headSha: input.baseSha,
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

  const workspace: WorkspaceSnapshot = {
    branchName,
    relativePath: ensured.relativePath,
    baseSha: ensured.baseSha,
    headSha: ensured.headSha,
  };

  if (ensured.diverged) {
    holdStartFailure(ctx, workspace, 'WORKSPACE_DIVERGED', workspaceDivergedNote);
    return;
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
  if (ctx.run.pull !== null) {
    const watched = await watchLocalPull(ctx);
    if (watched.status !== 'open') return;
  }

  const planner = ctx.store.activeSession(ctx.run.id, 'planner', null);
  if (planner === undefined) {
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

  const wsPath = resolveWorkspacePath(ctx, ws.workspacePath);
  const paths = documentPaths(run.parentIssueNumber);
  let resultSha = turn.resultSha;

  // Subcase B1: Validate working tree and commit locally before any remote push/PR side effects.
  if (resultSha === null) {
    const valid = await ctx.workspace.validateChanges(wsPath, ctx.signal);
    if (!valid.ok) {
      const note = formatForbiddenPathsNote(valid.code, valid.paths);
      recordPostTurnValidationFailure(ctx, planner.id, { code: valid.code, summary: note });
      await ctx.workspace.resetToHead(wsPath, turn.baseSha, ctx.signal);
      giveUp(ctx, planner, 'PLANNING_FAILED', note);
      await retainOrCleanupWorkspace(ctx, 'retain');
      return;
    }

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

  // Subcase B2: Local commit already persisted — push branch and open/update PR through the effect ledger.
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
  if (!committedParsed.ok) {
    const note = localPlanProblemNote(committedParsed.problem, committedParsed.diagnostics, paths.directory);
    recordPostTurnValidationFailure(ctx, planner.id, { code: 'PLAN_INVALID', summary: note });
    giveUp(ctx, planner, 'PLAN_INVALID', note);
    await retainOrCleanupWorkspace(ctx, 'retain');
    return;
  }

  let pull: PullInfo;
  if (run.pull === null) {
    const pullSubj = pullSubject(ws.branchName);
    const createResult = await ctx.effects.perform(
      phaseCtx,
      { pieceId: null, kind: 'create_pull', subject: pullSubj },
      async () => {
        const created = await ctx.host.createPull({
          title: neutralizeGitHubText(run.title),
          body: buildPullBody(run, committedParsed.plan.summary, ws.branchName),
          head: ws.branchName,
          base: run.defaultBranch,
          draft: true,
        });
        return String(created.number);
      },
    );
    if (createResult.status === 'failed') {
      giveUp(ctx, planner, 'PLANNING_FAILED', refusal({ pieceId: null, kind: 'create_pull', subject: pullSubj }, createResult.code));
      await retainOrCleanupWorkspace(ctx, 'retain');
      return;
    }
    const prNumberRef = proceed(phaseCtx, createResult);
    if (prNumberRef === null) return;

    const fetched = await ctx.host.pull(Number(prNumberRef));
    if (fetched === null) throw new ApiFailure('PROVIDER_ERROR');
    pull = fetched;
  } else {
    const fetched = await ctx.host.pull(run.pull.number);
    if (fetched === null) throw new ApiFailure('PROVIDER_ERROR');
    pull = fetched;
  }

  const diffBaseSha = ws.baseSha ?? turn.baseSha;
  const changedFiles = await ctx.workspace.diffFiles(wsPath, diffBaseSha, resultSha, ctx.signal);
  const outsideFiles = classifyChanges(changedFiles, run.parentIssueNumber).other.length;

  ctx.store.atomic(() => {
    ctx.store.appendRevision(run.id, committedParsed.plan, { headSha: resultSha, outsideFiles });
    recordLocalHead(ctx, { ...pull, headSha: resultSha });
    retireLocalSession(ctx, planner);
    ctx.store.transition(run.id, planningStates, 'awaiting_approval', {
      attentionCode: null,
      attentionNote: null,
      pendingFeedback: null,
      planCorrectionUsed: false,
    });
  });
}
