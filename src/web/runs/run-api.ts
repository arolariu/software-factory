import type { ApiDto } from '../../shared/api/schemas.js';
import { opaqueIdSegment } from '../../shared/api/opaque-id.js';
import { PortalReadError, readPortal } from '../portal-read.js';

const connectionPath = (connectionId: string) => `/api/connections/${encodeURIComponent(connectionId)}`;
const runPath = (runId: string) => `/api/runs/${encodeURIComponent(runId)}`;
export type RunLaunch = Omit<ApiDto<'startRun'>, 'startRequestId' | 'workItemKey'>;
const cleanRunId = new RegExp(`^${opaqueIdSegment}$`);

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

export function safeRunId(runId: unknown): string | null {
  return typeof runId === 'string' && cleanRunId.test(runId) ? runId : null;
}

export function confirmedRunId(receipt: ApiDto<'runAccepted'>): string {
  const runId = receipt.state === 'planning' ? safeRunId(receipt.runId) : null;
  if (!runId) throw new Error('Unconfirmed receipt');
  return runId;
}

export function defaultRunLaunch(options: ApiDto<'runOptions'>): RunLaunch | undefined {
  if (!options.start.available || !options.copilotAccountId || !options.defaults) return undefined;
  const defaults = options.defaults;
  return defaults.workMode === 'github_managed'
    ? {
      copilotAccountId: options.copilotAccountId, workMode: defaults.workMode, planner: { model: defaults.planner.model },
      ...(defaults.merger && { merger: defaults.merger }),
    }
    : { copilotAccountId: options.copilotAccountId, ...defaults };
}

export function customRunLaunch(options: ApiDto<'runOptions'>, plannerModel: string, customInstructions: string): RunLaunch | undefined {
  const launch = defaultRunLaunch(options);
  if (!launch || !options.models.items.some((model) =>
    model.id === plannerModel && model.workModes.includes(options.defaults!.workMode))) return undefined;
  const instructions = customInstructions.trim();
  const reasoningEffort = launch.planner && 'reasoningEffort' in launch.planner ? launch.planner.reasoningEffort : undefined;
  return {
    ...launch,
    planner: { model: plannerModel, ...(reasoningEffort ? { reasoningEffort } : {}) },
    ...(instructions && { customInstructions: instructions }),
  };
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

export function stopRun(runId: string, signal: AbortSignal): Promise<ApiDto<'operationAccepted'>> {
  return post(`${runPath(runId)}/stop`, { confirmed: true }, signal);
}

export function readCopilotAccounts(signal: AbortSignal): Promise<ApiDto<'copilotAccounts'>> {
  return readPortal('/api/copilot/accounts', signal);
}

export function readTakeoverPreview(runId: string, signal: AbortSignal): Promise<ApiDto<'takeoverPreview'>> {
  return readPortal(`${runPath(runId)}/takeover-preview`, signal);
}

export function takeoverRun(runId: string, input: ApiDto<'takeoverRun'>, signal: AbortSignal): Promise<ApiDto<'runDetail'>> {
  return post(`${runPath(runId)}/takeover`, input, signal);
}

export async function stopRemoteRun(remoteRunId: string, signal: AbortSignal): Promise<ApiDto<'runDetail'>> {
  const [preview, accounts] = await Promise.all([
    readTakeoverPreview(remoteRunId, signal),
    readCopilotAccounts(signal),
  ]);
  const connected = accounts.items.filter((item) => item.state === 'connected');
  const copilotAccountId = connected.find((item) => item.id === accounts.defaultAccountId)?.id ?? connected[0]?.id;
  if (!copilotAccountId) throw new PortalReadError('COPILOT_ACCOUNT_REQUIRED', 409);
  return takeoverRun(remoteRunId, {
    requestId: crypto.randomUUID(),
    expectedEpoch: preview.epoch,
    copilotAccountId,
    intent: 'stop',
  }, signal);
}
