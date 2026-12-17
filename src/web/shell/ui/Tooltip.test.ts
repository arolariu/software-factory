import { mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import Tooltip from './Tooltip.svelte';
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
  host = mount(Tooltip, { target });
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
  const app = mount(GlossaryTerm, { target: dialog, props: { term: 'loadout' } });
  const trigger = dialog.querySelector<HTMLButtonElement>('[aria-haspopup]')!;
  trigger.click();
  await tick();
  expect(dialog.querySelector('[role=dialog]')?.textContent).toContain('BYOC');
  await userEvent.keyboard('{Escape}');
  expect(trigger.getAttribute('aria-expanded')).toBe('false');
  expect(dialog.open).toBe(true);
  expect(document.activeElement).toBe(trigger);
  await unmount(app);
});
