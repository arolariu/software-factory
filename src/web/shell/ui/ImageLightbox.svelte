<script lang="ts">
  import DialogShell from '../feedback/DialogShell.svelte';

  let { images, index = $bindable<number | null>(null) }: {
    images: readonly { url: string; alt: string }[]; index?: number | null;
  } = $props();
  let actual = $state(false);
  let preview = $state<HTMLDivElement>();
  const image = $derived(index === null ? undefined : images[index]);
  function move(delta: number) {
    if (index === null || !images.length) return;
    index = (index + delta + images.length) % images.length;
  }
  function keys(event: KeyboardEvent) {
    if (event.defaultPrevented || !image || images.length < 2 || event.altKey || event.metaKey || event.ctrlKey) return;
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    if (!(event.target instanceof Element) || event.target.closest('dialog') !== preview?.closest('dialog')) return;
    if (actual && event.target === preview) return;
    event.preventDefault();
    move(event.key === 'ArrowLeft' ? -1 : 1);
  }
</script>

<svelte:window onkeydown={keys} />
{#if index !== null && image}
  <DialogShell open title="Screenshot" width="94vw" onClose={() => { actual = false; index = null; }}>
    {#snippet headerActions()}
      <button type="button" aria-pressed={!actual} onclick={() => { actual = false; }}>Fit</button>
      <button type="button" aria-pressed={actual} onclick={() => { actual = true; }}>100%</button>
    {/snippet}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scrolling at actual size.) -->
    <div role="region" aria-label="Image preview" tabindex="0" class:actual bind:this={preview}>
      <img src={image.url} alt={image.alt} />
    </div>
    {#snippet footer()}
      <span role="status" data-numeric>{(index ?? 0) + 1} of {images.length} · {image?.alt}</span>
      {#if images.length > 1}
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
