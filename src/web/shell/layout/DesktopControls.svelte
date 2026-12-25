<script lang="ts">
  import { onMount } from 'svelte';
  import { requestQuit, requestZoom, type DesktopPlatform } from '../desktop.js';
  import type { ToastQueue } from '../feedback/toasts.svelte.js';
  import { desktopCommands, desktopKey, type DesktopCommand } from '../ui/desktop-keys.js';
  import { icons } from '../ui/icons.js';
  import { tooltip } from '../ui/tooltip.svelte.js';

  const { platform, toasts, onReload, onFind }: {
    platform: DesktopPlatform; toasts: ToastQueue; onReload: () => void; onFind: () => void;
  } = $props();
  const buttons = { back: icons.back, forward: icons.forward, reload: icons.refresh };

  let zooming = false;
  let lastZoom = 0;

  async function zoom(step: Parameters<typeof requestZoom>[0]) {
    if (zooming) return;
    zooming = true;
    try {
      const percent = await requestZoom(step);
      toasts.dismiss(lastZoom);
      lastZoom = toasts.push({ tone: 'info', message: `Zoom ${percent}%`, durationMs: 1_500 });
    } catch {
      toasts.push({ tone: 'error', message: 'Could not change the zoom.' });
    }
    zooming = false;
  }

  export function run(command: DesktopCommand) {
    switch (command) {
      case 'back': history.back(); break;
      case 'forward': history.forward(); break;
      case 'reload': onReload(); break;
      case 'find': onFind(); break;
      case 'zoom-in': void zoom('in'); break;
      case 'zoom-out': void zoom('out'); break;
      case 'zoom-reset': void zoom('reset'); break;
      case 'quit': requestQuit().catch(() => { toasts.push({ tone: 'error', message: 'Could not quit. Use the tray instead.' }); }); break;
    }
  }

  function onkeydown(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing) return;
    const command = desktopKey(event, platform);
    if (!command) return;
    // The web view would reload without asking about drafts, or go back a second time.
    event.preventDefault();
    if (!event.repeat || command.startsWith('zoom')) run(command);
  }

  onMount(() => {
    const listening = new AbortController();
    let turned = 0;
    // A wheel sends one large step, and a touchpad many small ones. macOS has the menu for this.
    if (platform !== 'macos') window.addEventListener('wheel', (event) => {
      if (!event.ctrlKey) return;
      event.preventDefault();
      turned = Math.sign(turned) === -Math.sign(event.deltaY) ? event.deltaY : turned + event.deltaY;
      if (Math.abs(turned) < 50) return;
      run(turned < 0 ? 'zoom-in' : 'zoom-out');
      turned = 0;
    }, { passive: false, signal: listening.signal });
    return () => listening.abort();
  });
</script>

<svelte:window {onkeydown} />

<div role="group" aria-label="Page">
  {#each desktopCommands(platform) as { command, label, keys } (command)}
    {#if command === 'back' || command === 'forward' || command === 'reload'}
      <button type="button" aria-label={label} {@attach tooltip(`${label} (${keys})`)} onclick={() => run(command)}>
        <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d={buttons[command]} vector-effect="non-scaling-stroke" /></svg>
      </button>
    {/if}
  {/each}
</div>

<style>
  div { display: flex; flex: none; gap: var(--space-1); }
  button { display: inline-grid; place-items: center; inline-size: var(--control); padding: 0; border-color: transparent; background: transparent; }
  button:hover { background: var(--quiet); }
  svg { inline-size: 16px; block-size: 16px; }
</style>