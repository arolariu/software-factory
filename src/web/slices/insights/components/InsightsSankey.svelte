<script lang="ts">
  import { MODEL_PROVIDERS } from '../../../../shared/slices/insights/constants.js';
  import type { InsightsDto } from '../../../../shared/slices/insights/schemas.js';
  import { keyboardScroll } from '../../../shell/ui/keys.js';
  import { tooltip } from '../../../shell/ui/tooltip.svelte.js';
  import { PROVIDER_DISPLAY_NAMES, STAGE_COLORS, STAGE_DISPLAY_NAMES } from '../constants.js';
  import { usageTooltip } from '../usage-tooltip.js';
  import {
    buildSankeyLayout,
    providerFlows,
    formatCredits,
    formatMetricCompact,
    type HoverTarget,
    type InsightsFilter,
    type InsightsMetric,
  } from '../model.js';

  let {
    grouped = $bindable(),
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
    grouped: boolean;
    summary: InsightsDto;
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
  const canGroup = $derived(metric === 'credits' || metric === 'usd');
  const providers = $derived(canGroup && grouped);
  const dimension = $derived(providers ? 'Provider' : 'Model');
  const provider = (label: string) => MODEL_PROVIDERS.find((id) => PROVIDER_DISPLAY_NAMES[id] === label)!;
  const destination = $derived(providers ? PROVIDER_DISPLAY_NAMES[filter?.provider ?? ''] : filter?.model);
  function selectTarget(label: string): InsightsFilter {
    return providers ? { provider: provider(label) } : { model: label };
  }

  let width = $state(560);
  const W = $derived(expanded ? 960 : Math.max(370, width - 24));
  const margin = $derived(expanded
    ? { left: 168, right: 205, top: 22, bottom: 22 }
    : { left: Math.min(124, W * .26), right: Math.min(142, W * .31), top: 18, bottom: 18 });

  const tableRows = $derived((providers ? providerFlows(summary.modelStages) : summary.modelStages)
    .filter((row) => !excludeUnknown || row.model !== 'Unknown'));
  const H = $derived(Math.max(expanded ? 470 : 284, 54 + new Set(tableRows.map((row) => row.model)).size * 28));
  const layout = $derived(buildSankeyLayout({ modelStages: tableRows }, metric, false, W, H, margin));
  const stages = $derived(excludeUnknown ? summary.attributedStages : summary.stages);
  const total = $derived(tableRows.reduce((sum, row) => sum + (row.credits ?? 0), 0));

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

  function flowTip(title: string, row?: Pick<typeof tableRows[number], 'credits' | 'sessions' | 'runs' | 'unmeasuredSessions'>) {
    const share = row && row.credits !== null && total > 0 ? `Share of measured: ${(row.credits * 100 / total).toFixed(1)}%` : '';
    // Provider flows aggregate overlapping memberships and only flag incomplete measurements.
    return usageTooltip(title, providers && row
      ? { credits: row.credits, unmeasuredSessions: row.unmeasuredSessions ? null : 0 } : row, share);
  }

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

</script>

<section class="sheet sankey-sheet" bind:clientWidth={width} aria-labelledby={`${uid}-title`}>
  <header class="panel-head">
    <div>
      <h2 id={`${uid}-title`}>{`Pipeline flow: Stage to ${dimension}`}</h2>
      <p class="muted">Select a stage, {dimension.toLowerCase()} or ribbon to inspect matching runs.</p>
    </div>
    <div class="panel-controls">
      <button type="button" class="toggle" aria-pressed={providers} disabled={!canGroup}
        title={canGroup ? 'Group measured credits by provider' : 'Use credits or USD to group by provider'} onclick={() => { grouped = true; }}>Providers</button>
      <button type="button" class="toggle" aria-pressed={!providers} onclick={() => { grouped = false; }}>Model detail</button>
      <button type="button" class="quiet-action toggle" aria-pressed={showTable}
        onclick={() => { showTable = !showTable; }}>{showTable ? 'Chart' : 'Table'}</button>
      {#if !expanded && onExpand}
        <button type="button" class="quiet-action toggle" aria-label={`Expand Pipeline flow: Stage to ${dimension}`}
          onclick={onExpand}>Expand</button>
      {/if}
    </div>
  </header>

  {#if !tableRows.length}
    <p class="empty">No stage-to-model flows recorded in this period.</p>
  {:else if showTable}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <div class="table-wrap" tabindex="0" role="region" aria-label={`Stage to ${dimension.toLowerCase()} flow table`} use:keyboardScroll>
      <table data-numeric>
        <thead>
          <tr>
            <th scope="col">Stage</th>
            <th scope="col">{dimension}</th>
            <th scope="col">AI credits</th>
            {#if !providers}<th scope="col">Sessions</th><th scope="col">Runs</th>{/if}
          </tr>
        </thead>
        <tbody>
          {#each tableRows as row (`${row.stage}:${row.model}`)}
            {@const stageLabel = STAGE_DISPLAY_NAMES[row.stage] ?? row.stage}
            <tr>
              <th scope="row">
                <button type="button" class="row-action"
                  onclick={() => onSelect({ stage: row.stage, ...selectTarget(row.model) })}>
                  {stageLabel}
                </button>
              </th>
              <td>{row.model}</td>
              <td>{formatCredits(row.credits, row.unmeasuredSessions)}</td>
              {#if !providers}<td>{row.sessions}</td><td>{row.runs}</td>{/if}
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else if !layout}
    <p class="empty">No positive amounts to draw. Use Table for exact values.</p>
  {:else}
    <div class="chart-wrap">
      <svg class="sankey-svg" viewBox={`0 0 ${W} ${H}`} role="group" aria-label={`Stage to ${dimension.toLowerCase()} flow chart`}>
        <defs>
          <pattern id={`${uid}-hatch`} width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <rect width="8" height="8" fill="#7c74d6" opacity="0.24" />
            <line x1="0" y1="0" x2="0" y2="8" stroke="#7c74d6" stroke-width="2" opacity="0.52" />
          </pattern>
        </defs>

        {#each layout.links as link (`${link.stage}:${link.model}`)}
          {@const selected = filter?.stage === link.stage && destination === link.model}
          {@const linkFilter = { stage: link.stage, ...selectTarget(link.model) }}
          {@const stageLabel = STAGE_DISPLAY_NAMES[link.stage] ?? link.stage}
          <path
            role="button"
            tabindex="0"
            aria-label={`Filter flow ${stageLabel} to ${link.model}: ${formatMetricCompact(metric, link)}`}
            aria-pressed={selected}
            class="ribbon"
            class:selected
            class:dim={isLinkDimmed(link.stage, link.model)}
            d={link.path}
            stroke={link.isUnknown ? `url(#${uid}-hatch)` : (STAGE_COLORS[link.stage] ?? '#413a9d')}
            stroke-opacity={link.isUnknown ? 0.95 : 0.34}
            stroke-width={Math.max(2, link.width ?? 2)}
            onclick={() => onSelect(linkFilter)}
            onkeydown={(event) => onKeyActivate(event, () => onSelect(linkFilter))}
            {@attach tooltip(() => flowTip(`${stageLabel} → ${link.model}`, link))}
            onmouseenter={() => onHover({ dim: 'stage', value: link.stage })}
            onmouseleave={() => onHover(null)}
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
          {@const counts = providers ? node : isLeft
            ? stages?.find((row) => row.stage === node.key)
            : summary.models.find((row) => row.model === node.key)}
          {@const amount = counts ? formatMetricCompact(metric, counts) : 'Not reported'}
          {@const maxChars = expanded ? 28 : 19}
          {@const selected = isLeft ? filter?.stage === node.key : destination === node.key}
          {@const nodeFilter: InsightsFilter = isLeft ? { stage: node.key } : selectTarget(node.key)}
          <g
            role="button"
            tabindex="0"
            aria-label={`Filter ${isLeft ? 'stage' : dimension.toLowerCase()} ${node.label}: ${amount}`}
            aria-pressed={selected}
            class="node"
            class:selected
            class:dim={isNodeDimmed(node.dim, node.key)}
            onclick={() => onSelect(nodeFilter)}
            onkeydown={(event) => onKeyActivate(event, () => onSelect(nodeFilter))}
            {@attach tooltip(() => flowTip(node.label, counts))}
            onmouseenter={() => onHover({ dim: node.dim, value: node.key })}
            onmouseleave={() => onHover(null)}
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
            >{providers || !counts ? amount : metric === 'runs' ? `${counts.runs} ${counts.runs === 1 ? 'run' : 'runs'}` : `${amount} · ${counts.runs}r`}</text>
          </g>
        {/each}
      </svg>

    </div>
  {/if}

  <footer class="panel-foot muted">
    <span>Left = pipeline stage · Right = {dimension.toLowerCase()} attribution</span>
    <span>{layout?.basis === 'credits' ? 'Sized by known credits' : layout?.basis === 'sessions' ? 'Sized by sessions' : 'Runs per ribbon · a run can appear on several ribbons'}</span>
  </footer>
</section>

<style>
  .sankey-sheet { overflow: hidden; min-inline-size: 0; display: flex; flex-direction: column; }
  .panel-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-3); min-block-size: 42px; padding: var(--space-3) var(--space-4); border-block-end: 1px solid var(--line); }
  .panel-head h2 { margin: 0; font-size: var(--text-section); line-height: 1.35; }
  .panel-head p { margin: 1px 0 0; font-size: var(--text-label); }
  .panel-controls { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .toggle[aria-pressed='true'] { background: var(--selection); color: var(--action-hover); border-color: var(--action); }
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
</style>
