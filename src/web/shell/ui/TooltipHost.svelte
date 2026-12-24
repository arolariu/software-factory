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
    // Top-layer popovers outside a modal's subtree are still inert.
    const dialog = anchor.closest<HTMLDialogElement>('dialog[open]');
    const onClose = () => { if (!dialog?.open) help.hide(); };
    dialog?.append(node);
    dialog?.addEventListener('close', onClose);
    const release = pinPanel(node, anchor, content.placement ?? 'top');
    const visibility = new IntersectionObserver((entries) => {
      const last = entries.at(-1);
      if (help.active?.anchor === anchor && last && last.intersectionRatio === 0) help.hide();
    }, { threshold: Number.EPSILON });
    visibility.observe(anchor);
    window.addEventListener('keydown', help.escape, true);
    return () => {
      visibility.disconnect();
      window.removeEventListener('keydown', help.escape, true);
      if (previous) anchor.setAttribute('aria-describedby', previous);
      else anchor.removeAttribute('aria-describedby');
      release();
      dialog?.removeEventListener('close', onClose);
      if (dialog) node.remove();
    };
  }
  onDestroy(help.hide);
</script>

{#if help.active}
  {#key help.active.anchor}
    <div {id} role="tooltip" {@attach connect} onpointerenter={help.hold} onpointerleave={help.leave}>
      {help.active.content.text}
      {#if help.active.content.detail}<span>{help.active.content.detail}</span>{/if}
    </div>
  {/key}
{/if}

<style>
  div { z-index: 10; inline-size: max-content; max-block-size: calc(100dvh - 16px); overflow: auto;
    padding: var(--space-2) var(--space-3); border: 1px solid var(--stroke); border-radius: var(--radius);
    background: var(--ink); color: var(--surface); font-size: var(--text-label); overflow-wrap: anywhere; white-space: pre-line; }
  span { display: block; margin-top: var(--space-1); }
</style>
