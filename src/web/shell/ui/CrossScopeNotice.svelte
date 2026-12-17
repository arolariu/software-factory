<script lang="ts">
  import NoticeBanner from './NoticeBanner.svelte';

  const { count, hasDecision, onShowAll }: {
    count: number; hasDecision: boolean; onShowAll: () => void;
  } = $props();
</script>

{#if count > 0}
  <NoticeBanner variant={hasDecision ? 'decision' : 'neutral'} actionLabel="Show all repositories" onAction={onShowAll}
    message={count === 1
      ? `1 run needs ${hasDecision ? 'your decision' : 'your action'} in another repository.`
      : `${count} runs need you in other repositories.`} />
{/if}
