<script lang="ts">
  import { splitMarkdownSegments } from './markdown.js';
  import MermaidDiagram from './MermaidDiagram.svelte';
  import CopyButton from './CopyButton.svelte';
  import DocumentOutline from './DocumentOutline.svelte';
  import ErrorBoundary from './ErrorBoundary.svelte';
  import ImageLightbox from './ImageLightbox.svelte';
  import { keyboardScroll } from './keys.js';

  const { markdown, images, localRepositoryId, outline = false }: {
    markdown: string; images?: ReadonlyMap<string, string>; localRepositoryId?: string | undefined; outline?: boolean;
  } = $props();
  const segments = $derived(splitMarkdownSegments(markdown, images, localRepositoryId));
  let container = $state<HTMLDivElement>();
  let gallery = $state.raw<{ url: string; alt: string }[]>([]);
  let index = $state<number | null>(null);
  let wrapped = $state<Record<number, boolean>>({});

  function enhance(node: HTMLElement) {
    const scrollers = [...node.querySelectorAll<HTMLElement>('.md-table-wrap')].map(keyboardScroll);
    for (const image of node.querySelectorAll('img')) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'enlarge';
      button.setAttribute('aria-label', `Enlarge ${image.alt || 'screenshot'}`);
      image.replaceWith(button);
      button.append(image);
      button.onclick = (event) => {
        event.preventDefault();
        const all = [...container!.querySelectorAll<HTMLImageElement>('.enlarge img')];
        gallery = all.map((item) => ({ url: item.getAttribute('src')!, alt: item.alt }));
        index = all.indexOf(image);
      };
    }
    return () => scrollers.forEach((item) => item.destroy());
  }
  $effect(() => { void segments; index = null; gallery = []; wrapped = {}; });
</script>

{#if outline}<DocumentOutline {markdown} container={container ?? null} />{/if}
<div class="markdown-preview" bind:this={container}>
  {#each segments as segment, idx (`${segment.kind}:${idx}`)}
    {#if segment.kind === 'mermaid'}
      <ErrorBoundary label="Diagram"><MermaidDiagram source={segment.source} /></ErrorBoundary>
    {:else if segment.kind === 'code'}
      <div class="code">
        <div class="bar" data-numeric>
          <span>{segment.lang} · {segment.lineCount} {segment.lineCount === 1 ? 'line' : 'lines'}</span>
          <button type="button" aria-pressed={!!wrapped[idx]} onclick={() => { wrapped[idx] = !wrapped[idx]; }}>Wrap lines</button>
          <CopyButton text={segment.code} label="Copy code" />
        </div>
        <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard-scrollable code.) -->
        <pre class:wrap={wrapped[idx]} tabindex="0" use:keyboardScroll><code>{segment.code}</code></pre>
      </div>
    {:else}
      {#key segment.html}<div class="md-chunk" {@attach enhance}>{@html segment.html}</div>{/key}
    {/if}
  {/each}
</div>
{#if index !== null}<ImageLightbox images={gallery} bind:index />{/if}

<style>
  .markdown-preview {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    min-inline-size: 0;
    gap: var(--space-2);
    font-size: var(--text-body);
    line-height: 1.6;
    color: var(--ink);
  }
  .md-chunk {
    min-inline-size: 0;
    overflow-x: auto;
    overflow-wrap: anywhere;
  }
  .code { min-inline-size: 0; border-radius: var(--radius); border: 1px solid var(--line); }
  .bar { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-2); padding: var(--space-2); background: var(--quiet); font-size: var(--text-label); }
  .bar span { margin-inline-end: auto; overflow-wrap: anywhere; }
  .bar [aria-pressed=true] { background: var(--selection); color: var(--action-hover); }
  .code pre { padding: var(--space-3); margin: 0; max-block-size: 55dvh; overflow: auto; font: var(--text-body)/1.5 var(--mono); }
  .wrap { white-space: pre-wrap; overflow-wrap: anywhere; }
  .md-chunk :global(.enlarge) { display: block; padding: 0; cursor: zoom-in; }
  .md-chunk :global(img) { max-inline-size: 100%; max-block-size: 50dvh; display: block; }
  .md-chunk :global(.md-callout) { margin-block: var(--space-3); padding: var(--space-3); border-radius: var(--radius); background: var(--blue-fill); color: var(--blue-ink); }
  .md-chunk :global([data-callout=tip]) { color: var(--green-ink); background: var(--green-fill); }
  .md-chunk :global([data-callout=warning]) { color: var(--slate-ink); background: var(--slate-fill); }
  .md-chunk :global([data-callout=caution]) { color: var(--red-ink); background: var(--red-fill); }
  .md-chunk :global(.task) { list-style: none; }
  .md-chunk :global([role=checkbox]) { display: inline-grid; place-content: center; vertical-align: middle; width: 1em; height: 1em; margin-inline: -1.35em .35em; border: 1px solid var(--stroke); border-radius: 2px; }
  .md-chunk :global([aria-checked=true]) { background: var(--action); color: var(--surface); }
  .md-chunk :global(.md-table-wrap) {
    max-block-size: 55dvh; overflow: auto;
    background: linear-gradient(to right, var(--surface) 60%, transparent) left / 32px 100% local,
      linear-gradient(to left, var(--surface) 60%, transparent) right / 32px 100% local,
      linear-gradient(to right, var(--line), transparent) left / 12px 100% scroll,
      linear-gradient(to left, var(--line), transparent) right / 12px 100% scroll;
    background-repeat: no-repeat;
  }
  .md-chunk :global(h1),
  .md-chunk :global(h2),
  .md-chunk :global(h3),
  .md-chunk :global(h4) {
    margin: var(--space-4) 0 var(--space-2);
    font-weight: 680;
    line-height: 1.3;
    letter-spacing: -0.015em;
    color: var(--ink);
  }
  .md-chunk :global(h1) { font-size: var(--text-title); padding-block-end: var(--space-1); border-block-end: 1px solid var(--line); }
  .md-chunk :global(h2) { font-size: var(--text-roomy); }
  .md-chunk :global(h3), .md-chunk :global(h4) { font-size: var(--text-section); }
  .md-chunk :global(> :first-child) { margin-block-start: 0; }
  .md-chunk :global(> :last-child) { margin-block-end: 0; }
  .md-chunk :global(p) { margin: 0 0 var(--space-2); max-inline-size: 74ch; }
  .md-chunk :global(ul), .md-chunk :global(ol) { margin: 0 0 var(--space-2); padding-inline-start: 1.35rem; max-inline-size: 74ch; }
  .md-chunk :global(li + li) { margin-block-start: 3px; }
  .md-chunk :global(code) {
    padding: 1px 5px;
    border-radius: var(--radius);
    background: var(--quiet);
    font: var(--text-label)/1.4 var(--mono);
  }
  .md-chunk :global(pre) {
    margin: var(--space-2) 0 var(--space-3);
    padding: var(--space-3);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--quiet);
    font: var(--text-label)/1.5 var(--mono);
    overflow-x: auto;
  }
  .md-chunk :global(pre code) { padding: 0; background: none; font-size: inherit; }
  .md-chunk :global(blockquote) {
    margin: var(--space-2) 0 var(--space-3);
    padding: var(--space-2) var(--space-3);
    border-inline-start: 3px solid var(--stroke);
    background: var(--quiet);
    color: var(--muted);
  }
  .md-chunk :global(hr) { margin: var(--space-4) 0; border: 0; border-block-start: 1px solid var(--line); }
  .md-chunk :global(table) {
    inline-size: 100%;
    border-collapse: collapse;
    margin: var(--space-2) 0 var(--space-3);
    font-size: var(--text-label);
  }
  .md-chunk :global(th), .md-chunk :global(td) {
    padding: 6px var(--space-3);
    border: 1px solid var(--line);
    text-align: start;
    vertical-align: top;
  }
  .md-chunk :global(th) { position: sticky; top: 0; background: var(--quiet); font-weight: 650; }
</style>
