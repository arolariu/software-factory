import { context, type Context } from '@opentelemetry/api';
import type {
  ByocSettingsDto,
  FlowStart,
  FlowStatus,
  PairingCreatedDto,
  PairingStatusDto,
  RunnersResponseDto,
  RunnerSummaryDto,
  RunnerUnpairedDto,
  UpdateByocSettingsBody,
  UpdateRunnerBody,
} from '../../shared/api/byoc-schemas.js';
import type { ApiDto, ApiProblem } from '../../shared/api/schemas.js';
import { tracedFetch } from '../shell/telemetry/fetch.js';

export interface RunnerFieldProblem {
  field: string;
  code: string;
}

export class RunnerApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly title: string;
  readonly fields: readonly RunnerFieldProblem[];

  constructor(
    status: number,
    code: string,
    title: string,
    fields: readonly RunnerFieldProblem[] = [],
  ) {
    super(title || code || `Request failed (${status})`);
    this.name = 'RunnerApiError';
    this.status = status;
    this.code = code;
    this.title = title;
    this.fields = fields;
  }

  static async from(response: Response): Promise<RunnerApiError> {
    const body = await response.json().catch(() => undefined) as Partial<ApiProblem> | undefined;
    const code = typeof body?.code === 'string' ? body.code : '';
    const title = typeof body?.title === 'string' ? body.title : (response.statusText || `HTTP ${response.status}`);
    const fields = Array.isArray(body?.fields) ? body.fields : [];
    return new RunnerApiError(response.status, code, title, fields);
  }
}

async function readJson<T>(url: string, signal?: AbortSignal, traceContext?: Context): Promise<T> {
  const parentCtx = traceContext ?? context.active();
  const response = await tracedFetch(url, signal ? { signal } : undefined, parentCtx);
  if (!response.ok) throw await RunnerApiError.from(response);
  return await response.json() as T;
}

async function sendJson<T>(
  url: string,
  method: 'POST' | 'PATCH' | 'DELETE',
  body: object | undefined,
  signal?: AbortSignal,
  traceContext?: Context,
): Promise<T> {
  const parentCtx = traceContext ?? context.active();
  const { csrfToken } = await readJson<ApiDto<'csrf'>>('/api/auth/csrf', signal, parentCtx);
  const headers: Record<string, string> = { 'X-CSRF-Token': csrfToken };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const init: RequestInit = { method, headers };
  if (body !== undefined) init.body = JSON.stringify(body);
  if (signal) init.signal = signal;
  const response = await tracedFetch(url, init, parentCtx);
  if (!response.ok) throw await RunnerApiError.from(response);
  if (response.status === 204) return undefined as T;
  return await response.json() as T;
}

export function readRunners(signal?: AbortSignal, traceContext?: Context): Promise<RunnersResponseDto> {
  return readJson<RunnersResponseDto>('/api/runners', signal, traceContext);
}

export function createRunnerPairing(signal?: AbortSignal): Promise<PairingCreatedDto> {
  return sendJson<PairingCreatedDto>('/api/runners/pairings', 'POST', {}, signal);
}

export function readRunnerPairing(pairingId: string, signal?: AbortSignal): Promise<PairingStatusDto> {
  return readJson<PairingStatusDto>(`/api/runners/pairings/${encodeURIComponent(pairingId)}`, signal);
}

export function cancelRunnerPairing(pairingId: string, signal?: AbortSignal): Promise<void> {
  return sendJson<void>(`/api/runners/pairings/${encodeURIComponent(pairingId)}`, 'DELETE', undefined, signal);
}

export function startRunnerCopilotGrant(runnerId: string, signal?: AbortSignal): Promise<FlowStart> {
  return sendJson<FlowStart>(`/api/runners/${encodeURIComponent(runnerId)}/copilot-grant`, 'POST', {}, signal);
}

export function readRunnerCopilotGrant(runnerId: string, flowId: string, signal?: AbortSignal): Promise<FlowStatus> {
  return readJson<FlowStatus>(
    `/api/runners/${encodeURIComponent(runnerId)}/copilot-grant/${encodeURIComponent(flowId)}`,
    signal,
  );
}

export function completeRunnerCopilotGrant(
  runnerId: string,
  flowId: string,
  signal?: AbortSignal,
): Promise<RunnerSummaryDto> {
  return sendJson<RunnerSummaryDto>(
    `/api/runners/${encodeURIComponent(runnerId)}/copilot-grant/${encodeURIComponent(flowId)}/complete`,
    'POST',
    {},
    signal,
  );
}

export function cancelRunnerCopilotGrant(runnerId: string, flowId: string, signal?: AbortSignal): Promise<void> {
  return sendJson<void>(
    `/api/runners/${encodeURIComponent(runnerId)}/copilot-grant/${encodeURIComponent(flowId)}`,
    'DELETE',
    undefined,
    signal,
  );
}

export function updateRunner(
  runnerId: string,
  body: UpdateRunnerBody,
  signal?: AbortSignal,
): Promise<RunnerSummaryDto> {
  return sendJson<RunnerSummaryDto>(`/api/runners/${encodeURIComponent(runnerId)}`, 'PATCH', body, signal);
}

export function unpairRunner(runnerId: string, signal?: AbortSignal): Promise<RunnerUnpairedDto> {
  return sendJson<RunnerUnpairedDto>(`/api/runners/${encodeURIComponent(runnerId)}`, 'DELETE', undefined, signal);
}

export function updateByocSettings(
  body: UpdateByocSettingsBody,
  signal?: AbortSignal,
): Promise<ByocSettingsDto> {
  return sendJson<ByocSettingsDto>('/api/settings/byoc', 'PATCH', body, signal);
}
