<script lang="ts">
  import {
    boundedRatio,
    formatCredits,
    formatCreditsCompact,
    formatValueCompact,
    outcomeTone,
    type InsightsFilter,
    type InsightsRunPoint,
    type InsightsSummary,
  } from './insights-view.js';

  const {
    summary,
    filter,
    onSelect,
    onInspectRun,
    expanded = false,
    onExpand,
  }: {
    summary: InsightsSummary;
    filter: InsightsFilter | null;
    onSelect: (next: InsightsFilter) => void;
    onInspectRun: (run: InsightsRunPoint) => void;
    expanded?: boolean;
    onExpand?: () => void;
  } = $props();

  const uid = $props.id();
  let showDots = $state(true);
  let showTable = $state(false);
  let tip = $state<{ x: number; y: number; title: string; rows: Array<[string, string]>; note: string } | null>(null);

  const maxBucketRuns = $derived(Math.max(1, ...summary.costBuckets.map(({ runs }) => runs)));
  const runPoints = $derived(summary.distribution?.runPoints ?? []);
  const median = $derived(summary.distribution?.medianCredits ?? null);
  const p90 = $derived(summary.distribution?.p90Credits ?? null);

  function dotsFor(bucketId: string): InsightsRunPoint[] {
    return runPoints.filter((point) => point.bucketId === bucketId).slice(0, expanded ? 48 : 24);
  }

  function dotColor(point: InsightsRunPoint): string {
    const tone = outcomeTone(point.state);
    if (tone.pill === 'amber') return '#c27a1a';
    if (tone.pill === 'red') return '#bc2634';
    return '#413a9d';
  }

  function isSelected(bucketId: string): boolean {
    return filter?.bucket === bucketId;
  }

  function onKeyActivate(event: KeyboardEvent, action: () => void): void {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      action();
    }
  }
</script>

<section class="sheet dist-sheet" class:expanded aria-labelledby={`${uid}-title`}>
  <header class="panel-head">
    <div>
      <h2 id={`${uid}-title`}>AI credits per run</h2>
      <p class="muted">Runs grouped by known lower bound{runPoints.length > 0 ? ' with clickable run dots' : ''}.</p>
    </div>
    <div class="panel-controls">
      {#if runPoints.length > 0}
        <button type="button" class="quiet-action toggle" aria-pressed={showDots}
          onclick={() => { showDots = !showDots; }}>Run dots</button>
      {/if}
      <button type="button" class="quiet-action toggle" aria-pressed={showTable}
        onclick={() => { showTable = !showTable; }}>{showTable ? 'Chart' : 'Table'}</button>
      {#if !expanded && onExpand}
        <button type="button" class="quiet-action toggle" aria-label="Expand AI credits per run"
          onclick={onExpand}>Expand</button>
      {/if}
    </div>
  </header>

  {#if showTable}
    <div class="table-wrap" role="region" aria-label="AI credits per run table">
      <table data-numeric>
        <thead>
          <tr><th scope="col">Cost band</th><th scope="col">Runs</th><th scope="col">AI credits</th></tr>
        </thead>
        <tbody>
          {#each summary.costBuckets as bucket (bucket.id)}
            <tr>
              <th scope="row">
                <button type="button" class="row-action" class:selected={isSelected(bucket.id)}
                  aria-label={`Drill into ${bucket.label}`} aria-pressed={isSelected(bucket.id)}
                  onclick={() => onSelect({ bucket: bucket.id })}>
                  {bucket.label}
                </button>
              </th>
              <td>{bucket.runs}</td>
              <td>{formatCredits(bucket.credits, bucket.runs > 0 ? null : 0)}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else}
    <div class="cost-chart" role="group" aria-label="AI credits per run distribution">
      {#each summary.costBuckets as bucket (bucket.id)}
        {@const points = showDots ? dotsFor(bucket.id) : []}
        {@const selected = isSelected(bucket.id)}
        {@const rawPct = boundedRatio(bucket.runs, maxBucketRuns) * 100}
        {@const barPct = bucket.runs > 0 ? Math.max(points.length > 0 ? 22 : 6, rawPct) : 0}
        <div class="cost-column-wrap" class:selected>
          <button
            type="button"
            class="cost-column"
            class:selected
            aria-label={`Drill into ${bucket.label}`}
            aria-pressed={selected}
            title={`${bucket.label}: ${bucket.runs} runs, ${formatCredits(bucket.credits, bucket.runs > 0 ? null : 0)} AI credits`}
            onclick={() => onSelect({ bucket: bucket.id })}
          >
            <span class="cost-value" data-numeric>{bucket.runs}</span>
            <span class="cost-column-track" aria-hidden="true">
              <span class="cost-bar" class:muted-fill={points.length > 0} style:height={`${barPct}%`}></span>
            </span>
            <span class="cost-label">{bucket.label}</span>
            <small data-numeric>{formatCreditsCompact(bucket.credits, bucket.runs > 0 ? null : 0)}</small>
          </button>

          {#if points.length > 0}
            <div class="bar-dot-stage" aria-hidden="false">
              <div class="dot-capsule" style:height={`${barPct}%`} aria-label={`Individual runs in ${bucket.label}`}>
                {#each points as point (point.runId)}
                  <button
                    type="button"
                    class="run-dot"
                    style:background={dotColor(point)}
                    aria-label={`Inspect run ${point.title || point.workItemKey} (${formatCreditsCompact(point.credits, point.unmeasuredSessions)} AI credits)`}
                    onclick={(event) => { event.stopPropagation(); onInspectRun(point); }}
                    onkeydown={(event) => onKeyActivate(event, () => onInspectRun(point))}
                    onmouseenter={(event) => {
                      tip = {
                        x: event.clientX,
                        y: event.clientY,
                        title: `#${point.workItemKey} · ${point.title || point.workItemKey}`,
                        rows: [
                          ['AI credits', formatCredits(point.credits, point.unmeasuredSessions)],
                          ['Sessions', String(point.sessions)],
                          ['State', outcomeTone(point.state).label],
                          ['Repository', point.repoName],
                        ],
                        note: 'Select to inspect this run in the evidence grid',
                      };
                    }}
                    onmousemove={(event) => { if (tip) tip = { ...tip, x: event.clientX, y: event.clientY }; }}
                    onmouseleave={() => { tip = null; }}
                  ></button>
                {/each}
              </div>
            </div>
          {/if}
        </div>
      {/each}
    </div>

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
  {/if}

  <footer class="panel-foot muted">
    <span data-numeric>
      {#if median !== null || p90 !== null}
        Median {formatValueCompact(median)} · p90 {formatValueCompact(p90)} cr
      {:else}
        Unmeasured runs are excluded; partly measured runs use known lower bound.
      {/if}
    </span>
    {#if median !== null || p90 !== null}
      <span>Partly measured runs use lower bound</span>
    {/if}
  </footer>
</section>

<style>
  .dist-sheet { overflow: hidden; min-inline-size: 0; display: flex; flex-direction: column; }
  .panel-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-3); min-block-size: 42px; padding: var(--space-3) var(--space-4); border-block-end: 1px solid var(--line); }
  .panel-head h2 { margin: 0; font-size: var(--text-section); line-height: 1.35; }
  .panel-head p { margin: 1px 0 0; font-size: var(--text-label); }
  .panel-controls { display: flex; align-items: center; gap: var(--space-2); }
  .toggle { min-block-size: var(--target); padding: 0 var(--space-2); font-size: var(--text-label); }
  .toggle[aria-pressed='true'] { border-color: var(--action); background: var(--selection); color: var(--action-hover); }
  .cost-chart { --bar-track-h: 108px; --bar-w: min(56px, 82%); display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: var(--space-2); min-block-size: 214px; padding: var(--space-4); flex: 1; }
  .dist-sheet.expanded .cost-chart { --bar-track-h: 240px; --bar-w: min(116px, 78%); min-block-size: 340px; gap: var(--space-4); }
  .cost-column-wrap { position: relative; min-inline-size: 0; }
  .cost-column { display: grid; grid-template-rows: 18px var(--bar-track-h) auto auto; justify-items: center; gap: var(--space-1); inline-size: 100%; min-inline-size: 0; min-block-size: calc(var(--bar-track-h) + 68px); padding: var(--space-2) var(--space-1); border: 1px solid transparent; background: transparent; }
  .cost-column:hover { border-color: var(--line); background: var(--quiet); }
  .cost-column.selected { outline: 1px solid var(--action); outline-offset: -1px; background-color: var(--selection); }
  .cost-column.selected:focus-visible { position: relative; z-index: 2; outline: 2px solid var(--link); outline-offset: 2px; }
  .cost-value { font-weight: 700; }
  .cost-column-track { display: flex; align-items: end; justify-content: center; inline-size: 100%; block-size: var(--bar-track-h); border-block-end: 1px solid var(--line); }
  .cost-bar { inline-size: var(--bar-w); min-block-size: 3px; background: var(--chart-1); border-radius: 2px 2px 0 0; }
  .cost-bar.muted-fill { background: color-mix(in srgb, var(--chart-1) 20%, var(--surface)); border: 1px solid var(--chart-1); border-block-end: 0; }
  .cost-label { color: var(--ink); font-size: var(--text-label); line-height: 1.3; text-align: center; overflow-wrap: anywhere; }
  .cost-column small { color: var(--muted); font-size: var(--text-label); }
  .bar-dot-stage {
    position: absolute;
    inset-inline: var(--space-1);
    inset-block-start: calc(var(--space-2) + 18px + var(--space-1));
    block-size: var(--bar-track-h);
    display: flex;
    align-items: flex-end;
    justify-content: center;
    pointer-events: none;
  }
  .dot-capsule {
    inline-size: var(--bar-w);
    box-sizing: border-box;
    padding: 4px 3px 3px;
    display: flex;
    flex-wrap: wrap-reverse;
    align-content: flex-start;
    justify-content: center;
    gap: 2.5px;
    overflow: hidden;
    pointer-events: none;
  }
  .dist-sheet.expanded .dot-capsule { padding: 6px 5px; gap: 4px; }
  .run-dot { pointer-events: auto; inline-size: 7.5px; block-size: 7.5px; min-height: 0; padding: 0; border-radius: 99px; border: 1px solid var(--surface); cursor: pointer; flex: none; }
  .dist-sheet.expanded .run-dot { inline-size: 11px; block-size: 11px; border-width: 1.5px; }
  .run-dot:hover { transform: scale(1.28); }
  .panel-foot { display: flex; flex-wrap: wrap; justify-content: space-between; gap: var(--space-2) var(--space-4); padding: var(--space-2) var(--space-4); border-block-start: 1px solid var(--line); background: var(--quiet); font-size: var(--text-label); margin-top: auto; }
  .table-wrap { inline-size: 100%; overflow-x: auto; }
  table { inline-size: 100%; border-collapse: collapse; text-align: left; font-size: var(--text-label); }
  th, td { padding: var(--space-2) var(--space-3); border-block-start: 1px solid var(--line); white-space: nowrap; }
  thead th { border-block-start: 0; background: var(--quiet); color: var(--muted); font-weight: 650; }
  .row-action { min-block-size: var(--target); padding: 0; border: 0; background: transparent; color: var(--link); text-align: start; text-decoration: underline; text-underline-offset: .18em; }
  .viz-tip { position: fixed; z-index: 60; pointer-events: none; min-inline-size: 180px; max-inline-size: 260px; padding: 8px 10px; border-radius: var(--radius); background: var(--ink); color: var(--surface); font-size: var(--text-label); box-shadow: 0 6px 20px rgba(36, 41, 73, 0.22); display: grid; gap: 3px; }
  .tip-row { display: flex; justify-content: space-between; gap: 12px; }
  .viz-tip small { color: #c7cbe3; font-size: var(--text-label); margin-top: 2px; }
</style>
