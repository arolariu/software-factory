import { isDeepStrictEqual } from 'node:util';
import type { Requester } from '../../../shared/core/types.js';
import type { LocalCheckpoint, LocalPull, LocalRunArchive } from '../../../shared/slices/artifacts/local-records.js';
import { ApiFailure } from '../../core/http/problems.js';
import { logEvent } from '../../core/telemetry/logger.js';
import type { FactoryInstanceStore } from '../settings/module.js';
import type { AccessIdentity } from './access.js';
import type { RunTakeoverPort } from './commands/commands.js';
import { RUN_LIMITS } from './constants.js';
import type { RunEngine } from './engine/types.js';
import { validatePlanDocuments } from './instructions/plan-v2.js';
import { marker } from './instructions/shared-instructions.js';
import { validateReviewDocument } from './instructions/verdict-v2.js';
import { restoreLocalHistory } from './local-checkpoint.js';
import { documentPaths, reviewPath } from './runtimes/github-managed/documents.js';
import { hydrateLocalRun } from './snapshot-hydrator.js';
import { check } from './states.js';
import type { RunStore } from './store/store.js';
import type { GitHubPort, LocalGitPort, RunRecord } from './types.js';

type Host = Pick<GitHubPort, 'branch' | 'hasCommit' | 'compareAncestry' | 'compare' | 'fileAt'>;
type PullMarkerReader = (head: string, pull: LocalPull, tag: string) => Promise<boolean>;
type History = ReturnType<typeof restoreLocalHistory>;
type Revision = History['revisions'][number];
type Review = History['reviews'][number];
type BranchPlan = Revision['plan'];
type ReviewedPiece = { review: Review; piece: BranchPlan['pieces'][number] };
type Effect = LocalCheckpoint['effects'][number];
/** The first check that fails, or `null` when all pass. */
type Reason = string | null;
/** What proves that an effect happened: the value to record, and what Git must still show, if anything. */
type Proof = { value: string; pushed?: { sha: string; tip: string }; described?: { tag: string; pull: LocalPull } };
type EffectContext = {
  host: Host; runId: string; runRef: string; pull: LocalPull | null; artifactHead: string; hadPullMarker: PullMarkerReader;
};

const PHASES_WITH_APPROVED_PLAN = new Set(['working', 'resolving_conflicts', 'ready_for_review']);

/** What would prove an effect of each kind that this device can check, when its subject names this run. */
const PROOF_RULES: { readonly [K in Effect['kind']]?: (
  subject: { kind: string; key: string; sha: string; text: string }, run: EffectContext) => Proof | null } = {
  push_branch: ({ kind, key, sha }, { runRef, pull }) =>
    kind === 'push' && key === runRef && sha && pull ? { value: sha, pushed: { sha, tip: pull.headSha } } : null,
  create_pull: ({ kind, key }, { runRef, pull }) => kind === 'pull' && key === runRef && pull ? { value: pull.key } : null,
  merge_pull: ({ kind, key, sha }, { pull }) => kind === 'merge' && pull?.state === 'merged' && pull.key === key &&
    sha === pull.reviewedHead && pull.mergedSha ? { value: pull.mergedSha } : null,
  update_pull_body: ({ key, sha, text }, { runId, pull }) => pull && key === pull.key && text === `pull-body:${key}:${sha}` &&
    /^[a-f0-9]{16,64}$/.test(sha) ? { value: sha, described: { tag: marker(runId, text), pull } } : null,
};

/** Refuses the takeover: logs the reason once and answers `TAKEOVER_UNAVAILABLE`. */
function refuse(runId: string, reason: string): never {
  logEvent('warn', 'RUN_RECOVERY_REFUSED', { 'run.id': runId, 'reason.code': reason });
  throw new ApiFailure('TAKEOVER_UNAVAILABLE');
}

/** Reads whether `tip` contains `commit`. `commit` can come from stored text, so only a full hash reaches Git. */
async function contains(host: Host, tip: string, commit: string): Promise<boolean> {
  if (!/^[0-9a-f]{40}$/.test(commit) || !await host.hasCommit(commit)) return false;
  const relation = await host.compareAncestry(commit, tip);
  return relation === 'identical' || relation === 'ahead';
}

const phaseOf = ({ status }: LocalCheckpoint) => status.resumeState ?? status.state;

/** Whether the run asks for no more conflict attempts, conflict time or plan revisions than this device allows. */
function limitsReason({ config: { conflictLimits }, conflictStage }: LocalCheckpoint, revisionCount: number): Reason {
  return check(conflictLimits.maxAttempts <= RUN_LIMITS.maxConflictAttempts, 'CONFLICT_ATTEMPTS_ABOVE_LIMIT')
    ?? check(conflictLimits.timeoutMs <= RUN_LIMITS.conflictStageMs, 'CONFLICT_TIMEOUT_ABOVE_LIMIT')
    ?? check(!conflictStage || conflictStage.maxAttempts <= conflictLimits.maxAttempts, 'CONFLICT_STAGE_ABOVE_LIMIT')
    ?? check(revisionCount <= RUN_LIMITS.maxPlanRevisions, 'PLAN_REVISIONS_ABOVE_LIMIT');
}

/** Whether the plan is as far as the phase of the run needs: waiting for a decision, or approved. */
function planReason(phase: string, revisions: readonly Revision[], approved: BranchPlan | undefined): Reason {
  return check(phase !== 'awaiting_approval' || revisions.at(-1)?.decision === null, 'NO_PLAN_AWAITS_DECISION')
    ?? check(!PHASES_WITH_APPROVED_PLAN.has(phase) || approved !== undefined, 'PLAN_NOT_APPROVED');
}

/** Whether the pieces of the run are those of the approved plan, in the same order. */
function piecesReason(pieces: LocalCheckpoint['pieces'], approved: BranchPlan | undefined): Reason {
  const kept = pieces.map(({ pieceId: id, title, scope, acceptanceChecks, dependsOn }) =>
    ({ id, title, scope, acceptanceChecks, dependsOn }));
  const planned = (approved?.pieces ?? []).map(({ id, title, scope, acceptanceChecks, dependsOn }) =>
    ({ id, title, scope, acceptanceChecks, dependsOn }));
  return check(isDeepStrictEqual(kept, planned), 'PIECES_DIFFER_FROM_PLAN');
}

/** Whether the conflict check ran for exactly these tips and passed. */
function conflictCheckReason(stage: NonNullable<LocalCheckpoint['conflictStage']>, headSha: string, baseSha: string): Reason {
  return check(stage.expectedHeadSha === headSha, 'CONFLICT_CHECK_FOR_OTHER_HEAD')
    ?? check(stage.expectedBaseSha === baseSha, 'CONFLICT_CHECK_FOR_OTHER_BASE')
    ?? check(stage.outcome === 'skipped' || stage.outcome === 'resolved', 'CONFLICT_CHECK_NOT_PASSED');
}

/** Whether a run that is ready for review has a reviewed pull request, a passed conflict check and finished pieces. */
function readinessReason(snapshot: LocalCheckpoint, pull: LocalPull): Reason {
  const { baseSha, conflictStage, pieces } = snapshot;
  if (phaseOf(snapshot) !== 'ready_for_review') return null;
  return check(pull.reviewedHead === pull.headSha, 'REVIEWED_HEAD_DIFFERS')
    ?? check(pull.reviewedBase === baseSha, 'REVIEWED_BASE_DIFFERS')
    ?? (conflictStage ? conflictCheckReason(conflictStage, pull.headSha, baseSha) : 'CONFLICT_CHECK_MISSING')
    ?? check(pieces.every(({ state }) => state === 'ready' || state === 'skipped'), 'PIECES_NOT_FINISHED');
}

/** Whether there is a pull request record exactly when the run has a pull request, at its head and not closed. */
function pullRecordReason(snapshot: LocalCheckpoint, pull: LocalPull | null, revisionCount: number): Reason {
  const headSha = snapshot.status.pull?.headSha;
  if (!headSha) return check(revisionCount === 0, 'PLAN_WITHOUT_PULL') ?? check(!pull, 'UNEXPECTED_PULL_RECORD');
  if (!pull) return 'PULL_RECORD_MISSING';
  return check(pull.headSha === headSha, 'PULL_HEAD_DIFFERS') ?? check(pull.state !== 'closed', 'PULL_CLOSED')
    ?? readinessReason(snapshot, pull);
}

/** The checks that need only the checkpoint, so that they run before anything is read from Git. */
function checkpointReason(
  snapshot: LocalCheckpoint, pull: LocalPull | null, revisions: readonly Revision[], approved: BranchPlan | undefined,
): Reason {
  return limitsReason(snapshot, revisions.length) ?? planReason(phaseOf(snapshot), revisions, approved)
    ?? piecesReason(snapshot.pieces, approved) ?? pullRecordReason(snapshot, pull, revisions.length);
}

/** Each review with the piece of the approved plan that it reviews, or `undefined` if one reviews another piece. */
function reviewedPieces(reviews: readonly Review[], approved: BranchPlan | undefined): ReviewedPiece[] | undefined {
  const pairs = reviews.map((review) => ({ review, piece: approved?.pieces.find(({ id }) => id === review.pieceId) }));
  return pairs.every((pair): pair is ReviewedPiece => pair.piece !== undefined) ? pairs : undefined;
}

/** Reads whether this device has the base commit of the run, in its target branch. */
async function baseReason(host: Host, targetSha: string, baseSha: string): Promise<Reason> {
  return check(await host.hasCommit(baseSha), 'BASE_COMMIT_MISSING')
    ?? check(await contains(host, targetSha, baseSha), 'BASE_NOT_IN_TARGET');
}

/** Reads whether a merged pull request reached the target branch through a merge commit that contains its head. */
async function mergeReason(host: Host, { headSha, mergedSha }: LocalPull, targetSha: string, integrated: boolean): Promise<Reason> {
  if (!mergedSha) return 'MERGE_COMMIT_MISSING';
  return check(integrated, 'MERGED_HEAD_NOT_INTEGRATED')
    ?? check(await contains(host, targetSha, mergedSha), 'MERGE_NOT_IN_TARGET')
    ?? check(await contains(host, mergedSha, headSha), 'PULL_HEAD_NOT_IN_MERGE');
}

/** Reads whether the pull request is where the run left it: at the run branch, or reviewed and in the target branch. */
async function pullReason(host: Host, pull: LocalPull, targetSha: string, runSha: string | null): Promise<Reason> {
  const integrated = pull.reviewedHead === pull.headSha && await contains(host, targetSha, pull.headSha);
  return check(integrated || runSha === pull.headSha, 'RUN_BRANCH_NOT_AT_PULL_HEAD')
    ?? (pull.state === 'merged' ? await mergeReason(host, pull, targetSha, integrated) : null);
}

/** Whether the plan documents committed for `revision` are valid and describe exactly its plan. */
function planDocumentsReason(
  texts: { planText: string | null; adrText: string | null }, revision: Revision, issueNumber: number,
): Reason {
  const parsed = validatePlanDocuments({ expectedIssueNumber: issueNumber, planDirectory: documentPaths(issueNumber).directory,
    ...texts });
  if (!parsed.ok) return 'PLAN_DOCUMENTS_INVALID';
  return check(isDeepStrictEqual(parsed.plan, revision.plan), 'PLAN_DOCUMENTS_DIFFER');
}

/** Reads the plan documents of issue `issueNumber` as committed at `sha`. */
async function readPlanDocuments(host: Host, issueNumber: number, sha: string) {
  const paths = documentPaths(issueNumber);
  return { planText: await host.fileAt(paths.plan, sha), adrText: await host.fileAt(paths.adr, sha) };
}

/** Reads whether the plan of `revision` is committed in the pull request, in documents that describe exactly it. */
async function revisionReason(host: Host, revision: Revision, pullHead: string, issueNumber: number): Promise<Reason> {
  return check(await contains(host, pullHead, revision.headSha), 'PLAN_COMMIT_NOT_IN_PULL')
    ?? planDocumentsReason(await readPlanDocuments(host, issueNumber, revision.headSha), revision, issueNumber);
}

/** Whether the commit of a review changes only its document, without moving it. */
function reviewDiffReason({ complete, files }: Awaited<ReturnType<Host['compare']>>, path: string): Reason {
  return check(complete, 'REVIEW_DIFF_INCOMPLETE') ?? check(files.length === 1, 'REVIEW_DIFF_NOT_ONE_FILE')
    ?? check(files[0]?.path === path, 'REVIEW_DIFF_OTHER_FILE') ?? check(!files[0]?.previousPath, 'REVIEW_DOCUMENT_MOVED');
}

/** Whether the committed review document is valid and records the verdict that was exported. */
function reviewDocumentReason(text: string | null, { review, piece }: ReviewedPiece): Reason {
  const { pieceId, attempt: round, headSha, verdict } = review;
  const parsed = validateReviewDocument({ text,
    expected: { pieceId, round, headSha, acceptanceCheckCount: piece.acceptanceChecks.length } });
  if (!parsed.ok) return 'REVIEW_DOCUMENT_INVALID';
  return check(isDeepStrictEqual(parsed.verdict, verdict), 'REVIEW_DOCUMENT_DIFFERS');
}

/** Reads whether a review is committed in the pull request, alone on top of its reviewed head, with its verdict. */
async function reviewReason(host: Host, reviewed: ReviewedPiece, pullHead: string, issueNumber: number): Promise<Reason> {
  const { pieceId, attempt, headSha, documentSha } = reviewed.review;
  const path = reviewPath(issueNumber, pieceId, attempt);
  return check(await contains(host, pullHead, documentSha), 'REVIEW_NOT_IN_PULL')
    ?? check(await contains(host, documentSha, headSha), 'REVIEW_NOT_ON_REVIEWED_HEAD')
    ?? reviewDiffReason(await host.compare(headSha, documentSha), path)
    ?? reviewDocumentReason(await host.fileAt(path, documentSha), reviewed);
}

/** What would prove `effect`, or `null` if nothing that this device can read could. */
function proofOf(effect: Effect, run: EffectContext): Proof | null {
  const [kind = '', key = '', sha = ''] = effect.subject.split(':');
  return PROOF_RULES[effect.kind]?.({ kind, key, sha, text: effect.subject }, run) ?? null;
}

/** Reads whether Git shows what `proof` needs: the pushed commit in the pull request, or the marker in its description. */
async function evidenceReason({ pushed, described }: Proof, run: EffectContext): Promise<Reason> {
  if (pushed) return check(await contains(run.host, pushed.tip, pushed.sha), 'PUSHED_COMMIT_NOT_IN_PULL');
  if (!described) return null;
  const { tag, pull } = described;
  return check(pull.body.includes(tag) || await run.hadPullMarker(run.artifactHead, pull, tag), 'PULL_MARKER_MISSING');
}

/** Reads the proof of each effect that did not fail, in order, or the reason of the first one that has none. */
async function proveEffects(
  effects: readonly Effect[], run: EffectContext,
): Promise<{ reason: string } | { reason: null; proofs: ReadonlyMap<Effect, string> }> {
  const proofs = new Map<Effect, string>();
  for (const effect of effects) {
    if (effect.state === 'failed') continue;
    const proof = proofOf(effect, run);
    if (!proof) return { reason: 'EFFECT_WITHOUT_PROOF' };
    const reason = await evidenceReason(proof, run)
      ?? check(effect.state !== 'confirmed' || effect.providerRef === proof.value, 'EFFECT_PROOF_DIFFERS');
    if (reason !== null) return { reason };
    proofs.set(effect, proof.value);
  }
  return { reason: null, proofs };
}

/** Copies of `effects` in which each effect that `proofs` proves and that was not confirmed yet is confirmed. */
function confirmEffects(effects: readonly Effect[], proofs: ReadonlyMap<Effect, string>): Effect[] {
  return effects.map((effect) => {
    const proof = proofs.get(effect);
    return proof === undefined || effect.state === 'confirmed' ? effect
      : { ...effect, state: 'confirmed', providerRef: proof, problemCode: null };
  });
}

/**
 * Decides whether this device may take over a Classic Git run from its exported `archive`. The checkpoint must stay
 * within the limits of this device and agree with what Git shows, and Git must prove each effect that did not fail.
 * Returns what the owner confirms, and the effects confirmed by their proofs; `archive` stays unchanged. A refusal logs
 * the first check that failed as `RUN_RECOVERY_REFUSED` and answers `TAKEOVER_UNAVAILABLE`.
 */
export async function verifyLocalRecovery(
  host: Host, archive: LocalRunArchive, hadPullMarker: PullMarkerReader = async () => false,
) {
  const { snapshot, history, pull } = archive;
  const { runId, issueKey, targetRef, runRef } = snapshot;
  const issueNumber = Number(issueKey);
  const { revisions, reviews } = restoreLocalHistory(snapshot, history);
  const approved = revisions.find((revision) => revision.decision === 'approve')?.plan;
  const refuseIf = (reason: Reason) => { if (reason !== null) refuse(runId, reason); };
  refuseIf(checkpointReason(snapshot, pull, revisions, approved));
  const reviewed = reviewedPieces(reviews, approved);
  if (!reviewed) refuse(runId, 'REVIEW_OF_UNKNOWN_PIECE');
  const targetSha = (await host.branch(targetRef))?.sha;
  const runSha = (await host.branch(runRef))?.sha ?? null;
  if (!targetSha) refuse(runId, 'TARGET_BRANCH_MISSING');
  refuseIf(await baseReason(host, targetSha, snapshot.baseSha));
  if (!pull) refuseIf(check(!runSha, 'RUN_BRANCH_WITHOUT_PULL'));
  else {
    refuseIf(await pullReason(host, pull, targetSha, runSha));
    for (const revision of revisions) refuseIf(await revisionReason(host, revision, pull.headSha, issueNumber));
    for (const item of reviewed) refuseIf(await reviewReason(host, item, pull.headSha, issueNumber));
  }
  const proven = await proveEffects(snapshot.effects, { host, runId, runRef, pull, artifactHead: archive.headSha, hadPullMarker });
  if (proven.reason !== null) refuse(runId, proven.reason);
  const effects = confirmEffects(snapshot.effects, proven.proofs);
  const pendingEffects = effects.filter((effect, index) => effect !== snapshot.effects[index]).length;
  return {
    local: { artifactHead: archive.headSha, issueKey, targetRef, targetSha, runRef, runSha,
      planRevision: revisions.at(-1)?.revision ?? null, pendingEffects },
    effects,
  };
}

export function createLocalRecovery(
  connector: LocalGitPort, store: RunStore, instance: FactoryInstanceStore, identity: AccessIdentity,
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
      const { local, effects } = await verifyLocalRecovery(host, archive, checkpoints.hadPullMarker);
      return { ...archive, snapshot: { ...archive.snapshot, effects }, local };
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
      for (const run of store.runs(owner.id, { connectionId, active: true })) {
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
