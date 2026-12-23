import type { AnalyticsTimeRange } from '../../../shared/slices/insights/analytics.js';
import { ANALYTICS_TIME_WINDOW_SPECS, DAY_MS, HOUR_MS } from '../../../shared/slices/insights/constants.js';
import type {
  RunsOverviewDto,
  RunsOverviewQueryDto,
} from '../../../shared/slices/runs/schemas.js';
import { RUN_LIMITS, VISUAL_EVIDENCE_ATTENTION_CODE } from './constants.js';
import { pieceNotes } from './piece-context.js';
import { verifiedSessionUrl } from './session-url.js';
import { isTerminal, runActions } from './states.js';
import type {
  ActivityRecord,
  AgentTaskState,
  PieceRecord,
  RevisionRecord,
  RoundRecord,
  ConflictStageRecord,
  RunRecord,
  SessionRecord,
  RunCostCheckpoint,
} from './types.js';
import { durableUsage } from './usage.js';

export type ControlRoomRun = RunsOverviewDto['runs'][number];
export type PendingItem = ControlRoomRun['pendingItems'][number];
export type RunStage = ControlRoomRun['stage'];
export type ControlRoomSummary = RunsOverviewDto['summary'];

export interface RunMaterial {
  run: RunRecord;
  repoName: string;
  revisions: readonly RevisionRecord[];
  pieces: readonly PieceRecord[];
  sessions: readonly SessionRecord[];
  costs: readonly RunCostCheckpoint[];
  rounds: readonly RoundRecord[];
  activity: readonly ActivityRecord[];
  conflictStage?: ConflictStageRecord;
}

const iso = (at: number) => new Date(at).toISOString();
const dayKey = (at: number) => iso(at).slice(0, 10);
const liveStates = new Set<AgentTaskState>(['queued', 'in_progress']);
const openRounds = new Set(['reviewing', 'posted']);
const strayLabels = new Set<string>([pieceNotes.planChanged, pieceNotes.reviewChangedCode]);

export type TimeRange = AnalyticsTimeRange;
interface RangeSpec {
  windowMs: number;
  days: number;
  unit: 'minute' | 'hour' | 'day' | 'month' | 'year';
  step: number;
  buckets: number;
}

function buildBuckets(spec: RangeSpec, now: number) {
  const d = new Date(now);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  const day = d.getUTCDate();
  const h = d.getUTCHours();
  const min = d.getUTCMinutes();

  const starts: number[] = [];
  for (let i = 0; i < spec.buckets; i += 1) {
    const back = (spec.buckets - 1 - i) * spec.step;
    if (spec.unit === 'minute') {
      const slotMin = Math.floor(min / spec.step) * spec.step;
      starts.push(Date.UTC(y, m, day, h, slotMin) - back * 60_000);
    } else if (spec.unit === 'hour') {
      const slotHour = Math.floor(h / spec.step) * spec.step;
      starts.push(Date.UTC(y, m, day, slotHour) - back * HOUR_MS);
    } else if (spec.unit === 'day') {
      starts.push(Date.UTC(y, m, day - back));
    } else if (spec.unit === 'month') {
      starts.push(Date.UTC(y, m - back, 1));
    } else {
      starts.push(Date.UTC(y - back, 0, 1));
    }
  }

  return starts.map((start, index) => {
    const end = index === starts.length - 1 ? now + 1 : starts[index + 1]!;
    const label = spec.unit === 'minute' ? iso(start).slice(11, 16)
      : spec.unit === 'hour' ? `${iso(start).slice(11, 13)}:00`
      : spec.unit === 'day' ? dayKey(start)
      : spec.unit === 'month' ? iso(start).slice(0, 7)
      : iso(start).slice(0, 4);
    return {
      date: label,
      start,
      end,
      credits: null as number | null,
      unmeasuredSessions: 0,
      partial: index === starts.length - 1,
    };
  });
}

/** Resolves a `RunsOverviewQueryDto` into its canonical time range and bucket specification. */
export function resolveTimeRange(query: RunsOverviewQueryDto): { range: TimeRange; spec: RangeSpec } {
  const candidate = query.range as TimeRange | undefined;
  const range: TimeRange = candidate && candidate in ANALYTICS_TIME_WINDOW_SPECS ? candidate : (query.days === '30' ? '30d' : '7d');
  return { range, spec: ANALYTICS_TIME_WINDOW_SPECS[range] };
}

/** Derives the summary pull-request status (`draft`, `ready`, `merged`, `closed`) for a run card. */
export function runPullStatus(run: Pick<RunRecord, 'state' | 'attentionCode' | 'pull'>):
  'draft' | 'ready' | 'merged' | 'closed' {
  if (run.state === 'completed') return 'merged';
  if (run.state === 'needs_attention' && run.attentionCode === 'PULL_CLOSED') return 'closed';
  if (run.state === 'ready_for_review' && run.pull?.draft === false) return 'ready';
  return 'draft';
}

/** Maps a run's lifecycle state and piece states into its high-level control-room stage. */
export function runStage(run: Pick<RunRecord, 'state'>, pieces: readonly Pick<PieceRecord, 'state'>[]): RunStage {
  if (isTerminal(run.state)) return 'done';
  if (run.state === 'planning' || run.state === 'filing') return 'plan';
  if (run.state === 'awaiting_approval') return 'approve';
  if (run.state === 'resolving_conflicts') return 'resolve_conflicts';
  if (run.state === 'ready_for_review' || run.state === 'waiting_for_merge') return 'merge';
  if (run.state === 'working') {
    const active = pieces.find(({ state }) => state === 'implementing' || state === 'in_review' || state === 'revising');
    return active?.state === 'in_review' ? 'review' : 'build';
  }
  return 'held';
}

function sessionUrlFor(run: RunRecord, sessions: readonly SessionRecord[], role: SessionRecord['role'], pieceId: string | null): string | null {
  const session = sessions.findLast((item) => item.role === role && item.pieceId === pieceId);
  return session ? verifiedSessionUrl(run, session) : null;
}

/** Computes ordered owner-facing decision and action items currently blocking or awaiting `run`. */
export function runPendingItems(
  run: RunRecord,
  revisions: readonly RevisionRecord[],
  pieces: readonly PieceRecord[],
  sessions: readonly SessionRecord[],
): PendingItem[] {
  if (isTerminal(run.state) || run.state === 'stopping') return [];
  const items: PendingItem[] = [];
  const latest = revisions.at(-1);
  const pullUrl = run.pull?.url ?? run.issueUrl;

  if (run.state === 'awaiting_approval' && latest) {
    const pieceWord = latest.plan.pieces.length === 1 ? '1 piece' : `${latest.plan.pieces.length} pieces`;
    items.push({
      id: 'plan',
      kind: 'decision',
      type: 'plan_approval',
      label: 'Plan approval',
      detail: `Plan v${latest.revision} · ${pieceWord}`,
      pieceId: null,
      pieceOrdinal: null,
      since: iso(latest.createdAt),
      actionLabel: 'Review plan',
      externalUrl: null,
    });
  }

  if (run.state === 'ready_for_review' && run.pull !== null) {
    items.push({
      id: 'merge',
      kind: 'decision',
      type: 'merge_ready',
      label: 'Ready to merge',
      detail: `PR #${run.pull.number}`,
      pieceId: null,
      pieceOrdinal: null,
      since: iso(run.updatedAt),
      actionLabel: 'Review & merge',
      externalUrl: null,
    });
  }

  for (const piece of pieces) {
    const pr = piece.prNumber !== null && piece.prUrl !== null ? { number: piece.prNumber, url: piece.prUrl }
      : run.pull !== null ? { number: run.pull.number, url: run.pull.url } : null;
    if (piece.blocker === 'agent_waiting') {
      const targetUrl = sessionUrlFor(run, sessions, 'implementer', piece.pieceId)
        ?? sessionUrlFor(run, sessions, 'reviewer', piece.pieceId) ?? pr?.url ?? run.issueUrl;
      items.push({
        id: `piece-${piece.pieceId}-question`,
        kind: 'decision',
        type: 'question',
        label: 'Question',
        detail: `Copilot · piece ${piece.ordinal}`,
        pieceId: piece.pieceId,
        pieceOrdinal: piece.ordinal,
        since: iso(piece.updatedAt),
        actionLabel: 'Open in GitHub',
        externalUrl: targetUrl,
      });
    } else if (piece.blocker === 'workflow_approval') {
      items.push({
        id: `piece-${piece.pieceId}-checks`,
        kind: 'decision',
        type: 'checks_approval',
        label: 'Checks approval',
        detail: pr ? `Held checks · PR #${pr.number}` : `Held checks · piece ${piece.ordinal}`,
        pieceId: piece.pieceId,
        pieceOrdinal: piece.ordinal,
        since: iso(piece.updatedAt),
        actionLabel: 'Review checks',
        externalUrl: pr ? `${pr.url}/checks` : pullUrl,
      });
    } else if (piece.blocker === 'deployment_approval') {
      items.push({
        id: `piece-${piece.pieceId}-deployment`,
        kind: 'decision',
        type: 'deployment_approval',
        label: 'Deployment approval',
        detail: pr ? `Deployment gate · PR #${pr.number}` : `Deployment gate · piece ${piece.ordinal}`,
        pieceId: piece.pieceId,
        pieceOrdinal: piece.ordinal,
        since: iso(piece.updatedAt),
        actionLabel: 'Review deployment',
        externalUrl: pr ? `${pr.url}/checks` : pullUrl,
      });
    } else if (piece.blocker === 'implementer_failed') {
      items.push({
        id: `piece-${piece.pieceId}-retry-piece`,
        kind: 'action',
        type: 'retry_piece',
        label: 'Retry piece',
        detail: `Piece ${piece.ordinal} · ${piece.title}`,
        pieceId: piece.pieceId,
        pieceOrdinal: piece.ordinal,
        since: iso(piece.updatedAt),
        actionLabel: 'Retry piece',
        externalUrl: null,
      });
    } else if (piece.blocker === 'reviewer_failed') {
      items.push({
        id: `piece-${piece.pieceId}-retry-review`,
        kind: 'action',
        type: 'retry_review',
        label: 'Retry review',
        detail: `Piece ${piece.ordinal} · ${piece.title}`,
        pieceId: piece.pieceId,
        pieceOrdinal: piece.ordinal,
        since: iso(piece.updatedAt),
        actionLabel: 'Retry review',
        externalUrl: null,
      });
    } else if (piece.state === 'needs_recovery' || piece.blocker === 'effect_uncertain') {
      items.push({
        id: `piece-${piece.pieceId}-recovery`,
        kind: 'action',
        type: 'recheck',
        label: 'Recovery',
        detail: `Unconfirmed change · piece ${piece.ordinal}`,
        pieceId: piece.pieceId,
        pieceOrdinal: piece.ordinal,
        since: iso(piece.updatedAt),
        actionLabel: 'Recheck',
        externalUrl: null,
      });
    }
  }

  const code = run.attentionCode;
  if (run.state === 'needs_attention' && code === 'PLANNER_WAITING') {
    items.push({
      id: 'planner-question',
      kind: 'decision',
      type: 'question',
      label: 'Question',
      detail: 'Planner is waiting on GitHub',
      pieceId: null,
      pieceOrdinal: null,
      since: iso(run.updatedAt),
      actionLabel: 'Open in GitHub',
      externalUrl: sessionUrlFor(run, sessions, 'planner', null) ?? pullUrl,
    });
  } else if (run.state === 'needs_attention' && (code === 'PLAN_INVALID' || code === 'PLANNING_FAILED' || code === 'PLAN_UNCHANGED')) {
    items.push({
      id: 'retry-planning',
      kind: 'action',
      type: 'retry_planning',
      label: 'Retry planning',
      detail: code === 'PLAN_UNCHANGED' ? "Copilot didn't change the plan" : 'Planning needs a retry',
      pieceId: null,
      pieceOrdinal: null,
      since: iso(run.updatedAt),
      actionLabel: 'Retry planning',
      externalUrl: null,
    });
  } else if (run.state === 'needs_attention' && code === 'WORKSPACE_ERROR' && run.syncMode !== 'mirrored') {
    const actions = runActions({ run, revisions, pieces });
    if (actions.retryPlanning.available) {
      items.push({
        id: 'workspace-error',
        kind: 'action',
        type: 'retry_planning',
        label: 'Workspace needs attention',
        detail: run.attentionNote ?? 'The local run workspace could not be prepared. Resolve the workspace issue, then retry planning.',
        pieceId: null,
        pieceOrdinal: null,
        since: iso(run.updatedAt),
        actionLabel: 'Retry planning',
        externalUrl: null,
      });
    } else {
      items.push({
        id: 'workspace-error',
        kind: 'action',
        type: 'recheck',
        label: 'Workspace needs attention',
        detail: run.attentionNote ?? 'The local run workspace could not be prepared. Resolve the workspace issue, then recheck.',
        pieceId: null,
        pieceOrdinal: null,
        since: iso(run.updatedAt),
        actionLabel: 'Recheck',
        externalUrl: null,
      });
    }
  } else if (run.state === 'needs_attention' && code === 'LOCAL_SESSION_TRANSFERRED' && run.syncMode !== 'mirrored') {
    const actions = runActions({ run, revisions, pieces });
    if (run.resumeState === 'planning' && actions.retryPlanning.available) {
      items.push({
        id: 'local-session-transferred',
        kind: 'action',
        type: 'retry_planning',
        label: 'Local session transferred',
        detail: 'The local planner session transferred from another device. Restart planning to continue.',
        pieceId: null,
        pieceOrdinal: null,
        since: iso(run.updatedAt),
        actionLabel: 'Retry planning',
        externalUrl: null,
      });
    } else if (actions.recheck.available) {
      items.push({
        id: 'local-session-transferred',
        kind: 'action',
        type: 'recheck',
        label: 'Local session transferred',
        detail: 'Remote local sessions were transferred from another device. Recheck to resume from GitHub state.',
        pieceId: null,
        pieceOrdinal: null,
        since: iso(run.updatedAt),
        actionLabel: 'Recheck',
        externalUrl: null,
      });
    }
  } else if (run.state === 'needs_attention' && code === 'RUNS_DISABLED') {
    items.push({
      id: 'runs-disabled',
      kind: 'action',
      type: 'runs_disabled',
      label: 'Team runs off',
      detail: 'Turn team runs back on in Settings',
      pieceId: null,
      pieceOrdinal: null,
      since: iso(run.updatedAt),
      actionLabel: 'Open Settings',
      externalUrl: null,
    });
  } else if (run.state === 'needs_attention' && code === 'PULL_CLOSED') {
    items.push({
      id: 'pull-closed',
      kind: 'action',
      type: 'pull_closed',
      label: 'Pull request closed',
      detail: run.pull ? `PR #${run.pull.number} was closed without merging` : 'Pull request closed without merging',
      pieceId: null,
      pieceOrdinal: null,
      since: iso(run.updatedAt),
      actionLabel: 'Stop run',
      externalUrl: null,
    });
  } else if (run.state === 'needs_attention' && code === 'PLAN_INCOMPATIBLE') {
    items.push({
      id: 'plan-incompatible',
      kind: 'action',
      type: 'plan_incompatible',
      label: "The approved plan can't be read",
      detail: run.attentionNote ?? 'Stop this run and start a new run to replan.',
      pieceId: null,
      pieceOrdinal: null,
      since: iso(run.updatedAt),
      actionLabel: 'Stop run',
      externalUrl: null,
    });
  } else if (run.state === 'needs_attention' && code === VISUAL_EVIDENCE_ATTENTION_CODE) {
    items.push({
      id: 'visual-evidence',
      kind: 'action',
      type: 'recheck',
      label: 'Visual evidence needed',
      detail: run.attentionNote ?? 'Add before and after screenshots to the pull request, then recheck.',
      pieceId: null,
      pieceOrdinal: null,
      since: iso(run.updatedAt),
      actionLabel: 'Recheck',
      externalUrl: null,
    });
  } else if (run.state === 'needs_attention' &&
    (code?.startsWith('CONFLICT_') === true || (code === 'PULL_HEAD_INVALID' && run.pull !== null))) {
    items.push({
      id: 'conflict-recheck',
      kind: 'action',
      type: 'recheck',
      label: 'Conflict resolution needs attention',
      detail: run.attentionNote ?? 'Check the pull request on GitHub, then recheck.',
      pieceId: null,
      pieceOrdinal: null,
      since: iso(run.updatedAt),
      actionLabel: 'Recheck',
      externalUrl: null,
    });
  } else if (run.state === 'needs_recovery' && !items.some((item) => item.type === 'recheck')) {
    items.push({
      id: 'run-recovery',
      kind: 'action',
      type: 'recheck',
      label: 'Recovery',
      detail: run.attentionNote ?? 'Change on GitHub unconfirmed',
      pieceId: null,
      pieceOrdinal: null,
      since: iso(run.updatedAt),
      actionLabel: 'Recheck',
      externalUrl: null,
    });
  } else if (run.state === 'needs_auth' && code !== 'GENERATION_ADVANCED') {
    items.push({
      id: 'reconnect',
      kind: 'action',
      type: 'reconnect',
      label: 'Reconnect',
      detail: code === 'ACCOUNT_CHANGED' ? 'Reconnect the account that started this run' : 'Repository or Copilot access expired',
      pieceId: null,
      pieceOrdinal: null,
      since: iso(run.updatedAt),
      actionLabel: 'Reconnect',
      externalUrl: null,
    });
  } else if (run.state === 'needs_attention') {
    // Any other hold still lists what the server allows, unless a piece item already offers the recheck.
    const { retryPlanning, recheck } = runActions({ run, revisions, pieces });
    const retry = retryPlanning.available;
    if (retry || (recheck.available && !items.some((item) => item.type === 'recheck'))) {
      const label = retry ? 'Retry planning' : 'Recheck';
      items.push({
        id: retry ? 'retry-planning' : 'run-recheck',
        kind: 'action',
        type: retry ? 'retry_planning' : 'recheck',
        label,
        detail: run.attentionNote ?? (retry ? 'Planning needs a retry' : 'The run needs a recheck'),
        pieceId: null,
        pieceOrdinal: null,
        since: iso(run.updatedAt),
        actionLabel: label,
        externalUrl: null,
      });
    }
  }

  // Decisions always precede actions; within each kind, oldest first.
  return items.toSorted((left, right) => {
    if (left.kind !== right.kind) return left.kind === 'decision' ? -1 : 1;
    return left.since.localeCompare(right.since);
  });
}

function summarizeRunUsage(sessions: readonly SessionRecord[], costs: readonly RunCostCheckpoint[]): ControlRoomRun['usage'] {
  let measured: number | null = null;
  let premiumRequests: number | null = null;
  const unmeasuredSessions = new Set<string>();
  for (const { session, usage, aggregateUsage } of durableUsage(sessions, costs)) {
    if (usage?.aiCredits == null) unmeasuredSessions.add(session.id);
    const credits = aggregateUsage?.aiCredits ?? null;
    if (credits !== null) measured = (measured ?? 0) + credits;
    const premium = aggregateUsage?.premiumRequests ?? null;
    if (premium !== null) premiumRequests = (premiumRequests ?? 0) + premium;
  }
  return { measured, unmeasuredSessions: unmeasuredSessions.size, premiumRequests };
}

/** Projects a {@link RunMaterial} bundle into a wire {@link ControlRoomRun} card. */
export function buildControlRoomRun(material: RunMaterial): ControlRoomRun {
  const { run, repoName, revisions, pieces, sessions, rounds, conflictStage } = material;
  const pendingItems = runPendingItems(run, revisions, pieces, sessions);
  const pieceViews = pieces.map((piece) => {
    const pieceRounds = rounds.filter((round) => round.pieceId === piece.pieceId);
    const reviewing = pieceRounds.some(({ state }) => openRounds.has(state));
    const { checksPassed: passed, checksTotal: total } = piece;
    return {
      id: piece.pieceId,
      ordinal: piece.ordinal,
      title: piece.title,
      state: piece.state,
      blocker: piece.blocker,
      checks: piece.checks,
      checkCounts: passed === null || total === null ? null : { passed, total },
      round: Math.min(RUN_LIMITS.maxReviewRounds, piece.roundsUsed + Number(reviewing)),
      openFindings: piece.openFindings,
    };
  });
  const hasFailedChecks = pieceViews.some((piece) => piece.checks === 'failed');
  const usedAllReviewRounds = pieces.some((piece) => piece.roundsUsed >= RUN_LIMITS.maxReviewRounds);
  const liveSessions = sessions.filter(({ active, providerState }) =>
    active && providerState !== null && liveStates.has(providerState)).length;
  return {
    runId: run.id,
    connectionId: run.connectionId,
    repoId: run.repoId,
    repoName,
    workItemKey: run.workItemKey,
    title: run.title,
    issueUrl: run.issueUrl,
    state: run.state,
    workMode: run.workMode,
    stage: runStage(run, pieces),
    conflictStage: conflictStage ? {
      outcome: conflictStage.outcome, attempts: conflictStage.attempts, maxAttempts: conflictStage.maxAttempts,
      expectedBaseSha: conflictStage.expectedBaseSha, expectedHeadSha: conflictStage.expectedHeadSha,
      startedAt: iso(conflictStage.startedAt), deadlineAt: iso(conflictStage.deadlineAt),
      problemCode: conflictStage.problemCode,
    } : null,
    attention: run.attentionCode !== null && (run.state === 'needs_attention' || run.state === 'needs_auth' || run.state === 'needs_recovery')
      ? { code: run.attentionCode, note: run.attentionNote } : null,
    pendingItems,
    pull: run.pull === null ? null : { number: run.pull.number, url: run.pull.url, status: runPullStatus(run) },
    pieces: pieceViews,
    liveSessions,
    plannerModel: run.planner.model,
    usage: summarizeRunUsage(sessions, material.costs),
    hasFailedChecks,
    usedAllReviewRounds,
    planRevisions: revisions.length,
    createdAt: iso(run.createdAt),
    updatedAt: iso(run.updatedAt),
    ownership: {
      syncMode: run.syncMode,
      deviceId: run.ownerDeviceId,
      deviceName: run.ownerDeviceName,
      epoch: run.ownershipEpoch,
    },
  };
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = values.toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const raw = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return Math.round(raw * 100) / 100;
}

export function periodStart(range: TimeRange, now: number): number {
  const spec = ANALYTICS_TIME_WINDOW_SPECS[range];
  return buildBuckets(spec, now)[0]?.start ?? now - spec.windowMs;
}

/** Allocate cumulative usage only when its entire attribution window is in range. */
export function periodCredits(start: number, now: number) {
  const missing = new Set<string>();
  let measured: number | null = null;
  let premium: number | null = null;
  return {
    add({ session, usage, aggregateUsage, aggregateSince }: ReturnType<typeof durableUsage>[number]) {
      const at = session.observedAt ?? session.updatedAt;
      if (at < start || at > now) return false;
      if (usage?.aiCredits == null) missing.add(session.id);
      const period = aggregateSince < start ? usage : aggregateUsage;
      if (period?.aiCredits != null) measured = (measured ?? 0) + period.aiCredits;
      if (period?.premiumRequests != null) premium = (premium ?? 0) + period.premiumRequests;
      return true;
    },
    result(): ControlRoomSummary['credits'] {
      return {
        measured: measured === null ? null : Math.round(measured * 100) / 100,
        unmeasuredSessions: missing.size,
        premiumRequests: premium === null ? null : Math.round(premium * 100) / 100,
      };
    },
  };
}

/** Aggregates control-room KPIs, daily credit/in-flight sparklines, model breakdown, and friction counts. */
export function summarizeControlRoom(
  materials: readonly RunMaterial[],
  built: readonly ControlRoomRun[],
  rangeOrDays: TimeRange | number,
  now: number,
): ControlRoomSummary {
  const range: TimeRange = typeof rangeOrDays === 'number' ? (rangeOrDays === 30 ? '30d' : '7d') : rangeOrDays;
  const spec = ANALYTICS_TIME_WINDOW_SPECS[range];
  const buckets = buildBuckets(spec, now);
  const cutoff = buckets[0]?.start ?? (now - spec.windowMs);

  const inFlight = built.filter((run) => !isTerminal(run.state as RunRecord['state']));
  const needsYou = inFlight.filter((run) => run.pendingItems.length > 0);
  const allPending = needsYou.flatMap((run) => run.pendingItems);
  const needsYouHasDecision = allPending.some((item) => item.kind === 'decision');
  const oldestWaitAt = allPending.length === 0 ? null : allPending.map((item) => item.since).toSorted()[0]!;

  let prsOpened = 0;
  let prsMerged = 0;
  let prsClosedUnmerged = 0;
  const credits = periodCredits(cutoff, now);
  const mergedPrCredits: number[] = [];
  const modelMap = new Map<string, {
    model: string; role: SessionRecord['role']; source: 'chosen' | 'provider' | 'configured' | 'unknown';
    credits: number | null; sessions: number; unmeasuredSessions: number;
  }>();
  const countedModels = new Set<string>();
  const unmeasuredModels = new Set<string>();
  const unmeasuredBuckets = new Set<string>();

  let usedAllReviewRounds = 0;
  let failedChecks = 0;
  let agentQuestions = 0;
  let planRevisionsRequested = 0;
  let strayChanges = 0;
  let retries = 0;

  for (let index = 0; index < materials.length; index += 1) {
    const { run, revisions, pieces, sessions, costs, activity } = materials[index]!;
    const row = built[index]!;
    const inPeriod = run.updatedAt >= cutoff || run.createdAt >= cutoff;

    if (inPeriod) {
      if (run.pull !== null || pieces.some((piece) => piece.prNumber !== null)) prsOpened += 1;
      if (run.state === 'completed') {
        prsMerged += 1;
        if (row.usage.measured !== null && row.usage.unmeasuredSessions === 0) {
          mergedPrCredits.push(row.usage.measured);
        }
      } else if (run.attentionCode === 'PULL_CLOSED' || pieces.some((piece) => piece.state === 'closed')) {
        prsClosedUnmerged += 1;
      }

      if (row.usedAllReviewRounds) usedAllReviewRounds += 1;
      if (row.hasFailedChecks) failedChecks += 1;
      planRevisionsRequested += revisions.filter((rev) => rev.decision === 'request_changes').length;
      agentQuestions += sessions.filter((s) => s.providerState === 'waiting_for_user').length;
      strayChanges += activity.filter((entry) => strayLabels.has(entry.label)).length
        + revisions.filter((rev) => (rev.outsideFiles ?? 0) > 0).length;
      retries += pieces.reduce((total, piece) => total + Math.max(0, piece.attempts - 1), 0);
    }

    // Aggregate session credits, chart buckets, and model usage strictly by each session's own timestamp.
    for (const allocation of durableUsage(sessions, costs)) {
      if (!credits.add(allocation)) continue;
      const { session, usage, aggregateUsage, aggregateSince } = allocation;
      const at = session.observedAt ?? session.updatedAt;

      const bucket = buckets.find((b) => at >= b.start && at < b.end);
      if (bucket) {
        const bucketSession = JSON.stringify([bucket.date, session.id]);
        if (usage?.aiCredits == null && !unmeasuredBuckets.has(bucketSession)) {
          unmeasuredBuckets.add(bucketSession);
          bucket.unmeasuredSessions += 1;
        }
        const bucketCredits = (aggregateSince < bucket.start ? usage : aggregateUsage)?.aiCredits ?? null;
        if (bucketCredits !== null) bucket.credits = (bucket.credits ?? 0) + bucketCredits;
      }

      const source = run.workMode === 'github_managed' && session.role === 'resolver'
        ? session.modelSource ?? 'unknown'
        : run.workMode === 'github_managed' && session.role !== 'planner' ? 'provider' : 'chosen';
      const key = `${session.model}::${session.role}::${source}`;
      const existing = modelMap.get(key) ?? {
        model: session.model, role: session.role, source, credits: null, sessions: 0, unmeasuredSessions: 0,
      };
      const modelSession = JSON.stringify([key, session.id]);
      if (!countedModels.has(modelSession)) { countedModels.add(modelSession); existing.sessions += 1; }
      if (usage?.aiCredits == null && !unmeasuredModels.has(modelSession)) {
        unmeasuredModels.add(modelSession);
        existing.unmeasuredSessions += 1;
      }
      if (usage?.aiCredits != null) existing.credits = (existing.credits ?? 0) + usage.aiCredits;
      modelMap.set(key, existing);
    }
  }

  const dailyCredits = buckets.map(({ date, credits, unmeasuredSessions: unm, partial }) => ({
    date,
    credits: credits === null ? null : Math.round(credits * 100) / 100,
    unmeasuredSessions: unm,
    partial,
  }));

  // Runs in flight on each of the last 7 days (sparkline).
  const dailyRunsInFlight = Array.from({ length: 7 }, (_, idx) => {
    const date = dayKey(now - (6 - idx) * DAY_MS);
    const endOfDay = Date.parse(`${date}T23:59:59.999Z`);
    const startOfDay = Date.parse(`${date}T00:00:00.000Z`);
    const count = materials.filter(({ run }) =>
      run.createdAt <= endOfDay && (!isTerminal(run.state) || run.updatedAt >= startOfDay)).length;
    return { date, count };
  });

  const models = [...modelMap.values()]
    .map((item) => ({ ...item, credits: item.credits === null ? null : Math.round(item.credits * 100) / 100 }))
    .toSorted((left, right) => (right.credits ?? -1) - (left.credits ?? -1) || right.sessions - left.sessions);

  return {
    runsInFlight: inFlight.length,
    activeSessions: inFlight.reduce((sum, run) => sum + run.liveSessions, 0),
    needsYouRuns: needsYou.length,
    needsYouHasDecision,
    oldestWaitAt,
    prsOpened,
    prsMerged,
    prsClosedUnmerged,
    credits: credits.result(),
    medianCreditsPerMergedPr: { value: median(mergedPrCredits), sampleSize: mergedPrCredits.length },
    dailyCredits,
    dailyRunsInFlight,
    models,
    friction: { usedAllReviewRounds, failedChecks, agentQuestions, planRevisionsRequested, strayChanges, retries },
  };
}
