<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import type { BrainstormLibraryDto, BrainstormSummaryDto } from '../../../shared/slices/issues/brainstorm.js';
  import { BRAINSTORM_PAGE_SIZE } from '../../../shared/slices/issues/constants.js';
  import { useShell } from '../../shell/context.js';
  import { problemCode } from '../../shell/http/client.js';
  import PageHeader from '../../shell/layout/PageHeader.svelte';
  import { brainstormingPath, narrowed } from '../../shell/routing/routes.js';
  import { sameConnectionBinding } from '../../shell/routing/scope.js';
  import StatusChip from '../../shell/ui/StatusChip.svelte';
  import {
    boardProblem, boardStatuses, brainstormRepositoryHint, sendBrainstormCommand, supportsBrainstorm, type readLibrary,
  } from './brainstorm-api.js';
  import { BrainstormOrigin } from './composer-drafts.svelte.js';
  import BrainstormSetup from './components/BrainstormSetup.svelte';

  type State = BrainstormSummaryDto['state'];
  const { read }: { read: typeof readLibrary } = $props();
  const shell = useShell();
  const uid = $props.id();
  const filters: [State, string][] = [
    ['discussing', 'Discussing'], ['paused', 'Paused'], ['ready', 'Ready'], ['archived', 'Archived'],
    ['publishing', 'Creating'], ['uncertain', 'Check creation'], ['published', 'Published'],
  ];
  const fromDraft = untrack(() => shell.url.searchParams.get('new') === '1');
  const queues = untrack(() => shell.drafts.queues);
  const origin = fromDraft ? queues.read('brainstorm-origin', (value): value is BrainstormOrigin =>
    value instanceof BrainstormOrigin) : undefined;
  queues.drop('brainstorm-origin');
  let setup = $state(fromDraft);
  let filter = $state(queues.read('brainstorm-status', (v): v is State => filters.some(([key]) => key === v)) ?? null);
  let selected = $state(queues.read('brainstorm-repository', (v): v is string => typeof v === 'string') ?? '');
  queues.drop('brainstorm-status');
  queues.drop('brainstorm-repository');
  const targets = $derived((shell.connections ?? []).filter(c => c.state === 'connected' && c.access === 'checked' &&
    supportsBrainstorm(c) && (!shell.scope || c.repoId === shell.scope)));
  const repo = $derived(shell.scope ?? (selected || null));
  const target = $derived(origin ? targets.find(c => sameConnectionBinding(c, origin.connection)) :
    targets.find(c => c.repoId === repo) ?? targets[0]);
  let library = $state.raw<BrainstormLibraryDto>();
  let busy = $state(false);
  let error = $state('');
  let pending: AbortController | undefined;
  const lifetime = new AbortController();
  let updating = $state<string>();
  const total = $derived(library ? Object.values(library.counts).reduce((sum, count) => sum + count, 0) : '?');
  let sessions = $state<HTMLElement>();
  let pinned = $state.raw<Map<string, number>>();
  const orderedItems = $derived.by(() => {
    const rows = library?.items ?? [];
    const order = pinned;
    if (!order) return rows;
    return rows.toSorted((a, b) => (order.get(a.id) ?? order.size) - (order.get(b.id) ?? order.size));
  });
  function releaseOrder(event: FocusEvent | PointerEvent) {
    if (event.relatedTarget instanceof Node && sessions?.contains(event.relatedTarget)) return;
    if (!sessions?.matches(':hover, :focus-within')) pinned = undefined;
  }

  async function load(more = false, live = false) {
    pending?.abort();
    pending = new AbortController();
    const { signal } = pending;
    busy = !live;
    error = '';
    const pages = more ? 1 : Math.max(1, Math.ceil((library?.items.length ?? 0) / BRAINSTORM_PAGE_SIZE));
    let result = more ? library : undefined;
    const seen = new Set(result?.items.map(item => item.id));
    try {
      // Refresh all loaded pages together: a live session can move across a page boundary.
      for (let i = 0; i < pages; i++) {
        const page = await read(repo, filter, result?.nextCursor ?? null, signal);
        if (signal.aborted) return;
        const items = page.items.filter(item => !seen.has(item.id));
        for (const item of items) seen.add(item.id);
        result = { ...page, items: [...(result?.items ?? []), ...items] };
        if (!page.nextCursor) break;
      }
      // Refresh progress and remove inaccessible rows without moving actions under the pointer or focus.
      if (live && result?.items.length && sessions?.matches(':hover, :focus-within')) {
        pinned = new Map(orderedItems.map(({ id }, index) => [id, index]));
      } else if (!more) pinned = undefined;
      library = result;
    } catch (problem) {
      if (signal.aborted) return;
      const code = problemCode(problem);
      library = undefined;
      if (result?.nextCursor && (code === 'SNAPSHOT_CHANGED' || code === 'NOT_FOUND')) {
        // Retry just the first page, never the rejected cursor or a failed initial read.
        await load();
        return;
      }
      error = boardProblem(code, 'repository');
    } finally {
      if (!signal.aborted) { busy = false; pending = undefined; }
    }
  }
  $effect(() => {
    void shell.accessVersion;
    void repo;
    void filter;
    void read;
    updating = undefined;
    pinned = undefined;
    if (setup) return;
    library = undefined;
    untrack(() => void load());
    const refresh = () => {
      if (!document.hidden && !pending && !updating) void load(false, true);
    };
    const timer = setInterval(() => {
      if (library?.counts.discussing || library?.counts.publishing) refresh();
    }, 10_000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
      pending?.abort();
    };
  });
  onDestroy(() => { pending?.abort(); lifetime.abort(); });

  async function archive(item: BrainstormLibraryDto['items'][number]) {
    if (busy || updating) return;
    pending?.abort();
    const requestId = crypto.randomUUID();
    updating = requestId;
    const { signal } = lifetime;
    try {
      await sendBrainstormCommand(item.connectionId, item.id, {
        action: item.state === 'archived' ? 'resume' : 'archive',
        expectedSequence: item.sequence, requestId,
      }, signal);
      if (!signal.aborted && updating === requestId) await load();
    } catch (problem) {
      if (!signal.aborted && updating === requestId) {
        library = undefined;
        error = boardProblem(problemCode(problem));
      }
    } finally { if (updating === requestId) updating = undefined; }
  }

  function openWorkspace(id: string) {
    if (!fromDraft) {
      queues.put('brainstorm-status', filter);
      queues.put('brainstorm-repository', selected);
    }
    shell.navigate(`${brainstormingPath}/${encodeURIComponent(id)}`, { replace: fromDraft });
  }
  const back = () => shell.navigate(narrowed('/issues', shell.scope), { replace: fromDraft });
</script>

<PageHeader title="Brainstorming" context={setup ? 'New discussion' : 'Private sessions'}>
  {#snippet actions()}
    <button type="button" onclick={back}>Back to issues</button>
    {#if !setup}
      <button type="button" class="primary" disabled={!target} onclick={() => setup = true}>New brainstorm</button>
    {/if}
  {/snippet}
</PageHeader>
{#if setup}
  <section class="sheet setup" aria-label="Brainstorm with AI">
    <h2>Brainstorm with AI</h2>
    {#if fromDraft && !origin}
      <p role="alert">The draft is no longer available. Return to Issues and open it again.</p>
    {:else if target}
      {#if !origin && targets.length > 1}
        <label>Repository
          <select value={target.repoId} onchange={event => selected = event.currentTarget.value}>
            {#each targets as c (c.id)}<option value={c.repoId}>{c.name}</option>{/each}
          </select>
        </label>
      {:else}
        <p class="muted">{`${target.name} · ${target.provider === 'local_git' ? 'Classic Git' : 'GitHub'}`}</p>
      {/if}
      {#key target.id}
          <BrainstormSetup connection={target} {origin}
            onClose={() => fromDraft ? back() : setup = false} onStarted={openWorkspace} />
      {/key}
    {:else}
      <p role="alert">{brainstormRepositoryHint}</p>
    {/if}
  </section>
{:else}
  <div class="tools">
    <div class="filters" role="group" aria-label="Session status">
      <button type="button" aria-pressed={!filter} onclick={() => filter = null}>All <span>{total}</span></button>
      {#each filters as [key, label]}
        {#if (library?.counts[key] ?? 0) > 0 || filter === key || !['publishing','uncertain'].includes(key)}
          <button type="button" aria-pressed={filter === key} onclick={() => filter = key}>{label} <span>{library ? library.counts[key] ?? 0 : '?'}</span></button>
        {/if}
      {/each}
    </div>
    {#if !shell.scope && targets.length > 1}
      <div class="repository">
        <label for={`${uid}-filter`}>Repository</label>
        <select id={`${uid}-filter`} bind:value={selected}>
          <option value="">All repositories</option>
          {#each targets as c (c.id)}<option value={c.repoId}>{c.name}</option>{/each}
        </select>
      </div>
    {/if}
  </div>
  {#if error}
    <p role="alert" class="notice">{error}</p>
    <button type="button" onclick={() => void load()}>Retry</button>
  {:else if busy && !library}
    <p role="status">Loading brainstorms…</p>
  {:else if !library?.items.length}
    <div class="sheet empty">
      <h2>{filter ? 'No sessions with this status' : 'No brainstorms yet'}</h2>
      <p>{!target ? brainstormRepositoryHint : filter ? 'Choose another status or show all sessions.' :
        'Start with a rough idea. Your agents will propose changes, review the idea and draft a work item.'}</p>
    </div>
  {:else}
    <section class="sheet sessions" aria-label="Brainstorming sessions" bind:this={sessions}
      onpointerleave={releaseOrder} onfocusout={releaseOrder}>
      <div class="line headings" aria-hidden="true">
        <span>Discussion</span><span>Repository</span><span>Progress</span><span>Status</span><span>Updated</span><span></span>
      </div>
      {#each orderedItems as item (item.id)}
        <div class="line">
          <button type="button" id={`${uid}-${item.id}`} class="topic" onclick={() => openWorkspace(item.id)}>
            {item.displayName ?? item.title}
          </button>
          <span>{targets.find(c => c.id === item.connectionId)?.name ?? 'Repository unavailable'}</span>
          <span data-numeric>
            {`${item.round ? `Round ${item.round}` : item.state === 'discussing' ? 'Preparing' : 'No rounds yet'} · ${item.agents} agents`}
            {#if item.stage && item.stage !== 'complete' && (item.state === 'paused' || item.state === 'discussing')}
              <span class="stage">{item.stage === 'propose' ? 'Proposals' : item.stage === 'verdict' ? 'Idea verdicts' : 'Drafting'}</span>
            {/if}
          </span>
          <StatusChip status={boardStatuses[item.state]} />
          <time datetime={item.updatedAt}>{new Date(item.updatedAt).toLocaleString()}</time>
          {#if ['discussing', 'ready', 'paused', 'archived'].includes(item.state)}
            <button type="button" class="quiet-action" aria-describedby={`${uid}-${item.id}`}
              disabled={busy || !!updating} onclick={() => void archive(item)}>{item.state === 'archived' ? 'Resume' : 'Archive'}</button>
          {/if}
        </div>
      {/each}
    </section>
    {#if library.nextCursor}
      <button type="button" disabled={busy || !!updating} onclick={() => void load(true)}>Load more</button>
    {/if}
  {/if}
{/if}

<style>
  .tools, .filters, .repository, label { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-2); }
  .tools { justify-content: space-between; margin-block-end: var(--space-4); }
  .filters { gap: var(--space-1); }
  .filters button { background: transparent; border-color: transparent; gap: var(--space-2); }
  .filters [aria-pressed='true'], .filters button:hover { background: var(--surface); border-color: var(--line); color: var(--action); }
  .filters span, time { font-variant-numeric: tabular-nums; color: var(--muted); font-size: var(--text-label); }
  .setup { max-inline-size: 780px; margin-inline: auto; padding-block-start: var(--space-5); }
  .setup > :is(h2, p, label) { margin: 0 var(--space-5) var(--space-2); }
  h2 { font-size: var(--text-section); }
  .empty { padding: var(--space-6); }
  select { max-inline-size: min(100%, 34ch); }
  .sessions { margin-block-end: var(--space-3); overflow: hidden; }
  .line { display: grid; grid-template-columns: minmax(0, 2.6fr) minmax(0, 1.4fr) minmax(0, 1.2fr) 9rem minmax(0, 1fr) 5rem;
    align-items: center; gap: var(--space-3); padding: var(--space-4); overflow-wrap: anywhere; }
  .headings { color: var(--muted); font-weight: 600; background: var(--quiet); padding-block: var(--space-2); }
  .line + .line { border-block-start: 1px solid var(--line); }
  .stage { display: block; color: var(--muted); }
  .line > :global(.status) { justify-self: start; }
  .line:hover, .line:focus-within { background: var(--quiet); }
  .topic { background: none; border: none; padding: 0; color: var(--action); font-weight: 650; text-align: start; justify-content: start; }
  .topic:hover { text-decoration: underline; }
  .line > :not(.topic), label { font-size: var(--text-label); }
  @media (max-width: 960px) {
    .line { grid-template-columns: minmax(0, 1fr) auto; gap: var(--space-2); }
    .topic { grid-column: 1 / -1; }
    .headings { display: none; }
  }
</style>
