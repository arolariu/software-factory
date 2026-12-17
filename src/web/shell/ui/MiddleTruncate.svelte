<script lang="ts">
  import { tooltip } from './tooltip.svelte.js';
  const { text, maxChars = 40, mono = false }: { text: string; maxChars?: number; mono?: boolean } = $props();
  const chars = $derived(Array.from(text));
  const tail = $derived(Math.ceil((maxChars - 1) * 0.6));
  const short = $derived(chars.length > maxChars
    ? `${chars.slice(0, maxChars - tail - 1).join('')}…${chars.slice(-tail).join('')}` : text);
</script>

<!-- svelte-ignore a11y_no_noninteractive_tabindex (Reveal the unabridged identifier on focus.) -->
<span class:mono data-full-text={text} tabindex={short === text ? undefined : 0}
  {@attach short === text ? undefined : tooltip(text)}>{short}</span>

<style>
  span { min-inline-size: 0; overflow-wrap: anywhere; }
  .mono { font-family: var(--mono); }
</style>
