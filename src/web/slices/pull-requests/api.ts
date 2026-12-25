import type { PullRequestRowDto } from '../../../shared/slices/pull-requests/schemas.js';
import type { ConnectionItemDto, ConnectionsDto } from '../../../shared/slices/repositories/schemas.js';
import { readPortal, sendStore } from '../../shell/http/client.js';
import type { PullBranchesDto, PullCommandDto, PullReviewDto } from '../../../shared/slices/pull-requests/schemas.js';
import type { LoadResult } from '../runs/page-loader.svelte.js';
import { loadScopedSnapshots, splitScopeConnections, type TruncatedSnapshot } from '../../shell/queue/scope-sync.js';

export interface ScopedPull { connection: ConnectionItemDto; item: PullRequestRowDto }
export function pullClient(id: string, signal: AbortSignal) {
  const url = `/api/connections/${encodeURIComponent(id)}/pull-requests`;
  return {
    branches: () => readPortal<PullBranchesDto>(`${url}/branches`, signal),
    review: (key: string) => readPortal<PullReviewDto>(`${url}/${encodeURIComponent(key)}`, signal),
    write: (command: PullCommandDto) => sendStore<{ key: string }>(url, 'POST', command, signal),
  };
}
export interface PullsData {
  connections: ConnectionItemDto[];
  rows: ScopedPull[];
  unsynced: ConnectionItemDto[];
  syncing: ConnectionItemDto[];
  failed: ConnectionItemDto[];
  truncated: TruncatedSnapshot[];
}

export async function fetchScopedPullsSnapshot(
  scope: string | null, view: 'active' | 'closed', signal: AbortSignal,
): Promise<LoadResult<PullsData>> {
  const { items: connections } = await readPortal<ConnectionsDto>('/api/connections', signal);
  const targets = splitScopeConnections(connections, scope).checked;
  const { entries, unsynced, syncing, failed, truncated, freshness } = await loadScopedSnapshots<PullRequestRowDto>(
    targets,
    (conn) => `/api/connections/${encodeURIComponent(conn.id)}/pull-requests?state=${view}`,
    signal,
  );
  return { data: { connections, rows: entries, unsynced, syncing, failed, truncated }, freshness: targets.length ? freshness : null };
}
