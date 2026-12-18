<script lang="ts">
  import { glossaryTerms } from './glossary-terms.js';
  import PopoverCard from './PopoverCard.svelte';

  const { term }: { term: keyof typeof glossaryTerms } = $props();
</script>

<PopoverCard label={glossaryTerms[term][0]}>{glossaryTerms[term][1]}</PopoverCard>
