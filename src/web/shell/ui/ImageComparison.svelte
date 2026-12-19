<script module lang="ts">
  export function mappedScroll(offset: number, extent: number, otherExtent: number): number {
    if (extent <= 0 || otherExtent <= 0) return 0;
    return Math.min(1, Math.max(0, offset / extent)) * otherExtent;
  }
</script>

<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';

  const { images, initial, onExit }: {
    images: readonly { url: string; alt: string }[]; initial: number; onExit: () => void;
  } = $props();
  const sides = ['Before', 'After'] as const;
  const gallery = untrack(() => images.filter((image, i) => images.findIndex((entry) => entry.url === image.url) === i));
  const first = untrack(() => gallery.findIndex((image) => image.url === images[initial]!.url));
  let pair = $state([first, first === 0 ? 1 : 0]);
  let actual = $state(false);
  let side = $state(0);
  let width = $state(0);
  const narrow = $derived(width < 720);
  const failed = new SvelteSet<string>();
  const selectors = $state<HTMLSelectElement[]>([]);
  const panes = $state<HTMLDivElement[]>([]);
  const caption = (index: number) => gallery[index]!.alt || `Screenshot ${index + 1}`;
  onMount(() => selectors[0]?.focus());

  let x = 0, y = 0;
  const applied = new WeakMap<HTMLElement, { left: number; top: number }>();
  function align(node: HTMLElement) {
    node.scrollLeft = mappedScroll(x, 1, node.scrollWidth - node.clientWidth);
    node.scrollTop = mappedScroll(y, 1, node.scrollHeight - node.clientHeight);
    applied.set(node, { left: node.scrollLeft, top: node.scrollTop });
  }

  function synchronize(node: HTMLElement) {
    if (!actual || !node.clientWidth) return;
    const last = applied.get(node);
    if (last?.left === node.scrollLeft && last.top === node.scrollTop) return;
    applied.delete(node);
    x = mappedScroll(node.scrollLeft, node.scrollWidth - node.clientWidth, 1);
    y = mappedScroll(node.scrollTop, node.scrollHeight - node.clientHeight, 1);
    for (const other of panes) if (other !== node && other.clientWidth) align(other);
  }

  $effect(() => {
    // Preserve normalized position when the visible side or available space changes.
    void side;
    void width;
    if (!actual) x = y = 0;
    panes.forEach(align);
  });

  function pan(node: HTMLDivElement) {
    node.onpointerdown = (event) => {
      if (!actual || event.button !== 0 || event.pointerType === 'touch') return;
      node.setPointerCapture(event.pointerId);
      const left = node.scrollLeft + event.clientX, top = node.scrollTop + event.clientY;
      node.onpointermove = (move) => {
        if (node.hasPointerCapture(move.pointerId)) node.scrollTo(left - move.clientX, top - move.clientY);
      };
    };
    return () => { node.onpointerdown = node.onpointermove = null; };
  }
</script>

<section aria-label="Screenshot comparison" bind:clientWidth={width}>
  <div class="tools">
    {#each sides as label, i}
      <label>{label}
        <select bind:value={pair[i]} bind:this={selectors[i]}>
          {#each gallery as image, index (image.url)}
            {#if index !== pair[1 - i]}<option value={index}>{caption(index)}</option>{/if}
          {/each}
        </select>
      </label>
    {/each}
    <button type="button" onclick={() => pair = pair.toReversed()}>Swap</button>
    <button type="button" aria-pressed={!actual} onclick={() => actual = false}>Fit</button>
    <button type="button" aria-pressed={actual} onclick={() => actual = true}>100%</button>
    <button type="button" onclick={onExit}>Back to single</button>
  </div>
  {#if narrow}
    <div class="tools">
      {#each sides as label, i}
        <button type="button" aria-pressed={side === i} onclick={() => side = i}>Show {label}</button>
      {/each}
    </div>
  {/if}
  <div class="panes" class:narrow>
    {#each sides as label, i}
      {@const index = pair[i]!}
      {@const image = gallery[index]!}
      <figure hidden={narrow && side !== i}>
        <figcaption>{label} · {caption(index)}</figcaption>
        <!-- svelte-ignore a11y_no_noninteractive_tabindex (Native arrow-key panning at actual size.) -->
        <div class="pane" class:actual role="region" aria-label={`${label} preview`} tabindex="0" bind:this={panes[i]}
          onscroll={(event) => synchronize(event.currentTarget)} {@attach pan}>
          {#if failed.has(image.url)}
            <p role="alert">{label} image unavailable. Choose another screenshot.</p>
          {:else}
            {#key image.url}
              <img src={image.url} alt={caption(index)} draggable="false" onload={() => align(panes[i]!)}
                onerror={() => failed.add(image.url)} />
            {/key}
          {/if}
        </div>
      </figure>
    {/each}
  </div>
</section>

<style>
  .tools { display: flex; flex-wrap: wrap; align-items: end; gap: var(--space-2); margin-block-end: var(--space-3); }
  label { display: grid; min-inline-size: 0; flex: 1 1 12rem; gap: var(--space-1); }
  select { min-inline-size: 0; }
  [aria-pressed=true] { background: var(--selection); color: var(--action-hover); }
  .panes { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--space-3); }
  .narrow { grid-template-columns: minmax(0, 1fr); }
  figure { margin: 0; min-inline-size: 0; }
  figcaption { font-weight: 600; overflow-wrap: anywhere; padding-block: var(--space-1); }
  .pane { overflow: auto; max-block-size: 52dvh; background: var(--quiet); }
  .actual { cursor: grab; }
  .actual:active { cursor: grabbing; }
  img { display: block; margin-inline: auto; max-inline-size: none; }
  .pane:not(.actual) img { max-inline-size: 100%; max-block-size: 52dvh; object-fit: contain; }
</style>
