import { flushSync, mount, unmount } from 'svelte';
import { SvelteURL } from 'svelte/reactivity';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { shellContext } from '../../shell/context.js';
import InformationPage from './InformationPage.svelte';
import '../../portal.css';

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
  vi.restoreAllMocks();
  await page.viewport(1280, 720);
  target.remove();
  history.replaceState(null, '', entryUrl);
});

function clickImmediately(name: string): void {
  const button = page.getByRole('button', { name }).element();
  if (!(button instanceof HTMLButtonElement)) throw new TypeError(`${name} is not a button`);
  flushSync(() => button.click());
}

function mountWithHistory() {
  const url = new SvelteURL(location.href);
  const replaceView = vi.fn((href: string) => {
    history.replaceState(history.state, '', href);
    url.href = location.href;
  });
  app = mount(InformationPage, { target, context: shellContext({ url, replaceView }) });
  return { url, replaceView };
}

it('opens an exact record, searches local evidence and copies only the chosen record and reading mode', async () => {
  history.replaceState({ factoryPosition: 7 }, '', '/information?record=factory-direct&short=1#information-report');
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
  const { url, replaceView } = mountWithHistory();
  await expect.element(page.getByRole('heading', { name: /Factory-managed plans locally/ })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Full descriptions' })).toBeVisible();
  const search = page.getByRole('searchbox', { name: 'Search information' });
  await search.fill('no match [');
  await expect.element(page.getByText(/No records match/)).toBeVisible();
  await search.fill('bounded fix passes');
  const results = page.getByRole('list', { name: 'Matching records' });
  await results.getByRole('button', { name: /Factory review & merge/ }).click();
  await expect.element(page.getByRole('heading', { name: /Local review, conflict resolution/ })).toBeVisible();
  expect(location.search).toBe('?record=factory-review&short=1');
  expect(history.state).toEqual({ factoryPosition: 7 });
  expect(replaceView).toHaveBeenCalled();
  await page.getByRole('button', { name: 'Copy link to Factory review & merge' }).click();
  expect(write).toHaveBeenLastCalledWith(`${location.origin}/information?record=factory-review&short=1#information-report`);
  await page.getByRole('button', { name: 'Full descriptions' }).click();
  expect(location.search).toBe('?record=factory-review');
  history.replaceState(null, '', '/information?record=constructor&short=no');
  url.href = location.href;
  await expect.element(page.getByRole('heading', { name: 'Two runtimes share one contract.' })).toBeVisible();
});

it('explains a body-only search match and opens just its published topic', async () => {
  history.replaceState(null, '', '/information?short=1');
  mountWithHistory();
  const search = page.getByRole('searchbox', { name: 'Search information' });
  await search.fill('Check Protected-path');
  await expect.element(page.getByText(/No records match/)).toBeVisible();
  await search.fill('Protected-path diff guard');
  const results = page.getByRole('list', { name: 'Matching records' });
  expect(results.element().querySelector('mark')?.textContent).toBe('Protected-path diff guard');
  await results.getByRole('button', { name: /^Factory implementation/ }).click();
  await expect.element(page.getByRole('heading', { name: 'Local Copilot SDK sessions implement each approved piece.' })).toHaveFocus();
  expect(location.search).toBe('?record=factory-implement&short=1');
  await expect.element(search).toHaveValue('');
});

it('explains Classic Git on a short work item link and in the matching runtime record', async () => {
  history.replaceState(null, '', '/information?record=scope&short=1#information-report');
  mountWithHistory();
  const thesis = page.getByRole('region', { name: 'You approve the plan and decide when to merge.' });
  expect(thesis.element().textContent).toMatch(/GitHub\.com.*Classic Git.*factory host/is);
  expect(page.getByRole('article').element().textContent).toMatch(/Classic Git.*Factory-managed only/i);

  await page.getByRole('searchbox', { name: 'Search information' }).fill('Classic Git');
  const matches = page.getByRole('list', { name: 'Matching records' });
  await matches.getByRole('button', { name: /^Factory-managed/ }).click();
  expect(location.search).toBe('?record=factory-managed&short=1');
  const record = page.getByRole('article').element().textContent;
  expect(record).toMatch(/Classic Git.*separate clone.*local pull request.*no hosted checks/i);
  expect(record).toMatch(/trusted.*factory host/i);
});

it('renders the field report from local data without changing product state', async () => {
  const fetchMock = vi.fn();
  const href = location.href;
  vi.stubGlobal('fetch', fetchMock);
  app = mount(InformationPage, { target });

  await expect.element(page.getByRole('heading', { name: 'Information', level: 1 })).toBeVisible();
  await expect.element(page.getByRole('heading', {
    name: 'You approve the plan and decide when to merge.',
  })).toBeVisible();
  await expect.element(page.getByRole('heading', { name: 'Two runtimes share one contract.' })).toBeVisible();

  const switchyard = target.querySelector('[aria-label="Software Factory runtime switchyard"]');
  const report = target.querySelector('[aria-label="Software Factory Information report"]');
  expect(switchyard?.querySelectorAll('button')).toHaveLength(11);
  expect(report?.querySelectorAll('.report-headers button')).toHaveLength(3);
  expect(target.querySelectorAll('[data-report-panel][data-open="true"]')).toHaveLength(1);
  await expect.element(page.getByRole('searchbox', { name: 'Search information' })).toBeVisible();
  expect(target.querySelectorAll('input:not([type=search]), select, textarea, a')).toHaveLength(0);

  const table = page.getByRole('table', { name: 'Runtime comparison' });
  await expect.element(table).toBeVisible();
  expect(table.getByRole('columnheader').elements()).toHaveLength(11);

  expect(target.textContent).not.toContain('Azure DevOps');
  expect(fetchMock).not.toHaveBeenCalled();
  expect(location.href).toBe(href);
});

it('traces every station in short descriptions without dispatch', async () => {
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  app = mount(InformationPage, { target });
  await page.getByRole('button', { name: 'Short descriptions' }).click();
  const visited = new Set<string>();
  for (const button of target.querySelectorAll<HTMLButtonElement>('button[data-record]')) {
    flushSync(() => button.click());
    const record = button.dataset['record']!;
    visited.add(record);
    expect(target.querySelector(`article[data-record="${record}"]:not([inert])`)).not.toBeNull();
  }
  expect(visited.size).toBe(11);
  await page.getByRole('button', { name: 'Full descriptions' }).click();
  await expect.element(page.getByRole('heading', { name: 'Field notes' })).toBeVisible();
  expect(fetchMock).not.toHaveBeenCalled();
});

it('opens runtime and stage records from the switchyard and keeps one accordion expanded', async () => {
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  app = mount(InformationPage, { target });

  clickImmediately('Open GitHub-managed runtime information');
  await expect.element(page.getByRole('heading', { name: 'GitHub-managed runs in the cloud.' })).toBeVisible();
  expect(target.querySelector('path[data-runtime-route="github"]')?.getAttribute('data-active')).toBe('true');
  expect(target.querySelectorAll('path[data-runtime-route][data-active="true"]')).toHaveLength(1);

  await page.getByRole('button', { name: 'Open the Factory-managed plan stage' }).click();
  await expect.element(page.getByRole('heading', {
    name: 'Factory-managed plans locally on a draft pull request.',
  })).toBeVisible();
  await expect.element(page.getByText('One local Copilot SDK session on the factory host.')).toBeVisible();
  const outgoingRoute = target.querySelector<SVGPathElement>('path[data-runtime-route="github"]')!;
  const activeRoute = target.querySelector<SVGPathElement>('path[data-runtime-route="factory"]')!;
  expect(outgoingRoute.dataset['active']).toBe('false');
  expect(getComputedStyle(outgoingRoute).animationName).toBe('none');
  expect(getComputedStyle(activeRoute).animationName).toContain('sf-route-trace');

  await page.getByRole('button', { name: 'Open the Factory-managed implementation stage' }).click();
  await expect.element(page.getByRole('heading', {
    name: 'Local Copilot SDK sessions implement each approved piece.',
  })).toBeVisible();
  expect(target.querySelectorAll('[data-report-panel][data-open="true"]')).toHaveLength(1);

  const factoryHeader = page.getByRole('button', { name: 'The factory' });
  await factoryHeader.click();
  await factoryHeader.click();
  await expect.element(page.getByRole('heading', {
    name: 'You control the change. Your repository keeps the record.',
  })).toBeVisible();
  expect(factoryHeader.element().getAttribute('aria-expanded')).toBe('true');

  await page.getByRole('button', { name: 'Production path' }).click();
  await expect.element(page.getByRole('heading', {
    name: 'Follow an issue from scope to delivery.',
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
  expect(getComputedStyle(target.querySelector<HTMLElement>('.report-record')!).gridTemplateColumns.split(' '))
    .toHaveLength(1);

  await page.viewport(480, 720);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
  expect(scroll!.scrollWidth).toBeGreaterThan(scroll!.clientWidth);
  expect(getComputedStyle(scroll!).overflowX).toBe('auto');
  expect(target.querySelectorAll('input:not([type=search]), select, textarea')).toHaveLength(0);
});

it('reveals records without blanking or resizing the report', async () => {
  await page.viewport(1000, 760);
  target.style.inlineSize = '758px';
  app = mount(InformationPage, { target });

  const openPanel = () => target.querySelector<HTMLElement>('[data-report-panel][data-open="true"]')!;
  const initialHeight = openPanel().getBoundingClientRect().height;

  clickImmediately('Open GitHub-managed runtime information');
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  const transitioningRecords = [...target.querySelectorAll<HTMLElement>('.report-record')];
  expect(transitioningRecords).toHaveLength(2);
  const outgoing = target.querySelector<HTMLElement>('.record-outgoing')!;
  expect(outgoing.getAttribute('aria-hidden')).toBe('true');
  expect(outgoing.inert).toBe(true);
  expect(getComputedStyle(target.querySelector<HTMLElement>('.record-incoming')!).backgroundColor)
    .not.toBe('rgba(0, 0, 0, 0)');
  expect(transitioningRecords.reduce((opacity, article) =>
    opacity + Number(getComputedStyle(article).opacity), 0)).toBeGreaterThanOrEqual(.95);
  expect(openPanel().getBoundingClientRect().height).toBeCloseTo(initialHeight, 0);

  await vi.waitFor(() => expect(target.querySelectorAll('.report-record')).toHaveLength(1));
  const settledHeight = openPanel().getBoundingClientRect().height;
  await page.getByRole('button', { name: 'Production path' }).click();
  expect(target.querySelectorAll('.report-record')).toHaveLength(2);
  expect(openPanel().getBoundingClientRect().height).toBeCloseTo(settledHeight, 0);
});

it('clears outgoing content when reduced motion starts during a reveal', async () => {
  const query = matchMedia('(prefers-reduced-motion: reduce)');
  let reducedMotion = false;
  Object.defineProperty(query, 'matches', {
    configurable: true,
    get: () => reducedMotion,
  });
  vi.spyOn(window, 'matchMedia').mockReturnValue(query);
  app = mount(InformationPage, { target });
  await expect.element(page.getByRole('heading', { name: 'Two runtimes share one contract.' })).toBeVisible();

  clickImmediately('Open GitHub-managed runtime information');
  expect(target.querySelectorAll('.record-outgoing')).toHaveLength(1);

  reducedMotion = true;
  flushSync(() => query.dispatchEvent(new Event('change')));
  expect(target.querySelectorAll('.record-outgoing')).toHaveLength(0);
  await page.getByRole('button', { name: 'Open GitHub-managed runtime information' }).click();
  await userEvent.keyboard('{ArrowDown}{ArrowDown}');
  await expect.element(page.getByRole('button', { name: 'Open Factory-managed runtime information' })).toHaveFocus();
  await expect.element(page.getByRole('heading', { name: 'Factory-managed runs on your host.' })).toBeVisible();
  expect(target.querySelectorAll('.report-record')).toHaveLength(1);
});

it('keeps presentation independent from the route fragment', async () => {
  history.replaceState(null, '', '/information#information-report');
  vi.stubGlobal('fetch', vi.fn());
  const scrollIntoView = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) {});

  app = mount(InformationPage, { target });

  await expect.element(page.getByRole('heading', { name: 'Two runtimes share one contract.' })).toBeVisible();
  expect(scrollIntoView).not.toHaveBeenCalled();
  expect(location.hash).toBe('#information-report');
});

it('syncs the thesis evidence chain, stage rail and comparison table with the switchyard', async () => {
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  app = mount(InformationPage, { target });

  await page.getByRole('button', { name: 'Step 1: Intent — open work item record' }).click();
  await expect.element(page.getByRole('heading', { name: 'Start with one open issue.' })).toBeVisible();
  expect(target.textContent).toContain('Uploading screenshots can write to the artifact branch before you publish.');

  await page.getByRole('button', { name: 'Factory-managed', exact: true }).click();
  await expect.element(page.getByRole('heading', { name: 'Factory-managed runs on your host.' })).toBeVisible();
  expect(target.querySelector('path[data-runtime-route="factory"]')?.getAttribute('data-active')).toBe('true');

  await page.getByRole('button', { name: 'Stage 4: Review' }).click();
  await expect.element(page.getByRole('heading', { name: 'Local review, conflict resolution and owner merge.' })).toBeVisible();
  expect(page.getByRole('button', { name: 'Step 4: Review — open review stage' }).element().getAttribute('aria-pressed'))
    .toBe('true');

  await page.getByRole('button', { name: 'Step 5: Proof — open pull request record' }).click();
  await expect.element(page.getByRole('heading', {
    name: 'You decide when to merge.',
  })).toBeVisible();
  expect(fetchMock).not.toHaveBeenCalled();
});
