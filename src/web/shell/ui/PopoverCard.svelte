<script lang="ts">
  import { type Snippet, tick } from 'svelte';
  import { help, pinPanel } from './tooltip.svelte.js';
  import { icons } from './icons.js';

  const { label, children, iconOnly = false }: { label: string; children: Snippet; iconOnly?: boolean } = $props();
  const id = $props.id();
  let trigger: HTMLButtonElement;
  let open = $state(false);
  function connect(panel: HTMLElement) {
    const release = pinPanel(panel, trigger, 'bottom', true);
    panel.focus({ preventScroll: true });
    const close = (event: Event) => {
      if (event instanceof KeyboardEvent) {
        if (event.key !== 'Escape' || help.active) return;
        event.preventDefault();
        event.stopPropagation();
        void tick().then(() => trigger.focus());
      } else if (event.target instanceof Node && (trigger.contains(event.target) || panel.contains(event.target))) return;
      open = false;
    };
    window.addEventListener('keydown', close, true);
    document.addEventListener('pointerdown', close, true);
    document.addEventListener('focusin', close);
    return () => {
      window.removeEventListener('keydown', close, true);
      document.removeEventListener('pointerdown', close, true);
      document.removeEventListener('focusin', close);
      release();
    };
  }
</script>

<button type="button" class="trigger" bind:this={trigger} aria-haspopup="dialog" aria-expanded={open}
  aria-controls={open ? id : undefined} aria-label={label} onclick={() => { open = !open; }}>
  {#if iconOnly}
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round">
      <path d={icons.information} />
    </svg>
  {:else}{label}{/if}
</button>
{#if open}
  <div {id} class="card" tabindex="-1" role="dialog" aria-label={label} {@attach connect}>
    {@render children()}
  </div>
{/if}

<style>
  .trigger { min-block-size: var(--target); min-inline-size: var(--target); padding: 0; border: 0; background: transparent; color: inherit; font: inherit; text-decoration: underline dotted; text-underline-offset: .22em; text-align: start; }
  .trigger:hover, .trigger[aria-expanded=true] { color: var(--action); }
  svg { inline-size: 16px; block-size: 16px; vertical-align: middle; }
  .card { display: grid; gap: var(--space-3); justify-items: start; text-align: start; font: var(--text-body)/1.4 var(--font-ui);
    inline-size: max-content; max-block-size: min(70dvh, 480px); overflow: auto; overflow-wrap: anywhere; white-space: normal;
    padding: var(--space-4); z-index: 6; background: var(--surface); color: var(--ink); border: 1px solid var(--line);
    border-radius: var(--radius); box-shadow: 0 6px 24px color-mix(in srgb, var(--ink) 18%, transparent); }
</style>
