<script lang="ts">
  import { onDestroy } from 'svelte';
  import { marked } from 'marked';
  import type { ApiDto } from '../../shared/api/schemas.js';
  import {
    ATTACHMENT_MAX_BYTES, ATTACHMENT_MAX_COUNT, attachmentMimeTypes, preflightAttachmentImage,
    sanitizeAttachmentDisplayName, type AttachmentUploadResponse,
  } from '../../shared/attachments.js';
  import { classifyDraftFailure, draftFailureMessage, type DraftFailureCategory } from '../../shared/work-item-draft.js';
  import MarkdownPreview from '../format/MarkdownPreview.svelte';
  import When from '../format/When.svelte';
  import { sanitizeHtml } from '../markdown.js';
  import { problemCode, readPortal, requestVersion } from '../portal-read.js';
  import { createPageLoader } from '../runs/page-loader.svelte.js';
  import {
    confirmedRunId, defaultRunLaunch, readRunOptions, startRun, type RunLaunch as RunLaunchInput,
  } from '../runs/run-api.js';
  import RunLaunch from '../runs/RunLaunch.svelte';
  import { reasonText } from '../runs/labels.js';
  import Coverage from '../shell/Coverage.svelte';
  import { useShell } from '../shell/context.js';
  import { icons } from '../shell/icons.js';
  import PageHeader from '../shell/PageHeader.svelte';
  import SignedOutPanel from '../shell/SignedOutPanel.svelte';
  import StatusChip from '../status/StatusChip.svelte';
  import CustomRunDialog from './CustomRunDialog.svelte';
  import {
    loadMoreSnapshotPages, loadScopedSnapshots, plural, scopeContextLabel, splitScopeConnections, syncConnections,
    type Connection, type TruncatedSnapshot,
  } from './scope-sync.js';

  type IssueRow = ApiDto<'issue'>['issue'];
  interface ScopedIssue { connection: Connection; item: IssueRow }
  interface IssuesData { connections: Connection[]; rows: ScopedIssue[]; unsynced: Connection[]; syncing: Connection[]; failed: Connection[]; truncated: TruncatedSnapshot[] }
  interface PendingRunStart { connection: Connection; issue: IssueRow; requestId: string; launch: RunLaunchInput | undefined; error: string }

  const shell = useShell();
  const uid = $props.id();
  const detailReads = requestVersion();

  let stateFilter = $state<'open' | 'closed'>('open');
  let query = $state('');
  let hasRunOnly = $state(false);
  let unassignedOnly = $state(false);
  let syncing = $state(false);
  let syncNote = $state('');
  let loadingMore = $state(false);
  let rowsOverride = $state<ScopedIssue[] | null>(null);
  let remainingTruncated = $state<TruncatedSnapshot[] | null>(null);

  let creating = $state(new URLSearchParams(location.search).get('new') === '1');
  let targetConnectionId = $state('');
  let aiPrompt = $state('');
  let newTitle = $state('');
  let newBody = $state('');
  let newLabels = $state('');
  let bodyPreview = $state(false);
  let aiBusy = $state(false);
  let aiRequestId = 0;
  let aiRequestController: AbortController | null = null;
  let aiNote = $state('');
  let previousDraft = $state<{ title: string; body: string; labels: string } | null>(null);
  let createBusy = $state(false);
  let createError = $state('');
  let createdRows = $state<ScopedIssue[]>([]);
  let customRunOpen = $state(false);
  let runStartBusy = $state(false);
  let pendingRun = $state<PendingRunStart | null>(null);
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
      const bytes = new Uint8Array(await file.arrayBuffer());
      const { mimeType } = preflightAttachmentImage(bytes, file.type);
      let binary = '';
      for (let offset = 0; offset < bytes.length; offset += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
      }
      const { csrfToken } = await readPortal<ApiDto<'csrf'>>('/api/auth/csrf', loader.signal);
      command = { id, connectionId, batch, displayName: sanitizeAttachmentDisplayName(file.name),
        mimeType, contentBase64: btoa(binary), busy: false };
      const receipt = await readPortal<AttachmentUploadResponse>(
        `/api/connections/${encodeURIComponent(connectionId)}/attachments`, loader.signal, {
          method: 'POST', headers: { 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' },
          body: JSON.stringify({ requestId: id, batchId: batch, displayName: command.displayName,
            mimeType, contentBase64: command.contentBase64 }),
        },
      );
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
      const { csrfToken } = await readPortal<ApiDto<'csrf'>>('/api/auth/csrf', loader.signal);
      const base = `/api/connections/${encodeURIComponent(item.connectionId)}/attachments`;
      const headers = { 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' };
      if (cancel && item.effectId) {
        const response = await fetch(`${base}/${encodeURIComponent(item.effectId)}/cancel`, {
          method: 'POST', headers, body: '{}', signal: loader.signal,
        });
        if (!response.ok) throw new Error('Cancel failed');
        try {
          const receipt = await readPortal<AttachmentUploadResponse>(`${base}/${encodeURIComponent(item.effectId)}/recheck`,
            loader.signal, { method: 'POST', headers, body: '{}' });
          receipts = [...receipts, receipt];
        } catch (error) {
          if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ATTACHMENT_ABANDONED')) throw error;
        }
      } else {
        let receipt: AttachmentUploadResponse | undefined;
        if (item.effectId) {
          try {
            receipt = await readPortal<AttachmentUploadResponse>(`${base}/${encodeURIComponent(item.effectId)}/recheck`,
              loader.signal, { method: 'POST', headers, body: '{}' });
          } catch (error) {
            if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ATTACHMENT_RETRYABLE')) throw error;
          }
        }
        if (!receipt) receipt = await readPortal<AttachmentUploadResponse>(base, loader.signal, {
          method: 'POST', headers, body: JSON.stringify({ requestId: item.id, batchId: item.batch,
            displayName: item.displayName, mimeType: item.mimeType, contentBase64: item.contentBase64 }),
        });
        receipts = [...receipts, receipt];
        newBody = newBody.replace(placeholder, `![screenshot](${receipt.url})`);
      }
      recoveries = recoveries.filter((entry) => entry.id !== item.id);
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

  const loader = createPageLoader<IssuesData>(
    async (signal) => {
      const { items } = await readPortal<ApiDto<'connections'>>('/api/connections', signal);
      const targets = splitScopeConnections(items, shell.scope).checked;
      if (targets.length === 0) return { data: { connections: items, rows: [], unsynced: [], syncing: [], failed: [], truncated: [] }, freshness: null };
      const loaded = await loadScopedSnapshots<IssueRow>(
        targets,
        (conn) => `/api/connections/${encodeURIComponent(conn.id)}/issues?state=${stateFilter}`,
        signal,
      );
      rowsOverride = null;
      remainingTruncated = null;
      return {
        data: { connections: items, rows: loaded.entries, unsynced: loaded.unsynced, syncing: loaded.syncing, failed: loaded.failed, truncated: loaded.truncated },
        freshness: loaded.freshness,
      };
    },
    'Issues could not be loaded. Try again.',
    {
      watchScope: true,
      pollMs: 4_000,
      pollWhile: (d) => (d.unsynced.length > 0 || d.syncing.length > 0 || d.failed.length > 0) && !syncing,
      onBeforeLoad: () => { expandedKey = null; detail = null; detailError = ''; startedRunId = null; },
    },
  );

  const scopeParts = $derived(splitScopeConnections(loader.data?.connections ?? [], shell.scope));
  const githubTargets = $derived(scopeParts.checked.filter((c) => c.provider === 'github'));
  const selectedCreateConn = $derived(
    githubTargets.find((c) => c.id === targetConnectionId) ?? githubTargets[0] ?? null,
  );
  const context = $derived(scopeContextLabel(shell.scope, shell.scopeName, scopeParts.checked.length, scopeParts.inScope.length));
  const rowId = (connectionId: string, key: string) => `${connectionId}::${key}`;
  function mergeCreated(base: readonly ScopedIssue[]): ScopedIssue[] {
    if (stateFilter !== 'open' || createdRows.length === 0) return [...base];
    const seen = new Set(base.map((r) => rowId(r.connection.id, r.item.key)));
    return [...createdRows.filter((r) => !seen.has(rowId(r.connection.id, r.item.key))), ...base];
  }

  async function startPendingRun() {
    if (runStartBusy || !pendingRun) return;
    runStartBusy = true;
    const pending = pendingRun;
    pendingRun = { ...pending, error: '' };
    let attempted = pending;
    try {
      const options = pending.launch ? undefined : await readRunOptions(pending.connection.id, null, loader.signal);
      const launch = pending.launch ?? (options && defaultRunLaunch(options));
      if (!launch) throw new Error('Run options unavailable');
      attempted = { ...pending, launch };
      pendingRun = attempted;
      const receipt = await startRun(pending.connection.id, {
        startRequestId: pending.requestId, workItemKey: pending.issue.key, ...launch,
      }, loader.signal);
      const runId = confirmedRunId(receipt);
      createdRows = createdRows.map((row) =>
        row.connection.id === pending.connection.id && row.item.key === pending.issue.key
          ? { ...row, item: { ...row.item, run: { runId, relation: 'parent' } } }
          : row);
      startedRunId = runId;
      syncNote = `✨ Created work item #${pending.issue.key} in ${pending.connection.name} and started a run.`;
      pendingRun = null;
      shell.refreshSummary?.();
    } catch {
      pendingRun = {
        ...attempted,
        error: `Work item #${pending.issue.key} was created, but its run could not be started. The work item will not be created again.`,
      };
    } finally {
      runStartBusy = false;
    }
  }

  const hasDraftInput = $derived(Boolean(aiPrompt.trim() || newTitle.trim() || newBody.trim()));
  const aiMode = $derived<'generate' | 'enhance'>(newTitle.trim() || newBody.trim() ? 'enhance' : 'generate');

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

  onDestroy(() => {
    aiRequestId += 1;
    aiRequestController?.abort();
    aiRequestController = null;
  });

  async function enhanceWithAi() {
    const conn = selectedCreateConn;
    if (!conn || aiBusy || createBusy || uploadsPending || !hasDraftInput) return;
    const mode = aiMode;
    const requestId = ++aiRequestId;
    const requestController = new AbortController();
    aiRequestController = requestController;
    const signal = AbortSignal.any([loader.signal, requestController.signal]);
    const isCurrentRequest = () => aiRequestId === requestId
      && !signal.aborted
      && creating
      && selectedCreateConn?.id === conn.id;
    aiBusy = true;
    createError = '';
    aiNote = '';
    const before = { title: newTitle, body: newBody, labels: newLabels };
    try {
      const { csrfToken } = await readPortal<ApiDto<'csrf'>>('/api/auth/csrf', signal);
      if (!isCurrentRequest()) return;
      const labels = newLabels.split(',').map((s) => s.trim()).filter(Boolean);
      const payload: ApiDto<'draftIssue'> = {
        mode,
        ...(aiPrompt.trim() && { prompt: aiPrompt.trim() }),
        ...(newTitle.trim() && { title: newTitle.trim() }),
        ...(newBody.trim() && { body: newBody.trim() }),
        ...(labels.length > 0 && { labels }),
      };
      const drafted = await readPortal<ApiDto<'draftedIssue'>>(
        `/api/connections/${encodeURIComponent(conn.id)}/issues/draft`,
        signal,
        {
          method: 'POST',
          headers: { 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
      );
      if (!isCurrentRequest()) return;
      previousDraft = before;
      newTitle = drafted.title;
      newBody = drafted.body;
      newLabels = drafted.labels.join(', ');
      aiNote = mode === 'generate'
        ? '✨ Generated a structured title, description, and labels — review before creating.'
        : '✨ Enhanced your draft with clear structure and acceptance criteria — review before creating.';
    } catch (error) {
      if (!isCurrentRequest()) return;
      const code = problemCode(error);
      const category = (code && draftProblemCategories[code]) || classifyDraftFailure(error);
      createError = draftFailureMessage(category, mode);
    } finally {
      if (aiRequestId === requestId) {
        aiBusy = false;
        aiRequestController = null;
      }
    }
  }

  function undoAiEdit(draft: { title: string; body: string; labels: string }) {
    newTitle = draft.title;
    newBody = draft.body;
    newLabels = draft.labels;
    previousDraft = null;
    aiNote = 'Restored your previous draft.';
  }

  async function createWorkItem(launch?: RunLaunchInput, shouldStart = launch !== undefined) {
    if (aiBusy || createBusy || runStartBusy || pendingRun || uploadsPending || recoveries.length) return;
    const conn = selectedCreateConn;
    const title = newTitle.trim();
    if (!conn || !title) return;
    if (referencedReceipts.length && attachmentConnectionId !== conn.id) {
      attachmentError = 'Return to the original repository or remove its screenshots before publishing.';
      return;
    }
    createBusy = true;
    createError = '';
    const requestId = shouldStart ? crypto.randomUUID() : null;
    try {
      const { csrfToken } = await readPortal<ApiDto<'csrf'>>('/api/auth/csrf', loader.signal);
      const labels = newLabels.split(',').map((s) => s.trim()).filter(Boolean);
      const payload: ApiDto<'createIssue'> = { title };
      if (newBody.trim()) payload.body = newBody.trim();
      if (labels.length > 0) payload.labels = labels;
      if (referencedReceipts.length) {
        payload.attachmentBatchId = attachmentBatch;
        payload.attachmentReceiptIds = referencedReceipts.map((receipt) => receipt.id);
      }
      const { issue } = await readPortal<ApiDto<'issueCreated'>>(
        `/api/connections/${encodeURIComponent(conn.id)}/issues`,
        loader.signal,
        {
          method: 'POST',
          headers: { 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
      );
      createdRows = [{ connection: conn, item: issue }, ...createdRows];
      syncNote = `✨ Created work item #${issue.key} in ${conn.name}.`;
      aiPrompt = '';
      newTitle = '';
      newBody = '';
      receipts = [];
      attachmentBatch = crypto.randomUUID();
      attachmentConnectionId = '';
      newLabels = '';
      previousDraft = null;
      aiNote = '';
      bodyPreview = false;
      creating = false;
      stateFilter = 'open';
      expandedKey = rowId(conn.id, issue.key);
      if (requestId) {
        pendingRun = { connection: conn, issue, requestId, launch, error: '' };
        syncNote = `✨ Created work item #${issue.key} in ${conn.name}. Starting a run…`;
        await startPendingRun();
      } else shell.refreshSummary?.();
    } catch {
      createError = 'Could not create the work item. Confirm the GitHub App has Issues: write permission on this repository.';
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
        if (hasRunOnly && !issue.run) return false;
        if (unassignedOnly && issue.assignees.length > 0) return false;
        if (q && !`#${issue.key} ${issue.title} ${connection.name} ${issue.author?.displayName ?? ''}`.toLowerCase().includes(q)) return false;
        return true;
      })
      .toSorted((left, right) => right.item.createdAt.localeCompare(left.item.createdAt));
  }

  async function toggleIssue(entry: ScopedIssue) {
    const id = rowId(entry.connection.id, entry.item.key);
    if (expandedKey === id) {
      expandedKey = null;
      detail = null;
      detailError = '';
      startedRunId = null;
      return;
    }
    expandedKey = id;
    detail = null;
    detailError = '';
    startedRunId = null;
    detailLoading = true;
    const ticket = detailReads.next();
    try {
      const loaded = await readPortal<ApiDto<'issue'>>(
        `/api/connections/${encodeURIComponent(entry.connection.id)}/issues/${encodeURIComponent(entry.item.key)}`,
        loader.signal,
      );
      if (detailReads.current(ticket)) detail = loaded;
    } catch {
      if (detailReads.current(ticket)) detailError = 'Issue details could not be loaded.';
    } finally {
      if (detailReads.current(ticket)) detailLoading = false;
    }
  }

  async function syncScope() {
    if (syncing || scopeParts.checked.length === 0) return;
    syncing = true;
    syncNote = '';
    try {
      syncNote = await syncConnections(scopeParts.checked, loader.signal);
      await loader.load();
    } catch {
      syncNote = 'Sync could not be started. Try again.';
    } finally {
      syncing = false;
    }
  }

  async function loadMore(list: readonly TruncatedSnapshot[], current: readonly ScopedIssue[]) {
    loadingMore = true;
    try {
      const more = await loadMoreSnapshotPages<IssueRow>(
        list,
        (conn) => `/api/connections/${encodeURIComponent(conn.id)}/issues?state=${stateFilter}`,
        loader.signal,
      );
      rowsOverride = [...current.filter((r) => !more.reloadedIds.has(r.connection.id)), ...more.entries];
      remainingTruncated = more.truncated;
    } finally {
      loadingMore = false;
    }
  }

  function switchState(next: 'open' | 'closed') {
    if (stateFilter === next) return;
    stateFilter = next;
    void loader.load();
  }
</script>

<div class="work-page">
  <PageHeader title="Issues" {context}>
    {#snippet controls()}
      <div class="seg-toggle" role="group" aria-label="Issue state">
        <button type="button" aria-pressed={stateFilter === 'open'} onclick={() => switchState('open')}>Open</button>
        <button type="button" aria-pressed={stateFilter === 'closed'} onclick={() => switchState('closed')}>Closed</button>
      </div>
    {/snippet}
    {#snippet actions()}
      {#if !loader.signedOut && scopeParts.checked.length > 0}
        <button type="button" onclick={() => void syncScope()} disabled={syncing}>
          {syncing ? 'Syncing…' : 'Sync'}
        </button>
        {#if githubTargets.length > 0}
          <button type="button" class="primary" aria-expanded={creating}
            disabled={createBusy || runStartBusy || !!pendingRun}
            onclick={() => { creating = !creating; createError = ''; }}>
            {creating ? 'Close' : '✨ New work item'}
          </button>
        {/if}
      {/if}
    {/snippet}
  </PageHeader>

  {#if loader.signedOut}
    <SignedOutPanel
      heading="Sign in to browse issues and start runs"
      detail="Connect your GitHub or Azure DevOps repositories in Settings to triage open issues and launch Copilot team runs."
    />
  {:else if loader.errorText && !loader.data}
    <div class="sheet state-panel">
      <p class="state-heading">Issues are unavailable</p>
      <p class="muted">{loader.errorText}</p>
      <button type="button" class="primary" onclick={() => void loader.load()}>Retry</button>
    </div>
  {:else if !loader.data}
    <div class="sheet state-panel" aria-busy="true"><p class="muted">Loading issues…</p></div>
  {:else if loader.data.connections.length === 0}
    <div class="sheet state-panel">
      <p class="state-heading">No repositories connected</p>
      <p class="muted">Connect a GitHub or Azure DevOps repository in Settings to sync issues and start runs.</p>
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
    {#if syncNote}<p class="sheet notice" role="status">{syncNote}</p>{/if}
    {#if pendingRun}
      <div class="sheet notice sync-banner" role="alert">
        <span>{pendingRun.error || 'The work item was created. Finishing the run start…'}</span>
        {#if pendingRun.error}
          <button type="button" class="quiet-action" disabled={runStartBusy} onclick={() => void startPendingRun()}>
            {runStartBusy ? 'Starting…' : 'Retry starting run'}
          </button>
        {/if}
      </div>
    {/if}
    {#if creating && selectedCreateConn}
      <form class="sheet composer roomy" onsubmit={(e) => void submitWorkItem(e)}>
        <div class="composer-head">
          <h2>✨ Create work item</h2>
          <p class="muted">Draft with Copilot offline, refine the structured Markdown, then publish as a GitHub issue ready for factory workers.</p>
        </div>
        {#if createError}<p class="notice" role="alert">{createError}</p>{/if}
        {#if aiNote}<p class="notice" role="status">{aiNote}</p>{/if}
        <div class="composer-fields">
          {#if githubTargets.length > 1}
            <div class="field">
              <label for={`${uid}-repo`}>Repository</label>
              <select id={`${uid}-repo`} value={selectedCreateConn.id} disabled={aiBusy || createBusy || uploadsPending > 0 || recoveries.length > 0 || referencedReceipts.length > 0} onchange={(e) => { targetConnectionId = (e.currentTarget as HTMLSelectElement).value; receipts = []; attachmentBatch = crypto.randomUUID(); attachmentConnectionId = ''; }}>
                {#each githubTargets as conn (conn.id)}
                  <option value={conn.id}>{conn.name}</option>
                {/each}
              </select>
            </div>
          {/if}
          <div class="ai-assist">
            <label for={`${uid}-ai-prompt`}>
              Idea or enhancement prompt <span class="muted">(optional — used by Copilot to generate or refine the work item)</span>
            </label>
            <textarea
              id={`${uid}-ai-prompt`}
              rows="2"
              maxlength="4000"
              bind:value={aiPrompt}
              placeholder="e.g. Add webhook retry backoff with dead-letter visibility and clear acceptance checks…"
              disabled={aiBusy || createBusy}
            ></textarea>
            <div class="ai-assist-bar">
              <button type="button" class="ai-btn" onclick={() => void enhanceWithAi()} disabled={aiBusy || createBusy || uploadsPending > 0 || !hasDraftInput} aria-busy={aiBusy}>
                {#if aiBusy}
                  {aiMode === 'generate' ? 'Generating draft…' : 'Enhancing with AI…'}
                {:else}
                  {aiMode === 'generate' ? '✨ Generate with AI' : '✨ Enhance with AI'}
                {/if}
              </button>
              {#if previousDraft}
                {@const savedDraft = previousDraft}
                <button type="button" class="quiet-action" onclick={() => undoAiEdit(savedDraft)} disabled={aiBusy || createBusy || uploadsPending > 0}>Undo AI edit</button>
              {/if}
              <span class="ai-hint muted">Structured into Summary, Context, Requirements, and Acceptance criteria.</span>
            </div>
          </div>
          <label>
            Title
            <input type="text" bind:value={newTitle} required maxlength="256" placeholder="Short imperative summary of the change or bug…" disabled={aiBusy || createBusy} />
          </label>
          <div class="field">
            <div class="field-head">
              <label for={`${uid}-body`}>Description (Markdown)</label>
              <div class="seg-toggle mini-toggle" role="group" aria-label="Description view">
                <button type="button" aria-pressed={!bodyPreview} disabled={aiBusy || createBusy || runStartBusy} onclick={() => { bodyPreview = false; }}>Write</button>
                <button type="button" aria-pressed={bodyPreview} disabled={aiBusy || createBusy || runStartBusy} onclick={() => { bodyPreview = true; }}>Preview</button>
              </div>
            </div>
            {#if bodyPreview}
              <div class="composer-preview">
                {#if newBody.trim()}
                  <MarkdownPreview markdown={newBody} images={imagePreviews} />
                {:else}
                  <p class="muted">Nothing to preview yet. Write Markdown or use Generate with AI.</p>
                {/if}
              </div>
            {:else}
              <textarea id={`${uid}-body`} rows="8" bind:this={bodyInput} bind:value={newBody} placeholder="Summary, context, requirements, and acceptance criteria…" disabled={aiBusy || createBusy}
                onpaste={(event) => { const files = event.clipboardData?.files; if (files?.length) { event.preventDefault(); uploadFiles(files); } }}
                ondragover={(event) => { if (event.dataTransfer?.types.includes('Files')) event.preventDefault(); }}
                ondrop={(event) => { const files = event.dataTransfer?.files; if (files?.length) { event.preventDefault(); uploadFiles(files); } }}></textarea>
            {/if}
            <input bind:this={fileInput} type="file" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden
              onchange={(event) => { const input = event.currentTarget; if (input.files) uploadFiles(input.files, pickerSelection); input.value = ''; }} />
            <button type="button" disabled={aiBusy || createBusy || bodyPreview} onclick={() => { pickerSelection = selection(); fileInput?.click(); }}>Attach screenshot</button>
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
          </div>
          <label>
            Labels (optional, comma-separated)
            <input type="text" bind:value={newLabels} placeholder="enhancement, frontend" disabled={aiBusy || createBusy} />
          </label>
        </div>
        <div class="composer-actions">
          <button type="submit" class="primary" value="create" disabled={aiBusy || createBusy || runStartBusy || uploadsPending > 0 || recoveries.length > 0 || !newTitle.trim()}>
            {createBusy && !runStartBusy ? 'Creating…' : 'Create work item'}
          </button>
          <button type="submit" value="start" disabled={aiBusy || createBusy || runStartBusy || uploadsPending > 0 || recoveries.length > 0 || !newTitle.trim()}>
            Create work item and start agentic run
          </button>
          <button type="submit" value="custom" disabled={aiBusy || createBusy || runStartBusy || uploadsPending > 0 || recoveries.length > 0 || !newTitle.trim()}>
            Create work item and start custom agentic run
          </button>
          <button type="button" onclick={() => { creating = false; createError = ''; aiNote = ''; }}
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
    <Coverage unchecked={scopeParts.unchecked} checked={scopeParts.checked.length} onChecked={() => void loader.load()} />

    {#if failedRepos.length > 0}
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
        <button type="button" class="quiet-action" onclick={() => void syncScope()} disabled={syncing}>Sync now</button>
      </p>
    {/if}

    {#if syncingRepos.length > 0}
      <p class="sheet notice sync-banner" role="status">
        {`Syncing ${syncingRepos.map((c) => c.name).join(', ')} in the background…`}
      </p>
    {/if}

    <div class="sheet controls-bar">
      <label class="sr-only" for={`${uid}-search`}>Search issues</label>
      <input id={`${uid}-search`} class="search-input" type="search" bind:value={query} placeholder="Filter by #number, title, author, or repository…" />
      <div class="facets" role="group" aria-label="Issue filters">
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
        <p class="muted">{query || hasRunOnly || unassignedOnly ? 'Clear or adjust the filters to see more issues.' : `No ${stateFilter} issues found in the synced snapshots.`}</p>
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
            <tbody>
              {#each filtered as entry (rowId(entry.connection.id, entry.item.key))}
                {@const issue = entry.item}
                {@const key = rowId(entry.connection.id, issue.key)}
                {@const isOpen = expandedKey === key}
                <tr class:open-row={isOpen}>
                  <td class="mono">{`#${issue.key}`}</td>
                  <td class="title-cell">
                    <button type="button" class="row-toggle" aria-expanded={isOpen} onclick={() => void toggleIssue(entry)}>
                      {issue.title}
                    </button>
                  </td>
                  {#if shell.scope === null}
                    <td class="muted repo-cell">{entry.connection.name}</td>
                  {/if}
                  <td>
                    {#if issue.run}
                      <a class="run-link" href={`/runs/${encodeURIComponent(issue.run.runId)}`}>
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
                      <div class="detail-panel roomy">
                        <div class="detail-bar">
                          <a class="control-link" href={issue.url} target="_blank" rel="noreferrer">
                            <span>{`Open on ${entry.connection.provider === 'github' ? 'GitHub' : 'Azure DevOps'}`}</span>
                            <svg class="ext-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d={icons.external} /></svg>
                          </a>
                          {#if startedRunId}
                            <a class="primary" href={`/runs/${encodeURIComponent(startedRunId)}`}>Open started run</a>
                          {:else if issue.run}
                            <a class="primary" href={`/runs/${encodeURIComponent(issue.run.runId)}`}>Open run</a>
                          {:else if issue.state === 'open' && issue.run === null &&
                            !(pendingRun?.connection.id === entry.connection.id && pendingRun.issue.key === issue.key)}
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
                              <strong>{`Recent comments (${detail.comments.items.length})`}</strong>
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
                          {/if}
                        {/if}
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
  .work-page { display: grid; gap: var(--space-4); }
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

  .table-wrap { overflow-x: auto; }
  .work-table { inline-size: 100%; border-collapse: collapse; text-align: left; }
  .work-table th, .work-table td { padding: 6px var(--space-3); border-block-start: 1px solid var(--line); vertical-align: middle; white-space: nowrap; }
  .work-table thead th { border-block-start: 0; background: var(--quiet); color: var(--muted); font-size: var(--text-label); font-weight: 650; }
  .work-table tbody tr:hover { background: var(--quiet); }
  .open-row { background: var(--selection); }
  .detail-row td { padding: 0; white-space: normal; background: var(--selection); }
  .detail-panel { display: grid; gap: var(--space-3); padding: var(--space-4); border-block-start: 1px solid var(--line); background: var(--surface); }
  .detail-bar { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-3); }
  .mono { font: var(--text-label)/1.4 var(--mono); color: var(--muted); }
  .title-cell { white-space: normal; min-inline-size: 220px; }
  .row-toggle { border: 0; padding: 0; background: transparent; color: var(--ink); font-weight: 600; text-align: left; }
  .row-toggle:hover { background: transparent; color: var(--link); text-decoration: underline; }
  .repo-cell { max-inline-size: 160px; overflow: hidden; text-overflow: ellipsis; }
  .run-link { text-decoration: none; }
  .ext-icon { inline-size: 13px; block-size: 13px; }
  .pre-body { margin: 0; white-space: pre-wrap; }
  .md-body :global(p) { margin: 0 0 var(--space-2); }
  .md-body :global(p:last-child) { margin-block-end: 0; }
  .comments-block { display: grid; gap: var(--space-2); padding-block-start: var(--space-3); border-block-start: 1px solid var(--line); }
  .comments-list { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
  .comments-list li { display: grid; gap: 2px; padding: var(--space-2) var(--space-3); background: var(--quiet); border-radius: var(--radius); }
  .comment-meta { display: flex; gap: var(--space-2); font-size: var(--text-label); }
  .comment-text { margin: 0; white-space: pre-wrap; }
  .composer { display: grid; gap: var(--space-4); padding: var(--space-5); border-color: var(--action); animation: sf-reveal 180ms ease-out both; }
  .composer-head { display: grid; gap: var(--space-1); }
  .composer-head h2 { margin: 0; font-size: var(--text-section); font-weight: 700; }
  .composer-head p { margin: 0; font-size: var(--text-body); }
  .composer-fields { display: grid; gap: var(--space-3); }
  .composer-fields :where(label, .field) { display: grid; gap: var(--space-1); font-size: var(--text-label); font-weight: 600; color: var(--muted); }
  .composer-fields textarea { inline-size: 100%; padding: var(--space-2) var(--space-3); border: 1px solid var(--stroke); border-radius: var(--radius); font: inherit; color: var(--ink); font-weight: 400; }
  .ai-assist {
    display: grid;
    gap: var(--space-2);
    padding: var(--space-3);
    border: 1px solid color-mix(in srgb, var(--action) 30%, var(--line));
    border-radius: var(--radius);
    background: color-mix(in srgb, var(--selection) 45%, var(--surface));
  }
  .ai-assist-bar { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .ai-btn {
    border-color: var(--action);
    background: var(--surface);
    color: var(--action-hover);
    transition: background-color var(--motion), border-color var(--motion);
  }
  .ai-btn:hover:not(:disabled) { background: var(--selection); border-color: var(--action-hover); }
  .ai-hint { font-size: var(--text-label); font-weight: 400; }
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
