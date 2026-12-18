import { mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import ToastHost from './ToastHost.svelte';
import { createToastQueue, toastDurationMs, type ToastQueue } from './toasts.svelte.js';
import '../../portal.css';

let target: HTMLDivElement;
let toasts: ToastQueue;
let app: ReturnType<typeof mount> | undefined;

beforeEach(() => {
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
  target.remove();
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
  // A pointer left on the previous dismiss button pauses the next toast on entry.
  await cdp().send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 });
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
