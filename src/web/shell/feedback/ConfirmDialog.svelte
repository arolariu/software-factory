<script lang="ts">
  import type { createConfirmController } from './confirm.svelte.js';
  import DialogShell from './DialogShell.svelte';

  const { controller }: { controller: ReturnType<typeof createConfirmController> } = $props();
  const request = $derived(controller.active);
  const consequence = $props.id();
</script>

{#if request}
  <DialogShell open title={request.title} describedBy={consequence} closeLabel={null} onClose={() => controller.resolve(false)}>
    <div class="copy">
      <p id={consequence}>{request.message}</p>
      {#if request.detail}<p class="muted">{request.detail}</p>{/if}
    </div>
    {#snippet footer()}
      <button type="button" onclick={() => controller.resolve(false)}>{request?.cancelLabel ?? 'Cancel'}</button>
      <button type="button" class={request?.tone === 'danger' ? 'danger-solid' : 'primary'}
        onclick={() => controller.resolve(true)}>{request?.confirmLabel ?? 'Confirm'}</button>
    {/snippet}
  </DialogShell>
{/if}

<style>
  .copy { padding: var(--space-5); }
  p { margin: 0; white-space: pre-line; }
  p + p { margin-top: var(--space-3); }
</style>
