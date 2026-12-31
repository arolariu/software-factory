<script lang="ts">
  import type { PackPlanDto } from '../../../shared/slices/repository-information/schemas.js';

  let { plan, removing = false }: { plan: PackPlanDto; removing?: boolean } = $props();
  const labels = $derived(new Map(plan.packs.map(pack => [pack.id, pack.label])));
  const files = $derived(plan.files.filter(file => !removing || file.installed));
  const bytes = (n: number) => `${n.toLocaleString()} ${n === 1 ? 'byte' : 'bytes'}`;
</script>

<aside aria-label="Reviewed files">
  <strong>{plan.packs.map(pack => `${pack.label} v${pack.version}`).join(', ')}</strong>
  {#each files as file}
    <p>
      {#if labels.size > 1}{file.packIds.map(id => labels.get(id) ?? id).join(', ')}<br />{/if}
      <code>{file.name}</code>
      <br />{`${removing ? 'Remove' : file.installed ? 'Verified, reuse' : 'Download'} · ${bytes(file.bytes)} · ${file.license}`}
      <br />{`${file.source} via ${file.host} @ `}<code>{file.revision}</code></p>
  {/each}
  {#if files.some(file => file.license === 'UNLICENSED')}
    <p>UNLICENSED means no distribution license is declared.</p>
  {/if}
  {#if removing}
    <p>Only present files are removed. Sizes are for the pinned versions. Damaged files can differ.</p>
  {:else if plan.missingBytes}
    {#if plan.redirectHosts}
      <p>{`Model downloads may redirect to ${plan.redirectHosts.join(', ')}.`}</p>
    {/if}
    <p>The first download may take a few minutes. The sources can see this factory’s IP address and the files requested.</p>
    <p><strong>{`${bytes(plan.missingBytes)} to download`}</strong>
      <br />{`${bytes(plan.storageBytes)} additional storage · keep 64 MiB free`}</p>
  {:else}
    <p><strong>No download needed.</strong> Verified files will be reused.</p>
  {/if}
</aside>

<style>
  aside { align-self: start; min-inline-size: 0; overflow-wrap: anywhere; padding: var(--space-4);
    font-variant-numeric: tabular-nums; background: var(--quiet); }
  p { padding-block-start: var(--space-2); border-block-start: 1px solid var(--line);
    margin: var(--space-2) 0 0; font-size: var(--text-label); }
  code { white-space: normal; font-family: var(--mono); }
</style>
