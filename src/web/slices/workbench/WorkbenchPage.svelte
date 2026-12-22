<script lang="ts">
  import type { Context } from '@opentelemetry/api';
  import { onDestroy } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import type { CsrfDto } from '../../../shared/slices/identity/schemas.js';
  import type { IssueDetailDto } from '../../../shared/slices/issues/schemas.js';
  import type { OperationAcceptedDto, OperationDto } from '../../../shared/slices/repositories/schemas.js';
  import { issueRowId } from '../issues/model.js';
  import { createIssueRunStarts } from '../issues/run-starts.svelte.js';
  import IssueTaskLaunch, { type StartAttempt } from '../tasks/IssueTaskLaunch.svelte';
  import ActiveRuns from '../runs/components/ActiveRuns.svelte';
  import { reasonText } from '../runs/labels.js';
  import RunLaunch from '../runs/components/RunLaunch.svelte';
  import { LAST_WORKBENCH_STORAGE_KEY } from '../../shell/constants.js';
  import { useShell } from '../../shell/context.js';
  import { accessProblem, problemCode, readPortal, requestVersion } from '../../shell/http/client.js';
  import { bindRouteRead } from '../../shell/http/route-read.svelte.js';
  import PageHeader from '../../shell/layout/PageHeader.svelte';
  import { viewTitles } from '../../shell/routing/routes.js';
  import { trackAction } from '../../shell/telemetry/actions.js';
  import { listKeys } from '../../shell/ui/keys.js';
  import { safeMarkdown, sanitizeHtml } from '../../shell/ui/markdown.js';
  import When from '../../shell/ui/When.svelte';
  import { readSnapshot, type Connection, type Snapshot, type WorkbenchData, type workbenchSource } from './api.js';
  import {
    WORKBENCH_PR_ORIGIN_LABELS,
    WORKBENCH_PROBLEM_MESSAGES,
    WORKBENCH_RUN_CONFLICT_CODES,
    WORKBENCH_SYNC_MAX_ATTEMPTS,
    WORKBENCH_SYNC_POLL_MS,
    WORKBENCH_SYNC_STATE_NOTES,
  } from './constants.js';

  type IssueRow = IssueDetailDto['issue'];
  const { connectionId, kind, read: request }: ReturnType<typeof workbenchSource> = $props();
  const shell = useShell();
  const closed = $derived(shell.url.searchParams.get('state') === 'closed');
  const focusRunId = $derived(shell.url.searchParams.get('run'));
  const filter = $derived(closed ? 'closed' : kind === 'issues' ? 'open' : 'active');
  const repoPath = (id: string) => `/connections/${encodeURIComponent(id)}`;
  const runPath = (id: string, runId: string) => `${repoPath(id)}/runs?${new URLSearchParams({ run: runId })}`;
  const runCodes = WORKBENCH_RUN_CONFLICT_CODES;
  const uid = $props.id();
  let repos = $state<Connection[]>([]);
  let selected = $state<Connection>();
  let snapshot = $state<Snapshot>();
  let detail = $state<IssueDetailDto>();
  let refreshedIssue = $state<IssueRow>();
  let panel = $state.raw(new AbortController());
  let expanded = $state<string>();
  let alert = $state('');
  let detailAlert = $state('');
  const syncNotes = new SvelteMap<string, string>();
  const startAttempts = new SvelteMap<string, StartAttempt>();
  const runsOffered = new SvelteMap<string, boolean>();
  let firstRuns = $state.raw<WorkbenchData['runs']>();
  let paging = $state(false);
  let commentBusy = $state(false);
  let syncing = $state(false);
  const detailVersion = requestVersion();
  const origins = WORKBENCH_PR_ORIGIN_LABELS;
  let listSignal: AbortSignal;
  let capability: AbortController | undefined;
  let syncPoll: ReturnType<typeof setTimeout> | undefined;
  let previousView: string | undefined;
  let previousAccess: number | undefined;
  // The scoped repository's name; null under All, or while the shell can't name the scope.
  const scopeName = $derived(shell.scope === null ? null : shell.scopeName);

  $effect(() => {
    if (kind === 'runs') shell.reportFreshness(null);
    else if (snapshot?.fetchedAt) {
      shell.reportFreshness(snapshot.freshness === 'stale'
        ? { kind: 'stale', since: snapshot.fetchedAt }
        : { kind: 'synced', at: snapshot.fetchedAt });
    } else if (snapshot?.freshness === 'unavailable' || (!snapshot && alert)) {
      shell.reportFreshness({ kind: 'unavailable' });
    } else if (snapshot?.freshness === 'syncing') {
      shell.reportFreshness({ kind: 'syncing' });
    } else {
      shell.reportFreshness(null);
    }
    return () => shell.reportFreshness(null);
  });
  const problems = WORKBENCH_PROBLEM_MESSAGES;
  const syncStates = WORKBENCH_SYNC_STATE_NOTES;

  function read<T>(url: string, init?: RequestInit, traceContext?: Context): Promise<T> {
    return readPortal<T>(url, lifetime.signal, init, traceContext);
  }

  function message(error: unknown) {
    return problems[accessProblem(error) ?? problemCode(error) ?? ''] ?? 'Could not load repository data. Try again.';
  }

  // Why an issue can't start a run because of the run it belongs to, and that run when it is the requester's to open.
  function runBlock(issue: IssueRow): { code: string; runId: string | null } | null {
    if (issue.run) return { code: issue.run.relation === 'parent' ? 'RUN_ALREADY_ACTIVE' : 'PIECE_OF_ACTIVE_RUN', runId: issue.run.runId };
    const code = issue.launch.available ? null : issue.launch.reasonCode;
    return code !== null && runCodes.has(code) ? { code, runId: null } : null;
  }

  function runNotice(issue: IssueRow, key: string): { text: string; runId: string | null } | null {
    const startedRunId = !issue.run && starts.receipts.get(key)?.runId;
    if (startedRunId) return { text: 'Run started.', runId: startedRunId };
    const block = runBlock(issue);
    return block && { text: reasonText(block.code), runId: block.runId };
  }

  function clearAccess(error: unknown, repo?: Connection) {
    const code = accessProblem(error);
    if (!code) return false;
    if (code === 'ACCESS_UNVERIFIED') {
      repos = repos.map((item) => !repo || item.id === repo.id ? { ...item, access: 'unchecked' } : item);
      // During a reload the view is empty, but starts already holds the shell's live bindings.
      if (repos.length) starts.retain(repos);
    } else starts.retain(code === 'AUTH_REQUIRED' || !repo ? [] : repos.filter((item) => item.id !== repo.id));
    if (code === 'AUTH_REQUIRED') { repos = []; startAttempts.clear(); }
    else if (repo) for (const key of startAttempts.keys()) {
      if (key.startsWith(`${encodeURIComponent(repo.id)}/`)) startAttempts.delete(key);
    }
    if (!repo || selected?.id === repo.id || code === 'AUTH_REQUIRED') {
      lifetime.cancel();
      capability?.abort();
      previousView = undefined;
      runsOffered.clear();
      clearTimeout(syncPoll);
      paging = false;
      firstRuns = undefined;
      snapshot = undefined;
      closeDetail();
      alert = message(error);
      if (code === 'AUTH_REQUIRED') selected = undefined;
    }
    return true;
  }

  function listFailed(error: unknown) {
    if (clearAccess(error, selected)) return;
    if (snapshot?.items) snapshot = { ...snapshot, freshness: 'stale' } as Snapshot;
    alert = message(error);
  }

  function closeDetail() {
    panel.abort();
    detailVersion.next();
    expanded = undefined;
    detail = undefined;
    refreshedIssue = undefined;
    detailAlert = '';
    commentBusy = false;
  }

  const lifetime = bindRouteRead<WorkbenchData>('factory:workbench', () => {
    const load = request;
    const id = connectionId;
    const tab = kind;
    const showClosed = closed;
    const scope = id ? null : shell.scope;
    const access = shell.accessVersion;
    return (signal) => {
      const selection = JSON.stringify([id, tab, showClosed, scope]);
      const changed = selection !== previousView || access !== previousAccess;
      clearTimeout(syncPoll);
      paging = false;
      alert = '';
      if (access !== previousAccess) {
        repos = [];
        runsOffered.clear();
        if (shell.connections) starts.retain(shell.connections);
      }
      if (changed) {
        // The capability check belongs to this view, not to an individual sync poll.
        capability?.abort();
        capability = tab === 'runs' ? undefined : new AbortController();
        selected = undefined;
        firstRuns = undefined;
        snapshot = undefined;
        closeDetail();
      }
      previousView = selection; previousAccess = access;
      reconcileIssues = observeIssues();
      const recheck = repos.some((item) => (!id || item.id === id) && (item.access === 'unchecked' || item.access === 'denied'));
      const known = repos.length && !starts.pending && !starts.refused.size && !recheck ? repos : undefined;
      return load(id, tab, showClosed, scope, signal, known, changed ? capability?.signal : undefined);
    };
  }, async (outcome) => {
    if (!outcome.ok) return listFailed(outcome.error);
    const { connections, selected: repo, runs, snapshot: pending, signal } = outcome.value;
    starts.retain(connections);
    repos = connections;
    selected = repo;
    listSignal = signal;
    if (!repo) return;
    const runsSignal = capability?.signal ?? signal;
    const probe = runs?.then((result) => {
      if (runsSignal.aborted) return;
      if (result.ok) runsOffered.set(repo.id, true);
      else if (problemCode(result.error) === 'CAPABILITY_UNAVAILABLE') runsOffered.set(repo.id, false);
      else clearAccess(result.error, repo);
    });
    if (!pending) {
      await probe;
      if (!signal.aborted) firstRuns = runs;
      return;
    }
    const result = await pending;
    if (signal.aborted) return;
    if (!result.ok) return listFailed(result.error);
    snapshot = result.value;
    reconcileIssues(repo.id, snapshot);
    if (snapshot.freshness === 'syncing') {
      syncPoll = setTimeout(() => {
        if (!signal.aborted) void lifetime.refresh();
      }, WORKBENCH_SYNC_POLL_MS);
    }
  });
  const starts = createIssueRunStarts({ signal: lifetime.signal, clearAccess });
  let reconcileIssues = observeIssues();
  const busy = $derived(lifetime.pending || paging);
  onDestroy(() => { capability?.abort(); clearTimeout(syncPoll); });

  function observeIssues() {
    const reconcile = starts.observeReceipts();
    return (id: string, page: Snapshot) => {
      if (kind !== 'issues' || page.freshness !== 'current' || !page.items) return;
      for (const row of page.items) {
        reconcile(id, row.key);
        // The older detail read may still be in flight when Sync replaces the row.
        if (row.key === expanded && !('sourceBranch' in row)) refreshedIssue = row;
      }
    };
  }

  async function loadMore(repo: Connection, cursor: string) {
    if (kind === 'runs') return;
    const signal = listSignal, reconcile = observeIssues();
    paging = true; alert = '';
    try {
      const result = await readSnapshot(repo.id, kind, closed, signal, cursor);
      if (signal.aborted) return;
      reconcile(repo.id, result);
      snapshot = result.items && snapshot?.items
        ? { ...result, items: [...snapshot.items, ...result.items] } as Snapshot : result;
    } catch (error) {
      if (!signal.aborted) listFailed(error);
    } finally { if (!signal.aborted) paging = false; }
  }

  function navigate(event: MouseEvent) {
    if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    shell.navigate((event.currentTarget as HTMLAnchorElement).href, { remount: false });
  }

  $effect(() => {
    if (connectionId) sessionStorage.setItem(LAST_WORKBENCH_STORAGE_KEY, `${repoPath(connectionId)}/${kind}?state=${filter}`);
  });

  async function readIssue(repo: Connection, key: string, cursor?: string) {
    const version = detailVersion.next();
    commentBusy = true;
    detailAlert = '';
    try {
      const query = cursor ? `?${new URLSearchParams({ commentCursor: cursor })}` : '';
      const response = await read<IssueDetailDto>(`/api${repoPath(repo.id)}/issues/${encodeURIComponent(key)}${query}`);
      if (detailVersion.current(version)) {
        detail = cursor && detail ? {
          ...detail, comments: { ...response.comments, items: [...detail.comments.items, ...response.comments.items] },
        } : response;
      }
    } catch (error) {
      if (!clearAccess(error, repo) && detailVersion.current(version)) detailAlert = message(error);
    } finally {
      if (detailVersion.current(version)) commentBusy = false;
    }
  }

  function openIssue(repo: Connection, key: string) {
    const wasOpen = expanded === key;
    closeDetail();
    if (wasOpen) return;
    panel = new AbortController();
    expanded = key;
    void readIssue(repo, key);
  }

  function providerMarkup(body: IssueDetailDto['description']) {
    return body.format === 'markdown' ? safeMarkdown(body.content) : sanitizeHtml(body.content);
  }

  async function sync(repo: Connection) {
    closeDetail();
    syncing = true;
    syncNotes.set(repo.id, 'Sync requested.');
    try {
      await trackAction('ui.action.work.repo_sync', {
        'ui.component': 'Workbench',
        'connection.id': repo.id,
      }, async (ctx) => {
        const { csrfToken } = await read<CsrfDto>('/api/auth/csrf', undefined, ctx);
        const { operationId } = await read<OperationAcceptedDto>(`/api${repoPath(repo.id)}/sync`, {
          method: 'POST', headers: { 'X-CSRF-Token': csrfToken },
        }, ctx);
        for (let attempt = 0; attempt < WORKBENCH_SYNC_MAX_ATTEMPTS; attempt++) {
          const operation = await read<OperationDto>(`/api/operations/${encodeURIComponent(operationId)}`, undefined, ctx);
          const note = syncStates[operation.state];
          if (note) {
            syncNotes.set(repo.id, note);
            if (selected?.id === repo.id) await lifetime.refresh();
            return;
          }
          await new Promise<void>((resolve) => setTimeout(resolve, WORKBENCH_SYNC_POLL_MS));
          lifetime.signal.throwIfAborted();
        }
        syncNotes.set(repo.id, 'Sync is still running. Refresh the list to check for new records.');
      });
    } catch (error) {
      if (clearAccess(error, repo)) syncNotes.delete(repo.id);
      else syncNotes.set(repo.id, 'Sync could not be checked. Refresh the list or retry Sync.');
    } finally { syncing = false; }
  }
</script>

{#snippet providerText(body: IssueDetailDto['description'])}
  {#if body.format === 'text'}<p class="description">{body.content}</p>
  {:else}<div class="description">{@html providerMarkup(body)}</div>{/if}
{/snippet}

<PageHeader title={viewTitles[kind]}
  context={scopeName !== null ? `${scopeName} only` : selected ? `All repositories · showing ${selected.name}` : 'All repositories'} />
<section class="workbench sheet">
  {#if repos.length && scopeName === null}
    <nav aria-label="Repositories" class="repos">
      {#each repos as repo (repo.id)}
        <a onclick={navigate} href={`${repoPath(repo.id)}/issues?state=open`} aria-current={repo.id === selected?.id ? 'page' : undefined}>
          <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5 4h13v13H7a2 2 0 0 0 0 4h11m-13-2V6a2 2 0 0 1 2-2m2 4h5"/></svg>
          {repo.name}
        </a>
      {/each}
    </nav>
  {/if}
  {#if selected?.state === 'connected'}
    {@const repo = selected}
    {@const syncNote = syncNotes.get(repo.id)}
    <div class="toolbar">
      <nav aria-label="Repository views">
        {#if runsOffered.get(repo.id)}
          <a onclick={navigate} href={`${repoPath(repo.id)}/runs`} aria-current={kind === 'runs' ? 'page' : undefined}>Active runs</a>
        {/if}
        <a onclick={navigate} href={`${repoPath(repo.id)}/issues?state=open`} aria-current={filter === 'open' ? 'page' : undefined}>Open issues</a>
        <a onclick={navigate} href={`${repoPath(repo.id)}/issues?state=closed`} aria-current={closed && kind === 'issues' ? 'page' : undefined}>Closed issues</a>
        <a onclick={navigate} href={`${repoPath(repo.id)}/pull-requests?state=active`} aria-current={!closed && kind === 'pull-requests' ? 'page' : undefined}>Active PRs</a>
        <a onclick={navigate} href={`${repoPath(repo.id)}/pull-requests?state=closed`} aria-current={closed && kind === 'pull-requests' ? 'page' : undefined}>Closed PRs</a>
      </nav>
      <div class="actions">
        <button type="button" disabled={busy} onclick={() => { closeDetail(); void lifetime.refresh(); }}>Refresh list</button>
        <button class="primary" type="button" disabled={busy || syncing} onclick={() => void sync(repo)}>
          <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M20 5v5h-5M4 19v-5h5m-4.1-4a7.5 7.5 0 0 1 12.7-3L20 10M4 14l2.4 3a7.5 7.5 0 0 0 12.7-3"/></svg>
          Sync
        </button>
      </div>
    </div>
    {#if syncNote}<p class="notice" role="status">{syncNote}</p>{/if}
    {#if snapshot?.fetchedAt}
      <p class="freshness">{snapshot.freshness === 'stale' ? 'Stale snapshot' : 'Last synced'}: <When at={snapshot.fetchedAt} ago /></p>
    {/if}
    {#if kind === 'runs'}
      {#if runsOffered.get(repo.id) === false}
        <div class="state-panel"><p class="state-heading">Team runs aren't available for this repository.</p></div>
      {:else if !alert && firstRuns}
        {#key firstRuns}
          <ActiveRuns connectionId={repo.id} lifetime={lifetime.signal} {focusRunId} firstPage={firstRuns}
            onAccessLost={(error) => clearAccess(error, repo)} />
        {/key}
      {/if}
    {:else if snapshot?.items?.length}
      <div class:issue-columns={kind === 'issues'} class="register-head" aria-hidden="true">
        <span>Ref.</span><span>{kind === 'issues' ? 'Issue' : 'Pull request'}</span>
        {#if kind === 'issues'}<span>Author</span><span>Opened</span><span>Assigned to</span>
        {:else}<span>Branch</span><span>Details</span>{/if}
      </div>
      <ul class="records compact-list" aria-label="Repository records" use:listKeys>
        {#each snapshot.items as row (row.key)}
          <li class:expanded={expanded === row.key}>
            <div class="row" class:issue-columns={kind === 'issues'}>
              <span class="record-ref" id={`${uid}-ref-${row.key}`}>{`#${row.key}`}</span>
              {#if 'sourceBranch' in row}
                <a class="pr-title" data-row-primary href={row.url} target="_blank" rel="noreferrer">{row.title}</a>
                <span class="meta">{`${row.sourceBranch} to ${row.targetBranch}`}</span>
                <div class="badges">
                  <span class="chip">{origins[row.origin]}</span>
                  {#if row.draft}<span class="chip">Draft</span>{/if}
                  {#if row.state === 'merged'}<span class="chip">Merged</span>{:else if row.state === 'closed'}<span class="chip">Closed without merge</span>{/if}
                </div>
              {:else}
                {@const block = runBlock(row)}
                <button class="title" data-row-primary type="button" aria-expanded={expanded === row.key} onclick={() => void openIssue(repo, row.key)}>
                  <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="m6 4 4 4-4 4"/></svg>
                  <span id={`${uid}-issue-${row.key}`}>{row.title}</span>
                </button>
                <span class="meta"><span class="metadata-term">{'Author: '}</span>{row.author?.displayName ?? 'Unknown author'}</span>
                <span class="meta"><span class="metadata-term">{'Opened: '}</span><When at={row.createdAt} ago /></span>
                <span class="meta"><span class="metadata-term">{'Assigned to: '}</span>{row.assignees.map((person) => person.displayName).join(', ') || 'Unassigned'}</span>
                {#if block}
                  <p class="row-run">
                    {reasonText(block.code)}
                    {#if block.runId}
                      <a onclick={navigate} href={runPath(repo.id, block.runId)}
                        aria-describedby={`${uid}-ref-${row.key} ${uid}-issue-${row.key}`}>View run</a>
                    {/if}
                  </p>
                {/if}
              {/if}
            </div>
            {#if expanded === row.key}
              <div class="evidence roomy">
                <header class="evidence-heading"><strong>Issue details</strong><a href={row.url}>View source issue</a></header>
                {#if detail}
                  {@const issue = refreshedIssue ?? detail.issue}
                  {@render providerText(detail.description)}
                  {#if issue?.state === 'open'}
                    {@const key = issueRowId(repo.id, issue.key)}
                    {@const notice = runNotice(issue, key)}
                    {@const launch = starts.forRow({ connection: repo, item: issue }, panel.signal)!}
                    {@const refusal = starts.refused.get(key)?.reason}
                    {#if repo.access !== 'checked'}
                      <p role="status">{problems[repo.access === 'denied' ? 'ACCESS_DENIED' : 'ACCESS_UNVERIFIED']}</p>
                    {:else if !starts.checked(repo)}
                      <p role="status">{reasonText('ACCESS_UNVERIFIED')}</p>
                      <button type="button" onclick={() => void shell.refreshSession?.()}>Refresh connections</button>
                    {:else if notice && !launch.state}
                      <div class="run-notice">
                        <p role="status">{notice.text}</p>
                        {#if notice.runId}<a onclick={navigate} href={runPath(repo.id, notice.runId)}>View run</a>{/if}
                      </div>
                    {:else if issue.run === null || refusal || launch.state}
                      {#key `${refusal}:${issue.run === null}`}
                        <RunLaunch {issue} connectionId={repo.id} lifetime={lifetime.signal} control={launch}
                          initialRefusal={refusal} onAccessLost={(error) => clearAccess(error, repo)} />
                      {/key}
                    {:else}
                      <IssueTaskLaunch {issue} connectionId={repo.id} attempts={startAttempts} lifetime={lifetime.signal}
                        onAccessLost={(error) => clearAccess(error, repo)} />
                    {/if}
                  {/if}
                  {#each detail.comments.items as comment (comment.id)}
                    <div class="comment">{@render providerText(comment.body)}</div>
                  {/each}
                  {#if detail.comments.nextCursor}
                    {@const cursor = detail.comments.nextCursor}
                    <button type="button" disabled={commentBusy} onclick={() => void readIssue(repo, row.key, cursor)}>Load more comments</button>
                  {/if}
                {:else if !detailAlert}
                  <p role="status">Loading issue details...</p>
                {/if}
                {#if detailAlert}<p role="alert">{detailAlert}</p>{/if}
              </div>
            {/if}
          </li>
        {/each}
      </ul>
      {#if snapshot.nextCursor}
        {@const cursor = snapshot.nextCursor}
        <button type="button" disabled={busy} onclick={() => void loadMore(repo, cursor)}>Load more</button>
      {/if}
    {:else if snapshot?.items}
      <div class="state-panel"><p class="state-heading">No records match this view.</p><p class="muted">Try another tab or Sync to check for new activity.</p></div>
    {:else if snapshot}
      <div class="state-panel"><p class="state-heading">{snapshot.freshness === 'syncing' ? 'This source is syncing in the background…' : snapshot.freshness === 'not_synced' ? 'Sync to load issues and pull requests.' : 'This source is unavailable. Try Sync again.'}</p></div>
    {/if}
  {:else if selected}
    <div class="state-panel"><p class="state-heading">This connection needs attention. Open Settings to reconnect it.</p><a href="/settings/factory">Open Settings</a></div>
  {:else if !busy && !alert}
    <div class="state-panel"><p class="state-heading">No repository selected. Choose a repository or connect one in Settings.</p><a href="/settings/factory">Connect a repository</a></div>
  {/if}
  {#if alert}<div class="state-panel"><p class="notice" role="alert">{alert}</p></div>{/if}
  {#if busy}<p class="notice" role="status">Loading repository data...</p>{/if}
</section>

<style>
  .toolbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: .7rem 1rem; padding: .8rem var(--space-4); border-bottom: 1px solid var(--line); }
  nav, .actions, .badges { display: flex; flex-wrap: wrap; gap: .3rem .5rem; align-items: center; }
  .repos { padding: .5rem var(--space-4); background: var(--quiet); border-bottom: 1px solid var(--line); }
  nav a { display: inline-flex; gap: .4rem; align-items: center; padding: .35rem .55rem; min-height: var(--control); color: var(--muted); text-decoration: none; overflow-wrap: anywhere; }
  nav a:hover, nav [aria-current] { color: var(--action-hover); background: var(--selection); font-weight: 600; }
  .repos a { border-radius: var(--radius); }
  .toolbar [aria-current] { box-shadow: inset 0 -2px var(--action); }
  svg { width: 16px; height: 16px; flex: none; }
  .records { list-style: none; padding: 0; margin: 0; }
  .records li { border-top: 1px solid var(--line); }
  .row, .register-head { display: grid; align-items: center; grid-template-columns: 3.2rem minmax(0, 2fr) minmax(0, 1.15fr) minmax(0, 1fr); gap: .4rem .8rem; padding: 5px var(--space-4); overflow-wrap: anywhere; }
  .issue-columns { grid-template-columns: 3.2rem minmax(0, 2.4fr) minmax(0, 1fr) minmax(0, .9fr) minmax(0, 1fr); }
  .register-head { background: var(--quiet); color: var(--muted); font-size: var(--text-label); font-weight: 650; line-height: 1.4; }
  .record-ref { color: var(--muted); font: var(--text-label)/1.4 var(--mono); }
  .title, .pr-title { font-weight: 700; }
  .title { display: flex; gap: .35rem; align-items: center; min-width: 0; padding-inline: 0 .4rem; border-color: transparent; background: transparent; text-align: left; }
  .title span { min-width: 0; overflow-wrap: anywhere; }
  .title svg { transition: transform var(--motion); color: var(--action); }
  .title[aria-expanded='true'] svg { transform: rotate(90deg); }
  .expanded { background: var(--selection); }
  .evidence { margin: 0 var(--space-4) .7rem; padding: .75rem var(--space-4); background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius); }
  .evidence-heading { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: .25rem 1rem; padding-block-end: .45rem; border-block-end: 1px solid var(--line); }
  .description { max-inline-size: 72ch; overflow-wrap: anywhere; margin-block: .6rem; }
  p.description { white-space: pre-wrap; }
  .description :global(p), .description :global(ul), .description :global(ol) { margin-block: .5rem; }
  .description :global(pre), .description :global(table) { display: block; max-width: 100%; overflow-x: auto; }
  .comment { border-block-start: 1px solid var(--line); }
  .run-notice { display: flex; flex-wrap: wrap; align-items: baseline; gap: .35rem .75rem; margin-block: .65rem; padding-block-start: .65rem; border-block-start: 1px solid var(--line); }
  .run-notice p { margin: 0; }
  .row-run { grid-column: 2 / -1; margin: 0; color: var(--muted); font-size: var(--text-label); font-weight: 600; line-height: 1.4; }
  .meta, .freshness { color: var(--muted); font-size: var(--text-label); font-weight: 600; line-height: 1.4; }
  .metadata-term { position: absolute; width: 1px; height: 1px; clip-path: inset(50%); overflow: hidden; white-space: nowrap; }
  .freshness { margin: 0; padding: .45rem var(--space-4); }
  section > button { margin: .65rem var(--space-4); }
  @media (max-width: 955px) {
    .register-head { display: none; }
    .row { display: flex; flex-wrap: wrap; }
    .title, .pr-title { flex: 1 0 calc(100% - 5rem); }
    .row-run { flex-basis: 100%; }
    .metadata-term { position: static; width: auto; height: auto; clip-path: none; font-weight: 650; }
  }
  @media (prefers-reduced-motion: reduce) { .title svg { transition: none; } }
</style>
