<script lang="ts">
  const { value, limit }: { value: string; limit: number } = $props();
</script>

{#if value.length >= .75 * limit}
  <span class="muted" class:full={value.length >= limit} data-numeric>{value.length} / {limit}</span>
{/if}

<style>
  span { font-size: var(--text-label); font-weight: 400; }
  .full { color: var(--danger); }
</style>
