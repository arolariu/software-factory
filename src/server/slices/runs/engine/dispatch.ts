import { domainOperation } from '../../../core/telemetry/domain.js';
import { captureCost, costObservationMarker } from '../costs.js';
import { lostAccess } from '../effects-runner.js';
import type { Phase, PhaseContext } from '../phase.js';
import { compareTurn, holdHandoff, restorePieceDecision, stablePullFiles } from '../phase-handoffs.js';
import { bindScope } from '../instructions/phase-contract.js';
import { holdVisualEvidence, visualEvidenceProblem } from '../pull-checks.js';
import { reconcileTransferredDecision } from '../review-tick.js';
import { retireByocSession, type ByocPhaseContext } from '../runtimes/byoc/context.js';
import { retireLocalSession, type LocalPhaseContext } from '../runtimes/factory-managed/context.js';
import {
  costTaskTakenUp,
  emitGithubTaskObservations,
  progressOf,
  runningSession,
} from '../runtimes/github-managed/copilot-sessions.js';
import { documentPaths } from '../runtimes/github-managed/documents.js';
import { renderGitHubInstruction } from '../runtimes/github-managed/instructions.js';
import { mention, retire } from '../runtimes/github-managed/mentions.js';
import { verifiedSessionUrl } from '../session-url.js';
import { isTerminal, isVisualEvidenceSession, visualEvidenceSubjectPrefix } from '../states.js';
import { RunAccessLost, type RunState } from '../types.js';
import { pickUsage } from '../usage.js';
import { BUSY_AGENT_TASK_STATES, LIVE_RUN_STATES, POLL_MS } from './constants.js';
import {
  isRunParked,
  isRunPlannerWaiting,
  isRunVisualWaiting,
  type createReconcileHelpers,
} from './reconcile.js';
import type { ByocPhase, EngineSharedState, LocalPhase } from './types.js';

/** Creates phase-dispatch, stopping, visual-recovery, and auth-reverification helpers for the engine. */
export function createDispatchHelpers(
  state: EngineSharedState,
  reconcile: ReturnType<typeof createReconcileHelpers>,
  cleanupHelpers: {
    cleanupWorkspace: (runId: string) => Promise<void>;
    markWorkspaceForCleanup: (runId: string) => void;
  },
) {
  const { store, effects, byoc, now, phases, localPhase, byocPhase } = state;

  const githubPhaseFor: Partial<Record<RunState, Phase>> = {
    planning: phases.githubPlanning,
    awaiting_approval: phases.githubWatch,
    working: phases.githubPieces,
    resolving_conflicts: phases.githubConflicts,
    ready_for_review: phases.githubWatch,
  };
  const factoryPhaseFor: Partial<Record<RunState, LocalPhase>> = {
    planning: localPhase.factoryPlanning,
    awaiting_approval: localPhase.factoryWatch,
    working: localPhase.factoryPieces,
    resolving_conflicts: localPhase.factoryConflicts,
    ready_for_review: localPhase.factoryWatch,
  };
  const byocPhaseFor: Partial<Record<RunState, ByocPhase>> = {
    planning: byocPhase.byocPlanning,
    awaiting_approval: byocPhase.byocWatch,
    working: byocPhase.byocPieces,
    resolving_conflicts: byocPhase.byocConflicts,
    ready_for_review: byocPhase.byocWatch,
  };

  async function stopByoc(byocCtx: ByocPhaseContext): Promise<void> {
    const { run } = byocCtx;
    await byocCtx.byoc.revokeRunLeases(run.id, 'RUN_STOPPED');
    store.atomic(() => {
      for (const session of store.sessions(run.id).filter(({ active }) => active)) {
        retireByocSession(byocCtx, session);
      }
      store.transition(run.id, ['stopping'], 'stopped', {
        attentionCode: null,
        attentionNote: null,
      });
    });
    byoc?.onTerminal?.(run.id);
  }

  async function endByoc(
    byocCtx: ByocPhaseContext,
    to: 'failed' | 'stopped',
    code: string,
  ): Promise<void> {
    const { run } = byocCtx;
    await byocCtx.byoc.revokeRunLeases(run.id, code);
    store.atomic(() => {
      for (const session of store.sessions(run.id).filter(({ active }) => active)) {
        retireByocSession(byocCtx, session);
      }
      reconcile.end(run.id, to, code);
    });
    byoc?.onTerminal?.(run.id);
  }

  async function stopLocal(localCtx: LocalPhaseContext): Promise<void> {
    const { run } = localCtx;
    await localCtx.supervisor.abortForRun(run.id);
    const stopped = store.atomic(() => {
      for (const session of store.sessions(run.id).filter(({ active }) => active)) {
        retireLocalSession(localCtx, session);
      }
      const transitioned = store.transition(run.id, ['stopping'], 'stopped', {
        attentionCode: null,
        attentionNote: null,
      });
      cleanupHelpers.markWorkspaceForCleanup(run.id);
      return transitioned;
    });
    if (stopped) state.pendingImmediateFinalize.add(run.id);
    await cleanupHelpers.cleanupWorkspace(run.id);
  }

  async function endLocal(
    localCtx: LocalPhaseContext,
    to: 'failed' | 'stopped',
    code: string,
  ): Promise<void> {
    const { run } = localCtx;
    await localCtx.supervisor.abortForRun(run.id);
    const ended = store.atomic(() => {
      for (const session of store.sessions(run.id).filter(({ active }) => active)) {
        retireLocalSession(localCtx, session);
      }
      const transitioned = store.transition(run.id, LIVE_RUN_STATES, to, {
        attentionCode: code,
        attentionNote: null,
      });
      cleanupHelpers.markWorkspaceForCleanup(run.id);
      return transitioned;
    });
    if (ended) state.pendingImmediateFinalize.add(run.id);
    await cleanupHelpers.cleanupWorkspace(run.id);
  }

  async function reauthorized(
    ctx: PhaseContext,
    localCtx?: LocalPhaseContext,
    byocCtx?: ByocPhaseContext,
  ): Promise<boolean> {
    const { run, ports } = ctx;
    if (run.workMode === 'byoc' && byocCtx) {
      try {
        if (!(await byocCtx.github.issue(run.parentIssueNumber))) {
          if (!reconcile.isOwnershipCurrent(run.id, run.ownershipEpoch)) return false;
          await endByoc(byocCtx, 'failed', 'ISSUE_GONE');
          return false;
        }
      } catch (error) {
        if (!reconcile.isOwnershipCurrent(run.id, run.ownershipEpoch)) return false;
        if (!(error instanceof RunAccessLost) && !lostAccess(error)) throw error;
        if (reconcile.endStopping(run.id)) {
          await byocCtx.byoc.revokeRunLeases(run.id, 'RUN_STOPPED');
          byoc?.onTerminal?.(run.id);
        } else {
          reconcile.schedule(run.id, now() + POLL_MS.auth);
        }
        return false;
      }
      if (!reconcile.isOwnershipCurrent(run.id, run.ownershipEpoch)) return false;
      reconcile.resumeAfterGate(run);
      return true;
    }
    if (run.workMode === 'factory_managed' && localCtx) {
      try {
        if (!(await localCtx.host.issue(run.parentIssueNumber))) {
          if (!reconcile.isOwnershipCurrent(run.id, run.ownershipEpoch)) return false;
          await endLocal(localCtx, 'failed', 'ISSUE_GONE');
          return false;
        }
        await localCtx.copilotToken();
      } catch (error) {
        if (!reconcile.isOwnershipCurrent(run.id, run.ownershipEpoch)) return false;
        if (!(error instanceof RunAccessLost) && !lostAccess(error)) throw error;
        if (reconcile.endStopping(run.id)) {
          await localCtx.supervisor.abortForRun(run.id);
          await cleanupHelpers.cleanupWorkspace(run.id);
        } else {
          reconcile.schedule(run.id, now() + POLL_MS.auth);
        }
        return false;
      }
      if (!reconcile.isOwnershipCurrent(run.id, run.ownershipEpoch)) return false;
      reconcile.resumeAfterGate(run);
      return true;
    }
    try {
      if (!(await ports.github.issue(run.parentIssueNumber))) {
        if (!reconcile.isOwnershipCurrent(run.id, run.ownershipEpoch)) return false;
        reconcile.end(run.id, 'failed', 'ISSUE_GONE');
        return false;
      }
      await ports.tasks.tasksSince(run.requesterGithubId, now());
    } catch (error) {
      if (!reconcile.isOwnershipCurrent(run.id, run.ownershipEpoch)) return false;
      if (!lostAccess(error)) throw error;
      if (!reconcile.endStopping(run.id)) reconcile.schedule(run.id, now() + POLL_MS.auth);
      return false;
    }
    if (!reconcile.isOwnershipCurrent(run.id, run.ownershipEpoch)) return false;
    reconcile.resumeAfterGate(run);
    return true;
  }

  async function recoverVisual(ctx: PhaseContext): Promise<void> {
    const {
      run,
      ports: { github },
    } = ctx;
    if (!run.pull) return;
    const resolver = store.activeSession(run.id, 'resolver', null);
    const activeVisual = resolver && isVisualEvidenceSession(resolver) ? resolver : undefined;
    const pull = await github.pull(run.pull.number);
    if (!pull || pull.state !== 'open') {
      if (activeVisual) retire(ctx, activeVisual);
      return void (await phases.githubWatch(ctx));
    }
    const evidenceOnly = async () => {
      if (!activeVisual) return true;
      const scope = bindScope({
        pass: 'fix_visual_evidence', planDirectory: documentPaths(run.parentIssueNumber).directory,
      });
      const diff = await compareTurn(github, scope, activeVisual.headSha, pull.headSha);
      if (diff.kind === 'empty' && await stablePullFiles(github, run, pull)) return true;
      holdHandoff(ctx, diff.kind === 'outside' ? diff : { kind: 'incomplete' }, {
        pass: 'fix_visual_evidence', row: activeVisual, pull, startSha: activeVisual.headSha,
      });
      return false;
    };
    if (ctx.visualEvidenceEnabled === false) {
      if (!await evidenceOnly()) return;
      store.atomic(() => {
        if (activeVisual) retire(ctx, activeVisual);
        store.resetConflictStage(run.id, pull.headSha, true);
        store.transition(run.id, ['needs_attention'], 'working', {
          attentionCode: null,
          attentionNote: null,
        });
        store.addActivity(run.id, 'note', 'Visual evidence check disabled');
      });
      return;
    }
    const resumeVerified = () => {
      store.atomic(() => {
        if (activeVisual) retire(ctx, activeVisual);
        store.resetConflictStage(run.id, pull.headSha, true);
        store.transition(run.id, ['needs_attention'], 'working', {
          attentionCode: null,
          attentionNote: null,
        });
        store.addActivity(run.id, 'note', 'Visual evidence rechecked');
      });
    };
    const postVisualFix = async (subject: string, problem: string) => {
      const rendered = renderGitHubInstruction({
        pass: 'fix_visual_evidence',
        pullNumber: pull.number,
        baseBranch: run.defaultBranch,
        planDirectory: documentPaths(run.parentIssueNumber).directory,
        keepDraft: pull.draft,
        problem,
        customInstructions: run.customInstructions,
      });
      if (!rendered.ok) {
        if (activeVisual) retire(ctx, activeVisual);
        holdVisualEvidence(
          ctx,
          `${problem} Could not request Copilot automatically. Update the pull request or retry with Copilot.`,
        );
        return;
      }
      const posted = await mention(ctx, pull, {
        role: 'resolver',
        pieceId: null,
        subject,
        body: rendered.text,
      });
      if (posted.status === 'sent') {
        store.addActivity(run.id, 'note', 'Requested Copilot to add before/after visual evidence');
        reconcile.schedule(run.id, now() + POLL_MS.active);
      } else if (posted.status === 'pending') {
        if (effects.find(run.id, 'post_comment', subject)?.state !== 'reserved') {
          reconcile.schedule(run.id, now() + POLL_MS.active);
        }
      } else {
        store.addActivity(run.id, 'note', posted.note);
        holdVisualEvidence(
          ctx,
          `${problem} Could not request Copilot automatically. Update the pull request or retry with Copilot.`,
        );
      }
    };
    if (activeVisual) {
      const subject = activeVisual.pendingTurnId as string;
      if (ctx.effects.confirmedAt(ctx, 'post_comment', subject) !== null) {
        const progress = await progressOf(ctx, activeVisual, pull);
        if (progress.kind === 'working' || progress.kind === 'waiting') {
          reconcile.schedule(run.id, now() + POLL_MS.active);
          return;
        }
        const problem = await visualEvidenceProblem(ctx, pull);
        if (!await evidenceOnly()) return;
        if (problem === null && progress.kind === 'ended') {
          resumeVerified();
          return;
        }
        retire(ctx, activeVisual, progress.kind === 'failed' ? 'failure' : undefined);
        if (progress.kind === 'agent_waiting') {
          holdVisualEvidence(
            ctx,
            'Copilot is waiting for input while adding before/after screenshots. Continue on GitHub, then recheck or retry.',
          );
          return;
        }
        if (progress.kind === 'failed') {
          holdVisualEvidence(
            ctx,
            `${problem ?? ''} Copilot failed to add visual evidence. Update the pull request or retry with Copilot.`.trim(),
          );
          return;
        }
        holdVisualEvidence(
          ctx,
          `${problem} Copilot finished without valid before/after screenshots. Update the pull request or retry with Copilot.`,
        );
        return;
      }
      const problem = await visualEvidenceProblem(ctx, pull);
      if (problem === null) {
        if (!await evidenceOnly()) return;
        resumeVerified();
        return;
      }
      if (
        !ctx.effects.attempted(ctx, 'post_comment', subject) &&
        (await runningSession(ctx, pull)) !== null
      ) {
        reconcile.schedule(run.id, now() + POLL_MS.active);
        return;
      }
      await postVisualFix(subject, problem);
      return;
    }
    const problem = await visualEvidenceProblem(ctx, pull);
    if (problem === null) {
      resumeVerified();
      return;
    }
    const prefix = visualEvidenceSubjectPrefix(pull.number);
    const firstSubject = `${prefix}1`;
    const firstEffect = effects.find(run.id, 'post_comment', firstSubject);
    if (
      effects.countByPrefix(run.id, 'post_comment', prefix) === 0 ||
      firstEffect?.state === 'reserved'
    ) {
      if ((await runningSession(ctx, pull)) !== null) {
        reconcile.schedule(run.id, now() + POLL_MS.active);
        return;
      }
      await postVisualFix(firstSubject, problem);
      return;
    }
    holdVisualEvidence(ctx, problem);
  }

  async function stop(ctx: PhaseContext): Promise<void> {
    const { run, ports } = ctx;
    for (const session of store.sessions(run.id).filter(({ active }) => active)) {
      const observationMarker = costObservationMarker(store, run.id, ctx.now());
      const task = session.sessionId === null ? null : await ports.tasks.task(session.sessionId);
      const measured = task ? pickUsage(task.usage, null) : null;
      const costEligible =
        task !== null && (session.workMode !== 'github_managed' || costTaskTakenUp(store, session, task));
      if (task) {
        const sessionUrl = verifiedSessionUrl(run, { sessionId: task.id, sessionUrl: task.url });
        const conflictResolver = session.role === 'resolver' && !isVisualEvidenceSession(session);
        const configuredModel =
          session.role === 'planner'
            ? run.planner.model
            : session.role === 'implementer'
              ? run.implementer.model
              : conflictResolver
                ? run.merger.model
                : session.role === 'resolver'
                  ? 'auto'
                  : run.reviewer.model;
        const providerPicked =
          (run.workMode === 'github_managed' && session.role !== 'planner') ||
          configuredModel === 'auto';
        const resolvedModel = providerPicked && task.model ? task.model : undefined;
        store.atomic(() => {
          const current = store.sessions(run.id).find((s) => s.id === session.id) ?? session;
          store.updateSession(session.id, {
            providerState: task.state,
            observedAt: ctx.now(),
            sessionUrl,
            ...(resolvedModel !== undefined && { model: resolvedModel, modelSource: 'provider' as const }),
            ...(measured && costEligible && { usageSource: measured.source, usage: measured.usage }),
            ...((task.state === 'completed' || task.state === 'idle') && {
              turnEndedAt: current.turnEndedAt ?? ctx.now(),
            }),
          });
          if (measured && costEligible) {
            captureCost(store, session, measured.source, task.id, measured.usage, observationMarker);
          }
          if (ctx.activityIngest && session.workMode === 'github_managed') {
            emitGithubTaskObservations({
              ingest: ctx.activityIngest,
              row: session,
              task,
              sessionUrl,
              resolvedModel,
              measured,
              costEligible,
              occurredAt: ctx.now(),
              store,
              previousSessionId: current.sessionId,
              previousProviderState: current.providerState,
            });
          }
        });
      }
      if (task && BUSY_AGENT_TASK_STATES.has(task.state)) continue;
      const remediation = reconcile.remediationRound(run, session);
      if (!remediation) {
        reconcile.retireSession(run.id, session);
        continue;
      }
      const { piece, round } = remediation;
      let outcome: 'succeeded' | 'failed' | 'detached' = 'detached';
      if (task && ['failed', 'timed_out', 'cancelled'].includes(task.state)) outcome = 'failed';
      if (task && (task.state === 'completed' || task.state === 'idle')) {
        try {
          const pull = await ports.github.pull(run.pull!.number);
          if (pull?.state === 'open') {
            outcome = pull.headSha === session.headSha ? 'failed' : 'succeeded';
            if (outcome === 'succeeded') {
              const compared = await ports.github.compare(session.headSha as string, pull.headSha);
              if (compared.complete && compared.files.length === 0) outcome = 'failed';
            }
          }
        } catch {
          outcome = 'detached';
        }
      }
      store.atomic(() => {
        reconcile.retireSession(run.id, session, { pendingTurnId: null });
        store.updateRound(run.id, piece.pieceId, round.attempt, {
          state:
            outcome === 'succeeded' ? 'concluded' : outcome === 'failed' ? 'failed' : 'discarded',
        });
        store.addActivity(run.id, 'note', `Copilot remediation: ${outcome}`, piece.pieceId);
      });
    }
    if (store.sessions(run.id).every(({ active }) => !active)) {
      const stopped = store.atomic(() =>
        store.transition(run.id, ['stopping'], 'stopped', {
          attentionCode: null,
          attentionNote: null,
        }),
      );
      if (stopped) state.pendingImmediateFinalize.add(run.id);
    }
  }

  async function dispatch(
    ctx: PhaseContext,
    localCtx?: LocalPhaseContext,
    byocCtx?: ByocPhaseContext,
  ): Promise<void> {
    const { run, ports } = ctx;
    // A generation change may have reconciled effects before reauthorization restored the run.
    if (restorePieceDecision(ctx) || await reconcileTransferredDecision(ctx)) return;
    if (run.workMode === 'byoc' && byocCtx) {
      if (run.state === 'stopping') return stopByoc(byocCtx);
      const phase = isRunParked(run)
        ? byocPhase.byocPieces
        : isRunPlannerWaiting(run)
          ? byocPhase.byocPlanning
          : byocPhaseFor[run.state];
      if (!phase) return;
      if (!(await byocCtx.github.issue(run.parentIssueNumber))) {
        return endByoc(byocCtx, 'failed', 'ISSUE_GONE');
      }
      await phase(byocCtx);
      const latest = store.run(run.id);
      if (latest && isTerminal(latest.state)) byoc?.onTerminal?.(run.id);
      return;
    }
    if (run.workMode === 'factory_managed' && localCtx) {
      if (run.state === 'stopping') return stopLocal(localCtx);
      if (isRunVisualWaiting(run)) {
        if (!(await localCtx.host.issue(run.parentIssueNumber))) {
          return endLocal(localCtx, 'failed', 'ISSUE_GONE');
        }
        return localPhase.recoverFactoryVisual(localCtx);
      }
      const phase = isRunParked(run)
        ? localPhase.factoryPieces
        : isRunPlannerWaiting(run)
          ? localPhase.factoryPlanning
          : factoryPhaseFor[run.state];
      if (!phase) return;
      if (!(await localCtx.host.issue(run.parentIssueNumber))) {
        return endLocal(localCtx, 'failed', 'ISSUE_GONE');
      }
      await domainOperation(
        'run.phase',
        { 'run.id': run.id, 'run.phase': run.state },
        () => phase(localCtx),
        undefined,
        false,
      );
      return;
    }
    if (run.state === 'stopping') return stop(ctx);
    if (isRunVisualWaiting(run) && !(await ports.github.issue(run.parentIssueNumber))) {
      return reconcile.end(run.id, 'failed', 'ISSUE_GONE');
    }
    if (isRunVisualWaiting(run)) return recoverVisual(ctx);
    const phase = isRunParked(run)
      ? phases.githubPieces
      : isRunPlannerWaiting(run)
        ? phases.githubPlanning
        : githubPhaseFor[run.state];
    if (!phase) return;
    if (!(await ports.github.issue(run.parentIssueNumber))) {
      return reconcile.end(run.id, 'failed', 'ISSUE_GONE');
    }
    await domainOperation(
      'run.phase',
      { 'run.id': run.id, 'run.phase': run.state },
      () => phase(ctx),
      undefined,
      false,
    );
  }

  return { reauthorized, dispatch };
}
