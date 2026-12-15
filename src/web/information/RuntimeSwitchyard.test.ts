import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import RuntimeSwitchyard from './RuntimeSwitchyard.svelte';
import type { InformationRecordId } from './information-content.js';

let target: HTMLDivElement;
let app: ReturnType<typeof mount> | undefined;

beforeEach(() => {
  target = document.createElement('div');
  document.body.append(target);
});

afterEach(async () => {
  if (app) await unmount(app);
  app = undefined;
  target.remove();
});

it('renders all switchyard records as native read-only map buttons', async () => {
  app = mount(RuntimeSwitchyard, {
    target,
    props: { selectedRecord: 'runtime-contract', onSelect: vi.fn() },
  });

  await expect.element(page.getByRole('region', { name: 'Software Factory runtime switchyard' })).toBeVisible();
  expect(target.querySelectorAll('button')).toHaveLength(15);
  expect(target.querySelectorAll('input, select, textarea, a')).toHaveLength(0);
  expect([...target.querySelectorAll('button')].filter((button) => button.getAttribute('aria-pressed') === 'true')).toHaveLength(1);
  expect(page.getByRole('button', { name: 'Open the work item record' })).toBeVisible();
  expect(page.getByRole('button', { name: 'Open the runtime contract' })).toBeVisible();
  expect(page.getByRole('button', { name: 'Open GitHub-managed runtime information' })).toBeVisible();
  expect(page.getByRole('button', { name: 'Open Factory-managed runtime information' })).toBeVisible();
  expect(page.getByRole('button', { name: 'Open BYOC runtime information (execution planned)' })).toBeVisible();
  expect(page.getByRole('button', { name: 'Open the pull-request destination record' })).toBeVisible();
});

it('reports the selected runtime and every route-specific stage without navigating', async () => {
  const onSelect = vi.fn();
  const href = location.href;
  app = mount(RuntimeSwitchyard, {
    target,
    props: { selectedRecord: 'runtime-contract', onSelect },
  });

  const selections: readonly [string, InformationRecordId][] = [
    ['Open GitHub-managed runtime information', 'github-managed'],
    ['Open Factory-managed runtime information', 'factory-managed'],
    ['Open BYOC runtime information (execution planned)', 'byoc'],
    ['Open the GitHub-managed plan stage', 'github-plan'],
    ['Open the GitHub-managed implementation stage', 'github-implement'],
    ['Open the GitHub-managed review stage', 'github-review'],
    ['Open the Factory-managed plan stage', 'factory-direct'],
    ['Open the Factory-managed implementation stage', 'factory-implement'],
    ['Open the Factory-managed review stage', 'factory-review'],
    ['Open the BYOC plan stage', 'byoc-plan'],
    ['Open the BYOC implementation stage', 'byoc-implement'],
    ['Open the BYOC review stage', 'byoc-review'],
  ];

  for (const [name, record] of selections) {
    onSelect.mockClear();
    const button = page.getByRole('button', { name });
    await button.click();
    await button.click();
    expect(onSelect).toHaveBeenNthCalledWith(1, record);
    expect(onSelect).toHaveBeenNthCalledWith(2, record);
  }
  expect(location.href).toBe(href);
});

it('focuses one complete runtime route while retaining the other route shapes', () => {
  app = mount(RuntimeSwitchyard, {
    target,
    props: { selectedRecord: 'byoc-review', onSelect: vi.fn() },
  });

  const routes = Object.fromEntries(
    [...target.querySelectorAll<SVGPathElement>('path[data-runtime-route]')].map((route) => [
      route.dataset['runtimeRoute'],
      route.dataset['active'],
    ]),
  );
  expect(routes).toEqual({ github: 'false', factory: 'false', byoc: 'true' });
  expect(target.querySelectorAll('path[data-runtime-route]')).toHaveLength(3);
});

it('routes only the two executable lanes into the draft pull request', () => {
  app = mount(RuntimeSwitchyard, {
    target,
    props: { selectedRecord: 'runtime-contract', onSelect: vi.fn() },
  });

  const route = (runtime: string) => target.querySelector<SVGPathElement>(`path[data-runtime-route="${runtime}"]`)!;
  const end = (runtime: string) => route(runtime).getPointAtLength(route(runtime).getTotalLength());
  expect(end('github').x).toBe(end('factory').x);
  expect(end('byoc').x).toBeLessThan(end('github').x);
  expect(getComputedStyle(route('byoc')).strokeDasharray).toContain(',');
});

it('supports arrow-key navigation across switchyard stations and route previews', () => {
  const onSelect = vi.fn();
  app = mount(RuntimeSwitchyard, {
    target,
    props: { selectedRecord: 'factory-managed', onSelect },
  });

  const factoryButton = target.querySelector<HTMLButtonElement>('button[data-record="factory-managed"]')!;
  factoryButton.focus();
  factoryButton.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  expect(onSelect).toHaveBeenLastCalledWith('byoc');
  expect(document.activeElement?.getAttribute('data-record')).toBe('byoc');

  const byocButton = target.querySelector<HTMLButtonElement>('button[data-record="byoc"]')!;
  byocButton.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  expect(onSelect).toHaveBeenLastCalledWith('byoc-plan');

  byocButton.dispatchEvent(new PointerEvent('pointerenter', { bubbles: true }));
  byocButton.dispatchEvent(new PointerEvent('pointerleave', { bubbles: true }));
  byocButton.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  factoryButton.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  expect(onSelect).toHaveBeenCalledTimes(2);
});
