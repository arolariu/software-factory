import { mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import ToastHost from './ToastHost.svelte';
import { createToastQueue, toastDurationMs, type ToastQueue } from './toasts.svelte.js';
import '../../portal.css';

let target: HTMLDivElement;
let toasts: ToastQueue;
let app: ReturnType<typeof mount> | undefined;

beforeEach(async () => {
  // A pointer left on a previous action pauses the next toast on entry.
  await cdp().send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 });
  target = document.createElement('div');
  document.body.append(target);
  toasts = createToastQueue();
  app = mount(ToastHost, { target, props: { toasts } });
});

afterEach(async () => {
  if (app) await unmount(app);
  app = undefined;
  toasts.dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
  target.remove();
});

it('keeps three visible during a burst without losing focused or concealed actions', async () => {
  vi.useFakeTimers();
  const undo = vi.fn();
  const id = toasts.push({ message: 'Removed', action: { label: 'Undo', onAction: undo } });
  await tick();
  const action = page.getByRole('button', { name: 'Undo' }).element() as HTMLButtonElement;
  action.focus();
  toasts.push({ message: 'Failed', tone: 'error' });
  for (let n = 1; n <= 4; n++) toasts.show(`Result ${n}`);
  await tick();
  const visible = () => [...target.querySelectorAll('[data-toast]:not([hidden])')];
  expect(visible()).toHaveLength(3);
  expect(document.activeElement).toBe(action);
  const more = page.getByRole('button', { name: /More notifications.*3/ }).element() as HTMLButtonElement;
  more.focus();
  await tick();
  expect(visible().map((row) => row.querySelector('p')?.textContent)).toEqual(['Result 2', 'Result 3', 'Result 4']);
  expect(toasts.entries.slice(0, 3).map((entry) => entry.paused)).toEqual([true, true, false]);
  await vi.advanceTimersByTimeAsync(4_000);
  more.click();
  await tick();
  expect(visible()).toHaveLength(6);
  expect(toasts.entries[0]?.remaining).toBe(toastDurationMs);
  action.focus();
  expect(document.activeElement).toBe(action);
  action.click();
  toasts.runActivation(id);
  await tick();
  expect(undo).toHaveBeenCalledOnce();
  await expect.element(page.getByRole('button', { name: 'Show fewer notifications' })).toHaveFocus();
  toasts.dispose();
  await tick();
  expect(visible()).toEqual([]);
  expect(more.isConnected).toBe(false);
});

it('releases a concealed hover and preserves the destination focus of a notification action', async () => {
  vi.useFakeTimers();
  const destination = document.createElement('button');
  target.append(destination);
  toasts.show('Older');
  await tick();
  target.querySelector('[data-toast]')!.dispatchEvent(new MouseEvent('mouseenter'));
  toasts.show('Second');
  toasts.show('Third');
  toasts.show('Open work', () => destination.focus());
  await tick();
  expect(toasts.entries[0]!.paused).toBe(false);
  const activate = page.getByRole('button', { name: 'Open work' }).element() as HTMLButtonElement;
  activate.focus();
  activate.click();
  await tick();
  expect(document.activeElement).toBe(destination);
  await vi.advanceTimersByTimeAsync(toastDurationMs);
  expect(toasts.entries).toHaveLength(0);
});

it('an Undo survives nested pauses', async ({ onTestFinished }) => {
  const previous = matchMedia('(prefers-reduced-motion: reduce)').matches ? 'reduce' : 'no-preference';
  const motion = (value: string) => cdp().send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value }] });
  onTestFinished(async () => { await motion(previous); });
  await motion('no-preference');
  vi.useFakeTimers();
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  const undo = vi.fn();
  const id = toasts.push({ message: 'Filters cleared', action: { label: 'Undo', onAction: undo } });
  const outer = document.createElement('dialog');
  const inner = document.createElement('dialog');
  target.append(outer, inner);
  await tick();
  await vi.advanceTimersByTimeAsync(1_000);
  hidden.mockReturnValue(true);
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(10_000);
  outer.showModal();
  inner.showModal();
  await tick();
  hidden.mockReturnValue(false);
  document.dispatchEvent(new Event('visibilitychange'));
  inner.close();
  await tick();
  expect(toasts.entries[0]?.remaining).toBe(4000);
  const progress = target.querySelector<HTMLElement>('[data-toast] .progress')!;
  expect(getComputedStyle(progress).animationPlayState).toBe('paused');
  expect(progress.getBoundingClientRect().width / progress.offsetWidth).toBeCloseTo(0.8, 2);
  await vi.advanceTimersByTimeAsync(10_000);
  outer.close();
  await tick();
  expect(getComputedStyle(progress).animationPlayState).toBe('running');
  await motion('reduce');
  expect(getComputedStyle(progress).display).toBe('none');
  await vi.advanceTimersByTimeAsync(3_999);
  expect(toasts.entries[0]?.id).toBe(id);
  await vi.advanceTimersByTimeAsync(1);
  expect(toasts.entries).toHaveLength(0);
  toasts.runActivation(id);
  expect(undo).not.toHaveBeenCalled();
});

it('holds new and coalesced actions across session retirement until the modal is removed', async () => {
  vi.useFakeTimers();
  const panel = document.createElement('dialog');
  const modal = document.createElement('dialog');
  target.append(panel, modal);
  panel.show();
  modal.showModal();
  await tick();
  const retired = vi.fn();
  const oldId = toasts.push({ message: 'Filters cleared', action: { label: 'Undo', onAction: retired } });
  expect(toasts.entries[0]?.paused).toBe(true);
  toasts.dispose();
  const undo = vi.fn();
  const notice = { message: 'Filters cleared', action: { label: 'Undo', onAction: undo } };
  const id = toasts.push(notice);
  expect(toasts.push(notice)).toBe(id);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(toasts.entries[0]).toMatchObject({ paused: true, remaining: 5000, repeatCount: 2 });
  toasts.runActivation(oldId);
  expect(retired).not.toHaveBeenCalled();
  modal.remove();
  await tick();
  expect(toasts.entries[0]?.paused).toBe(false);
  const button = page.getByRole('button', { name: 'Undo' }).element() as HTMLButtonElement;
  button.click();
  button.click();
  expect(undo).toHaveBeenCalledOnce();
});

it('does not offer a consumed Undo again when the same notice repeats', async () => {
  const undo = vi.fn();
  const notice = { message: 'Filters cleared', action: { label: 'Undo', onAction: undo } };
  const first = toasts.push(notice);
  toasts.show('Independent result.');
  const queued = toasts.push(notice);
  toasts.runActivation(first);
  const repeated = toasts.push(notice);
  await tick();
  expect(page.getByRole('button', { name: 'Undo' }).elements()).toHaveLength(0);
  expect(target.textContent).toContain('Independent result.');
  toasts.runActivation(queued);
  toasts.runActivation(repeated);
  expect(undo).toHaveBeenCalledOnce();
});

it('keeps hover and focus gained while hidden independent of the tab hold', async () => {
  vi.useFakeTimers();
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  document.dispatchEvent(new Event('visibilitychange'));
  toasts.show('New result.', vi.fn());
  toasts.show('Independent result.');
  await tick();
  const toast = target.querySelector('[data-toast]')!;
  const button = toast.querySelector('button')!;
  expect(toasts.entries[0]?.paused).toBe(true);
  toast.dispatchEvent(new MouseEvent('mouseenter'));
  button.focus();
  hidden.mockReturnValue(false);
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(5_000);
  expect(toasts.entries.map((entry) => entry.message)).toEqual(['New result.']);
  button.blur();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(toasts.entries[0]?.remaining).toBe(5000);
  toast.dispatchEvent(new MouseEvent('mouseleave'));
  await vi.advanceTimersByTimeAsync(5_000);
  expect(toasts.entries).toHaveLength(0);
});

it('honors an existing modal on mount and stops tracking the document on unmount', async () => {
  await unmount(app!);
  const modal = document.createElement('dialog');
  target.append(modal);
  modal.showModal();
  vi.useFakeTimers();
  app = mount(ToastHost, { target, props: { toasts } });
  await tick();
  toasts.show('Behind a dialog.');
  expect(toasts.entries[0]?.paused).toBe(true);
  await unmount(app);
  app = undefined;
  toasts.dispose();
  modal.close();
  await tick();
  modal.showModal();
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  document.dispatchEvent(new Event('visibilitychange'));
  await tick();
  toasts.show('Outside the host.');
  await vi.advanceTimersByTimeAsync(toastDurationMs);
  expect(toasts.entries).toHaveLength(0);
});

it('coalesces only repeated notices, preserves the remaining time, and exposes Undo once', async () => {
  vi.useFakeTimers();
  const undo = vi.fn();
  toasts.push({ tone: 'error', message: 'Unavailable' });
  toasts.push({ tone: 'error', message: 'Unavailable' });
  toasts.push({ tone: 'info', message: 'Unavailable' });
  const id = toasts.push({ tone: 'action', message: 'Filters cleared', action: { label: 'Undo', onAction: undo } });
  await tick();
  expect(target.querySelector('[role=alert]')?.textContent).toContain('×2');
  expect(target.querySelectorAll('[role=status]')).toHaveLength(2);
  const button = page.getByRole('button', { name: 'Undo' }).element() as HTMLButtonElement;
  button.click();
  toasts.runActivation(id);
  expect(undo).toHaveBeenCalledOnce();
  const info = toasts.entries[1]!;
  await vi.advanceTimersByTimeAsync(4000);
  toasts.pause(info.id);
  await vi.advanceTimersByTimeAsync(1000);
  toasts.resume(info.id);
  await vi.advanceTimersByTimeAsync(999);
  expect(toasts.entries).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(toasts.entries.map((item) => item.tone)).toEqual(['error']);
  await vi.advanceTimersByTimeAsync(4000);
  expect(toasts.entries).toHaveLength(0);
});

it('renders independent status toasts in a fixed bottom-right region', async () => {
  toasts.show('Run #42 started.');
  toasts.show('Run #43 started.');
  await tick();
  const region = page.getByRole('region', { name: 'Notifications' });
  await expect.element(region).toBeVisible();
  await expect.element(region).toHaveAttribute('aria-live', 'polite');
  await vi.waitFor(() => expect(target.querySelectorAll('[data-toast]')).toHaveLength(2));
  const styles = getComputedStyle(region.element());
  expect(styles.position).toBe('fixed');
  expect(styles.bottom).not.toBe('auto');
  expect(styles.right).not.toBe('auto');
  await expect.element(page.getByRole('button', { name: 'Run #42 started.' })).not.toBeInTheDocument();
});

it('dismisses one non-activating toast without affecting the others', async () => {
  toasts.show('Run #42 started.');
  toasts.show('Run #43 started.', vi.fn());
  await tick();
  await page.getByRole('button', { name: 'Dismiss notification: Run #42 started.' }).click();
  await expect.element(page.getByText('Run #42 started.', { exact: true })).not.toBeInTheDocument();
  await expect.element(page.getByText('Run #43 started.', { exact: true })).toBeVisible();
});

it('activates once with pointer, Enter or Space, then removes the toast', async () => {
  const pointer = vi.fn();
  const enter = vi.fn();
  const space = vi.fn();
  toasts.show('Open pointer run.', pointer);
  toasts.show('Open Enter run.', enter);
  toasts.show('Open Space run.', space);
  await tick();

  const pointerButton = page.getByRole('button', { name: 'Open pointer run.' }).element() as HTMLButtonElement;
  pointerButton.click();
  pointerButton.click();
  (page.getByRole('button', { name: 'Open Enter run.' }).element() as HTMLButtonElement).focus();
  await userEvent.keyboard('{Enter}');
  (page.getByRole('button', { name: 'Open Space run.' }).element() as HTMLButtonElement).focus();
  await userEvent.keyboard(' ');
  await tick();

  expect(pointer).toHaveBeenCalledOnce();
  expect(enter).toHaveBeenCalledOnce();
  expect(space).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(target.querySelectorAll('[data-toast]')).toHaveLength(0));
});

it('does not activate while an owner explicitly dismisses a toast', async () => {
  const activate = vi.fn();
  toasts.show('Open run.', activate);
  await tick();
  await page.getByRole('button', { name: 'Dismiss notification: Open run.' }).click();
  expect(activate).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(target.querySelectorAll('[data-toast]')).toHaveLength(0));
});

it('auto-dismisses each toast on its own timer', async () => {
  await unmount(app!);
  app = undefined;
  toasts.dispose();
  vi.useFakeTimers();
  toasts = createToastQueue();
  app = mount(ToastHost, { target, props: { toasts } });
  toasts.show('First run.');
  await tick();
  await vi.advanceTimersByTimeAsync(1_000);
  toasts.show('Second run.');
  await tick();
  await vi.advanceTimersByTimeAsync(toastDurationMs - 1_000);
  await tick();
  await expect.element(page.getByText('First run.', { exact: true })).not.toBeInTheDocument();
  await expect.element(page.getByText('Second run.', { exact: true })).toBeVisible();
  await vi.advanceTimersByTimeAsync(1_000);
  await tick();
  await expect.element(page.getByText('Second run.', { exact: true })).not.toBeInTheDocument();
});

it('keeps an activation available across unrelated queue changes and clears timers on disposal', async () => {
  const activate = vi.fn();
  toasts.show('Destination stays fixed.', activate);
  toasts.show('Another notice.');
  toasts.dismiss(toasts.entries[1]!.id);
  await tick();
  await page.getByRole('button', { name: 'Destination stays fixed.' }).click();
  expect(activate).toHaveBeenCalledOnce();

  toasts.show('Pending timer.');
  toasts.dispose();
  await tick();
  expect(toasts.entries).toEqual([]);
  toasts.runActivation(999);
  toasts.resume(999);
  await vi.waitFor(() => expect(target.querySelectorAll('[data-toast]')).toHaveLength(0));
});

it('keeps a focused toast available, then resumes its timer after focus leaves', async () => {
  await unmount(app!);
  app = undefined;
  toasts.dispose();
  vi.useFakeTimers();
  toasts = createToastQueue();
  app = mount(ToastHost, { target, props: { toasts } });
  toasts.show('Keyboard action.', vi.fn());
  await tick();
  const activate = page.getByRole('button', { name: 'Keyboard action.' }).element() as HTMLButtonElement;
  activate.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
  await vi.advanceTimersByTimeAsync(toastDurationMs);
  await tick();
  await expect.element(page.getByText('Keyboard action.', { exact: true })).toBeVisible();
  activate.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
  await vi.advanceTimersByTimeAsync(toastDurationMs);
  await tick();
  await expect.element(page.getByText('Keyboard action.', { exact: true })).not.toBeInTheDocument();
});

it('pauses on hover, resumes on mouseleave unless focused, and keeps paused when focus moves inside the same toast', async () => {
  await unmount(app!);
  app = undefined;
  toasts.dispose();
  vi.useFakeTimers();
  toasts = createToastQueue();
  app = mount(ToastHost, { target, props: { toasts } });
  toasts.show('Pointer and focus.', vi.fn());
  await tick();

  const toastEl = target.querySelector('[data-toast]') as HTMLElement;
  const activate = page.getByRole('button', { name: 'Pointer and focus.' }).element() as HTMLButtonElement;
  const dismiss = page.getByRole('button', { name: 'Dismiss notification: Pointer and focus.' }).element() as HTMLButtonElement;

  // Hover pauses; mouseleave while focused inside keeps paused; moving focus within toast keeps paused.
  toastEl.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
  activate.focus();
  toastEl.dispatchEvent(new MouseEvent('mouseleave', { bubbles: false }));
  await vi.advanceTimersByTimeAsync(toastDurationMs);
  await tick();
  await expect.element(page.getByText('Pointer and focus.', { exact: true })).toBeVisible();

  // Focus moving from activate button to dismiss button inside the same toast stays paused.
  activate.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: dismiss }));
  await vi.advanceTimersByTimeAsync(toastDurationMs);
  await tick();
  await expect.element(page.getByText('Pointer and focus.', { exact: true })).toBeVisible();

  // Focus moving to a Node outside the toast resumes the timer.
  activate.blur();
  dismiss.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: document.body }));
  // Re-pause with hover, then mouseleave while unfocused resumes and auto-dismisses.
  toastEl.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
  await vi.advanceTimersByTimeAsync(toastDurationMs);
  await tick();
  await expect.element(page.getByText('Pointer and focus.', { exact: true })).toBeVisible();
  toastEl.dispatchEvent(new MouseEvent('mouseleave', { bubbles: false }));
  await vi.advanceTimersByTimeAsync(toastDurationMs);
  await tick();
  await expect.element(page.getByText('Pointer and focus.', { exact: true })).not.toBeInTheDocument();
});
