import type { Read } from '../../shell/http/pending.js';
import { readRun } from './api.js';
import { readRunsOverview, type RunDetail, type RunsOverview } from './control-room-client.js';
import type { LoadResult } from './page-loader.svelte.js';

export const readRunsPage: Read<LoadResult<RunsOverview>> = async (signal) => ({
  data: await readRunsOverview('30d', signal),
});

export function readDetailPage(runId: string): Read<LoadResult<RunDetail>> {
  return async (signal) => {
    const data = await readRun(runId, signal);
    return { data, freshness: data.observedAt ? { kind: 'synced', at: data.observedAt } : null };
  };
}
