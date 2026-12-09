import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import InformationPage from './InformationPage.svelte';
import '../portal.css';

let target: HTMLDivElement;
let app: ReturnType<typeof mount> | undefined;
let entryUrl: string;

beforeEach(() => {
  entryUrl = location.href;
  target = document.createElement('div');
  document.body.append(target);
});

afterEach(async () => {
  if (app) await unmount(app);
  app = undefined;
  vi.unstubAllGlobals();
  await page.viewport(1280, 720);
  target.remove();
  history.replaceState(null, '', entryUrl);
});

it('renders the field report from local data without changing product state', async () => {
  const fetchMock = vi.fn();
  const href = location.href;
  vi.stubGlobal('fetch', fetchMock);
  app = mount(InformationPage, { target });

  await expect.element(page.getByRole('heading', { name: 'Information', level: 1 })).toBeVisible();
  await expect.element(page.getByRole('heading', {
    name: 'The product is the trail from owner intent to pull-request evidence.',
  })).toBeVisible();
  await expect.element(page.getByRole('heading', { name: 'Three runtimes share one contract.' })).toBeVisible();

  const switchyard = target.querySelector('[aria-label="Software Factory runtime switchyard"]');
  const report = target.querySelector('[aria-label="Software Factory Information report"]');
  expect(switchyard?.querySelectorAll('button')).toHaveLength(15);
  expect(report?.querySelectorAll('.report-headers button')).toHaveLength(3);
  expect(target.querySelectorAll('[data-report-panel][data-open="true"]')).toHaveLength(1);
  expect(target.querySelectorAll('input, select, textarea, a')).toHaveLength(0);

  const table = page.getByRole('table', { name: 'Runtime comparison' });
  await expect.element(table).toBeVisible();
  expect(table.getByRole('columnheader').elements()).toHaveLength(10);

  const text = target.textContent ?? '';
  expect(text).toContain('Software Factory communicates with the sessions using AHP.');
  expect(text).toContain('Copilot SDK');
  expect(text).toContain('bi-directional');
  expect(fetchMock).not.toHaveBeenCalled();
  expect(location.href).toBe(href);
});

it('opens runtime and stage records from the switchyard and keeps one accordion expanded', async () => {
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  app = mount(InformationPage, { target });

  await page.getByRole('button', { name: 'Open BYOC runtime information' }).click();
  await expect.element(page.getByRole('heading', { name: 'BYOC puts deeper work on owner compute.' })).toBeVisible();
  expect(target.textContent).toContain(
    'An installable Rust-based worker creates, hosts, maintains, and orchestrates Copilot sessions.',
  );
  expect(target.querySelector('path[data-runtime-route="byoc"]')?.getAttribute('data-active')).toBe('true');
  expect(target.querySelectorAll('path[data-runtime-route][data-active="true"]')).toHaveLength(1);

  await page.getByRole('button', { name: 'Open the Factory-managed direct route' }).click();
  await expect.element(page.getByRole('heading', {
    name: 'Factory-managed goes directly to implementation.',
  })).toBeVisible();
  await expect.element(page.getByText('No separate plan phase.')).toBeVisible();

  await page.getByRole('button', { name: 'Open the BYOC implementation stage' }).click();
  await expect.element(page.getByRole('heading', {
    name: 'One implementer works on each approved piece.',
  })).toBeVisible();
  expect(target.querySelectorAll('[data-report-panel][data-open="true"]')).toHaveLength(1);

  const factoryHeader = page.getByRole('button', { name: 'The factory' });
  await factoryHeader.click();
  await factoryHeader.click();
  await expect.element(page.getByRole('heading', {
    name: 'The factory is a control room, not another runtime.',
  })).toBeVisible();
  expect(factoryHeader.element().getAttribute('aria-expanded')).toBe('true');

  await page.getByRole('button', { name: 'Production path' }).click();
  await expect.element(page.getByRole('heading', {
    name: 'Five stages keep the owner oriented.',
  })).toBeVisible();
  expect(target.querySelectorAll('[data-report-panel][data-open="true"]')).toHaveLength(1);
  expect(fetchMock).not.toHaveBeenCalled();
});

it('reflows the report and keeps the wide switchyard in a local scroll region', async () => {
  app = mount(InformationPage, { target });
  const scroll = target.querySelector<HTMLElement>('.map-scroll');
  expect(scroll).not.toBeNull();

  await page.viewport(1080, 720);
  target.style.inlineSize = '836px';
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
  expect(target.querySelector<HTMLElement>('.report-headers')!.getBoundingClientRect().bottom)
    .toBeLessThan(window.innerHeight - 44);
  expect(target.querySelector<HTMLElement>('[data-report-panel][data-open="true"]')!.getBoundingClientRect().top)
    .toBeLessThan(window.innerHeight - 44);
  for (const name of ['The factory', 'The runtimes', 'Production path']) {
    await expect.element(page.getByRole('button', { name })).toBeVisible();
  }

  await page.viewport(767, 900);
  target.style.removeProperty('inline-size');
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
  expect(getComputedStyle(scroll!).overflowX).toBe('auto');

  await page.viewport(480, 720);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
  expect(scroll!.scrollWidth).toBeGreaterThan(scroll!.clientWidth);
  expect(getComputedStyle(scroll!).overflowX).toBe('auto');
  expect(target.querySelectorAll('input, select, textarea')).toHaveLength(0);
});

it('honors read-only anchors for the switchyard and evidence report', async () => {
  history.replaceState(null, '', '/information#information-report');
  vi.stubGlobal('fetch', vi.fn());
  let scrolled: Element | null = null;
  vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) {
    scrolled = this;
  });

  app = mount(InformationPage, { target });

  await vi.waitFor(() => expect(scrolled?.id).toBe('information-report'));
  expect(location.hash).toBe('#information-report');
});
