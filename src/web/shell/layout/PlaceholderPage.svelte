<script lang="ts">
  import { pageTitles, railEntries, type RailId } from '../routing/routes.js';
  import PageHeader from './PageHeader.svelte';

  const { hrefs }: { hrefs: Record<'overview' | 'runs' | 'issues', string> } = $props();
  const labels = Object.fromEntries(railEntries.map(({ id, label }) => [id, label])) as Record<RailId, string>;
</script>

<PageHeader title={pageTitles['not-found']} context="This address has no page" />
<div class="sheet state-panel">
  <p class="state-heading">There's no page at this address</p>
  <p class="muted">Check the link, or choose a page from the rail.</p>
  <p class="links">
    <a href={hrefs.overview}>{labels.overview}</a>
    <a href={hrefs.runs}>{labels.runs}</a>
    <a href={hrefs.issues}>{labels.issues}</a>
  </p>
</div>

<style>
  .links { display: flex; flex-wrap: wrap; gap: var(--space-3) var(--space-5); }
</style>
