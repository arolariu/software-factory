import Value from 'typebox/value';
import type { RunBranchSnapshot } from '../../../shared/slices/artifacts/branch-metadata.js';
import type { LocalCheckpoint } from '../../../shared/slices/artifacts/local-records.js';
import { sha256Hex } from '../../core/security/digest.js';
import { phaseRules } from './instructions/phase-contract.js';
import { repoRelativePathSchema } from './instructions/primitives.js';
import { validateReviewVerdict, verdictV2Limits } from './instructions/verdict-v2.js';
import { copiesNativeReview, hasNativeMarker, validNativeContinuations } from './native-review.js';
import { ownerFixMention } from './runtimes/github-managed/mentions.js';
import { pieceDecisionAttention } from './states.js';
import type { ScopeHold } from './types.js';

type Snapshot = RunBranchSnapshot | LocalCheckpoint;
type Piece = Snapshot['pieces'][number];
type Round = Snapshot['reviewRounds'][number];
type Decision = NonNullable<NonNullable<Piece['reviewControl']>['decision']>;

export function transferredHoldId(runId: string, holdId: string, epoch: number): string {
  return sha256Hex(JSON.stringify([runId, holdId, epoch]));
}

/** A retired reviewer can leave a hold without a session pointer. The round still identifies that session. */
export function matchesReviewStart(
  hold: ScopeHold, workMode: string, rounds: readonly Pick<Round, 'pieceId' | 'attempt' | 'headSha' | 'reviewerSession'>[],
  sessions: readonly Pick<Snapshot['sessions'][number], 'id' | 'role' | 'workMode' | 'pieceId' | 'headSha'>[],
): boolean {
  const round = rounds.find((r) => r.pieceId === hold.pieceId && r.attempt === hold.attempt);
  return !!round && round.headSha === hold.startSha && (!hold.sessionRowId || round.reviewerSession === hold.sessionRowId) &&
    sessions.some((s) => s.id === round.reviewerSession && s.role === 'reviewer' && s.workMode === workMode &&
      s.pieceId === hold.pieceId && s.headSha === round.headSha);
}

function validHold(snapshot: Snapshot): boolean {
  const hold = snapshot.phaseHold;
  if (!hold) return !['PHASE_SCOPE_INVALID', 'PHASE_DIFF_INCOMPLETE'].includes(snapshot.status.attentionCode ?? '');
  const { kind } = phaseRules[hold.pass];
  const piece = snapshot.pieces.find((p) => p.pieceId === hold.pieceId);
  const role = kind === 'review' ? 'reviewer' : kind === 'piece' ? 'implementer' : kind === 'plan' ? 'planner' : 'resolver';
  if ((!hold.branchName && !hold.pullNumber) || hold.paths.some((path) => !Value.Check(repoRelativePathSchema, path)) ||
      (kind === 'piece' || kind === 'review') !== (hold.pieceId !== null) ||
      (hold.pieceId !== null && !piece) ||
      (kind === 'piece' && piece?.reviewControl?.lastUnchangedFixAttempt && hold.startSha !== snapshot.status.pull?.headSha) ||
      (hold.sessionRowId && !snapshot.sessions.some((s) => s.id === hold.sessionRowId && s.role === role &&
        s.workMode === snapshot.config.workMode && s.pieceId === hold.pieceId))) return false;
  return hold.pass !== 'review_piece' ||
    matchesReviewStart(hold, snapshot.config.workMode, snapshot.reviewRounds, snapshot.sessions);
}

function validNative(decision: Decision, round: Round, source: Round | undefined, pullNumber: number): boolean {
  const native = decision.nativeReview;
  if (!native) return round.apiReviewStatus !== 'completed' && round.apiReviewStatus !== 'pending' && !hasNativeMarker(round);
  if (native.pullNumber !== pullNumber || round.apiReviewStatus !== 'completed' ||
      round.apiReviewProviderRef !== native.providerRef || round.apiReviewHeadSha !== native.headSha ||
      round.apiReviewFindingCount !== native.findingCount ||
      (native.findingCount && !/^FEEDBACK_[0-9a-f]{64}$/.test(round.apiReviewReason ?? ''))) return false;
  if (native.headSha === decision.branchHeadSha) return true;
  return !!source && copiesNativeReview(source, round, decision.branchHeadSha);
}

function matchingReviewer(snapshot: Snapshot, round: Round): boolean {
  const reviewer = snapshot.sessions.find((s) => s.id === round.reviewerSession);
  return !!reviewer && (!reviewer.active || round.state === 'reviewing') && reviewer.pieceId === round.pieceId &&
    reviewer.role === 'reviewer' && reviewer.workMode === snapshot.config.workMode && reviewer.headSha === round.headSha;
}

function validDecision(snapshot: Snapshot, piece: Piece, decision: Decision, round: Round, source: Round | undefined) {
  const { pull } = snapshot.status;
  const { disposition, claimedSessionId, reviewedSha, branchHeadSha, reviewAttempt } = decision;
  const accepted = disposition === 'accepted';
  const claimed = disposition === 'claimed';
  const ending = ['stopped', 'stopping', 'failed'].includes(snapshot.status.state);
  if (!pull || decision.ownershipEpoch > snapshot.ownership.epoch || reviewAttempt !== round.attempt ||
      round.headSha !== reviewedSha || claimed !== (claimedSessionId !== null) ||
      Buffer.byteLength(JSON.stringify({ ...decision, guidance: null })) > 65_536 ||
      !validNative(decision, round, source, pull.number)) return false;
  if (accepted) {
    if (round.state !== 'concluded' || !['ready', 'merged', 'closed'].includes(piece.state)) return false;
  } else {
    const posted = piece.state === 'in_review' && round.state === 'posted';
    // Stopping a native remediation can retire its round before the final snapshot.
    const following = claimed && piece.state === 'revising' && (round.state === 'followed_up' || ending);
    if (!ending && (snapshot.status.resumeState ?? snapshot.status.state) !== 'working') return false;
    if (pull.headSha !== branchHeadSha || (!posted && !following)) return false;
  }
  if (!matchingReviewer(snapshot, round)) return false;
  const subject = ownerFixMention(snapshot.config.workMode, piece.pieceId, decision);
  const mention = snapshot.effects.find((e) => e.kind === 'post_comment' && e.subject === subject);
  if (mention && (!claimed || mention.pieceId !== piece.pieceId)) return false;
  if (claimedSessionId) {
    const row = snapshot.sessions.find((s) => s.id === claimedSessionId);
    if (!row || row.pieceId !== piece.pieceId || row.role !== 'implementer' || row.workMode !== snapshot.config.workMode ||
        row.headSha !== branchHeadSha || (row.pendingTurnId !== null && row.pendingTurnId !== (subject ?? 'fix_piece'))) return false;
    if (subject && !ending) {
      const sent = mention && !['reserved', 'failed'].includes(mention.state);
      if (sent ? !row.active : piece.state === 'revising') return false;
    }
  }
  const { verdict } = round;
  if (!verdict || Buffer.byteLength(JSON.stringify(verdict)) > verdictV2Limits.maxBlockBytes ||
      !validateReviewVerdict(verdict, { pieceId: piece.pieceId, headSha: reviewedSha,
        round: reviewAttempt, acceptanceCheckCount: piece.acceptanceChecks.length }, 'history').ok) return false;
  const count = verdict.findings.length + decision.failingChecks.length + (decision.nativeReview?.findingCount ?? 0);
  return count > 0 && count === piece.openFindings;
}

/** Validate all cross-record references before a mirror replacement or ownership CAS. Old epochs are evidence only. */
export function validSnapshotHandoffs(snapshot: Snapshot, choices = 'pieceDecisions' in snapshot ? snapshot.pieceDecisions : undefined) {
  if (!validHold(snapshot)) return false;
  const records = choices ?? [];
  if (new Set(records.map((r) => r.id)).size !== records.length ||
      new Set(records.map((r) => r.requestId)).size !== records.length ||
      records.some((r) => r.runId !== snapshot.runId || r.ownershipEpoch > snapshot.ownership.epoch ||
        !snapshot.pieces.some((p) => p.pieceId === r.pieceId && p.reviewControl))) return false;
  const identities = new Set<string>();
  let pending = false;
  for (const piece of snapshot.pieces) {
    const control = piece.reviewControl;
    if (!control) continue;
    const { automaticClosed, ownerCycles, decision, lastUnchangedFixAttempt, version } = control;
    const rounds = snapshot.reviewRounds.filter((r) => r.pieceId === piece.pieceId).sort((a, b) => a.attempt - b.attempt);
    const current = rounds.at(-1);
    const source = rounds.find((r) => r.attempt === lastUnchangedFixAttempt);
    const history = records.filter((r) => r.pieceId === piece.pieceId);
    if (source?.apiReviewStatus === 'completed' &&
        rounds.some((r) => r.attempt >= source.attempt && !matchingReviewer(snapshot, r))) return false;
    if ((automaticClosed && (piece.state === 'pending' || piece.state === 'implementing')) ||
        (!automaticClosed && (history.length || decision || lastUnchangedFixAttempt)) ||
        (lastUnchangedFixAttempt && (!source ||
          !validNativeContinuations(rounds, source, snapshot.status.pull?.headSha, snapshot.phaseHold))) ||
        ownerCycles !== history.filter((h) => h.action === 'request_fix').length ||
        history.some((h) => h.version >= version || !current || h.reviewAttempt > current.attempt ||
          (h.action === 'accept' && h.id !== decision?.id) ||
          rounds.some((r) => r.attempt === h.reviewAttempt && r.headSha !== h.reviewedSha))) return false;
    if (!decision) continue;
    if (!current || identities.has(decision.id) || !validDecision(snapshot, piece, decision, current, source)) return false;
    identities.add(decision.id);
    const row = records.find((r) => r.id === decision.id);
    if (decision.disposition === 'pending') {
      if (row) return false;
      pending = true;
    } else if (!row || row.pieceId !== piece.pieceId || row.ownershipEpoch !== decision.ownershipEpoch ||
        row.action !== (decision.disposition === 'accepted' ? 'accept' : 'request_fix') ||
        row.version + (decision.disposition === 'claimed' ? 2 : 1) !== version ||
        row.evidenceDigest !== decision.evidenceDigest || row.reviewAttempt !== decision.reviewAttempt ||
        row.reviewedSha !== decision.reviewedSha || row.branchHeadSha !== decision.branchHeadSha ||
        row.reason !== decision.reason) return false;
  }
  return pending || snapshot.status.attentionCode !== pieceDecisionAttention;
}
