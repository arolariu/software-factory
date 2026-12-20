<script lang="ts">
  import CopyButton from '../../../shell/ui/CopyButton.svelte';
  import HighlightText from '../../../shell/ui/HighlightText.svelte';
  import {
    extractActivityDetail,
    isLargeActivityDetail,
    previewActivityDetail,
  } from '../activity-model.js';

  let {
    payload,
    title,
    detailKey,
    query,
    rawMode = false,
    expandedDetails = $bindable<Record<string, boolean>>({}),
  }: {
    payload: Record<string, unknown>;
    title: string;
    detailKey: string;
    query: string;
    rawMode?: boolean;
    expandedDetails?: Record<string, boolean>;
  } = $props();

  const detail = $derived(extractActivityDetail(payload, title));
  const large = $derived(detail !== null && isLargeActivityDetail(detail));
  const detailExpanded = $derived(Boolean(expandedDetails[detailKey]));

  function toggleExpandDetail(): void {
    expandedDetails = { ...expandedDetails, [detailKey]: !expandedDetails[detailKey] };
  }
</script>

{#if query}
  {#each Object.keys(payload).filter((key) => key.toLowerCase().includes(query)) as key}
    <span>Payload key: <HighlightText text={key} {query} /></span>
  {/each}
{/if}
{#if detail !== null}
  <pre class="row-detail" class:raw-mode={rawMode}><HighlightText text={large && !detailExpanded ? previewActivityDetail(detail) : detail} {query} /></pre>
  {#if large}
    <button
      type="button"
      class="detail-toggle"
      class:raw-mode={rawMode}
      aria-expanded={detailExpanded}
      onclick={toggleExpandDetail}
    >
      {detailExpanded ? 'Collapse details' : 'Show full details'}
    </button>
  {/if}
  {#if Object.keys(payload).length}
    <div class="compact-list"><CopyButton text={() => JSON.stringify(payload, null, 2)} label="Copy payload" /></div>
  {/if}
{/if}

<style>
  .row-detail {
    margin: 2px 0 0;
    padding: 6px 8px;
    border-radius: var(--radius);
    background: var(--surface);
    border: 1px solid var(--line);
    white-space: pre-wrap;
    word-break: break-word;
    font-family: var(--mono);
    font-size: var(--text-label);
    color: var(--ink);
  }
  .row-detail.raw-mode {
    background: rgba(255, 255, 255, 0.05);
    border-color: #30363d;
    color: #c9d1d9;
  }
  .detail-toggle {
    justify-self: start;
    min-height: var(--target);
    padding: 2px 8px;
    font-size: var(--text-label);
    border: 1px solid var(--stroke);
    border-radius: var(--radius);
    background: var(--surface);
    color: var(--link);
  }
  .detail-toggle.raw-mode {
    background: #21262d;
    color: #79c0ff;
  }
  .detail-toggle.raw-mode:hover { border-color: currentColor; }
</style>
