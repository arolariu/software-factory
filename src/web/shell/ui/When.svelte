<script lang="ts">
  import { clock } from './clock.svelte.js';
  import { formatDualTimestamp, formatWhen } from './when.js';
  import { tooltip } from './tooltip.svelte.js';
  import CopyButton from './CopyButton.svelte';

  const { at, now, ago = false, copyable = false }: { at: string; now?: number; ago?: boolean; copyable?: boolean } = $props();
  const when = $derived(formatWhen(at, now ?? clock.now));
  const stamp = $derived(formatDualTimestamp(at));
</script>

<!-- svelte-ignore a11y_no_noninteractive_tabindex (Expose the exact timestamp on focus.) -->
<time datetime={at} title={stamp.utc} tabindex="0" {@attach tooltip(() => ({
  text: `Local: ${stamp.local}`, detail: `${stamp.utc}${when.relative ? ` · ${when.text} ago` : ''}`,
}))}>{ago && when.relative ? `${when.text} ago` : when.text}</time>
{#if copyable}<CopyButton quiet text={at} label="Copy timestamp" />{/if}
