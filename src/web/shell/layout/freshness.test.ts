import { mount, unmount } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import FreshnessView from './Freshness.svelte';
import { freshnessLabel } from './freshness.js';

let target: HTMLDivElement | undefined;
let app: ReturnType<typeof mount> | undefined;

afterEach(async () => {
  if (app) await unmount(app);
  app = undefined;
  target?.remove();
  target = undefined;
  vi.useRealTimers();
});

it('shows the date when a synced clock crosses local midnight without another read', async () => {
  const time = new Date(2026, 10, 29, 23, 59, 59);
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now: time });
  target = document.createElement('div');
  app = mount(FreshnessView, { target, props: { freshness: { kind: 'synced', at: time.toISOString() } } });
  expect(target.querySelector('time')?.textContent).toBe('23:59');
  await vi.advanceTimersByTimeAsync(1000);
  expect(target.querySelector('time')?.textContent).toBe('Nov 29, 23:59');
});

const now = new Date(2026, 10, 29, 14, 0, 0).getTime();
const sameDayIso = new Date(2026, 10, 29, 12, 52, 0).toISOString();
const otherDayIso = new Date(2026, 10, 28, 12, 52, 0).toISOString();
const clockPattern = /^\d{2}:\d{2}$/;
const dayClockPattern = /^[A-Z][a-z]{2} \d{1,2}, \d{2}:\d{2}$/;

it('formats read and synced on the same local day', () => {
  const read = freshnessLabel({ kind: 'read', at: sameDayIso }, now);
  expect(read.lead).toBe('Read at');
  expect(read.time).toMatch(clockPattern);
  expect(read.iso).toBe(sameDayIso);

  const synced = freshnessLabel({ kind: 'synced', at: sameDayIso }, now);
  expect(synced.lead).toBe('Synced at');
  expect(synced.time).toMatch(clockPattern);
  expect(synced.iso).toBe(sameDayIso);
});

it('formats read and synced on another local day', () => {
  const read = freshnessLabel({ kind: 'read', at: otherDayIso }, now);
  expect(read.lead).toBe('Read');
  expect(read.time).toMatch(dayClockPattern);
  expect(read.iso).toBe(otherDayIso);

  const synced = freshnessLabel({ kind: 'synced', at: otherDayIso }, now);
  expect(synced.lead).toBe('Synced');
  expect(synced.time).toMatch(dayClockPattern);
  expect(synced.iso).toBe(otherDayIso);
});

it('formats stale on the same day and another day', () => {
  const today = freshnessLabel({ kind: 'stale', since: sameDayIso }, now);
  expect(today.lead).toBe('Stale since');
  expect(today.time).toMatch(clockPattern);
  expect(today.iso).toBe(sameDayIso);

  const yesterday = freshnessLabel({ kind: 'stale', since: otherDayIso }, now);
  expect(yesterday.lead).toBe('Stale since');
  expect(yesterday.time).toMatch(dayClockPattern);
  expect(yesterday.iso).toBe(otherDayIso);
});

it('formats unavailable and invalid timestamps without inventing a time', () => {
  expect(freshnessLabel({ kind: 'unavailable' }, now)).toEqual({ lead: 'Unavailable', time: null, iso: null });
  expect(freshnessLabel({ kind: 'syncing' }, now)).toEqual({ lead: 'Syncing', time: null, iso: null });
  expect(freshnessLabel({ kind: 'read', at: 'not-a-date' }, now)).toEqual({ lead: 'Read', time: null, iso: null });
  expect(freshnessLabel({ kind: 'synced', at: 'not-a-date' }, now)).toEqual({ lead: 'Synced', time: null, iso: null });
  expect(freshnessLabel({ kind: 'stale', since: 'not-a-date' }, now)).toEqual({ lead: 'Stale', time: null, iso: null });
});

it('renders Freshness component states for null, unavailable, stale, and read', async () => {
  await page.viewport(1080, 720);
  target = document.createElement('div');
  document.body.append(target);

  app = mount(FreshnessView, { target, props: { freshness: null } });
  expect(target.textContent?.trim()).toBe('');
  await unmount(app);

  app = mount(FreshnessView, { target, props: { freshness: { kind: 'unavailable' } } });
  await expect.element(page.getByText('Unavailable', { exact: true })).toBeVisible();
  expect(target.querySelector('.mark.unavailable')).not.toBeNull();
  expect(target.querySelector('time')).toBeNull();
  await unmount(app);

  app = mount(FreshnessView, { target, props: { freshness: { kind: 'stale', since: sameDayIso } } });
  await expect.element(page.getByText('Stale since', { exact: true })).toBeVisible();
  expect(target.querySelector('.mark.stale')).not.toBeNull();
  expect(target.querySelector('time')?.getAttribute('datetime')).toBe(sameDayIso);
  await page.viewport(390, 844);
  await expect.element(page.getByText('Stale', { exact: true })).toBeVisible();
  await expect.element(page.getByText('Stale since', { exact: true })).not.toBeVisible();
});
