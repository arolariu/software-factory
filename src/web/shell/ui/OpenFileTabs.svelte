<script lang="ts">
  import { tick } from 'svelte';
  import { icons } from './icons.js';
  import { tabKeys } from './keys.js';
  import { overflowTooltip } from './tooltip.svelte.js';

  const { files, selected, onSelect, onClose }: {
    files: { id: string; path: string; label: string; dirty: boolean }[];
    selected: string | undefined;
    onSelect: (id: string) => void;
    onClose: (remaining: string[], next: string | undefined) => void;
  } = $props();
  const dirtyHint = $props.id();
  let scroller = $state<HTMLDivElement>();
  let width = $state(0);
  let content = $state(0);
  const overflow = $derived(content > width);

  function close(id: string, others = false) {
    const ids = files.map((file) => file.id);
    const remaining = others ? [id] : ids.filter((key) => key !== id);
    const next = selected && remaining.includes(selected) ? selected : remaining[Math.min(ids.indexOf(id), remaining.length - 1)];
    const restoreFocus = scroller?.contains(document.activeElement);
    onClose(remaining, next);
    if (restoreFocus) void tick().then(() => scroller?.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus());
  }

  $effect(() => {
    if (!selected || !overflow || !scroller) return;
    const tab = scroller.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!tab) return;
    const left = tab.offsetLeft;
    if (left < scroller.scrollLeft) scroller.scrollLeft = left;
    else if (left + tab.offsetWidth > scroller.scrollLeft + width) scroller.scrollLeft = left + tab.offsetWidth - width;
  });
</script>

{#snippet scroll(direction: -1 | 1)}
  {#if overflow}
    <button type="button" class="quiet-action arrow" aria-label={direction < 0 ? 'Scroll files left' : 'Scroll files right'}
      onclick={() => scroller?.scrollBy({ left: direction * width * .8 })}>
      <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2">
        <path d={icons.chevron} transform={`rotate(${-90 * direction} 12 12)`} />
      </svg>
    </button>
  {/if}
{/snippet}

{#if files.length}
  <div class="tab-row">
    <span hidden id={dirtyHint}>Unsaved changes</span>
    {@render scroll(-1)}
    <div class="viewport" bind:this={scroller} bind:clientWidth={width}>
      <div class="proof-tabs" role="tablist" aria-label="Open files" bind:offsetWidth={content}
        use:tabKeys={(index) => onSelect(files[index]!.id)}>
        {#each files as file (file.id)}
          <button type="button" role="tab" class:dirty={file.dirty} aria-selected={selected === file.id}
            aria-describedby={file.dirty ? dirtyHint : undefined} tabindex={selected === file.id ? 0 : -1}
            {@attach overflowTooltip(() => file.path)}
            onclick={() => onSelect(file.id)}
            onauxclick={(event) => { if (event.button === 1) { event.preventDefault(); close(file.id); } }}
            onkeydown={(event) => { if (event.key === 'Delete') close(file.id); }}>{file.label}</button>
        {/each}
      </div>
    </div>
    {@render scroll(1)}
    {#if selected && files.length > 1}
      <button type="button" class="quiet-action" onclick={() => close(selected, true)}>Close others</button>
    {/if}
  </div>
{/if}

<style>
  .tab-row { display: flex; align-items: center; gap: var(--space-1); min-inline-size: 0; border-bottom: 1px solid var(--line); }
  .viewport { position: relative; min-inline-size: 0; flex: 1; overflow-x: auto; }
  .proof-tabs { width: max-content; flex-wrap: nowrap; border: 0; }
  button { flex: none; white-space: nowrap; font-size: var(--text-label); }
  [role='tab'] { max-inline-size: min(32ch, 60vw); overflow: hidden; text-overflow: ellipsis; font-family: var(--mono); }
  .arrow { padding-inline: var(--space-1); }
  svg { display: block; width: 16px; height: 16px; }
</style>
