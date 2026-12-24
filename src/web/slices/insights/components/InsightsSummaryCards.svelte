<script lang="ts">
  import type { InsightsDto } from '../../../../shared/slices/insights/schemas.js';
  import { formatAiCreditsUsdEstimate } from '../../../shell/ui/units.js';
  import { pinPanel } from '../../../shell/ui/tooltip.svelte.js';
  import { plural } from '../../../shell/queue/scope-sync.js';
  import {
    attributionSplit,
    formatCreditsCompact,
    formatValue,
    formatValueCompact,
    measurementBreakdown,
    measurementRatio,
    periodDelta,
    sparklinePaths,
    type InsightsFilter,
  } from '../model.js';

  type SparkKind = 'credits' | 'runs' | 'sessions';

  const {
    summary,
    onSelect,
  }: {
    summary: InsightsDto;
    onSelect: (filter: InsightsFilter) => void;
  } = $props();

  let sparkTip = $state<{
    kind: SparkKind;
    index: number;
    anchor: SVGRectElement;
    title: string;
    rows: Array<[string, string]>;
  } | null>(null);

  const timeline = $derived(summary.timeline ?? []);
  const activeBucket = $state<Record<SparkKind, number>>({ credits: 0, runs: 0, sessions: 0 });
  $effect.pre(() => { void timeline; sparkTip = null; });
  const creditsSpark = $derived(sparklinePaths(timeline.map((b) => b.credits ?? 0)));
  const runsSpark = $derived(sparklinePaths(timeline.map((b) => b.runs)));
  const sessionsSpark = $derived(sparklinePaths(timeline.map((b) => b.sessions)));

  const measuredPercent = $derived(measurementRatio(summary.totals.measuredRuns, summary.totals.runs));
  const creditsUsdEstimate = $derived(formatAiCreditsUsdEstimate(summary.totals.credits));
  const attribution = $derived(attributionSplit(summary));
  const coverage = $derived(
    measurementBreakdown(
      summary.totals.runs,
      summary.totals.measuredRuns,
      summary.totals.unmeasuredRuns,
    ),
  );
  const coverageLabel = $derived(
    `${coverage.fullyMeasured} fully measured ${coverage.fullyMeasured === 1 ? 'run' : 'runs'}, ` +
      `${coverage.partlyMeasured} partly measured ${coverage.partlyMeasured === 1 ? 'run' : 'runs'}, ` +
      `${coverage.notMeasured} not measured ${coverage.notMeasured === 1 ? 'run' : 'runs'}`,
  );

  const creditsDelta = $derived(periodDelta(summary.totals.credits, summary.priorTotals?.credits));
  const runsDelta = $derived(periodDelta(summary.totals.runs, summary.priorTotals?.runs));
  const sessionsDelta = $derived(periodDelta(summary.totals.sessions, summary.priorTotals?.sessions));

  function showSparkTip(kind: SparkKind, index: number, anchor: SVGRectElement): void {
    const bucket = timeline[index];
    if (!bucket) return;
    const usd = formatAiCreditsUsdEstimate(bucket.credits);
    const label = bucket.shortLabel !== bucket.label ? `${bucket.label} (${bucket.shortLabel})` : bucket.label;
    sparkTip = {
      kind,
      index,
      anchor,
      title: `${label}${bucket.partial ? ' · partial' : ''}`,
      rows: [
        ['AI credits', `${formatCreditsCompact(bucket.credits, bucket.unmeasuredSessions)}${usd ? ` (≈ ${usd})` : ''}`],
        ['Runs', `${bucket.runs} (${bucket.measuredRuns} measured)`],
        ['Sessions', `${bucket.sessions}${bucket.unmeasuredSessions > 0 ? ` (${bucket.unmeasuredSessions} unmeasured)` : ''}`],
      ],
    };
  }

  function selectTimelineBucket(index: number): void {
    const bucket = timeline[index];
    if (!bucket) return;
    onSelect({ from: bucket.startAt, to: bucket.endAt, timeLabel: bucket.label });
  }

  function onSparkKey(event: KeyboardEvent, kind: SparkKind, index: number): void {
    if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      selectTimelineBucket(index);
      return;
    }
    if (event.key === 'Escape' && sparkTip) {
      event.preventDefault();
      event.stopPropagation();
      sparkTip = null;
      return;
    }
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? timeline.length - 1 :
      event.key === 'ArrowRight' ? index + 1 : event.key === 'ArrowLeft' ? index - 1 : null;
    if (next === null || !(event.currentTarget instanceof SVGRectElement)) return;
    event.preventDefault();
    activeBucket[kind] = Math.max(0, Math.min(next, timeline.length - 1));
    event.currentTarget.ownerSVGElement?.querySelectorAll<SVGRectElement>('.spark-hit')[activeBucket[kind]]?.focus();
  }
</script>

{#snippet interactiveSparkline(
  kind: SparkKind,
  label: string,
  geom: NonNullable<ReturnType<typeof sparklinePaths>>,
  color: string,
)}
  {@const count = geom.points.length}
  {@const sliceW = 140 / Math.max(1, count)}
  <svg class="spark interactive-spark" viewBox="0 0 140 26" role="group" aria-label={`${label} trend by time bucket`}>
    <path d={geom.area} fill={color} opacity="0.13" />
    <path d={geom.line} fill="none" stroke={color} stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round" />
    {#if sparkTip && sparkTip.kind === kind}
      {@const active = geom.points[sparkTip.index]}
      {#if active}
        <line x1={active.x} y1="1" x2={active.x} y2="25" stroke={color} stroke-width="1" stroke-dasharray="2 2" opacity="0.7" />
        <circle cx={active.x} cy={active.y} r="2.8" fill="var(--surface)" stroke={color} stroke-width="1.8" />
      {/if}
    {/if}
    {#each geom.points as pt (pt.index)}
      {@const bucket = timeline[pt.index]}
      {#if bucket}
        <rect
          role="button"
          tabindex={pt.index === Math.min(activeBucket[kind], count - 1) ? 0 : -1}
          class="spark-hit"
          x={pt.index * sliceW}
          y="0"
          width={sliceW}
          height="26"
          aria-label={`${label} on ${bucket.label}: ${kind === 'credits' ? formatCreditsCompact(bucket.credits, bucket.unmeasuredSessions) : kind === 'runs' ? plural(bucket.runs, 'run', 'runs') : plural(bucket.sessions, 'session', 'sessions')}`}
          onclick={() => selectTimelineBucket(pt.index)}
          onkeydown={(event) => onSparkKey(event, kind, pt.index)}
          onmouseenter={(event) => showSparkTip(kind, pt.index, event.currentTarget)}
          onfocus={(event) => {
            activeBucket[kind] = pt.index;
            showSparkTip(kind, pt.index, event.currentTarget);
          }}
          onmouseleave={() => { sparkTip = null; }}
          onblur={() => { sparkTip = null; }}
        />
      {/if}
    {/each}
  </svg>
{/snippet}

<section class="summary-sheet sheet" aria-label="Insights overview">
  <dl class="metrics" data-numeric>
    <div>
      <div class="kpi-top">
        <dt>AI credits</dt>
        {#if creditsDelta}<span class={`delta delta-${creditsDelta.tone}`}>{creditsDelta.label}</span>{/if}
      </div>
      <dd>{formatCreditsCompact(summary.totals.credits, summary.totals.unmeasuredSessions)}</dd>
      <span>{creditsUsdEstimate ? `Estimated ≈ ${creditsUsdEstimate} USD` : 'Not estimated'}</span>
      {#if creditsSpark}
        {@render interactiveSparkline('credits', 'AI credits', creditsSpark, 'var(--chart-1)')}
      {/if}
    </div>

    <div>
      <div class="kpi-top">
        <dt>Runs</dt>
        {#if runsDelta}<span class={`delta delta-${runsDelta.tone}`}>{runsDelta.label}</span>{/if}
      </div>
      <dd>{summary.totals.runs}</dd>
      <span>{summary.totals.unmeasuredRuns > 0 ? `${summary.totals.unmeasuredRuns} with unmeasured usage` : 'All measured'}</span>
      {#if runsSpark}
        {@render interactiveSparkline('runs', 'Runs', runsSpark, 'var(--chart-2)')}
      {/if}
    </div>

    <div>
      <div class="kpi-top">
        <dt>Measured runs</dt>
        <span class="delta delta-good">{`${Math.round(measuredPercent * 100)}%`}</span>
      </div>
      <dd>{`${summary.totals.measuredRuns}/${summary.totals.runs}`}</dd>
      <div class="metric-meter" aria-hidden="true"><span style:width={`${measuredPercent * 100}%`}></span></div>
      <span>{`${coverage.fullyMeasured} full · ${coverage.partlyMeasured} partial · ${coverage.notMeasured} none`}</span>
    </div>

    <div>
      <div class="kpi-top">
        <dt>Sessions</dt>
        {#if sessionsDelta}<span class={`delta delta-${sessionsDelta.tone}`}>{sessionsDelta.label}</span>{/if}
      </div>
      <dd>{summary.totals.sessions}</dd>
      <span>{summary.totals.unmeasuredSessions > 0 ? `${summary.totals.unmeasuredSessions} unmeasured` : 'All measured'}</span>
      {#if sessionsSpark}
        {@render interactiveSparkline('sessions', 'Sessions', sessionsSpark, 'var(--chart-3)')}
      {/if}
    </div>

    <div>
      <div class="kpi-top">
        <dt>Premium requests</dt>
        {#if summary.distribution?.p90Credits !== null && summary.distribution?.p90Credits !== undefined}
          <span class="delta delta-flat">{`p90 ${formatValueCompact(summary.distribution.p90Credits)}`}</span>
        {/if}
      </div>
      <dd>{formatValue(summary.totals.premiumRequests)}</dd>
      <span>
        {#if summary.distribution?.medianCredits !== null && summary.distribution?.medianCredits !== undefined}
          {`Median ${formatValueCompact(summary.distribution.medianCredits)} cr/run`}
        {:else}
          Across all stages
        {/if}
      </span>
    </div>
  </dl>

  <div class="ribbon-grid">
    <div class="ribbon-block">
      <div class="ribbon-head">
        <strong>Model attribution split</strong>
        <span class="muted" data-numeric>
          {`${Math.round(attribution.knownPercent)}% attributed · ${Math.round(attribution.unknownPercent)}% Unknown`}
        </span>
      </div>
      <div class="coverage-bar" aria-hidden="true">
        <span class="coverage-measured" style:width={`${attribution.knownPercent}%`}></span>
        <span class="coverage-partial" style:width={`${attribution.unknownPercent}%`}></span>
      </div>
      <div class="ribbon-meta muted" data-numeric>
        <span>{`Attributed: ${formatValueCompact(attribution.knownCredits)} cr`}</span>
        <span>{`Unknown: ${formatCreditsCompact(attribution.hasUnknown ? attribution.unknownCredits : 0, attribution.unknownUnmeasured)} cr`}</span>
      </div>
    </div>

    <div class="ribbon-block">
      <div class="ribbon-head">
        <strong>Measured coverage</strong>
        <span class="muted" data-numeric>{`${summary.totals.measuredRuns}/${plural(summary.totals.runs, 'run', 'runs')}`}</span>
      </div>
      <div class="coverage-bar" role="img" aria-label={coverageLabel}>
        <span class="coverage-measured" style:width={`${measurementRatio(coverage.fullyMeasured, summary.totals.runs) * 100}%`}></span>
        <span class="coverage-partial" style:width={`${measurementRatio(coverage.partlyMeasured, summary.totals.runs) * 100}%`}></span>
        <span class="coverage-unmeasured" style:width={`${measurementRatio(coverage.notMeasured, summary.totals.runs) * 100}%`}></span>
      </div>
      <div class="ribbon-meta muted" data-numeric>
        <span>{`Full ${coverage.fullyMeasured} · Partial ${coverage.partlyMeasured} · None ${coverage.notMeasured}`}</span>
      </div>
    </div>
  </div>

  <div class="summary-copy">
    <p class="summary-line">{`${plural(summary.totals.runs, 'run', 'runs')} · ${summary.totals.measuredRuns} measured · ${formatCreditsCompact(summary.totals.credits, summary.totals.unmeasuredSessions)} AI credits`}</p>
    {#if summary.totals.unmeasuredRuns || summary.totals.unmeasuredSessions}
      <p class="muted">
        {`${plural(summary.totals.unmeasuredRuns, 'run', 'runs')} and ${plural(summary.totals.unmeasuredSessions, 'session', 'sessions')} have unmeasured costs. Partly measured totals are lower bounds.`}
      </p>
    {/if}
    {#if summary.totals.runs === 0}<p class="empty-inline">No runs recorded in this period.</p>{/if}
  </div>
</section>

{#if sparkTip}
  {@const anchor = sparkTip.anchor}
  <div class="viz-tip" role="status" {@attach (node) => pinPanel(node, anchor, 'top')}>
    <strong>{sparkTip.title}</strong>
    {#each sparkTip.rows as [k, v] (k)}
      <div class="tip-row"><span>{k}</span><span data-numeric>{v}</span></div>
    {/each}
    <small>Click to filter this time bucket</small>
  </div>
{/if}

<style>
  .summary-sheet { overflow: hidden; }
  .metrics { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); margin: 0; }
  .metrics > div { min-inline-size: 0; padding: var(--space-2) var(--space-4); border-block-end: 1px solid var(--line); border-inline-end: 1px solid var(--line); display: grid; gap: 2px; align-content: start; }
  .metrics > div:last-child { grid-column: 1 / -1; border-inline-end: 0; }
  .kpi-top { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); }
  .metrics dt { color: var(--muted); font-size: var(--text-label); font-weight: 650; }
  .metrics dd { margin: 2px 0 0; color: var(--ink); font-size: var(--text-figure); font-weight: 720; letter-spacing: -.025em; line-height: 1.1; overflow-wrap: anywhere; }
  .metrics dd + span, .metrics dd + .metric-meter + span { display: block; color: var(--muted); font-size: var(--text-label); }
  .delta { display: inline-flex; padding: 1px 5px; border-radius: 3px; font-size: var(--text-label); font-weight: 700; white-space: nowrap; }
  .delta-up { background: var(--blue-fill); color: var(--blue-ink); }
  .delta-good { background: var(--green-fill); color: var(--green-ink); }
  .delta-flat { background: var(--slate-fill); color: var(--slate-ink); }
  .spark { display: block; inline-size: 100%; block-size: 26px; margin-block-start: 2px; overflow: visible; }
  .spark-hit { fill: transparent; cursor: pointer; }
  .spark-hit:focus-visible { outline: 2px solid var(--link); }
  .viz-tip { position: fixed; z-index: 80; pointer-events: none; min-inline-size: 200px; max-inline-size: 280px; padding: 8px 10px; border-radius: var(--radius); background: var(--ink); color: var(--surface); font-size: var(--text-label); box-shadow: 0 8px 24px rgba(36, 41, 73, 0.24); display: grid; gap: 3px; }
  .tip-row { display: flex; justify-content: space-between; gap: 12px; }
  .viz-tip small { color: #c7cbe3; font-size: var(--text-label); margin-top: 2px; }
  .metric-meter { block-size: 4px; margin-block-start: var(--space-1); overflow: hidden; background: var(--quiet); border-radius: 2px; }
  .metric-meter span { display: block; block-size: 100%; background: var(--action); }

  .ribbon-grid { display: grid; border-block-start: 1px solid var(--line); background: var(--quiet); }
  .ribbon-block { padding: var(--space-2) var(--space-4); display: grid; gap: 3px; border-block-end: 1px solid var(--line); }
  .ribbon-block:last-child { border-block-end: 0; }
  .ribbon-head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: var(--space-2); font-size: var(--text-label); }
  .ribbon-meta { display: flex; flex-wrap: wrap; justify-content: space-between; gap: var(--space-2); font-size: var(--text-label); }
  .coverage-bar { display: flex; block-size: 10px; border-radius: 2px; overflow: hidden; background: var(--line); gap: 1px; }
  .coverage-measured { background: var(--chart-1); }
  .coverage-partial { background: repeating-linear-gradient(135deg, var(--chart-3), var(--chart-3) 5px, color-mix(in srgb, var(--chart-3) 55%, var(--surface)) 5px, color-mix(in srgb, var(--chart-3) 55%, var(--surface)) 8px); }
  .coverage-unmeasured { background: var(--line); }

  .summary-copy { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--space-1) var(--space-5); padding: var(--space-3) var(--space-4); border-block-start: 1px solid var(--line); }
  .summary-copy p { margin: 0; font-size: var(--text-label); }
  .summary-line { color: var(--ink); font-weight: 650; }
  .empty-inline { color: var(--muted); }

  @container (min-width: 720px) {
    .metrics { grid-template-columns: repeat(5, minmax(0, 1fr)); }
    .metrics > div { border-block-end: 0; }
    .metrics > div:last-child { grid-column: auto; border-inline-end: 0; }
    .ribbon-grid { grid-template-columns: 1.25fr 1fr; }
    .ribbon-block { border-block-end: 0; border-inline-end: 1px solid var(--line); }
    .ribbon-block:last-child { border-inline-end: 0; }
  }
</style>
