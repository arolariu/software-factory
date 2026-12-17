<script lang="ts">
  import { clock } from './clock.svelte.js';
  import { exactUtc, formatWhen } from './when.js';

  const { at, now, ago = false }: { at: string; now?: number; ago?: boolean } = $props();
  const when = $derived(formatWhen(at, now ?? clock.now));
</script>

<time datetime={at} title={exactUtc(at)}>{ago && when.relative ? `${when.text} ago` : when.text}</time>
