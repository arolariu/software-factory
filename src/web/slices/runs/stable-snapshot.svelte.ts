import { untrack } from 'svelte';
import { SvelteSet } from 'svelte/reactivity';
import type { RunsOverview } from './control-room-client.js';

/** Pause visual updates during inspection, never access loss or a repository change. */
export function createBufferedData(readLive: () => RunsOverview | null, shouldHold: () => boolean = () => false) {
  let current = $state.raw<RunsOverview | null>(null);
  const hovered = new SvelteSet<HTMLElement>();
  const focused = new SvelteSet<HTMLElement>();
  const live = $derived(readLive());
  const permissions = (data: RunsOverview) => data.repositories.map((repo) => repo.connectionId).sort().join(',');
  $effect.pre(() => {
    const previous = untrack(() => current);
    if (!live || !previous || !(hovered.size || focused.size || shouldHold()) || permissions(live) !== permissions(previous)) {
      current = live;
    }
  });

  function track(node: HTMLElement) {
    const controller = new AbortController();
    const { signal } = controller;
    node.addEventListener('pointerenter', (event) => { if (event.pointerType !== 'touch') hovered.add(node); }, { signal });
    node.addEventListener('pointerleave', () => { hovered.delete(node); }, { signal });
    node.addEventListener('focusin', (event) => {
      if (event.target instanceof Element && event.target.matches(':focus-visible')) focused.add(node);
      else focused.delete(node);
    }, { signal });
    node.addEventListener('focusout', () => {
      // Removing a focused row fires focusout synchronously during Svelte's DOM commit.
      queueMicrotask(() => { if (!signal.aborted && !node.contains(document.activeElement)) focused.delete(node); });
    }, { signal });
    return () => { controller.abort(); hovered.delete(node); focused.delete(node); };
  }

  return {
    get current() { return current; },
    get hasBufferedUpdate() { return current !== live; },
    flush() { current = live; },
    track,
  };
}
