import { afterEach, beforeEach, expect, it } from 'vitest';
import { createShortcuts, shortcuts, shortcutStorageKey } from './preferences.svelte.js';

beforeEach(() => {
  localStorage.removeItem(shortcutStorageKey);
});

afterEach(() => {
  shortcuts.set('on');
  localStorage.removeItem(shortcutStorageKey);
});

it('defaults to on, reads a stored off, falls back on bogus values, and writes on set', () => {
  const fresh = createShortcuts();
  expect(fresh.mode).toBe('on');

  fresh.set('modifier');
  expect(fresh.mode).toBe('modifier');
  expect(localStorage.getItem(shortcutStorageKey)).toBe('modifier');

  localStorage.setItem(shortcutStorageKey, 'off');
  expect(createShortcuts().mode).toBe('off');

  localStorage.setItem(shortcutStorageKey, 'bogus');
  expect(createShortcuts().mode).toBe('on');
});
