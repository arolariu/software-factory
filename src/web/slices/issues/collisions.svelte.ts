import type { RunsOverviewDto } from '../../../shared/slices/runs/schemas.js';
import type { ConnectionItemDto } from '../../../shared/slices/repositories/schemas.js';
import { accessProblem } from '../../shell/http/client.js';
import { readRunsOverview } from '../runs/control-room-client.js';
import type { createPageLoader } from '../runs/page-loader.svelte.js';
import { OVERVIEW_RUNS_WINDOW } from './constants.js';
import { computeDuplicateRunCollisions } from './model.js';
import type { IssuesData } from './types.js';

export function watchIssueCollisions(loader: ReturnType<typeof createPageLoader<IssuesData>>,
  episode: () => string, checked: () => ConnectionItemDto[]) {
  let runSnapshot = $state.raw<{ access: NonNullable<typeof loader.currentAccess>; data: RunsOverviewDto }>();
  const overview = $derived(runSnapshot && runSnapshot.access === loader.currentAccess ? runSnapshot.data : null);
  $effect(() => {
    const access = loader.data?.episode === episode() ? loader.currentAccess : undefined;
    if (!access || !loader.data?.rows.some(({ item }) => item.run)) { runSnapshot = undefined; return; }
    const controller = new AbortController();
    void readRunsOverview(OVERVIEW_RUNS_WINDOW, controller.signal).then(
      (next) => { if (!controller.signal.aborted) runSnapshot = Array.isArray(next?.runs) ? { access, data: next } : undefined; },
      (error) => {
        if (controller.signal.aborted || access !== loader.currentAccess) return;
        runSnapshot = undefined;
        if (accessProblem(error) === 'AUTH_REQUIRED') loader.markSignedOut();
      },
    );
    return () => controller.abort();
  });
  const current = $derived(computeDuplicateRunCollisions(overview?.runs ?? [], checked().filter((c) =>
    overview?.repositories?.some((repo) => repo.connectionId === c.id && repo.id === c.repoId))));
  return { get current() { return current; } };
}
