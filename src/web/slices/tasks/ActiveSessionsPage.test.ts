import { mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import ActiveSessions from './ActiveSessionsPage.svelte';
import { readSessionReport } from './report-read.svelte.js';
import { shellContext, type ShellPorts } from '../../shell/context.js';

let target: HTMLDivElement;
let app: ReturnType<typeof mount> | undefined;
let originalUrl: string;
const defaultViewport = { width: window.innerWidth, height: window.innerHeight };

beforeEach(() => {
  originalUrl = location.href;
  target = document.createElement('div');
  document.body.append(target);
});

afterEach(async () => {
  if (app) await unmount(app);
  app = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  history.replaceState(null, '', originalUrl);
  target.remove();
  if (window.innerWidth !== defaultViewport.width || window.innerHeight !== defaultViewport.height) {
    await page.viewport(defaultViewport.width, defaultViewport.height);
  }
});

function browse(
  path: string,
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
  shell?: Partial<ShellPorts>,
) {
  history.replaceState(null, '', path);
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => handler(url, init)));
  app = mount(ActiveSessions, { target, props: { read: readSessionReport }, context: shellContext(shell ?? {}) });
}

async function press(label: string) {
  await vi.waitFor(() => {
    const button = [...target.querySelectorAll('button')].find((entry) => entry.textContent?.trim() === label);
    expect(button?.disabled).toBe(false);
    button?.click();
  });
}

function row(title: string) {
  const item = [...target.querySelectorAll('li')].find((entry) => entry.querySelector('strong')?.textContent?.endsWith(title));
  expect(item, title).toBeDefined();
  return item as HTMLLIElement;
}

const chips = (scope: ParentNode) =>
  [...scope.querySelectorAll('.status')].map((chip) => [chip.textContent, chip.getAttribute('data-family')]);

it('titles the page, and keeps when it was read and Refresh beside the title', async () => {
  browse('/active-sessions', () => Response.json({ repositories: [{ id: 'r1', name: 'Factory', provider: 'github' }], sessions: [] }));
  await expect.element(page.getByRole('heading', { level: 1 })).toHaveTextContent('Active Sessions');
  const header = page.elementLocator(target.querySelector('.page-header') as Element);
  await expect.element(header.getByText('All repositories', { exact: true })).toBeVisible();
  await expect.element(header.getByRole('button', { name: 'Refresh' })).toBeEnabled();
  await expect.element(header.getByText(/^Last read: /)).toBeVisible();
});

it('does not present unavailable session data as an empty queue, and lets users retry', async () => {
  let calls = 0;
  browse('/active-sessions', (url) => {
    expect(url).toBe('/api/active-sessions');
    return calls++ === 0 ? new Response(null, { status: 503 }) : Response.json({ repositories: [], sessions: [] });
  });
  await vi.waitFor(() => expect(target.textContent).toContain('Active Sessions are unavailable'));
  expect(target.textContent).not.toContain('No active sessions');
  await press('Retry');
  await vi.waitFor(() => expect(target.textContent).toContain('No active sessions'));
});

it('says how long ago it last read, with the exact UTC time in the title', async () => {
  vi.setSystemTime(Date.parse('2026-11-28T12:52:07.000Z'));
  browse('/active-sessions', () => Response.json({ repositories: [], sessions: [] }));
  await vi.waitFor(() => expect(target.textContent).toContain('No active sessions'));
  const read = target.querySelector('.last-read');
  expect([read?.textContent, read?.querySelector('time')?.getAttribute('title')])
    .toEqual(['Last read: 0 s ago', '2026-11-28 12:52:07 UTC']);
});

it('shows scoped attention and keeps last-good sessions only for transient failures', async () => {
  vi.setSystemTime(Date.parse('2026-11-28T03:00:00.000Z'));
  let calls = 0;
  const cloud = vi.fn()
    .mockReturnValueOnce(Response.json({ state: 'completed', usage: { unit: 'ai_credits', amount: 0 } }))
    .mockReturnValueOnce(Response.json({ state: null }));
  browse('/active-sessions', (url) => {
    if (url === '/api/tasks/a/cloud-status') return cloud() as Response;
    if (url === '/api/tasks/a') return Response.json({
      task: { state: 'waiting_input' }, pendingQuestion: { text: 'Which approach?' },
      sessionUrl: 'https://github.com/copilot/tasks/session-fixture',
      cloudStatusAvailable: true,
      sdkUsage: { observedAt: '2026-11-28T00:00:00.000Z', nanoAiu: 0, premiumRequests: 1.25 },
    });
    if (calls++ === 0) return Response.json({
      repositories: [{ id: 'r1', name: 'Factory', provider: 'github' }, { id: 'r2', name: 'Other', provider: 'azure_devops' }],
      sessions: [
        { repoId: 'r1', workItemKey: '3', sessionId: 'a', owner: { kind: 'task', taskId: 'a' }, title: 'Answer me', state: 'waiting_input', issueUrl: 'https://github.com/a/b/issues/3' },
        { repoId: 'r1', workItemKey: '4', sessionId: 'b', owner: { kind: 'task', taskId: 'b' }, title: 'Already running', state: 'running' },
        { repoId: 'r2', workItemKey: '1', sessionId: 'c', owner: { kind: 'task', taskId: 'c' }, title: 'Other repo', state: 'needs_recovery' },
      ],
    });
    return calls === 2 ? new Response(null, { status: 503 })
      : Response.json({ code: 'ACCESS_UNVERIFIED' }, { status: 503 });
  }, { scope: 'r1', scopeName: 'Factory' });
  await vi.waitFor(() => expect(target.textContent).toContain('Answer me'));
  await expect.element(page.getByText('Factory only', { exact: true })).toBeVisible();
  expect(target.textContent).not.toContain('Other repo');
  await press('Needs your answer 1');
  expect(target.textContent).not.toContain('Already running');
  await press('View task');
  await vi.waitFor(() => {
    expect(target.textContent).toContain('Which approach?');
    expect(target.textContent).toContain('0 AI credits');
    expect(target.textContent).toContain('1.25 premium requests');
  });
  const sample = target.querySelector('.inset time');
  expect([sample?.textContent, sample?.getAttribute('title')]).toEqual(['3 h ago', '2026-11-28 00:00:00 UTC']);
  const handoff = page.getByRole('link', { name: 'Open in GitHub Copilot' });
  await expect.element(handoff).toHaveAttribute('href', 'https://github.com/copilot/tasks/session-fixture');
  expect(cloud).not.toHaveBeenCalled();
  await press('Check GitHub status');
  await vi.waitFor(() => expect(target.textContent).toContain('GitHub status: Completed'));
  expect(target.textContent).toContain('GitHub-reported usage: 0 AI credits');
  expect(target.textContent).toContain('1.25 premium requests');
  expect(target.textContent).toContain('State Needs your answer');
  await press('Check GitHub status');
  await vi.waitFor(() => expect(target.textContent).toContain('GitHub status unavailable'));
  expect(target.textContent).not.toContain('GitHub status: Completed');
  expect(target.textContent).not.toContain('GitHub-reported usage');
  await press('View task');
  expect(target.textContent).not.toContain('Which approach?');
  await page.getByLabelText('Status').selectOptions('needs_recovery', { timeout: 1500 });
  expect(target.textContent).toContain('No sessions match this status');
  await page.getByLabelText('Status').selectOptions('waiting_input');
  await press('Refresh');
  await vi.waitFor(() => expect(target.textContent).toContain('Showing the last successful read'));
  expect(target.textContent).toContain('Answer me');
  await press('Refresh');
  await vi.waitFor(() => expect(target.textContent).toContain('Check access from the repository picker.'));
  expect(target.textContent).not.toContain('Answer me');
});

it('recovers from invalid filters and does not describe a failed task read as successful', async () => {
  let taskReads = 0;
  browse('/active-sessions?status=unknown', (url) => {
    if (url === '/api/tasks/a') return taskReads++ === 0 ? new Response(null, { status: 503 })
      : Response.json({ task: { state: 'starting' }, pendingQuestion: null });
    return Response.json({
      repositories: [{ id: 'r1', name: 'Factory', provider: 'github' }],
      sessions: [{ repoId: 'r1', workItemKey: '3', sessionId: 'a', owner: { kind: 'task', taskId: 'a' }, title: null, state: 'starting', issueUrl: null }],
    });
  });
  await press('View task');
  await vi.waitFor(() => expect(target.textContent).toContain('Task details are unavailable'));
  await press('View task');
  await press('View task');
  await vi.waitFor(() => expect(target.textContent).toContain('State Starting'));
  expect(target.textContent).toContain('Untitled task');
  await page.getByLabelText('Status').selectOptions('starting', { timeout: 1500 });
  expect(location.search).toBe('?status=starting');
  await page.getByLabelText('Status').selectOptions('');
  expect(location.search).toBe('');
});

it('points to work that needs you elsewhere', async () => {
  const setScope = vi.fn();
  browse('/active-sessions', () => Response.json({
    repositories: [{ id: 'r1', name: 'Factory', provider: 'github' }, { id: 'r2', name: 'Other', provider: 'github' }],
    sessions: [
      { repoId: 'r1', workItemKey: '4', sessionId: 'b', owner: { kind: 'task', taskId: 'b' }, title: 'Running here', state: 'running' },
      { repoId: 'r2', workItemKey: '1', sessionId: 'c', owner: { kind: 'task', taskId: 'c' }, title: 'Broken there', state: 'needs_recovery' },
    ],
  }), { scope: 'r1', scopeName: 'Factory', setScope });
  await expect.element(page.getByText('1 more needs you in other repositories.', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: 'Show all repositories' }).click();
  expect(setScope).toHaveBeenCalledExactlyOnceWith(null);
});

it('pluralises when multiple sessions need you elsewhere, and handles an unlisted scope', async () => {
  browse('/active-sessions', () => Response.json({
    repositories: [{ id: 'r1', name: 'Factory', provider: 'github' }],
    sessions: [
      { repoId: 'r1', workItemKey: '1', sessionId: 'a', owner: { kind: 'task', taskId: 'a' }, title: 'One', state: 'waiting_input' },
      { repoId: 'r1', workItemKey: '2', sessionId: 'b', owner: { kind: 'task', taskId: 'b' }, title: 'Two', state: 'needs_auth' },
    ],
  }), { scope: 'r-other', scopeName: 'Elsewhere' });
  await expect.element(page.getByText('2 more need you in other repositories.', { exact: false })).toBeVisible();
  await expect.element(page.getByText('No active sessions in this repository scope.', { exact: true })).toBeVisible();
});

it('keeps the scope when the status filter changes', async () => {
  const replaceView = vi.fn((href: string) => history.replaceState(history.state, '', href));
  browse('/active-sessions?repo=r1', () => Response.json({
    repositories: [{ id: 'r1', name: 'Factory', provider: 'github' }],
    sessions: [{ repoId: 'r1', workItemKey: '3', sessionId: 'a', owner: { kind: 'task', taskId: 'a' }, title: 'Answer me', state: 'waiting_input' }],
  }), { scope: 'r1', scopeName: 'Factory', replaceView });
  await expect.element(page.getByText('Answer me', { exact: false })).toBeVisible();
  await page.getByLabelText('Status').selectOptions('waiting_input');
  expect(location.search).toBe('?repo=r1&status=waiting_input');
  expect(replaceView).toHaveBeenCalledTimes(1);
});

it('has no Repository filter', async () => {
  browse('/active-sessions', () => Response.json({
    repositories: [{ id: 'r1', name: 'Factory', provider: 'github' }],
    sessions: [],
  }));
  await expect.element(page.getByLabelText('Status')).toBeVisible();
  expect(page.getByLabelText('Repository').elements()).toEqual([]);
});

it('shows coverage notes under All and replaces the empty state when narrowed to an unchecked repository', async () => {
  const payload = {
    repositories: [{ id: 'r1', name: 'Factory', provider: 'github' }, { id: 'r2', name: 'Portal', provider: 'github' }],
    unchecked: [{ id: 'r3', connectionId: 'c3', name: 'Hidden', provider: 'github' }],
    sessions: [],
  };
  browse('/active-sessions', () => Response.json(payload));
  await expect.element(page.getByText('2 of 3 repositories', { exact: true })).toBeVisible();
  await expect.element(page.getByText('Showing 2 of 3 repositories.', { exact: true })).toBeVisible();
  await expect.element(page.getByText('Hidden: access needs a check', { exact: true })).toBeVisible();

  await unmount(app!);
  browse('/active-sessions', () => Response.json(payload), { scope: 'r3', scopeName: 'Hidden' });
  await expect.element(page.getByText('Access to Hidden needs a check', { exact: true })).toBeVisible();
  expect(target.textContent).not.toContain('No active sessions in this repository scope.');
});

it('moves focus between session rows with J and K', async () => {
  browse('/active-sessions', () => Response.json({
    repositories: [{ id: 'r1', name: 'Factory', provider: 'github' }],
    unchecked: [],
    sessions: [
      { repoId: 'r1', workItemKey: '3', sessionId: 'a', owner: { kind: 'task', taskId: 'a' }, title: 'First task', state: 'waiting_input' },
      { repoId: 'r1', workItemKey: '4', sessionId: 'b', owner: { kind: 'task', taskId: 'b' }, title: 'Second task', state: 'waiting_input' },
    ],
  }));
  const buttons = page.getByRole('button', { name: 'View task' });
  await expect.element(buttons.first()).toBeVisible();
  (buttons.nth(0).element() as HTMLElement).focus();
  await userEvent.keyboard('j');
  await expect.element(buttons.nth(1)).toHaveFocus();
  await userEvent.keyboard('k');
  await expect.element(buttons.nth(0)).toHaveFocus();
});

it.each([200, 409, 403])('verifies a recorded outcome before changing the active list (%i)', async (status) => {
  let recorded = false;
  const updates = vi.fn((_options: RequestInit) => {
    recorded = status === 200;
    return Response.json(recorded ? { state: 'completed' } :
      { code: status === 403 ? 'ACCESS_DENIED' : 'TASK_OUTCOME_UNVERIFIED' }, { status });
  });
  browse('/active-sessions', (url, init) => {
    if (url === '/api/tasks/a') return Response.json({ task: { state: 'running' }, cloudStatusAvailable: true });
    if (url === '/api/tasks/a/cloud-status') return Response.json({ state: 'completed', recordableOutcome: 'completed' });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    if (url === '/api/tasks/a/record-cloud-outcome' && init) return updates(init);
    return Response.json({
      repositories: [{ id: 'r1', name: 'Factory', provider: 'github' }],
      sessions: recorded ? [] : [{ repoId: 'r1', workItemKey: '3', sessionId: 'a', owner: { kind: 'task', taskId: 'a' }, title: 'Review', state: 'running' }],
    });
  });
  await press('View task');
  await press('Check GitHub status');
  await vi.waitFor(() => expect(target.textContent).toContain('GitHub status: Completed'));
  expect(updates).not.toHaveBeenCalled();
  expect(target.textContent).toContain('State Running');
  await vi.waitFor(() => {
    const button = [...target.querySelectorAll('button')].find((item) => item.textContent?.trim() === 'Record outcome');
    expect(button).toBeDefined();
    button?.click();
    button?.click();
  });
  if (status === 200) await vi.waitFor(() => expect(target.textContent).toContain('No active sessions'));
  else if (status === 409) {
    await vi.waitFor(() => expect(target.textContent).toContain('Outcome not recorded'));
    expect(target.textContent).toContain('State Running');
    expect(target.textContent).not.toContain('Record outcome');
  } else {
    await vi.waitFor(() => expect(target.textContent).toContain('Access to this view is no longer authorized'));
    expect(target.textContent).not.toContain('State Running');
  }
  expect(updates).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    method: 'POST', headers: { 'X-CSRF-Token': 'token', 'Content-Type': 'application/json' },
    body: '{"expectedState":"completed"}',
  }));
});

it('does not send an outcome write if the task closes while obtaining CSRF', async () => {
  const csrf = Promise.withResolvers<Response>();
  const readCsrf = vi.fn(() => csrf.promise);
  const write = vi.fn(() => Response.json({ state: 'completed' }));
  browse('/active-sessions', (url) => {
    if (url === '/api/tasks/a') return Response.json({ task: { state: 'running' }, cloudStatusAvailable: true });
    if (url === '/api/tasks/a/cloud-status') return Response.json({ state: 'completed', recordableOutcome: 'completed' });
    if (url === '/api/auth/csrf') return readCsrf();
    if (url === '/api/tasks/a/record-cloud-outcome') return write();
    return Response.json({
      repositories: [{ id: 'r1', name: 'Factory', provider: 'github' }],
      sessions: [{ repoId: 'r1', workItemKey: '3', sessionId: 'a', owner: { kind: 'task', taskId: 'a' }, title: 'Review', state: 'running' }],
    });
  });
  await press('View task');
  await press('Check GitHub status');
  await press('Record outcome');
  await vi.waitFor(() => expect(readCsrf).toHaveBeenCalledOnce());
  await press('View task');
  const result = Response.json({ csrfToken: 'token' });
  const parsed = Promise.withResolvers<void>();
  const json = result.json.bind(result);
  vi.spyOn(result, 'json').mockImplementation(async () => { const body = await json(); parsed.resolve(); return body; });
  csrf.resolve(result);
  await parsed.promise;
  await tick();
  expect(write).not.toHaveBeenCalled();
});

it('allows just one GitHub status check and drops its late response when task detail closes', async () => {
  const delayed = Promise.withResolvers<Response>();
  const parsed = Promise.withResolvers<void>();
  const row = Response.json({ state: 'completed' });
  const json = row.json.bind(row);
  vi.spyOn(row, 'json').mockImplementation(async () => { const body = await json(); parsed.resolve(); return body; });
  const cloud = vi.fn(() => delayed.promise);
  browse('/active-sessions', (url) => {
    if (url === '/api/tasks/a/cloud-status') return cloud();
    if (url === '/api/tasks/a') return Response.json({
      task: { state: 'running' }, cloudStatusAvailable: true, sessionUrl: 'https://github.com/copilot/tasks/s',
    });
    return Response.json({
      repositories: [{ id: 'r1', name: 'Factory', provider: 'github' }],
      sessions: [{ repoId: 'r1', workItemKey: '3', sessionId: 'a', owner: { kind: 'task', taskId: 'a' }, title: 'Review', state: 'running', issueUrl: null }],
    });
  });
  await press('View task');
  await vi.waitFor(() => {
    const button = [...target.querySelectorAll('button')].find((item) => item.textContent?.trim() === 'Check GitHub status');
    expect(button).toBeDefined();
    button?.click();
    button?.click();
  });
  await expect.element(page.getByRole('button', { name: 'Check GitHub status' })).toBeDisabled();
  expect(cloud).toHaveBeenCalledOnce();
  await press('View task');
  delayed.resolve(row);
  await parsed.promise;
  await tick();
  await press('View task');
  await expect.element(page.getByRole('button', { name: 'Check GitHub status' })).toBeEnabled();
  expect(target.textContent).not.toContain('GitHub status: Completed');
});

it.each([502, 403])('distinguishes a provider status outage from lost Factory authorization (%i)', async (status) => {
  browse('/active-sessions', (url) => {
    if (url === '/api/tasks/a/cloud-status') return Response.json({ code: status === 403 ? 'ACCESS_DENIED' : 'PROVIDER_ERROR' }, { status });
    if (url === '/api/tasks/a') return Response.json({ task: { state: 'running' }, cloudStatusAvailable: true });
    return Response.json({
      repositories: [{ id: 'r1', name: 'Factory', provider: 'github' }],
      sessions: [{ repoId: 'r1', workItemKey: '3', sessionId: 'a', owner: { kind: 'task', taskId: 'a' }, title: 'Review', state: 'running', issueUrl: null }],
    });
  });
  await press('View task');
  await press('Check GitHub status');
  if (status === 502) {
    await vi.waitFor(() => expect(target.textContent).toContain('GitHub status unavailable'));
    expect(target.textContent).toContain('State Running');
  } else {
    await vi.waitFor(() => expect(target.textContent).not.toContain('State Running'));
    expect(target.textContent).not.toContain('Check GitHub status');
  }
});

it('discards a task detail that resolves after access is revoked', async () => {
  const response = Promise.withResolvers<Response>();
  let reads = 0;
  browse('/active-sessions', (url) => {
    if (url === '/api/tasks/a') return response.promise;
    return reads++ === 0 ? Response.json({
      repositories: [], sessions: [{ repoId: 'r1', sessionId: 'a', owner: { kind: 'task', taskId: 'a' }, workItemKey: '7', title: 'Factory task', state: 'running', issueUrl: null }],
    }) : new Response(null, { status: 403 });
  });
  await press('View task');
  await vi.waitFor(() => expect(target.textContent).toContain('Loading task details'));
  await press('Refresh');
  await vi.waitFor(() => expect(target.textContent).toContain('Access to this view is no longer authorized'));
  response.resolve(Response.json({ task: { state: 'running' }, pendingQuestion: null }));
  await response.promise;
  await tick();
  expect(target.textContent).not.toContain('Factory task');
  expect(target.textContent).not.toContain('State Running');
});

it.each([401, 403, 503])('clears reporting rows when a task read loses access (%s)', async (status) => {
    const pending = Promise.withResolvers<Response>();
    browse('/active-sessions', (url) => url === '/api/tasks/a' ? pending.promise : Response.json({
      repositories: [{ id: 'r1', name: 'Factory', provider: 'github' }],
      sessions: [{ repoId: 'r1', title: 'Private session', sessionId: 'a', owner: { kind: 'task', taskId: 'a' }, workItemKey: '7', state: 'running', issueUrl: null }],
    }));
    await press('View task');
    await press('View task');
    pending.resolve(Response.json({ code: status === 503 ? 'ACCESS_UNVERIFIED' : 'ACCESS_DENIED' }, { status }));
    await vi.waitFor(() => expect(target.textContent).not.toContain('Private session'));
    if (status === 503) expect(target.textContent).toContain('Check access from the repository picker.');
    expect(target.textContent).not.toContain('No active sessions');
  });

it('keeps focus and fits the session filters and first row at 1080 by 720', async () => {
    await page.viewport(1080, 720);
    browse('/active-sessions', () => Response.json({
      repositories: [{ id: 'r1', name: 'Factory', provider: 'github' }],
      sessions: [{ repoId: 'r1', title: 'Needs context', sessionId: 'a', owner: { kind: 'task', taskId: 'a' }, workItemKey: '7', state: 'waiting_input', issueUrl: null }],
    }));
    const filter = page.getByRole('button', { name: 'Needs your answer 1' });
    await expect.element(filter).toBeVisible();
    (filter.element() as HTMLElement).focus();
    await userEvent.keyboard('{Enter}');
    expect(filter.element().getAttribute('aria-pressed')).toBe('true');
    expect(document.activeElement).toBe(filter.element());
    expect(page.getByText('Needs context', { exact: false }).element().getBoundingClientRect().bottom).toBeLessThan(720);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(1080);
  });

it('colours each session by its family', async () => {
  browse('/active-sessions', () => Response.json({
    repositories: [{ id: 'r1', name: 'Factory', provider: 'github' }],
    sessions: ['waiting_input', 'needs_auth', 'running', 'unverified'].map((state, index) => ({
      repoId: 'r1', workItemKey: `${index + 1}`, sessionId: `s${index + 1}`, owner: { kind: 'task', taskId: `t${index + 1}` },
      title: `Session ${index + 1}`, state, issueUrl: null, blocker: null,
    })),
  }));
  await vi.waitFor(() => expect(target.querySelectorAll('li')).toHaveLength(4));
  expect(chips(target)).toEqual([
    ['Needs your answer', 'decision'], ['Reconnect required', 'action'], ['Running', 'working'], ['Unverified', 'unknown'],
  ]);
});

const runOwner = (runId: string, role: string, pieceId: string | null) => ({ kind: 'run', runId, pieceId, role });

it('lists plan approvals first with their text, and says which approval a piece waits for', async () => {
  browse('/active-sessions', () => Response.json({
    repositories: [{ id: 'r1', name: 'Factory', provider: 'github' }],
    sessions: [
      { repoId: 'r1', workItemKey: '3', sessionId: 'a', owner: { kind: 'task', taskId: 'a' }, title: 'Answer me', state: 'waiting_input', issueUrl: null, blocker: null },
      { sessionId: 's2', owner: runOwner('run-1', 'implementer', 'p2'), repoId: 'r1', workItemKey: '57', title: 'Import batching',
        state: 'running', issueUrl: 'https://github.com/octo/factory/issues/57', blocker: 'checks_approval' },
      { sessionId: 's3', owner: runOwner('run-1', 'implementer', 'p3'), repoId: 'r1', workItemKey: '58', title: 'Docs for large imports',
        state: 'waiting_input', issueUrl: 'https://github.com/octo/factory/issues/58', blocker: 'agent_waiting' },
      // The planner row's state isn't an attention state, but a plan awaiting approval always needs the requester.
      { sessionId: 'run-2:plan', owner: runOwner('run-2', 'planner', null), repoId: 'r1', workItemKey: '42', title: 'Fix pagination',
        state: 'unverified', issueUrl: 'https://github.com/octo/factory/issues/42', blocker: 'plan_approval' },
      { sessionId: 'run-1:p4:checks', owner: runOwner('run-1', 'implementer', 'p4'), repoId: 'r1', workItemKey: '59', title: 'Release notes',
        state: 'waiting_input', issueUrl: 'https://github.com/octo/factory/issues/59', blocker: 'deployment_approval' },
    ],
  }));
  await vi.waitFor(() => expect(target.querySelectorAll('li')).toHaveLength(5));
  await expect.element(page.getByRole('heading', { level: 2, name: 'Needs attention' })).toBeVisible();
  expect([...target.querySelectorAll('h2, li strong')].map((node) => node.textContent)).toEqual([
    'Needs attention', '#42 Fix pagination', '#3 Answer me', '#58 Docs for large imports', '#59 Release notes',
    'Other sessions', '#57 Import batching',
  ]);
  expect(row('Fix pagination').textContent).toContain('Plan awaiting your approval');
  expect(row('Import batching').textContent).toContain('Workflow approval needed on GitHub');
  // A blocker the list names is a decision the person owes, beside the session's own state.
  expect(chips(row('Import batching'))).toEqual([['Running', 'working'], ['Workflow approval needed on GitHub', 'decision']]);
  expect(row('Release notes').textContent).toContain('Deployment approval needed on GitHub');
  expect(row('Release notes').textContent).not.toContain('Workflow');
  expect(row('Docs for large imports').textContent).toContain('Copilot is waiting for you');
  expect(row('Answer me').textContent).not.toMatch(/approval|waiting for you/);
});

it('shows run session roles', async () => {
  browse('/active-sessions', () => Response.json({
    repositories: [{ id: 'r1', name: 'Factory', provider: 'github' }],
    sessions: [
      { sessionId: 's1', owner: runOwner('run-1', 'planner', null), repoId: 'r1', workItemKey: '42', title: 'Fix pagination',
        state: 'running', issueUrl: 'https://github.com/octo/factory/issues/42', blocker: null },
      { sessionId: 's2', owner: runOwner('run-1', 'implementer', 'p1'), repoId: 'r1', workItemKey: '57', title: 'Page cursor encoding',
        state: 'running', issueUrl: 'https://github.com/octo/factory/issues/57', blocker: null },
      { sessionId: 's3', owner: runOwner('run-1', 'reviewer', 'p2'), repoId: 'r1', workItemKey: '58', title: 'Import batching',
        state: 'queued', issueUrl: 'https://github.com/octo/factory/issues/58', blocker: null },
      { repoId: 'r1', workItemKey: '7', sessionId: 'a', owner: { kind: 'task', taskId: 'a' }, title: 'Single task', state: 'running', issueUrl: null, blocker: null },
    ],
  }));
  await vi.waitFor(() => expect(target.querySelectorAll('li')).toHaveLength(4));
  for (const [title, role, issueUrl] of [
    ['Fix pagination', 'Planner', 'https://github.com/octo/factory/issues/42'],
    ['Page cursor encoding', 'Implementer', 'https://github.com/octo/factory/issues/57'],
    ['Import batching', 'Reviewer', 'https://github.com/octo/factory/issues/58'],
  ] as const) {
    const session = row(title);
    expect(session.textContent, title).toContain(role);
    expect(session.querySelector('a')?.getAttribute('href'), title).toBe(issueUrl);
    // Run sessions are not single-session tasks, so there are no task details to open.
    expect(session.querySelector('button'), title).toBeNull();
  }
  expect(row('Single task').textContent).not.toMatch(/Planner|Implementer|Reviewer/);
  expect(row('Single task').querySelector('button')?.textContent).toBe('View task');
});

it("shows a run's planner with its role and its run, and a planner waiting for you as attention", async () => {
  browse('/active-sessions', () => Response.json({
    repositories: [{ id: 'r1', name: 'Factory', provider: 'github' }],
    sessions: [
      { sessionId: 's1', owner: runOwner('run:7', 'planner', null), repoId: 'r1', connectionId: 'conn:1', workItemKey: '42',
        title: 'Fix pagination', state: 'running', issueUrl: 'https://github.com/octo/factory/issues/42', blocker: null },
      { sessionId: 's2', owner: runOwner('run:8', 'planner', null), repoId: 'r1', connectionId: 'conn:1', workItemKey: '43',
        title: 'Index search', state: 'waiting_input', issueUrl: 'https://github.com/octo/factory/issues/43', blocker: 'agent_waiting' },
    ],
  }));
  await vi.waitFor(() => expect(target.querySelectorAll('li')).toHaveLength(2));
  expect([...target.querySelectorAll('h2, li strong')].map((node) => node.textContent)).toEqual([
    'Needs attention', '#43 Index search', 'Other sessions', '#42 Fix pagination',
  ]);
  const links = (title: string) => [...row(title).querySelectorAll('a')].map((link) => [link.textContent, link.getAttribute('href')]);
  expect(row('Fix pagination').textContent).toContain('Planner');
  expect(links('Fix pagination')).toEqual([
    ['View issue', 'https://github.com/octo/factory/issues/42'], ['View run', '/connections/conn%3A1/runs?run=run%3A7'],
  ]);
  expect(row('Index search').textContent).toContain('Planner');
  expect(row('Index search').textContent).toContain('Copilot is waiting for you');
  expect(links('Index search')).toEqual([
    ['View issue', 'https://github.com/octo/factory/issues/43'], ['View run', '/connections/conn%3A1/runs?run=run%3A8'],
  ]);
  expect(target.querySelector('button[aria-expanded]')).toBeNull();
});

it('links run rows to their run in the portal, and opens a task row by its task', async () => {
  const detail = vi.fn(() => Response.json({ task: { state: 'running' }, pendingQuestion: null }));
  browse('/active-sessions', (url) => url === '/api/tasks/task%3A1' ? detail() : Response.json({
    repositories: [{ id: 'r1', name: 'Factory', provider: 'github' }],
    sessions: [
      { sessionId: 'run:7:plan', owner: runOwner('run:7', 'planner', null), repoId: 'r1', connectionId: 'conn:1', workItemKey: '42',
        title: 'Fix pagination', state: 'waiting_input', issueUrl: 'https://github.com/octo/factory/issues/42', blocker: 'plan_approval' },
      { sessionId: 's1', owner: runOwner('run:8', 'implementer', 'p1'), repoId: 'r1', connectionId: 'conn:1', workItemKey: '57',
        title: 'Page cursor encoding', state: 'running', issueUrl: 'https://github.com/octo/factory/issues/57', blocker: null },
      { sessionId: 'session:1', owner: { kind: 'task', taskId: 'task:1' }, repoId: 'r1', workItemKey: '7', title: 'Single task',
        state: 'running', issueUrl: 'https://github.com/octo/factory/issues/7', blocker: null },
    ],
  }));
  await vi.waitFor(() => expect(target.querySelectorAll('li')).toHaveLength(3));
  const links = (title: string) => [...row(title).querySelectorAll('a')].map((link) => [link.textContent, link.getAttribute('href')]);
  expect(links('Fix pagination')).toEqual([
    ['View issue', 'https://github.com/octo/factory/issues/42'], ['Review plan', '/connections/conn%3A1/runs?run=run%3A7'],
  ]);
  expect(links('Page cursor encoding')).toEqual([
    ['View issue', 'https://github.com/octo/factory/issues/57'], ['View run', '/connections/conn%3A1/runs?run=run%3A8'],
  ]);
  expect(links('Single task')).toEqual([['View issue', 'https://github.com/octo/factory/issues/7']]);
  await press('View task');
  await vi.waitFor(() => expect(row('Single task').textContent).toContain('State Running'));
  await expect.element(page.getByRole('button', { name: 'View task' })).toHaveAttribute('aria-expanded', 'true');
  expect(detail).toHaveBeenCalledOnce();
});

it('shows an unmeasured usage sample as not measured rather than zero', async () => {
  browse('/active-sessions', (url) => url === '/api/tasks/a'
    ? Response.json({
      task: { state: 'running' }, pendingQuestion: null,
      sdkUsage: { observedAt: '2026-11-28T00:00:00.000Z', nanoAiu: null, premiumRequests: null },
    })
    : Response.json({
      repositories: [{ id: 'r1', name: 'Factory', provider: 'github' }],
      sessions: [{ repoId: 'r1', workItemKey: '3', sessionId: 'a', owner: { kind: 'task', taskId: 'a' }, title: 'Review', state: 'running', issueUrl: null }],
    }));
  await press('View task');
  await vi.waitFor(() => expect(target.textContent).toContain('AI credits not measured'));
  expect(target.textContent).toContain('premium requests not measured');
  expect(target.textContent).not.toMatch(/\b0 (AI credits|premium requests)/);
});

it('formats singular AI credit and premium request usage without raw pluralization', async () => {
  const cloud = vi.fn()
    .mockReturnValueOnce(Response.json({ state: 'completed', usage: { unit: 'ai_credits', amount: 1 } }))
    .mockReturnValueOnce(Response.json({ state: 'completed', usage: { unit: 'premium_requests', amount: 1 } }));
  browse('/active-sessions', (url) => {
    if (url === '/api/tasks/a/cloud-status') return cloud() as Response;
    if (url === '/api/tasks/a') return Response.json({
      task: { state: 'running' }, pendingQuestion: null, cloudStatusAvailable: true,
      sdkUsage: { observedAt: '2026-11-28T00:00:00.000Z', nanoAiu: 1_000_000_000, premiumRequests: 1 },
    });
    return Response.json({
      repositories: [{ id: 'r1', name: 'Factory', provider: 'github' }],
      sessions: [{ repoId: 'r1', workItemKey: '3', sessionId: 'a', owner: { kind: 'task', taskId: 'a' }, title: 'Review', state: 'running', issueUrl: null }],
    });
  });
  await press('View task');
  await vi.waitFor(() => {
    expect(target.textContent).toContain('1 AI credit;');
    expect(target.textContent).toContain('1 premium request.');
  });
  await press('Check GitHub status');
  await vi.waitFor(() => expect(target.textContent).toContain('GitHub-reported usage: 1 AI credit'));
  expect(target.textContent).not.toContain('1 AI credits');
  await press('Check GitHub status');
  await vi.waitFor(() => expect(target.textContent).toContain('GitHub-reported usage: 1 premium request'));
  expect(target.textContent).not.toContain('1 premium requests');
});

it('shows a task state it does not know as Unknown state', async () => {
  browse('/active-sessions', (url) => url === '/api/tasks/a'
    ? Response.json({ task: { state: 'archiving' }, pendingQuestion: null })
    : Response.json({
      repositories: [{ id: 'r1', name: 'Factory', provider: 'github' }],
      sessions: [{ repoId: 'r1', workItemKey: '3', sessionId: 'a', owner: { kind: 'task', taskId: 'a' }, title: 'Review', state: 'running', issueUrl: null }],
    }));
  await press('View task');
  await vi.waitFor(() => expect(target.textContent).toContain('State Unknown state'));
  expect(chips(row('Review'))).toEqual([['Running', 'working'], ['Unknown state', 'unknown']]);
  expect(target.innerHTML).not.toContain('archiving');
});

it('reads a GitHub status it does not know as Unknown state', async () => {
  browse('/active-sessions', (url) => {
    if (url === '/api/tasks/a/cloud-status') return Response.json({ state: 'archived' });
    if (url === '/api/tasks/a') return Response.json({ task: { state: 'running' }, pendingQuestion: null, cloudStatusAvailable: true });
    return Response.json({
      repositories: [{ id: 'r1', name: 'Factory', provider: 'github' }],
      sessions: [{ repoId: 'r1', workItemKey: '3', sessionId: 'a', owner: { kind: 'task', taskId: 'a' }, title: 'Review', state: 'running', issueUrl: null }],
    });
  });
  await press('View task');
  await press('Check GitHub status');
  await vi.waitFor(() => expect(target.textContent).toContain('GitHub status: Unknown state'));
  expect(target.innerHTML).not.toContain('archived');
});

it('cannot restore a late summary after a detail read reports unverified access', async () => {
    const pending = Promise.withResolvers<Response>();
    const summary = { repositories: [], sessions: [
      { repoId: 'r1', title: 'Private session', sessionId: 'a', owner: { kind: 'task', taskId: 'a' }, workItemKey: '7', state: 'running', issueUrl: null },
    ] };
    let reads = 0;
    browse('/active-sessions', (url) => url === '/api/tasks/a'
      ? Response.json({ code: 'ACCESS_UNVERIFIED' }, { status: 503 })
      : reads++ === 0 ? Response.json(summary) : pending.promise);
    await vi.waitFor(() => expect(target.textContent).toContain('Private session'));
    await press('Refresh');
    await press('View task');
    await vi.waitFor(() => expect(target.textContent).toContain('Check access from the repository picker.'));
    pending.resolve(Response.json(summary));
    await pending.promise;
    await tick();
    expect(target.textContent).not.toContain('Private session');
  });

it('resolves scope labels from repositories, unchecked entries, or raw scope id and refreshes on access check', async () => {
  const payload = {
    repositories: [{ id: 'r1', name: 'Factory', provider: 'github' }],
    unchecked: [{ id: 'r2', connectionId: 'c2', name: 'HiddenRepo', provider: 'github' }],
    sessions: [],
  };
  let fetches = 0;
  const checkAccess = vi.fn(async () => {});

  browse('/active-sessions', () => { fetches += 1; return Response.json(payload); }, { scope: 'r1', scopeName: null });
  await expect.element(page.getByText('Factory only', { exact: true })).toBeVisible();
  await unmount(app!);

  browse('/active-sessions', () => { fetches += 1; return Response.json(payload); }, { scope: 'r2', scopeName: null, checkAccess });
  await expect.element(page.getByText('HiddenRepo only', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Check access' }).click();
  await vi.waitFor(() => expect(fetches).toBe(3));
  await unmount(app!);

  browse('/active-sessions', () => Response.json(payload), { scope: 'r-unknown', scopeName: null });
  await expect.element(page.getByText('r-unknown only', { exact: true })).toBeVisible();
});

it('ignores a stale record-outcome completion when the task panel closes in flight', async () => {
  const pendingRecord = Promise.withResolvers<Response>();
  const postStarted = Promise.withResolvers<void>();
  browse('/active-sessions', (url, init) => {
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/tasks/a/record-cloud-outcome' && init?.method === 'POST') {
      postStarted.resolve();
      return pendingRecord.promise;
    }
    if (url === '/api/tasks/a/cloud-status') return Response.json({ state: 'completed', recordableOutcome: 'completed' });
    if (url === '/api/tasks/a') return Response.json({ task: { state: 'running' }, pendingQuestion: null, cloudStatusAvailable: true });
    return Response.json({
      repositories: [{ id: 'r1', name: 'Factory', provider: 'github' }],
      sessions: [{ repoId: 'r1', workItemKey: '3', sessionId: 'a', owner: { kind: 'task', taskId: 'a' }, title: 'Review', state: 'running', issueUrl: null }],
    });
  });
  await press('View task');
  await press('Check GitHub status');
  await press('Record outcome');
  await postStarted.promise;
  // Close the task detail panel while POST /record-cloud-outcome is still pending.
  await press('View task');
  pendingRecord.resolve(Response.json({ recorded: true }));
  await pendingRecord.promise;
  await tick();
  expect(target.querySelector('.inset')).toBeNull();
});
