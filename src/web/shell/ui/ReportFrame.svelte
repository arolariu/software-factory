<script module lang="ts">
  /** Structural read-state contract rendered by `ReportFrame` without coupling to a slice reader. */
  export interface ReportViewState {
    readonly checkedAt: string;
    readonly pending: boolean;
    readonly notice: string;
    readonly data?: unknown;
    refresh: () => unknown;
  }
</script>

<script lang="ts">
  import type { Snippet } from 'svelte';
  import PageHeader from '../layout/PageHeader.svelte';
  import When from './When.svelte';

  const { title, context, report, children }: {
    title: string;
    context: string;
    report: ReportViewState;
    children: Snippet;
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
    </div>
  {/if}
  {#if report.pending}<p class="notice" role="status">Reading from Factory...</p>{/if}
  {@render children()}
</section>

<style>
  .last-read { font-size: var(--text-label); font-weight: 600; line-height: 1.4; }
  .state-panel { border-bottom: 1px solid var(--line); }
</style>
