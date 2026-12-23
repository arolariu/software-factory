import { context, type Context } from '@opentelemetry/api';
import { ANALYTICS_TIME_WINDOWS } from '../../../shared/slices/insights/constants.js';
import type { PullRequestsResponseDto } from '../../../shared/slices/pull-requests/schemas.js';
import {
  analyticsTimeWindowLabel,
  type AnalyticsTimeRange,
} from '../../../shared/slices/insights/analytics.js';
import type { ControlRoomRunDto, PendingItemDto, RunsOverviewDto, RunStageDto } from '../../../shared/slices/runs/schemas.js';
import { readPortal } from '../../shell/http/client.js';
import type { Read } from '../../shell/http/pending.js';
import { creditText } from '../../shell/ui/units.js';
import { PIPELINE_STAGES, TERMINAL_RUN_STATE_SET } from './constants.js';
import { teamRunsSettingsHref } from './labels.js';
import type { RunOwnership } from './types.js';

export type {
  RunOwnership,
};

type PullRequestRow = NonNullable<PullRequestsResponseDto['items']>[number];

/** Returns `true` when `ownership` indicates a live cross-device mirrored run. */
export function isMirroredRun(
  ownership: RunOwnership | undefined,
  state?: ControlRoomRunDto['state'],
): boolean {
  return ownership?.syncMode === 'mirrored' && (state === undefined || !isRunTerminal(state));
}

/** Formats the active remote device badge label for a mirrored run. */
export function mirroredDeviceLabel(ownership: RunOwnership | undefined): string {
  const name = ownership?.deviceName?.trim();
  return name ? `Active on ${name}` : 'Active on another device';
}

/** Ordered time-range options shared across Overview, Runs, and Insights. */
export const timeRanges: readonly { id: AnalyticsTimeRange; label: string }[] = ANALYTICS_TIME_WINDOWS;

/** Returns the human-readable label for `range`. */
export function timeRangeLabel(range: AnalyticsTimeRange): string {
  return (
    ANALYTICS_TIME_WINDOWS.find((window) => window.id === range)?.label ??
    analyticsTimeWindowLabel('7d')
  );
}

/** Fetches the cross-repository runs overview (`GET /api/runs?range=...`). */
export function readRunsOverview(
  range: AnalyticsTimeRange,
  signal: AbortSignal,
  repoId: string | null = null,
  traceContext?: Context,
): Promise<RunsOverviewDto> {
  const parentCtx = traceContext ?? context.active();
  const params = new URLSearchParams({ range });
  if (repoId) params.set('repoId', repoId);
  return readPortal<RunsOverviewDto>(`/api/runs?${params}`, signal, undefined, parentCtx);
}

export function readOverview(range: AnalyticsTimeRange, scope: string | null): Read<RunsOverviewDto> {
  return (signal) => readRunsOverview(range, signal, scope);
}

function normalizedPullUrl(value: string): string {
  try {
    const parsed = new URL(value);
    parsed.hash = '';
    parsed.hostname = parsed.hostname.toLowerCase();
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return value.replace(/\/+$/, '');
  }
}

/** Matches a repository pull-request row to its most recent supervised run on `connectionId`. */
export function resolvePullRequestRun(
  connectionId: string,
  pull: Pick<PullRequestRow, 'key' | 'url'>,
  runs: readonly ControlRoomRunDto[],
): ControlRoomRunDto | null {
  const scoped = runs.filter((run) => run.connectionId === connectionId && run.pull !== null);
  const pullUrl = normalizedPullUrl(pull.url);
  const matches = scoped.filter(
    (run) => normalizedPullUrl(run.pull!.url) === pullUrl || String(run.pull!.number) === pull.key,
  );
  return (
    matches.toSorted(
      (left, right) =>
        right.createdAt.localeCompare(left.createdAt) ||
        right.updatedAt.localeCompare(left.updatedAt) ||
        right.runId.localeCompare(left.runId),
    )[0] ?? null
  );
}

/** Ordered active pipeline stages (excluding `held` and `done`). */
export const pipelineStages: readonly { id: Exclude<RunStageDto, 'held' | 'done'>; label: string }[] =
  PIPELINE_STAGES;

/** Ordered stage filter pills including `held`. */
export const activeStages = [...pipelineStages, { id: 'held', label: 'Held' }] as const;

/** Counts non-terminal runs per active pipeline stage. */
export function stageOccupancy(runs: readonly ControlRoomRunDto[]): ReadonlyMap<RunStageDto, number> {
  const counts = new Map<RunStageDto, number>(activeStages.map(({ id }) => [id, 0]));
  for (const { state, stage } of runs) {
    if (stage !== 'done' && !isRunTerminal(state)) counts.set(stage, counts.get(stage)! + 1);
  }
  return counts;
}

const STAGE_NAMES: Record<RunStageDto, string> = {
  plan: 'Planning',
  approve: 'Plan approval',
  build: 'Building',
  review: 'Reviewing',
  resolve_conflicts: 'Resolving conflicts',
  merge: 'Ready for review',
  held: 'Needs attention',
  done: 'Finished',
};

const PULL_NAMES: Record<NonNullable<ControlRoomRunDto['pull']>['status'], string> = {
  draft: 'draft',
  ready: 'ready',
  merged: 'merged',
  closed: 'closed',
};

/** Formats a run `stage` identifier into its human-readable label. */
export function stageLabel(stage: string): string {
  return STAGE_NAMES[stage as keyof typeof STAGE_NAMES] ?? 'Unknown';
}

/** Formats a pull-request status identifier into its compact chip label. */
export function pullStatusChip(status: string): string {
  return PULL_NAMES[status as keyof typeof PULL_NAMES] ?? status;
}

/** Formats conflict-resolution stage metadata into a status phrase, or `null` when absent. */
export function conflictStageLabel(stage: ControlRoomRunDto['conflictStage']): string | null {
  if (!stage) return null;
  if (stage.outcome === 'skipped') return 'Conflicts skipped';
  if (stage.outcome === 'resolved') return 'Conflicts resolved';
  if (stage.outcome === 'failed') return 'Conflict resolution failed';
  return `Resolving conflicts · attempt ${stage.attempts} of ${stage.maxAttempts}`;
}

/** Maps a pending item `kind` to its `StatusChip` family (`decision` or `action`). */
export function pendingFamily(kind: string): 'decision' | 'action' {
  return kind === 'decision' ? 'decision' : 'action';
}

/** Formats measured AI credits compactly with `≥ ` prefix when unmeasured sessions exist. */
export function formatCreditsCompact(usage: {
  measured: number | null;
  unmeasuredSessions: number;
}): string {
  return creditText(usage.measured, usage.unmeasuredSessions);
}

/** Returns `true` when `state` is terminal (`completed`, `rejected`, `stopped`, `failed`). */
export const isRunTerminal = (state: ControlRoomRunDto['state']): boolean =>
  TERMINAL_RUN_STATE_SET.has(state);

/** Computes a completion-proximity score so runs closest to done sort first. */
export function runProgressRank(run: ControlRoomRunDto): number {
  if (run.state === 'ready_for_review' || run.state === 'waiting_for_merge') return 500;
  if (run.state === 'resolving_conflicts') return 450;
  if (run.pieces.length > 0) {
    const ready = run.pieces.filter((p) => p.state === 'ready' || p.state === 'merged').length;
    return 200 + Math.round((ready / run.pieces.length) * 200);
  }
  if (run.state === 'awaiting_approval') return 150;
  if (run.state === 'planning' || run.state === 'filing') return 50;
  return 100;
}

/** Recorded piece counts cannot distinguish skipped or neutral checks from pending work. */
export function checkBreakdown(run: ControlRoomRunDto): string {
  const pieces = run.pieces.map(({ ordinal, checkCounts, checks }) => {
    const count = checkCounts ? `${checkCounts.passed}/${checkCounts.total} passed` : 'No count reported';
    const status = checks === 'failed' ? ' · Failed' : checks === 'pending' ? ' · Pending'
      : checks === 'awaiting_approval' ? ' · Awaiting approval' : '';
    return `Piece ${ordinal}: ${count}${status}`;
  });
  return ['Recorded piece checks, not live PR checks.', ...pieces, 'Skipped and neutral checks do not block work.'].join('\n');
}

/** Actionable owner-queue entry pairing a run with its pending item and target destination. */
export interface PendingQueueEntry {
  run: ControlRoomRunDto;
  item: PendingItemDto;
  href: string;
  external: boolean;
}

export function oldestPendingAt(run: ControlRoomRunDto): string | null {
  let oldest: string | null = null;
  let earliest = Infinity;
  for (const { since } of run.pendingItems) {
    const time = Date.parse(since);
    if (time < earliest) { earliest = time; oldest = since; }
  }
  return oldest;
}

/** Flattens and orders pending owner items across `runs` (decisions first, then oldest wait). */
export function pendingQueue(runs: readonly ControlRoomRunDto[]): PendingQueueEntry[] {
  const entries: PendingQueueEntry[] = [];
  for (const run of runs) {
    for (const item of run.pendingItems) {
      entries.push({ run, item, ...runPendingHref(run, item) });
    }
  }
  return entries.toSorted((left, right) => {
    if (left.item.kind !== right.item.kind) return left.item.kind === 'decision' ? -1 : 1;
    return left.item.since.localeCompare(right.item.since);
  });
}

/** Resolves the navigation `href` and `external` flag for a pending item on `run`. */
export function runPendingHref(
  run: ControlRoomRunDto,
  item: PendingItemDto,
): { href: string; external: boolean } {
  if (item.externalUrl !== null) return { href: item.externalUrl, external: true };
  if (item.type === 'runs_disabled') return { href: teamRunsSettingsHref, external: false };
  if (item.type === 'reconnect') return { href: '/settings/repository', external: false };
  return {
    href: `/runs/${encodeURIComponent(run.runId)}#pending-${encodeURIComponent(item.id)}`,
    external: false,
  };
}

/** Filters `overview` to `scope` while reporting runs needing attention in other repositories. */
export function scopeOverview(overview: RunsOverviewDto, scope: string | null) {
  if (scope === null) {
    return {
      runs: overview.runs,
      inFlight: overview.runs.filter((run) => !isRunTerminal(run.state)),
      queue: pendingQueue(overview.runs),
      otherNeedsYouRuns: 0,
      otherNeedsYouHasDecision: false,
      summary: overview.summary,
    };
  }
  const runs = overview.runs.filter((run) => run.repoId === scope);
  const inFlight = runs.filter((run) => !isRunTerminal(run.state));
  const otherNeeds = overview.runs.filter(
    (run) => run.repoId !== scope && !isRunTerminal(run.state) && run.pendingItems.length > 0,
  );
  return {
    runs,
    inFlight,
    queue: pendingQueue(runs),
    otherNeedsYouRuns: otherNeeds.length,
    otherNeedsYouHasDecision: otherNeeds.some((run) =>
      run.pendingItems.some((item) => item.kind === 'decision'),
    ),
    summary: overview.summary,
  };
}
