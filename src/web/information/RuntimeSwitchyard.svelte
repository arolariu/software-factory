<script lang="ts">
  import { informationMapNodes, type InformationMapNode, type InformationRecordId } from './information-content.js';
  import { runtimeForRecord } from './information-model.js';
  import type { InformationRuntimeId } from './runtime-information.js';

  const {
    selectedRecord,
    onSelect,
  }: {
    selectedRecord: InformationRecordId;
    onSelect: (record: InformationRecordId) => void;
  } = $props();

  const selectedRuntime = $derived(runtimeForRecord(selectedRecord));
  const routeDefinitions: readonly {
    id: InformationRuntimeId;
    label: string;
    path: string;
  }[] = [
    { id: 'github', label: 'GitHub-managed route', path: 'M 75 150 H 286 L 350 55 H 855 L 925 150 H 1080' },
    { id: 'factory', label: 'Factory-managed route', path: 'M 75 150 H 1080' },
    { id: 'byoc', label: 'BYOC route', path: 'M 75 150 H 286 L 350 245 H 855 L 925 150 H 1080' },
  ];

  function nodeClasses(node: InformationMapNode): string {
    return [
      `node-${node.kind}`,
      `runtime-${node.runtime ?? 'none'}`,
      node.lanePosition === null ? '' : `lane-${node.lanePosition}`,
    ].filter(Boolean).join(' ');
  }
</script>

<section id="runtime-switchyard" class="sheet switchyard" aria-label="Software Factory runtime switchyard">
  <header class="switchyard-header">
    <div>
      <h2>The runtime switchyard</h2>
      <p>Follow one scoped change to the platform pull request.</p>
    </div>
    <div class="route-legend" aria-hidden="true">
      <span class="github">GitHub</span>
      <span class="factory">Factory</span>
      <span class="byoc">BYOC</span>
    </div>
  </header>

  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div class="map-scroll" tabindex="0" role="region" aria-label="Scrollable runtime route map">
    <div class="map">
      <span class="route-note owner-note">Owner intent</span>
      <span class="route-note contract-note">Runtime contract</span>
      <span class="route-note evidence-note">Platform evidence</span>

      <svg class="routes" viewBox="0 0 1200 300" preserveAspectRatio="none" aria-hidden="true"
        data-focused={selectedRuntime !== null}>
        {#each routeDefinitions as route (route.id)}
          <path
            class={`route route-${route.id}`}
            data-runtime-route={route.id}
            data-active={selectedRuntime === route.id ? 'true' : 'false'}
            pathLength="100"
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
          data-record={node.recordId}
          data-node-kind={node.kind}
          aria-label={node.accessibleLabel}
          aria-pressed={selectedRecord === node.recordId}
          onclick={() => onSelect(node.recordId)}
        >
          <span class="node-mark" aria-hidden="true"></span>
          <span class="node-label">{node.label}</span>
        </button>
      {/each}

      <span class="boundary-note">Events carry identifiers and normalized state—not prompts, transcripts or secrets.</span>
    </div>
  </div>
</section>

<style>
  .switchyard { overflow: hidden; }
  .switchyard { scroll-margin-block-start: 0; }
  .switchyard-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-4);
    min-block-size: 44px;
    padding: 8px var(--space-4);
    border-block-end: 1px solid var(--line);
    background: var(--chrome);
  }
  h2 { margin: 0; font-size: var(--text-section); line-height: 1.3; }
  .switchyard-header p { margin: 2px 0 0; color: var(--muted); font-size: var(--text-label); }
  .route-legend { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .route-legend span {
    display: inline-flex;
    align-items: center;
    gap: var(--space-1);
    color: var(--muted);
    font-size: var(--text-label);
  }
  .route-legend span::before { content: ''; inline-size: 16px; block-size: 2px; background: var(--action); }
  .route-legend .factory::before { background: #7c74d6; }
  .route-legend .byoc::before { background: var(--blue-mark); }
  .map-scroll { max-inline-size: 100%; overflow-x: auto; }
  .map-scroll:focus-visible { outline-offset: -3px; }
  .map {
    position: relative;
    min-inline-size: 760px;
    block-size: 320px;
    background: var(--surface);
    isolation: isolate;
  }
  .routes { position: absolute; inset: 0; inline-size: 100%; block-size: 100%; overflow: visible; }
  .route {
    fill: none;
    stroke-width: 4;
    stroke-linecap: round;
    stroke-linejoin: round;
    stroke-dasharray: 100;
    stroke-dashoffset: 0;
    transition: opacity 220ms ease-out;
    animation: sf-route-entry 780ms cubic-bezier(.16, 1, .3, 1) both;
  }
  .route-github { stroke: var(--action); }
  .route-factory { stroke: #7c74d6; }
  .route-byoc { stroke: var(--blue-mark); }
  .routes[data-focused='true'] .route[data-active='false'] { opacity: .13; }
  .route[data-active='true'] { animation: sf-route-trace 780ms cubic-bezier(.16, 1, .3, 1) both; }
  @keyframes sf-route-entry {
    from { stroke-dashoffset: 100; }
    to { stroke-dashoffset: 0; }
  }
  @keyframes sf-route-trace {
    from { stroke-dashoffset: 100; }
    to { stroke-dashoffset: 0; }
  }
  .route-note, .boundary-note {
    position: absolute;
    z-index: 1;
    color: var(--muted);
    font-size: var(--text-label);
    letter-spacing: .035em;
    text-transform: uppercase;
  }
  .owner-note { inset: 11px auto auto 3%; }
  .contract-note { inset: 11px auto auto 31%; }
  .evidence-note { inset: 11px 9% auto auto; }
  .boundary-note {
    inset: auto 21% 12px 39%;
    padding: 4px 7px;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--canvas);
    text-align: center;
    letter-spacing: 0;
    text-transform: none;
  }
  .map-node {
    position: absolute;
    z-index: 2;
    display: grid;
    place-items: center;
    min-inline-size: 0;
    border: 0;
    color: var(--ink);
    transition: transform var(--motion), background-color var(--motion), box-shadow var(--motion), opacity var(--motion);
  }
  .node-label { position: relative; z-index: 1; line-height: 1.24; }
  .node-origin, .node-destination, .node-runtime {
    padding: 7px 8px;
    border: 2px solid var(--action);
    border-radius: var(--radius);
    background: var(--surface);
    font-size: var(--text-label);
    font-weight: 650;
    text-align: center;
  }
  .node-origin, .node-junction { inset-inline-start: 25%; transform: translate(-50%, -50%); }
  .node-origin { inset-inline-start: 7%; inset-block-start: 50%; inline-size: 120px; min-block-size: 48px; }
  .node-destination {
    inset-inline-start: 92%;
    inset-block-start: 50%;
    inline-size: 128px;
    min-block-size: 50px;
    transform: translate(-50%, -50%);
    background: var(--action);
    color: var(--surface);
  }
  .node-junction {
    inset-block-start: 50%;
    inline-size: 104px;
    block-size: 104px;
    border: 4px solid var(--action);
    border-radius: 99px;
    background: var(--rail);
    color: var(--action-hover);
    box-shadow: inset 0 0 0 8px var(--selection), 0 0 0 6px var(--surface);
    font-size: var(--text-label);
    font-weight: 750;
    text-align: center;
  }
  .node-runtime {
    inset-inline-start: 39%;
    inline-size: 128px;
    transform: translate(-50%, -50%);
  }
  .node-runtime.runtime-github { inset-block-start: 18%; }
  .node-runtime.runtime-factory { inset-block-start: 50%; border-color: #7c74d6; }
  .node-runtime.runtime-byoc { inset-block-start: 82%; border-color: var(--blue-mark); }
  .node-stage {
    inline-size: 112px;
    transform: translate(-50%, -50%);
    gap: 5px;
    background: transparent;
    font-size: var(--text-label);
    font-weight: 500;
    text-align: center;
  }
  .node-stage.lane-0 { inset-inline-start: 58%; }
  .node-stage.lane-1 { inset-inline-start: 69%; }
  .node-stage.lane-2 { inset-inline-start: 80%; }
  .node-stage.runtime-github { inset-block-start: 18%; }
  .node-stage.runtime-factory { inset-block-start: 50%; }
  .node-stage.runtime-byoc { inset-block-start: 82%; }
  .node-stage .node-mark {
    inline-size: 17px;
    block-size: 17px;
    border: 3px solid var(--action);
    border-radius: 99px;
    background: var(--surface);
  }
  .node-stage.runtime-factory .node-mark { border-color: #7c74d6; }
  .node-stage.runtime-byoc .node-mark { border-color: var(--blue-mark); }
  .node-stage .node-label { padding: 2px 5px; border-radius: var(--radius); background: var(--surface); color: var(--muted); }
  .map-node:not(.selected):hover {
    transform: translate(-50%, calc(-50% - 2px));
  }
  .node-stage:not(.selected):hover .node-mark { background: var(--selection); transform: scale(1.12); }
  .map-node.selected {
    background: var(--selection);
    color: var(--action-hover);
  }
  .node-destination.selected { background: var(--action-hover); color: var(--surface); }
  .node-stage.selected { background: transparent; box-shadow: none; }
  .node-stage.selected .node-label { background: var(--selection); color: var(--action-hover); }
  .node-stage.selected .node-mark { background: var(--selection); }
  @media (max-width: 1200px) {
    .map { block-size: 240px; }
    .boundary-note { display: none; }
  }
  @media (max-width: 767.98px) {
    .switchyard-header { align-items: flex-start; }
    .route-legend { display: none; }
  }
  @media (prefers-reduced-motion: reduce) {
    .route { animation: none !important; transition: none; }
    .map-node, .node-stage .node-mark { animation: none; transition: none; }
    .route { stroke-dashoffset: 0; }
    .map-node:not(.selected):hover { transform: translate(-50%, -50%); }
    .node-stage:not(.selected):hover .node-mark { transform: none; }
  }
</style>
