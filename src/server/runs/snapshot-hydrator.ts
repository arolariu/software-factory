import { createHash } from 'node:crypto';
import Value from 'typebox/value';
import {
  parseRunBranchSnapshot,
  RUN_SNAPSHOT_MAX_BYTES,
  RunBranchSnapshot,
} from '../../shared/branch-metadata.js';
import { ApiFailure } from '../http/problems.js';
import type {
  HydratedActivity,
  HydratedEffect,
  HydratedPiece,
  HydratedRunBundle,
  HydrateRunResult,
  RunStore,
} from '../persistence/run-store.js';
import type { RepositoryAccess } from '../repositories/provider.js';
import type { ActivityEventInput, ActivityIngestPort } from './activity/types.js';
import { neutralizeGitHubText } from './instructions.js';
import { verifiedSessionUrl } from './session-url.js';
import { isTerminal } from './states.js';
import type {
  ActivityKind,
  AgentTaskState,
  ChecksState,
  ConflictAttemptRecord,
  ConflictStageOutcome,
  ConflictStageRecord,
  EffectKind,
  EffectState,
  Finding,
  PieceBlocker,
  PieceState,
  Plan,
  RevisionRecord,
  RoundRecord,
  RunCostCheckpoint,
  RunCostSource,
  RunCostStage,
  RunState,
  SessionRecord,
  SessionRole,
  Verdict,
  WorkMode,
} from './types.js';

export type HydrateRunBlobResult = HydrateRunResult | 'invalid';
export type HydratorConnection = RepositoryAccess & { identityId?: string };

export interface HydrateRunSnapshotInput {
  snapshot: RunBranchSnapshot;
  blobSha: string;
  connection: HydratorConnection;
  requesterId: string;
  localInstanceId: string;
  store: RunStore;
  activityIngest?: ActivityIngestPort;
  identityId?: string;
  onSteppedDown?: (runId: string) => void;
  now?: () => number;
}

export interface HydrateRunBlobInput {
  rawText: string;
  blobSha: string;
  connection: HydratorConnection;
  requesterId: string;
  localInstanceId: string;
  store: RunStore;
  activityIngest?: ActivityIngestPort;
  expectedRunId?: string;
  identityId?: string;
  onSteppedDown?: (runId: string) => void;
  now?: () => number;
}

const SHA_PATTERN = /^[0-9a-f]{40,64}$/;
const VALID_RESUME_STATES = new Set<RunState>([
  'planning',
  'awaiting_approval',
  'filing',
  'working',
  'waiting_for_merge',
  'resolving_conflicts',
  'ready_for_review',
  'stopping',
]);
const MAX_PLAN_JSON_LENGTH = 40_000;
const MAX_VERDICT_JSON_LENGTH = 40_000;

function clipUtf16(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  let clipped = '';
  for (const ch of text) {
    if (clipped.length + ch.length > maxLength) break;
    clipped += ch;
  }
  return clipped;
}

function sanitizeText(raw: string, maxLength: number): string {
  return clipUtf16(neutralizeGitHubText(raw.replace(/\0/g, '')), maxLength);
}

function sanitizeNullableNonEmpty(raw: string | null | undefined, maxLength: number): string | null {
  if (raw === null || raw === undefined) return null;
  const cleaned = sanitizeText(raw, maxLength);
  return cleaned.trim().length === 0 ? null : cleaned;
}

function canonicalIssueUrl(connection: HydratorConnection, key: string | number): string {
  const { target } = connection;
  const enc = encodeURIComponent;
  if (connection.provider === 'azure_devops') {
    return `https://${target.host}/${enc(target.scope)}/${enc(target.project ?? '')}/_workitems/edit/${key}`;
  }
  return `https://${target.host}/${enc(target.scope)}/${enc(target.name)}/issues/${key}`;
}

function canonicalPullUrl(connection: HydratorConnection, number: number): string {
  const { target } = connection;
  const enc = encodeURIComponent;
  if (connection.provider === 'azure_devops') {
    const parts = [target.scope, target.project, '_git', target.name]
      .filter((part): part is string => part !== null)
      .map(enc)
      .join('/');
    return `https://${target.host}/${parts}/pullrequest/${number}`;
  }
  return `https://${target.host}/${enc(target.scope)}/${enc(target.name)}/pull/${number}`;
}

function parseTimestamp(iso: string): number | null {
  const value = Date.parse(iso);
  return Number.isFinite(value) ? value : null;
}

function parseNullableTimestamp(iso: string | null | undefined): number | null | 'invalid' {
  if (iso === null || iso === undefined) return null;
  const value = Date.parse(iso);
  return Number.isFinite(value) ? value : 'invalid';
}

function sanitizePlan(plan: RunBranchSnapshot['revisions'][number]['plan']): Plan {
  return {
    ...(plan.schemaVersion !== undefined && { schemaVersion: plan.schemaVersion }),
    ...(plan.issueNumber !== undefined && { issueNumber: plan.issueNumber }),
    summary: sanitizeText(plan.summary, 40_000),
    ...(plan.goal !== undefined && { goal: sanitizeText(plan.goal, 40_000) }),
    ...(plan.nonGoals !== undefined && {
      nonGoals: plan.nonGoals.slice(0, 50).map((entry) => sanitizeText(entry, 4_000)),
    }),
    ...(plan.constraints !== undefined && {
      constraints: plan.constraints.slice(0, 50).map((entry) => sanitizeText(entry, 4_000)),
    }),
    ...(plan.risks !== undefined && {
      risks: plan.risks.slice(0, 50).map(({ risk, mitigation }) => ({
        risk: sanitizeText(risk, 4_000),
        mitigation: sanitizeText(mitigation, 4_000),
      })),
    }),
    pieces: plan.pieces.slice(0, 20).map((piece) => ({
      id: piece.id,
      title: sanitizeText(piece.title, 256),
      scope: sanitizeText(piece.scope, 4_000),
      ...(piece.targetPaths !== undefined && {
        targetPaths: piece.targetPaths.slice(0, 200).map((entry) => sanitizeText(entry, 1_024)),
      }),
      acceptanceChecks: piece.acceptanceChecks.slice(0, 50).map((item) => sanitizeText(item, 2_000)),
      ...(piece.verification !== undefined && {
        verification: piece.verification.slice(0, 50).map((item) => sanitizeText(item, 2_000)),
      }),
      dependsOn: [...piece.dependsOn],
      ...(piece.visualEvidenceRequired !== undefined && { visualEvidenceRequired: piece.visualEvidenceRequired }),
    })),
  };
}

function sanitizeVerdict(verdict: NonNullable<RunBranchSnapshot['reviewRounds'][number]['verdict']>): Verdict {
  return {
    ...(verdict.schemaVersion !== undefined && { schemaVersion: verdict.schemaVersion }),
    ...(verdict.pieceId !== undefined && { pieceId: verdict.pieceId }),
    ...(verdict.round !== undefined && { round: verdict.round }),
    ...(verdict.headSha !== undefined && { headSha: verdict.headSha }),
    verdict: verdict.verdict as Verdict['verdict'],
    ...(verdict.criteriaChecks !== undefined && {
      criteriaChecks: verdict.criteriaChecks.slice(0, 50).map(({ index, status, evidence }) => ({
        index,
        status: status as 'pass' | 'fail',
        evidence: sanitizeText(evidence, 2_000),
      })),
    }),
    findings: verdict.findings.slice(0, 50).map((finding) => ({
      severity: finding.severity as Finding['severity'],
      ...(finding.criterionIndex !== undefined && { criterionIndex: finding.criterionIndex }),
      path: sanitizeText(finding.path, 1_024),
      ...(finding.line !== undefined && { line: finding.line }),
      summary: sanitizeText(finding.summary, 2_000),
      suggestion: sanitizeText(finding.suggestion, 2_000),
    })),
  };
}

function isSqliteConstraintError(error: unknown): boolean {
  return error instanceof Error
    && 'code' in error
    && typeof (error as { code?: unknown }).code === 'string'
    && (error as { code: string }).code.startsWith('SQLITE_CONSTRAINT');
}

function buildHydratedBundle(input: HydrateRunSnapshotInput): HydratedRunBundle | null {
  const { snapshot, blobSha, connection, requesterId } = input;
  if (!Value.Check(RunBranchSnapshot, snapshot)) return null;
  const identityId = connection.identityId ?? input.identityId;
  if (!identityId || identityId.length === 0) return null;
  if (!SHA_PATTERN.test(blobSha)) return null;
  if (connection.provider !== snapshot.provider) return null;
  if (connection.repositoryId !== snapshot.repository.repositoryId) return null;
  const repoOwner = connection.target.scope;
  const repoName = connection.target.name;
  if (!connection.target.host || !repoOwner || !repoName) return null;
  if (!Number.isSafeInteger(connection.generation) || connection.generation <= 0) return null;

  const createdAt = parseTimestamp(snapshot.createdAt);
  const updatedAt = parseTimestamp(snapshot.updatedAt);
  if (createdAt === null || updatedAt === null) return null;

  const resumeState = snapshot.status.resumeState as RunState | null;
  if (resumeState !== null && !VALID_RESUME_STATES.has(resumeState)) {
    return null;
  }

  const runId = snapshot.runId;

  // Validate and sanitize revisions.
  const revisions: RevisionRecord[] = [];
  const seenRevisions = new Set<number>();
  let approvedCount = 0;
  for (const rev of snapshot.revisions) {
    if (seenRevisions.has(rev.revision)) return null;
    seenRevisions.add(rev.revision);
    if ((rev.headSha === null) !== (rev.outsideFiles === null)) return null;
    if ((rev.decision === null) !== (rev.decidedAt === null)) return null;
    if (rev.decision === 'approve') {
      approvedCount += 1;
      if (approvedCount > 1) return null;
    }
    const revCreatedAt = parseTimestamp(rev.createdAt);
    const revDecidedAt = parseNullableTimestamp(rev.decidedAt);
    if (revCreatedAt === null || revDecidedAt === 'invalid') return null;
    const plan = sanitizePlan(rev.plan);
    if (JSON.stringify(plan).length > MAX_PLAN_JSON_LENGTH) return null;
    const feedback = rev.decision === 'request_changes'
      ? sanitizeNullableNonEmpty(rev.feedback, 4_000)
      : null;
    revisions.push({
      runId,
      revision: rev.revision,
      plan,
      headSha: rev.headSha,
      outsideFiles: rev.outsideFiles,
      decision: rev.decision as RevisionRecord['decision'],
      feedback,
      decidedAt: revDecidedAt,
      createdAt: revCreatedAt,
    });
  }

  // Validate and sanitize pieces.
  const pieces: HydratedPiece[] = [];
  const pieceIds = new Set<string>();
  const pieceOrdinals = new Set<number>();
  for (const piece of snapshot.pieces) {
    if (piece.ordinal < 1 || piece.ordinal > 6) return null;
    if (piece.roundsUsed < 0 || piece.roundsUsed > 2) return null;
    if (pieceIds.has(piece.pieceId) || pieceOrdinals.has(piece.ordinal)) return null;
    pieceIds.add(piece.pieceId);
    pieceOrdinals.add(piece.ordinal);
    if ((piece.issueNumber === null) !== (piece.issueId === null)) return null;
    if ((piece.prNumber === null) !== (piece.headSha === null)) return null;
    if ((piece.checksPassed === null) !== (piece.checksTotal === null)) return null;

    const title = sanitizeNullableNonEmpty(piece.title, 120);
    const scope = sanitizeNullableNonEmpty(piece.scope, 2_000);
    if (title === null || scope === null) return null;

    const checksWaitStartedAt = parseNullableTimestamp(piece.checksWaitStartedAt);
    const assignedAt = parseNullableTimestamp(piece.assignedAt);
    const pieceUpdatedAt = parseTimestamp(piece.updatedAt);
    if (checksWaitStartedAt === 'invalid' || assignedAt === 'invalid' || pieceUpdatedAt === null) return null;

    pieces.push({
      runId,
      pieceId: piece.pieceId,
      ordinal: piece.ordinal,
      title,
      scope,
      acceptanceChecks: piece.acceptanceChecks.map((check) => sanitizeText(check, 2_000)),
      dependsOn: [...piece.dependsOn],
      state: piece.state as PieceState,
      blocker: piece.blocker as PieceBlocker | null,
      issueNumber: piece.issueNumber,
      issueId: piece.issueId,
      issueUrl: piece.issueNumber !== null && piece.issueUrl !== null
        ? canonicalIssueUrl(connection, piece.issueNumber)
        : null,
      prNumber: piece.prNumber,
      prUrl: piece.prNumber !== null && piece.prUrl !== null
        ? canonicalPullUrl(connection, piece.prNumber)
        : null,
      headSha: piece.headSha,
      headRef: piece.headRef,
      roundsUsed: piece.roundsUsed,
      openFindings: piece.openFindings,
      checks: piece.checks as ChecksState | null,
      checksPassed: piece.checksPassed,
      checksTotal: piece.checksTotal,
      checksWaitStartedAt,
      assignedAt,
      attempts: piece.attempts,
      retryGuidance: sanitizeNullableNonEmpty(piece.retryGuidance, 4_000),
      closedPrs: piece.closedPrs.map(({ number }) => ({ number, url: canonicalPullUrl(connection, number) })),
      updatedAt: pieceUpdatedAt,
    });
  }

  // Validate and sanitize sessions.
  const sessions: SessionRecord[] = [];
  const sessionIds = new Set<string>();
  for (const session of snapshot.sessions) {
    if (sessionIds.has(session.id)) return null;
    sessionIds.add(session.id);
    const isNullPieceRole = session.role === 'planner' || session.role === 'resolver';
    if (isNullPieceRole !== (session.pieceId === null)) return null;
    if (session.pieceId !== null && !pieceIds.has(session.pieceId)) return null;

    const observedAt = parseNullableTimestamp(session.observedAt);
    const turnEndedAt = parseNullableTimestamp(session.turnEndedAt);
    const sessionCreatedAt = parseTimestamp(session.createdAt);
    const sessionUpdatedAt = parseTimestamp(session.updatedAt);
    if (
      observedAt === 'invalid'
      || turnEndedAt === 'invalid'
      || sessionCreatedAt === null
      || sessionUpdatedAt === null
    ) {
      return null;
    }

    const hasUsageNumber = session.usage !== null
      && (session.usage.aiCredits !== null || session.usage.premiumRequests !== null);
    const usageSource = session.usageSource !== null && hasUsageNumber
      ? (session.usageSource as RunCostSource)
      : null;
    const usage = usageSource === null ? null : {
      aiCredits: session.usage!.aiCredits,
      premiumRequests: session.usage!.premiumRequests,
    };

    sessions.push({
      id: session.id,
      runId,
      pieceId: session.pieceId,
      role: session.role as SessionRole,
      workMode: session.workMode as WorkMode,
      model: session.model,
      ...(session.modelSource !== undefined && session.modelSource !== null && {
        modelSource: session.modelSource as 'configured' | 'provider',
      }),
      reasoningEffort: sanitizeNullableNonEmpty(session.reasoningEffort, 32),
      sessionId: session.sessionId,
      sessionUrl: verifiedSessionUrl(
        { repoOwner, repoName },
        { sessionId: session.sessionId, sessionUrl: session.sessionUrl },
      ),
      headSha: session.headSha,
      pendingTurnId: session.pendingTurnId,
      providerState: session.providerState as AgentTaskState | null,
      observedAt,
      readMarker: session.readMarker ?? null,
      turnEndedAt,
      active: session.active,
      usageSource,
      usage,
      createdAt: sessionCreatedAt,
      updatedAt: sessionUpdatedAt,
    });
  }

  // Validate and sanitize review rounds.
  const reviewRounds: RoundRecord[] = [];
  for (const round of snapshot.reviewRounds) {
    if (!pieceIds.has(round.pieceId) || !sessionIds.has(round.reviewerSession)) return null;
    const roundCreatedAt = parseTimestamp(round.createdAt);
    const roundUpdatedAt = parseTimestamp(round.updatedAt);
    const apiRequestedAt = parseNullableTimestamp(round.apiReviewRequestedAt);
    const apiCompletedAt = parseNullableTimestamp(round.apiReviewCompletedAt);
    if (
      roundCreatedAt === null
      || roundUpdatedAt === null
      || apiRequestedAt === 'invalid'
      || apiCompletedAt === 'invalid'
    ) {
      return null;
    }
    const verdict = round.verdict === null ? null : sanitizeVerdict(round.verdict);
    if (verdict !== null && JSON.stringify(verdict).length > MAX_VERDICT_JSON_LENGTH) return null;
    reviewRounds.push({
      runId,
      pieceId: round.pieceId,
      attempt: round.attempt,
      headSha: round.headSha,
      reviewerSession: round.reviewerSession,
      state: round.state as RoundRecord['state'],
      counted: round.counted,
      verdict,
      commentId: round.commentId,
      followUpRef: round.followUpRef,
      apiReviewStatus: round.apiReviewStatus as RoundRecord['apiReviewStatus'],
      apiReviewHeadSha: round.apiReviewHeadSha,
      apiReviewProviderRef: round.apiReviewProviderRef,
      apiReviewRequestedAt: apiRequestedAt,
      apiReviewCompletedAt: apiCompletedAt,
      apiReviewReason: sanitizeNullableNonEmpty(round.apiReviewReason, 80),
      apiReviewFindingCount: round.apiReviewFindingCount,
      createdAt: roundCreatedAt,
      updatedAt: roundUpdatedAt,
    });
  }

  // Validate cost checkpoints.
  const costCheckpoints: RunCostCheckpoint[] = [];
  for (const cp of snapshot.costCheckpoints) {
    if (!sessionIds.has(cp.runSessionId)) return null;
    const cpCreatedAt = parseTimestamp(cp.createdAt);
    const cpUpdatedAt = parseTimestamp(cp.updatedAt);
    if (cpCreatedAt === null || cpUpdatedAt === null) return null;
    costCheckpoints.push({
      runId,
      stage: cp.stage as RunCostStage,
      runSessionId: cp.runSessionId,
      source: cp.source as RunCostSource,
      sourceId: cp.sourceId,
      usage: { aiCredits: cp.usage.aiCredits, premiumRequests: cp.usage.premiumRequests },
      sourceCoverage: cp.sourceCoverage === null
        ? null
        : { aiCredits: cp.sourceCoverage.aiCredits, premiumRequests: cp.sourceCoverage.premiumRequests },
      observationMarker: cp.observationMarker,
      createdAt: cpCreatedAt,
      updatedAt: cpUpdatedAt,
    });
  }

  // Validate conflict stage.
  let conflictStage: ConflictStageRecord | null = null;
  if (snapshot.conflictStage !== null) {
    const cs = snapshot.conflictStage;
    const startedAt = parseTimestamp(cs.startedAt);
    const deadlineAt = parseTimestamp(cs.deadlineAt);
    const csUpdatedAt = parseTimestamp(cs.updatedAt);
    if (startedAt === null || deadlineAt === null || csUpdatedAt === null) return null;
    if (deadlineAt < startedAt || cs.attempts > cs.maxAttempts) return null;
    const problemCode = sanitizeNullableNonEmpty(cs.problemCode, 80);
    if ((cs.outcome === 'failed') !== (problemCode !== null)) return null;
    conflictStage = {
      runId,
      outcome: cs.outcome as ConflictStageOutcome,
      attempts: cs.attempts,
      maxAttempts: cs.maxAttempts,
      expectedBaseSha: cs.expectedBaseSha,
      expectedHeadSha: cs.expectedHeadSha,
      testMergeBaseSha: cs.testMergeBaseSha ?? null,
      testMergeSha: cs.testMergeSha ?? null,
      startedAt,
      deadlineAt,
      problemCode,
      manualRecheck: cs.manualRecheck ?? false,
      updatedAt: csUpdatedAt,
    };
  }

  // Validate and sanitize conflict attempts.
  const conflictAttempts: ConflictAttemptRecord[] = [];
  for (const attempt of snapshot.conflictAttempts) {
    const attemptCreatedAt = parseTimestamp(attempt.createdAt);
    const attemptUpdatedAt = parseTimestamp(attempt.updatedAt);
    if (attemptCreatedAt === null || attemptUpdatedAt === null) return null;
    if ((attempt.state === 'completed') !== (attempt.outcome !== null)) return null;
    const problemCode = sanitizeNullableNonEmpty(attempt.problemCode, 80);
    const problemNote = sanitizeNullableNonEmpty(attempt.problemNote, 4_000);
    if (attempt.outcome !== 'failed' && (problemCode !== null || problemNote !== null)) return null;
    conflictAttempts.push({
      runId,
      attempt: attempt.attempt,
      trigger: attempt.trigger as ConflictAttemptRecord['trigger'],
      guidance: sanitizeNullableNonEmpty(attempt.guidance, 4_000),
      mergerModel: attempt.mergerModel,
      observedModel: attempt.observedModel,
      expectedBaseSha: attempt.expectedBaseSha,
      expectedHeadSha: attempt.expectedHeadSha,
      state: attempt.state as ConflictAttemptRecord['state'],
      outcome: attempt.outcome as ConflictAttemptRecord['outcome'],
      problemCode,
      problemNote,
      createdAt: attemptCreatedAt,
      updatedAt: attemptUpdatedAt,
    });
  }

  // Validate effects and map any in_flight effect to uncertain.
  const effects: HydratedEffect[] = [];
  for (const effect of snapshot.effects) {
    const reservedAt = parseTimestamp(effect.reservedAt);
    const effectUpdatedAt = parseTimestamp(effect.updatedAt);
    if (reservedAt === null || effectUpdatedAt === null) return null;
    const mappedState: EffectState = effect.state === 'in_flight'
      ? 'uncertain'
      : (effect.state as EffectState);
    const providerRef = mappedState === 'confirmed' ? effect.providerRef : null;
    if (mappedState === 'confirmed' && (providerRef === null || providerRef.length === 0)) return null;
    effects.push({
      id: effect.id,
      runId,
      pieceId: effect.pieceId,
      kind: effect.kind as EffectKind,
      subject: effect.subject,
      state: mappedState,
      providerRef,
      problemCode: sanitizeNullableNonEmpty(effect.problemCode, 80),
      connectionGeneration: connection.generation,
      attempts: effect.attempts,
      reservedAt,
      updatedAt: effectUpdatedAt,
    });
  }

  // Neutralize activity labels and drop any empty-after-sanitization entries.
  const activity: HydratedActivity[] = [];
  for (const item of snapshot.activity) {
    const occurredAt = parseTimestamp(item.occurredAt);
    if (occurredAt === null) return null;
    const label = sanitizeNullableNonEmpty(item.label, 200);
    if (label === null) continue;
    activity.push({
      runId,
      pieceId: item.pieceId,
      kind: item.kind as ActivityKind,
      label,
      occurredAt,
    });
  }

  return {
    run: {
      id: runId,
      requesterId,
      connectionId: connection.id,
      repoId: connection.repoId,
      identityId,
      connectionGeneration: connection.generation,
      copilotAccountId: '',
      repoOwner,
      repoName,
      providerRepoId: connection.repositoryId,
      defaultBranch: snapshot.repository.defaultBranch,
      requesterLogin: snapshot.requester.login,
      requesterGithubId: snapshot.requester.githubId,
      workItemKey: snapshot.workItem.key,
      parentIssueNumber: snapshot.workItem.parentIssueNumber,
      title: sanitizeText(snapshot.workItem.title, 1_024),
      issueUrl: canonicalIssueUrl(connection, snapshot.workItem.key),
      workMode: snapshot.config.workMode as WorkMode,
      customInstructions: sanitizeNullableNonEmpty(snapshot.config.customInstructions, 4_000),
      planner: {
        model: snapshot.config.planner.model,
        reasoningEffort: sanitizeNullableNonEmpty(snapshot.config.planner.reasoningEffort, 32),
      },
      implementer: {
        model: snapshot.config.implementer.model,
        reasoningEffort: sanitizeNullableNonEmpty(snapshot.config.implementer.reasoningEffort, 32),
      },
      reviewer: {
        model: snapshot.config.reviewer.model,
        reasoningEffort: sanitizeNullableNonEmpty(snapshot.config.reviewer.reasoningEffort, 32),
        sameFamily: snapshot.config.reviewer.sameFamily,
      },
      merger: {
        model: snapshot.config.merger.model,
        reasoningEffort: sanitizeNullableNonEmpty(snapshot.config.merger.reasoningEffort, 32),
      },
      conflictLimits: {
        maxAttempts: snapshot.config.conflictLimits.maxAttempts,
        timeoutMs: snapshot.config.conflictLimits.timeoutMs,
      },
      state: snapshot.status.state as RunState,
      resumeState,
      attentionCode: sanitizeNullableNonEmpty(snapshot.status.attentionCode, 80),
      attentionNote: sanitizeNullableNonEmpty(snapshot.status.attentionNote, 4_000),
      pendingFeedback: sanitizeNullableNonEmpty(snapshot.status.pendingFeedback, 4_000),
      planCorrectionUsed: snapshot.status.planCorrectionUsed,
      pull: snapshot.status.pull === null
        ? null
        : {
          number: snapshot.status.pull.number,
          url: canonicalPullUrl(connection, snapshot.status.pull.number),
          headSha: snapshot.status.pull.headSha,
          ...(snapshot.status.pull.draft !== undefined && { draft: snapshot.status.pull.draft }),
        },
      nextPollAt: updatedAt,
      createdAt,
      updatedAt,
      syncMode: 'mirrored',
      ownerDeviceId: sanitizeNullableNonEmpty(snapshot.ownership.deviceId, 128),
      ownerDeviceName: sanitizeNullableNonEmpty(snapshot.ownership.deviceName, 64),
      ownershipEpoch: snapshot.ownership.epoch,
      snapshotVersion: snapshot.snapshotVersion,
      syncedSnapshotVersion: snapshot.snapshotVersion,
      legacyFreeTextRedacted: false,
      remoteBlobSha: blobSha,
    },
    revisions,
    pieces,
    sessions,
    reviewRounds,
    costCheckpoints,
    conflictStage,
    conflictAttempts,
    effects,
    activity,
  };
}

export function hydrateRunSnapshot(input: HydrateRunSnapshotInput): HydrateRunBlobResult {
  const bundle = buildHydratedBundle(input);
  if (!bundle) return 'invalid';

  const local = input.store.run(bundle.run.id);
  if (
    local
    && (
      local.repoId !== bundle.run.repoId
      || local.requesterId !== bundle.run.requesterId
      || local.providerRepoId !== bundle.run.providerRepoId
    )
  ) {
    return 'invalid';
  }
  if (local?.syncMode === 'owned' && bundle.run.ownerDeviceId === input.localInstanceId) {
    return 'ignored';
  }

  const pendingIntent = input.store.getTakeoverIntent(bundle.run.id);
  const matchesPendingIntent = local?.syncMode === 'mirrored'
    && pendingIntent !== undefined
    && bundle.run.ownerDeviceId === input.localInstanceId
    && bundle.run.ownershipEpoch === pendingIntent.targetEpoch
    && bundle.run.remoteBlobSha === pendingIntent.targetBlobSha;
  const supersededPendingIntent = pendingIntent !== undefined
    && !matchesPendingIntent
    && bundle.run.ownershipEpoch >= pendingIntent.targetEpoch;

  let outcome: HydrateRunResult;
  try {
    if (matchesPendingIntent) {
      outcome = input.store.atomic(() => {
        const hydrated = input.store.hydrateMirroredRun(bundle);
        if (hydrated === 'invalid') return hydrated;
        try {
          input.store.claimTakeover(bundle.run.id, {
            ownerDeviceId: bundle.run.ownerDeviceId ?? input.localInstanceId,
            ownerDeviceName: bundle.run.ownerDeviceName ?? 'This device',
            expectedEpoch: pendingIntent.expectedEpoch,
            ownershipEpoch: pendingIntent.targetEpoch,
            snapshotVersion: bundle.run.snapshotVersion,
            copilotAccountId: pendingIntent.copilotAccountId,
            connectionGeneration: pendingIntent.connectionGeneration,
            remoteBlobSha: pendingIntent.targetBlobSha,
            intent: pendingIntent.intent,
            clearGuidance: pendingIntent.clearGuidance,
            factoryManagedTransfer: pendingIntent.factoryManagedTransfer,
            reconciled: true,
          });
          if (!input.store.receipt(
            pendingIntent.requesterId,
            pendingIntent.requestId,
            'takeover',
            pendingIntent.fingerprint,
          )) {
            input.store.recordRequest(
              pendingIntent.requesterId,
              pendingIntent.requestId,
              'takeover',
              pendingIntent.fingerprint,
              bundle.run.id,
            );
          }
        } catch (error) {
          if (error instanceof ApiFailure && error.code === 'RUN_ALREADY_ACTIVE') {
            input.store.deleteTakeoverIntent(bundle.run.id);
            return hydrated;
          }
          throw error;
        }
        return 'updated';
      });
    } else if (supersededPendingIntent) {
      outcome = input.store.atomic(() => {
        const hydrated = input.store.hydrateMirroredRun(bundle);
        if (hydrated !== 'invalid') {
          input.store.deleteTakeoverIntent(bundle.run.id);
        }
        return hydrated;
      });
    } else {
      outcome = input.store.hydrateMirroredRun(bundle);
    }
  } catch (error) {
    if (isSqliteConstraintError(error)) return 'invalid';
    throw error;
  }

  if (outcome === 'inserted' || outcome === 'updated' || outcome === 'stepped_down') {
    const projected: ActivityEventInput[] = bundle.activity.map((item) => {
      const digest = createHash('sha256')
        .update(`${item.occurredAt}\0${item.kind}\0${item.pieceId ?? ''}\0${item.label}`)
        .digest('hex');
      const sourceVersion = `mirror:${digest}`;
      return {
        runId: bundle.run.id,
        pieceId: item.pieceId,
        sessionRowId: null,
        runtimeSource: 'engine',
        eventId: sourceVersion,
        sourceVersion,
        parentEventId: null,
        sdkType: `engine.${item.kind}`,
        category: 'lifecycle',
        level: 3,
        status: 'info',
        title: item.label,
        payload: {
          kind: item.kind,
          label: item.label,
          mirrored: true,
          ...(item.pieceId !== null ? { pieceId: item.pieceId } : {}),
        },
        occurredAt: item.occurredAt,
      };
    });
    if (input.activityIngest) {
      input.activityIngest.recordMany(projected);
    } else {
      for (const event of projected) {
        input.store.appendActivityEvent(event);
      }
    }
    if (isTerminal(bundle.run.state)) {
      if (input.activityIngest) {
        input.activityIngest.finalize(bundle.run.id, bundle.run.state, bundle.run.updatedAt);
      } else {
        input.store.markActivityFinalized(bundle.run.id, bundle.run.updatedAt);
      }
    }
  }

  if (outcome === 'stepped_down') {
    input.onSteppedDown?.(bundle.run.id);
  }
  return outcome;
}

export function hydrateRunBlob(input: HydrateRunBlobInput): HydrateRunBlobResult {
  if (Buffer.byteLength(input.rawText, 'utf8') > RUN_SNAPSHOT_MAX_BYTES) return 'invalid';
  let candidateRunId = input.expectedRunId;
  if (candidateRunId === undefined) {
    try {
      const parsed = JSON.parse(input.rawText) as { runId?: unknown };
      if (!parsed || typeof parsed !== 'object' || typeof parsed.runId !== 'string' || parsed.runId.length === 0) {
        return 'invalid';
      }
      candidateRunId = parsed.runId;
    } catch {
      return 'invalid';
    }
  }
  const snapshot = parseRunBranchSnapshot(input.rawText, {
    provider: input.connection.provider,
    repositoryId: input.connection.repositoryId,
    runId: candidateRunId,
  });
  if (!snapshot) return 'invalid';

  return hydrateRunSnapshot({
    snapshot,
    blobSha: input.blobSha,
    connection: input.connection,
    requesterId: input.requesterId,
    localInstanceId: input.localInstanceId,
    store: input.store,
    ...(input.activityIngest !== undefined && { activityIngest: input.activityIngest }),
    ...(input.identityId !== undefined && { identityId: input.identityId }),
    ...(input.onSteppedDown !== undefined && { onSteppedDown: input.onSteppedDown }),
    ...(input.now !== undefined && { now: input.now }),
  });
}
