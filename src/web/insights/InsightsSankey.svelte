<script lang="ts">
  import {
    buildSankeyLayout,
    formatCredits,
    formatMetricCompact,
    stageColors,
    stageNames,
    type HoverTarget,
    type InsightsFilter,
    type InsightsMetric,
    type InsightsSummary,
  } from './insights-view.js';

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
  let showTable = $state(false);
  let tip = $state<{ x: number; y: number; title: string; rows: Array<[string, string]>; note: string } | null>(null);

  const W = $derived(expanded ? 960 : 560);
  const H = $derived(expanded ? 470 : 284);
  const margin = $derived(expanded
    ? { left: 168, right: 205, top: 22, bottom: 22 }
    : { left: 124, right: 142, top: 18, bottom: 18 });

  const layout = $derived(buildSankeyLayout(summary, metric, excludeUnknown, W, H, margin));

  // Keep stacked node labels readable without overlap when small models cluster near the top.
  const labelYMap = $derived.by(() => {
    const map = new Map<string, number>();
    if (!layout) return map;
    const minGap = expanded ? 30 : 25;
    for (const dim of ['stage', 'model'] as const) {
      const group = layout.nodes
        .filter((n) => n.dim === dim)
        .map((n) => ({ id: n.id, y: ((n.y0 ?? 0) + (n.y1 ?? 0)) / 2 }))
        .sort((a, b) => a.y - b.y);
      let cursor = margin.top + 8;
      for (const item of group) {
        const y = Math.max(cursor, item.y);
        item.y = y;
        cursor = y + minGap;
      }
      const maxY = H - margin.bottom - 8;
      if (group.length > 0 && group.at(-1)!.y > maxY) {
        let down = maxY;
        for (let i = group.length - 1; i >= 0; i--) {
          group[i]!.y = Math.min(group[i]!.y, down);
          down = group[i]!.y - minGap;
        }
      }
      for (const item of group) map.set(item.id, item.y);
    }
    return map;
  });

  const tableRows = $derived(
    summary.modelStages.filter((row) => !excludeUnknown || row.model !== 'Unknown'),
  );

  function isNodeDimmed(dim: 'stage' | 'model', key: string): boolean {
    if (!hover) return false;
    if (hover.dim !== dim) return false;
    return hover.value !== key;
  }

  function isLinkDimmed(stage: string, model: string): boolean {
    if (!hover) return false;
    if (hover.dim === 'stage') return hover.value !== stage;
    if (hover.dim === 'model') return hover.value !== model;
    return false;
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

<section class="sheet sankey-sheet" aria-labelledby={`${uid}-title`}>
  <header class="panel-head">
    <div>
      <h2 id={`${uid}-title`}>Pipeline flow: Stage to Model</h2>
      <p class="muted">Select a node or ribbon to trace and cross-filter stage and model spend.</p>
    </div>
    <div class="panel-controls">
      <button type="button" class="quiet-action toggle" aria-pressed={showTable}
        onclick={() => { showTable = !showTable; }}>{showTable ? 'Chart' : 'Table'}</button>
      {#if !expanded && onExpand}
        <button type="button" class="quiet-action toggle" aria-label="Expand Pipeline flow: Stage to Model"
          onclick={onExpand}>Expand</button>
      {/if}
    </div>
  </header>

  {#if !layout || tableRows.length === 0}
    <p class="empty">No stage-to-model flows recorded in this period.</p>
  {:else if showTable}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <div class="table-wrap" tabindex="0" role="region" aria-label="Stage to model flow table" use:keyboardScroll>
      <table data-numeric>
        <thead>
          <tr>
            <th scope="col">Stage</th>
            <th scope="col">Model</th>
            <th scope="col">AI credits</th>
            <th scope="col">Sessions</th>
            <th scope="col">Runs</th>
          </tr>
        </thead>
        <tbody>
          {#each tableRows as row (`${row.stage}:${row.model}`)}
            {@const stageLabel = stageNames[row.stage] ?? row.stage}
            <tr>
              <th scope="row">
                <button type="button" class="row-action"
                  onclick={() => onSelect({ stage: row.stage, model: row.model })}>
                  {stageLabel}
                </button>
              </th>
              <td>{row.model}</td>
              <td>{formatCredits(row.credits, row.unmeasuredSessions)}</td>
              <td>{row.sessions}</td>
              <td>{row.runs}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else}
    <div class="chart-wrap">
      <svg class="sankey-svg" viewBox={`0 0 ${W} ${H}`} role="group" aria-label="Stage to model flow chart">
        <defs>
          <pattern id={`${uid}-hatch`} width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <rect width="8" height="8" fill="#7c74d6" opacity="0.24" />
            <line x1="0" y1="0" x2="0" y2="8" stroke="#7c74d6" stroke-width="2" opacity="0.52" />
          </pattern>
        </defs>

        {#each layout.links as link (`${link.stage}:${link.model}`)}
          {@const selected = filter?.stage === link.stage && filter?.model === link.model}
          {@const stageLabel = stageNames[link.stage] ?? link.stage}
          <path
            role="button"
            tabindex="0"
            aria-label={`Filter flow ${stageLabel} to ${link.model}: ${formatMetricCompact(metric, link)}`}
            aria-pressed={selected}
            class="ribbon"
            class:selected
            class:dim={isLinkDimmed(link.stage, link.model)}
            d={link.path}
            stroke={link.isUnknown ? `url(#${uid}-hatch)` : (stageColors[link.stage] ?? '#413a9d')}
            stroke-opacity={link.isUnknown ? 0.95 : 0.34}
            stroke-width={Math.max(2, link.width ?? 2)}
            onclick={() => onSelect({ stage: link.stage, model: link.model })}
            onkeydown={(event) => onKeyActivate(event, () => onSelect({ stage: link.stage, model: link.model }))}
            onmouseenter={(event) => {
              onHover({ dim: 'stage', value: link.stage });
              tip = {
                x: event.clientX,
                y: event.clientY,
                title: `${stageLabel} → ${link.model}`,
                rows: [
                  ['AI credits', formatCredits(link.credits, link.unmeasuredSessions)],
                  ['Sessions', String(link.sessions)],
                  ['Runs', String(link.runs)],
                ],
                note: 'Click ribbon to filter both stage and model',
              };
            }}
            onmousemove={(event) => { if (tip) tip = { ...tip, x: event.clientX, y: event.clientY }; }}
            onmouseleave={() => { onHover(null); tip = null; }}
          />
        {/each}

        {#each layout.nodes as node (node.id)}
          {@const x0 = node.x0 ?? 0}
          {@const x1 = node.x1 ?? 14}
          {@const y0 = node.y0 ?? 0}
          {@const y1 = node.y1 ?? 14}
          {@const nh = Math.max(8, y1 - y0)}
          {@const midY = labelYMap.get(node.id) ?? (y0 + nh / 2)}
          {@const isLeft = node.dim === 'stage'}
          {@const maxChars = expanded ? 28 : 19}
          {@const selected = isLeft ? filter?.stage === node.key : filter?.model === node.key}
          {@const nodeFilter: InsightsFilter = isLeft ? { stage: node.key } : { model: node.key }}
          <g
            role="button"
            tabindex="0"
            aria-label={`Filter ${node.dim} ${node.label}: ${formatMetricCompact(metric, node)}`}
            aria-pressed={selected}
            class="node"
            class:selected
            class:dim={isNodeDimmed(node.dim, node.key)}
            onclick={() => onSelect(nodeFilter)}
            onkeydown={(event) => onKeyActivate(event, () => onSelect(nodeFilter))}
            onmouseenter={(event) => {
              onHover({ dim: node.dim, value: node.key });
              tip = {
                x: event.clientX,
                y: event.clientY,
                title: node.label,
                rows: [
                  ['AI credits', formatCredits(node.credits, node.unmeasuredSessions)],
                  ['Sessions', String(node.sessions)],
                  ['Runs', String(node.runs)],
                ],
                note: `Click node to filter by ${node.dim}`,
              };
            }}
            onmousemove={(event) => { if (tip) tip = { ...tip, x: event.clientX, y: event.clientY }; }}
            onmouseleave={() => { onHover(null); tip = null; }}
          >
            <rect
              x={x0}
              y={y0}
              width={Math.max(10, x1 - x0)}
              height={nh}
              rx="2"
              fill={node.isUnknown ? `url(#${uid}-hatch)` : node.color}
              stroke={selected ? '#242949' : node.color}
              stroke-width={selected ? 2 : 1}
            />
            <text
              x={isLeft ? x0 - 8 : x1 + 8}
              y={midY - 2}
              text-anchor={isLeft ? 'end' : 'start'}
              class="node-label"
            >{node.label.length > maxChars ? `${node.label.slice(0, maxChars - 1)}…` : node.label}</text>
            <text
              x={isLeft ? x0 - 8 : x1 + 8}
              y={midY + 10}
              text-anchor={isLeft ? 'end' : 'start'}
              class="node-sub"
              data-numeric
            >{metric === 'runs' ? `${node.runs} ${node.runs === 1 ? 'run' : 'runs'}` : `${formatMetricCompact(metric, node)} · ${node.runs}r`}</text>
          </g>
        {/each}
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
    <span>Left = pipeline stage · Right = model attribution</span>
    <span>{layout?.basis === 'credits' ? 'Sized by known credits' : layout?.basis === 'sessions' ? 'Sized by sessions' : 'Sized by runs'}</span>
  </footer>
</section>

<style>
  .sankey-sheet { overflow: hidden; min-inline-size: 0; display: flex; flex-direction: column; }
  .panel-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-3); min-block-size: 42px; padding: var(--space-3) var(--space-4); border-block-end: 1px solid var(--line); }
  .panel-head h2 { margin: 0; font-size: var(--text-section); line-height: 1.35; }
  .panel-head p { margin: 1px 0 0; font-size: var(--text-label); }
  .panel-controls { display: flex; align-items: center; gap: var(--space-2); }
  .toggle { min-block-size: var(--target); padding: 0 var(--space-2); font-size: var(--text-label); }
  .toggle[aria-pressed='true'] { border-color: var(--action); background: var(--selection); color: var(--action-hover); }
  .chart-wrap { position: relative; padding: var(--space-3) var(--space-4); flex: 1; display: grid; align-items: center; }
  .sankey-svg { display: block; inline-size: 100%; block-size: auto; overflow: visible; }
  .ribbon { fill: none; cursor: pointer; transition: stroke-opacity var(--motion), opacity var(--motion); }
  .ribbon:hover { stroke-opacity: 0.72; }
  .ribbon.selected { stroke-opacity: 0.85; }
  .ribbon.dim { opacity: 0.16; }
  .ribbon:focus-visible { outline: 2px solid var(--link); outline-offset: 2px; }
  .node { cursor: pointer; transition: opacity var(--motion); }
  .node.dim { opacity: 0.28; }
  .node:focus-visible { outline: 2px solid var(--link); outline-offset: 2px; }
  .node-label { fill: var(--ink); font-size: var(--text-label); font-weight: 650; }
  .node-sub { fill: var(--muted); font-size: var(--text-label); }
  .panel-foot { display: flex; flex-wrap: wrap; justify-content: space-between; gap: var(--space-2) var(--space-4); padding: var(--space-2) var(--space-4); border-block-start: 1px solid var(--line); background: var(--quiet); font-size: var(--text-label); margin-top: auto; }
  .empty { margin: 0; padding: var(--space-5); color: var(--muted); }
  .table-wrap { inline-size: 100%; overflow-x: auto; }
  table { inline-size: 100%; border-collapse: collapse; text-align: left; font-size: var(--text-label); }
  th, td { padding: var(--space-2) var(--space-3); border-block-start: 1px solid var(--line); white-space: nowrap; }
  thead th { border-block-start: 0; background: var(--quiet); color: var(--muted); font-weight: 650; }
  .row-action { min-block-size: var(--target); padding: 0; border: 0; background: transparent; color: var(--link); text-align: start; text-decoration: underline; text-underline-offset: .18em; }
  .viz-tip { position: fixed; z-index: 60; pointer-events: none; min-inline-size: 170px; max-inline-size: 250px; padding: 8px 10px; border-radius: var(--radius); background: var(--ink); color: var(--surface); font-size: var(--text-label); box-shadow: 0 6px 20px rgba(36, 41, 73, 0.22); display: grid; gap: 3px; }
  .tip-row { display: flex; justify-content: space-between; gap: 12px; }
  .viz-tip small { color: #c7cbe3; font-size: var(--text-label); margin-top: 2px; }
</style>
