<script lang="ts">
  import type { Snippet } from 'svelte';
  import { icons } from '../ui/icons.js';

  let { railOpen, onMenu, start, end, menu = $bindable() }: {
    railOpen: boolean; onMenu: () => void; start?: Snippet; end?: Snippet; menu?: HTMLButtonElement | undefined;
  } = $props();
</script>

<header>
  <button class="menu" type="button" aria-label="Menu" aria-expanded={railOpen} aria-controls="rail" onclick={onMenu} bind:this={menu}>
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d={icons.menu} vector-effect="non-scaling-stroke" /></svg>
  </button>
  <div class="start">{@render start?.()}</div>
  <div class="end">{@render end?.()}</div>
</header>

<style>
  header { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-3) var(--space-4); min-block-size: 44px; padding: var(--space-1) var(--space-5); background: var(--chrome); border-block-end: 1px solid var(--line); }
  .start, .end { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-3) var(--space-4); min-inline-size: 0; }
  .end { margin-inline-start: auto; }
  .menu { display: none; place-items: center; inline-size: var(--control); padding: 0; }
  svg { inline-size: 16px; block-size: 16px; }
  @media (max-width: 1240px) {
    header, .start, .end { gap: var(--space-2); }
    header { padding-inline: var(--space-3); }
    .start { flex-wrap: nowrap; }
  }
  @media (max-width: 767.98px) {
    .menu { display: inline-grid; }
    .start { flex: 1; }
    .end { max-inline-size: 100%; }
  }
  @media (max-width: 640px) {
    .end { flex-basis: 100%; justify-content: space-between; gap: var(--space-1); }
  }
</style>
