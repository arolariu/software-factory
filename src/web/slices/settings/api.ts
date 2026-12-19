import { context, type Context } from '@opentelemetry/api';
import type { AuthorizationIntent, CopilotAccountsDto, CopilotCatalogDto, CsrfDto } from '../../../shared/slices/identity/schemas.js';
import type { ConnectionsDto } from '../../../shared/slices/repositories/schemas.js';
import {
  DEFAULT_FACTORY_MANAGED_CONCURRENT,
  MAX_FACTORY_MANAGED_CONCURRENT,
  MIN_FACTORY_MANAGED_CONCURRENT,
} from '../../../shared/slices/settings/constants.js';
import type {
  FlowStatus,
  InstanceSettings,
  SetupStatus,
  UpdateInstanceSettings,
} from '../../../shared/slices/settings/schemas.js';
import { accessProblem, readOwner, readPortal } from '../../shell/http/client.js';
import { resolveRead, type Outcome } from '../../shell/http/pending.js';
import { supersedeGet } from '../../shell/http/shared-get.js';
import type { SessionReads } from '../../shell/session.js';
import { trackAction } from '../../shell/telemetry/actions.js';
import { tracedFetch } from '../../shell/telemetry/fetch.js';
import { readRunners } from '../runners/api.js';
import { MANAGEMENT_TELEMETRY_COMPONENT } from './constants.js';
import type { ArtifactBranchAction, DeviceApprovalFlow, RunDefaults, SettingsSnapshot } from './types.js';

export async function readSettings(session: SessionReads, signal: AbortSignal): Promise<SettingsSnapshot> {
  signal.throwIfAborted();
  const initial = session.takeBootstrap();
  const unavailable: string[] = [];
  function part<T>(label: string, result: Outcome<T>) {
    if (result.ok) return result.value;
    unavailable.push(label);
    return undefined;
  }
  const setup = part('setup status', await resolveRead(fetchSetupStatus, signal));
  const flow = setup?.signInAvailable
    ? part('device approval', await resolveRead(fetchActiveDeviceFlow, signal))?.flow ?? undefined
    : undefined;
  const base = { setup, flow, unavailable };
  signal.throwIfAborted();
  // A confirmed logout retires the layout before navigating back to Settings.
  if (session.owner.signal.aborted) return { ...base, owner: null };
  const owner = part('owner account', await (initial?.owner ?? resolveRead(session.owner.read, signal)));
  if (owner === undefined) return { ...base, owner };
  if (!initial) {
    const previous = await session.owner.result;
    if (!previous.ok || previous.value?.user.id !== owner?.user.id) {
      // Let the layout retire the old owner's drafts before showing another owner's data.
      return owner ? { ...base, owner: undefined, refreshSession: true } : { ...base, owner, expired: true };
    }
  }
  if (!owner) return { ...base, owner };
  signal.throwIfAborted();
  const instance = await resolveRead(fetchInstanceSettings, signal);
  if (!instance.ok && accessProblem(instance.error) === 'AUTH_REQUIRED') {
    return { ...base, owner: null, expired: true };
  }
  const settings = part('instance settings', instance);
  if (!settings) return { ...base, owner: undefined };
  signal.throwIfAborted();
  const runners = resolveRead(readRunners, signal);
  const [connections, accounts, defaults] = await Promise.all([
    initial?.connections ?? resolveRead(session.connections.read, signal),
    settings.copilotEnabled ? initial?.accounts ?? resolveRead(session.accounts.read, signal) : undefined,
    settings.copilotEnabled ? resolveRead(fetchRunDefaults, signal) : undefined,
  ]);
  const snapshot = { ...base, owner, settings, runners, connections: part('repository connections', connections)?.items };
  if (!accounts || !defaults) return snapshot;
  return { ...snapshot, accounts: part('Copilot accounts', accounts), defaults };
}

/**
 * Performs a traced JSON GET/request against `url`, throwing on non-2xx responses
 * and returning `undefined` on `204 No Content`.
 */
export async function readSettingsJson<T>(
  url: string,
  signal: AbortSignal,
  init?: RequestInit,
  traceContext?: Context,
): Promise<T> {
  const response = await tracedFetch(url, { ...init, signal }, traceContext ?? context.active());
  if (!response.ok) throw new Error(`Factory request failed (${response.status}).`);
  return response.status === 204 ? (undefined as T) : ((await response.json()) as T);
}

async function csrfHeaders(signal: AbortSignal, traceContext: Context) {
  const { csrfToken } = await readSettingsJson<CsrfDto>('/api/auth/csrf', signal, undefined, traceContext);
  return { 'X-CSRF-Token': csrfToken };
}

/**
 * Fetches `/api/auth/csrf` and performs a CSRF-authenticated JSON mutation against `path`.
 */
export async function mutateSettingsJson<T>(
  path: string,
  method: string,
  signal: AbortSignal,
  payload?: object,
  traceContext?: Context,
): Promise<T> {
  const parentCtx = traceContext ?? context.active();
  const headers = await csrfHeaders(signal, parentCtx);
  return readSettingsJson<T>(
    path,
    signal,
    {
      method,
      headers: {
        ...headers,
        ...(payload && { 'Content-Type': 'application/json' }),
      },
      ...(payload && { body: JSON.stringify(payload) }),
    },
    parentCtx,
  );
}

/** Reads `GET /api/setup/status`. */
export const fetchSetupStatus = (signal: AbortSignal, traceContext?: Context) =>
  readSettingsJson<SetupStatus>('/api/setup/status', signal, undefined, traceContext);

/** Submits a single-use pairing code to `POST /api/setup/pair`. */
export const submitSetupPairCode = (code: string, signal: AbortSignal, traceContext?: Context) =>
  mutateSettingsJson<void>('/api/setup/pair', 'POST', signal, { code }, traceContext);

/** Reads any active GitHub device flow for the current session (`GET /api/authorization/flows`). */
export const fetchActiveDeviceFlow = (signal: AbortSignal, traceContext?: Context) =>
  readSettingsJson<{ flow: DeviceApprovalFlow | null }>(
    '/api/authorization/flows',
    signal,
    undefined,
    traceContext,
  );

/** Starts a new GitHub device authorization flow (`POST /api/authorization/flows`). */
export const startDeviceAuthorizationFlow = (
  intent: AuthorizationIntent,
  signal: AbortSignal,
  traceContext?: Context,
) =>
  mutateSettingsJson<DeviceApprovalFlow>(
    '/api/authorization/flows',
    'POST',
    signal,
    intent,
    traceContext,
  );

/** Reads the status of a GitHub device authorization flow (`GET /api/authorization/flows/:id`). */
export const fetchDeviceFlowStatus = (
  flowId: string,
  signal: AbortSignal,
  traceContext?: Context,
) =>
  readSettingsJson<FlowStatus>(
    `/api/authorization/flows/${flowId}`,
    signal,
    undefined,
    traceContext,
  );

/** Completes a `ready` GitHub device authorization flow (`POST /api/authorization/flows/:id/complete`). */
export const completeDeviceAuthorizationFlow = (
  flowId: string,
  signal: AbortSignal,
  traceContext?: Context,
) =>
  mutateSettingsJson<void>(
    `/api/authorization/flows/${flowId}/complete`,
    'POST',
    signal,
    undefined,
    traceContext,
  );

/** Cancels an active GitHub device authorization flow (`DELETE /api/authorization/flows/:id`). */
export const cancelDeviceAuthorizationFlow = (
  flowId: string,
  signal: AbortSignal,
  traceContext?: Context,
) =>
  mutateSettingsJson<void>(
    `/api/authorization/flows/${flowId}`,
    'DELETE',
    signal,
    undefined,
    traceContext,
  );

/** Reads `GET /api/settings/instance`. */
export const fetchInstanceSettings = (signal: AbortSignal, traceContext?: Context) =>
  readPortal<InstanceSettings>('/api/settings/instance', signal, undefined, traceContext);

/** Updates `PUT /api/settings/instance`. */
export const saveInstanceSettings = (
  payload: UpdateInstanceSettings,
  signal: AbortSignal,
  traceContext?: Context,
) =>
  mutateSettingsJson<InstanceSettings>(
    '/api/settings/instance',
    'PUT',
    signal,
    payload,
    traceContext,
  );

/** Reads connected repositories (`GET /api/connections`). */
export const fetchConnections = (signal: AbortSignal, traceContext?: Context) =>
  readSettingsJson<ConnectionsDto>('/api/connections', signal, undefined, traceContext);

/** Revokes authorization only if the review still holds after obtaining CSRF. */
export async function revokeConnectionAuthorization(
  connectionId: string,
  signal: AbortSignal,
  isCurrent: () => boolean,
  traceContext: Context = context.active(),
): Promise<boolean> {
  const headers = await csrfHeaders(signal, traceContext);
  if (signal.aborted || !isCurrent()) return false;
  await readSettingsJson<void>(
    `/api/connections/${encodeURIComponent(connectionId)}/authorization`,
    signal,
    { method: 'DELETE', headers },
    traceContext,
  );
  return true;
}

/** Triggers an artifact-branch lifecycle action (`POST /api/connections/:id/artifacts/branch/:action`). */
export const triggerArtifactBranchAction = (
  connectionId: string,
  action: ArtifactBranchAction,
  signal: AbortSignal,
  traceContext?: Context,
) =>
  mutateSettingsJson<void>(
    `/api/connections/${encodeURIComponent(connectionId)}/artifacts/branch/${action}`,
    'POST',
    signal,
    undefined,
    traceContext,
  );

/** Reads linked Copilot accounts (`GET /api/copilot/accounts`). */
export const fetchCopilotAccounts = (signal: AbortSignal, traceContext?: Context) =>
  readSettingsJson<CopilotAccountsDto>(
    '/api/copilot/accounts',
    signal,
    undefined,
    traceContext,
  );

/** Updates the default Copilot account (`PUT /api/copilot/accounts/default`). */
export const saveDefaultCopilotAccount = (
  accountId: string | null,
  signal: AbortSignal,
  traceContext?: Context,
) =>
  mutateSettingsJson<void>(
    '/api/copilot/accounts/default',
    'PUT',
    signal,
    { accountId },
    traceContext,
  );

/** Inspects models and quota for a Copilot account (`POST /api/copilot/accounts/:id/catalog`). */
export const inspectCopilotAccountCatalog = (
  accountId: string,
  signal: AbortSignal,
  traceContext?: Context,
) =>
  mutateSettingsJson<CopilotCatalogDto>(
    `/api/copilot/accounts/${encodeURIComponent(accountId)}/catalog`,
    'POST',
    signal,
    undefined,
    traceContext,
  );

/**
 * Reads `GET /api/copilot/run-defaults`, returning `'unsupported'` when `409` indicates
 * team runs are unavailable on this instance.
 */
export async function fetchRunDefaults(
  signal: AbortSignal,
  traceContext?: Context,
): Promise<RunDefaults | 'unsupported'> {
  const response = await tracedFetch(
    '/api/copilot/run-defaults',
    { signal },
    traceContext ?? context.active(),
  );
  if (response.status === 409) return 'unsupported';
  if (!response.ok) throw new Error(`Factory request failed (${response.status}).`);
  return (await response.json()) as RunDefaults;
}

/** Saves `PUT /api/copilot/run-defaults`. */
export const saveRunDefaultsRequest = (
  payload: {
    workMode: string | null;
    plannerModel: string | null;
    implementerModel: string | null;
    reviewerModel: string | null;
    mergerModel: string | null;
  },
  signal: AbortSignal,
  traceContext?: Context,
) =>
  mutateSettingsJson<RunDefaults>(
    '/api/copilot/run-defaults',
    'PUT',
    signal,
    payload,
    traceContext,
  );

/** Submits a pairing code inside a `ui.action.auth.setup_pair` telemetry span. */
export const pairBrowserAction = (code: string, signal: AbortSignal) =>
  trackAction(
    'ui.action.auth.setup_pair',
    { 'ui.component': MANAGEMENT_TELEMETRY_COMPONENT },
    () => submitSetupPairCode(code, signal),
  );

/** Starts a GitHub device authorization flow inside `ui.action.auth.device_flow_start`. */
export function startDeviceFlowAction(intent: AuthorizationIntent, signal: AbortSignal) {
  const attrs: Record<string, string | number | boolean> = {
    'ui.component': MANAGEMENT_TELEMETRY_COMPONENT,
    'auth.provider': 'github',
    'operation.name': intent.intent,
  };
  if ('connectionId' in intent && intent.connectionId) attrs['connection.id'] = intent.connectionId;
  return trackAction('ui.action.auth.device_flow_start', attrs, (ctx) =>
    startDeviceAuthorizationFlow(intent, signal, ctx),
  );
}

/** Checks and completes a `ready` GitHub device flow inside `ui.action.auth.device_flow_complete`. */
export const checkDeviceFlowAction = (
  flowId: string,
  signal: AbortSignal,
  onReady: (ctx: Context) => Promise<void>,
  onState?: (state: FlowStatus['state']) => void,
) =>
  trackAction(
    'ui.action.auth.device_flow_complete',
    { 'ui.component': MANAGEMENT_TELEMETRY_COMPONENT, 'flow.id': flowId },
    async (ctx) => {
      const { state } = await fetchDeviceFlowStatus(flowId, signal, ctx);
      onState?.(state);
      if (state === 'ready') {
        await completeDeviceAuthorizationFlow(flowId, signal, ctx);
        await onReady(ctx);
      }
      return state;
    },
  );

/** Cancels a GitHub device flow inside `ui.action.auth.device_flow_cancel`. */
export const cancelDeviceFlowAction = (
  flowId: string,
  signal: AbortSignal,
  afterCancel: (ctx: Context) => Promise<void>,
) =>
  trackAction(
    'ui.action.auth.device_flow_cancel',
    { 'ui.component': MANAGEMENT_TELEMETRY_COMPONENT, 'flow.id': flowId },
    async (ctx) => {
      await cancelDeviceAuthorizationFlow(flowId, signal, ctx);
      await afterCancel(ctx);
    },
  );

/** Toggles `repositoryEnabled` on `/api/settings/instance` inside `ui.action.settings.save_instance`. */
export const toggleRepositoryPolicyAction = (previous: InstanceSettings, signal: AbortSignal) =>
  trackAction(
    'ui.action.settings.save_instance',
    {
      'ui.component': MANAGEMENT_TELEMETRY_COMPONENT,
      'operation.name': 'toggle_repository_auth',
    },
    (ctx) =>
      saveInstanceSettings(
        { version: previous.version, repositoryEnabled: !previous.repositoryEnabled },
        signal,
        ctx,
      ),
  );

/** Saves team-run policy, visual evidence, concurrency, and device label inside `ui.action.settings.save_instance`. */
export function saveTeamRunsAction(
  previous: InstanceSettings,
  draft: {
    teamRuns: InstanceSettings['teamRuns'];
    visualEvidenceEnabled: boolean;
    factoryManagedMaxConcurrent: number;
    deviceLabel: string;
  },
  signal: AbortSignal,
) {
  return trackAction(
    'ui.action.settings.save_instance',
    { 'ui.component': MANAGEMENT_TELEMETRY_COMPONENT, 'operation.name': 'team_runs' },
    (ctx) => {
      const trimmedDeviceLabel = draft.deviceLabel.trim();
      const clampedConcurrency = Math.min(
        MAX_FACTORY_MANAGED_CONCURRENT,
        Math.max(
          MIN_FACTORY_MANAGED_CONCURRENT,
          Math.round(Number(draft.factoryManagedMaxConcurrent) || DEFAULT_FACTORY_MANAGED_CONCURRENT),
        ),
      );
      return saveInstanceSettings(
        {
          version: previous.version,
          repositoryEnabled: previous.repositoryEnabled,
          teamRuns: draft.teamRuns,
          visualEvidenceEnabled: draft.visualEvidenceEnabled,
          factoryManagedMaxConcurrent: clampedConcurrency,
          ...(trimmedDeviceLabel && trimmedDeviceLabel !== previous.deviceLabel
            ? { deviceLabel: trimmedDeviceLabel }
            : {}),
        },
        signal,
        ctx,
      );
    },
  );
}

/** Inspects a Copilot account's model catalog and quota inside `ui.action.settings.check_copilot_catalog`. */
export const inspectCatalogAction = (accountId: string, signal: AbortSignal) =>
  trackAction(
    'ui.action.settings.check_copilot_catalog',
    { 'ui.component': MANAGEMENT_TELEMETRY_COMPONENT },
    (ctx) => inspectCopilotAccountCatalog(accountId, signal, ctx),
  );

/** Updates the default Copilot account inside `ui.action.settings.set_default_copilot`. */
export const setDefaultCopilotAction = (accountId: string | null, signal: AbortSignal) =>
  trackAction(
    'ui.action.settings.set_default_copilot',
    { 'ui.component': MANAGEMENT_TELEMETRY_COMPONENT },
    (ctx) => saveDefaultCopilotAccount(accountId, signal, ctx),
  );

/** Saves default work mode and phase models inside `ui.action.settings.save_run_defaults`. */
export const saveRunDefaultsAction = (
  draft: {
    workMode: string;
    plannerModel: string;
    implementerModel: string;
    reviewerModel: string;
    mergerModel: string;
  },
  signal: AbortSignal,
) =>
  trackAction(
    'ui.action.settings.save_run_defaults',
    {
      'ui.component': MANAGEMENT_TELEMETRY_COMPONENT,
      ...(draft.workMode ? { 'run.mode': draft.workMode } : {}),
    },
    (ctx) =>
      saveRunDefaultsRequest(
        {
          workMode: draft.workMode || null,
          plannerModel: draft.plannerModel || null,
          implementerModel: draft.implementerModel || null,
          reviewerModel: draft.reviewerModel || null,
          mergerModel: draft.mergerModel || null,
        },
        signal,
        ctx,
      ),
  );

/** Disconnects a repository connection inside `ui.action.settings.disconnect_repo`. */
export const disconnectRepositoryAction = (
  connectionId: string,
  signal: AbortSignal,
  review: {
    ownerId: string;
    isCurrent(): boolean;
    onConnections(items: ConnectionsDto['items']): void;
    afterDisconnect(): Promise<void>;
  },
) =>
  trackAction(
    'ui.action.settings.disconnect_repo',
    { 'ui.component': MANAGEMENT_TELEMETRY_COMPONENT, 'connection.id': connectionId },
    async (ctx) => {
      // Revalidation must not join layout or provisioning reads started before consent.
      supersedeGet('/api/me');
      const owner = await readOwner(signal, ctx);
      if (signal.aborted || owner?.user.id !== review.ownerId || !review.isCurrent()) return false;
      supersedeGet('/api/connections');
      const { items } = await fetchConnections(signal, ctx);
      if (signal.aborted || !review.isCurrent()) return false;
      if (!Array.isArray(items)) throw new Error('Invalid repository list');
      review.onConnections(items);
      if (!review.isCurrent()) return false;
      const revoked = await revokeConnectionAuthorization(connectionId, signal, review.isCurrent, ctx);
      if (revoked) await review.afterDisconnect();
      return revoked;
    },
  );

/** Runs an artifact-branch lifecycle action and refreshes `/api/connections` in `finally`. */
export function runArtifactBranchLifecycleAction(
  connectionId: string,
  action: ArtifactBranchAction,
  signal: AbortSignal,
  onConnections: (items: ConnectionsDto['items']) => void,
) {
  const actionName =
    action === 'acknowledge-drift'
      ? 'ui.action.artifact_branch.acknowledge_drift'
      : `ui.action.artifact_branch.${action}`;
  return trackAction(
    actionName,
    { 'ui.component': MANAGEMENT_TELEMETRY_COMPONENT, 'connection.id': connectionId },
    async (ctx) => {
      try {
        await triggerArtifactBranchAction(connectionId, action, signal, ctx);
      } finally {
        try {
          onConnections((await fetchConnections(signal, ctx)).items);
        } catch {
          // Keep original action error surfaced by caller.
        }
      }
    },
  );
}
