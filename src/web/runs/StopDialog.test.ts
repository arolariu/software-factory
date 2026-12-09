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
  await expect.element(dialog).toBeVisible();
  const descriptionId = dialog.element().getAttribute('aria-describedby');
  expect(descriptionId && document.getElementById(descriptionId)?.textContent).toContain('Sessions already running');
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

it('cancels a selected disposition without confirming and restores focus', async () => {
  const onconfirm = vi.fn();
  instance = mount(StopDialog, { target, props: { open: true, onconfirm } });
  const dialog = page.getByRole('dialog', { name: 'Stop this run?' });
  await dialog.getByRole('radio', { name: /Abandon/ }).click();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(onconfirm).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(trigger);
});

it('does not submit a pull disposition when no option is selected', async () => {
  const onconfirm = vi.fn();
  instance = mount(StopDialog, { target, props: { open: true, onconfirm } });
  const dialog = page.getByRole('dialog', { name: 'Stop this run?' });
  await expect.element(dialog.getByRole('button', { name: 'Stop run' })).toBeDisabled();
  dialog.element().querySelector('form')!.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
  await expect.element(dialog).toBeVisible();
  expect(onconfirm).not.toHaveBeenCalled();
});

it('allows a no-pull stop without a disposition', async () => {
  const onconfirm = vi.fn();
  instance = mount(StopDialog, { target, props: { open: true, hasPull: false, onconfirm } });
  const dialog = page.getByRole('dialog', { name: 'Stop this run?' });
  await expect.element(dialog.getByText('No associated pull request needs cleanup.')).toBeVisible();
  await expect.element(dialog.getByRole('radio')).not.toBeInTheDocument();
  await dialog.getByRole('button', { name: 'Stop run' }).click();
  expect(onconfirm).toHaveBeenCalledExactlyOnceWith(null);
  expect(document.activeElement).toBe(trigger);
});

it('wraps focus between the buttons when there is no pull request', async () => {
  const onconfirm = vi.fn();
  instance = mount(StopDialog, { target, props: { open: true, hasPull: false, onconfirm } });
  const dialog = page.getByRole('dialog', { name: 'Stop this run?' });
  const cancel = dialog.getByRole('button', { name: 'Cancel' });
  const confirm = dialog.getByRole('button', { name: 'Stop run' });
  await expect.element(cancel).toHaveFocus();
  await userEvent.tab({ shift: true });
  await expect.element(confirm).toHaveFocus();
  await userEvent.tab();
  await expect.element(cancel).toHaveFocus();
  await cancel.click();
  expect(onconfirm).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(trigger);
});

it('closes safely if the stop control is removed while the dialog is open', async () => {
  const onconfirm = vi.fn();
  instance = mount(StopDialog, { target, props: { open: true, onconfirm } });
  const dialog = page.getByRole('dialog', { name: 'Stop this run?' });
  await dialog.getByRole('radio', { name: /Close only/ }).click();
  trigger.remove();
  await dialog.getByRole('button', { name: 'Stop run' }).click();
  expect(onconfirm).toHaveBeenCalledExactlyOnceWith('close');
  await expect.element(dialog).not.toBeInTheDocument();
});

it('cancels safely if the stop control is removed while the dialog is open', async () => {
  const onconfirm = vi.fn();
  instance = mount(StopDialog, { target, props: { open: true, onconfirm } });
  const dialog = page.getByRole('dialog', { name: 'Stop this run?' });
  trigger.remove();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(onconfirm).not.toHaveBeenCalled();
});

it('explains how a bulk disposition applies to runs with and without a pull', async () => {
  const onconfirm = vi.fn();
  instance = mount(StopDialog, { target, props: { open: true, count: 2, onconfirm } });
  const dialog = page.getByRole('dialog', { name: 'Stop 2 runs?' });
  await expect.element(dialog.getByText(/selection applies to every selected run/)).toBeVisible();
  await dialog.getByRole('radio', { name: /Close only/ }).click();
  await dialog.getByRole('button', { name: 'Stop runs' }).click();
  expect(onconfirm).toHaveBeenCalledExactlyOnceWith('close');
});

it.each(['abandon', 'draft', 'close'] as const)('wraps focus around the selected %s radio', async (choice) => {
  const onconfirm = vi.fn();
  instance = mount(StopDialog, { target, props: { open: true, onconfirm } });
  const dialog = page.getByRole('dialog');
  const radio = dialog.getByRole('radio', { name: choice === 'abandon' ? /Abandon/ : choice === 'draft' ? /Mark as draft/ : /Close only/ });
  const confirm = dialog.getByRole('button', { name: 'Stop run' });
  await radio.click();
  await userEvent.tab({ shift: true });
  await expect.element(confirm).toHaveFocus();
  await userEvent.tab();
  await expect.element(radio).toHaveFocus();
  await userEvent.tab();
  await expect.element(dialog.getByRole('button', { name: 'Cancel' })).toHaveFocus();
  expect(onconfirm).not.toHaveBeenCalled();
});

it('disables draft for draft and closed pull requests and avoids destructive options for merged ones', async () => {
  const onconfirm = vi.fn();
  instance = mount(StopDialog, { target, props: { open: true, draft: true, onconfirm } });
  await expect.element(page.getByRole('radio', { name: /already draft; no change needed/ })).toBeDisabled();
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

it.each([
  { draft: true, closed: false, description: /already draft; no change needed/ },
  { draft: false, closed: true, description: /pull request is closed/ },
])('allows close only when draft is unavailable: $description', async ({ draft, closed, description }) => {
  const onconfirm = vi.fn();
  instance = mount(StopDialog, { target, props: { open: true, draft, closed, onconfirm } });
  const dialog = page.getByRole('dialog', { name: 'Stop this run?' });
  await expect.element(dialog.getByRole('radio', { name: description })).toBeDisabled();
  await dialog.getByRole('radio', { name: /Close only/ }).click();
  await dialog.getByRole('button', { name: 'Stop run' }).click();
  expect(onconfirm).toHaveBeenCalledExactlyOnceWith('close');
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
