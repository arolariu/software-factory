<script lang="ts">
  import type { IssueDetailDto } from '../../../../shared/slices/issues/schemas.js';
  import { mirroredDeviceLabel } from '../../runs/control-room-client.js';
  import { icons } from '../../../shell/ui/icons.js';
  import HighlightText from '../../../shell/ui/HighlightText.svelte';
  import { listKeys } from '../../../shell/ui/keys.js';
  import StatusChip from '../../../shell/ui/StatusChip.svelte';
  import When from '../../../shell/ui/When.svelte';
  import {
    plural,
    type Connection,
    type TruncatedSnapshot,
  } from '../../workbench/scope-sync.js';
  import { issueRowId } from '../model.js';
  import type {
    AutomaticSyncFailureEntry,
    DuplicateRunCollision,
    IssueStateFilter,
    IssueSortKey,
    PendingRunStart,
    ScopedIssue,
  } from '../types.js';
  import IssueDetailPane from './IssueDetailPane.svelte';

  let {
    uid,
    scope,
    stateFilter,
    rows,
    filtered,
    query = $bindable(),
    sort = $bindable(),
    factoryOnly = $bindable(),
    hasRunOnly = $bindable(),
    unassignedOnly = $bindable(),
    expandedKey,
    detail,
    detailLoading,
    detailError,
    startedRunId,
    pendingStarts,
    automaticSyncError,
    automaticSyncFailures,
    automaticSyncProgressLabel,
    failedRepos,
    truncatedRepos,
    loadingMore,
    notSyncedRepos,
    syncingRepos,
    manualSyncDisabled,
    collisionNotice,
    collisionError,
    collisionBusy,
    duplicateCollisions,
    lifetime,
    remember,
    onToggleIssue,
    onEditIssue,
    onLocalChange,
    onRunStarted,
    onLoadMore,
    onSyncScope,
    onResolveCollision,
  }: {
    uid: string;
    scope: string | null;
    stateFilter: IssueStateFilter;
    rows: readonly ScopedIssue[];
    filtered: readonly ScopedIssue[];
    query: string;
    sort: IssueSortKey;
    factoryOnly: boolean;
    hasRunOnly: boolean;
    unassignedOnly: boolean;
    expandedKey: string | null;
    detail: IssueDetailDto | null;
    detailLoading: boolean;
    detailError: string;
    startedRunId: string | null;
    pendingStarts: ReadonlyMap<string, PendingRunStart>;
    automaticSyncError: string;
    automaticSyncFailures: readonly AutomaticSyncFailureEntry[];
    automaticSyncProgressLabel: string | null;
    failedRepos: readonly Connection[];
    truncatedRepos: readonly TruncatedSnapshot[];
    loadingMore: boolean;
    notSyncedRepos: readonly Connection[];
    syncingRepos: readonly Connection[];
    manualSyncDisabled: boolean;
    collisionNotice: string;
    collisionError: string;
    collisionBusy: boolean;
    duplicateCollisions: readonly DuplicateRunCollision[];
    lifetime: AbortSignal;
    remember: (link: HTMLAnchorElement, control?: string) => { destroy: () => void };
    onToggleIssue: (entry: ScopedIssue) => void;
    onEditIssue: (entry: ScopedIssue) => void;
    onLocalChange: (entry: ScopedIssue, detail: IssueDetailDto, revision: string) => void;
    onRunStarted: (runId: string) => void;
    onLoadMore: () => void;
    onSyncScope: () => void;
    onResolveCollision: (kind: 'local' | 'remote', localRunId: string, remoteRunId: string) => void;
  } = $props();
</script>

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
      <button type="button" class="danger-action" disabled={collisionBusy} onclick={() => onResolveCollision('local', collision.localRun.runId, collision.remoteRun.runId)}>Stop local run</button>
      <button type="button" class="danger-action" disabled={collisionBusy} onclick={() => onResolveCollision('remote', collision.localRun.runId, collision.remoteRun.runId)}>Stop remote run</button>
    </div>
  </div>
{/each}

<div class="sheet controls-bar">
  <label class="sr-only" for={`${uid}-search`}>Search issues</label>
  <input id={`${uid}-search`} class="search-input" type="search" bind:value={query} placeholder="Filter by #number, title, author, or repository…" />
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
            {#if scope === null}<th scope="col">Repository</th>{/if}
            <th scope="col">Run / PR</th>
            <th scope="col">Assignees</th>
            <th scope="col">Opened</th>
          </tr>
        </thead>
        <tbody use:listKeys>
          {#each filtered as entry (issueRowId(entry.connection.id, entry.item.key))}
            {@const issue = entry.item}
            {@const rowKey = issueRowId(entry.connection.id, issue.key)}
            {@const isOpen = expandedKey === rowKey}
            <tr class:open-row={isOpen}>
              <td class="mono"><HighlightText text={`#${issue.key}`} {query} /></td>
              <td class="title-cell">
                <button type="button" data-row-primary class="row-toggle" aria-expanded={isOpen}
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
                    {uid}
                    {rowKey}
                    {entry}
                    {detail}
                    {detailLoading}
                    {detailError}
                    {startedRunId}
                    hasPendingStart={pendingStarts.get(entry.connection.id)?.issue.key === issue.key}
                    {lifetime}
                    {remember}
                    {onRunStarted}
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
