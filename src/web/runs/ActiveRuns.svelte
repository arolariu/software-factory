<script lang="ts">
  import { onMount, tick } from 'svelte';
  import type { ApiDto } from '../../shared/api/schemas.js';
  import { runStatus } from '../status/families.js';
  import StatusChip from '../status/StatusChip.svelte';
  import { isMirroredRun, mirroredDeviceLabel } from './control-room-client.js';
  import { runtimeText, usageText } from './labels.js';
  import { readRuns } from './run-api.js';
  import RunView from './RunView.svelte';
  import { listKeys } from '../shell/keys.js';

  type Row = ApiDto<'runs'>['items'][number];

  let { connectionId, lifetime, focusRunId, onAccessLost }: {
    connectionId: string; lifetime: AbortSignal; focusRunId: string | null; onAccessLost: (error: unknown) => boolean;
  } = $props();

  const uid = $props.id();
  const pane = new AbortController();
  let rows = $state<Row[]>([]);
  let loaded = $state(false);
  let nextCursor = $state<string | null>(null);
  let loading = $state(false);
  let failed = $state(false);
  let retryCursor = $state<string | null>(null);
  let expanded = $state<string | null>(null);

  onMount(() => {
    expanded = focusRunId;
    void load(null);
    return () => pane.abort();
  });

  async function load(cursor: string | null) {
    loading = true;
    failed = false;
    try {
      const page = await readRuns(connectionId, cursor, pane.signal);
      rows = cursor ? [...rows, ...page.items] : page.items;
      nextCursor = page.nextCursor;
      loaded = true;
      if (!cursor && focusRunId) {
        await tick();
        document.getElementById(`${uid}-${focusRunId}`)?.focus();
      }
    } catch (error) {
      if (pane.signal.aborted || onAccessLost(error)) return;
      failed = true;
      retryCursor = cursor;
    } finally {
      loading = false;
    }
  }
</script>

<div class="active-runs">
  {#if rows.length}
    <ul class="runs compact-list" aria-label="Active runs" use:listKeys>
      {#each rows as row (row.runId)}
        {@const open = expanded === row.runId}
        <li class:expanded={open}>
          <div class="row">
            <button class="title" data-row-primary id={`${uid}-${row.runId}`} type="button" aria-expanded={open}
              onclick={() => { expanded = open ? null : row.runId; }}>
              <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="m6 4 4 4-4 4"/></svg>
              <span>{`#${row.workItemKey} ${row.title}`}</span>
            </button>
            <!-- One cell holds the badges, so each badge keeps its own width instead of filling a grid column. -->
            <span class="meta">
              <span class="chip runtime-badge" class:unknown={runtimeText(row.runtime) === 'Unknown'}>{runtimeText(row.runtime)}</span>
              <StatusChip status={runStatus(row.state)} />
              {#if isMirroredRun(row.ownership, row.state)}
                <span class="chip mirrored-badge">{mirroredDeviceLabel(row.ownership)}</span>
              {/if}
            </span>
            <span class="meta" data-numeric>{usageText(row.usage)}</span>
          </div>
          {#if open}<RunView runId={row.runId} {lifetime} {onAccessLost} />{/if}
        </li>
      {/each}
    </ul>
  {/if}
  {#if failed}
    <div class="problem">
      <p role="alert">Runs couldn't be loaded.</p>
      <button type="button" onclick={() => void load(retryCursor)}>Retry</button>
    </div>
  {:else if nextCursor}
    {@const cursor = nextCursor}
    <button class="more" type="button" disabled={loading} onclick={() => void load(cursor)}>Load more</button>
  {:else if !loaded}
    <p class="muted loading" role="status">Loading runs...</p>
  {:else if !rows.length}
    <div class="state-panel"><p class="state-heading">No active runs.</p></div>
  {/if}
</div>

<style>
  .runs { margin: 0; padding: 0; list-style: none; }
  .runs li { border-top: 1px solid var(--line); }
  .runs li:first-child { border-top: 0; }
  .row { display: grid; grid-template-columns: minmax(0, 2.4fr) minmax(0, 1.4fr) minmax(0, 1fr); align-items: center; gap: .4rem .8rem; padding: 5px var(--space-4); overflow-wrap: anywhere; }
  .title { display: flex; gap: .35rem; align-items: center; min-width: 0; padding-inline: 0 .4rem; border-color: transparent; background: transparent; font-weight: 700; text-align: left; }
  .title span { min-width: 0; overflow-wrap: anywhere; }
  .title svg { width: 16px; height: 16px; flex: none; color: var(--action); transition: transform var(--motion); }
  .title[aria-expanded='true'] svg { transform: rotate(90deg); }
  .expanded { background: var(--selection); }
  .meta { color: var(--muted); font-size: var(--text-label); font-weight: 600; line-height: 1.4; }
  .runtime-badge { color: var(--ink); background: var(--quiet); border-color: var(--line); }
  .runtime-badge.unknown { color: var(--muted); }
  .problem { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem 1rem; padding: .65rem var(--space-4); color: var(--danger); }
  .problem p, .loading { margin: 0; }
  .loading { padding: .65rem var(--space-4); }
  .more { margin: .65rem var(--space-4); }
  @media (max-width: 955px) {
    .row { display: flex; flex-wrap: wrap; }
    .title { flex: 1 0 calc(100% - 5rem); }
  }
  @media (prefers-reduced-motion: reduce) { .title svg { transition: none; } }
</style>
