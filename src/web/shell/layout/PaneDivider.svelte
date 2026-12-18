<script lang="ts">
  import { onDestroy } from 'svelte';
  import { PANE_DIVIDER_KEYBOARD_STEP_PX } from '../constants.js';
  import { tooltip } from '../ui/tooltip.svelte.js';
  import { preferences } from '../ui/preferences.svelte.js';

  const { label, axis, value, min, max, initial, onResize, endPane, controlledPane,
    direction, storageKey, strictMax }: {
    label: string; axis: 'x' | 'y'; value: number; min: number; max: number; initial: number;
    onResize: (px: number) => void;
    endPane?: string;
    controlledPane?: string;
    direction?: 1 | -1;
    storageKey?: string;
    strictMax?: number;
  } = $props();
  const uid = $props.id();
  let bar: HTMLDivElement;
  let controls = $state<string>();
  let drag = $state<{ id: number; origin: number; start: number; current: number; element: HTMLDivElement }>();
  const vertical = $derived(axis === 'x');
  const limit = $derived(Math.max(min, max));
  const resizeDirection = $derived(direction ?? (endPane ? -1 : 1));
  const coordinate = (event: PointerEvent) => vertical ? event.clientX : event.clientY;

  $effect(() => {
    if (controlledPane || endPane) { controls = controlledPane ?? endPane; return; }
    const pane = bar.previousElementSibling;
    if (pane) controls = pane.id ||= `${uid}-pane`;
  });

  function resize(px: number, save = true) {
    const bounded = Math.max(min, Math.min(limit, Math.round(px)));
    if (save && storageKey) preferences.setPaneSize(storageKey, bounded);
    if (bounded !== value) onResize(bounded);
    return bounded;
  }
  let restored: string | undefined;
  $effect(() => {
    if (storageKey && storageKey !== restored) {
      restored = storageKey;
      resize(preferences.getPaneSize(storageKey, value, min, limit, strictMax), false);
    } else resize(value, false);
  });

  function reset() {
    cancelDrag();
    if (storageKey) preferences.resetPaneSize(storageKey);
    resize(initial, false);
  }

  function startDrag(event: PointerEvent) {
    if (event.button !== 0 || drag) return;
    event.preventDefault();
    bar.focus({ preventScroll: true });
    bar.setPointerCapture(event.pointerId);
    drag = { id: event.pointerId, start: value, current: value, origin: coordinate(event), element: bar };
  }

  function move(event: PointerEvent) {
    if (drag?.id !== event.pointerId) return;
    event.preventDefault();
    drag.current = resize(drag.start + (coordinate(event) - drag.origin) * resizeDirection, false);
  }

  function finishDrag(pointerId: number, release: boolean) {
    const active = drag;
    if (active?.id !== pointerId) return;
    drag = undefined;
    if (storageKey && active.current !== active.start) preferences.setPaneSize(storageKey, active.current);
    if (release) {
      try {
        if (active.element.hasPointerCapture(pointerId)) active.element.releasePointerCapture(pointerId);
      } catch { /* The browser may already have released capture during cancellation. */ }
    }
  }

  function stopDrag(event: PointerEvent) {
    finishDrag(event.pointerId, event.type !== 'lostpointercapture');
  }

  function cancelDrag() {
    if (drag) finishDrag(drag.id, true);
  }

  onDestroy(cancelDrag);

  function keydown(event: KeyboardEvent) {
    const { key } = event;
    if (!['Home', 'End', 'Enter', vertical ? 'ArrowRight' : 'ArrowDown', vertical ? 'ArrowLeft' : 'ArrowUp'].includes(key)) return;
    const current = drag?.current ?? value;
    cancelDrag();
    if (key === 'Home') resize(min);
    else if (key === 'End') resize(limit);
    else if (key === 'Enter') reset();
    else if (key === (vertical ? 'ArrowRight' : 'ArrowDown')) resize(current + PANE_DIVIDER_KEYBOARD_STEP_PX * resizeDirection);
    else resize(current - PANE_DIVIDER_KEYBOARD_STEP_PX * resizeDirection);
    event.preventDefault();
  }
</script>

<svelte:window onblur={cancelDrag} />

<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions (ARIA window splitters require a focusable separator.) -->
<div bind:this={bar} role="separator" tabindex="0" aria-label={label} aria-controls={controls}
  aria-orientation={vertical ? 'vertical' : 'horizontal'} aria-valuenow={value} aria-valuemin={min}
  aria-valuemax={limit} aria-valuetext={`${value} pixels`} {@attach tooltip(`${label}: drag or use arrow keys. Enter or double-click resets.`)}
  class:vertical class:dragging={!!drag} onpointerdown={startDrag} onpointermove={move}
  onpointerup={stopDrag} onpointercancel={stopDrag} onlostpointercapture={stopDrag}
  onkeydown={keydown} ondblclick={reset}></div>

<style>
  div {
    position: relative; z-index: 1; align-self: stretch; justify-self: stretch;
    block-size: 8px; cursor: row-resize; touch-action: none; user-select: none;
  }
  .vertical { inline-size: 8px; block-size: auto; cursor: col-resize; }
  div::before, div::after { content: ''; position: absolute; inset: 0; margin: auto; }
  div::before { block-size: 1px; background: var(--line); }
  div::after { inset-block: -4px; }
  .vertical::before { inline-size: 1px; block-size: auto; }
  .vertical::after { inset: 0 -4px; }
  div:is(:hover, :focus-visible, .dragging) { background: var(--selection); }
  div:is(:hover, :focus-visible, .dragging)::before { background: var(--action); }
  @media (pointer: coarse) {
    div::after { inset-block: -8px; }
    .vertical::after { inset: 0 -8px; }
  }
</style>
