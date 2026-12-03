import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { page } from 'vitest/browser';
import ShortcutSetting from './ShortcutSetting.svelte';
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

it('updates shortcuts.mode and localStorage when choosing Off or Require Alt', async () => {
  app = mount(ShortcutSetting, { target });
  await expect.element(page.getByRole('group', { name: 'Keyboard shortcuts' })).toBeVisible();
  const off = page.getByRole('radio', { name: /Off: only Ctrl K/ });
  await off.click();
  expect(shortcuts.mode).toBe('off');
  expect(localStorage.getItem(shortcutStorageKey)).toBe('off');

  const mod = page.getByRole('radio', { name: /Require Alt/ });
  await mod.click();
  expect(shortcuts.mode).toBe('modifier');
  expect(localStorage.getItem(shortcutStorageKey)).toBe('modifier');
});
