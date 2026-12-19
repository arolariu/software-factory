import type SQLite from 'better-sqlite3';
import Value from 'typebox/value';
import {
  RUN_SNAPSHOT_MAX_ACTIVITY,
  RunBranchSnapshot,
  type WorkItemBranchMetadata,
} from '../../../shared/slices/artifacts/branch-metadata.js';
import { runSnapshotPath } from '../../../shared/slices/artifacts/manifest.js';
import type { LocalRunArchive } from '../../../shared/slices/artifacts/local-records.js';
import { ApiFailure } from '../../core/http/problems.js';
import type { MetadataSyncService } from '../artifacts/module.js';
import type { RepositoryAccess } from '../repositories/types.js';
import type { FactoryInstanceStore } from '../settings/module.js';
import type { RunConnection } from './capabilities.js';
import { serializeRunSnapshot, type SerializeRunSnapshotInput } from './snapshot-codec.js';
import { validSnapshotHandoffs } from './snapshot-handoffs.js';
import { restoreLocalHistory } from './local-checkpoint.js';
import type { RunEffects } from './store/run-effects.js';
import type {
  HydratedActivity,
  HydratedEffect,
  HydratedPiece,
  HydratedRunBundle,
  HydrateRunResult,
  RunStore,
} from './store/store.js';
import type { ActivityIngestPort } from './activity/types.js';
import { neutralizeGitHubText } from './instructions/shared-instructions.js';
import { verifiedSessionUrl } from './session-url.js';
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

export type HydrateRunBlobResult = HydrateRunResult | 'invalid' | 'skipped';
export type HydratorConnection = RepositoryAccess & { identityId?: string };

interface HydrateRunSnapshotInput {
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

type LocalConnection = Extract<RunConnection, { provider: 'local_git' }>;
type Projection = Omit<HydrateRunSnapshotInput, 'snapshot' | 'connection'> & {
  snapshot: RunBranchSnapshot | ReturnType<typeof localProjection>;
  connection: HydratorConnection | LocalConnection;
};

function localProjection(archive: LocalRunArchive, connection: LocalConnection) {
  const { snapshot, history } = archive;
  const { revisions, reviewRounds, pieceDecisions } = restoreLocalHistory(snapshot, history);
  const pull = snapshot.status.pull;
  return {
    ...snapshot, repository: { repositoryId: snapshot.repositoryId, defaultBranch: snapshot.targetRef },
    requester: { login: connection.target.scope, githubId: connection.subject ?? '' },
    workItem: { key: snapshot.issueKey, parentIssueNumber: Number(snapshot.issueKey), title: snapshot.title },
    status: { ...snapshot.status, pull: pull && { ...pull, url: `/runs/${snapshot.runId}` } },
    revisions: revisions.map((rev) => ({ ...rev, createdAt: new Date(rev.createdAt).toISOString(),
      decidedAt: rev.decidedAt === null ? null : new Date(rev.decidedAt).toISOString() })),
    reviewRounds, pieceDecisions,
  };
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

function canonicalIssueUrl(connection: Projection['connection'], key: string | number): string {
  if (connection.grantId === null) return `/issues?repo=${connection.repoId}&issue=${key}`;
  const { target } = connection;
  const enc = encodeURIComponent;
  if (connection.provider === 'azure_devops') {
    return `https://${target.host}/${enc(target.scope)}/${enc(target.project ?? '')}/_workitems/edit/${key}`;
  }
  return `https://${target.host}/${enc(target.scope)}/${enc(target.name)}/issues/${key}`;
}

function canonicalPullUrl(connection: Projection['connection'], number: number, runId: string): string {
  if (connection.grantId === null) return `/runs/${runId}`;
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

function hydrateVerdict(verdict: NonNullable<RunBranchSnapshot['reviewRounds'][number]['verdict']>, localHistory: boolean): Verdict {
  const text = localHistory ? (value: string) => value : sanitizeText;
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
        evidence: text(evidence, 2_000),
      })),
    }),
    findings: verdict.findings.slice(0, 50).map((finding) => ({
      severity: finding.severity as Finding['severity'],
      ...(finding.criterionIndex !== undefined && { criterionIndex: finding.criterionIndex }),
      path: text(finding.path, 1_024),
      ...(finding.line !== undefined && { line: finding.line }),
      summary: text(finding.summary, 2_000),
      suggestion: text(finding.suggestion, 2_000),
    })),
  };
}

function isSqliteConstraintError(error: unknown): boolean {
  return error instanceof Error
    && 'code' in error
    && typeof (error as { code?: unknown }).code === 'string'
    && (error as { code: string }).code.startsWith('SQLITE_CONSTRAINT');
}

function buildHydratedBundle(input: Projection): HydratedRunBundle | null {
  const { snapshot, blobSha, connection, requesterId } = input;
  const identityId = connection.identityId ?? input.identityId;
  if (!identityId || identityId.length === 0) return null;
  if (!SHA_PATTERN.test(blobSha)) return null;
  if (connection.provider !== snapshot.provider) return null;
  if (connection.repositoryId !== snapshot.repository.repositoryId) return null;
  // Local history is checksummed against the committed documents. Keep canonical values
  // here; the instruction renderer fences them, and hosted projections still neutralize mentions.
  const localHistory = connection.grantId === null;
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
    const plan = localHistory ? rev.plan : sanitizePlan(rev.plan);
    if (JSON.stringify(plan).length > MAX_PLAN_JSON_LENGTH) return null;
    const feedback = rev.decision === 'request_changes'
      ? localHistory ? rev.feedback : sanitizeNullableNonEmpty(rev.feedback, 4_000)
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
      ...(piece.reviewControl && { reviewControl: {
        ...piece.reviewControl,
        decision: piece.reviewControl.decision && { ...piece.reviewControl.decision, guidance: null },
      } }),
      ordinal: piece.ordinal,
      title: localHistory ? piece.title : title,
      scope: localHistory ? piece.scope : scope,
      acceptanceChecks: localHistory ? piece.acceptanceChecks : piece.acceptanceChecks.map((check) => sanitizeText(check, 2_000)),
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
        ? canonicalPullUrl(connection, piece.prNumber, runId)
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
      closedPrs: piece.closedPrs.map(({ number }) => ({ number, url: canonicalPullUrl(connection, number, runId) })),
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
    // Revalidation compares the exact structured evidence to its published document, not display text.
    const bound = pieces.some((p) => p.pieceId === round.pieceId && p.reviewControl &&
      (round.state === 'posted' || p.reviewControl.decision?.reviewAttempt === round.attempt ||
        p.reviewControl.lastUnchangedFixAttempt === round.attempt));
    const verdict = round.verdict === null ? null : hydrateVerdict(round.verdict, localHistory || bound);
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
          url: canonicalPullUrl(connection, snapshot.status.pull.number, runId),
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
    ...(snapshot.phaseHold && { phaseHold: snapshot.phaseHold }),
    ...(snapshot.pieceDecisions && { pieceDecisions: snapshot.pieceDecisions }),
    sessions,
    reviewRounds,
    costCheckpoints,
    conflictStage,
    conflictAttempts,
    effects,
    activity,
  };
}

/** Validates, neutralizes, and hydrates a remote `RunBranchSnapshot` into SQLite mirror/takeover state. */
export function hydrateRunSnapshot(input: HydrateRunSnapshotInput): HydrateRunBlobResult {
  const { snapshot, connection, requesterId } = input;
  if (!Value.Check(RunBranchSnapshot, snapshot)) return 'invalid';
  let result = validSnapshotHandoffs(snapshot) ? hydrateProjection(input) : 'invalid';
  // The branch sync caller verifies the file's owner provenance before any higher-epoch step-down.
  if (result === 'invalid' && snapshot.provider === connection.provider &&
      snapshot.repository.repositoryId === connection.repositoryId && snapshot.ownership.deviceId !== input.localInstanceId &&
      SHA_PATTERN.test(input.blobSha)) {
    result = input.store.fenceSupersededRun({
      id: snapshot.runId, requesterId, repoId: connection.repoId, providerRepoId: connection.repositoryId,
      ownerDeviceId: sanitizeNullableNonEmpty(snapshot.ownership.deviceId, 128),
      ownerDeviceName: sanitizeNullableNonEmpty(snapshot.ownership.deviceName, 64),
      ownershipEpoch: snapshot.ownership.epoch, snapshotVersion: snapshot.snapshotVersion,
    });
  }
  if (result === 'stepped_down') input.store.afterCommit(() => input.onSteppedDown?.(snapshot.runId));
  return result;
}

export function hydrateLocalRun(
  archive: LocalRunArchive, connection: LocalConnection, requesterId: string, localInstanceId: string, store: RunStore,
) {
  if (connection.targetBranch !== archive.snapshot.targetRef || !connection.subject ||
    archive.snapshot.sessions.some((s) => s.sessionId || s.sessionUrl || s.pendingTurnId || s.workMode !== 'factory_managed')) {
    throw new ApiFailure('LOCAL_GIT_DRIFT');
  }
  const snapshot = localProjection(archive, connection);
  store.atomic(() => {
    const result = hydrateProjection({ snapshot, connection, blobSha: archive.blobSha, requesterId, localInstanceId, store });
    if (result === 'invalid' || result === 'skipped') throw new ApiFailure('LOCAL_GIT_DRIFT');
    for (const entry of archive.history) store.queueLocalHistory(snapshot.runId, entry);
  });
}

function hydrateProjection(input: Projection): HydrateRunBlobResult {
  const bundle = buildHydratedBundle(input);
  if (!bundle) return 'invalid';
  // BYOC runs are bound to a paired local runner (`runs.runner_id REFERENCES runners(id)` and
  // `CHECK (work_mode <> 'byoc' OR runner_id IS NOT NULL)`), so cross-device snapshots cannot be
  // mirrored onto another Factory instance.
  if (bundle.run.workMode === 'byoc') {
    return 'skipped';
  }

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
    // An explicit same-instance reconnect changes the binding, not ownership or live run state.
    if (input.connection.provider === 'local_git' && input.connection.generation > local.connectionGeneration) {
      if (local.connectionId !== input.connection.id || local.identityId !== bundle.run.identityId ||
        local.ownershipEpoch !== bundle.run.ownershipEpoch || local.remoteBlobSha !== input.blobSha) return 'invalid';
      input.store.advanceGeneration(local.id, input.connection.generation);
    }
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

  return outcome;
}

/** Dependencies required to construct {@link createRunBranchSync}. */
export interface RunBranchSyncDeps {
  readonly db: SQLite.Database;
  readonly store: RunStore;
  readonly effects: RunEffects;
  readonly factoryInstance: FactoryInstanceStore;
  readonly activityIngest: ActivityIngestPort;
  readonly metadataSync?:
    | Pick<MetadataSyncService, 'enqueueRunSnapshot'>
    | undefined;
  cancelInFlightRun(runId: string): void;
  now(): number;
}

/**
 * Builds artifact-branch run snapshot serialization, startup backfill, takeover target listing,
 * work-item run index lookup, and remote snapshot hydration helpers.
 */
export function createRunBranchSync(deps: RunBranchSyncDeps) {
  const { db, store, effects, factoryInstance, activityIngest, metadataSync, now } = deps;

  const parentWorkItemRunsStmt = db.prepare<
    [string, string],
    { id: string; state: RunState; created_at: number }
  >(
    'SELECT id, state, created_at FROM runs WHERE connection_id = ? AND work_item_key = ? ORDER BY created_at DESC, id ASC LIMIT 200',
  );
  const pieceWorkItemRunsStmt = db.prepare<
    [string, number, string],
    { id: string; state: RunState; created_at: number }
  >(`
    SELECT DISTINCT r.id, r.state, r.created_at
    FROM run_pieces p
    JOIN runs r ON r.id = p.run_id
    WHERE r.connection_id = ? AND p.issue_number = ? AND r.work_item_key <> ?
    ORDER BY r.created_at DESC, r.id ASC
    LIMIT 200
  `);

  function snapshotInput(runId: string): SerializeRunSnapshotInput | null {
    const run = store.run(runId);
    if (!run || run.syncMode !== 'owned' || run.workMode === 'byoc') return null;
    const pieces = store.pieces(runId).map((piece) => ({ ...piece, reviewControl: store.reviewControl(runId, piece.pieceId) }));
    const rounds = pieces.flatMap((piece) => store.rounds(runId, piece.pieceId));
    return {
      run,
      revisions: store.revisions(runId),
      pieces,
      phaseHold: store.scopeHold(runId),
      pieceDecisions: store.pieceDecisions(runId),
      closedPrs: store.closedPrs(runId),
      sessions: store.sessions(runId),
      rounds,
      costCheckpoints: store.costCheckpoints(runId),
      conflictStage: store.conflictStage(runId) ?? null,
      conflictAttempts: store.conflictAttempts(runId),
      effects: effects.all(runId),
      activity: store.activity(runId, RUN_SNAPSHOT_MAX_ACTIVITY),
      instance: factoryInstance.get(),
      now: now(),
    };
  }

  function serializeRunForBranch(runId: string) {
    const input = snapshotInput(runId);
    if (!input) return null;
    const { snapshot, bytes } = serializeRunSnapshot(input);
    return {
      repositoryPath: runSnapshotPath(runId),
      snapshot,
      bytes,
      snapshotVersion: snapshot.snapshotVersion,
    };
  }

  function enqueueStartupBackfill(): number {
    if (!metadataSync) return 0;
    const pending = store.listRunsPendingBackfill();
    for (const row of pending) {
      metadataSync.enqueueRunSnapshot(row.connectionId, row.requesterId, row.id, row.snapshotVersion, {
        urgent: false,
      });
    }
    return pending.length;
  }

  function pendingTakeoverConnections(): Array<{ requesterId: string; connectionId: string }> {
    const seen = new Set<string>();
    const targets: Array<{ requesterId: string; connectionId: string }> = [];
    for (const intent of store.listTakeoverIntents()) {
      const run = store.run(intent.runId);
      if (!run) continue;
      const key = `${intent.requesterId}\0${run.connectionId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      targets.push({ requesterId: intent.requesterId, connectionId: run.connectionId });
    }
    return targets;
  }

  function listWorkItemRuns(connectionId: string, workItemKey: string): WorkItemBranchMetadata['runs'] {
    const byId = new Map<string, { runId: string; relation: 'parent' | 'piece'; state: RunState; createdAt: number }>();
    for (const row of parentWorkItemRunsStmt.all(connectionId, workItemKey)) {
      byId.set(row.id, { runId: row.id, relation: 'parent', state: row.state, createdAt: row.created_at });
    }
    if (/^[1-9][0-9]*$/.test(workItemKey)) {
      const issueNumber = Number(workItemKey);
      if (Number.isSafeInteger(issueNumber)) {
        for (const row of pieceWorkItemRunsStmt.all(connectionId, issueNumber, workItemKey)) {
          if (!byId.has(row.id)) {
            byId.set(row.id, { runId: row.id, relation: 'piece', state: row.state, createdAt: row.created_at });
          }
        }
      }
    }
    return [...byId.values()]
      .sort((a, b) => b.createdAt - a.createdAt || a.runId.localeCompare(b.runId))
      .slice(0, 200)
      .map(({ runId, relation, state, createdAt }) => ({
        runId,
        relation,
        state,
        startedAt: new Date(createdAt).toISOString(),
      }));
  }

  function wouldStepDownOwnedRun(input: {
    snapshot: RunBranchSnapshot;
    connection: RunConnection;
    requesterId: string;
  }): boolean {
    const local = store.run(input.snapshot.runId);
    if (!local || local.syncMode !== 'owned') return false;
    if (
      local.repoId !== input.connection.repoId ||
      local.requesterId !== input.requesterId ||
      local.providerRepoId !== input.connection.repositoryId
    ) {
      return false;
    }
    const localInstanceId = factoryInstance.get().instanceId;
    return (
      input.snapshot.ownership.epoch > local.ownershipEpoch &&
      input.snapshot.ownership.deviceId !== localInstanceId
    );
  }

  function hydrateRemoteRunSnapshot(input: {
    snapshot: RunBranchSnapshot;
    blobSha: string;
    connection: RunConnection;
    requesterId: string;
    onSteppedDown?: (runId: string) => void;
  }): HydrateRunBlobResult {
    if (input.connection.grantId === null) return 'invalid';
    return hydrateRunSnapshot({
      snapshot: input.snapshot,
      blobSha: input.blobSha,
      connection: input.connection,
      requesterId: input.requesterId,
      localInstanceId: factoryInstance.get().instanceId,
      store,
      activityIngest,
      onSteppedDown: (runId) => {
        deps.cancelInFlightRun(runId);
        input.onSteppedDown?.(runId);
      },
      now,
    });
  }

  return {
    snapshotInput,
    serializeRunForBranch,
    enqueueStartupBackfill,
    pendingTakeoverConnections,
    listWorkItemRuns,
    wouldStepDownOwnedRun,
    hydrateRemoteRunSnapshot,
  };
}

