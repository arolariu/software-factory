import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { railEntries, railHref, routeOf, type RailId } from '../routing/routes.js';
import Rail from './Rail.svelte';
import '../../portal.css';

let target: HTMLDivElement;
let app: ReturnType<typeof mount> | undefined;

const hrefs = Object.fromEntries(railEntries.map(({ id }) =>
  [id, railHref(id, { scope: null, connections: [], lastConnectionId: null })])) as Record<RailId, string>;
const route = routeOf(new URL('http://localhost/overview'));

beforeEach(async () => {
  await page.viewport(1080, 720);
  target = document.createElement('div');
  document.body.append(target);
});

afterEach(async () => {
  if (app) await unmount(app);
  app = undefined;
  target.remove();
});

it('keeps named destinations and a way to expand the compact desktop rail', async () => {
  const onToggleCollapse = vi.fn();
  app = mount(Rail, { target, props: { route, hrefs, build: null, open: false, onClose: vi.fn(), onShortcuts: vi.fn(),
    collapsed: true, onToggleCollapse } });
  expect(target.querySelector('#rail')!.getBoundingClientRect().width).toBe(48);
  await expect.element(page.getByRole('link', { name: 'Runs', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Expand Issues' }).click();
  const child = page.getByRole('link', { name: 'Brainstorming' });
  await expect.element(child).toHaveAttribute('href', '/issues/brainstorming');
  const rail = target.querySelector('#rail')!;
  expect(rail.scrollWidth).toBe(rail.clientWidth);
  expect(onToggleCollapse).not.toHaveBeenCalled();
  await page.getByRole('button', { name: 'Expand navigation' }).click();
  expect(onToggleCollapse).toHaveBeenCalledOnce();
});

it('keeps the full build revision available without navigating away', async () => {
  const revision = 'd'.repeat(40);
  app = mount(Rail, { target, props: {
    route, hrefs, build: { revision, builtAt: '2026-12-17T10:00:00Z', runUrl: 'https://github.com/example/build' },
    open: false, onClose: vi.fn(), onShortcuts: vi.fn(),
  } });
  await page.getByRole('button', { name: 'Build provenance' }).click();
  const panel = page.getByRole('dialog', { name: 'Build provenance' });
  await expect.element(panel.getByText(revision, { exact: true })).toBeVisible();
  await expect.element(panel.getByRole('button', { name: 'Copy revision' })).toBeVisible();
  expect(panel.element().querySelectorAll('a[target=_blank][rel="noopener noreferrer"]')).toHaveLength(2);
});

it('does not invent GitHub provenance links for a local build', async () => {
  app = mount(Rail, { target, props: {
    route, hrefs, build: { revision: 'a'.repeat(40), builtAt: null, runUrl: null }, summary: '3 repositories',
    open: false, onClose: vi.fn(), onShortcuts: vi.fn(),
  } });
  await page.getByRole('button', { name: 'Build provenance' }).click();
  const panel = page.getByRole('dialog', { name: 'Build provenance' });
  await expect.element(panel).toMatchTextContent('3 repositories');
  await expect.element(panel.getByRole('link')).not.toBeInTheDocument();
  await expect.element(panel.getByRole('button', { name: 'Copy revision' })).toBeVisible();
});

it('uses default badges when omitted and defaults badge tone to muted when unspecified', async () => {
  app = mount(Rail, { target, props: { route, hrefs, build: null, open: false, onClose: vi.fn(), onShortcuts: vi.fn() } });
  await expect.element(page.getByRole('navigation', { name: 'Factory' })).toBeVisible();
  expect(target.querySelectorAll('.badge')).toHaveLength(0);
  await unmount(app);

  app = mount(Rail, {
    target,
    props: {
      route, hrefs, build: null, open: false, onClose: vi.fn(), onShortcuts: vi.fn(),
      badges: { runs: { text: '4' } },
    },
  });
  const badge = target.querySelector('.badge');
  expect(badge?.getAttribute('data-tone')).toBe('muted');
  expect(badge?.textContent?.trim()).toBe('4');
  expect(badge?.getAttribute('title')).toBeNull();
});
