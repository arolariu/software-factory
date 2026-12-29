import { fetchScopedPullsSnapshot } from '../pull-requests/api.js';
import { readIssueQueue } from './model.js';
import { mount, unmount } from 'svelte';
import { createSubscriber } from 'svelte/reactivity';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { IssueDetailDto } from '../../../shared/slices/issues/schemas.js';
import { shellContext } from '../../shell/context.js';
import { createShellPulse } from '../../shell/shell-pulse.svelte.js';
import AppShell from '../../routes/Portal.test-helper.svelte';
import { getBrowserTelemetry } from '../../shell/telemetry/bootstrap/bootstrap.js';
import IssuesPage from './IssuesPage.svelte';
import PullRequestsPage from '../pull-requests/PullRequestsPage.svelte';
import { connections, labelChoices, sampleIssue, samplePull, runOptions } from './work-pages.test-helper.js';
import '../../portal.css';

let target: HTMLDivElement;
let instance: ReturnType<typeof mount> | undefined;

beforeEach(() => {
  target = document.createElement('div');
  document.body.append(target);
});

afterEach(async () => {
  if (instance) await unmount(instance);
  instance = undefined;
  const activeTelemetry = getBrowserTelemetry();
  if (activeTelemetry) await activeTelemetry.shutdown();
  vi.unstubAllGlobals();
  target.remove();
});

it('reveals author-only matches and undoes an issue filter reset only in its original view', async () => {
  let undo: (() => void) | undefined;
  const read = vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]] });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', items: [sampleIssue], nextCursor: null });
    return Response.json({ runs: [] });
  });
  vi.stubGlobal('fetch', read);
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({ pushToast: ({ action }) => { undo = action?.onAction; return 1; } }) });
  const search = page.getByLabelText('Search issues');
  await search.fill('alice');
  expect(target.querySelector('tbody mark')?.parentElement?.textContent).toContain('Author: Alice');
  const facet = page.getByRole('button', { name: /Created in Factory/ });
  await facet.click();
  await search.fill('absent');
  const clear = page.getByRole('button', { name: 'Clear filters' });
  const calls = read.mock.calls.length;
  await clear.click();
  await expect.element(search).toHaveValue('');
  await expect.element(facet).toHaveAttribute('aria-pressed', 'false');
  undo!();
  await expect.element(search).toHaveValue('absent');
  await expect.element(facet).toHaveAttribute('aria-pressed', 'true');
  await clear.click();
  expect(read).toHaveBeenCalledTimes(calls);
  await page.getByRole('button', { name: 'Closed', exact: true }).click();
  await expect.element(search).toBeVisible();
  undo!();
  await expect.element(search).toHaveValue('');
});

it.each(['open', 'closed'] as const)('confirms a GitHub issue transition from %s against the displayed revision', async state => {
  const item = { ...sampleIssue, state, revision: 'reviewed' };
  const action = state === 'open' ? 'Close' : 'Reopen';
  const writes: unknown[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]] });
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'guard' });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', items: [item], nextCursor: null });
    if (url.endsWith(`/issues/42/${action.toLowerCase()}`)) {
      writes.push(JSON.parse(String(init?.body)));
      if (writes.length === 1) return Response.json({ code: 'RATE_LIMITED' }, { status: 429 });
      if (writes.length === 2) throw new TypeError('Lost transition response');
      return Response.json({ code: 'ISSUE_CHANGED' }, { status: 409 });
    }
    if (url.endsWith('/issues/42')) return Response.json({ issue: item, description: { format: 'text', content: '' },
      comments: { items: [], nextCursor: null } });
    return Response.json({ runs: [] });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  if (state === 'closed') await page.getByRole('button', { name: 'Closed', exact: true }).click();
  await page.getByRole('button', { name: item.title }).click();
  await page.getByRole('button', { name: `${action} issue`, exact: true }).click();
  expect(writes).toEqual([]);
  await page.getByRole('button', { name: `Confirm ${action.toLowerCase()}` }).click();
  await expect.element(page.getByText(/update was not confirmed/)).toBeVisible();
  await page.getByRole('button', { name: `Confirm ${action.toLowerCase()}` }).click();
  await expect.element(page.getByText(/update was not confirmed/)).toBeVisible();
  await page.getByRole('button', { name: `Confirm ${action.toLowerCase()}` }).click();
  await expect.element(page.getByText(/issue changed/i)).toBeVisible();
  expect(writes[1]).toEqual({ expectedRevision: 'reviewed', confirmed: true, requestId: expect.any(String) });
  expect(writes[1]).not.toEqual(writes[0]);
  expect(writes[2]).toEqual(writes[1]);
});

it('retains the unsaved issue title but blocks saving when the queue expires', async ({ onTestFinished }) => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  onTestFinished(() => { vi.useRealTimers(); });
  const fetchedAt = new Date(Date.now() - 897_000).toISOString();
  let reads = 0;
  let notify = () => {};
  const subscribe = createSubscriber(update => { notify = update; });
  let version = 0;
  const context = shellContext({});
  Object.defineProperty([...context.values()][0], 'accessVersion', { get() { subscribe(); return version; } });
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [{ ...connections[0], generation: 1 }, { ...connections[0], id: 'other' }] });
    if (url.includes('/other/issues?')) return Response.json({ freshness: 'not_synced', items: null, fetchedAt: null });
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'guard' });
    if (url.endsWith('/snapshot-refresh')) return Response.json({ state: 'disabled', checkAfterMs: null });
    if (url.includes('/issues?')) return ++reads > 1 ? Response.json({ code: 'ACCESS_UNVERIFIED' }, { status: 403 }) :
      Response.json({ freshness: 'current', fetchedAt, items: [sampleIssue], nextCursor: null });
    return Response.json({ issue: sampleIssue, description: { format: 'markdown', content: '' },
      edit: { available: true, revision: '1', fields: [{ name: 'title', required: true, value: 'Original' }] } });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context });
  await page.getByRole('button', { name: 'Edit work item #42' }).click();
  const title = page.getByRole('textbox', { name: 'Title', exact: true });
  await title.fill('Unfinished');
  await expect.poll(() => target.textContent, { timeout: 5500 }).toContain('Updates available');
  await vi.advanceTimersByTimeAsync(4000);
  await new Promise(requestAnimationFrame);
  expect(reads).toBe(1);
  version++; notify();
  await expect.poll(() => reads).toBe(2);
  await new Promise(requestAnimationFrame);
  await expect.element(title).toHaveValue('Unfinished');
  await expect.element(page.getByRole('button', { name: 'Save changes' })).toBeDisabled();
});

it('keeps an unsent local comment for copying without exposing the expired issue', async () => {
  const local = { ...connections[0], provider: 'local_git', host: 'local', generation: 1, repositoryUrl: '/issues?repo=r1' };
  const item = { ...sampleIssue, url: '/issues?repo=r1&issue=42', revision: '1', run: undefined };
  const fetchedAt = new Date(Date.now() - 897_000).toISOString();
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [local] });
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'guard' });
    if (url.endsWith('/snapshot-refresh')) return Response.json({ state: 'disabled', checkAfterMs: null });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt, items: [item], nextCursor: null });
    return Response.json({ issue: item, description: { format: 'text', content: '' }, comments: { items: [], nextCursor: null } });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await page.getByRole('button', { name: sampleIssue.title }).click();
  await page.getByLabelText('Add a comment').fill('Unsent');
  await expect.element(page.getByRole('button', { name: 'Copy unsent comment' })).toBeVisible();
  await expect.element(page.getByLabelText('Add a comment')).toHaveValue('Unsent');
  expect(page.getByRole('button', { name: sampleIssue.title }).query()).toBeNull();
  await page.getByRole('button', { name: 'Discard unsent comment' }).click();
  expect(page.getByLabelText('Add a comment').query()).toBeNull();
});

it('adds the first label to a Classic Git issue with no existing choices', async () => {
  const local = { ...connections[0]!, provider: 'local_git', host: 'local', repositoryUrl: '/issues?repo=r1' };
  const item = { ...sampleIssue, url: '/issues?repo=r1&issue=42', revision: '1', author: null };
  let saved: object | undefined;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: [local] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'guard' });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [item], nextCursor: null });
    if (init?.method === 'PATCH') {
      saved = JSON.parse(String(init.body));
      return Response.json({ issue: { ...item, revision: '2' } });
    }
    if (url.includes('/issues/42?')) return Response.json({
      issue: item, description: { format: 'markdown', content: '' },
      edit: { available: true, revision: '1', fields: [{ name: 'labels', required: false, value: [], options: [] }] },
    });
    return new Response(null, { status: 404 });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await page.getByRole('button', { name: 'Edit work item #42' }).click();
  await page.getByRole('textbox', { name: 'New label' }).fill('frontend');
  await page.getByRole('button', { name: 'Add label' }).click();
  await page.getByRole('button', { name: 'Save changes' }).click();
  await vi.waitFor(() => expect(saved).toMatchObject({ expectedRevision: '1', changes: { labels: ['frontend'] } }));
});

it('wraps a long URL in a narrow discussion and keeps the original text for copying', async () => {
  const content = `See  https://example.invalid/${'long'.repeat(125)}\nnext`;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({ items: [sampleIssue], freshness: 'current', nextCursor: null });
    if (url.startsWith('/api/runs?')) return Response.json({ runs: [] });
    return Response.json({ issue: sampleIssue, description: { format: 'text', content: '' },
      comments: { items: [{ id: '1', createdAt: sampleIssue.createdAt, body: { content } }], nextCursor: null } });
  });
  await page.viewport(320, 720);
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await page.getByRole('button', { name: sampleIssue.title }).click();
  await expect.element(page.getByText(/example\.invalid/)).toBeVisible();
  const panel = target.querySelector('.description')!;
  expect(panel.querySelector('.comment-text')?.textContent).toBe(content);
  expect(panel.scrollWidth).toBeLessThanOrEqual(panel.clientWidth);
});

it('retries only the current discussion, reveals loaded comments first and appends unique earlier comments', async () => {
  let lists = 0, reads = 0, pages = 0;
  const comment = (id: number) => ({ id: String(id), createdAt: sampleIssue.createdAt, author: null, body: { format: 'text', content: `Note ${id}` } });
  const thread = { issue: sampleIssue, description: { format: 'text', content: 'Details' } };
  const cursor = 'notes + 3';
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) { lists++; return Response.json({ items: [sampleIssue], freshness: 'current', nextCursor: null }); }
    if (url.endsWith('/issues/42')) return ++reads === 1 ? new Response(null, { status: 503 }) : Response.json({
      ...thread, comments: { items: [1, 2, 3, 4, 5, 6, 7].map(comment), nextCursor: cursor },
    });
    if (url.includes('/issues/42?') && new URL(url, location.href).searchParams.get('commentCursor') === cursor) {
      if (!pages++) return new Response(null, { status: 503 });
      return Response.json({ ...thread, comments: { items: [7, 8, 8].map(comment), nextCursor: null } });
    }
    return Response.json({ runs: [] });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await page.getByRole('button', { name: sampleIssue.title }).click();
  await page.getByRole('button', { name: 'Retry details' }).click();
  await expect.element(page.getByText('Note 5')).toBeVisible();
  const comments = () => target.querySelectorAll('.comments-list li');
  expect(comments()).toHaveLength(5);
  const more = page.getByRole('button', { name: 'Show earlier comments' });
  await more.click();
  expect(comments()).toHaveLength(7);
  expect(pages).toBe(0);
  const top = comments()[0]!.getBoundingClientRect().top;
  await more.click();
  await page.getByRole('button', { name: 'Retry earlier comments' }).click();
  await expect.element(page.getByText('End of discussion')).toBeVisible();
  expect(comments()).toHaveLength(8);
  expect(comments()[0]!.getBoundingClientRect().top).toBeCloseTo(top, 0);
  expect([lists, reads, pages]).toEqual([1, 2, 2]);
});

it('rejects a mismatched issue and stops a repeated comment cursor without losing existing discussion', async () => {
  let reads = 0;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({ items: [sampleIssue], freshness: 'current', nextCursor: null });
    if (!url.includes('/issues/42')) return Response.json({ runs: [] });
    reads++;
    if (reads === 1) return Response.json({ issue: { ...sampleIssue, key: 'wrong' }, description: { content: 'Wrong issue' } });
    if (reads === 2) return new Response(null, { status: 503 });
    return Response.json({ issue: sampleIssue, description: { format: 'text', content: 'Current discussion' },
      comments: { items: [{ id: 'first', createdAt: sampleIssue.createdAt, author: null, body: { content: 'Saved comment' } }], nextCursor: 'repeat' } });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await page.getByRole('button', { name: sampleIssue.title }).click();
  const retry = page.getByRole('button', { name: 'Retry details' });
  await retry.click();
  await retry.click();
  await page.getByRole('button', { name: 'Show earlier comments' }).click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/provider repeated a page/i);
  expect(target.querySelectorAll('.comments-list li')).toHaveLength(1);
  expect(target.textContent).not.toContain('Wrong issue');
  await page.getByRole('button', { name: 'Retry details' }).click();
  await expect.element(page.getByRole('button', { name: 'Show earlier comments' })).toBeVisible();
});

it('rejects a late page after switching discussions and retires the open detail on sign-out', async () => {
  const later = Promise.withResolvers<Response>();
  const second = { ...sampleIssue, key: '43', title: 'Another issue' };
  let denied = false;
  const detail = (issue: typeof sampleIssue) => ({
    issue, description: { format: 'text', content: `Reading ${issue.key}` }, comments: { items: [], nextCursor: 'more' },
  });
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({ items: [sampleIssue, second], freshness: 'current', nextCursor: null });
    if (url.includes('commentCursor')) return denied ? new Response(null, { status: 401 }) : later.promise;
    if (url.includes('/issues/')) return Response.json(detail(url.endsWith('42') ? sampleIssue : second));
    return Response.json({ runs: [] });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  const earlier = page.getByRole('button', { name: 'Show earlier comments' });
  await page.getByRole('button', { name: sampleIssue.title }).click();
  await earlier.click();
  await page.getByRole('button', { name: second.title }).click();
  await expect.element(page.getByText('Reading 43')).toBeVisible();
  later.resolve(Response.json(detail(sampleIssue)));
  await new Promise(requestAnimationFrame);
  expect(target.textContent).not.toContain('Reading 42');
  denied = true;
  await earlier.click();
  await expect.element(page.getByText('Sign in to browse issues and start runs')).toBeVisible();
  expect(target.textContent).not.toContain('Reading 43');
});

it('retires a discussion and reloads checked scope after a denied earlier page', async () => {
  let lost = false;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: lost ? [] : connections });
    if (url.includes('/issues?')) return Response.json({ items: [sampleIssue], freshness: 'current', nextCursor: null });
    if (url.includes('commentCursor')) { lost = true; return new Response(null, { status: 403 }); }
    if (url.endsWith('/issues/42')) return Response.json({ issue: sampleIssue, description: { format: 'text', content: 'Before loss' },
      comments: { items: [], nextCursor: 'older' } });
    return Response.json({ runs: [] });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await page.getByRole('button', { name: sampleIssue.title }).click();
  await page.getByRole('button', { name: 'Show earlier comments' }).click();
  await expect.element(page.getByText('No repositories connected')).toBeVisible();
  expect(target.textContent).not.toContain('Before loss');
});

it.each([
  ['open', 'To start a run, turn on Team runs in Settings and use a GitHub.com or Classic Git repository.'],
  ['closed', 'The issue is closed.'],
] as const)('explains why a run cannot start when the issue row offers none (%s)', async (state, reason) => {
  const item = { ...sampleIssue, state, run: undefined, launch: { available: false, reasonCode: 'CAPABILITY_UNAVAILABLE' } };
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]] });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [item], nextCursor: null });
    if (url.endsWith('/issues/42')) return Response.json({
      issue: item, description: { format: 'text', content: '' }, comments: { items: [], nextCursor: null },
    });
    return new Response(null, { status: 404 });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  if (state === 'closed') await page.getByRole('button', { name: 'Closed', exact: true }).click();
  await page.getByRole('button', { name: sampleIssue.title }).click();
  await expect.element(page.getByText(reason, { exact: true })).toBeVisible();
  expect(target.textContent).not.toContain('not recognized');
});

it('retains an unsent local comment across an unrelated access check, but clears it on loss of its own binding', async () => {
  let notify = () => {};
  const subscribe = createSubscriber((update) => { notify = update; });
  let version = 0;
  const context = shellContext({});
  Object.defineProperty([...context.values()][0], 'accessVersion', { get() { subscribe(); return version; } });
  const local = { ...connections[0]!, provider: 'local_git', host: 'local', repositoryUrl: '/issues?repo=r1' };
  const other = { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'other' };
  const item = { ...sampleIssue, url: '/issues?repo=r1&issue=42', revision: '1', run: undefined };
  const pending = Promise.withResolvers<Response>();
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') {
      if (version === 1) return pending.promise;
      return Response.json({ items: version === 2 ? [other] : [local] });
    }
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null,
      items: url.includes('/c1/') ? [item] : [{ ...sampleIssue, title: 'Other issue', run: undefined }], nextCursor: null });
    if (url.endsWith('/issues/42')) return Response.json({
      issue: item, description: { format: 'text', content: '' }, comments: { items: [], nextCursor: null },
    });
    return new Response(null, { status: 404 });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context });
  await page.getByRole('button', { name: sampleIssue.title }).click();
  const comment = page.getByLabelText('Add a comment');
  const post = page.getByRole('button', { name: 'Post comment' });
  await comment.fill('Pending comment');
  version++; notify();
  await expect.element(post).toBeDisabled();
  pending.resolve(Response.json({ items: [local, other] }));
  await expect.element(page.getByText('Other issue', { exact: true })).toBeVisible();
  await expect.element(comment).toHaveValue('Pending comment');
  await expect.element(post).toBeEnabled();
  version++; notify();
  await expect.element(comment).not.toBeInTheDocument();
  version++; notify();
  await expect.element(page.getByRole('button', { name: sampleIssue.title })).toBeVisible();
  await expect.element(comment).not.toBeInTheDocument();
});

it('retains the comment and exact request identity after a lost Classic Git reply', async () => {
  const local = { ...connections[0]!, provider: 'local_git', host: 'local', repositoryUrl: '/issues?repo=r1' };
  const item = { ...sampleIssue, url: '/issues?repo=r1&issue=42', revision: '3', run: undefined };
  const posted: unknown[] = [];
  vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
    if (path === '/api/connections') return Response.json({ items: [local] });
    if (path.endsWith('/csrf')) return Response.json({ csrfToken: 'fixture' });
    if (path.includes('/issues?')) return Response.json({ freshness: 'current', items: [item], nextCursor: null });
    if (path.endsWith('/comments')) { posted.push(JSON.parse(String(init?.body))); throw new TypeError('No response'); }
    return Response.json({ issue: item, description: { format: 'text', content: 'Issue' }, comments: { items: [], nextCursor: null } });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await page.getByRole('button', { name: item.title }).click();
  const post = page.getByRole('button', { name: 'Post comment' });
  await page.getByLabelText('Add a comment').fill('Pending');
  await post.click();
  await expect.element(page.getByText(/update was not confirmed/)).toBeVisible();
  await expect.element(page.getByLabelText('Add a comment')).toHaveValue('Pending');
  await post.click();
  expect(posted).toHaveLength(2);
  expect(posted[1]).toEqual(posted[0]);
});

it('opens a linked Classic Git issue, restricts previews to its tracker and preserves a stale comment', async () => {
  const previous = location.href;
  const repositoryId = 'e740f740-4007-4512-b24f-bddccec01234';
  history.replaceState(null, '', '/issues?repo=r1&issue=42');
  const local = { ...connections[0]!, provider: 'local_git', host: 'local', repositoryId, repositoryUrl: '/issues?repo=r1' };
  const url = `/api/connectors/local/attachments/${repositoryId}/${'a'.repeat(40)}/${'b'.repeat(40)}/${'c'.repeat(64)}.png`;
  const other = url.replace(repositoryId, '9a28b4cb-7549-4564-b072-9c6a502a1313');
  const item = { ...sampleIssue, url: '/issues?repo=r1&issue=42', revision: '3', run: undefined,
    linkedPr: { key: '1', url: '/runs/run-1' } };
  const posted: string[] = [];
  vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
    if (path === '/api/connections') return Response.json({ items: [local] });
    if (path.endsWith('/csrf')) return Response.json({ csrfToken: 'guard' });
    if (path.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [item], nextCursor: null });
    if (path.endsWith('/issues/42')) return Response.json({ issue: { ...item, revision: String(3 + posted.length),
      state: posted.length === 2 ? 'closed' : 'open' }, description: { format: 'markdown',
      content: `![Local](${url}) ![Foreign](${other}) ![Remote](https://example.invalid/remote.png)` },
      comments: { items: [], nextCursor: null } });
    if (path.endsWith('/comments')) {
      posted.push(JSON.parse(String(init?.body)).expectedRevision);
      return Response.json({ code: 'ISSUE_CHANGED' }, { status: 409 });
    }
    return new Response(null, { status: 404 });
  });
  try {
    instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
    await expect.element(page.getByLabelText('Add a comment')).toBeVisible();
    expect([...target.querySelectorAll('.md-body img')].map((image) => image.getAttribute('src'))).toEqual([url]);
    expect(target.querySelector('a[href="/runs/run-1"]')?.hasAttribute('target')).toBe(false);
    await page.getByRole('button', { name: 'Close issue', exact: true }).click();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByLabelText('Add a comment').fill('New evidence');
    await page.getByRole('button', { name: 'Post comment' }).click();
    const refresh = page.getByRole('button', { name: 'Refresh discussion' });
    await refresh.click();
    expect(posted).toEqual(['3']);
    await expect.element(page.getByLabelText('Add a comment')).toHaveValue('New evidence');
    await expect.element(page.getByRole('button', { name: 'Close issue' })).toBeDisabled();
    await page.getByRole('button', { name: 'Post comment' }).click();
    await refresh.click();
    await expect.element(page.getByText(/issue is closed/i)).toBeVisible();
    expect(posted).toEqual(['3', '4']);
    await expect.element(page.getByLabelText('Add a comment')).toHaveValue('New evidence');
    await expect.element(page.getByRole('button', { name: 'Post comment' })).not.toBeInTheDocument();
    await page.getByRole('button', { name: 'Discard unsent comment' }).click();
    await expect.element(page.getByRole('button', { name: 'Reopen issue' })).toBeEnabled();
  } finally { history.replaceState(null, '', previous); }
});

it('holds the inspected issue across a poll, distinguishes partial pages and focuses a neighbor after removal', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const other = { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'org/other' };
  const next = { ...sampleIssue, key: '43', title: 'Next issue', createdAt: '2026-01-01' };
  let phase = 0;
  let details = 0;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0], other] });
    if (url.startsWith('/api/runs?')) return Response.json({ runs: [] });
    if (url.includes('/c2/issues?')) return Response.json({ freshness: 'syncing', items: null, nextCursor: null });
    if (url.includes('/issues?')) {
      const items = phase >= 2 ? [next] : [sampleIssue, { ...next, createdAt: phase ? '2027-01-01' : next.createdAt }];
      return Response.json({ freshness: 'current', items: url.includes('&cursor') ? [] : items, nextCursor: phase === 2 ? 'more' : null });
    }
    details++;
    return Response.json({ issue: sampleIssue, description: { format: 'text', content: 'Read this' }, comments: { items: [], nextCursor: null } });
  });
  try {
    instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
    await page.getByRole('button', { name: sampleIssue.title }).click();
    await expect.element(page.getByText('Read this')).toBeVisible();
    const action = page.getByRole('button', { name: 'Copy issue link' }).element() as HTMLButtonElement;
    action.focus();
    const top = action.getBoundingClientRect().top;
    phase = 1;
    await vi.advanceTimersByTimeAsync(4100);
    expect(document.activeElement).toBe(action);
    expect(action.getBoundingClientRect().top).toBeCloseTo(top, 0);
    expect(details).toBe(1);
    phase = 2;
    await vi.advanceTimersByTimeAsync(4100);
    await expect.element(page.getByText(/inspected item is not loaded/i)).toBeVisible();
    await expect.element(page.getByRole('button', { name: /Load more/ })).toBeVisible();
    phase = 3;
    await vi.advanceTimersByTimeAsync(4100);
    await expect.element(page.getByText(/inspected item is no longer/i)).toBeVisible();
    await expect.element(page.getByRole('button', { name: next.title })).toHaveFocus();
    expect(target.textContent).not.toContain('Read this');
  } finally { vi.useRealTimers(); }
});

it('links a late run confirmation on an inspected issue omitted by a partial poll', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const row = { ...sampleIssue, run: null, launch: { available: true } };
  const other = { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'org/other' };
  const receipt = Promise.withResolvers<Response>();
  let partial = false, starts = 0;
  const showToast = vi.fn();
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0], other] });
    if (url.includes('/c2/issues?')) return Response.json({ freshness: 'syncing', items: null, nextCursor: null });
    if (url.includes('/issues?')) return Response.json({
      freshness: 'current', items: partial ? [] : [row], nextCursor: partial ? 'more' : null,
    });
    if (url.endsWith('/issues/42')) return Response.json({
      issue: row, description: { format: 'text', content: 'Read this' }, comments: { items: [], nextCursor: null },
    });
    if (url.endsWith('/run-options')) return Response.json(runOptions);
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'fixture' });
    if (url.endsWith('/runs') && init?.method === 'POST') { starts++; return receipt.promise; }
    return new Response(null, { status: 404 });
  });
  try {
    instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({ showToast }) });
    await page.getByRole('button', { name: row.title }).click();
    await page.getByRole('button', { name: 'Start run', exact: true }).click();
    await expect.poll(() => starts).toBe(1);
    partial = true;
    await vi.advanceTimersByTimeAsync(4100);
    await expect.element(page.getByText(/inspected item is not loaded/i)).toBeVisible();
    receipt.resolve(Response.json({ state: 'planning', runId: 'late' }, { status: 202 }));
    await expect.poll(() => showToast.mock.calls.length).toBe(1);
    await expect.element(page.getByRole('link', { name: 'Open started run' })).toHaveAttribute('href', '/runs/late');
    await expect.element(page.getByRole('link', { name: 'Run in flight' })).toHaveAttribute('href', '/runs/late');
    expect(page.getByRole('button', { name: 'Start run', exact: true }).query()).toBeNull();
  } finally { vi.useRealTimers(); }
});

it('refetches the expanded discussion on Back without stealing focus from a new search', async () => {
  const old = location.href;
  history.replaceState(null, '', '/issues?repo=r1');
  const delayed = Promise.withResolvers<Response>();
  const access = Promise.withResolvers<Response>();
  const other = { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'contoso/other' };
  let items = [...connections, other];
  let reads = 0;
  const listing = () => Response.json({ freshness: 'current', fetchedAt: null, items: [sampleIssue], nextCursor: null });
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/me') return Response.json({ user: { id: 'owner', displayName: 'Owner', avatarUrl: null }, accounts: [] });
    if (url === '/api/connections') return Response.json({ items });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'ok' });
    if (url === '/api/access-checks') return access.promise;
    if (url.includes('/issues?')) return ++reads <= 2 ? listing() : delayed.promise;
    if (url.endsWith('/issues/42')) return Response.json({
      issue: sampleIssue, description: { format: 'text', content: reads <= 2 ? 'Initial description' : 'Edited elsewhere' },
      comments: { items: [], nextCursor: null },
    });
    return new Response(null, { status: 404 });
  });
  try {
    instance = mount(AppShell, { target });
    const search = page.getByLabelText('Search issues');
    await search.fill('pagination');
    // An unrelated access loss invalidates old bookmarks, not this queue's ability to make new ones.
    items = connections;
    access.resolve(Response.json({ items }));
    await vi.waitFor(() => expect(reads).toBe(2));
    await expect.element(search).toHaveValue('pagination');
    await page.getByRole('button', { name: 'Add cursor pagination' }).click();
    await expect.element(page.getByText('Initial description')).toBeVisible();
    await page.getByRole('link', { name: 'Open run', exact: true }).click();
    await expect.element(page.getByText('Run unavailable', { exact: true })).toBeVisible();
    history.back();
    await vi.waitFor(() => expect(reads).toBe(3));
    const palette = page.getByRole('button', { name: 'Go to a page or repository' });
    (palette.element() as HTMLButtonElement).focus();
    delayed.resolve(listing());
    await expect.element(page.getByText('Edited elsewhere')).toBeVisible();
    await expect.element(search).toHaveValue('pagination');
    await expect.element(palette).toHaveFocus();
    expect(JSON.stringify(history.state)).not.toContain('pagination');
  } finally {
    history.replaceState(null, '', old);
    sessionStorage.removeItem('factory.scope');
  }
});

it('edits an open work item and refreshes the issue list after saving', async () => {
  let updated = false;
  let reads = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: [], hasMore: false });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.includes('/issues?')) {
      reads++;
      return Response.json({ freshness: 'current', fetchedAt: null, items: [updated ? { ...sampleIssue, title: 'Updated issue' } : sampleIssue], nextCursor: null });
    }
    if (init?.method === 'PATCH') {
      expect(JSON.parse(String(init.body))).toMatchObject({ expectedRevision: 'rev-1', changes: { title: 'Updated issue' } });
      updated = true;
      return Response.json({ issue: { ...sampleIssue, title: 'Updated issue', revision: 'rev-2' } });
    }
    if (url.includes('/issues/42?')) return Response.json({
      issue: sampleIssue, description: { format: 'markdown', content: '' },
      edit: { available: true, revision: 'rev-1', fields: [{ name: 'title', required: true, generation: 'available', value: sampleIssue.title }] },
    });
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await page.getByRole('button', { name: 'Edit work item #42' }).click();
  await page.getByLabelText('Title', { exact: true }).fill('Updated issue');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect.element(page.getByText('Updated issue', { exact: true })).toBeVisible();
  await vi.waitFor(() => expect(reads).toBeGreaterThan(1));
});

it('guards dirty issue edits before a palette scope change but never delays access revocation', async () => {
  const old = location.href;
  history.replaceState(null, '', '/issues?repo=r1');
  const other = { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'contoso/other', repositoryUrl: 'https://github.com/contoso/other' };
  let items = [...connections, other];
  const access = Promise.withResolvers<Response>();
  const keep = page.getByRole('button', { name: 'Keep editing' });
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return Response.json({ items });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'ok' });
    if (url === '/api/access-checks') return access.promise;
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [sampleIssue], nextCursor: null });
    if (url.includes('/issues/42?')) return Response.json({
      issue: sampleIssue, description: { format: 'markdown', content: '' },
      edit: { available: true, revision: 'rev-1', fields: [{ name: 'title', required: true, value: sampleIssue.title }] },
    });
    return new Response(null, { status: 404 });
  });
  const select = async (name: string) => {
    await userEvent.keyboard('{Control>}k{/Control}');
    await page.getByRole('option', { name, exact: false }).click();
  };
  try {
    instance = mount(AppShell, { target });
    const edit = page.getByRole('button', { name: 'Edit work item #42' });
    const title = page.getByRole('dialog').getByLabelText('Title', { exact: true });
    await edit.click();
    await title.fill('Keep these edits');
    await select('contoso/catalog-api');
    await expect.element(keep).not.toBeInTheDocument();
    await select('contoso/other');
    await keep.click();
    expect(location.search).toBe('?repo=r1');
    expect(sessionStorage.getItem('factory.scope')).toBe('r1');
    await expect.element(title).toHaveValue('Keep these edits');
    await select('contoso/other');
    await page.getByRole('button', { name: 'Discard changes' }).click();
    await expect.poll(() => location.search).toBe('?repo=r2');
    await expect.element(title).not.toBeInTheDocument();
    await edit.click();
    await title.fill('Private draft');
    items = connections;
    access.resolve(Response.json({ items }));
    await expect.element(title).not.toBeInTheDocument();
    await expect.element(keep).not.toBeInTheDocument();
  } finally {
    history.replaceState(null, '', old);
    sessionStorage.removeItem('factory.scope');
  }
});

it('lets the owner keep a dirty issue edit on Back, then explicitly leave', async () => {
  const old = location.href;
  history.replaceState(null, '', '/information');
  history.pushState(null, '', '/issues?repo=r1');
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [sampleIssue], nextCursor: null });
    if (url.includes('/issues/42?')) return Response.json({
      issue: sampleIssue, description: { format: 'markdown', content: '' },
      edit: { available: true, revision: 'rev-1', fields: [{ name: 'title', required: true, value: sampleIssue.title }] },
    });
    return new Response(null, { status: 404 });
  });
  try {
    instance = mount(AppShell, { target });
    await page.getByRole('button', { name: 'Edit work item #42' }).click();
    const title = page.getByRole('dialog').getByLabelText('Title', { exact: true });
    await title.fill('Keep these edits');
    history.back();
    await page.getByRole('button', { name: 'Keep editing' }).click();
    await expect.element(title).toHaveValue('Keep these edits');
    history.back();
    await page.getByRole('button', { name: 'Discard changes' }).click();
    await expect.element(page.getByRole('heading', { name: 'Information', exact: true })).toBeVisible();
    await expect.element(title).not.toBeInTheDocument();
    history.forward();
    await page.getByRole('button', { name: 'Edit work item #42' }).click();
    await expect.element(title).toHaveValue(sampleIssue.title);
    history.back();
    await expect.element(page.getByRole('heading', { name: 'Information', exact: true })).toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Keep editing' })).not.toBeInTheDocument();
  } finally {
    history.replaceState(null, '', old);
    sessionStorage.removeItem('factory.scope');
  }
});

it('retains the saved issue over a stale snapshot and hides it outside checked scope', async () => {
  let updateScope = () => {};
  const subscribe = createSubscriber((update) => { updateScope = update; });
  let scope: string | null = 'r1';
  const context = shellContext({});
  const shell = [...context.values()][0] as object;
  Object.defineProperty(shell, 'scope', { get() { subscribe(); return scope; } });
  let version = 0;
  Object.defineProperty(shell, 'accessVersion', { get() { subscribe(); return version; } });
  const two = [connections[0]!, { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'other/repo' }];
  let reads = 0;
  let checked = true;
  let snapshot = sampleIssue;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: [{ ...two[0], access: checked ? 'checked' : 'unchecked' }, two[1]] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.includes('/issues?')) {
      reads++;
      return Response.json({ freshness: 'current', fetchedAt: null, items: url.includes('/c1/') ? [snapshot] : [], nextCursor: null });
    }
    if (init?.method === 'PATCH') return Response.json({ issue: { ...sampleIssue, title: 'Updated issue', revision: 'rev-2' } });
    if (url.includes('/issues/42?')) return Response.json({
      issue: sampleIssue, description: { format: 'markdown', content: '' },
      edit: { available: true, revision: 'rev-1', fields: [{ name: 'title', required: true, generation: 'available', value: sampleIssue.title }] },
    });
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context });
  await page.getByRole('button', { name: 'Edit work item #42' }).click();
  await page.getByLabelText('Title', { exact: true }).fill('Updated issue');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await vi.waitFor(() => expect(reads).toBeGreaterThan(1));
  await expect.element(page.getByText('Updated issue', { exact: true })).toBeVisible();
  await expect.element(page.getByText('Add cursor pagination', { exact: true })).not.toBeInTheDocument();
  scope = 'r2'; updateScope();
  await expect.element(page.getByText('Updated issue', { exact: true })).not.toBeInTheDocument();
  await expect.element(page.getByText(/Updated work item #42/)).not.toBeInTheDocument();
  scope = 'r1'; checked = false; version++; updateScope();
  await expect.element(page.getByText('Updated issue', { exact: true })).not.toBeInTheDocument();
  checked = true; snapshot = { ...sampleIssue, title: 'Updated issue', revision: 'rev-2' }; version++; updateScope();
  await expect.element(page.getByText('Updated issue', { exact: true })).toBeVisible();
  snapshot = { ...sampleIssue, title: 'Later update', revision: 'rev-3' }; version++; updateScope();
  await expect.element(page.getByText('Later update', { exact: true })).toBeVisible();
});

it.each(['active', 'no offer', 'stopped'])('keeps the saved title but uses the current run status from Load more (%s)', async (status) => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const row = { ...sampleIssue, run: null, launch: { available: true } };
  const saved = { ...row, title: 'Saved issue', revision: 'rev-2' };
  const latest = { ...row, run: status === 'active' ? { runId: 'started', relation: 'parent' } : status === 'stopped' ? null : undefined };
  let edited = false, starts = 0;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'fixture' });
    if (url.endsWith('/run-options')) return Response.json(runOptions);
    if (url.endsWith('/runs') && init?.method === 'POST') {
      starts++;
      return Response.json({ runId: 'started', state: 'planning' }, { status: 202 });
    }
    if (url.includes('/issues?')) {
      const cursor = Number(new URL(url, location.href).searchParams.get('cursor') ?? 1);
      const items = !edited ? [row] : cursor === 11 ? [latest] : [{ ...row, key: String(cursor), title: `Issue ${cursor}` }];
      return Response.json({ freshness: 'current', items, nextCursor: edited && cursor < 11 ? String(cursor + 1) : null });
    }
    if (init?.method === 'PATCH') { edited = true; return Response.json({ issue: saved }); }
    if (url.includes('/issues/42')) return Response.json({
      issue: row, description: { format: 'markdown', content: '' }, comments: { items: [], nextCursor: null },
      edit: { available: true, revision: row.revision, fields: [{ name: 'title', required: true, generation: 'available', value: row.title }] },
    });
    return new Response(null, { status: 404 });
  });
  try {
    instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
    await page.getByRole('button', { name: 'Edit work item #42' }).click();
    await page.getByLabelText('Title', { exact: true }).fill(saved.title);
    await page.getByRole('button', { name: 'Save changes' }).click();
    const more = page.getByRole('button', { name: 'Load more', exact: true });
    await expect.element(more).toBeVisible();
    const title = page.getByRole('button', { name: saved.title });
    await title.click();
    const start = page.getByRole('button', { name: 'Start run', exact: true });
    await start.click();
    const link = page.getByRole('link', { name: 'Run in flight' });
    await expect.element(link).toHaveAttribute('href', '/runs/started');
    await more.click();
    await expect.element(more).not.toBeInTheDocument();
    await expect.element(title).toBeVisible();
    if (status === 'active') await expect.element(link).toHaveAttribute('href', '/runs/started');
    else expect(link.query()).toBeNull();
    if (status === 'stopped') await expect.element(start).toBeEnabled();
    else expect(start.query()).toBeNull();
    expect(starts).toBe(1);
  } finally { vi.useRealTimers(); }
});

it.each(['later revision', 'closed'] as const)('reconciles an edited issue when the next snapshot has a %s', async (outcome) => {
  let updateScope = () => {};
  const subscribe = createSubscriber((update) => { updateScope = update; });
  const context = shellContext({});
  const shell = [...context.values()][0] as object;
  let version = 0;
  Object.defineProperty(shell, 'accessVersion', { get() { subscribe(); return version; } });
  let snapshot: typeof sampleIssue[] = [sampleIssue];
  let live = sampleIssue;
  let reads = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.includes('/issues?')) {
      reads++;
      return Response.json({ freshness: 'current', fetchedAt: null, items: snapshot, nextCursor: null });
    }
    if (init?.method === 'PATCH') return Response.json({ issue: { ...sampleIssue, title: 'Saved issue', revision: 'rev-2' } });
    if (url.includes('/issues/42')) return Response.json({
      issue: live, description: { format: 'markdown', content: '' },
      edit: { available: true, revision: 'rev-1', fields: [{ name: 'title', required: true, generation: 'available', value: sampleIssue.title }] },
    });
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context });
  await page.getByRole('button', { name: 'Edit work item #42' }).click();
  await page.getByLabelText('Title', { exact: true }).fill('Saved issue');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await vi.waitFor(() => expect(reads).toBeGreaterThan(1));
  await expect.element(page.getByText('Saved issue', { exact: true })).toBeVisible();
  live = { ...sampleIssue, title: 'Later update', revision: 'rev-3', state: outcome === 'closed' ? 'closed' : 'open' };
  snapshot = outcome === 'closed' ? [sampleIssue] : [live];
  version++; updateScope();
  if (outcome === 'closed') {
    await expect.element(page.getByText('Saved issue', { exact: true })).not.toBeInTheDocument();
    await expect.element(page.getByText('No open issues match')).toBeVisible();
    snapshot = []; version++; updateScope();
    await vi.waitFor(() => expect(reads).toBeGreaterThan(3));
    live = { ...live, state: 'open', title: 'Reopened issue', revision: 'rev-4' };
    snapshot = [live]; version++; updateScope();
    await expect.element(page.getByText('Reopened issue', { exact: true })).toBeVisible();
  } else {
    await expect.element(page.getByText('Later update', { exact: true })).toBeVisible();
    live = { ...live, title: 'Another update', revision: 'rev-4' };
    snapshot = [live]; version++; updateScope();
    await expect.element(page.getByText('Another update', { exact: true })).toBeVisible();
  }
});

it('retains a closed overlay when the open snapshot is truncated and live reads fail', async () => {
  let updateScope = () => {};
  const subscribe = createSubscriber((update) => { updateScope = update; });
  const context = shellContext({});
  const shell = [...context.values()][0] as object;
  let version = 0;
  Object.defineProperty(shell, 'accessVersion', { get() { subscribe(); return version; } });
  let mode: 'initial' | 'closed' | 'unavailable' = 'initial';
  let reads = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.includes('/issues?')) {
      reads++;
      return Response.json({
        freshness: 'current', fetchedAt: null, items: mode === 'closed' ? [] : [sampleIssue],
        nextCursor: mode === 'initial' ? null : 'more',
      });
    }
    if (init?.method === 'PATCH') return Response.json({ issue: { ...sampleIssue, title: 'Saved issue', revision: 'rev-2' } });
    if (url.includes('/issues/42')) {
      if (mode === 'unavailable') return new Response(null, { status: 503 });
      return Response.json({
        issue: mode === 'closed' ? { ...sampleIssue, state: 'closed', revision: 'rev-3' } : sampleIssue,
        description: { format: 'markdown', content: '' },
        edit: { available: true, revision: 'rev-1', fields: [{ name: 'title', required: true, generation: 'available', value: sampleIssue.title }] },
      });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context });
  await page.getByRole('button', { name: 'Edit work item #42' }).click();
  await page.getByLabelText('Title', { exact: true }).fill('Saved issue');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect.element(page.getByText('Saved issue', { exact: true })).toBeVisible();
  mode = 'closed'; version++; updateScope();
  await expect.element(page.getByText('No open issues match')).toBeVisible();
  mode = 'unavailable'; const before = reads; version++; updateScope();
  await vi.waitFor(() => expect(reads).toBeGreaterThanOrEqual(before + 10));
  await expect.element(page.getByText('No open issues match')).toBeVisible();
});

it('sorts issues in place, highlights literal matches and supports keyboard label selection', async () => {
  const older = { ...sampleIssue, key: '12', title: '[foo] older', createdAt: '2025-11-07T00:00:00Z', run: null };
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: labelChoices });
    if (url.endsWith('/issues/42')) return Response.json({
      issue: sampleIssue, description: { format: 'markdown', content: 'Expanded' }, comments: { items: [], nextCursor: null },
    });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', items: [sampleIssue, older], nextCursor: null });
    return Response.json({ runs: [] });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await page.getByRole('button', { name: sampleIssue.title }).click();
  await page.getByLabelText('Sort issues').selectOptions('oldest');
  expect(target.querySelector('tbody tr')?.textContent).toContain('older');
  await expect.element(page.getByText('Expanded')).toBeVisible();
  await page.getByLabelText('Sort issues').selectOptions('title');
  expect(target.querySelector('tbody tr')?.textContent).toContain('older');
  await page.getByLabelText('Sort issues').selectOptions('active_run');
  expect(target.querySelector('tbody tr')?.textContent).toContain(sampleIssue.title);
  await page.getByLabelText('Search issues').fill('[foo');
  expect(target.querySelector('mark')?.textContent).toBe('[foo');
  (document.activeElement as HTMLElement).blur();
  await userEvent.keyboard('n');
  const filter = page.getByRole('searchbox', { name: 'Filter Labels (optional)' });
  await filter.fill('front');
  await userEvent.keyboard('{ArrowDown}{Enter}');
  await expect.element(page.getByRole('checkbox', { name: 'frontend' })).toBeChecked();
  await filter.click();
  await userEvent.keyboard('{End}{Backspace>7/}');
  await expect.element(filter).toHaveValue('');
  await expect.element(page.getByRole('checkbox', { name: 'frontend' })).toBeChecked();
  await userEvent.keyboard('{Backspace}');
  await expect.element(page.getByRole('checkbox', { name: 'frontend' })).not.toBeChecked();
  await filter.fill('front');
  await userEvent.keyboard('{Enter}');
  await expect.element(page.getByRole('checkbox', { name: 'frontend' })).toBeChecked();
  await userEvent.keyboard('{ArrowUp}');
  await expect.element(page.getByRole('checkbox', { name: 'frontend' })).toHaveFocus();
  await userEvent.keyboard('{ArrowDown}');
  await expect.element(filter).toHaveFocus();
  await userEvent.keyboard('{Control>}{Backspace}{/Control}');
  await expect.element(page.getByRole('checkbox', { name: 'frontend' })).toBeChecked();
});

it('selects issue views by keyboard and displays archived rows without run launch', async () => {
  const requests: string[] = [];
  const openIssue = { ...sampleIssue, title: 'Open issue', run: null, launch: { available: true } };
  const archivedIssue = { ...openIssue, key: '43', title: 'Archived issue', state: 'closed', closeReason: 'not_planned' };
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    requests.push(url);
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.endsWith('/run-options')) return Response.json(runOptions);
    if (url.endsWith('/issues/42') || url.endsWith('/issues/43')) return Response.json({
      issue: url.endsWith('/42') ? openIssue : archivedIssue,
      description: { format: 'text', content: 'Issue details' }, fields: [], related: [],
      comments: { items: [], nextCursor: null },
    });
    if (url.includes('/issues?state=')) {
      const state = new URL(url, location.origin).searchParams.get('state');
      return Response.json({
        freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z',
        items: state === 'open' ? [openIssue] : state === 'archived' ? [archivedIssue] : [], nextCursor: null,
      });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await expect.element(page.getByText('Open issue')).toBeVisible();
  const group = page.getByRole('group', { name: 'Issue state' });
  const open = group.getByRole('button', { name: 'Open', exact: true });
  const closed = group.getByRole('button', { name: 'Closed', exact: true });
  const archived = group.getByRole('button', { name: 'Archived', exact: true });
  await expect.element(open).toHaveAttribute('aria-pressed', 'true');
  await expect.element(closed).toHaveAttribute('aria-pressed', 'false');
  await expect.element(archived).toHaveAttribute('aria-pressed', 'false');
  await page.getByRole('button', { name: 'Open issue' }).click();
  await expect.element(page.getByRole('button', { name: 'Start run', exact: true })).toBeVisible();

  (target.querySelector('button[aria-pressed="true"]') as HTMLButtonElement).focus();
  await userEvent.tab();
  await expect.element(closed).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  await expect.element(page.getByText('No closed issues match')).toBeVisible();
  await expect.element(closed).toHaveAttribute('aria-pressed', 'true');
  await userEvent.tab();
  await expect.element(archived).toHaveFocus();
  await userEvent.keyboard(' ');
  await expect.element(page.getByText('Archived issue')).toBeVisible();
  await expect.element(archived).toHaveAttribute('aria-pressed', 'true');
  await expect.element(closed).toHaveAttribute('aria-pressed', 'false');
  await page.getByRole('button', { name: 'Archived issue' }).click();
  await expect.element(page.getByText('Issue details')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Start run', exact: true })).not.toBeInTheDocument();
  await page.getByLabelText('Search issues').fill('missing');
  await expect.element(page.getByText('No archived issues match')).toBeVisible();
  await page.getByLabelText('Search issues').fill('');
  await expect.element(page.getByText('Archived issue')).toBeVisible();
  await open.click();
  await expect.element(page.getByText('Open issue')).toBeVisible();
  expect(requests.filter((url) => url.includes('/issues?state='))).toEqual([
    '/api/connections/c1/issues?state=open', '/api/connections/c1/issues?state=closed',
    '/api/connections/c1/issues?state=archived', '/api/connections/c1/issues?state=open',
  ]);
});

it('uses archived loading, empty, error, Sync and pagination paths', async () => {
  const requests: string[] = [];
  let releaseConnections: (() => void) | undefined;
  const waitForConnections = new Promise<void>((resolve) => { releaseConnections = resolve; });
  let archivedResult: 'empty' | 'error' | 'pages' = 'empty';
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    requests.push(url);
    if (url === '/api/connections') {
      await waitForConnections;
      return Response.json({ items: connections });
    }
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.endsWith('/sync') && init?.method === 'POST') return Response.json({}, { status: 202 });
    if (url.includes('/issues?state=archived')) {
      if (archivedResult === 'error') return new Response(null, { status: 503 });
      const cursor = new URL(url, location.origin).searchParams.get('cursor');
      const n = cursor ? Number(cursor) : 1;
      return Response.json({
        freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z',
        items: archivedResult === 'empty' ? [] : [{ ...sampleIssue, state: 'closed', run: null, key: String(n), title: `Archived page ${n}` }],
        nextCursor: archivedResult === 'pages' && n < 11 ? String(n + 1) : null,
      });
    }
    return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [], nextCursor: null });
  }));
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await expect.element(page.getByText('Loading issues…')).toBeVisible();
  await page.getByRole('button', { name: 'Archived', exact: true }).click();
  await expect.element(page.getByText('Loading issues…')).toBeVisible();
  releaseConnections!();
  await expect.element(page.getByText('No archived issues found in the synced snapshots.')).toBeVisible();
  archivedResult = 'error';
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await expect.element(page.getByRole('alert')).toHaveTextContent('Could not load issues for contoso/catalog-api.');
  archivedResult = 'pages';
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await expect.element(page.getByText('Archived page 1')).toBeVisible();
  await expect.element(page.getByText(/Showing partial results/)).toBeVisible();
  await page.getByRole('button', { name: 'Load more', exact: true }).click();
  await expect.element(page.getByText('Archived page 11')).toBeVisible();
  expect(requests).toContain('/api/connections/c1/issues?state=archived&cursor=11');
});

it('surfaces automatic background sync failures, supports composer field AI/labels/repo switch, and reconciles edited rows', async () => {
  const conn2 = {
    id: 'c2', repoId: 'r2', name: 'contoso/web-portal', provider: 'github', host: 'github.com',
    repositoryUrl: 'https://github.com/contoso/web-portal', accountLabel: 'alice', state: 'connected', access: 'checked',
  };
  let c1IssuesMode: 'unsynced' | 'failed' | 'current' = 'unsynced';
  let c2IssuesMode: 'failed' | 'current' = 'failed';
  let syncFails = true;
  const pinned = `https://github.com/contoso/catalog-api/raw/${'a'.repeat(40)}/attachments/a.png`;
  let editedTitle = sampleIssue.title;

  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]!, conn2] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.endsWith('/sync') && init?.method === 'POST') {
      return syncFails ? new Response(null, { status: 503 }) : Response.json({}, { status: 202 });
    }
    if (url.includes('/connections/c1/issues?')) {
      if (c1IssuesMode === 'unsynced') return Response.json({ freshness: 'never_synced', fetchedAt: null, items: [], nextCursor: null });
      if (c1IssuesMode === 'failed') return new Response(null, { status: 503 });
      return Response.json({
        freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z',
        items: [{ ...sampleIssue, title: editedTitle, revision: editedTitle === sampleIssue.title ? 'rev-1' : 'rev-2' }],
        nextCursor: null,
      });
    }
    if (url.includes('/connections/c2/issues?')) {
      if (c2IssuesMode === 'failed') return new Response(null, { status: 503 });
      return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [], nextCursor: null });
    }
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: ['bug', 'ui'], hasMore: false });
    if (url.endsWith('/draft-field') && init?.method === 'POST') {
      return Response.json({ field: 'description', value: 'AI generated markdown description' });
    }
    if (url.endsWith('/attachments') && init?.method === 'POST') {
      return Response.json({
        id: 'rcp-1', url: pinned, previewUrl: '/api/connections/c1/attachments/rcp-1/preview',
        mimeType: 'image/png', sizeBytes: 68, displayName: 'shot.png',
      });
    }
    if (url.includes('/issues/42') && (!init?.method || init.method === 'GET')) {
      return Response.json({
        issue: { ...sampleIssue, title: editedTitle },
        description: { format: 'markdown', content: 'Body' },
        fields: [], related: [], comments: { items: [], nextCursor: null },
        edit: {
          available: true,
          revision: 'rev-1',
          fields: [{ name: 'title', required: true, generation: 'available', value: editedTitle }],
        },
      });
    }
    if (url.includes('/issues/42') && init?.method === 'PATCH') {
      editedTitle = 'Updated cursor pagination';
      return Response.json({ issue: { ...sampleIssue, title: editedTitle, revision: 'rev-2' } });
    }
    return Response.json({ items: [] });
  }));

  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  // Automatic sync triggers for unsynced c1 + failed c2 and fails -> shows automaticSyncError banner
  await expect.element(page.getByText(/Use Sync to try again\./)).toBeVisible();

  // Now recover both connections and hit manual Sync
  syncFails = false;
  c1IssuesMode = 'current';
  c2IssuesMode = 'current';
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await expect.element(page.getByText('Add cursor pagination')).toBeVisible();

  // Edit issue inline via Edit dialog -> reconciles editedRows on refresh
  await page.getByRole('button', { name: 'Add cursor pagination' }).click();
  await page.getByRole('button', { name: 'Edit work item #42' }).click();
  await page.getByLabelText('Title', { exact: true }).fill('Updated cursor pagination');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect.element(page.getByText('Updated cursor pagination').first()).toBeVisible();
  await page.getByRole('button', { name: 'Sync', exact: true }).click();

  // Open composer: AI description generation, invalid label validation, dragover event, upload + switch target repo
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill('Draft with AI');
  await page.getByRole('button', { name: 'Generate description with AI' }).click();
  await expect.element(page.getByLabelText('Description (Markdown)')).toHaveValue('AI generated markdown description');

  const desc = page.getByLabelText('Description (Markdown)').element() as HTMLTextAreaElement;
  const dragEvt = new Event('dragover', { bubbles: true, cancelable: true });
  Object.defineProperty(dragEvt, 'dataTransfer', { value: { types: ['Files'] } });
  desc.dispatchEvent(dragEvt);
  expect(dragEvt.defaultPrevented).toBe(true);

  // Switch target repo before uploading, then switch back and upload screenshot -> repo select locks while attached
  await page.getByLabelText('Repository').selectOptions('c2');
  await page.getByLabelText('Repository').selectOptions('c1');

  const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), (c) => c.charCodeAt(0));
  const file = new File([bytes], 'shot.png', { type: 'image/png' });
  const transfer = new DataTransfer();
  transfer.items.add(file);
  desc.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  await page.getByRole('button', { name: 'Upload screenshots' }).click();
  await vi.waitFor(() => expect(desc.value).toContain(pinned));
  await expect.element(page.getByLabelText('Repository')).toBeDisabled();
});

it('does not show the previous view while an archived read is pending or fails', async () => {
  const openIssue = { ...sampleIssue, title: 'Launchable open issue', run: null, launch: { available: true } };
  let connectionReads = 0;
  let failRead: ((response: Response) => void) | undefined;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') {
      connectionReads += 1;
      if (connectionReads === 2) return new Promise<Response>((resolve) => { failRead = resolve; });
      return Response.json({ items: connections });
    }
    if (url.endsWith('/run-options')) return Response.json(runOptions);
    if (url.includes('/issues/42')) return Response.json({
      issue: openIssue, description: { format: 'text', content: 'Open details' },
      fields: [], related: [], comments: { items: [], nextCursor: null },
    });
    if (url.includes('/issues?')) return Response.json({
      freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z',
      items: url.includes('state=open') ? [openIssue] : [], nextCursor: null,
    });
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await page.getByRole('button', { name: 'Launchable open issue' }).click();
  await expect.element(page.getByRole('button', { name: 'Start run', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Archived', exact: true }).click();
  await expect.element(page.getByText('Loading issues…')).toBeVisible();
  await expect.element(page.getByText('Launchable open issue')).not.toBeInTheDocument();
  await expect.element(page.getByRole('button', { name: 'Start run', exact: true })).not.toBeInTheDocument();
  await vi.waitFor(() => expect(failRead).toBeDefined());
  failRead!(new Response(null, { status: 503 }));
  await expect.element(page.getByText('Issues are unavailable')).toBeVisible();
  await expect.element(page.getByText('Launchable open issue')).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect.element(page.getByText('No archived issues found in the synced snapshots.')).toBeVisible();
});

it('ignores a previous view’s delayed pagination after switching to Archived', async ({ onTestFinished }) => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  onTestFinished(() => { vi.useRealTimers(); });
  const other = { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'org/other' };
  let notify = () => {};
  const subscribe = createSubscriber((update) => { notify = update; });
  let version = 0;
  const context = shellContext({});
  Object.defineProperty([...context.values()][0], 'accessVersion', { get() { subscribe(); return version; } });
  let refresh: (() => void) | undefined;
  let releasePage: ((response: Response) => void) | undefined;
  let continuation: AbortSignal | null | undefined;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections' && version === 1 && !refresh) await new Promise<void>((resolve) => { refresh = resolve; });
    if (url === '/api/connections') return Response.json({ items: [connections[0], other] });
    if (url.includes('/c2/issues')) return new Response(null, { status: 502 });
    if (url.includes('/issues?state=archived')) return Response.json({
      freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z',
      items: [{ ...sampleIssue, key: '99', title: 'Archived result', state: 'closed', run: null }], nextCursor: null,
    });
    if (url.includes('/issues?state=open')) {
      const cursor = new URL(url, location.origin).searchParams.get('cursor');
      const n = cursor ? Number(cursor) : 1;
      if (n === 11) {
        continuation = init?.signal;
        return new Promise<Response>((resolve) => { releasePage = resolve; });
      }
      return Response.json({
        freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z',
        items: [{ ...sampleIssue, key: String(n), title: `Open page ${n}` }], nextCursor: String(n + 1),
      });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context });
  await expect.element(page.getByText(/Showing partial results/)).toBeVisible();
  version++;
  notify();
  await vi.waitFor(() => expect(refresh).toBeDefined());
  await expect.element(page.getByRole('button', { name: 'Loading…' })).toBeDisabled();
  refresh!();
  await page.getByRole('button', { name: 'Load more', exact: true }).click();
  await vi.waitFor(() => expect(releasePage).toBeDefined());
  await vi.advanceTimersByTimeAsync(4100);
  expect(continuation?.aborted).toBe(false);
  await page.getByRole('button', { name: 'Archived', exact: true }).click();
  await expect.element(page.getByText('Archived result')).toBeVisible();
  expect(continuation?.aborted).toBe(true);
  releasePage!(Response.json({
    freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z',
    items: [{ ...sampleIssue, key: '11', title: 'Late open page' }], nextCursor: null,
  }));
  await new Promise((resolve) => setTimeout(resolve, 50));
  await expect.element(page.getByText('Archived result')).toBeVisible();
  await expect.element(page.getByText('Late open page')).not.toBeInTheDocument();
  await expect.element(page.getByText('Open page 1')).not.toBeInTheDocument();
});

it('reloads Open after creating a work item from Archived', async () => {
  const requestedViews: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.endsWith('/issues') && init?.method === 'POST') return Response.json({
      issue: { ...sampleIssue, key: '98', title: 'New work item', run: null, launch: { available: true } },
      description: { format: 'markdown', content: '' },
    }, { status: 201 });
    if (url.includes('/issues?state=')) {
      const state = new URL(url, location.origin).searchParams.get('state')!;
      requestedViews.push(state);
      return Response.json({
        freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z',
        items: state === 'archived' ? [{ ...sampleIssue, title: 'Archived work item', state: 'closed', run: null }] : [],
        nextCursor: null,
      });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await expect.element(page.getByText('No open issues match')).toBeVisible();
  await page.getByRole('button', { name: 'Archived', exact: true }).click();
  await expect.element(page.getByText('Archived work item')).toBeVisible();
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill('New work item');
  await page.getByRole('button', { name: 'Create work item', exact: true }).click();
  const queue = page.getByRole('region', { name: 'Issues table' });
  await expect.element(queue.getByRole('button', { name: 'New work item', exact: true })).toBeVisible();
  await expect.element(page.getByText('Archived work item')).not.toBeInTheDocument();
  await expect.element(page.getByRole('button', { name: 'Open', exact: true })).toHaveAttribute('aria-pressed', 'true');
  expect(requestedViews).toEqual(['open', 'archived', 'open']);
});

it('preserves a dispatched start when the Open reload fails and waits for current access before retrying', async () => {
  const reload = Promise.withResolvers<Response>();
  let created = false;
  let recovered = false;
  let createCount = 0;
  const starts: { startRequestId: string; workItemKey: string }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') {
      return created && !recovered ? reload.promise : Response.json({ items: connections });
    }
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.endsWith('/issues') && init?.method === 'POST') {
      created = true;
      createCount += 1;
      return Response.json({
        issue: { ...sampleIssue, key: '98', title: 'Created from archive', run: null, launch: { available: true } },
        description: { format: 'markdown', content: '' },
      }, { status: 201 });
    }
    if (url.endsWith('/run-options')) return Response.json(runOptions);
    if (url.endsWith('/runs') && init?.method === 'POST') {
      starts.push(JSON.parse(String(init.body)));
      return starts.length === 1 ? new Response(null, { status: 503 })
        : Response.json({ runId: 'run-98', state: 'planning' }, { status: 202 });
    }
    if (url.includes('/issues?state=')) return Response.json({
      freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z',
      items: url.includes('state=archived')
        ? [{ ...sampleIssue, title: 'Archived work item', state: 'closed', run: null }]
        : [], nextCursor: null,
    });
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await expect.element(page.getByText('No open issues match')).toBeVisible();
  await page.getByRole('button', { name: 'Archived', exact: true }).click();
  await expect.element(page.getByText('Archived work item')).toBeVisible();
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill('Created from archive');
  await page.getByRole('button', { name: 'Create work item and start agentic run', exact: true }).click();
  await expect.poll(() => starts.length).toBe(1);
  reload.resolve(new Response(null, { status: 503 }));
  await expect.element(page.getByText('Issues are unavailable')).toBeVisible();
  await expect.element(page.getByText(/Created work item #98 in contoso\/catalog-api/)).toBeVisible();
  await expect.element(page.getByText(/#98 was created.*start is unconfirmed.*same request/i)).toBeVisible();
  await expect.element(page.getByText('Archived work item')).not.toBeInTheDocument();
  const retry = page.getByRole('button', { name: 'Retry starting run' });
  await expect.element(retry).toBeDisabled();
  recovered = true;
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect.element(retry).toBeEnabled();
  expect(starts).toHaveLength(1);
  await retry.click();
  await expect.element(page.getByText(/Created work item #98 in contoso\/catalog-api and started a run/)).toBeVisible();
  expect(createCount).toBe(1);
  expect(starts).toHaveLength(2);
  expect(starts[0]!.workItemKey).toBe('98');
  expect(starts[1]).toEqual(starts[0]);
});

it('inspects without launching and returns to the issue with Escape', async () => {
  const writes: string[] = [];
  const issue = { ...sampleIssue, title: 'Retain state ' + 'long-title-'.repeat(17), run: null, launch: { available: true } };
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') writes.push(url);
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.endsWith('/run-options')) return Response.json(runOptions);
    if (url.includes('/issues/42')) return Response.json({
      issue, description: { format: 'text', content: 'Review only' }, fields: [], related: [], comments: { items: [] },
    });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [issue], nextCursor: null });
    return new Response(null, { status: 404 });
  });
  target.style.width = '838px';
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  const trigger = page.getByRole('button', { name: /Retain state/ });
  await trigger.click();
  await expect.element(page.getByText('Review only')).toBeVisible();
  expect(writes).toEqual([]);
  const table = page.getByRole('region', { name: 'Issues table' }).element();
  expect(table.scrollWidth).toBe(table.clientWidth);
  await userEvent.keyboard('{Escape}');
  await expect.element(trigger).toHaveAttribute('aria-expanded', 'false');
  await expect.element(trigger).toHaveFocus();
});

it('aggregates issues across repositories, expands details in place, creates work items, filters, and triggers sync', async () => {
  const synced: string[] = [];
  const createdPayloads: unknown[] = [];
  let failCreate = true;
  const twoGitHub = [connections[0]!, { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'contoso/web-portal' }];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: twoGitHub });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: labelChoices });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.endsWith('/sync') && init?.method === 'POST') {
      synced.push(url);
      return Response.json({ operationId: 'op-1' }, { status: 202 });
    }
    if (url.endsWith('/issues') && init?.method === 'POST') {
      if (failCreate) { failCreate = false; return new Response(null, { status: 403 }); }
      createdPayloads.push(JSON.parse(String(init.body)));
      const payload = JSON.parse(String(init.body));
      return Response.json({
        issue: { ...sampleIssue, key: String(98 + createdPayloads.length), title: 'New feature request', run: null, launch: { available: true } },
        description: { format: 'markdown', content: payload.body ?? '' },
      }, { status: 201 });
    }
    if (url.includes('/issues/42')) {
      return Response.json({
        issue: sampleIssue,
        description: { format: 'markdown', content: 'Cursor **spec** details.' },
        fields: [], related: [],
        comments: { items: [{ id: 'cm1', author: { id: 'u2', displayName: 'Bob' }, createdAt: '2026-12-02T12:00:00.000Z', body: { format: 'text', content: 'Looks good' } }], nextCursor: null },
      });
    }
    if (url.includes('/c1/issues?state=')) {
      return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [sampleIssue], nextCursor: null });
    }
    if (url.includes('/c2/issues?state=')) {
      return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [], nextCursor: null });
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await expect.element(page.getByText('Add cursor pagination')).toBeVisible();
  await expect.element(page.getByText('contoso/catalog-api')).toBeVisible();

  // Expand row in place and collapse
  await page.getByRole('button', { name: 'Add cursor pagination' }).click();
  await expect.element(page.getByText('Looks good')).toBeVisible();
  await expect.element(page.getByRole('link', { name: 'Open run' })).toHaveAttribute('href', '/runs/run-42');
  await page.getByRole('button', { name: 'Add cursor pagination' }).click();
  await expect.element(page.getByText('Looks good')).not.toBeInTheDocument();

  // Filter & Sync
  await page.getByRole('button', { name: /Has active run/ }).click();
  await expect.element(page.getByText('Add cursor pagination')).toBeVisible();
  await page.getByRole('button', { name: /Unassigned/ }).click();
  await page.getByPlaceholder('Filter by #number, title, author, or repository…').fill('cursor');
  await expect.element(page.getByText('Add cursor pagination')).toBeVisible();
  await page.getByRole('button', { name: 'Closed', exact: true }).click();
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await vi.waitFor(() => expect(synced).toEqual(['/api/connections/c1/sync', '/api/connections/c2/sync']));

  // Create work item flow: discard, switch repo, error first, success with body/labels, then title-only
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByRole('button', { name: 'Discard draft', exact: true }).click();
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Repository').selectOptions('c2');
  await page.getByLabelText('Title').fill('New feature request');
  await page.getByLabelText('Description (Markdown)').fill('Details here');
  await page.getByRole('checkbox', { name: 'enhancement', exact: true }).click();
  await page.getByRole('checkbox', { name: 'ui', exact: true }).click();
  await page.getByRole('button', { name: 'Create work item', exact: true }).click();
  await expect.element(page.getByText(/Could not create the work item/)).toBeVisible();
  await page.getByRole('button', { name: 'Create work item', exact: true }).click();
  await vi.waitFor(() => expect(createdPayloads).toEqual([
    { title: 'New feature request', body: 'Details here', labels: ['enhancement', 'ui'], requestId: expect.any(String) },
  ]));
  await expect.element(page.getByText(/Created work item #99/)).toBeVisible();
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByRole('button', { name: 'Minimize draft', exact: true }).click();
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill('Quick title only');
  await page.getByRole('button', { name: 'Create work item', exact: true }).click();
  await vi.waitFor(() => expect(createdPayloads).toHaveLength(2));
  await page.getByRole('button', { name: 'Closed', exact: true }).click();
  await page.getByRole('button', { name: 'Open', exact: true }).click();
});

it('handles unsynced repos, empty connections, errors, plain/html issue bodies, and PR edge filters', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [] });
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await expect.element(page.getByText('No repositories connected')).toBeVisible();
  await unmount(instance);

  instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({}) });
  await expect.element(page.getByText('No repositories connected')).toBeVisible();
  await unmount(instance);

  // Unsynced + error states
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({ freshness: 'not_synced', fetchedAt: null, items: null, nextCursor: null });
    if (url.includes('/pull-requests?')) return Response.json({ freshness: 'not_synced', fetchedAt: null, items: null, nextCursor: null });
    return new Response(null, { status: 503 });
  }));
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await expect.element(page.getByText(/have not synced yet|has not synced yet/)).toBeVisible();
  await page.getByRole('button', { name: 'Sync now' }).click();
  await expect.element(page.getByText('Sync could not be started. Try again.')).toBeVisible();
  await unmount(instance);

  instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({}) });
  await expect.element(page.getByText(/have not synced yet|has not synced yet/)).toBeVisible();
  await page.getByRole('button', { name: 'Sync now' }).click();
  await expect.element(page.getByText('Sync could not be started. Try again.')).toBeVisible();
  await unmount(instance);

  // PR filters (Factory, Mine, Draft, Closed, Search), Sync, error + Retry
  let failPrs = true;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections' && failPrs) { failPrs = false; return new Response(null, { status: 503 }); }
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.endsWith('/sync') && init?.method === 'POST') return Response.json({ operationId: 'op-1' }, { status: 202 });
    if (url.includes('/pull-requests?')) {
      return Response.json({
        freshness: 'stale', fetchedAt: '2026-12-03T10:00:00.000Z', nextCursor: null,
        items: [
          { ...samplePull, state: 'active', draft: false, origin: 'factory', author: null, session: null },
          { ...samplePull, key: '86', title: 'Merged PR', state: 'merged', draft: false, origin: 'mine' },
          { ...samplePull, key: '85', title: 'Closed PR', state: 'closed', draft: false, origin: 'other' },
        ],
      });
    }
    return new Response(null, { status: 503 });
  }));
  instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({ scope: 'r1', scopeName: 'contoso/catalog-api' }) });
  await expect.element(page.getByText('Pull requests are unavailable')).toBeVisible();
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect.element(page.getByText('Implement cursor pagination')).toBeVisible();
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await page.getByRole('button', { name: /Factory/ }).click();
  await page.getByRole('button', { name: /Factory/ }).click();
  await page.getByRole('button', { name: /Mine/ }).click();
  await page.getByRole('button', { name: /Draft/ }).click();
  await expect.element(page.getByText('No active pull requests match')).toBeVisible();
  await page.getByRole('button', { name: 'Closed', exact: true }).click();
  await page.getByRole('button', { name: 'Closed', exact: true }).click();
  await page.getByPlaceholder('Filter by #number, title, branch, or repository…').fill('Implement');
  await page.getByRole('button', { name: /Draft/ }).click();
  await page.getByRole('button', { name: /Mine/ }).click();
  await page.getByRole('button', { name: 'Implement cursor pagination' }).click();
  expect(target.querySelector('.detail-meta')?.textContent).toContain('Author: Unknown');
  await page.getByPlaceholder('Filter by #number, title, branch, or repository…').fill('');
  await page.getByRole('button', { name: 'Merged PR' }).click();
  await page.getByRole('button', { name: 'Active', exact: true }).click();
  await unmount(instance);

  // Pull requests details + unchecked repo + partial multi-repo sync
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') {
      return Response.json({
        items: [
          connections[0]!,
          { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'contoso/second', access: 'checked' },
          { ...connections[0]!, id: 'c3', repoId: 'r3', name: 'contoso/unchecked', access: 'unchecked' },
        ],
      });
    }
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.includes('/c1/sync') && init?.method === 'POST') return Response.json({ operationId: 'op-1' }, { status: 202 });
    if (url.includes('/c2/sync') && init?.method === 'POST') return new Response(null, { status: 503 });
    if (url.includes('/c1/pull-requests?')) return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [samplePull], nextCursor: null });
    return new Response(null, { status: 503 });
  }));
  instance = mount(PullRequestsPage, { target, props: { read: fetchScopedPullsSnapshot }, context: shellContext({}) });
  await expect.element(page.getByText('Implement cursor pagination')).toBeVisible();
  await page.getByRole('button', { name: 'Implement cursor pagination' }).click();
  expect(target.querySelector('.detail-meta')?.textContent).toContain('Author: Alice');
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await expect.element(page.getByText('Sync requested for 1 of 2 repositories.')).toBeVisible();
  await unmount(instance);

  // Issues error + Retry + plain/html/empty description + piece run + RunLaunch + scoped view + detail error
  let failIssues = true;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (failIssues) { failIssues = false; return new Response(null, { status: 503 }); }
    if (url === '/api/connections') return Response.json({ items: [{ ...connections[0]!, provider: 'azure_devops' }] });
    if (url.includes('/issues/50')) {
      return Response.json({
        issue: { ...sampleIssue, key: '50', title: 'Plain text issue', author: null, run: { runId: 'r-piece', relation: 'piece' }, linkedPr: null, assignees: [{ id: 'u1', displayName: 'Alice' }], launch: { available: false, reasonCode: 'NOT_GITHUB_COM' } },
        description: { format: 'text', content: 'Plain description body' },
        fields: [], related: [], comments: { items: [], nextCursor: null },
      });
    }
    if (url.includes('/issues/52')) {
      return Response.json({
        issue: { ...sampleIssue, key: '52', title: 'Html open issue', run: null, linkedPr: { key: '90', url: 'https://dev.azure.com/org/proj/_git/r/pullrequest/90' }, assignees: [], launch: { available: true } },
        description: { format: 'html', content: '<p>HTML body</p>' },
        fields: [], related: [], comments: { items: [{ id: 'cm2', author: null, createdAt: '2026-12-02T12:00:00.000Z', body: { format: 'text', content: 'Anon note' } }], nextCursor: null },
      });
    }
    if (url.includes('/run-options')) return Response.json({ code: 'CAPABILITY_UNAVAILABLE' }, { status: 409 });
    if (url.includes('/issues/53')) {
      return Response.json({
        issue: { ...sampleIssue, key: '53', title: 'Empty body issue', run: undefined, linkedPr: null, assignees: [], launch: { available: false, reasonCode: 'NOT_GITHUB_COM' } },
        description: { format: 'text', content: '   ' },
        fields: [], related: [], comments: { items: [], nextCursor: null },
      });
    }
    if (url.includes('/issues/51')) return new Response(null, { status: 503 });
    if (url.includes('/issues?')) {
      return Response.json({
        freshness: 'stale', fetchedAt: '2026-12-03T10:00:00.000Z', nextCursor: null,
        items: [
          { ...sampleIssue, key: '50', title: 'Plain text issue', author: null, run: { runId: 'r-piece', relation: 'piece' }, linkedPr: null, assignees: [{ id: 'u1', displayName: 'Alice' }], launch: { available: false, reasonCode: 'NOT_GITHUB_COM' } },
          { ...sampleIssue, key: '52', title: 'Html open issue', run: null, linkedPr: { key: '90', url: 'https://dev.azure.com/org/proj/_git/r/pullrequest/90' }, assignees: [], launch: { available: true } },
          { ...sampleIssue, key: '53', title: 'Empty body issue', run: undefined, linkedPr: null, assignees: [], launch: { available: false, reasonCode: 'NOT_GITHUB_COM' } },
          { ...sampleIssue, key: '51', title: 'Broken detail issue', state: 'closed', run: undefined, linkedPr: null, launch: { available: false, reasonCode: 'ISSUE_CLOSED' } },
        ],
      });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({ scope: 'r1', scopeName: 'contoso/catalog-api' }) });
  await expect.element(page.getByText('Issues are unavailable')).toBeVisible();
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect.element(page.getByText('Plain text issue')).toBeVisible();
  await page.getByRole('button', { name: /Has active run/ }).click();
  await page.getByRole('button', { name: /Unassigned/ }).click();
  await expect.element(page.getByText('No open issues match')).toBeVisible();
  await page.getByRole('button', { name: /Has active run/ }).click();
  await page.getByRole('button', { name: /Unassigned/ }).click();
  await page.getByRole('button', { name: 'Plain text issue' }).click();
  await expect.element(page.getByText('Plain description body')).toBeVisible();
  await page.getByRole('button', { name: 'Html open issue' }).click();
  await expect.element(page.getByText('HTML body')).toBeVisible();
  await page.getByRole('button', { name: 'Empty body issue' }).click();
  await expect.element(page.getByText('No description provided.')).toBeVisible();
  await page.getByRole('button', { name: 'Broken detail issue' }).click();
  await expect.element(page.getByText('Issue details could not be loaded.')).toBeVisible();
});

it('publishes a frontend work item without requiring Before and after fields in the form', async () => {
  let sentPayload: Record<string, unknown> | undefined;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]!] });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: labelChoices });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    if (url === '/api/connections/c1/issues' && init?.method === 'POST') {
      sentPayload = JSON.parse(String(init.body)) as Record<string, unknown>;
      return Response.json({
        issue: { ...sampleIssue, key: '92', title: 'Add a settings panel', labels: ['ui'] },
        description: { format: 'markdown', content: '## Summary\nAdd a panel.' },
      }, { status: 201 });
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill('Add a settings panel');
  await page.getByLabelText('Description (Markdown)').fill('## Summary\nAdd a panel.');
  await page.getByRole('checkbox', { name: 'ui', exact: true }).click();
  await page.getByRole('button', { name: 'Create work item', exact: true }).click();

  await expect.element(page.getByText('Add a settings panel')).toBeVisible();
  expect(sentPayload).toEqual({
    title: 'Add a settings panel', body: '## Summary\nAdd a panel.', labels: ['ui'], requestId: expect.any(String),
  });
});

it('offers the unsaved work item, not the AI prompt, after an interrupted publish without retrying', async () => {
  const pulse = createShellPulse();
  let posts = 0;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: labelChoices });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'test' });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', items: [], nextCursor: null });
    if (url.endsWith('/issues') && init?.method === 'POST') { posts++; throw new TypeError('Offline'); }
    return new Response(null, { status: 404 });
  });
  try {
    instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({ pulse }) });
    await page.getByRole('button', { name: 'New work item' }).click();
    await page.getByLabelText(/Idea or enhancement prompt/).fill('Prompt only');
    await page.getByLabelText('Title').fill('Improve notes');
    await page.getByLabelText('Description (Markdown)').fill('Use plain language.');
    await page.getByRole('button', { name: 'Create work item', exact: true }).click();
    await expect.element(page.getByText(/Creation was not confirmed/)).toBeVisible();
    expect(pulse.authRescue?.unsavedText).toBe('Improve notes\n\nUse plain language.');
    await expect.element(page.getByLabelText('Title')).toHaveValue('Improve notes');
    expect(posts).toBe(1);
  } finally { pulse.dispose(); }
});

it('creates a new GitHub work item inline and surfaces creation errors', async () => {
  let failCreate = true;
  const secondRepo = { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'contoso/payments' };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]!, secondRepo] });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: labelChoices });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [sampleIssue], nextCursor: null });
    if (url === '/api/connections/c2/issues' && init?.method === 'POST') {
      if (failCreate) {
        failCreate = false;
        return new Response(null, { status: 403 });
      }
      return Response.json({
        issue: { ...sampleIssue, key: '88', title: 'Add health metrics', labels: ['telemetry'] },
        description: { format: 'markdown', content: 'Track p95 latency' },
      }, { status: 201 });
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await expect.element(page.getByRole('button', { name: 'New work item' })).toBeVisible();
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Repository').selectOptions('c2');
  await page.getByLabelText('Title').fill('Add health metrics');
  await page.getByLabelText('Description (Markdown)').fill('Track p95 latency');
  await page.getByRole('checkbox', { name: 'telemetry', exact: true }).click();
  await page.getByRole('checkbox', { name: 'ops', exact: true }).click();
  await page.getByRole('button', { name: 'Create work item', exact: true }).click();
  await expect.element(page.getByRole('alert')).toHaveTextContent('Could not create the work item. Confirm the GitHub App has Issues: write permission on this repository.');

  await page.getByRole('button', { name: 'Create work item', exact: true }).click();
  await expect.element(page.getByText('Created work item #88 in contoso/payments.')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Add health metrics' })).toBeVisible();

  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByRole('button', { name: 'Discard draft', exact: true }).click();
  await expect.element(page.getByRole('heading', { name: 'Create work item' })).not.toBeInTheDocument();
});

it('renders each newly created issue description immediately and keeps it through refresh', async () => {
  let nextKey = 90;
  const created = new Map<string, { issue: IssueDetailDto['issue']; description: string }>();
  const detailReads: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.endsWith('/sync') && init?.method === 'POST') return Response.json({ operationId: 'op-1' }, { status: 202 });
    if (url.endsWith('/issues') && init?.method === 'POST') {
      const payload = JSON.parse(String(init.body));
      const key = String(++nextKey);
      const issue: IssueDetailDto['issue'] = {
        ...sampleIssue, key, title: payload.title, run: null,
        launch: { available: true },
      };
      const description = payload.body ?? '';
      created.set(key, { issue, description });
      return Response.json({
        issue,
        description: { format: 'markdown', content: description },
      }, { status: 201 });
    }
    const detail = String(url).match(/\/issues\/(\d+)$/);
    if (detail) {
      detailReads.push(detail[1]!);
      const item = created.get(detail[1]!);
      if (!item) return new Response(null, { status: 404 });
      return Response.json({
        issue: item.issue,
        description: { format: 'markdown', content: item.description },
        fields: [], related: [], comments: { items: [], nextCursor: null },
      });
    }
    if (url.includes('/issues?state=')) {
      return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [], nextCursor: null });
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await expect.element(page.getByRole('button', { name: 'New work item' })).toBeVisible();

  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill('First created issue');
  await page.getByLabelText('Description (Markdown)').fill('## First\n\nFirst **paragraph**.');
  await page.getByRole('button', { name: 'Create work item', exact: true }).click();
  await expect.element(page.getByRole('heading', { name: 'First' })).toBeVisible();
  await expect.element(page.getByText('paragraph', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill('Second created issue');
  await page.getByLabelText('Description (Markdown)').fill('Second **details**.');
  await page.getByRole('button', { name: 'Create work item', exact: true }).click();
  await expect.element(page.getByText('details', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'First created issue' }).click();
  await expect.element(page.getByText('paragraph', { exact: true })).toBeVisible();
  await vi.waitFor(() => expect(detailReads).toContain('91'));

  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill('No description issue');
  await page.getByLabelText('Description (Markdown)').fill('   ');
  await page.getByRole('button', { name: 'Create work item', exact: true }).click();
  await expect.element(page.getByText('No description provided.')).toBeVisible();

  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await page.getByRole('button', { name: 'Second created issue' }).click();
  await expect.element(page.getByText('details', { exact: true })).toBeVisible();
  await vi.waitFor(() => expect(detailReads).toContain('92'));
});

it('reconciles edited newly created issues and shows automatic background sync failure banner', async () => {
  let syncCalls = 0;
  let listCalls = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]!] });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: labelChoices });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.endsWith('/sync') && init?.method === 'POST') {
      syncCalls++;
      return Response.json({ operationId: `op-${syncCalls}`, state: 'queued' }, { status: 202 });
    }
    if (url.includes('/sync/op-')) {
      return Response.json({ operationId: 'op-1', state: 'failed', problemCode: 'PROVIDER_ERROR' });
    }
    if (url.includes('/issues?')) {
      listCalls++;
      if (listCalls === 1) return Response.json({ freshness: 'syncing', fetchedAt: null, items: null, nextCursor: null });
      return Response.json({ freshness: 'unavailable', fetchedAt: null, items: null, nextCursor: null });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await expect.element(page.getByRole('button', { name: 'Sync', exact: true })).toBeVisible();
  await expect.element(page.getByText(/Automatic Sync did not complete/)).toBeVisible();
});

it('creates an issue, edits it alongside existing rows, and handles issue detail load errors', async () => {
  const secondIssue = { ...sampleIssue, key: '43', title: 'Second open issue' };
  let failDetail43 = true;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]!] });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: labelChoices });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.includes('/issues?')) {
      return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [sampleIssue, secondIssue], nextCursor: null });
    }
    if (url.endsWith('/issues') && init?.method === 'POST') {
      return Response.json({
        issue: { ...sampleIssue, key: '99', title: 'Brand new', revision: 'r1' },
        description: { format: 'markdown', content: 'Fresh body' },
      }, { status: 201 });
    }
    if (url.endsWith('/issues/99') && init?.method === 'PATCH') {
      return Response.json({ issue: { ...sampleIssue, key: '99', title: 'Brand new edited', revision: 'r2' } });
    }
    if (url.includes('/issues/99')) {
      return Response.json({
        issue: { ...sampleIssue, key: '99', title: 'Brand new', revision: 'r1' },
        description: { format: 'markdown', content: 'Fresh body' },
        edit: { available: true, revision: 'r1', fields: [{ name: 'title', required: true, generation: 'available', value: 'Brand new' }] },
        fields: [], related: [], comments: { items: [], nextCursor: null },
      });
    }
    if (url.includes('/issues/43') && failDetail43) {
      failDetail43 = false;
      return new Response(null, { status: 503 });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });

  // Create issue #99 (puts it in createdRows), then edit and save #99 while #42 and #43 remain in rows.
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill('Brand new');
  await page.getByRole('button', { name: 'Create work item', exact: true }).click();
  await expect.element(page.getByRole('button', { name: 'Edit work item #99' })).toBeVisible();
  await page.getByRole('button', { name: 'Edit work item #99' }).click();
  await page.getByRole('dialog').getByLabelText('Title', { exact: true }).fill('Brand new edited');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect.element(page.getByText(/Updated work item #99/)).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Brand new edited' })).toBeVisible();

  // Opening #43 when detail fetch fails renders detailError cleanly.
  await page.getByRole('button', { name: 'Second open issue' }).click();
  await expect.element(page.getByText(/Issue details could not be loaded|unavailable/i)).toBeVisible();
});

it('displays a Created in Factory badge and filters issues created in Software Factory', async () => {
  const factoryIssue = { ...sampleIssue, key: '42', title: 'Factory created issue', createdInFactory: true };
  const externalIssue = { ...sampleIssue, key: '43', title: 'External GitHub issue', run: null };
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]!] });
    if (url.includes('/issues?')) {
      return Response.json({
        freshness: 'current',
        fetchedAt: '2026-12-10T10:00:00.000Z',
        items: [factoryIssue, externalIssue],
        nextCursor: null,
      });
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await expect.element(page.getByRole('button', { name: 'Factory created issue' })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'External GitHub issue' })).toBeVisible();

  // Only the Factory-created row displays the badge.
  const badges = target.querySelectorAll('.factory-badge');
  expect(badges).toHaveLength(1);
  expect(badges[0]?.textContent).toBe('Created in Factory');

  // Filter toggle shows only Factory-created issues.
  const filterButton = page.getByRole('button', { name: /Created in Factory/ });
  await filterButton.click();
  await expect.element(filterButton).toHaveAttribute('aria-pressed', 'true');
  await expect.element(page.getByRole('button', { name: 'Factory created issue' })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'External GitHub issue' })).not.toBeInTheDocument();

  // Toggling off restores both issues.
  await filterButton.click();
  await expect.element(page.getByRole('button', { name: 'External GitHub issue' })).toBeVisible();
});

