<script lang="ts">
  import PageHeader from './PageHeader.svelte';
  import { pageTitles, railEntries, type RailId } from './routes.js';

  type Placeholder = 'overview' | 'skills' | 'mcp-servers' | 'not-found';
  const { page, hrefs }: { page: Placeholder; hrefs: Record<RailId, string> } = $props();
  const copy: Record<Placeholder, { context: string; heading: string; text: string; links: readonly RailId[] }> = {
    overview: {
      context: "What needs you, what's moving and what it cost",
      heading: "The Overview isn't here yet",
      text: "It will show what needs you, what's moving and what it cost, once runs are tracked across repositories. Until then, Runs lists the sessions that need you, and Insights shows outcomes and credits.",
      links: ['runs', 'insights'],
    },
    skills: {
      context: 'Instance skills for runs on your own compute',
      heading: "Skills aren't available yet",
      text: "The skill store, where you'll keep the skills that runs on your own compute receive, isn't on this instance yet.",
      links: ['settings'],
    },
    'mcp-servers': {
      context: 'Instance tool servers for runs on your own compute',
      heading: "MCP servers aren't available yet",
      text: "The MCP server store, where you'll keep the tool servers that runs on your own compute receive, isn't on this instance yet.",
      links: ['settings'],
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
