<script lang="ts">
  import { onDestroy } from 'svelte';
  import { help, pinPanel } from './tooltip.svelte.js';

  const id = $props.id();
  function connect(node: HTMLElement) {
    const current = help.active;
    if (!current) return;
    const { anchor, content } = current;
    const previous = anchor.getAttribute('aria-describedby');
    anchor.setAttribute('aria-describedby', previous ? `${previous} ${id}` : id);
    const release = pinPanel(node, anchor, content.placement ?? 'top');
    window.addEventListener('keydown', help.escape, true);
    return () => {
      window.removeEventListener('keydown', help.escape, true);
      if (previous) anchor.setAttribute('aria-describedby', previous);
      else anchor.removeAttribute('aria-describedby');
      release();
    };
  }
  onDestroy(help.hide);
</script>

{#if help.active}
  <div {id} role="tooltip" {@attach connect} onpointerenter={help.hold} onpointerleave={help.leave}>
    {help.active.content.text}
    {#if help.active.content.detail}<span>{help.active.content.detail}</span>{/if}
  </div>
{/if}

<style>
  div { z-index: 10; inline-size: max-content; max-block-size: calc(100dvh - 16px); overflow: auto;
    padding: var(--space-2) var(--space-3); border: 1px solid var(--stroke); border-radius: var(--radius);
    background: var(--ink); color: var(--surface); font-size: var(--text-label); overflow-wrap: anywhere; white-space: pre-line; }
  span { display: block; margin-top: var(--space-1); }
</style>
