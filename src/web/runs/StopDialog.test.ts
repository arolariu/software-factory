import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import StopDialog from './StopDialog.svelte';

let target: HTMLDivElement;
let instance: ReturnType<typeof mount> | undefined;
let trigger: HTMLButtonElement;

beforeEach(() => {
  target = document.createElement('div');
  trigger = document.createElement('button');
  trigger.textContent = 'Open stop';
  document.body.append(trigger, target);
  trigger.focus();
});

afterEach(async () => {
  if (instance) await unmount(instance);
  instance = undefined;
  target.remove();
  trigger.remove();
});

it('requires a choice, traps focus, cancels with Escape and restores focus', async () => {
  const onconfirm = vi.fn();
  instance = mount(StopDialog, { target, props: { open: true, onconfirm } });
  const dialog = page.getByRole('dialog', { name: 'Stop this run?' });
  await expect.element(dialog.getByRole('button', { name: 'Cancel' })).toHaveFocus();
  await expect.element(dialog.getByRole('button', { name: 'Stop run' })).toBeDisabled();
  expect(dialog.getByRole('radio').elements().every((radio) => !(radio as HTMLInputElement).checked)).toBe(true);
  for (let i = 0; i < 8; i++) {
    await userEvent.tab();
    expect(dialog.element().contains(document.activeElement)).toBe(true);
  }
  await userEvent.keyboard('{Escape}');
  await expect.element(dialog).not.toBeInTheDocument();
  expect(document.activeElement).toBe(trigger);
  expect(onconfirm).not.toHaveBeenCalled();
});

it.each(['abandon', 'draft', 'close'] as const)('submits %s explicitly with Enter', async (choice) => {
  const onconfirm = vi.fn();
  instance = mount(StopDialog, { target, props: { open: true, onconfirm } });
  const dialog = page.getByRole('dialog');
  const radio = dialog.getByRole('radio', { name: choice === 'abandon' ? /Abandon/ : choice === 'draft' ? /Mark as draft/ : /Close only/ });
  await radio.click();
  await userEvent.keyboard('{Enter}');
  expect(onconfirm).toHaveBeenCalledExactlyOnceWith(choice);
});

it('allows draft as a no-op for a draft pull request, disables it when closed, and avoids destructive options for merged ones', async () => {
  const onconfirm = vi.fn();
  instance = mount(StopDialog, { target, props: { open: true, draft: true, onconfirm } });
  await expect.element(page.getByRole('radio', { name: /already draft; no change needed/ })).toBeEnabled();
  await page.getByRole('radio', { name: /already draft; no change needed/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Stop run' }).click();
  expect(onconfirm).toHaveBeenCalledExactlyOnceWith('draft');
  onconfirm.mockClear();
  await unmount(instance);
  instance = mount(StopDialog, { target, props: { open: true, closed: true, onconfirm } });
  await expect.element(page.getByRole('radio', { name: /Mark as draft/ })).toBeDisabled();
  await unmount(instance);
  instance = mount(StopDialog, { target, props: { open: true, merged: true, draft: true, onconfirm } });
  await expect.element(page.getByRole('radio', { name: /Abandon/ })).not.toBeInTheDocument();
  await expect.element(page.getByRole('radio', { name: /Close only/ })).not.toBeInTheDocument();
  await page.getByRole('radio', { name: /Leave the merged/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Stop run' }).click();
  expect(onconfirm).toHaveBeenCalledExactlyOnceWith('draft');
});

it('cancels on backdrop click without submitting', async () => {
  const onconfirm = vi.fn();
  instance = mount(StopDialog, { target, props: { open: true, onconfirm } });
  const dialog = page.getByRole('dialog');
  await expect.element(dialog).toBeVisible();
  dialog.element().dispatchEvent(new MouseEvent('click', { bubbles: true }));
  await expect.element(dialog).not.toBeInTheDocument();
  expect(onconfirm).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(trigger);
});
