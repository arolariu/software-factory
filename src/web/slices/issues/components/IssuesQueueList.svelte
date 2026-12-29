<script lang="ts">
  import { onDestroy, tick } from 'svelte';
  import type { IssueDetailDto } from '../../../../shared/slices/issues/schemas.js';
  import type { ConnectionItemDto } from '../../../../shared/slices/repositories/schemas.js';
  import { mirroredDeviceLabel } from '../../runs/control-room-client.js';
  import { reasonText } from '../../runs/labels.js';
  import type { RunLaunchControl } from '../../runs/types.js';
  import { CollisionReviewError, REVIEW_DUPLICATES, collisionReview, type CollisionGuard } from '../../runs/stop-review.js';
  import { useShell } from '../../../shell/context.js';
  import { accessProblem, problemCode } from '../../../shell/http/client.js';
  import { icons } from '../../../shell/ui/icons.js';
  import HighlightText from '../../../shell/ui/HighlightText.svelte';
  import CopyButton from '../../../shell/ui/CopyButton.svelte';
  import { hiddenMatch } from '../../../shell/queue/queue-filters.svelte.js';
  import { createQueueInspection } from '../../../shell/queue/queue-inspection.svelte.js';
  import { listKeys } from '../../../shell/ui/keys.js';
  import StatusChip from '../../../shell/ui/StatusChip.svelte';
  import When from '../../../shell/ui/When.svelte';
  import {
    plural,
    type TruncatedSnapshot,
  } from '../../../shell/queue/scope-sync.js';
  import { issueRowId } from '../model.js';
  import type {
    AutomaticSyncFailureEntry,
    DuplicateRunCollision,
    IssueStateFilter,
    IssueSortKey,
    RefusedRunStart,
    ScopedIssue,
  } from '../types.js';
  import IssueDetailPane from './IssueDetailPane.svelte';
  import type { createDiscussion } from '../discussion.svelte.js';

  let {
    uid,
    scope,
    stateFilter,
    rows,
    filtered: matches,
    checked,
    query = $bindable(),
    sort = $bindable(),
    factoryOnly = $bindable(),
    hasRunOnly = $bindable(),
    unassignedOnly = $bindable(),
    expandedKey,
    discussion,
    currentAccess,
    startedRunId,
    withReceipt,
    launchFor,
    startState,
    refusedStarts,
    automaticSyncError,
    automaticSyncFailures,
    automaticSyncProgressLabel,
    failedRepos,
    truncatedRepos,
    loadingMore,
    notSyncedRepos,
    syncingRepos,
    manualSyncDisabled,
    duplicateCollisions,
    onSignedOut,
    lifetime,
    remember,
    onToggleIssue,
    onEditIssue,
    onClearFilters,
    onLocalChange,
    onLoadMore,
    onSyncScope,
    onResolveCollision,
  }: {
    uid: string;
    scope: string | null;
    stateFilter: IssueStateFilter;
    rows: readonly ScopedIssue[];
    filtered: readonly ScopedIssue[];
    checked: readonly ConnectionItemDto[];
    query: string;
    sort: IssueSortKey;
    factoryOnly: boolean;
    hasRunOnly: boolean;
    unassignedOnly: boolean;
    expandedKey: string | null;
    discussion: ReturnType<typeof createDiscussion>;
    currentAccess: boolean;
    startedRunId: string | null;
    withReceipt: (entry: ScopedIssue) => ScopedIssue;
    launchFor: (entry: ScopedIssue) => RunLaunchControl | null;
    startState: (key: string) => RunLaunchControl['state'];
    refusedStarts: ReadonlyMap<string, RefusedRunStart>;
    automaticSyncError: string;
    automaticSyncFailures: readonly AutomaticSyncFailureEntry[];
    automaticSyncProgressLabel: string | null;
    failedRepos: readonly ConnectionItemDto[];
    truncatedRepos: readonly TruncatedSnapshot[];
    loadingMore: boolean;
    notSyncedRepos: readonly ConnectionItemDto[];
    syncingRepos: readonly ConnectionItemDto[];
    manualSyncDisabled: boolean;
    duplicateCollisions: readonly DuplicateRunCollision[];
    onSignedOut: () => void;
    lifetime: AbortSignal;
    remember: (link: HTMLAnchorElement, control?: string) => { destroy: () => void };
    onToggleIssue: (entry: ScopedIssue, action?: 'created') => void;
    onEditIssue: (entry: ScopedIssue) => void;
    onClearFilters: () => void;
    onLocalChange: (entry: ScopedIssue, detail: IssueDetailDto, revision: string) => void;
    onLoadMore: () => void;
    onSyncScope: () => void;
    onResolveCollision: (kind: 'local' | 'remote', runId: string, beforeDispatch: CollisionGuard) => Promise<string>;
  } = $props();

  const shell = useShell();
  const inspection = createQueueInspection(() => matches, (r) => issueRowId(r.connection.id, r.item.key),
    () => JSON.stringify([scope, stateFilter, query, sort, factoryOnly, hasRunOnly, unassignedOnly]), {
      expanded: () => expandedKey, close: (row) => onToggleIssue(row), checked: () => checked,
      partial: () => truncatedRepos, unavailable: () => [...failedRepos, ...notSyncedRepos, ...syncingRepos],
    });
  // A partial poll can retain an inspected row that is no longer part of the current page.
  const filtered = $derived(inspection.rows.map(withReceipt));
  let collisionBusy = $state(false), collisionNotice = $state(''), collisionError = $state('');
  let searchInput = $state<HTMLInputElement>();
  let pending = $state.raw<ReturnType<typeof collisionReview>>();
  $effect.pre(() => { if (pending && !pending.current()) pending.expire(); });
  onDestroy(() => { pending?.expire(); pending = undefined; });

  async function revealIssue(key: string, entry: RefusedRunStart, clear: boolean) {
    if (refusedStarts.get(key) !== entry) return;
    if (clear) onClearFilters();
    onToggleIssue(entry, 'created');
    await tick();
    if (!lifetime.aborted && expandedKey === key) document.getElementById(`${uid}-row-${key}`)?.focus();
  }

  async function reviewCollision(key: string, stopId: string) {
    if (pending || collisionBusy) return;
    const review = collisionReview(shell, () => duplicateCollisions.find((pair) => pair.key === key), stopId);
    if (!review) return;
    pending = review;
    try {
      if (!await shell.confirm?.(review.prompt) || !pending) return;
      collisionNotice = ''; collisionError = '';
      if (!review.current()) { collisionError = REVIEW_DUPLICATES; return; }
      collisionBusy = true;
      collisionNotice = await onResolveCollision(review.remote ? 'remote' : 'local', stopId, review.beforeDispatch);
    } catch (error) {
      if (!pending || lifetime.aborted) return;
      if (accessProblem(error) === 'AUTH_REQUIRED') return onSignedOut();
      const code = problemCode(error);
      collisionError = error instanceof CollisionReviewError ? error.message
        : code ? reasonText(code) : "The request wasn't confirmed. Refresh and check the run before retrying.";
    } finally {
      pending = undefined;
      collisionBusy = false;
      await tick();
      if (!lifetime.aborted && document.activeElement === document.body) searchInput?.focus();
    }
  }
</script>

{#each discussion.unsent as text, index}
  <div class="sheet notice">
    <p role="status">The snapshot expired. Copy your unsent comment before leaving.</p>
    <textarea aria-label="Add a comment" readonly value={text}></textarea>
    <CopyButton {text} label="Copy unsent comment" />
    <button type="button" onclick={() => discussion.unsent.splice(index, 1)}>Discard unsent comment</button>
  </div>
{/each}

{#each refusedStarts as [key, entry] (key)}
  {@const listed = filtered.some((row) => issueRowId(row.connection.id, row.item.key) === key)}
  {#if !listed || expandedKey !== key}
    {@const clear = !listed && Boolean(query || factoryOnly || hasRunOnly || unassignedOnly)}
    <div class="sheet notice sync-banner" role="alert">
      <strong>{entry.connection.name}</strong>
      <span>Run for work item #{entry.item.key} did not start. {reasonText(entry.reason, 'Reload run options and choose a runtime.')}</span>
      <button type="button" class="quiet-action" onclick={() => void revealIssue(key, entry, clear)}>
        {clear ? 'Clear filters and show' : 'Show'} work item #{entry.item.key}
      </button>
    </div>
  {/if}
{/each}

{#if automaticSyncError}
  {#if automaticSyncFailures.some((failure) => failure.loadFailed)}
    <p class="sheet notice" role="alert">
      {`Could not load issues for ${automaticSyncFailures.filter((failure) => failure.loadFailed).map((failure) => failure.connection.name).join(', ')}.`}
    </p>
  {/if}
  {#each automaticSyncFailures as failure (`${failure.connection.id}:${failure.message}`)}
    <p class="sheet notice sync-banner">{`${failure.connection.name}: ${failure.message} Use Sync to try again.`}</p>
  {:else}
    <p class="sheet notice sync-banner">{`${automaticSyncError} Use Sync to try again.`}</p>
  {/each}
{:else if automaticSyncProgressLabel}
  <p class="sheet notice sync-banner" role="status">{automaticSyncProgressLabel}</p>
{:else if failedRepos.length > 0}
  <p class="sheet notice" role="alert">{`Could not load issues for ${failedRepos.map((c) => c.name).join(', ')}.`}</p>
{/if}

{#if truncatedRepos.length > 0}
  <p class="sheet notice sync-banner" role="status">
    {`Showing partial results for ${truncatedRepos.map((t) => t.connection.name).join(', ')}.`}
    <button type="button" class="quiet-action" onclick={onLoadMore} disabled={loadingMore}>
      {loadingMore ? 'Loading…' : 'Load more'}
    </button>
  </p>
{/if}
{#if notSyncedRepos.length > 0}
  <p class="sheet notice sync-banner">
    {`${notSyncedRepos.map((c) => c.name).join(', ')} ${notSyncedRepos.length === 1 ? 'has' : 'have'} not synced yet.`}
    <button type="button" class="quiet-action" onclick={onSyncScope} disabled={manualSyncDisabled}>Sync now</button>
  </p>
{/if}
{#if syncingRepos.length > 0}
  <p class="sheet notice sync-banner" role="status">{`Syncing ${syncingRepos.map((c) => c.name).join(', ')} in the background…`}</p>
{/if}

{#if collisionNotice}<p class="sheet notice" role="status">{collisionNotice}</p>{/if}
{#if collisionError}<p class="sheet notice" role="alert">{collisionError}</p>{/if}
{#each duplicateCollisions as { key, first, second } (key)}
  {@const bothMirrored = first.ownership?.syncMode === 'mirrored'}
  <div class="sheet notice collision-banner" role="alert">
    <p>
      <strong>{`Duplicate active runs on #${first.workItemKey}`}</strong>
      {` (${first.title}): ${bothMirrored ? 'remote run 1' : 'local run'} `}
      <a href={`/runs/${encodeURIComponent(first.runId)}`}>{first.runId}</a>
      {#if bothMirrored}{` (${mirroredDeviceLabel(first.ownership)})`}{/if}
      {` and ${bothMirrored ? 'remote run 2' : 'remote run'} `}
      <a href={`/runs/${encodeURIComponent(second.runId)}`}>{second.runId}</a>
      {` (${mirroredDeviceLabel(second.ownership)}).`}
    </p>
    <div class="inline-actions">
      <button type="button" class="danger-action" disabled={collisionBusy} onclick={() => void reviewCollision(key, first.runId)}>
        {bothMirrored ? 'Stop remote run 1' : 'Stop local run'}
      </button>
      <button type="button" class="danger-action" disabled={collisionBusy} onclick={() => void reviewCollision(key, second.runId)}>
        {bothMirrored ? 'Stop remote run 2' : 'Stop remote run'}
      </button>
    </div>
  </div>
{/each}

<div class="sheet controls-bar">
  <label class="sr-only" for={`${uid}-search`}>Search issues</label>
  <input id={`${uid}-search`} class="search-input" type="search" bind:this={searchInput} bind:value={query} placeholder="Filter by #number, title, author, or repository…" />
  <select aria-label="Sort issues" bind:value={sort}>
    <option value="newest">Newest</option><option value="oldest">Oldest</option>
    <option value="active_run">Active run first</option><option value="title">Title A–Z</option>
  </select>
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

{#if inspection.notice}<p class="notice" role="status">{inspection.notice}</p>{/if}
{#if filtered.length === 0}
  <div class="sheet state-panel">
    <p class="state-heading">{`No ${stateFilter} issues match`}</p>
    <p class="muted">{query || factoryOnly || hasRunOnly || unassignedOnly ? 'Clear or adjust the filters to see more issues.' : `No ${stateFilter} issues found in the synced snapshots.`}</p>
    {#if query || factoryOnly || hasRunOnly || unassignedOnly}
      <button type="button" onclick={() => { onClearFilters(); searchInput?.focus(); }}>Clear filters</button>
    {/if}
  </div>
{:else}
  <section class="sheet" aria-label="Issues list">
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <div class="table-wrap compact-list" tabindex="0" role="region" aria-label="Issues table" {@attach inspection.track}>
      <table class="work-table" data-numeric>
        <thead>
          <tr>
            <th scope="col">Issue</th>
            <th scope="col">Title</th>
            {#if scope === null}<th scope="col">Repository</th>{/if}
            <th scope="col">Run / PR</th>
            <th scope="col">Assignees</th>
            <th scope="col">Opened</th>
          </tr>
        </thead>
        <tbody use:listKeys>
          {#each filtered as entry (issueRowId(entry.connection.id, entry.item.key))}
            {@const issue = entry.item}
            {@const reason = hiddenMatch(query, [`#${issue.key}`, issue.title, entry.connection.name], { Author: issue.author?.displayName })}
            {@const rowKey = issueRowId(entry.connection.id, issue.key)}
            {@const launchState = startState(rowKey)}
            {@const isOpen = expandedKey === rowKey}
            <tr class:open-row={isOpen}>
              <td class="mono"><HighlightText text={`#${issue.key}`} {query} /></td>
              <td class="title-cell">
                <button type="button" id={`${uid}-row-${rowKey}`} data-row-primary class="row-toggle" aria-expanded={isOpen}
                  aria-controls={isOpen ? `${uid}-detail-${rowKey}` : undefined} onclick={() => onToggleIssue(entry)}>
                  <svg class="disclosure" aria-hidden="true" viewBox="0 0 24 24"><path d={icons.chevron} /></svg>
                  <HighlightText text={issue.title} {query} />
                </button>
                {#if issue.createdInFactory}
                  <span class="factory-badge">Created in Factory</span>
                {/if}
                {#if issue.state === 'open'}
                  <button type="button" class="quiet-action edit" aria-label={`Edit work item #${issue.key}`} onclick={() => onEditIssue(entry)}>Edit</button>
                {/if}
                {#if reason}<div class="muted">{reason.label}: <HighlightText text={reason.text} {query} /></div>{/if}
              </td>
              {#if scope === null}
                <td class="muted repo-cell"><HighlightText text={entry.connection.name} {query} /></td>
              {/if}
              <td>
                {#if issue.run}
                  <a class="run-link" use:remember={rowKey} href={`/runs/${encodeURIComponent(issue.run.runId)}`}>
                    <StatusChip status={{ family: 'working', label: issue.run.relation === 'parent' ? 'Run in flight' : 'Piece of run' }} />
                  </a>
                {:else if issue.linkedPr}
                  <a href={issue.linkedPr.url} target={entry.connection.provider === 'local_git' ? undefined : '_blank'} rel="noreferrer">{`PR #${issue.linkedPr.key}`}</a>
                {:else if launchState}
                  <span class="muted">{launchState === 'starting' ? 'Starting run…' : 'Start unconfirmed'}</span>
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
                <td colspan={scope === null ? 6 : 5}>
                  <IssueDetailPane
                    bind:comment={discussion.comment}
                    {uid}
                    {rowKey}
                    {entry}
                    detail={discussion.detail}
                    detailLoading={discussion.loading || !currentAccess}
                    detailError={discussion.error}
                    pageFailed={discussion.pageFailed}
                    onRead={(cursor) => discussion.read(entry, cursor)}
                    {startedRunId}
                    startRefusal={refusedStarts.get(rowKey)?.reason}
                    launch={launchFor(entry)}
                    {lifetime}
                    {remember}
                    {onSignedOut}
                    {onLocalChange}
                  />
                </td>
              </tr>
            {/if}
          {/each}
        </tbody>
      </table>
    </div>
  </section>
{/if}

<style>
  .sr-only { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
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
  .mono { font: var(--text-label)/1.4 var(--mono); color: var(--muted); }
  .title-cell { inline-size: 40%; }
  .edit { font-size: var(--text-label); }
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
  @container (max-width: 719px) {
    .work-table, tbody { display: block; }
    thead { position: absolute; clip-path: inset(50%); inline-size: 1px; overflow: hidden; }
    tr { display: flex; align-items: center; flex-wrap: wrap; border-top: 1px solid var(--line); }
    .work-table td { border: 0; padding-block: 3px; min-inline-size: 0; }
    .title-cell { flex: 1 1 calc(100% - 76px); }
    .detail-row td { inline-size: 100%; }
  }
</style>
