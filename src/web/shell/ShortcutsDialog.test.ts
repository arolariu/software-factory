import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import ShortcutsDialog from './ShortcutsDialog.svelte';
import { shortcuts, shortcutStorageKey } from './preferences.svelte.js';
import '../portal.css';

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

it('lists shortcuts in on, modifier, and off modes and links to Settings', async () => {
  app = mount(ShortcutsDialog, { target, props: { open: true } });
  const dialog = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
  await expect.element(dialog).toBeVisible();
  await expect.element(dialog.getByText('G then O, R, I, P or N', { exact: true })).toBeVisible();
  await expect.element(dialog.getByText('In lists', { exact: true })).toBeVisible();
  await expect.element(dialog.getByRole('link', { name: 'Settings' })).toHaveAttribute('href', '/settings');

  shortcuts.set('modifier');
  await expect.element(dialog.getByText('Alt G then Alt O, R, I, P or N', { exact: true })).toBeVisible();
  await expect.element(dialog.getByText('Alt R', { exact: true })).toBeVisible();

  shortcuts.set('off');
  await expect.element(dialog.getByText('Single-key shortcuts are off.', { exact: true })).toBeVisible();

  await userEvent.keyboard('{Escape}');
  await expect.element(dialog).not.toBeInTheDocument();
});
