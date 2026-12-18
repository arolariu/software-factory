import { context, type Context } from '@opentelemetry/api';
import type { CsrfDto } from '../../../shared/slices/identity/schemas.js';
import type { ConnectionsDto } from '../../../shared/slices/repositories/schemas.js';
import { ACCESS_CHECK_INTERVAL_MS } from '../constants.js';
import { readPortal } from '../http/client.js';
import type { Connection } from './scope.js';

/** Default background repository access check interval in milliseconds (`10` minutes). */
export const accessCheckInterval = ACCESS_CHECK_INTERVAL_MS;

function sameBinding(target: Connection, repo: Connection) {
  return repo.id === target.id && repo.repoId === target.repoId &&
    repo.accountLabel === target.accountLabel && repo.provider === target.provider &&
    repo.host === target.host && repo.repositoryUrl === target.repositoryUrl &&
    ('repositoryId' in repo && repo.repositoryId) === ('repositoryId' in target && target.repositoryId) &&
    ('targetBranch' in repo && repo.targetBranch) === ('targetBranch' in target && target.targetBranch);
}

/** A reused connection ID must not move an outstanding check to another repository or account. */
export function currentAccessTarget(target: Connection, connections: readonly Connection[]) {
  return connections.find((repo) => sameBinding(target, repo));
}

/** Full snapshots can overlap. Keep intervening changes per binding, never at the cost of a confirmed revocation. */
export function reconcileConnections(
  atStart: readonly Connection[] | null, current: readonly Connection[] | null, returned: readonly Connection[],
) {
  if (!atStart || !current || atStart === current) return returned;
  const previous = new Map(atStart.map((repo) => [repo.id, repo]));
  const merged = new Map(returned.map((repo) => [repo.id, repo]));
  for (const live of current) {
    const before = previous.get(live.id);
    previous.delete(live.id);
    const unchangedBinding = before && sameBinding(before, live);
    if (unchangedBinding && before.access === live.access && before.state === live.state) continue;
    const incoming = merged.get(live.id);
    if (incoming && sameBinding(live, incoming)) {
      if (incoming.state === 'connected' && incoming.access !== 'denied') merged.set(live.id, live);
    } else if (!unchangedBinding) merged.set(live.id, live);
  }
  // A late list cannot restore connections removed while it was in flight.
  for (const id of previous.keys()) merged.delete(id);
  return [...merged.values()];
}

export function canCheckAccess(repo: Connection | undefined) {
  return repo?.state === 'connected' && repo.access === 'unchecked';
}

/** Check one connection or all (`null`), revalidating the target after the CSRF read. */
export async function requestAccessCheck(
  connectionId: string | null,
  signal: AbortSignal,
  traceContext?: Context,
  eligible?: () => boolean,
): Promise<ConnectionsDto | undefined> {
  const parentCtx = traceContext ?? context.active();
  const { csrfToken } = await readPortal<CsrfDto>('/api/auth/csrf', signal, undefined, parentCtx);
  if (signal.aborted || (eligible && !eligible())) return;
  return await readPortal<ConnectionsDto>('/api/access-checks', signal, {
    method: 'POST',
    headers: { 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' },
    body: JSON.stringify(connectionId === null ? {} : { connectionId }),
  }, parentCtx);
}

/** Runs `run` immediately and every `interval` ms without overlapping in-flight checks, returning a disposer. */
export function startAccessChecks(run: () => Promise<void>, interval = accessCheckInterval): () => void {
  let stopped = false;
  let pending = false;
  const invoke = () => {
    if (stopped || pending) return;
    pending = true;
    void run().catch(() => {}).finally(() => { pending = false; });
  };
  invoke();
  const timer = setInterval(invoke, interval);
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
