<script lang="ts">
  import { tick } from 'svelte';
  import DialogShell from '../feedback/DialogShell.svelte';
  import ImageComparison from './ImageComparison.svelte';

  let { images, index = $bindable<number | null>(null) }: {
    images: readonly { url: string; alt: string }[]; index?: number | null;
  } = $props();
  let actual = $state(false);
  let comparison = $state.raw<typeof images>();
  let compareButton = $state<HTMLButtonElement>();
  const comparing = $derived(comparison === images);
  const distinct = $derived(images.some((entry) => entry.url !== image?.url));
  async function back() {
    comparison = undefined;
    await tick();
    compareButton?.focus();
  }
  let preview = $state<HTMLDivElement>();
  const image = $derived(index === null ? undefined : images[index]);
  function move(delta: number) {
    if (index === null || !images.length) return;
    index = (index + delta + images.length) % images.length;
  }
  function keys(event: KeyboardEvent) {
    if (comparing || event.defaultPrevented || !image || images.length < 2 || event.altKey || event.metaKey || event.ctrlKey) return;
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    if (!(event.target instanceof Element) || event.target.closest('dialog') !== preview?.closest('dialog')) return;
    if (actual && event.target === preview) return;
    event.preventDefault();
    move(event.key === 'ArrowLeft' ? -1 : 1);
  }
</script>

<svelte:window onkeydown={keys} />
{#if index !== null && image}
  <DialogShell open title="Screenshot" width="94vw" onClose={() => { actual = false; comparison = undefined; index = null; }}>
    {#snippet headerActions()}
      {#if !comparing}
        {#if distinct}<button type="button" bind:this={compareButton} onclick={() => comparison = images}>Compare</button>{/if}
        <button type="button" aria-pressed={!actual} onclick={() => { actual = false; }}>Fit</button>
        <button type="button" aria-pressed={actual} onclick={() => { actual = true; }}>100%</button>
      {/if}
    {/snippet}
    {#if comparing}
      <ImageComparison {images} initial={index} onExit={back} />
    {:else}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling at actual size.) -->
      <div role="region" aria-label="Image preview" tabindex="0" class:actual bind:this={preview}>
        <img src={image.url} alt={image.alt} />
      </div>
    {/if}
    {#snippet footer()}
      {#if comparing}
        <span class="muted">At 100%, drag or use arrow keys to move both images together.</span>
      {:else}
        <span role="status" data-numeric>{(index ?? 0) + 1} of {images.length} · {image?.alt}</span>
      {/if}
      {#if !comparing && images.length > 1}
        <button type="button" onclick={() => move(-1)}>Previous image</button>
        <button type="button" onclick={() => move(1)}>Next image</button>
      {/if}
    {/snippet}
  </DialogShell>
{/if}

<style>
  div { max-block-size: 68dvh; overflow: auto; background: var(--quiet); }
  img { display: block; margin: auto; }
  div:not(.actual) img { max-inline-size: 100%; max-block-size: 68dvh; object-fit: contain; }
  span { margin-inline-end: auto; }
</style>
