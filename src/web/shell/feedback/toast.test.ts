import { mount, unmount } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import Toast from './Toast.svelte';
import { ToastController, type ActiveToast } from './toast.js';
import '../../portal.css';

let cleanup: (() => Promise<void>) | undefined;

afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  vi.useRealTimers();
});

function showToast(kind: ActiveToast['kind'] = 'success') {
  const root = document.createElement('div');
  document.body.append(root);
  const ondismiss = vi.fn();
  const app = mount(Toast, { target: root, props: {
    toast: { id: 1, kind, message: 'Settings saved' }, ondismiss,
  } });
  cleanup = async () => { await unmount(app); root.remove(); };
  return { root, ondismiss };
}

it.each([
  ['success', 'status'],
  ['error', 'alert'],
] as const)('renders a %s toast with the correct live region role', async (kind, role) => {
  showToast(kind);
  const toast = page.getByRole(role);
  await expect.element(toast).toBeVisible();
  expect(toast.element().textContent).toContain(kind === 'success' ? 'Success Settings saved' : 'Error Settings saved');
  await expect.element(page.getByRole('button', { name: 'Dismiss notification' })).toBeVisible();
});

it('places one bounded toast at the bottom-left of the viewport', async () => {
  await page.viewport(1080, 720);
  const { root } = showToast();
  const toast = root.querySelector('.toast')!;
  const style = getComputedStyle(toast);
  expect(style.position).toBe('fixed');
  expect(style.left).toBe('16px');
  expect(style.bottom).toBe('16px');
  expect(toast.getBoundingClientRect().width).toBeLessThanOrEqual(innerWidth - 32);
});

it('dismisses a toast manually', async () => {
  const { ondismiss } = showToast();
  await page.getByRole('button', { name: 'Dismiss notification' }).click();
  expect(ondismiss).toHaveBeenCalledWith(1);
});

it('replaces the active toast and cancels its stale success timer', async () => {
  vi.useFakeTimers();
  const state: { active: ActiveToast | null } = { active: null };
  const controller = new ToastController((next) => { state.active = next; });
  controller.show({ kind: 'success', message: 'First' });
  const first = state.active;
  await vi.advanceTimersByTimeAsync(4_000);
  controller.show({ kind: 'error', message: 'Second' });
  const second = state.active;
  await vi.advanceTimersByTimeAsync(1_000);
  expect(state.active).toEqual(second);
  expect(state.active).not.toEqual(first);
  await vi.advanceTimersByTimeAsync(9_000);
  expect(state.active).toBeNull();
});

it('auto-dismisses success after five seconds and ignores a stale dismissal', async () => {
  vi.useFakeTimers();
  const state: { active: ActiveToast | null } = { active: null };
  const controller = new ToastController((next) => { state.active = next; });
  controller.show({ kind: 'success', message: 'Saved' });
  const first = state.active!.id;
  await vi.advanceTimersByTimeAsync(4_999);
  expect(state.active?.message).toBe('Saved');
  controller.show({ kind: 'success', message: 'Saved again' });
  controller.dismiss(first);
  expect(state.active?.message).toBe('Saved again');
  await vi.advanceTimersByTimeAsync(5_000);
  expect(state.active).toBeNull();
});

it('auto-dismisses an error after ten seconds', async () => {
  vi.useFakeTimers();
  const state: { active: ActiveToast | null } = { active: null };
  const controller = new ToastController((next) => { state.active = next; });
  controller.show({ kind: 'error', message: 'Save failed' });
  await vi.advanceTimersByTimeAsync(9_999);
  expect(state.active?.message).toBe('Save failed');
  await vi.advanceTimersByTimeAsync(1);
  expect(state.active).toBeNull();
});

it('dismisses the active toast with default id and ignores dismiss when idle', () => {
  vi.useFakeTimers();
  const state: { active: ActiveToast | null } = { active: null };
  const controller = new ToastController((next) => { state.active = next; });
  controller.dismiss();
  expect(state.active).toBeNull();
  controller.show({ kind: 'success', message: 'Done' });
  controller.dismiss();
  expect(state.active).toBeNull();
  controller.dispose();
});
