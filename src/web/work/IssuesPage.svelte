<script module lang="ts">
  import { defineQueue } from '../shell/context.js';

  const useIssueQueue = defineQueue<{
    stateFilter: 'open' | 'closed' | 'archived'; query: string; factoryOnly: boolean;
    hasRunOnly: boolean; unassignedOnly: boolean; expandedKey: string | null;
  }>();

  interface ComposerSnapshot {
    prompt: string; title: string; body: string; labels: string[]; open: boolean;
    batch: ReturnType<typeof crypto.randomUUID>; receipts: AttachmentUploadResponse[];
  }
  class IssueDraft {
    readonly data: ComposerSnapshot;
    constructor(data: ComposerSnapshot) { this.data = data; }
  }
</script>

<script lang="ts">
  import { context as otelContext, type Context } from '@opentelemetry/api';
  import { onMount, untrack } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import { marked } from 'marked';
  import type { ApiDto } from '../../shared/api/schemas.js';
  import {
    ATTACHMENT_MAX_BYTES, ATTACHMENT_MAX_COUNT, attachmentMimeTypes, preflightAttachmentImage,
    sanitizeAttachmentDisplayName, type AttachmentUploadResponse,
  } from '../../shared/attachments.js';
  import { classifyDraftFailure, draftFailureMessage, type DraftFailureCategory } from '../../shared/work-item-draft.js';
  import MarkdownPreview from '../shell/ui/MarkdownPreview.svelte';
  import When from '../shell/ui/When.svelte';
  import { sanitizeHtml } from '../shell/ui/markdown.js';
  import { problemCode, readPortal, requestVersion } from '../shell/http/client.js';
  import { createPageLoader } from '../runs/page-loader.svelte.js';
  import {
    isRunTerminal, mirroredDeviceLabel, readRunsOverview, type ControlRoomRun,
  } from '../runs/control-room-client.js';
  import {
    confirmedRunId, defaultRunLaunch, readRunOptions, startRun, stopRemoteRun, stopRun, type RunLaunch as RunLaunchInput,
  } from '../runs/run-api.js';
  import RunLaunch from '../runs/RunLaunch.svelte';
  import { reasonText } from '../runs/labels.js';
  import Coverage from '../shell/ui/Coverage.svelte';
  import { useShell } from '../shell/context.js';
  import { icons } from '../shell/ui/icons.js';
  import { listKeys } from '../shell/ui/keys.js';
  import { trackAction } from '../shell/telemetry/actions.js';
  import { tracedFetch } from '../shell/telemetry/fetch.js';
  import { logUiEvent } from '../shell/telemetry/logger.js';
  import PageHeader from '../shell/layout/PageHeader.svelte';
  import SignedOutPanel from '../shell/layout/SignedOutPanel.svelte';
  import StatusChip from '../shell/ui/StatusChip.svelte';
  import CustomRunDialog from './CustomRunDialog.svelte';
  import AiAssistance from './AiAssistance.svelte';
  import ChoicePicker from './ChoicePicker.svelte';
  import IssueEditDialog from './IssueEditDialog.svelte';
  import {
    loadMoreSnapshotPages, loadScopedSnapshots, plural, scopeContextLabel, splitScopeConnections, syncConnections,
    type Connection, type SnapshotFailure, type SyncConnectionsResult, type TruncatedSnapshot,
  } from '../slices/workbench/scope-sync.js';

  type IssueRow = ApiDto<'issue'>['issue'];
  interface ScopedIssue { connection: Connection; item: IssueRow }
  interface EditedIssue extends ScopedIssue { baselineRevision: string | null }
  interface CreatedIssue extends ScopedIssue { description: ApiDto<'issue'>['description'] }
  interface IssuesData {
    episode: string;
    connections: Connection[];
    rows: ScopedIssue[];
    unsynced: Connection[];
    syncing: Connection[];
    failed: Connection[];
    failures: SnapshotFailure[];
    truncated: TruncatedSnapshot[];
  }
  interface PendingRunStart { connection: Connection; issue: IssueRow; requestId: string; launch: RunLaunchInput | undefined; error: string }

  const shell = useShell();
  const ownerDrafts = shell.drafts;
  let drafts: ReturnType<typeof ownerDrafts.forConnection>;
  const uid = $props.id();
  let detailController: AbortController | undefined;

  const { saved, remember } = useIssueQueue(() => ({
    stateFilter, query, factoryOnly, hasRunOnly, unassignedOnly, expandedKey,
  }));
  let stateFilter = $state<'open' | 'closed' | 'archived'>(saved?.stateFilter ?? 'open');
  const currentEpisode = $derived(`${shell.scope ?? 'all'}:${stateFilter}`);
  let query = $state(saved?.query ?? '');
  let factoryOnly = $state(saved?.factoryOnly ?? false);
  let hasRunOnly = $state(saved?.hasRunOnly ?? false);
  let unassignedOnly = $state(saved?.unassignedOnly ?? false);
  let syncingConnections = $state<string[]>([]);
  let automaticSyncConnections = $state<string[]>([]);
  let syncNote = $state<{ message: string; connection: Connection } | { message: string; episode: string } | null>(null);
  let automaticSyncError = $state('');
  let automaticSyncErrorFollowedFailure = false;
  let automaticSyncFailures = $state<{ connection: Connection; message: string; loadFailed: boolean }[]>([]);
  let automaticSyncTargets = $state<Connection[]>([]);
  let automaticSyncAttempted = $state<string[]>([]);
  let backgroundSyncObserved = $state<string[]>([]);
  let recoveryEpisode = '';
  let loadingMore = $state(false);
  let rowsOverride = $state<ScopedIssue[] | null>(null);
  let remainingTruncated = $state<TruncatedSnapshot[] | null>(null);
  let snapshotGeneration = 0;

  let creating = $state(new URLSearchParams(location.search).get('new') === '1');
  let targetConnectionId = $state('');
  let aiPrompt = $state('');
  let newTitle = $state('');
  let newBody = $state('');
  let newLabels = $state<string[]>([]);
  let labelOptions = $state<string[] | null>(null);
  let labelOptionsError = $state(false);
  let labelOptionsLoading = $state(false);
  let labelPage = $state(1);
  let labelHasMore = $state(false);
  let labelRetryPage = 1;
  let firstLabelOptions = $state<string[]>([]);
  let rememberedLabels = $state<string[]>([]);
  let labelOptionsRequest = 0;
  let labelOptionsController: AbortController | undefined;
  const knownLabels = $derived([...new Set([...firstLabelOptions, ...(labelOptions ?? []), ...rememberedLabels])]);
  const validLabels = $derived(newLabels.every((label) => knownLabels.includes(label)));
  let bodyPreview = $state(false);
  let aiBusy = $state(false);
  let aiStage = $state(0);
  let aiRequest = 0;
  let aiController: AbortController | undefined;
  let aiTimers: ReturnType<typeof setTimeout>[] = [];
  let aiNote = $state('');
  let previousDraft = $state<{ title: string; body: string; labels: string[] } | null>(null);
  type DraftField = 'title' | 'description' | 'labels';
  let fieldBusy = $state<Record<DraftField, boolean>>({ title: false, description: false, labels: false });
  let previousFields = $state<Partial<Record<DraftField, string | string[]>>>({});
  const anyFieldBusy = $derived(Object.values(fieldBusy).some(Boolean));
  let createBusy = $state(false);
  let createError = $state('');
  let createdRows = $state<CreatedIssue[]>([]);
  let editedRows = $state<EditedIssue[]>([]);
  let snapshotLoad = 0;
  let customRunOpen = $state(false);
  let startingConnection = $state<string | null>(null);
  const runStartBusy = $derived(startingConnection !== null);
  const pendingStarts = new SvelteMap<string, PendingRunStart>();
  let attachmentBatch = crypto.randomUUID();
  let attachmentConnectionId = $state('');
  let receipts = $state<AttachmentUploadResponse[]>([]);
  let uploadsPending = $state(0);
  let attachmentError = $state('');
  let attachmentStatus = $state('');
  let bodyInput = $state<HTMLTextAreaElement>();
  let fileInput = $state<HTMLInputElement>();
  let pickerSelection = { start: 0, end: 0 };
  type Recovery = {
    id: string; connectionId: string; batch: string; displayName: string;
    mimeType: string; contentBase64: string; effectId?: string; busy: boolean;
  };
  let recoveries = $state<Recovery[]>([]);

  const imagePreviews = $derived(new Map(receipts.map((receipt) => [receipt.url, receipt.previewUrl])));
  const referencedReceipts = $derived.by(() => {
    const destinations = new Set<string>();
    const descriptions = new WeakSet<object>();
    const tokens = marked.lexer(newBody);
    marked.walkTokens(tokens, (token) => {
      if (token.type === 'image' && !descriptions.has(token)) {
        marked.walkTokens(token.tokens ?? [], (child) => { descriptions.add(child); });
      }
    });
    marked.walkTokens(tokens, (token) => {
      if (token.type === 'image' && !descriptions.has(token) &&
          token.raw.startsWith('![') && token.raw.endsWith(`](${token.href})`)) destinations.add(token.href);
    });
    return receipts.filter((receipt) => destinations.has(receipt.url));
  });

  function selection() {
    return { start: bodyInput?.selectionStart ?? newBody.length, end: bodyInput?.selectionEnd ?? newBody.length };
  }

  function uploadError(error: unknown): string {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    if (code === 'ATTACHMENT_TOO_LARGE') return `Screenshots must be at most ${ATTACHMENT_MAX_BYTES / (1024 * 1024)} MiB.`;
    if (code === 'ATTACHMENT_COUNT_EXCEEDED') return `A work item can have at most ${ATTACHMENT_MAX_COUNT} screenshots.`;
    if (['ATTACHMENT_UNSUPPORTED_TYPE', 'ATTACHMENT_TYPE_MISMATCH', 'ATTACHMENT_INVALID_IMAGE'].includes(code)) {
      return 'Choose a valid PNG, JPEG, GIF, or WebP screenshot.';
    }
    if (code === 'ARTIFACT_BRANCH_DRIFTED') {
      return 'The repository artifact branch has drifted. Open Settings → Repository connections to review, acknowledge drift, or recheck it. Your description has been preserved.';
    }
    if (code === 'ARTIFACT_BRANCH_NEEDS_RECOVERY') {
      return 'The repository artifact branch needs recovery before uploading screenshots. Open Settings → Repository connections to recheck it. Your description has been preserved.';
    }
    if (code === 'CAPABILITY_UNAVAILABLE') {
      return 'Screenshot uploads are unavailable until the repository artifact branch is ready. Open Settings → Repository connections to initialize or check it. Your description has been preserved.';
    }
    return 'Screenshot upload failed. Your description has been preserved.';
  }

  function uploadFiles(files: FileList | File[], range = selection()) {
    const conn = selectedCreateConn;
    if (!conn || aiBusy || createBusy || !files.length) return;
    if (attachmentConnectionId && attachmentConnectionId !== conn.id) {
      if (uploadsPending || referencedReceipts.length || recoveries.length) {
        attachmentError = 'Return to the original repository or remove its screenshots before attaching more.';
        return;
      }
      receipts = [];
      attachmentBatch = crypto.randomUUID();
    }
    const candidates = Array.from(files);
    attachmentError = '';
    if (receipts.length + uploadsPending + recoveries.length + candidates.length > ATTACHMENT_MAX_COUNT) {
      attachmentError = uploadError({ code: 'ATTACHMENT_COUNT_EXCEEDED' });
      return;
    }
    if (candidates.some((file) => !file.size || file.size > ATTACHMENT_MAX_BYTES)) {
      attachmentError = uploadError({ code: 'ATTACHMENT_TOO_LARGE' });
      return;
    }
    if (candidates.some((file) => !attachmentMimeTypes.includes(file.type as typeof attachmentMimeTypes[number]))) {
      attachmentError = uploadError({ code: 'ATTACHMENT_UNSUPPORTED_TYPE' });
      return;
    }
    const batch = attachmentBatch;
    attachmentConnectionId = conn.id;
    const entries = candidates.map((file) => ({ file, id: crypto.randomUUID() }));
    const placeholders = entries.map(({ id }) => `<!-- screenshot-upload-${id} -->`).join('');
    newBody = newBody.slice(0, range.start) + placeholders + newBody.slice(range.start);
    uploadsPending += entries.length;
    attachmentStatus = 'Uploading screenshots…';
    for (const { file, id } of entries) void uploadFile(file, id, conn.id, batch);
  }

  async function uploadFile(file: File, id: string, connectionId: string, batch: string) {
    const placeholder = `<!-- screenshot-upload-${id} -->`;
    let command: Recovery | undefined;
    try {
      const receipt = await trackAction('ui.action.work.attachment_upload', {
        'ui.component': 'IssuesPage',
        'connection.id': connectionId,
      }, async (ctx) => {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const { mimeType } = preflightAttachmentImage(bytes, file.type);
        let binary = '';
        for (let offset = 0; offset < bytes.length; offset += 0x8000) {
          binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
        }
        const { csrfToken } = await readPortal<ApiDto<'csrf'>>('/api/auth/csrf', loader.signal, undefined, ctx);
        command = { id, connectionId, batch, displayName: sanitizeAttachmentDisplayName(file.name),
          mimeType, contentBase64: btoa(binary), busy: false };
        return readPortal<AttachmentUploadResponse>(
          `/api/connections/${encodeURIComponent(connectionId)}/attachments`, loader.signal, {
            method: 'POST', headers: { 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' },
            body: JSON.stringify({ requestId: id, batchId: batch, displayName: command.displayName,
              mimeType, contentBase64: command.contentBase64 }),
          },
          ctx,
        );
      });
      if (attachmentBatch !== batch) return;
      receipts = [...receipts, receipt];
      newBody = newBody.replace(placeholder, `![screenshot](${receipt.url})`);
    } catch (error) {
      if (attachmentBatch !== batch) return;
      newBody = newBody.replace(placeholder, '');
      const effectId = error && typeof error === 'object' && 'existingId' in error && typeof error.existingId === 'string'
        ? error.existingId : undefined;
      if (command && (effectId || !(error && typeof error === 'object' && 'status' in error) ||
        typeof error.status === 'number' && error.status >= 500)) {
        recoveries = [...recoveries, { ...command, ...(effectId && { effectId }) }];
      }
      attachmentError = uploadError(error);
    } finally {
      if (attachmentBatch === batch) {
        uploadsPending -= 1;
        if (!uploadsPending) attachmentStatus = attachmentError ? '' : 'Screenshot uploaded.';
      }
    }
  }

  function abandonCurrentAttachmentBatch() {
    if (!attachmentConnectionId || (receipts.length === 0 && recoveries.length === 0)) return;
    const connId = attachmentConnectionId;
    const batch = attachmentBatch;
    receipts = [];
    recoveries = [];
    attachmentBatch = crypto.randomUUID();
    attachmentConnectionId = '';
    void trackAction('ui.action.work.attachment_cancel', {
      'ui.component': 'IssuesPage',
      'connection.id': connId,
      'operation.name': 'abandon_batch',
    }, async (ctx) => {
      const { csrfToken } = await readPortal<ApiDto<'csrf'>>('/api/auth/csrf', loader.signal, undefined, ctx);
      const url = `/api/connections/${encodeURIComponent(connId)}/attachments/batches/${encodeURIComponent(batch)}/abandon`;
      const response = await tracedFetch(url, {
        method: 'POST', headers: { 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' },
        signal: loader.signal, body: '{}',
      }, ctx);
      if (!response.ok) throw new Error('Attachment batch discard was not confirmed.');
    }).catch(() => {
      if (!loader.signal.aborted) shell.notifyToast({
        kind: 'error', message: 'Draft discarded, but screenshot cleanup was not confirmed. Check the artifact branch for uploaded screenshots.',
      });
    });
  }

  async function recoverUpload(item: Recovery, cancel = false) {
    if (item.busy || uploadsPending || aiBusy || createBusy) return;
    item.busy = true;
    uploadsPending += 1;
    attachmentError = '';
    attachmentStatus = cancel ? 'Cancelling screenshot upload…' : 'Rechecking screenshot upload…';
    const placeholder = `<!-- screenshot-upload-${item.id} -->`;
    if (!cancel) {
      const { start } = selection();
      newBody = newBody.slice(0, start) + placeholder + newBody.slice(start);
    }
    try {
      await trackAction(
        cancel ? 'ui.action.work.attachment_cancel' : 'ui.action.work.attachment_recheck',
        { 'ui.component': 'IssuesPage', 'connection.id': item.connectionId },
        async (ctx) => {
          const { csrfToken } = await readPortal<ApiDto<'csrf'>>('/api/auth/csrf', loader.signal, undefined, ctx);
          const base = `/api/connections/${encodeURIComponent(item.connectionId)}/attachments`;
          const headers = { 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' };
          if (cancel && item.effectId) {
            const response = await tracedFetch(`${base}/${encodeURIComponent(item.effectId)}/cancel`, {
              method: 'POST', headers, body: '{}', signal: loader.signal,
            }, ctx);
            if (!response.ok) throw new Error('Cancel failed');
            try {
              const receipt = await readPortal<AttachmentUploadResponse>(`${base}/${encodeURIComponent(item.effectId)}/recheck`,
                loader.signal, { method: 'POST', headers, body: '{}' }, ctx);
              receipts = [...receipts, receipt];
            } catch (error) {
              if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ATTACHMENT_ABANDONED')) throw error;
            }
          } else {
            let receipt: AttachmentUploadResponse | undefined;
            if (item.effectId) {
              try {
                receipt = await readPortal<AttachmentUploadResponse>(`${base}/${encodeURIComponent(item.effectId)}/recheck`,
                  loader.signal, { method: 'POST', headers, body: '{}' }, ctx);
              } catch (error) {
                if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ATTACHMENT_RETRYABLE')) throw error;
              }
            }
            if (!receipt) receipt = await readPortal<AttachmentUploadResponse>(base, loader.signal, {
              method: 'POST', headers, body: JSON.stringify({ requestId: item.id, batchId: item.batch,
                displayName: item.displayName, mimeType: item.mimeType, contentBase64: item.contentBase64 }),
            }, ctx);
            receipts = [...receipts, receipt];
            newBody = newBody.replace(placeholder, `![screenshot](${receipt.url})`);
          }
          recoveries = recoveries.filter((entry) => entry.id !== item.id);
        },
      );
    } catch (error) {
      newBody = newBody.replace(placeholder, '');
      if (error && typeof error === 'object' && 'existingId' in error && typeof error.existingId === 'string') {
        item.effectId = error.existingId;
      }
      attachmentError = 'Screenshot outcome is still uncertain. Recheck or cancel the upload.';
    } finally {
      item.busy = false;
      uploadsPending -= 1;
      attachmentStatus = attachmentError ? '' : cancel ? 'Screenshot upload cancelled.' : 'Screenshot uploaded.';
    }
  }

  let expandedKey = $state<string | null>(null);
  let detail = $state<ApiDto<'issue'> | null>(null);
  let detailLoading = $state(false);
  let detailError = $state('');
  let startedRunId = $state<string | null>(null);
  let editing = $state<ScopedIssue | null>(null);
  let overviewRuns = $state<ControlRoomRun[]>([]);
  let collisionBusy = $state(false);
  let collisionNotice = $state('');
  let collisionError = $state('');
  const runReads = requestVersion();

  function loadOverviewRuns(signal: AbortSignal) {
    const ticket = runReads.next();
    void readRunsOverview('7d', signal).then((overview) => {
      if (runReads.current(ticket) && !signal.aborted) {
        overviewRuns = Array.isArray(overview?.runs) ? overview.runs : [];
      }
    }).catch(() => {
      if (runReads.current(ticket) && !signal.aborted) overviewRuns = [];
    });
  }

  async function resolveCollision(kind: 'local' | 'remote', localRunId: string, remoteRunId: string) {
    collisionBusy = true;
    collisionNotice = '';
    collisionError = '';
    try {
      await trackAction('ui.action.run.stop', {
        'ui.component': 'IssuesPage',
        'run.id': kind === 'local' ? localRunId : remoteRunId,
        'operation.name': `stop_${kind}`,
      }, async () => {
        if (kind === 'local') {
          await stopRun(localRunId, loader.signal);
          collisionNotice = 'Stopping local run.';
        } else {
          await stopRemoteRun(remoteRunId, loader.signal);
          collisionNotice = 'Stopping remote run.';
        }
      });
      loadOverviewRuns(loader.signal);
      void loader.load();
      shell.refreshSummary?.();
    } catch (error) {
      const code = problemCode(error);
      collisionError = code ? reasonText(code) : "The request wasn't confirmed. Refresh and check the run before retrying.";
    } finally {
      collisionBusy = false;
    }
  }

  const loader = createPageLoader<IssuesData>(
    async (signal) => {
      const load = ++snapshotLoad;
      const generation = snapshotGeneration;
      const view = stateFilter;
      const { items } = await readPortal<ApiDto<'connections'>>('/api/connections', signal);
      const episode = `${shell.scope ?? 'all'}:${stateFilter}`;
      const targets = splitScopeConnections(items, shell.scope).checked;
      if (targets.length === 0) {
        overviewRuns = [];
        return {
          data: { episode, connections: items, rows: [], unsynced: [], syncing: [], failed: [], failures: [], truncated: [] },
          freshness: null,
        };
      }
      const loaded = await loadScopedSnapshots<IssueRow>(
        targets,
        (conn) => `/api/connections/${encodeURIComponent(conn.id)}/issues?state=${view}`,
        signal,
      );
      if (loaded.entries.some((entry) => entry.item.run)) {
        loadOverviewRuns(signal);
      } else {
        overviewRuns = [];
      }
      const reconciled = view === 'open' ? await Promise.all(editedRows.map(async (edited) => {
        if (!targets.some((connection) => connection.id === edited.connection.id) ||
          loaded.unsynced.some((connection) => connection.id === edited.connection.id) ||
          loaded.syncing.some((connection) => connection.id === edited.connection.id) ||
          loaded.failed.some((connection) => connection.id === edited.connection.id)) return { edited };
        const row = loaded.entries.find((entry) =>
          rowId(entry.connection.id, entry.item.key) === rowId(edited.connection.id, edited.item.key));
        if (row?.item.revision != null && row.item.revision === edited.item.revision) return { edited, remove: true };
        try {
          const live = await readPortal<ApiDto<'issue'>>(
            `/api/connections/${encodeURIComponent(edited.connection.id)}/issues/${encodeURIComponent(edited.item.key)}?limit=1`,
            signal,
          );
          if (live.issue.revision == null || live.issue.revision === edited.baselineRevision) return { edited };
          const complete = !loaded.truncated.some((entry) => entry.connection.id === edited.connection.id);
          const remove = live.issue.state === 'closed'
            ? !row && complete
            : row?.item.revision === live.issue.revision;
          return { edited, issue: live.issue, remove };
        } catch {
          return { edited };
        }
      })) : [];
      signal.throwIfAborted();
      if (load === snapshotLoad && generation === snapshotGeneration) for (const result of reconciled) {
        if (!editedRows.includes(result.edited)) continue;
        if (result.issue || result.remove) {
          createdRows = createdRows.filter((row) => rowId(row.connection.id, row.item.key) !== rowId(result.edited.connection.id, result.edited.item.key));
        }
        editedRows = editedRows.flatMap((row) => row !== result.edited ? [row] :
          result.remove ? [] : [{ ...row, item: result.issue ?? row.item }]);
      }
      if (generation === snapshotGeneration) {
        rowsOverride = null;
        remainingTruncated = null;
      }
      return {
        data: {
          episode, connections: items, rows: loaded.entries, unsynced: loaded.unsynced, syncing: loaded.syncing,
          failed: loaded.failed, failures: loaded.failures, truncated: loaded.truncated,
        },
        freshness: loaded.freshness,
      };
    },
    'Issues could not be loaded. Try again.',
    {
      watchScope: true,
      pollMs: 4_000,
      pollWhile: (d) => (d.unsynced.length > 0 || d.syncing.length > 0 || d.failed.length > 0 ||
        editedRows.some((row) => splitScopeConnections(d.connections, shell.scope).checked.some((c) => c.id === row.connection.id))) &&
        !splitScopeConnections(d.connections, shell.scope).checked
          .some((connection) => syncingConnections.includes(connection.id)),
      onBeforeLoad: () => {
        snapshotGeneration += 1;
        loadingMore = false;
        detailController?.abort();
        expandedKey = null; detail = null; detailError = ''; startedRunId = null;
      },
    },
  );

  const scopeParts = $derived(splitScopeConnections(loader.data?.connections ?? [], shell.scope));
  function inCheckedScope(connection: Connection) {
    return scopeParts.checked.some((current) => current.id === connection.id && current.repoId === connection.repoId);
  }
  const scopedStarts = $derived([...pendingStarts.values()].filter((pending) => inCheckedScope(pending.connection)));
  const scopeSyncing = $derived(scopeParts.checked.some((connection) => syncingConnections.includes(connection.id)));
  const manualSyncTargets = $derived(scopeParts.checked.filter((connection) =>
    !syncingConnections.includes(connection.id) &&
    !loader.data?.syncing.some((active) => active.id === connection.id)));
  const automaticScopeSyncing = $derived(
    scopeParts.checked.some((connection) => automaticSyncConnections.includes(connection.id)),
  );
  const automaticScopeTargets = $derived(
    scopeParts.checked.filter((connection) => automaticSyncConnections.includes(connection.id)),
  );
  const githubTargets = $derived(scopeParts.checked.filter((c) => c.provider === 'github'));
  const selectedCreateConn = $derived(
    githubTargets.find((c) => c.id === targetConnectionId) ?? githubTargets[0] ?? null,
  );
  const composerKey = $derived(selectedCreateConn && JSON.stringify(['issue', selectedCreateConn.repoId, selectedCreateConn.id]));
  let editingKey = $state<string | null>(null);
  const unsafeToLeave = $derived(!!(uploadsPending || recoveries.length || createBusy || runStartBusy));

  function saveComposer() {
    if (!editingKey) return;
    if (unsafeToLeave || !(aiPrompt || newTitle || newBody || newLabels.length || receipts.length)) {
      drafts.drop(editingKey);
      return;
    }
    drafts.put(editingKey, new IssueDraft({
      prompt: aiPrompt, title: newTitle, body: newBody, labels: [...newLabels], open: creating,
      batch: attachmentBatch, receipts: $state.snapshot(receipts),
    }));
  }

  function restoreComposer(snapshot?: ComposerSnapshot) {
    clearAiRequest();
    aiPrompt = snapshot?.prompt ?? '';
    newTitle = snapshot?.title ?? '';
    newBody = snapshot?.body ?? '';
    newLabels = snapshot?.labels ?? [];
    receipts = snapshot?.receipts ?? [];
    attachmentBatch = snapshot?.batch ?? crypto.randomUUID();
    attachmentConnectionId = receipts.length ? selectedCreateConn!.id : '';
    previousDraft = null;
    previousFields = {};
    aiNote = createError = attachmentError = attachmentStatus = '';
    customRunOpen = bodyPreview = false;
    if (snapshot?.open) creating = true;
  }

  $effect.pre(() => {
    if (editing && !inCheckedScope(editing.connection)) editing = null;
    if (loader.signedOut) {
      pendingStarts.clear();
      syncNote = null;
      createdRows = [];
      editedRows = [];
      if (editingKey) drafts.drop(editingKey);
      editingKey = null;
      untrack(() => restoreComposer());
      return;
    }
    const key = composerKey;
    const connection = selectedCreateConn;
    if (!connection || !key || key === editingKey || unsafeToLeave) return;
    untrack(() => {
      saveComposer();
      editingKey = key;
      drafts = ownerDrafts.forConnection(connection.id);
      const saved = drafts.read(key, (value): value is IssueDraft => value instanceof IssueDraft);
      restoreComposer(saved?.data);
    });
  });

  function discardComposer() {
    if (editingKey) drafts.drop(editingKey);
    abandonCurrentAttachmentBatch();
    restoreComposer();
    creating = false;
  }
  const context = $derived(scopeContextLabel(shell.scope, shell.scopeName, scopeParts.checked.length, scopeParts.inScope.length));
  const duplicateCollisions = $derived.by(() => {
    const checkedIds = new Set(scopeParts.checked.map((connection) => connection.id));
    const grouped = new Map<string, { local?: ControlRoomRun; remote?: ControlRoomRun }>();
    for (const run of overviewRuns) {
      if (!checkedIds.has(run.connectionId) || isRunTerminal(run.state) || run.state === 'stopping') continue;
      const key = `${run.repoId}::${run.workItemKey}`;
      const entry = grouped.get(key) ?? {};
      if (run.ownership?.syncMode === 'mirrored') {
        entry.remote ??= run;
      } else {
        entry.local ??= run;
      }
      grouped.set(key, entry);
    }
    const items: Array<{ key: string; localRun: ControlRoomRun; remoteRun: ControlRoomRun }> = [];
    for (const [key, entry] of grouped) {
      if (entry.local && entry.remote) items.push({ key, localRun: entry.local, remoteRun: entry.remote });
    }
    return items;
  });
  const rowId = (connectionId: string, key: string) => `${connectionId}::${key}`;
  let reopen = saved?.expandedKey;
  $effect(() => {
    if (!reopen || !loader.data) return;
    const entry = loader.data.rows.find((row) => rowId(row.connection.id, row.item.key) === reopen);
    reopen = null;
    if (entry) untrack(() => void toggleIssue(entry));
  });
  function mergeCreated(base: readonly ScopedIssue[]): ScopedIssue[] {
    if (stateFilter !== 'open') return [...base];
    const checked = new Set(scopeParts.checked.map((connection) => connection.id));
    const overlays = editedRows.filter((r) => checked.has(r.connection.id));
    const updated = base.flatMap((r) => {
      const edited = overlays.find((entry) => rowId(entry.connection.id, entry.item.key) === rowId(r.connection.id, r.item.key));
      return edited?.item.state === 'closed' ? [] : [edited ?? r];
    });
    const seen = new Set(updated.map((r) => rowId(r.connection.id, r.item.key)));
    for (const row of overlays) if (row.item.state === 'closed') seen.add(rowId(row.connection.id, row.item.key));
    const additional = [...overlays, ...createdRows].filter((r) => {
      const id = rowId(r.connection.id, r.item.key);
      if (!checked.has(r.connection.id) || seen.has(id) || r.item.state !== 'open') return false;
      seen.add(id);
      return true;
    });
    return [...additional, ...updated];
  }

  function createdDetail(entry: ScopedIssue): ApiDto<'issue'> | null {
    const created = createdRows.find((r) => rowId(r.connection.id, r.item.key) === rowId(entry.connection.id, entry.item.key));
    return created ? {
      issue: created.item,
      description: created.description,
      edit: { available: false, reasonCode: 'NOT_SYNCED' },
      fields: [],
      related: [],
      comments: { items: [], nextCursor: null },
    } : null;
  }

  async function runPendingStart(pending: PendingRunStart, traceContext?: Context): Promise<void> {
    if (runStartBusy) return;
    const parentCtx = traceContext ?? otelContext.active();
    const id = pending.connection.id;
    startingConnection = id;
    pendingStarts.set(id, pending);
    let attempted = pending;
    try {
      const options = pending.launch ? undefined : await readRunOptions(id, null, loader.signal, parentCtx);
      const launch = pending.launch ?? (options && defaultRunLaunch(options));
      if (!launch) throw new Error('Run options unavailable');
      if (loader.signedOut || loader.signal.aborted) return;
      attempted = { ...pending, launch };
      const receipt = await startRun(id, {
        startRequestId: pending.requestId, workItemKey: pending.issue.key, ...launch,
      }, loader.signal, parentCtx);
      if (loader.signedOut || loader.signal.aborted) return;
      const runId = confirmedRunId(receipt);
      createdRows = createdRows.map((row) =>
        row.connection.id === pending.connection.id && row.item.key === pending.issue.key
          ? { ...row, item: { ...row.item, run: { runId, relation: 'parent' } } }
          : row);
      if (expandedKey === rowId(id, pending.issue.key)) startedRunId = runId;
      syncNote = { connection: pending.connection, message: `Created work item #${pending.issue.key} in ${pending.connection.name} and started a run.` };
      pendingStarts.delete(id);
      shell.refreshSummary?.();
    } catch (error) {
      if (pendingStarts.has(id)) pendingStarts.set(id, {
        ...attempted,
        error: `Work item #${pending.issue.key} was created, but its run could not be started. The work item will not be created again.`,
      });
      throw error;
    } finally {
      startingConnection = null;
    }
  }

  async function startPendingRun(pending: PendingRunStart) {
    if (runStartBusy || !scopedStarts.includes(pending)) return;
    try {
      await trackAction('ui.action.run.launch', {
        'ui.component': 'IssuesPage',
        'connection.id': pending.connection.id,
        ...(pending.launch ? { 'run.mode': pending.launch.workMode } : {}),
      }, () => runPendingStart(pending));
    } catch {
      // pendingRun.error is already set by runPendingStart.
    }
  }

  const hasDraftInput = $derived(Boolean(aiPrompt.trim() || newTitle.trim() || newBody.trim()));
  const aiMode = $derived<'generate' | 'enhance'>(newTitle.trim() || newBody.trim() ? 'enhance' : 'generate');
  const fieldContext = $derived({
    title: newTitle.slice(0, 256), body: newBody.slice(0, 20_000),
    labels: [...newLabels],
  });

  function clearAiRequest() {
    aiRequest++;
    aiController?.abort();
    aiController = undefined;
    for (const timer of aiTimers) clearTimeout(timer);
    aiTimers = [];
    aiBusy = false;
    aiStage = 0;
  }

  let activeConnection: string | undefined;
  let fieldConnection: string | undefined;
  async function loadLabelOptions(connectionId: string, page = 1) {
    const ticket = ++labelOptionsRequest;
    labelOptionsController?.abort();
    labelOptionsController = new AbortController();
    const signal = AbortSignal.any([loader.signal, labelOptionsController.signal]);
    labelRetryPage = page;
    labelOptionsError = false;
    labelOptionsLoading = true;
    try {
      const result = await readPortal<ApiDto<'issueCreateOptions'>>(
        `/api/connections/${encodeURIComponent(connectionId)}/issue-create-options${page > 1 ? `?page=${page}` : ''}`, signal);
      if (ticket === labelOptionsRequest && !signal.aborted) {
        rememberedLabels = [...new Set([
          ...newLabels, ...(previousFields.labels ?? []), ...(previousDraft?.labels ?? []),
        ].filter((label): label is string => typeof label === 'string' && knownLabels.includes(label)))];
        labelOptions = result.labels;
        if (page === 1) firstLabelOptions = result.labels;
        labelPage = page;
        labelHasMore = result.hasMore;
      }
    } catch {
      if (ticket === labelOptionsRequest && !signal.aborted) labelOptionsError = true;
    } finally {
      if (ticket === labelOptionsRequest) labelOptionsLoading = false;
    }
  }
  $effect(() => {
    const current = creating ? selectedCreateConn?.id : undefined;
    if (aiBusy && current !== activeConnection) clearAiRequest();
    if (current !== fieldConnection) {
      previousFields = {};
      fieldConnection = current;
      labelOptions = null;
      firstLabelOptions = [];
      rememberedLabels = [];
      labelPage = 1;
      labelHasMore = false;
      if (current) void loadLabelOptions(current);
      else {
        labelOptionsRequest++;
        labelOptionsController?.abort();
        labelOptions = null;
      }
    }
  });

  onMount(() => {
    const release = shell.guardLeave?.(() => unsafeToLeave || pendingStarts.size > 0);
    return () => {
      release?.();
      saveComposer();
      clearAiRequest();
      labelOptionsRequest++;
      labelOptionsController?.abort();
    };
  });

  const draftProblemCategories: Record<string, DraftFailureCategory> = {
    DRAFT_INVALID_RESPONSE: 'invalid_response',
    DRAFT_TIMEOUT: 'timeout',
    DRAFT_NETWORK: 'network',
    DRAFT_AUTH: 'auth',
    DRAFT_RATE_LIMIT: 'rate_limit',
    DRAFT_QUOTA: 'quota',
    DRAFT_CANCELLED: 'cancelled',
    DRAFT_INVALID_INPUT: 'invalid_input',
    DRAFT_UNKNOWN: 'unknown',
  };

  async function enhanceWithAi() {
    const conn = selectedCreateConn;
    if (!conn || aiBusy || createBusy || uploadsPending || !hasDraftInput || !validLabels) return undefined;
    const mode = aiMode;
    const ticket = ++aiRequest;
    activeConnection = conn.id;
    aiController = new AbortController();
    const signal = AbortSignal.any([loader.signal, aiController.signal]);
    const isCurrentRequest = () => ticket === aiRequest
      && !signal.aborted && creating && selectedCreateConn?.id === conn.id;
    aiBusy = true;
    aiStage = 0;
    aiTimers = [2_000, 5_000].map((delay, index) => setTimeout(() => {
      if (aiRequest === ticket) aiStage = index + 1;
    }, delay));
    createError = '';
    aiNote = '';
    const before = { title: newTitle, body: newBody, labels: [...newLabels] };
    try {
      const drafted = await trackAction('ui.action.draft.generate', {
        'ui.component': 'IssuesPage',
        'connection.id': conn.id,
        'operation.name': mode,
      }, async (ctx) => {
        const { csrfToken } = await readPortal<ApiDto<'csrf'>>('/api/auth/csrf', signal, undefined, ctx);
        if (!isCurrentRequest()) return undefined;
        const labels = newLabels.slice(0, 10);
        const payload: ApiDto<'draftIssue'> = {
          mode,
          ...(aiPrompt.trim() && { prompt: aiPrompt.trim() }),
          ...(newTitle.trim() && { title: newTitle.trim() }),
          ...(newBody.trim() && { body: newBody.trim() }),
          ...(labels.length > 0 && { labels }),
        };
        return readPortal<ApiDto<'draftedIssue'>>(
          `/api/connections/${encodeURIComponent(conn.id)}/issues/draft`,
          signal,
          {
            method: 'POST',
            headers: { 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          },
          ctx,
        );
      });
      if (!drafted || !isCurrentRequest()) return undefined;
      if (!drafted || typeof drafted.title !== 'string' || drafted.title.length < 1 || drafted.title.length > 256 ||
          typeof drafted.body !== 'string' || drafted.body.length < 1 || drafted.body.length > 20_000 ||
          !Array.isArray(drafted.labels) || drafted.labels.length > 10 ||
          drafted.labels.some((label) => typeof label !== 'string' || label.length < 1 || label.length > 50 ||
            (labelOptions !== null && !knownLabels.includes(label)))) {
        throw Object.assign(new Error('Invalid draft response'), { code: 'DRAFT_INVALID_RESPONSE' });
      }
      return { drafted: labelOptions === null ? { ...drafted, labels: before.labels } : drafted, before, mode,
        labelsUnavailable: labelOptions === null };
    } catch (error) {
      if (!isCurrentRequest()) return undefined;
      const code = problemCode(error);
      const category = (code && draftProblemCategories[code]) || classifyDraftFailure(error);
      createError = draftFailureMessage(category, mode);
      return undefined;
    } finally {
      if (ticket === aiRequest) clearAiRequest();
    }
  }

  function applyWholeResult(result: unknown) {
    if (!result || typeof result !== 'object' || !('drafted' in result) || !('before' in result) || !('mode' in result)) return;
    const { drafted, before, mode, labelsUnavailable } = result as {
      drafted: ApiDto<'draftedIssue'>; before: { title: string; body: string; labels: string[] }; mode: 'generate' | 'enhance'; labelsUnavailable?: boolean;
    };
    previousDraft = before;
    previousFields = {};
    newTitle = drafted.title;
    newBody = drafted.body;
    newLabels = before.labels.length > 10 ? before.labels : drafted.labels;
    aiNote = mode === 'generate'
      ? 'Generated a structured title, description, and labels — review before creating.'
      : 'Enhanced your draft with clear structure and acceptance criteria — review before creating.';
    if (labelsUnavailable) aiNote += ' Label suggestions were not applied because label choices are unavailable.';
  }

  function undoAiEdit(draft: { title: string; body: string; labels: string[] }) {
    newTitle = draft.title;
    newBody = draft.body;
    newLabels = draft.labels;
    previousDraft = null;
    previousFields = {};
    aiNote = 'Restored your previous draft.';
  }

  async function generateField(field: DraftField, signal?: AbortSignal, context: Omit<ApiDto<'draftIssueField'>, 'field' | 'prompt'> = fieldContext) {
    const conn = selectedCreateConn;
    if (!conn || !signal) return;
    const combined = AbortSignal.any([loader.signal, signal]);
    const payload: ApiDto<'draftIssueField'> = {
      field, prompt: aiPrompt.slice(0, 4000), ...context, ...(field === 'labels' && { labelPage }),
    };
    const result = await trackAction('ui.action.draft.enhance_field', {
      'ui.component': 'IssuesPage',
      'connection.id': conn.id,
      'operation.name': field,
    }, async (ctx) => {
      const { csrfToken } = await readPortal<ApiDto<'csrf'>>('/api/auth/csrf', combined, undefined, ctx);
      combined.throwIfAborted();
      return readPortal<ApiDto<'draftedIssueField'>>(
        `/api/connections/${encodeURIComponent(conn.id)}/issues/draft-field`, combined,
        { method: 'POST', headers: { 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' }, body: JSON.stringify(payload) },
        ctx,
      );
    });
    combined.throwIfAborted();
    if (!creating || selectedCreateConn?.id !== conn.id || result.field !== field) throw new Error('Invalid field response');
    if (field === 'labels') {
      if (!Array.isArray(result.value) || result.value.length > 20 ||
          result.value.some((value) => typeof value !== 'string' || value.length < 1 || value.length > 50)) throw new Error('Invalid field response');
      return result.value;
    } else {
      if (typeof result.value !== 'string' || !result.value.trim() ||
          result.value.length > (field === 'title' ? 256 : 20_000)) throw new Error('Invalid field response');
      return result.value;
    }
  }

  function applyField(field: DraftField, value: unknown) {
    const before = field === 'title' ? newTitle : field === 'description' ? newBody : [...newLabels];
    if (field === 'labels' && Array.isArray(value) && value.every((item) => typeof item === 'string')) newLabels = value;
    else if (field === 'title' && typeof value === 'string') newTitle = value;
    else if (field === 'description' && typeof value === 'string') newBody = value;
    else return;
    previousFields = { ...previousFields, [field]: before };
  }

  function undoField(field: DraftField) {
    const value = previousFields[field];
    if (value === undefined) return;
    if (field === 'title' && typeof value === 'string') newTitle = value;
    else if (field === 'description' && typeof value === 'string') newBody = value;
    else if (field === 'labels' && Array.isArray(value)) newLabels = value;
    const next = { ...previousFields };
    delete next[field];
    previousFields = next;
  }

  async function createWorkItem(launch?: RunLaunchInput, shouldStart = launch !== undefined) {
    if (aiBusy || anyFieldBusy || createBusy || runStartBusy || scopedStarts.length || uploadsPending || recoveries.length) return;
    const conn = selectedCreateConn;
    const title = newTitle.trim();
    if (!conn || !title || !validLabels) return;
    if (referencedReceipts.length && attachmentConnectionId !== conn.id) {
      attachmentError = 'Return to the original repository or remove its screenshots before publishing.';
      return;
    }
    createBusy = true;
    createError = '';
    const requestId = shouldStart ? crypto.randomUUID() : null;
    const actionName = launch ? 'ui.action.run.launch_custom' : 'ui.action.work.issue_create';
    const actionAttrs = {
      'ui.component': 'IssuesPage',
      'connection.id': conn.id,
      ...(launch ? { 'run.mode': launch.workMode } : {}),
      ...(shouldStart && !launch ? { 'operation.name': 'create_and_start' } : {}),
    };
    try {
      await trackAction(actionName, actionAttrs, async (ctx) => {
        let created: ApiDto<'issueCreated'>;
        try {
          const { csrfToken } = await readPortal<ApiDto<'csrf'>>('/api/auth/csrf', loader.signal, undefined, ctx);
          const labels = [...newLabels];
          const payload: ApiDto<'createIssue'> = { title };
          if (newBody.trim()) payload.body = newBody.trim();
          if (labels.length > 0) payload.labels = labels;
          if (referencedReceipts.length) {
            payload.attachmentBatchId = attachmentBatch;
            payload.attachmentReceiptIds = referencedReceipts.map((receipt) => receipt.id);
          }
          created = await readPortal<ApiDto<'issueCreated'>>(
            `/api/connections/${encodeURIComponent(conn.id)}/issues`,
            loader.signal,
            {
              method: 'POST',
              headers: { 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
            },
            ctx,
          );
        } catch (error) {
          createError = 'Could not create the work item. Confirm the GitHub App has Issues: write permission on this repository.';
          throw error;
        }
        if (loader.signedOut || loader.signal.aborted) return;
        const { issue, description } = created;
        if (editingKey) drafts.drop(editingKey);
        createdRows = [{ connection: conn, item: issue, description }, ...createdRows];
        syncNote = { connection: conn, message: `Created work item #${issue.key} in ${conn.name}.` };
        aiPrompt = '';
        newTitle = '';
        newBody = '';
        receipts = [];
        attachmentBatch = crypto.randomUUID();
        attachmentConnectionId = '';
        newLabels = [];
        previousDraft = null;
        previousFields = {};
        aiNote = '';
        bodyPreview = false;
        creating = false;
        if (inCheckedScope(conn)) {
          switchState('open');
          expandedKey = rowId(conn.id, issue.key);
          detailController?.abort();
          detailLoading = false;
          detailError = '';
          startedRunId = null;
          detail = createdDetail({ connection: conn, item: issue });
        }
        if (requestId) {
          await runPendingStart({ connection: conn, issue, requestId, launch, error: '' }, ctx);
        } else shell.refreshSummary?.();
      });
    } catch {
      // createError or pendingRun.error is already set by the failing phase.
    } finally {
      createBusy = false;
    }
  }

  async function submitWorkItem(event: SubmitEvent) {
    event.preventDefault();
    if (uploadsPending) return;
    const action = (event.submitter as HTMLButtonElement | null)?.value;
    if (action === 'custom') customRunOpen = true;
    else await createWorkItem(undefined, action === 'start');
  }

  function confirmCustomRun(launch: RunLaunchInput) {
    void createWorkItem(launch, true);
  }

  function filterRows(rows: readonly ScopedIssue[]): ScopedIssue[] {
    const q = query.trim().toLowerCase();
    return rows
      .filter(({ connection, item: issue }) => {
        if (factoryOnly && !issue.createdInFactory) return false;
        if (hasRunOnly && !issue.run) return false;
        if (unassignedOnly && issue.assignees.length > 0) return false;
        if (q && !`#${issue.key} ${issue.title} ${connection.name} ${issue.author?.displayName ?? ''}`.toLowerCase().includes(q)) return false;
        return true;
      })
      .toSorted((left, right) => right.item.createdAt.localeCompare(left.item.createdAt));
  }

  async function toggleIssue(entry: ScopedIssue) {
    const id = rowId(entry.connection.id, entry.item.key);
    detailController?.abort();
    if (expandedKey === id) {
      expandedKey = null;
      detail = null;
      detailError = '';
      startedRunId = null;
      return;
    }
    expandedKey = id;
    const cached = createdDetail(entry);
    detail = cached;
    detailError = '';
    startedRunId = null;
    detailLoading = cached === null;
    detailController = new AbortController();
    const signal = AbortSignal.any([loader.signal, detailController.signal]);
    try {
      const loaded = await readPortal<ApiDto<'issue'>>(
        `/api/connections/${encodeURIComponent(entry.connection.id)}/issues/${encodeURIComponent(entry.item.key)}`,
        signal,
      );
      if (!signal.aborted) detail = loaded;
    } catch {
      if (!signal.aborted && cached === null) detailError = 'Issue details could not be loaded.';
    } finally {
      if (!signal.aborted) detailLoading = false;
    }
  }

  async function syncScope() {
    const episode = `${shell.scope ?? 'all'}:${stateFilter}`;
    const targets = [...manualSyncTargets];
    if (targets.length === 0) return;
    automaticSyncAttempted = [...new Set([
      ...automaticSyncAttempted, ...targets.map((connection) => connection.id),
    ])];
    automaticSyncError = '';
    automaticSyncErrorFollowedFailure = false;
    automaticSyncFailures = [];
    backgroundSyncObserved = [];
    syncingConnections = [...new Set([...syncingConnections, ...targets.map((connection) => connection.id)])];
    syncNote = null;
    try {
      const result = await trackAction('ui.action.work.repo_sync', {
        'ui.component': 'IssuesPage',
        count: targets.length,
        ...(targets.length === 1 ? { 'connection.id': targets[0]!.id } : {}),
      }, () => syncConnections(targets, loader.signal, true));
      if (episode === recoveryEpisode) syncNote = { message: result.message, episode };
      if (episode === recoveryEpisode || targets.some((connection) =>
        scopeParts.checked.some((current) => current.id === connection.id))) {
        await loader.load();
      }
    } catch {
      if (episode === recoveryEpisode) syncNote = { message: 'Sync could not be started. Try again.', episode };
    } finally {
      syncingConnections = syncingConnections.filter((id) => !targets.some((connection) => connection.id === id));
    }
  }

  function automaticSyncFailure(connection: Connection, outcome: SyncConnectionsResult): string {
    const failure = outcome.outcomes.find((item) => item.connectionId === connection.id
      && (!item.started || item.state !== 'completed'));
    if (failure && !failure.started) return 'Automatic Sync could not be started.';
    return 'Automatic Sync did not complete successfully.';
  }

  function updateAutomaticSyncFailures(
    targets: readonly Connection[],
    failures: { connection: Connection; message: string; loadFailed: boolean }[],
  ) {
    const replacedIds = new Set(targets.map((connection) => connection.id));
    const failuresById = new Map(automaticSyncFailures
      .filter((failure) => !replacedIds.has(failure.connection.id))
      .map((failure) => [failure.connection.id, failure]));
    for (const failure of failures) failuresById.set(failure.connection.id, failure);
    automaticSyncFailures = [...failuresById.values()].filter((failure) =>
      scopeParts.checked.some((connection) => connection.id === failure.connection.id));
    automaticSyncError = automaticSyncFailures[0]?.message ?? '';
    automaticSyncErrorFollowedFailure = automaticSyncFailures.some((failure) => failure.loadFailed);
  }

  async function recoverIssues(targets: readonly Connection[], episode: string, failures: readonly SnapshotFailure[]) {
    const pendingTargets = targets.filter((connection) => !automaticSyncAttempted.includes(connection.id));
    const eligibleTargets = pendingTargets.filter((connection) => !syncingConnections.includes(connection.id));
    if (eligibleTargets.length === 0) return;
    automaticSyncAttempted = [...new Set([...automaticSyncAttempted, ...eligibleTargets.map((connection) => connection.id)])];
    automaticSyncConnections = [...new Set([
      ...automaticSyncConnections, ...eligibleTargets.map((connection) => connection.id),
    ])];
    automaticSyncTargets = [...eligibleTargets];
    backgroundSyncObserved = backgroundSyncObserved.filter((id) =>
      !eligibleTargets.some((connection) => connection.id === id));
    syncNote = null;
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
    syncingConnections = [...new Set([
      ...syncingConnections, ...eligibleTargets.map((connection) => connection.id),
    ])];
    try {
      const result = await syncConnections(eligibleTargets, loader.signal, true, { trigger: 'automatic' });
      const relevantTargets = eligibleTargets.filter((connection) =>
        episode === recoveryEpisode || scopeParts.checked.some((current) => current.id === connection.id));
      if (relevantTargets.length === 0) return;
      await loader.load();
      const stillRelevantTargets = relevantTargets.filter((connection) =>
        scopeParts.checked.some((current) => current.id === connection.id));
      if (stillRelevantTargets.length === 0) return;
      const failedTargets = stillRelevantTargets.filter((connection) => {
        const outcome = result.outcomes.find((item) => item.connectionId === connection.id);
        const targetSyncing = loader.data?.syncing.some((active) => active.id === connection.id) ?? false;
        const targetFailed = Boolean(loader.errorText) ||
          (loader.data?.failed.some((failed) => failed.id === connection.id) ?? false);
        return !targetSyncing &&
          (!outcome?.started || outcome.state !== 'completed' || targetFailed);
      });
      if (failedTargets.length > 0) {
        automaticSyncTargets = failedTargets;
        updateAutomaticSyncFailures(eligibleTargets, failedTargets.map((connection) => {
          const loadFailed = Boolean(loader.errorText) ||
            (loader.data?.failed.some((failed) => failed.id === connection.id) ?? false);
          return { connection, message: automaticSyncFailure(connection, result), loadFailed };
        }));
      } else {
        updateAutomaticSyncFailures(eligibleTargets, []);
      }
    } catch {
      const relevantTargets = eligibleTargets.filter((connection) =>
        episode === recoveryEpisode || scopeParts.checked.some((current) => current.id === connection.id));
      if (relevantTargets.length > 0) {
        logUiEvent('error', 'UI_ISSUES_AUTO_SYNC_FAILED', {
          'ui.component': 'IssuesPage',
          'reason.code': 'SYNC_REQUEST_FAILED',
        });
        automaticSyncError = 'Automatic Sync could not be started.';
        automaticSyncErrorFollowedFailure = true;
        updateAutomaticSyncFailures(relevantTargets, relevantTargets.map((connection) => ({
          connection, message: automaticSyncError, loadFailed: true,
        })));
      }
    } finally {
      syncingConnections = syncingConnections.filter((id) =>
        !eligibleTargets.some((connection) => connection.id === id));
      automaticSyncConnections = automaticSyncConnections.filter((id) =>
        !eligibleTargets.some((connection) => connection.id === id));
    }
  }

  $effect(() => {
    const episode = `${shell.scope ?? 'all'}:${stateFilter}`;
    const data = loader.data;
    const loadError = loader.errorText;
    const activeSyncConnections = [...syncingConnections];
    const activeAutomaticSync = [...automaticSyncConnections];
    untrack(() => {
      if (episode !== recoveryEpisode) {
        recoveryEpisode = episode;
        automaticSyncAttempted = automaticSyncAttempted.filter((id) => syncingConnections.includes(id));
        automaticSyncError = '';
        automaticSyncErrorFollowedFailure = false;
        automaticSyncFailures = [];
        automaticSyncTargets = [];
        backgroundSyncObserved = [];
      }
      if (!data || data.episode !== episode) return;
      const aggregateFailed = loadError
        ? splitScopeConnections(data.connections, shell.scope).checked
        : [];
      const recoveryFailed = [...data.failed, ...aggregateFailed.filter((connection) =>
        !data.failed.some((failed) => failed.id === connection.id))];
      const currentAutomaticSync = activeAutomaticSync.some((id) =>
        recoveryFailed.some((connection) => connection.id === id));
      if (data.syncing.length > 0) {
        automaticSyncAttempted = [...new Set([
          ...automaticSyncAttempted,
          ...data.syncing.map((connection) => connection.id),
        ])];
        backgroundSyncObserved = [...new Set([
          ...backgroundSyncObserved,
          ...data.syncing.map((connection) => connection.id),
        ])];
        automaticSyncTargets = [...data.syncing, ...recoveryFailed.filter((failed) =>
          !data.syncing.some((active) => active.id === failed.id))];
      }
      if (recoveryFailed.length === 0 && !currentAutomaticSync) {
        if (automaticSyncError && automaticSyncErrorFollowedFailure) {
          const operationFailures = automaticSyncFailures.filter((failure) => !failure.loadFailed);
          if (operationFailures.length > 0) {
            automaticSyncFailures = operationFailures;
            automaticSyncError = operationFailures[0]!.message;
            automaticSyncErrorFollowedFailure = false;
            return;
          }
          automaticSyncError = '';
          automaticSyncTargets = [];
          automaticSyncErrorFollowedFailure = false;
          automaticSyncFailures = [];
        } else if (automaticSyncError || data.syncing.length > 0) return;
        automaticSyncAttempted = [];
        automaticSyncTargets = [];
        backgroundSyncObserved = [];
        return;
      }
      const failedBackground = recoveryFailed.filter((connection) => backgroundSyncObserved.includes(connection.id));
      if (failedBackground.length > 0 &&
        !failedBackground.some((connection) => activeSyncConnections.includes(connection.id))) {
        automaticSyncError = 'Automatic Sync did not complete successfully.';
        automaticSyncErrorFollowedFailure = true;
        const failuresById = new Map(automaticSyncFailures
          .filter((failure) => recoveryFailed.some((connection) => connection.id === failure.connection.id))
          .map((failure) => [failure.connection.id, failure]));
        for (const connection of failedBackground) failuresById.set(connection.id, {
          connection, message: automaticSyncError, loadFailed: true,
        });
        automaticSyncFailures = [...failuresById.values()];
        return;
      }
      const unattemptedFailed = recoveryFailed.filter((connection) =>
        !automaticSyncAttempted.includes(connection.id) && !activeSyncConnections.includes(connection.id));
      if (unattemptedFailed.length > 0) {
        const failures = data.failures.filter((failure) =>
          unattemptedFailed.some((connection) => connection.id === failure.connection.id));
        void recoverIssues(unattemptedFailed, episode, loadError
          ? [...failures, ...unattemptedFailed
            .filter((connection) => !failures.some((failure) => failure.connection.id === connection.id))
            .map((connection) => ({ connection, reasonCode: 'SNAPSHOT_READ_FAILED' }))]
          : failures);
      }
    });
  });

  async function loadMore(list: readonly TruncatedSnapshot[], current: readonly ScopedIssue[]) {
    const generation = snapshotGeneration;
    const view = stateFilter;
    loadingMore = true;
    try {
      const more = await loadMoreSnapshotPages<IssueRow>(
        list,
        (conn) => `/api/connections/${encodeURIComponent(conn.id)}/issues?state=${view}`,
        loader.signal,
      );
      if (generation !== snapshotGeneration) return;
      rowsOverride = [...current.filter((r) => !more.reloadedIds.has(r.connection.id)), ...more.entries];
      remainingTruncated = more.truncated;
    } catch (error) {
      if (generation === snapshotGeneration) throw error;
    } finally {
      if (generation === snapshotGeneration) loadingMore = false;
    }
  }

  function switchState(next: 'open' | 'closed' | 'archived') {
    if (stateFilter === next) return;
    automaticSyncAttempted = [];
    automaticSyncError = '';
    automaticSyncErrorFollowedFailure = false;
    automaticSyncFailures = [];
    automaticSyncTargets = [];
    backgroundSyncObserved = [];
    stateFilter = next;
    rowsOverride = null;
    remainingTruncated = null;
    // The episode hides stale rows; keep the checked connections for launch recovery if the new list fails.
    void loader.load();
  }
</script>

<div class="work-page">
  <PageHeader title="Issues" {context}>
    {#snippet controls()}
      <div class="seg-toggle" role="group" aria-label="Issue state">
        <button type="button" aria-pressed={stateFilter === 'open'} onclick={() => switchState('open')}>Open</button>
        <button type="button" aria-pressed={stateFilter === 'closed'} onclick={() => switchState('closed')}>Closed</button>
        <button type="button" aria-pressed={stateFilter === 'archived'} onclick={() => switchState('archived')}>Archived</button>
      </div>
    {/snippet}
    {#snippet actions()}
      {#if !loader.signedOut && scopeParts.checked.length > 0}
        <button type="button" onclick={() => void syncScope()} disabled={manualSyncTargets.length === 0}>
          {scopeSyncing ? 'Syncing…' : 'Sync'}
        </button>
        {#if githubTargets.length > 0}
          <button type="button" class="primary" aria-expanded={creating}
            disabled={createBusy || runStartBusy || scopedStarts.length > 0}
            onclick={() => { if (creating) clearAiRequest(); creating = !creating; createError = ''; }}>
            {#if !creating}<svg class="ext-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d={icons.plus} /></svg>{/if}
            {creating ? 'Close' : 'New work item'}
          </button>
        {/if}
      {/if}
    {/snippet}
  </PageHeader>

  {#if syncNote && !loader.signedOut && ('connection' in syncNote ? inCheckedScope(syncNote.connection) : syncNote.episode === currentEpisode)}
    <p class="sheet notice" role="status">{syncNote.message}</p>
  {/if}
  {#each scopedStarts as pendingRun (pendingRun.requestId)}
    {@const starting = startingConnection === pendingRun.connection.id}
    <div class="sheet notice sync-banner" role="alert">
      <strong>{pendingRun.connection.name}</strong>
      <span>{starting ? 'The work item was created. Finishing the run start…' : pendingRun.error}</span>
      {#if pendingRun.error}
        <button type="button" class="quiet-action" disabled={runStartBusy} onclick={() => void startPendingRun(pendingRun)}>
          {starting ? 'Starting…' : 'Retry starting run'}
        </button>
      {/if}
    </div>
  {/each}

  {#if loader.signedOut}
    <SignedOutPanel
      heading="Sign in to browse issues and start runs"
      detail="Connect a GitHub.com repository in Settings to triage open issues and start Copilot runs."
    />
  {:else if loader.errorText && (!loader.data || loader.data.episode !== currentEpisode)}
    <div class="sheet state-panel">
      <p class="state-heading">Issues are unavailable</p>
      <p class="muted">{loader.errorText}</p>
      <button type="button" class="primary" onclick={() => void loader.load()}>Retry</button>
    </div>
  {:else if !loader.data || loader.data.episode !== currentEpisode}
    <div class="sheet state-panel" aria-busy="true"><p class="muted">Loading issues…</p></div>
  {:else if loader.data.connections.length === 0}
    <div class="sheet state-panel">
      <p class="state-heading">No repositories connected</p>
      <p class="muted">Connect a GitHub.com repository in Settings to sync issues and start runs.</p>
      <a class="primary" href="/settings/repository">Connect a repository</a>
    </div>
  {:else}
    {@const loadedRows = rowsOverride ?? loader.data.rows}
    {@const rows = mergeCreated(loadedRows)}
    {@const notSyncedRepos = loader.data.unsynced}
    {@const syncingRepos = loader.data.syncing}
    {@const failedRepos = loader.data.failed}
    {@const truncatedRepos = remainingTruncated ?? loader.data.truncated}
    {@const filtered = filterRows(rows)}
    {#if creating && selectedCreateConn && editingKey !== composerKey && unsafeToLeave}
      <p role="status" class="notice">Return to the original repository to finish the pending action.</p>
    {:else if creating && selectedCreateConn}
      <form class="sheet composer roomy" onsubmit={(e) => void submitWorkItem(e)}>
        <div class="composer-head">
          <h2>Create work item</h2>
          <p class="muted">Write the issue yourself or send your draft and repository context to Copilot for suggestions. Review the result before publishing to GitHub.</p>
        </div>
        <div class="composer-fields">
          {#if githubTargets.length > 1}
            <div class="field">
              <label for={`${uid}-repo`}>Repository</label>
              <select id={`${uid}-repo`} value={selectedCreateConn.id} disabled={aiBusy || unsafeToLeave || referencedReceipts.length > 0} onchange={(e) => { targetConnectionId = e.currentTarget.value; }}>
                {#each githubTargets as conn (conn.id)}
                  <option value={conn.id}>{conn.name}</option>
                {/each}
              </select>
            </div>
          {/if}
          <AiAssistance mode="whole" bind:prompt={aiPrompt} context={fieldContext} field={aiMode} busy={aiBusy} disabled={createBusy || anyFieldBusy || uploadsPending > 0 || !validLabels}
            canGenerate={hasDraftInput} stage={aiStage} error={createError} note={aiNote} canUndo={!!previousDraft}
            onGenerate={enhanceWithAi} onResult={applyWholeResult} onUndo={() => { if (previousDraft) undoAiEdit(previousDraft); }} />
          {#if newLabels.length > 10}
            <p class="muted">Whole-draft AI considers the first 10 labels. Your full selection will be preserved.</p>
          {/if}
          <div class="field">
            <label for={`${uid}-title`}>Title</label>
            <span class="draft-field">
              <input id={`${uid}-title`} type="text" bind:value={newTitle} required maxlength="256" placeholder="Short imperative summary of the change or bug…" disabled={aiBusy || createBusy || fieldBusy.title} />
              {#if aiBusy}<span class="draft-shimmer" data-testid="draft-loading-title" aria-hidden="true"></span>{/if}
            </span>
            {#key selectedCreateConn.id}
              <AiAssistance mode="field" field="title" context={fieldContext} disabled={aiBusy || createBusy} canUndo={previousFields.title !== undefined}
                onGenerate={(signal, context) => generateField('title', signal, context)} onResult={(value) => applyField('title', value)} onUndo={() => undoField('title')}
                onBusyChange={(busy) => { fieldBusy.title = busy; }} />
            {/key}
          </div>
          <div class="field">
            <div class="field-head">
              <label for={`${uid}-body`}>Description (Markdown)</label>
              <div class="seg-toggle mini-toggle" role="group" aria-label="Description view">
                <button type="button" aria-pressed={!bodyPreview} disabled={aiBusy || createBusy || runStartBusy} onclick={() => { bodyPreview = false; }}>Write</button>
                <button type="button" aria-pressed={bodyPreview} disabled={aiBusy || createBusy || runStartBusy} onclick={() => { bodyPreview = true; }}>Preview</button>
              </div>
            </div>
            <div class="draft-field">
              {#if bodyPreview}
                <div class="composer-preview" inert={aiBusy}>
                  {#if newBody.trim()}
                    <MarkdownPreview markdown={newBody} images={imagePreviews} />
                  {:else}
                    <p class="muted">Nothing to preview yet. Write Markdown or use Generate with AI.</p>
                  {/if}
                </div>
              {:else}
                <textarea id={`${uid}-body`} rows="8" aria-describedby={`${uid}-upload-note`} bind:this={bodyInput} bind:value={newBody} placeholder="Summary, context, requirements, and acceptance criteria…" disabled={aiBusy || createBusy || fieldBusy.description}
                  onpaste={(event) => { const files = event.clipboardData?.files; if (files?.length) { event.preventDefault(); uploadFiles(files); } }}
                  ondragover={(event) => { if (event.dataTransfer?.types.includes('Files')) event.preventDefault(); }}
                  ondrop={(event) => { const files = event.dataTransfer?.files; if (files?.length) { event.preventDefault(); uploadFiles(files); } }}></textarea>
              {/if}
              {#if aiBusy}<span class="draft-shimmer" data-testid="draft-loading-description" aria-hidden="true"></span>{/if}
            </div>
            <input bind:this={fileInput} type="file" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden
              onchange={(event) => { const input = event.currentTarget; if (input.files) uploadFiles(input.files, pickerSelection); input.value = ''; }} />
            <span id={`${uid}-upload-note`}>Pasting, dropping or attaching a screenshot uploads it to the artifact branch. Repository readers can see it before you publish the issue.</span>
            <button type="button" aria-describedby={`${uid}-upload-note`} disabled={aiBusy || createBusy || bodyPreview} onclick={() => { pickerSelection = selection(); fileInput?.click(); }}>Attach screenshot</button>
            {#if attachmentStatus}<p role="status">{attachmentStatus}</p>{/if}
            {#if attachmentError}<p class="notice" role="alert">{attachmentError}</p>{/if}
            {#each recoveries as recovery (recovery.id)}
              <div>
                <span>Screenshot upload needs recovery.</span>
                <button type="button" disabled={aiBusy || createBusy || uploadsPending > 0} onclick={() => void recoverUpload(recovery)}>Recheck screenshot</button>
                {#if recovery.effectId}
                  <button type="button" disabled={aiBusy || createBusy || uploadsPending > 0} onclick={() => void recoverUpload(recovery, true)}>Cancel screenshot upload</button>
                {/if}
              </div>
            {/each}
            {#key selectedCreateConn.id}
              <AiAssistance mode="field" field="description" context={fieldContext} disabled={aiBusy || createBusy} canUndo={previousFields.description !== undefined}
                onGenerate={(signal, context) => generateField('description', signal, context)} onResult={(value) => applyField('description', value)} onUndo={() => undoField('description')}
                onBusyChange={(busy) => { fieldBusy.description = busy; }} />
            {/key}
          </div>
          <div class="field">
            <span class="draft-field">
              <ChoicePicker label="Labels (optional)" options={knownLabels} bind:value={newLabels} disabled={aiBusy || createBusy || fieldBusy.labels} />
              {#if aiBusy}<span class="draft-shimmer" data-testid="draft-loading-labels" aria-hidden="true"></span>{/if}
            </span>
            {#if labelOptionsLoading}<p role="status">Loading labels…</p>{/if}
            {#if labelOptionsError}<p role="alert">Labels could not be loaded. Your draft is preserved.</p>
              <button type="button" disabled={aiBusy || createBusy || fieldBusy.labels} onclick={() => void loadLabelOptions(selectedCreateConn.id, labelRetryPage)}>Retry loading labels</button>
            {/if}
            {#if !validLabels}
              <p role="alert">Remove unavailable labels before continuing.</p>
            {/if}
            {#if labelOptions !== null}
              <div aria-label="Label pages">
                <button type="button" disabled={labelPage === 1 || labelOptionsLoading || aiBusy || createBusy || fieldBusy.labels}
                  onclick={() => void loadLabelOptions(selectedCreateConn.id, labelPage - 1)}>Previous labels</button>
                <span>{`Page ${labelPage}`}</span>
                <button type="button" disabled={!labelHasMore || labelOptionsLoading || aiBusy || createBusy || fieldBusy.labels}
                  onclick={() => void loadLabelOptions(selectedCreateConn.id, labelPage + 1)}>Next labels</button>
              </div>
            {/if}
            {#key selectedCreateConn.id}
              <AiAssistance mode="field" field="labels" context={fieldContext} options={labelOptions ?? []} disabled={aiBusy || createBusy || !validLabels || labelOptions === null || labelOptionsLoading} canUndo={previousFields.labels !== undefined}
                onGenerate={(signal, context) => generateField('labels', signal, context)} onResult={(value) => applyField('labels', value)} onUndo={() => undoField('labels')}
                onBusyChange={(busy) => { fieldBusy.labels = busy; }} />
            {/key}
          </div>
        </div>
        <div class="composer-actions">
          <button type="submit" class="primary" value="create" disabled={aiBusy || anyFieldBusy || createBusy || runStartBusy || uploadsPending > 0 || recoveries.length > 0 || !newTitle.trim() || !validLabels}>
            {createBusy && !runStartBusy ? 'Creating…' : 'Create work item'}
          </button>
          <button type="submit" value="start" disabled={aiBusy || anyFieldBusy || createBusy || runStartBusy || uploadsPending > 0 || recoveries.length > 0 || !newTitle.trim() || !validLabels}>
            Create work item and start agentic run
          </button>
          <button type="submit" value="custom" disabled={aiBusy || anyFieldBusy || createBusy || runStartBusy || uploadsPending > 0 || recoveries.length > 0 || !newTitle.trim() || !validLabels}>
            Create work item and start custom agentic run
          </button>
          <button type="button" onclick={discardComposer}
            disabled={aiBusy || createBusy || runStartBusy || uploadsPending > 0}>Cancel</button>
        </div>
      </form>
    {/if}
    {#if selectedCreateConn}
      <CustomRunDialog
        bind:open={customRunOpen}
        connectionId={selectedCreateConn.id}
        lifetime={loader.signal}
        onConfirm={confirmCustomRun}
      />
    {/if}
    {#if editing}
      <IssueEditDialog connectionId={editing.connection.id} issueKey={editing.item.key} lifetime={loader.signal}
        onClose={() => { editing = null; }}
        onSaved={(issue, baselineRevision) => {
          const entry = editing;
          if (!entry) return;
          rowsOverride = (rowsOverride ?? loader.data?.rows ?? []).map((row) =>
            rowId(row.connection.id, row.item.key) === rowId(entry.connection.id, issue.key) ? { ...row, item: issue } : row);
          editedRows = [{ connection: entry.connection, item: issue, baselineRevision }, ...editedRows.filter((row) =>
            rowId(row.connection.id, row.item.key) !== rowId(entry.connection.id, issue.key))];
          createdRows = createdRows.map((row) =>
            rowId(row.connection.id, row.item.key) === rowId(entry.connection.id, issue.key) ? { ...row, item: issue } : row);
          editing = null;
          syncNote = { connection: entry.connection, message: `Updated work item #${issue.key} in ${entry.connection.name}.` };
          void loader.load();
        }} />
    {/if}
    <Coverage unchecked={scopeParts.unchecked} checked={scopeParts.checked.length} onChecked={() => void loader.load()} />

    {#if automaticSyncError}
      {#if automaticSyncFailures.some((failure) => failure.loadFailed)}
        <p class="sheet notice" role="alert">
          {`Could not load issues for ${automaticSyncFailures
            .filter((failure) => failure.loadFailed).map((failure) => failure.connection.name).join(', ')}.`}
        </p>
      {/if}
      {#each automaticSyncFailures as failure (`${failure.connection.id}:${failure.message}`)}
        <p class="sheet notice sync-banner">{`${failure.connection.name}: ${failure.message} Use Sync to try again.`}</p>
      {:else}
        <p class="sheet notice sync-banner">{`${automaticSyncError} Use Sync to try again.`}</p>
      {/each}
    {:else if automaticScopeSyncing || failedRepos.length > 0
      && (scopeSyncing || syncingRepos.length > 0 || failedRepos.some((connection) =>
        !automaticSyncAttempted.includes(connection.id)))}
      <p class="sheet notice sync-banner" role="status">
        {`Syncing ${automaticSyncTargets.length > 0
          ? (automaticScopeTargets.length > 0 ? automaticScopeTargets : automaticSyncTargets)
            .map((c) => c.name).join(', ')
          : failedRepos.map((c) => c.name).join(', ')} to reload issues…`}
      </p>
    {:else if failedRepos.length > 0}
      <p class="sheet notice" role="alert">
        {`Could not load issues for ${failedRepos.map((c) => c.name).join(', ')}.`}
      </p>
    {/if}

    {#if truncatedRepos.length > 0}
      <p class="sheet notice sync-banner" role="status">
        {`Showing partial results for ${truncatedRepos.map((t) => t.connection.name).join(', ')}.`}
        <button type="button" class="quiet-action" onclick={() => void loadMore(truncatedRepos, loadedRows)} disabled={loadingMore}>
          {loadingMore ? 'Loading…' : 'Load more'}
        </button>
      </p>
    {/if}

    {#if notSyncedRepos.length > 0}
      <p class="sheet notice sync-banner">
        {`${notSyncedRepos.map((c) => c.name).join(', ')} ${notSyncedRepos.length === 1 ? 'has' : 'have'} not synced yet.`}
        <button type="button" class="quiet-action" onclick={() => void syncScope()} disabled={manualSyncTargets.length === 0}>Sync now</button>
      </p>
    {/if}

    {#if syncingRepos.length > 0}
      <p class="sheet notice sync-banner" role="status">
        {`Syncing ${syncingRepos.map((c) => c.name).join(', ')} in the background…`}
      </p>
    {/if}

    {#if collisionNotice}<p class="sheet notice" role="status">{collisionNotice}</p>{/if}
    {#if collisionError}<p class="sheet notice" role="alert">{collisionError}</p>{/if}

    {#each duplicateCollisions as collision (collision.key)}
      <div class="sheet notice collision-banner" role="alert">
        <p>
          <strong>{`Duplicate active runs on #${collision.localRun.workItemKey}`}</strong>
          {` (${collision.localRun.title}): local run `}
          <a href={`/runs/${encodeURIComponent(collision.localRun.runId)}`}>{collision.localRun.runId}</a>
          {` and remote run `}
          <a href={`/runs/${encodeURIComponent(collision.remoteRun.runId)}`}>{collision.remoteRun.runId}</a>
          {` (${mirroredDeviceLabel(collision.remoteRun.ownership)}).`}
        </p>
        <div class="inline-actions">
          <button
            type="button"
            class="danger-action"
            disabled={collisionBusy}
            onclick={() => void resolveCollision('local', collision.localRun.runId, collision.remoteRun.runId)}
          >
            Stop local run
          </button>
          <button
            type="button"
            class="danger-action"
            disabled={collisionBusy}
            onclick={() => void resolveCollision('remote', collision.localRun.runId, collision.remoteRun.runId)}
          >
            Stop remote run
          </button>
        </div>
      </div>
    {/each}

    <div class="sheet controls-bar">
      <label class="sr-only" for={`${uid}-search`}>Search issues</label>
      <input id={`${uid}-search`} class="search-input" type="search" bind:value={query} placeholder="Filter by #number, title, author, or repository…" />
      <div class="facets" role="group" aria-label="Issue filters">
        <button type="button" class="facet" aria-pressed={factoryOnly} onclick={() => { factoryOnly = !factoryOnly; }}>
          Created in Factory <span data-numeric>{rows.filter((r) => r.item.createdInFactory === true).length}</span>
        </button>
        <button type="button" class="facet" aria-pressed={hasRunOnly} onclick={() => { hasRunOnly = !hasRunOnly; }}>
          Has active run <span data-numeric>{rows.filter((r) => r.item.run).length}</span>
        </button>
        <button type="button" class="facet" aria-pressed={unassignedOnly} onclick={() => { unassignedOnly = !unassignedOnly; }}>
          Unassigned <span data-numeric>{rows.filter((r) => r.item.assignees.length === 0).length}</span>
        </button>
      </div>
      <span class="muted count-meta" data-numeric>{plural(filtered.length, 'issue', 'issues')}</span>
    </div>

    {#if filtered.length === 0}
      <div class="sheet state-panel">
        <p class="state-heading">{`No ${stateFilter} issues match`}</p>
        <p class="muted">{query || factoryOnly || hasRunOnly || unassignedOnly ? 'Clear or adjust the filters to see more issues.' : `No ${stateFilter} issues found in the synced snapshots.`}</p>
      </div>
    {:else}
      <section class="sheet" aria-label="Issues list">
        <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
        <div class="table-wrap compact-list" tabindex="0" role="region" aria-label="Issues table">
          <table class="work-table" data-numeric>
            <thead>
              <tr>
                <th scope="col">Issue</th>
                <th scope="col">Title</th>
                {#if shell.scope === null}<th scope="col">Repository</th>{/if}
                <th scope="col">Run / PR</th>
                <th scope="col">Assignees</th>
                <th scope="col">Opened</th>
              </tr>
            </thead>
            <tbody use:listKeys>
              {#each filtered as entry (rowId(entry.connection.id, entry.item.key))}
                {@const issue = entry.item}
                {@const key = rowId(entry.connection.id, issue.key)}
                {@const isOpen = expandedKey === key}
                <tr class:open-row={isOpen}>
                  <td class="mono">{`#${issue.key}`}</td>
                  <td class="title-cell">
                    <button type="button" data-row-primary class="row-toggle" aria-expanded={isOpen}
                      aria-controls={isOpen ? `${uid}-detail-${key}` : undefined} onclick={() => void toggleIssue(entry)}>
                      <svg class="disclosure" aria-hidden="true" viewBox="0 0 24 24"><path d={icons.chevron} /></svg>
                      {issue.title}
                    </button>
                    {#if issue.createdInFactory}
                      <span class="factory-badge">Created in Factory</span>
                    {/if}
                    {#if issue.state === 'open'}
                      <button type="button" class="quiet-action edit" aria-label={`Edit work item #${issue.key}`} onclick={() => { editing = entry; }}>Edit</button>
                    {/if}
                  </td>
                  {#if shell.scope === null}
                    <td class="muted repo-cell">{entry.connection.name}</td>
                  {/if}
                  <td>
                    {#if issue.run}
                      <a class="run-link" use:remember={key} href={`/runs/${encodeURIComponent(issue.run.runId)}`}>
                        <StatusChip status={{ family: 'working', label: issue.run.relation === 'parent' ? 'Run in flight' : 'Piece of run' }} />
                      </a>
                    {:else if issue.linkedPr}
                      <a href={issue.linkedPr.url} target="_blank" rel="noreferrer">{`PR #${issue.linkedPr.key}`}</a>
                    {:else}
                      <span class="muted">{issue.state === 'open' ? 'No run' : '—'}</span>
                    {/if}
                  </td>
                  <td class="muted">
                    {issue.assignees.length > 0 ? issue.assignees.map((a) => a.displayName).join(', ') : 'Unassigned'}
                  </td>
                  <td class="muted"><When at={issue.createdAt} ago /></td>
                </tr>
                {#if isOpen}
                  <tr class="detail-row">
                    <td colspan={shell.scope === null ? 6 : 5}>
                      <div class="detail-panel roomy" id={`${uid}-detail-${key}`}>
                        <div class="detail-bar">
                          <strong>Run configuration</strong>
                          <a class="control-link" href={issue.url} target="_blank" rel="noreferrer">
                            <span>{`Open on ${entry.connection.provider === 'github' ? 'GitHub' : 'Azure DevOps'}`}</span>
                            <svg class="ext-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d={icons.external} /></svg>
                          </a>
                          {#if startedRunId}
                            <a class="primary" use:remember={`detail:${key}`} href={`/runs/${encodeURIComponent(startedRunId)}`}>Open started run</a>
                          {:else if issue.run}
                            <a class="primary" use:remember={`detail:${key}`} href={`/runs/${encodeURIComponent(issue.run.runId)}`}>Open run</a>
                          {:else if issue.state === 'open' && issue.run === null &&
                            pendingStarts.get(entry.connection.id)?.issue.key !== issue.key}
                            <RunLaunch
                              connectionId={entry.connection.id}
                              {issue}
                              lifetime={loader.signal}
                              onStarted={(runId) => { startedRunId = runId; shell.refreshSummary?.(); }}
                              onAccessLost={() => false}
                            />
                          {:else if !issue.launch.available}
                            <span class="muted">{reasonText(issue.launch.reasonCode)}</span>
                          {/if}
                        </div>

                        <section class="description" aria-label="Issue details">
                        <div class="byline"><strong>Description</strong><span class="muted">{issue.author?.displayName ?? 'Unknown author'}</span></div>
                        {#if detailLoading}
                          <p class="muted">Loading issue details…</p>
                        {:else if detailError}
                          <p class="muted">{detailError}</p>
                        {:else if detail}
                          {#if detail.description.content.trim()}
                            {#if detail.description.format === 'text'}
                              <p class="pre-body">{detail.description.content}</p>
                            {:else if detail.description.format === 'markdown'}
                              <div class="md-body"><MarkdownPreview markdown={detail.description.content} /></div>
                            {:else}
                              <div class="md-body">{@html sanitizeHtml(detail.description.content)}</div>
                            {/if}
                          {:else}
                            <p class="muted">No description provided.</p>
                          {/if}
                          {#if detail.comments.items.length > 0}
                            <div class="comments-block">
                              <strong>{`Recent comments (${Math.min(5, detail.comments.items.length)}${detail.comments.nextCursor || detail.comments.items.length > 5 ? '+' : ''})`}</strong>
                              <ul class="comments-list">
                                {#each detail.comments.items.slice(0, 5) as comment (comment.id)}
                                  <li>
                                    <span class="comment-meta">
                                      <strong>{comment.author?.displayName ?? 'Unknown'}</strong>
                                      <span class="muted"><When at={comment.createdAt} ago /></span>
                                    </span>
                                    <p class="comment-text">{comment.body.content}</p>
                                  </li>
                                {/each}
                              </ul>
                            </div>
                          {:else}
                            <p class="muted">No recent comments.</p>
                          {/if}
                        {/if}
                        </section>
                      </div>
                    </td>
                  </tr>
                {/if}
              {/each}
            </tbody>
          </table>
        </div>
      </section>
    {/if}
  {/if}
</div>

<style>
  .work-page { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-3); overflow-wrap: anywhere; }
  .sr-only { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .seg-toggle { display: inline-flex; }
  .seg-toggle button { border-radius: 0; border-color: var(--line); }
  .seg-toggle button:first-child { border-radius: var(--radius) 0 0 var(--radius); }
  .seg-toggle button:last-child { border-radius: 0 var(--radius) var(--radius) 0; margin-inline-start: -1px; }
  .seg-toggle button[aria-pressed='true'] { position: relative; z-index: 1; border-color: var(--action); background: var(--selection); color: var(--action-hover); }

  .sync-banner { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .controls-bar { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-3); padding: var(--space-3) var(--space-4); }
  .search-input { flex: 1 1 240px; min-inline-size: 0; }
  .facets { display: flex; flex-wrap: wrap; gap: var(--space-2); }
  .facet { display: inline-flex; align-items: center; gap: var(--space-1); border-color: var(--line); font-size: var(--text-label); }
  .facet[aria-pressed='true'] { border-color: var(--action); background: var(--selection); color: var(--action-hover); }
  .count-meta { margin-inline-start: auto; font-size: var(--text-label); }

  .table-wrap { container-type: inline-size; }
  .work-table { inline-size: 100%; border-collapse: collapse; text-align: left; }
  .work-table th, .work-table td { padding: 4px var(--space-3); border-block-start: 1px solid var(--line); vertical-align: middle; }
  .work-table thead th { border-block-start: 0; background: var(--quiet); color: var(--muted); font-size: var(--text-label); font-weight: 650; }
  .work-table tbody tr:hover:not(.open-row) { background: var(--quiet); }
  .open-row { background: var(--selection); color: var(--action-hover); }
  .work-table .detail-row td { padding: 0; background: var(--surface); }
  .detail-panel { display: grid; grid-template-columns: minmax(0, 1fr) minmax(290px, 34%); align-items: start; }
  .detail-bar { grid-area: 1 / 2; display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-3); background: var(--canvas); padding: var(--space-4); min-width: 0; }
  .detail-bar strong { flex-basis: 100%; }
  .description { min-inline-size: 0; padding: var(--space-4) var(--space-5); display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-4); }
  .byline { display: flex; align-items: baseline; justify-content: space-between; gap: var(--space-3); }
  .byline span, .edit { font-size: var(--text-label); }
  .md-body { overflow: auto; }
  .mono { font: var(--text-label)/1.4 var(--mono); color: var(--muted); }
  .title-cell { inline-size: 40%; }
  .factory-badge {
    display: inline-flex;
    align-items: center;
    margin-inline-start: var(--space-2);
    padding: 1px 6px;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--quiet);
    color: var(--muted);
    font-size: var(--text-label);
    font-weight: 500;
    vertical-align: middle;
  }
  .row-toggle { border: 0; padding: 0; background: transparent; color: inherit; font-weight: 600; text-align: left; overflow-wrap: anywhere; }
  .row-toggle:hover { background: transparent; color: var(--link); text-decoration: underline; }
  .repo-cell { max-inline-size: 160px; font-size: var(--text-label); }
  .run-link { text-decoration: none; }
  .ext-icon { inline-size: 13px; block-size: 13px; }
  .pre-body { margin: 0; white-space: pre-wrap; }
  .md-body :global(p) { margin: 0 0 var(--space-2); }
  .md-body :global(p:last-child) { margin-block-end: 0; }
  .comments-block { display: grid; gap: var(--space-2); padding-block-start: var(--space-3); border-block-start: 1px solid var(--line); }
  .comments-list { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
  .comments-list li { display: grid; gap: 2px; padding-block: var(--space-2); }
  .comments-list li + li { border-block-start: 1px solid var(--line); }
  @container (max-width: 719px) {
    .detail-panel { grid-template-columns: minmax(0, 1fr); }
    .detail-bar { grid-area: 2 / 1; }
    .work-table, tbody { display: block; }
    thead { position: absolute; clip-path: inset(50%); inline-size: 1px; overflow: hidden; }
    tr { display: flex; align-items: center; flex-wrap: wrap; border-top: 1px solid var(--line); }
    .work-table td { border: 0; padding-block: 3px; min-inline-size: 0; }
    .title-cell { flex: 1 1 calc(100% - 76px); }
    .detail-row td { inline-size: 100%; }
  }
  .comment-meta { display: flex; gap: var(--space-2); font-size: var(--text-label); }
  .comment-text { margin: 0; white-space: pre-wrap; }
  .composer { display: grid; gap: var(--space-4); padding: var(--space-5); border-color: var(--action); animation: sf-reveal 180ms ease-out both; }
  .composer-head { display: grid; gap: var(--space-1); }
  .composer-head h2 { margin: 0; font-size: var(--text-section); font-weight: 700; }
  .composer-head p { margin: 0; font-size: var(--text-body); }
  .composer-fields { display: grid; gap: var(--space-3); }
  .composer-fields :where(label, .field) { display: grid; gap: var(--space-1); font-size: var(--text-label); font-weight: 600; color: var(--muted); }
  .composer-fields textarea { inline-size: 100%; padding: var(--space-2) var(--space-3); border: 1px solid var(--stroke); border-radius: var(--radius); font: inherit; color: var(--ink); font-weight: 400; }
  .draft-field { position: relative; display: block; min-inline-size: 0; }
  .draft-field input { inline-size: 100%; }
  .draft-shimmer {
    position: absolute;
    inset: 0;
    border-radius: var(--radius);
    background: linear-gradient(100deg, var(--quiet) 25%, var(--selection) 50%, var(--quiet) 75%);
    background-size: 200% 100%;
    animation: draft-shimmer 1.5s ease-in-out infinite;
    pointer-events: none;
  }
  @keyframes draft-shimmer { from { background-position: 100% 0; } to { background-position: -100% 0; } }
  @media (prefers-reduced-motion: reduce) { .draft-shimmer { animation: none; } }
  .field-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
  .mini-toggle button { min-height: var(--target); padding: 2px 10px; font-size: var(--text-label); }
  .composer-preview {
    min-block-size: 140px;
    padding: var(--space-3);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--canvas);
    color: var(--ink);
    font-weight: 400;
  }
  .composer-preview p { margin: 0; font-size: var(--text-body); }
  .composer-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
</style>
