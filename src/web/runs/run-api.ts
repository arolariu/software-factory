import { context, type Context } from '@opentelemetry/api';
import type { ApiDto } from '../../shared/api/schemas.js';
import { opaqueIdSegment } from '../../shared/api/opaque-id.js';
import { PortalReadError, readPortal } from '../portal-read.js';

const connectionPath = (connectionId: string) => `/api/connections/${encodeURIComponent(connectionId)}`;
const runPath = (runId: string) => `/api/runs/${encodeURIComponent(runId)}`;
export type RunLaunch = Omit<ApiDto<'startRun'>, 'startRequestId' | 'workItemKey'>;
const cleanRunId = new RegExp(`^${opaqueIdSegment}$`);

async function post<T>(url: string, body: unknown, signal: AbortSignal, traceContext?: Context): Promise<T> {
  const parentCtx = traceContext ?? context.active();
  const { csrfToken } = await readPortal<ApiDto<'csrf'>>('/api/auth/csrf', signal, undefined, parentCtx);
  return readPortal<T>(url, signal, {
    method: 'POST', headers: { 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }, parentCtx);
}

export function readRunOptions(
  connectionId: string,
  copilotAccountId: string | null,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<ApiDto<'runOptions'>> {
  const query = copilotAccountId ? `?${new URLSearchParams({ copilotAccountId })}` : '';
  return readPortal(`${connectionPath(connectionId)}/run-options${query}`, signal, undefined, traceContext);
}

export function startRun(
  connectionId: string,
  input: ApiDto<'startRun'>,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<ApiDto<'runAccepted'>> {
  return post(`${connectionPath(connectionId)}/runs`, input, signal, traceContext);
}

export function safeRunId(runId: unknown): string | null {
  return typeof runId === 'string' && cleanRunId.test(runId) ? runId : null;
}

export function confirmedRunId(receipt: ApiDto<'runAccepted'>): string {
  const runId = receipt.state === 'planning' ? safeRunId(receipt.runId) : null;
  if (!runId) throw new Error('Unconfirmed receipt');
  return runId;
}

type WorkMode = keyof ApiDto<'runOptions'>['workModes'];
const isWorkMode = (mode: string | undefined): mode is WorkMode =>
  mode === 'github_managed' || mode === 'factory_managed';

export function defaultRunLaunch(options: ApiDto<'runOptions'>): RunLaunch | undefined {
  if (!options.start.available || !options.copilotAccountId || !options.defaults) return undefined;
  const defaults = options.defaults;
  if (!isWorkMode(defaults.workMode) || !options.workModes[defaults.workMode].available) return undefined;
  return defaults.workMode === 'github_managed'
    ? {
      copilotAccountId: options.copilotAccountId, workMode: defaults.workMode, planner: { model: defaults.planner.model },
      ...(defaults.merger && { merger: defaults.merger }),
    }
    : { copilotAccountId: options.copilotAccountId, ...defaults };
}

export function customRunLaunch(
  options: ApiDto<'runOptions'>,
  plannerModel: string,
  customInstructions: string,
  workModeOverride?: WorkMode,
): RunLaunch | undefined {
  if (!options.start.available || !options.copilotAccountId || !options.defaults) return undefined;
  const defaults = options.defaults;
  const workMode = workModeOverride ?? defaults.workMode;
  if (!isWorkMode(workMode) || !options.workModes[workMode].available) return undefined;
  const selected = options.models.items.find((model) => model.id === plannerModel && model.workModes.includes(workMode));
  if (!selected) return undefined;
  const instructions = customInstructions.trim();
  const supports = (id: string) => options.models.items.some((model) => model.id === id && model.workModes.includes(workMode));
  if (workMode === 'github_managed') {
    const merger = defaults.merger && (defaults.merger.model === 'auto' || supports(defaults.merger.model))
      ? defaults.merger : undefined;
    return {
      copilotAccountId: options.copilotAccountId, workMode, planner: { model: selected.id },
      ...(merger && { merger }),
      ...(instructions && { customInstructions: instructions }),
    };
  }
  const effort = defaults.planner.reasoningEffort;
  const planner = effort && selected.supportedEfforts.includes(effort)
    ? { model: selected.id, reasoningEffort: effort } : { model: selected.id };
  const implementer = supports(defaults.implementer.model) ? defaults.implementer : { model: selected.id };
  const reviewer = supports(defaults.reviewer.model) ? defaults.reviewer : { model: selected.id };
  const merger = defaults.merger
    ? (supports(defaults.merger.model) ? defaults.merger : { model: selected.id })
    : undefined;
  return {
    copilotAccountId: options.copilotAccountId, workMode, planner, implementer, reviewer,
    ...(merger && { merger }),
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

export function readRunPullFile(runId: string, input: ApiDto<'runPullFileQuery'>, signal: AbortSignal): Promise<ApiDto<'runPullFile'>> {
  const { headSha, baseSnapshot, fileId, fileProof } = input;
  return readPortal(`${runPath(runId)}/pull/file?${new URLSearchParams({ headSha, baseSnapshot, fileId, fileProof })}`, signal);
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

export function readCopilotAccounts(signal: AbortSignal, traceContext?: Context): Promise<ApiDto<'copilotAccounts'>> {
  return readPortal('/api/copilot/accounts', signal, undefined, traceContext);
}

export function readTakeoverPreview(
  runId: string,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<ApiDto<'takeoverPreview'>> {
  return readPortal(`${runPath(runId)}/takeover-preview`, signal, undefined, traceContext);
}

export function takeoverRun(
  runId: string,
  input: ApiDto<'takeoverRun'>,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<ApiDto<'runDetail'>> {
  return post(`${runPath(runId)}/takeover`, input, signal, traceContext);
}

export async function stopRemoteRun(
  remoteRunId: string,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<ApiDto<'runDetail'>> {
  const parentCtx = traceContext ?? context.active();
  const [preview, accounts] = await Promise.all([
    readTakeoverPreview(remoteRunId, signal, parentCtx),
    readCopilotAccounts(signal, parentCtx),
  ]);
  const connected = accounts.items.filter((item) => item.state === 'connected');
  const copilotAccountId = connected.find((item) => item.id === accounts.defaultAccountId)?.id ?? connected[0]?.id;
  if (!copilotAccountId) throw new PortalReadError('COPILOT_ACCOUNT_REQUIRED', 409);
  return takeoverRun(remoteRunId, {
    requestId: crypto.randomUUID(),
    expectedEpoch: preview.epoch,
    copilotAccountId,
    intent: 'stop',
  }, signal, parentCtx);
}
