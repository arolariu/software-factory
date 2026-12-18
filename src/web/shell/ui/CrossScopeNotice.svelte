<script module lang="ts">
  export type ElsewhereBookmark = { scope: string; scrollTop: number } | null;
</script>

<script lang="ts">
  import { untrack } from 'svelte';
  import { useShell } from '../context.js';
  import type { PulseRunItem } from '../shell-pulse.svelte.js';
  import { icons } from './icons.js';
  import NoticeBanner from './NoticeBanner.svelte';

  let { count, hasDecision, onShowAll, items = [], remember, more = false, partial = false,
    incomplete = false, stale = false, bookmark = $bindable(null) }: {
    count: number; hasDecision: boolean; onShowAll: () => void;
    items?: readonly PulseRunItem[];
    remember?: (link: HTMLAnchorElement, control?: string) => { destroy(): void };
    more?: boolean; partial?: boolean; incomplete?: boolean; stale?: boolean; bookmark?: ElsewhereBookmark;
  } = $props();
  const shell = useShell();
  const uid = $props.id();
  const scope = $derived(`${shell.accessVersion}:${shell.scope ?? ''}`);
  const expanded = $derived(bookmark?.scope === scope);
  const visible = $derived(expanded && items.length > 0);
  const message = $derived(more
    ? `${count} more ${count === 1 ? 'run needs' : 'runs need'} you in other repositories.`
    : count === 1
      ? `1 run needs ${hasDecision ? 'your decision' : 'your action'} in another repository.`
      : `${count} runs need you in other repositories.`);

  function rememberRun(link: HTMLAnchorElement) {
    return remember?.(link, 'elsewhere');
  }

  function restoreList(list: HTMLUListElement) {
    // Restore on reveal, not on every subsequent change to the bookmark.
    if (visible) list.scrollTop = untrack(() => bookmark!.scrollTop);
  }

  // Click capture precedes the anchor's queue snapshot even when a scroll event is still pending.
  function rememberList(event: Event & { currentTarget: HTMLUListElement }) {
    if (visible) bookmark = { scope, scrollTop: event.currentTarget.scrollTop };
  }
</script>

{#if count > 0}
  <NoticeBanner variant={hasDecision ? 'decision' : 'neutral'} actionLabel="Show all repositories" onAction={onShowAll}>
    <div class="summary" data-numeric>
      <span>{message}</span>
      {#if partial}<span>Only checked repositories are included.</span>{/if}
      {#if stale}
        <span>Waiting runs could not be refreshed.</span>
      {:else if items.length < count}
        <span>{items.length ? `Showing ${items.length} of ${count} runs.` : 'Run links unavailable.'}</span>
      {:else if incomplete}
        <span>Some runs may be missing.</span>
      {/if}
      {#if items.length}
        <button type="button" class="quiet-action row-toggle" aria-expanded={expanded} aria-controls={uid}
          onclick={() => { bookmark = expanded ? null : { scope, scrollTop: 0 }; }}>
          <svg class="disclosure" aria-hidden="true" viewBox="0 0 24 24"><path d={icons.chevron} /></svg>
          Elsewhere
        </button>
      {/if}
    </div>
    <ul id={uid} aria-label="Waiting runs in other repositories" hidden={!visible}
      {@attach restoreList} onscroll={rememberList} onclickcapture={rememberList}>
      {#if expanded}
        {#each items as item (item.runId)}
          <li>
            <a href={item.href} use:rememberRun>
              <strong data-numeric>{item.repoName} #{item.workItemKey}</strong>
              {item.title} · {item.pendingLabel ?? item.decisionLabel ?? 'Action needed'}
            </a>
          </li>
        {/each}
      {/if}
    </ul>
  </NoticeBanner>
{/if}

<style>
  .summary { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-1) var(--space-3); }
  ul { margin: var(--space-1) 0 0; padding: 0; list-style: none; max-block-size: 30vh; overflow: auto; }
  li { border-block-start: 1px solid var(--line); }
  a { display: block; min-block-size: var(--target); padding: var(--space-2); outline-offset: -2px; }
  strong { margin-inline-end: var(--space-2); }
</style>
