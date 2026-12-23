import { context, type Context } from '@opentelemetry/api';
import type { CsrfDto } from '../../../shared/slices/identity/schemas.js';
import type {
  CreateIssueDto,
  DraftedIssueDto,
  DraftedIssueFieldDto,
  DraftIssueDto,
  DraftIssueFieldDto,
  IssueCreatedDto,
  IssueCreateOptionsDto,
  IssueDetailDto,
  IssueRowDto,
} from '../../../shared/slices/issues/schemas.js';
import type { ConnectionItemDto, ConnectionsDto } from '../../../shared/slices/repositories/schemas.js';
import type { RunOptionsDto } from '../../../shared/slices/runs/schemas.js';
import type { AttachmentUploadResponse } from '../../../shared/slices/artifacts/attachments.js';
import {
  confirmedRunId,
  defaultRunLaunch,
  isWorkMode,
  readRunOptions,
  startRun,
  stopRemoteRun,
  stopRun,
  type RunLaunch as RunLaunchInput,
} from '../runs/api.js';
import type { CollisionGuard } from '../runs/stop-review.js';
import { accessProblem, PortalReadError, readPortal } from '../../shell/http/client.js';
import { trackAction } from '../../shell/telemetry/actions.js';
import { tracedFetch } from '../../shell/telemetry/fetch.js';
import { logUiEvent } from '../../shell/telemetry/logger.js';
import {
  loadMoreSnapshotPages,
  loadScopedSnapshots,
  splitScopeConnections,
  syncConnections,
  type SnapshotFailure,
  type SyncConnectionsResult,
  type SyncProgress,
  type TruncatedSnapshot,
} from '../../shell/queue/scope-sync.js';
import {
  BASE64_ENCODE_CHUNK_BYTES,
  COMPOSER_PROMPT_MAX_LENGTH,
  COMPOSER_WHOLE_DRAFT_MAX_LABELS,
} from './constants.js';
import { draftParts } from './edit-values.js';
import type {
  ComposerDraftField,
  IssuesData,
  IssueStateFilter,
  LocalCreateRequestId,
  PendingRunStart,
} from './types.js';

/** Encodes a `Uint8Array` into a base64 string in 32 KiB chunks without call-stack overflow. */
export function encodeBytesBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += BASE64_ENCODE_CHUNK_BYTES) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + BASE64_ENCODE_CHUNK_BYTES));
  }
  return btoa(binary);
}

/** Reads `GET /api/connections/:id/issues/:key` with optional query suffix (such as `?limit=1`). */
export function fetchIssueDetail(
  connectionId: string,
  issueKey: string,
  signal: AbortSignal,
  querySuffix = '',
): Promise<IssueDetailDto> {
  return readPortal<IssueDetailDto>(
    `/api/connections/${encodeURIComponent(connectionId)}/issues/${encodeURIComponent(issueKey)}${querySuffix}`,
    signal,
  );
}

/** Reads paginated repository label choices from `GET /api/connections/:id/issue-create-options`. */
export function fetchIssueCreateOptions(
  connectionId: string,
  page: number,
  signal: AbortSignal,
): Promise<IssueCreateOptionsDto> {
  return readPortal<IssueCreateOptionsDto>(
    `/api/connections/${encodeURIComponent(connectionId)}/issue-create-options${page > 1 ? `?page=${page}` : ''}`,
    signal,
  );
}

/** Acquires a CSRF token inside `traceContext` for subsequent state-changing requests. */
export function fetchCsrfToken(signal: AbortSignal, traceContext: Context): Promise<string> {
  return readPortal<CsrfDto>('/api/auth/csrf', signal, undefined, traceContext).then(
    ({ csrfToken }) => csrfToken,
  );
}

export async function changeLocalIssue(
  connectionId: string, detail: IssueDetailDto, expectedRevision: string, requestId: string,
  comment: string | null, signal: AbortSignal,
): Promise<IssueDetailDto> {
  const csrfToken = await fetchCsrfToken(signal, context.active());
  const key = detail.issue.key;
  const route = `/api/connections/${encodeURIComponent(connectionId)}/issues/${encodeURIComponent(key)}`;
  const response = await tracedFetch(`${route}/${comment === null ? 'close' : 'comments'}`, {
    method: 'POST', signal, headers: { 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ requestId, expectedRevision, ...(comment === null ? { confirmed: true } : { body: comment }) }),
  });
  if (!response.ok) throw await PortalReadError.from(response);
  if (comment !== null) return fetchIssueDetail(connectionId, key, signal);
  const closed: Pick<IssueDetailDto, 'issue'> = await response.json();
  return { ...detail, issue: closed.issue };
}

/** Posts a whole-work-item AI draft request to `POST /api/connections/:id/issues/draft`. */
export function postIssueDraftWithCsrf(
  connectionId: string,
  csrfToken: string,
  payload: DraftIssueDto,
  signal: AbortSignal,
  traceContext: Context,
): Promise<DraftedIssueDto> {
  return readPortal<DraftedIssueDto>(
    `/api/connections/${encodeURIComponent(connectionId)}/issues/draft`,
    signal,
    {
      method: 'POST',
      headers: { 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
    traceContext,
  );
}

/** Posts a single-field AI draft request to `POST /api/connections/:id/issues/draft-field`. */
export function postIssueFieldDraftWithCsrf(
  connectionId: string,
  csrfToken: string,
  payload: DraftIssueFieldDto,
  signal: AbortSignal,
  traceContext: Context,
): Promise<DraftedIssueFieldDto> {
  return readPortal<DraftedIssueFieldDto>(
    `/api/connections/${encodeURIComponent(connectionId)}/issues/draft-field`,
    signal,
    {
      method: 'POST',
      headers: { 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
    traceContext,
  );
}

/** Publishes a new work item via `POST /api/connections/:id/issues`. */
export async function postCreateIssue(
  connectionId: string,
  payload: CreateIssueDto,
  signal: AbortSignal,
  traceContext: Context,
): Promise<IssueCreatedDto> {
  const csrfToken = await fetchCsrfToken(signal, traceContext);
  return readPortal<IssueCreatedDto>(
    `/api/connections/${encodeURIComponent(connectionId)}/issues`,
    signal,
    {
      method: 'POST',
      headers: { 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
    traceContext,
  );
}

/** Uploads a base64-encoded screenshot attachment to `POST /api/connections/:id/attachments`. */
export function postAttachmentUploadWithCsrf(
  connectionId: string,
  csrfToken: string,
  payload: {
    requestId: string;
    batchId: string;
    displayName: string;
    mimeType: string;
    contentBase64: string;
  },
  signal: AbortSignal,
  traceContext: Context,
): Promise<AttachmentUploadResponse> {
  return readPortal<AttachmentUploadResponse>(
    `/api/connections/${encodeURIComponent(connectionId)}/attachments`,
    signal,
    {
      method: 'POST',
      headers: { 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
    traceContext,
  );
}

/** Rechecks an unsettled attachment effect via `POST /api/connections/:id/attachments/:key/recheck`. */
export function postAttachmentRecheckWithCsrf(
  connectionId: string,
  effectId: string,
  csrfToken: string,
  signal: AbortSignal,
  traceContext: Context,
): Promise<AttachmentUploadResponse> {
  return readPortal<AttachmentUploadResponse>(
    `/api/connections/${encodeURIComponent(connectionId)}/attachments/${encodeURIComponent(effectId)}/recheck`,
    signal,
    {
      method: 'POST',
      headers: { 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' },
      body: '{}',
    },
    traceContext,
  );
}

/** Cancels an unsettled attachment effect via `POST /api/connections/:id/attachments/:key/cancel`. */
export async function postAttachmentCancelWithCsrf(
  connectionId: string,
  effectId: string,
  csrfToken: string,
  signal: AbortSignal,
  traceContext: Context,
): Promise<void> {
  const response = await tracedFetch(
    `/api/connections/${encodeURIComponent(connectionId)}/attachments/${encodeURIComponent(effectId)}/cancel`,
    {
      method: 'POST',
      headers: { 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' },
      body: '{}',
      signal,
    },
    traceContext,
  );
  if (!response.ok) throw new Error('Cancel failed');
}

/** Abandons an unpublished composer attachment batch via `POST /api/connections/:id/attachments/batches/:key/abandon`. */
export async function postAbandonAttachmentBatch(
  connectionId: string,
  batchId: string,
  signal: AbortSignal,
  traceContext: Context,
): Promise<void> {
  const csrfToken = await fetchCsrfToken(signal, traceContext);
  const url = `/api/connections/${encodeURIComponent(connectionId)}/attachments/batches/${encodeURIComponent(batchId)}/abandon`;
  const response = await tracedFetch(
    url,
    {
      method: 'POST',
      headers: { 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' },
      signal,
      body: '{}',
    },
    traceContext,
  );
  if (!response.ok) throw new Error('Attachment batch discard was not confirmed.');
}

/** Executes a traced whole-draft AI request (`ui.action.draft.generate`) while checking `isCurrentRequest()`. */
export function runTracedWholeDraft(input: {
  connectionId: string;
  mode: 'generate' | 'enhance';
  prompt: string;
  title: string;
  body: string;
  labels: readonly string[];
  signal: AbortSignal;
  isCurrentRequest: () => boolean;
}): Promise<DraftedIssueDto | undefined> {
  const { connectionId, mode, prompt, title, body, labels, signal, isCurrentRequest } = input;
  return trackAction(
    'ui.action.draft.generate',
    {
      'ui.component': 'IssuesPage',
      'connection.id': connectionId,
      'operation.name': mode,
    },
    async (ctx) => {
      const csrfToken = await fetchCsrfToken(signal, ctx);
      if (!isCurrentRequest()) return undefined;
      const boundedLabels = labels.slice(0, COMPOSER_WHOLE_DRAFT_MAX_LABELS);
      const { included } = draftParts(body);
      const payload: DraftIssueDto = {
        mode,
        ...(prompt.trim() && { prompt: prompt.trim() }),
        ...(title.trim() && { title: title.trim() }),
        ...(included.trim() && { body: included.trim() }),
        ...(boundedLabels.length > 0 && { labels: boundedLabels }),
      };
      return postIssueDraftWithCsrf(connectionId, csrfToken, payload, signal, ctx);
    },
  );
}

/** Executes a traced single-field AI draft request (`ui.action.draft.enhance_field`). */
export function runTracedFieldDraft(input: {
  connectionId: string;
  field: ComposerDraftField;
  prompt: string;
  context: Omit<DraftIssueFieldDto, 'field' | 'prompt'>;
  labelPage: number;
  signal: AbortSignal;
}): Promise<DraftedIssueFieldDto> {
  const { connectionId, field, prompt, context, labelPage, signal } = input;
  const payload: DraftIssueFieldDto = {
    field,
    prompt: prompt.slice(0, COMPOSER_PROMPT_MAX_LENGTH),
    ...context,
    ...(field === 'labels' && { labelPage }),
  };
  return trackAction(
    'ui.action.draft.enhance_field',
    {
      'ui.component': 'IssuesPage',
      'connection.id': connectionId,
      'operation.name': field,
    },
    async (ctx) => {
      const csrfToken = await fetchCsrfToken(signal, ctx);
      signal.throwIfAborted();
      return postIssueFieldDraftWithCsrf(connectionId, csrfToken, payload, signal, ctx);
    },
  );
}

/** A definite refusal before a start request could be sent. */
export class UnavailableRunOffer extends Error {
  readonly reason: string;

  constructor(reason: string, options?: ErrorOptions) {
    super('Run options unavailable', options);
    this.reason = reason;
  }
}

function defaultIssueLaunch(options: RunOptionsDto): RunLaunchInput {
  const { start, defaults, models } = options;
  const mode = defaults && isWorkMode(defaults.workMode) ? options.workModes[defaults.workMode] : undefined;
  if (!start.available) throw new UnavailableRunOffer(start.reasonCode);
  if (!options.copilotAccountId) throw new UnavailableRunOffer('COPILOT_ACCOUNT_REQUIRED');
  if (mode && !mode.available) throw new UnavailableRunOffer(mode.reasonCode);
  if (!models.availability.available) throw new UnavailableRunOffer(models.availability.reasonCode);

  const launch = defaultRunLaunch(options);
  if (!launch) throw new UnavailableRunOffer('MODEL_UNAVAILABLE');
  const choices = [launch.planner, launch.implementer, launch.reviewer];
  if (launch.merger?.model !== 'auto') choices.push(launch.merger);
  if (choices.some((choice) => choice && !models.items.some(
    (model) => model.id === choice.model && model.workModes.includes(launch.workMode),
  ))) throw new UnavailableRunOffer('MODEL_UNAVAILABLE');
  return launch;
}

/** Resolve the default once. All sends of an admitted command use the same ID and launch inputs. */
export async function launchPendingIssueRun(
  pending: PendingRunStart,
  signal: AbortSignal,
  isCancelled: () => boolean,
  traceContext?: Context,
  onDispatch?: () => void,
): Promise<string | null> {
  const parentCtx = traceContext ?? context.active();
  const id = pending.connection.id;
  if (pending.issue.run !== null && !(pending.retry && pending.launch)) {
    // Repository options can explain a missing issue offer, never replace it.
    const options = await readRunOptions(id, {}, signal, parentCtx).catch((error: unknown) => {
      if (signal.aborted || accessProblem(error)) throw error;
      throw new UnavailableRunOffer('RUN_NOT_OFFERED', { cause: error });
    });
    throw new UnavailableRunOffer(options.start.available ? 'RUN_NOT_OFFERED' : options.start.reasonCode);
  }
  const launch = pending.launch ?? defaultIssueLaunch(
    await readRunOptions(id, pending.retry ? { refresh: '1' } : {}, signal, parentCtx),
  );
  if (isCancelled()) return null;
  // Bind the request ID to its exact payload before either the response or its receipt can be lost.
  pending.launch = launch;
  const receipt = await startRun(
    id,
    {
      startRequestId: pending.requestId, workItemKey: pending.issue.key, ...launch,
      ...(pending.connection.generation !== undefined && { expectedConnectionGeneration: pending.connection.generation }),
    },
    signal,
    parentCtx,
    () => {
      signal.throwIfAborted();
      if (isCancelled()) throw new DOMException('Run start retired', 'AbortError');
      onDispatch?.();
    },
  );
  if (isCancelled()) return null;
  return confirmedRunId(receipt);
}

/** Trace an explicit start or retry; the queue reports failures. */
export async function runTracedPendingStart(
  pending: PendingRunStart,
  execute: (traceContext: Context) => Promise<void>,
): Promise<void> {
  try {
    await trackAction(
      'ui.action.run.launch',
      {
        'ui.component': 'IssuesPage',
        'connection.id': pending.connection.id,
        ...(pending.launch ? { 'run.mode': pending.launch.workMode } : {}),
      },
      execute,
    );
  } catch {
    // The attempt has already been settled by the queue.
  }
}

/** Stops either the owned local run or the mirrored remote run in a duplicate-run collision. */
export async function stopCollidingIssueRun(
  kind: 'local' | 'remote',
  runId: string,
  signal: AbortSignal,
  beforeDispatch: CollisionGuard,
): Promise<string> {
  await trackAction(
    'ui.action.run.stop',
    {
      'ui.component': 'IssuesPage',
      'run.id': runId,
      'operation.name': `stop_${kind}`,
    },
    async (ctx) => {
      if (kind === 'local') await stopRun(runId, signal, ctx, beforeDispatch);
      else await stopRemoteRun(runId, signal, ctx, beforeDispatch);
    },
  );
  return kind === 'local' ? 'Stopping local run.' : 'Stopping remote run.';
}

/** Abandons an active composer attachment batch in the background, notifying on failure unless aborted. */
export function abandonAttachmentBatchInBackground(
  connectionId: string,
  batchId: string,
  signal: AbortSignal,
  onUnconfirmed: () => void,
): void {
  void trackAction(
    'ui.action.work.attachment_cancel',
    {
      'ui.component': 'IssuesPage',
      'connection.id': connectionId,
      'operation.name': 'abandon_batch',
    },
    (ctx) => postAbandonAttachmentBatch(connectionId, batchId, signal, ctx),
  ).catch(() => {
    if (!signal.aborted) onUnconfirmed();
  });
}

/** Publishes a composer work item inside the appropriate telemetry action (`issue_create` or `run.launch_custom`). */
export function runTracedIssueCreate(input: {
  connectionId: string;
  localCreateRequestId?: LocalCreateRequestId;
  title: string;
  body: string;
  labels: readonly string[];
  attachmentBatchId?: string;
  attachmentReceiptIds?: readonly string[];
  launch: RunLaunchInput | undefined;
  shouldStart: boolean;
  signal: AbortSignal;
  onCreateFailed: (error: unknown) => void;
  onCreated: (created: IssueCreatedDto, ctx: Context) => Promise<void>;
}): Promise<void> {
  const {
    connectionId,
    title,
    body,
    labels,
    attachmentBatchId,
    attachmentReceiptIds,
    launch,
    shouldStart,
    signal,
    onCreateFailed,
    onCreated,
  } = input;
  const actionName = launch ? 'ui.action.run.launch_custom' : 'ui.action.work.issue_create';
  const actionAttrs = {
    'ui.component': 'IssuesPage',
    'connection.id': connectionId,
    ...(launch ? { 'run.mode': launch.workMode } : {}),
    ...(shouldStart && !launch ? { 'operation.name': 'create_and_start' } : {}),
  };
  return trackAction(actionName, actionAttrs, async (ctx) => {
    let created: IssueCreatedDto;
    try {
      const payload: CreateIssueDto = { title };
      if (body.trim()) payload.body = body.trim();
      if (labels.length > 0) payload.labels = [...labels];
      if (attachmentBatchId && attachmentReceiptIds?.length) {
        payload.attachmentBatchId = attachmentBatchId;
        payload.attachmentReceiptIds = [...attachmentReceiptIds];
      }
      const request = input.localCreateRequestId
        ? { ...payload, requestId: input.localCreateRequestId(payload) }
        : payload;
      created = await postCreateIssue(connectionId, request, signal, ctx);
    } catch (error) {
      onCreateFailed(error);
      throw error;
    }
    await onCreated(created, ctx);
  });
}

/** Loads connections and scoped issue snapshots for `IssuesPage.svelte`. */
export async function fetchScopedIssuesSnapshot(
  scope: string | null,
  view: IssueStateFilter,
  signal: AbortSignal,
): Promise<{
  data: IssuesData;
  freshness: Awaited<ReturnType<typeof loadScopedSnapshots<IssueRowDto>>>['freshness'];
  targets: ConnectionItemDto[];
}> {
  const { items } = await readPortal<ConnectionsDto>('/api/connections', signal);
  const episode = `${scope ?? 'all'}:${view}`;
  const targets = splitScopeConnections(items, scope).checked;
  if (targets.length === 0) {
    return {
      data: {
        episode,
        connections: items,
        rows: [],
        unsynced: [],
        syncing: [],
        failed: [],
        failures: [],
        truncated: [],
      },
      freshness: null,
      targets: [],
    };
  }
  const loaded = await loadScopedSnapshots<IssueRowDto>(
    targets,
    (conn) => `/api/connections/${encodeURIComponent(conn.id)}/issues?state=${view}`,
    signal,
  );
  return {
    data: {
      episode,
      connections: items,
      rows: loaded.entries,
      unsynced: loaded.unsynced,
      syncing: loaded.syncing,
      failed: loaded.failed,
      failures: loaded.failures,
      truncated: loaded.truncated,
    },
    freshness: loaded.freshness,
    targets,
  };
}

/** Runs a traced manual Sync across `targets` (`ui.action.work.repo_sync`). */
export function runTracedManualSync(
  targets: readonly ConnectionItemDto[],
  signal: AbortSignal,
  onProgress: SyncProgress,
): Promise<SyncConnectionsResult> {
  return trackAction(
    'ui.action.work.repo_sync',
    {
      'ui.component': 'IssuesPage',
      count: targets.length,
      ...(targets.length === 1 ? { 'connection.id': targets[0]!.id } : {}),
    },
    () => syncConnections(targets, signal, true, { onProgress }),
  );
}

/** Emits structured browser error logs for snapshot read failures prior to automatic Sync recovery. */
export function logIssuesSnapshotFailures(failures: readonly SnapshotFailure[]): void {
  for (const failure of failures) {
    logUiEvent('error', 'UI_ISSUES_SNAPSHOT_LOAD_FAILED', {
      'ui.component': 'IssuesPage',
      'connection.id': failure.connection.id,
      'reason.code': failure.reasonCode,
    });
  }
  if (!failures.length) {
    logUiEvent('error', 'UI_ISSUES_SNAPSHOT_LOAD_FAILED', {
      'ui.component': 'IssuesPage',
      'reason.code': 'SNAPSHOT_READ_FAILED',
    });
  }
}

/** Emits the structured `UI_ISSUES_AUTO_SYNC_FAILED` browser error log. */
export function logAutoSyncStartFailed(): void {
  logUiEvent('error', 'UI_ISSUES_AUTO_SYNC_FAILED', {
    'ui.component': 'IssuesPage',
    'reason.code': 'SYNC_REQUEST_FAILED',
  });
}

/** Loads additional paginated issue snapshot pages for truncated repositories. */
export function fetchMoreIssueSnapshotPages(
  list: readonly TruncatedSnapshot[],
  view: IssueStateFilter,
  signal: AbortSignal,
) {
  return loadMoreSnapshotPages<IssueRowDto>(
    list,
    (conn) => `/api/connections/${encodeURIComponent(conn.id)}/issues?state=${view}`,
    signal,
  );
}
