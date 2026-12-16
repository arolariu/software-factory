<script lang="ts">
  import type { McpServerRow } from '../../shared/api/capability-schemas.js';
  import { toolWarningThreshold } from '../../shared/loadout-limits.js';
  import { plural } from '../work/scope-sync.js';
  import { gatewayCircuitState, summarizeMcpFleet } from './mcp-infographic.js';

  const {
    servers,
    activeServer,
    archived,
  }: {
    servers: readonly McpServerRow[];
    activeServer?: McpServerRow | undefined;
    archived: boolean;
  } = $props();

  const summary = $derived(summarizeMcpFleet(servers));
  const circuit = $derived(gatewayCircuitState(activeServer));
</script>

<section class="sheet telemetry-ribbon" aria-label="MCP configuration and proposed gateway">
  <div class="ribbon-zone vault-zone">
    <div class="zone-head">
      <span class="zone-title">
        <svg class="zone-icon" viewBox="0 0 16 16" aria-hidden="true">
          <rect x="3" y="7" width="10" height="7" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.5" />
          <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
        </svg>
        Vault
      </span>
      <span class="pill pill-ready">Write-only</span>
    </div>

    <div class="vault-figure" data-numeric>
      {#if summary.totalSecrets > 0}
        <strong class="metric-value">{`${summary.readySecrets} / ${summary.totalSecrets}`}</strong>
        <span class="metric-unit">secrets set</span>
      {:else}
        <strong class="metric-value">0</strong>
        <span class="metric-unit">secrets referenced</span>
      {/if}
    </div>

    <div class="zone-pills">
      {#if summary.reviewCount > 0}
        <span class="pill pill-decision" data-numeric>{`${summary.reviewCount} review`}</span>
      {/if}
      {#if summary.incompleteCount > 0}
        <span class="pill pill-danger" data-numeric>{`${summary.incompleteCount} incomplete`}</span>
      {/if}
      <span class="pill pill-ready" data-numeric>
        {`${summary.readyCount} ${archived ? 'archived' : 'ready'}`}
      </span>
    </div>
  </div>

  <div class="ribbon-zone circuit-zone" data-mode={circuit.mode}>
    <div class="zone-head">
      <span class="zone-title">{circuit.headline}</span>
      <span class="pill pill-info">Proposed BYOC flow</span>
    </div>

    <div class="circuit-desktop">
      <svg class="circuit-svg" viewBox="0 0 640 78" aria-hidden="true">
        <defs>
          <marker id="mcp-arrow-indigo" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="5.5" markerHeight="5.5" orient="auto">
            <path d="M0,1 L7,4 L0,7 Z" fill="#413a9d" />
          </marker>
          <marker id="mcp-arrow-blue" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="5.5" markerHeight="5.5" orient="auto">
            <path d="M0,1 L7,4 L0,7 Z" fill="#2f5fa7" />
          </marker>
        </defs>

        <!-- Station 1: BYOC Container -->
        <rect x="4" y="13" width="128" height="46" rx="4" fill="#eef0fb" stroke="#8387a8" />
        <text x="68" y="32" text-anchor="middle" font-size="11" font-weight="700" fill="#242949">BYOC Session</text>
        <text x="68" y="48" text-anchor="middle" font-size="9.5" font-family="Consolas, monospace" fill="#413a9d">{circuit.callSample}</text>

        <!-- Wire 1 -> 2 -->
        <line x1="132" y1="36" x2="168" y2="36" stroke="#413a9d" stroke-width="2" marker-end="url(#mcp-arrow-indigo)" />

        <!-- Station 2: Runner Shim -->
        <rect
          x="174"
          y="13"
          width="120"
          height="46"
          rx="4"
          fill={circuit.shimFill}
          stroke={circuit.shimStroke}
          stroke-width="1.5"
        />
        <text x="234" y="32" text-anchor="middle" font-size="11" font-weight="700" fill={circuit.shimInk}>
          Runner Shim
        </text>
        <text x="234" y="48" text-anchor="middle" font-size="9.5" fill="#535b76">{circuit.shimNote}</text>

        <!-- Wire 2 -> 3 across Vault Wall -->
        <line
          x1="294"
          y1="36"
          x2="346"
          y2="36"
          stroke="#2f5fa7"
          stroke-width="2"
          stroke-dasharray="4 3"
          marker-end="url(#mcp-arrow-blue)"
        />

        <!-- Red Dashed Vault Wall -->
        <line x1="330" y1="3" x2="330" y2="75" stroke="#bc2634" stroke-width="1.6" stroke-dasharray="3 3" />
        <text x="336" y="74" font-size="8.5" font-weight="700" fill="#bc2634">NO MCP SECRETS TO RUNNER</text>

        <!-- Station 3: Factory Gateway -->
        <rect
          x="352"
          y="9"
          width="154"
          height="54"
          rx="4"
          fill={circuit.gatewayFill}
          stroke={circuit.gatewayStroke}
          stroke-width="1.5"
        />
        <text
          x="429"
          y="30"
          text-anchor="middle"
          font-size="11"
          font-weight="700"
          fill={circuit.gatewayTitle}
        >
          Factory MCP gateway
        </text>
        <text
          x="429"
          y="47"
          text-anchor="middle"
          font-size="9.5"
          font-weight="600"
          fill={circuit.gatewayInk}
        >
          {circuit.gatewayBadge}
        </text>

        <!-- Wire 3 -> 4 -->
        <line x1="506" y1="36" x2="534" y2="36" stroke="#413a9d" stroke-width="2" marker-end="url(#mcp-arrow-indigo)" />

        <!-- Station 4: MCP Server -->
        <rect x="540" y="13" width="96" height="46" rx="4" fill="#f4f4fa" stroke="#8387a8" />
        <text x="588" y="32" text-anchor="middle" font-size="10.5" font-weight="700" fill="#242949">{circuit.serverTitle}</text>
        <text x="588" y="48" text-anchor="middle" font-size="9.5" fill="#1d6738">{circuit.serverNote}</text>
      </svg>
    </div>

    <div class="circuit-mobile" aria-hidden="true">
      <div class="m-pair">
        <div class="m-node m-session"><strong>BYOC Session</strong><code>{circuit.callSample}</code></div>
        <div class="m-node m-shim"><strong>Runner Shim</strong><span>{circuit.shimNote}</span></div>
      </div>
      <div class="m-wall"><span>No MCP secrets sent to the runner</span></div>
      <div class="m-pair">
        <div class="m-node m-gw" class:m-gw-decision={circuit.needsDecision} class:m-gw-danger={circuit.secretBlocked}>
          <strong>Factory MCP gateway</strong>
          <span>{circuit.gatewayBadge}</span>
        </div>
        <div class="m-node m-srv"><strong>{circuit.serverTitle}</strong><span>{circuit.serverNote}</span></div>
      </div>
    </div>
  </div>

  <div class="ribbon-zone gauge-zone">
    <div class="zone-head">
      <span class="zone-title">Tool mix</span>
      <span class="pill" data-numeric>{`${plural(summary.totalTools, 'tool', 'tools')} · Warn above ${toolWarningThreshold}/role`}</span>
    </div>

    <div class="segment-bar" role="img" aria-label={`${plural(summary.totalTools, 'tool', 'tools')} across ${plural(summary.totalServers, 'server', 'servers')}: ${summary.builtInTools} built-in, ${summary.listedTools} listed, ${summary.declaredTools} declared.`}>
      {#each summary.segments as kind, index (index)}
        <span class={`seg seg-${kind}`}></span>
      {/each}
    </div>

    <div class="mix-legend" data-numeric>
      <span class="legend-item"><i class="dot dot-builtin"></i>{`Built-in ${summary.builtInTools}`}</span>
      <span class="legend-item"><i class="dot dot-listed"></i>{`Listed ${summary.listedTools}`}</span>
      <span class="legend-item"><i class="dot dot-declared"></i>{`Declared ${summary.declaredTools}`}</span>
    </div>
  </div>
</section>

<style>
  .telemetry-ribbon {
    display: grid;
    grid-template-columns: minmax(200px, 235px) minmax(0, 1fr) minmax(240px, 295px);
    overflow: hidden;
  }
  .ribbon-zone {
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    gap: var(--space-3);
    padding: 10px 14px;
    min-inline-size: 0;
  }
  .ribbon-zone:not(:last-child) {
    border-inline-end: 1px solid var(--line);
  }
  .circuit-zone {
    background: var(--canvas);
  }
  .zone-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
  }
  .zone-title {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    color: var(--ink);
    font-size: var(--text-label);
    font-weight: 700;
  }
  .zone-icon {
    inline-size: 14px;
    block-size: 14px;
    color: var(--action);
    flex-shrink: 0;
  }
  .vault-figure {
    display: flex;
    align-items: baseline;
    gap: 6px;
  }
  .metric-value {
    font-size: var(--text-figure);
    font-weight: 750;
    line-height: 1.05;
    letter-spacing: -.02em;
    color: var(--ink);
  }
  .metric-unit {
    color: var(--muted);
    font-size: var(--text-label);
    font-weight: 600;
  }
  .zone-pills {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
  }
  .pill {
    display: inline-flex;
    align-items: center;
    padding: 1px 6px;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--quiet);
    color: var(--muted);
    font-size: var(--text-label);
    font-weight: 650;
    line-height: 1.4;
  }
  .pill-ready {
    border-color: color-mix(in srgb, var(--green-mark) 35%, transparent);
    background: var(--green-fill);
    color: var(--green-ink);
  }
  .pill-info {
    border-color: color-mix(in srgb, var(--blue-mark) 35%, transparent);
    background: var(--blue-fill);
    color: var(--blue-ink);
  }
  .pill-decision {
    border-color: color-mix(in srgb, var(--amber-mark) 45%, transparent);
    background: var(--amber-fill);
    color: var(--amber-ink);
  }
  .pill-danger {
    border-color: color-mix(in srgb, var(--red-ink) 35%, transparent);
    background: var(--red-fill);
    color: var(--red-ink);
  }
  .circuit-desktop {
    min-inline-size: 0;
  }
  .circuit-mobile {
    display: none;
    gap: 6px;
  }
  .m-pair {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 6px;
  }
  .m-node {
    display: grid;
    gap: 2px;
    padding: 6px 8px;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--surface);
    font-size: var(--text-label);
  }
  .m-node strong { color: var(--ink); font-weight: 700; }
  .m-node span { color: var(--muted); }
  .m-node code { font-family: var(--mono); color: var(--action); overflow-wrap: anywhere; }
  .m-session { background: var(--chrome); border-color: var(--stroke); }
  .m-shim { border-color: var(--blue-mark); }
  .m-gw { background: var(--action); border-color: var(--action); }
  .m-gw strong, .m-gw span { color: var(--surface); }
  .m-gw.m-gw-decision { background: var(--amber-fill); border-color: var(--amber-mark); }
  .m-gw.m-gw-decision strong, .m-gw.m-gw-decision span { color: var(--amber-ink); }
  .m-gw.m-gw-danger { background: var(--red-fill); border-color: var(--red-ink); }
  .m-gw.m-gw-danger strong, .m-gw.m-gw-danger span { color: var(--red-ink); }
  .m-srv { background: var(--quiet); }
  .m-wall {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 3px 6px;
    border-block: 1px dashed var(--red-ink);
    color: var(--red-ink);
    font-size: var(--text-label);
    font-weight: 700;
  }
  .circuit-svg {
    display: block;
    inline-size: 100%;
    block-size: auto;
    max-block-size: 76px;
  }
  .segment-bar {
    display: grid;
    grid-auto-flow: column;
    grid-auto-columns: minmax(0, 1fr);
    gap: 2px;
    block-size: 14px;
  }
  .seg {
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--quiet);
  }
  .seg-builtin {
    border-color: var(--action);
    background: var(--action);
  }
  .seg-listed {
    border-color: var(--blue-mark);
    background: var(--blue-mark);
  }
  .seg-declared {
    border-color: var(--chart-3);
    background: var(--chart-3);
  }
  .mix-legend {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 10px;
    color: var(--muted);
    font-size: var(--text-label);
    font-weight: 600;
  }
  .legend-item {
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }
  .dot {
    display: inline-block;
    inline-size: 8px;
    block-size: 8px;
    border-radius: var(--radius);
  }
  .dot-builtin { background: var(--action); }
  .dot-listed { background: var(--blue-mark); }
  .dot-declared { background: var(--chart-3); }

  @media (max-width: 1120px) {
    .telemetry-ribbon {
      grid-template-columns: 1fr 1fr;
    }
    .circuit-zone {
      grid-column: 1 / -1;
      order: 3;
      border-inline-end: 0;
      border-block-start: 1px solid var(--line);
    }
    .gauge-zone {
      border-inline-end: 0;
    }
  }
  @media (max-width: 680px) {
    .telemetry-ribbon {
      grid-template-columns: 1fr;
    }
    .ribbon-zone:not(:last-child) {
      border-inline-end: 0;
      border-block-end: 1px solid var(--line);
    }
    .circuit-zone {
      border-block-start: 0;
    }
    .circuit-desktop {
      display: none;
    }
    .circuit-mobile {
      display: grid;
    }
  }
</style>
