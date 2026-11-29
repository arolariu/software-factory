import { afterEach, beforeEach, expect, it } from 'vitest';
import { createNavigation, type Navigation } from './navigation.svelte.js';

let originalUrl: string;
let navigation: Navigation;
const where = () => `${location.pathname}${location.search}`;

function back() {
  const popped = new Promise<void>((resolve) => addEventListener('popstate', () => resolve(), { once: true }));
  history.back();
  return popped;
}

beforeEach(() => {
  originalUrl = location.href;
  history.replaceState(null, '', '/start');
  navigation = createNavigation();
});

afterEach(() => {
  navigation.dispose();
  history.replaceState(null, '', originalUrl);
});

it('pushes an entry, and remounts the page', async () => {
  navigation.go('/one?state=open');
  expect(where()).toBe('/one?state=open');
  expect(`${navigation.url.pathname}${navigation.url.search}`).toBe('/one?state=open');
  expect(navigation.visit).toBe(1);
  await back();
  expect(where()).toBe('/start');
});

it('replaces the entry when asked', async () => {
  navigation.go('/one');
  navigation.go('/two', { replace: true });
  expect(navigation.url.pathname).toBe('/two');
  expect(navigation.visit).toBe(2);
  await back();
  expect(where()).toBe('/start');
});

it('replaces the entry when going to the address it is already at', async () => {
  navigation.go('/one');
  navigation.go('/one');
  expect(navigation.visit).toBe(2);
  await back();
  expect(where()).toBe('/start');
});

it('keeps the page mounted with remount: false', () => {
  navigation.go('/one', { remount: false });
  expect(navigation.url.pathname).toBe('/one');
  expect(navigation.visit).toBe(0);
});

it('reads an address a page pushed itself', () => {
  history.pushState(null, '', '/pushed?view=x');
  expect(navigation.url.pathname).toBe('/start');
  navigation.sync();
  expect(`${navigation.url.pathname}${navigation.url.search}`).toBe('/pushed?view=x');
  expect(navigation.visit).toBe(0);
});

it('follows Back without remounting the page by itself', async () => {
  navigation.go('/one');
  navigation.go('/two');
  await back();
  expect(navigation.url.pathname).toBe('/one');
  expect(navigation.visit).toBe(2);
});

it('stops following Back once disposed', async () => {
  navigation.go('/one');
  navigation.dispose();
  await back();
  expect(where()).toBe('/start');
  expect(navigation.url.pathname).toBe('/one');
});
