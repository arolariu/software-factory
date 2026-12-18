import { mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { shortcuts, shortcutStorageKey } from '../ui/preferences.svelte.js';
import ShortcutsDialog from './ShortcutsDialog.svelte';
import '../../portal.css';

let target: HTMLDivElement;
let app: ReturnType<typeof mount> | undefined;

beforeEach(() => {
  shortcuts.set('on');
  target = document.createElement('div');
  document.body.append(target);
});

afterEach(async () => {
  if (app) await unmount(app);
  app = undefined;
  shortcuts.set('on');
  localStorage.removeItem(shortcutStorageKey);
  target.remove();
});

it('changes shortcut mode without leaving the reference dialog', async () => {
  app = mount(ShortcutsDialog, { target, props: { open: true } });
  const dialog = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
  await expect.element(dialog).toBeVisible();
  await expect.element(dialog.getByText('G then O, R, I, P or N', { exact: true })).toBeVisible();
  await expect.element(dialog.getByText('In lists', { exact: true })).toBeVisible();
  await expect.element(dialog.getByText('MCP servers', { exact: true })).toBeVisible();
  await dialog.getByRole('radio', { name: /^Require Alt/ }).click();
  await expect.element(dialog.getByText('Alt G then Alt O, R, I, P or N', { exact: true })).toBeVisible();
  await expect.element(dialog.getByText('Alt R', { exact: true }).first()).toBeVisible();

  await dialog.getByRole('radio', { name: /^Off/ }).click();
  await expect.element(dialog.getByText('Single-key shortcuts are off.', { exact: true })).toBeVisible();

  await userEvent.keyboard('{Escape}');
  await expect.element(dialog).not.toBeInTheDocument();
});

it('stays closed when open is false, closes via Close button or backdrop, and handles non-HTMLElement focus', async () => {
  app = mount(ShortcutsDialog, { target, props: { open: false } });
  await tick();
  expect((target.querySelector('dialog') as HTMLDialogElement).open).toBe(false);
  await unmount(app);

  // Close button
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('tabindex', '0');
  document.body.append(svg);
  svg.focus();
  try {
    app = mount(ShortcutsDialog, { target, props: { open: true } });
    const dialog = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
    await expect.element(dialog).toBeVisible();
    // Clicking inside does not close; clicking Close does.
    await dialog.getByRole('heading', { name: 'Keyboard shortcuts' }).click();
    await expect.element(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await expect.element(dialog).not.toBeInTheDocument();
    await unmount(app);

    // Backdrop click closes.
    app = mount(ShortcutsDialog, { target, props: { open: true } });
    await expect.element(dialog).toBeVisible();
    (target.querySelector('dialog') as HTMLDialogElement).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await expect.element(dialog).not.toBeInTheDocument();
  } finally {
    svg.remove();
  }
});
