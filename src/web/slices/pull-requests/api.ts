import type { PullRequestRowDto } from '../../../shared/slices/pull-requests/schemas.js';
import type { ConnectionItemDto, ConnectionsDto } from '../../../shared/slices/repositories/schemas.js';
import { readPortal } from '../../shell/http/client.js';
import type { LoadResult } from '../runs/page-loader.svelte.js';
import { loadScopedSnapshots, splitScopeConnections, type TruncatedSnapshot } from '../../shell/queue/scope-sync.js';

export interface ScopedPull { connection: ConnectionItemDto; item: PullRequestRowDto }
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
