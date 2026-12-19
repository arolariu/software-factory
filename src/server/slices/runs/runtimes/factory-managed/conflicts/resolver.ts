import { classifyMergeability } from '../../../github/mergeability.js';
import { bindScope, checkPhaseDiff } from '../../../instructions/phase-contract.js';
import { holdHandoff, stablePullFiles } from '../../../phase-handoffs.js';
import { holdVisualEvidence, visualEvidenceProblem } from '../../../pull-checks.js';
import type { PullInfo, RunRecord, SessionRecord } from '../../../types.js';
import { documentPaths } from '../../github-managed/documents.js';
import { resolvePhaseAgent } from '../agent-binding.js';
import {
  effectivePhaseCtx,
  rejectLocalScope,
  resolveWorkspacePath,
  retainOrCleanupWorkspace,
  retireLocalSession,
  type LocalPhaseContext,
} from '../context.js';
import { renderLocalInstruction, workspaceConflictGuidance } from '../instructions/builders.js';
import { publishStagedVisualEvidence } from '../visual-evidence.js';
import { watchLocalPull } from '../watch.js';
import {
  branchNameFor,
  CLEARED_ATTENTION,
  concludeAttempt,
  CONFLICT_CODES,
  conflictToolContext,
  currentAttempt,
  failConflict,
  handleActiveResolver,
  INTERRUPTED_VISUAL_NOTE,
  isStoppingOrTerminal,
  isVisualResolver,
  MISSING_WORKSPACE_NOTE,
  resolverSession,
  retainDivergedWorkspace,
  retryOrFail,
  signalOpt,
  stageOf,
  supportedTarget,
  unsupportedTargetNote,
  validateCleanPull,
  visualReady,
  visualWaiting,
  WORKSPACE_DIVERGED_NOTE,
} from './merge-tree.js';

/** Enters the factory-managed conflict-resolution stage once all pieces are ready. */
export async function enterFactoryConflictStage(
  ctx: LocalPhaseContext,
  pull: PullInfo,
): Promise<void> {
  const { store } = ctx;
  const run = store.run(ctx.run.id);
  if (isStoppingOrTerminal(run)) return;
  const currentRun = run as RunRecord;

  if (!supportedTarget(currentRun, pull)) {
    await failConflict(
      ctx,
      pull,
      CONFLICT_CODES.targetUnsupported,
      unsupportedTargetNote(currentRun, pull),
    );
    return;
  }

  const branchName = branchNameFor(ctx, currentRun);
  const ensured = await ctx.workspace.ensureWorkspace({
    runId: currentRun.id,
    remoteUrl: ctx.remoteUrl,
    defaultBranch: currentRun.defaultBranch,
    branchName,
    expectedHeadSha: pull.headSha,
    auth: await ctx.gitAuth(),
    ...signalOpt(ctx.signal),
  });

  if (isStoppingOrTerminal(store.run(currentRun.id))) return;

  if (ensured.diverged) {
    retainDivergedWorkspace(ctx, branchName, ensured);
    await failConflict(ctx, pull, CONFLICT_CODES.failed, WORKSPACE_DIVERGED_NOTE);
    return;
  }

  const mergeCheck = await ctx.workspace.syncBaseAndTestMerge({
    workspacePath: ensured.workspacePath,
    defaultBranch: currentRun.defaultBranch,
    branchName,
    auth: await ctx.gitAuth(),
    ...signalOpt(ctx.signal),
  });

  if (isStoppingOrTerminal(store.run(currentRun.id))) return;

  const mergeability = classifyMergeability(pull);
  const existingStage = store.conflictStage(currentRun.id);
  const canSkip =
    mergeability === 'clean' &&
    !mergeCheck.hasConflicts &&
    (existingStage === undefined || (existingStage.attempts === 0 && !existingStage.manualRecheck));

  if (canSkip) {
    if (!(await visualReady(ctx, pull))) return;
    await ctx.phaseCtx.ports.github.reviewedMerge?.pin(pull.number, mergeCheck.baseSha, pull.headSha);
    store.atomic(() => {
      if (isStoppingOrTerminal(store.run(currentRun.id))) return;
      store.startConflictStage(currentRun.id, pull.headSha);
      store.updateConflictStage(currentRun.id, {
        outcome: 'skipped',
        expectedBaseSha: mergeCheck.baseSha,
        expectedHeadSha: pull.headSha,
        problemCode: null,
        manualRecheck: false,
      });
      store.upsertWorkspace({
        runId: currentRun.id,
        branchName,
        workspacePath: ensured.relativePath,
        baseSha: mergeCheck.baseSha,
        headSha: pull.headSha,
        state: 'ready',
        retainUntil: null,
      });
      store.transition(
        currentRun.id,
        ['working', 'needs_attention', 'resolving_conflicts'],
        'ready_for_review',
        CLEARED_ATTENTION,
      );
      store.addActivity(currentRun.id, 'note', 'Conflict resolution skipped: no merge conflicts');
    });
    return;
  }

  store.atomic(() => {
    if (isStoppingOrTerminal(store.run(currentRun.id))) return;
    store.startConflictStage(currentRun.id, pull.headSha);
    store.upsertWorkspace({
      runId: currentRun.id,
      branchName,
      workspacePath: ensured.relativePath,
      baseSha: mergeCheck.baseSha,
      headSha: pull.headSha,
      state: 'ready',
      retainUntil: null,
    });
    store.transition(
      currentRun.id,
      ['working', 'needs_attention'],
      'resolving_conflicts',
      CLEARED_ATTENTION,
    );
    if (mergeability === 'indeterminate' && !mergeCheck.hasConflicts) {
      store.addActivity(currentRun.id, 'state', 'Conflict resolution checking mergeability');
    } else {
      store.schedule(currentRun.id, ctx.now());
    }
  });
}

/** Advances the factory-managed `resolving_conflicts` phase. */
export async function factoryConflicts(ctx: LocalPhaseContext): Promise<void> {
  const watched = await watchLocalPull(ctx);
  if (watched.status === 'settled') {
    if (currentAttempt(ctx)) {
      if (watched.merged) concludeAttempt(ctx, 'resolved');
      else concludeAttempt(ctx, 'failed', 'PULL_CLOSED', 'The pull request is no longer open.');
    }
    return;
  }
  if (watched.status !== 'open') return;

  const pull = watched.pull;
  const { store } = ctx;
  const run = store.run(ctx.run.id);
  if (isStoppingOrTerminal(run)) return;
  const currentRun = run as RunRecord;

  const stage = store.startConflictStage(currentRun.id, pull.headSha);
  if (ctx.now() >= stage.deadlineAt) {
    if (resolverSession(ctx)) await ctx.supervisor.abortForRun(currentRun.id);
    await failConflict(ctx, pull, CONFLICT_CODES.timeout, 'Automatic conflict resolution timed out.');
    return;
  }

  if (!supportedTarget(currentRun, pull)) {
    await failConflict(
      ctx,
      pull,
      CONFLICT_CODES.targetUnsupported,
      unsupportedTargetNote(currentRun, pull),
    );
    return;
  }

  const resolver = resolverSession(ctx);
  if (resolver !== undefined) {
    await handleActiveResolver(ctx, pull, resolver);
    return;
  }

  const settling = currentAttempt(ctx);
  if (stage.manualRecheck && settling?.state === 'running' && pull.headSha !== stage.expectedHeadSha) {
    if (pull.headSha === settling.expectedHeadSha) return;
    await failConflict(ctx, pull, CONFLICT_CODES.failed, 'The pull request moved after the resolver push. Recheck the branch.');
    return;
  }

  const branchName = branchNameFor(ctx, currentRun);
  const ensured = await ctx.workspace.ensureWorkspace({
    runId: currentRun.id,
    remoteUrl: ctx.remoteUrl,
    defaultBranch: currentRun.defaultBranch,
    branchName,
    expectedHeadSha: pull.headSha,
    auth: await ctx.gitAuth(),
    ...signalOpt(ctx.signal),
  });

  if (store.run(currentRun.id)?.state !== 'resolving_conflicts') return;
  if (ensured.diverged) {
    retainDivergedWorkspace(ctx, branchName, ensured);
    await failConflict(ctx, pull, CONFLICT_CODES.failed, WORKSPACE_DIVERGED_NOTE);
    return;
  }

  const mergeCheck = await ctx.workspace.syncBaseAndTestMerge({
    workspacePath: ensured.workspacePath,
    defaultBranch: currentRun.defaultBranch,
    branchName,
    auth: await ctx.gitAuth(),
    ...signalOpt(ctx.signal),
  });

  if (store.run(currentRun.id)?.state !== 'resolving_conflicts') return;
  if (ctx.now() >= stageOf(ctx).deadlineAt) {
    await failConflict(ctx, pull, CONFLICT_CODES.timeout, 'Automatic conflict resolution timed out.');
    return;
  }

  const mergeability = classifyMergeability(pull);
  const currentStage = stageOf(ctx);
  const requestedOwnerAttempt = store
    .conflictAttempts(currentRun.id)
    .findLast(({ state, trigger }) => state === 'requested' && trigger === 'owner');

  if (
    !mergeCheck.hasConflicts &&
    mergeability === 'clean' &&
    requestedOwnerAttempt === undefined &&
    (currentStage.attempts === 0 || currentStage.manualRecheck)
  ) {
    await validateCleanPull(
      ctx,
      pull,
      ensured.workspacePath,
      ensured.relativePath,
      branchName,
      mergeCheck.baseSha,
    );
    return;
  }

  if (!mergeCheck.hasConflicts && mergeability === 'indeterminate') return;

  if (currentStage.manualRecheck && currentStage.attempts > 0) {
    await retryOrFail(
      ctx,
      pull,
      CONFLICT_CODES.failed,
      'The pull request is still conflicted after automatic resolution. Automatic resolution will retry within the limit.',
    );
    return;
  }

  if (currentStage.attempts >= currentStage.maxAttempts && requestedOwnerAttempt === undefined) {
    await failConflict(
      ctx,
      pull,
      CONFLICT_CODES.failed,
      'Automatic conflict resolution attempts are exhausted. Resolve the pull request on GitHub.',
    );
    return;
  }

  await ctx.workspace.resetToHead(ensured.workspacePath, pull.headSha, ctx.signal);
  const started = await ctx.workspace.startConflictMerge({
    workspacePath: ensured.workspacePath,
    defaultBranch: currentRun.defaultBranch,
    expectedHeadSha: pull.headSha,
    auth: await ctx.gitAuth(),
    author: ctx.author,
    ...signalOpt(ctx.signal),
  });

  if (ctx.now() >= stageOf(ctx).deadlineAt) {
    await ctx.workspace.abortMergeIfActive(ensured.workspacePath, ctx.signal);
    await ctx.workspace.resetToHead(ensured.workspacePath, pull.headSha, ctx.signal);
    await failConflict(ctx, pull, CONFLICT_CODES.timeout, 'Automatic conflict resolution timed out.');
    return;
  }

  if (!started) {
    await ctx.workspace.abortMergeIfActive(ensured.workspacePath, ctx.signal);
    await ctx.workspace.resetToHead(ensured.workspacePath, pull.headSha, ctx.signal);
    await failConflict(ctx, pull, CONFLICT_CODES.failed,
      'There is no prepared merge matching the base and pull request head. Check the branch and recheck the run.');
    return;
  }

  const usingImplementerFallback = currentRun.merger.model === 'auto';
  const model = usingImplementerFallback ? currentRun.implementer.model : currentRun.merger.model;
  const reasoningEffort = usingImplementerFallback
    ? currentRun.implementer.reasoningEffort
    : currentRun.merger.reasoningEffort;
  const latestFailed = store
    .conflictAttempts(currentRun.id)
    .findLast(({ state, outcome }) => state === 'completed' && outcome === 'failed');
  const failureGuidance = workspaceConflictGuidance(latestFailed?.problemCode ?? null);

  const phaseAgent = resolvePhaseAgent('resolve_conflicts');
  const agentScripts = phaseAgent.scripts.map((script) => script.name);
  const toolContext = conflictToolContext(ctx, currentRun, {
    pullNumber: pull.number,
    baseBranch: currentRun.defaultBranch,
    expectedBaseSha: started.baseSha,
    expectedHeadSha: pull.headSha,
  });
  const rendered = renderLocalInstruction({
    pass: 'resolve_conflicts',
    pullNumber: pull.number,
    baseBranch: currentRun.defaultBranch,
    workspacePath: ensured.workspacePath,
    bundledScripts: phaseAgent.scripts,
    planDirectory: documentPaths(currentRun.parentIssueNumber).directory,
    baseSha: started.baseSha,
    headSha: pull.headSha,
    conflictedFiles: started.conflictedFiles,
    attempt: currentStage.attempts + 1,
    maxAttempts: currentStage.maxAttempts,
    approvedIntent: toolContext.planSummary,
    failureGuidance,
    ownerGuidance: requestedOwnerAttempt?.guidance ?? null,
    customInstructions: currentRun.customInstructions,
  });

  if (!rendered.ok) {
    await ctx.workspace.abortMergeIfActive(ensured.workspacePath, ctx.signal);
    await ctx.workspace.resetToHead(ensured.workspacePath, pull.headSha, ctx.signal);
    await failConflict(
      ctx,
      pull,
      CONFLICT_CODES.failed,
      'Conflict resolution instructions exceed the size limit.',
    );
    return;
  }

  const launched = store.atomic(() => {
    const latest = store.run(currentRun.id);
    if (!latest || latest.state !== 'resolving_conflicts') return null;
    const latestStage = stageOf(ctx);
    const ownerReq = store
      .conflictAttempts(currentRun.id)
      .findLast(({ state, trigger }) => state === 'requested' && trigger === 'owner');
    if (ownerReq) {
      store.updateConflictAttempt(currentRun.id, ownerReq.attempt, {
        state: 'running',
        expectedBaseSha: started.baseSha,
        expectedHeadSha: pull.headSha,
      });
    } else {
      const attempt = store.addConflictAttempt({
        runId: currentRun.id,
        trigger: 'automatic',
        guidance: null,
        mergerModel: model,
        expectedBaseSha: started.baseSha,
        expectedHeadSha: pull.headSha,
      });
      store.updateConflictAttempt(currentRun.id, attempt.attempt, { state: 'running' });
    }
    store.updateConflictStage(currentRun.id, {
      attempts: latestStage.attempts + 1,
      expectedBaseSha: started.baseSha,
      expectedHeadSha: pull.headSha,
      testMergeBaseSha: null,
      testMergeSha: null,
      problemCode: null,
      manualRecheck: false,
    });
    if (latestStage.attempts === 0) {
      store.addActivity(currentRun.id, 'state', 'Conflict resolution running');
    } else {
      store.addActivity(
        currentRun.id,
        'note',
        `Conflict resolution retry ${latestStage.attempts + 1} of ${latestStage.maxAttempts}`,
      );
    }
    store.upsertWorkspace({
      runId: currentRun.id,
      branchName,
      workspacePath: ensured.relativePath,
      baseSha: started.baseSha,
      headSha: pull.headSha,
      state: 'busy',
      retainUntil: null,
    });
    const created = store.addSession({
      runId: currentRun.id,
      pieceId: null,
      role: 'resolver',
      workMode: 'factory_managed',
      model,
      modelSource: 'configured',
      reasoningEffort,
      sessionId: null,
      headSha: pull.headSha,
      pendingTurnId: 'resolve_conflicts',
    });
    store.addLocalTurn({
      sessionRowId: created.id,
      runId: currentRun.id,
      passKind: 'resolve_conflicts',
      baseSha: pull.headSha,
      agentPackage: phaseAgent.packageName,
      agentName: phaseAgent.agentName,
      agentSkills: phaseAgent.skills,
      agentScripts,
    });
    return { session: created, run: latest };
  });

  if (launched === null) {
    await ctx.workspace.abortMergeIfActive(ensured.workspacePath, ctx.signal);
    await ctx.workspace.resetToHead(ensured.workspacePath, pull.headSha, ctx.signal);
    return;
  }

  ctx.supervisor.enqueue({
    runId: launched.run.id,
    sessionRowId: launched.session.id,
    pieceId: null,
    passKind: 'resolve_conflicts',
    workspacePath: ensured.workspacePath,
    model,
    reasoningEffort,
    prompt: rendered.text,
    promptSummary: `Resolve merge conflicts for PR #${pull.number} (attempt ${currentStage.attempts + 1} of ${currentStage.maxAttempts})`,
    agent: phaseAgent,
    toolContext,
    copilotToken: ctx.copilotToken,
  });
}

/** Recovers or launches a local visual-evidence pass when `VISUAL_EVIDENCE_INVALID` holds a factory-managed run. */
export async function recoverFactoryVisual(ctx: LocalPhaseContext): Promise<void> {
  const watched = await watchLocalPull(ctx);
  if (watched.status !== 'open') return;
  const pull = watched.pull;

  const { store } = ctx;
  const run = store.run(ctx.run.id);
  if (!visualWaiting(run)) return;

  const resolver = resolverSession(ctx);
  const activeVisual = resolver && isVisualResolver(resolver) ? resolver : undefined;

  if (ctx.visualEvidenceEnabled === false) {
    if (activeVisual) await ctx.supervisor.abortForRun(run.id);
    store.atomic(() => {
      if (!visualWaiting(store.run(run.id))) return;
      if (activeVisual) retireLocalSession(ctx, activeVisual);
      const ws = store.workspace(run.id);
      if (ws && ws.state !== 'cleaned') {
        store.updateWorkspace(run.id, { state: 'ready', retainUntil: null });
      }
      store.resetConflictStage(run.id, pull.headSha, true);
      store.transition(run.id, ['needs_attention'], 'working', {
        ...CLEARED_ATTENTION,
        pendingFeedback: null,
      });
      store.addActivity(run.id, 'note', 'Visual evidence check disabled');
    });
    return;
  }

  const resumeVerified = (retireRow?: SessionRecord) => {
    store.atomic(() => {
      if (!visualWaiting(store.run(run.id))) return;
      if (retireRow) retireLocalSession(ctx, retireRow);
      const ws = store.workspace(run.id);
      if (ws && ws.state !== 'cleaned') {
        store.updateWorkspace(run.id, { state: 'ready', retainUntil: null });
      }
      store.resetConflictStage(run.id, pull.headSha, true);
      store.transition(run.id, ['needs_attention'], 'working', {
        ...CLEARED_ATTENTION,
        pendingFeedback: null,
      });
      store.addActivity(run.id, 'note', 'Visual evidence rechecked');
    });
  };

  const recheckOrHold = async (detail: string, retainWorkspace = true): Promise<void> => {
    const problem = await visualEvidenceProblem(effectivePhaseCtx(ctx), pull);
    if (problem === null) {
      resumeVerified();
      return;
    }
    holdVisualEvidence(effectivePhaseCtx(ctx), `${problem} ${detail}`);
    if (retainWorkspace) await retainOrCleanupWorkspace(ctx, 'retain');
  };

  const launchVisualFix = async (problem: string, queuedRetry?: SessionRecord): Promise<void> => {
    if (ctx.visualUploader === null) {
      store.atomic(() => {
        if (queuedRetry) retireLocalSession(ctx, queuedRetry);
        holdVisualEvidence(
          effectivePhaseCtx(ctx),
          `${problem} Visual evidence uploader is unavailable. Update the pull request and recheck.`,
        );
      });
      await retainOrCleanupWorkspace(ctx, 'retain');
      return;
    }

    const branchName = branchNameFor(ctx, run);
    const ensured = await ctx.workspace.ensureWorkspace({
      runId: run.id,
      remoteUrl: ctx.remoteUrl,
      defaultBranch: run.defaultBranch,
      branchName,
      expectedHeadSha: pull.headSha,
      auth: await ctx.gitAuth(),
      ...signalOpt(ctx.signal),
    });

    if (!visualWaiting(store.run(run.id))) return;

    if (ensured.diverged) {
      store.atomic(() => {
        if (queuedRetry) retireLocalSession(ctx, queuedRetry);
        retainDivergedWorkspace(ctx, branchName, ensured);
        holdVisualEvidence(effectivePhaseCtx(ctx), `${problem} ${WORKSPACE_DIVERGED_NOTE}`);
      });
      return;
    }

    await ctx.workspace.resetToHead(ensured.workspacePath, ensured.headSha, ctx.signal);

    const phaseAgent = resolvePhaseAgent('fix_visual_evidence');
    const agentScripts = phaseAgent.scripts.map((script) => script.name);
    const visualRetryGuidance = store.run(run.id)?.pendingFeedback?.trim() || null;
    const rendered = renderLocalInstruction({
      pass: 'fix_visual_evidence',
      pullNumber: pull.number,
      baseBranch: run.defaultBranch,
      workspacePath: ensured.workspacePath,
      bundledScripts: phaseAgent.scripts,
      planDirectory: documentPaths(run.parentIssueNumber).directory,
      problem,
      retryGuidance: visualRetryGuidance,
      customInstructions: run.customInstructions,
    });
    if (!rendered.ok) {
      store.atomic(() => {
        if (queuedRetry) retireLocalSession(ctx, queuedRetry);
        holdVisualEvidence(
          effectivePhaseCtx(ctx),
          `${problem} Could not request Copilot automatically. Update the pull request or retry with Copilot.`,
        );
      });
      await retainOrCleanupWorkspace(ctx, 'retain');
      return;
    }

    const launched = store.atomic(() => {
      const current = store.run(run.id);
      if (!visualWaiting(current)) return null;
      if (queuedRetry) retireLocalSession(ctx, queuedRetry);
      if (current.pendingFeedback !== null) {
        store.transition(current.id, ['needs_attention'], 'needs_attention', { pendingFeedback: null });
      }
      store.upsertWorkspace({
        runId: current.id,
        branchName,
        workspacePath: ensured.relativePath,
        baseSha: ensured.baseSha,
        headSha: ensured.headSha,
        state: 'busy',
        retainUntil: null,
      });
      const created = store.addSession({
        runId: current.id,
        pieceId: null,
        role: 'resolver',
        workMode: 'factory_managed',
        model: current.implementer.model,
        modelSource: 'configured',
        reasoningEffort: current.implementer.reasoningEffort,
        sessionId: null,
        headSha: ensured.headSha,
        pendingTurnId: 'fix_visual_evidence',
      });
      store.addLocalTurn({
        sessionRowId: created.id,
        runId: current.id,
        passKind: 'fix_visual_evidence',
        baseSha: ensured.headSha,
        agentPackage: phaseAgent.packageName,
        agentName: phaseAgent.agentName,
        agentSkills: phaseAgent.skills,
        agentScripts,
      });
      store.addActivity(current.id, 'note', 'Requested Copilot to add before/after visual evidence');
      return { session: created, run: current };
    });

    if (launched === null) return;

    ctx.supervisor.enqueue({
      runId: launched.run.id,
      sessionRowId: launched.session.id,
      pieceId: null,
      passKind: 'fix_visual_evidence',
      workspacePath: ensured.workspacePath,
      model: launched.run.implementer.model,
      reasoningEffort: launched.run.implementer.reasoningEffort,
      prompt: rendered.text,
      promptSummary: `Capture before/after visual evidence for PR #${pull.number}`,
      agent: phaseAgent,
      toolContext: conflictToolContext(ctx, launched.run),
      prepareRetry: (retrySignal) =>
        ctx.workspace.resetToHead(ensured.workspacePath, ensured.headSha, retrySignal),
      copilotToken: ctx.copilotToken,
    });
  };

  if (activeVisual !== undefined) {
    const turn = store.localTurn(activeVisual.id);
    if (turn === undefined) {
      const problem = await visualEvidenceProblem(effectivePhaseCtx(ctx), pull);
      if (problem === null) {
        resumeVerified(activeVisual);
        return;
      }
      await launchVisualFix(problem, activeVisual);
      return;
    }

    if (turn.status === 'queued' || turn.status === 'running') {
      if (ctx.supervisor.isLive(activeVisual.id)) return;
      const ws = store.workspace(run.id);
      if (ws !== undefined) {
        await ctx.workspace.resetToHead(resolveWorkspacePath(ctx, ws.workspacePath), turn.baseSha, ctx.signal);
      }
      store.atomic(() => {
        store.updateLocalTurn(activeVisual.id, {
          status: 'failed',
          errorCode: 'LOCAL_SESSION_INTERRUPTED',
          errorNote: INTERRUPTED_VISUAL_NOTE,
          endedAt: ctx.now(),
        });
        retireLocalSession(ctx, activeVisual);
      });
      await recheckOrHold(
        'Copilot failed to add visual evidence. Update the pull request or retry with Copilot.',
      );
      return;
    }

    if (turn.status === 'failed' || turn.status === 'timed_out' || turn.status === 'aborted') {
      const ws = store.workspace(run.id);
      if (ws !== undefined) {
        await ctx.workspace.resetToHead(resolveWorkspacePath(ctx, ws.workspacePath), turn.baseSha, ctx.signal);
      }
      store.atomic(() => retireLocalSession(ctx, activeVisual));
      const detail =
        turn.errorCode === 'AGENT_QUESTION' && turn.errorNote
          ? turn.errorNote
          : 'Copilot failed to add visual evidence. Update the pull request or retry with Copilot.';
      await recheckOrHold(detail);
      return;
    }

    const ws = store.workspace(run.id);
    if (ws === undefined) {
      store.atomic(() => retireLocalSession(ctx, activeVisual));
      await recheckOrHold(`${MISSING_WORKSPACE_NOTE} Update the pull request or retry with Copilot.`, false);
      return;
    }

    const wsPath = resolveWorkspacePath(ctx, ws.workspacePath);
    const scope = bindScope({
      pass: 'fix_visual_evidence', planDirectory: documentPaths(run.parentIssueNumber).directory, evidenceChannel: 'workspace',
    });
    const valid = await ctx.workspace.validateChanges(wsPath, ctx.signal);
    const diff = valid.ok ? checkPhaseDiff(scope, { complete: true, files: valid.files })
      : { kind: 'outside', paths: valid.paths } as const;
    if (diff.kind === 'outside') return rejectLocalScope(ctx, ws, activeVisual, turn, diff);
    const rejectMoved = (observed: PullInfo) => holdHandoff(effectivePhaseCtx(ctx), { kind: 'incomplete' }, {
      pass: 'fix_visual_evidence', row: activeVisual, pull: observed, startSha: turn.baseSha,
    });
    if (pull.headSha !== turn.baseSha || !await stablePullFiles(ctx.host, run, pull)) return rejectMoved(pull);
    const published = await publishStagedVisualEvidence({
      run,
      pull,
      publicationId: activeVisual.id,
      workspacePath: wsPath,
      host: ctx.host,
      effects: ctx.effects,
      phaseCtx: effectivePhaseCtx(ctx),
      uploader: ctx.visualUploader,
    });
    if (published.status === 'pending') return;

    await ctx.workspace.resetToHead(wsPath, turn.baseSha, ctx.signal);

    const fresh = await ctx.host.pull(pull.number);
    if (!fresh || fresh.state !== 'open') {
      store.atomic(() => retireLocalSession(ctx, activeVisual));
      await watchLocalPull(ctx);
      return;
    }

    if (fresh.headSha !== turn.baseSha) return rejectMoved(fresh);
    const problem = await visualEvidenceProblem(effectivePhaseCtx(ctx), fresh);
    if (problem === null) {
      resumeVerified(activeVisual);
      return;
    }

    store.atomic(() => retireLocalSession(ctx, activeVisual));
    const detail =
      published.status === 'failed'
        ? published.reason
        : 'Copilot finished without valid before/after screenshots.';
    holdVisualEvidence(
      effectivePhaseCtx(ctx),
      `${problem} ${detail} Update the pull request or retry with Copilot.`,
    );
    await retainOrCleanupWorkspace(ctx, 'retain');
    return;
  }

  const problem = await visualEvidenceProblem(effectivePhaseCtx(ctx), pull);
  if (problem === null) {
    resumeVerified();
    return;
  }

  const priorVisualForHead = store
    .sessions(run.id)
    .some(
      (session) =>
        session.role === 'resolver' &&
        session.pieceId === null &&
        session.headSha === pull.headSha &&
        store.localTurn(session.id)?.passKind === 'fix_visual_evidence',
    );
  if (!priorVisualForHead) {
    await launchVisualFix(problem);
    return;
  }

  holdVisualEvidence(effectivePhaseCtx(ctx), problem);
}
