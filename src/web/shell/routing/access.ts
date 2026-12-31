import { context, type Context } from '@opentelemetry/api';
import type { CsrfDto } from '../../../shared/slices/identity/schemas.js';
import type { ConnectionItemDto, ConnectionsDto } from '../../../shared/slices/repositories/schemas.js';
import { ACCESS_CHECK_INTERVAL_MS } from '../constants.js';
import { readPortal } from '../http/client.js';
import { sameConnectionBinding } from './scope.js';

/** Default background repository access check interval in milliseconds (`10` minutes). */
export const accessCheckInterval = ACCESS_CHECK_INTERVAL_MS;

/** Identity and access shown during a review, excluding transient provisioning status. */
export function connectionBinding(connection: ConnectionItemDto | undefined) {
  if (!connection) return;
  const { id, repoId, name, provider, host, repositoryUrl, accountLabel, state, access } = connection;
  return JSON.stringify([id, repoId, connection.generation, name, provider, host, repositoryUrl, accountLabel, state, access,
    'repositoryId' in connection && connection.repositoryId, 'targetBranch' in connection && connection.targetBranch]);
}

function sameBinding(target: ConnectionItemDto, repo: ConnectionItemDto) {
  return sameConnectionBinding(repo, target) &&
    repo.accountLabel === target.accountLabel && repo.provider === target.provider &&
    repo.host === target.host && repo.repositoryUrl === target.repositoryUrl &&
    ('repositoryId' in repo && repo.repositoryId) === ('repositoryId' in target && target.repositoryId) &&
    ('targetBranch' in repo && repo.targetBranch) === ('targetBranch' in target && target.targetBranch);
}

/** A reused connection ID must not move an outstanding check to another repository or account. */
export function currentAccessTarget(target: ConnectionItemDto, connections: readonly ConnectionItemDto[]) {
  return connections.find((repo) => sameBinding(target, repo));
}

function revoked(repo: ConnectionItemDto) {
  return repo.state !== 'connected' || repo.access === 'denied';
}

function byConnection(rows: readonly ConnectionItemDto[]) {
  const unique = new Map<string, ConnectionItemDto>();
  for (const repo of rows) {
    const prior = unique.get(repo.id);
    // A denial takes precedence over a check, and a check over an unchecked copy.
    if (!prior || revoked(repo) || canCheckAccess(prior)) unique.set(repo.id, repo);
  }
  return unique;
}

interface Observation {
  readonly repo: ConnectionItemDto;
  readonly bindingRevision: symbol;
  readonly accessRevision: symbol;
}

/** Only live bindings and the snapshots captured by outstanding reads retain evidence. */
export interface ConnectionSnapshot {
  readonly items: readonly ConnectionItemDto[];
  readonly byId: ReadonlyMap<string, Observation>;
  readonly accessChanged: boolean;
}

/** Preserve intervening changes per binding, even when access returns to its starting value. */
export function reconcileConnections(
  atStart: ConnectionSnapshot | null, current: ConnectionSnapshot | null, returned: readonly ConnectionItemDto[],
): ConnectionSnapshot {
  const merged = byConnection(returned);
  if (atStart && current && atStart !== current) {
    for (const [id, live] of current.byId) {
      const before = atStart.byId.get(id);
      if (before?.accessRevision === live.accessRevision) continue;
      const incoming = merged.get(id);
      if (incoming && sameBinding(live.repo, incoming)) {
        if (!revoked(incoming)) merged.set(id, live.repo);
      } else if (before?.bindingRevision !== live.bindingRevision) merged.set(id, live.repo);
    }
    // A late list cannot restore connections removed while it was in flight.
    for (const id of atStart.byId.keys()) if (!current.byId.has(id)) merged.delete(id);
  }

  const byId = new Map<string, Observation>();
  let accessChanged = current !== null && merged.size !== current.byId.size;
  for (const [id, repo] of merged) {
    const prior = current?.byId.get(id);
    const retained = prior && sameBinding(prior.repo, repo);
    const unchanged = retained && prior.repo.access === repo.access && prior.repo.state === repo.state;
    if (current && !unchanged) accessChanged = true;
    byId.set(id, {
      repo,
      bindingRevision: retained ? prior.bindingRevision : Symbol(),
      accessRevision: unchanged ? prior.accessRevision : Symbol(),
    });
  }
  return { items: [...merged.values()], byId, accessChanged };
}

export function canCheckAccess(repo: ConnectionItemDto | undefined, reason?: 'expired') {
  return repo?.state === 'connected' && (repo.access === 'unchecked' || (reason === 'expired' && repo.access === 'checked'));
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
