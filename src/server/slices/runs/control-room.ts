import {
  analyticsTimeWindowSpecs, type AnalyticsTimeRange,
} from '../../../shared/slices/insights/analytics.js';
import type {
  RunsOverviewDto,
  RunsOverviewQueryDto,
} from '../../../shared/slices/runs/schemas.js';
import { storedReview } from './piece-decision-reads.js';
import { pieceNotes } from './runtimes/github-managed/pieces.js';
import { verifiedSessionUrl } from './session-url.js';
import { isPieceDecision, isTerminal, runActions, scopeReason } from './states.js';
import {
  runLimits, type ActivityRecord, type AgentTaskState, type PieceRecord, type RevisionRecord, type RoundRecord,
  type ConflictStageRecord, type ReviewControl, type RunRecord, type SessionRecord, type RunCostCheckpoint,
} from './types.js';
import { durableUsage } from './usage.js';

export type ControlRoomRun = RunsOverviewDto['runs'][number];
export type PendingItem = ControlRoomRun['pendingItems'][number];
export type RunStage = ControlRoomRun['stage'];
export type ControlRoomSummary = RunsOverviewDto['summary'];

export interface RunHandoffs {
  rounds: readonly RoundRecord[];
  controls?: ReadonlyMap<string, ReviewControl | null>;
  phaseHold?: ControlRoomRun['phaseHold'];
}

export interface RunMaterial extends RunHandoffs {
  run: RunRecord;
  repoName: string;
  revisions: readonly RevisionRecord[];
  pieces: readonly PieceRecord[];
  sessions: readonly SessionRecord[];
  costs: readonly RunCostCheckpoint[];
  activity: readonly ActivityRecord[];
  unavailableRetries?: ReadonlySet<string>;
  conflictStage?: ConflictStageRecord;
}

const iso = (at: number) => new Date(at).toISOString();
const dayKey = (at: number) => iso(at).slice(0, 10);
const hourMs = 3_600_000;
const dayMs = 86_400_000;
const liveStates = new Set<AgentTaskState>(['queued', 'in_progress']);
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
      starts.push(Date.UTC(y, m, day, slotHour) - back * hourMs);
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
  const range: TimeRange = candidate && candidate in analyticsTimeWindowSpecs ? candidate : (query.days === '30' ? '30d' : '7d');
  return { range, spec: analyticsTimeWindowSpecs[range] };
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

/** The durable open count includes checks. A missing disclosure is not evidence of zero findings. */
export function reviewProgress(run: RunRecord, piece: PieceRecord, { rounds, controls, phaseHold }: RunHandoffs) {
  const latest = rounds.findLast((round) => round.pieceId === piece.pieceId);
  const reviewAttempt = latest?.attempt ?? 0;
  const control = controls?.get(piece.pieceId);
  const decision = control?.decision;
  const acceptedRisk = decision?.disposition === 'accepted';
  const pending = decision?.disposition === 'pending' && run.syncMode === 'owned' && decision.ownershipEpoch === run.ownershipEpoch &&
    isPieceDecision(run) && run.resumeState === 'working' && run.pull?.headSha === decision.branchHeadSha &&
    piece.state === 'in_review' && piece.blocker === null && latest?.state === 'posted' &&
    latest.attempt === decision.reviewAttempt && latest.headSha === decision.reviewedSha;
  const failedChecks = decision?.failingChecks.length ?? (piece.checks === 'passed' || piece.checks === 'none' ? 0 : null);
  const verdict = decision && storedReview(piece, latest, decision);
  // Once a fix clears its disclosure, the old aggregate no longer describes the new code.
  const knownFindings = control?.automaticClosed && piece.openFindings ? null : piece.openFindings;
  const openFindings = !decision ? knownFindings :
    verdict ? verdict.findings.length + (decision.nativeReview?.findingCount ?? 0) : null;
  return {
    round: reviewAttempt, reviewAttempt, automaticFixesUsed: piece.roundsUsed, ownerCycles: control?.ownerCycles ?? 0,
    decisionId: pending || acceptedRisk ? decision.id : null, acceptedRisk,
    ...(phaseHold?.pieceId === piece.pieceId && { holdId: phaseHold.holdId }),
    openFindings, failedChecks,
  };
}

/** Keep the hold reason, but not a prompt to act on a decision unavailable here. */
export function runAttention(run: RunRecord, pending: readonly PendingItem[]): ControlRoomRun['attention'] {
  if (run.attentionCode === null || !['needs_attention', 'needs_auth', 'needs_recovery'].includes(run.state)) return null;
  return { code: run.attentionCode, note: isPieceDecision(run) && !pending.length ? null : run.attentionNote };
}

function decisionLabel(findings: number | null, failed: number | null): string {
  if (findings === null || failed === null) return 'Review evidence unavailable';
  return [
    findings && `${findings} finding${findings === 1 ? '' : 's'}`,
    failed && `${failed} failed check${failed === 1 ? '' : 's'}`,
  ].filter(Boolean).join(' and ');
}

/** Computes ordered owner-facing decision and action items currently blocking or awaiting `run`. */
export function runPendingItems(
  run: RunRecord,
  revisions: readonly RevisionRecord[],
  pieces: readonly PieceRecord[],
  sessions: readonly SessionRecord[],
  unavailableRetries?: ReadonlySet<string>,
  handoffs?: RunHandoffs,
): PendingItem[] {
  if (isTerminal(run.state) || run.state === 'stopping') return [];
  if (scopeReason(run)) {
    const hold = handoffs?.phaseHold;
    if (!hold || run.syncMode === 'mirrored') return [];
    return [{
      id: `phase-${hold.holdId}`, holdId: hold.holdId, kind: 'action', type: 'phase_hold',
      label: 'Phase scope needs attention', detail: run.attentionNote ?? 'Check the phase changes, then recheck.',
      pieceId: hold.pieceId, pieceOrdinal: pieces.find((piece) => piece.pieceId === hold.pieceId)?.ordinal ?? null,
      since: iso(run.updatedAt), actionLabel: 'Recheck scope', externalUrl: null,
    }];
  }
  if (isPieceDecision(run)) {
    if (!handoffs) return [];
    return pieces.flatMap((piece): PendingItem[] => {
      const { decisionId, acceptedRisk, openFindings, failedChecks, reviewAttempt } = reviewProgress(run, piece, handoffs);
      if (!decisionId || acceptedRisk) return [];
      return [{
        id: `decision-${decisionId}`, decisionId, kind: 'decision', type: 'piece_decision',
        label: decisionLabel(openFindings, failedChecks), detail: `Piece ${piece.ordinal} · Review ${reviewAttempt}`,
        pieceId: piece.pieceId, pieceOrdinal: piece.ordinal, since: iso(piece.updatedAt),
        actionLabel: 'Review evidence', externalUrl: null,
      }];
    });
  }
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
    } else if (piece.blocker === 'implementer_failed' && !unavailableRetries?.has(piece.pieceId)) {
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
    } else if (piece.blocker === 'reviewer_failed' && !unavailableRetries?.has(piece.pieceId)) {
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
      label: 'Incompatible plan schema',
      detail: run.attentionNote ?? 'Stop this run and start a new run to replan.',
      pieceId: null,
      pieceOrdinal: null,
      since: iso(run.updatedAt),
      actionLabel: 'Stop run',
      externalUrl: null,
    });
  } else if (run.state === 'needs_attention' && code === 'VISUAL_EVIDENCE_INVALID') {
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
  const { run, repoName, revisions, pieces, sessions, conflictStage } = material;
  const pendingItems = runPendingItems(run, revisions, pieces, sessions, material.unavailableRetries, material);
  const pieceViews = pieces.map((piece) => {
    const { checksPassed: passed, checksTotal: total } = piece;
    return {
      id: piece.pieceId,
      ordinal: piece.ordinal,
      title: piece.title,
      state: piece.state,
      blocker: piece.blocker,
      checks: piece.checks,
      checkCounts: passed === null || total === null ? null : { passed, total },
      ...reviewProgress(run, piece, material),
    };
  });
  const hasFailedChecks = pieceViews.some((piece) => piece.checks === 'failed');
  const usedAllReviewRounds = pieces.some((piece) => piece.roundsUsed >= runLimits.maxReviewRounds);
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
    attention: runAttention(run, pendingItems),
    ...(material.phaseHold && { phaseHold: material.phaseHold }),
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

/** Aggregates control-room KPIs, daily credit/in-flight sparklines, model breakdown, and friction counts. */
export function summarizeControlRoom(
  materials: readonly RunMaterial[],
  built: readonly ControlRoomRun[],
  rangeOrDays: TimeRange | number,
  now: number,
): ControlRoomSummary {
  const range: TimeRange = typeof rangeOrDays === 'number' ? (rangeOrDays === 30 ? '30d' : '7d') : rangeOrDays;
  const spec = analyticsTimeWindowSpecs[range];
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
  let measuredCredits: number | null = null;
  let unmeasuredSessions = 0;
  let premiumRequests: number | null = null;
  const mergedPrCredits: number[] = [];
  const modelMap = new Map<string, {
    model: string; role: SessionRecord['role']; source: 'chosen' | 'provider' | 'configured' | 'unknown';
    credits: number | null; sessions: number; unmeasuredSessions: number;
  }>();
  const countedModels = new Set<string>();
  const unmeasuredModels = new Set<string>();
  const unmeasuredRunSessions = new Set<string>();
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
    for (const { session, usage, aggregateUsage, aggregateSince } of durableUsage(sessions, costs)) {
      const at = session.observedAt ?? session.updatedAt;
      if (at < cutoff || at > now) continue;
      const periodUsage = aggregateSince < cutoff ? usage : aggregateUsage;
      const credits = periodUsage?.aiCredits ?? null;
      const premium = periodUsage?.premiumRequests ?? null;
      if (usage?.aiCredits == null && !unmeasuredRunSessions.has(session.id)) {
        unmeasuredRunSessions.add(session.id);
        unmeasuredSessions += 1;
      }
      if (credits !== null) measuredCredits = (measuredCredits ?? 0) + credits;
      if (premium !== null) premiumRequests = (premiumRequests ?? 0) + premium;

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
    const date = dayKey(now - (6 - idx) * dayMs);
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
    credits: {
      measured: measuredCredits === null ? null : Math.round(measuredCredits * 100) / 100,
      unmeasuredSessions,
      premiumRequests: premiumRequests === null ? null : Math.round(premiumRequests * 100) / 100,
    },
    medianCreditsPerMergedPr: { value: median(mergedPrCredits), sampleSize: mergedPrCredits.length },
    dailyCredits,
    dailyRunsInFlight,
    models,
    friction: { usedAllReviewRounds, failedChecks, agentQuestions, planRevisionsRequested, strayChanges, retries },
  };
}
