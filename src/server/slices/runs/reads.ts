import type { ConnectionsDto, OperationDto } from '../../../shared/slices/repositories/schemas.js';
import {
  RUN_ACTIVITY_CATEGORIES,
  RUN_ACTIVITY_LEVELS,
  type ActivityCategory,
  type ActivityLevelName,
} from '../../../shared/slices/runs/constants.js';
import type { RunActivityDto, RunActivityEventDto, RunActivityQueryDto, RunDetailDto, RunRowDto, RunsOverviewDto, RunsOverviewQueryDto } from '../../../shared/slices/runs/schemas.js';
import type { Requester } from '../../../shared/core/types.js';
import { ApiFailure } from '../../core/http/problems.js';
import type { ActivityEventBus, ActivityStreamMessage } from './activity/bus.js';
import { numberToLevel, type ActivityEventRecord } from './activity/types.js';
import type { RunActivityStreamHandle } from './activity-stream-route.js';
import { pieceOfActiveRun } from './capabilities.js';
import {
  ACTIVITY_REPLAY_PAGE_SIZE,
  DEFAULT_ACTIVITY_PAGE_LIMIT,
  DETAIL_ACTIVITY_LIMIT,
  MAX_ACTIVITY_PAGE_LIMIT,
  RUN_LIMITS,
} from './constants.js';
import {
  buildControlRoomRun,
  resolveTimeRange,
  runPendingItems,
  summarizeControlRoom,
  type RunMaterial,
} from './control-room.js';
import { gateNotes } from './pull-checks.js';
import { planningBaseOf } from './planning-base.js';
import { buildRunPulse } from './pulse.js';
import { documentPaths, documentUrl } from './runtimes/github-managed/documents.js';
import { pieceNotes } from './piece-context.js';
import { verifiedSessionUrl } from './session-url.js';
import { isTerminal, isVisualEvidenceSession, pieceActions, pieceLabel, runActions } from './states.js';
import type { RunEffects } from './store/run-effects.js';
import type { RequestKind, RunStore } from './store/store.js';
import type {
  ActivityRecord,
  AgentTaskState,
  LocalTurnRecord,
  PieceBlocker,
  PieceRecord,
  RevisionRecord,
  RoundRecord,
  RunRecord,
  RunState,
  SessionRecord,
  SessionRole,
} from './types.js';
import { durableUsage, totalUsage } from './usage.js';
import { locateWorkspace } from './workspace-location.js';

/** Describes why an issue cannot start a new run and links to the requester's active run when visible. */
interface IssueRun {
  reasonCode: 'RUN_ALREADY_ACTIVE' | 'PIECE_OF_ACTIVE_RUN';
  run: { runId: string; relation: 'parent' | 'piece' } | null;
}

const MAX_FINDINGS = 20;
const ISSUE_NUMBER_PATTERN = /^[1-9][0-9]*$/;
const NEEDS_REQUESTER_STATES = new Set<RunState>(['needs_attention', 'needs_auth', 'needs_recovery']);
const OPEN_ROUNDS = new Set(['reviewing', 'posted']);
const LIVE_AGENT_STATES = new Set<AgentTaskState>(['queued', 'in_progress']);
const FAILED_ROLES: Partial<Record<PieceBlocker, SessionRole>> = {
  implementer_failed: 'implementer',
  reviewer_failed: 'reviewer',
};
const WAIT_NOTES = new Set<string>(Object.values(gateNotes));
const INFORMATIONAL_NOTES = new Set<string>([pieceNotes.planChanged, pieceNotes.reviewChangedCode]);
const OPERATION_KINDS: Partial<Record<RequestKind, OperationDto['kind']>> = {
  plan_decision: 'plan_decision',
  action: 'run_action',
  stop: 'stop_run',
};
const iso = (at: number) => new Date(at).toISOString();

function planView(
  run: RunRecord,
  { revision, plan, headSha, outsideFiles, decision, feedback }: RevisionRecord,
): NonNullable<RunDetailDto['plan']> {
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

function reviewView(rounds: readonly RoundRecord[]): RunDetailDto['pieces'][number]['review'] {
  const verdict = rounds.findLast((round) => round.verdict !== null)?.verdict;
  if (!verdict) return null;
  const findings = verdict.findings
    .slice(0, MAX_FINDINGS)
    .map(({ severity, path, line, summary }) => ({
      severity,
      path,
      ...(line !== undefined && { line }),
      summary,
    }));
  return { verdict: verdict.verdict, findings };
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
): RunRowDto['usage'] {
  const usage: RunRowDto['usage'] = { measured: null, unmeasuredSessions: 0 };
  const unmeasured = new Set<string>();
  for (const session of sessions) {
    if (session.usage?.aiCredits == null) unmeasured.add(session.session.id);
    const credits = session.aggregateUsage?.aiCredits ?? null;
    if (credits !== null) usage.measured = (usage.measured ?? 0) + credits;
  }
  usage.unmeasuredSessions = unmeasured.size;
  return usage;
}

function localDetailView(turn: LocalTurnRecord): NonNullable<RunDetailDto['sessions'][number]['local']> {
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

const allowedActivityLevels = new Set<string>(RUN_ACTIVITY_LEVELS);
const allowedActivityCategories = new Set<string>(RUN_ACTIVITY_CATEGORIES);

/** Validates and normalizes the `minLevel` activity query parameter (defaulting to `'info'`). */
function parseActivityMinLevel(raw: string | undefined): ActivityLevelName {
  if (raw === undefined) return 'info';
  if (!allowedActivityLevels.has(raw)) throw new ApiFailure('INVALID_REQUEST');
  return raw as ActivityLevelName;
}

/** Validates and deduplicates comma-separated `categories` activity query parameters. */
function parseActivityCategories(raw: string | undefined): ActivityCategory[] | undefined {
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
function toActivityEventDto(event: ActivityEventRecord): RunActivityEventDto {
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
): RunDetailDto['sessions'][number] {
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

/** Dependencies required to construct {@link createRunReads}. */
export interface RunReadsDeps {
  localTarget?(connectionId: string, requester: Requester): string | undefined;
  store: RunStore;
  effects: RunEffects;
  access(connectionId: string, requester: Requester): 'valid' | 'denied' | 'unverified';
  connections?(requester: Requester): ConnectionsDto;
  activityBus?: ActivityEventBus;
  /** Holds the folders where agents work. Without it, no run says whether it has one. */
  workspacesRoot?: string;
  now?: () => number;
}

/** Builds authenticated read projections for `runs` detail, activity, pulse, overview, issue links, and operations. */
export function createRunReads(deps: RunReadsDeps) {
  const { store, now = Date.now } = deps;
  const visible = (requester: Requester, run: RunRecord | undefined): run is RunRecord =>
    run !== undefined && run.requesterId === requester.id && deps.access(run.connectionId, requester) !== 'denied';
  const visibleRuns = (requester: Requester, active: boolean) =>
    store
      .runs(requester.id, { active })
      .filter((run) => deps.access(run.connectionId, requester) === 'valid');

  function ownershipView(run: RunRecord): NonNullable<RunRowDto['ownership']> {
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
  ): RunRowDto {
    const pieceCounts: RunRowDto['pieceCounts'] = {};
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

  function pieceView(
    run: RunRecord,
    piece: PieceRecord,
    pieces: readonly PieceRecord[],
    sessions: readonly SessionRecord[],
    notes: ReadonlyMap<string, ActivityRecord>,
    closedPrs: ReadonlyMap<string, RunDetailDto['pieces'][number]['previousPrs']>,
    localTurns: ReadonlyMap<string, LocalTurnRecord>,
  ): RunDetailDto['pieces'][number] {
    const active = (role: SessionRole) =>
      sessions.some((session) => session.active && session.role === role && session.pieceId === piece.pieceId);
    const rounds = store.rounds(run.id, piece.pieceId);
    const reviewing = rounds.some(({ state }) => OPEN_ROUNDS.has(state));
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
      round: Math.min(RUN_LIMITS.maxReviewRounds, piece.roundsUsed + Number(reviewing)),
      openFindings: piece.openFindings,
      review: reviewView(rounds),
      blockerNote: blockerNote(piece, sessions, rounds, latestNote, localTurns),
      note: latestNote !== undefined && INFORMATIONAL_NOTES.has(latestNote.label) ? latestNote.label : null,
      previousPrs: closedPrs.get(piece.pieceId) ?? [],
      actions: pieceActions({
        run,
        piece,
        implementerActive: active('implementer'),
        reviewerActive: active('reviewer'),
      }),
    };
  }

  return {
    detail(requester: Requester, runId: string): RunDetailDto {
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
      const workspace = deps.workspacesRoot === undefined ? null : locateWorkspace(store, deps.workspacesRoot, run);
      return {
        run: row(run, pieces, sessions, checkpoints),
        ...(!targetRef && { planningBase: planningBaseOf(run) }),
        ...(targetRef && { localGit: { targetRef, checkpointPending: run.syncedSnapshotVersion < run.snapshotVersion } }),
        ...(workspace && { workspace: 'path' in workspace ? { available: true } : { available: false, ...workspace } }),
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
        attention:
          NEEDS_REQUESTER_STATES.has(run.state) && run.attentionCode !== null
            ? { code: run.attentionCode, note: run.attentionNote }
            : null,
        pendingItems: runPendingItems(run, revisions, pieces, sessions),
        plan: latest ? planView(run, latest) : null,
        previousPlan: previous ? planView(run, previous) : null,
        revisions: revisions.map((rev) => ({
          ...planView(run, rev),
          decidedAt: rev.decidedAt === null ? null : iso(rev.decidedAt),
          createdAt: iso(rev.createdAt),
        })),
        revisionsLeft: RUN_LIMITS.maxPlanRevisions - revisions.length,
        pieces: pieces.map((piece) => pieceView(run, piece, pieces, sessions, notes, closedPrs, localTurns)),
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
        actions: runActions({
          run,
          revisions,
          pieces,
          resolverActive: sessions.some(({ role, active }) => role === 'resolver' && active),
          visualFixActive: sessions.some(isVisualEvidenceSession),
        }),
        activity: store
          .activity(runId, DETAIL_ACTIVITY_LIMIT)
          .map(({ occurredAt, kind, label, pieceId }) => ({ at: iso(occurredAt), kind, label, pieceId })),
        observedAt: observed.length === 0 ? null : iso(Math.max(...observed)),
      };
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
    pulse(requester: Requester) {
      return buildRunPulse(deps, requester, visibleRuns(requester, true), now());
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
        const inScope = !repoId || run.repoId === repoId;
        const needsDetail = inScope && (!isTerminal(run.state) || run.updatedAt >= cutoff || run.createdAt >= cutoff);
        return {
          run,
          repoName: nameByConnection.get(run.connectionId) ?? `${run.repoOwner}/${run.repoName}`,
          revisions: store.revisions(run.id),
          pieces,
          sessions: store.sessions(run.id),
          costs: store.costCheckpoints(run.id),
          rounds: needsDetail ? pieces.flatMap((piece) => store.rounds(run.id, piece.pieceId)) : [],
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
  };
}
