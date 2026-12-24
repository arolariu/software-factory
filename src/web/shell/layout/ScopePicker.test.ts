import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { ConnectionItemDto } from '../../../shared/slices/repositories/schemas.js';
import ScopePicker from './ScopePicker.svelte';
import '../../portal.css';

let target: HTMLDivElement;
let app: ReturnType<typeof mount> | undefined;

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

const github = (id: string, repoId: string, path: string, more: Partial<ConnectionItemDto> = {}): ConnectionItemDto => ({
  id, repoId, name: path.split('/')[1] ?? path, provider: 'github', host: 'github.com', repositoryUrl: `https://github.com/${path}`,
  accountLabel: 'me', state: 'connected', access: 'checked', ...more,
});
const catalog = github('a', 'ra', 'contoso/catalog-api');
const portal = github('b:1', 'rb', 'contoso/web-portal');
const imports: ConnectionItemDto = {
  ...github('c', 'rc', 'contoso/import-service'), provider: 'azure_devops', host: 'dev.azure.com',
  repositoryUrl: 'https://dev.azure.com/contoso/imports/_git/import-service',
};

function show(props: {
  connections?: readonly ConnectionItemDto[] | null;
  scope?: string | null;
  open?: boolean;
  checking?: ReadonlySet<string>;
  onCheckAccess?: (connectionId: string) => void;
  shortcut?: string | null;
} = {}) {
  const onChoose = vi.fn();
  app = mount(ScopePicker, { target, props: { connections: [catalog, portal, imports], scope: null, onChoose, ...props } });
  return onChoose;
}

// A token's colour, as getComputedStyle reports it.
function colour(token: string) {
  const probe = document.createElement('span');
  probe.style.color = `var(${token})`;
  document.body.append(probe);
  const value = getComputedStyle(probe).color;
  probe.remove();
  return value;
}

const trigger = () => target.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!;
const dialog = () => page.getByRole('dialog', { name: 'Repository scope' });
const option = (name: string) => dialog().getByRole('button', { name, exact: true });
const names = (role: 'button' | 'link') => dialog().getByRole(role).elements().map((element) => element.textContent?.replace(/\s+/g, ' ').trim());
const current = () => dialog().getByRole('button').elements()
  .filter((element) => element.getAttribute('aria-current') === 'true').map((element) => element.textContent?.replace(/\s+/g, ' ').trim());
const mark = (name: string) => getComputedStyle(option(name).element().querySelector('.mark')!);

async function open() {
  await page.elementLocator(trigger()).click();
  await expect.element(dialog()).toBeVisible();
}

it('counts name both workloads', async () => {
  const text = (value: string) => dialog().getByText(value, { exact: true });
  app = mount(ScopePicker, { target, props: {
    connections: [catalog, portal, { ...imports, access: 'unchecked' }], scope: null, onChoose: vi.fn(),
    repoCounts: new Map([
      ['ra', { needsYou: 2, inFlight: 6, hasDecision: true }],
      ['rb', { needsYou: 0, inFlight: 0, hasDecision: false }],
      ['rc', { needsYou: 3, inFlight: 4, hasDecision: true }],
    ]),
  } });
  await open();
  await expect.element(text('2 need you / 6 in flight')).toBeVisible();
  await expect.element(option('contoso/catalog-api · GitHub')).toHaveAccessibleDescription('2 need you / 6 in flight');
  await expect.element(text('0 need you / 0 in flight')).toBeVisible();
  await expect.element(option('imports/import-service · Azure DevOps')).toHaveAccessibleDescription('Unchecked');
  await expect.element(text('Unchecked')).toBeVisible();
  expect(dialog().element().textContent).not.toContain('4 in flight');
  for (const width of [1440, 616, 390, 320, 540]) {
    await page.viewport(width, width === 540 ? 360 : 720);
    const panel = dialog().element();
    expect(panel.scrollWidth).toBeLessThanOrEqual(panel.clientWidth);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  }
});

it('keeps a long list of workloads reachable beside the rail at 200% zoom', async () => {
  target.style.paddingInlineStart = '216px';
  target.style.zoom = '2';
  const connections = Array.from({ length: 10 }, (_, i) => github(`c${i}`, `r${i}`, `team/app-${i}`));
  app = mount(ScopePicker, { target, props: {
    connections, scope: 'r1', onChoose: vi.fn(),
    repoCounts: new Map(connections.map(({ repoId }) => [repoId, { needsYou: 1, inFlight: 2, hasDecision: false }])),
  } });
  await open();
  const panel = dialog().element().getBoundingClientRect();
  expect(panel.right).toBeLessThanOrEqual(innerWidth);
  expect(panel.bottom).toBeLessThanOrEqual(innerHeight);
  await expect.element(option('team/app-1 · GitHub')).toHaveAccessibleDescription('1 needs you / 2 in flight');
});

it('intersects repository names and checked attention without choosing a scope', async () => {
  const connections = Array.from({ length: 30 }, (_, i) => github(`c${i}`, `r${i}`, `team/${i < 2 ? 'match' : 'app'}-${i}`));
  const onChoose = vi.fn();
  app = mount(ScopePicker, { target, props: {
    connections, scope: 'r0', onChoose, repoCounts: new Map([
      ['r0', { needsYou: 0, inFlight: 2, hasDecision: false }],
      ['r1', { needsYou: 1, inFlight: 2, hasDecision: true }],
      ['r2', { needsYou: 1, inFlight: 1, hasDecision: false }],
    ]),
  } });
  await open();
  const search = dialog().getByRole('searchbox');
  const toggle = dialog().getByRole('checkbox', { name: 'Only repositories needing me' });
  await search.fill('match');
  expect(names('button')).toHaveLength(2);
  await toggle.click();
  expect(names('button')).toHaveLength(1);
  await expect.element(option('team/match-1 · GitHub')).toBeVisible();
  expect(dialog().element().textContent).toContain('Counts unavailable');
  await toggle.click();
  await expect.element(search).toHaveValue('match');
  await toggle.click();
  await search.fill('match-0');
  await expect.element(dialog().getByText('No repositories match.')).toBeVisible();
  await search.fill('');
  expect(names('button')).toHaveLength(2);
  await userEvent.keyboard('{Escape}');
  await open();
  await expect.element(toggle).not.toBeChecked();
  expect(names('button')).toHaveLength(31);
  expect(onChoose).not.toHaveBeenCalled();
});

it('searches six repositories and offers the filtered result with its attention count', async () => {
  const connections = Array.from({ length: 6 }, (_, i) => github(`c${i}`, `r${i}`, `team/app-${i}`));
  const onChoose = vi.fn();
  app = mount(ScopePicker, { target, props: {
    connections, scope: null, onChoose, repoCounts: new Map([
      ['r4', { needsYou: 0, inFlight: 2, hasDecision: false }], ['r5', { needsYou: 2, inFlight: 3, hasDecision: true }],
    ]),
  } });
  await open();
  const search = page.getByRole('searchbox', { name: 'Filter repositories' });
  await expect.element(search).toHaveFocus();
  await expect.element(option('team/app-0 · GitHub')).toHaveAccessibleDescription('Counts unavailable');
  await expect.element(dialog().getByRole('button', { name: /app-4/ })).toHaveAccessibleDescription('0 need you / 2 in flight');
  await search.fill('unknown');
  await expect.element(dialog().getByRole('status')).toHaveTextContent('No repositories match.');
  await search.fill('app-5');
  expect(dialog().element().textContent).not.toContain('app-4');
  expect(dialog().element().textContent).toContain('2');
  await userEvent.keyboard('{ArrowDown}{Enter}');
  expect(onChoose).toHaveBeenCalledWith('r5');
});

it('lists All, each connection with its mark and label, and Connect a repository', async () => {
  show();
  expect(trigger().textContent?.trim()).toBe('All repositories');
  expect(target.querySelector('input[type=search]')).toBeNull();
  expect(trigger().querySelector('svg')).not.toBeNull();
  expect(trigger().getAttribute('aria-expanded')).toBe('false');
  await open();
  expect(trigger().getAttribute('aria-expanded')).toBe('true');
  expect(trigger().getAttribute('aria-controls')).toBe(dialog().element().id);
  await expect.element(dialog().getByText('Show work from', { exact: true })).toBeVisible();
  expect(names('button'))
    .toEqual(['All repositories', 'contoso/catalog-api · GitHub', 'contoso/web-portal · GitHub', 'imports/import-service · Azure DevOps']);
  await expect.element(option('contoso/catalog-api · GitHub')).toBeVisible();
  await expect.element(option('imports/import-service · Azure DevOps')).toBeVisible();
  expect([mark('contoso/catalog-api · GitHub'), mark('contoso/web-portal · GitHub'), mark('imports/import-service · Azure DevOps')]
    .map(({ backgroundColor, borderRadius }) => [backgroundColor, borderRadius === '50%']))
    .toEqual([[colour('--ink'), true], [colour('--ink'), true], [colour('--blue-mark'), false]]);
  const providers = [...dialog().element().querySelectorAll('span')].filter((span) => /^ · (GitHub|Azure DevOps)$/.test(span.textContent ?? ''));
  expect(providers).toHaveLength(3);
  for (const span of providers) expect(span.getBoundingClientRect().width).toBeLessThanOrEqual(1);
  const connect = dialog().getByRole('link', { name: 'Connect a repository' });
  await expect.element(connect).toHaveAttribute('href', '/settings');
  expect(connect.element().querySelector('svg')).not.toBeNull();
  expect(names('link')).toEqual(['Connect a repository']);
});

it('marks the current scope', async () => {
  show({ scope: 'rb' });
  expect(trigger().textContent?.trim()).toBe('contoso/web-portal');
  const narrowed = getComputedStyle(trigger());
  expect([narrowed.backgroundColor, narrowed.color, narrowed.borderColor]).toEqual([colour('--selection'), colour('--action-hover'), colour('--action')]);
  await open();
  expect(current()).toEqual(['contoso/web-portal · GitHub']);
  expect(option('contoso/web-portal · GitHub').element().querySelectorAll('svg')).toHaveLength(1);
  expect(option('All repositories').element().querySelector('svg')).toBeNull();
  await expect.element(option('contoso/web-portal · GitHub')).toHaveFocus();
  await unmount(app!);
  show();
  const all = getComputedStyle(trigger());
  expect([all.color, all.borderColor]).toEqual([colour('--ink'), colour('--stroke')]);
  await open();
  expect(current()).toEqual(['All repositories']);
  expect(option('All repositories').element().querySelector('svg')).not.toBeNull();
  await expect.element(option('All repositories')).toHaveFocus();
});

it('chooses a repository, or All', async () => {
  const onChoose = show({ scope: 'ra' });
  await open();
  await option('contoso/web-portal · GitHub').click();
  expect(onChoose).toHaveBeenLastCalledWith('rb');
  await expect.element(dialog()).not.toBeInTheDocument();
  expect(trigger().getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(trigger());
  await open();
  await option('All repositories').click();
  expect(onChoose).toHaveBeenLastCalledWith(null);
  await expect.element(dialog()).not.toBeInTheDocument();
  expect(document.activeElement).toBe(trigger());
  expect(onChoose).toHaveBeenCalledTimes(2);
});

it('moves with the arrow keys, and closes on Escape or a click outside', async () => {
  const outside = document.createElement('p');
  outside.textContent = 'Elsewhere';
  const next = document.createElement('button');
  next.textContent = 'Next control';
  document.body.append(outside, next);
  const connect = () => dialog().getByRole('link', { name: 'Connect a repository' }).element() as HTMLElement;
  try {
    show({ scope: 'rb' });
    await open();
    await expect.element(option('contoso/web-portal · GitHub')).toHaveFocus();
    await userEvent.keyboard('{ArrowDown}');
    await expect.element(option('imports/import-service · Azure DevOps')).toHaveFocus();
    await userEvent.keyboard('{ArrowDown}');
    await expect.element(option('All repositories')).toHaveFocus();
    await userEvent.keyboard('{ArrowUp}');
    await expect.element(option('imports/import-service · Azure DevOps')).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    await expect.element(dialog()).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger());

    await open();
    connect().focus();
    await userEvent.keyboard('{ArrowUp}');
    await expect.element(option('imports/import-service · Azure DevOps')).toHaveFocus();
    connect().focus();
    await userEvent.keyboard('{ArrowDown}');
    await expect.element(option('All repositories')).toHaveFocus();
    await page.elementLocator(outside).click();
    await expect.element(dialog()).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger());

    // Focus that moves on to another control closes it, and stays where it went.
    await open();
    connect().focus();
    await userEvent.tab();
    await expect.element(dialog()).not.toBeInTheDocument();
    expect(document.activeElement).toBe(next);
  } finally {
    outside.remove();
    next.remove();
  }
});

it('offers Reconnect for a connection that needs authorization, and shows Removing', async () => {
  show({ connections: [{ ...catalog, state: 'needs_auth' }, { ...portal, state: 'removing' }, imports] });
  await open();
  const reconnect = dialog().getByRole('link', { name: 'Reconnect contoso/catalog-api', exact: true });
  await expect.element(reconnect).toHaveAttribute('href', '/settings');
  expect(reconnect.element().textContent?.trim()).toBe('Reconnect');
  expect(reconnect.element().closest('li')?.textContent).toContain('contoso/catalog-api');
  expect(names('link')).toEqual(['Reconnect', 'Connect a repository']);
  const removing = dialog().getByText('Removing', { exact: true });
  await expect.element(removing).toBeVisible();
  expect(removing.element().closest('li')?.textContent).toContain('contoso/web-portal');
  expect(getComputedStyle(removing.element()).color).toBe(colour('--muted'));
});

it('offers only All and Connect a repository while connections are unknown', async () => {
  show({ connections: null, scope: 'rb' });
  expect(trigger().textContent?.trim()).toBe('All repositories');
  await open();
  expect(names('button')).toEqual(['All repositories']);
  expect(names('link')).toEqual(['Connect a repository']);
  expect(current()).toEqual(['All repositories']);
  await expect.element(option('All repositories')).toHaveFocus();
});

it('opens when its owner sets open, on the current option', async () => {
  show({ scope: 'ra', open: true });
  await expect.element(dialog()).toBeVisible();
  await expect.element(option('contoso/catalog-api · GitHub')).toHaveFocus();
});

it('offers Check access for an unchecked connection, and shows Checking… while busy', async () => {
  const onCheckAccess = vi.fn();
  show({ connections: [{ ...catalog, access: 'unchecked' }, portal], onCheckAccess });
  await open();
  const check = dialog().getByRole('button', { name: 'Check access to contoso/catalog-api', exact: true });
  await expect.element(check).toHaveTextContent('Check access');
  await expect.element(check).toBeEnabled();
  await check.click();
  expect(onCheckAccess).toHaveBeenCalledExactlyOnceWith('a');

  await unmount(app!);
  show({ connections: [{ ...catalog, access: 'unchecked' }, portal], checking: new Set(['a']), onCheckAccess });
  await open();
  const busy = dialog().getByRole('button', { name: 'Check access to contoso/catalog-api', exact: true });
  await expect.element(busy).toHaveTextContent('Checking…');
  await expect.element(busy).toBeDisabled();
});

it('shows the keyboard shortcut hint beside Show work from when given', async () => {
  show({ shortcut: 'R' });
  await open();
  await expect.element(dialog().getByText('R', { exact: true })).toBeVisible();

  await unmount(app!);
  show({ shortcut: null });
  await open();
  expect(dialog().element().querySelector('kbd')).toBeNull();
});
