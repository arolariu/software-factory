import { context, type Context } from '@opentelemetry/api';
import { opaqueIdSegment } from '../../../shared/core/opaque-id.js';
import type { CopilotAccountsDto, CsrfDto } from '../../../shared/slices/identity/schemas.js';
import type { OperationAcceptedDto } from '../../../shared/slices/repositories/schemas.js';
import type { ByocQuestionDto, MergeRunDto, PlanDecisionDto, RunAcceptedDto, RunActionDto, RunDetailDto, RunOptionsDto, RunPullDto, RunPullFileDto, RunPullFileQueryDto, RunsDto, StartRunDto, TakeoverPreviewDto, TakeoverRunDto } from '../../../shared/slices/runs/schemas.js';
import { PortalReadError, readPortal } from '../../shell/http/client.js';
import type { RunLaunch } from './types.js';
import { workModeLabel } from './labels.js';

export type { RunLaunch };

const connectionPath = (connectionId: string) => `/api/connections/${encodeURIComponent(connectionId)}`;
const runPath = (runId: string) => `/api/runs/${encodeURIComponent(runId)}`;
const cleanRunId = new RegExp(`^${opaqueIdSegment}$`);

async function post<T>(
  url: string,
  body: unknown,
  signal: AbortSignal,
  traceContext?: Context,
  beforeDispatch?: () => void,
): Promise<T> {
  const parentCtx = traceContext ?? context.active();
  const { csrfToken } = await readPortal<CsrfDto>('/api/auth/csrf', signal, undefined, parentCtx);
  beforeDispatch?.();
  return readPortal<T>(
    url,
    signal,
    {
      method: 'POST',
      headers: { 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    parentCtx,
  );
}

/** Reads run options (`GET /api/connections/:id/run-options`) for `connectionId`. */
export function readRunOptions(
  connectionId: string,
  copilotAccountId: string | null,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<RunOptionsDto> {
  const parentCtx = traceContext ?? context.active();
  const query = copilotAccountId ? `?${new URLSearchParams({ copilotAccountId })}` : '';
  return readPortal(`${connectionPath(connectionId)}/run-options${query}`, signal, undefined, parentCtx);
}

/** Starts a new supervised team run (`POST /api/connections/:id/runs`). */
export function startRun(
  connectionId: string,
  input: StartRunDto,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<RunAcceptedDto> {
  return post(`${connectionPath(connectionId)}/runs`, input, signal, traceContext);
}

/** Validates that `runId` is a syntactically safe opaque identifier segment. */
export function safeRunId(runId: unknown): string | null {
  return typeof runId === 'string' && cleanRunId.test(runId) ? runId : null;
}

/** Extracts and validates `runId` from a `202 Accepted` start-run receipt. */
export function confirmedRunId(receipt: RunAcceptedDto): string {
  const runId = receipt.state === 'planning' ? safeRunId(receipt.runId) : null;
  if (!runId) throw new Error('Unconfirmed receipt');
  return runId;
}

type WorkMode = keyof RunOptionsDto['workModes'];
export const isWorkMode = (mode: string | undefined): mode is WorkMode =>
  mode === 'github_managed' || mode === 'factory_managed' || mode === 'byoc';

/** Selects the default online and engine-ready BYOC runner ID from `runners`. */
export function defaultByocRunnerId(runners: RunOptionsDto['byocRunners']): string | undefined {
  const ready = (runners ?? []).filter((runner) => runner.online && runner.engineAvailable);
  return (ready.find((runner) => runner.isDefault) ?? ready[0])?.id;
}

/** Formats a BYOC runner option label with link path, session capacity, and engine readiness. */
export function byocRunnerOptionLabel(
  runner: NonNullable<RunOptionsDto['byocRunners']>[number],
): string {
  const link = runner.linkPath ?? (runner.online ? 'direct' : 'offline');
  const tags = [
    runner.isDefault ? 'default' : null,
    link,
    `${runner.runningSessions}/${runner.capacity}`,
    runner.online && !runner.engineAvailable ? 'engine unavailable' : null,
  ].filter(Boolean);
  return `${runner.name} (${tags.join(' · ')})`;
}

/** Computes the one-click default {@link RunLaunch} configuration from `options`, or `undefined` when unavailable. */
export function defaultRunLaunch(options: RunOptionsDto): RunLaunch | undefined {
  if (!options.start.available || !options.copilotAccountId || !options.defaults) return undefined;
  const defaults = options.defaults;
  if (!isWorkMode(defaults.workMode) || !options.workModes[defaults.workMode]?.available) return undefined;
  if (defaults.workMode === 'github_managed') {
    return {
      copilotAccountId: options.copilotAccountId,
      workMode: defaults.workMode,
      planner: { model: defaults.planner.model },
      ...(defaults.merger && { merger: defaults.merger }),
    };
  }
  if (defaults.workMode === 'byoc') {
    const runnerId = defaultByocRunnerId(options.byocRunners);
    if (!runnerId) return undefined;
    return { copilotAccountId: options.copilotAccountId, ...defaults, runnerId };
  }
  return { copilotAccountId: options.copilotAccountId, ...defaults };
}

/** Builds a custom {@link RunLaunch} payload from dialog overrides (`plannerModel`, `customInstructions`, `workModeOverride`, `runnerIdOverride`). */
export function customRunLaunch(
  options: RunOptionsDto,
  plannerModel: string,
  customInstructions: string,
  workModeOverride?: WorkMode,
  runnerIdOverride?: string,
): RunLaunch | undefined {
  if (!options.start.available || !options.copilotAccountId || !options.defaults) return undefined;
  const defaults = options.defaults;
  const workMode = workModeOverride ?? defaults.workMode;
  if (!isWorkMode(workMode) || !options.workModes[workMode]?.available) return undefined;
  const selected = options.models.items.find(
    (model) => model.id === plannerModel && model.workModes.includes(workMode),
  );
  if (!selected) return undefined;
  const instructions = customInstructions.trim();
  const supports = (id: string) =>
    options.models.items.some((model) => model.id === id && model.workModes.includes(workMode));
  if (workMode === 'github_managed') {
    const merger =
      defaults.merger && (defaults.merger.model === 'auto' || supports(defaults.merger.model))
        ? defaults.merger
        : undefined;
    return {
      copilotAccountId: options.copilotAccountId,
      workMode,
      planner: { model: selected.id },
      ...(merger && { merger }),
      ...(instructions && { customInstructions: instructions }),
    };
  }
  let runnerId: string | undefined;
  if (workMode === 'byoc') {
    const candidateId = runnerIdOverride ?? defaultByocRunnerId(options.byocRunners);
    const runner = (options.byocRunners ?? []).find(
      (entry) => entry.id === candidateId && entry.online && entry.engineAvailable,
    );
    if (!runner) return undefined;
    runnerId = runner.id;
  }
  const effort = defaults.planner.reasoningEffort;
  const planner =
    effort && selected.supportedEfforts.includes(effort)
      ? { model: selected.id, reasoningEffort: effort }
      : { model: selected.id };
  const implementer = supports(defaults.implementer.model) ? defaults.implementer : { model: selected.id };
  const reviewer = supports(defaults.reviewer.model) ? defaults.reviewer : { model: selected.id };
  const merger = defaults.merger
    ? supports(defaults.merger.model)
      ? defaults.merger
      : { model: selected.id }
    : undefined;
  return {
    copilotAccountId: options.copilotAccountId,
    workMode,
    ...(runnerId && { runnerId }),
    planner,
    implementer,
    reviewer,
    ...(merger && { merger }),
    ...(instructions && { customInstructions: instructions }),
  };
}

export function launchFacts(input: RunLaunch, options: RunOptionsDto): readonly { label: string; value: string }[] {
  const describe = (choice: RunLaunch['planner']) => choice
    ? choice.model + (choice.reasoningEffort ? ` (${choice.reasoningEffort} effort)` : '') : 'Not specified';
  const facts = [
    { label: 'Runtime', value: isWorkMode(input.workMode) ? workModeLabel[input.workMode] : input.workMode },
    { label: 'Planner', value: describe(input.planner) },
  ];
  const runner = options.byocRunners?.find((item) => item.id === input.runnerId);
  if (runner) facts.push({ label: 'Runner', value: runner.name });
  for (const [role, label] of [['implementer', 'Implementer'], ['reviewer', 'Reviewer'], ['merger', 'Conflict resolution']] as const) {
    const choice = input[role];
    const saved = options.defaults?.[role];
    if (!choice || choice.model === 'auto') {
      facts.push({ label, value: input.implementer ? `${input.implementer.model} (implementer fallback)` : 'GitHub Auto (provider-controlled)' });
    } else {
      const fallback = saved && !options.models.items.some((model) => model.id === saved.model && model.workModes.includes(input.workMode));
      const source = choice.model === saved?.model ? 'default' : fallback && choice.model === input.planner?.model ? 'planner fallback' : 'configured';
      facts.push({ label, value: `${describe(choice)} · ${source}` });
    }
  }
  return facts;
}

/** Lists active runs for `connectionId` (`GET /api/connections/:id/runs?state=active`). */
export function readRuns(
  connectionId: string,
  cursor: string | null,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<RunsDto> {
  const parentCtx = traceContext ?? context.active();
  const query = new URLSearchParams({ state: 'active' });
  if (cursor) query.set('cursor', cursor);
  return readPortal(`${connectionPath(connectionId)}/runs?${query}`, signal, undefined, parentCtx);
}

/** Reads full detail for `runId` (`GET /api/runs/:id`). */
export function readRun(
  runId: string,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<RunDetailDto> {
  const parentCtx = traceContext ?? context.active();
  return readPortal(runPath(runId), signal, undefined, parentCtx);
}

/** Triggers a live status refresh for `runId` (`POST /api/runs/:id/refresh`). */
export function refreshRun(
  runId: string,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<RunDetailDto> {
  return post(`${runPath(runId)}/refresh`, {}, signal, traceContext);
}

/** Reads live GitHub pull-request status, files, checks, and plan docs (`GET /api/runs/:id/pull`). */
export function readRunPull(
  runId: string,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<RunPullDto> {
  const parentCtx = traceContext ?? context.active();
  return readPortal(`${runPath(runId)}/pull`, signal, undefined, parentCtx);
}

/** Reads a single revision-verified PR file source and patch preview (`GET /api/runs/:id/pull/file`). */
export function readRunPullFile(
  runId: string,
  input: RunPullFileQueryDto,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<RunPullFileDto> {
  const parentCtx = traceContext ?? context.active();
  const { headSha, baseSnapshot, fileId, fileProof } = input;
  return readPortal(
    `${runPath(runId)}/pull/file?${new URLSearchParams({ headSha, baseSnapshot, fileId, fileProof })}`,
    signal,
    undefined,
    parentCtx,
  );
}

/** Merges a run's pull request (`POST /api/runs/:id/merge`) bound to `input.expectedHeadSha`. */
export function mergeRun(
  runId: string,
  input: MergeRunDto,
  signal: AbortSignal,
  traceContext?: Context,
  beforeDispatch?: () => void,
): Promise<RunDetailDto> {
  return post(`${runPath(runId)}/merge`, input, signal, traceContext, beforeDispatch);
}

/** Submits a plan decision (`approve`, `request_changes`, or `reject`) (`POST /api/runs/:id/plan-decisions`). */
export function decidePlan(
  runId: string,
  input: PlanDecisionDto,
  signal: AbortSignal,
  traceContext?: Context,
  beforeDispatch?: () => void,
): Promise<OperationAcceptedDto> {
  return post(`${runPath(runId)}/plan-decisions`, input, signal, traceContext, beforeDispatch);
}

/** Submits a run or piece recovery action (`POST /api/runs/:id/actions`). */
export function runAction(
  runId: string,
  input: RunActionDto,
  signal: AbortSignal,
  traceContext?: Context,
  beforeDispatch?: () => void,
): Promise<OperationAcceptedDto> {
  return post(`${runPath(runId)}/actions`, input, signal, traceContext, beforeDispatch);
}

/** Requests a stop, allowing a reviewed batch to reject stale consent after the CSRF read. */
export function stopRun(
  runId: string,
  signal: AbortSignal,
  traceContext?: Context,
  beforeDispatch?: () => void,
): Promise<OperationAcceptedDto> {
  return post(`${runPath(runId)}/stop`, { confirmed: true }, signal, traceContext, beforeDispatch);
}

/** Sends an owner answer to an open BYOC runner question (`POST /api/runs/:id/questions/:questionId/answer`). */
export function answerRunQuestion(
  runId: string,
  questionId: string,
  answer: string,
  signal: AbortSignal,
  traceContext?: Context,
  beforeDispatch?: () => void,
): Promise<ByocQuestionDto> {
  return post(
    `${runPath(runId)}/questions/${encodeURIComponent(questionId)}/answer`,
    { answer },
    signal,
    traceContext,
    beforeDispatch,
  );
}

/** Reads connected Copilot accounts (`GET /api/copilot/accounts`). */
export function readCopilotAccounts(
  signal: AbortSignal,
  traceContext?: Context,
): Promise<CopilotAccountsDto> {
  const parentCtx = traceContext ?? context.active();
  return readPortal('/api/copilot/accounts', signal, undefined, parentCtx);
}

/** Reads cross-device takeover preview metadata (`GET /api/runs/:id/takeover-preview`). */
export function readTakeoverPreview(
  runId: string,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<TakeoverPreviewDto> {
  const parentCtx = traceContext ?? context.active();
  return readPortal(`${runPath(runId)}/takeover-preview`, signal, undefined, parentCtx);
}

/** Claims or stops a mirrored cross-device run (`POST /api/runs/:id/takeover`). */
export function takeoverRun(
  runId: string,
  input: TakeoverRunDto,
  signal: AbortSignal,
  traceContext?: Context,
  beforeDispatch?: () => void,
): Promise<RunDetailDto> {
  return post(`${runPath(runId)}/takeover`, input, signal, traceContext, beforeDispatch);
}

/** Stops a mirrored remote run via `takeover` with `intent: 'stop'`. */
export async function stopRemoteRun(
  remoteRunId: string,
  signal: AbortSignal,
  traceContext?: Context,
  beforeDispatch?: (preview: TakeoverPreviewDto) => void,
): Promise<RunDetailDto> {
  const parentCtx = traceContext ?? context.active();
  const [preview, accounts] = await Promise.all([
    readTakeoverPreview(remoteRunId, signal, parentCtx),
    readCopilotAccounts(signal, parentCtx),
  ]);
  beforeDispatch?.(preview);
  const connected = accounts.items.filter((item) => item.state === 'connected');
  const copilotAccountId =
    connected.find((item) => item.id === accounts.defaultAccountId)?.id ?? connected[0]?.id;
  if (!copilotAccountId) throw new PortalReadError('COPILOT_ACCOUNT_REQUIRED', 409);
  return takeoverRun(
    remoteRunId,
    {
      requestId: crypto.randomUUID(),
      expectedEpoch: preview.epoch,
      copilotAccountId,
      intent: 'stop',
    },
    signal,
    parentCtx,
    () => beforeDispatch?.(preview),
  );
}
