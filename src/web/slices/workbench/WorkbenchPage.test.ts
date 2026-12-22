import { mount, tick, unmount } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type {
  BrowserIngestRecord,
  TelemetryConfigResponse,
} from '../../../shared/core/telemetry-schemas.js';
import { shellContext } from '../../shell/context.js';
import { createNavigation, type Navigation } from '../../shell/routing/navigation.test-helper.js';
import { routeOf } from '../../shell/routing/routes.js';
import { readWorkbench } from './api.js';
import {
  getBrowserTelemetry,
  initBrowserTelemetry,
  type BrowserTelemetryHandle,
} from '../../shell/telemetry/bootstrap/bootstrap.js';
import Workbench from './WorkbenchPage.svelte';
import '../../portal.css';

let target: HTMLDivElement;
let app: ReturnType<typeof mount> | undefined;
let originalUrl: string;
let navigation: Navigation | undefined;
const props = {
  read: readWorkbench,
  get connectionId() { return routeOf(navigation?.url ?? new URL(location.href)).connectionId; },
  get kind() { return routeOf(navigation?.url ?? new URL(location.href)).view ?? 'issues'; },
};
const defaultViewport = { width: window.innerWidth, height: window.innerHeight };
const builtAt = '2026-11-26T22:00:00.000Z';

beforeEach(() => {
  originalUrl = location.href;
  target = document.createElement('div');
  document.body.append(target);
});

afterEach(async () => {
  navigation?.dispose();
  navigation = undefined;
  if (app) await unmount(app);
  app = undefined;
  const stray = getBrowserTelemetry();
  if (stray) await stray.shutdown();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  history.replaceState(null, '', originalUrl);
  target.remove();
  if (window.innerWidth !== defaultViewport.width || window.innerHeight !== defaultViewport.height) {
    await page.viewport(defaultViewport.width, defaultViewport.height);
  }
});

const repo = { id: 'r.1', repoId: 'factory', generation: 1, name: 'Factory', provider: 'github', state: 'connected', access: 'checked' };
const issue = {
  key: '42', title: 'Document startup', url: 'https://github.com/org/repo/issues/42', state: 'open', author: { displayName: 'Issue author' },
  createdAt: builtAt, assignees: [], launch: { available: false, reasonCode: 'CAPABILITY_UNAVAILABLE' },
};
const pull = { key: '8', title: 'Improve startup', url: 'https://github.com/org/repo/pull/8', state: 'active', sourceBranch: 'change', targetBranch: 'main', draft: true, origin: 'mine' };
const snapshot = (items: object[], nextCursor: string | null = null) => ({ items, fetchedAt: builtAt, freshness: 'current', nextCursor });
type Reply = Response | Promise<Response>;
const runsUnavailable = () => Response.json({ code: 'CAPABILITY_UNAVAILABLE' }, { status: 409 });

function browse(path: string, handler: (url: string, init?: RequestInit) => Reply, runs: (url: string) => Reply = runsUnavailable) {
  const previous = location.href;
  history.replaceState(null, '', path);
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) =>
    /^\/api\/connections\/[^/]+\/runs\?/.test(url) ? runs(url) : handler(url, init)));
  const controller = navigation = createNavigation();
  try { app = mount(Workbench, { target, props, context: shellContext({ navigate: controller.go, get url() { return controller.url; } }) }); }
  finally { history.replaceState(null, '', previous); }
}

async function press(label: string) {
  await vi.waitFor(() => {
    const button = [...target.querySelectorAll('button')].find((entry) => entry.textContent?.trim() === label);
    expect(button?.disabled).toBe(false);
    button?.click();
  });
}

it('lists open issues by default and keeps inline evidence inert', async () => {
  browse('/', (path) => {
    if (path === '/api/connections') return Response.json({ items: [repo] });
    if (path === '/api/connections/r.1/issues?state=open') return Response.json(snapshot([issue], 'next'));
    if (path === '/api/connections/r.1/issues?state=open&cursor=next') return Response.json(snapshot([{ ...issue, key: '43', title: 'More evidence' }]));
    if (path === '/api/connections/r.1/issues/42') return Response.json({
      description: { format: 'markdown', content: '**Instructions**' },
      comments: { items: [{ id: 'one', body: { format: 'html', content: '<p>Provider comment</p><img alt="decorative">' } }], nextCursor: 'comments' },
    });
    if (path === '/api/connections/r.1/issues/42?commentCursor=comments') return Response.json({
      comments: { items: [{ id: 'two', body: { format: 'text', content: 'Second page' } }], nextCursor: null },
    });
    return new Response(null, { status: 404 });
  });
  await press('Document startup');
  await vi.waitFor(() => expect(target.querySelector('.evidence .description strong')?.textContent).toBe('Instructions'));
  expect(target.textContent).toContain('Provider comment');
  expect(target.textContent).toContain('Issue author');
  expect(target.textContent).toContain('Unassigned');
  expect(target.querySelector('img')).toBeNull();
  await press('Load more comments');
  await vi.waitFor(() => expect(target.textContent).toContain('Second page'));
  expect(target.textContent).toContain('Provider comment');
  expect(target.querySelector('a[href="/connections/r.1/pull-requests?state=active"]')).not.toBeNull();
  await press('Document startup');
  expect(target.textContent).not.toContain('Instructions');
  await press('Load more');
  await vi.waitFor(() => expect(target.textContent).toContain('More evidence'));
});

it('keeps issue rows compact and wraps a long title without sideways scroll', async () => {
  await page.viewport(1080, 720);
  browse('/', (url) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (url.endsWith('?state=open')) return Response.json(snapshot([
      issue, { ...issue, key: '43', title: 'Rename the import pipeline stages '.repeat(6) },
    ]));
    return new Response(null, { status: 404 });
  });
  await vi.waitFor(() => expect(target.querySelectorAll('.records > li')).toHaveLength(2));
  const rows = [...target.querySelectorAll('.records > li')];
  expect(rows[0]?.getBoundingClientRect().height).toBeLessThanOrEqual(36); // rows of about 32px
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(1080);
  await page.viewport(390, 720);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
});

it('sets each metadata term apart from its value, as a column head, once the heads hide', async () => {
  await page.viewport(900, 720);
  browse('/', (url) => url === '/api/connections' ? Response.json({ items: [repo] }) : Response.json(snapshot([issue])));
  await vi.waitFor(() => expect(target.querySelector('.metadata-term')).not.toBeNull());
  const weight = (selector: string) => getComputedStyle(target.querySelector(selector)!).fontWeight;
  expect(getComputedStyle(target.querySelector('.register-head')!).display).toBe('none');
  expect(weight('.metadata-term')).toBe(weight('.register-head'));
  expect(weight('.meta')).not.toBe(weight('.metadata-term'));
  const facts = [...target.querySelectorAll('.row .meta')].map((meta) => meta.textContent);
  expect([facts[0], facts[2]]).toEqual(['Author: Issue author', 'Assigned to: Unassigned']);
  expect(facts[1]).toMatch(/^Opened: \S/);
});

it('says how long ago the list synced and each issue opened, with the exact UTC time in the title', async () => {
  vi.setSystemTime(Date.parse(builtAt) + 72 * 60_000);
  browse('/', (url) => url === '/api/connections' ? Response.json({ items: [repo] }) : Response.json(snapshot([issue])));
  await vi.waitFor(() => expect(target.querySelector('.freshness')?.textContent).toBe('Last synced: 1 h 12 m ago'));
  expect([...target.querySelectorAll('.freshness time, .row time')].map((time) => [time.textContent, time.getAttribute('title')]))
    .toEqual([['1 h 12 m ago', '2026-11-26 22:00:00 UTC'], ['1 h 12 m ago', '2026-11-26 22:00:00 UTC']]);
});

const launchOptions = { launch: { available: true }, copilotAccountId: 'approved-account' };
const issueDetail = (available: boolean) => ({
  issue: { ...issue, taskId: null, launch: available ? { available: true } : { available: false, reasonCode: 'CAPABILITY_UNAVAILABLE' } },
  description: { format: 'text', content: 'Startup instructions.' }, comments: { items: [], nextCursor: null },
});

it.each(['low', ''] as const)('loads the model catalog on demand and preserves the selected reasoning (%s)', async (reasoning) => {
  const starts = vi.fn((_options: RequestInit) => Response.json({ taskId: 'task-43', state: 'queued' }, { status: 202 }));
  const catalog = vi.fn(() => Response.json({ ...launchOptions, modelPicker: true, models: {
    availability: { available: true }, items: [
      { id: 'm1', name: 'Model One', supportedEfforts: ['low', 'high'] },
      { id: 'm2', name: 'Model Two', supportedEfforts: [] },
    ],
  } }));
  browse('/', (url, init) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (url.endsWith('?state=open')) return Response.json(snapshot([issue]));
    if (url.endsWith('/issues/42')) return Response.json(issueDetail(true));
    if (url.endsWith('/task-options')) return Response.json({ ...launchOptions, modelPicker: true });
    if (url.endsWith('/task-options?includeModels=1')) return catalog();
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    if (url.endsWith('/tasks') && init) return starts(init);
    throw new Error('Unexpected request');
  });
  await press('Document startup');
  await expect.element(page.getByRole('button', { name: 'Start task', exact: true })).toBeEnabled();
  expect(catalog).not.toHaveBeenCalled();
  await press('Configure model');
  await page.getByLabelText('Model', { exact: true }).selectOptions('m1');
  await page.getByLabelText('Reasoning effort').selectOptions('high');
  await page.getByLabelText('Model', { exact: true }).selectOptions('m2');
  await expect.element(page.getByLabelText('Reasoning effort')).not.toBeInTheDocument();
  await page.getByLabelText('Model', { exact: true }).selectOptions('m1');
  await page.getByLabelText('Reasoning effort').selectOptions(reasoning);
  await press('Start with configuration');
  await vi.waitFor(() => expect(target.textContent).toContain('Task queued'));
  const submitted = JSON.parse(String(starts.mock.calls[0]?.[0].body));
  expect(submitted).toMatchObject({ workItemKey: '42', copilotAccountId: 'approved-account' });
  expect(submitted.overrides).toEqual({ model: 'm1', ...(reasoning && { reasoningEffort: reasoning }) });
  expect(catalog).toHaveBeenCalledTimes(1);
});

it('keeps the default start available when model acquisition fails or switches accounts', async () => {
  const catalog = vi.fn()
    .mockReturnValueOnce(new Response(null, { status: 502 }))
    .mockReturnValueOnce(Response.json({ ...launchOptions, copilotAccountId: 'other-account', models: { availability: { available: true }, items: [] } }))
    .mockReturnValueOnce(Response.json({ ...launchOptions, models: { availability: { available: false }, items: [] } }))
    .mockReturnValueOnce(Response.json({ ...launchOptions, models: { availability: { available: true }, items: [] } }));
  browse('/', (url) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (url.endsWith('?state=open')) return Response.json(snapshot([issue]));
    if (url.endsWith('/issues/42')) return Response.json(issueDetail(true));
    if (url.endsWith('/task-options')) return Response.json({ ...launchOptions, modelPicker: true });
    if (url.endsWith('/task-options?includeModels=1')) return catalog() as Response;
    throw new Error('Unexpected request');
  });
  await press('Document startup');
  for (const message of ['Could not load models', 'Models are unavailable', 'Models are unavailable', 'No models are approved']) {
    await press('Configure model');
    await vi.waitFor(() => expect(target.textContent).toContain(message));
    await expect.element(page.getByRole('button', { name: 'Start task', exact: true })).toBeEnabled();
    await press('Hide configuration');
  }
  await press('Configure model');
  expect(target.textContent).toContain('No models are approved');
  expect(catalog).toHaveBeenCalledTimes(4);
});

it.each([200, 502])('does not re-fetch pending models or restore closed issue state after response %i', async (status) => {
  const delayed = Promise.withResolvers<Response>();
  const parsed = Promise.withResolvers<void>();
  const result = Response.json({ ...launchOptions, models: { availability: { available: true }, items: [
    { id: 'm1', name: 'Late model', supportedEfforts: [] },
  ] } }, { status });
  const json = result.json.bind(result);
  vi.spyOn(result, 'json').mockImplementation(async () => { const body = await json(); parsed.resolve(); return body; });
  const catalog = vi.fn(() => delayed.promise);
  browse('/', (url) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (url.endsWith('?state=open')) return Response.json(snapshot([issue]));
    if (url.endsWith('/issues/42')) return Response.json(issueDetail(true));
    if (url.endsWith('/task-options')) return Response.json({ ...launchOptions, modelPicker: true });
    if (url.endsWith('/task-options?includeModels=1')) return catalog();
    throw new Error('Unexpected request');
  });
  await press('Document startup');
  await press('Configure model');
  await vi.waitFor(() => expect(catalog).toHaveBeenCalledOnce());
  await press('Hide configuration');
  await press('Configure model');
  expect(catalog).toHaveBeenCalledOnce();
  await press('Document startup');
  delayed.resolve(result);
  await parsed.promise;
  await tick();
  expect(target.textContent).not.toContain('Late model');
  expect(target.textContent).not.toContain('Start with configuration');
});

it.each(['eligibility', 'model catalog'] as const)('clears task controls and repository evidence if %s loses access', async (phase) => {
  browse('/', (url) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (url.endsWith('?state=open')) return Response.json(snapshot([issue]));
    if (url.endsWith('/issues/42')) return Response.json(issueDetail(true));
    if (url.endsWith('/task-options')) return phase === 'eligibility'
      ? Response.json({ code: 'ACCESS_DENIED' }, { status: 403 }) : Response.json({ ...launchOptions, modelPicker: true });
    if (url.endsWith('/task-options?includeModels=1')) return Response.json({ code: 'ACCESS_DENIED' }, { status: 403 });
    throw new Error('Unexpected request');
  });
  await press('Document startup');
  if (phase === 'model catalog') await press('Configure model');
  await vi.waitFor(() => expect(target.textContent).toContain('Repository access was denied'));
  expect(target.textContent).not.toContain('Document startup');
  expect(target.textContent).not.toContain('Start task');
});

it('retries an uncertain start with the same request ID and retains the queued receipt when reopening the issue', async () => {
  const first = Promise.withResolvers<Response>();
  const starts: RequestInit[] = [];
  let state = 'queued';
  browse('/', (url, init) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (url.endsWith('?state=open')) return Response.json(snapshot([issue]));
    if (url.endsWith('/issues/42')) return Response.json(issueDetail(true));
    if (url.endsWith('/task-options')) return Response.json(launchOptions);
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    if (url === '/api/tasks/task-42') return Response.json({ task: { taskId: 'task-42', state } });
    if (url.endsWith('/tasks') && init?.method === 'POST') {
      starts.push(init);
      return starts.length === 1 ? first.promise : Response.json({ taskId: 'task-42', state: 'queued' }, { status: 202 });
    }
    return new Response(null, { status: 404 });
  });
  await press('Document startup');
  await vi.waitFor(() => {
    const start = target.querySelector<HTMLButtonElement>('.task-launch button');
    expect(start?.textContent?.trim()).toBe('Start task');
    start?.click();
    start?.click();
  });
  await vi.waitFor(() => expect(starts).toHaveLength(1));
  await expect.element(page.getByRole('button', { name: 'Starting task...' })).toBeDisabled();
  first.resolve(Response.json({ code: 'PROVIDER_ERROR', detail: 'private' }, { status: 502 }));
  await press('Retry start');
  await vi.waitFor(() => expect(target.textContent).toContain('Task queued'));
  expect(starts).toHaveLength(2);
  expect(starts[0]?.body).toBe(starts[1]?.body);
  expect(JSON.parse(String(starts[0]?.body))).toEqual({
    startRequestId: expect.any(String), copilotAccountId: 'approved-account', workItemKey: '42',
  });
  expect(starts[0]?.headers).toMatchObject({ 'X-CSRF-Token': 'token' });
  expect(target.textContent).not.toContain('private');
  state = 'needs_recovery';
  await press('Document startup');
  await press('Document startup');
  await vi.waitFor(() => expect(target.textContent).toContain('Task needs recovery'));
  expect([...target.querySelectorAll('button')].map((e) => e.textContent?.trim())).not.toContain('Start task');
});

it('does not request launch options for a disabled issue and does not submit after closing a panel during CSRF', async () => {
  const token = Promise.withResolvers<Response>();
  const readCsrf = vi.fn(() => token.promise);
  const request = vi.fn();
  let mayLaunch = false;
  const options = vi.fn(() => Response.json(launchOptions));
  browse('/', (url) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (url.endsWith('?state=open')) return Response.json(snapshot([issue]));
    if (url.endsWith('/issues/42')) return Response.json(issueDetail(mayLaunch));
    if (url.endsWith('/task-options')) return options();
    if (url === '/api/auth/csrf') return readCsrf();
    request();
    return new Response(null, { status: 404 });
  });
  await press('Document startup');
  await vi.waitFor(() => expect(target.textContent).toContain('Task launch is unavailable'));
  expect(options).not.toHaveBeenCalled();
  await press('Document startup');
  mayLaunch = true;
  await press('Document startup');
  await press('Start task');
  await vi.waitFor(() => expect(readCsrf).toHaveBeenCalledTimes(1));
  await press('Document startup');
  token.resolve(Response.json({ csrfToken: 'token' }));
  await tick();
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(request).not.toHaveBeenCalled();
  expect(target.textContent).not.toContain('Task queued');
});

it('shows terminal task receipts and permits a fresh start only after reloading eligibility', async () => {
  const requests: string[] = [];
  browse('/', (url, init) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (url.endsWith('?state=open')) return Response.json(snapshot([issue]));
    if (url.endsWith('/issues/42')) return Response.json(issueDetail(true));
    if (url.endsWith('/task-options')) return Response.json(launchOptions);
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    if (url === '/api/tasks/prior') return Response.json({ task: { taskId: 'prior', state: 'failed' } });
    if (url.endsWith('/tasks') && init?.method === 'POST') {
      requests.push((JSON.parse(String(init.body)) as { startRequestId: string }).startRequestId);
      return Response.json({ taskId: 'prior', state: 'queued' }, { status: 202 });
    }
    return new Response(null, { status: 404 });
  });
  await press('Document startup');
  await press('Start task');
  await vi.waitFor(() => expect(target.textContent).toContain('Task failed'));
  await press('Refresh launch options');
  await press('Start task');
  await vi.waitFor(() => expect(new Set(requests).size).toBe(2));
});

it.each(['running', 'reauthorize', 'not-found'] as const)('shows existing task state %s without offering another start', async (scenario) => {
  const taskReads = vi.fn();
  browse('/', (url) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (url.endsWith('?state=open')) return Response.json(snapshot([issue]));
    if (url.endsWith('/issues/42')) {
      const current = issueDetail(false);
      return Response.json({ ...current, issue: { ...current.issue, taskId: 'existing' } });
    }
    if (url === '/api/tasks/existing') {
      taskReads();
      if (scenario === 'not-found') return Response.json({ code: 'NOT_FOUND' }, { status: 404 });
      if (scenario === 'reauthorize') return Response.json({ code: 'ACCESS_DENIED' }, { status: 403 });
      return Response.json({ task: { taskId: 'existing', state: 'running' }, sessionUrl: 'https://github.com/copilot/tasks/session' });
    }
    return new Response(null, { status: 404 });
  });
  await press('Document startup');
  await vi.waitFor(() => {
    const text = scenario === 'running' ? 'Task running' : scenario === 'reauthorize'
      ? 'Repository access was denied' : 'Task status could not be refreshed';
    expect(target.textContent).toContain(text);
  });
  expect(taskReads).toHaveBeenCalledOnce();
  expect(target.textContent).not.toContain('Start task');
  if (scenario === 'running') {
    await expect.element(page.getByRole('link', { name: 'View Copilot session' })).toHaveAttribute('href', 'https://github.com/copilot/tasks/session');
  }
});

it('treats a malformed receipt as uncertain and disables retry when the server reports an active task', async () => {
  const starts = vi.fn()
    .mockReturnValueOnce(Response.json({ taskId: 'not/a/task', state: 'queued' }, { status: 202 }))
    .mockReturnValueOnce(Response.json({ code: 'TASK_ALREADY_ACTIVE' }, { status: 409 }));
  browse('/', (url) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (url.endsWith('?state=open')) return Response.json(snapshot([issue]));
    if (url.endsWith('/issues/42')) return Response.json(issueDetail(true));
    if (url.endsWith('/task-options')) return Response.json(launchOptions);
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    return starts() as Response;
  });
  await press('Document startup');
  await press('Start task');
  await press('Retry start');
  await vi.waitFor(() => expect(target.textContent).toContain('A task is already active'));
  expect(target.textContent).not.toContain('Task queued');
  expect(target.textContent).not.toContain('Retry start');
});

it('keeps task options distinct from issue eligibility and does not show controls when Copilot has no selected account', async () => {
  let version = 0;
  browse('/', (url) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (url.endsWith('?state=open')) return Response.json(snapshot([issue]));
    if (url.endsWith('/issues/42')) {
      const data = issueDetail(true);
      return Response.json({ ...data, issue: { ...data.issue, taskId: version === 4 ? 'existing-task' : null } });
    }
    if (url.endsWith('/task-options')) {
      if (version === 0) return new Response(null, { status: 502 });
      if (version === 1) return Response.json({ ...launchOptions, copilotAccountId: null });
      if (version === 2) return Response.json({ ...launchOptions, copilotAccountId: 'not/an/account' });
      return Response.json({ ...launchOptions, launch: { available: false } });
    }
    throw new Error('Unexpected start call');
  });
  await press('Document startup');
  await vi.waitFor(() => expect(target.textContent).toContain('Could not check task eligibility'));
  for (const [next, note] of [
    [1, 'Task launch is unavailable'], [2, 'Task launch is unavailable'], [3, 'Task launch is unavailable'],
    [4, 'A task is already linked'],
  ] as const) {
    await press('Document startup');
    version = next;
    await press('Document startup');
    await vi.waitFor(() => expect(target.textContent).toContain(note));
    expect(target.textContent).not.toContain('Start task');
  }
});

it.each([
  ['COPILOT_REAUTH_REQUIRED', 'Reconnect Copilot in Settings'],
  ['CAPABILITY_UNAVAILABLE', 'Task launch is unavailable'],
] as const)('shows a recovery action instead of retrying a definitively denied start (%s)', async (code, message) => {
  browse('/', (url) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (url.endsWith('?state=open')) return Response.json(snapshot([issue]));
    if (url.endsWith('/issues/42')) return Response.json(issueDetail(true));
    if (url.endsWith('/task-options')) return Response.json(launchOptions);
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    return Response.json({ code }, { status: 409 });
  });
  await press('Document startup');
  await press('Start task');
  await vi.waitFor(() => expect(target.textContent).toContain(message));
  expect(target.textContent).not.toContain('Retry start');
  await press('Refresh launch options');
  await expect.element(page.getByRole('button', { name: 'Start task', exact: true })).toBeEnabled();
});

it('cannot restore a launch receipt after repository access is lost while the request is in flight', async () => {
  const first = Promise.withResolvers<Response>();
  const parsing = Promise.withResolvers<void>();
  const receipt = Response.json({ taskId: 'late-receipt', state: 'queued' }, { status: 202 });
  const json = receipt.json.bind(receipt);
  vi.spyOn(receipt, 'json').mockImplementation(async () => { const body = await json(); parsing.resolve(); return body; });
  let canRead = true;
  const starts = vi.fn(() => first.promise);
  browse('/', (url) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (url.endsWith('?state=open')) return canRead ? Response.json(snapshot([issue]))
      : Response.json({ code: 'ACCESS_DENIED' }, { status: 403 });
    if (url.endsWith('/issues/42')) return Response.json(issueDetail(true));
    if (url.endsWith('/task-options')) return Response.json(launchOptions);
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    return starts();
  });
  await press('Document startup');
  await press('Start task');
  await vi.waitFor(() => expect(starts).toHaveBeenCalledTimes(1));
  canRead = false;
  await press('Refresh list');
  await vi.waitFor(() => expect(target.textContent).toContain('Repository access was denied'));
  first.resolve(receipt);
  await parsing.promise;
  canRead = true;
  await press('Refresh list');
  await press('Document startup');
  await expect.element(page.getByRole('button', { name: 'Start task' })).toBeEnabled();
  expect(target.textContent).not.toContain('Task queued');
});

it.each([200, 403])('ignores a late eligibility response (%i) after closing the issue', async (status) => {
  const delayed = Promise.withResolvers<Response>();
  const parsed = Promise.withResolvers<void>();
  const response = Response.json(status === 200 ? launchOptions : { code: 'ACCESS_DENIED' }, { status });
  const json = response.json.bind(response);
  vi.spyOn(response, 'json').mockImplementation(async () => { const body = await json(); parsed.resolve(); return body; });
  let allowed = true;
  const options = vi.fn(() => delayed.promise);
  browse('/', (url) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (url.endsWith('?state=open')) return Response.json(snapshot([issue]));
    if (url.endsWith('/issues/42')) return Response.json(issueDetail(allowed));
    if (url.endsWith('/task-options')) return options();
    throw new Error('Unexpected start call');
  });
  await press('Document startup');
  await vi.waitFor(() => expect(options).toHaveBeenCalledTimes(1));
  await press('Document startup');
  allowed = false;
  await press('Document startup');
  await vi.waitFor(() => expect(target.textContent).toContain('Task launch is unavailable'));
  delayed.resolve(response);
  await parsed.promise;
  await tick();
  expect(options).toHaveBeenCalledTimes(1);
  expect(target.textContent).not.toContain('Start task');
});

const runOptions = {
  copilotAccountId: 'approved-account', start: { available: true },
  workModes: { github_managed: { available: true }, factory_managed: { available: true } },
  models: { availability: { available: true }, items: [
    { id: 'gpt-5', name: 'GPT-5', family: 'openai', supportedEfforts: [], workModes: ['github_managed', 'factory_managed'] },
    { id: 'claude-sonnet-4.5', name: 'Claude Sonnet 4.5', family: 'anthropic', supportedEfforts: [], workModes: ['github_managed', 'factory_managed'] },
  ] },
  defaults: {
    workMode: 'factory_managed', planner: { model: 'gpt-5' }, implementer: { model: 'gpt-5' }, reviewer: { model: 'claude-sonnet-4.5' },
  },
  limits: { maxPieces: 6, maxParallel: 3, maxPlanRevisions: 3, maxReviewRounds: 2 },
};
const runIssue = (key: string, run: { runId: string; relation: 'parent' | 'piece' } | null, reasonCode?: string) => {
  const detail = issueDetail(true);
  const code = reasonCode ?? (run && (run.relation === 'parent' ? 'RUN_ALREADY_ACTIVE' : 'PIECE_OF_ACTIVE_RUN'));
  return { ...detail, issue: { ...detail.issue, key, run, ...(code && { launch: { available: false, reasonCode: code } }) } };
};

it.each(['accepted', 'unconfirmed', 'blocked checkpoint'])('keeps a late %s run start with the original workbench issue', async (result) => {
  const receipt = Promise.withResolvers<Response>();
  const starts: string[] = [];
  const accepted = () => Response.json({ runId: 'late-run', state: 'planning' }, { status: 202 });
  const other = { ...issue, key: '43', title: 'Index search' };
  browse('/', (url, init) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (url.endsWith('?state=open')) return Response.json(snapshot([issue, other]));
    if (url.endsWith('/issues/42')) return Response.json(runIssue('42', result === 'blocked checkpoint' && starts.length
      ? { runId: 'late-run', relation: 'parent' } : null));
    if (url.endsWith('/issues/43')) return Response.json(runIssue('43', null));
    if (url.endsWith('/run-options')) return Response.json(runOptions);
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'ok' });
    if (url.endsWith('/runs') && init?.method === 'POST') {
      starts.push(String(init.body));
      if (result === 'blocked checkpoint' && starts.length === 2) {
        return Response.json({ code: 'CSRF_INVALID' }, { status: 403 });
      }
      return starts.length === 1 ? receipt.promise : accepted();
    }
    return new Response(null, { status: 404 });
  });
  await press(issue.title);
  await page.getByRole('button', { name: 'Configure run' }).click();
  await page.getByLabelText('Planner model').selectOptions('claude-sonnet-4.5');
  await press('Start run');
  await expect.poll(() => starts.length).toBe(1);
  await press(issue.title);
  await press(other.title);
  receipt.resolve(result === 'accepted' ? accepted() : result === 'blocked checkpoint'
    ? Response.json({ code: 'LOCAL_GIT_CHECKED_OUT' }, { status: 409, headers: { 'X-Effect-State': 'uncertain' } })
    : new Response(null, { status: 500 }));
  await expect.element(page.getByRole('button', { name: 'Start run', exact: true })).toBeEnabled();
  expect(target.textContent).not.toMatch(/Run started|Retry start/);
  await press(issue.title);
  if (result !== 'accepted') {
    if (result === 'blocked checkpoint') await vi.waitFor(() => expect(target.textContent).toMatch(/switch.*artifact branch/i));
    await press('Retry start');
    await expect.poll(() => starts.length).toBe(2);
    if (result === 'blocked checkpoint') {
      await press('Retry start');
      await expect.poll(() => starts.length).toBe(3);
      expect(starts[2]).toBe(starts[0]);
    }
    expect(JSON.parse(starts[0]!)).toMatchObject({
      workItemKey: '42', startRequestId: expect.any(String), planner: { model: 'claude-sonnet-4.5' },
    });
    expect(starts[1]).toBe(starts[0]);
  }
  await expect.element(page.getByRole('link', { name: 'View run' })).toHaveAttribute('href', '/connections/r.1/runs?run=late-run');
  expect(target.textContent).not.toContain('Start run');
  expect(starts).toHaveLength(result === 'accepted' ? 1 : result === 'blocked checkpoint' ? 3 : 2);
});

it.each(['before', 'during'])('keeps the exact Classic Git start if the checkpoint fails %s an unchecked refresh', async (timing) => {
  const local = {
    ...repo, provider: 'local_git', host: 'local', accountLabel: 'Classic Git',
    repositoryId: 'local-factory', repositoryUrl: '/issues?repo=factory', targetBranch: 'main',
  };
  const receipt = Promise.withResolvers<Response>();
  const uncertain = Response.json({ code: 'LOCAL_GIT_DRIFT' }, { status: 409, headers: { 'X-Effect-State': 'uncertain' } });
  const starts: string[] = [];
  let checked = true;
  browse('/connections/r.1/issues', (url, init) => {
    if (url === '/api/connections') return Response.json({ items: [{ ...local, access: checked ? 'checked' : 'unchecked' }] });
    if (url.endsWith('?state=open')) return checked ? Response.json(snapshot([issue]))
      : Response.json({ code: 'ACCESS_UNVERIFIED' }, { status: 503 });
    if (url.endsWith('/issues/42')) return Response.json(runIssue('42', starts.length ? { runId: 'local-run', relation: 'parent' } : null));
    if (url.endsWith('/run-options')) return Response.json({
      ...runOptions, workModes: { github_managed: { available: false, reasonCode: 'PLATFORM_UNSUPPORTED' }, factory_managed: { available: true } },
    });
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'ok' });
    if (url.endsWith('/runs') && init?.method === 'POST') {
      starts.push(String(init.body));
      return starts.length === 1 ? receipt.promise : Response.json({ runId: 'local-run', state: 'planning' }, { status: 202 });
    }
    return new Response(null, { status: 404 });
  });
  await press(issue.title);
  await page.getByRole('button', { name: 'Configure run' }).click();
  await page.getByLabelText('Planner model').selectOptions('claude-sonnet-4.5');
  await press('Start run');
  await expect.poll(() => starts.length).toBe(1);
  const retry = page.getByRole('button', { name: 'Retry start' });
  if (timing === 'before') {
    receipt.resolve(uncertain);
    await expect.element(retry).toBeEnabled();
  }
  checked = false;
  await press('Refresh list');
  await expect.element(page.getByRole('alert')).toMatchTextContent(/could not be verified/);
  if (timing === 'during') {
    receipt.resolve(uncertain);
    await expect.poll(() => uncertain.bodyUsed).toBe(true);
  }
  expect(retry.query()).toBeNull();
  checked = true;
  await press('Refresh list');
  await press(issue.title);
  await expect.element(page.getByText('Startup instructions.')).toBeVisible();
  expect(starts).toHaveLength(1);
  expect(retry.query()).not.toBeNull();
  await retry.click();
  await expect.element(page.getByRole('link', { name: 'View run' })).toHaveAttribute('href', '/connections/r.1/runs?run=local-run');
  expect(starts).toHaveLength(2);
  expect(JSON.parse(starts[0]!)).toMatchObject({
    startRequestId: expect.any(String), expectedConnectionGeneration: 1, workItemKey: '42',
    workMode: 'factory_managed', planner: { model: 'claude-sonnet-4.5' },
  });
  expect(starts[1]).toBe(starts[0]);
});

it.each(['unchanged', 'replaced', 'denied'])('withholds launches on readable unverified rows while the binding is %s', async (binding) => {
  let reads = 0;
  const starts: string[] = [];
  browse('/connections/r.1/issues', (url, init) => {
    if (url === '/api/connections') {
      reads++;
      return Response.json({ items: [{
        ...repo, access: reads !== 2 ? 'checked' : binding === 'denied' ? 'denied' : 'unchecked',
        accountLabel: reads > 2 && binding === 'replaced' ? 'new account' : 'original account',
      }] });
    }
    if (url.endsWith('?state=open')) return Response.json(snapshot([issue]));
    if (url.endsWith('/issues/42')) return Response.json(runIssue('42', null));
    if (url.endsWith('/run-options')) return Response.json(runOptions);
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'ok' });
    if (url.endsWith('/runs') && init?.method === 'POST') {
      starts.push(String(init.body));
      return starts.length === 1 ? new Response(null, { status: 500 }) : Response.json({ runId: 'confirmed', state: 'planning' }, { status: 202 });
    }
    return new Response(null, { status: 404 });
  });
  await press(issue.title);
  await press('Start run');
  await expect.element(page.getByRole('button', { name: 'Retry start' })).toBeEnabled();
  const refresh = page.getByRole('button', { name: 'Refresh list' });
  await press('Refresh list');
  await expect.poll(() => reads).toBe(2);
  await expect.element(refresh).toBeEnabled();
  await press(issue.title);
  await expect.element(page.getByText('Startup instructions.')).toBeVisible();
  expect(target.textContent).toMatch(binding === 'denied' ? /was denied/ : /could not be verified.*Sync/);
  expect(target.textContent).not.toMatch(/Retry start|Start run/);
  await press('Refresh list');
  await expect.poll(() => reads).toBe(3);
  await expect.element(refresh).toBeEnabled();
  await press(issue.title);
  expect(starts).toHaveLength(1);
  await press(binding === 'unchanged' ? 'Retry start' : 'Start run');
  await expect.element(page.getByText('Run started.')).toBeVisible();
  expect(starts).toHaveLength(2);
  if (binding === 'unchanged') expect(starts[1]).toBe(starts[0]);
  else expect(JSON.parse(starts[1]!).startRequestId).not.toBe(JSON.parse(starts[0]!).startRequestId);
});

it('offers a read-only connection refresh when the shell has an older Workbench binding', async () => {
  const connected = {
    ...repo, host: 'github.com', accountLabel: 'Owner', provider: 'github', repositoryUrl: 'https://github.com/org/repo',
    state: 'connected', access: 'checked', generation: 2,
  } as const;
  const versions = new SvelteMap([['shell', 1]]);
  const writes: string[] = [];
  history.replaceState(null, '', '/connections/r.1/issues');
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') writes.push(url);
    if (url === '/api/connections') return Response.json({ items: [connected] });
    if (url.includes('/runs?')) return runsUnavailable();
    if (url.endsWith('?state=open')) return Response.json(snapshot([issue]));
    if (url.endsWith('/issues/42')) return Response.json(runIssue('42', null));
    if (url.endsWith('/run-options')) return Response.json(runOptions);
    return new Response(null, { status: 404 });
  });
  app = mount(Workbench, { target, props, context: shellContext({
    get connections() { return [{ ...connected, generation: versions.get('shell')! }]; },
    refreshSession() { versions.set('shell', 2); },
  }) });
  await press(issue.title);
  await expect.element(page.getByText('Startup instructions.')).toBeVisible();
  const start = page.getByRole('button', { name: 'Start run', exact: true });
  expect(start.query()).toBeNull();
  await press('Refresh connections');
  await expect.element(start).toBeEnabled();
  expect(writes).toEqual([]);
});

it.each(['refused', 'uncertain'])('recovers the %s start after Sync rechecks Workbench access', async (result) => {
  const starts: string[] = [], offers: string[] = [];
  let checks = 0;
  browse('/connections/r.1/issues', (url, init) => {
    if (url === '/api/connections') { checks++; return Response.json({ items: [repo] }); }
    if (url.endsWith('?state=open')) return Response.json(snapshot([issue]));
    if (url.endsWith('/issues/42')) return Response.json(runIssue('42', null));
    if (url.includes('/run-options')) { offers.push(url); return Response.json(runOptions); }
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'ok' });
    if (url.endsWith('/sync')) return Response.json({ operationId: 'sync-1' }, { status: 202 });
    if (url.endsWith('/operations/sync-1')) return Response.json({ state: 'completed' });
    if (url.endsWith('/runs') && init?.method === 'POST') {
      starts.push(String(init.body));
      return starts.length === 1 ? Response.json({ code: 'ACCESS_UNVERIFIED' }, {
        status: 503, ...(result === 'uncertain' && { headers: { 'X-Effect-State': 'uncertain' } }),
      }) : Response.json({ runId: 'recovered', state: 'planning' }, { status: 202 });
    }
    return new Response(null, { status: 404 });
  });
  await press(issue.title);
  await press('Start run');
  await expect.element(page.getByRole('alert')).toMatchTextContent(/could not be verified.*Sync/);
  expect(target.textContent).not.toContain(issue.title);
  await press('Sync');
  await expect.element(page.getByText('Sync complete.')).toBeVisible();
  await press('Refresh list');
  await expect.element(page.getByRole('button', { name: 'Refresh list' })).toBeEnabled();
  expect(checks).toBe(3);
  await press(issue.title);
  await expect.element(page.getByText('Startup instructions.')).toBeVisible();
  expect(offers).toEqual(['/api/connections/r.1/run-options']);
  expect(page.getByRole('button', { name: 'Start run', exact: true }).query()).toBeNull();
  if (result === 'uncertain') {
    await press('Retry start');
  } else {
    await expect.element(page.getByRole('alert')).toMatchTextContent(/could not be verified/);
    await press('Check repository access');
    const github = page.getByRole('radio', { name: 'GitHub-managed (@copilot)' });
    await expect.element(github).not.toBeChecked();
    await expect.element(page.getByRole('radio', { name: 'Factory-managed (local SDK)' })).not.toBeChecked();
    await expect.element(page.getByRole('button', { name: 'Start run', exact: true })).toBeDisabled();
    expect(offers.at(-1)).toBe('/api/connections/r.1/run-options?refresh=1');
    expect(starts).toHaveLength(1);
    await github.click();
    await press('Start run');
  }
  await expect.element(page.getByRole('link', { name: 'View run' })).toHaveAttribute('href', '/connections/r.1/runs?run=recovered');
  expect(starts).toHaveLength(2);
  if (result === 'uncertain') expect(starts[1]).toBe(starts[0]);
  else {
    expect(JSON.parse(starts[1]!).startRequestId).not.toBe(JSON.parse(starts[0]!).startRequestId);
    expect(JSON.parse(starts[1]!).workMode).toBe('github_managed');
  }
});

it('requires a new runtime choice across Workbench remounts when Reload options loses verification', async () => {
  let offers = 0;
  const starts: string[] = [];
  browse('/connections/r.1/issues', (url, init) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (url.endsWith('?state=open')) return Response.json(snapshot([issue]));
    if (url.endsWith('/issues/42')) return Response.json(runIssue('42', null));
    if (url.includes('/run-options')) return ++offers === 2
      ? Response.json({ code: 'ACCESS_UNVERIFIED' }, { status: 503 })
      : Response.json({ ...runOptions, defaults: { ...runOptions.defaults, workMode: 'github_managed' } });
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'ok' });
    if (url.endsWith('/sync')) return Response.json({ operationId: 'sync-1' }, { status: 202 });
    if (url.endsWith('/operations/sync-1')) return Response.json({ state: 'completed' });
    if (url.endsWith('/runs') && init?.method === 'POST') {
      starts.push(JSON.parse(String(init.body)).workMode);
      return Response.json({ runId: 'chosen', state: 'planning' }, { status: 202 });
    }
    return new Response(null, { status: 404 });
  });
  const github = page.getByRole('radio', { name: 'GitHub-managed (@copilot)' });
  const factory = page.getByRole('radio', { name: 'Factory-managed (local SDK)' });
  const start = page.getByRole('button', { name: 'Start run', exact: true });
  async function expectNoDefault() {
    await expect.element(start).toBeDisabled();
    await expect.element(github).not.toBeChecked();
    await expect.element(factory).not.toBeChecked();
  }
  async function reopen() {
    await press(issue.title);
    await expect.element(page.getByRole('alert')).toMatchTextContent(/could not be verified/);
    expect(start.query()).toBeNull();
    await press('Check repository access');
    await expectNoDefault();
  }
  await press(issue.title);
  await page.getByRole('button', { name: 'Configure run' }).click();
  await expect.element(github).toBeChecked();
  await factory.click();
  await press('Reload options');
  await expect.element(page.getByRole('alert')).toMatchTextContent(/could not be verified.*Sync/);
  await press('Sync');
  await reopen();
  await press('Reload options');
  await expectNoDefault();
  await press(issue.title);
  await reopen();
  expect(starts).toEqual([]);
  await factory.click();
  await press('Start run');
  await expect.element(page.getByText('Run started.')).toBeVisible();
  expect(starts).toEqual(['factory_managed']);
});

it('retires an unconfirmed start when Refresh list finds a reconnected repository', async () => {
  let generation = 1, lists = 0;
  const starts: string[] = [];
  browse('/', (url, init) => {
    if (url === '/api/connections') return Response.json({ items: [{ ...repo, generation }] });
    if (url.endsWith('?state=open')) { lists++; return Response.json(snapshot([issue])); }
    if (url.endsWith('/issues/42')) return Response.json(runIssue('42', null));
    if (url.endsWith('/run-options')) return Response.json(runOptions);
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'ok' });
    if (url.endsWith('/runs') && init?.method === 'POST') {
      starts.push(String(init.body));
      return new Response(null, { status: 503 });
    }
    return new Response(null, { status: 404 });
  });
  await press(issue.title);
  await press('Start run');
  const retry = page.getByRole('button', { name: 'Retry start' });
  await expect.element(retry).toBeVisible();
  generation++;
  await press('Refresh list');
  await expect.poll(() => lists).toBe(2);
  await press(issue.title);
  await expect.element(page.getByText('Issue details')).toBeVisible();
  await press('Start run');
  await expect.element(retry).toBeVisible();
  expect(starts.map(body => JSON.parse(body).expectedConnectionGeneration)).toEqual([1, 2]);
  expect(JSON.parse(starts[0]!).startRequestId).not.toBe(JSON.parse(starts[1]!).startRequestId);
});

it.each(['confirmed', 'late', 'pending', 'reopening'])('reconciles an open Workbench issue after Sync with a %s start', async (timing) => {
  const operation = Promise.withResolvers<Response>(), next = Promise.withResolvers<Response>();
  const receipt = Promise.withResolvers<Response>(), reopened = Promise.withResolvers<Response>();
  const accepted = () => Response.json({ runId: 'started', state: 'planning' }, { status: 202 });
  const detail = runIssue('42', null);
  const starts: string[] = [];
  let reads = 0;
  browse('/', (url, init) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (url.endsWith('?state=open')) return ++reads === 1 ? Response.json(snapshot([detail.issue])) : next.promise;
    if (url.endsWith('/issues/42')) return starts.length ? reopened.promise : Response.json(detail);
    if (url.endsWith('/run-options')) return Response.json(runOptions);
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'ok' });
    if (url.endsWith('/sync')) return Response.json({ operationId: 'sync-1' }, { status: 202 });
    if (url.endsWith('/operations/sync-1')) return operation.promise;
    if (url.endsWith('/runs') && init?.method === 'POST') {
      starts.push(String(init.body));
      return starts.length === 1 ? receipt.promise : accepted();
    }
    return new Response(null, { status: 404 });
  });
  await press('Sync');
  await press(issue.title);
  await press('Start run');
  await expect.poll(() => starts.length).toBe(1);
  if (timing === 'confirmed' || timing === 'reopening') {
    receipt.resolve(accepted());
    await expect.element(page.getByText('Run started.')).toBeVisible();
  }
  if (timing === 'reopening') {
    await press(issue.title);
    await press(issue.title);
    await expect.element(page.getByText('Loading issue details...')).toBeVisible();
  }
  operation.resolve(Response.json({ state: 'completed' }));
  await expect.poll(() => reads).toBe(2);
  if (timing === 'late') {
    receipt.resolve(accepted());
    await expect.element(page.getByText('Run started.')).toBeVisible();
  }
  const updated = timing === 'late' ? detail : runIssue('42', { runId: 'started', relation: 'parent' });
  next.resolve(Response.json(snapshot([updated.issue])));
  await expect.element(page.getByRole('button', { name: 'Sync', exact: true })).toBeEnabled();
  if (timing === 'reopening') {
    reopened.resolve(Response.json(detail));
    await expect.element(page.getByText('Startup instructions.')).toBeVisible();
  }
  if (timing === 'pending') {
    await expect.element(page.getByRole('button', { name: 'Starting run...' })).toBeDisabled();
    receipt.resolve(new Response(null, { status: 500 }));
    await press('Retry start');
    await expect.poll(() => starts.length).toBe(2);
    expect(starts[1]).toBe(starts[0]);
  }
  await expect.poll(() => target.querySelector('.evidence .run-notice a')?.getAttribute('href'))
    .toBe('/connections/r.1/runs?run=started');
  expect(target.textContent).not.toContain('Start run');
});

it.each(['stopped', 'replaced'])('does not mask a %s run after the owner refreshes the Workbench', async (change) => {
  let refreshed = false, writes = 0;
  browse('/', (url, init) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (url.endsWith('?state=open')) return Response.json(snapshot([issue]));
    if (url.endsWith('/issues/42')) return Response.json(runIssue('42',
      refreshed && change === 'replaced' ? { runId: 'replacement', relation: 'parent' } : null));
    if (url.endsWith('/run-options')) return Response.json(runOptions);
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'ok' });
    if (url.endsWith('/runs') && init?.method === 'POST') {
      writes++;
      return Response.json({ runId: `started-${writes}`, state: 'planning' }, { status: 202 });
    }
    return new Response(null, { status: 404 });
  });
  await press(issue.title);
  await press('Start run');
  const link = page.getByRole('link', { name: 'View run' });
  await expect.element(link).toHaveAttribute('href', '/connections/r.1/runs?run=started-1');
  refreshed = true;
  await press('Refresh list');
  await expect.element(page.getByRole('button', { name: 'Refresh list' })).toBeEnabled();
  await press(issue.title);
  if (change === 'stopped') await press('Start run');
  const expected = change === 'stopped' ? 'started-2' : 'replacement';
  await expect.element(link).toHaveAttribute('href', `/connections/r.1/runs?run=${expected}`);
  expect(writes).toBe(change === 'stopped' ? 2 : 1);
});

it.each([
  { freshness: 'current', timing: 'before refresh', restart: true },
  { freshness: 'current', timing: 'between pages', restart: true },
  { freshness: 'current', timing: 'during Load more', restart: false },
  { freshness: 'stale', timing: 'before refresh', restart: false },
])('reconciles a receipt received $timing against a $freshness Workbench page two', async ({ freshness, timing, restart }) => {
  const receipt = Promise.withResolvers<Response>();
  const secondPage = Promise.withResolvers<Response>();
  const rows = snapshot([{ ...issue, run: null, launch: { available: true } }]);
  let pages = 0, writes = 0;
  const accepted = () => Response.json({ runId: `started-${writes}`, state: 'planning' }, { status: 202 });
  browse('/', (url, init) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (url.endsWith('?state=open')) return Response.json(snapshot([{ ...issue, key: '41', title: 'Index search' }], 'more'));
    if (url.endsWith('&cursor=more')) return ++pages === 1 ? Response.json(rows) : secondPage.promise;
    if (url.endsWith('/issues/42')) return Response.json(runIssue('42', null));
    if (url.endsWith('/run-options')) return Response.json(runOptions);
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'ok' });
    if (url.endsWith('/runs') && init?.method === 'POST') return ++writes === 1 ? receipt.promise : accepted();
    return new Response(null, { status: 404 });
  });
  await press('Load more');
  await press(issue.title);
  await press('Start run');
  await expect.poll(() => writes).toBe(1);
  const link = page.getByRole('link', { name: 'View run' });
  if (timing === 'before refresh') {
    receipt.resolve(accepted());
    await expect.element(link).toHaveAttribute('href', '/connections/r.1/runs?run=started-1');
  }
  await press('Refresh list');
  if (timing === 'between pages') {
    await expect.element(page.getByRole('button', { name: 'Load more' })).toBeEnabled();
    receipt.resolve(accepted());
    await new Promise(requestAnimationFrame);
  }
  await press('Load more');
  await expect.poll(() => pages).toBe(2);
  if (timing === 'during Load more') {
    receipt.resolve(accepted());
    await new Promise(requestAnimationFrame);
  }
  secondPage.resolve(Response.json({ ...rows, freshness }));
  await press(issue.title);
  await expect.element(page.getByText('Startup instructions.')).toBeVisible();
  if (restart) {
    expect(link.query()).toBeNull();
    await press('Start run');
  }
  const expected = restart ? 2 : 1;
  await expect.element(link).toHaveAttribute('href', `/connections/r.1/runs?run=started-${expected}`);
  expect(writes).toBe(expected);
});

it.each(['start', 'retry'])('cancels a workbench %s closed during CSRF without losing an earlier request', async (phase) => {
  const csrf = Promise.withResolvers<Response>();
  const starts: string[] = [];
  let waiting = false;
  browse('/', (url, init) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (url.endsWith('?state=open')) return Response.json(snapshot([issue]));
    if (url.endsWith('/issues/42')) return Response.json(runIssue('42', null));
    if (url.endsWith('/run-options')) return Response.json(runOptions);
    if (url.endsWith('/csrf')) {
      if (phase === 'retry' && !starts.length) return Response.json({ csrfToken: 'ok' });
      waiting = true;
      return csrf.promise;
    }
    if (url.endsWith('/runs') && init?.method === 'POST') {
      starts.push(String(init.body));
      return new Response(null, { status: 500 });
    }
    return new Response(null, { status: 404 });
  });
  await press(issue.title);
  await press('Start run');
  if (phase === 'retry') await press('Retry start');
  await vi.waitFor(() => expect(waiting).toBe(true));
  await press(issue.title);
  csrf.resolve(Response.json({ csrfToken: 'ok' }));
  await press(issue.title);
  await expect.element(page.getByRole('button', { name: phase === 'retry' ? 'Retry start' : 'Start run', exact: true })).toBeEnabled();
  expect(starts).toHaveLength(phase === 'retry' ? 1 : 0);
});

it('retires a dispatched run when workbench access is lost before the receipt', async () => {
  const receipt = Promise.withResolvers<Response>();
  let denied = false, posted = false;
  browse('/', (url, init) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (url.endsWith('?state=open')) return denied
      ? Response.json({ code: 'ACCESS_DENIED' }, { status: 403 }) : Response.json(snapshot([issue]));
    if (url.endsWith('/issues/42')) return Response.json(runIssue('42', null));
    if (url.endsWith('/run-options')) return Response.json(runOptions);
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'ok' });
    if (url.endsWith('/runs') && init?.method === 'POST') {
      posted = true;
      return receipt.promise;
    }
    return new Response(null, { status: 404 });
  });
  await press(issue.title);
  await press('Start run');
  await vi.waitFor(() => expect(posted).toBe(true));
  denied = true;
  await press('Refresh list');
  await expect.element(page.getByText(/Repository access was denied/)).toBeVisible();
  receipt.resolve(Response.json({ runId: 'retired-run', state: 'planning' }, { status: 202 }));
  denied = false;
  await press('Refresh list');
  await press(issue.title);
  await expect.element(page.getByRole('button', { name: 'Start run', exact: true })).toBeEnabled();
  expect(target.textContent).not.toMatch(/Run started|Retry start/);
});

it('shows Start run when the issue offers runs', async () => {
  const taskOptions = vi.fn();
  browse('/', (url) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (url.endsWith('?state=open')) return Response.json(snapshot([issue]));
    if (url.endsWith('/issues/42')) return Response.json(runIssue('42', null));
    if (url === '/api/connections/r.1/run-options') return Response.json(runOptions);
    if (url.endsWith('/task-options')) taskOptions();
    return new Response(null, { status: 404 });
  });
  await press('Document startup');
  await expect.element(page.getByRole('button', { name: 'Start run', exact: true })).toBeEnabled();
  await expect.element(page.getByRole('button', { name: 'Configure run' })).toBeVisible();
  // The issue opened in place is roomy, though the list around it is compact.
  expect(page.getByRole('button', { name: 'Start run', exact: true }).element().getBoundingClientRect().height).toBeGreaterThanOrEqual(32);
  expect(taskOptions).not.toHaveBeenCalled();
  expect(target.textContent).not.toContain('Start task');
});

it('clears repository evidence when run options lose access', async () => {
  browse('/', (url) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (url.endsWith('?state=open')) return Response.json(snapshot([issue]));
    if (url.endsWith('/issues/42')) return Response.json(runIssue('42', null));
    if (url === '/api/connections/r.1/run-options') return Response.json({ code: 'ACCESS_DENIED' }, { status: 403 });
    return new Response(null, { status: 404 });
  });
  await press('Document startup');
  await vi.waitFor(() => expect(target.textContent).toContain('Repository access was denied'));
  expect(target.textContent).not.toContain('Document startup');
  expect(target.textContent).not.toContain('Could not check run options');
});

it.each(['reopen', 'Sync'])('keeps run refusal recovery when Workbench loses issue eligibility on %s', async (action) => {
  const operation = Promise.withResolvers<Response>();
  let starts = 0;
  browse('/', (url, init) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (url.endsWith('?state=open')) return Response.json(snapshot([starts ? issue : runIssue('42', null).issue]));
    if (url.endsWith('/issues/42')) return Response.json(starts ? issueDetail(false) : runIssue('42', null));
    if (url.includes('/run-options')) return Response.json(runOptions);
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'ok' });
    if (url.endsWith('/sync')) return Response.json({ operationId: 'sync-1' }, { status: 202 });
    if (url.endsWith('/operations/sync-1')) return operation.promise;
    if (url.endsWith('/runs') && init?.method === 'POST') {
      starts++;
      return Response.json({
        code: 'CAPABILITY_UNAVAILABLE', fields: [{ field: 'workMode', code: 'RUNS_DISABLED' }],
      }, { status: 409 });
    }
    return new Response(null, { status: 404 });
  });
  if (action === 'Sync') await press('Sync');
  await press(issue.title);
  await press('Start run');
  const settings = page.getByRole('link', { name: 'Open settings' });
  await expect.element(settings).toHaveAttribute('href', '/settings#runtimes');
  if (action === 'Sync') {
    await press('Retry loading options');
    await page.getByRole('radio', { name: 'Factory-managed (local SDK)' }).click();
    await expect.element(page.getByRole('button', { name: 'Start run', exact: true })).toBeEnabled();
    operation.resolve(Response.json({ state: 'completed' }));
    await expect.element(page.getByRole('button', { name: 'Sync', exact: true })).toBeEnabled();
  } else {
    await press(issue.title);
    await press(issue.title);
    await expect.element(page.getByText('Startup instructions.')).toBeVisible();
  }
  expect(target.textContent).not.toContain('Start run');
  expect(target.textContent).toContain('Team runs are turned off');
  await expect.element(settings).toHaveAttribute('href', '/settings#runtimes');
  await press('Retry loading options');
  await expect.element(page.getByRole('alert')).toMatchTextContent(/Sync issues/);
  expect(target.textContent).not.toMatch(/Task launch|Start run/);
  expect(starts).toBe(1);
});

it('keeps the task launcher when runs are not offered', async () => {
  const runOptionsRead = vi.fn();
  browse('/', (url) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (url.endsWith('?state=open')) return Response.json(snapshot([issue]));
    if (url.endsWith('/issues/42')) return Response.json(issueDetail(true));
    if (url.endsWith('/task-options')) return Response.json(launchOptions);
    if (url.endsWith('/run-options')) runOptionsRead();
    return new Response(null, { status: 404 });
  });
  await press('Document startup');
  await expect.element(page.getByRole('button', { name: 'Start task', exact: true })).toBeEnabled();
  expect(runOptionsRead).not.toHaveBeenCalled();
  expect(target.textContent).not.toContain('Start run');
});

it('shows why Start run is unavailable on an issue with a run, and links that run', async () => {
  const notice = 'A run is already active for this issue.';
  const starts = vi.fn(() => Response.json({ runId: 'run-8', state: 'planning' }, { status: 202 }));
  browse('/', (url, init) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (url.endsWith('?state=open')) return Response.json(snapshot([
      issue, { ...issue, key: '43', title: 'Index search' }, { ...issue, key: '44', title: 'Cache builds' },
    ]));
    if (url.endsWith('/issues/42')) return Response.json(runIssue('42', { runId: 'run-7', relation: 'parent' }));
    if (url.endsWith('/issues/43')) return Response.json(runIssue('43', null));
    if (url.endsWith('/issues/44')) return Response.json(runIssue('44', null));
    if (url === '/api/connections/r.1/run-options') return Response.json(runOptions);
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    if (url === '/api/connections/r.1/runs' && init?.method === 'POST') return starts();
    return new Response(null, { status: 404 });
  });
  await press('Document startup');
  await expect.element(page.getByText(notice)).toHaveAttribute('role', 'status');
  expect(target.textContent).not.toMatch(/Start (run|task)/);
  // The requester's own start isn't a refusal: it says the run started, and links it.
  await press('Index search');
  await press('Start run');
  await expect.element(page.getByText('Run started.')).toHaveAttribute('role', 'status');
  await expect.element(page.getByRole('link', { name: 'View run' })).toHaveAttribute('href', '/connections/r.1/runs?run=run-8');
  expect(target.textContent).not.toContain(notice);
  expect(starts).toHaveBeenCalledOnce();
  expect(target.textContent).not.toContain('Start run');
  await press('Cache builds');
  await expect.element(page.getByRole('button', { name: 'Start run', exact: true })).toBeEnabled();
  expect(target.textContent).not.toContain(notice);
  expect(target.textContent).not.toContain('Run started.');
});

it('keeps the refusal wording when a start is refused because the issue already has a run', async () => {
  browse('/', (url, init) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (url.endsWith('?state=open')) return Response.json(snapshot([issue]));
    if (url.endsWith('/issues/42')) return Response.json(runIssue('42', null));
    if (url === '/api/connections/r.1/run-options') return Response.json(runOptions);
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    if (url === '/api/connections/r.1/runs' && init?.method === 'POST') {
      return Response.json({ code: 'RUN_ALREADY_ACTIVE' }, { status: 409 });
    }
    return new Response(null, { status: 404 });
  });
  await press('Document startup');
  await press('Start run');
  await expect.element(page.getByRole('alert')).toHaveTextContent('A run is already active for this issue.');
  expect(target.textContent).not.toContain('Run started.');
  expect(page.getByRole('link', { name: 'View run' }).query()).toBeNull();
});

it("says an issue is a piece of an active run, and names another requester's run without linking it", async () => {
  browse('/', (url) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (url.endsWith('?state=open')) return Response.json(snapshot([
      { ...issue, key: '57', title: 'Page cursor encoding' }, { ...issue, key: '60', title: 'Someone else' },
    ]));
    if (url.endsWith('/issues/57')) return Response.json(runIssue('57', { runId: 'run-7', relation: 'piece' }));
    if (url.endsWith('/issues/60')) return Response.json(runIssue('60', null, 'PIECE_OF_ACTIVE_RUN'));
    return new Response(null, { status: 404 });
  });
  await press('Page cursor encoding');
  const evidence = () => target.querySelector('.evidence');
  await vi.waitFor(() => expect(evidence()?.textContent).toContain('This issue is a piece of an active run.'));
  expect(evidence()?.querySelector('a[href="/connections/r.1/runs?run=run-7"]')?.textContent).toBe('View run');
  expect(target.textContent).not.toMatch(/Start (run|task)/);
  await press('Someone else');
  await vi.waitFor(() => expect(evidence()?.textContent).toContain('This issue is a piece of an active run.'));
  expect(evidence()?.querySelector('a[href*="/runs?"]')).toBeNull();
  expect(target.textContent).not.toMatch(/Start (run|task)/);
});

it('says on each issue row why it has no Start run, and links its run', async () => {
  browse('/', (url) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (url.endsWith('?state=open')) return Response.json(snapshot([
      { ...issue, run: { runId: 'run-7', relation: 'parent' }, launch: { available: false, reasonCode: 'RUN_ALREADY_ACTIVE' } },
      { ...issue, key: '57', title: 'Page cursor encoding', run: { runId: 'run-7', relation: 'piece' },
        launch: { available: false, reasonCode: 'PIECE_OF_ACTIVE_RUN' } },
      { ...issue, key: '60', title: 'Someone else', run: null, launch: { available: false, reasonCode: 'RUN_ALREADY_ACTIVE' } },
      { ...issue, key: '61', title: 'Free issue', run: null, launch: { available: false, reasonCode: 'CAPABILITY_UNAVAILABLE' } },
    ]));
    return new Response(null, { status: 404 });
  });
  await vi.waitFor(() => expect(target.querySelectorAll('.records > li')).toHaveLength(4));
  const record = (key: string) => [...target.querySelectorAll('.records > li')].find((item) => item.textContent?.includes(`#${key}`));
  const runLine = (key: string) => record(key)?.querySelector('.row-run');
  expect(runLine('42')?.textContent?.trim()).toBe('A run is already active for this issue. View run');
  expect(runLine('57')?.textContent?.trim()).toBe('This issue is a piece of an active run. View run');
  const link = page.getByRole('link', { name: 'View run' }).first();
  await expect.element(link).toHaveAttribute('href', '/connections/r.1/runs?run=run-7');
  await expect.element(link).toHaveAccessibleDescription('#42 Document startup');
  expect(runLine('60')?.textContent?.trim()).toBe('A run is already active for this issue.');
  expect(runLine('60')?.querySelector('a')).toBeNull();
  expect(runLine('61')).toBeNull();
  await link.click();
  expect(`${location.pathname}${location.search}`).toBe('/connections/r.1/runs?run=run-7');
});

const runRow = {
  runId: 'run-7', workItemKey: '42', title: 'Document startup', issueUrl: issue.url, state: 'awaiting_approval',
  workMode: 'factory_managed', pieceCounts: {}, liveSessions: 0, usage: { measured: null, unmeasuredSessions: 1 }, updatedAt: builtAt,
};
const decided = { available: false, reasonCode: 'NOT_NEEDED' };
const runDetail = {
  run: runRow, pull: null, planner: { model: 'gpt-5', reasoningEffort: null }, implementer: { model: 'gpt-5', reasoningEffort: null },
  reviewer: { model: 'claude-sonnet-4.5', reasoningEffort: null, sameFamily: false }, attention: null,
  plan: {
    revision: 1, summary: 'Document the startup path.', decision: null, feedback: null, documents: null, outsideFiles: null,
    pieces: [{ id: 'p1', title: 'Startup guide', scope: 'docs', acceptanceChecks: ['A guide exists'], dependsOn: [] }],
  },
  previousPlan: null, revisionsLeft: 2, pieces: [], sessions: [], activity: [], observedAt: null,
  actions: {
    approve: { available: true }, requestChanges: { available: true }, reject: { available: true },
    retryPlanning: decided, recheck: decided, stop: { available: true },
  },
};
const repositoryViews = () => page.getByRole('navigation', { name: 'Repository views' }).getByRole('link');

it('uses the capability read as the first active page and expands the linked run', async () => {
  let firstActivePageRequests = 0;
  const run = { ...runRow, runId: 'run-1' };
  browse('/connections/r.1/runs?run=run-1', (url) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (url === '/api/runs/run-1') return Response.json({ ...runDetail, run });
    throw new Error(`Unexpected request: ${url}`);
  }, () => {
    firstActivePageRequests++;
    return Response.json({ items: [run], nextCursor: null });
  });
  const focused = page.getByRole('button', { name: '#42 Document startup' });
  await expect.element(focused).toHaveAttribute('aria-expanded', 'true');
  await expect.element(focused).toHaveFocus();
  await expect.element(page.getByRole('heading', { name: 'Plan v1' })).toBeVisible();
  expect(firstActivePageRequests).toBe(1);
});

it('shows Active runs when the connection offers runs', async () => {
  const active = [runRow];
  browse('/', (url) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (url.endsWith('?state=open')) return Response.json(snapshot([issue]));
    return new Response(null, { status: 404 });
  }, () => Response.json({ items: active, nextCursor: null }));
  const tab = page.getByRole('link', { name: 'Active runs' });
  await expect.element(tab).toHaveAttribute('href', '/connections/r.1/runs');
  expect(repositoryViews().elements().map((link) => link.textContent?.trim()))
    .toEqual(['Active runs', 'Open issues', 'Closed issues', 'Active PRs', 'Closed PRs']);
  await tab.click();
  await expect.element(page.getByRole('button', { name: '#42 Document startup' })).toHaveAttribute('aria-expanded', 'false');
  await expect.element(page.getByText('Usage not measured (1 session)')).toBeVisible();
  expect(location.pathname).toBe('/connections/r.1/runs');
  await expect.element(tab).toHaveAttribute('aria-current', 'page');
  expect(repositoryViews().elements().filter((link) => link.hasAttribute('aria-current'))).toEqual([tab.element()]);
  expect(target.querySelector('[aria-label="Repository records"]')).toBeNull();
  active.push({ ...runRow, runId: 'run-8', workItemKey: '43', title: 'Index search' });
  await press('Refresh list');
  await expect.element(page.getByRole('button', { name: '#43 Index search' })).toBeVisible();
});

it('hides Active runs on CAPABILITY_UNAVAILABLE', async () => {
  const runs = vi.fn(runsUnavailable);
  browse('/connections/r.1/runs', (url) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    throw new Error(`Unexpected request: ${url}`);
  }, runs);
  await expect.element(page.getByText("Team runs aren't available for this repository.")).toBeVisible();
  expect(runs).toHaveBeenCalled();
  expect(repositoryViews().elements().map((link) => link.textContent?.trim()))
    .toEqual(['Open issues', 'Closed issues', 'Active PRs', 'Closed PRs']);
  expect(target.textContent).not.toContain("Runs couldn't be loaded.");
});

it('opens the run from the issue panel', async () => {
  browse('/', (url) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (url.endsWith('?state=open')) return Response.json(snapshot([issue]));
    if (url.endsWith('/issues/42')) return Response.json(runIssue('42', { runId: 'run-7', relation: 'parent' }));
    if (url === '/api/runs/run-7') return Response.json(runDetail);
    return new Response(null, { status: 404 });
  }, () => Response.json({ items: [{ ...runRow, runId: 'run-6', workItemKey: '41', title: 'Cache builds' }, runRow], nextCursor: null }));
  await press('Document startup');
  await expect.element(page.getByText('A run is already active for this issue.')).toHaveAttribute('role', 'status');
  const view = page.getByRole('link', { name: 'View run' });
  await expect.element(view).toHaveAttribute('href', '/connections/r.1/runs?run=run-7');
  await view.click();
  const run = page.getByRole('button', { name: '#42 Document startup' });
  await expect.element(run).toHaveAttribute('aria-expanded', 'true');
  await expect.element(run).toHaveFocus();
  await expect.element(page.getByRole('heading', { name: 'Plan v1' })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Approve plan' })).toBeEnabled();
  await expect.element(page.getByRole('button', { name: '#41 Cache builds' })).toHaveAttribute('aria-expanded', 'false');
  expect(`${location.pathname}${location.search}`).toBe('/connections/r.1/runs?run=run-7');
  await expect.element(page.getByRole('link', { name: 'Active runs' })).toHaveAttribute('aria-current', 'page');
});

it('clears the repository view when runs lose access', async () => {
  let denied = false;
  browse('/connections/r.1/runs', (url) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (url.endsWith('?state=open')) return Response.json(snapshot([issue]));
    throw new Error(`Unexpected request: ${url}`);
  }, () => denied ? Response.json({ code: 'ACCESS_DENIED' }, { status: 403 }) : Response.json({ items: [runRow], nextCursor: null }));
  await expect.element(page.getByRole('button', { name: '#42 Document startup' })).toBeVisible();
  denied = true;
  await press('Refresh list');
  await vi.waitFor(() => expect(target.textContent).toContain('Repository access was denied'));
  expect(target.textContent).not.toContain('Document startup');
  const issues = page.getByRole('link', { name: 'Open issues' });
  await issues.click();
  await expect.element(issues).toHaveAttribute('aria-current', 'page');
  await vi.waitFor(() => expect(target.textContent).toContain('Repository access was denied'));
  expect(target.textContent).not.toContain('Document startup');
});

it('retains the snapshot after a transient list failure but clears it on a late detail access denial', async () => {
  const delayed = Promise.withResolvers<Response>();
  let reads = 0;
  browse('/', (url) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (url.endsWith('?state=open')) {
      return reads++ === 0 ? Response.json(snapshot([issue])) : new Response(null, { status: 502 });
    }
    return delayed.promise;
  });
  await vi.waitFor(() => expect(target.textContent).toContain('Document startup'));
  await press('Refresh list');
  await vi.waitFor(() => expect(target.textContent).toContain('Stale snapshot'));
  expect(target.textContent).toContain('Document startup');
  await press('Document startup');
  await press('Document startup');
  delayed.resolve(Response.json({ code: 'ACCESS_UNVERIFIED' }, { status: 503 }));
  await vi.waitFor(() => expect(target.textContent).toContain('Repository access could not be verified'));
  expect(target.textContent).not.toContain('Document startup');
});

it('reports synced, stale, unavailable, and null freshness to the shell', async () => {
  const reportFreshness = vi.fn();
  let mode: 'current' | 'stale' | 'fail' = 'current';
  history.replaceState(null, '', '/connections/r.1/issues?state=open');
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (/\/runs\?/.test(url)) return Response.json({ items: [runRow], nextCursor: null });
    if (url.endsWith('?state=open')) {
      if (mode === 'fail') return new Response(null, { status: 502 });
      return Response.json({ ...snapshot([issue]), freshness: mode });
    }
    return new Response(null, { status: 404 });
  }));
  const controller = navigation = createNavigation();
  app = mount(Workbench, { target, props, context: shellContext({ reportFreshness, navigate: controller.go, get url() { return controller.url; } }) });
  await vi.waitFor(() => expect(reportFreshness).toHaveBeenLastCalledWith({ kind: 'synced', at: '2026-11-26T22:00:00.000Z' }));
  mode = 'stale';
  await press('Refresh list');
  await vi.waitFor(() => expect(reportFreshness).toHaveBeenLastCalledWith({ kind: 'stale', since: '2026-11-26T22:00:00.000Z' }));
  await page.getByRole('link', { name: 'Active runs' }).click();
  await vi.waitFor(() => expect(reportFreshness).toHaveBeenLastCalledWith(null));
  await unmount(app);
  app = undefined;
  controller.dispose();
  navigation = undefined;

  reportFreshness.mockClear();
  mode = 'fail';
  history.replaceState(null, '', '/connections/r.1/issues?state=open');
  app = mount(Workbench, { target, props, context: shellContext({ reportFreshness }) });
  await vi.waitFor(() => expect(reportFreshness).toHaveBeenLastCalledWith({ kind: 'unavailable' }));
});

it('keeps a slow Active runs check through same-view sync recovery', async () => {
  const result = Promise.withResolvers<Response>();
  const probe = vi.fn(() => result.promise);
  let reads = 0;
  browse('/connections/r.1/issues', (url) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (++reads === 1) return Response.json({ freshness: 'syncing', items: null, nextCursor: null, fetchedAt: null });
    return Response.json(snapshot([issue]));
  }, probe);
  await expect.element(page.getByText(issue.title)).toBeVisible();
  expect(reads).toBe(2);
  result.resolve(Response.json({ items: [], nextCursor: null }));
  await expect.element(page.getByRole('link', { name: 'Active runs' })).toBeVisible();
  expect(probe).toHaveBeenCalledOnce();
});

it('retires the pending Active runs check on access loss and checks again on recovery', async () => {
  const pending = Promise.withResolvers<Response>();
  const probe = vi.fn<() => Reply>(runsUnavailable).mockReturnValueOnce(pending.promise);
  let denied = true;
  browse('/connections/r.1/issues', (url) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    return denied ? Response.json({ code: 'ACCESS_DENIED' }, { status: 403 }) : Response.json(snapshot([issue]));
  }, probe);
  await vi.waitFor(() => expect(target.textContent).toContain('Repository access was denied'));
  pending.resolve(Response.json({ items: [], nextCursor: null }));
  denied = false;
  await press('Refresh list');
  await expect.element(page.getByText(issue.title)).toBeVisible();
  expect(page.getByRole('link', { name: 'Active runs' }).elements()).toHaveLength(0);
  expect(probe).toHaveBeenCalledTimes(2);
});

it('re-reads a syncing snapshot until automatic recovery completes', async () => {
  const reportFreshness = vi.fn();
  let reads = 0;
  history.replaceState(null, '', '/connections/r.1/issues?state=open');
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (/\/runs\?/.test(url)) return new Response(null, { status: 503 });
    if (url.endsWith('?state=open')) {
      reads += 1;
      return reads === 1
        ? Response.json({ freshness: 'syncing', items: null, nextCursor: null, fetchedAt: null })
        : Response.json({ ...snapshot([issue]), freshness: 'current' });
    }
    return new Response(null, { status: 404 });
  }));
  app = mount(Workbench, { target, props, context: shellContext({ reportFreshness }) });
  await vi.waitFor(() => expect(reportFreshness).toHaveBeenLastCalledWith({ kind: 'syncing' }));
  await vi.waitFor(() => expect(reads).toBeGreaterThan(1), { timeout: 2_000 });
  await vi.waitFor(() => expect(reportFreshness).toHaveBeenLastCalledWith({
    kind: 'synced', at: '2026-11-26T22:00:00.000Z',
  }));
  expect(target.textContent).toContain(issue.title);
});

it('moves through issues with J and K, and Esc closes the open one', async () => {
  const second = { ...issue, key: '43', title: 'Index search' };
  browse('/connections/r.1/issues?state=open', (url) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (url.endsWith('?state=open')) return Response.json(snapshot([issue, second]));
    if (url.endsWith('/issues/43')) return Response.json({
      issue: second, description: { format: 'text', content: 'Build an index' }, comments: [], task: null,
    });
    return new Response(null, { status: 404 });
  });
  const firstBtn = page.getByRole('button', { name: 'Document startup' });
  const secondBtn = page.getByRole('button', { name: 'Index search' });
  await expect.element(firstBtn).toBeVisible();
  (firstBtn.element() as HTMLElement).focus();
  await userEvent.keyboard('j');
  await expect.element(secondBtn).toHaveFocus();
  await userEvent.keyboard(' ');
  await expect.element(secondBtn).toHaveAttribute('aria-expanded', 'true');
  await expect.element(page.getByText('Build an index')).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await expect.element(secondBtn).toHaveAttribute('aria-expanded', 'false');
  await expect.element(secondBtn).toHaveFocus();
  await userEvent.keyboard('k');
  await expect.element(firstBtn).toHaveFocus();
});

it('keeps Sync tracking when switching repository panes with the keyboard', async () => {
  const receipt = Promise.withResolvers<Response>();
  browse('/', (url) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (url.endsWith('?state=open')) return Response.json(snapshot([issue]));
    if (url.endsWith('?state=active')) return Response.json(snapshot([pull]));
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    if (url.endsWith('/sync')) return Response.json({ operationId: 'running' }, { status: 202 });
    return receipt.promise;
  });
  await press('Sync');
  const tab = page.getByRole('link', { name: 'Active PRs' });
  await userEvent.tab();
  await vi.waitFor(() => expect(tab.element()).toBeDefined());
  (tab.element() as HTMLElement).focus();
  await userEvent.keyboard('{Enter}');
  await vi.waitFor(() => expect(target.textContent).toContain('Improve startup'));
  expect(target.textContent).not.toContain('Checks');
  expect(target.textContent).toContain('Draft');
  expect(target.textContent).toContain('Mine');
  receipt.resolve(Response.json({ state: 'completed' }));
  await vi.waitFor(() => expect(target.textContent).toContain('Sync complete'));
  expect(location.pathname).toBe('/connections/r.1/pull-requests');
});

it('keeps the selected repository visible when the initial repository read fails late', async () => {
  const first = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  const other = { ...repo, id: 'r2', name: 'Other repo' };
  browse('/', (url) => {
    if (url === '/api/connections') return Response.json({ items: [repo, other] });
    if (url === '/api/connections/r.1/issues?state=open') {
      started.resolve();
      return first.promise;
    }
    return Response.json(snapshot([{ ...issue, title: 'Other repo issue' }]));
  });
  await started.promise;
  await page.getByRole('link', { name: other.name }).click();
  await vi.waitFor(() => expect(target.textContent).toContain('Other repo issue'));
  const response = Response.json({ code: 'ACCESS_DENIED' }, { status: 403 });
  const bodyRead = Promise.withResolvers<void>();
  const json = response.json.bind(response);
  vi.spyOn(response, 'json').mockImplementation(async () => {
    const body = await json();
    bodyRead.resolve();
    return body;
  });
  first.resolve(response);
  await bodyRead.promise;
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(target.textContent).toContain('Other repo issue');
  expect(target.textContent).not.toContain('Repository access was denied');
});

it('retires a syncing snapshot read when the owner switches repositories', async () => {
  const other = { ...repo, id: 'r2', name: 'Other repo' };
  const late = Promise.withResolvers<Response>();
  let reads = 0;
  let polling: AbortSignal | null | undefined;
  browse('/connections/r.1/issues', (url, init) => {
    if (url === '/api/connections') return Response.json({ items: [repo, other] });
    if (url === '/api/connections/r.1/issues?state=open') {
      if (++reads === 1) return Response.json({ freshness: 'syncing', items: null, nextCursor: null, fetchedAt: null });
      polling = init?.signal;
      return late.promise;
    }
    return Response.json(snapshot([{ ...issue, title: 'Other repo issue' }]));
  });
  await vi.waitFor(() => expect(polling?.aborted).toBe(false), { timeout: 2500 });
  await page.getByRole('link', { name: other.name }).click();
  await expect.element(page.getByText('Other repo issue')).toBeVisible();
  late.resolve(Response.json(snapshot([issue])));
  await late.promise;
  await tick();
  expect(polling?.aborted).toBe(true);
  expect(target.textContent).not.toContain(issue.title);
});

it('does not let a previous repository cursor or capability denial replace the new list', async () => {
  const other = { ...repo, id: 'r2', name: 'Other repo' };
  const probe = Promise.withResolvers<Response>();
  const more = Promise.withResolvers<Response>();
  let cursor: AbortSignal | null | undefined;
  browse('/connections/r.1/issues', (url, init) => {
    if (url === '/api/connections') return Response.json({ items: [repo, other] });
    if (url.endsWith('&cursor=next')) { cursor = init?.signal; return more.promise; }
    if (url.startsWith('/api/connections/r.1/')) return Response.json(snapshot([issue], 'next'));
    return Response.json(snapshot([{ ...issue, title: 'Current work' }]));
  }, (url) => url.startsWith('/api/connections/r.1/') ? probe.promise : runsUnavailable());
  await press('Load more');
  await vi.waitFor(() => expect(cursor?.aborted).toBe(false));
  await page.getByRole('link', { name: other.name }).click();
  await expect.element(page.getByText('Current work')).toBeVisible();
  expect(cursor?.aborted).toBe(true);
  more.resolve(Response.json(snapshot([{ ...issue, key: '43' }])));
  probe.resolve(new Response(null, { status: 401 }));
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  expect(target.textContent).not.toMatch(/Document startup|Signed out/);
  await expect.element(page.getByText('Current work')).toBeVisible();
});

it('only displays Sync progress and completion in the repository that owns the receipt', async () => {
  const receipt = Promise.withResolvers<Response>();
  const other = { ...repo, id: 'r2', name: 'Other repo' };
  browse('/', (url) => {
    if (url === '/api/connections') return Response.json({ items: [repo, other] });
    if (url.endsWith('?state=open')) return Response.json(snapshot([issue]));
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    if (url === '/api/connections/r.1/sync') return Response.json({ operationId: 'running' }, { status: 202 });
    return receipt.promise;
  });
  await press('Sync');
  await page.getByRole('link', { name: other.name }).click();
  expect(target.textContent).not.toContain('Sync requested');
  receipt.resolve(Response.json({ state: 'completed' }));
  await expect.element(page.getByRole('button', { name: 'Sync', exact: true })).toBeEnabled();
  expect(target.textContent).not.toContain('Sync complete');
  await page.getByRole('link', { name: repo.name, exact: true }).click();
  await expect.element(page.getByText('Sync complete.', { exact: true })).toBeVisible();
});

it('keeps authorized rows when Sync is rejected for invalid CSRF', async () => {
  browse('/', (url) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (url.endsWith('?state=open')) return Response.json(snapshot([issue]));
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    return Response.json({ code: 'CSRF_INVALID' }, { status: 403 });
  });
  await press('Sync');
  await vi.waitFor(() => expect(target.textContent).toContain('Sync could not be checked'));
  expect(target.textContent).toContain(issue.title);
  expect(target.textContent).not.toContain('Repository access was denied');
});

it('opens a PR deep link and refreshes the snapshot through an explicit Sync receipt', async () => {
  let synced = false;
  let checked = false;
  browse('/connections/r.1/pull-requests?state=closed', (path, init) => {
    if (path === '/api/connections') return Response.json({ items: [repo] });
    if (path === '/api/connections/r.1/pull-requests?state=closed') return Response.json(synced ? snapshot([
      { ...pull, state: 'merged', draft: false },
      { ...pull, key: '9', title: 'Closed without publication', state: 'closed' },
    ])
      : { items: null, freshness: 'not_synced', fetchedAt: null, nextCursor: null });
    if (path === '/api/auth/csrf') return Response.json({ csrfToken: 'fixture' });
    if (path === '/api/connections/r.1/sync' && init?.method === 'POST') return Response.json({ operationId: 'op' }, { status: 202 });
    if (path === '/api/operations/op') {
      if (!checked) {
        checked = true;
        return Response.json({ state: 'running' });
      }
      synced = true;
      return Response.json({ state: 'completed' });
    }
    return new Response(null, { status: 404 });
  });
  await vi.waitFor(() => expect(target.textContent).toContain('Sync to load'));
  await press('Sync');
  await vi.waitFor(() => expect(target.textContent).toContain('Improve startup'), { timeout: 3000 });
  expect(target.textContent).toContain('Merged');
  expect(target.textContent).toContain('Closed without merge');
  expect(target.textContent).not.toContain('Checks');
});

it('drops an old repository list after back navigation and handles a failed Sync receipt', async () => {
  const pending = Promise.withResolvers<Response>();
  const other = { ...repo, id: 'r2', name: 'Other repo' };
  browse('/', (url) => {
    if (url === '/api/connections') return Response.json({ items: [repo, other] });
    if (url === '/api/connections/r.1/issues?state=open') return Response.json(snapshot([{ ...issue, author: null }]));
    if (url === '/api/connections/r2/issues?state=open') return pending.promise;
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    if (url.endsWith('/sync')) return Response.json({ operationId: 'running' }, { status: 202 });
    return new Response(null, { status: 502 });
  });
  const tab = page.getByRole('link', { name: 'Other repo' });
  await expect.element(tab).toBeVisible();
  const anchor = tab.element();
  const modified = new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true });
  anchor.dispatchEvent(modified);
  expect(modified.defaultPrevented).toBe(false);
  await tab.click();
  expect(location.pathname).toBe('/connections/r2/issues');
  history.back();
  await vi.waitFor(() => expect(target.textContent).toContain('Unknown author'));
  pending.resolve(Response.json(snapshot([{ ...issue, title: 'Previous repository result' }])));
  await pending.promise;
  await tick();
  expect(target.textContent).not.toContain('Previous repository result');
  await press('Sync');
  await vi.waitFor(() => expect(target.textContent).toContain('Sync could not be checked'));
});

it('tells the shell about each view it moves to', async () => {
  const seen: string[] = [];
  history.replaceState(null, '', '/connections/r.1/issues?state=open');
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [repo] });
    if (/^\/api\/connections\/r\.1\/runs\?/.test(url)) return runsUnavailable();
    return Response.json(snapshot([]));
  }));
  const controller = navigation = createNavigation();
  app = mount(Workbench, { target, props, context: shellContext({
    get url() { return controller.url; },
    navigate(href) { void controller.go(href); seen.push(`${location.pathname}${location.search}`); },
  }) });
  const pulls = page.getByRole('link', { name: 'Active PRs' });
  await pulls.click();
  await expect.element(pulls).toHaveAttribute('aria-current', 'page');
  expect(seen).toEqual(['/connections/r.1/pull-requests?state=active']);
});

it('titles the page by its view', async () => {
  const connections = Promise.withResolvers<Response>();
  browse('/connections/r.1/issues?state=open', (url) => url === '/api/connections' ? connections.promise : Response.json(snapshot([])),
    () => Response.json({ items: [], nextCursor: null }));
  const title = page.getByRole('heading', { level: 1 });
  await expect.element(title).toHaveTextContent('Issues');
  await expect.element(page.getByText('All repositories', { exact: true })).toBeVisible();
  connections.resolve(Response.json({ items: [repo] }));
  await expect.element(page.getByText('All repositories · showing Factory', { exact: true })).toBeVisible();
  await expect.element(page.getByRole('link', { name: 'Manage connections' })).not.toBeInTheDocument();
  await page.getByRole('link', { name: 'Active PRs' }).click();
  await expect.element(title).toHaveTextContent('Pull requests');
  await page.getByRole('link', { name: 'Active runs' }).click();
  await expect.element(title).toHaveTextContent('Active runs');
});

it('hides the repository tabs and opens the scoped repository', async () => {
  const connections = [{ ...repo, id: 'a', repoId: 'ra', name: 'catalog-api' }, { ...repo, id: 'b:1', repoId: 'rb', name: 'web-portal' }];
  const reads: string[] = [];
  history.replaceState(null, '', '/');
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    reads.push(url);
    if (url === '/api/connections') return Response.json({ items: connections });
    if (/^\/api\/connections\/[^/]+\/runs\?/.test(url)) return runsUnavailable();
    return Response.json(snapshot([issue]));
  }));
  app = mount(Workbench, { target, props, context: shellContext({ scope: 'rb', scopeName: 'web-portal' }) });
  await expect.element(page.getByText('Document startup')).toBeVisible();
  expect(reads).toContain('/api/connections/b%3A1/issues?state=open');
  expect(reads).not.toContain('/api/connections/a/issues?state=open');
  expect(target.querySelector('nav[aria-label="Repositories"]')).toBeNull();
  await expect.element(page.getByText('web-portal only', { exact: true })).toBeVisible();
});

it('does not show an empty repo when access cannot be verified', async () => {
  browse('/', (path) => path === '/api/connections' ? Response.json({ items: [repo] })
    : Response.json({ code: 'ACCESS_UNVERIFIED' }, { status: 503 }));
  await vi.waitFor(() => expect(target.textContent).toContain('Repository access could not be verified'));
  expect(target.textContent).not.toContain('No records match');
});

it('offers reconnection without reading a disconnected repo', async () => {
  browse('/connections/r.1/issues', (path) => {
    if (path === '/api/connections') return Response.json({ items: [{ ...repo, state: 'needs_auth' }] });
    throw new Error(`Unexpected request: ${path}`);
  });
  await vi.waitFor(() => expect(target.textContent).toContain('Open Settings to reconnect it'));
});

it('distinguishes missing connections, unavailable sources, and a genuinely empty list', async () => {
  const replies = [
    Response.json({ items: null, freshness: 'unavailable', fetchedAt: null, nextCursor: null }),
    Response.json(snapshot([])),
  ];
  browse('/connections/r.1/issues?state=closed', (path) => {
    if (path === '/api/connections') return Response.json({ items: [repo] });
    expect(path).toBe('/api/connections/r.1/issues?state=closed');
    return replies.shift()!;
  });
  await vi.waitFor(() => expect(target.textContent).toContain('This source is unavailable'));
  await press('Refresh list');
  await vi.waitFor(() => expect(target.textContent).toContain('No records match'));
});

it('shows a missing target without loading another repository by mistake', async () => {
  browse('/connections/unknown/issues', (path) => {
    if (path === '/api/connections') return Response.json({ items: [repo] });
    throw new Error(`Unexpected request: ${path}`);
  });
  await vi.waitFor(() => expect(target.textContent).toContain('No repository selected'));
});

it('loads active pull requests by default and hides records after verified denial', async () => {
  let first = true;
  browse('/connections/r.1/pull-requests', (path) => {
    if (path === '/api/connections') return Response.json({ items: [repo] });
    expect(path).toBe('/api/connections/r.1/pull-requests?state=active');
    if (first) {
      first = false;
      return Response.json(snapshot([pull]));
    }
    return Response.json({ code: 'ACCESS_DENIED' }, { status: 403 });
  });
  await vi.waitFor(() => expect(target.textContent).toContain('Improve startup'));
  expect(target.querySelector('[aria-current="page"][href$="state=active"]')).not.toBeNull();
  await press('Refresh list');
  await vi.waitFor(() => expect(target.textContent).toContain('Repository access was denied'));
  expect(target.textContent).not.toContain('Improve startup');
});

it('does not restore the previously opened issue when its request resolves late', async () => {
  const hold = Promise.withResolvers<Response>();
  browse('/', (path) => {
    if (path === '/api/connections') return Response.json({ items: [repo] });
    if (path === '/api/connections/r.1/issues?state=open') {
      return Response.json(snapshot([issue, { ...issue, key: '43', title: 'Other issue' }]));
    }
    return path.endsWith('/42') ? hold.promise : Response.json({ description: { format: 'text', content: 'New detail' }, comments: { items: [] } });
  });
  await press('Document startup');
  await press('Other issue');
  await vi.waitFor(() => expect(target.textContent).toContain('New detail'));
  hold.resolve(Response.json({ description: { format: 'text', content: 'Old detail' }, comments: { items: [] } }));
  await hold.promise;
  await tick();
  expect(target.textContent).toContain('New detail');
  expect(target.textContent).not.toContain('Old detail');
});

it('renders the last snapshot as stale and reports unavailable issue details without hiding the list', async () => {
  browse('/', (path) => {
    if (path === '/api/connections') return Response.json({ items: [repo] });
    if (path === '/api/connections/r.1/issues?state=open') return Response.json({ ...snapshot([issue]), freshness: 'stale' });
    return new Response(null, { status: 502 });
  });
  await press('Document startup');
  await vi.waitFor(() => expect(target.textContent).toContain('Could not load repository data'));
  expect(target.textContent).toContain('Stale snapshot');
  expect(target.textContent).toContain('Document startup');
});

it('renders assignees, reports SNAPSHOT_CHANGED, and clears state on AUTH_REQUIRED during Sync', async () => {
  const assignedIssue = {
    ...issue,
    assignees: [{ displayName: 'Ada' }, { displayName: 'Grace' }],
  };
  let phase: 'ok' | 'snapshot_changed' | 'auth_required' = 'ok';
  browse('/', (path, init) => {
    if (path === '/api/connections') return Response.json({ items: [repo] });
    if (path === '/api/connections/r.1/issues?state=open') {
      if (phase === 'snapshot_changed') return Response.json({ code: 'SNAPSHOT_CHANGED' }, { status: 409 });
      return Response.json(snapshot([assignedIssue]));
    }
    if (path === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (path === '/api/connections/r.1/sync' && init?.method === 'POST') {
      return Response.json({ code: 'AUTH_REQUIRED' }, { status: 401 });
    }
    return new Response(null, { status: 404 });
  });
  await expect.element(page.getByText(/Ada, Grace/)).toBeVisible();
  phase = 'snapshot_changed';
  await press('Refresh list');
  await expect.element(page.getByRole('alert')).toHaveTextContent('The snapshot changed. Refresh the list to continue.');
  phase = 'auth_required';
  await press('Sync');
  await expect.element(page.getByRole('alert')).toHaveTextContent('Signed out. Use Settings to sign in.');
  expect(target.textContent).not.toContain('Sync requested.');
  expect(target.querySelector('nav[aria-label="Repositories"]')).toBeNull();
});

it('handles network errors, connection-level access denials, cross-repo attempt retention, and stale sync poll timers', async () => {
  // 1) Connection-level ACCESS_DENIED (repo is undefined in clearAccess)
  browse('/', () => Response.json({ code: 'ACCESS_DENIED' }, { status: 403 }));
  await expect.element(page.getByRole('alert')).toHaveTextContent('Repository access was denied. Reconnect it in Settings.');
  await unmount(app!);
  app = undefined;

  // 2) Plain network error (neither accessProblem nor problemCode)
  browse('/', () => Promise.reject(new Error('offline')));
  await expect.element(page.getByRole('alert')).toHaveTextContent('Could not load repository data. Try again.');
  await unmount(app!);
  app = undefined;

  // 3) Keep other repo's startAttempt when current repo loses access, and ignore stale syncing poll timer after switching repos
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const other = { ...repo, id: 'r2', name: 'Other repo' };
  let denyOther = false;
  browse('/', (url, init) => {
    if (url === '/api/connections') return Response.json({ items: [repo, other] });
    if (url === '/api/connections/r.1/issues?state=open') return Response.json(snapshot([issue]));
    if (url === '/api/connections/r.1/issues/42') return Response.json(issueDetail(true));
    if (url === '/api/connections/r.1/task-options') return Response.json(launchOptions);
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/connections/r.1/tasks' && init?.method === 'POST') return new Response(null, { status: 503 });
    if (url === '/api/connections/r2/issues?state=open') {
      if (denyOther) return Response.json({ code: 'ACCESS_DENIED' }, { status: 403 });
      return Response.json({ freshness: 'syncing', items: null, nextCursor: null, fetchedAt: null });
    }
    return new Response(null, { status: 404 });
  });
  await press('Document startup');
  await press('Start task');
  await expect.element(page.getByRole('button', { name: 'Retry start' })).toBeVisible();
  // Switch to r2 (schedules syncing poll timer), then immediately switch back to r.1 before timer fires
  await page.getByRole('link', { name: 'Other repo' }).click();
  await expect.element(page.getByText('This source is syncing in the background…')).toBeVisible();
  await page.getByRole('link', { name: 'Factory' }).click();
  await vi.advanceTimersByTimeAsync(1_100);
  // Switch back to r2 with ACCESS_DENIED -> clears only r2 attempts, keeping r.1 attempt intact
  denyOther = true;
  await page.getByRole('link', { name: 'Other repo' }).click();
  await expect.element(page.getByRole('alert')).toHaveTextContent('Repository access was denied. Reconnect it in Settings.');
  await page.getByRole('link', { name: 'Factory' }).click();
  await press('Document startup');
  await expect.element(page.getByRole('button', { name: 'Retry start' })).toBeVisible();
});

it('wraps Workbench repo sync in ui.action.work.repo_sync linked to POST /api/connections/:id/sync', async () => {
  const telemetryConfig: TelemetryConfigResponse = {
    enabled: true,
    serviceName: 'software-factory-web',
    serviceVersion: '0.1.0',
    deploymentEnvironment: 'test',
    samplingRatio: 1,
    ingestPath: '/api/telemetry/ingest',
    flushIntervalMs: 60_000,
  };
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/telemetry/config') return Response.json(telemetryConfig);
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-sync' });
    if (url === '/api/telemetry/ingest') return new Response(null, { status: 204 });
    if (url === '/api/connections') {
      return Response.json({
        items: [
          {
            id: 'conn-1',
            repoId: 'repo-1',
            name: 'secret-owner/secret-repo',
            provider: 'github',
            host: 'github.com',
            repositoryUrl: 'https://github.com/secret-owner/secret-repo',
            accountLabel: 'owner',
            state: 'connected',
            access: 'checked',
          },
        ],
      });
    }
    if (url.startsWith('/api/connections/conn-1/runs')) {
      return Response.json({ items: [], nextCursor: null });
    }
    if (url.startsWith('/api/connections/conn-1/issues')) {
      return Response.json({
        items: [],
        nextCursor: null,
        freshness: 'fresh',
        fetchedAt: '2026-12-13T10:00:00.000Z',
      });
    }
    if (url === '/api/connections/conn-1/sync' && init?.method === 'POST') {
      return Response.json({ operationId: 'op-1' }, { status: 202 });
    }
    if (url === '/api/operations/op-1') {
      return Response.json({ operationId: 'op-1', state: 'completed' });
    }
    return Response.json({});
  });
  vi.stubGlobal('fetch', fetchMock);

  const handle: BrowserTelemetryHandle = initBrowserTelemetry({ flushIntervalMs: 60_000 });
  await handle.ready;

  app = mount(Workbench, {
    target, props,
    context: shellContext({ scope: null, scopeName: null }),
  });
  const syncBtn = page.getByRole('button', { name: 'Sync', exact: true });
  await expect.element(syncBtn).toBeEnabled();
  await syncBtn.click();
  await vi.waitFor(() => {
    expect(fetchMock.mock.calls.some(([u]) => String(u) === '/api/operations/op-1')).toBe(true);
  });
  await expect.element(syncBtn).toBeEnabled();

  await handle.flush();
  const records: BrowserIngestRecord[] = fetchMock.mock.calls
    .filter(
      ([url, init]) =>
        String(url) === '/api/telemetry/ingest' &&
        (init as RequestInit | undefined)?.method === 'POST',
    )
    .flatMap(([, rawInit]) => {
      const body = JSON.parse(String((rawInit as RequestInit | undefined)?.body ?? '{}')) as {
        records?: BrowserIngestRecord[];
      };
      return body.records ?? [];
    });

  const actionSpan = records.find(
    (r) => r.signal === 'trace' && r.name === 'ui.action.work.repo_sync',
  );
  expect(actionSpan).toBeDefined();
  if (actionSpan?.signal === 'trace') {
    expect(actionSpan.attrs['connection.id']).toBe('conn-1');
    const childSync = records.find(
      (r) =>
        r.signal === 'trace' &&
        r.name === 'ui.http.request' &&
        r.attrs['http.request.method'] === 'POST' &&
        r.attrs['http.route'] === '/api/connections/:id/sync' &&
        r.traceId === actionSpan.traceId &&
        r.parentSpanId === actionSpan.spanId,
    );
    expect(childSync).toBeDefined();
  }
  expect(JSON.stringify(records)).not.toContain('secret-repo');
});
