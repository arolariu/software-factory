import { untrack } from 'svelte';
import { createInspectionTracker } from '../../shell/queue/inspection-tracker.svelte.js';
import type { RunsOverviewDto } from '../../../shared/slices/runs/schemas.js';

/** Pause visual updates during inspection, never access loss or a repository change. */
export function createBufferedData(readLive: () => RunsOverviewDto | null, shouldHold: () => boolean = () => false) {
  let current = $state.raw<RunsOverviewDto | null>(null);
  const inspection = createInspectionTracker();
  const live = $derived(readLive());
  const permissions = (data: RunsOverviewDto) => data.repositories.map((repo) => repo.connectionId).sort().join(',');
  $effect.pre(() => {
    const previous = untrack(() => current);
    if (!live || !previous || !(inspection.active || shouldHold()) || permissions(live) !== permissions(previous)) {
      current = live;
    }
  });

  return {
    get current() { return current; },
    get hasBufferedUpdate() { return current !== live; },
    flush() { current = live; },
    track: inspection.track,
  };
}
