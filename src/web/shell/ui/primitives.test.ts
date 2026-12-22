import { createRawSnippet, mount, tick, unmount } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import CrossScopeNotice from './CrossScopeNotice.svelte';
import ErrorBoundary from './ErrorBoundary.svelte';
import MiddleTruncate from './MiddleTruncate.svelte';
import NoticeBanner from './NoticeBanner.svelte';
import OpenFileTabs from './OpenFileTabs.svelte';
import LineChanges from './LineChanges.svelte';
import { fileDrop } from './file-drop.js';
import '../../portal.css';

const target = document.createElement('div');
const apps: ReturnType<typeof mount>[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await unmount(app);
  target.remove();
});

it('folds long runs, keeps three lines of context and marks changed words in isolated replacements', async () => {
  document.body.append(target);
  const rows = Array.from({ length: 100 }, (_, index) => `Line ${index + 1} old value`);
  const before = rows.join('\r\n');
  rows[49] = 'Line 50 new value';
  apps.push(mount(LineChanges, { target, props: { before, after: rows.join('\n'), label: 'Edits' } }));
  expect([...target.querySelectorAll('[data-kind=same]')].map((row) => row.textContent?.trim()))
    .toEqual([...rows.slice(46, 49), ...rows.slice(50, 53)]);
  expect([...target.querySelectorAll('mark')].map((el) => el.textContent)).toEqual(['old', 'new']);
  const reveal = page.getByRole('button', { name: /unchanged lines/ });
  await reveal.first().click();
  await reveal.first().click();
  expect(target.textContent).toContain('Line 100 old value');
  expect(target.querySelectorAll('[data-kind=same]')).toHaveLength(99);
});

it('preserves punctuation, long words and separate replacement pairs without rendering markup', () => {
  const long = 'x'.repeat(600);
  apps.push(mount(LineChanges, { target, props: { label: 'Notes', before: `one old.\n${long}\n<two>`,
    after: `one new.\n${long}\n<other>` } }));
  expect([...target.querySelectorAll('mark')].map((el) => el.textContent)).toEqual(['old', 'new', 'two', 'other']);
  expect(target.textContent).toContain(long);
  expect(target.textContent).toContain('+ <other>');
  expect(target.querySelector('other')).toBeNull();
});

it('keeps the distinguishing leaf of a long path and exposes the full identifier', () => {
  const text = 'src/server/slices/runs/runtimes/github-managed/watch.ts';
  apps.push(mount(MiddleTruncate, { target, props: { text, maxChars: 24, mono: true } }));
  expect(target.textContent).toMatch(/^src.*….*watch\.ts$/);
  expect(target.querySelector('[data-full-text]')?.getAttribute('data-full-text')).toBe(text);
  apps.push(mount(MiddleTruncate, { target, props: { text: 'short' } }));
  expect(target.textContent).toMatch(/short$/);
});

it('keeps recovery and dismissal available beside error details', () => {
  const onAction = vi.fn(), onDismiss = vi.fn();
  apps.push(mount(NoticeBanner, { target, props: {
    variant: 'alert', title: 'Unavailable', message: 'Check access.', details: 'One repository',
    actionLabel: 'Retry', onAction, onDismiss,
  } }));
  target.querySelector('summary')!.click();
  expect(target.querySelector('details')!.open).toBe(true);
  expect(target.querySelector('[role=alert]')?.textContent).toContain('Check access.');
  for (const button of target.querySelectorAll('button')) button.click();
  expect(onAction).toHaveBeenCalledOnce();
  expect(onDismiss).toHaveBeenCalledOnce();
  apps.push(mount(NoticeBanner, { target, props: { variant: 'status', message: 'Refreshing' } }));
  expect(target.querySelector('[role=status]')?.textContent).toContain('Refreshing');
});

it('offers to widen scope for real attention only and reserves amber for decisions', () => {
  document.body.append(target);
  const onShowAll = vi.fn();
  for (const count of [0, 1, 2]) {
    apps.push(mount(CrossScopeNotice, { target, props: { count, hasDecision: count === 1, onShowAll } }));
  }
  const notices = target.querySelectorAll('.notice');
  expect(notices).toHaveLength(2);
  expect(getComputedStyle(notices[0]!).backgroundColor).toBe('rgb(255, 240, 215)');
  expect(getComputedStyle(notices[1]!).backgroundColor).not.toBe('rgb(255, 240, 215)');
  target.querySelector('button')!.click();
  expect(onShowAll).toHaveBeenCalledOnce();
});

it('discloses the available run links without widening scope or claiming a complete list', async () => {
  document.body.append(target);
  const onShowAll = vi.fn();
  apps.push(mount(CrossScopeNotice, { target, props: {
    count: 2, hasDecision: true, onShowAll, items: [{
      runId: 'waiting', repoId: 'other', repoName: 'contoso/shop', workItemKey: '7', title: 'Update returns',
      state: 'awaiting_approval', decisionLabel: 'Plan approval', since: '2026-12-01', href: '/runs/waiting#pending-plan',
    }],
  } }));
  const peek = page.getByRole('button', { name: 'Elsewhere', exact: true });
  await expect.element(peek).toHaveAttribute('aria-expanded', 'false');
  const link = page.getByRole('link', { name: /contoso\/shop.*#7.*Update returns.*Plan approval/ });
  await expect.element(link).not.toBeInTheDocument();
  (peek.element() as HTMLButtonElement).focus();
  await userEvent.keyboard('{Enter}{Tab}');
  await expect.element(link).toHaveFocus();
  await expect.element(link).toHaveAttribute('href', '/runs/waiting#pending-plan');
  await expect.element(page.getByText('Showing 1 of 2 runs.')).toBeVisible();
  await peek.click();
  await expect.element(link).not.toBeInTheDocument();
  expect(onShowAll).not.toHaveBeenCalled();
  await page.getByRole('button', { name: 'Show all repositories' }).click();
  expect(onShowAll).toHaveBeenCalledOnce();
});

it('distinguishes a stale Elsewhere count from an incomplete set of available actions', async () => {
  document.body.append(target);
  const onShowAll = vi.fn();
  apps.push(mount(CrossScopeNotice, { target, props: { count: 2, hasDecision: false, more: true, stale: true, onShowAll } }));
  expect(target.textContent).toMatch(/2 more runs need you.*could not be refreshed/);
  expect(target.querySelector('a')).toBeNull();
  apps.push(mount(CrossScopeNotice, { target, props: {
    count: 1, hasDecision: false, incomplete: true, onShowAll, items: [{
      runId: 'action', repoId: 'other', repoName: 'team/app', workItemKey: '8', title: 'Repair build',
      state: 'needs_attention', decisionLabel: null, href: '/runs/action',
    }],
  } }));
  await page.getByRole('button', { name: 'Elsewhere' }).click();
  await expect.element(page.getByText('Some runs may be missing.')).toBeVisible();
  await expect.element(page.getByRole('link', { name: /Repair build.*Action needed/ })).toHaveAttribute('href', '/runs/action');
  expect(onShowAll).not.toHaveBeenCalled();
});

it('keeps a dirty file distinguishable without backgrounds in forced colors', async () => {
  const previous = matchMedia('(forced-colors: active)').matches;
  document.body.append(target);
  apps.push(mount(OpenFileTabs, { target, props: {
    files: [{ id: 'a', path: 'draft', label: 'draft', dirty: true }],
    selected: 'a', onSelect: vi.fn(), onClose: vi.fn(),
  } }));
  try {
    await cdp().send('Emulation.setEmulatedMedia', { features: [{ name: 'forced-colors', value: 'active' }] });
    const tab = target.querySelector('[role=tab]')!;
    expect(getComputedStyle(tab, '::before').borderStyle).toBe('solid');
    const tabs = target.querySelector('[role=tablist]')!;
    const height = tab.clientHeight;
    tabs.setAttribute('aria-orientation', 'vertical');
    expect(getComputedStyle(tab).borderInlineStartStyle).toBe('solid');
    expect(tab.clientHeight).toBeGreaterThanOrEqual(height);
    tab.setAttribute('aria-disabled', 'true');
    expect(getComputedStyle(tab).textDecorationStyle).toBe('dashed');
  } finally {
    await cdp().send('Emulation.setEmulatedMedia', { features: [{ name: 'forced-colors', value: previous ? 'active' : 'none' }] });
  }
});

it('keeps overflowing file tabs scrollable and closes the selected tab without losing its neighbors', async () => {
  document.body.append(target);
  const host = document.createElement('div');
  host.style.width = '380px';
  target.append(host);
  const onClose = vi.fn();
  const files = Array.from({ length: 6 }, (_, i) => ({
    id: String(i), label: `custom-agent-${i}.agent.md`, path: `agents/custom-agent-${i}.agent.md`, dirty: i === 4,
  }));
  apps.push(mount(OpenFileTabs, { target: host, props: { files, selected: '4', onSelect: vi.fn(), onClose } }));
  const tabs = host.querySelectorAll<HTMLButtonElement>('[role=tab]');
  const strip = host.querySelector('[role=tablist]')!.parentElement!;
  await vi.waitFor(() => expect(strip.scrollLeft).toBeGreaterThan(0));
  const original = strip.scrollLeft;
  host.querySelector<HTMLButtonElement>('[aria-label="Scroll files left"]')!.click();
  expect(strip.scrollLeft).toBeLessThan(original);
  host.querySelector<HTMLButtonElement>('[aria-label="Scroll files right"]')!.click();
  expect(strip.scrollLeft).toBeGreaterThan(0);
  tabs[4]!.focus();
  tabs[4]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
  expect(onClose).toHaveBeenCalledWith(['0', '1', '2', '3', '5'], '5');
  tabs[0]!.dispatchEvent(new MouseEvent('auxclick', { button: 2 }));
  expect(onClose).toHaveBeenCalledOnce();
  tabs[0]!.dispatchEvent(new MouseEvent('auxclick', { button: 1 }));
  expect(onClose).toHaveBeenLastCalledWith(['1', '2', '3', '4', '5'], '4');
});

it('reserves drops for one supported file, without stealing text or leaving a stale drag highlight', () => {
  const host = document.createElement('div');
  const child = host.appendChild(document.createElement('input'));
  const onFile = vi.fn(), onReject = vi.fn();
  const options = { extension: '.json', onFile, onReject };
  const detach = fileDrop({ ...options, disabled: false })(host);
  const dataTransfer = new DataTransfer();
  dataTransfer.setData('text/plain', 'configuration');
  const send = (type: string, relatedTarget?: Node) =>
    host.dispatchEvent(new DragEvent(type, { dataTransfer, relatedTarget: relatedTarget ?? null, cancelable: true }));
  expect(send('dragover')).toBe(true);
  expect(send('drop')).toBe(true);
  dataTransfer.items.add(new File(['{}'], 'server.JSON'));
  expect(send('dragover')).toBe(false);
  send('dragleave', child);
  expect(host.hasAttribute('data-file-over')).toBe(true);
  send('dragleave', document.body);
  expect(host.hasAttribute('data-file-over')).toBe(false);
  dataTransfer.items.add(new File(['{}'], 'more.json'));
  send('drop');
  expect(onReject).toHaveBeenCalledWith('Drop one .json file.');
  detach?.();
  const release = fileDrop({ ...options, disabled: true })(host);
  dataTransfer.items.remove(2);
  expect(send('dragover')).toBe(false);
  expect(send('drop')).toBe(false);
  expect(host.hasAttribute('data-file-over')).toBe(false);
  expect(onFile).not.toHaveBeenCalled();
  release?.();
});

it('isolates a broken renderer and retries it without displaying exception details', async () => {
  let fail = true;
  const children = createRawSnippet(() => ({
    render() {
      if (fail) throw new Error('private detail');
      return '<span>Recovered</span>';
    },
  }));
  apps.push(mount(ErrorBoundary, { target, props: { children } }));
  await tick();
  expect(target.textContent).not.toContain('private detail');
  expect(target.querySelector('button')?.textContent).toBe('Reload view');
  fail = false;
  target.querySelector('button')!.click();
  await tick();
  expect(target.textContent).toContain('Recovered');
});
