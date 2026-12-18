<script lang="ts">
  import type { Static } from 'typebox';
  import type { CsrfResponse } from '../../../shared/slices/identity/schemas.js';
  import type {
    ActiveSessionSummary,
    CloudTaskStatusDto,
    RecordedCloudOutcomeDto,
    TaskDetailDto,
  } from '../../../shared/slices/tasks/schemas.js';
  import { useShell } from '../../shell/context.js';
  import { readPortal, requestVersion } from '../../shell/http/client.js';
  import type { Source } from '../../shell/http/route-read.svelte.js';
  import { pageTitles } from '../../shell/routing/routes.js';
  import Coverage from '../../shell/ui/Coverage.svelte';
  import { listKeys } from '../../shell/ui/keys.js';
  import ReportFrame from '../../shell/ui/ReportFrame.svelte';
  import { agentStatus, taskStatus } from '../../shell/ui/status-families.js';
  import StatusChip from '../../shell/ui/StatusChip.svelte';
  import { formatAiCredits, formatUsage } from '../../shell/ui/units.js';
  import When from '../../shell/ui/When.svelte';
  import {
    ACTIVE_SESSION_STATES,
    ATTENTION_SESSION_STATES,
    CLOUD_STATUS_UNAVAILABLE_MESSAGE,
    RUN_SESSION_BLOCKER_LABELS,
    RUN_SESSION_ROLE_LABELS,
  } from './constants.js';
  import { readActiveSessions } from './report-read.svelte.js';

  const { read }: { read: Source<ActiveSessionSummary> } = $props();
  const shell = useShell();

  type Session = ActiveSessionSummary['sessions'][number];
  const sections = [true, false] as const;
  const initial = new URLSearchParams(location.search);
  let status = $state(initial.get('status') ?? '');
  let detail = $state<TaskDetailDto>();
  let taskId = $state('');
  let detailNote = $state('');
  let cloudNote = $state('');
  let cloudUsage = $state<CloudTaskStatusDto['usage']>();
  let checkingCloud = $state(false);
  let recordableOutcome = $state<CloudTaskStatusDto['recordableOutcome']>();
  const detailVersion = requestVersion();
  const report = readActiveSessions(() => read, closeTask);
  const results = $derived(report.data);
  const repositories = $derived(new Map(results?.repositories.map((repo) => [repo.id, repo.name])));
  const unchecked = $derived(results?.unchecked ?? []);
  const scopedUnchecked = $derived(shell.scope !== null && unchecked.some((repo) => repo.id === shell.scope));
  const effectiveStatus = $derived(ACTIVE_SESSION_STATES.some((state) => state === status) ? status : '');
  const scopeLabel = $derived(shell.scope === null ? null
    : shell.scopeName ?? repositories.get(shell.scope) ?? unchecked.find((repo) => repo.id === shell.scope)?.name ?? shell.scope);
  const context = $derived(scopeLabel !== null ? `${scopeLabel} only`
    : results && unchecked.length > 0
      ? `${results.repositories.length} of ${results.repositories.length + unchecked.length} repositories`
      : 'All repositories');
  const planApproval = (session: Session) => session.blocker === 'plan_approval';
  const isAttention = (session: Session) => planApproval(session) || ATTENTION_SESSION_STATES.some((state) => state === session.state);
  const runHref = (connectionId: string, runId: string) =>
    `/connections/${encodeURIComponent(connectionId)}/runs?run=${encodeURIComponent(runId)}`;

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
    const query = new URLSearchParams(location.search);
    if (effectiveStatus) query.set('status', effectiveStatus);
    else query.delete('status');
    const search = query.toString();
    shell.replaceView(`${location.pathname}${search ? `?${search}` : ''}`);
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
      const result = await readPortal<TaskDetailDto>(`/api/tasks/${encodeURIComponent(id)}`, report.signal);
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
      const { state, usage, recordableOutcome: outcome } = await readPortal<CloudTaskStatusDto>(
        `/api/tasks/${encodeURIComponent(id)}/cloud-status`, report.signal);
      if (!detailVersion.current(version)) return;
      cloudNote = state === null ? CLOUD_STATUS_UNAVAILABLE_MESSAGE : `GitHub status: ${agentStatus(state).label}`;
      cloudUsage = usage;
      recordableOutcome = outcome;
    } catch (error) {
      if (!report.clearAccess(error) && detailVersion.current(version)) cloudNote = CLOUD_STATUS_UNAVAILABLE_MESSAGE;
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
      const { csrfToken } = await readPortal<Static<typeof CsrfResponse>>('/api/auth/csrf', report.signal);
      if (!detailVersion.current(version)) return;
      await readPortal<RecordedCloudOutcomeDto>(`/api/tasks/${encodeURIComponent(id)}/record-cloud-outcome`, report.signal, {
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

<ReportFrame title={pageTitles['active-sessions']} {context} {report}>
  {#if results}
    {@const checkedCount = results.repositories.length}
    {@const scoped = results.sessions.filter((session) =>
      shell.scope === null || (repositories.has(shell.scope) && session.repoId === shell.scope))}
    {@const visible = scoped.filter((session) => !effectiveStatus || session.state === effectiveStatus)
      .toSorted((left, right) => Number(planApproval(right)) - Number(planApproval(left)))}
    {@const counts = ATTENTION_SESSION_STATES.map((state) => ({ state, count: scoped.filter((session) => session.state === state).length }))}
    {@const otherAttention = shell.scope === null ? 0
      : results.sessions.filter((session) => session.repoId !== shell.scope && isAttention(session)).length}
    {#if otherAttention > 0}
      <p class="notice other-attention">
        {otherAttention === 1 ? '1 more needs you in other repositories.' : `${otherAttention} more need you in other repositories.`}
        <button class="quiet-action" type="button" onclick={() => shell.setScope(null)}>Show all repositories</button>
      </p>
    {/if}
    <Coverage {unchecked} checked={checkedCount} onChecked={report.refresh} />
    {#if !scopedUnchecked}
      <div class="attention" role="group" aria-label="Attention filters">
        {#each counts as { state, count } (state)}
          <button type="button" aria-pressed={effectiveStatus === state} class:question={state === 'waiting_input' && count > 0}
            onclick={() => { status = state; updateFilters(); }}>{`${taskStatus(state).label} ${count}`}</button>
        {/each}
      </div>
      <div class="filters">
        <div class="filter">
          <label for="report-status">Status</label>
          <select id="report-status" bind:value={() => effectiveStatus, (value) => { status = value; updateFilters(); }}>
            <option value="">All statuses</option>
            {#each ACTIVE_SESSION_STATES as state (state)}
              <option value={state}>{taskStatus(state).label}</option>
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
          <h2>{priority ? 'Needs attention' : 'Other sessions'}</h2>
          <ul class="compact-list" use:listKeys>
            {#each rows as session (session.sessionId)}
              {@const owner = session.owner}
              {@const task = owner.kind === 'task' ? owner.taskId : undefined}
              {@const role = owner.kind === 'run' ? RUN_SESSION_ROLE_LABELS.get(owner.role) : undefined}
              {@const blocker = RUN_SESSION_BLOCKER_LABELS.get(session.blocker ?? '')}
              <li>
                <div class="session">
                  <span class="muted">{repositories.get(session.repoId)}</span>
                  <strong>{`#${session.workItemKey} ${session.title ?? 'Untitled task'}`}</strong>
                  {#if role}<span class="chip">{role}</span>{/if}
                  <StatusChip status={taskStatus(session.state)} />
                  {#if blocker}<StatusChip status={{ family: 'decision', label: blocker }} />{/if}
                  {#if session.issueUrl}<a href={session.issueUrl}>View issue</a>{/if}
                  {#if task !== undefined}
                    <button type="button" data-row-primary aria-expanded={taskId === task} onclick={() => void viewTask(task)}>View task</button>
                  {:else if owner.kind === 'run' && session.connectionId}
                    <a class="control-link" data-row-primary href={runHref(session.connectionId, owner.runId)}>{planApproval(session) ? 'Review plan' : 'View run'}</a>
                  {/if}
                </div>
                {#if task !== undefined && taskId === task}
                  <div class="inset">
                    {#if detail}
                      <p>State <StatusChip status={taskStatus(detail.task.state)} /></p>
                      {#if detail.pendingQuestion}<p>{detail.pendingQuestion.text}</p>{/if}
                      {#if detail.sessionUrl}
                        <p><a href={detail.sessionUrl} target="_blank" rel="noreferrer">Open in GitHub Copilot</a></p>
                      {/if}
                      {#if detail.cloudStatusAvailable}
                        <div class="cloud-status">
                          <button type="button" disabled={checkingCloud} onclick={() => void checkCloudStatus(task)}>Check GitHub status</button>
                          {#if recordableOutcome}
                            <button type="button" onclick={() => void recordOutcome(task)}>Record outcome</button>
                          {/if}
                          <span class="muted" role="status">{cloudNote}</span>
                          {#if cloudUsage}
                            <span class="muted">{`GitHub-reported usage: ${formatUsage(cloudUsage.amount, cloudUsage.unit)}`}</span>
                          {/if}
                        </div>
                      {/if}
                      {#if detail.sdkUsage}
                        <p>
                          Last usage sample:
                          {detail.sdkUsage.nanoAiu === null ? 'AI credits not measured' : formatAiCredits(detail.sdkUsage.nanoAiu)};
                          {detail.sdkUsage.premiumRequests === null ? 'premium requests not measured' : formatUsage(detail.sdkUsage.premiumRequests, 'premium_requests')}.
                          <When at={detail.sdkUsage.observedAt} ago />
                        </p>
                      {/if}
                    {:else}
                      <p role="status">{detailNote || 'Loading task details...'}</p>
                    {/if}
                  </div>
                {/if}
              </li>
            {/each}
          </ul>
        {/if}
      {/each}
    {/if}
  {/if}
</ReportFrame>

<style>
  .attention, .filters, .session, .other-attention { display: flex; flex-wrap: wrap; align-items: center; gap: .55rem 1rem; min-width: 0; }
  .filter { display: flex; flex-wrap: wrap; align-items: center; gap: .35rem; min-width: 0; }
  .filter select { min-width: 0; }
  .filter label { color: var(--muted); font-weight: 600; }
  .attention, .filters { padding: .65rem var(--space-4); border-bottom: 1px solid var(--line); }
  .attention { background: var(--quiet); }
  .result-count { margin-inline-start: auto; font-size: var(--text-label); font-weight: 600; line-height: 1.4; }
  h2 { margin: 0; font-size: var(--text-section); font-weight: 700; line-height: 1.4; padding: .55rem var(--space-4); background: var(--rail); }
  button.question { color: var(--question); background: var(--question-surface); }
  button[aria-pressed="true"] { color: var(--action-hover); background: var(--selection); border-color: var(--action); }
  .inset p { margin: 0; padding: .55rem .8rem; }
  .cloud-status { display: flex; flex-wrap: wrap; align-items: center; gap: .45rem .75rem; padding: .2rem .8rem .55rem; }
  ul { margin: 0; padding: 0; list-style: none; }
  li { border-top: 1px solid var(--line); }
  .session { padding: 5px var(--space-4); overflow-wrap: anywhere; }
  .session strong { flex: 1 1 12rem; }
  .inset { margin: 0 var(--space-4) .75rem; border: 1px solid var(--line); border-radius: var(--radius); background: var(--quiet); }
</style>
