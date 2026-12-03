<script lang="ts">
  import type { ApiDto } from '../shared/api/schemas.js';
  import { formatAiCredits, formatUsage } from './format/units.js';
  import When from './format/When.svelte';
  import { readPortal, requestVersion } from './portal-read.js';
  import { readReport } from './report-read.svelte.js';
  import ReportFrame from './ReportFrame.svelte';
  import Coverage from './shell/Coverage.svelte';
  import { useShell } from './shell/context.js';
  import { listKeys } from './shell/keys.js';
  import { pageTitles } from './shell/routes.js';
  import { agentStatus, taskStatus } from './status/families.js';
  import StatusChip from './status/StatusChip.svelte';

  const shell = useShell();

  type Session = ApiDto<'activeSessions'>['sessions'][number];
  const attention = ['waiting_input', 'needs_auth', 'needs_recovery'] as const;
  const states: readonly Session['state'][] = [...attention, 'queued', 'starting', 'running', 'publishing', 'stopping', 'unverified'];
  const cloudUnavailable = 'GitHub status unavailable.';
  const roles = new Map([['planner', 'Planner'], ['implementer', 'Implementer'], ['reviewer', 'Reviewer']]);
  const blockers = new Map([
    ['plan_approval', 'Plan awaiting your approval'], ['checks_approval', 'Workflow approval needed on GitHub'],
    ['deployment_approval', 'Deployment approval needed on GitHub'], ['agent_waiting', 'Copilot is waiting for you'],
  ]);
  const sections = [true, false] as const;
  const initial = new URLSearchParams(location.search);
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
  const unchecked = $derived(results?.unchecked ?? []);
  const checkedCount = $derived(results?.repositories.length ?? 0);
  const scopedUnchecked = $derived(shell.scope !== null && unchecked.some((repo) => repo.id === shell.scope));
  const effectiveStatus = $derived(states.some((state) => state === status) ? status : '');
  const scopeLabel = $derived(shell.scope === null ? null
    : shell.scopeName ?? repositories.get(shell.scope) ?? unchecked.find((repo) => repo.id === shell.scope)?.name ?? shell.scope);
  const context = $derived(scopeLabel !== null ? `${scopeLabel} only`
    : unchecked.length > 0 ? `${checkedCount} of ${checkedCount + unchecked.length} repositories` : 'All repositories');
  const scoped = $derived((results?.sessions ?? []).filter((session) =>
    shell.scope === null || (repositories.has(shell.scope) && session.repoId === shell.scope)));
  const planApproval = (session: Session) => session.blocker === 'plan_approval';
  // Plans awaiting approval lead the attention group; other rows keep the server's order.
  const visible = $derived(scoped.filter((session) => !effectiveStatus || session.state === effectiveStatus)
    .toSorted((left, right) => Number(planApproval(right)) - Number(planApproval(left))));
  const counts = $derived(attention.map((state) => ({ state, count: scoped.filter((session) => session.state === state).length })));
  const isAttention = (session: Session) => planApproval(session) || attention.some((state) => state === session.state);
  const otherAttention = $derived(shell.scope === null ? 0
    : (results?.sessions ?? []).filter((session) => session.repoId !== shell.scope && isAttention(session)).length);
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
    history.replaceState(history.state, '', `${location.pathname}${search ? `?${search}` : ''}`);
    shell.locationChanged();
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
      cloudNote = state === null ? cloudUnavailable : `GitHub status: ${agentStatus(state).label}`;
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

<ReportFrame title={pageTitles['active-sessions']} {context} {report}>
  {#if results}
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
            {#each states as state (state)}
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
              {@const role = owner.kind === 'run' ? roles.get(owner.role) : undefined}
              {@const blocker = blockers.get(session.blocker ?? '')}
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
