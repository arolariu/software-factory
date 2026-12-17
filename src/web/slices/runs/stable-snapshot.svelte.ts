import { untrack } from 'svelte';
import type { RunsOverview } from './control-room-client.js';

/** Pause visual updates during inspection, never access loss or a repository change. */
export function createBufferedData(readLive: () => RunsOverview | null, shouldHold: () => boolean = () => false) {
  let current = $state.raw<RunsOverview | null>(null);
  let hovered = $state(false);
  let focused = $state(false);
  const live = $derived(readLive());
  const permissions = (data: RunsOverview) => data.repositories.map((repo) => repo.connectionId).sort().join(',');
  $effect.pre(() => {
    const previous = untrack(() => current);
    if (!live || !previous || !(hovered || focused || shouldHold()) || permissions(live) !== permissions(previous)) {
      current = live;
    }
  });

  function track(node: HTMLElement) {
    const controller = new AbortController();
    const { signal } = controller;
    node.addEventListener('pointerenter', (event) => { hovered = event.pointerType !== 'touch'; }, { signal });
    node.addEventListener('pointerleave', () => { hovered = false; }, { signal });
    node.addEventListener('focusin', (event) => {
      focused = event.target instanceof Element && event.target.matches(':focus-visible');
    }, { signal });
    node.addEventListener('focusout', () => {
      // Removing a focused row fires focusout synchronously during Svelte's DOM commit.
      queueMicrotask(() => { if (!signal.aborted && !node.contains(document.activeElement)) focused = false; });
    }, { signal });
    return () => { controller.abort(); hovered = focused = false; };
  }

  return {
    get current() { return current; },
    get hasBufferedUpdate() { return current !== live; },
    flush() { current = live; },
    track,
  };
}
