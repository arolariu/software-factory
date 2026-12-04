import type { ApiDto } from '../../shared/api/schemas.js';
import { readPortal } from '../portal-read.js';
import type { Freshness } from '../shell/freshness.js';

export type Connection = ApiDto<'connections'>['items'][number];
export type WithheldRepo = { id: string; connectionId: string; name: string; provider: Connection['provider'] };

export function splitScopeConnections(connections: readonly Connection[], scope: string | null) {
  const inScope = scope === null ? connections : connections.filter((c) => c.repoId === scope);
  const checked = inScope.filter((c) => c.access === 'checked');
  const unchecked: WithheldRepo[] = inScope
    .filter((c) => c.access === 'unchecked')
    .map(({ id: connectionId, repoId: id, name, provider }) => ({ id, connectionId, name, provider }));
  return { inScope, checked, unchecked };
}

export function scopeContextLabel(scope: string | null, scopeName: string | null, checkedCount: number, totalInScope: number): string {
  if (scope !== null) return `${scopeName ?? scope} only`;
  return checkedCount < totalInScope ? `${checkedCount} of ${totalInScope} repositories` : 'All repositories';
}

export function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

export async function loadScopedSnapshots<Item>(
  targets: readonly Connection[],
  pathFor: (connection: Connection) => string,
  signal: AbortSignal,
): Promise<{
  entries: { connection: Connection; item: Item }[];
  unsynced: Connection[];
  freshness: Freshness | null;
}> {
  const settled = await Promise.allSettled(
    targets.map(async (connection) => {
      const snapshot = await readPortal<{
        freshness: 'not_synced' | 'unavailable' | 'current' | 'stale';
        items: Item[] | null;
        fetchedAt: string | null;
      }>(pathFor(connection), signal);
      return { connection, snapshot };
    }),
  );
  const entries: { connection: Connection; item: Item }[] = [];
  const unsynced: Connection[] = [];
  let latestFetched: string | null = null;
  let anyStale = false;
  for (const result of settled) {
    if (result.status !== 'fulfilled') continue;
    const { connection, snapshot } = result.value;
    if (snapshot.freshness === 'not_synced') {
      unsynced.push(connection);
      continue;
    }
    if (snapshot.freshness === 'stale') anyStale = true;
    if (snapshot.fetchedAt && (!latestFetched || snapshot.fetchedAt > latestFetched)) {
      latestFetched = snapshot.fetchedAt;
    }
    for (const item of snapshot.items ?? []) {
      entries.push({ connection, item });
    }
  }
  const freshness: Freshness | null = latestFetched
    ? (anyStale ? { kind: 'stale', since: latestFetched } : { kind: 'synced', at: latestFetched })
    : null;
  return { entries, unsynced, freshness };
}

export async function syncConnections(targets: readonly Connection[], signal: AbortSignal): Promise<string> {
  const { csrfToken } = await readPortal<ApiDto<'csrf'>>('/api/auth/csrf', signal);
  let ok = 0;
  for (const conn of targets) {
    try {
      await readPortal(`/api/connections/${encodeURIComponent(conn.id)}/sync`, signal, {
        method: 'POST',
        headers: { 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' },
        body: '{}',
      });
      ok += 1;
    } catch {
      // continue syncing remaining connections in scope
    }
  }
  return ok === targets.length
    ? `Sync requested for ${plural(ok, 'repository', 'repositories')}.`
    : `Sync requested for ${ok} of ${targets.length} repositories.`;
}
