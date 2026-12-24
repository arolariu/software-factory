<script lang="ts">
  const { label, parts }: { label: string; parts: { n: number; color: string; name: string }[] } = $props();
  const total = $derived(parts.reduce((sum, part) => sum + part.n, 0));
  const segments = $derived.by(() => {
    let offset = 0;
    return parts.map(({ n, color }) => {
      const size = total ? 100 * n / total : 0;
      const segment = { size, color, offset };
      offset += size;
      return segment;
    });
  });
  const format = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1, notation: 'compact' });
</script>

<svg role="img" aria-label={label} viewBox="0 0 84 84">
  <title>{parts.map((part) => `${part.name}: ${part.n}`).join(', ')}</title>
  <circle cx="42" cy="42" r="33" fill="none" stroke="var(--quiet)" stroke-width="12" />
  {#each segments as segment}
    <circle cx="42" cy="42" r="33" fill="none" stroke={segment.color} stroke-width="12" pathLength="100"
      stroke-dasharray={`${segment.size} 100`} stroke-dashoffset={-segment.offset} transform="rotate(-90 42 42)" />
  {/each}
  <text x="42" y="47" text-anchor="middle" fill="var(--ink)" data-numeric>{format.format(total)}</text>
</svg>

<style>
  svg { inline-size: 100%; font-size: var(--text-section); font-weight: 650; }
</style>
