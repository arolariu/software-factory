import { context, type Context } from '@opentelemetry/api';
import type { ApiDto } from '../../shared/api/schemas.js';
import { accessProblem, problemCode, readPortal } from '../shell/http/client.js';
import type { Freshness } from '../shell/layout/freshness.js';
import { logUiEvent } from '../shell/telemetry/logger.js';

export type Connection = ApiDto<'connections'>['items'][number];
export type WithheldRepo = { id: string; connectionId: string; name: string; provider: Connection['provider'] };

const maxSnapshotPages = 10;
const syncPollIntervalMs = 250;
const syncMaxWaitMs = 20_000;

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

type WireSnapshotPage<Item> = {
  freshness: 'not_synced' | 'unavailable' | 'syncing' | 'current' | 'stale';
  items: Item[] | null;
  fetchedAt: string | null;
  nextCursor?: string | null;
};

type SnapshotPage<Item> =
  | { freshness: 'not_synced'; items: Item[] | null; fetchedAt: string | null; nextCursor?: string | null }
  | { freshness: 'unavailable'; items: Item[] | null; fetchedAt: string | null; nextCursor?: string | null }
  | { freshness: 'syncing'; items: Item[] | null; fetchedAt: string | null; nextCursor?: string | null }
  | { freshness: 'current' | 'stale'; items: Item[]; fetchedAt: string | null; nextCursor?: string | null };

export interface TruncatedSnapshot { connection: Connection; nextCursor: string }
export interface SnapshotFailure { connection: Connection; reasonCode: string }
export interface SyncConnectionsResult {
  message: string;
  outcomes: {
    connectionId: string;
    started: boolean;
    state: ApiDto<'operation'>['state'] | 'pending' | 'not_started';
    problemCode: string | null;
  }[];
  successful: boolean;
}

async function readPagesFrom<Item>(
  basePath: string,
  signal: AbortSignal,
  startCursor: string | null = null,
  traceContext?: Context,
): Promise<SnapshotPage<Item>> {
  const parentCtx = traceContext ?? context.active();
  const firstUrl = startCursor ? `${basePath}&cursor=${encodeURIComponent(startCursor)}` : basePath;
  const first = await readPortal<WireSnapshotPage<Item>>(firstUrl, signal, undefined, parentCtx);
  if (first.freshness === 'not_synced' || first.freshness === 'unavailable' || first.freshness === 'syncing') {
    return { ...first, freshness: first.freshness };
  }
  const items = [...(first.items ?? [])];
  let cursor = first.nextCursor ?? null;
  for (let page = 1; cursor && page < maxSnapshotPages && !signal.aborted; page += 1) {
    const next = await readPortal<WireSnapshotPage<Item>>(
      `${basePath}&cursor=${encodeURIComponent(cursor)}`,
      signal,
      undefined,
      parentCtx,
    );
    items.push(...(next.items ?? []));
    cursor = next.nextCursor ?? null;
  }
  return { ...first, freshness: first.freshness, items, nextCursor: cursor };
}

export async function loadScopedSnapshots<Item>(
  targets: readonly Connection[],
  pathFor: (connection: Connection) => string,
  signal: AbortSignal,
): Promise<{
  entries: { connection: Connection; item: Item }[];
  unsynced: Connection[];
  syncing: Connection[];
  failed: Connection[];
  failures: SnapshotFailure[];
  truncated: TruncatedSnapshot[];
  freshness: Freshness | null;
}> {
  const parentCtx = context.active();
  const settled = await Promise.allSettled(
    targets.map(async (connection) => ({
      connection,
      snapshot: await readPagesFrom<Item>(pathFor(connection), signal, null, parentCtx),
    })),
  );
  const entries: { connection: Connection; item: Item }[] = [];
  const unsynced: Connection[] = [];
  const syncing: Connection[] = [];
  const failed: Connection[] = [];
  const failures: SnapshotFailure[] = [];
  const truncated: TruncatedSnapshot[] = [];
  let latestFetched: string | null = null;
  let anyStale = false;
  for (let i = 0; i < settled.length; i += 1) {
    const result = settled[i]!;
    if (result.status !== 'fulfilled') {
      if (accessProblem(result.reason) === 'AUTH_REQUIRED') throw result.reason;
      const connection = targets[i]!;
      failed.push(connection);
      failures.push({ connection, reasonCode: problemCode(result.reason) || 'SNAPSHOT_READ_FAILED' });
      continue;
    }
    const { connection, snapshot } = result.value;
    if (snapshot.freshness === 'not_synced') {
      unsynced.push(connection);
      continue;
    }
    if (snapshot.freshness === 'syncing') {
      syncing.push(connection);
      continue;
    }
    if (snapshot.freshness === 'unavailable') {
      failed.push(connection);
      failures.push({ connection, reasonCode: 'SNAPSHOT_UNAVAILABLE' });
      continue;
    }
    if (snapshot.freshness === 'stale') anyStale = true;
    if (snapshot.fetchedAt && (!latestFetched || snapshot.fetchedAt > latestFetched)) {
      latestFetched = snapshot.fetchedAt;
    }
    for (const item of snapshot.items) {
      entries.push({ connection, item });
    }
    if (snapshot.nextCursor) truncated.push({ connection, nextCursor: snapshot.nextCursor });
  }
  const freshness: Freshness | null = latestFetched
    ? syncing.length > 0 ? { kind: 'syncing' }
      : (anyStale || failed.length > 0 ? { kind: 'stale', since: latestFetched } : { kind: 'synced', at: latestFetched })
    : failed.length > 0 ? { kind: 'unavailable' }
      : syncing.length > 0 ? { kind: 'syncing' } : null;
  return { entries, unsynced, syncing, failed, failures, truncated, freshness };
}

export async function loadMoreSnapshotPages<Item>(
  remaining: readonly TruncatedSnapshot[],
  pathFor: (connection: Connection) => string,
  signal: AbortSignal,
): Promise<{
  entries: { connection: Connection; item: Item }[];
  truncated: TruncatedSnapshot[];
  reloadedIds: Set<string>;
}> {
  const parentCtx = context.active();
  const entries: { connection: Connection; item: Item }[] = [];
  const truncated: TruncatedSnapshot[] = [];
  const reloadedIds = new Set<string>();
  for (const { connection, nextCursor } of remaining) {
    let snapshot: SnapshotPage<Item>;
    try {
      snapshot = await readPagesFrom<Item>(pathFor(connection), signal, nextCursor, parentCtx);
    } catch (error) {
      if (problemCode(error) !== 'SNAPSHOT_CHANGED') throw error;
      reloadedIds.add(connection.id);
      snapshot = await readPagesFrom<Item>(pathFor(connection), signal, null, parentCtx);
    }
    for (const item of snapshot.items ?? []) entries.push({ connection, item });
    if (snapshot.nextCursor) truncated.push({ connection, nextCursor: snapshot.nextCursor });
  }
  return { entries, truncated, reloadedIds };
}

async function waitForSyncOperation(
  operationId: string,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<{
  state: SyncConnectionsResult['outcomes'][number]['state'];
  problemCode: string | null;
}> {
  const parentCtx = traceContext ?? context.active();
  const deadline = Date.now() + syncMaxWaitMs;
  while (!signal.aborted && Date.now() < deadline) {
    try {
      const op = await readPortal<ApiDto<'operation'>>(
        `/api/operations/${encodeURIComponent(operationId)}`,
        signal,
        undefined,
        parentCtx,
      );
      if (op.state !== 'queued' && op.state !== 'running') {
        return { state: op.state, problemCode: op.problemCode };
      }
    } catch (error) {
      return { state: 'pending', problemCode: problemCode(error) || 'SYNC_STATUS_UNAVAILABLE' };
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, syncPollIntervalMs);
      signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
    });
  }
  return { state: 'pending', problemCode: 'SYNC_STATUS_TIMEOUT' };
}

export async function syncConnections(
  targets: readonly Connection[], signal: AbortSignal, detailed: true, options?: { trigger?: 'manual' | 'automatic' },
): Promise<SyncConnectionsResult>;
export async function syncConnections(
  targets: readonly Connection[], signal: AbortSignal, detailed?: false, options?: { trigger?: 'manual' | 'automatic' },
): Promise<string>;
export async function syncConnections(
  targets: readonly Connection[], signal: AbortSignal, detailed = false, options?: { trigger?: 'manual' | 'automatic' },
): Promise<string | SyncConnectionsResult> {
  const parentCtx = context.active();
  const { csrfToken } = await readPortal<ApiDto<'csrf'>>('/api/auth/csrf', signal, undefined, parentCtx);
  const operations: { connectionId: string; operationId: string }[] = [];
  const outcomes: SyncConnectionsResult['outcomes'] = [];
  const payload = JSON.stringify(options?.trigger === 'automatic' ? { trigger: 'automatic' } : {});
  let ok = 0;
  for (const conn of targets) {
    try {
      const res = await readPortal<{ operationId?: string }>(`/api/connections/${encodeURIComponent(conn.id)}/sync`, signal, {
        method: 'POST',
        headers: { 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' },
        body: payload,
      }, parentCtx);
      ok += 1;
      if (res.operationId) {
        operations.push({ connectionId: conn.id, operationId: res.operationId });
      } else {
        outcomes.push({ connectionId: conn.id, started: true, state: 'pending', problemCode: 'SYNC_OPERATION_MISSING' });
      }
    } catch (error) {
      const reasonCode = problemCode(error) || 'SYNC_REQUEST_FAILED';
      outcomes.push({ connectionId: conn.id, started: false, state: 'not_started', problemCode: reasonCode });
      logUiEvent('error', 'UI_REPO_SYNC_REQUEST_FAILED', { 'connection.id': conn.id, 'reason.code': reasonCode }, error);
      // continue syncing remaining connections in scope
    }
  }
  if (operations.length > 0) {
    const terminal = await Promise.all(operations.map(async ({ connectionId, operationId }) => ({
      connectionId, started: true, ...await waitForSyncOperation(operationId, signal, parentCtx),
    })));
    outcomes.push(...terminal);
    for (const outcome of terminal) {
      if (outcome.state !== 'completed') {
        logUiEvent('error', 'UI_REPO_SYNC_INCOMPLETE', {
          'connection.id': outcome.connectionId,
          outcome: outcome.state,
          ...(outcome.problemCode ? { 'reason.code': outcome.problemCode } : {}),
        });
      }
    }
  }
  const message = ok === targets.length
    ? `Sync requested for ${plural(ok, 'repository', 'repositories')}.`
    : `Sync requested for ${ok} of ${targets.length} repositories.`;
  const result = {
    message,
    outcomes,
    successful: outcomes.length === targets.length && outcomes.every((outcome) => outcome.started && outcome.state === 'completed'),
  };
  return detailed ? result : message;
}
