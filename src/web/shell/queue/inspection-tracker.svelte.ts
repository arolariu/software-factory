import { SvelteSet } from 'svelte/reactivity';

export function createInspectionTracker() {
  const hovered = new SvelteSet<HTMLElement>();
  const focused = new SvelteSet<HTMLElement>();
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

  return { get active() { return !!(hovered.size || focused.size); }, track };
}
