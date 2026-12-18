<script module lang="ts">
  type MermaidApi = {
    initialize(config: Record<string, unknown>): void;
    render(id: string, text: string): Promise<{ svg: string }>;
  };

  let mermaidPromise: Promise<MermaidApi> | null = null;
  let renderSeq = 0;

  function loadMermaid(): Promise<MermaidApi> {
    if (!mermaidPromise) {
      mermaidPromise = import('mermaid').then((mod) => {
        const api = mod.default as unknown as MermaidApi;
        api.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          theme: 'base',
          htmlLabels: false,
          suppressErrorRendering: true,
          flowchart: { htmlLabels: false, curve: 'basis', padding: 14 },
          sequence: { useMaxWidth: true },
          themeVariables: {
            primaryColor: '#eef0fb',
            primaryBorderColor: '#413a9d',
            primaryTextColor: '#242949',
            secondaryColor: '#f4f4fa',
            secondaryBorderColor: '#b7bbd6',
            secondaryTextColor: '#242949',
            tertiaryColor: '#ffffff',
            tertiaryBorderColor: '#d5d7e8',
            tertiaryTextColor: '#242949',
            lineColor: '#5b6185',
            textColor: '#242949',
            mainBkg: '#eef0fb',
            nodeBorder: '#413a9d',
            clusterBkg: '#f7f8fd',
            clusterBorder: '#c9cce2',
            edgeLabelBackground: '#ffffff',
            fontFamily: '"Segoe UI", Aptos, Calibri, -apple-system, BlinkMacSystemFont, sans-serif',
            fontSize: '13px',
          },
        });
        return api;
      });
    }
    return mermaidPromise;
  }
</script>

<script lang="ts">
  import {
    MERMAID_DEFAULT_ZOOM_PCT,
    MERMAID_MAX_ZOOM_PCT,
    MERMAID_MIN_ZOOM_PCT,
    MERMAID_ZOOM_STEP_PCT,
  } from '../constants.js';
  import { sanitizeSvg } from './markdown.js';
  import CopyButton from './CopyButton.svelte';
  import DialogShell from '../feedback/DialogShell.svelte';
  import { triggerDownload } from './download.js';

  const { source }: { source: string } = $props();

  let view = $state<'diagram' | 'source'>('diagram');
  let zoom = $state(MERMAID_DEFAULT_ZOOM_PCT);
  let svg = $state<string | null>(null);
  let failed = $state(false);
  let expanded = $state(false);

  $effect(() => {
    const text = source;
    let cancelled = false;
    svg = null;
    failed = false;
    const id = `sf-mermaid-${++renderSeq}`;
    void loadMermaid()
      .then((api) => api.render(id, text))
      .then((result) => {
        if (cancelled) return;
        svg = sanitizeSvg(result.svg);
      })
      .catch(() => {
        if (!cancelled) failed = true;
      });
    return () => { cancelled = true; };
  });

  function pan(node: HTMLDivElement) {
    node.onpointerdown = (event) => {
      if (zoom <= 100 || event.button !== 0) return;
      node.setPointerCapture(event.pointerId);
      const x = node.scrollLeft + event.clientX, y = node.scrollTop + event.clientY;
      node.onpointermove = (move) => {
        if (node.hasPointerCapture(move.pointerId)) node.scrollTo(x - move.clientX, y - move.clientY);
      };
    };
    return () => { node.onpointerdown = node.onpointermove = null; };
  }
</script>

{#snippet zoomControls()}
  <div class="zoom-group" role="group" aria-label="Diagram zoom">
    <button type="button" class="tool-btn" aria-label="Zoom out" onclick={() => { zoom = Math.max(MERMAID_MIN_ZOOM_PCT, zoom - MERMAID_ZOOM_STEP_PCT); }} disabled={zoom <= MERMAID_MIN_ZOOM_PCT}>−</button>
    <button type="button" class="tool-btn zoom-pct" aria-label="Reset zoom" onclick={() => { zoom = MERMAID_DEFAULT_ZOOM_PCT; }}>{`${zoom}%`}</button>
    <button type="button" class="tool-btn" aria-label="Zoom in" onclick={() => { zoom = Math.min(MERMAID_MAX_ZOOM_PCT, zoom + MERMAID_ZOOM_STEP_PCT); }} disabled={zoom >= MERMAID_MAX_ZOOM_PCT}>+</button>
  </div>
{/snippet}

{#snippet stage(diagram: string)}
  <!-- svelte-ignore a11y_no_noninteractive_tabindex (Zoomed diagrams scroll locally.) -->
  <div class="diagram-stage" class:zoomed={zoom > 100} tabindex="0" role="img" aria-label="Rendered Mermaid diagram" {@attach pan}>
    <div class="diagram-canvas" aria-hidden="true" style:width={`${zoom}%`}>{@html diagram}</div>
  </div>
{/snippet}

<figure class="mermaid-frame" aria-label="Mermaid diagram">
  <figcaption class="mermaid-bar">
    <span class="mermaid-tag">Mermaid diagram</span>
    <div class="mermaid-controls">
      {#if !failed && view === 'diagram'}
        {@render zoomControls()}
        {#if svg}
          <button type="button" class="tool-btn" onclick={() => { expanded = true; }}>Expand</button>
          <button type="button" class="tool-btn" onclick={() => svg && triggerDownload('diagram.svg', 'image/svg+xml', svg)}>Download SVG</button>
        {/if}
      {/if}
      {#if !failed}
        <div class="view-toggle" role="group" aria-label="Diagram view">
          <button type="button" class="tool-btn" aria-pressed={view === 'diagram'} onclick={() => { view = 'diagram'; }}>Diagram</button>
          <button type="button" class="tool-btn" aria-pressed={view === 'source'} onclick={() => { view = 'source'; }}>Source</button>
        </div>
      {/if}
      <CopyButton text={source} />
    </div>
  </figcaption>

  {#if view === 'source' || failed}
    <div class="source-wrap">
      {#if failed}<p class="fallback-note muted">Diagram could not be rendered — showing source.</p>{/if}
      <pre class="source-code"><code>{source}</code></pre>
    </div>
  {:else if svg}
    {#if expanded}
      <DialogShell bind:open={expanded} title="Mermaid diagram" width="96vw" headerActions={zoomControls}>
        {@render stage(svg)}
      </DialogShell>
    {:else}
      {@render stage(svg)}
    {/if}
  {:else}
    <div class="diagram-loading muted" aria-busy="true">Rendering diagram…</div>
  {/if}
</figure>

<style>
  .mermaid-frame {
    margin: var(--space-3) 0;
    min-inline-size: 0;
    max-inline-size: 100%;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--surface);
    overflow: hidden;
  }
  .mermaid-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    padding: 6px var(--space-3);
    border-block-end: 1px solid var(--line);
    background: var(--quiet);
  }
  .mermaid-tag {
    font-size: var(--text-label);
    font-weight: 650;
    color: var(--muted);
  }
  .mermaid-controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
  }
  .zoom-group, .view-toggle {
    display: inline-flex;
    align-items: center;
    gap: 2px;
  }
  .tool-btn {
    min-block-size: 24px;
    padding: 2px 8px;
    border: 1px solid var(--stroke);
    border-radius: var(--radius);
    background: var(--surface);
    color: var(--ink);
    font-size: var(--text-label);
    font-weight: 500;
    line-height: 1.2;
  }
  .tool-btn[aria-pressed='true'] {
    border-color: var(--action);
    background: var(--selection);
    color: var(--action-hover);
    font-weight: 600;
  }
  .zoom-pct {
    min-inline-size: 46px;
    font-variant-numeric: tabular-nums;
  }
  .diagram-stage {
    max-block-size: 80dvh;
    padding: var(--space-4);
    overflow-x: auto;
    min-inline-size: 0;
    background: var(--surface);
  }
  .zoomed { cursor: grab; touch-action: none; user-select: none; }
  .zoomed:active { cursor: grabbing; }
  .diagram-canvas {
    min-inline-size: 0;
    transition: width var(--motion);
  }
  .diagram-canvas :global(svg) {
    display: block;
    inline-size: 100%;
    max-inline-size: none !important;
    block-size: auto;
    margin-inline: auto;
  }
  .diagram-loading {
    padding: var(--space-4);
    font-size: var(--text-label);
  }
  .source-wrap {
    padding: var(--space-3);
    background: var(--canvas);
  }
  .fallback-note {
    margin: 0 0 var(--space-2);
    font-size: var(--text-label);
  }
  .source-code {
    margin: 0;
    padding: var(--space-3);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--surface);
    font: var(--text-label)/1.5 var(--mono);
    overflow-x: auto;
  }
  @media (prefers-reduced-motion: reduce) {
    .diagram-canvas { transition: none; }
  }
</style>
