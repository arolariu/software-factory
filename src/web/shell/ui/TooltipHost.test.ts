import { mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import TooltipHost from './TooltipHost.svelte';
import GlossaryTerm from './GlossaryTerm.svelte';
import { disabledReason, overflowTooltip, tooltip } from './tooltip.svelte.js';

const target = document.createElement('div');
const dialog = document.createElement('dialog');
const button = document.createElement('button');
let host: ReturnType<typeof mount>;
let detach: (() => void) | void;
const tip = () => target.querySelector<HTMLElement>('[role=tooltip]');
beforeEach(() => {
  document.body.append(target);
  target.append(dialog);
  dialog.append(button);
  button.textContent = 'Save';
  dialog.showModal();
  button.blur();
  host = mount(TooltipHost, { target });
});
afterEach(async () => {
  detach?.();
  detach = undefined;
  await unmount(host);
  dialog.close();
  target.remove();
  button.removeAttribute('style');
  vi.useRealTimers();
});

it('delays the first hover, clamps long help and shows a warm handoff immediately', async () => {
  vi.useFakeTimers();
  detach = tooltip('Long'.repeat(120))(button);
  button.dispatchEvent(new PointerEvent('pointerenter'));
  await vi.advanceTimersByTimeAsync(179);
  expect(tip()).toBeNull();
  await vi.advanceTimersByTimeAsync(1);
  expect(tip()?.getBoundingClientRect().right).toBeLessThanOrEqual(innerWidth - 8);
  button.dispatchEvent(new PointerEvent('pointerleave'));
  await vi.advanceTimersByTimeAsync(160);
  expect(tip()).toBeNull();
  button.dispatchEvent(new PointerEvent('pointerenter'));
  await tick();
  expect(tip()).not.toBeNull();
});

it('explains a blocked action without letting Enter or a click execute it', async () => {
  const save = vi.fn();
  button.addEventListener('click', save);
  detach = disabledReason(() => 'Choose a runtime first.')(button);
  expect(button.getAttribute('aria-disabled')).toBe('true');
  button.focus();
  await tick();
  expect(tip()?.textContent).toContain('Choose a runtime');
  expect(button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', cancelable: true }))).toBe(true);
  await userEvent.keyboard('{Enter}');
  button.click();
  expect(save).not.toHaveBeenCalled();
  await userEvent.keyboard('{Escape}');
  expect(dialog.open).toBe(true);
  expect(tip()).toBeNull();
  button.removeEventListener('click', save);
});

it('hides help when the anchor is fully clipped by a nested scroller', async () => {
  const viewport = document.createElement('div');
  viewport.style.cssText = 'height:60px;overflow:auto';
  const space = document.createElement('div');
  space.style.height = '160px';
  dialog.append(viewport);
  viewport.append(button, space);
  try {
    detach = tooltip('Context')(button);
    button.focus();
    await tick();
    viewport.scrollTop = 10;
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    expect(tip()?.textContent).toContain('Context');
    viewport.scrollTop = 100;
    await vi.waitFor(() => expect(tip()).toBeNull());
    expect(dialog.open).toBe(true);
  } finally {
    dialog.append(button);
    viewport.remove();
  }
});

it('only describes clipped labels', async () => {
  detach = overflowTooltip()(button);
  button.focus();
  await tick();
  expect(tip()).toBeNull();
  button.blur();
  button.style.cssText = 'width: 4px; overflow: hidden; white-space: nowrap';
  button.focus();
  await tick();
  expect(tip()?.textContent).toContain('Save');
});

it('keeps modal help interactive while the pointer leaves its anchor and releases it on dismissal', async () => {
  detach = tooltip('Detailed explanation.\n'.repeat(100))(button);
  button.focus();
  await tick();
  const panel = tip()!;
  const rect = panel.getBoundingClientRect();
  expect(document.elementFromPoint(rect.left + 10, rect.top + 10)).toBe(panel);
  expect(dialog.contains(panel)).toBe(true);
  expect(panel.scrollHeight).toBeGreaterThan(panel.clientHeight);
  vi.useFakeTimers();
  button.dispatchEvent(new PointerEvent('pointerleave'));
  panel.dispatchEvent(new PointerEvent('pointerenter'));
  await vi.advanceTimersByTimeAsync(250);
  expect(panel.isConnected).toBe(true);
  panel.dispatchEvent(new PointerEvent('pointerleave'));
  await vi.advanceTimersByTimeAsync(250);
  expect(panel.isConnected).toBe(false);
  expect(button.hasAttribute('aria-describedby')).toBe(false);
  expect(dialog.open).toBe(true);
});

it('ignores a delayed close event when a modal has already reopened', async () => {
  const closed = new Promise<void>((resolve) => dialog.addEventListener('close', () => resolve(), { once: true }));
  dialog.close();
  dialog.showModal();
  button.blur();
  detach = tooltip('New help')(button);
  button.focus();
  await tick();
  await closed;
  await tick();
  expect(tip()?.textContent).toContain('New help');
  dialog.close();
  await vi.waitFor(() => expect(tip()).toBeNull());
  expect(button.hasAttribute('aria-describedby')).toBe(false);
});

it('preserves field guidance when right-aligned help opens, is hovered and closes', async () => {
  const hint = document.createElement('span');
  hint.textContent = 'Unsaved changes';
  hint.id = 'dirty-hint';
  dialog.append(hint);
  button.setAttribute('aria-describedby', hint.id);
  try {
    detach = tooltip({ text: 'File details', detail: 'Draft', placement: 'right' })(button);
    button.focus();
    await tick();
    expect(button.getAttribute('aria-describedby')?.split(' ')).toEqual([hint.id, tip()?.id]);
    expect(tip()!.getBoundingClientRect().left).toBeGreaterThan(button.getBoundingClientRect().right);
    button.blur();
    await tick();
    expect(button.getAttribute('aria-describedby')).toBe(hint.id);
  } finally {
    button.removeAttribute('aria-describedby');
    hint.remove();
  }
});

it('dismisses a glossary popover before the parent dialog', async () => {
  const app = mount(GlossaryTerm, { target: dialog, props: { term: 'reviewed_head' } });
  const trigger = dialog.querySelector<HTMLButtonElement>('[aria-haspopup]')!;
  trigger.click();
  await tick();
  expect(dialog.querySelector('[role=dialog]')?.textContent).toContain('exact commit');
  await userEvent.keyboard('{Escape}');
  expect(trigger.getAttribute('aria-expanded')).toBe('false');
  expect(dialog.open).toBe(true);
  expect(document.activeElement).toBe(trigger);
  await unmount(app);
});
