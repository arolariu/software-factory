import { mount, tick, unmount } from 'svelte';
import { fromStore, writable } from 'svelte/store';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { Command } from '../routing/commands.js';
import CommandPalette from './CommandPalette.svelte';
import '../../portal.css';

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

const commands: Command[] = [
  { id: 'page:overview', group: 'Pages', label: 'Overview', detail: null, keywords: '', action: { kind: 'navigate', href: '/overview' } },
  { id: 'page:insights', group: 'Pages', label: 'Insights', detail: null, keywords: 'statistics', action: { kind: 'navigate', href: '/statistics' } },
  { id: 'scope:all', group: 'Repositories', label: 'All repositories', detail: 'Current', keywords: '', action: { kind: 'scope', repoId: null } },
  { id: 'connect', group: 'Actions', label: 'Connect a repository', detail: null, keywords: '', action: { kind: 'navigate', href: '/settings' } },
];

function show(open = true, choices = () => commands) {
  const onRun = vi.fn();
  app = mount(CommandPalette, { target, props: { open, get commands() { return choices(); }, onRun } });
  return onRun;
}

it('focuses the input, lists groups, filters with status announcement, and tracks aria-activedescendant', async () => {
  show(true);
  const input = page.getByRole('combobox', { name: 'Go to a page or repository' });
  await expect.element(input).toHaveFocus();
  await expect.element(page.getByRole('group', { name: 'Pages' })).toBeVisible();
  await expect.element(page.getByRole('group', { name: 'Repositories' })).toBeVisible();
  await expect.element(page.getByRole('group', { name: 'Actions' })).toBeVisible();
  await expect.element(page.getByRole('status')).toHaveTextContent('4 results');
  const firstId = input.element().getAttribute('aria-activedescendant');
  expect(firstId).toBeTruthy();
  expect(document.getElementById(firstId!)?.textContent).toContain('Overview');
  expect(document.getElementById(firstId!)?.getAttribute('aria-selected')).toBe('true');

  await userEvent.type(input, 'ins');
  await expect.element(page.getByRole('status')).toHaveTextContent('1 result');
  const filteredId = input.element().getAttribute('aria-activedescendant');
  expect(document.getElementById(filteredId!)?.textContent).toContain('Insights');

  await userEvent.clear(input);
  await userEvent.type(input, 'zzz');
  await expect.element(page.getByRole('status')).toHaveTextContent('No results');
  expect(input.element().getAttribute('aria-activedescendant')).toBeNull();
});

it('runs the second command with ArrowDown and Enter, and runs on click', async () => {
  const onRun = show(true);
  const input = page.getByRole('combobox', { name: 'Go to a page or repository' });
  await expect.element(input).toHaveFocus();
  await userEvent.keyboard('{ArrowDown}{Enter}');
  expect(onRun).toHaveBeenCalledExactlyOnceWith(commands[1]);
  await expect.element(page.getByRole('dialog', { name: 'Command palette' })).not.toBeInTheDocument();

  await unmount(app!);
  const onRun2 = show(true);
  await page.getByRole('option', { name: 'Connect a repository' }).click();
  expect(onRun2).toHaveBeenCalledExactlyOnceWith(commands[3]);
});

it('keeps the chosen ID through poll insertions', async () => {
  const runs = Array.from({ length: 40 }, (_, i): Command => ({
    id: `run:${i}`, group: 'Runs', label: `Run ${i}`, detail: null, keywords: '', action: { kind: 'navigate', href: `/runs/${i}` },
  }));
  const chosen = runs[1]!;
  const choices = fromStore(writable(runs.slice(0, 2)));
  const onRun = show(true, () => choices.current);
  const input = page.getByRole('combobox');
  await expect.element(input).toHaveFocus();
  await userEvent.keyboard('{ArrowDown}');
  choices.current = [...runs.slice(2), { ...chosen }, runs[0]!];
  await tick();

  const option = page.getByRole('option', { name: chosen.label, exact: true }).element();
  expect(input.element().getAttribute('aria-activedescendant')).toBe(option.id);
  expect(option.getAttribute('aria-selected')).toBe('true');
  expect(option.getBoundingClientRect().bottom).toBeLessThanOrEqual(page.getByRole('listbox').element().getBoundingClientRect().bottom + 1);
  for (const key of ['ArrowDown', 'Enter']) {
    input.element().dispatchEvent(new KeyboardEvent('keydown', { key, isComposing: true, bubbles: true }));
  }
  expect(onRun).not.toHaveBeenCalled();
  await userEvent.keyboard('{Enter}');
  expect(onRun).toHaveBeenCalledExactlyOnceWith(chosen);
});

it('requires a new choice when the active command disappears, even if it returns', async () => {
  const choices = fromStore(writable(commands));
  const onRun = show(true, () => choices.current);
  const input = page.getByRole('combobox');
  await expect.element(input).toHaveFocus();
  await userEvent.keyboard('{ArrowDown}');
  choices.current = commands.filter(({ id }) => id !== 'page:insights');
  await tick();
  expect(input.element().getAttribute('aria-activedescendant')).toBeNull();
  expect(target.querySelector('[aria-selected=true]')).toBeNull();
  await userEvent.keyboard('{Enter}');
  expect(onRun).not.toHaveBeenCalled();
  choices.current = commands;
  await tick();
  await userEvent.keyboard('{Enter}');
  expect(onRun).not.toHaveBeenCalled();

  await userEvent.keyboard('{ArrowUp}');
  await expect.element(page.getByRole('option', { name: 'Connect a repository' })).toHaveAttribute('aria-selected', 'true');
  await input.fill('repo');
  await userEvent.keyboard('{Enter}');
  expect(onRun).toHaveBeenCalledExactlyOnceWith(commands[2]);
});

it('keeps the input focus ring with no, one or many results', async () => {
  show();
  const input = page.getByRole('combobox');
  for (const [query, count] of [['zzz', 0], ['ins', 1], ['', 4]] as const) {
    await input.fill(query);
    await expect.element(input).toHaveFocus();
    expect(page.getByRole('option').elements()).toHaveLength(count);
    const style = getComputedStyle(input.element());
    expect(style.outlineStyle).toBe('solid');
    expect(style.outlineWidth).toBe('2px');
  }
});

it('keeps a keyboard selection visible when jumping to either end of a long list', async () => {
  const many = Array.from({ length: 40 }, (_, i) => ({ ...commands[0]!, label: `Page ${i}`, id: `page:${i}`, shortcut: 'G O' }));
  app = mount(CommandPalette, { target, props: { open: true, commands: many, onRun: vi.fn() } });
  await userEvent.keyboard('{End}');
  const list = target.querySelector('[role=listbox]')!;
  expect(list.querySelector('[aria-selected=true]')?.textContent).toContain('Page 39');
  expect(list.scrollTop).toBeGreaterThan(0);
  await userEvent.keyboard('{Home}');
  expect(list.querySelector('[aria-selected=true] kbd')?.textContent).toBe('G O');
  expect(list.querySelector('[aria-selected=true]')!.getBoundingClientRect().top).toBeGreaterThan(list.getBoundingClientRect().top - 1);
});

it('closes on Escape and restores focus', async () => {
  const trigger = document.createElement('button');
  trigger.textContent = 'Trigger';
  document.body.append(trigger);
  trigger.focus();
  try {
    show(true);
    await expect.element(page.getByRole('dialog', { name: 'Command palette' })).toBeVisible();
    await userEvent.keyboard('{Escape}');
    await expect.element(page.getByRole('dialog', { name: 'Command palette' })).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);
  } finally {
    trigger.remove();
  }
});

it('stays closed when open is false, wraps with ArrowUp, ignores arrows on empty results, and closes on backdrop click', async () => {
  show(false);
  await tick();
  expect((target.querySelector('dialog') as HTMLDialogElement).open).toBe(false);
  await unmount(app!);

  const onRun = show(true);
  const input = page.getByRole('combobox', { name: 'Go to a page or repository' });
  await expect.element(input).toHaveFocus();
  await userEvent.keyboard('{ArrowUp}{Enter}');
  expect(onRun).toHaveBeenCalledExactlyOnceWith(commands[3]);
  await unmount(app!);

  // Empty search results ignore ArrowDown, ArrowUp, and Enter; backdrop click closes with non-HTMLElement previousFocus.
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('tabindex', '0');
  document.body.append(svg);
  svg.focus();
  try {
    const onRun2 = show(true);
    const input2 = page.getByRole('combobox', { name: 'Go to a page or repository' });
    await expect.element(input2).toHaveFocus();
    await userEvent.type(input2, 'zzz');
    await expect.element(page.getByRole('status')).toHaveTextContent('No results');
    await userEvent.keyboard('{ArrowDown}{ArrowUp}{Enter}');
    expect(onRun2).not.toHaveBeenCalled();

    const dialog = target.querySelector('dialog') as HTMLDialogElement;
    dialog.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await expect.element(page.getByRole('dialog', { name: 'Command palette' })).not.toBeInTheDocument();
  } finally {
    svg.remove();
  }
});
