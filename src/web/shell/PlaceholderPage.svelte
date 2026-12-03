<script lang="ts">
  import PageHeader from './PageHeader.svelte';
  import { pageTitles, railEntries, type RailId } from './routes.js';

  type Placeholder = 'overview' | 'not-found';
  const { page, hrefs }: { page: Placeholder; hrefs: Record<RailId, string> } = $props();
  const copy: Record<Placeholder, { context: string; heading: string; text: string; links: readonly RailId[] }> = {
    overview: {
      context: "What needs you, what's moving and what it cost",
      heading: "The Overview isn't here yet",
      text: "It will show what needs you, what's moving and what it cost, once runs are tracked across repositories. Until then, Runs lists the sessions that need you, and Insights shows outcomes and credits.",
      links: ['runs', 'insights'],
    },
    'not-found': {
      context: 'This address has no page',
      heading: "There's no page at this address",
      text: 'Check the link, or choose a page from the rail.',
      links: ['issues'],
    },
  };
  const labels = Object.fromEntries(railEntries.map(({ id, label }) => [id, label])) as Record<RailId, string>;
  const shown = $derived(copy[page]);
</script>

<PageHeader title={pageTitles[page]} context={shown.context} />
<div class="sheet state-panel">
  <p class="state-heading">{shown.heading}</p>
  <p class="muted">{shown.text}</p>
  <p class="links">
    {#each shown.links as id (id)}<a href={hrefs[id]}>{labels[id]}</a>{/each}
  </p>
</div>

<style>
  .links { display: flex; flex-wrap: wrap; gap: var(--space-3) var(--space-5); }
</style>
