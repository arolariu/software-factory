import { createHmac, timingSafeEqual } from 'node:crypto';
import type { ConnectionsDto, OperationDto } from '../../../shared/slices/repositories/schemas.js';
import type { ByocQuestionDto, RunActivityDto, RunActivityEventDto, RunActivityQueryDto, RunDetailDto, RunQueryDto, RunsDto, RunsOverviewDto, RunsOverviewQueryDto } from '../../../shared/slices/runs/schemas.js';
import type { ActiveSessionSummary, StatisticsDto } from '../../../shared/slices/tasks/schemas.js';
import type { Requester } from '../../../shared/core/types.js';
import { ApiFailure } from '../../core/http/problems.js';
import type { ByocQuestionRecord } from '../runners/module.js';
import type { ActivityEventBus, ActivityStreamMessage } from './activity/bus.js';
import {
  ACTIVITY_CATEGORIES,
  ACTIVITY_LEVEL_NAMES,
  numberToLevel,
  type ActivityCategory,
  type ActivityEventRecord,
  type ActivityLevelName,
} from './activity/types.js';
import type { RunActivityStreamHandle } from './activity-stream-route.js';
import { pieceOfActiveRun } from './capabilities.js';
import {
  ACTIVITY_REPLAY_PAGE_SIZE,
  DEFAULT_ACTIVITY_PAGE_LIMIT,
  DEFAULT_RUNS_LIST_LIMIT,
  DETAIL_ACTIVITY_LIMIT,
  MAX_ACTIVITY_PAGE_LIMIT,
} from './constants.js';
import {
  buildControlRoomRun,
  reviewProgress,
  resolveTimeRange,
  runAttention,
  runPendingItems,
  summarizeControlRoom,
  type RunHandoffs,
  type RunMaterial,
} from './control-room.js';
import { phaseProblem, readPieceDecision } from './piece-decision-reads.js';
import { matchesScopeStart } from './phase-handoffs.js';
import { gateNotes } from './pull-checks.js';
import { documentPaths, documentUrl } from './runtimes/github-managed/documents.js';
import { pieceNotes } from './runtimes/github-managed/pieces.js';
import { verifiedSessionUrl } from './session-url.js';
import {
  isTerminal, isVisualEvidenceSession, pieceActions, pieceHandoff, pieceLabel, runActions, scopeReason, scopeRecheckAction,
} from './states.js';
import type { RunEffects } from './store/run-effects.js';
import type { RequestKind, RunStore } from './store/store.js';
import {
  runLimits,
  type ActivityRecord,
  type AgentTaskState,
  type GitHubPort,
  type LocalTurnRecord,
  type PieceBlocker,
  type PieceRecord,
  type RevisionRecord,
  type RoundRecord,
  type RunRecord,
  type SessionRecord,
  type SessionRole,
} from './types.js';
import { durableUsage, totalUsage } from './usage.js';

type Detail = RunDetailDto;
type Row = RunsDto['items'][number];
type Session = ActiveSessionSummary['sessions'][number];
type Cursor = { createdAt: number; id: string };

/** Describes why an issue cannot start a new run and links to the requester's active run when visible. */
export interface IssueRun {
  reasonCode: 'RUN_ALREADY_ACTIVE' | 'PIECE_OF_ACTIVE_RUN';
  run: { runId: string; relation: 'parent' | 'piece' } | null;
}

const MAX_FINDINGS = 20;
const EVERY_RUN = Number.MAX_SAFE_INTEGER;
const ISSUE_NUMBER_PATTERN = /^[1-9][0-9]*$/;
const LIVE_AGENT_STATES = new Set<AgentTaskState>(['queued', 'in_progress']);
const SESSION_STATES = new Map<AgentTaskState, Session['state']>([
  ['queued', 'queued'],
  ['in_progress', 'running'],
  ['waiting_for_user', 'waiting_input'],
]);
const FAILED_ROLES: Partial<Record<PieceBlocker, SessionRole>> = {
  implementer_failed: 'implementer',
  reviewer_failed: 'reviewer',
};
const WAIT_NOTES = new Set<string>(Object.values(gateNotes));
const INFORMATIONAL_NOTES = new Set<string>([pieceNotes.planChanged, pieceNotes.reviewChangedCode]);
const APPROVAL_BLOCKERS: Partial<Record<PieceBlocker, 'checks_approval' | 'deployment_approval'>> = {
  workflow_approval: 'checks_approval',
  deployment_approval: 'deployment_approval',
};
const OPERATION_KINDS: Partial<Record<RequestKind, OperationDto['kind']>> = {
  plan_decision: 'plan_decision',
  action: 'run_action',
  stop: 'stop_run',
};
const iso = (at: number) => new Date(at).toISOString();

function planView(
  run: RunRecord,
  { revision, plan, headSha, outsideFiles, decision, feedback }: RevisionRecord,
): NonNullable<Detail['plan']> {
  const pieces = plan.pieces.map(({ id, title, scope, acceptanceChecks, dependsOn }) => ({
    id,
    title,
    scope,
    acceptanceChecks,
    dependsOn,
  }));
  const paths = documentPaths(run.parentIssueNumber);
  const documents =
    headSha === null || run.issueUrl.startsWith('/')
      ? null
      : {
          headSha,
          plan: documentUrl(run, headSha, paths.plan),
          adr: documentUrl(run, headSha, paths.adr),
        };
  return { revision, summary: plan.summary, pieces, decision, feedback, documents, outsideFiles };
}

function reviewView(rounds: readonly RoundRecord[]): Detail['pieces'][number]['review'] {
  const verdict = rounds.findLast((round) => round.verdict !== null)?.verdict;
  if (!verdict || !Array.isArray(verdict.findings)) return null;
  const findings = verdict.findings
    .slice(0, MAX_FINDINGS)
    .map(({ severity, path, line, summary }) => ({
      severity,
      path,
      ...(line !== undefined && { line }),
      summary,
    }));
  return { verdict: verdict.verdict, findings, ...(verdict.findings.length > MAX_FINDINGS && { truncated: true }) };
}

function blockerNote(
  piece: PieceRecord,
  sessions: readonly SessionRecord[],
  rounds: readonly RoundRecord[],
  note: ActivityRecord | undefined,
  localTurns?: ReadonlyMap<string, LocalTurnRecord>,
): string | null {
  const role = piece.blocker === null ? undefined : FAILED_ROLES[piece.blocker];
  if (role === undefined) return null;
  const implementer = role === 'implementer';
  const followedUp = implementer ? (rounds.findLast(({ state }) => state === 'followed_up')?.updatedAt ?? 0) : 0;
  const matchingSessions = sessions.filter(
    (session) => session.role === role && session.pieceId === piece.pieceId,
  );
  const started = Math.max(
    implementer ? (piece.assignedAt ?? 0) : 0,
    followedUp,
    ...matchingSessions.map(({ createdAt }) => createdAt),
  );
  const latestSession = matchingSessions.at(-1);
  const latestTurn = latestSession ? localTurns?.get(latestSession.id) : undefined;
  if (
    latestSession !== undefined &&
    latestSession.createdAt >= started &&
    latestTurn?.errorCode === 'AGENT_QUESTION' &&
    latestTurn.errorNote
  ) {
    const turnEndedAt = latestTurn.endedAt ?? latestSession.createdAt;
    const isActivityFromSameQuestion =
      note === undefined ||
      WAIT_NOTES.has(note.label) ||
      note.label === 'Waiting for requester input' ||
      latestTurn.errorNote.startsWith(note.label.replace(/…$/, '')) ||
      note.occurredAt <= turnEndedAt;
    if (isActivityFromSameQuestion) {
      return latestTurn.errorNote;
    }
  }
  if (note === undefined || WAIT_NOTES.has(note.label)) return null;
  return note.occurredAt >= started ? note.label : null;
}

function creditUsage(
  sessions: readonly {
    session: SessionRecord;
    usage: SessionRecord['usage'];
    aggregateUsage: SessionRecord['usage'];
  }[],
): Row['usage'] {
  const usage: Row['usage'] = { measured: null, unmeasuredSessions: 0 };
  const unmeasured = new Set<string>();
  for (const session of sessions) {
    if (session.usage?.aiCredits == null) unmeasured.add(session.session.id);
    const credits = session.aggregateUsage?.aiCredits ?? null;
    if (credits !== null) usage.measured = (usage.measured ?? 0) + credits;
  }
  usage.unmeasuredSessions = unmeasured.size;
  return usage;
}

function localDetailView(turn: LocalTurnRecord): NonNullable<Detail['sessions'][number]['local']> {
  const durationMs =
    turn.startedAt !== null && turn.endedAt !== null ? Math.max(0, turn.endedAt - turn.startedAt) : null;
  return {
    passKind: turn.passKind,
    status: turn.status,
    startedAt: turn.startedAt === null ? null : iso(turn.startedAt),
    endedAt: turn.endedAt === null ? null : iso(turn.endedAt),
    durationMs,
    failureCategory: turn.failureCategory,
    errorCode: turn.errorCode,
    errorNote: turn.errorNote,
    errorDetail: turn.errorDetail,
    exitCode: turn.exitCode,
    exitSignal: turn.exitSignal,
    retryCount: turn.retryCount,
    toolCallCount: turn.toolCallCount,
    failedToolCount: turn.failedToolCount,
    promptSummary: turn.promptSummary,
    lastOutputExcerpt: turn.lastOutputExcerpt,
    agentPackage: turn.agentPackage,
    agentName: turn.agentName,
    agentSkills: turn.agentSkills,
    agentScripts: turn.agentScripts,
    statusHistory: turn.statusHistory.slice(-64).map(({ status, at, note }) => ({
      status,
      at: iso(at),
      ...(note !== undefined ? { note } : {}),
    })),
  };
}

const allowedActivityLevels = new Set<string>(ACTIVITY_LEVEL_NAMES);
const allowedActivityCategories = new Set<string>(ACTIVITY_CATEGORIES);

/** Validates and normalizes the `minLevel` activity query parameter (defaulting to `'info'`). */
export function parseActivityMinLevel(raw: string | undefined): ActivityLevelName {
  if (raw === undefined) return 'info';
  if (!allowedActivityLevels.has(raw)) throw new ApiFailure('INVALID_REQUEST');
  return raw as ActivityLevelName;
}

/** Validates and deduplicates comma-separated `categories` activity query parameters. */
export function parseActivityCategories(raw: string | undefined): ActivityCategory[] | undefined {
  if (raw === undefined) return undefined;
  const parts = raw.split(',');
  const result: ActivityCategory[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    if (!allowedActivityCategories.has(part)) throw new ApiFailure('INVALID_REQUEST');
    if (!seen.has(part)) {
      seen.add(part);
      result.push(part as ActivityCategory);
    }
  }
  return result;
}

/** Maps a persisted {@link ActivityEventRecord} to its wire `runActivityEvent` DTO. */
export function toActivityEventDto(event: ActivityEventRecord): RunActivityEventDto {
  return {
    seq: event.seq,
    eventId: event.eventId,
    parentEventId: event.parentEventId,
    pieceId: event.pieceId,
    sessionRowId: event.sessionRowId,
    runtimeSource: event.runtimeSource,
    sdkType: event.sdkType,
    category: event.category,
    level: numberToLevel(event.level),
    status: event.status,
    title: event.title,
    occurredAt: iso(event.occurredAt),
    payload: event.payload,
  };
}

function sessionView(
  run: RunRecord,
  session: SessionRecord,
  localTurn?: LocalTurnRecord,
): Detail['sessions'][number] {
  return {
    id: session.id,
    sessionId: session.sessionId,
    role: session.role,
    pieceId: session.pieceId,
    model: session.model,
    state: session.providerState,
    observedAt: session.observedAt === null ? null : iso(session.observedAt),
    url: verifiedSessionUrl(run, session),
    usage:
      session.usageSource === null || session.usage === null
        ? null
        : { source: session.usageSource, ...session.usage },
    ...(localTurn !== undefined ? { local: localDetailView(localTurn) } : {}),
  };
}

function issueOf(run: RunRecord, piece: PieceRecord | undefined) {
  if (piece === undefined || piece.issueNumber === null || piece.issueUrl === null) {
    return { workItemKey: run.workItemKey, title: run.title, issueUrl: run.issueUrl };
  }
  return { workItemKey: String(piece.issueNumber), title: piece.title, issueUrl: piece.issueUrl };
}

/** Maps a persisted {@link ByocQuestionRecord} to its wire `byocQuestion` DTO. */
export function toByocQuestionDto(question: ByocQuestionRecord): ByocQuestionDto {
  return {
    id: question.id,
    leaseId: question.leaseId,
    sessionRowId: question.sessionRowId,
    question: question.question,
    choices: question.choices,
    state: question.state,
    answer: question.answer,
    createdAt: iso(question.createdAt),
    answeredAt: question.answeredAt === null ? null : iso(question.answeredAt),
  };
}

/** Dependencies required to construct {@link createRunReads}. */
export interface RunReadsDeps {
  localTarget?(connectionId: string, requester: Requester): string | undefined;
  store: RunStore;
  effects: RunEffects;
  access(connectionId: string, requester: Requester): 'valid' | 'denied' | 'unverified';
  currentBinding?(run: RunRecord): boolean;
  offered?(run: RunRecord): boolean;
  openRepository?(run: RunRecord): Promise<GitHubPort>;
  connections?(requester: Requester): ConnectionsDto;
  listByocQuestions?: (runId: string) => ByocQuestionRecord[];
  activityBus?: ActivityEventBus;
  cursorKey: Uint8Array;
  now?: () => number;
}

/** Builds authenticated read projections for `runs` list, detail, activity, overview, active sessions, and statistics. */
export function createRunReads(deps: RunReadsDeps) {
  const { store, cursorKey, now = Date.now } = deps;
  const mac = (encoded: string) => createHmac('sha256', cursorKey).update(`runs.${encoded}`).digest();

  function encode({ createdAt, id }: RunRecord): string {
    const encoded = Buffer.from(JSON.stringify({ createdAt, id })).toString('base64url');
    return `${encoded}.${mac(encoded).toString('base64url')}`;
  }

  function decode(cursor: string | undefined): Cursor | null {
    if (cursor === undefined) return null;
    const [encoded, signature, extra] = cursor.split('.');
    if (!encoded || !signature || extra !== undefined) throw new ApiFailure('INVALID_REQUEST');
    const given = Buffer.from(signature, 'base64url');
    const expected = mac(encoded);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw new ApiFailure('INVALID_REQUEST');
    }
    return JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Cursor;
  }

  const visible = (requester: Requester, run: RunRecord | undefined): run is RunRecord =>
    run !== undefined && run.requesterId === requester.id && deps.access(run.connectionId, requester) !== 'denied';
  const visibleRuns = (requester: Requester, active: boolean) =>
    store
      .runs(requester.id, { active }, null, EVERY_RUN)
      .filter((run) => deps.access(run.connectionId, requester) === 'valid');

  function ownershipView(run: RunRecord): NonNullable<Row['ownership']> {
    return {
      syncMode: run.syncMode,
      deviceId: run.ownerDeviceId,
      deviceName: run.ownerDeviceName,
      epoch: run.ownershipEpoch,
    };
  }

  function row(
    run: RunRecord,
    pieces: readonly PieceRecord[],
    sessions: readonly SessionRecord[],
    costs: readonly ReturnType<RunStore['costCheckpoints']>[number][],
  ): Row {
    const pieceCounts: Row['pieceCounts'] = {};
    for (const { state } of pieces) pieceCounts[state] = (pieceCounts[state] ?? 0) + 1;
    return {
      runId: run.id,
      workItemKey: run.workItemKey,
      title: run.title,
      issueUrl: run.issueUrl,
      state: run.state,
      workMode: run.workMode,
      pieceCounts,
      liveSessions: sessions.filter(
        ({ active, providerState }) => active && providerState !== null && LIVE_AGENT_STATES.has(providerState),
      ).length,
      usage: creditUsage(durableUsage(sessions, costs)),
      updatedAt: iso(run.updatedAt),
      ownership: ownershipView(run),
    };
  }

  function actionsFor(run: RunRecord, piece: PieceRecord, sessions: readonly SessionRecord[]) {
    const active = (role: SessionRole) =>
      sessions.some((session) => session.active && session.role === role && session.pieceId === piece.pieceId);
    return pieceActions({
      run, piece, handoff: pieceHandoff(store, run.id, piece.pieceId),
      implementerActive: active('implementer'), reviewerActive: active('reviewer'),
    });
  }

  function unavailableRetries(run: RunRecord, pieces: readonly PieceRecord[], sessions: readonly SessionRecord[]) {
    return new Set(pieces.flatMap((piece) => {
      if (piece.blocker !== 'implementer_failed' && piece.blocker !== 'reviewer_failed') return [];
      const actions = actionsFor(run, piece, sessions);
      const retry = piece.blocker === 'implementer_failed' ? actions.retryPiece : actions.retryReview;
      return retry.available ? [] : [piece.pieceId];
    }));
  }

  function handoffs(run: RunRecord, pieces: readonly PieceRecord[], detail: boolean): RunHandoffs {
    const reason = scopeReason(run);
    const hold = reason && store.scopeHold(run.id);
    return {
      controls: new Map(pieces.map(({ pieceId }) => [pieceId, store.reviewControl(run.id, pieceId)])),
      rounds: pieces.flatMap(({ pieceId }) => detail ? store.rounds(run.id, pieceId) : store.latestRound(run.id, pieceId) ?? []),
      ...(hold && { phaseHold: {
        holdId: hold.id, pieceId: hold.pieceId, pass: hold.pass, paths: [...hold.paths],
        reasonCode: hold.cause === 'UNPUBLISHED' || hold.cause === 'APPROVED_HEAD_CHANGED' ? hold.cause : reason,
      } }),
    };
  }

  function pieceView(
    run: RunRecord,
    piece: PieceRecord,
    pieces: readonly PieceRecord[],
    sessions: readonly SessionRecord[],
    notes: ReadonlyMap<string, ActivityRecord>,
    closedPrs: ReadonlyMap<string, Detail['pieces'][number]['previousPrs']>,
    localTurns: ReadonlyMap<string, LocalTurnRecord>,
    phases: RunHandoffs,
  ): Detail['pieces'][number] {
    const rounds = phases.rounds.filter((round) => round.pieceId === piece.pieceId);
    const progress = reviewProgress(run, piece, phases);
    const { checksPassed: passed, checksTotal: total } = piece;
    const latestNote = notes.get(piece.pieceId);
    return {
      id: piece.pieceId,
      ordinal: piece.ordinal,
      title: piece.title,
      state: piece.state,
      blocker: piece.blocker,
      dependsOn: piece.dependsOn,
      label: pieceLabel(piece, pieces),
      issue:
        piece.issueNumber === null || piece.issueUrl === null
          ? null
          : { number: piece.issueNumber, url: piece.issueUrl },
      pr:
        piece.prNumber === null || piece.prUrl === null || piece.headSha === null
          ? null
          : { number: piece.prNumber, url: piece.prUrl, headSha: piece.headSha },
      checks: piece.checks,
      checkCounts: passed === null || total === null ? null : { passed, total },
      ...progress,
      review: progress.openFindings === null && phases.controls?.get(piece.pieceId)?.decision ? null : reviewView(rounds),
      blockerNote: blockerNote(piece, sessions, rounds, latestNote, localTurns),
      note: latestNote !== undefined && INFORMATIONAL_NOTES.has(latestNote.label) ? latestNote.label : null,
      previousPrs: closedPrs.get(piece.pieceId) ?? [],
      actions: actionsFor(run, piece, sessions),
    };
  }

  return {
    list(requester: Requester, connectionId: string, query: RunQueryDto): RunsDto {
      if (deps.access(connectionId, requester) === 'denied') throw new ApiFailure('NOT_FOUND');
      const limit = Number(query.limit ?? DEFAULT_RUNS_LIST_LIMIT);
      const runs = store.runs(requester.id, { connectionId, active: true }, decode(query.cursor), limit + 1);
      const page = runs.slice(0, limit);
      const last = page.at(-1);
      return {
        items: page.map((run) =>
          row(run, store.pieces(run.id), store.sessions(run.id), store.costCheckpoints(run.id)),
        ),
        nextCursor: runs.length > limit && last ? encode(last) : null,
      };
    },
    detail(requester: Requester, runId: string): Detail {
      const run = store.run(runId);
      if (!visible(requester, run)) throw new ApiFailure('NOT_FOUND');
      const revisions = store.revisions(runId);
      const pieces = store.pieces(runId);
      const sessions = store.sessions(runId);
      const localTurns = new Map(store.localTurnsForRun(runId).map((turn) => [turn.sessionRowId, turn]));
      const checkpoints = store.costCheckpoints(runId);
      const costs = durableUsage(sessions, checkpoints);
      const notes = store.latestNotes(runId);
      const closedPrs = store.closedPrs(runId);
      const latest = revisions.at(-1);
      const previous = revisions.at(-2);
      const observed = sessions.flatMap(({ observedAt }) => (observedAt === null ? [] : [observedAt]));
      const collision =
        isTerminal(run.state) || run.state === 'stopping'
          ? undefined
          : store.collidingActiveRun(run.repoId, run.workItemKey, run.id);
      const visibleCollision = collision && visible(requester, collision) ? collision : undefined;
      const targetRef = deps.localTarget?.(run.connectionId, requester);
      const phases = handoffs(run, pieces, true);
      const hold = phases.phaseHold && store.scopeHold(runId);
      const pendingItems = runPendingItems(run, revisions, pieces, sessions, unavailableRetries(run, pieces, sessions), phases);
      return {
        run: row(run, pieces, sessions, checkpoints),
        ...(targetRef && { localGit: { targetRef, checkpointPending: run.syncedSnapshotVersion < run.snapshotVersion } }),
        runnerId: run.runnerId ?? null,
        byocQuestions:
          run.workMode === 'byoc' ? (deps.listByocQuestions?.(runId) ?? []).map(toByocQuestionDto) : [],
        ownership: ownershipView(run),
        duplicateCollisionRunId: visibleCollision ? visibleCollision.id : null,
        duplicateCollisionSyncMode: visibleCollision ? visibleCollision.syncMode : null,
        conflictStage: (() => {
          const stage = store.conflictStage(runId);
          return stage === undefined
            ? null
            : {
                outcome: stage.outcome,
                attempts: stage.attempts,
                maxAttempts: stage.maxAttempts,
                expectedBaseSha: stage.expectedBaseSha,
                expectedHeadSha: stage.expectedHeadSha,
                startedAt: iso(stage.startedAt),
                deadlineAt: iso(stage.deadlineAt),
                problemCode: stage.problemCode,
              };
        })(),
        conflictAttempts: store
          .conflictAttempts(runId)
          .slice(-100)
          .map((attempt) => {
            const { runId: _runId, ...view } = attempt;
            return { ...view, createdAt: iso(attempt.createdAt), updatedAt: iso(attempt.updatedAt) };
          }),
        pull:
          run.pull === null
            ? null
            : {
                number: run.pull.number,
                url: run.pull.url,
                ...(run.pull.draft !== undefined && { draft: run.pull.draft }),
              },
        meta: {
          connectionId: run.connectionId,
          repoId: run.repoId,
          repoName: `${run.repoOwner}/${run.repoName}`,
          startedBy: run.requesterLogin,
          createdAt: iso(run.createdAt),
        },
        planner: run.planner,
        implementer: run.implementer,
        reviewer: run.reviewer,
        merger: run.merger,
        attention: runAttention(run, pendingItems),
        ...(phases.phaseHold && { phaseHold: phases.phaseHold }),
        pendingItems,
        plan: latest ? planView(run, latest) : null,
        previousPlan: previous ? planView(run, previous) : null,
        revisions: revisions.map((rev) => ({
          ...planView(run, rev),
          decidedAt: rev.decidedAt === null ? null : iso(rev.decidedAt),
          createdAt: iso(rev.createdAt),
        })),
        revisionsLeft: runLimits.maxPlanRevisions - revisions.length,
        pieces: pieces.map((piece) => pieceView(run, piece, pieces, sessions, notes, closedPrs, localTurns, phases)),
        sessions: sessions.map((session) => sessionView(run, session, localTurns.get(session.id))),
        costs: costs.map(({ session, usage, source }) => ({
          sessionId: session.id,
          role: session.role,
          pieceId: session.pieceId,
          aiCredits: usage?.aiCredits ?? null,
          premiumRequests: usage?.premiumRequests ?? null,
          source,
        })),
        costTotals: totalUsage(costs),
        actions: {
          ...runActions({
            run, revisions, pieces,
            resolverActive: sessions.some(({ role, active }) => role === 'resolver' && active),
            visualFixActive: sessions.some(isVisualEvidenceSession),
          }),
          recheckScope: scopeRecheckAction(run, !!hold && matchesScopeStart({ run, store }, hold),
            hold ? phaseProblem(deps, run, pieces, sessions) : null),
        },
        activity: store
          .activity(runId, DETAIL_ACTIVITY_LIMIT)
          .map(({ occurredAt, kind, label, pieceId }) => ({ at: iso(occurredAt), kind, label, pieceId })),
        observedAt: observed.length === 0 ? null : iso(Math.max(...observed)),
      };
    },
    pieceDecision(requester: Requester, runId: string, decisionId: string) {
      return readPieceDecision(deps, requester, runId, decisionId);
    },
    activity(requester: Requester, runId: string, query: RunActivityQueryDto = {}): RunActivityDto {
      const run = store.run(runId);
      if (!visible(requester, run)) throw new ApiFailure('NOT_FOUND');
      const minLevel = parseActivityMinLevel(query.minLevel);
      const categories = parseActivityCategories(query.categories);
      const limit = Math.min(
        MAX_ACTIVITY_PAGE_LIMIT,
        Math.max(1, Number(query.limit ?? DEFAULT_ACTIVITY_PAGE_LIMIT)),
      );
      const useTail = query.tail !== undefined || query.beforeSeq !== undefined;
      const beforeSeq = query.beforeSeq !== undefined ? Number(query.beforeSeq) : undefined;
      const afterSeq = Number(query.afterSeq ?? 0);
      const fetched = store.activityEvents(runId, {
        minLevel,
        ...(categories !== undefined ? { categories } : {}),
        ...(query.sessionId !== undefined ? { sessionRowId: query.sessionId } : {}),
        ...(query.pieceId !== undefined ? { pieceId: query.pieceId } : {}),
        ...(useTail
          ? { tail: true, ...(beforeSeq !== undefined ? { beforeSeq } : {}) }
          : { afterSeq }),
        limit: limit + 1,
      });
      const overflow = fetched.length > limit;
      const page = overflow ? (useTail ? fetched.slice(fetched.length - limit) : fetched.slice(0, limit)) : fetched;
      const hasEarlier = useTail ? overflow : afterSeq > 0;
      const hasMore = useTail ? false : overflow;
      const sessions = store.sessions(runId);
      const localTurns = new Map(store.localTurnsForRun(runId).map((turn) => [turn.sessionRowId, turn]));
      const finalized = run.activityFinalizedAt !== null;
      const mirrored = run.syncMode === 'mirrored';
      return {
        runId,
        workMode: run.workMode,
        live: !mirrored && !(isTerminal(run.state) && finalized),
        finalized,
        mirrored,
        sessions: sessions.map((session) => {
          const turn = localTurns.get(session.id);
          return {
            id: session.id,
            sessionId: session.sessionId,
            role: session.role,
            pieceId: session.pieceId,
            model: session.model,
            passKind: turn?.passKind ?? null,
            agentName: turn?.agentName ?? null,
            state: session.providerState,
            failureCategory: turn?.failureCategory ?? null,
            startedAt:
              turn !== undefined
                ? turn.startedAt != null
                  ? iso(turn.startedAt)
                  : null
                : iso(session.createdAt),
            endedAt:
              turn !== undefined
                ? turn.endedAt != null
                  ? iso(turn.endedAt)
                  : null
                : session.turnEndedAt != null
                  ? iso(session.turnEndedAt)
                  : null,
          };
        }),
        levelCounts: store.activityLevelCounts(runId, {
          ...(query.sessionId !== undefined ? { sessionRowId: query.sessionId } : {}),
          ...(query.pieceId !== undefined ? { pieceId: query.pieceId } : {}),
        }),
        events: page.map(toActivityEventDto),
        firstSeq: page[0]?.seq ?? null,
        nextSeq: page.at(-1)?.seq ?? (afterSeq > 0 ? afterSeq : null),
        hasEarlier,
        hasMore,
      };
    },
    activityStream(
      requester: Requester,
      runId: string,
      query: RunActivityQueryDto = {},
    ): RunActivityStreamHandle {
      if (!deps.activityBus) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      const activityBus = deps.activityBus;
      const run = store.run(runId);
      if (!visible(requester, run)) throw new ApiFailure('NOT_FOUND');
      const minLevel = parseActivityMinLevel(query.minLevel);
      const categories = parseActivityCategories(query.categories);
      let cursor = Number(query.afterSeq ?? 0);
      const buffered: ActivityStreamMessage[] = [];
      let liveListener: ((msg: ActivityStreamMessage) => void) | null = null;
      let busUnsubscribed = false;

      const matchesLiveScope = (msg: ActivityStreamMessage): boolean => {
        if (msg.type === 'done') return true;
        const { event } = msg;
        if (query.sessionId !== undefined && event.sessionRowId !== query.sessionId) return false;
        if (query.pieceId !== undefined && event.pieceId !== query.pieceId) return false;
        return true;
      };

      const unsubBus = activityBus.subscribe(runId, (msg) => {
        if (busUnsubscribed || !matchesLiveScope(msg)) return;
        if (liveListener) liveListener(msg);
        else buffered.push(msg);
      });

      const releaseBus = (): void => {
        if (busUnsubscribed) return;
        busUnsubscribed = true;
        liveListener = null;
        buffered.length = 0;
        unsubBus();
      };

      const readPage = (): RunActivityEventDto[] => {
        const page = store.activityEvents(runId, {
          minLevel,
          ...(categories !== undefined ? { categories } : {}),
          ...(query.sessionId !== undefined ? { sessionRowId: query.sessionId } : {}),
          ...(query.pieceId !== undefined ? { pieceId: query.pieceId } : {}),
          afterSeq: cursor,
          limit: ACTIVITY_REPLAY_PAGE_SIZE,
        });
        const dtos = page.map(toActivityEventDto);
        const last = page.at(-1);
        if (last) cursor = last.seq;
        return dtos;
      };

      const firstPage = readPage();
      let hasMorePages = firstPage.length === ACTIVITY_REPLAY_PAGE_SIZE;

      function* replayMore(): Iterable<RunActivityEventDto[]> {
        while (hasMorePages) {
          const nextPage = readPage();
          if (nextPage.length === 0) {
            hasMorePages = false;
            break;
          }
          yield nextPage;
          if (nextPage.length < ACTIVITY_REPLAY_PAGE_SIZE) {
            hasMorePages = false;
            break;
          }
        }
      }

      const latestRun = store.run(runId);
      const finalized = latestRun !== undefined && latestRun.activityFinalizedAt !== null;
      const terminalAndFinalized = latestRun !== undefined && isTerminal(latestRun.state) && finalized;
      const canStream = latestRun !== undefined && !terminalAndFinalized;
      const terminalState = terminalAndFinalized ? latestRun.state : null;
      if (!canStream) releaseBus();

      return {
        initial: firstPage,
        replayMore,
        countsSnapshot: () =>
          store.activityLevelCountsSnapshot(runId, {
            ...(query.sessionId !== undefined ? { sessionRowId: query.sessionId } : {}),
            ...(query.pieceId !== undefined ? { pieceId: query.pieceId } : {}),
          }),
        live: canStream,
        finalized,
        terminalState,
        isAuthorized() {
          return visible(requester, store.run(runId));
        },
        subscribe(listener) {
          if (busUnsubscribed) return () => {};
          liveListener = listener;
          const pending = buffered.splice(0, buffered.length);
          for (const msg of pending) {
            if (busUnsubscribed) break;
            listener(msg);
          }
          return releaseBus;
        },
        trackStream: (close) =>
          activityBus.trackStream(() => {
            releaseBus();
            close();
          }),
        dispose: releaseBus,
      };
    },
    overview(requester: Requester, query: RunsOverviewQueryDto = {}): RunsOverviewDto {
      const { range, spec } = resolveTimeRange(query);
      const connected = deps.connections?.(requester).items ?? [];
      const repositories = connected
        .filter(({ access }) => access === 'checked')
        .map(({ id: connectionId, repoId: id, name, provider }) => ({ id, connectionId, name, provider }));
      const unchecked = connected
        .filter(({ access }) => access === 'unchecked')
        .map(({ id: connectionId, repoId: id, name, provider }) => ({ id, connectionId, name, provider }));
      const nameByConnection = new Map(connected.map(({ id, name }) => [id, name]));
      const allRuns = visibleRuns(requester, false);
      const repoId = query.repoId;
      const cutoff = now() - spec.windowMs;
      const allMaterials: RunMaterial[] = allRuns.map((run) => {
        const pieces = store.pieces(run.id);
        const sessions = store.sessions(run.id);
        const inScope = !repoId || run.repoId === repoId;
        const needsDetail = inScope && (!isTerminal(run.state) || run.updatedAt >= cutoff || run.createdAt >= cutoff);
        return {
          run,
          repoName: nameByConnection.get(run.connectionId) ?? `${run.repoOwner}/${run.repoName}`,
          revisions: store.revisions(run.id),
          pieces,
          sessions,
          unavailableRetries: unavailableRetries(run, pieces, sessions),
          costs: store.costCheckpoints(run.id),
          ...handoffs(run, pieces, false),
          activity: needsDetail ? store.activity(run.id, 100) : [],
          ...(store.conflictStage(run.id) && {
            conflictStage: store.conflictStage(run.id) as NonNullable<RunMaterial['conflictStage']>,
          }),
        };
      });
      const allBuilt = allMaterials.map(buildControlRoomRun);
      const scopedMaterials = repoId ? allMaterials.filter(({ run }) => run.repoId === repoId) : allMaterials;
      const scopedBuilt = repoId ? allBuilt.filter((run) => run.repoId === repoId) : allBuilt;
      const summary = summarizeControlRoom(scopedMaterials, scopedBuilt, range, now());
      return { days: spec.days, range, repositories, unchecked, runs: allBuilt, summary };
    },
    issueRuns(requester: Requester, connectionId: string, repoId: string): (key: string) => IssueRun | null {
      const runs = store.activeRunsIn(repoId);
      const pieces = store.activePiecesIn(repoId);
      const named = (run: RunRecord, relation: 'parent' | 'piece') =>
        visible(requester, run) && run.connectionId === connectionId ? { runId: run.id, relation } : null;
      return (key) => {
        const parent = runs.find(({ workItemKey }) => workItemKey === key);
        if (parent) return { reasonCode: 'RUN_ALREADY_ACTIVE', run: named(parent, 'parent') };
        const piece = ISSUE_NUMBER_PATTERN.test(key) ? pieceOfActiveRun(pieces, Number(key)) : undefined;
        const owner = piece && runs.find(({ id }) => id === piece.runId);
        return owner ? { reasonCode: 'PIECE_OF_ACTIVE_RUN', run: named(owner, 'piece') } : null;
      };
    },
    operation(requester: Requester, operationId: string): OperationDto | undefined {
      const request = store.operation(operationId);
      if (!request || request.requesterId !== requester.id) return undefined;
      const kind = OPERATION_KINDS[request.kind];
      if (kind === undefined || !visible(requester, store.run(request.runId))) return undefined;
      return { id: operationId, kind, state: 'completed', problemCode: null };
    },
    activeSessions(requester: Requester): Session[] {
      const approvals: Session[] = [];
      const working: Session[] = [];
      for (const run of visibleRuns(requester, true)) {
        const ofRun = { repoId: run.repoId, connectionId: run.connectionId };
        const owner = (pieceId: string | null, role: SessionRole) => ({
          kind: 'run' as const,
          runId: run.id,
          pieceId,
          role,
        });
        const awaiting = run.state === 'awaiting_approval';
        const plannerShown =
          !awaiting && (run.state !== 'needs_attention' || run.attentionCode === 'PLANNER_WAITING');
        if (awaiting) {
          approvals.push({
            sessionId: `${run.id}:plan`,
            owner: owner(null, 'planner'),
            ...ofRun,
            ...issueOf(run, undefined),
            state: 'waiting_input',
            blocker: 'plan_approval',
          });
        }
        const pieces = store.pieces(run.id);
        const sessions = store.sessions(run.id);
        const replaced = new Set<string>();
        for (const piece of pieces) {
          const blocker = piece.blocker === null ? undefined : APPROVAL_BLOCKERS[piece.blocker];
          if (blocker === undefined) continue;
          const implementer = sessions.findLast(
            (session) => session.role === 'implementer' && session.pieceId === piece.pieceId,
          );
          if (implementer) replaced.add(implementer.id);
          working.push({
            sessionId: `${run.id}:${piece.pieceId}:checks`,
            owner: owner(piece.pieceId, 'implementer'),
            ...ofRun,
            ...issueOf(run, piece),
            state: 'waiting_input',
            blocker,
          });
        }
        for (const session of sessions) {
          const shown =
            session.active && !replaced.has(session.id) && (session.role !== 'planner' || plannerShown);
          const state =
            shown && session.providerState !== null ? SESSION_STATES.get(session.providerState) : undefined;
          if (state === undefined) continue;
          const piece = pieces.find(({ pieceId }) => pieceId === session.pieceId);
          working.push({
            sessionId: session.id,
            owner: owner(session.pieceId, session.role),
            ...ofRun,
            ...issueOf(run, piece),
            state,
            blocker: state === 'waiting_input' ? 'agent_waiting' : null,
          });
        }
      }
      return [...approvals, ...working];
    },
    statistics(requester: Requester): NonNullable<StatisticsDto['runs']> {
      const runs = visibleRuns(requester, false);
      let deliveredPrs = 0;
      for (const run of runs) {
        const mergedPieces = store.pieces(run.id).filter(({ state }) => state === 'merged').length;
        if (mergedPieces > 0) {
          deliveredPrs += mergedPieces;
        } else if (run.state === 'completed') {
          deliveredPrs += 1;
        }
      }
      return {
        active: runs.filter(({ state }) => !isTerminal(state)).length,
        completed: runs.filter(({ state }) => state === 'completed').length,
        deliveredPrs,
        usage: totalUsage(
          runs.flatMap((run) => durableUsage(store.sessions(run.id), store.costCheckpoints(run.id))),
        ),
      };
    },
  };
}
