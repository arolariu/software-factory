import { mount, tick, unmount } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { shellContext } from '../context.js';
import CopyButton from './CopyButton.svelte';

const target = document.createElement('div');
let app: ReturnType<typeof mount>;
afterEach(async () => {
  await unmount(app);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('copies the current value and clears its confirmation after 1.6 seconds', async () => {
  vi.useFakeTimers();
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
  let text = 'old';
  app = mount(CopyButton, { target, props: { text: () => text, label: 'Copy path' } });
  text = 'new';
  const button = target.querySelector('button')!;
  button.click();
  await vi.advanceTimersByTimeAsync(1599);
  expect(write).toHaveBeenCalledExactlyOnceWith('new');
  expect(target.querySelector('[aria-live="polite"]')?.textContent).toContain('Copied');
  await vi.advanceTimersByTimeAsync(1);
  expect(button.textContent).toContain('Copy path');
});

it('ignores a late clipboard denial after a newer copy succeeded', async () => {
  const earlier = Promise.withResolvers<void>();
  vi.spyOn(navigator.clipboard, 'writeText').mockReturnValueOnce(earlier.promise).mockResolvedValue(undefined);
  const notifyToast = vi.fn();
  app = mount(CopyButton, { target, context: shellContext({ notifyToast }), props: { text: 'item' } });
  const button = target.querySelector('button')!;
  button.click();
  button.click();
  await vi.waitFor(() => expect(button.textContent).toContain('Copied'));
  earlier.reject(new DOMException('Denied'));
  await tick();
  expect(button.textContent).toContain('Copied');
  expect(notifyToast).not.toHaveBeenCalled();
});

it('reports clipboard rejection without announcing success', async () => {
  vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new DOMException('Denied'));
  const onError = vi.fn();
  app = mount(CopyButton, { target, props: { text: 'value', onError } });
  target.querySelector('button')!.click();
  await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce());
  expect(target.textContent).not.toContain('Copied');
});

it('announces a clipboard failure inside the modal and clears it on a successful retry', async () => {
  vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValueOnce(new DOMException('Denied')).mockResolvedValue(undefined);
  const notifyToast = vi.fn();
  const dialog = document.body.appendChild(document.createElement('dialog'));
  app = mount(CopyButton, { target: dialog, context: shellContext({ notifyToast }), props: { text: 'value' } });
  try {
    dialog.showModal();
    const button = dialog.querySelector('button')!;
    button.click();
    await vi.waitFor(() => expect(dialog.querySelector('[role=alert]')?.textContent).toMatch(/copy.*manually/i));
    expect(notifyToast).not.toHaveBeenCalled();
    button.click();
    await vi.waitFor(() => expect(button.textContent).toContain('Copied'));
    expect(dialog.querySelector('[role=alert]')).toBeNull();
  } finally {
    dialog.close();
    dialog.remove();
  }
});

it('offers a manual fallback when clipboard access is unavailable', async () => {
  vi.stubGlobal('navigator', {});
  const notifyToast = vi.fn();
  app = mount(CopyButton, { target, context: shellContext({ notifyToast }), props: { text: 'value' } });
  target.querySelector('button')!.click();
  await tick();
  expect(notifyToast).toHaveBeenCalledWith({ kind: 'error', message: expect.stringMatching(/manually/) });
});
