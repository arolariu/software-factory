import { afterEach, expect, it, vi } from 'vitest';
import { DESKTOP_UPDATE_REASONS } from '../../../shared/core/desktop-constants.js';
import type { UpdateDto } from '../../../shared/slices/updates/schemas.js';
import { UPDATE_DISMISSED_KEY } from './constants.js';
import { checkNotice, dismiss, forgetDismissed, readDismissed, reasonText, shouldShow } from './model.js';

const available: UpdateDto = {
  kind: 'web', current: '0.3.1', latest: '0.4.0', available: true,
  releaseUrl: 'https://github.com/arolariu/software-factory/releases/tag/v0.4.0', command: 'bash scripts/update.sh v0.4.0',
  checkedAt: '2026-12-25T10:00:00.000Z',
};
const current: UpdateDto = { ...available, current: '0.4.0', available: false, releaseUrl: null, command: null };
const unknown: UpdateDto = { ...current, latest: null, checkedAt: null };

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.removeItem(UPDATE_DISMISSED_KEY);
});

it('shows a release only while it is newer than the running version and the owner has not put it off', () => {
  expect(shouldShow(available, null)).toBe(true);
  expect(shouldShow(current, null)).toBe(false);
  expect(shouldShow(unknown, null)).toBe(false);
  expect(shouldShow(available, '0.4.0')).toBe(false);
  // Later is for that version only.
  expect(shouldShow(available, '0.3.2')).toBe(true);
  expect(shouldShow({ ...available, latest: '0.5.0' }, '0.4.0')).toBe(true);
});

it('keeps what the owner put off under one key, until it is forgotten', () => {
  expect(readDismissed()).toBeNull();
  dismiss('0.4.0');
  expect(readDismissed()).toBe('0.4.0');
  expect(localStorage.getItem('factory.updateDismissed')).toBe('0.4.0');
  forgetDismissed();
  expect(readDismissed()).toBeNull();
  expect(localStorage.getItem('factory.updateDismissed')).toBeNull();
});

it('does without storage that cannot be used', () => {
  const broken = () => { throw new DOMException('denied', 'SecurityError'); };
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(broken);
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(broken);
  vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(broken);
  expect(readDismissed()).toBeNull();
  expect(() => { dismiss('0.4.0'); forgetDismissed(); }).not.toThrow();
});

it('says what a check found', () => {
  expect(checkNotice(available)).toEqual({ tone: 'info', message: 'Version 0.4.0 is available.' });
  expect(checkNotice(current)).toEqual({ tone: 'success', message: 'Up to date (0.4.0).' });
  // A running version that is ahead of the release is up to date too.
  expect(checkNotice({ ...current, current: '0.5.0' })).toEqual({ tone: 'success', message: 'Up to date (0.5.0).' });
  expect(checkNotice(unknown)).toEqual({ tone: 'error', message: 'Could not check for updates. Try again later.' });
});

it('has its own words for each reason that the app gives', () => {
  const texts = DESKTOP_UPDATE_REASONS.map(reasonText);
  expect(new Set(texts).size).toBe(DESKTOP_UPDATE_REASONS.length);
  for (const text of texts) expect(text).toMatch(/^[A-Z].*\.$/);
});
