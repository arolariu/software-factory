import type { CsrfDto } from '../../../shared/slices/identity/schemas.js';
import type {
  ConnectionItemDto, SnapshotRefreshRequestDto, SnapshotRefreshResponseDto,
} from '../../../shared/slices/repositories/schemas.js';
import { accessProblem, problemCode, readPortal } from '../http/client.js';
import {
  MAX_CONCURRENT_SNAPSHOT_READS, SCOPE_SYNC_MAX_WAIT_MS, SCOPE_SYNC_POLL_INTERVAL_MS,
  VISIBLE_REFRESH_RETRY_MS, VISIBLE_REFRESH_SLOW_POLL_MS,
} from './constants.js';
import { readSyncOperation } from './scope-sync.js';

interface Options {
  source: SnapshotRefreshRequestDto['source'];
  targets: readonly ConnectionItemDto[];
  fetchedAt(id: string): string | undefined;
  signal: AbortSignal;
  refresh(): Promise<void>;
  accessLost(id: string, signedOut: boolean): void;
  report(id: string, state: 'refreshing' | 'deferred' | 'failed' | 'current'): void;
}

interface Target {
  connection: ConnectionItemDto;
  due: number;
  pending?: { id: string; since: number };
}

const eligible = (c: ConnectionItemDto) => c.access === 'checked' && c.state === 'connected' &&
  c.generation !== undefined && ((c.provider === 'github' && c.host === 'github.com') || c.provider === 'local_git');

async function check(target: Target, options: Options, signal: AbortSignal, token: () => Promise<CsrfDto>) {
  const { id, generation } = target.connection;
  const { csrfToken } = await token();
  signal.throwIfAborted();
  const result = await readPortal<SnapshotRefreshResponseDto>(
    `/api/connections/${encodeURIComponent(id)}/snapshot-refresh`, signal, {
      method: 'POST',
      headers: { 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ generation, source: options.source }),
    });
  signal.throwIfAborted();
  if ('operationId' in result) {
    target.pending = { id: result.operationId, since: Date.now() };
    target.due = Date.now() + SCOPE_SYNC_POLL_INTERVAL_MS;
    options.report(id, 'refreshing');
    return false;
  } else {
    const reread = result.state === 'not_synced' || (result.state === 'current' && result.fetchedAt !== options.fetchedAt(id));
    target.due = result.checkAfterMs === null ? Infinity : Date.now() + result.checkAfterMs;
    options.report(id, result.state === 'deferred' ? 'deferred' : 'current');
    return reread;
  }
}

async function observe(target: Target, options: Options, signal: AbortSignal, token: () => Promise<CsrfDto>) {
  const { id } = target.connection;
  try {
    if (!target.pending) return await check(target, options, signal, token);
    const op = await readSyncOperation(target.pending.id, signal);
    signal.throwIfAborted();
    if (op.state === 'queued' || op.state === 'running') {
      const slow = Date.now() - target.pending.since >= SCOPE_SYNC_MAX_WAIT_MS;
      target.due = Date.now() + (slow ? VISIBLE_REFRESH_SLOW_POLL_MS : SCOPE_SYNC_POLL_INTERVAL_MS);
      return;
    }
    delete target.pending;
    if (op.problemCode && ['ACCESS_DENIED', 'ACCESS_UNVERIFIED', 'LOCAL_GIT_DRIFT', 'LOCAL_GIT_CHANGED', 'LOCAL_GIT_UNSAFE'].includes(op.problemCode)) {
      target.due = Infinity;
      options.accessLost(id, false);
      return;
    }
    target.due = Date.now() + VISIBLE_REFRESH_RETRY_MS;
    options.report(id, op.state === 'completed' ? 'current' : 'failed');
    return true;
  } catch (error) {
    if (signal.aborted) return;
    const access = accessProblem(error);
    if (access || problemCode(error) === 'NOT_FOUND') {
      target.due = Infinity;
      options.accessLost(id, access === 'AUTH_REQUIRED');
    } else {
      target.due = Date.now() + VISIBLE_REFRESH_RETRY_MS;
      options.report(id, 'failed');
    }
    return false;
  }
}

/** Only scheduling and pending operation IDs live here; the server decides freshness. */
export function watchVisibleRefresh(options: Options) {
  const targets: Target[] = options.targets.filter(eligible).map(connection => ({ connection, due: 0 }));
  let active: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout>;
  function schedule(signal: AbortSignal, delay: number) {
    if (signal.aborted || !Number.isFinite(delay)) return;
    timer = setTimeout(() => void wake(signal), Math.min(delay, 2_147_483_647));
  }
  async function wake(signal: AbortSignal) {
    const batch = targets.filter(t => t.due <= Date.now()).sort((a, b) => a.due - b.due).slice(0, MAX_CONCURRENT_SNAPSHOT_READS);
    let csrf: Promise<CsrfDto> | undefined;
    const token = () => csrf ??= readPortal<CsrfDto>('/api/auth/csrf', signal);
    const changes = await Promise.all(batch.map(t => observe(t, options, signal, token)));
    if (!signal.aborted && changes.some(Boolean)) await options.refresh();
    const next = Math.min(...targets.map(t => t.due));
    schedule(signal, Math.max(SCOPE_SYNC_POLL_INTERVAL_MS, next - Date.now()));
  }
  function pause() {
    clearTimeout(timer);
    active?.abort();
  }
  function visibility() {
    pause();
    if (document.visibilityState !== 'visible') return;
    active = new AbortController();
    for (const target of targets) target.due = 0;
    schedule(active.signal, 0);
  }
  function resume() {
    visibility();
    if (document.visibilityState === 'visible') void options.refresh();
  }
  function dispose() {
    pause();
    options.signal.removeEventListener('abort', dispose);
    document.removeEventListener('visibilitychange', resume);
  }
  if (targets.length && !options.signal.aborted) {
    document.addEventListener('visibilitychange', resume);
    options.signal.addEventListener('abort', dispose, { once: true });
    visibility();
  }
  return dispose;
}
