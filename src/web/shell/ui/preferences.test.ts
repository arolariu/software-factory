import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createPreferences, createShortcuts, shortcuts, shortcutStorageKey } from './preferences.svelte.js';

beforeEach(() => {
  localStorage.removeItem(shortcutStorageKey);
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const key of ['sf.rail.collapsed', 'sf.list.density', 'sf.panes', 'sf.runFiles', 'sf.mergeMethod']) localStorage.removeItem(key);
  shortcuts.set('on');
  localStorage.removeItem(shortcutStorageKey);
});

it('restores presentation options, bounds a saved split and isolates repository defaults', () => {
  const first = createPreferences();
  expect(first.listDensity).toBe('compact');
  expect(first.runFiles).toEqual({ diff: true, numbers: true, wrap: false, flat: false });
  first.setRailCollapsed(true);
  first.setListDensity('comfortable');
  first.setPaneSize('jobs.output', 400);
  first.setRunFiles({ wrap: true });
  first.setMergeMethod(null, 'merge');
  expect(localStorage.getItem('sf.mergeMethod')).toBeNull();
  first.setMergeMethod('r1', 'rebase');
  const second = createPreferences();
  expect(second.railCollapsed).toBe(true);
  expect(second.listDensity).toBe('comfortable');
  expect(second.getPaneSize('jobs.output', 200, 50, 320)).toBe(320);
  expect(second.getMergeMethod('r1')).toBe('rebase');
  expect(second.getMergeMethod('r2')).toBe('squash');
  expect(second.runFiles.wrap).toBe(true);
  second.resetPaneSize('jobs.output');
  expect(createPreferences().getPaneSize('jobs.output', 200, 50, 320)).toBe(200);
});

it('keeps usable in-memory controls when storage is corrupt or denied', () => {
  localStorage.setItem('sf.panes', '{');
  localStorage.setItem('sf.runFiles', '{"diff":"no"}');
  localStorage.setItem('sf.mergeMethod', '{"r1":"invalid"}');
  expect(createPreferences().getMergeMethod('r1')).toBe('squash');
  expect(createPreferences().runFiles.diff).toBe(true);
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new DOMException('Denied'); });
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('Denied'); });
  const prefs = createPreferences();
  prefs.setListDensity('comfortable');
  expect(prefs.listDensity).toBe('comfortable');
  expect(prefs.getPaneSize('jobs.output', 30, 100, 200)).toBe(100);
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
