import type { ApiDto } from '../../shared/api/schemas.js';
import { readPortal } from '../portal-read.js';

export const accessCheckInterval = 600_000;

export async function requestAccessCheck(connectionId: string | null, signal: AbortSignal): Promise<ApiDto<'connections'>> {
  const { csrfToken } = await readPortal<ApiDto<'csrf'>>('/api/auth/csrf', signal);
  return await readPortal<ApiDto<'connections'>>('/api/access-checks', signal, {
    method: 'POST',
    headers: { 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' },
    body: JSON.stringify(connectionId === null ? {} : { connectionId }),
  });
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
