import { isDeepStrictEqual } from 'node:util';
import Value from 'typebox/value';
import type { Requester } from '../../../shared/core/types.js';
import type { PieceDecisionEvidenceDto } from '../../../shared/slices/runs/schemas.js';
import { ApiFailure } from '../../core/http/problems.js';
import { publicHttpsUrl } from '../../core/provider/http.js';
import { ACCESS_LOSS_PROBLEM } from './engine/constants.js';
import { planV2Limits } from './instructions/plan-v2.js';
import { nonBlankString } from './instructions/primitives.js';
import { validateReviewVerdict, verdictV2Limits } from './instructions/verdict-v2.js';
import { hasNativeMarker } from './native-review.js';
import { pendingPieceReview, recordedReviewer } from './phase-handoffs.js';
import type { RunReadsDeps } from './reads.js';
import { matchesDecisionEvidence, nativeFeedback, readReviewEvidence } from './review-evidence.js';
import { decisionActions } from './states.js';
import {
  RunAccessLost, type CopilotReviewFeedback, type PieceDecision, type PieceRecord, type RoundRecord, type RunRecord,
  type SessionRecord,
} from './types.js';

type Disclosure = PieceDecisionEvidenceDto;
const criterionText = nonBlankString(planV2Limits.maxAcceptanceCheckChars);

/** Stored rows are authoritative for accepted reviews, including after another piece moves the PR. */
export function storedReview(piece: PieceRecord, round: RoundRecord | undefined, decision: PieceDecision) {
  if (!round?.verdict || round.attempt !== decision.reviewAttempt || round.headSha !== decision.reviewedSha ||
      Buffer.byteLength(JSON.stringify(round.verdict)) > verdictV2Limits.maxBlockBytes ||
      !piece.acceptanceChecks.every((check) => Value.Check(criterionText, check))) return null;
  const checked = validateReviewVerdict(round.verdict, {
    pieceId: piece.pieceId, round: round.attempt, headSha: round.headSha, acceptanceCheckCount: piece.acceptanceChecks.length,
  }, 'history');
  if (!checked.ok) return null;
  const count = checked.verdict.findings.length + (decision.nativeReview?.findingCount ?? 0) + decision.failingChecks.length;
  return count && count === piece.openFindings ? checked.verdict : null;
}

function disclosedRows(piece: PieceRecord, round: RoundRecord | undefined, decision: PieceDecision) {
  const verdict = storedReview(piece, round, decision);
  const criteriaChecks = verdict?.criteriaChecks.map((check) => ({
    ...check, criterion: piece.acceptanceChecks[check.index - 1]!,
  })) ?? null;
  const findings = verdict?.findings.map((finding) => {
    const check = criteriaChecks?.find(({ index }) => index === finding.criterionIndex);
    return { ...finding, source: 'review' as const, criterion: check?.criterion ?? null, evidence: check?.evidence ?? null };
  }) ?? null;
  const failedChecks: Disclosure['failedChecks'] = decision.failingChecks.map(({ name, outcome, url, unrelated }) => ({
    name, outcome, source: 'check', url: publicHttpsUrl(url), attribution: unrelated ? 'unrelated' : 'unknown',
    ...(unrelated && { unrelated }),
  }));
  return { findings, criteriaChecks, failedChecks };
}

function feedbackRows(items: CopilotReviewFeedback[]) {
  return items.map(({ source, body, path, line }) => ({
    source, body, ...(path !== undefined && { path }), ...(line !== undefined && { line }),
  }));
}

export function phaseProblem(
  deps: RunReadsDeps, run: RunRecord, pieces: readonly PieceRecord[], sessions: readonly SessionRecord[],
) {
  if (deps.access(run.connectionId, { id: run.requesterId }) !== 'valid') return 'ACCESS_UNVERIFIED';
  if (deps.currentBinding?.(run) === false) return 'RUN_STATE_CHANGED';
  if (deps.offered?.(run) === false) return 'RUNS_DISABLED';
  if (sessions.some(({ active }) => active)) return 'SESSION_ACTIVE';
  if (pieces.some(({ blocker }) => blocker === 'effect_uncertain') ||
      deps.effects.unsettled(run.id).some(({ state }) => state === 'in_flight' || state === 'uncertain')) return 'EFFECT_UNCERTAIN';
  return null;
}

function binding(deps: RunReadsDeps, owner: Requester, runId: string, decisionId: string) {
  const { store } = deps;
  const run = store.run(runId);
  if (!run || run.requesterId !== owner.id || deps.access(run.connectionId, owner) === 'denied') {
    throw new ApiFailure('NOT_FOUND');
  }
  if (deps.access(run.connectionId, owner) !== 'valid' || deps.currentBinding?.(run) === false) {
    throw new ApiFailure('ACCESS_UNVERIFIED');
  }
  const pieces = store.pieces(runId);
  for (const piece of pieces) {
    const control = store.reviewControl(runId, piece.pieceId);
    const decision = control?.decision;
    if (decision?.id !== decisionId || !control ||
        (decision.disposition !== 'pending' && decision.disposition !== 'accepted')) continue;
    const round = store.latestRound(runId, piece.pieceId);
    const accepted = decision.disposition === 'accepted';
    const valid = accepted
      ? control.automaticClosed && round?.state === 'concluded' && ['ready', 'merged', 'closed'].includes(piece.state) &&
        decision.ownershipEpoch <= run.ownershipEpoch && !!recordedReviewer({ run, store }, piece, round, decision)
      : !!pendingPieceReview({ run, store }, piece.pieceId);
    const guard = accepted ? 'DECISION_CLOSED' : phaseProblem(deps, run, pieces, store.sessions(runId));
    return { run, piece, control, decision, round, accepted, valid, guard };
  }
  throw new ApiFailure('NOT_FOUND');
}

async function disclose(deps: RunReadsDeps, bound: ReturnType<typeof binding>): Promise<Disclosure> {
  const { run, piece, control, decision, round, accepted, valid, guard } = bound;
  const rows = disclosedRows(piece, round, decision);
  const native = decision.nativeReview;
  const base = {
    runId: run.id, pieceId: piece.pieceId, decisionId: decision.id, ownershipEpoch: decision.ownershipEpoch,
    reviewAttempt: decision.reviewAttempt, reviewedSha: decision.reviewedSha, branchHeadSha: decision.branchHeadSha,
    reason: decision.reason, acceptedRisk: accepted, automaticFixesUsed: piece.roundsUsed, ownerCycles: control.ownerCycles,
    nativeHeadSha: native?.headSha ?? null, nativeFindingCount: native?.findingCount ?? null,
    ...rows,
  };
  const problem = !rows.findings ? 'VERDICT_UNAVAILABLE' : !valid ? 'DECISION_CHANGED' : null;
  const result = (
    status: Disclosure['status'], reasonCode: string | null, feedback: CopilotReviewFeedback[] | null = native ? null : [],
  ): Disclosure => ({
    ...base, status, reasonCode, nativeFeedback: feedback && feedbackRows(feedback),
    actions: decisionActions(run, guard ?? problem, reasonCode, decision),
  });
  const { recheckPiece } = decisionActions(run, guard ?? problem, null);
  if (!accepted && !recheckPiece.available) return result('unavailable', recheckPiece.reasonCode);
  if (problem || !round) return result('unavailable', problem);
  if (native?.findingCount && !round.apiReviewReason?.startsWith('FEEDBACK_')) {
    return result('unavailable', 'NATIVE_REVIEW_INCOMPLETE');
  }
  if (!native && (round.apiReviewStatus === 'pending' || hasNativeMarker(round))) {
    return result('unavailable', 'NATIVE_REVIEW_INCOMPLETE', null);
  }
  if (accepted && !native) return result('accepted', null, []);
  if (!deps.openRepository) return result('unavailable', 'REVIEW_EVIDENCE_UNAVAILABLE');
  try {
    const github = await deps.openRepository(run);
    if (accepted && native) {
      const feedback = await nativeFeedback(github, native.pullNumber, decision.branchHeadSha, round);
      return Array.isArray(feedback) ? result('accepted', null, feedback) : result('unavailable', feedback.reason);
    }
    const evidence = await readReviewEvidence(github, run, piece, round, control.pieceStartSha);
    if (evidence.kind !== 'current') return result(evidence.kind, evidence.reason);
    if (evidence.checks.state === 'awaiting_approval') {
      return result('unavailable', 'CHECKS_AWAITING_APPROVAL', evidence.feedback);
    }
    if (evidence.checksPending) return result('unavailable', 'CHECKS_PENDING', evidence.feedback);
    // Never replace the owner's disclosure with a new set under the old decision ID.
    if (!matchesDecisionEvidence(decision, evidence)) return result('stale', 'EVIDENCE_CHANGED', evidence.feedback);
    return result('current', null, evidence.feedback);
  } catch (error) {
    if (error instanceof RunAccessLost) throw new ApiFailure(ACCESS_LOSS_PROBLEM[error.code]);
    if (error instanceof ApiFailure && ['PROVIDER_ERROR', 'NOT_FOUND', 'INVALID_REQUEST'].includes(error.code)) {
      return result('unavailable', 'REVIEW_EVIDENCE_UNAVAILABLE');
    }
    throw error;
  }
}

/** No scheduler, model or write path. Discard an observation if its local authority or binding changed in flight. */
export async function readPieceDecision(deps: RunReadsDeps, owner: Requester, runId: string, decisionId: string) {
  const before = binding(deps, owner, runId, decisionId);
  const evidence = await disclose(deps, before);
  const after = binding(deps, owner, runId, decisionId);
  if (!isDeepStrictEqual(before, after)) throw new ApiFailure('SNAPSHOT_CHANGED');
  return evidence;
}
