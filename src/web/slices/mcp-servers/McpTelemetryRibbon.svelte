<script lang="ts">
  import { plural } from '../../shell/queue/scope-sync.js';
  import type { McpFleetSummary } from './infographic.js';

  const { summary, archived }: { summary: McpFleetSummary; archived: boolean } = $props();
</script>

<section class="sheet telemetry-ribbon" aria-label="Server summary" data-numeric>
  <span>
    <strong>{plural(summary.totalServers, 'server', 'servers')}</strong>
    {archived ? 'archived' : `${summary.readyCount} ready`}
  </span>
  <span>
    <strong>{plural(summary.totalTools, 'tool', 'tools')}</strong>
    {summary.listedTools} listed, {summary.declaredTools} declared
  </span>
  <span>
    <strong>{summary.readySecrets} / {summary.totalSecrets}</strong>
    secrets set
  </span>
  {#if summary.reviewCount}
    <span class="status" data-family="action">{summary.reviewCount} review</span>
  {/if}
  {#if summary.incompleteCount}
    <span class="status" data-family="failed">{summary.incompleteCount} incomplete</span>
  {/if}
</section>

<style>
  .telemetry-ribbon {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2) var(--space-4);
    padding: 10px 14px;
    color: var(--muted);
    font-size: var(--text-label);
  }
  strong { color: var(--ink); margin-inline-end: var(--space-1); }
</style>
