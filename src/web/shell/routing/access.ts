import { context, type Context } from '@opentelemetry/api';
import type { CsrfDto } from '../../../shared/slices/identity/schemas.js';
import type { ConnectionsDto } from '../../../shared/slices/repositories/schemas.js';
import { ACCESS_CHECK_INTERVAL_MS } from '../constants.js';
import { readPortal } from '../http/client.js';
import type { Connection } from './scope.js';

/** Default background repository access check interval in milliseconds (`10` minutes). */
export const accessCheckInterval = ACCESS_CHECK_INTERVAL_MS;

/** A reused connection ID must not move an outstanding check to another repository or account. */
export function currentAccessTarget(target: Connection, connections: readonly Connection[]) {
  return connections.find((repo) => repo.id === target.id && repo.repoId === target.repoId &&
    repo.accountLabel === target.accountLabel && repo.provider === target.provider &&
    repo.host === target.host && repo.repositoryUrl === target.repositoryUrl);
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
