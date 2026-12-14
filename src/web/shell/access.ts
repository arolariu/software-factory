import { context, type Context } from '@opentelemetry/api';
import type { ApiDto } from '../../shared/api/schemas.js';
import { readPortal } from '../portal-read.js';

export const accessCheckInterval = 600_000;

export async function requestAccessCheck(
  connectionId: string | null,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<ApiDto<'connections'>> {
  const parentCtx = traceContext ?? context.active();
  const { csrfToken } = await readPortal<ApiDto<'csrf'>>('/api/auth/csrf', signal, undefined, parentCtx);
  return await readPortal<ApiDto<'connections'>>('/api/access-checks', signal, {
    method: 'POST',
    headers: { 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' },
    body: JSON.stringify(connectionId === null ? {} : { connectionId }),
  }, parentCtx);
}

// Runs `run` immediately and then every `interval` ms while no previous run is still pending. Returns a stop function.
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
