<script module lang="ts">
  type MermaidApi = {
    initialize(config: Record<string, unknown>): void;
    render(id: string, text: string): Promise<{ svg: string }>;
  };

  let mermaidPromise: Promise<MermaidApi> | null = null;
  let renderQueue: Promise<void> = Promise.resolve();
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

  function queueRender(id: string, text: string): Promise<{ svg: string }> {
    const render = renderQueue
      .then(() => loadMermaid())
      .then((api) => api.render(id, text));
    renderQueue = render.then(() => undefined, () => undefined);
    return render;
  }

  function renderDiagnostic(reason: unknown): string {
    let message = '';
    let line = '';

    if (typeof reason === 'string') {
      message = reason;
    } else if (reason && typeof reason === 'object') {
      const value = reason as {
        message?: unknown;
        line?: unknown;
        hash?: { line?: unknown; loc?: { first_line?: unknown } };
        loc?: { first_line?: unknown };
      };
      if (typeof value.message === 'string') message = value.message;
      const oneBasedLine = value.hash?.loc?.first_line ?? value.loc?.first_line ?? value.line;
      if (typeof oneBasedLine === 'number' || typeof oneBasedLine === 'string') {
        line = String(oneBasedLine).trim();
      } else if (typeof value.hash?.line === 'number' || typeof value.hash?.line === 'string') {
        const zeroBasedLine = String(value.hash.line).trim();
        const numericLine = Number(zeroBasedLine);
        line = zeroBasedLine && Number.isFinite(numericLine) ? String(numericLine + 1) : '';
      }
      if (!message) {
        try {
          const serialized = JSON.stringify(reason);
          if (serialized && serialized !== '{}') message = serialized;
        } catch {
          // Try the object's safe string representation next.
        }
      }
      if (!message) {
        try {
          const stringified = String(reason);
          if (stringified !== '[object Object]') message = stringified;
        } catch {
          // Fall through to the safe generic diagnostic.
        }
      }
    }

    message = message.trim();
    if (!message) return 'Mermaid did not provide a diagnostic; see the browser console for details.';
    if (line && !/\bline\s*(?::|#)?\s*\d+\b/i.test(message)) {
      return `Line ${line}: ${message}`;
    }
    return message;
  }
</script>

<script lang="ts">
  import { sanitizeSvg } from '../markdown.js';

  const { source }: { source: string } = $props();

  let view = $state<'diagram' | 'source'>('diagram');
  let zoom = $state(100);
  let svg = $state<string | null>(null);
  let diagnostic = $state<string | null>(null);
  let copied = $state(false);

  $effect(() => {
    const text = source;
    let cancelled = false;
    svg = null;
    diagnostic = null;
    const id = `sf-mermaid-${++renderSeq}`;
    void queueRender(id, text)
      .then((result) => {
        if (cancelled) return;
        svg = sanitizeSvg(result.svg);
      })
      .catch((reason: unknown) => {
        console.error('Mermaid render failed.', reason);
        if (!cancelled) diagnostic = renderDiagnostic(reason);
      });
    return () => { cancelled = true; };
  });

  async function copySource() {
    await navigator.clipboard.writeText(source).then(() => {
      copied = true;
      setTimeout(() => { copied = false; }, 1600);
    }, () => { copied = false; });
  }
</script>

<figure class="mermaid-frame" aria-label="Mermaid diagram">
  <figcaption class="mermaid-bar">
    <span class="mermaid-tag">Mermaid diagram</span>
    <div class="mermaid-controls">
      {#if !diagnostic && view === 'diagram'}
        <div class="zoom-group" role="group" aria-label="Diagram zoom">
          <button type="button" class="tool-btn" aria-label="Zoom out" onclick={() => { zoom = Math.max(60, zoom - 20); }} disabled={zoom <= 60}>−</button>
          <button type="button" class="tool-btn zoom-pct" aria-label="Reset zoom" onclick={() => { zoom = 100; }}>{`${zoom}%`}</button>
          <button type="button" class="tool-btn" aria-label="Zoom in" onclick={() => { zoom = Math.min(180, zoom + 20); }} disabled={zoom >= 180}>+</button>
        </div>
      {/if}
      {#if !diagnostic}
        <div class="view-toggle" role="group" aria-label="Diagram view">
          <button type="button" class="tool-btn" aria-pressed={view === 'diagram'} onclick={() => { view = 'diagram'; }}>Diagram</button>
          <button type="button" class="tool-btn" aria-pressed={view === 'source'} onclick={() => { view = 'source'; }}>Source</button>
        </div>
      {/if}
      <button type="button" class="tool-btn" onclick={() => void copySource()}>{copied ? 'Copied' : 'Copy'}</button>
    </div>
  </figcaption>

  {#if view === 'source' || diagnostic}
    <div class="source-wrap">
      {#if diagnostic}
        <p class="fallback-note muted">{diagnostic} Showing source.</p>
      {/if}
      <pre class="source-code"><code>{source}</code></pre>
    </div>
  {:else if svg}
    <div class="diagram-stage" role="img" aria-label="Rendered Mermaid diagram">
      <div class="diagram-canvas" style:width={`${zoom}%`}>
        {@html svg}
      </div>
    </div>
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
    padding: var(--space-4);
    overflow-x: auto;
    min-inline-size: 0;
    background: var(--surface);
  }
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
