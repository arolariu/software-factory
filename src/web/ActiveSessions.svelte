<script lang="ts">
  import type { ApiDto } from '../shared/api/schemas.js';
  import { readPortal, requestVersion } from './portal-read.js';
  import { readReport } from './report-read.svelte.js';
  import ReportFrame from './ReportFrame.svelte';

  type Session = ApiDto<'activeSessions'>['sessions'][number];
  const attention = ['waiting_input', 'needs_auth', 'needs_recovery'] as const;
  const labels: Record<Session['state'], string> = {
    waiting_input: 'Needs your answer', needs_auth: 'Reconnect required', needs_recovery: 'Needs recovery',
    queued: 'Queued', starting: 'Starting', running: 'Running', publishing: 'Publishing',
    stopping: 'Stopping', unverified: 'Unverified',
  };
  const cloudLabels = new Map([
    ['queued', 'Queued'], ['in_progress', 'In progress'], ['completed', 'Completed'], ['failed', 'Failed'],
    ['idle', 'Idle'], ['waiting_for_user', 'Waiting for you'], ['timed_out', 'Timed out'], ['cancelled', 'Cancelled'],
  ]);
  const cloudUnavailable = 'GitHub status unavailable.';
  const usageLabels = new Map([['ai_credits', 'AI credits'], ['premium_requests', 'premium requests']]);
  const sections = [true, false] as const;
  const initial = new URLSearchParams(location.search);
  let repository = $state(initial.get('repository') ?? '');
  let status = $state(initial.get('status') ?? '');
  let detail = $state<ApiDto<'task'>>();
  let taskId = $state('');
  let detailNote = $state('');
  let cloudNote = $state('');
  let cloudUsage = $state<ApiDto<'cloudTaskStatus'>['usage']>();
  let checkingCloud = $state(false);
  let recordableOutcome = $state<ApiDto<'cloudTaskStatus'>['recordableOutcome']>();
  const detailVersion = requestVersion();
  const report = readReport<'activeSessions'>('/api/active-sessions', 'Active Sessions are unavailable. Try again later.', closeTask);
  const results = $derived(report.data);
  const repositories = $derived(new Map(results?.repositories.map((repo) => [repo.id, repo.name])));
  const effectiveRepository = $derived(repositories.has(repository) ? repository : '');
  const effectiveStatus = $derived(Object.hasOwn(labels, status) ? status : '');
  const scoped = $derived((results?.sessions ?? []).filter((session) => !effectiveRepository || session.repoId === effectiveRepository));
  const visible = $derived(scoped.filter((session) => !effectiveStatus || session.state === effectiveStatus));
  const counts = $derived(attention.map((state) => ({ state, count: scoped.filter((session) => session.state === state).length })));
  const isAttention = (session: Session) => attention.some((state) => state === session.state);
  function clearCloud() {
    cloudNote = '';
    cloudUsage = undefined;
    checkingCloud = false;
    recordableOutcome = undefined;
  }

  function closeTask() {
    taskId = '';
    detailVersion.next();
    detail = undefined;
    detailNote = '';
    clearCloud();
  }

  function updateFilters() {
    const query = new URLSearchParams({ repository: effectiveRepository, status: effectiveStatus });
    for (const name of ['repository', 'status']) {
      if (!query.get(name)) query.delete(name);
    }
    const search = query.toString();
    history.replaceState(history.state, '', `/active-sessions${search ? `?${search}` : ''}`);
  }

  async function viewTask(id: string) {
    const closed = taskId === id;
    const version = detailVersion.next();
    taskId = closed ? '' : id;
    detail = undefined;
    detailNote = '';
    clearCloud();
    if (closed) return;
    try {
      const result = await readPortal<ApiDto<'task'>>(`/api/tasks/${encodeURIComponent(id)}`, report.signal);
      if (detailVersion.current(version)) detail = result;
    } catch (error) {
      if (!report.clearAccess(error) && detailVersion.current(version)) detailNote = 'Task details are unavailable.';
    }
  }

  async function checkCloudStatus(id: string) {
    if (checkingCloud) return;
    const version = detailVersion.next();
    checkingCloud = true;
    cloudNote = 'Checking GitHub status...';
    cloudUsage = undefined;
    recordableOutcome = undefined;
    try {
      const { state, usage, recordableOutcome: outcome } = await readPortal<ApiDto<'cloudTaskStatus'>>(
        `/api/tasks/${encodeURIComponent(id)}/cloud-status`, report.signal);
      if (!detailVersion.current(version)) return;
      const label = cloudLabels.get(state ?? '');
      cloudNote = label ? `GitHub status: ${label}` : cloudUnavailable;
      cloudUsage = usage;
      recordableOutcome = outcome;
    } catch (error) {
      if (!report.clearAccess(error) && detailVersion.current(version)) cloudNote = cloudUnavailable;
    } finally {
      if (detailVersion.current(version)) checkingCloud = false;
    }
  }

  async function recordOutcome(id: string) {
    const expectedState = recordableOutcome;
    if (!expectedState) return;
    const version = detailVersion.next();
    checkingCloud = true;
    recordableOutcome = undefined;
    cloudNote = 'Verifying the GitHub outcome...';
    cloudUsage = undefined;
    try {
      const { csrfToken } = await readPortal<ApiDto<'csrf'>>('/api/auth/csrf', report.signal);
      if (!detailVersion.current(version)) return;
      await readPortal<ApiDto<'recordedCloudOutcome'>>(`/api/tasks/${encodeURIComponent(id)}/record-cloud-outcome`, report.signal, {
        method: 'POST', headers: { 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedState }),
      });
      if (detailVersion.current(version)) await report.refresh();
    } catch (error) {
      if (!report.clearAccess(error) && detailVersion.current(version)) cloudNote = 'Outcome not recorded. Check GitHub status again.';
    } finally {
      if (detailVersion.current(version)) checkingCloud = false;
    }
  }
</script>

<ReportFrame title="Active Sessions" {report}>
  {#if results}
    <div class="attention" role="group" aria-label="Attention filters">
      {#each counts as { state, count } (state)}
        <button type="button" aria-pressed={effectiveStatus === state}
          onclick={() => { status = state; updateFilters(); }}>{labels[state]} <strong class="attention-count" class:question-count={state === 'waiting_input' && count > 0} data-numeric>{count}</strong></button>
      {/each}
    </div>
    <div class="filters">
      <div class="filter">
        <label for="report-repository">Repository</label>
        <select id="report-repository" bind:value={() => effectiveRepository, (value) => { repository = value; updateFilters(); }}>
          <option value="">All repositories</option>
          {#each results.repositories as repo (repo.id)}
            <option value={repo.id}>{repo.name}</option>
          {/each}
        </select>
      </div>
      <div class="filter">
        <label for="report-status">Status</label>
        <select id="report-status" bind:value={() => effectiveStatus, (value) => { status = value; updateFilters(); }}>
          <option value="">All statuses</option>
          {#each Object.entries(labels) as [state, label] (state)}
            <option value={state}>{label}</option>
          {/each}
        </select>
      </div>
      <span class="result-count muted" data-numeric>{`${visible.length} of ${scoped.length} sessions`}</span>
    </div>
    {#if !visible.length}
      <div class="state-panel"><p class="state-heading">{scoped.length ? 'No sessions match this status.' : 'No active sessions in this repository scope.'}</p></div>
    {/if}
    {#each sections as priority (priority)}
      {@const rows = visible.filter((session) => isAttention(session) === priority)}
      {#if rows.length}
        <h3>{priority ? 'Needs attention' : 'Other sessions'}</h3>
        <ul>
          {#each rows as session (session.taskId)}
            <li class:expanded-row={taskId === session.taskId}>
              <div class="session">
                <span class="repo-col muted">{repositories.get(session.repoId)}</span>
                <strong class="session-title">{`#${session.workItemKey} ${session.title ?? 'Untitled task'}`}</strong>
                <span class="chip" class:chip-question={session.state === 'waiting_input'}>{labels[session.state]}</span>
                <div class="session-actions">
                  {#if session.issueUrl}<a class="control-link" href={session.issueUrl}>View issue</a>{/if}
                  <button type="button" aria-expanded={taskId === session.taskId} onclick={() => void viewTask(session.taskId)}>View task</button>
                </div>
              </div>
              {#if taskId === session.taskId}
                <div class="inset">
                  {#if detail}
                    <div class="task-meta">
                      <span class="muted">{`Task state: ${detail.task.state}`}</span>
                      {#if detail.sessionUrl}
                        <a href={detail.sessionUrl} target="_blank" rel="noreferrer">Open in GitHub Copilot</a>
                      {/if}
                    </div>
                    {#if detail.pendingQuestion}
                      <p class="pending-question">{detail.pendingQuestion.text}</p>
                    {/if}
                    {#if detail.cloudStatusAvailable}
                      <div class="cloud-status">
                        <button type="button" disabled={checkingCloud} onclick={() => void checkCloudStatus(session.taskId)}>Check GitHub status</button>
                        {#if recordableOutcome}
                          <button class="primary" type="button" onclick={() => void recordOutcome(session.taskId)}>Record outcome</button>
                        {/if}
                        {#if cloudNote}<span class="muted" role="status">{cloudNote}</span>{/if}
                        {#if cloudUsage}
                          <span class="muted" data-numeric>{`GitHub-reported usage: ${cloudUsage.amount} ${usageLabels.get(cloudUsage.unit)}`}</span>
                        {/if}
                      </div>
                    {/if}
                    {#if detail.sdkUsage}
                      <p class="usage-sample muted" data-numeric>
                        Last usage sample:
                        {detail.sdkUsage.nanoAiu === null ? 'AI units not measured' : `${detail.sdkUsage.nanoAiu} nano-AI units`};
                        {detail.sdkUsage.premiumRequests === null ? 'premium requests not measured' : `${detail.sdkUsage.premiumRequests} premium requests`}.
                        <time datetime={detail.sdkUsage.observedAt}>{detail.sdkUsage.observedAt}</time>
                      </p>
                    {/if}
                  {:else}
                    <p class="muted" role="status">{detailNote || 'Loading task details...'}</p>
                  {/if}
                </div>
              {/if}
            </li>
          {/each}
        </ul>
      {/if}
    {/each}
  {/if}
</ReportFrame>

<style>
  .attention, .filters { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; min-width: 0; padding: 8px 14px; border-bottom: 1px solid var(--line); }
  .attention { background: var(--quiet); gap: 6px; }
  .attention button { display: inline-flex; align-items: center; gap: 6px; font-weight: 600; }
  .attention-count { display: inline-flex; align-items: center; justify-content: center; min-width: 1.35em; padding: 0 5px; border-radius: var(--radius); background: var(--quiet); color: var(--ink); font-size: 12px; font-weight: 700; }
  .attention-count.question-count { background: var(--question-surface); color: var(--question); }
  button[aria-pressed='true'] { color: var(--action); background: var(--selection); border-color: var(--action); }
  button[aria-pressed='true'] .attention-count:not(.question-count) { background: var(--surface); color: var(--action); }
  .filter { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; min-width: 0; }
  .filter select { min-width: 0; }
  .filter label { color: var(--muted); font-size: 12px; font-weight: 600; }
  .result-count { margin-inline-start: auto; font-size: 12px; }
  h3 { margin: 0; font-size: 12px; font-weight: 700; color: var(--ink); padding: 6px 14px; background: var(--rail); border-bottom: 1px solid var(--line); }
  ul { margin: 0; padding: 0; list-style: none; }
  li { border-top: 1px solid var(--line); }
  li:first-child { border-top: 0; }
  li:not(.expanded-row):hover { background: color-mix(in srgb, var(--quiet) 60%, transparent); }
  li.expanded-row { background: var(--quiet); }
  .session { display: grid; grid-template-columns: minmax(8.5rem, 12.5rem) minmax(0, 1fr) auto auto; align-items: center; gap: 6px 12px; padding: 8px 14px; overflow-wrap: anywhere; }
  .repo-col { font-size: 12px; overflow-wrap: anywhere; }
  .session-title { font-weight: 650; color: var(--ink); }
  .session-actions { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 6px; }
  .session-actions button[aria-expanded='true'] { background: var(--selection); color: var(--action); border-color: var(--action); }
  .inset { margin: 0 14px 10px; padding: 10px 14px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); display: grid; gap: 8px; }
  .inset p { margin: 0; }
  .task-meta { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 4px 12px; font-size: 12px; }
  .task-meta a { font-weight: 600; }
  .pending-question { padding: 8px 10px; border-radius: var(--radius); background: var(--question-surface); color: var(--question); font-weight: 600; max-inline-size: 72ch; }
  .cloud-status { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; }
  .usage-sample { padding-top: 8px; border-top: 1px solid var(--line); font-size: 12px; }
  @media (max-width: 860px) {
    .session { display: flex; flex-wrap: wrap; align-items: center; }
    .session-title { flex: 1 1 14rem; }
    .session-actions { margin-inline-start: auto; }
  }
</style>
