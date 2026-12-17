<script lang="ts">
  const { text, maxChars = 40, mono = false }: { text: string; maxChars?: number; mono?: boolean } = $props();
  const chars = $derived(Array.from(text));
  const tail = $derived(Math.ceil((maxChars - 1) * 0.6));
  const short = $derived(chars.length > maxChars
    ? `${chars.slice(0, maxChars - tail - 1).join('')}…${chars.slice(-tail).join('')}` : text);
</script>

<span class:mono data-full-text={text} title={short === text ? undefined : text}>{short}</span>

<style>
  span { min-inline-size: 0; overflow-wrap: anywhere; }
  .mono { font-family: var(--mono); }
</style>
