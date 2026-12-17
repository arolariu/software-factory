import { createRawSnippet, mount, tick, unmount } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import CrossScopeNotice from './CrossScopeNotice.svelte';
import ErrorBoundary from './ErrorBoundary.svelte';
import MiddleTruncate from './MiddleTruncate.svelte';
import NoticeBanner from './NoticeBanner.svelte';
import '../../portal.css';

const target = document.createElement('div');
const apps: ReturnType<typeof mount>[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await unmount(app);
  target.remove();
});

it('keeps the distinguishing leaf of a long path and exposes the full identifier', () => {
  const text = 'src/server/slices/runs/runtimes/byoc/watch.ts';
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
