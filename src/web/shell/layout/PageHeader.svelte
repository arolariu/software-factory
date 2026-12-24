<script lang="ts">
  import type { Snippet } from 'svelte';

  const { title, context, controls, actions, breadcrumbs, stepper }: {
    title?: string; context?: string; controls?: Snippet; actions?: Snippet;
    breadcrumbs?: readonly { label: string; href?: string }[]; stepper?: Snippet;
  } = $props();
</script>

<div class="page-header">
  {#if breadcrumbs}
    <nav aria-label="Breadcrumb">
      {#each breadcrumbs as item, i}
        {#if i}<span aria-hidden="true">›</span>{/if}
        {#if item.href}<a href={item.href}>{item.label}</a>{:else}<span>{item.label}</span>{/if}
      {/each}
    </nav>
  {/if}
  {#if title}<h1>{title}</h1>{/if}
  {#if stepper}<div class="actions">{@render stepper()}</div>{/if}
  {#if controls}<div class="controls">{@render controls()}</div>{/if}
  {#if context}<p class="context">{context}</p>{/if}
  {#if actions}<div class="actions">{@render actions()}</div>{/if}
</div>

<style>
  .page-header { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2) var(--space-4); margin-block-end: var(--space-3); overflow-wrap: anywhere; }
  h1 { margin: 0; font-size: var(--text-title); font-weight: 680; line-height: 1.25; letter-spacing: -.02em; }
  nav, .controls, .actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); min-inline-size: 0; }
  .context { margin: 0; color: var(--muted); overflow-wrap: anywhere; }
  .actions { margin-inline-start: auto; }
</style>
