<script lang="ts">
  import { max } from 'd3-array';
  import { scaleBand, scaleLinear } from 'd3-scale';
  import { curveMonotoneX, line as d3Line } from 'd3-shape';
  import {
    formatCredits,
    formatMetricCompact,
    linearTrendValues,
    metricNumericValue,
    modelColor,
    runtimeColors,
    runtimeNames,
    stageColors,
    stageNames,
    type HoverTarget,
    type InsightsFilter,
    type InsightsMetric,
    type InsightsSummary,
    type InsightsTimelineBucket,
  } from './insights-view.js';

  type StackDim = 'stage' | 'model' | 'runtime';

  const {
    summary,
    metric,
    excludeUnknown,
    filter,
    hover,
    onHover,
    onSelect,
    expanded = false,
    onExpand,
  }: {
    summary: InsightsSummary;
    metric: InsightsMetric;
    excludeUnknown: boolean;
    filter: InsightsFilter | null;
    hover: HoverTarget | null;
    onHover: (target: HoverTarget | null) => void;
    onSelect: (next: InsightsFilter) => void;
    expanded?: boolean;
    onExpand?: () => void;
  } = $props();

  const uid = $props.id();
  let stackBy = $state<StackDim>('stage');
  let showCumulative = $state(true);
  let showTrend = $state(true);
  let showPrior = $state(false);
  let showTable = $state(false);
  let tip = $state<{ x: number; y: number; title: string; rows: Array<[string, string]>; note: string } | null>(null);

  const buckets = $derived(summary.timeline ?? []);
  const priorCredits = $derived(summary.priorTotals?.timelineCredits ?? []);

  const series = $derived.by(() => {
    if (stackBy === 'stage') {
      const seen = new Set<string>();
      for (const b of buckets) for (const s of b.byStage) seen.add(s.stage);
      const order = ['planning', 'implementation', 'review', 'merge_conflict_solving', 'unknown'];
      return order.filter((id) => seen.has(id)).map((id) => ({
        id,
        label: stageNames[id] ?? id,
        color: stageColors[id] ?? '#5a6a8a',
        hatch: id === 'unknown',
        dim: 'stage' as const,
      }));
    }
    if (stackBy === 'model') {
      const seen = new Set<string>();
      for (const b of buckets) for (const m of b.byModel) {
        if (!excludeUnknown || m.model !== 'Unknown') seen.add(m.model);
      }
      return [...seen].sort((a, b) => a.localeCompare(b)).map((id, idx) => ({
        id,
        label: id,
        color: modelColor(id, idx),
        hatch: id === 'Unknown',
        dim: 'model' as const,
      }));
    }
    const seen = new Set<string>();
    for (const b of buckets) for (const r of b.byRuntime) seen.add(r.workMode);
    return (['github_managed', 'factory_managed', 'byoc'] as const)
      .filter((id) => seen.has(id))
      .map((id) => ({
        id,
        label: runtimeNames[id] ?? id,
        color: runtimeColors[id] ?? '#413a9d',
        hatch: false,
        dim: 'runtime' as const,
      }));
  });

  function segmentEntry(bucket: InsightsTimelineBucket, seriesId: string) {
    if (stackBy === 'stage') {
      const row = bucket.byStage.find((s) => s.stage === seriesId);
      return row ?? { credits: null, sessions: 0, runs: 0, unmeasuredSessions: 0 };
    }
    if (stackBy === 'model') {
      const row = bucket.byModel.find((m) => m.model === seriesId);
      return row ?? { credits: null, sessions: 0, runs: 0, unmeasuredSessions: 0 };
    }
    const row = bucket.byRuntime.find((r) => r.workMode === seriesId);
    return row ?? { credits: null, sessions: 0, runs: 0, unmeasuredSessions: 0 };
  }

  const groupedMode = $derived(metric === 'runs' && stackBy !== 'runtime');

  const chartRows = $derived.by(() => {
    let running = 0;
    return buckets.map((bucket, idx) => {
      const segs = series.map((s) => {
        const entry = segmentEntry(bucket, s.id);
        return {
          ...s,
          entry,
          value: metricNumericValue(metric, entry),
        };
      });
      const visible = stackBy === 'model' && excludeUnknown
        ? {
          credits: segs.reduce<number | null>((acc, s) => s.entry.credits === null ? acc : (acc ?? 0) + s.entry.credits, null),
          sessions: segs.reduce((acc, s) => acc + s.entry.sessions, 0),
          runs: bucket.runs,
          unmeasuredSessions: segs.reduce((acc, s) => acc + s.entry.unmeasuredSessions, 0),
        }
        : {
          credits: bucket.credits,
          sessions: bucket.sessions,
          runs: bucket.runs,
          unmeasuredSessions: bucket.unmeasuredSessions,
        };
      const total = metricNumericValue(metric, visible);
      const stackedTotal = segs.reduce((sum, s) => sum + s.value, 0);
      const maxSeg = max(segs, (s) => s.value) ?? 0;
      const visualPeak = groupedMode ? Math.max(total, maxSeg) : Math.max(total, stackedTotal);
      running += total;
      const priorRaw = priorCredits[idx] ?? null;
      const priorVal = showPrior && priorRaw !== null && (metric === 'credits' || metric === 'usd')
        ? (metric === 'usd' ? priorRaw * 0.01 : priorRaw)
        : 0;
      return { bucket, segs, visible, total, stackedTotal, visualPeak, cumulative: running, priorVal };
    });
  });

  const hasData = $derived(chartRows.some((row) => row.total > 0 || row.bucket.runs > 0));
  const hasPriorData = $derived(priorCredits.some((v) => v !== null && v > 0));

  const W = $derived(expanded ? 1040 : 940);
  const H = $derived(expanded ? 370 : 224);
  const padL = 56;
  const padR = $derived(showCumulative ? 58 : 16);
  const padT = 22;
  const padB = 36;
  const plotW = $derived(W - padL - padR);
  const plotH = $derived(H - padT - padB);

  const trendValues = $derived(showTrend ? linearTrendValues(chartRows.map((r) => r.total)) : []);
  const maxTrend = $derived(max(trendValues) ?? 0);

  const maxBar = $derived(
    Math.max(1, max(chartRows, (r) => Math.max(r.visualPeak, r.priorVal)) ?? 1, maxTrend) * 1.15,
  );
  const maxCum = $derived(
    Math.max(1, chartRows.at(-1)?.cumulative ?? 1) * 1.1,
  );

  const xBand = $derived(
    scaleBand<string>()
      .domain(chartRows.map((r) => r.bucket.id))
      .range([padL, padL + plotW])
      .padding(0.32),
  );
  const yBar = $derived(scaleLinear().domain([0, maxBar]).range([padT + plotH, padT]));
  const yCum = $derived(scaleLinear().domain([0, maxCum]).range([padT + plotH, padT]));
  const barWidth = $derived(Math.min(expanded ? 74 : 54, Math.max(8, xBand.bandwidth())));

  const cumulativePath = $derived.by(() => {
    if (!showCumulative || chartRows.length === 0) return null;
    const gen = d3Line<(typeof chartRows)[number]>()
      .x((row) => (xBand(row.bucket.id) ?? padL) + xBand.bandwidth() / 2)
      .y((row) => yCum(row.cumulative))
      .curve(curveMonotoneX);
    return gen(chartRows);
  });

  const trendPath = $derived.by(() => {
    if (!showTrend || trendValues.length < 2 || chartRows.length !== trendValues.length) return null;
    const gen = d3Line<number>()
      .x((_, idx) => (xBand(chartRows[idx]!.bucket.id) ?? padL) + xBand.bandwidth() / 2)
      .y((value) => Math.max(padT, yBar(value)));
    return gen(trendValues);
  });

  const yTicks = $derived([0, 0.25, 0.5, 0.75, 1].map((t) => ({
    y: padT + plotH * (1 - t),
    barVal: maxBar * t,
    cumVal: maxCum * t,
  })));

  const tickFmt = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
  function formatTick(val: number): string {
    return `${metric === 'usd' ? '$' : ''}${tickFmt.format(val)}`;
  }

  function showLabelFor(idx: number): boolean {
    if (chartRows.length <= 12) return true;
    const stride = Math.ceil(chartRows.length / 8);
    return idx === 0 || idx === chartRows.length - 1 || idx % stride === 0;
  }

  function isBucketSelected(bucket: InsightsTimelineBucket): boolean {
    return filter?.from === bucket.startAt && filter?.to === bucket.endAt;
  }

  function isDimmed(dim: 'stage' | 'model' | 'runtime', value: string, bucketId: string): boolean {
    if (!hover) return false;
    if (hover.dim === 'day') return hover.value !== bucketId;
    return hover.dim === dim && hover.value !== value;
  }

  function clickSegment(bucket: InsightsTimelineBucket, dim: StackDim, value: string): void {
    const next: InsightsFilter = {
      from: bucket.startAt,
      to: bucket.endAt,
      timeLabel: bucket.label,
    };
    if (dim === 'stage') next.stage = value;
    else if (dim === 'model') next.model = value;
    else next.workMode = value;
    onSelect(next);
  }

  function clickBucket(bucket: InsightsTimelineBucket): void {
    onSelect({ from: bucket.startAt, to: bucket.endAt, timeLabel: bucket.label });
  }

  function onKeyActivate(event: KeyboardEvent, action: () => void): void {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      action();
    }
  }

  function keyboardScroll(node: HTMLElement) {
    const onKeydown = (event: KeyboardEvent) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      node.scrollLeft += (event.key === 'ArrowRight' ? 1 : -1) * Math.max(48, node.clientWidth / 4);
      event.preventDefault();
    };
    node.addEventListener('keydown', onKeydown);
    return { destroy: () => node.removeEventListener('keydown', onKeydown) };
  }
</script>

<section class="sheet timeline-sheet" aria-labelledby={`${uid}-title`}>
  <header class="panel-head">
    <div>
      <h2 id={`${uid}-title`}>Spend &amp; activity over time</h2>
      <p class="muted">Select any time bucket or stacked segment to cross-filter matching runs.</p>
    </div>
    <div class="panel-controls">
      <div class="segmented" role="group" aria-label="Stack timeline by">
        <button type="button" aria-pressed={stackBy === 'stage'} onclick={() => { stackBy = 'stage'; }}>By stage</button>
        <button type="button" aria-pressed={stackBy === 'model'} onclick={() => { stackBy = 'model'; }}>By model</button>
        <button type="button" aria-pressed={stackBy === 'runtime'} onclick={() => { stackBy = 'runtime'; }}>By runtime</button>
      </div>
      <button type="button" class="quiet-action toggle" aria-pressed={showTrend}
        onclick={() => { showTrend = !showTrend; }}>Trend line</button>
      <button type="button" class="quiet-action toggle" aria-pressed={showCumulative}
        onclick={() => { showCumulative = !showCumulative; }}>Cumulative line</button>
      {#if hasPriorData && (metric === 'credits' || metric === 'usd')}
        <button type="button" class="quiet-action toggle" aria-pressed={showPrior}
          onclick={() => { showPrior = !showPrior; }}>Prior period</button>
      {/if}
      <button type="button" class="quiet-action toggle" aria-pressed={showTable}
        onclick={() => { showTable = !showTable; }}>{showTable ? 'Chart' : 'Table'}</button>
      {#if !expanded && onExpand}
        <button type="button" class="quiet-action toggle" aria-label="Expand Spend & activity over time"
          onclick={onExpand}>Expand</button>
      {/if}
    </div>
  </header>

  {#if buckets.length === 0 || !hasData}
    <p class="empty">No time-bucketed activity recorded in this period.</p>
  {:else if showTable}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <div class="table-wrap" tabindex="0" role="region" aria-label="Timeline activity table" use:keyboardScroll>
      <table data-numeric>
        <thead>
          <tr>
            <th scope="col">Bucket</th>
            {#each series as item (item.id)}<th scope="col">{item.label}</th>{/each}
            <th scope="col">Total</th>
            <th scope="col">Runs</th>
            <th scope="col">Sessions</th>
          </tr>
        </thead>
        <tbody>
          {#each chartRows as row (row.bucket.id)}
            <tr>
              <th scope="row">
                <button type="button" class="row-action" class:selected={isBucketSelected(row.bucket)}
                  aria-pressed={isBucketSelected(row.bucket)}
                  onclick={() => clickBucket(row.bucket)}>
                  {row.bucket.label}{#if row.bucket.partial} <span class="muted">(partial)</span>{/if}
                </button>
              </th>
              {#each row.segs as seg (seg.id)}
                <td>{formatMetricCompact(metric, seg.entry)}</td>
              {/each}
              <td><strong>{formatMetricCompact(metric, row.visible)}</strong></td>
              <td>{row.bucket.runs}</td>
              <td>{row.visible.sessions}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else}
    <div class="chart-wrap">
      <svg class="timeline-svg" viewBox={`0 0 ${W} ${H}`} role="group" aria-label="Spend and activity timeline chart">
        <defs>
          <pattern id={`${uid}-hatch`} width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <rect width="7" height="7" fill="#7c74d6" opacity="0.32" />
            <line x1="0" y1="0" x2="0" y2="7" stroke="#413a9d" stroke-width="2.4" />
          </pattern>
        </defs>

        {#each yTicks as tick (tick.y)}
          <line x1={padL} y1={tick.y} x2={W - padR} y2={tick.y} class="grid-line" />
          <text x={padL - 8} y={tick.y + 4} text-anchor="end" class="axis-tick" data-numeric>{formatTick(tick.barVal)}</text>
          {#if showCumulative}
            <text x={W - padR + 8} y={tick.y + 4} text-anchor="start" class="axis-tick" data-numeric>{formatTick(tick.cumVal)}</text>
          {/if}
        {/each}

        {#each chartRows as row, idx (row.bucket.id)}
          {@const bx = xBand(row.bucket.id) ?? padL}
          {@const cx = bx + xBand.bandwidth() / 2}
          {@const x = cx - barWidth / 2}
          {@const daySelected = isBucketSelected(row.bucket)}
          {@const activeSegs = row.segs.filter((seg) => seg.value > 0)}
          {@const groupBarW = activeSegs.length > 0 ? Math.max(5, Math.min(22, (xBand.bandwidth() - (activeSegs.length - 1) * 2) / activeSegs.length)) : barWidth}
          {@const groupTotalW = activeSegs.length * groupBarW + Math.max(0, activeSegs.length - 1) * 2}
          {@const groupStartX = cx - groupTotalW / 2}
          {@const renderedSegments = groupedMode
            ? activeSegs.map((seg, segIdx) => {
              const y1 = Math.max(padT, yBar(seg.value));
              return {
                seg,
                x: groupStartX + segIdx * (groupBarW + 2),
                w: groupBarW,
                y: y1,
                h: Math.max(2, padT + plotH - y1),
              };
            })
            : row.segs.reduce<Array<{ seg: (typeof row.segs)[number]; x: number; w: number; y: number; h: number }>>((acc, seg) => {
              if (seg.value <= 0) return acc;
              const prevTop = acc.length === 0 ? 0 : acc.reduce((sum, item) => sum + item.seg.value, 0);
              const y0 = yBar(prevTop);
              const y1 = Math.max(padT, yBar(prevTop + seg.value));
              acc.push({ seg, x, w: barWidth, y: y1, h: Math.max(2, y0 - y1) });
              return acc;
            }, [])}

          {#if daySelected}
            <rect x={bx - 4} y={padT} width={xBand.bandwidth() + 8} height={plotH} rx="3" class="day-highlight" />
          {/if}

          {#if showPrior && row.priorVal > 0}
            {@const py = Math.max(padT, yBar(row.priorVal))}
            <rect x={x - 7} y={py} width="6" height={Math.max(2, padT + plotH - py)} rx="1.5" class="prior-bar" />
          {/if}

          {#each renderedSegments as item (item.seg.id)}
            {@const segSelected = daySelected ||
              (item.seg.dim === 'stage' && filter?.stage === item.seg.id) ||
              (item.seg.dim === 'model' && filter?.model === item.seg.id) ||
              (item.seg.dim === 'runtime' && filter?.workMode === item.seg.id)}
            <rect
              role="button"
              tabindex="0"
              aria-label={`Filter timeline ${row.bucket.label}, ${item.seg.label}: ${formatMetricCompact(metric, item.seg.entry)}`}
              aria-pressed={segSelected}
              class="bar-seg"
              class:selected={segSelected}
              class:dim={isDimmed(item.seg.dim, item.seg.id, row.bucket.id)}
              x={item.x}
              y={item.y}
              width={item.w}
              height={item.h}
              rx="1.5"
              fill={item.seg.hatch ? `url(#${uid}-hatch)` : item.seg.color}
              onclick={() => clickSegment(row.bucket, item.seg.dim, item.seg.id)}
              onkeydown={(event) => onKeyActivate(event, () => clickSegment(row.bucket, item.seg.dim, item.seg.id))}
              onmouseenter={(event) => {
                onHover({ dim: item.seg.dim, value: item.seg.id });
                tip = {
                  x: event.clientX,
                  y: event.clientY,
                  title: `${row.bucket.label} · ${item.seg.label}`,
                  rows: [
                    ['Segment', formatMetricCompact(metric, item.seg.entry)],
                    ['Bucket total', formatMetricCompact(metric, row.visible)],
                    ['Known credits', formatCredits(item.seg.entry.credits, item.seg.entry.unmeasuredSessions)],
                    ['Runs in bucket', String(row.bucket.runs)],
                  ],
                  note: 'Click to filter this bucket and segment',
                };
              }}
              onmousemove={(event) => { if (tip) tip = { ...tip, x: event.clientX, y: event.clientY }; }}
              onmouseleave={() => { onHover(null); tip = null; }}
            />
          {/each}

          {#if !groupedMode && row.visible.unmeasuredSessions > 0 && row.visualPeak > 0}
            <rect x={x} y={Math.max(padT - 4, yBar(row.visualPeak) - 5)} width={barWidth} height="4" rx="1" fill={`url(#${uid}-hatch)`} />
          {/if}

          {#if showLabelFor(idx)}
            <g
              role="button"
              tabindex="0"
              aria-label={`Filter timeline bucket ${row.bucket.label} (${row.bucket.runs} runs)`}
              aria-pressed={daySelected}
              class="bucket-tick"
              class:selected={daySelected}
              onclick={() => clickBucket(row.bucket)}
              onkeydown={(event) => onKeyActivate(event, () => clickBucket(row.bucket))}
            >
              <text x={cx} y={H - 14} text-anchor="middle" class="axis-label">{row.bucket.label}</text>
              <text x={cx} y={H - 2} text-anchor="middle" class="axis-sub" data-numeric>
                {row.bucket.shortLabel !== row.bucket.label ? `${row.bucket.shortLabel} · ` : ''}{row.bucket.runs}r
              </text>
            </g>
          {/if}
        {/each}

        {#if showTrend && trendPath}
          <path d={trendPath} class="trend-line" aria-hidden="true" />
        {/if}

        {#if showCumulative && cumulativePath}
          <path d={cumulativePath} class="cum-line" />
          {#each chartRows as row (row.bucket.id)}
            {@const cx = (xBand(row.bucket.id) ?? padL) + xBand.bandwidth() / 2}
            <circle cx={cx} cy={yCum(row.cumulative)} r="3.2" class="cum-dot" />
          {/each}
        {/if}

        {#if chartRows.length <= 14}
          {#each chartRows as row (row.bucket.id)}
            {#if row.total > 0}
              {@const cx = (xBand(row.bucket.id) ?? padL) + xBand.bandwidth() / 2}
              {@const ly = Math.max(12, yBar(row.visualPeak) - (!groupedMode && row.visible.unmeasuredSessions > 0 ? 9 : 6))}
              <text x={cx} y={ly} text-anchor="middle" class="bar-value" data-numeric>
                {formatMetricCompact(metric, { ...row.visible, unmeasuredSessions: 0 })}
              </text>
            {/if}
          {/each}
        {/if}
      </svg>

      {#if tip}
        <div class="viz-tip" style:left={`${Math.min(tip.x + 14, (typeof window !== 'undefined' ? window.innerWidth - 260 : tip.x))}px`}
          style:top={`${Math.max(8, tip.y - 12)}px`} role="status">
          <strong>{tip.title}</strong>
          {#each tip.rows as [k, v] (k)}
            <div class="tip-row"><span>{k}</span><span data-numeric>{v}</span></div>
          {/each}
          <small>{tip.note}</small>
        </div>
      {/if}
    </div>
  {/if}

  <footer class="panel-foot muted">
    <span class="legend">
      {#each series as item (item.id)}
        <span class="legend-item">
          <span class="swatch" class:hatch={item.hatch} style:background={item.hatch ? undefined : item.color}></span>
          {item.label}
        </span>
      {/each}
      {#if showTrend && trendPath}
        <span class="legend-item"><span class="swatch-trend"></span>Trend</span>
      {/if}
      {#if showCumulative}
        <span class="legend-item"><span class="swatch-line"></span>Cumulative</span>
      {/if}
    </span>
    <span>{groupedMode ? 'Grouped by non-exclusive run memberships per bucket' : 'Hatched cap indicates unmeasured sessions (lower bound)'}</span>
  </footer>
</section>

<style>
  .timeline-sheet { overflow: hidden; min-inline-size: 0; }
  .panel-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-3); min-block-size: 42px; padding: var(--space-3) var(--space-4); border-block-end: 1px solid var(--line); }
  .panel-head h2 { margin: 0; font-size: var(--text-section); line-height: 1.35; }
  .panel-head p { margin: 1px 0 0; font-size: var(--text-label); }
  .panel-controls { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .segmented { display: inline-flex; padding: 2px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--quiet); }
  .segmented button { min-block-size: var(--target); padding: 0 var(--space-2); border: 1px solid transparent; background: transparent; color: var(--muted); font-size: var(--text-label); }
  .segmented button[aria-pressed='true'] { border-color: var(--line); background: var(--surface); color: var(--action-hover); }
  .toggle { min-block-size: var(--target); padding: 0 var(--space-2); font-size: var(--text-label); }
  .toggle[aria-pressed='true'] { border-color: var(--action); background: var(--selection); color: var(--action-hover); }
  .chart-wrap { position: relative; padding: var(--space-3) var(--space-4); }
  .timeline-svg { display: block; inline-size: 100%; block-size: auto; overflow: hidden; }
  .grid-line { stroke: color-mix(in srgb, var(--line) 70%, transparent); stroke-width: 1; }
  .axis-tick { fill: var(--muted); font-size: var(--text-label); }
  .day-highlight { fill: var(--selection); }
  .prior-bar { fill: var(--line); }
  .bar-seg { stroke: var(--surface); stroke-width: 1; cursor: pointer; transition: opacity var(--motion), filter var(--motion); }
  .bar-seg:hover { filter: brightness(0.92); }
  .bar-seg.dim { opacity: 0.24; }
  .bar-seg.selected { stroke: var(--ink); stroke-width: 1.8; }
  .bar-seg:focus-visible { outline: 2px solid var(--link); outline-offset: 2px; }
  .bucket-tick { cursor: pointer; }
  .bucket-tick:focus-visible { outline: 2px solid var(--link); outline-offset: 2px; }
  .axis-label { fill: var(--ink); font-size: var(--text-label); font-weight: 600; }
  .bucket-tick.selected .axis-label { fill: var(--action); font-weight: 700; }
  .axis-sub { fill: var(--muted); font-size: var(--text-label); }
  .trend-line { fill: none; stroke: var(--chart-2); stroke-width: 2; stroke-dasharray: 5 4; stroke-linecap: round; pointer-events: none; }
  .cum-line { fill: none; stroke: var(--ink); stroke-width: 1.9; stroke-linejoin: round; stroke-linecap: round; pointer-events: none; }
  .cum-dot { fill: var(--surface); stroke: var(--ink); stroke-width: 1.8; pointer-events: none; }
  .bar-value { fill: var(--ink); stroke: var(--surface); stroke-width: 4; paint-order: stroke; stroke-linejoin: round; font-size: var(--text-label); font-weight: 650; pointer-events: none; }
  .panel-foot { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2) var(--space-4); padding: var(--space-2) var(--space-4); border-block-start: 1px solid var(--line); background: var(--quiet); font-size: var(--text-label); }
  .legend { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2) var(--space-3); }
  .legend-item { display: inline-flex; align-items: center; gap: 5px; }
  .swatch { display: inline-block; inline-size: 9px; block-size: 9px; border-radius: 2px; }
  .swatch.hatch { background: repeating-linear-gradient(135deg, var(--chart-3), var(--chart-3) 4px, color-mix(in srgb, var(--chart-3) 48%, var(--surface)) 4px, color-mix(in srgb, var(--chart-3) 48%, var(--surface)) 7px); }
  .swatch-trend { display: inline-block; inline-size: 14px; block-size: 0; border-top: 2px dashed var(--chart-2); }
  .swatch-line { display: inline-block; inline-size: 12px; block-size: 2px; background: var(--ink); }
  .empty { margin: 0; padding: var(--space-5); color: var(--muted); }
  .table-wrap { inline-size: 100%; overflow-x: auto; }
  table { inline-size: 100%; border-collapse: collapse; text-align: left; font-size: var(--text-label); }
  th, td { padding: var(--space-2) var(--space-3); border-block-start: 1px solid var(--line); white-space: nowrap; }
  thead th { border-block-start: 0; background: var(--quiet); color: var(--muted); font-weight: 650; }
  .row-action { min-block-size: var(--target); padding: 0; border: 0; background: transparent; color: var(--link); text-align: start; text-decoration: underline; text-underline-offset: .18em; }
  .row-action.selected { color: var(--action-hover); font-weight: 700; }
  .viz-tip { position: fixed; z-index: 60; pointer-events: none; min-inline-size: 180px; max-inline-size: 250px; padding: 8px 10px; border-radius: var(--radius); background: var(--ink); color: var(--surface); font-size: var(--text-label); box-shadow: 0 6px 20px rgba(36, 41, 73, 0.22); display: grid; gap: 3px; }
  .tip-row { display: flex; justify-content: space-between; gap: 12px; }
  .viz-tip small { color: #c7cbe3; font-size: var(--text-label); margin-top: 2px; }
</style>
