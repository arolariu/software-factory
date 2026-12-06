<script lang="ts">
  import { onDestroy, tick } from 'svelte';
  import type { ApiDto } from '../../shared/api/schemas.js';
  import {
    issueActionOptions, planIssueAction, type IssueActionId, type IssueWorkflowState,
  } from '../../shared/api/issue-actions.js';
  import { classifyDraftFailure, draftFailureMessage, type DraftFailureCategory } from '../../shared/work-item-draft.js';
  import MarkdownPreview from '../format/MarkdownPreview.svelte';
  import When from '../format/When.svelte';
  import { sanitizeHtml } from '../markdown.js';
  import { problemCode, problemFields, readPortal, requestVersion } from '../portal-read.js';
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
  import { issueAction } from './issue-action-api.js';

  type IssueRow = ApiDto<'issue'>['issue'];
  interface ScopedIssue { connection: Connection; item: IssueRow }
  interface ActionOverlay { issue: IssueRow; sourceRevision: string }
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

  let expandedKey = $state<string | null>(null);
  let detail = $state<ApiDto<'issue'> | null>(null);
  let detailLoading = $state(false);
  let detailError = $state('');
  let startedRunId = $state<string | null>(null);
  let actionMenuKey = $state<string | null>(null);
  let pendingActions = $state<Record<string, true>>({});
  let optimisticStatuses = $state<Record<string, IssueWorkflowState>>({});
  let actionRows = $state<Record<string, ActionOverlay>>({});
  let actionFeedback = $state<Record<string, { kind: 'success' | 'error'; text: string }>>({});
  let actionAnnouncement = $state('');
  let actionDialog = $state<HTMLDialogElement>(null!);
  let duplicateInput = $state<HTMLInputElement>(null!);
  let dialogEntry = $state<ScopedIssue | null>(null);
  let dialogAction = $state<IssueActionId | null>(null);
  let dialogError = $state('');
  let duplicateReference = $state('');
  let dialogReturnFocus: HTMLElement | null = null;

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
  const sameTriage = (left: IssueRow['triage'], right: IssueRow['triage']) =>
    left.available === right.available &&
    (!('reasonCode' in left) || ('reasonCode' in right && left.reasonCode === right.reasonCode));

  $effect(() => {
    const data = loader.data;
    if (!data) return;
    const currentRows = new Map(data.rows.map((entry) => [rowId(entry.connection.id, entry.item.key), entry.item]));
    const incompleteConnections = new Set([
      ...data.unsynced,
      ...data.failed,
      ...data.truncated.map(({ connection }) => connection),
    ].map(({ id }) => id));
    let changed = false;
    const reconciled = { ...actionRows };
    for (const [key, overlay] of Object.entries(reconciled)) {
      const current = currentRows.get(key);
      const connectionId = key.slice(0, key.indexOf('::'));
      if ((current && current.revision !== overlay.sourceRevision) ||
          (!current && stateFilter === 'open' && overlay.issue.state === 'closed' &&
           !incompleteConnections.has(connectionId))) {
        delete reconciled[key];
        changed = true;
      } else if (current && !sameTriage(current.triage, overlay.issue.triage)) {
        reconciled[key] = { ...overlay, issue: { ...overlay.issue, triage: current.triage } };
        changed = true;
      }
    }
    if (changed) actionRows = reconciled;
  });

  function mergeCreated(base: readonly ScopedIssue[]): ScopedIssue[] {
    const merged = stateFilter === 'open' && createdRows.length > 0
      ? [...createdRows.filter((created) => !base.some((row) =>
        rowId(row.connection.id, row.item.key) === rowId(created.connection.id, created.item.key))), ...base]
      : [...base];
    return merged.flatMap((entry) => {
      const overlay = actionRows[rowId(entry.connection.id, entry.item.key)];
      if (!overlay || overlay.sourceRevision !== entry.item.revision) return [entry];
      if (overlay.issue.state === 'closed' && stateFilter === 'open') return [];
      return [{ ...entry, item: { ...overlay.issue, triage: entry.item.triage } }];
    });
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
    if (!conn || aiBusy || createBusy || !hasDraftInput) return;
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
        if (aiRequestController === requestController) aiRequestController = null;
      }
    }
  }

  function undoAiEdit() {
    if (!previousDraft) return;
    newTitle = previousDraft.title;
    newBody = previousDraft.body;
    newLabels = previousDraft.labels;
    previousDraft = null;
    aiNote = 'Restored your previous draft.';
  }

  async function createWorkItem(launch?: RunLaunchInput, shouldStart = launch !== undefined) {
    if (aiBusy || createBusy || runStartBusy || pendingRun) return;
    const conn = selectedCreateConn;
    const title = newTitle.trim();
    if (!conn || !title) return;
    createBusy = true;
    createError = '';
    const requestId = shouldStart ? crypto.randomUUID() : null;
    try {
      const { csrfToken } = await readPortal<ApiDto<'csrf'>>('/api/auth/csrf', loader.signal);
      const labels = newLabels.split(',').map((s) => s.trim()).filter(Boolean);
      const payload: ApiDto<'createIssue'> = { title };
      if (newBody.trim()) payload.body = newBody.trim();
      if (labels.length > 0) payload.labels = labels;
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

  const actionStatusLabel = (status: IssueWorkflowState | undefined) => {
    if (status === 'backlog') return 'Backlog';
    if (status === 'todo') return 'Todo';
    if (status === 'in-review') return 'In review';
    if (status === 'conflicting') return 'Conflicting';
    return 'No status';
  };

  const visibleStatus = (entry: ScopedIssue): IssueWorkflowState | undefined => {
    const key = rowId(entry.connection.id, entry.item.key);
    return key in optimisticStatuses
      ? optimisticStatuses[key]
      : (entry.item.workflowStatus as IssueWorkflowState | null) ?? undefined;
  };

  function triageUnavailable(entry: ScopedIssue): string | null {
    if (entry.item.state !== 'open') return 'Closed issues cannot be triaged.';
    if (entry.connection.provider !== 'github') return 'Issue triage is supported for GitHub repositories only.';
    if (!entry.item.triage?.available) {
      const code = entry.item.triage?.reasonCode;
      if (code === 'WRITE_ACCESS_REQUIRED' || code === 'ISSUES_NOT_PERMITTED') return 'You need write access to this repository.';
      if (code === 'PLATFORM_UNSUPPORTED') return 'This provider does not support issue triage.';
      if (code === 'ACCESS_UNVERIFIED') return 'Repository access must be verified before triage is available.';
      return reasonText(code ?? 'CAPABILITY_UNAVAILABLE');
    }
    if (!entry.item.revision) return 'Refresh this list to confirm the latest issue revision before triaging.';
    return null;
  }

  function menuButtons(key: string): HTMLButtonElement[] {
    return [...document.querySelectorAll<HTMLButtonElement>(`[data-action-menu="${CSS.escape(key)}"] [role="menuitem"]`)];
  }

  function positionActionMenu(key: string) {
    const trigger = document.getElementById(`${uid}-${key}-triage`);
    const menu = document.querySelector<HTMLElement>(`[data-action-menu="${CSS.escape(key)}"]`);
    if (!(trigger instanceof HTMLElement) || !menu || menu.hidden) return;

    const viewportWidth = document.documentElement.clientWidth;
    const viewportHeight = document.documentElement.clientHeight;
    const edge = 8;
    const gap = 4;
    const triggerRect = trigger.getBoundingClientRect();
    const wrapRect = trigger.closest('.table-wrap')?.getBoundingClientRect();
    const outsideViewport = triggerRect.bottom <= 0 || triggerRect.top >= viewportHeight;
    const outsideTable = wrapRect && (triggerRect.right <= Math.max(0, wrapRect.left) ||
      triggerRect.left >= Math.min(viewportWidth, wrapRect.right));
    if (outsideViewport || outsideTable) {
      actionMenuKey = null;
      return;
    }

    const fullHeight = menu.scrollHeight + 2;
    const spaceBelow = Math.max(0, viewportHeight - triggerRect.bottom - gap - edge);
    const spaceAbove = Math.max(0, triggerRect.top - gap - edge);
    const placeAbove = fullHeight > spaceBelow && spaceAbove > spaceBelow;
    const availableHeight = placeAbove ? spaceAbove : spaceBelow;
    menu.style.maxBlockSize = `${availableHeight}px`;

    const menuRect = menu.getBoundingClientRect();
    const left = Math.min(
      Math.max(triggerRect.right - menuRect.width, edge),
      Math.max(edge, viewportWidth - edge - menuRect.width),
    );
    const top = placeAbove ? triggerRect.top - gap - menuRect.height : triggerRect.bottom + gap;
    menu.style.insetInlineStart = `${left}px`;
    menu.style.insetBlockStart = `${Math.max(edge, top)}px`;
  }

  async function toggleActionMenu(entry: ScopedIssue) {
    const key = rowId(entry.connection.id, entry.item.key);
    if (actionMenuKey === key) {
      actionMenuKey = null;
      return;
    }
    actionMenuKey = key;
    await tick();
    positionActionMenu(key);
    menuButtons(key)[0]?.focus();
  }

  $effect(() => {
    const key = actionMenuKey;
    if (!key) return;
    const reposition = () => positionActionMenu(key);
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', reposition, true);
    return () => {
      window.removeEventListener('resize', reposition);
      window.removeEventListener('scroll', reposition, true);
    };
  });

  function closeActionMenu(restoreFocus = false) {
    const key = actionMenuKey;
    actionMenuKey = null;
    if (restoreFocus && key) {
      document.getElementById(`${uid}-${key}-triage`)?.focus();
    }
  }

  function onActionMenuKey(event: KeyboardEvent, key: string) {
    const buttons = menuButtons(key);
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === 'Escape') {
      event.preventDefault();
      closeActionMenu(true);
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      buttons[(index + 1 + buttons.length) % buttons.length]?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      buttons[(index - 1 + buttons.length) % buttons.length]?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      buttons[0]?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      buttons.at(-1)?.focus();
    }
  }

  async function chooseAction(entry: ScopedIssue, action: IssueActionId) {
    closeActionMenu();
    dialogReturnFocus = document.getElementById(`${uid}-${rowId(entry.connection.id, entry.item.key)}-triage`);
    const group = issueActionOptions.find((option) => option.id === action)?.group;
    if (group === 'status') {
      await performIssueAction(entry, action);
      return;
    }
    dialogEntry = entry;
    dialogAction = action;
    dialogError = '';
    duplicateReference = '';
    await tick();
    actionDialog.showModal();
    if (action === 'duplicate-of') duplicateInput.focus();
    else document.getElementById(`${uid}-confirm-close-cancel`)?.focus();
  }

  function duplicateErrorText(code: string): string {
    if (code === 'DUPLICATE_REFERENCE_REQUIRED') return 'Enter the issue number of the original issue.';
    if (code === 'DUPLICATE_REFERENCE_INVALID') return 'Use a positive whole issue number, with or without #.';
    if (code === 'DUPLICATE_REFERENCE_TOO_LARGE') return 'That issue number is too large.';
    if (code === 'DUPLICATE_REFERENCE_SELF') return 'The duplicate must point to a different issue.';
    return 'That duplicate reference is not valid.';
  }

  function actionErrorText(error: unknown): string {
    const duplicateField = problemFields(error).find((field) => field.field === 'duplicateOf');
    if (duplicateField) return duplicateErrorText(duplicateField.code);
    const code = problemCode(error);
    if (code === 'ACCESS_DENIED' || code === 'CAPABILITY_UNAVAILABLE') return 'You no longer have permission to triage this issue. Check repository access and try again.';
    if (code === 'NOT_FOUND') return 'The issue or duplicate target was not found. Refresh the list and try again.';
    if (code === 'ISSUE_CHANGED') return 'This issue changed on GitHub. Refresh the list before trying again.';
    if (code === 'RATE_LIMITED') return 'GitHub is rate limited. Wait a moment, then try again.';
    if (code === 'INVALID_REQUEST') return 'GitHub could not apply that action. Check the issue and duplicate target.';
    return 'The action was not confirmed. The issue was restored; refresh and try again.';
  }

  function closeActionDialog() {
    if (dialogEntry && pendingActions[rowId(dialogEntry.connection.id, dialogEntry.item.key)]) return;
    actionDialog.close();
    dialogEntry = null;
    dialogAction = null;
    dialogError = '';
    duplicateReference = '';
    if (dialogReturnFocus?.isConnected) dialogReturnFocus.focus();
    dialogReturnFocus = null;
  }

  async function submitActionDialog(event: SubmitEvent) {
    event.preventDefault();
    if (!dialogEntry || !dialogAction) return;
    if (dialogAction === 'duplicate-of') {
      const validation = planIssueAction(dialogAction, dialogEntry.item.key, duplicateReference);
      if (!validation.valid) {
        dialogError = duplicateErrorText(validation.error);
        duplicateInput.focus();
        return;
      }
    }
    const entry = dialogEntry;
    const action = dialogAction;
    const duplicateOf = action === 'duplicate-of' ? duplicateReference.trim() : undefined;
    await performIssueAction(entry, action, duplicateOf);
  }

  async function performIssueAction(entry: ScopedIssue, action: IssueActionId, duplicateOf?: string) {
    const key = rowId(entry.connection.id, entry.item.key);
    if (pendingActions[key] || !entry.item.revision || triageUnavailable(entry)) return;
    let focusAfterClose: string[] = [];
    let closedSuccessfully = false;
    let focusDuplicateError = false;
    pendingActions = { ...pendingActions, [key]: true };
    actionAnnouncement = '';
    actionFeedback = { ...actionFeedback, [key]: { kind: 'success', text: 'Applying issue action…' } };
    if (issueActionOptions.find((option) => option.id === action)?.group === 'status') {
      optimisticStatuses = { ...optimisticStatuses, [key]: action as IssueWorkflowState };
    }
    try {
      const input: ApiDto<'issueAction'> = action === 'duplicate-of'
        ? { requestId: crypto.randomUUID(), expectedRevision: entry.item.revision, action, duplicateOf: duplicateOf! }
        : { requestId: crypto.randomUUID(), expectedRevision: entry.item.revision, action };
      const { issue } = await issueAction(entry.connection.id, entry.item.key, input, loader.signal);
      actionRows = {
        ...actionRows,
        [key]: { issue, sourceRevision: actionRows[key]?.sourceRevision ?? entry.item.revision },
      };
      const label = issueActionOptions.find((option) => option.id === action)!.label;
      const feedback = {
        kind: 'success' as const,
        text: issue.state === 'closed' ? `Closed #${issue.key} as ${label}.` : `Set #${issue.key} to ${label}.`,
      };
      actionFeedback = { ...actionFeedback, [key]: feedback };
      if (issue.state === 'closed') {
        closedSuccessfully = true;
        const triggers = [...document.querySelectorAll<HTMLButtonElement>('.triage-button')];
        const index = triggers.findIndex((trigger) => trigger.id === `${uid}-${key}-triage`);
        if (index >= 0) {
          focusAfterClose = [
            ...triggers.slice(index + 1),
            ...triggers.slice(0, index).toReversed(),
          ].map((trigger) => trigger.id);
        }
        actionAnnouncement = feedback.text;
        if (expandedKey === key) {
          expandedKey = null;
          detail = null;
        }
        createdRows = createdRows.filter((created) => rowId(created.connection.id, created.item.key) !== key);
      }
      if (dialogEntry && rowId(dialogEntry.connection.id, dialogEntry.item.key) === key) {
        actionDialog.close();
        dialogEntry = null;
        dialogAction = null;
        dialogError = '';
        duplicateReference = '';
      }
    } catch (error) {
      const text = actionErrorText(error);
      actionFeedback = { ...actionFeedback, [key]: { kind: 'error', text } };
      if (dialogAction === 'duplicate-of' && dialogEntry &&
          rowId(dialogEntry.connection.id, dialogEntry.item.key) === key) {
        dialogError = text;
        focusDuplicateError = true;
      } else if (dialogEntry && rowId(dialogEntry.connection.id, dialogEntry.item.key) === key) {
        actionDialog.close();
        dialogEntry = null;
        dialogAction = null;
      }
    } finally {
      const { [key]: removedStatus, ...remainingStatuses } = optimisticStatuses;
      void removedStatus;
      optimisticStatuses = remainingStatuses;
      const { [key]: removedPending, ...remainingPending } = pendingActions;
      void removedPending;
      pendingActions = remainingPending;
      await tick();
      if (!actionDialog.open && closedSuccessfully) {
        const target = focusAfterClose
          .map((id) => document.getElementById(id))
          .find((element): element is HTMLButtonElement =>
            element instanceof HTMLButtonElement && !element.disabled) ??
          document.getElementById(`${uid}-issues-table`) ??
          document.getElementById(`${uid}-issues-state-${stateFilter}`);
        target?.focus();
      } else if (actionDialog.open && focusDuplicateError &&
          duplicateInput?.isConnected && !duplicateInput.disabled) {
        duplicateInput.focus();
      } else if (!actionDialog.open && dialogReturnFocus?.isConnected &&
          (!(dialogReturnFocus instanceof HTMLButtonElement) || !dialogReturnFocus.disabled)) {
        dialogReturnFocus.focus();
      }
      if (!actionDialog.open) dialogReturnFocus = null;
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
        <button id={`${uid}-issues-state-open`} type="button" aria-pressed={stateFilter === 'open'} onclick={() => switchState('open')}>Open</button>
        <button id={`${uid}-issues-state-closed`} type="button" aria-pressed={stateFilter === 'closed'} onclick={() => switchState('closed')}>Closed</button>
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
  {:else if loader.loading && !loader.data}
    <div class="sheet state-panel" aria-busy="true"><p class="muted">Loading issues…</p></div>
  {:else if loader.data && loader.data.connections.length === 0}
    <div class="sheet state-panel">
      <p class="state-heading">No repositories connected</p>
      <p class="muted">Connect a GitHub or Azure DevOps repository in Settings to sync issues and start runs.</p>
      <a class="primary" href="/settings/repository">Connect a repository</a>
    </div>
  {:else if loader.data}
    {@const loadedRows = rowsOverride ?? loader.data.rows}
    {@const rows = mergeCreated(loadedRows)}
    {@const notSyncedRepos = loader.data.unsynced}
    {@const syncingRepos = loader.data.syncing}
    {@const failedRepos = loader.data.failed}
    {@const truncatedRepos = remainingTruncated ?? loader.data.truncated}
    {@const filtered = filterRows(rows)}
    {#if syncNote}<p class="sheet notice" role="status">{syncNote}</p>{/if}
    {#if actionAnnouncement}<p class="sheet notice" role="status">{actionAnnouncement}</p>{/if}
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
              <select id={`${uid}-repo`} value={selectedCreateConn.id} disabled={aiBusy || createBusy} onchange={(e) => { targetConnectionId = (e.currentTarget as HTMLSelectElement).value; }}>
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
              <button type="button" class="ai-btn" onclick={() => void enhanceWithAi()} disabled={aiBusy || createBusy || !hasDraftInput} aria-busy={aiBusy}>
                {#if aiBusy}
                  {aiMode === 'generate' ? 'Generating draft…' : 'Enhancing with AI…'}
                {:else}
                  {aiMode === 'generate' ? '✨ Generate with AI' : '✨ Enhance with AI'}
                {/if}
              </button>
              {#if previousDraft}
                <button type="button" class="quiet-action" onclick={undoAiEdit} disabled={aiBusy || createBusy}>Undo AI edit</button>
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
                <button type="button" aria-pressed={!bodyPreview} onclick={() => { bodyPreview = false; }} disabled={aiBusy || createBusy}>Write</button>
                <button type="button" aria-pressed={bodyPreview} onclick={() => { bodyPreview = true; }} disabled={aiBusy || createBusy}>Preview</button>
              </div>
            </div>
            {#if bodyPreview}
              <div class="composer-preview">
                {#if newBody.trim()}
                  <MarkdownPreview markdown={newBody} />
                {:else}
                  <p class="muted">Nothing to preview yet. Write Markdown or use Generate with AI.</p>
                {/if}
              </div>
            {:else}
              <textarea id={`${uid}-body`} rows="8" bind:value={newBody} placeholder="Summary, context, requirements, and acceptance criteria…" disabled={aiBusy || createBusy}></textarea>
            {/if}
          </div>
          <label>
            Labels (optional, comma-separated)
            <input type="text" bind:value={newLabels} placeholder="enhancement, frontend" disabled={aiBusy || createBusy} />
          </label>
        </div>
        <div class="composer-actions">
          <button type="submit" class="primary" value="create" disabled={aiBusy || createBusy || runStartBusy || !newTitle.trim()}>
            {createBusy && !runStartBusy ? 'Creating…' : 'Create work item'}
          </button>
          <button type="submit" value="start" disabled={aiBusy || createBusy || runStartBusy || !newTitle.trim()}>
            {runStartBusy ? 'Creating and starting…' : 'Create work item and start agentic run'}
          </button>
          <button type="submit" value="custom" disabled={aiBusy || createBusy || runStartBusy || !newTitle.trim()}>
            {runStartBusy ? 'Creating and starting…' : 'Create work item and start custom agentic run'}
          </button>
          <button type="button" onclick={() => { creating = false; createError = ''; aiNote = ''; }}
            disabled={aiBusy || createBusy || runStartBusy}>Cancel</button>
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
        <div id={`${uid}-issues-table`} class="table-wrap compact-list" tabindex="0" role="region" aria-label="Issues table">
          <table class="work-table" data-numeric>
            <thead>
              <tr>
                <th scope="col">Issue</th>
                <th scope="col">Title</th>
                {#if shell.scope === null}<th scope="col">Repository</th>{/if}
                <th scope="col">Run / PR</th>
                <th scope="col">Assignees</th>
                <th scope="col">Triage</th>
                <th scope="col">Opened</th>
              </tr>
            </thead>
            <tbody>
              {#each filtered as entry (rowId(entry.connection.id, entry.item.key))}
                {@const issue = entry.item}
                {@const key = rowId(entry.connection.id, issue.key)}
                {@const isOpen = expandedKey === key}
                {@const unavailable = triageUnavailable(entry)}
                {@const pending = Boolean(pendingActions[key])}
                {@const status = visibleStatus(entry)}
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
                  <td class="triage-cell">
                    <span class="current-status" class:status-conflict={status === 'conflicting'}>
                      {actionStatusLabel(status)}
                    </span>
                    <div class="action-wrap">
                      <button
                        id={`${uid}-${key}-triage`}
                        type="button"
                        class="triage-button"
                        aria-label={`Triage issue #${issue.key}: ${issue.title}`}
                        aria-haspopup="menu"
                        aria-expanded={actionMenuKey === key}
                        aria-describedby={unavailable ? `${uid}-${key}-unavailable` : undefined}
                        disabled={Boolean(unavailable) || pending}
                        onclick={() => void toggleActionMenu(entry)}
                      >{pending ? 'Working…' : 'Triage'}</button>
                      {#if !unavailable}
                        <div
                          class="action-menu"
                          data-action-menu={key}
                          role="menu"
                          aria-label={`Actions for issue #${issue.key}`}
                          hidden={actionMenuKey !== key}
                          tabindex="-1"
                          onkeydown={(event) => onActionMenuKey(event, key)}
                        >
                          {#each ['status', 'close'] as group}
                            <div role="group" aria-labelledby={`${uid}-${key}-${group}`}>
                              <p class="action-group" id={`${uid}-${key}-${group}`}>{group === 'status' ? 'Status' : 'Close'}</p>
                              {#each issueActionOptions.filter((option) => option.group === group) as option (option.id)}
                                <button
                                  type="button"
                                  role="menuitem"
                                  class="action-item"
                                  class:current-action={group === 'status' && status === option.id}
                                  disabled={pending}
                                  onclick={() => void chooseAction(entry, option.id)}
                                >
                                  {option.label}
                                  {#if group === 'status' && status === option.id}<span aria-hidden="true">✓</span>{/if}
                                </button>
                              {/each}
                            </div>
                          {/each}
                        </div>
                      {/if}
                    </div>
                    {#if unavailable}
                      <span class="action-note" id={`${uid}-${key}-unavailable`}>{unavailable}</span>
                    {/if}
                    {#if actionFeedback[key]}
                      <span
                        class:error-note={actionFeedback[key].kind === 'error'}
                        class="action-note"
                        role={actionFeedback[key].kind === 'error' ? 'alert' : 'status'}
                      >{actionFeedback[key].text}</span>
                    {/if}
                  </td>
                  <td class="muted"><When at={issue.createdAt} ago /></td>
                </tr>
                {#if isOpen}
                  <tr class="detail-row">
                    <td colspan={shell.scope === null ? 7 : 6}>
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
  <dialog
    class="action-dialog"
    bind:this={actionDialog}
    aria-labelledby={`${uid}-action-dialog-heading`}
    oncancel={(event) => { event.preventDefault(); closeActionDialog(); }}
    onclick={(event) => { if (event.target === actionDialog) closeActionDialog(); }}
  >
    {#if dialogEntry && dialogAction}
      {@const issue = dialogEntry.item}
      {@const pending = Boolean(pendingActions[rowId(dialogEntry.connection.id, issue.key)])}
      <form onsubmit={(event) => void submitActionDialog(event)}>
        <div class="dialog-head">
          <h2 id={`${uid}-action-dialog-heading`}>
            {dialogAction === 'duplicate-of' ? 'Mark as duplicate' : `Close issue #${issue.key}`}
          </h2>
          <p class="muted">{issue.title}</p>
        </div>
        {#if dialogAction === 'duplicate-of'}
          <label class="dialog-field" for={`${uid}-duplicate-reference`}>
            Original issue number
            <input
              bind:this={duplicateInput}
              id={`${uid}-duplicate-reference`}
              type="text"
              inputmode="numeric"
              maxlength="64"
              autocomplete="off"
              placeholder="#51"
              bind:value={duplicateReference}
              aria-invalid={Boolean(dialogError)}
              aria-describedby={dialogError ? `${uid}-duplicate-error` : `${uid}-duplicate-hint`}
              disabled={pending}
              oninput={() => { dialogError = ''; }}
            />
          </label>
          <p id={`${uid}-duplicate-hint`} class="dialog-copy muted">
            Enter a positive issue number from {dialogEntry.connection.name}. Pull requests and this issue are not valid targets.
          </p>
          {#if dialogError}<p id={`${uid}-duplicate-error`} class="error-note" role="alert">{dialogError}</p>{/if}
        {:else}
          <p class="dialog-copy">
            Close <strong>#{issue.key}</strong> as
            <strong>{issueActionOptions.find((option) => option.id === dialogAction)?.label}</strong>?
            This removes it from the open issue list.
          </p>
        {/if}
        <div class="dialog-actions">
          <button id={`${uid}-confirm-close-cancel`} type="button" onclick={closeActionDialog} disabled={pending}>Cancel</button>
          <button type="submit" class="danger-solid" disabled={pending}>
            {pending ? 'Applying…' : dialogAction === 'duplicate-of' ? 'Mark duplicate and close' : 'Close issue'}
          </button>
        </div>
      </form>
    {/if}
  </dialog>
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
  .triage-cell { min-inline-size: 150px; white-space: normal; }
  .current-status { display: inline-block; margin-block-end: var(--space-1); padding: 1px var(--space-2); border-radius: 999px; background: var(--quiet); color: var(--muted); font-size: var(--text-label); font-weight: 650; }
  .status-conflict { background: var(--danger-surface); color: var(--danger); }
  .triage-button { min-block-size: 28px; padding: 2px var(--space-2); font-size: var(--text-label); }
  .action-menu { position: fixed; z-index: 50; inset: auto; inline-size: 200px; max-inline-size: calc(100vw - 16px); overflow-y: auto; padding: var(--space-2); border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); box-shadow: 0 8px 24px color-mix(in srgb, var(--ink) 18%, transparent); }
  .action-menu [role='group'] + [role='group'] { margin-block-start: var(--space-2); padding-block-start: var(--space-2); border-block-start: 1px solid var(--line); }
  .action-group { margin: 0; padding: var(--space-1) var(--space-2); color: var(--muted); font-size: var(--text-label); font-weight: 700; }
  .action-item { display: flex; inline-size: 100%; align-items: center; justify-content: space-between; padding: var(--space-1) var(--space-2); border: 0; background: transparent; text-align: start; }
  .action-item:hover, .action-item:focus-visible, .current-action { background: var(--selection); color: var(--action-hover); }
  .action-note { display: block; max-inline-size: 34ch; margin-block-start: var(--space-1); color: var(--muted); font-size: var(--text-label); line-height: 1.35; }
  .error-note { color: var(--danger); }
  .action-dialog { inline-size: min(440px, calc(100vw - 24px)); padding: 0; border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); color: var(--ink); box-shadow: 0 12px 32px color-mix(in srgb, var(--ink) 22%, transparent); }
  .action-dialog::backdrop { background: color-mix(in srgb, var(--ink) 22%, transparent); }
  .action-dialog form { display: grid; gap: var(--space-3); padding: var(--space-5); }
  .dialog-head { display: grid; gap: var(--space-1); }
  .dialog-head h2, .dialog-head p, .dialog-copy { margin: 0; }
  .dialog-head h2 { font-size: var(--text-section); }
  .dialog-field { display: grid; gap: var(--space-1); color: var(--muted); font-size: var(--text-label); font-weight: 600; }
  .dialog-copy { line-height: 1.5; }
  .dialog-actions { display: flex; justify-content: flex-end; gap: var(--space-2); padding-block-start: var(--space-2); }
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
