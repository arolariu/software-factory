<script lang="ts">
  import { useShell, type DraftArea } from '../context.js';
  import { railEntries, railHref, routeOf } from '../routing/routes.js';
  import DialogShell from './DialogShell.svelte';

  const { areas, reasons, onStay, onReload }: {
    areas: readonly DraftArea[]; reasons: readonly string[]; onStay(): void; onReload(): void;
  } = $props();
  const shell = useShell();
  const route = routeOf(new URL(location.href));
  const links = $derived(railEntries.filter(({ label }) => areas.some((area) => area === label)));

  function follow(event: MouseEvent, here: boolean, href: string) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    event.preventDefault();
    if (!here) shell.navigate(href);
    onStay();
  }
</script>

<DialogShell open title="Review drafts" closeLabel={null} onClose={onStay}>
  {#snippet headerActions()}
    <button type="button" onclick={onStay}>Stay</button>
  {/snippet}
  <div class="review">
    <p>Reloading will discard unsaved changes in this tab.</p>
    {#each reasons as reason (reason)}
      <p>{reason}</p>
    {/each}
    {#if links.length}
      <ul>
        {#each links as { id, label } (id)}
          {@const here = route.page === id || (id === 'runs' && route.page === 'run-detail')}
          {@const href = here ? '#workspace' : railHref(id, { scope: shell.scope, connections: [], lastConnectionId: null })}
          <li>
            {#if reasons.length && !here}
              <button type="button" disabled>{label}</button>
            {:else}
              <a {href} onclick={(event) => follow(event, here, href)}>{label}</a>
              {#if here}<span class="muted">Current page</span>{/if}
            {/if}
          </li>
        {/each}
      </ul>
      {#if reasons.length}
        <p class="muted">Finish editing this page before opening another area.</p>
      {/if}
    {/if}
  </div>
  {#snippet footer()}
    <button type="button" class="danger-solid" onclick={onReload}>Reload and lose drafts</button>
  {/snippet}
</DialogShell>

<style>
  .review { padding: var(--space-5); }
  p { margin: 0; }
  p + p, ul { margin-block-start: var(--space-3); }
  ul { padding: 0; margin-block-end: var(--space-3); }
  li { display: flex; align-items: center; gap: var(--space-3); padding-block: var(--space-1); border-top: 1px solid var(--line); }
  a { display: inline-flex; align-items: center; min-block-size: var(--control); }
</style>
