import type { ApiDto } from '../../shared/api/schemas.js';
import { readPortal } from '../portal-read.js';

const connectionPath = (connectionId: string) => `/api/connections/${encodeURIComponent(connectionId)}`;
const runPath = (runId: string) => `/api/runs/${encodeURIComponent(runId)}`;

async function post<T>(url: string, body: unknown, signal: AbortSignal): Promise<T> {
  const { csrfToken } = await readPortal<ApiDto<'csrf'>>('/api/auth/csrf', signal);
  return readPortal<T>(url, signal, {
    method: 'POST', headers: { 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
}

export function readRunOptions(connectionId: string, copilotAccountId: string | null, signal: AbortSignal): Promise<ApiDto<'runOptions'>> {
  const query = copilotAccountId ? `?${new URLSearchParams({ copilotAccountId })}` : '';
  return readPortal(`${connectionPath(connectionId)}/run-options${query}`, signal);
}

export function startRun(connectionId: string, input: ApiDto<'startRun'>, signal: AbortSignal): Promise<ApiDto<'runAccepted'>> {
  return post(`${connectionPath(connectionId)}/runs`, input, signal);
}

export function readRuns(connectionId: string, cursor: string | null, signal: AbortSignal): Promise<ApiDto<'runs'>> {
  const query = new URLSearchParams({ state: 'active' });
  if (cursor) query.set('cursor', cursor);
  return readPortal(`${connectionPath(connectionId)}/runs?${query}`, signal);
}

export function readRun(runId: string, signal: AbortSignal): Promise<ApiDto<'runDetail'>> {
  return readPortal(runPath(runId), signal);
}

export function refreshRun(runId: string, signal: AbortSignal): Promise<ApiDto<'runDetail'>> {
  return post(`${runPath(runId)}/refresh`, {}, signal);
}

export function readRunPull(runId: string, signal: AbortSignal): Promise<ApiDto<'runPull'>> {
  return readPortal(`${runPath(runId)}/pull`, signal);
}

export function mergeRun(runId: string, input: ApiDto<'mergeRun'>, signal: AbortSignal): Promise<ApiDto<'runDetail'>> {
  return post(`${runPath(runId)}/merge`, input, signal);
}

export function decidePlan(runId: string, input: ApiDto<'planDecision'>, signal: AbortSignal): Promise<ApiDto<'operationAccepted'>> {
  return post(`${runPath(runId)}/plan-decisions`, input, signal);
}

export function runAction(runId: string, input: ApiDto<'runAction'>, signal: AbortSignal): Promise<ApiDto<'operationAccepted'>> {
  return post(`${runPath(runId)}/actions`, input, signal);
}

export function stopRun(runId: string, input: ApiDto<'stopRun'>, signal: AbortSignal): Promise<ApiDto<'operationAccepted'>> {
  return post(`${runPath(runId)}/stop`, input, signal);
}
