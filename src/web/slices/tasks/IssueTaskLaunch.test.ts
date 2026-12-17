import { mount, tick, unmount } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import type { IssueDetailDto } from '../../../shared/slices/issues/schemas.js';
import IssueTaskLaunch, { type StartAttempt } from './IssueTaskLaunch.svelte';

let target: HTMLDivElement;
let app: ReturnType<typeof mount> | undefined;

const baseIssue: IssueDetailDto['issue'] = {
  key: '42',
  title: 'Fix retry',
  state: 'open',
  url: 'https://github.com/octo/repo/issues/42',
  author: { id: 'ada', displayName: 'Ada' },
  assignees: [],
  createdAt: '2026-11-28T00:00:00.000Z',
  revision: null,
  taskId: null,
  run: null,
  linkedPr: null,
  launch: { available: true },
};

beforeEach(() => {
  target = document.createElement('div');
  document.body.append(target);
});

afterEach(async () => {
  if (app) await unmount(app);
  app = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  target.remove();
});

it('shows reopen guidance when a pre-linked task reaches a terminal state', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/tasks/t-done') return Response.json({ task: { taskId: 't-done', state: 'completed' }, sessionUrl: 'https://github.com/copilot/s1' });
    return new Response(null, { status: 404 });
  }));
  app = mount(IssueTaskLaunch, {
    target,
    props: {
      issue: { ...baseIssue, taskId: 't-done' },
      connectionId: 'c1',
      attempts: new SvelteMap<string, StartAttempt>(),
      lifetime: new AbortController().signal,
      onAccessLost: () => false,
    },
  });
  await expect.element(page.getByText('Task completed')).toBeVisible();
  await expect.element(page.getByText('Reopen the issue to check new launch options.')).toBeVisible();
});

it('polls a running task every 3s, rejects mismatched taskId, and ignores late responses after unmount', async () => {
  vi.useFakeTimers();
  let calls = 0;
  const late = Promise.withResolvers<Response>();
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    if (url !== '/api/tasks/t-1') return Promise.resolve(new Response(null, { status: 404 }));
    calls += 1;
    if (calls === 1) return Promise.resolve(Response.json({ task: { taskId: 't-1', state: 'running' } }));
    if (calls === 2) return Promise.resolve(Response.json({ task: { taskId: 't-other', state: 'running' } }));
    return late.promise;
  }));
  const attempts = new SvelteMap<string, StartAttempt>([
    ['c1/42', { input: { workItemKey: '42', copilotAccountId: 'acct1', startRequestId: 'r1' }, state: 'queued', taskId: 't-1' }],
  ]);
  app = mount(IssueTaskLaunch, {
    target,
    props: {
      issue: baseIssue,
      connectionId: 'c1',
      attempts,
      lifetime: new AbortController().signal,
      onAccessLost: () => false,
    },
  });
  await vi.waitFor(() => expect(target.textContent).toContain('Task running'));
  expect(attempts.get('c1/42')?.taskState).toBe('running');

  await vi.advanceTimersByTimeAsync(3_000);
  await vi.waitFor(() => expect(target.textContent).toContain('Task status could not be refreshed.'));

  await vi.advanceTimersByTimeAsync(3_000);
  expect(calls).toBe(3);
  await unmount(app);
  app = undefined;
  late.resolve(Response.json({ task: { taskId: 't-1', state: 'completed' } }));
  await late.promise;
  await tick();
  expect(attempts.get('c1/42')?.taskState).toBe('running');
});

it('handles superseded or access-lost start failures without overwriting attempts', async () => {
  const attempts = new SvelteMap<string, StartAttempt>();
  const csrfDeferred = Promise.withResolvers<Response>();
  const postDeferred = Promise.withResolvers<Response>();
  const onAccessLost = vi.fn(() => true);
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    if (url === '/api/connections/c1/task-options') return Promise.resolve(Response.json({ launch: { available: true }, copilotAccountId: 'acct1', modelPicker: false }));
    if (url === '/api/auth/csrf') return csrfDeferred.promise;
    if (url === '/api/connections/c1/tasks' && init?.method === 'POST') return postDeferred.promise;
    return Promise.resolve(new Response(null, { status: 404 }));
  }));
  app = mount(IssueTaskLaunch, {
    target,
    props: {
      issue: baseIssue,
      connectionId: 'c1',
      attempts,
      lifetime: new AbortController().signal,
      onAccessLost,
    },
  });
  await page.getByRole('button', { name: 'Start task' }).click();
  // Overwrite attempts before panel aborts on unmount, covering panel.signal.aborted with non-matching pending.
  attempts.delete('c1/42');
  await unmount(app);
  app = undefined;
  csrfDeferred.resolve(Response.json({ csrfToken: 'tok' }));
  await csrfDeferred.promise;
  await tick();
  expect(attempts.has('c1/42')).toBe(false);

  // Now test POST failure where onAccessLost returns true.
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections/c1/task-options') return Response.json({ launch: { available: true }, copilotAccountId: 'acct1', modelPicker: false });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/connections/c1/tasks' && init?.method === 'POST') return Response.json({ code: 'AUTH_REQUIRED' }, { status: 401 });
    return new Response(null, { status: 404 });
  }));
  app = mount(IssueTaskLaunch, {
    target,
    props: {
      issue: baseIssue,
      connectionId: 'c1',
      attempts,
      lifetime: new AbortController().signal,
      onAccessLost,
    },
  });
  await page.getByRole('button', { name: 'Start task' }).click();
  await vi.waitFor(() => expect(onAccessLost).toHaveBeenCalled());
  expect(attempts.get('c1/42')?.state).toBe('starting');
});
