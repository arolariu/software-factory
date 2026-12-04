import type { ApiDto } from '../../shared/api/schemas.js';
import { readPortal } from '../portal-read.js';

export type RunsOverview = ApiDto<'runsOverview'>;
export type TimeRange = '1h' | '3h' | '6h' | '24h' | '3d' | '7d' | '14d' | '30d' | '3m' | '6m' | '1y' | '3y' | '10y';
export type ControlRoomRun = RunsOverview['runs'][number];
export type PendingItem = ControlRoomRun['pendingItems'][number];
export type RunStage = ControlRoomRun['stage'];
export type RunDetail = ApiDto<'runDetail'>;

export const timeRanges: readonly { id: TimeRange; label: string }[] = [
  { id: '1h', label: 'Last 1 hour' },
  { id: '3h', label: 'Last 3 hours' },
  { id: '6h', label: 'Last 6 hours' },
  { id: '24h', label: 'Last 24 hours' },
  { id: '3d', label: 'Last 3 days' },
  { id: '7d', label: 'Last 7 days' },
  { id: '14d', label: 'Last 14 days' },
  { id: '30d', label: 'Last 30 days' },
  { id: '3m', label: 'Last 3 months' },
  { id: '6m', label: 'Last 6 months' },
  { id: '1y', label: 'Last 1 year' },
  { id: '3y', label: 'Last 3 years' },
  { id: '10y', label: 'Last 10 years' },
];

export function timeRangeLabel(range: TimeRange): string {
  return timeRanges.find((r) => r.id === range)?.label ?? 'Last 7 days';
}

export function readRunsOverview(range: TimeRange, signal: AbortSignal, repoId: string | null = null): Promise<RunsOverview> {
  const params = new URLSearchParams({ range });
  if (repoId) params.set('repoId', repoId);
  return readPortal<RunsOverview>(`/api/runs?${params}`, signal);
}

export const pipelineStages: readonly { id: Exclude<RunStage, 'held' | 'done'>; label: string }[] = [
  { id: 'plan', label: 'Plan' },
  { id: 'approve', label: 'Approve' },
  { id: 'build', label: 'Build' },
  { id: 'review', label: 'Review' },
  { id: 'merge', label: 'Merge' },
];

const stageNames: Record<RunStage, string> = {
  plan: 'Planning',
  approve: 'Plan approval',
  build: 'Building',
  review: 'Reviewing',
  merge: 'Ready for review',
  held: 'Needs attention',
  done: 'Finished',
};

const pullNames: Record<NonNullable<ControlRoomRun['pull']>['status'], string> = {
  draft: 'draft',
  ready: 'ready',
  merged: 'merged',
  closed: 'closed',
};

const numberFmt = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });

export function stageLabel(stage: string): string {
  return stageNames[stage as keyof typeof stageNames] ?? 'Unknown';
}

export function pullStatusChip(status: string): string {
  return pullNames[status as keyof typeof pullNames] ?? status;
}

export function pendingFamily(kind: string): 'decision' | 'action' {
  return kind === 'decision' ? 'decision' : 'action';
}

export function formatCreditsCompact(usage: { measured: number | null; unmeasuredSessions: number }): string {
  if (usage.measured === null) return '—';
  const value = numberFmt.format(usage.measured);
  return usage.unmeasuredSessions > 0 ? `≥ ${value}` : value;
}

const terminalStates = new Set<ControlRoomRun['state']>(['completed', 'rejected', 'stopped', 'failed']);
export const isRunTerminal = (state: ControlRoomRun['state']) => terminalStates.has(state);

// Progress score so runs closest to completion sort first within each group.
export function runProgressRank(run: ControlRoomRun): number {
  if (run.state === 'ready_for_review' || run.state === 'waiting_for_merge') return 500;
  if (run.pieces.length > 0) {
    const ready = run.pieces.filter((p) => p.state === 'ready' || p.state === 'merged').length;
    return 200 + Math.round((ready / run.pieces.length) * 200);
  }
  if (run.state === 'awaiting_approval') return 150;
  if (run.state === 'planning' || run.state === 'filing') return 50;
  return 100;
}

export interface PendingQueueEntry {
  run: ControlRoomRun;
  item: PendingItem;
  href: string;
  external: boolean;
}

export function pendingQueue(runs: readonly ControlRoomRun[]): PendingQueueEntry[] {
  const entries: PendingQueueEntry[] = [];
  for (const run of runs) {
    for (const item of run.pendingItems) {
      const external = item.externalUrl !== null;
      const href = item.externalUrl ?? (item.type === 'runs_disabled' ? '/settings/factory'
        : item.type === 'reconnect' ? '/settings/repository'
        : `/runs/${encodeURIComponent(run.runId)}#pending-${encodeURIComponent(item.id)}`);
      entries.push({ run, item, href, external });
    }
  }
  return entries.toSorted((left, right) => {
    if (left.item.kind !== right.item.kind) return left.item.kind === 'decision' ? -1 : 1;
    return left.item.since.localeCompare(right.item.since);
  });
}

export function runPendingHref(run: ControlRoomRun, item: PendingItem): { href: string; external: boolean } {
  if (item.externalUrl !== null) return { href: item.externalUrl, external: true };
  if (item.type === 'runs_disabled') return { href: '/settings/factory', external: false };
  if (item.type === 'reconnect') return { href: '/settings/repository', external: false };
  return { href: `/runs/${encodeURIComponent(run.runId)}#pending-${encodeURIComponent(item.id)}`, external: false };
}

// Compute a scoped view of the overview while counting how many runs need the owner outside the selected repository.
export function scopeOverview(overview: RunsOverview, scope: string | null, serverScoped = false) {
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
  const otherNeeds = overview.runs.filter((run) => run.repoId !== scope && !isRunTerminal(run.state) && run.pendingItems.length > 0);
  const queue = pendingQueue(runs);
  if (serverScoped) {
    return {
      runs,
      inFlight,
      queue,
      otherNeedsYouRuns: otherNeeds.length,
      otherNeedsYouHasDecision: otherNeeds.some((run) => run.pendingItems.some((item) => item.kind === 'decision')),
      summary: overview.summary,
    };
  }
  const needsRuns = inFlight.filter((run) => run.pendingItems.length > 0);
  const allPending = needsRuns.flatMap((run) => run.pendingItems);
  let measured: number | null = null;
  let unmeasuredSessions = 0;
  let premiumRequests: number | null = null;
  for (const run of runs) {
    if (run.usage.measured !== null) measured = (measured ?? 0) + run.usage.measured;
    unmeasuredSessions += run.usage.unmeasuredSessions;
    if (run.usage.premiumRequests !== null) premiumRequests = (premiumRequests ?? 0) + run.usage.premiumRequests;
  }
  const mergedCredits = runs
    .filter((run) => run.state === 'completed' && run.usage.measured !== null && run.usage.unmeasuredSessions === 0)
    .map((run) => run.usage.measured as number)
    .toSorted((a, b) => a - b);
  const mid = Math.floor(mergedCredits.length / 2);
  const medianVal = mergedCredits.length === 0 ? null
    : mergedCredits.length % 2 === 1 ? mergedCredits[mid]!
    : Math.round(((mergedCredits[mid - 1]! + mergedCredits[mid]!) / 2) * 100) / 100;
  return {
    runs,
    inFlight,
    queue,
    otherNeedsYouRuns: otherNeeds.length,
    otherNeedsYouHasDecision: otherNeeds.some((run) => run.pendingItems.some((item) => item.kind === 'decision')),
    summary: {
      ...overview.summary,
      runsInFlight: inFlight.length,
      activeSessions: inFlight.reduce((total, run) => total + run.liveSessions, 0),
      needsYouRuns: needsRuns.length,
      needsYouHasDecision: allPending.some((item) => item.kind === 'decision'),
      oldestWaitAt: allPending.length === 0 ? null : allPending.map((item) => item.since).toSorted()[0]!,
      prsOpened: runs.filter((run) => run.pull !== null).length,
      prsMerged: runs.filter((run) => run.state === 'completed').length,
      prsClosedUnmerged: runs.filter((run) => run.pull?.status === 'closed').length,
      credits: {
        measured: measured === null ? null : Math.round(measured * 100) / 100,
        unmeasuredSessions,
        premiumRequests: premiumRequests === null ? null : Math.round(premiumRequests * 100) / 100,
      },
      medianCreditsPerMergedPr: { value: medianVal, sampleSize: mergedCredits.length },
    },
  };
}
