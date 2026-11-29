<script lang="ts">
  import type { Snippet } from 'svelte';
  import When from './format/When.svelte';
  import type { readReport } from './report-read.svelte.js';
  import PageHeader from './shell/PageHeader.svelte';
  const { title, context, report, children }: {
    title: string; context: string; report: ReturnType<typeof readReport>; children: Snippet;
  } = $props();
</script>

<PageHeader {title} {context}>
  {#snippet actions()}
    {#if report.checkedAt}<span class="last-read muted">Last read: <When at={report.checkedAt} ago /></span>{/if}
    <button type="button" onclick={report.refresh} disabled={report.pending}>{report.notice && !report.data ? 'Retry' : 'Refresh'}</button>
  {/snippet}
</PageHeader>
<section class="sheet report">
  {#if report.notice}
    <div class="state-panel" role="status">
      <p class="state-heading">{report.notice}</p>
      {#if report.needsSync}<a href="/">Open Repositories</a>{/if}
    </div>
  {/if}
  {#if report.pending}<p class="notice" role="status">Reading from Factory...</p>{/if}
  {@render children()}
</section>

<style>
  .last-read { font-size: var(--text-label); font-weight: 600; line-height: 1.4; }
  .state-panel { border-bottom: 1px solid var(--line); }
</style>
