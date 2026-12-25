<script lang="ts">
  import { onMount } from 'svelte';
  import { findMatches, MAX_MATCHES, revealRange } from '../ui/find.js';
  import { icons } from '../ui/icons.js';

  const { root, onClose }: { root: () => Element; onClose: () => void } = $props();

  let query = $state('');
  let matches = $state.raw<readonly Range[]>([]);
  let current = $state(0);
  let bar: HTMLElement;
  let field: HTMLInputElement;
  const count = $derived(matches.length === MAX_MATCHES ? `over ${MAX_MATCHES}` : matches.length);
  // Older versions of WebKit can only select a match.
  const canMark = 'highlights' in CSS;

  export function focus() {
    field.focus();
    field.select();
  }

  function mark() {
    const match = matches[current];
    if (!canMark) {
      if (match) getSelection()?.setBaseAndExtent(match.startContainer, match.startOffset, match.endContainer, match.endOffset);
      return;
    }
    CSS.highlights.delete('find');
    CSS.highlights.delete('find-current');
    if (!match) return;
    CSS.highlights.set('find', new Highlight(...matches));
    const now = new Highlight(match);
    now.priority = 1;
    CSS.highlights.set('find-current', now);
  }

  function search(first: number) {
    matches = findMatches(root(), query);
    current = Math.min(first, Math.max(matches.length - 1, 0));
    mark();
  }

  function go(step: 1 | -1) {
    if (!matches.length) return;
    current = (current + step + matches.length) % matches.length;
    mark();
    revealRange(matches[current]!);
  }

  function handleKey(event: KeyboardEvent) {
    if (event.isComposing) return;
    if (event.key === 'Enter' && event.target === field) go(event.shiftKey ? -1 : 1);
    else if (event.key === 'Escape') onClose();
    else return;
    event.preventDefault();
    event.stopPropagation();
  }

  onMount(() => {
    bar.addEventListener('keydown', handleKey);
    const before = document.activeElement;
    focus();
    let waiting = 0;
    // The page changes while runs go on. Look again, but stay where the owner is.
    const watcher = new MutationObserver(() => {
      clearTimeout(waiting);
      waiting = window.setTimeout(() => { if (query) search(current); }, 200);
    });
    watcher.observe(root(), { childList: true, characterData: true, subtree: true, attributeFilter: ['hidden', 'open'] });
    return () => {
      watcher.disconnect();
      clearTimeout(waiting);
      matches = [];
      mark();
      if (before instanceof HTMLElement && before.isConnected) before.focus();
    };
  });
</script>

<div class="find sheet" role="search" aria-label="Find on this page" bind:this={bar}>
  <input type="search" aria-label="Find on this page" autocomplete="off" spellcheck="false" bind:this={field} bind:value={query}
    oninput={() => { search(0); if (matches[0]) revealRange(matches[0]); }} />
  <span class="count" role="status" data-numeric>{#if query}{matches.length ? `${current + 1} of ${count}` : 'No matches'}{/if}</span>
  <button type="button" aria-label="Previous match" disabled={!matches.length} onclick={() => go(-1)}>{@render icon('M6 15l6-6 6 6')}</button>
  <button type="button" aria-label="Next match" disabled={!matches.length} onclick={() => go(1)}>{@render icon('M6 9l6 6 6-6')}</button>
  <button type="button" aria-label="Close" onclick={onClose}>{@render icon(icons.close)}</button>
</div>

{#snippet icon(path: string)}
  <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d={path} /></svg>
{/snippet}

<style>
  .find {
    position: fixed; z-index: 5; inset-block-start: 52px; inset-inline-end: var(--space-5);
    display: flex; align-items: center; gap: var(--space-1); max-inline-size: calc(100vw - 2 * var(--space-5)); padding: var(--space-2);
    box-shadow: 0 5px 18px color-mix(in srgb, var(--ink) 20%, transparent);
  }
  input { flex: 1 1 14rem; min-inline-size: 6rem; }
  .count { min-inline-size: 5.5rem; padding-inline: var(--space-2); color: var(--muted); font-size: var(--text-label); white-space: nowrap; }
  button { display: inline-grid; place-items: center; inline-size: var(--control); padding: 0; }
  svg { inline-size: 16px; block-size: 16px; }
</style>