import {
  parseRunBranchSnapshot,
  RUN_SNAPSHOT_MAX_ACTIVITY,
  RUN_SNAPSHOT_MAX_BYTES,
  type RunBranchSnapshot,
} from '../../../shared/slices/artifacts/branch-metadata.js';
import { ApiFailure } from '../../core/http/problems.js';
import type { FactoryInstanceIdentity } from '../settings/types.js';
import { nativeReviewProof } from './native-review.js';
import { validSnapshotHandoffs } from './snapshot-handoffs.js';
import type { ClosedPr } from './store/store.js';
import type {
  ActivityRecord,
  ConflictAttemptRecord,
  ConflictStageRecord,
  EffectRecord,
  PieceDecisionRecord,
  PieceRecord,
  Plan,
  ReviewControl,
  RevisionRecord,
  RoundRecord,
  RunCostCheckpoint,
  RunRecord,
  ScopeHold,
  SessionRecord,
  Verdict,
} from './types.js';

export type SerializablePiece = PieceRecord & { closedPrs?: readonly ClosedPr[]; reviewControl?: ReviewControl | null };

export interface SerializeRunSnapshotInput {
  run: RunRecord;
  revisions: readonly RevisionRecord[];
  pieces: readonly SerializablePiece[];
  phaseHold?: ScopeHold | null;
  pieceDecisions?: readonly PieceDecisionRecord[];
  closedPrs?: ReadonlyMap<string, readonly ClosedPr[]>;
  sessions: readonly SessionRecord[];
  rounds: readonly RoundRecord[];
  costCheckpoints: readonly RunCostCheckpoint[];
  conflictStage: ConflictStageRecord | null;
  conflictAttempts: readonly ConflictAttemptRecord[];
  effects: readonly EffectRecord[];
  activity: readonly ActivityRecord[];
  instance: FactoryInstanceIdentity;
  now: number;
}

export interface SerializedRunSnapshot {
  snapshot: RunBranchSnapshot;
  bytes: Buffer;
}

function clipUtf16(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  let clipped = '';
  for (const ch of text) {
    if (clipped.length + ch.length > maxLength) break;
    clipped += ch;
  }
  return clipped;
}

function normalizeNonEmpty(value: string | null | undefined, maxLength: number): string | null {
  if (value === null || value === undefined) return null;
  if (value.trim().length === 0) return null;
  return clipUtf16(value, maxLength);
}

function toIso(ms: number): string {
  return new Date(ms).toISOString();
}

function toIsoOrNull(ms: number | null | undefined): string | null {
  return ms === null || ms === undefined ? null : new Date(ms).toISOString();
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

type ReviewWindow = Pick<RunBranchSnapshot, 'sessions' | 'reviewRounds' | 'pieces' | 'phaseHold' | 'costCheckpoints'> & {
  status: { pull: { headSha: string } | null };
};

/** Select rounds and their sessions together. A round's attempt also determines the next document name. */
export function reviewWindow(snapshot: ReviewWindow, proofOnly = false) {
  const { sessions, reviewRounds, pieces, phaseHold, costCheckpoints } = snapshot;
  if (!proofOnly && sessions.length <= 500 && reviewRounds.length <= 200) return { sessions, reviewRounds };
  const keepSessions = new Set(costCheckpoints.map((cp) => cp.runSessionId));
  const first = sessions.find((s) => s.role === 'planner');
  if (first) keepSessions.add(first.id);
  if (phaseHold?.sessionRowId) keepSessions.add(phaseHold.sessionRowId);
  for (const row of sessions) {
    if (row.active || row.usageSource !== null) keepSessions.add(row.id);
  }
  const keepRounds = new Set<ReviewWindow['reviewRounds'][number]>();
  for (const { pieceId, reviewControl } of pieces) {
    const rounds = reviewRounds.filter((r) => r.pieceId === pieceId).sort((a, b) => a.attempt - b.attempt);
    const claimed = reviewControl?.decision?.claimedSessionId;
    if (claimed) keepSessions.add(claimed);
    const source = rounds.find((r) => r.attempt === reviewControl?.lastUnchangedFixAttempt);
    const proof = source ? nativeReviewProof(rounds, source, snapshot.status.pull?.headSha, phaseHold) : [];
    if (!proof) throw new ApiFailure('ARTIFACT_BRANCH_NEEDS_RECOVERY');
    const required = [
      ...proof,
      rounds.at(-1),
      rounds.findLast((r) => ['posted', 'followed_up', 'concluded'].includes(r.state)),
      rounds.find((r) => r.attempt === reviewControl?.decision?.reviewAttempt),
      rounds.find((r) => phaseHold?.pieceId === pieceId && r.attempt === phaseHold.attempt),
    ];
    for (const round of required) {
      if (!round) continue;
      keepRounds.add(round);
      keepSessions.add(round.reviewerSession);
    }
  }
  if (keepSessions.size > 500 || keepRounds.size > 200) throw new ApiFailure('ARTIFACT_BRANCH_NEEDS_RECOVERY');
  if (!proofOnly) {
    for (let i = reviewRounds.length - 1; i >= 0 && keepRounds.size < 200; --i) {
      const round = reviewRounds[i]!;
      if (keepSessions.size === 500 && !keepSessions.has(round.reviewerSession)) continue;
      keepRounds.add(round);
      keepSessions.add(round.reviewerSession);
    }
    for (let i = sessions.length - 1; i >= 0 && keepSessions.size < 500; --i) keepSessions.add(sessions[i]!.id);
  }
  return {
    sessions: sessions.filter((s) => keepSessions.has(s.id)),
    reviewRounds: reviewRounds.filter((r) => keepRounds.has(r)),
  };
}

function clipNonEmpty(text: string, maxLength: number): string {
  const clipped = clipUtf16(text, maxLength);
  if (clipped.trim().length > 0) return clipped;
  const trimmed = clipUtf16(text.trim(), maxLength);
  return trimmed.length > 0 ? trimmed : '...';
}

function compactPlan(
  plan: RunBranchSnapshot['revisions'][number]['plan'],
  { summary, scope, checkLength }: { summary: number; scope: number; checkLength?: number },
): RunBranchSnapshot['revisions'][number]['plan'] {
  return {
    ...(plan.schemaVersion !== undefined && { schemaVersion: plan.schemaVersion }),
    ...(plan.issueNumber !== undefined && { issueNumber: plan.issueNumber }),
    summary: clipUtf16(plan.summary, summary),
    pieces: plan.pieces.map((piece) => ({
      id: piece.id,
      title: piece.title,
      scope: clipUtf16(piece.scope, scope),
      acceptanceChecks: checkLength ? piece.acceptanceChecks.map((c) => clipUtf16(c, checkLength)) : [],
      dependsOn: piece.dependsOn,
      ...(piece.visualEvidenceRequired !== undefined && { visualEvidenceRequired: piece.visualEvidenceRequired }),
    })),
  };
}

function compactVerdict(
  verdict: NonNullable<RunBranchSnapshot['reviewRounds'][number]['verdict']>,
  mode: 'drop_criteria' | 'clip_findings' | 'clear_all',
): NonNullable<RunBranchSnapshot['reviewRounds'][number]['verdict']> {
  const base = {
    ...(verdict.schemaVersion !== undefined && { schemaVersion: verdict.schemaVersion }),
    ...(verdict.pieceId !== undefined && { pieceId: verdict.pieceId }),
    ...(verdict.round !== undefined && { round: verdict.round }),
    ...(verdict.headSha !== undefined && { headSha: verdict.headSha }),
    verdict: verdict.verdict,
  };
  if (mode === 'clear_all') {
    return { ...base, findings: [] };
  }
  if (mode === 'drop_criteria') {
    return { ...base, findings: verdict.findings };
  }
  return {
    ...base,
    findings: verdict.findings.map((finding) => ({
      ...finding,
      summary: clipUtf16(finding.summary, 200),
      suggestion: clipUtf16(finding.suggestion, 200),
    })),
  };
}

function compactOversizedSnapshot(
  initialSnapshot: RunBranchSnapshot,
  initialBytes: Buffer,
): { snapshot: RunBranchSnapshot; bytes: Buffer } {
  let snapshot = initialSnapshot;
  let bytes = initialBytes;

  const tryApply = (next: RunBranchSnapshot): boolean => {
    snapshot = next;
    bytes = encodeSnapshot(next);
    return bytes.length <= RUN_SNAPSHOT_MAX_BYTES;
  };

  // Stage 1: Binary-search trim oldest activity entries.
  if (snapshot.activity.length > 0) {
    const activityEntries = snapshot.activity;
    const emptyCandidate: RunBranchSnapshot = { ...snapshot, activity: [] };
    const emptyBytes = encodeSnapshot(emptyCandidate);
    if (emptyBytes.length <= RUN_SNAPSHOT_MAX_BYTES) {
      let low = 0;
      let high = activityEntries.length - 1;
      let bestSnapshot = emptyCandidate;
      let bestBytes = emptyBytes;
      while (low <= high) {
        const mid = Math.floor((low + high) / 2);
        const candidate: RunBranchSnapshot = {
          ...snapshot,
          activity: mid === 0 ? [] : activityEntries.slice(-mid),
        };
        const candidateBytes = encodeSnapshot(candidate);
        if (candidateBytes.length <= RUN_SNAPSHOT_MAX_BYTES) {
          bestSnapshot = candidate;
          bestBytes = candidateBytes;
          low = mid + 1;
        } else {
          high = mid - 1;
        }
      }
      return { snapshot: bestSnapshot, bytes: bestBytes };
    }
    snapshot = emptyCandidate;
    bytes = emptyBytes;
  }

  // A partial verdict or altered acceptance check would change the evidence presented for a decision.
  if (snapshot.phaseHold || snapshot.pieces.some((p) => p.reviewControl || p.state === 'in_review') ||
      snapshot.reviewRounds.some((r) => r.state === 'posted' || r.state === 'followed_up' || r.state === 'reviewing')) {
    bytes = Buffer.from(`${JSON.stringify(snapshot)}\n`);
    if (bytes.length > RUN_SNAPSHOT_MAX_BYTES) {
      snapshot = { ...snapshot, ...reviewWindow(snapshot, true) };
      bytes = Buffer.from(`${JSON.stringify(snapshot)}\n`);
    }
    if (bytes.length > RUN_SNAPSHOT_MAX_BYTES) throw new ApiFailure('ARTIFACT_BRANCH_NEEDS_RECOVERY');
    return { snapshot, bytes };
  }

  // Stage 2: Compact reviewRounds (older non-latest rounds first, keeping latest round per piece intact).
  const latestRoundByPiece = new Map<string, number>();
  for (const round of snapshot.reviewRounds) {
    const prev = latestRoundByPiece.get(round.pieceId) ?? 0;
    if (round.attempt > prev) latestRoundByPiece.set(round.pieceId, round.attempt);
  }
  if (snapshot.reviewRounds.length > 0) {
    if (tryApply({
      ...snapshot,
      reviewRounds: snapshot.reviewRounds.map((round) => (
        round.verdict !== null && round.attempt < (latestRoundByPiece.get(round.pieceId) ?? 0)
          ? { ...round, verdict: compactVerdict(round.verdict, 'clear_all') }
          : round
      )),
    })) {
      return { snapshot, bytes };
    }
    for (const mode of ['drop_criteria', 'clip_findings', 'clear_all'] as const) {
      if (tryApply({
        ...snapshot,
        reviewRounds: snapshot.reviewRounds.map((round) => (
          round.verdict !== null
            ? { ...round, verdict: compactVerdict(round.verdict, mode) }
            : round
        )),
      })) {
        return { snapshot, bytes };
      }
    }
  }

  // Stage 3: Compact superseded revisions (keep approved revision and latest revision intact).
  const latestRevisionNum = snapshot.revisions.reduce((max, rev) => Math.max(max, rev.revision), 0);
  const isPreservedRevision = (rev: RunBranchSnapshot['revisions'][number]): boolean =>
    rev.decision === 'approve' || rev.revision === latestRevisionNum;

  if (snapshot.revisions.some((rev) => !isPreservedRevision(rev))) {
    if (tryApply({
      ...snapshot,
      revisions: snapshot.revisions.map((rev) => (
        isPreservedRevision(rev)
          ? rev
          : {
            ...rev,
            plan: compactPlan(rev.plan, { summary: 256, scope: 128 }),
            feedback: normalizeNonEmpty(rev.feedback, 256),
          }
      )),
    })) {
      return { snapshot, bytes };
    }
  }

  // Stage 4: Trim older conflictAttempts, drop superseded revisions & older reviewRounds, then clip remaining verbose fields.
  const latestConflictAttempt = snapshot.conflictAttempts.reduce((max, item) => Math.max(max, item.attempt), 0);
  if (snapshot.conflictAttempts.some((item) => item.attempt < latestConflictAttempt)) {
    if (tryApply({
      ...snapshot,
      conflictAttempts: snapshot.conflictAttempts.map((item) => (
        item.attempt < latestConflictAttempt
          ? { ...item, guidance: null, problemNote: null }
          : item
      )),
    })) {
      return { snapshot, bytes };
    }
  }

  if (tryApply({
    ...snapshot,
    revisions: snapshot.revisions.filter(isPreservedRevision),
    reviewRounds: snapshot.reviewRounds.filter(
      (round) => round.attempt === latestRoundByPiece.get(round.pieceId),
    ),
  })) {
    return { snapshot, bytes };
  }

  if (tryApply({
    ...snapshot,
    revisions: snapshot.revisions.map((rev) => ({
      ...rev,
      plan: compactPlan(rev.plan, { summary: 2_000, scope: 512, checkLength: 256 }),
      feedback: normalizeNonEmpty(rev.feedback, 256),
    })),
  })) {
    return { snapshot, bytes };
  }

  if (tryApply({
    ...snapshot,
    revisions: snapshot.revisions.map((rev) => ({
      ...rev,
      plan: compactPlan(rev.plan, { summary: 512, scope: 128 }),
      feedback: null,
    })),
    pieces: snapshot.pieces.map((piece) => ({
      ...piece,
      scope: clipNonEmpty(piece.scope, 256),
      acceptanceChecks: [],
      retryGuidance: null,
    })),
    conflictAttempts: snapshot.conflictAttempts.map((item) => ({
      ...item,
      guidance: null,
      problemNote: null,
    })),
    config: {
      ...snapshot.config,
      customInstructions: normalizeNonEmpty(snapshot.config.customInstructions, 256),
    },
    status: {
      ...snapshot.status,
      attentionNote: normalizeNonEmpty(snapshot.status.attentionNote, 256),
      pendingFeedback: normalizeNonEmpty(snapshot.status.pendingFeedback, 256),
    },
  })) {
    return { snapshot, bytes };
  }

  tryApply({
    ...snapshot,
    revisions: snapshot.revisions.map((rev) => ({
      ...rev,
      plan: compactPlan(rev.plan, { summary: 128, scope: 64 }),
    })),
    pieces: snapshot.pieces.map((piece) => ({
      ...piece,
      scope: clipNonEmpty(piece.scope, 64),
    })),
  });

  return { snapshot, bytes };
}

function encodeSnapshot(snapshot: RunBranchSnapshot): Buffer {
  return Buffer.from(`${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
}

/** Compacts an oversized `RunBranchSnapshot` within `RUN_SNAPSHOT_MAX_BYTES` and validates it. */
export function compactRunBranchSnapshot(
  candidate: RunBranchSnapshot,
  expected: { repositoryId: string; runId: string },
): SerializedRunSnapshot {
  let snapshot = candidate;
  let bytes = encodeSnapshot(snapshot);
  if (bytes.length > RUN_SNAPSHOT_MAX_BYTES) {
    ({ snapshot, bytes } = compactOversizedSnapshot(snapshot, bytes));
  }

  if (bytes.length > RUN_SNAPSHOT_MAX_BYTES) {
    throw new Error(
      `Run snapshot for ${expected.runId} exceeds RUN_SNAPSHOT_MAX_BYTES (${RUN_SNAPSHOT_MAX_BYTES} bytes): ${bytes.length} bytes.`,
    );
  }

  const verified = parseRunBranchSnapshot(bytes.toString('utf8'), {
    provider: 'github',
    repositoryId: expected.repositoryId,
    runId: expected.runId,
  });
  if (!verified) {
    throw new Error(`Serialized run snapshot for ${expected.runId} failed RunBranchSnapshot schema validation.`);
  }
  if (!validSnapshotHandoffs(verified)) throw new ApiFailure('ARTIFACT_BRANCH_NEEDS_RECOVERY');

  return { snapshot: verified, bytes };
}

function serializePlan(plan: Plan): RunBranchSnapshot['revisions'][number]['plan'] {
  return {
    ...(plan.schemaVersion !== undefined && { schemaVersion: plan.schemaVersion }),
    ...(plan.issueNumber !== undefined && { issueNumber: plan.issueNumber }),
    summary: clipUtf16(plan.summary, 40_000),
    ...(plan.goal !== undefined && { goal: clipUtf16(plan.goal, 40_000) }),
    ...(plan.nonGoals !== undefined && {
      nonGoals: plan.nonGoals.slice(0, 50).map((entry) => clipUtf16(entry, 4_000)),
    }),
    ...(plan.constraints !== undefined && {
      constraints: plan.constraints.slice(0, 50).map((entry) => clipUtf16(entry, 4_000)),
    }),
    ...(plan.risks !== undefined && {
      risks: plan.risks.slice(0, 50).map(({ risk, mitigation }) => ({
        risk: clipUtf16(risk, 4_000),
        mitigation: clipUtf16(mitigation, 4_000),
      })),
    }),
    pieces: plan.pieces.slice(0, 20).map((piece) => ({
      id: piece.id,
      title: clipUtf16(piece.title, 256),
      scope: clipUtf16(piece.scope, 4_000),
      ...(piece.targetPaths !== undefined && {
        targetPaths: piece.targetPaths.slice(0, 200).map((p) => clipUtf16(p, 1024)),
      }),
      acceptanceChecks: piece.acceptanceChecks.slice(0, 50).map((c) => clipUtf16(c, 2_000)),
      ...(piece.verification !== undefined && {
        verification: piece.verification.slice(0, 50).map((v) => clipUtf16(v, 2_000)),
      }),
      dependsOn: [...piece.dependsOn.slice(0, 50)],
      ...(piece.visualEvidenceRequired !== undefined && {
        visualEvidenceRequired: piece.visualEvidenceRequired,
      }),
    })),
  };
}

function serializeVerdict(verdict: Verdict): NonNullable<RunBranchSnapshot['reviewRounds'][number]['verdict']> {
  return {
    ...(verdict.schemaVersion !== undefined && { schemaVersion: verdict.schemaVersion }),
    ...(verdict.pieceId !== undefined && { pieceId: verdict.pieceId }),
    ...(verdict.round !== undefined && { round: verdict.round }),
    ...(verdict.headSha !== undefined && { headSha: verdict.headSha }),
    verdict: verdict.verdict,
    ...(verdict.criteriaChecks !== undefined && {
      criteriaChecks: verdict.criteriaChecks.slice(0, 50).map(({ index, status, evidence }) => ({
        index,
        status,
        evidence: clipUtf16(evidence, 2_000),
      })),
    }),
    findings: verdict.findings.slice(0, 50).map((finding) => ({
      severity: finding.severity,
      ...(finding.criterionIndex !== undefined && { criterionIndex: finding.criterionIndex }),
      path: clipUtf16(finding.path, 1024),
      ...(finding.line !== undefined && { line: finding.line }),
      summary: clipUtf16(finding.summary, 2_000),
      suggestion: clipUtf16(finding.suggestion, 2_000),
    })),
  };
}

function projectControl({ decision, ...control }: ReviewControl) {
  if (!decision) return { ...control, decision: null };
  const { guidance: _private, failingChecks, ...binding } = decision;
  return { ...control, decision: { ...binding, failingChecks: [...failingChecks] } };
}

/** Project the typed run material before applying a provider's byte limits and wire schema. */
export function projectRunSnapshot(input: SerializeRunSnapshotInput): RunBranchSnapshot {
  const { run, instance, now } = input;
  if (input.costCheckpoints.length > 1000 || input.effects.length > 1000) {
    throw new ApiFailure('ARTIFACT_BRANCH_NEEDS_RECOVERY');
  }
  const redactLegacyFreeText = run.legacyFreeTextRedacted === true;
  const deviceId = normalizeNonEmpty(run.ownerDeviceId, 128) ?? clipUtf16(instance.instanceId, 128);
  const deviceName = normalizeNonEmpty(run.ownerDeviceName, 64) ?? clipUtf16(instance.deviceLabel, 64);

  const revisions: RunBranchSnapshot['revisions'] = [...input.revisions]
    .sort((a, b) => a.revision - b.revision)
    .slice(-10)
    .map((rev) => ({
      revision: rev.revision,
      plan: serializePlan(rev.plan),
      headSha: normalizeNonEmpty(rev.headSha, 200),
      outsideFiles: rev.outsideFiles,
      decision: rev.decision,
      feedback: redactLegacyFreeText ? null : normalizeNonEmpty(rev.feedback, 4_000),
      decidedAt: toIsoOrNull(rev.decidedAt),
      createdAt: toIso(rev.createdAt),
    }));

  const pieces: RunBranchSnapshot['pieces'] = [...input.pieces]
    .sort((a, b) => a.ordinal - b.ordinal || compareStrings(a.pieceId, b.pieceId))
    .slice(0, 20)
    .map((piece) => {
      const closed = input.closedPrs?.get(piece.pieceId) ?? piece.closedPrs ?? [];
      return {
        pieceId: piece.pieceId,
        ordinal: piece.ordinal,
        title: clipUtf16(piece.title, 120),
        scope: clipUtf16(piece.scope, 2_000),
        acceptanceChecks: piece.acceptanceChecks.slice(0, 50).map((c) => clipUtf16(c, 2_000)),
        dependsOn: [...piece.dependsOn.slice(0, 20)],
        state: piece.state,
        blocker: piece.blocker,
        issueNumber: piece.issueNumber,
        issueId: normalizeNonEmpty(piece.issueId, 200),
        issueUrl: normalizeNonEmpty(piece.issueUrl, 4096),
        prNumber: piece.prNumber,
        prUrl: normalizeNonEmpty(piece.prUrl, 4096),
        headSha: normalizeNonEmpty(piece.headSha, 200),
        headRef: normalizeNonEmpty(piece.headRef, 256),
        roundsUsed: piece.roundsUsed,
        openFindings: piece.openFindings,
        checks: piece.checks,
        checksPassed: piece.checksPassed,
        checksTotal: piece.checksTotal,
        checksWaitStartedAt: toIsoOrNull(piece.checksWaitStartedAt),
        assignedAt: toIsoOrNull(piece.assignedAt),
        attempts: piece.attempts,
        ...(piece.reviewControl && { reviewControl: projectControl(piece.reviewControl) }),
        retryGuidance: redactLegacyFreeText ? null : normalizeNonEmpty(piece.retryGuidance, 4_000),
        closedPrs: closed.slice(0, 50).map(({ number, url }) => ({ number, url })),
        updatedAt: toIso(piece.updatedAt),
      };
    });

  const firstPlanner = input.sessions.find((row) => row.role === 'planner');
  const sessions: RunBranchSnapshot['sessions'] = [...input.sessions]
    .sort((a, b) => a.createdAt - b.createdAt || Number(b === firstPlanner) - Number(a === firstPlanner) || compareStrings(a.id, b.id))
    .map((session) => ({
      id: session.id,
      pieceId: session.pieceId,
      role: session.role,
      workMode: session.workMode,
      model: session.model,
      ...(session.modelSource !== undefined && { modelSource: session.modelSource }),
      reasoningEffort: normalizeNonEmpty(session.reasoningEffort, 32),
      sessionId: normalizeNonEmpty(session.sessionId, 256),
      sessionUrl: normalizeNonEmpty(session.sessionUrl, 4096),
      headSha: normalizeNonEmpty(session.headSha, 200),
      pendingTurnId: normalizeNonEmpty(session.pendingTurnId, 256),
      providerState: session.providerState,
      observedAt: toIsoOrNull(session.observedAt),
      readMarker: session.readMarker,
      turnEndedAt: toIsoOrNull(session.turnEndedAt),
      active: session.active,
      usageSource: session.usageSource,
      usage: session.usage === null
        ? null
        : { aiCredits: session.usage.aiCredits, premiumRequests: session.usage.premiumRequests },
      createdAt: toIso(session.createdAt),
      updatedAt: toIso(session.updatedAt),
    }));

  const reviewRounds: RunBranchSnapshot['reviewRounds'] = [...input.rounds]
    .sort((a, b) => compareStrings(a.pieceId, b.pieceId) || a.attempt - b.attempt)
    .map((round) => ({
      pieceId: round.pieceId,
      attempt: round.attempt,
      headSha: round.headSha,
      reviewerSession: round.reviewerSession,
      state: round.state,
      counted: round.counted,
      verdict: round.verdict === null ? null : serializeVerdict(round.verdict),
      commentId: normalizeNonEmpty(round.commentId, 200),
      followUpRef: normalizeNonEmpty(round.followUpRef, 200),
      apiReviewStatus: round.apiReviewStatus,
      apiReviewHeadSha: normalizeNonEmpty(round.apiReviewHeadSha, 200),
      apiReviewProviderRef: normalizeNonEmpty(round.apiReviewProviderRef, 200),
      apiReviewRequestedAt: toIsoOrNull(round.apiReviewRequestedAt),
      apiReviewCompletedAt: toIsoOrNull(round.apiReviewCompletedAt),
      apiReviewReason: normalizeNonEmpty(round.apiReviewReason, 80),
      apiReviewFindingCount: round.apiReviewFindingCount,
      createdAt: toIso(round.createdAt),
      updatedAt: toIso(round.updatedAt),
    }));

  const costCheckpoints: RunBranchSnapshot['costCheckpoints'] = [...input.costCheckpoints]
    .sort((a, b) =>
      a.observationMarker - b.observationMarker
      || a.createdAt - b.createdAt
      || compareStrings(a.runSessionId, b.runSessionId)
      || compareStrings(a.stage, b.stage)
      || compareStrings(a.source, b.source)
      || compareStrings(a.sourceId, b.sourceId))
    .map((checkpoint) => ({
      stage: checkpoint.stage,
      runSessionId: checkpoint.runSessionId,
      source: checkpoint.source,
      sourceId: checkpoint.sourceId,
      usage: {
        aiCredits: checkpoint.usage.aiCredits,
        premiumRequests: checkpoint.usage.premiumRequests,
      },
      sourceCoverage: checkpoint.sourceCoverage === null
        ? null
        : {
          aiCredits: checkpoint.sourceCoverage.aiCredits,
          premiumRequests: checkpoint.sourceCoverage.premiumRequests,
        },
      observationMarker: checkpoint.observationMarker,
      createdAt: toIso(checkpoint.createdAt),
      updatedAt: toIso(checkpoint.updatedAt),
    }));

  const conflictStage: RunBranchSnapshot['conflictStage'] = input.conflictStage === null
    ? null
    : {
      outcome: input.conflictStage.outcome,
      attempts: input.conflictStage.attempts,
      maxAttempts: input.conflictStage.maxAttempts,
      expectedBaseSha: normalizeNonEmpty(input.conflictStage.expectedBaseSha, 200),
      expectedHeadSha: input.conflictStage.expectedHeadSha,
      testMergeBaseSha: normalizeNonEmpty(input.conflictStage.testMergeBaseSha, 200),
      testMergeSha: normalizeNonEmpty(input.conflictStage.testMergeSha, 200),
      startedAt: toIso(input.conflictStage.startedAt),
      deadlineAt: toIso(input.conflictStage.deadlineAt),
      problemCode: normalizeNonEmpty(input.conflictStage.problemCode, 80),
      manualRecheck: input.conflictStage.manualRecheck,
      updatedAt: toIso(input.conflictStage.updatedAt),
    };

  const conflictAttempts: RunBranchSnapshot['conflictAttempts'] = [...input.conflictAttempts]
    .sort((a, b) => a.attempt - b.attempt)
    .slice(-100)
    .map((attempt) => ({
      attempt: attempt.attempt,
      trigger: attempt.trigger,
      guidance: redactLegacyFreeText ? null : normalizeNonEmpty(attempt.guidance, 4_000),
      mergerModel: attempt.mergerModel,
      observedModel: normalizeNonEmpty(attempt.observedModel, 128),
      expectedBaseSha: normalizeNonEmpty(attempt.expectedBaseSha, 200),
      expectedHeadSha: attempt.expectedHeadSha,
      state: attempt.state,
      outcome: attempt.outcome,
      problemCode: normalizeNonEmpty(attempt.problemCode, 80),
      problemNote: normalizeNonEmpty(attempt.problemNote, 4_000),
      createdAt: toIso(attempt.createdAt),
      updatedAt: toIso(attempt.updatedAt),
    }));

  const effects: RunBranchSnapshot['effects'] = [...input.effects]
    .sort((a, b) => a.reservedAt - b.reservedAt || compareStrings(a.id, b.id))
    .map((effect) => ({
      id: effect.id,
      pieceId: effect.pieceId,
      kind: effect.kind,
      subject: effect.subject,
      state: effect.state,
      providerRef: normalizeNonEmpty(effect.providerRef, 200),
      problemCode: normalizeNonEmpty(effect.problemCode, 80),
      attempts: effect.attempts,
      reservedAt: toIso(effect.reservedAt),
      updatedAt: toIso(effect.updatedAt),
    }));

  const activityEntries: RunBranchSnapshot['activity'] = [...input.activity]
    .sort((a, b) => a.occurredAt - b.occurredAt || a.id - b.id)
    .filter((entry) => entry.label.length > 0)
    .slice(-RUN_SNAPSHOT_MAX_ACTIVITY)
    .map((entry) => ({
      pieceId: entry.pieceId,
      kind: entry.kind,
      label: clipUtf16(entry.label, 200),
      occurredAt: toIso(entry.occurredAt),
    }));

  const snapshot: RunBranchSnapshot = {
    schemaVersion: 1,
    kind: 'software-factory-run',
    runId: run.id,
    provider: 'github',
    repository: {
      repositoryId: run.providerRepoId,
      owner: run.repoOwner,
      name: run.repoName,
      defaultBranch: run.defaultBranch,
    },
    ownership: {
      deviceId,
      deviceName,
      epoch: Math.max(1, run.ownershipEpoch),
      claimedAt: toIso(run.createdAt),
      lastHeartbeatAt: toIso(now),
    },
    snapshotVersion: Math.max(1, run.snapshotVersion),
    updatedAt: toIso(run.updatedAt),
    createdAt: toIso(run.createdAt),
    requester: {
      login: run.requesterLogin,
      githubId: run.requesterGithubId,
    },
    workItem: {
      key: run.workItemKey,
      parentIssueNumber: run.parentIssueNumber,
      title: clipUtf16(run.title, 1024),
      issueUrl: run.issueUrl,
    },
    config: {
      workMode: run.workMode,
      customInstructions: redactLegacyFreeText ? null : normalizeNonEmpty(run.customInstructions, 4_000),
      planner: {
        model: run.planner.model,
        reasoningEffort: normalizeNonEmpty(run.planner.reasoningEffort, 32),
      },
      implementer: {
        model: run.implementer.model,
        reasoningEffort: normalizeNonEmpty(run.implementer.reasoningEffort, 32),
      },
      reviewer: {
        model: run.reviewer.model,
        reasoningEffort: normalizeNonEmpty(run.reviewer.reasoningEffort, 32),
        sameFamily: run.reviewer.sameFamily,
      },
      merger: {
        model: run.merger.model,
        reasoningEffort: normalizeNonEmpty(run.merger.reasoningEffort, 32),
      },
      conflictLimits: {
        maxAttempts: run.conflictLimits.maxAttempts,
        timeoutMs: run.conflictLimits.timeoutMs,
      },
    },
    status: {
      state: run.state,
      resumeState: run.resumeState,
      attentionCode: normalizeNonEmpty(run.attentionCode, 80),
      attentionNote: normalizeNonEmpty(run.attentionNote, 4_000),
      pendingFeedback: redactLegacyFreeText ? null : normalizeNonEmpty(run.pendingFeedback, 4_000),
      planCorrectionUsed: run.planCorrectionUsed,
      pull: run.pull === null
        ? null
        : {
          number: run.pull.number,
          url: run.pull.url,
          headSha: run.pull.headSha,
          ...(run.pull.draft !== undefined && { draft: run.pull.draft }),
        },
    },
    revisions,
    pieces,
    ...(input.phaseHold && { phaseHold: { ...input.phaseHold, paths: [...input.phaseHold.paths] } }),
    ...(input.pieceDecisions?.length && { pieceDecisions: [...input.pieceDecisions] }),
    sessions,
    reviewRounds,
    costCheckpoints,
    conflictStage,
    conflictAttempts,
    effects,
    activity: activityEntries,
  };
  return { ...snapshot, ...reviewWindow(snapshot) };
}

export function serializeRunSnapshot(input: SerializeRunSnapshotInput): SerializedRunSnapshot {
  return compactRunBranchSnapshot(projectRunSnapshot(input), {
    repositoryId: input.run.providerRepoId,
    runId: input.run.id,
  });
}
