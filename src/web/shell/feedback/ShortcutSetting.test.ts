import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { page } from 'vitest/browser';
import { shortcuts, shortcutStorageKey } from '../ui/preferences.svelte.js';
import ShortcutSetting from './ShortcutSetting.svelte';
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

it('updates shortcuts.mode and localStorage when choosing Off or Require Alt', async () => {
  app = mount(ShortcutSetting, { target });
  await expect.element(page.getByRole('group', { name: 'Keyboard shortcuts' })).toBeVisible();
  const off = page.getByRole('radio', { name: /Off: only Ctrl K/ });
  await off.click();
  expect(shortcuts.mode).toBe('off');
  expect(localStorage.getItem(shortcutStorageKey)).toBe('off');
  await expect.element(page.getByText(/disabled while single-key shortcuts are off/)).toBeVisible();

  const mod = page.getByRole('radio', { name: /Require Alt/ });
  await mod.click();
  expect(shortcuts.mode).toBe('modifier');
  expect(localStorage.getItem(shortcutStorageKey)).toBe('modifier');

  // Selecting keycaps in the interactive sandbox updates the readout with Alt+ prefix in modifier mode.
  const goCap = page.getByRole('region', { name: 'Interactive shortcut preview' }).getByRole('button', { name: /Alt.*G/ });
  await goCap.click();
  await expect.element(page.getByText(/Alt \+ G/)).toBeVisible();
  await expect.element(page.getByText(/Chord: press O \(Overview\)/).first()).toBeVisible();

  // Clicking a reference table row also updates the active selection.
  await page.getByRole('button', { name: /Open the command palette/ }).click();
  await expect.element(page.getByText(/unless the editor handles the shortcut/).first()).toBeVisible();

  // Pressing shortcut keys inside the interactive sandbox selects the matching keycap.
  const sandbox = page.getByRole('region', { name: 'Interactive shortcut preview' }).element();
  sandbox.dispatchEvent(new KeyboardEvent('keydown', { key: '/', bubbles: true }));
  await expect.element(page.getByText(/Search pages and repositories/).first()).toBeVisible();
  sandbox.dispatchEvent(new KeyboardEvent('keydown', { key: '?', bubbles: true }));
  await expect.element(page.getByText(/Show keyboard shortcuts/).first()).toBeVisible();
  sandbox.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', bubbles: true }));
  await expect.element(page.getByText(/Choose repositories/).first()).toBeVisible();
  sandbox.dispatchEvent(new KeyboardEvent('keydown', { key: 'g', bubbles: true }));
  await expect.element(page.getByText(/Go to a page/).first()).toBeVisible();
  sandbox.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }));
  await expect.element(page.getByText(/Open the command palette/).first()).toBeVisible();
});
