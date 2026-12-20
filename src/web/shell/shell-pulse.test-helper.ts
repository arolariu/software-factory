import type { RunPulseDto, RunsOverviewDto } from '../../shared/slices/runs/schemas.js';

type ReportRun = RunsOverviewDto['runs'][number];
type FixtureRun = Pick<ReportRun, 'runId' | 'repoId' | 'state'> &
  Partial<Pick<ReportRun, 'repoName' | 'title' | 'workItemKey' | 'connectionId' | 'stage'>> & {
    pendingItems: readonly Pick<ReportRun['pendingItems'][number], 'id' | 'kind' | 'label' | 'since'>[];
  };

/** Build matching shell data for tests that also exercise a page's full report. */
export function pulseFixture(data: {
  runs: readonly FixtureRun[];
  summary?: Partial<RunPulseDto['summary']>;
  repositories?: RunsOverviewDto['repositories'];
  unchecked?: RunsOverviewDto['unchecked'];
}): RunPulseDto {
  const runs = data.runs.filter((row) => row.stage !== 'done').map((row) => {
    const decisions = row.pendingItems.filter((item) => item.kind === 'decision');
    const first = decisions[0] ?? row.pendingItems[0];
    return {
      runId: row.runId, repoId: row.repoId, repoName: row.repoName ?? row.repoId,
      connectionId: row.connectionId ?? row.repoId, stage: row.stage ?? 'build',
      state: row.state, workItemKey: row.workItemKey ?? row.runId, title: row.title ?? '',
      decisionCount: decisions.length, pendingIds: row.pendingItems.map(({ id }) => id),
      pending: first ? { id: first.id, kind: first.kind, since: first.since, label: first.label } : null,
    };
  });
  const repositories = data.repositories?.map(({ id, connectionId }) => ({ id, connectionId })) ??
    runs.map(({ repoId: id, connectionId }) => ({ id, connectionId }));
  const uncheckedIds = data.unchecked?.map(({ id }) => id) ?? [];
  const credits = data.summary?.credits;
  return {
    runs, repositories, uncheckedIds, uncheckedCount: uncheckedIds.length,
    summary: {
      runsInFlight: data.summary?.runsInFlight ?? runs.length,
      needsYouRuns: data.summary?.needsYouRuns ?? runs.filter((row) => row.pending).length,
      needsYouHasDecision: data.summary?.needsYouHasDecision ?? runs.some((row) => row.decisionCount > 0),
      credits: { measured: credits?.measured ?? null, unmeasuredSessions: credits?.unmeasuredSessions ?? 0 },
    },
  };
}
