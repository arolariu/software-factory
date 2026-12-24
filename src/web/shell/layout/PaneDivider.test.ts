import { mount, tick, unmount } from 'svelte';
import { fromStore, writable } from 'svelte/store';
import { expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import PaneDivider from './PaneDivider.svelte';
import { preferences } from '../ui/preferences.svelte.js';

async function divider(axis: 'x' | 'y', storageKey?: string, endPane?: string) {
  const target = document.createElement('div');
  target.style.cssText = 'display:flex;width:700px;height:500px';
  target.innerHTML = '<div id="records"></div>';
  document.body.append(target);
  const sizes: number[] = [];
  const value = fromStore(writable(240));
  const max = fromStore(writable(400));
  const app = mount(PaneDivider, { target, props: {
    axis, label: 'Records', initial: 240, min: 200,
    ...(storageKey && { storageKey }),
    ...(endPane && { endPane }),
    get value() { return value.current; },
    get max() { return max.current; },
    onResize(px: number) { sizes.push(px); value.current = px; },
  } });
  await tick();
  const bar = target.querySelector<HTMLElement>('[role="separator"]')!;
  return { bar, sizes, max, async dispose() { await unmount(app); target.remove(); } };
}

it('restores user sizes across mounts but never persists automatic viewport clamps', async () => {
  const first = await divider('x', 'test.register');
  first.bar.focus();
  await userEvent.keyboard('{End}');
  first.max.current = 280;
  await tick();
  await first.dispose();
  const second = await divider('x', 'test.register');
  expect(second.bar.getAttribute('aria-valuenow')).toBe('400');
  second.bar.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
  await second.dispose();
  const third = await divider('x', 'test.register');
  expect(third.bar.getAttribute('aria-valuenow')).toBe('240');
  await third.dispose();
});

it('writes only the final size and cancels the next gesture without a stale write', async () => {
  const key = 'test.finish';
  const { bar, sizes, dispose } = await divider('x', key);
  const save = vi.spyOn(preferences, 'setPaneSize');
  const capture = vi.spyOn(bar, 'setPointerCapture').mockImplementation(() => {});
  const pointer = (type: string, clientX: number) =>
    bar.dispatchEvent(new PointerEvent(type, { pointerId: 1, clientX, bubbles: true }));
  try {
    pointer('pointerdown', 100);
    pointer('pointermove', 111);
    pointer('pointermove', 135);
    expect(save).not.toHaveBeenCalled();
    pointer('pointerup', 135);
    pointer('lostpointercapture', 135);
    await tick();
    expect(save).toHaveBeenCalledExactlyOnceWith(key, 275);
    pointer('pointerdown', 135);
    pointer('pointermove', 210);
    await tick();
    pointer('pointercancel', 210);
    pointer('lostpointercapture', 210);
    expect(sizes.at(-1)).toBe(275);
    expect(save).toHaveBeenCalledOnce();
  } finally {
    save.mockRestore();
    capture.mockRestore();
    preferences.resetPaneSize(key);
    await dispose();
  }
});

it('resizes and resets a bounded pane and stops moving on lost capture', async () => {
  const { bar, sizes, dispose } = await divider('x');
  try {
    expect(bar.getAttribute('aria-controls')).toBe('records');
    expect(bar.getAttribute('aria-orientation')).toBe('vertical');
    const capture = vi.spyOn(bar, 'setPointerCapture').mockImplementation(() => {});
    const pointer = (name: string, clientX: number) =>
      bar.dispatchEvent(new PointerEvent(name, { pointerId: 1, clientX, bubbles: true }));
    pointer('pointerdown', 100);
    expect(capture).toHaveBeenCalledWith(1);
    pointer('pointermove', 135);
    pointer('lostpointercapture', 135);
    pointer('pointermove', 160);
    bar.focus();
    await userEvent.keyboard('{End}{Enter}');
    expect(sizes).toEqual([275, 400, 240]);
    await userEvent.keyboard('{ArrowLeft}{ArrowRight}{Home}{ArrowLeft}');
    expect(sizes.slice(3)).toEqual([232, 240, 200]);
  } finally { await dispose(); }
});

it('uses up/down for horizontal separators and clamps when the container shrinks', async () => {
  const { bar, sizes, max, dispose } = await divider('y');
  try {
    expect(bar.getAttribute('aria-orientation')).toBe('horizontal');
    bar.focus();
    await userEvent.keyboard('{ArrowLeft}{ArrowDown}{ArrowUp}{End}');
    max.current = 220;
    await tick();
    expect(sizes).toEqual([248, 240, 400, 220]);
    expect(bar.getAttribute('aria-valuenow')).toBe('220');
  } finally { await dispose(); }
});

it('grows an end drawer upward and ignores competing pointers during a drag', async () => {
  const { bar, dispose } = await divider('y', 'test.drawer', 'evidence');
  try {
    const capture = vi.spyOn(bar, 'setPointerCapture').mockImplementation(() => {});
    const pointer = (type: string, pointerId: number, clientY: number) =>
      bar.dispatchEvent(new PointerEvent(type, { pointerId, clientY, bubbles: true }));
    pointer('pointerdown', 1, 300);
    pointer('pointerdown', 2, 250);
    pointer('pointermove', 2, 120);
    pointer('pointermove', 1, 260);
    pointer('lostpointercapture', 1, 260);
    await tick();
    expect(capture).toHaveBeenCalledExactlyOnceWith(1);
    expect(bar.getAttribute('aria-valuenow')).toBe('280');
    bar.focus();
    await userEvent.keyboard('{ArrowDown}');
    expect(bar.getAttribute('aria-valuenow')).toBe('272');
    await userEvent.keyboard('{Enter}');
    expect(bar.getAttribute('aria-valuenow')).toBe('240');
  } finally { await dispose(); }
});
