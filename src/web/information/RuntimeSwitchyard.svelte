<script lang="ts">
  import { onMount } from 'svelte';
  import { informationMapNodes, type InformationMapNode, type InformationRecordId } from './information-content.js';
  import {
    runtimeForRecord,
    switchyardNeighbor,
    type SwitchyardDirection,
  } from './information-model.js';
  import { runtimeInformation, type InformationRuntimeId } from './runtime-information.js';

  const {
    selectedRecord,
    onSelect,
  }: {
    selectedRecord: InformationRecordId;
    onSelect: (record: InformationRecordId) => void;
  } = $props();

  const selectedRuntime = $derived(runtimeForRecord(selectedRecord));
  let hoveredRuntime = $state<InformationRuntimeId | null>(null);
  let mapScroll = $state<HTMLDivElement | null>(null);
  let canScrollLeft = $state(false);
  let canScrollRight = $state(false);

  const runtimeNames: Readonly<Record<InformationRuntimeId, string>> = {
    github: 'GitHub-managed',
    factory: 'Factory-managed',
    byoc: 'BYOC',
  };

  const routeDefinitions: readonly {
    id: InformationRuntimeId;
    label: string;
    path: string;
  }[] = [
    { id: 'github', label: 'GitHub-managed route', path: 'M 90 150 H 276 L 340 58 H 960 L 1020 150 H 1110' },
    { id: 'factory', label: 'Factory-managed route', path: 'M 90 150 H 1110' },
    { id: 'byoc', label: 'BYOC route', path: 'M 90 150 H 276 L 340 242 H 960 L 1020 150 H 1110' },
  ];

  function nodeClasses(node: InformationMapNode): string {
    return [
      `node-${node.kind}`,
      `runtime-${node.runtime ?? 'none'}`,
      node.lanePosition === null ? '' : `lane-${node.lanePosition}`,
    ].filter(Boolean).join(' ');
  }

  function updateScrollCues(element: HTMLElement): void {
    const maxScroll = element.scrollWidth - element.clientWidth;
    canScrollLeft = element.scrollLeft > 4;
    canScrollRight = maxScroll - element.scrollLeft > 4;
  }

  function handleNodeKeydown(event: KeyboardEvent, node: InformationMapNode): void {
    if (
      event.key !== 'ArrowLeft'
      && event.key !== 'ArrowRight'
      && event.key !== 'ArrowUp'
      && event.key !== 'ArrowDown'
    ) return;

    const next = switchyardNeighbor(node.recordId, event.key as SwitchyardDirection);
    if (!next) return;
    event.preventDefault();
    onSelect(next);
    const nextButton = (event.currentTarget as HTMLElement)
      .closest('.map')
      ?.querySelector<HTMLButtonElement>(`button[data-record="${next}"]`);
    nextButton?.focus();
    nextButton?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  onMount(() => {
    const element = mapScroll!;
    updateScrollCues(element);
    const observer = new ResizeObserver(() => updateScrollCues(element));
    observer.observe(element);
    return () => observer.disconnect();
  });
</script>

<section id="runtime-switchyard" class="sheet switchyard" aria-label="Software Factory runtime switchyard">
  <header class="switchyard-header">
    <div>
      <h2>The runtime switchyard</h2>
      <p>Select a station to compare the three live run modes from issue to pull request.</p>
    </div>
    <div class="route-legend" aria-hidden="true">
      <span class="github" class:active={selectedRuntime === 'github'}>GitHub</span>
      <span class="factory" class:active={selectedRuntime === 'factory'}>Factory</span>
      <span class="byoc" class:active={selectedRuntime === 'byoc'}>{runtimeNames.byoc}</span>
    </div>
  </header>

  <div
    class="map-frame"
    data-scroll-left={canScrollLeft ? 'true' : 'false'}
    data-scroll-right={canScrollRight ? 'true' : 'false'}
  >
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <div
      class="map-scroll"
      tabindex="0"
      role="region"
      aria-label="Scrollable runtime route map"
      bind:this={mapScroll}
      onscroll={(event) => updateScrollCues(event.currentTarget)}
    >
      <div class="map">
        <span class="route-note owner-note">Owner intent</span>
        <span class="route-note contract-note">Runtime contract</span>
        <span class="route-note stages-note">Production stages</span>
        <span class="route-note evidence-note">Platform evidence</span>

        <svg class="routes" viewBox="0 0 1200 300" preserveAspectRatio="none" aria-hidden="true"
          data-focused={selectedRuntime !== null}>
          {#each routeDefinitions as route (route.id)}
            <path
              class={`route route-${route.id}`}
              data-runtime-route={route.id}
              data-active={selectedRuntime === route.id ? 'true' : 'false'}
              data-preview={hoveredRuntime === route.id && selectedRuntime !== route.id ? 'true' : 'false'}
              pathLength="100"
              vector-effect="non-scaling-stroke"
              d={route.path}
            >
              <title>{route.label}</title>
            </path>
          {/each}
        </svg>

        {#each informationMapNodes as node (node.id)}
          <button
            type="button"
            class={`map-node ${nodeClasses(node)}`}
            class:selected={selectedRecord === node.recordId}
            class:route-muted={selectedRuntime !== null && node.runtime !== null && node.runtime !== selectedRuntime && hoveredRuntime !== node.runtime}
            data-record={node.recordId}
            data-node-kind={node.kind}
            aria-label={node.accessibleLabel}
            aria-pressed={selectedRecord === node.recordId}
            onclick={() => onSelect(node.recordId)}
            onpointerenter={() => { hoveredRuntime = node.runtime; }}
            onpointerleave={() => { hoveredRuntime = null; }}
            onfocus={() => { hoveredRuntime = node.runtime; }}
            onblur={() => { hoveredRuntime = null; }}
            onkeydown={(event) => handleNodeKeydown(event, node)}
          >
            <span class="node-mark" aria-hidden="true"></span>
            <span class="node-label">{node.label}</span>
          </button>
        {/each}
      </div>
    </div>
  </div>

  <footer class="switchyard-footer">
    <span class="boundary-note">Events carry identifiers and normalized state—not prompts, transcripts or secrets.</span>
    <span class="switchyard-status" aria-live="polite">
      {#if selectedRuntime}
        Focused route: <strong>{runtimeNames[selectedRuntime]}</strong>
        {#if selectedRuntime === 'byoc'} · {runtimeInformation.byoc.repositorySupport}{/if}
      {:else}
        All three routes visible · Use arrow keys or click to inspect
      {/if}
    </span>
  </footer>
</section>

<style>
  .switchyard { overflow: hidden; }
  .switchyard-header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3) var(--space-4);
    min-block-size: 46px;
    padding: 9px var(--space-4);
    border-block-end: 1px solid var(--line);
    background: var(--chrome);
  }
  h2 { margin: 0; font-size: var(--text-section); line-height: 1.3; }
  .switchyard-header p { margin: 2px 0 0; color: var(--muted); font-size: var(--text-label); }
  .route-legend { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .route-legend span {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    padding: 2px var(--space-2);
    border: 1px solid transparent;
    border-radius: var(--radius);
    color: var(--muted);
    font-size: var(--text-label);
    font-weight: 500;
    transition: background-color var(--motion), border-color var(--motion), color var(--motion);
  }
  .route-legend span::before { content: ''; inline-size: 16px; block-size: 3px; border-radius: 99px; background: var(--action); }
  .route-legend .factory::before { background: var(--chart-3); }
  .route-legend .byoc::before { border-radius: 0; background: transparent; border-top: 2px dashed var(--slate-mark); }
  .route-legend span.active {
    border-color: color-mix(in srgb, var(--action) 35%, var(--line));
    background: var(--surface);
    color: var(--ink);
    font-weight: 650;
  }
  .map-frame {
    position: relative;
    background: var(--surface);
  }
  .map-frame::before,
  .map-frame::after {
    content: '';
    position: absolute;
    z-index: 4;
    inset-block: 0;
    inline-size: 28px;
    pointer-events: none;
    opacity: 0;
    transition: opacity var(--motion);
  }
  .map-frame::before {
    inset-inline-start: 0;
    background: linear-gradient(to right, color-mix(in srgb, var(--ink) 8%, transparent), transparent);
  }
  .map-frame::after {
    inset-inline-end: 0;
    background: linear-gradient(to left, color-mix(in srgb, var(--ink) 8%, transparent), transparent);
  }
  .map-frame[data-scroll-left='true']::before { opacity: 1; }
  .map-frame[data-scroll-right='true']::after { opacity: 1; }
  .map-scroll { max-inline-size: 100%; overflow-x: auto; }
  .map-scroll:focus-visible { outline-offset: -3px; }
  .map {
    position: relative;
    min-inline-size: 780px;
    block-size: 306px;
    background: var(--surface);
    isolation: isolate;
  }
  .routes {
    position: absolute;
    inset: 0;
    inline-size: 100%;
    block-size: 100%;
    overflow: visible;
    animation: sf-route-entry 780ms cubic-bezier(.16, 1, .3, 1) both;
  }
  .route {
    fill: none;
    stroke-width: 3;
    stroke-linecap: round;
    stroke-linejoin: round;
    stroke-dasharray: 100;
    stroke-dashoffset: 0;
    transition: opacity 200ms ease-out, stroke-width 160ms ease-out;
  }
  .route-github { stroke: var(--action); }
  .route-factory { stroke: var(--chart-3); }
  .route-byoc { stroke: var(--slate-mark); stroke-dasharray: 1.5 1.5; }
  .routes[data-focused='true'] .route[data-active='false'] { opacity: .16; }
  .routes[data-focused='true'] .route[data-preview='true'] { opacity: .58; stroke-width: 3.5; }
  .route[data-active='true'] {
    stroke-width: 4;
    animation: sf-route-trace 780ms cubic-bezier(.16, 1, .3, 1) both;
  }
  @keyframes sf-route-entry {
    from { clip-path: inset(0 100% 0 0); }
    to { clip-path: inset(0); }
  }
  @keyframes sf-route-trace {
    from { stroke-dashoffset: 100; }
    to { stroke-dashoffset: 0; }
  }
  .route-note {
    position: absolute;
    z-index: 1;
    inset-block-start: 10px;
    color: var(--muted);
    font-size: var(--text-label);
    font-weight: 600;
    letter-spacing: .04em;
    text-transform: uppercase;
    white-space: nowrap;
    pointer-events: none;
  }
  .owner-note { inset-inline-start: 16px; }
  .contract-note { inset-inline-start: 35.5%; transform: translateX(-50%); }
  .stages-note { inset-inline-start: 63.5%; transform: translateX(-50%); }
  .evidence-note { inset-inline-end: 16px; }
  .map-node {
    position: absolute;
    z-index: 2;
    display: grid;
    place-items: center;
    min-inline-size: 0;
    border: 0;
    color: var(--ink);
    transition: transform var(--motion), background-color var(--motion), border-color var(--motion), box-shadow var(--motion), opacity var(--motion);
  }
  .map-node.route-muted { opacity: .58; }
  .map-node.route-muted:hover,
  .map-node.route-muted:focus-visible { opacity: 1; }
  .map-node:focus-visible { z-index: 3; }
  .node-label { position: relative; z-index: 1; line-height: 1.24; }
  .node-origin, .node-destination, .node-runtime {
    padding: 6px 10px;
    border: 2px solid var(--action);
    border-radius: var(--radius);
    background: var(--surface);
    font-size: var(--text-label);
    font-weight: 650;
    text-align: center;
  }
  .node-origin {
    inset-inline-start: 7.5%;
    inset-block-start: 50%;
    inline-size: 102px;
    min-block-size: 44px;
    transform: translate(-50%, -50%);
  }
  .node-junction {
    inset-inline-start: 20%;
    inset-block-start: 50%;
    inline-size: 92px;
    block-size: 92px;
    padding: var(--space-2);
    border: 3.5px solid var(--action);
    border-radius: 99px;
    background: var(--rail);
    color: var(--action-hover);
    box-shadow: inset 0 0 0 6px var(--selection), 0 0 0 5px var(--surface);
    font-size: var(--text-label);
    font-weight: 700;
    text-align: center;
    transform: translate(-50%, -50%);
  }
  .node-destination {
    inset-inline-start: 92.5%;
    inset-block-start: 50%;
    inline-size: 112px;
    min-block-size: 46px;
    transform: translate(-50%, -50%);
    background: var(--action);
    color: var(--surface);
  }
  .node-destination:hover {
    background: var(--action-hover);
    color: var(--surface);
  }
  .node-runtime {
    inset-inline-start: 35.5%;
    inline-size: 122px;
    min-block-size: 34px;
    transform: translate(-50%, -50%);
  }
  .node-runtime.runtime-github { inset-block-start: 19.33%; }
  .node-runtime.runtime-factory { inset-block-start: 50%; border-color: var(--chart-3); }
  .node-runtime.runtime-byoc { inset-block-start: 80.67%; border-color: var(--blue-mark); }
  /* Anchor stage buttons by the center of their 18px circular station mark so every dot sits dead-center on its SVG line. */
  .node-stage {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 6px;
    inline-size: 108px;
    min-height: 0;
    padding: 0;
    transform: translate(-50%, -9px);
    background: transparent;
    font-size: var(--text-label);
    font-weight: 500;
    text-align: center;
  }
  .node-stage.lane-0 { inset-inline-start: 51%; }
  .node-stage.lane-1 { inset-inline-start: 63.5%; }
  .node-stage.lane-2 { inset-inline-start: 75.5%; }
  .node-stage.runtime-github { inset-block-start: 19.33%; }
  .node-stage.runtime-factory { inset-block-start: 50%; }
  .node-stage.runtime-byoc { inset-block-start: 80.67%; }
  .node-stage .node-mark {
    flex: none;
    inline-size: 18px;
    block-size: 18px;
    border: 3px solid var(--action);
    border-radius: 99px;
    background: var(--surface);
    box-shadow: 0 0 0 3px var(--surface);
    transition: transform var(--motion), background-color var(--motion), box-shadow var(--motion);
  }
  .node-stage.runtime-factory .node-mark { border-color: var(--chart-3); }
  .node-stage.runtime-byoc .node-mark { border-color: var(--blue-mark); }
  .node-stage .node-label {
    padding: 2px 6px;
    border-radius: var(--radius);
    background: color-mix(in srgb, var(--surface) 92%, transparent);
    color: var(--ink);
    transition: background-color var(--motion), color var(--motion);
  }
  .node-origin:not(.selected):hover,
  .node-junction:not(.selected):hover,
  .node-runtime:not(.selected):hover,
  .node-destination:not(.selected):hover {
    transform: translate(-50%, calc(-50% - 2px));
    box-shadow: 0 3px 10px color-mix(in srgb, var(--action) 16%, transparent);
  }
  .node-junction:not(.selected):hover {
    box-shadow: inset 0 0 0 6px var(--selection), 0 0 0 5px var(--surface), 0 4px 12px color-mix(in srgb, var(--action) 20%, transparent);
  }
  .node-stage:hover { background: transparent; }
  .node-stage:not(.selected):hover .node-mark {
    background: var(--selection);
    transform: scale(1.16);
  }
  .node-stage:not(.selected):hover .node-label {
    background: var(--quiet);
    color: var(--action-hover);
  }
  .map-node.selected {
    background: var(--selection);
    color: var(--action-hover);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--action) 22%, transparent);
  }
  .node-junction.selected {
    box-shadow: inset 0 0 0 6px var(--surface), 0 0 0 5px var(--surface), 0 0 0 8px color-mix(in srgb, var(--action) 22%, transparent);
  }
  .node-destination.selected {
    background: var(--action-hover);
    color: var(--surface);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--action) 28%, transparent);
  }
  .node-stage.selected {
    background: transparent;
    box-shadow: none;
  }
  .node-stage.selected .node-label {
    background: var(--selection);
    color: var(--action-hover);
    font-weight: 650;
  }
  .node-stage.selected .node-mark {
    background: var(--action);
    box-shadow: inset 0 0 0 3px var(--surface), 0 0 0 3px var(--selection);
  }
  .node-stage.runtime-factory.selected .node-mark { background: var(--chart-3); }
  .node-stage.runtime-byoc.selected .node-mark { background: var(--blue-mark); }
  .switchyard-footer {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2) var(--space-4);
    padding: 7px var(--space-4);
    border-block-start: 1px solid var(--line);
    background: var(--canvas);
    color: var(--muted);
    font-size: var(--text-label);
  }
  .switchyard-status strong { color: var(--ink); font-weight: 650; }
  @container information (max-width: 920px) {
    .map { block-size: 248px; }
    .route-note { inset-block-start: 8px; }
    .node-origin { inline-size: 90px; min-block-size: 40px; padding: 5px 7px; }
    .node-junction { inline-size: 80px; block-size: 80px; padding: var(--space-1); }
    .node-runtime { inline-size: 112px; min-block-size: 30px; padding: 4px 7px; }
    .node-stage { inline-size: 98px; gap: 4px; }
    .node-destination { inline-size: 98px; min-block-size: 42px; padding: 5px 7px; }
  }
  @media (max-width: 1200px) {
    .map { block-size: 248px; }
  }
  @media (max-width: 767.98px) {
    .switchyard-header { align-items: flex-start; }
  }
  @media (prefers-reduced-motion: reduce) {
    .routes, .route { animation: none !important; transition: none; }
    .map-node, .node-stage .node-mark, .node-stage .node-label, .route-legend span, .map-frame::before, .map-frame::after {
      animation: none;
      transition: none;
    }
    .route { stroke-dashoffset: 0; }
    .node-origin:not(.selected):hover,
    .node-junction:not(.selected):hover,
    .node-runtime:not(.selected):hover,
    .node-destination:not(.selected):hover { transform: translate(-50%, -50%); }
    .node-stage:not(.selected):hover .node-mark { transform: none; }
  }
</style>
