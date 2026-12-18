import { mount, tick, unmount } from 'svelte';
import { fromStore, writable } from 'svelte/store';
import { afterEach, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { preferences } from '../ui/preferences.svelte.js';
import PaneDivider from './PaneDivider.svelte';

async function divider(axis: 'x' | 'y', storageKey?: string, endPane?: string, options: {
  controlledPane?: string; direction?: 1 | -1; strictMax?: number;
} = {}) {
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
    ...options,
    get value() { return value.current; },
    get max() { return max.current; },
    onResize(px: number) { sizes.push(px); value.current = px; },
  } });
  await tick();
  const bar = target.querySelector<HTMLElement>('[role="separator"]')!;
  return { bar, sizes, max, async dispose() { await unmount(app); target.remove(); } };
}

afterEach(() => localStorage.removeItem('sf.panes'));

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

it('grows an explicitly controlled leading pane in the positive direction', async () => {
  const { bar, sizes, dispose } = await divider('x', undefined, undefined, { controlledPane: 'rail' });
  try {
    expect(bar.getAttribute('aria-controls')).toBe('rail');
    const pointer = (type: string, clientX: number) =>
      bar.dispatchEvent(new PointerEvent(type, { pointerId: 1, clientX, button: 0, bubbles: true, cancelable: true }));
    pointer('pointerdown', 100);
    pointer('pointermove', 124);
    pointer('pointerup', 124);
    expect(sizes).toEqual([264]);
    bar.focus();
    await userEvent.keyboard('{ArrowRight}{ArrowLeft}');
    expect(sizes).toEqual([264, 272, 264]);
  } finally { await dispose(); }
});

it.each(['pointerup', 'pointercancel', 'lostpointercapture'] as const)(
  'settles a drag once on %s and releases or observes capture correctly',
  async (ending) => {
    const key = `test.finish.${ending}`;
    const { bar, sizes, dispose } = await divider('x', key, undefined, { controlledPane: 'rail' });
    try {
      const release = vi.spyOn(bar, 'releasePointerCapture').mockImplementation(() => {});
      vi.spyOn(bar, 'hasPointerCapture').mockReturnValue(ending !== 'lostpointercapture');
      const pointer = (type: string, clientX: number) =>
        bar.dispatchEvent(new PointerEvent(type, { pointerId: 1, clientX, button: 0, bubbles: true, cancelable: true }));
      pointer('pointerdown', 100);
      pointer('pointermove', 131);
      expect(JSON.parse(localStorage.getItem('sf.panes') ?? '{}')[key]).toBeUndefined();
      pointer(ending, 131);
      pointer('pointermove', 160);
      pointer('pointerup', 160);
      expect(sizes).toEqual([271]);
      expect(JSON.parse(localStorage.getItem('sf.panes') ?? '{}')[key]).toBe(271);
      expect(release).toHaveBeenCalledTimes(ending === 'lostpointercapture' ? 0 : 1);
    } finally { await dispose(); }
  },
);

it('uses strict static bounds only when requested during restoration', async () => {
  preferences.setPaneSize('test.strict', 420);
  preferences.setPaneSize('test.normal', 420);
  const strict = await divider('x', 'test.strict', undefined, { strictMax: 400 });
  expect(strict.bar.getAttribute('aria-valuenow')).toBe('240');
  await strict.dispose();
  const normal = await divider('x', 'test.normal');
  expect(normal.bar.getAttribute('aria-valuenow')).toBe('400');
  await normal.dispose();
});

it('focuses the separator on pointer start and allows keyboard resizing after release', async () => {
  const { bar, dispose } = await divider('x', 'test.focus');
  try {
    const other = document.createElement('button');
    bar.parentElement!.append(other);
    other.focus();
    vi.spyOn(bar, 'setPointerCapture').mockImplementation(() => {});
    const focus = vi.spyOn(bar, 'focus');
    const pointer = (type: string, clientX: number) => bar.dispatchEvent(new PointerEvent(type, {
      pointerId: 1, clientX, button: 0, bubbles: true, cancelable: true,
    }));
    pointer('pointerdown', 100);
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(document.activeElement).toBe(bar);
    pointer('pointermove', 120);
    pointer('pointerup', 120);
    await tick();
    await userEvent.keyboard('{ArrowRight}');
    expect(bar.getAttribute('aria-valuenow')).toBe('268');
    expect(JSON.parse(localStorage.getItem('sf.panes')!)['test.focus']).toBe(268);
  } finally { await dispose(); }
});

it.each([
  ['ArrowRight', 278, 278],
  ['Home', 200, 200],
  ['End', 400, 400],
  ['Enter', 240, undefined],
])('keeps %s as the final choice when a pointer drag is active', async (key, expected, stored) => {
  const { bar, dispose } = await divider('x', 'test.keyboard');
  try {
    vi.spyOn(bar, 'setPointerCapture').mockImplementation(() => {});
    const release = vi.spyOn(bar, 'releasePointerCapture').mockImplementation(() => {});
    vi.spyOn(bar, 'hasPointerCapture').mockReturnValue(true);
    const pointer = (type: string, clientX: number) => bar.dispatchEvent(new PointerEvent(type, {
      pointerId: 1, clientX, button: 0, bubbles: true, cancelable: true,
    }));
    pointer('pointerdown', 100);
    pointer('pointermove', 130);
    bar.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(release).not.toHaveBeenCalled();
    bar.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    pointer('pointerup', 130);
    await tick();
    expect(release).toHaveBeenCalledOnce();
    expect(Number(bar.getAttribute('aria-valuenow'))).toBe(expected);
    expect(JSON.parse(localStorage.getItem('sf.panes') ?? '{}')['test.keyboard']).toBe(stored);
  } finally { await dispose(); }
  const restored = await divider('x', 'test.keyboard');
  try { expect(Number(restored.bar.getAttribute('aria-valuenow'))).toBe(expected); }
  finally { await restored.dispose(); }
});

it('settles and releases an active drag on unmount', async () => {
  const { bar, dispose } = await divider('x', 'test.unmount');
  vi.spyOn(bar, 'setPointerCapture').mockImplementation(() => {});
  const release = vi.spyOn(bar, 'releasePointerCapture').mockImplementation(() => {});
  vi.spyOn(bar, 'hasPointerCapture').mockReturnValue(true);
  for (const [type, clientX] of [['pointerdown', 100], ['pointermove', 145]] as const) {
    bar.dispatchEvent(new PointerEvent(type, { pointerId: 1, clientX, button: 0, bubbles: true, cancelable: true }));
  }
  await tick();
  expect(JSON.parse(localStorage.getItem('sf.panes') ?? '{}')['test.unmount']).toBeUndefined();
  await dispose();
  expect(JSON.parse(localStorage.getItem('sf.panes')!)['test.unmount']).toBe(285);
  expect(release).toHaveBeenCalledOnce();
  const restored = await divider('x', 'test.unmount');
  try { expect(restored.bar.getAttribute('aria-valuenow')).toBe('285'); }
  finally { await restored.dispose(); }
});
