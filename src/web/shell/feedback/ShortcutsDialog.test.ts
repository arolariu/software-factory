import { mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { shellContext } from '../context.js';
import { fakeDesktop } from '../desktop.test-helper.js';
import { routeOf } from '../routing/routes.js';
import { shortcuts, shortcutStorageKey } from '../ui/preferences.svelte.js';
import ShortcutsDialog from './ShortcutsDialog.svelte';
import '../../portal.css';

let target: HTMLDivElement;
let app: ReturnType<typeof mount> | undefined;

beforeEach(() => {
  shortcuts.set('on');
  target = document.createElement('div');
  document.body.append(target);
});

afterEach(async () => {
  if (app) await unmount(app);
  app = undefined;
  shortcuts.set('on');
  localStorage.removeItem(shortcutStorageKey);
  delete window.__factoryDesktop;
  target.remove();
});

async function show(path: string) {
  const url = new URL(path, location.origin);
  app = mount(ShortcutsDialog, { target, props: { open: true, route: routeOf(url), hash: url.hash } });
  const dialog = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
  await expect.element(dialog).toBeVisible();
  return dialog;
}

function bindings(section: Element) {
  return Object.fromEntries([...section.querySelectorAll('dt')].map((term) =>
    [term.textContent, term.nextElementSibling?.textContent?.trim()]));
}

it('lists the keys of the desktop app only in that app', async () => {
  fakeDesktop('windows');
  app = mount(ShortcutsDialog, { target, props: { open: true }, context: shellContext({}) });
  const heading = page.getByRole('heading', { name: 'In the app' });
  await expect.element(heading).toBeVisible();
  expect(bindings(heading.element().parentElement!)).toEqual({
    Back: 'Alt ←', Forward: 'Alt →', Reload: 'Ctrl R', 'Find on this page': 'Ctrl F', 'Zoom in': 'Ctrl +', 'Zoom out': 'Ctrl −', 'Actual size': 'Ctrl 0',
  });
  await unmount(app);
  delete window.__factoryDesktop;
  await show('/settings');
  await expect.element(heading).not.toBeInTheDocument();
});

it('shortcuts describe the active page', async () => {
  const dialog = await show('/runs/run-42#files');
  const root = dialog.element();
  expect(root.querySelector('h3')?.textContent).toBe('On this page');
  const current = () => bindings(root.querySelector('section')!);
  expect(current()['Previous or next changed file (when available)']).toBe('[ or ]');
  expect(root.textContent).not.toMatch(/New work item|Sync|Toggle run selection|Move between rows/);
  await dialog.getByRole('radio', { name: /^Require Alt/ }).click();
  expect(current()['Previous or next changed file (when available)']).toBe('Alt [ or Alt ]');
  await dialog.getByRole('radio', { name: /^Off/ }).click();
  expect(root.textContent).not.toMatch(/changed file|\[|\]/);
  expect(current()['Submit feedback (editor only)']).toBe('Ctrl Enter');
});

it('keeps list and editor keys unmodified when issue shortcuts require Alt or are off', async () => {
  shortcuts.set('modifier');
  const dialog = await show('/issues');
  const current = () => bindings(dialog.element().querySelector('section')!);
  const local = {
    'Move between rows': 'J or K', 'Open the row': 'Enter', 'Toggle row details': 'Space', 'Close row details': 'Esc',
    'Create or save (editor only)': 'Ctrl Enter', 'Bold or italic (Markdown only)': 'Ctrl B or Ctrl I',
    'Insert link (Markdown only)': 'Ctrl K',
  };
  expect(current()).toEqual({ ...local, 'New work item': 'Alt N or Alt C', 'Sync issues': 'Alt S' });
  expect(bindings(dialog.element())['Open the command palette outside Markdown']).toBe('Ctrl K');
  for (const [width, height, zoom] of [[1080, 720, 1], [1440, 900, 1], [616, 720, 1], [390, 844, 1], [320, 640, 1], [1080, 720, 2]] as const) {
    await page.viewport(width, height);
    target.style.zoom = String(zoom);
    const body = dialog.element().querySelector('header + div')!;
    expect(body.scrollWidth).toBeLessThanOrEqual(body.clientWidth);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(innerWidth);
    const edges = [...body.querySelector('section')!.querySelectorAll('dd')].map((keys) => keys.getBoundingClientRect().right);
    expect(Math.max(...edges) - Math.min(...edges)).toBeLessThanOrEqual(1);
  }
  target.style.zoom = '';
  await dialog.getByRole('radio', { name: /^Off/ }).click();
  expect(current()).toEqual(local);
});

it.each([
  ['/runs', ['X', 'Esc', 'J', 'K', 'Enter']],
  ['/pull-requests', ['S', 'J', 'K', 'Enter', 'Space', 'Esc']],
  ['/overview', ['J', 'K', 'Enter']],
  ['/runs/run-42#activity', ['Ctrl Enter']],
] as const)('limits page commands to the controls on %s', async (path, keys) => {
  const dialog = await show(path);
  const group = dialog.getByRole('heading', { name: 'On this page' }).element().closest('section')!;
  expect([...group.querySelectorAll('kbd')].map((cap) => cap.textContent).sort()).toEqual([...keys].sort());
});

it.each(['/jobs', '/settings/agents', '/plugins', '/settings/skills', '/settings/mcp-servers'])(
  'shows the editor-only Save shortcut on %s even when single keys are off', async (path) => {
    shortcuts.set('off');
    const dialog = await show(path);
    expect(bindings(dialog.element().querySelector('section')!)).toEqual({ 'Save (editor only)': 'Ctrl S' });
  },
);

it('uses Command for Save and Option for both parts of a modified destination on Apple keyboards', async () => {
  const platform = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
  try {
    shortcuts.set('modifier');
    const dialog = await show('/settings/skills');
    expect(bindings(dialog.element())).toMatchObject({ 'Save (editor only)': '⌘S', Settings: '⌥G then ⌥S' });
  } finally { platform.mockRestore(); }
});

it('changes shortcut mode without leaving the reference dialog', async () => {
  const dialog = await show('/information');
  const pages = dialog.getByRole('heading', { name: 'Go to a page' });
  const destinations = () => bindings(pages.element().closest('section')!);
  expect(destinations()).toEqual({
    Overview: 'G then O', Runs: 'G then R', Issues: 'G then I', 'Pull requests': 'G then P', Insights: 'G then N',
    Information: 'G then F', Repositories: 'G then E', Jobs: 'G then J', Agents: 'G then A', Plugins: 'G then L', Skills: 'G then K',
    'MCP servers': 'G then M', Settings: 'G then S',
  });
  expect(dialog.element().textContent).not.toContain('G then O,');
  await dialog.getByRole('radio', { name: /^Require Alt/ }).click();
  expect(destinations()['MCP servers']).toBe('Alt G then Alt M');
  await expect.element(dialog.getByText('Alt R', { exact: true }).first()).toBeVisible();

  await dialog.getByRole('radio', { name: /^Off/ }).click();
  await expect.element(dialog.getByText('Single-key shortcuts are off.', { exact: true })).toBeVisible();
  await expect.element(pages).not.toBeInTheDocument();
  await expect.element(dialog.getByText('Ctrl K', { exact: true })).toBeVisible();

  await userEvent.keyboard('{Escape}');
  await expect.element(dialog).not.toBeInTheDocument();
});

it('stays closed when open is false, closes via Close button or backdrop, and handles non-HTMLElement focus', async () => {
  app = mount(ShortcutsDialog, { target, props: { open: false } });
  await tick();
  expect((target.querySelector('dialog') as HTMLDialogElement).open).toBe(false);
  await unmount(app);

  // Close button
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('tabindex', '0');
  document.body.append(svg);
  svg.focus();
  try {
    app = mount(ShortcutsDialog, { target, props: { open: true } });
    const dialog = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
    await expect.element(dialog).toBeVisible();
    // Clicking inside does not close; clicking Close does.
    await dialog.getByRole('heading', { name: 'Keyboard shortcuts' }).click();
    await expect.element(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await expect.element(dialog).not.toBeInTheDocument();
    await unmount(app);

    // Backdrop click closes.
    app = mount(ShortcutsDialog, { target, props: { open: true } });
    await expect.element(dialog).toBeVisible();
    (target.querySelector('dialog') as HTMLDialogElement).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await expect.element(dialog).not.toBeInTheDocument();
  } finally {
    svg.remove();
  }
});
