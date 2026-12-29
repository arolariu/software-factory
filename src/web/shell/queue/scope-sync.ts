import { context, type Context } from '@opentelemetry/api';
import pLimit from 'p-limit';
import type { CsrfDto } from '../../../shared/slices/identity/schemas.js';
import type { ConnectionItemDto, OperationDto } from '../../../shared/slices/repositories/schemas.js';
import { accessProblem, PortalReadError, problemCode, readPortal } from '../http/client.js';
import type { Freshness } from '../layout/freshness.js';
import { logUiEvent } from '../telemetry/logger.js';
import {
  MAX_CONCURRENT_SNAPSHOT_READS,
  MAX_SNAPSHOT_PAGES,
  SCOPE_SYNC_MAX_WAIT_MS,
  SCOPE_SYNC_POLL_INTERVAL_MS,
} from './constants.js';

/** Summary of an in-scope repository withheld because its access has not been verified recently. */
type WithheldRepo = {
  id: string;
  connectionId: string;
  name: string;
  provider: ConnectionItemDto['provider'];
};

/** Partitions `connections` into `inScope`, `checked`, and `unchecked` subsets for `scope`. */
export function splitScopeConnections(connections: readonly ConnectionItemDto[], scope: string | null) {
  const inScope = scope === null ? connections : connections.filter((c) => c.repoId === scope);
  const checked = inScope.filter((c) => c.access === 'checked');
  const unchecked: WithheldRepo[] = inScope
    .filter((c) => c.access === 'unchecked')
    .map(({ id: connectionId, repoId: id, name, provider }) => ({
      id,
      connectionId,
      name,
      provider,
    }));
  return { inScope, checked, unchecked };
}

/** Formats the header subtitle describing the active repository scope and checked coverage. */
export function scopeContextLabel(
  scope: string | null,
  scopeName: string | null,
  checkedCount: number,
  totalInScope: number,
): string {
  if (scope !== null) return `${scopeName ?? scope} only`;
  return checkedCount < totalInScope
    ? `${checkedCount} of ${totalInScope} repositories`
    : 'All repositories';
}

/** Formats `count` with singular `one` (`1`) or plural `many` (`!== 1`). */
export function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

type WireSnapshotPage<Item> = {
  freshness: 'not_synced' | 'unavailable' | 'syncing' | 'current' | 'stale';
  items: Item[] | null;
  fetchedAt: string | null;
  expiresInMs?: number;
  nextCursor?: string | null;
};

/** Continuity cursor for a connection whose snapshot exceeded `MAX_SNAPSHOT_PAGES`. */
export interface TruncatedSnapshot {
  connection: ConnectionItemDto;
  nextCursor: string;
}

/** Preserve the source page's freshness when combining repositories and cursors. */
export interface SnapshotEntry<Item> {
  connection: ConnectionItemDto;
  item: Item;
  current: boolean;
}

export type SnapshotTimes = Map<string, { fetchedAt: string; expiresAt: number } | null>;
type SnapshotPage<Item> = Omit<WireSnapshotPage<Item>, 'items'> & { items: SnapshotEntry<Item>[]; started: number };

/** Per-connection failure reason captured while loading scoped snapshots. */
export interface SnapshotFailure {
  connection: ConnectionItemDto;
  reasonCode: string;
}

/** Detailed per-connection outcome report returned by `syncConnections(..., true)`. */
export interface SyncConnectionsResult {
  message: string;
  outcomes: {
    connectionId: string;
    repoId?: string;
    retryable?: boolean;
    started: boolean;
    state: OperationDto['state'] | 'pending' | 'not_started';
    problemCode: string | null;
  }[];
  successful: boolean;
}

const readSnapshot = pLimit(MAX_CONCURRENT_SNAPSHOT_READS);

async function readPagesFrom<Item>(
  connection: ConnectionItemDto,
  basePath: string,
  signal: AbortSignal,
  startCursor: string | null,
  parentCtx: Context,
  batches = 1,
): Promise<SnapshotPage<Item>> {
  signal.throwIfAborted();
  const entries = (page: WireSnapshotPage<Item>) =>
    (page.items ?? []).map((item) => ({ connection, item, current: page.freshness === 'current' }));
  const firstUrl = startCursor
    ? `${basePath}&cursor=${encodeURIComponent(startCursor)}`
    : basePath;
  const started = Date.now();
  const first = await readPortal<WireSnapshotPage<Item>>(firstUrl, signal, undefined, parentCtx);
  const items = entries(first);
  if (first.freshness !== 'current' && first.freshness !== 'stale') return { ...first, items, started };
  let cursor = first.nextCursor ?? null;
  for (let page = 1; cursor && page < MAX_SNAPSHOT_PAGES * batches && !signal.aborted; page += 1) {
    const next = await readPortal<WireSnapshotPage<Item>>(
      `${basePath}&cursor=${encodeURIComponent(cursor)}`,
      signal,
      undefined,
      parentCtx,
    );
    items.push(...entries(next));
    cursor = next.nextCursor ?? null;
  }
  return { ...first, items, started, nextCursor: cursor };
}

/** Loads bounded snapshot pages across `targets` in parallel and aggregates freshness/truncation state. */
export async function loadScopedSnapshots<Item>(
  targets: readonly ConnectionItemDto[],
  pathFor: (connection: ConnectionItemDto) => string,
  signal: AbortSignal,
  depth?: ReadonlyMap<string, number>,
): Promise<{
  fetched: SnapshotTimes;
  entries: SnapshotEntry<Item>[];
  unsynced: ConnectionItemDto[];
  syncing: ConnectionItemDto[];
  failed: ConnectionItemDto[];
  failures: SnapshotFailure[];
  truncated: TruncatedSnapshot[];
  freshness: Freshness | null;
}> {
  signal.throwIfAborted();
  const parentCtx = context.active();
  const settled = await Promise.allSettled(
    targets.map(async (connection) => ({
      connection,
      snapshot: await readSnapshot(async () => {
        const read = () => readPagesFrom<Item>(connection, pathFor(connection), signal, null, parentCtx, depth?.get(connection.id));
        try {
          return await read();
        } catch (error) {
          if (problemCode(error) !== 'SNAPSHOT_CHANGED') throw error;
          return read();
        }
      }),
    })),
  );
  signal.throwIfAborted();
  const entries: SnapshotEntry<Item>[] = [];
  const unsynced: ConnectionItemDto[] = [];
  const syncing: ConnectionItemDto[] = [];
  const failed: ConnectionItemDto[] = [];
  const failures: SnapshotFailure[] = [];
  const fetched: SnapshotTimes = new Map();
  const truncated: TruncatedSnapshot[] = [];
  let latestFetched: string | null = null;
  let anyStale = false;
  for (let i = 0; i < settled.length; i += 1) {
    const result = settled[i]!;
    if (result.status !== 'fulfilled') {
      if (accessProblem(result.reason) === 'AUTH_REQUIRED') throw result.reason;
      const connection = targets[i]!;
      if (problemCode(result.reason) === 'ACCESS_UNVERIFIED') fetched.set(connection.id, null);
      failed.push(connection);
      failures.push({
        connection,
        reasonCode: problemCode(result.reason) || 'SNAPSHOT_READ_FAILED',
      });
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
    if (snapshot.fetchedAt) {
      // Count transport and continuation time against the server's remaining lifetime.
      const expiresAt = snapshot.expiresInMs === undefined
        ? Date.parse(snapshot.fetchedAt) + 900_000 : snapshot.started + snapshot.expiresInMs;
      fetched.set(connection.id, { fetchedAt: snapshot.fetchedAt, expiresAt });
    }
    if (snapshot.fetchedAt && (!latestFetched || snapshot.fetchedAt > latestFetched)) {
      latestFetched = snapshot.fetchedAt;
    }
    entries.push(...snapshot.items);
    if (snapshot.nextCursor) truncated.push({ connection, nextCursor: snapshot.nextCursor });
  }
  const freshness: Freshness | null = latestFetched
    ? syncing.length > 0
      ? { kind: 'syncing' }
      : anyStale || failed.length > 0
        ? { kind: 'stale', since: latestFetched }
        : { kind: 'synced', at: latestFetched }
    : failed.length > 0
      ? { kind: 'unavailable' }
      : syncing.length > 0
        ? { kind: 'syncing' }
        : null;
  return { entries, unsynced, syncing, failed, failures, truncated, freshness, fetched };
}

/** Fetches additional snapshot page batches from `remaining`, restarting from page 1 on `SNAPSHOT_CHANGED`. */
export async function loadMoreSnapshotPages<Item>(
  remaining: readonly TruncatedSnapshot[],
  pathFor: (connection: ConnectionItemDto) => string,
  signal: AbortSignal,
  depth?: ReadonlyMap<string, number>,
): Promise<{
  entries: SnapshotEntry<Item>[];
  truncated: TruncatedSnapshot[];
  reloadedIds: Set<string>;
}> {
  const parentCtx = context.active();
  const entries: SnapshotEntry<Item>[] = [];
  const truncated: TruncatedSnapshot[] = [];
  const reloadedIds = new Set<string>();
  // Capture filters now so queued continuations and cursor recovery use the same view.
  const requests = remaining.map((entry) => ({ ...entry, path: pathFor(entry.connection) }));
  for (const { connection, nextCursor, path } of requests) {
    const snapshot = await readSnapshot(async () => {
      try {
        return await readPagesFrom<Item>(connection, path, signal, nextCursor, parentCtx);
      } catch (error) {
        if (problemCode(error) !== 'SNAPSHOT_CHANGED') throw error;
        reloadedIds.add(connection.id);
        return readPagesFrom<Item>(connection, path, signal, null, parentCtx, (depth?.get(connection.id) ?? 1) + 1);
      }
    });
    signal.throwIfAborted();
    entries.push(...snapshot.items);
    if (snapshot.nextCursor) truncated.push({ connection, nextCursor: snapshot.nextCursor });
  }
  return { entries, truncated, reloadedIds };
}

export function readSyncOperation(operationId: string, signal: AbortSignal, parentCtx = context.active()) {
  return readPortal<OperationDto>(`/api/operations/${encodeURIComponent(operationId)}`, signal, undefined, parentCtx);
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
  const deadline = Date.now() + SCOPE_SYNC_MAX_WAIT_MS;
  while (!signal.aborted && Date.now() < deadline) {
    try {
      const op = await readSyncOperation(operationId, signal, parentCtx);
      if (op.state !== 'queued' && op.state !== 'running') {
        return { state: op.state, problemCode: op.problemCode };
      }
    } catch (error) {
      return { state: 'pending', problemCode: problemCode(error) || 'SYNC_STATUS_UNAVAILABLE' };
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, SCOPE_SYNC_POLL_INTERVAL_MS);
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });
  }
  return { state: 'pending', problemCode: 'SYNC_STATUS_TIMEOUT' };
}

/** Progress refers to requests being sent, not confirmed snapshot completion. */
export type SyncProgress = (current: number, total: number, name: string) => void;
type SyncOptions = { trigger?: 'manual' | 'automatic'; onProgress?: SyncProgress };

export function failedSyncTargets(result: SyncConnectionsResult, eligible: readonly ConnectionItemDto[]) {
  return eligible.filter(({ id, repoId }) => result.outcomes.some((outcome) =>
    outcome.connectionId === id && outcome.repoId === repoId &&
    (outcome.state === 'failed' || outcome.state === 'partial' || outcome.retryable)));
}

function syncResult(outcomes: SyncConnectionsResult['outcomes']): SyncConnectionsResult {
  const ok = outcomes.filter((item) => item.started).length;
  return {
    outcomes, successful: outcomes.every((item) => item.state === 'completed'),
    message: ok === outcomes.length ? `Sync requested for ${plural(ok, 'repository', 'repositories')}.`
      : `Sync requested for ${ok} of ${outcomes.length} repositories.`,
  };
}

export function mergeSync(previous: SyncConnectionsResult | undefined, next: SyncConnectionsResult) {
  if (!previous) return next;
  const updated = new Map(next.outcomes.map((item) => [item.connectionId, item]));
  return syncResult(previous.outcomes.map((item) => updated.get(item.connectionId) ?? item));
}

/** Summarize incomplete work by repository without exposing provider responses. */
export function syncDetails(targets: readonly ConnectionItemDto[], result: SyncConnectionsResult) {
  if (result.successful) return '';
  return result.outcomes.map((item) => {
    const repo = targets.find((target) => target.id === item.connectionId && target.repoId === item.repoId);
    const message = item.state === 'completed' ? 'Completed.' : item.retryable ? 'Request refused.' :
      !item.started ? 'Request not confirmed. Check the repository before syncing again.' :
      item.state === 'pending' ? 'Completion not yet confirmed.' : 'Sync did not complete. Check repository access.';
    return `${repo?.name ?? 'Repository'}: ${message}`;
  }).join('\n');
}

/** Triggers `POST /api/connections/:id/sync` across `targets` and waits for terminal operation states. */
export async function syncConnections(
  targets: readonly ConnectionItemDto[],
  signal: AbortSignal,
  detailed: true,
  options?: SyncOptions,
): Promise<SyncConnectionsResult>;
/** Triggers `POST /api/connections/:id/sync` across `targets` and returns a status summary string. */
export async function syncConnections(
  targets: readonly ConnectionItemDto[],
  signal: AbortSignal,
  detailed?: false,
  options?: SyncOptions,
): Promise<string>;
/** Triggers `POST /api/connections/:id/sync` across `targets` and reports summary or per-connection outcomes. */
export async function syncConnections(
  targets: readonly ConnectionItemDto[],
  signal: AbortSignal,
  detailed = false,
  options?: SyncOptions,
): Promise<string | SyncConnectionsResult> {
  const parentCtx = context.active();
  const { csrfToken } = await readPortal<CsrfDto>(
    '/api/auth/csrf',
    signal,
    undefined,
    parentCtx,
  );
  const operations: { connectionId: string; operationId: string }[] = [];
  const outcomes: SyncConnectionsResult['outcomes'] = [];
  const payload = JSON.stringify(options?.trigger === 'automatic' ? { trigger: 'automatic' } : {});
  for (const [index, conn] of targets.entries()) {
    signal.throwIfAborted();
    options?.onProgress?.(index + 1, targets.length, conn.name);
    try {
      const res = await readPortal<{ operationId?: string }>(
        `/api/connections/${encodeURIComponent(conn.id)}/sync`,
        signal,
        {
          method: 'POST',
          headers: { 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' },
          body: payload,
        },
        parentCtx,
      );
      if (res.operationId) {
        operations.push({ connectionId: conn.id, operationId: res.operationId });
      } else {
        outcomes.push({
          connectionId: conn.id,
          started: true,
          state: 'pending',
          problemCode: 'SYNC_OPERATION_MISSING',
        });
      }
    } catch (error) {
      const reasonCode = problemCode(error) || 'SYNC_REQUEST_FAILED';
      outcomes.push({
        connectionId: conn.id,
        started: false,
        state: 'not_started',
        retryable: error instanceof PortalReadError && (error.effectFailed || error.status === 400 || error.status === 422),
        problemCode: reasonCode,
      });
      logUiEvent(
        'error',
        'UI_REPO_SYNC_REQUEST_FAILED',
        { 'connection.id': conn.id, 'reason.code': reasonCode },
        error,
      );
    }
  }
  if (operations.length > 0) {
    const terminal = await Promise.all(
      operations.map(async ({ connectionId, operationId }) => ({
        connectionId,
        started: true,
        ...(await waitForSyncOperation(operationId, signal, parentCtx)),
      })),
    );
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
  const byId = new Map(outcomes.map((item) => [item.connectionId, item]));
  const result = syncResult(targets.map(({ id, repoId }) => ({ ...byId.get(id)!, repoId })));
  return detailed ? result : result.message;
}
