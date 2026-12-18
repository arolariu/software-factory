<script lang="ts">
  import type { RunsOverviewDto } from '../../../shared/slices/runs/schemas.js';
  import { useShell } from '../../shell/context.js';
  import { tooltip } from '../../shell/ui/tooltip.svelte.js';
  import { usageTooltip } from '../insights/usage-tooltip.js';
  import {
    CREDITS_BAR_SLOT_RATIO,
    CREDITS_CHART_HEIGHT,
    CREDITS_CHART_WIDTH,
    CREDITS_MAX_BAR_WIDTH_PX,
    CREDITS_MIN_BAR_HEIGHT_PX,
    CREDITS_PLOT_BOTTOM,
    CREDITS_PLOT_TOP,
    CREDITS_SHORT_SERIES_MAX_DAYS,
    ISO_DATE_BUCKET_PATTERN,
  } from './constants.js';

  type DayBucket = RunsOverviewDto['summary']['dailyCredits'][number];
  const {
    days,
    totalUnmeasured = 0,
    title = 'Credits by day',
    moreHref,
    moreLabel = 'Insights',
  }: {
    days: readonly DayBucket[];
    totalUnmeasured?: number;
    title?: string;
    moreHref: string;
    moreLabel?: string;
  } = $props();

  let showTable = $state(false);
  const shell = useShell();
  const uid = $props.id();
  const fmt = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });
  const weekdayFmt = new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone: 'UTC' });
  const shortDateFmt = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

  const hasMeasured = $derived(days.some((bucket) => bucket.credits !== null));
  const maxCredits = $derived(Math.max(1, ...days.map((bucket) => bucket.credits ?? 0)));
  const chartWidth = CREDITS_CHART_WIDTH;
  const chartHeight = CREDITS_CHART_HEIGHT;
  const plotBottom = CREDITS_PLOT_BOTTOM;
  const plotTop = CREDITS_PLOT_TOP;
  const plotHeight = plotBottom - plotTop;

  function dayLabel(date: string, index: number): string {
    if (!ISO_DATE_BUCKET_PATTERN.test(date)) {
      return days.length <= CREDITS_SHORT_SERIES_MAX_DAYS || index === 0 || index === days.length - 1 || index === Math.floor(days.length / 2) ? date : '';
    }
    const parsed = new Date(`${date}T00:00:00Z`);
    if (days.length <= CREDITS_SHORT_SERIES_MAX_DAYS) return weekdayFmt.format(parsed).slice(0, 2);
    if (index === 0 || index === days.length - 1 || index === Math.floor(days.length / 2)) {
      return shortDateFmt.format(parsed);
    }
    return '';
  }

  function barHeight(value: number | null): number {
    if (value === null || value <= 0) return 0;
    return Math.max(CREDITS_MIN_BAR_HEIGHT_PX, Math.round((value / maxCredits) * plotHeight));
  }
</script>

<section class="sheet chart-card" aria-labelledby={`${uid}-title`}>
  <div class="card-head">
    <h2 id={`${uid}-title`}>{title}</h2>
    <div class="head-actions">
      <button type="button" class="quiet-action toggle" aria-pressed={showTable} onclick={() => { showTable = !showTable; }}>
        {showTable ? 'Chart' : 'Table'}
      </button>
      {#if moreHref}<a class="more" href={moreHref}>{moreLabel} →</a>{/if}
    </div>
  </div>
  <div class="card-body">
    {#if showTable}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <div class="table-wrap" tabindex="0" role="region" aria-labelledby={`${uid}-title`}>
        <table data-numeric>
          <thead>
            <tr><th scope="col">Day</th><th scope="col">Credits</th><th scope="col">Unmeasured</th></tr>
          </thead>
          <tbody>
            {#each days as bucket (bucket.date)}
              <tr>
                <th scope="row">{bucket.date}{#if bucket.partial} <span class="muted">(partial)</span>{/if}</th>
                <td>{bucket.credits === null ? '—' : `${bucket.unmeasuredSessions > 0 ? '≥ ' : ''}${fmt.format(bucket.credits)}`}</td>
                <td>{bucket.unmeasuredSessions}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {:else if !hasMeasured}
      <p class="empty muted">No credits measured in this period yet.</p>
    {:else}
      {@const slot = chartWidth / Math.max(1, days.length)}
      {@const barWidth = Math.min(CREDITS_MAX_BAR_WIDTH_PX, slot * CREDITS_BAR_SLOT_RATIO)}
      <svg class="bars" viewBox={`0 0 ${chartWidth} ${chartHeight}`} role="group"
        aria-label={`${title}: ${days.map((d) => `${d.date} ${d.credits === null ? 'unmeasured' : fmt.format(d.credits)}`).join(', ')}`}>
        <line x1="0" y1={plotBottom} x2={chartWidth} y2={plotBottom} stroke="var(--line)" stroke-width="1" />
        {#each days as bucket, index (bucket.date)}
          {@const height = barHeight(bucket.credits)}
          {@const x = index * slot + (slot - barWidth) / 2}
          {@const y = plotBottom - height}
          {@const label = dayLabel(bucket.date, index)}
          {#if height > 0}
            <a href={moreHref} aria-label={`${bucket.date}: ${bucket.credits} AI credits. Open ${moreLabel}`}
              {@attach tooltip(() => usageTooltip(bucket.date, bucket, bucket.partial ? 'Includes a partial day' : ''))}
              onclick={(event) => {
                if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
                event.preventDefault();
                shell.navigate(moreHref);
              }}>
              <rect {x} {y} width={barWidth} {height} rx="2" class:partial={bucket.partial} class="bar" />
            </a>
          {/if}
          {#if label}
            <text x={index * slot + slot / 2} y={chartHeight - 4} text-anchor="middle" class="axis">{label}</text>
          {/if}
        {/each}
      </svg>
    {/if}
    <p class="caption muted">
      Usage by latest observation.{#if days.some((day) => day.partial)}{' Last period is partial.'}{/if}{#if totalUnmeasured > 0}{' '}{totalUnmeasured === 1 ? '1 session has' : `${totalUnmeasured} sessions have`} not reported usage.{/if}
    </p>
  </div>
</section>

<style>
  .chart-card { display: grid; grid-template-columns: minmax(0, 1fr); align-content: start; }
  .card-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    padding: var(--space-2) var(--space-4);
    border-block-end: 1px solid var(--line);
  }
  h2 { margin: 0; font-size: var(--text-section); font-weight: 700; line-height: 1.4; }
  .head-actions { display: flex; align-items: center; gap: var(--space-2); }
  .toggle { min-height: var(--target); padding: 0 var(--space-2); font-size: var(--text-label); }
  .more { font-size: var(--text-label); font-weight: 600; text-decoration: none; white-space: nowrap; }
  .more:hover { text-decoration: underline; }
  .card-body { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-2); padding: var(--space-3) var(--space-4); }
  .bars { display: block; inline-size: 100%; block-size: auto; max-block-size: 92px; }
  .bar { fill: var(--chart-3); transform-box: fill-box; transform-origin: bottom; animation: sf-bar-grow 320ms cubic-bezier(.22,1,.36,1) both; transition: fill var(--motion); }
  .bar:hover, a:focus-visible .bar { fill: var(--chart-1); }
  .bar.partial { fill: var(--selection); stroke: var(--chart-1); stroke-width: 1.25; stroke-dasharray: 3 2; }
  @keyframes sf-bar-grow { from { transform: scaleY(0.15); opacity: 0.4; } to { transform: scaleY(1); opacity: 1; } }
  @media (prefers-reduced-motion: reduce) { .bar { animation: none; transition: none; } }
  .axis { fill: var(--muted); font-size: var(--text-label); font-family: var(--font-ui); }
  .empty { margin: 0; padding-block: var(--space-4); }
  .caption { margin: 0; font-size: var(--text-label); line-height: 1.45; }
  .table-wrap { max-block-size: 180px; overflow: auto; border: 1px solid var(--line); border-radius: var(--radius); }
  table { inline-size: 100%; border-collapse: collapse; text-align: left; font-size: var(--text-label); }
  th, td { padding: var(--space-1) var(--space-3); border-block-start: 1px solid var(--line); }
  thead th { border-block-start: 0; background: var(--quiet); color: var(--muted); font-weight: 650; }
</style>
