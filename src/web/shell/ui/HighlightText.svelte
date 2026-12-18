<script lang="ts">
  const { text, query }: { text: string; query: string } = $props();
  const term = $derived(query.trim());
  const parts = $derived(term ? text.split(new RegExp(`(${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi')) : [text]);
</script>

{#each parts as part, i}{#if i % 2}<mark class="match-highlight">{part}</mark>{:else}{part}{/if}{/each}

<style>
  mark { background: var(--selection); color: var(--action-hover); text-decoration: underline; text-underline-offset: .15em; }
</style>
