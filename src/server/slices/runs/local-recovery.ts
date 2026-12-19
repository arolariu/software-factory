import { isDeepStrictEqual } from 'node:util';
import type { Requester } from '../../../shared/core/types.js';
import type { LocalPull, LocalRunArchive } from '../../../shared/slices/artifacts/local-records.js';
import { ApiFailure } from '../../core/http/problems.js';
import type { LocalGitConnector } from '../repo-connectors/module.js';
import type { FactoryInstanceStore } from '../settings/module.js';
import type { AccessIdentity } from './access.js';
import type { RunTakeoverPort } from './commands/commands.js';
import type { RunEngine } from './engine/types.js';
import { validatePlanDocuments } from './instructions/plan-v2.js';
import { marker } from './instructions/shared-instructions.js';
import { validateReviewDocument } from './instructions/verdict-v2.js';
import { restoreLocalHistory } from './local-checkpoint.js';
import { documentPaths, reviewPath } from './runtimes/github-managed/documents.js';
import { hydrateLocalRun } from './snapshot-hydrator.js';
import type { RunStore } from './store/store.js';
import { runLimits, type GitHubPort, type RunRecord } from './types.js';

function unavailable(): never {
  throw new ApiFailure('TAKEOVER_UNAVAILABLE');
}

export async function verifyLocalRecovery(
  host: Pick<GitHubPort, 'branch' | 'hasCommit' | 'compareAncestry' | 'compare' | 'fileAt'>,
  archive: LocalRunArchive,
  hadPullMarker?: (head: string, pull: LocalPull, tag: string) => Promise<boolean>,
) {
  const { snapshot, history, pull } = archive;
  const { revisions, reviews } = restoreLocalHistory(snapshot, history);
  const { targetRef, runRef, status, issueKey, conflictStage } = snapshot;
  const issueNumber = Number(issueKey);
  const targetSha = (await host.branch(targetRef))?.sha;
  const runSha = (await host.branch(runRef))?.sha ?? null;
  if (!targetSha || !await host.hasCommit(snapshot.baseSha) ||
    snapshot.config.conflictLimits.maxAttempts > runLimits.maxConflictAttempts ||
    snapshot.config.conflictLimits.timeoutMs > runLimits.conflictStageMs ||
    (conflictStage && conflictStage.maxAttempts > snapshot.config.conflictLimits.maxAttempts) ||
    revisions.length > runLimits.maxPlanRevisions) unavailable();
  const contains = async (tip: string, commit: string) => {
    if (!/^[0-9a-f]{40}$/.test(commit) || !await host.hasCommit(commit)) return false;
    const relation = await host.compareAncestry(commit, tip);
    return relation === 'identical' || relation === 'ahead';
  };
  if (!await contains(targetSha, snapshot.baseSha)) unavailable();
  const approved = revisions.find((rev) => rev.decision === 'approve');
  const phase = status.resumeState ?? status.state;
  if (phase === 'awaiting_approval' && revisions.at(-1)?.decision !== null) unavailable();
  if (['working', 'resolving_conflicts', 'ready_for_review'].includes(phase) && !approved) unavailable();
  if ((approved?.plan.pieces.length ?? 0) !== snapshot.pieces.length ||
    snapshot.pieces.some((piece, i) => {
      const original = approved?.plan.pieces[i];
      return !original || original.id !== piece.pieceId || original.title !== piece.title ||
        original.scope !== piece.scope || !isDeepStrictEqual(original.acceptanceChecks, piece.acceptanceChecks) ||
        !isDeepStrictEqual(original.dependsOn, piece.dependsOn);
    })) unavailable();
  const finalSha = status.pull?.headSha;
  if (finalSha) {
    if (!pull || pull.headSha !== finalSha || pull.state === 'closed') unavailable();
    const integrated = pull.reviewedHead === finalSha && await contains(targetSha, finalSha);
    if (!integrated && runSha !== finalSha) unavailable();
    if (pull.state === 'merged' && (!integrated || !pull.mergedSha ||
      !await contains(targetSha, pull.mergedSha) || !await contains(pull.mergedSha, finalSha))) unavailable();
    if (phase === 'ready_for_review' && (pull.reviewedHead !== finalSha || pull.reviewedBase !== snapshot.baseSha ||
      conflictStage?.expectedHeadSha !== finalSha || conflictStage.expectedBaseSha !== snapshot.baseSha ||
      (conflictStage.outcome !== 'skipped' && conflictStage.outcome !== 'resolved') ||
      snapshot.pieces.some((piece) => piece.state !== 'ready' && piece.state !== 'skipped'))) unavailable();
  } else if (runSha || revisions.length || pull) unavailable();
  for (const { reviewControl } of snapshot.pieces) {
    const start = reviewControl?.pieceStartSha;
    if (start && (!finalSha || !await contains(finalSha, start))) unavailable();
  }
  const plannerBase = snapshot.sessions.find((s) => s.role === 'planner')?.headSha;
  if (plannerBase && !await contains(finalSha ?? targetSha, plannerBase)) unavailable();
  const hold = snapshot.phaseHold;
  if (hold && ((hold.branchName && hold.branchName !== runRef) ||
      (hold.baseSha && !await host.hasCommit(hold.baseSha)) || (hold.startSha && !await host.hasCommit(hold.startSha)))) unavailable();
  const paths = documentPaths(issueNumber);
  for (const revision of revisions) {
    const sha = revision.headSha;
    if (!sha || !finalSha || !await contains(finalSha, sha)) unavailable();
    const parsed = validatePlanDocuments({ expectedIssueNumber: issueNumber, planDirectory: paths.directory,
      planText: await host.fileAt(paths.plan, sha), adrText: await host.fileAt(paths.adr, sha) });
    if (!parsed.ok || !isDeepStrictEqual(parsed.plan, revision.plan)) unavailable();
  }
  for (const { pieceId, attempt, verdict, headSha, documentSha } of reviews) {
    const piece = approved?.plan.pieces.find((p) => p.id === pieceId);
    if (!piece || !finalSha || !await contains(finalSha, documentSha) || !await contains(documentSha, headSha)) unavailable();
    const path = reviewPath(issueNumber, pieceId, attempt);
    const diff = await host.compare(headSha, documentSha);
    if (!diff.complete || diff.files.length !== 1 || diff.files[0]?.path !== path || diff.files[0].previousPath) unavailable();
    const parsed = validateReviewDocument({ text: await host.fileAt(path, documentSha),
      expected: { pieceId, round: attempt, headSha, acceptanceCheckCount: piece.acceptanceChecks.length } }, 'history');
    if (!parsed.ok || !isDeepStrictEqual(parsed.verdict, verdict)) unavailable();
  }

  let pendingEffects = 0;
  for (const effect of snapshot.effects) {
    if (effect.state === 'failed') continue;
    const [kind, key, sha] = effect.subject.split(':');
    let proof: string | undefined;
    if (effect.kind === 'push_branch' && kind === 'push' && key === runRef && sha && finalSha &&
      await contains(finalSha, sha)) proof = sha;
    if (effect.kind === 'create_pull' && kind === 'pull' && key === runRef && pull) proof = pull.key;
    if (effect.kind === 'merge_pull' && kind === 'merge' && pull?.state === 'merged' && pull.key === key &&
      pull.mergedSha && sha === pull.reviewedHead) proof = pull.mergedSha;
    if (effect.kind === 'update_pull_body' && pull && key === pull.key && sha &&
      effect.subject === `pull-body:${key}:${sha}` && /^[a-f0-9]{16,64}$/.test(sha)) {
      const tag = marker(snapshot.runId, effect.subject);
      if (pull.body.includes(tag) || await hadPullMarker?.(archive.headSha, pull, tag)) proof = sha;
    }
    if (!proof) unavailable();
    if (effect.state !== 'confirmed') {
      pendingEffects++;
      effect.state = 'confirmed';
      effect.providerRef = proof;
      effect.problemCode = null;
    } else if (effect.providerRef !== proof) unavailable();
  }
  return { artifactHead: archive.headSha, issueKey, targetRef, targetSha, runRef, runSha,
    planRevision: revisions.at(-1)?.revision ?? null, pendingEffects };
}

export function createLocalRecovery(
  connector: LocalGitConnector, store: RunStore, instance: FactoryInstanceStore, identity: AccessIdentity,
  engine: Pick<RunEngine, 'refreshRun'>, flush: (runId: string) => Promise<void> | undefined,
) {
  function hydrate(owner: Requester, id: string, archive: LocalRunArchive) {
    const connection = connector.resolve(id, owner);
    if (!connection) throw new ApiFailure('NOT_FOUND');
    hydrateLocalRun(archive, connection, owner.id, instance.get().instanceId, store);
  }
  connector.bindRunHistory({ atomic: store.atomic, hydrate });

  const port: RunTakeoverPort = {
    async readRemoteSnapshot(owner, run) {
      const binding = await connector.verify(run.connectionId, owner);
      const checkpoints = connector.checkpoints(binding);
      const archive = await checkpoints.read(run.id);
      const { host } = await connector.runHost(owner, run.connectionId, run);
      return { ...archive, local: await verifyLocalRecovery(host, archive, checkpoints.hadPullMarker) };
    },
    async validateAccount(owner, run, accountId, intent) {
      const binding = connector.requireBinding(run.connectionId, owner);
      if (intent === 'resume') {
        if (!identity.copilotLaunchAccount(owner, accountId)) throw new ApiFailure('COPILOT_REAUTH_REQUIRED');
        await identity.readCopilotToken(accountId, owner);
      }
      return { connectionGeneration: binding.generation };
    },
    async inspectProvenance() { return { verified: false, reason: 'unsigned_commit' }; },
    async commitSnapshot(owner, run, { expectedHeadSha, local, bytes }) {
      if (!local || local.artifactHead !== expectedHeadSha) throw new ApiFailure('INVALID_REQUEST');
      const binding = connector.requireBinding(run.connectionId, owner);
      return connector.checkpoints(binding).claim(run.id, expectedHeadSha, bytes,
        local.targetSha, local.runRef, local.runSha);
    },
    hydrateRemote(owner, run, remote) {
      if (!remote.local) throw new ApiFailure('INVALID_REQUEST');
      hydrate(owner, run.connectionId, remote);
    },
    recordCommitted() {
      // The connector advanced its verified artifact head in the same receipt transaction.
    },
  };

  return {
    takeover: (owner: Requester, run: RunRecord) => connector.resolve(run.connectionId, owner) ? port : undefined,
    async sync(owner: Requester, connectionId: string) {
      const binding = await connector.verify(connectionId, owner);
      for (const run of store.runs(owner.id, { connectionId, active: true }, null, -1)) {
        if (run.syncMode === 'mirrored') {
          if (store.getTakeoverIntent(run.id)) {
            const archive = await connector.checkpoints(binding).read(run.id);
            hydrate(owner, connectionId, archive);
          }
        } else if (run.state === 'ready_for_review') {
          await engine.refreshRun(run.id, undefined, 'ready_for_review');
          await flush(run.id);
        }
      }
    },
  };
}
