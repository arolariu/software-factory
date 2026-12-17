import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { railEntries, routeOf, type RailId } from '../routing/routes.js';
import Rail from './Rail.svelte';
import '../../portal.css';

let target: HTMLDivElement;
let app: ReturnType<typeof mount> | undefined;

const hrefs = Object.fromEntries(railEntries.map(({ id }) => [id, `/${id}`])) as Record<RailId, string>;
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
