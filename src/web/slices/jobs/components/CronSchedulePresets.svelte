<script lang="ts">
  import { availableTimezones, describeCron, formatPreview, type previewSchedule, schedulePresets, validateTimezone } from '../model.js';

  let { timezone = $bindable(), cron = $bindable(), preview, creating = false, onEdit }: {
    preview: ReturnType<typeof previewSchedule>;
    timezone: string; cron: string; creating?: boolean; onEdit?: (() => void) | undefined;
  } = $props();
  let query = $state('');
  let local = $state(false);
  const clock = $derived(local ? Intl.DateTimeFormat().resolvedOptions().timeZone : timezone);
  const upcoming = $derived(formatPreview(preview.instants, clock));
  const zones = [...new Set([...availableTimezones, ...Intl.supportedValuesOf('timeZone')])];
  const filtered = $derived([...new Set([timezone, ...zones])].filter((zone) =>
    zone === timezone || zone.toLowerCase().includes(query.trim().toLowerCase())));
</script>

<div class="zones">
  <input type="search" aria-label="Find timezone" placeholder="Find timezone" bind:value={query} />
  <select aria-label={creating ? 'New job timezone' : 'Timezone'} bind:value={timezone} onchange={() => { query = ''; }}>
    {#each filtered as zone (zone)}<option>{zone}</option>{/each}
  </select>
</div>
<div class="presets" role="group" aria-label="Schedule presets">
  {#each schedulePresets as preset (preset.cron)}
    <button type="button" aria-pressed={cron.trim() === preset.cron}
      onclick={() => { cron = preset.cron; onEdit?.(); }}>{preset.label}</button>
  {/each}
</div>
<span class="muted">If you specify both a day of month and a weekday, either can match. Use +MON to require both.</span>
{#if creating || !preview.valid}
  <span class="muted" class:invalid={!preview.valid}>{validateTimezone(timezone) ? describeCron(cron).text : 'Choose a valid timezone.'}</span>
{/if}
{#if upcoming.length}
  <div class="next" data-numeric>
    <span>Next · {clock}</span>
    <button type="button" onclick={() => { local = !local; }}>{local ? 'Job timezone' : 'Local timezone'}</button>
    {#each upcoming as fire}<span class="chip">{fire}</span>{/each}
  </div>
{:else if preview.valid}<span class="muted">No scheduled times in the preview window.</span>{/if}

<style>
  .zones { display: grid; grid-template-columns: minmax(0, 2fr) minmax(0, 3fr); gap: var(--space-1); }
  input, select { min-inline-size: 0; }
  .presets, .next { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-1); font-size: var(--text-label); }
  button { min-height: var(--target); padding: 0 var(--space-2); border-color: var(--line); }
  [aria-pressed=true] { background: var(--selection); border-color: var(--action); color: var(--action-hover); }
  .invalid { color: var(--danger); }
</style>
