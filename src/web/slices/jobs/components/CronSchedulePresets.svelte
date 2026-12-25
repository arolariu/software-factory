<script lang="ts">
  import { availableTimezones, describeCron, type previewSchedule, schedulePresets, validateTimezone } from '../model.js';

  let { timezone = $bindable(), cron = $bindable(), preview, creating = false, onEdit }: {
    preview: ReturnType<typeof previewSchedule>;
    timezone: string; cron: string; creating?: boolean; onEdit?: (() => void) | undefined;
  } = $props();
  let query = $state('');
  const format = (timeZone?: string) => new Intl.DateTimeFormat('en-GB', {
    timeZone, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZoneName: 'shortOffset',
  });
  const local = format();
  const localZone = local.resolvedOptions().timeZone;
  const job = $derived(validateTimezone(timezone) ? format(timezone) : null);
  const same = $derived(job?.resolvedOptions().timeZone === localZone);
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
{#if creating || (!preview.valid && job)}
  {@const schedule = describeCron(cron)}
  <span class="muted" class:invalid={!schedule.valid}>{schedule.text}</span>
{/if}
{#if !job}
  <span class="invalid">Choose a valid timezone to preview this schedule.</span>
{:else if preview.instants.length}
  <ol class="next" aria-label="Next scheduled times" data-numeric>
    {#each preview.instants as fire, index (fire)}
      {@const instant = new Date(fire).toISOString()}
      <li>
        <div>
          {#if !index}<strong>{same ? 'Job and local' : 'Job'} · {timezone}</strong>{/if}
          <time datetime={instant}>{job.format(fire)}</time>
        </div>
        {#if !same}
          <div>
            {#if !index}<strong>Local · {localZone}</strong>{/if}
            <time datetime={instant}>{local.format(fire)}</time>
          </div>
        {/if}
      </li>
    {/each}
  </ol>
{:else if preview.valid}<span class="muted">No scheduled times in the preview window.</span>{/if}

<style>
  .zones { display: grid; grid-template-columns: minmax(0, 2fr) minmax(0, 3fr); gap: var(--space-1); }
  input, select { min-inline-size: 0; }
  .presets { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-1); font-size: var(--text-label); }
  .next { list-style: none; padding: 0; margin: 0; font-size: var(--text-label); overflow-wrap: anywhere; }
  li { display: flex; gap: var(--space-2); padding-block: var(--space-1); border-block-start: 1px solid var(--line); }
  li div { flex: 1; min-inline-size: 0; }
  strong, time { display: block; }
  button { min-height: var(--target); padding: 0 var(--space-2); border-color: var(--line); }
  [aria-pressed=true] { background: var(--selection); border-color: var(--action); color: var(--action-hover); }
  .invalid { color: var(--danger); }
</style>
