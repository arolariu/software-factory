<script lang="ts">
  import LineChanges from '../../../shell/ui/LineChanges.svelte';
  type Snapshot = { title: string; body: string; labels: readonly string[] };
  const { before, applied, restored, onRevertField, onRevertAll, disabled }: {
    before: Snapshot; applied: Snapshot; restored: (field: keyof Snapshot) => boolean;
    onRevertField: (field: keyof Snapshot) => void;
    onRevertAll: () => void; disabled: boolean;
  } = $props();
  let open = $state(false);
  const fields = [['title', 'title'], ['body', 'description'], ['labels', 'labels']] as const;
  const text = (draft: Snapshot, key: keyof Snapshot) => key === 'labels' ? draft.labels.join('\n') : draft[key];
</script>

<div class="comparison">
  <button type="button" class="quiet-action" aria-expanded={open} onclick={() => { open = !open; }}>
    {open ? 'Hide AI changes' : 'Show what AI changed'}
  </button>
  {#if open}
    {#each fields as [field, label]}
      {#if text(before, field) !== text(applied, field)}
        <LineChanges before={text(before, field)} after={text(applied, field)} label={`Changes to ${label}`} />
        {#if restored(field)}
          <span class="muted">Restored {label}.</span>
        {:else}
          <button type="button" {disabled} onclick={() => onRevertField(field)}>Revert {label}</button>
        {/if}
      {/if}
    {/each}
    <button type="button" {disabled} onclick={onRevertAll}>Undo all AI changes</button>
  {/if}
</div>

<style>
  .comparison { display: grid; justify-items: start; grid-template-columns: minmax(0, 1fr); gap: var(--space-2); }
  .comparison :global(pre) { justify-self: stretch; }
</style>
