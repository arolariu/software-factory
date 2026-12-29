import type { PullRequestRowDto } from '../../../shared/slices/pull-requests/schemas.js';
import type { ConnectionItemDto, ConnectionsDto } from '../../../shared/slices/repositories/schemas.js';
import { readPortal, sendStore } from '../../shell/http/client.js';
import type { PullBranchesDto, PullCommandDto, PullRecheckDto, PullReviewDto } from '../../../shared/slices/pull-requests/schemas.js';
import type { LoadResult } from '../runs/page-loader.svelte.js';
import { loadScopedSnapshots, splitScopeConnections, type SnapshotTimes, type TruncatedSnapshot } from '../../shell/queue/scope-sync.js';

export interface ScopedPull { connection: ConnectionItemDto; item: PullRequestRowDto }

async function digestKey(value: string) {
  const bytes = new TextEncoder().encode(value);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

export function pullClient(id: string, signal: AbortSignal, pullKey?: string) {
  const url = `/api/connections/${encodeURIComponent(id)}/pull-requests`;
  const prefix = (generation: number) => `factory.pull:${id}:${generation}:${pullKey ?? 'create'}:`;
  const slots = (generation: number) => Object.keys(sessionStorage).filter(key => key.startsWith(prefix(generation)));
  return {
    branches: () => readPortal<PullBranchesDto>(`${url}/branches`, signal),
    review: (key: string) => readPortal<PullReviewDto>(`${url}/${encodeURIComponent(key)}`, signal),
    async pending(generation: number, source = '') {
      const slot = source ? prefix(generation) + await digestKey(source) : slots(generation)[0];
      const requestId = slot && sessionStorage.getItem(slot);
      return requestId ? { generation, requestId } : undefined;
    },
    clear({ generation, requestId }: PullRecheckDto) {
      for (const slot of slots(generation)) {
        if (sessionStorage.getItem(slot) === requestId) sessionStorage.removeItem(slot);
      }
    },
    async hosted(input: PullCommandDto | PullRecheckDto) {
      const writing = 'action' in input;
      if (writing) {
        const slot = prefix(input.generation) + ('source' in input ? await digestKey(input.source) : '');
        signal.throwIfAborted();
        sessionStorage.setItem(slot, input.requestId);
      }
      return sendStore<{ key: string }>(writing ? url : `${url}/recheck`, 'POST', input, signal);
    },
    async local(command: PullCommandDto) {
      const key = `factory.pull:${await digestKey(JSON.stringify([id, { ...command, requestId: undefined }]))}`;
      signal.throwIfAborted();
      const requestId = sessionStorage.getItem(key) ?? command.requestId;
      sessionStorage.setItem(key, requestId);
      const result = await sendStore<{ key: string }>(url, 'POST', { ...command, requestId }, signal);
      if (result && sessionStorage.getItem(key) === requestId) sessionStorage.removeItem(key);
      return result;
    },
  };
}
export interface PullsData {
  fetched?: SnapshotTimes;
  connections: ConnectionItemDto[];
  rows: ScopedPull[];
  unsynced: ConnectionItemDto[];
  syncing: ConnectionItemDto[];
  failed: ConnectionItemDto[];
  truncated: TruncatedSnapshot[];
}

export async function fetchScopedPullsSnapshot(
  scope: string | null, view: 'active' | 'closed', signal: AbortSignal,
  depth?: ReadonlyMap<string, number>,
): Promise<LoadResult<PullsData>> {
  const { items: connections } = await readPortal<ConnectionsDto>('/api/connections', signal);
  const targets = splitScopeConnections(connections, scope).checked;
  const { entries, unsynced, syncing, failed, truncated, freshness, fetched } = await loadScopedSnapshots<PullRequestRowDto>(
    targets,
    (conn) => `/api/connections/${encodeURIComponent(conn.id)}/pull-requests?state=${view}`,
    signal,
    depth,
  );
  return { data: { connections, rows: entries, unsynced, syncing, failed, truncated, fetched }, freshness: targets.length ? freshness : null };
}
