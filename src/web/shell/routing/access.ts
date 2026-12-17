import { context, type Context } from '@opentelemetry/api';
import type { CsrfDto } from '../../../shared/slices/identity/schemas.js';
import type { ConnectionsDto } from '../../../shared/slices/repositories/schemas.js';
import { ACCESS_CHECK_INTERVAL_MS } from '../constants.js';
import { readPortal } from '../http/client.js';

/** Default background repository access check interval in milliseconds (`10` minutes). */
export const accessCheckInterval = ACCESS_CHECK_INTERVAL_MS;

/** Posts `/api/access-checks` with CSRF protection for either one `connectionId` or all connections (`null`). */
export async function requestAccessCheck(
  connectionId: string | null,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<ConnectionsDto> {
  const parentCtx = traceContext ?? context.active();
  const { csrfToken } = await readPortal<CsrfDto>('/api/auth/csrf', signal, undefined, parentCtx);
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
