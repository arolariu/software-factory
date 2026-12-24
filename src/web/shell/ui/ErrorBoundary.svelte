<script lang="ts">
  import type { Snippet } from 'svelte';
  import { logUiEvent } from '../telemetry/logger.js';

  const { label = 'This view', children }: { label?: string; children: Snippet } = $props();
</script>

<svelte:boundary onerror={() => logUiEvent('error', 'UI_RENDER_BOUNDARY', { 'ui.component': 'ErrorBoundary' })}>
  {@render children()}
  {#snippet failed(_error, reset)}
    <div class="sheet state-panel" role="alert">
      <p class="state-heading">{label} could not be displayed.</p>
      <button type="button" onclick={reset}>Reload view</button>
    </div>
  {/snippet}
</svelte:boundary>
