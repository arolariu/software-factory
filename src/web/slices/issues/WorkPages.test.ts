import { trace } from '@opentelemetry/api';
import { mount, tick, unmount } from 'svelte';
import { createSubscriber, SvelteMap } from 'svelte/reactivity';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import type { IssueDetailDto } from '../../../shared/slices/issues/schemas.js';
import type { BrowserIngestRecord } from '../../../shared/core/telemetry-schemas.js';
import { ATTACHMENT_MAX_BYTES, ATTACHMENT_MAX_COUNT } from '../../../shared/slices/artifacts/attachments.js';
import { shellContext } from '../../shell/context.js';
import { createShellPulse } from '../../shell/shell-pulse.svelte.js';
import AppShell from '../../shell/AppShell.svelte';
import {
  BROWSER_TRACER_NAME,
  getBrowserTelemetry,
  initBrowserTelemetry,
} from '../../shell/telemetry/bootstrap/bootstrap.js';
import { launchPendingIssueRun } from './api.js';
import IssueComposerPanel from './components/IssueComposerPanel.svelte';
import IssuesPage from './IssuesPage.svelte';
import type { ComposerDraftState } from './types.js';
import PullRequestsPage from '../pull-requests/PullRequestsPage.svelte';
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

const connections = [
  {
    id: 'c1', repoId: 'r1', name: 'contoso/catalog-api', provider: 'github', host: 'github.com',
    repositoryUrl: 'https://github.com/contoso/catalog-api', accountLabel: 'alice', state: 'connected', access: 'checked',
  },
];
const labelChoices = ['bug', 'frontend', 'enhancement', 'ui', 'telemetry', 'ops', 'backend', 'reliability', 'fresh', 'original', 'enhanced'];

const sampleIssue = {
  key: '42', title: 'Add cursor pagination', url: 'https://github.com/contoso/catalog-api/issues/42',
  state: 'open', author: { id: 'u1', displayName: 'Alice' }, createdAt: '2026-12-02T10:00:00.000Z',
  assignees: [], revision: 'rev-1', taskId: null, linkedPr: null,
  launch: { available: false, reasonCode: 'RUN_ALREADY_ACTIVE' },
  run: { runId: 'run-42', relation: 'parent' },
};

const samplePull = {
  key: '84', title: 'Implement cursor pagination', url: 'https://github.com/contoso/catalog-api/pull/84',
  sourceBranch: 'copilot/issue-42', targetBranch: 'main', state: 'active', draft: true,
  author: { id: 'u1', displayName: 'Alice' }, origin: 'factory',
  session: { kind: 'github_cloud', url: 'https://github.com/contoso/catalog-api/tasks/1' },
};

it('keeps repository drafts separate on retarget and forgets a cancelled draft', async () => {
  const other = { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'contoso/other' };
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [...connections, other] });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: ['bug'] });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    return new Response(null, { status: 404 });
  });
  const context = shellContext({});
  instance = mount(IssuesPage, { target, context });
  const open = page.getByRole('button', { name: /New work item/ });
  await open.click();
  const repo = page.getByRole('combobox', { name: 'Repository', exact: true });
  const title = page.getByLabelText('Title', { exact: true });
  await title.fill('First workspace');
  await repo.selectOptions('c2');
  await expect.element(title).toHaveValue('');
  await title.fill('Second workspace');
  await repo.selectOptions('c1');
  await expect.element(title).toHaveValue('First workspace');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await unmount(instance);
  instance = mount(IssuesPage, { target, context });
  await open.click();
  await expect.element(title).toHaveValue('');
  await repo.selectOptions('c2');
  await expect.element(title).toHaveValue('Second workspace');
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

it('uploads screenshots at the cursor and preserves concurrent edits on failure', async () => {
  const pending = Promise.withResolvers<Response>();
  const pinned = `https://github.com/contoso/catalog-api/raw/${'a'.repeat(40)}/attachments/a.png`;
  const proxy = '/api/connections/c1/attachments/receipt/preview';
  const secondPinned = pinned.replace('/a.png', '/b.png');
  let uploads = 0;
  let issuePayload: Record<string, unknown> | undefined;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: [], hasMore: false });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    if (url.endsWith('/attachments') && init?.method === 'POST') {
      uploads += 1;
      if (uploads === 1) return pending.promise;
      if (uploads === 2) return new Response(null, { status: 400 });
      return Response.json({ id: 'receipt2', url: secondPinned, previewUrl: proxy, mimeType: 'image/png',
        sizeBytes: 68, displayName: 'screen.png' });
    }
    if (url.endsWith('/issues') && init?.method === 'POST') {
      issuePayload = JSON.parse(String(init.body)) as Record<string, unknown>;
      return Response.json({ issue: sampleIssue, description: { format: 'markdown', content: String(issuePayload['body'] ?? '') } }, { status: 201 });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: 'New work item' }).click();
  for (const control of [page.getByLabelText('Description (Markdown)'), page.getByRole('button', { name: 'Attach screenshot' })]) {
    await expect.element(control).toHaveAccessibleDescription(expect.stringContaining('Repository readers can see it before you publish'));
  }
  await page.getByLabelText('Title').fill('Screenshot');
  await page.getByLabelText('Description (Markdown)').fill('before after');
  const textarea = page.getByLabelText('Description (Markdown)').element() as HTMLTextAreaElement;
  const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), (c) => c.charCodeAt(0));
  const file = new File([bytes], 'screen.png', { type: 'image/png' });
  const transfer = new DataTransfer();
  transfer.items.add(file);
  textarea.setSelectionRange(7, 7);
  textarea.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(uploads).toBe(1));
  await expect.element(page.getByText('Uploading screenshots…')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Create work item', exact: true })).toBeDisabled();
  textarea.value += ' edited';
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
  pending.resolve(Response.json({ id: 'receipt', url: pinned, previewUrl: proxy, mimeType: 'image/png',
    sizeBytes: bytes.length, displayName: 'screen.png' }));
  await vi.waitFor(() => expect(textarea.value).toBe(`before ![screenshot](${pinned})after edited`));
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect.element(page.getByRole('img', { name: 'screenshot' })).toHaveAttribute('src', proxy);
  await page.getByRole('button', { name: 'Write', exact: true }).click();
  const current = page.getByLabelText('Description (Markdown)').element() as HTMLTextAreaElement;
  current.setSelectionRange(0, 7);
  current.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole('alert')).toHaveTextContent('Screenshot upload failed. Your description has been preserved.');
  expect(current.value).toBe(`before ![screenshot](${pinned})after edited`);
  const picker = target.querySelector('input[type=file]') as HTMLInputElement;
  const openPicker = vi.spyOn(picker, 'click').mockImplementation(() => {});
  current.setSelectionRange(0, 0);
  (page.getByRole('button', { name: 'Attach screenshot' }).element() as HTMLButtonElement).focus();
  await userEvent.keyboard('{Enter}');
  expect(openPicker).toHaveBeenCalledOnce();
  picker.files = transfer.files;
  picker.dispatchEvent(new Event('change', { bubbles: true }));
  await vi.waitFor(() => expect(current.value).toBe(`![screenshot](${secondPinned})before ![screenshot](${pinned})after edited`));
  current.value = current.value.replace(`![screenshot](${secondPinned})`, '');
  current.dispatchEvent(new Event('input', { bubbles: true }));

  const tooMany = new DataTransfer();
  for (let i = 0; i < ATTACHMENT_MAX_COUNT; i++) tooMany.items.add(file);
  current.dispatchEvent(new ClipboardEvent('paste', { clipboardData: tooMany, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole('alert')).toHaveTextContent('A work item can have at most 10 screenshots.');
  const invalid = new DataTransfer();
  invalid.items.add(new File(['bad'], 'bad.txt', { type: 'text/plain' }));
  current.dispatchEvent(new ClipboardEvent('paste', { clipboardData: invalid, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole('alert')).toHaveTextContent('Choose a valid PNG, JPEG, GIF, or WebP screenshot.');
  const oversized = new DataTransfer();
  oversized.items.add(new File([new Uint8Array(ATTACHMENT_MAX_BYTES + 1)], 'big.png', { type: 'image/png' }));
  current.dispatchEvent(new ClipboardEvent('paste', { clipboardData: oversized, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole('alert')).toHaveTextContent('Screenshots must be at most 10 MiB.');
  expect(uploads).toBe(3);
  expect(current.value).toBe(`before ![screenshot](${pinned})after edited`);
  await page.getByRole('button', { name: 'Create work item', exact: true }).click();
  await vi.waitFor(() => expect(issuePayload).toMatchObject({
    body: `before ![screenshot](${pinned})after edited`, attachmentReceiptIds: ['receipt'],
    attachmentBatchId: expect.any(String),
  }));
});

it('surfaces actionable Settings guidance when screenshot upload fails due to artifact branch state and preserves draft text', async () => {
  const uuidUrl = `https://github.com/contoso/catalog-api/raw/${'a'.repeat(40)}/attachments/550e8400-e29b-41d4-a716-446655440000.png`;
  const proxy = '/api/connections/c1/attachments/receipt-uuid/preview';
  const problemCodes = [
    'ARTIFACT_BRANCH_DRIFTED',
    'ARTIFACT_BRANCH_NEEDS_RECOVERY',
    'CAPABILITY_UNAVAILABLE',
  ] as const;
  let attempt = 0;
  let issuePayload: Record<string, unknown> | undefined;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: [], hasMore: false });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    if (url.endsWith('/attachments') && init?.method === 'POST') {
      const idx = attempt++;
      if (idx < problemCodes.length) {
        return Response.json({ code: problemCodes[idx] }, { status: 409 });
      }
      return Response.json({
        id: 'receipt-uuid', url: uuidUrl, previewUrl: proxy,
        mimeType: 'image/png', sizeBytes: 68, displayName: 'screen.png',
      }, { status: 201 });
    }
    if (url.endsWith('/issues') && init?.method === 'POST') {
      issuePayload = JSON.parse(String(init.body)) as Record<string, unknown>;
      return Response.json({ issue: sampleIssue, description: { format: 'markdown', content: String(issuePayload['body'] ?? '') } }, { status: 201 });
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill('Artifact branch screenshot');
  await page.getByLabelText('Description (Markdown)').fill('Keep before  and after');
  const textarea = page.getByLabelText('Description (Markdown)').element() as HTMLTextAreaElement;
  const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), (c) => c.charCodeAt(0));
  const transfer = new DataTransfer();
  transfer.items.add(new File([bytes], 'screen.png', { type: 'image/png' }));

  const expectedPatterns = [
    /drifted.*Settings → Repository connections/i,
    /recovery.*Settings → Repository connections/i,
    /unavailable.*Settings → Repository connections/i,
  ];

  for (const pattern of expectedPatterns) {
    textarea.setSelectionRange(12, 12);
    textarea.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(page.getByRole('alert').element().textContent).toMatch(pattern));
    // Placeholder removed, all surrounding user text intact, no recovery buttons spawned
    expect(textarea.value).toBe('Keep before  and after');
    expect(page.getByRole('button', { name: 'Recheck screenshot' }).elements()).toHaveLength(0);
  }

  // Subsequent upload succeeds with attachments/<uuid>.png, renders authenticated same-origin preview, and submits receipts
  textarea.setSelectionRange(12, 12);
  textarea.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(textarea.value).toBe(`Keep before ![screenshot](${uuidUrl}) and after`));
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect.element(page.getByRole('img', { name: 'screenshot' })).toHaveAttribute('src', proxy);
  await page.getByRole('button', { name: 'Create work item', exact: true }).click();
  await vi.waitFor(() => expect(issuePayload).toMatchObject({
    body: `Keep before ![screenshot](${uuidUrl}) and after`,
    attachmentReceiptIds: ['receipt-uuid'],
    attachmentBatchId: expect.any(String),
  }));
});

it('recovers a lost upload response using the original command and can cancel a known effect', async () => {
  const pinned = `https://github.com/contoso/catalog-api/raw/${'a'.repeat(40)}/attachments/a.png`;
  const requests: Record<string, unknown>[] = [];
  let rechecks = 0;
  let cancelled = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: [], hasMore: false });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    if (url.endsWith('/attachments') && init?.method === 'POST') {
      requests.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      if (requests.length === 1) throw new TypeError('network failure');
      if (requests.length === 2 || requests.length === 4) return Response.json({ code: 'ATTACHMENT_UNCERTAIN', existingId: 'effect' }, { status: 409 });
      return Response.json({ id: 'receipt', url: pinned, previewUrl: '/api/connections/c1/attachments/receipt/preview',
        mimeType: 'image/png', sizeBytes: 68, displayName: 'screen.png' });
    }
    if (url.endsWith('/recheck')) {
      if (cancelled) return Response.json({ code: 'ATTACHMENT_ABANDONED' }, { status: 409 });
      rechecks += 1;
      return Response.json({ code: 'ATTACHMENT_RETRYABLE', existingId: 'effect' }, { status: 409 });
    }
    if (url.endsWith('/cancel')) {
      cancelled += 1;
      return new Response(cancelled === 1 ? 'failed' : null, { status: cancelled === 1 ? 500 : 204 });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill('Screenshot');
  await page.getByLabelText('Description (Markdown)').fill('original');
  const input = page.getByLabelText('Description (Markdown)').element() as HTMLTextAreaElement;
  const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), (c) => c.charCodeAt(0));
  const transfer = new DataTransfer();
  transfer.items.add(new File([bytes], 'screen.png', { type: 'image/png' }));
  input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole('button', { name: 'Recheck screenshot' })).toBeVisible();
  expect(input.value).toBe('original');
  await expect.element(page.getByRole('button', { name: 'Create work item', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Recheck screenshot' }).click();
  await expect.element(page.getByRole('button', { name: 'Cancel screenshot upload' })).toBeVisible();
  expect(requests[0]).toEqual(requests[1]);
  await page.getByRole('button', { name: 'Recheck screenshot' }).click();
  await vi.waitFor(() => expect(input.value).toContain(`![screenshot](${pinned})`));
  expect(rechecks).toBe(1);
  expect(requests[0]).toEqual(requests[2]);
  input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole('button', { name: 'Cancel screenshot upload' })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel screenshot upload' }).click();
  await expect.element(page.getByRole('alert'))
    .toHaveTextContent('Screenshot outcome is still uncertain. Recheck or cancel the upload.');
  await page.getByRole('button', { name: 'Cancel screenshot upload' }).click();
  await vi.waitFor(() => expect(cancelled).toBe(2));
  await expect.element(page.getByRole('button', { name: 'Create work item', exact: true })).toBeEnabled();
});

it.each([204, 503])('abandons the original screenshot batch only on explicit discard and reports a %i response', async (status) => {
  const notifyToast = vi.fn();
  const context = shellContext({ notifyToast });
  let batchId: string | undefined;
  const abandoned: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: [], hasMore: false });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    if (url.endsWith('/attachments')) {
      batchId = (JSON.parse(String(init?.body)) as { batchId: string }).batchId;
      return Response.json({ id: 'receipt', url: 'https://example.test/screen.png', previewUrl: '/api/connections/c1/attachments/receipt/preview',
        mimeType: 'image/png', sizeBytes: 68, displayName: 'screen.png' });
    }
    if (url.endsWith('/abandon') && init?.method === 'POST' && init.body === '{}') {
      abandoned.push(url);
      return new Response(null, { status });
    }
    return new Response(null, { status: 404 });
  });
  instance = mount(IssuesPage, { target, context });
  const open = page.getByRole('button', { name: 'New work item' });
  await open.click();
  const file = new File([Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), (c) => c.charCodeAt(0))],
    'screen.png', { type: 'image/png' });
  await page.elementLocator(target.querySelector('input[type="file"]')!).upload(file);
  await expect.element(page.getByText('Screenshot uploaded.')).toBeVisible();
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await unmount(instance);
  instance = mount(IssuesPage, { target, context });
  await open.click();
  await expect.element(page.getByLabelText('Description (Markdown)')).toHaveValue('![screenshot](https://example.test/screen.png)');
  expect(abandoned).toEqual([]);
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await vi.waitFor(() => expect(abandoned).toEqual([`/api/connections/c1/attachments/batches/${batchId}/abandon`]));
  await open.click();
  await expect.element(page.getByLabelText('Description (Markdown)')).toHaveValue('');
  await expect.element(page.getByText('Screenshot uploaded.')).not.toBeInTheDocument();
  if (status === 204) expect(notifyToast).not.toHaveBeenCalled();
  else expect(notifyToast).toHaveBeenCalledWith(expect.objectContaining({ kind: 'error', message: expect.stringMatching(/screenshots/i) }));
});

it('keeps a successful upload when repository scope changes during the request', async () => {
  const pending = Promise.withResolvers<Response>();
  const pinned = `https://github.com/contoso/catalog-api/raw/${'a'.repeat(40)}/attachments/a.png`;
  const other = { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'contoso/other' };
  const scope = new SvelteMap<string, string | null>([['value', null]]);
  const context = shellContext({});
  const ports = [...context.values()][0] as Record<string, unknown>;
  Object.defineProperty(ports, 'scope', { get: () => scope.get('value') });
  let uploads = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [...connections, other] });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    if (url.endsWith('/attachments')) { uploads += 1; return pending.promise; }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Description (Markdown)').fill('body');
  const input = page.getByLabelText('Description (Markdown)').element() as HTMLTextAreaElement;
  const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), (c) => c.charCodeAt(0));
  const transfer = new DataTransfer();
  transfer.items.add(new File([bytes], 'screen.png', { type: 'image/png' }));
  input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(uploads).toBe(1));
  scope.set('value', 'r2');
  await vi.waitFor(() => expect(page.getByText('contoso/other').elements().length).toBeGreaterThan(0));
  await expect.element(page.getByText(/Return to the original repository/)).toBeVisible();
  pending.resolve(Response.json({ id: 'receipt', url: pinned, previewUrl: '/api/connections/c1/attachments/receipt/preview',
    mimeType: 'image/png', sizeBytes: bytes.length, displayName: 'screen.png' }));
  await expect.element(page.getByLabelText('Description (Markdown)')).toHaveValue('');
  await expect.element(page.getByText('Screenshot uploaded.')).not.toBeInTheDocument();
  scope.set('value', 'r1');
  await vi.waitFor(() => expect((page.getByLabelText('Description (Markdown)').element() as HTMLTextAreaElement).value)
    .toContain(`![screenshot](${pinned})`));
});

it('counts unresolved effects and allows another upload after cancelling one', async () => {
  let uploads = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: [], hasMore: false });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    if (url.endsWith('/attachments')) {
      uploads += 1;
      return Response.json({ code: 'ATTACHMENT_UNCERTAIN', existingId: `effect-${uploads}` }, { status: 409 });
    }
    if (url.endsWith('/cancel') && init?.method === 'POST') return new Response(null, { status: 204 });
    if (url.endsWith('/recheck')) return Response.json({ code: 'ATTACHMENT_ABANDONED' }, { status: 409 });
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Description (Markdown)').fill('body');
  const input = page.getByLabelText('Description (Markdown)').element() as HTMLTextAreaElement;
  const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), (c) => c.charCodeAt(0));
  const transfer = new DataTransfer();
  transfer.items.add(new File([bytes], 'screen.png', { type: 'image/png' }));
  for (let i = 1; i <= ATTACHMENT_MAX_COUNT; i++) {
    input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(page.getByRole('button', { name: 'Cancel screenshot upload' }).elements()).toHaveLength(i));
  }
  input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole('alert')).toHaveTextContent('A work item can have at most 10 screenshots.');
  expect(uploads).toBe(ATTACHMENT_MAX_COUNT);
  (page.getByRole('button', { name: 'Cancel screenshot upload' }).elements()[0] as HTMLButtonElement).click();
  await vi.waitFor(() => expect(page.getByRole('button', { name: 'Cancel screenshot upload' }).elements()).toHaveLength(ATTACHMENT_MAX_COUNT - 1));
  input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(uploads).toBe(ATTACHMENT_MAX_COUNT + 1));
  expect(input.value).toBe('body');
});

it('prevents AI and recovery from racing and counts a confirmed cancelled upload', async () => {
  const draft = Promise.withResolvers<Response>();
  const pinned = `https://github.com/contoso/catalog-api/raw/${'a'.repeat(40)}/attachments/a.png`;
  let uploads = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: [], hasMore: false });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    if (url.endsWith('/issues/draft')) return draft.promise;
    if (url.endsWith('/attachments')) {
      uploads += 1;
      return Response.json({ code: 'ATTACHMENT_UNCERTAIN', existingId: `effect-${uploads}` }, { status: 409 });
    }
    if (url.endsWith('/cancel')) return new Response(null, { status: 204 });
    if (url.endsWith('/effect-1/recheck')) return Response.json({ id: 'receipt-1', url: pinned,
      previewUrl: '/api/connections/c1/attachments/receipt/preview', mimeType: 'image/png', sizeBytes: 68, displayName: 'screen.png' });
    if (url.endsWith('/recheck')) return Response.json({ id: 'receipt-2', url: pinned.replace('/a.png', '/b.png'),
      previewUrl: '/api/connections/c1/attachments/receipt-2/preview', mimeType: 'image/png', sizeBytes: 68, displayName: 'screen.png' });
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Description (Markdown)').fill('original');
  const input = page.getByLabelText('Description (Markdown)').element() as HTMLTextAreaElement;
  const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), (c) => c.charCodeAt(0));
  const transfer = new DataTransfer();
  transfer.items.add(new File([bytes], 'screen.png', { type: 'image/png' }));
  input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole('button', { name: 'Recheck screenshot' })).toBeVisible();
  await page.getByRole('button', { name: 'Enhance with AI' }).click();
  await expect.element(page.getByRole('button', { name: 'Recheck screenshot' })).toBeDisabled();
  await expect.element(page.getByRole('button', { name: 'Cancel screenshot upload' })).toBeDisabled();
  draft.resolve(Response.json({ title: 'Title', body: 'enhanced', labels: [] }));
  await expect.element(page.getByRole('button', { name: 'Recheck screenshot' })).toBeEnabled();
  await page.getByRole('button', { name: 'Recheck screenshot' }).click();
  await vi.waitFor(() => expect(input.value).toContain(`![screenshot](${pinned})`));
  input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole('button', { name: 'Cancel screenshot upload' })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel screenshot upload' }).click();
  await vi.waitFor(() => expect(page.getByRole('button', { name: 'Cancel screenshot upload' }).elements()).toHaveLength(0));
  expect(input.value).toContain(`![screenshot](${pinned})`);
  for (let i = 0; i < ATTACHMENT_MAX_COUNT - 2; i++) {
    input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(page.getByRole('button', { name: 'Cancel screenshot upload' }).elements()).toHaveLength(i + 1));
  }
  input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole('alert')).toHaveTextContent('A work item can have at most 10 screenshots.');
  expect(uploads).toBe(ATTACHMENT_MAX_COUNT);
});

it('does not reinsert removed pending placeholders and supports successful drop', async () => {
  const pending = Promise.withResolvers<Response>();
  const pinned = `https://github.com/contoso/catalog-api/raw/${'a'.repeat(40)}/attachments/c.png`;
  let uploads = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: [], hasMore: false });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    if (url.endsWith('/attachments') && init?.method === 'POST') {
      uploads += 1;
      const response = { id: `receipt${uploads}`, url: pinned, previewUrl: '/api/connections/c1/attachments/receipt/preview',
        mimeType: 'image/png', sizeBytes: 68, displayName: 'screen.png' };
      return uploads === 1 ? pending.promise : Response.json(response);
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Description (Markdown)').fill('original');
  const input = page.getByLabelText('Description (Markdown)').element() as HTMLTextAreaElement;
  const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), (c) => c.charCodeAt(0));
  const transfer = new DataTransfer();
  transfer.items.add(new File([bytes], 'screen.png', { type: 'image/png' }));
  input.setSelectionRange(0, 0);
  input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(uploads).toBe(1));
  input.value = 'owner edits';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  pending.resolve(Response.json({ id: 'receipt1', url: pinned, previewUrl: '/api/connections/c1/attachments/receipt/preview',
    mimeType: 'image/png', sizeBytes: bytes.length, displayName: 'screen.png' }));
  await expect.element(page.getByText('Screenshot uploaded.')).toBeVisible();
  expect(input.value).toBe('owner edits');
  input.setSelectionRange(6, 6);
  input.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(input.value).toBe(`owner ![screenshot](${pinned})edits`));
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
  instance = mount(IssuesPage, { target, context: shellContext({}) });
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
  instance = mount(IssuesPage, { target, context });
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
  instance = mount(IssuesPage, { target, context });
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
  instance = mount(IssuesPage, { target, context });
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

async function enhanceDraft(context = shellContext({})) {
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: labelChoices });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'test' });
    if (url.endsWith('/issues/draft')) return Response.json({ title: 'Revised', body: 'New content', labels: ['enhanced'] });
    if (url.endsWith('/issues/draft-field')) return Response.json({ field: 'title', value: 'Suggested title' });
    return Response.json({ freshness: 'current', items: [], nextCursor: null });
  });
  instance = mount(IssuesPage, { target, context });
  await page.getByRole('button', { name: 'New work item' }).click();
  const title = page.getByLabelText('Title');
  const body = page.getByLabelText('Description (Markdown)');
  await title.fill('First');
  await body.fill('Initial content');
  await page.getByRole('checkbox', { name: 'original' }).click();
  await page.getByRole('button', { name: 'Enhance with AI' }).click();
  await expect.element(title).toHaveValue('Revised');
  return { title, body };
}

it('selectively restores description and labels before undoing the rest of an AI edit', async () => {
  const { title, body } = await enhanceDraft();
  await page.getByRole('button', { name: 'Show what AI changed' }).click();
  await expect.element(page.getByRole('region', { name: 'Changes to labels' })).toMatchTextContent('+ enhanced');
  await page.getByRole('button', { name: 'Revert labels' }).click();
  await expect.element(page.getByRole('button', { name: 'Revert labels' })).not.toBeInTheDocument();
  await expect.element(page.getByRole('checkbox', { name: 'original' })).toBeChecked();
  await expect.element(body).toHaveValue('New content');
  await page.getByRole('button', { name: 'Revert description' }).click();
  await expect.element(body).toHaveValue('Initial content');
  await expect.element(title).toHaveValue('Revised');
  await page.getByRole('button', { name: 'Undo all AI changes' }).click();
  await expect.element(title).toHaveValue('First');
  await expect.element(page.getByRole('button', { name: 'Show what AI changed' })).not.toBeInTheDocument();
});

it('compares the applied AI draft, not later manual edits, across issue views', async () => {
  const { title, body } = await enhanceDraft();
  await title.fill('Later title');
  await body.fill('Later content');
  const bug = page.getByRole('checkbox', { name: 'bug' });
  await bug.click();
  await page.getByRole('button', { name: 'Closed', exact: true }).click();
  await expect.element(page.getByText('No closed issues match')).toBeVisible();
  await page.getByRole('button', { name: 'Show what AI changed' }).click();
  await expect.element(page.getByRole('region', { name: 'Changes to title' })).toMatchTextContent('+ Revised');
  await expect.element(page.getByRole('region', { name: 'Changes to description' })).toMatchTextContent('+ New content');
  const labels = page.getByRole('region', { name: 'Changes to labels' });
  await expect.element(labels).toMatchTextContent('+ enhanced');
  await expect.element(labels).not.toMatchTextContent('bug');
  await expect.element(title).toHaveValue('Later title');
  await expect.element(body).toHaveValue('Later content');
  await expect.element(bug).toBeChecked();
});

it.each(['Revert title', 'Revert description', 'Revert labels', 'Undo all AI changes', 'Undo AI edit'])(
  'protects later manual edits until the owner confirms %s', async (action) => {
    const confirm = vi.fn().mockResolvedValue(false);
    const { title, body } = await enhanceDraft(shellContext({ confirm }));
    const bug = page.getByRole('checkbox', { name: 'bug' });
    await title.fill('Later title');
    await body.fill('Later content');
    await bug.click();
    await page.getByRole('button', { name: 'Show what AI changed' }).click();
    const undo = page.getByRole('button', { name: action, exact: true });
    await undo.click();
    expect(confirm).toHaveBeenCalledOnce();
    await expect.element(title).toHaveValue('Later title');
    await expect.element(body).toHaveValue('Later content');
    await expect.element(bug).toBeChecked();

    confirm.mockResolvedValue(true);
    await undo.click();
    const all = action.startsWith('Undo');
    await expect.element(title).toHaveValue(all || action === 'Revert title' ? 'First' : 'Later title');
    await expect.element(body).toHaveValue(all || action === 'Revert description' ? 'Initial content' : 'Later content');
    if (all || action === 'Revert labels') {
      await expect.element(bug).not.toBeChecked();
      await expect.element(page.getByRole('checkbox', { name: 'original' })).toBeChecked();
    } else await expect.element(bug).toBeChecked();
  },
);

it('protects manual edits when undoing a follow-up field suggestion after enhancement', async () => {
  const confirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const { title, body } = await enhanceDraft(shellContext({ confirm }));
  await page.getByRole('button', { name: 'Generate title with AI' }).click();
  await expect.element(title).toHaveValue('Suggested title');
  await title.fill('Later title');
  const undo = page.getByRole('button', { name: 'Undo title AI edit' });
  await undo.click();
  await expect.element(title).toHaveValue('Later title');
  await undo.click();
  await expect.element(title).toHaveValue('Revised');
  await expect.element(body).toHaveValue('New content');
});

it('preserves exact label choices across field generation, enhancement, undo and creation', async () => {
  const choices = ['bug, urgent', ...Array.from({ length: 19 }, (_, i) => `label-${i}`)];
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: choices });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [], nextCursor: null });
    if (init?.method === 'POST') {
      calls.push({ url, body: JSON.parse(String(init.body)) as Record<string, unknown> });
      if (url.endsWith('/draft-field')) return Response.json({ field: 'labels', value: choices });
      if (url.endsWith('/draft')) return Response.json({ title: 'Enhanced', body: 'Enhanced body', labels: choices.slice(0, 10) });
      return Response.json({ issue: sampleIssue, description: { format: 'markdown', content: '' } }, { status: 201 });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill('Original');
  await page.getByRole('button', { name: 'Generate labels with AI' }).click();
  await expect.element(page.getByRole('checkbox', { name: 'bug, urgent' })).toBeChecked();
  await expect.element(page.getByText('Whole-draft AI considers the first 10 labels. Your full selection will be preserved.')).toBeVisible();
  await page.getByRole('button', { name: 'Enhance with AI' }).click();
  await expect.element(page.getByLabelText('Title')).toHaveValue('Enhanced');
  expect(calls[1]?.body['labels']).toEqual(choices.slice(0, 10));
  const lastLabel = page.getByRole('checkbox', { name: 'label-18' });
  await expect.element(lastLabel).toBeChecked();
  await lastLabel.click();
  await page.getByRole('button', { name: 'Show what AI changed' }).click();
  await expect.element(page.getByRole('region', { name: 'Changes to labels' })).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'Undo AI edit' }).click();
  await expect.element(page.getByLabelText('Title')).toHaveValue('Original');
  await expect.element(lastLabel).not.toBeChecked();
  await expect.element(page.getByRole('checkbox', { name: 'bug, urgent' })).toBeChecked();
  await lastLabel.click();
  await page.getByRole('button', { name: 'Create work item', exact: true }).click();
  await vi.waitFor(() => expect(calls[2]?.body['labels']).toEqual(choices));
});

it('preserves the draft when label choices fail and rejects unknown AI labels after retry', async () => {
  let attempts = 0;
  const calls: Record<string, unknown>[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.endsWith('/issue-create-options')) {
      return ++attempts === 1 ? new Response(null, { status: 503 }) : Response.json({ labels: ['bug, urgent'] });
    }
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url.endsWith('/issues/draft')) return Response.json({ title: 'Drafted', body: 'Drafted body', labels: ['invented'] });
    if (url.endsWith('/draft-field')) return Response.json({ field: 'labels', value: ['invented'] });
    if (url.endsWith('/issues') && init?.method === 'POST') {
      calls.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return Response.json({ issue: sampleIssue, description: { format: 'markdown', content: '' } }, { status: 201 });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill('Keep this');
  await expect.element(page.getByText('Labels could not be loaded. Your draft is preserved.')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Create work item', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Enhance with AI' }).click();
  await expect.element(page.getByLabelText('Title')).toHaveValue('Drafted');
  await expect.element(page.getByText('Label suggestions were not applied', { exact: false })).toBeVisible();
  await expect.element(page.getByRole('checkbox', { name: 'invented' })).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'Show what AI changed' }).click();
  await expect.element(page.getByRole('region', { name: 'Changes to labels' })).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'Create work item', exact: true }).click();
  await vi.waitFor(() => expect(calls).toHaveLength(1));
  expect(calls[0]?.['labels']).toBeUndefined();
});

it('preserves selections and rejects unknown AI labels after retrying label lookup', async () => {
  let attempts = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.endsWith('/issue-create-options')) {
      return ++attempts === 1 ? new Response(null, { status: 503 }) : Response.json({ labels: ['bug, urgent'], hasMore: false });
    }
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url.endsWith('/draft-field')) return Response.json({ field: 'labels', value: ['invented'] });
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill('Keep this');
  await expect.element(page.getByText('Labels could not be loaded. Your draft is preserved.')).toBeVisible();
  await page.getByRole('button', { name: 'Retry loading labels' }).click();
  await page.getByRole('checkbox', { name: 'bug, urgent' }).click();
  await page.getByRole('button', { name: 'Generate labels with AI' }).click();
  await expect.element(page.getByRole('alert')).toHaveTextContent('Could not generate labels. Try again.');
  await expect.element(page.getByRole('checkbox', { name: 'bug, urgent' })).toBeChecked();
  await expect.element(page.getByLabelText('Title')).toHaveValue('Keep this');
});

it('allows label-free drafting while label choices are still loading', async () => {
  const pending = Promise.withResolvers<Response>();
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.endsWith('/issue-create-options')) return pending.promise;
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url.endsWith('/issues/draft')) return Response.json({ title: 'Drafted', body: 'Body', labels: ['unknown'] });
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill('Original');
  await expect.element(page.getByText('Loading labels…')).toBeVisible();
  await page.getByRole('button', { name: 'Enhance with AI' }).click();
  await expect.element(page.getByLabelText('Title')).toHaveValue('Drafted');
  await expect.element(page.getByRole('button', { name: 'Create work item', exact: true })).toBeEnabled();
  await expect.element(page.getByRole('checkbox', { name: 'unknown' })).not.toBeInTheDocument();
  pending.resolve(Response.json({ labels: [], hasMore: false }));
});

it('selects and generates labels from later pages while retaining earlier selections', async () => {
  const calls: Record<string, unknown>[] = [];
  const first = Array.from({ length: 100 }, (_, i) => `label-${i}`);
  let pageAttempts = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: first, hasMore: true });
    if (url.endsWith('/issue-create-options?page=2')) {
      return ++pageAttempts === 1 ? new Response(null, { status: 503 }) : Response.json({ labels: ['later'], hasMore: false });
    }
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url.endsWith('/draft-field')) {
      calls.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({ field: 'labels', value: ['later'] });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill('Title');
  await page.getByRole('checkbox', { name: 'label-0', exact: true }).click();
  await page.getByRole('button', { name: 'Next labels' }).click();
  await expect.element(page.getByText('Labels could not be loaded. Your draft is preserved.')).toBeVisible();
  await expect.element(page.getByRole('checkbox', { name: 'label-0', exact: true })).toBeChecked();
  await page.getByRole('button', { name: 'Retry loading labels' }).click();
  await page.getByRole('checkbox', { name: 'later', exact: true }).click();
  await page.getByRole('button', { name: 'Previous labels' }).click();
  await expect.element(page.getByRole('checkbox', { name: 'later', exact: true })).toBeChecked();
  await page.getByRole('button', { name: 'Next labels' }).click();
  await page.getByRole('button', { name: 'Generate labels with AI' }).click();
  await vi.waitFor(() => expect(calls[0]?.['labelPage']).toBe(2));
  await page.getByRole('button', { name: 'Undo labels AI edit' }).click();
  await expect.element(page.getByRole('checkbox', { name: 'label-0', exact: true })).toBeChecked();
  await expect.element(page.getByRole('checkbox', { name: 'later', exact: true })).toBeChecked();
});

it('generates, retries, cancels and undoes individual create fields without changing siblings', async () => {
  const requests: { body: { field: string }; signal: AbortSignal; resolve: (response: Response) => void }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: labelChoices });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [], nextCursor: null });
    if (url.endsWith('/issues/draft')) return Response.json({ title: 'Whole draft', body: 'Whole body', labels: ['bug'] });
    if (url.endsWith('/issues/draft-field')) return await new Promise<Response>((resolve) => {
      requests.push({ body: JSON.parse(String(init?.body)) as { field: string }, signal: init?.signal as AbortSignal, resolve });
    });
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill('Original');
  await page.getByLabelText('Description (Markdown)').fill('Keep body');
  await page.getByRole('checkbox', { name: 'bug', exact: true }).click();
  await page.getByRole('button', { name: 'Generate title with AI' }).click();
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  expect(requests[0]?.body.field).toBe('title');
  await expect.element(page.getByRole('button', { name: 'Generating title…' })).toBeDisabled();
  await page.getByRole('button', { name: 'Generate description with AI' }).click();
  await vi.waitFor(() => expect(requests).toHaveLength(2));
  await page.getByRole('button', { name: 'Cancel description generation' }).click();
  expect(requests[1]?.signal.aborted).toBe(true);
  requests[1]?.resolve(Response.json({ field: 'description', value: 'Stale' }));
  requests[0]?.resolve(new Response(null, { status: 500 }));
  await expect.element(page.getByRole('alert')).toHaveTextContent('Could not generate title. Try again.');
  await page.getByRole('button', { name: 'Retry title' }).click();
  await vi.waitFor(() => expect(requests).toHaveLength(3));
  requests[2]?.resolve(Response.json({ field: 'title', value: 'Generated' }));
  await expect.element(page.getByLabelText('Title')).toHaveValue('Generated');
  await expect.element(page.getByLabelText('Description (Markdown)')).toHaveValue('Keep body');
  await expect.element(page.getByRole('checkbox', { name: 'bug', exact: true })).toBeChecked();
  await page.getByRole('button', { name: 'Undo title AI edit' }).click();
  await expect.element(page.getByLabelText('Title')).toHaveValue('Original');
  await page.getByRole('button', { name: 'Generate labels with AI' }).click();
  await vi.waitFor(() => expect(requests).toHaveLength(4));
  requests[3]?.resolve(Response.json({ field: 'title', value: 'Wrong field' }));
  await expect.element(page.getByRole('alert')).toHaveTextContent('Could not generate labels. Try again.');
  await page.getByRole('button', { name: 'Retry labels' }).click();
  await vi.waitFor(() => expect(requests).toHaveLength(5));
  requests[4]?.resolve(Response.json({ field: 'labels', value: Array.from({ length: 21 }, (_, i) => `label-${i}`) }));
  await expect.element(page.getByRole('alert')).toHaveTextContent('Could not generate labels. Try again.');
  await page.getByRole('button', { name: 'Retry labels' }).click();
  await vi.waitFor(() => expect(requests).toHaveLength(6));
  requests[5]?.resolve(Response.json({ field: 'labels', value: ['frontend'] }));
  await expect.element(page.getByRole('checkbox', { name: 'frontend', exact: true })).toBeChecked();
  await expect.element(page.getByLabelText('Title')).toHaveValue('Original');
  await page.getByRole('button', { name: 'Undo labels AI edit' }).click();
  await expect.element(page.getByRole('checkbox', { name: 'bug', exact: true })).toBeChecked();
  await page.getByRole('button', { name: 'Enhance with AI' }).click();
  await expect.element(page.getByLabelText('Title')).toHaveValue('Whole draft');
  await page.getByRole('button', { name: 'Generate title with AI' }).click();
  await vi.waitFor(() => expect(requests).toHaveLength(7));
  requests[6]?.resolve(Response.json({ field: 'title', value: 'Field draft' }));
  await expect.element(page.getByLabelText('Title')).toHaveValue('Field draft');
  await page.getByRole('button', { name: 'Undo AI edit' }).click();
  await expect.element(page.getByLabelText('Title')).toHaveValue('Original');
  await expect.element(page.getByRole('button', { name: 'Undo title AI edit' })).not.toBeInTheDocument();
});

it('shows automatic Sync progress and re-reads until the repository becomes current', { timeout: 15_000 }, async () => {
  let snapshotReads = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) {
      snapshotReads += 1;
      if (snapshotReads === 1) return Response.json({ freshness: 'unavailable', fetchedAt: null, items: null, nextCursor: null });
      if (snapshotReads === 2) return Response.json({ freshness: 'syncing', fetchedAt: null, items: null, nextCursor: null });
      return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [sampleIssue], nextCursor: null });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await expect.element(page.getByRole('alert')).toHaveTextContent('Could not load issues for contoso/catalog-api.');
  await vi.waitFor(() => expect(snapshotReads).toBeGreaterThan(1), { timeout: 6_000 });
  await expect.element(page.getByText('Syncing contoso/catalog-api in the background…')).toBeVisible();
  await vi.waitFor(() => expect(snapshotReads).toBeGreaterThan(2), { timeout: 6_000 });
  await expect.element(page.getByText('Add cursor pagination')).toBeVisible();
});

async function pullQueue(title = 'Adjust page size') {
  const repos = [connections[0]!, { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'contoso/web' }];
  const pulls = repos.map((repo) => Array.from({ length: 16 }, (_, i) => ({
    ...samplePull, key: String(101 + i), title: `${title} ${i}`, url: `https://github.com/${repo.name}/pull/${101 + i}`,
  })));
  const runs = repos.flatMap((repo, index) => pulls[index]!.map((pull, i) => ({
    runId: `${repo.id}-${pull.key}`, connectionId: repo.id, state: 'working', stage: 'build',
    pull: { number: Number(pull.key), url: pull.url }, createdAt: '2026-11-30', updatedAt: '2026-12-02',
    hasFailedChecks: i === index, pendingItems: [], usage: { measured: 2.3, unmeasuredSessions: 0 },
    pieces: [{ id: 'p', ordinal: 1, title: 'Request', state: 'implementing', checks: i === index ? 'failed' : 'pending' }],
  })));
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: repos });
    if (url === '/api/runs?range=10y') return Response.json({ runs });
    return Response.json({ freshness: 'current', fetchedAt: null, items: pulls[url.includes('/c1/') ? 0 : 1], nextCursor: null });
  });
  instance = mount(PullRequestsPage, { target, context: shellContext({}) });
  await expect.element(page.getByRole('link', { name: 'Open run for PR contoso/web#102' })).toBeVisible();
}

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
  instance = mount(IssuesPage, { target, context: shellContext({}) });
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

it('puts PRs awaiting the owner ahead of active work and leaves completed or unrelated rows last', async () => {
  const items = ['Unlinked', 'Completed', 'Active', 'Review'].map((title, i) => ({
    ...samplePull, title, key: String(i + 80), url: `https://github.com/contoso/catalog-api/pull/${i + 80}`,
  }));
  const runs = items.slice(1).map((row, i) => ({
    runId: `run-${row.key}`, connectionId: 'c1', state: i ? 'working' : 'completed',
    pull: { number: Number(row.key), url: row.url }, createdAt: '2026-11-30', updatedAt: '2026-12-02',
    pendingItems: i === 2 ? [{ kind: 'decision', label: 'Review' }] : [],
    pieces: [{ id: 'p', ordinal: 1, title: 'Request', state: 'implementing', checks: 'pending' }],
  }));
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.startsWith('/api/runs')) return Response.json({ runs });
    return Response.json({ items, freshness: 'current', nextCursor: null });
  });
  instance = mount(PullRequestsPage, { target, context: shellContext({}) });
  await expect.element(page.getByRole('link', { name: /Open run for PR .*#83/ })).toBeVisible();
  await page.getByRole('button', { name: 'Filters' }).click();
  const sort = page.getByLabelText('Sort pull requests');
  await sort.selectOptions('title');
  expect(target.querySelector('tbody tr')?.textContent).toContain('Active');
  await sort.selectOptions('active_run');
  const rows = target.querySelectorAll('tbody tr');
  expect(rows[0]?.textContent).toContain('Review');
  expect(rows[1]?.textContent).toContain('Active');
  (rows[0]!.querySelector<HTMLElement>('td[data-label=Checks]')!).focus();
  expect(document.activeElement?.textContent).toContain('Pending');
});

it('sorts ready pull requests before drafts and copies the full source branch of a disclosure', async () => {
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
  const ready = { ...samplePull, key: '91', title: 'Ready for review', draft: false };
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.startsWith('/api/runs')) return Response.json({ runs: [] });
    return Response.json({ items: [samplePull, ready], freshness: 'current', nextCursor: null });
  });
  try {
    instance = mount(PullRequestsPage, { target, context: shellContext({}) });
    await page.getByRole('button', { name: samplePull.title }).click();
    await page.getByRole('button', { name: 'Filters' }).click();
    await page.getByLabelText('Sort pull requests').selectOptions('ready_first');
    expect(target.querySelector('tbody tr')?.textContent).toContain(ready.title);
    await page.getByRole('button', { name: 'Copy branch' }).click();
    expect(write).toHaveBeenCalledWith('copilot/issue-42');
  } finally { write.mockRestore(); }
});

it('combines filters and closes a PR in place', async () => {
  await pullQueue();
  await page.getByRole('button', { name: 'Filters', exact: true }).click();
  await page.getByRole('combobox', { name: 'Recorded checks' }).selectOptions('Failed');
  expect(target.querySelectorAll('tbody tr')).toHaveLength(2);
  await page.getByLabelText('Repository', { exact: true }).selectOptions('c2');
  expect(target.querySelectorAll('tbody tr')).toHaveLength(1);
  const toggle = page.getByRole('button', { name: 'Adjust page size 1', exact: true });
  await toggle.click();
  await expect.element(page.getByRole('link', { name: 'Open Copilot session' })).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await expect.element(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect.element(toggle).toHaveFocus();
  await page.getByRole('button', { name: 'Clear filters' }).click();
  expect(target.querySelectorAll('tbody tr')).toHaveLength(32);
});

it('fits the laptop row budget at both desktop widths', async () => {
  target.style.marginTop = '57px';
  await pullQueue('Handle import pagination for PR');
  for (const [width, height, minimum] of [[1080, 720, 18], [1440, 900, 24]] as const) {
    await page.viewport(width, height);
    target.style.width = `${width - 242}px`;
    const wrap = page.getByRole('region', { name: 'Pull requests table' }).element();
    expect(wrap.scrollWidth).toBeLessThanOrEqual(wrap.clientWidth);
    const rows = [...target.querySelectorAll('tbody tr')].map((row) => row.getBoundingClientRect());
    expect(rows.filter((rect) => rect.top >= 0 && rect.bottom <= height).length).toBeGreaterThanOrEqual(minimum);
  }
});

it('separates no run, awaiting approval, passed and missing checks when cross-filtering', async () => {
  const pulls = ['Needs approval', 'Passed', 'Not checked', 'Only on GitHub'].map((title, index) => ({
    ...samplePull, title, key: String(101 + index), url: `${connections[0]!.repositoryUrl}/pull/${101 + index}`,
    draft: index === 0, origin: index === 3 ? 'other' : 'factory',
  }));
  const runs = pulls.slice(0, 3).map((pull, index) => ({
    runId: `run-${pull.key}`, connectionId: 'c1', state: 'working', createdAt: '2026-12-11', updatedAt: '2026-12-12',
    pull: { number: Number(pull.key), url: pull.url },
    pendingItems: index === 0 ? [{ kind: 'decision', label: 'Plan', detail: 'Review revision two', id: 'plan' }] : [],
    pieces: [{ state: index === 1 ? 'ready' : 'implementing', checks: ['awaiting_approval', 'passed', null][index] }],
    usage: { measured: index === 2 ? null : 0, unmeasuredSessions: index === 2 ? 1 : 0 },
  }));
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.startsWith('/api/runs?')) return Response.json({ runs });
    return Response.json({ items: pulls, freshness: 'current', fetchedAt: null, nextCursor: null });
  });
  instance = mount(PullRequestsPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: 'Filters', exact: true }).click();
  const association = page.getByLabelText('Run association');
  const status = page.getByLabelText('PR status');
  const checks = page.getByRole('combobox', { name: 'Recorded checks' });
  await association.selectOptions('pending');
  await status.selectOptions('Draft');
  await page.getByRole('button', { name: 'Needs approval' }).click();
  await expect.element(page.getByText('Plan: Review revision two')).toBeVisible();
  await expect.element(page.getByText('Recorded piece checks: Pending')).toBeVisible();
  await expect.element(page.getByRole('link', { name: 'Open run', exact: true })).toHaveAttribute('href', '/runs/run-101');
  await association.selectOptions('linked');
  await status.selectOptions('Open');
  await checks.selectOptions('Passed');
  await expect.element(page.getByRole('button', { name: 'Passed', exact: true })).toBeVisible();
  await checks.selectOptions('Unknown');
  await expect.element(page.getByRole('row', { name: /Not checked/ })).toMatchTextContent('—');
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await association.selectOptions('none');
  await page.getByLabelText('Origin').selectOptions('other');
  await page.getByRole('button', { name: 'Only on GitHub' }).click();
  await expect.element(page.getByRole('row').last()).toMatchTextContent('No Software Factory run is associated with this pull request');
  await expect.element(page.getByRole('link', { name: 'Open run', exact: true })).not.toBeInTheDocument();
});

it('loads an optional ten-year runs overview without blocking pull requests', async () => {
  const stalledRuns = Promise.withResolvers<Response>();
  let runsReads = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url === '/api/runs?range=10y') {
      runsReads += 1;
      return runsReads === 1 ? stalledRuns.promise : new Response(null, { status: 503 });
    }
    if (url.includes('/pull-requests?state=active')) {
      return Response.json({
        freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [samplePull], nextCursor: null,
      });
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(PullRequestsPage, { target, context: shellContext({}) });
  await expect.element(page.getByText('Implement cursor pagination')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Open run for PR contoso/catalog-api#84' })).toBeDisabled();
  expect(runsReads).toBe(1);
  stalledRuns.resolve(Response.json({ runs: [] }));
  await stalledRuns.promise;
  await unmount(instance);
  instance = undefined;

  instance = mount(PullRequestsPage, { target, context: shellContext({}) });
  await expect.element(page.getByText('Implement cursor pagination')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Open run for PR contoso/catalog-api#84' })).toBeDisabled();
  await expect.element(page.getByText('Unavailable', { exact: true })).toBeVisible();
  expect(runsReads).toBe(2);
});

it('updates the run action when the overview arrives and disables it after a failed refresh', async () => {
  const delayedRuns = Promise.withResolvers<Response>();
  let runsReads = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url === '/api/runs?range=10y') {
      runsReads += 1;
      return runsReads === 1 ? delayedRuns.promise : new Response(null, { status: 503 });
    }
    if (url.includes('/pull-requests?state=')) {
      return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [samplePull], nextCursor: null });
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(PullRequestsPage, { target, context: shellContext({}) });
  const name = 'Open run for PR contoso/catalog-api#84';
  await expect.element(page.getByRole('button', { name })).toBeDisabled();
  delayedRuns.resolve(Response.json({ runs: [
    {
      runId: 'run-84', connectionId: 'c1', state: 'working',
      pull: { number: 84, url: samplePull.url }, createdAt: '2026-12-02', updatedAt: '2026-12-02',
      ownership: { syncMode: 'mirrored', deviceId: 'dev-b', deviceName: 'Work-Laptop', epoch: 2 },
    },
  ] }));
  await expect.element(page.getByRole('link', { name })).toHaveAttribute('href', '/runs/run-84');
  await expect.element(page.getByText('Active on Work-Laptop', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Closed', exact: true }).click();
  await expect.element(page.getByRole('button', { name })).toBeDisabled();
  expect(runsReads).toBe(2);
});

it('single-flights stalled runs-overview reads across pull-request polls', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const stalledRuns = Promise.withResolvers<Response>();
  const second = { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'contoso/web' };
  let runsReads = 0;
  try {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/connections') return Response.json({ items: [connections[0]!, second] });
      if (url === '/api/runs?range=10y') {
        runsReads += 1;
        return stalledRuns.promise;
      }
      if (url.includes('/c1/pull-requests?')) {
        return Response.json({
          freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [samplePull], nextCursor: null,
        });
      }
      if (url.includes('/c2/pull-requests?')) {
        return Response.json({ freshness: 'syncing', fetchedAt: null, items: null, nextCursor: null });
      }
      return new Response(null, { status: 404 });
    }));

    instance = mount(PullRequestsPage, { target, context: shellContext({}) });
    await expect.element(page.getByText('Implement cursor pagination')).toBeVisible();
    expect(runsReads).toBe(1);
    await vi.advanceTimersByTimeAsync(8_500);
    expect(runsReads).toBe(1);
  } finally {
    stalledRuns.resolve(Response.json({ runs: [] }));
    await stalledRuns.promise;
    vi.useRealTimers();
  }
});

it('automatically syncs an unavailable repository once and displays recovered issues', async () => {
  let snapshotReads = 0;
  let syncRequests = 0;
  let operationRead = false;
  const operation = Promise.withResolvers<Response>();
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/connections/c1/sync' && init?.method === 'POST') {
      syncRequests += 1;
      return Response.json({ operationId: 'op-recover' }, { status: 202 });
    }
    if (url === '/api/operations/op-recover') {
      operationRead = true;
      return operation.promise;
    }
    if (url.includes('/issues?')) {
      snapshotReads += 1;
      if (snapshotReads === 1) return Response.json({
        freshness: 'unavailable', fetchedAt: null, items: null, nextCursor: null,
      });
      return Response.json({
        freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [sampleIssue], nextCursor: null,
      });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await vi.waitFor(() => expect(operationRead).toBe(true));
  await expect.element(page.getByText('Syncing contoso/catalog-api to reload issues…')).toBeVisible();
  expect(syncRequests).toBe(1);
  expect(target.querySelector('[role="alert"]')).toBeNull();
  operation.resolve(Response.json({
    id: 'op-recover', kind: 'sync_connection', state: 'completed', problemCode: null,
  }));
  await expect.element(page.getByText('Add cursor pagination')).toBeVisible();
  expect(syncRequests).toBe(1);
  expect(target.querySelector('[role="alert"]')).toBeNull();
});

it('shows one safe start-failure reason and does not retry automatic Sync', { timeout: 10_000 }, async () => {
  let syncRequests = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/connections/c1/sync' && init?.method === 'POST') {
      syncRequests += 1;
      return Response.json({ code: 'SYNC_REJECTED' }, { status: 503 });
    }
    if (url.includes('/issues?')) return Response.json({
      freshness: 'unavailable', fetchedAt: null, items: null, nextCursor: null,
    });
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await expect.element(page.getByRole('alert')).toHaveTextContent('Could not load issues for contoso/catalog-api.');
  await expect.element(page.getByText(/Automatic Sync could not be started\. Use Sync to try again\./)).toBeVisible();
  expect(syncRequests).toBe(1);
  await new Promise((resolve) => setTimeout(resolve, 4_200));
  expect(syncRequests).toBe(1);
  await expect.element(page.getByRole('button', { name: 'Sync', exact: true })).toBeEnabled();
});

it('shows one terminal operation error and exhausts retry for the failure episode', { timeout: 12_000 }, async () => {
  let syncRequests = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/connections/c1/sync' && init?.method === 'POST') {
      syncRequests += 1;
      return Response.json({ operationId: 'op-partial' }, { status: 202 });
    }
    if (url === '/api/operations/op-partial') return Response.json({
      id: 'op-partial', kind: 'sync_connection', state: 'partial', problemCode: 'PROVIDER_ERROR',
    });
    if (url.includes('/issues?')) {
      return Response.json({ freshness: 'unavailable', fetchedAt: null, items: null, nextCursor: null });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await expect.element(page.getByRole('alert')).toHaveTextContent('Could not load issues for contoso/catalog-api.');
  await expect.element(page.getByText(/Automatic Sync did not complete successfully\. Use Sync to try again\./)).toBeVisible();
  expect(syncRequests).toBe(1);
  await new Promise((resolve) => setTimeout(resolve, 4_200));
  expect(syncRequests).toBe(1);
  expect(target.querySelectorAll('[role="alert"]')).toHaveLength(1);
  await expect.element(page.getByRole('button', { name: 'Sync', exact: true })).toBeEnabled();
});

it('does not render rows from the previous issue-state episode after its replacement load fails', async () => {
  let issueState = 'open';
  let openReads = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) {
      const requestedState = /state=closed/.test(url) ? 'closed' : 'open';
      issueState = requestedState;
      if (requestedState === 'closed') return Response.json({ code: 'SNAPSHOT_UNAVAILABLE' }, { status: 503 });
      openReads += 1;
      return Response.json({
        freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [sampleIssue], nextCursor: null,
      });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await expect.element(page.getByText('Add cursor pagination')).toBeVisible();
  await page.getByRole('button', { name: 'Closed', exact: true }).click();
  await vi.waitFor(() => expect(issueState).toBe('closed'));
  await expect.element(page.getByText('Add cursor pagination')).not.toBeInTheDocument();
  await expect.element(page.getByRole('alert')).toHaveTextContent('Could not load issues for contoso/catalog-api.');
  expect(openReads).toBe(1);
});

it('does not post Sync while a repository reports an existing background Sync', async () => {
  const fetcher = vi.fn(async (url: string, _init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({
      freshness: 'syncing', fetchedAt: null, items: null, nextCursor: null,
    });
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal('fetch', fetcher);
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await expect.element(page.getByText('Syncing contoso/catalog-api in the background…')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Sync', exact: true })).toBeDisabled();
  expect(fetcher.mock.calls.some(([url, init]) =>
    String(url).endsWith('/sync') && (init as RequestInit | undefined)?.method === 'POST')).toBe(false);
});

it('manual Sync targets only repositories that are not already syncing', async () => {
  const second = { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'contoso/web-portal' };
  let c2Reads = 0;
  const synced: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]!, second] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.endsWith('/sync') && init?.method === 'POST') {
      synced.push(url);
      return Response.json({ operationId: 'op-c2' }, { status: 202 });
    }
    if (url === '/api/operations/op-c2') return Response.json({
      id: 'op-c2', kind: 'sync_connection', state: 'completed', problemCode: null,
    });
    if (url.includes('/c1/issues?')) return Response.json({
      freshness: 'syncing', fetchedAt: null, items: null, nextCursor: null,
    });
    if (url.includes('/c2/issues?')) {
      c2Reads += 1;
      return c2Reads === 1
        ? Response.json({ freshness: 'not_synced', fetchedAt: null, items: null, nextCursor: null })
        : Response.json({
          freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z',
          items: [{ ...sampleIssue, key: '84', title: 'Web portal issue' }], nextCursor: null,
        });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await expect.element(page.getByText(/contoso\/web-portal has not synced yet/)).toBeVisible();
  await page.getByRole('button', { name: 'Sync now', exact: true }).click();
  await expect.element(page.getByText('Web portal issue')).toBeVisible();
  expect(synced).toEqual(['/api/connections/c2/sync']);
});

it('shares the manual Sync in-flight guard and keeps manual re-entry usable', async () => {
  let snapshotReads = 0;
  let syncRequests = 0;
  const operation = Promise.withResolvers<Response>();
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/connections/c1/sync' && init?.method === 'POST') {
      syncRequests += 1;
      return Response.json({ operationId: 'op-manual' }, { status: 202 });
    }
    if (url === '/api/operations/op-manual') return operation.promise;
    if (url.includes('/issues?')) {
      snapshotReads += 1;
      return snapshotReads === 1
        ? Response.json({ freshness: 'not_synced', fetchedAt: null, items: null, nextCursor: null })
        : Response.json({
          freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [sampleIssue], nextCursor: null,
        });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  const syncNow = page.getByRole('button', { name: 'Sync now', exact: true });
  await expect.element(syncNow).toBeVisible();
  await userEvent.keyboard('s');
  await expect.element(page.getByText(/Syncing 1 of 1 repository/)).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Syncing…', exact: true })).toBeDisabled();
  await syncNow.click({ force: true }).catch(() => {});
  expect(syncRequests).toBe(1);
  operation.resolve(Response.json({
    id: 'op-manual', kind: 'sync_connection', state: 'completed', problemCode: null,
  }));
  await expect.element(page.getByText('Add cursor pagination')).toBeVisible();
  expect(syncRequests).toBe(1);
  await expect.element(page.getByRole('button', { name: 'Sync', exact: true })).toBeEnabled();
  await expect.element(page.getByText('Sync requested for 1 repository.')).toBeVisible();
});

async function startManualSync(context = shellContext({})) {
  const operation = Promise.withResolvers<Response>();
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'test' });
    if (url.endsWith('/sync')) return Response.json({ operationId: 'manual' }, { status: 202 });
    if (url === '/api/operations/manual') return operation.promise;
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: labelChoices });
    if (url.endsWith('/issues')) return Response.json({
      issue: { ...sampleIssue, run: null }, description: { format: 'markdown', content: '' },
    }, { status: 201 });
    return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
  });
  instance = mount(IssuesPage, { target, context });
  const sync = page.getByRole('button', { name: 'Sync', exact: true });
  await sync.click();
  await expect.element(page.getByText(/Syncing 1 of 1 repository/)).toBeVisible();
  return async () => {
    operation.resolve(Response.json({ id: 'manual', kind: 'sync_connection', state: 'completed', problemCode: null }));
    await expect.element(sync).toBeEnabled();
  };
}

it('does not revive manual Sync progress on returning to Open after completion in Closed', async () => {
  const finish = await startManualSync();
  await page.getByRole('button', { name: 'Closed', exact: true }).click();
  await expect.element(page.getByText('No closed issues match')).toBeVisible();
  await finish();
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  await expect.element(page.getByText('No open issues match')).toBeVisible();
  await expect.element(page.getByText(/Syncing 1 of 1 repository/)).not.toBeInTheDocument();
});

it('does not revive manual Sync progress when returning to a repository scope', async () => {
  const scope = new SvelteMap([['repo', 'r1']]);
  const context = shellContext({});
  Object.defineProperty([...context.values()][0], 'scope', { get: () => scope.get('repo') ?? null });
  const finish = await startManualSync(context);
  scope.delete('repo');
  await expect.element(page.getByText('All repositories')).toBeVisible();
  await finish();
  scope.set('repo', 'r1');
  await expect.element(page.getByText('r1 only')).toBeVisible();
  await expect.element(page.getByText(/Syncing 1 of 1 repository/)).not.toBeInTheDocument();
});

it('keeps a newer creation notice when manual Sync finishes', async () => {
  const finish = await startManualSync();
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill(sampleIssue.title);
  await page.getByRole('button', { name: 'Create work item', exact: true }).click();
  const created = page.getByText(/Created work item #42/);
  await expect.element(created).toBeVisible();
  await finish();
  await expect.element(created).toBeVisible();
});

it('does not let a superseded scope recovery consume the next scope attempt', async () => {
  let updateScope = () => {};
  const subscribe = createSubscriber((update) => { updateScope = update; });
  let scope: string | null = 'r1';
  const context = shellContext({});
  const shell = [...context.values()][0] as object;
  Object.defineProperty(shell, 'scope', { get() { subscribe(); return scope; } });
  const second = { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'contoso/web-portal' };
  const oldOperation = Promise.withResolvers<Response>();
  let oldOperationSettled = false;
  let c1Syncs = 0;
  let c2Syncs = 0;
  let c2Reloaded = false;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]!, second] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/connections/c1/sync' && init?.method === 'POST') {
      c1Syncs += 1;
      return Response.json({ operationId: 'op-old' }, { status: 202 });
    }
    if (url === '/api/connections/c2/sync' && init?.method === 'POST') {
      c2Syncs += 1;
      return Response.json({ operationId: 'op-new' }, { status: 202 });
    }
    if (url === '/api/operations/op-old') return oldOperation.promise;
    if (url === '/api/operations/op-new') return Response.json({
      id: 'op-new', kind: 'sync_connection', state: 'failed', problemCode: 'PROVIDER_ERROR',
    });
    if (url.includes('/c1/issues?')) return oldOperationSettled
      ? Response.json({
        freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z',
        items: [{ ...sampleIssue, key: '83', title: 'Old scope issue' }], nextCursor: null,
      })
      : Response.json({ freshness: 'unavailable', fetchedAt: null, items: null, nextCursor: null });
    if (url.includes('/c2/issues?')) {
      if (c2Syncs === 0) return Response.json({
        freshness: 'unavailable', fetchedAt: null, items: null, nextCursor: null,
      });
      c2Reloaded = true;
      return Response.json({ freshness: 'unavailable', fetchedAt: null, items: null, nextCursor: null });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context });
  await vi.waitFor(() => expect(c1Syncs).toBe(1));
  scope = null;
  updateScope();
  await vi.waitFor(() => expect(c2Syncs).toBe(1));
  await vi.waitFor(() => expect(c2Reloaded).toBe(true));
  expect(c1Syncs).toBe(1);
  expect(c2Syncs).toBe(1);
  oldOperationSettled = true;
  oldOperation.resolve(Response.json({
    id: 'op-old', kind: 'sync_connection', state: 'partial', problemCode: 'PROVIDER_ERROR',
  }));
  await expect.element(page.getByText('Old scope issue')).toBeVisible();
  await expect.element(page.getByRole('alert')).toHaveTextContent('Could not load issues for contoso/web-portal.');
  await expect.element(page.getByText(
    'contoso/web-portal: Automatic Sync did not complete successfully. Use Sync to try again.',
  )).toBeVisible();
  await expect.element(page.getByText(
    'contoso/catalog-api: Automatic Sync did not complete successfully. Use Sync to try again.',
  )).toBeVisible();
  expect(c2Reloaded).toBe(true);
});

it('keeps aggregate freshness at syncing while another repository has cached rows', async () => {
  const second = { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'contoso/web' };
  const reportFreshness = vi.fn();
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]!, second] });
    if (url.includes('/c1/issues?')) return Response.json({
      freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [sampleIssue], nextCursor: null,
    });
    if (url.includes('/c2/issues?')) return Response.json({
      freshness: 'syncing', fetchedAt: null, items: null, nextCursor: null,
    });
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({ reportFreshness }) });
  await expect.element(page.getByText('Add cursor pagination')).toBeVisible();
  await vi.waitFor(() => expect(reportFreshness).toHaveBeenLastCalledWith({ kind: 'syncing' }));
});
const runOptions = {
  copilotAccountId: 'copilot-1', start: { available: true },
  workModes: { github_managed: { available: true }, factory_managed: { available: false, reasonCode: 'MODE_DISABLED' } },
  models: {
    availability: { available: true },
    items: [
      { id: 'gpt-5', name: 'GPT-5', family: 'openai', supportedEfforts: ['low'], workModes: ['github_managed'] },
      { id: 'claude-sonnet-4', name: 'Claude Sonnet 4', family: 'anthropic', supportedEfforts: [], workModes: ['github_managed'] },
    ],
  },
  defaults: {
    workMode: 'github_managed', planner: { model: 'gpt-5' }, implementer: { model: 'gpt-5' },
    reviewer: { model: 'claude-sonnet-4' },
  },
  limits: { maxPieces: 6, maxParallel: 3, maxPlanRevisions: 3, maxReviewRounds: 2 },
};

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
  instance = mount(IssuesPage, { target, context: shellContext({}) });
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
  instance = mount(IssuesPage, { target, context: shellContext({}) });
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

  instance = mount(IssuesPage, { target, context: shellContext({}) });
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
  instance = mount(IssuesPage, { target, context: shellContext({}) });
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

it('ignores a previous view’s delayed pagination after switching to Archived', async () => {
  let releasePage: ((response: Response) => void) | undefined;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?state=archived')) return Response.json({
      freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z',
      items: [{ ...sampleIssue, key: '99', title: 'Archived result', state: 'closed', run: null }], nextCursor: null,
    });
    if (url.includes('/issues?state=open')) {
      const cursor = new URL(url, location.origin).searchParams.get('cursor');
      const n = cursor ? Number(cursor) : 1;
      if (n === 11) return new Promise<Response>((resolve) => { releasePage = resolve; });
      return Response.json({
        freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z',
        items: [{ ...sampleIssue, key: String(n), title: `Open page ${n}` }], nextCursor: String(n + 1),
      });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await expect.element(page.getByText(/Showing partial results/)).toBeVisible();
  await page.getByRole('button', { name: 'Load more', exact: true }).click();
  await vi.waitFor(() => expect(releasePage).toBeDefined());
  await page.getByRole('button', { name: 'Archived', exact: true }).click();
  await expect.element(page.getByText('Archived result')).toBeVisible();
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
  instance = mount(IssuesPage, { target, context: shellContext({}) });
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

it('preserves creation and run recovery when the Open reload fails', async () => {
  let created = false;
  let createCount = 0;
  const starts: { startRequestId: string; workItemKey: string }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') {
      return created ? new Response(null, { status: 503 }) : Response.json({ items: connections });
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
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await expect.element(page.getByText('No open issues match')).toBeVisible();
  await page.getByRole('button', { name: 'Archived', exact: true }).click();
  await expect.element(page.getByText('Archived work item')).toBeVisible();
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill('Created from archive');
  await page.getByRole('button', { name: 'Create work item and start agentic run', exact: true }).click();
  await expect.element(page.getByText('Issues are unavailable')).toBeVisible();
  await expect.element(page.getByText(/Created work item #98 in contoso\/catalog-api/)).toBeVisible();
  await expect.element(page.getByText('Work item #98 was created, but its run could not be started. The work item will not be created again.')).toBeVisible();
  await expect.element(page.getByText('Archived work item')).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'Retry starting run' }).click();
  await expect.element(page.getByText(/Created work item #98 in contoso\/catalog-api and started a run/)).toBeVisible();
  expect(createCount).toBe(1);
  expect(starts).toHaveLength(2);
  expect(starts[0]!.workItemKey).toBe('98');
  expect(starts[1]!.startRequestId).toBe(starts[0]!.startRequestId);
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
  instance = mount(IssuesPage, { target, context: shellContext({}) });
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

  instance = mount(IssuesPage, { target, context: shellContext({}) });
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

  // Create work item flow: cancel, switch repo, error first, success with body/labels, then title-only
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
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
    { title: 'New feature request', body: 'Details here', labels: ['enhancement', 'ui'] },
  ]));
  await expect.element(page.getByText(/Created work item #99/)).toBeVisible();
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByRole('button', { name: 'Close', exact: true }).click();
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
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await expect.element(page.getByText('No repositories connected')).toBeVisible();
  await unmount(instance);

  instance = mount(PullRequestsPage, { target, context: shellContext({}) });
  await expect.element(page.getByText('No repositories connected')).toBeVisible();
  await unmount(instance);

  // Unsynced + error states
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({ freshness: 'not_synced', fetchedAt: null, items: null, nextCursor: null });
    if (url.includes('/pull-requests?')) return Response.json({ freshness: 'not_synced', fetchedAt: null, items: null, nextCursor: null });
    return new Response(null, { status: 503 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await expect.element(page.getByText(/have not synced yet|has not synced yet/)).toBeVisible();
  await page.getByRole('button', { name: 'Sync now' }).click();
  await expect.element(page.getByText('Sync could not be started. Try again.')).toBeVisible();
  await unmount(instance);

  instance = mount(PullRequestsPage, { target, context: shellContext({}) });
  await expect.element(page.getByText(/have not synced yet|has not synced yet/)).toBeVisible();
  await page.getByRole('button', { name: 'Sync now' }).click();
  await expect.element(page.getByText('Sync could not be started. Try again.')).toBeVisible();
  await unmount(instance);

  // PR filters (Factory, Mine, Draft, Closed, Search), Sync, error + Retry
  let failPrs = true;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (failPrs) { failPrs = false; return new Response(null, { status: 503 }); }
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
  instance = mount(PullRequestsPage, { target, context: shellContext({ scope: 'r1', scopeName: 'contoso/catalog-api' }) });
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
  instance = mount(PullRequestsPage, { target, context: shellContext({}) });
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
  instance = mount(IssuesPage, { target, context: shellContext({ scope: 'r1', scopeName: 'contoso/catalog-api' }) });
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

  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill('Add a settings panel');
  await page.getByLabelText('Description (Markdown)').fill('## Summary\nAdd a panel.');
  await page.getByRole('checkbox', { name: 'ui', exact: true }).click();
  await page.getByRole('button', { name: 'Create work item', exact: true }).click();

  await expect.element(page.getByText('Add a settings panel')).toBeVisible();
  expect(sentPayload).toEqual({
    title: 'Add a settings panel', body: '## Summary\nAdd a panel.', labels: ['ui'],
  });
});

it('offers the unsaved work item, not the AI prompt, after an interrupted publish without retrying', async () => {
  const pulse = createShellPulse(() => false);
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
    instance = mount(IssuesPage, { target, context: shellContext({ pulse }) });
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

  instance = mount(IssuesPage, { target, context: shellContext({}) });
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
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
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

  instance = mount(IssuesPage, { target, context: shellContext({}) });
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

it('creates and starts a run with defaults while disabling every create action', async () => {
  let issueRequests = 0;
  const starts: unknown[] = [];
  let releaseIssue: (() => void) | undefined;
  const issueGate = new Promise<void>((resolve) => { releaseIssue = resolve; });
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: labelChoices });
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    if (url.includes('/run-options')) return Response.json(runOptions);
    if (url.endsWith('/issues') && init?.method === 'POST') {
      issueRequests++;
      await issueGate;
      return Response.json({
        issue: { ...sampleIssue, key: '90', title: 'Create and start', run: null, launch: { available: true } },
        description: { format: 'markdown', content: '' },
      }, { status: 201 });
    }
    if (url.endsWith('/runs') && init?.method === 'POST') {
      starts.push(JSON.parse(String(init.body)));
      return Response.json({ runId: 'run-90', state: 'planning' }, { status: 202 });
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: 'New work item' }).click();
  await expect.element(page.getByRole('button', { name: 'Create work item', exact: true })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Create work item and start agentic run', exact: true })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Create work item and start custom agentic run', exact: true })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Cancel', exact: true })).toBeVisible();
  await page.getByLabelText('Title').fill('Create and start');
  const button = page.getByRole('button', { name: 'Create work item and start agentic run', exact: true }).element() as HTMLButtonElement;
  button.click();
  button.click();
  await vi.waitFor(() => expect(issueRequests).toBe(1));
  await vi.waitFor(() => expect([...target.querySelectorAll<HTMLButtonElement>('form button')].every((control) => control.disabled))
    .toBe(true));
  releaseIssue?.();
  await vi.waitFor(() => expect(starts).toHaveLength(1));
  expect(starts[0]).toEqual({
    startRequestId: expect.stringMatching(/^[0-9a-f-]{36}$/), workItemKey: '90',
    copilotAccountId: 'copilot-1', workMode: 'github_managed', planner: { model: 'gpt-5' },
  });
  await expect.element(page.getByText(/created work item #90.*started a run/i)).toBeVisible();
  await expect.element(page.getByRole('link', { name: 'Open started run' })).toHaveAttribute('href', '/runs/run-90');
});

it('validates custom starts, preserves input on cancel, and starts with chosen options', async () => {
  const starts: unknown[] = [];
  let issueRequests = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: labelChoices });
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    if (url.includes('/run-options')) return Response.json(runOptions);
    if (url.endsWith('/issues') && init?.method === 'POST') {
      issueRequests++;
      return Response.json({
        issue: { ...sampleIssue, key: '91', title: 'Custom start', run: null, launch: { available: true } },
        description: { format: 'markdown', content: '' },
      }, { status: 201 });
    }
    if (url.endsWith('/runs') && init?.method === 'POST') {
      starts.push(JSON.parse(String(init.body)));
      return Response.json({ runId: 'run-91', state: 'planning' }, { status: 202 });
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: 'New work item' }).click();
  const custom = page.getByRole('button', { name: 'Create work item and start custom agentic run', exact: true });
  (custom.element() as HTMLButtonElement).click();
  expect(issueRequests).toBe(0);
  await page.getByLabelText('Title').fill('Custom start');
  await custom.click();
  const dialog = page.getByRole('dialog', { name: 'Custom agentic run' });
  await expect.element(dialog.getByLabelText('Model')).toHaveValue('gpt-5');
  await dialog.getByLabelText('Custom instructions (optional)').fill('Do not rewrite the API.');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(page.getByLabelText('Title')).toHaveValue('Custom start');
  expect(issueRequests).toBe(0);

  await custom.click();
  await expect.element(dialog.getByLabelText('Model')).toHaveValue('gpt-5');
  await dialog.getByLabelText('Model').selectOptions('claude-sonnet-4');
  await dialog.getByLabelText('Custom instructions (optional)').fill('Do not rewrite the API.');
  await dialog.getByRole('button', { name: 'Create work item and start run' }).click();
  await vi.waitFor(() => expect(starts).toHaveLength(1));
  expect(issueRequests).toBe(1);
  expect(starts[0]).toMatchObject({
    startRequestId: expect.stringMatching(/^[0-9a-f-]{36}$/), workItemKey: '91',
    copilotAccountId: 'copilot-1', workMode: 'github_managed', planner: { model: 'claude-sonnet-4' },
    customInstructions: 'Do not rewrite the API.',
  });
});

it('does not start after creation failure and retries only the run start after it fails', async () => {
  let createAttempts = 0;
  let startAttempts = 0;
  const startBodies: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: labelChoices });
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    if (url.includes('/run-options')) return Response.json(runOptions);
    if (url.endsWith('/issues') && init?.method === 'POST') {
      createAttempts++;
      if (createAttempts === 1) return new Response(null, { status: 403 });
      return Response.json({
        issue: { ...sampleIssue, key: '92', title: 'Retry start', run: null, launch: { available: true } },
        description: { format: 'markdown', content: '' },
      }, { status: 201 });
    }
    if (url.endsWith('/runs') && init?.method === 'POST') {
      startAttempts++;
      startBodies.push(JSON.parse(String(init.body)));
      return startAttempts === 1
        ? new Response(null, { status: 503 })
        : Response.json({ runId: 'run-92', state: 'planning' }, { status: 202 });
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill('Retry start');
  const start = page.getByRole('button', { name: 'Create work item and start agentic run', exact: true });
  await start.click();
  await expect.element(page.getByRole('alert')).toHaveTextContent(
    'Could not create the work item. Confirm the GitHub App has Issues: write permission on this repository.',
  );
  expect(startAttempts).toBe(0);
  await expect.element(page.getByLabelText('Title')).toHaveValue('Retry start');

  await start.click();
  await vi.waitFor(() => expect(target.querySelector('[role="alert"]')?.textContent).toContain(
    'Work item #92 was created, but its run could not be started. The work item will not be created again.',
  ));
  expect(createAttempts).toBe(2);
  expect(startAttempts).toBe(1);
  await expect.element(page.getByRole('button', { name: 'Start run', exact: true })).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'Retry starting run' }).click();
  await vi.waitFor(() => expect(startAttempts).toBe(2));
  expect(createAttempts).toBe(2);
  expect(startBodies[1]).toEqual(startBodies[0]);
  await expect.element(page.getByRole('link', { name: 'Open started run' })).toHaveAttribute('href', '/runs/run-92');
});

it.each(['options', 'receipt'])('retires a published issue when sign-out interrupts the launch %s', async (phase) => {
  const pending = Promise.withResolvers<Response>();
  let signedOut = false;
  let waiting = false;
  let starts = 0;
  const refreshSummary = vi.fn();
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return signedOut ? new Response(null, { status: 401 }) : Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: [] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'ok' });
    if (url.endsWith('/issues') && init?.method === 'POST') return Response.json({
      issue: { ...sampleIssue, run: null, launch: { available: true } }, description: { format: 'text', content: '' },
    }, { status: 201 });
    if (url.endsWith('/run-options')) {
      if (phase === 'receipt') return Response.json(runOptions);
      waiting = true;
      return pending.promise;
    }
    if (url.endsWith('/runs') && init?.method === 'POST') {
      starts++;
      waiting = true;
      return pending.promise;
    }
    return new Response(null, { status: 404 });
  });
  instance = mount(IssuesPage, { target, context: shellContext({ refreshSummary }) });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill(sampleIssue.title);
  await page.getByRole('button', { name: 'Create work item and start agentic run', exact: true }).click();
  await vi.waitFor(() => expect(waiting).toBe(true));
  signedOut = true;
  await page.getByRole('button', { name: 'Closed', exact: true }).click();
  await expect.element(page.getByText('Sign in to browse issues and start runs')).toBeVisible();
  pending.resolve(Response.json(phase === 'options' ? runOptions : { runId: 'run-42', state: 'planning' }));
  await new Promise(requestAnimationFrame);
  expect(starts).toBe(phase === 'receipt' ? 1 : 0);
  expect(refreshSummary).not.toHaveBeenCalled();
  expect(target.textContent).not.toContain('#42');
});

it('only offers a failed launch in its checked repository and retires its notice on sign-out', async () => {
  const other = { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'contoso/other' };
  const scope = new SvelteMap([['repo', 'r1']]);
  const context = shellContext({});
  Object.defineProperty([...context.values()][0], 'scope', { get: () => scope.get('repo') });
  const detail = Promise.withResolvers<Response>();
  let signal: AbortSignal | null | undefined;
  let signedOut = false;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return signedOut ? new Response(null, { status: 401 }) : Response.json({ items: [...connections, other] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'ok' });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: [] });
    if (url.includes('/issues?')) return Response.json({
      freshness: 'current', fetchedAt: null, items: url.includes('/c2/') ? [sampleIssue] : [], nextCursor: null,
    });
    if (url.endsWith('/issues/42')) {
      signal = init?.signal;
      return detail.promise;
    }
    if (url.endsWith('/issues') && init?.method === 'POST') return Response.json({
      issue: { ...sampleIssue, key: '93', title: 'Retry here', run: null, launch: { available: true } },
      description: { format: 'markdown', content: '' },
    }, { status: 201 });
    if (url.endsWith('/run-options')) return Response.json(runOptions);
    if (url.endsWith('/runs') && init?.method === 'POST') return new Response(null, { status: 503 });
    return new Response(null, { status: 404 });
  });
  instance = mount(IssuesPage, { target, context });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill('Retry here');
  await page.getByRole('button', { name: 'Create work item and start agentic run', exact: true }).click();
  const retry = page.getByRole('button', { name: 'Retry starting run' });
  await expect.element(retry).toBeVisible();
  scope.set('repo', 'r2');
  await page.getByRole('button', { name: sampleIssue.title }).click();
  await expect.element(retry).not.toBeInTheDocument();
  expect(target.textContent).not.toContain('#93');
  await expect.element(page.getByRole('button', { name: 'New work item' })).toBeEnabled();
  scope.set('repo', 'r1');
  await expect.element(retry).toBeVisible();
  expect(signal?.aborted).toBe(true);
  detail.resolve(Response.json({ issue: sampleIssue, description: { format: 'text', content: 'Obsolete' } }));
  signedOut = true;
  await page.getByRole('button', { name: 'Closed', exact: true }).click();
  await expect.element(page.getByText('Sign in to browse issues and start runs')).toBeVisible();
  expect(target.textContent).not.toContain('#93');
  await expect.element(retry).not.toBeInTheDocument();
});

it('keeps an unconfirmed start receipt retryable without changing its request', async () => {
  const starts: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: labelChoices });
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    if (url.includes('/run-options')) return Response.json(runOptions);
    if (url.endsWith('/issues') && init?.method === 'POST') return Response.json({
      issue: { ...sampleIssue, key: '93', title: 'Retry receipt', run: null, launch: { available: true } },
      description: { format: 'markdown', content: '' },
    }, { status: 201 });
    if (url.endsWith('/runs') && init?.method === 'POST') {
      starts.push(JSON.parse(String(init.body)));
      return starts.length === 1
        ? Response.json({ runId: 'not/a/run', state: 'planning' }, { status: 202 })
        : Response.json({ runId: 'run-93', state: 'planning' }, { status: 202 });
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill('Retry receipt');
  await page.getByRole('button', { name: 'Create work item and start agentic run', exact: true }).click();
  await vi.waitFor(() => expect(page.getByRole('button', { name: 'Retry starting run' }).element()).not.toBeNull());
  await page.getByRole('button', { name: 'Retry starting run' }).click();
  await vi.waitFor(() => expect(starts).toHaveLength(2));
  expect(starts[1]).toEqual(starts[0]);
  await expect.element(page.getByRole('link', { name: 'Open started run' })).toHaveAttribute('href', '/runs/run-93');
});

it('generates and enhances work items with AI, supports Preview and Undo, and handles AI errors', async () => {
  const draftCalls: unknown[] = [];
  let draftError: Response | null = null;
  let holdDraftResponse = false;
  let resolveDraftResponse: ((response: Response) => void) | undefined;
  let draftRequestSignal: AbortSignal | undefined;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: labelChoices });
    if (url === '/api/connections') return Response.json({ items: [connections[0]!] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [sampleIssue], nextCursor: null });
    if (url === '/api/connections/c1/issues/draft' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body));
      draftCalls.push(body);
      if (draftError) {
        const res = draftError;
        draftError = null;
        return res;
      }
      if (holdDraftResponse) {
        draftRequestSignal = init?.signal as AbortSignal;
        return await new Promise<Response>((resolve) => { resolveDraftResponse = resolve; });
      }
      return Response.json(
        (body as { mode?: string }).mode === 'generate'
          ? {
            title: 'Add webhook retry backoff with dead-letter visibility',
            body: '## Summary\n\nRetry failed webhooks with exponential backoff.\n\n## Acceptance criteria\n- [ ] Retries back off cleanly',
            labels: ['enhancement', 'backend'],
          }
          : {
            title: 'Add configurable webhook retry backoff and dead-letter queue',
            body: '## Summary\n\nEnhanced specification for webhook retries.',
            labels: ['enhancement', 'reliability'],
          },
      );
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: 'New work item' }).click();

  // Empty preview state
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect.element(page.getByText(/Nothing to preview yet/)).toBeVisible();
  await page.getByRole('button', { name: 'Write', exact: true }).click();

  // Generate mode error uses the Generate verb and preserves the prompt
  await page.getByLabelText(/Idea or enhancement prompt/).fill('Add webhook retry backoff');
  draftError = new Response(null, { status: 500 });
  await page.getByRole('button', { name: 'Generate with AI' }).click();
  await expect.element(page.getByRole('alert')).toHaveTextContent(
    'AI could not generate a work item because of an unexpected error. Try again; if it repeats, check the server logs. Your draft was left unchanged.',
  );

  // Generate from an idea prompt
  await page.getByRole('button', { name: 'Generate with AI' }).click();
  await expect.element(page.getByText('Generated a structured title, description, and labels — review before creating.')).toBeVisible();
  await expect.element(page.getByLabelText('Title')).toHaveValue('Add webhook retry backoff with dead-letter visibility');
  await expect.element(page.getByRole('checkbox', { name: 'enhancement', exact: true })).toBeChecked();
  await expect.element(page.getByRole('checkbox', { name: 'backend', exact: true })).toBeChecked();
  expect(draftCalls[1]).toMatchObject({ mode: 'generate', prompt: 'Add webhook retry backoff' });

  // Preview renders the structured Markdown
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect.element(page.getByRole('heading', { name: 'Summary' })).toBeVisible();
  await page.getByRole('button', { name: 'Write', exact: true }).click();

  // Enhance existing draft + Undo restores prior draft
  await page.getByRole('button', { name: 'Enhance with AI' }).click();
  await expect.element(page.getByText('Enhanced your draft with clear structure and acceptance criteria — review before creating.')).toBeVisible();
  await expect.element(page.getByLabelText('Title')).toHaveValue('Add configurable webhook retry backoff and dead-letter queue');
  expect(draftCalls[2]).toMatchObject({ mode: 'enhance', title: 'Add webhook retry backoff with dead-letter visibility' });
  await page.getByRole('button', { name: 'Show what AI changed' }).click();
  await page.getByRole('button', { name: 'Revert title' }).click();
  await expect.element(page.getByLabelText('Title')).toHaveValue('Add webhook retry backoff with dead-letter visibility');
  await expect.element(page.getByLabelText('Description (Markdown)')).toHaveValue('## Summary\n\nEnhanced specification for webhook retries.');
  await expect.element(page.getByRole('checkbox', { name: 'reliability', exact: true })).toBeChecked();
  await page.getByRole('button', { name: 'Hide AI changes' }).click();
  await page.getByLabelText('Title').fill('Add configurable webhook retry backoff and dead-letter queue');

  const beforeFailure = {
    idea: (page.getByLabelText(/Idea or enhancement prompt/).element() as HTMLTextAreaElement).value,
    title: (page.getByLabelText('Title').element() as HTMLInputElement).value,
    body: (page.getByLabelText('Description (Markdown)').element() as HTMLTextAreaElement).value,
    labels: [...target.querySelectorAll<HTMLInputElement>('fieldset input:checked')].map((element) => element.parentElement?.textContent?.trim()),
  };
  const failures = [
    { code: 'DRAFT_INVALID_RESPONSE', status: 502, guidance: 'valid response' },
    { code: 'DRAFT_TIMEOUT', status: 504, guidance: 'too long' },
    { code: 'DRAFT_NETWORK', status: 502, guidance: 'connection to AI failed' },
    { code: 'DRAFT_AUTH', status: 409, guidance: 'Copilot access is unavailable' },
    { code: 'DRAFT_RATE_LIMIT', status: 429, guidance: 'Too many AI draft requests' },
    { code: 'DRAFT_QUOTA', status: 429, guidance: 'quota is unavailable or exhausted' },
    { code: 'DRAFT_CANCELLED', status: 409, guidance: 'request was cancelled' },
    { code: 'DRAFT_INVALID_INPUT', status: 400, guidance: 'input is too large or invalid' },
    { code: 'DRAFT_UNKNOWN', status: 502, guidance: 'unexpected error' },
  ];
  const messages = new Set<string>();
  for (const { code, status, guidance } of failures) {
    draftError = Response.json({ code }, { status });
    await page.getByRole('button', { name: 'Enhance with AI' }).click();
    const alert = page.getByRole('alert');
    await vi.waitFor(() => {
      const content = alert.element().textContent ?? '';
      expect(content).toContain(guidance);
      expect(content).toContain('Your draft was left unchanged.');
    });
    const message = alert.element().textContent ?? '';
    expect(message).toBe(message.trim());
    expect(message).not.toMatch(/[\r\n]/);
    messages.add(message);
    await expect.element(page.getByLabelText(/Idea or enhancement prompt/)).toHaveValue(beforeFailure.idea);
    await expect.element(page.getByLabelText('Title')).toHaveValue(beforeFailure.title);
    await expect.element(page.getByLabelText('Description (Markdown)')).toHaveValue(beforeFailure.body);
    expect([...target.querySelectorAll<HTMLInputElement>('fieldset input:checked')].map((element) => element.parentElement?.textContent?.trim())).toEqual(beforeFailure.labels);
    await expect.element(page.getByRole('button', { name: 'Enhance with AI' })).toBeEnabled();
  }
  expect(messages).toHaveLength(failures.length);

  await page.getByRole('button', { name: 'Undo AI edit' }).click();
  await expect.element(page.getByLabelText('Title')).toHaveValue('Add webhook retry backoff with dead-letter visibility');
  await expect.element(page.getByRole('checkbox', { name: 'enhancement', exact: true })).toBeChecked();
  await expect.element(page.getByRole('checkbox', { name: 'backend', exact: true })).toBeChecked();

  // Two activations during one in-flight request produce one request; destroying the page aborts it.
  holdDraftResponse = true;
  const callCountBeforePending = draftCalls.length;
  const enhanceButton = page.getByRole('button', { name: 'Enhance with AI' }).element();
  enhanceButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  enhanceButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  await vi.waitFor(() => expect(draftCalls).toHaveLength(callCountBeforePending + 1));
  await expect.element(page.getByRole('button', { name: 'Enhancing with AI…' })).toBeDisabled();
  expect(draftRequestSignal?.aborted).toBe(false);
  await unmount(instance!);
  instance = undefined;
  expect(draftRequestSignal?.aborted).toBe(true);
  resolveDraftResponse?.(Response.json({
    title: 'Stale response',
    body: 'Must not be applied.',
    labels: ['stale'],
  }));
  await Promise.resolve();
  expect(target.textContent).toBe('');
});

it('shows staged optimistic placeholders until a generated draft replaces them together', async () => {
  let resolveDraft!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => { resolveDraft = resolve; });
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: labelChoices });
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url.endsWith('/issues/draft') && init?.method === 'POST') return pending;
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText(/Idea or enhancement prompt/).fill('Add retries');
  const status = target.querySelector('[role="status"][aria-live="polite"]');
  expect(status).not.toBeNull();
  expect(status?.textContent).toBe('');
  await cdp().send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    (page.getByRole('button', { name: 'Generate with AI' }).element() as HTMLButtonElement).click();
    await tick();
    for (const id of ['draft-loading-title', 'draft-loading-description', 'draft-loading-labels']) {
      expect(target.querySelector(`[data-testid="${id}"]`)).not.toBeNull();
    }
    const progress = target.querySelector('progress');
    expect(progress).not.toBeNull();
    expect(progress?.getAttribute('aria-label')).toBe('Estimated AI draft progress');
    expect(progress?.value).toBe(20);
    expect(target.querySelector('[role="status"][aria-live="polite"]')).toBe(status);
    expect(status?.textContent).toBe('Estimated progress: Extracting repository context…');
    expect(getComputedStyle(target.querySelector('[data-testid="draft-loading-title"]')!).animationName).not.toBe('none');
    await cdp().send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    expect(matchMedia('(prefers-reduced-motion: reduce)').matches).toBe(true);
    for (const id of ['draft-loading-title', 'draft-loading-description', 'draft-loading-labels']) {
      expect(getComputedStyle(target.querySelector(`[data-testid="${id}"]`)!).animationName).toBe('none');
    }
    expect(target.querySelector('button[type="submit"]:not([disabled])')).toBeNull();

    await vi.advanceTimersByTimeAsync(1_999);
    await tick();
    expect(progress?.value).toBe(20);
    await vi.advanceTimersByTimeAsync(1);
    await tick();
    expect(progress?.value).toBe(55);
    expect(status?.textContent).toBe('Estimated progress: Ranking relevant guidance…');
    await vi.advanceTimersByTimeAsync(2_999);
    await tick();
    expect(progress?.value).toBe(55);
    await vi.advanceTimersByTimeAsync(1);
    await tick();
    expect(progress?.value).toBe(85);
    expect(status?.textContent).toBe('Estimated progress: Building your draft…');
    resolveDraft(Response.json({ title: 'Retry deliveries', body: '## Requirements\n\nRetry safely.', labels: ['backend', 'reliability'] }));
  } finally {
    vi.useRealTimers();
    await cdp().send('Emulation.setEmulatedMedia', { features: [] });
  }
  await expect.element(page.getByLabelText('Title')).toHaveValue('Retry deliveries');
  await expect.element(page.getByLabelText('Description (Markdown)')).toHaveValue('## Requirements\n\nRetry safely.');
  await expect.element(page.getByRole('checkbox', { name: 'backend', exact: true })).toBeChecked();
  await expect.element(page.getByRole('checkbox', { name: 'reliability', exact: true })).toBeChecked();
  for (const id of ['draft-loading-title', 'draft-loading-description', 'draft-loading-labels']) {
    expect(target.querySelector(`[data-testid="${id}"]`)).toBeNull();
  }
  expect(target.querySelector('progress')).toBeNull();
  expect(target.querySelector('[role="status"][aria-live="polite"]')).toBe(status);
  expect(status?.textContent).toBe('');
  await page.getByRole('button', { name: 'Undo AI edit' }).click();
  await expect.element(page.getByLabelText('Title')).toHaveValue('');
  await expect.element(page.getByLabelText('Description (Markdown)')).toHaveValue('');
  await expect.element(page.getByRole('checkbox', { name: 'backend', exact: true })).not.toBeChecked();
  await expect.element(page.getByRole('checkbox', { name: 'reliability', exact: true })).not.toBeChecked();
});

it('clears loading when the scoped connection changes and ignores its late response', async () => {
  let updateScope = () => {};
  const subscribe = createSubscriber((update) => { updateScope = update; });
  let scope: string | null = 'r1';
  const context = shellContext({});
  const shell = [...context.values()][0] as object;
  Object.defineProperty(shell, 'scope', { get() { subscribe(); return scope; } });
  let resolveDraft!: (response: Response) => void;
  let draftSignal: AbortSignal | undefined;
  const pending = new Promise<Response>((resolve) => { resolveDraft = resolve; });
  const twoGitHub = [connections[0]!, { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'contoso/web-portal' }];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: labelChoices });
    if (url === '/api/connections') return Response.json({ items: twoGitHub });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url.endsWith('/issues/draft') && init?.method === 'POST') {
      draftSignal = init.signal ?? undefined;
      return pending;
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill('Keep this draft');
  await page.getByRole('button', { name: 'Enhance with AI' }).click();
  await vi.waitFor(() => expect(draftSignal).toBeDefined());
  await expect.element(page.getByTestId('draft-loading-title')).toBeVisible();
  scope = 'r2';
  updateScope();
  await vi.waitFor(() => expect(draftSignal?.aborted).toBe(true));
  await expect.element(page.getByLabelText('Title')).toHaveValue('');
  expect(target.querySelector('[data-testid="draft-loading-title"]')).toBeNull();
  expect(target.querySelector('progress')).toBeNull();
  let staleRead = false;
  const staleResponse = Response.json({ title: 'Stale response', body: 'Stale body', labels: ['stale'] });
  const staleJson = staleResponse.json.bind(staleResponse);
  staleResponse.json = async () => { const result: unknown = await staleJson(); staleRead = true; return result; };
  resolveDraft(staleResponse);
  await vi.waitFor(() => expect(staleRead).toBe(true));
  await expect.element(page.getByLabelText('Title')).toHaveValue('');
  scope = 'r1';
  updateScope();
  await expect.element(page.getByLabelText('Title')).toHaveValue('Keep this draft');
});

it('cancels a pending draft on close and ignores its stale response and timers after re-entry', async () => {
  const pending: Array<(response: Response) => void> = [];
  const signals: AbortSignal[] = [];
  const startedResolvers: Array<() => void> = [];
  const started = [0, 1].map(() => new Promise<void>((resolve) => { startedResolvers.push(resolve); }));
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: labelChoices });
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url.endsWith('/issues/draft') && init?.method === 'POST') {
      signals.push(init.signal!);
      return new Promise<Response>((resolve) => { pending.push(resolve); startedResolvers[pending.length - 1]!(); });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText(/Idea or enhancement prompt/).fill('Add retries');
  await expect.element(page.getByRole('button', { name: 'Generate with AI' })).toBeEnabled();
  const realTimeout = window.setTimeout.bind(window);
  const waitFor = async (condition: () => boolean) => {
    for (let attempt = 0; attempt < 100 && !condition(); attempt++) {
      await new Promise<void>((resolve) => realTimeout(resolve, 10));
      await tick();
    }
    expect(condition()).toBe(true);
  };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    (page.getByRole('button', { name: 'Generate with AI' }).element() as HTMLButtonElement).click();
    await started[0];
    await vi.advanceTimersByTimeAsync(1_000);
    (page.getByRole('button', { name: 'Close', exact: true }).element() as HTMLButtonElement).click();
    await tick();
    expect(signals[0]?.aborted).toBe(true);
    expect(target.querySelector('progress')).toBeNull();
    (page.getByRole('button', { name: 'New work item' }).element() as HTMLButtonElement).click();
    await tick();
    await waitFor(() => !(page.getByRole('button', { name: 'Generate with AI' }).element() as HTMLButtonElement).disabled);
    (page.getByRole('button', { name: 'Generate with AI' }).element() as HTMLButtonElement).click();
    await started[1];
    let staleRead = false;
    const staleResponse = Response.json({ title: 'Stale title', body: 'Stale body', labels: ['stale'] });
    const staleJson = staleResponse.json.bind(staleResponse);
    staleResponse.json = async () => { const result: unknown = await staleJson(); staleRead = true; return result; };
    pending[0]!(staleResponse);
    await waitFor(() => staleRead);
    await tick();
    expect(target.querySelector('progress')?.value).toBe(20);
    expect((page.getByLabelText('Title').element() as HTMLInputElement).value).toBe('');
    await vi.advanceTimersByTimeAsync(1_000);
    await tick();
    expect(target.querySelector('progress')?.value).toBe(20);
    await vi.advanceTimersByTimeAsync(1_000);
    await tick();
    expect(target.querySelector('progress')?.value).toBe(55);
    await vi.advanceTimersByTimeAsync(2_000);
    await tick();
    expect(target.querySelector('progress')?.value).toBe(55);
    await vi.advanceTimersByTimeAsync(1_000);
    await tick();
    expect(target.querySelector('progress')?.value).toBe(85);
    pending[1]!(Response.json({ title: 'Fresh title', body: 'Fresh body', labels: ['fresh'] }));
    await waitFor(() => !target.querySelector('progress'));
  } finally {
    vi.useRealTimers();
  }
  await expect.element(page.getByLabelText('Title')).toHaveValue('Fresh title');
  await expect.element(page.getByLabelText('Description (Markdown)')).toHaveValue('Fresh body');
  await expect.element(page.getByRole('checkbox', { name: 'fresh', exact: true })).toBeChecked();
});

it('rejects malformed successful draft responses without partially replacing the draft', async () => {
  let resolveDraft!: (response: Response) => void;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: labelChoices });
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url.endsWith('/issues/draft') && init?.method === 'POST') {
      return new Promise<Response>((resolve) => { resolveDraft = resolve; });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill('Original title');
  await page.getByLabelText('Description (Markdown)').fill('Original description');
  await page.getByRole('checkbox', { name: 'original', exact: true }).click();
  for (const malformed of [
    { title: 'Partial title', body: null, labels: ['changed'] },
    { title: 'Partial title', body: 'Partial description', labels: [42] },
  ]) {
    resolveDraft = undefined!;
    await page.getByRole('button', { name: 'Enhance with AI' }).click();
    await vi.waitFor(() => expect(resolveDraft).toBeDefined());
    await expect.element(page.getByTestId('draft-loading-description')).toBeVisible();
    resolveDraft(Response.json(malformed));
    await expect.element(page.getByRole('alert')).toHaveTextContent('AI could not enhance the work item with a valid response. Shorten the draft and try again. Your draft was left unchanged.');
    await expect.element(page.getByLabelText('Title')).toHaveValue('Original title');
    await expect.element(page.getByLabelText('Description (Markdown)')).toHaveValue('Original description');
    await expect.element(page.getByRole('checkbox', { name: 'original', exact: true })).toBeChecked();
    expect(target.querySelector('progress')).toBeNull();
    expect(target.querySelector('[data-testid="draft-loading-title"]')).toBeNull();
  }
});

it('prevents activating obscured Preview links while drafting and restores them on failure', async () => {
  let resolveDraft!: (response: Response) => void;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: labelChoices });
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url.endsWith('/issues/draft') && init?.method === 'POST') {
      return new Promise<Response>((resolve) => { resolveDraft = resolve; });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill('Original');
  await page.getByLabelText('Description (Markdown)').fill('[Reference](https://example.com/)');
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  const link = page.getByRole('link', { name: 'Reference' }).element() as HTMLAnchorElement;
  let activations = 0;
  link.addEventListener('click', (event) => { event.preventDefault(); activations++; });
  const clickLinkPosition = async () => {
    link.scrollIntoView();
    const rect = link.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    await cdp().send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await cdp().send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  };
  await page.getByRole('button', { name: 'Enhance with AI' }).click();
  await vi.waitFor(() => expect(resolveDraft).toBeDefined());
  expect(link.closest('.composer-preview')?.hasAttribute('inert')).toBe(true);
  await clickLinkPosition();
  link.focus();
  expect(document.activeElement).not.toBe(link);
  (page.getByRole('button', { name: 'Preview', exact: true }).element() as HTMLButtonElement).focus();
  await userEvent.tab();
  await userEvent.keyboard('{Enter}');
  expect(activations).toBe(0);

  resolveDraft(new Response(null, { status: 500 }));
  await expect.element(page.getByRole('alert')).toHaveTextContent('AI could not enhance the work item because of an unexpected error. Try again; if it repeats, check the server logs. Your draft was left unchanged.');
  expect(link.closest('.composer-preview')?.hasAttribute('inert')).toBe(false);
  link.focus();
  expect(document.activeElement).toBe(link);
  await clickLinkPosition();
  expect(activations).toBe(1);
  await page.getByRole('button', { name: 'Write', exact: true }).click();
  await expect.element(page.getByLabelText('Description (Markdown)')).toHaveValue('[Reference](https://example.com/)');
});

it('preserves an enhanced draft and undo on failure, and resets loading stages on retry and unmount', async () => {
  const pending: Array<(response: Response) => void> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: labelChoices });
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url.endsWith('/issues/draft') && init?.method === 'POST') {
      return new Promise<Response>((resolve) => { pending.push(resolve); });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill('Original');
  await page.getByLabelText('Description (Markdown)').fill('Original description');
  await page.getByRole('checkbox', { name: 'original', exact: true }).click();
  await page.getByRole('button', { name: 'Enhance with AI' }).click();
  await vi.waitFor(() => expect(pending).toHaveLength(1));
  pending[0]!(Response.json({ title: 'Enhanced', body: 'Enhanced description', labels: ['enhanced'] }));
  await expect.element(page.getByLabelText('Title')).toHaveValue('Enhanced');
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  const status = target.querySelector('[role="status"][aria-live="polite"]');
  expect(status?.textContent).toBe('');
  await page.getByRole('button', { name: 'Enhance with AI' }).click();
  await vi.waitFor(() => expect(pending).toHaveLength(2));
  expect(target.querySelector('[role="status"][aria-live="polite"]')).toBe(status);
  expect(status?.textContent).toBe('Estimated progress: Extracting repository context…');
  await expect.element(page.getByTestId('draft-loading-description')).toBeVisible();
  expect(target.querySelector('[data-testid="draft-loading-title"]')).not.toBeNull();
  expect(target.querySelector('[data-testid="draft-loading-labels"]')).not.toBeNull();
  pending[1]!(new Response(null, { status: 500 }));
  await expect.element(page.getByRole('alert')).toHaveTextContent('AI could not enhance the work item because of an unexpected error. Try again; if it repeats, check the server logs. Your draft was left unchanged.');
  expect(status?.textContent).toBe('');
  expect(target.querySelector('[data-testid="draft-loading-description"]')).toBeNull();
  await expect.element(page.getByText('Enhanced description')).toBeVisible();
  await expect.element(page.getByLabelText('Title')).toHaveValue('Enhanced');
  await expect.element(page.getByRole('checkbox', { name: 'enhanced', exact: true })).toBeChecked();
  await page.getByRole('button', { name: 'Undo AI edit' }).click();
  await expect.element(page.getByLabelText('Title')).toHaveValue('Original');
  await expect.element(page.getByText('Original description')).toBeVisible();
  await expect.element(page.getByRole('checkbox', { name: 'original', exact: true })).toBeChecked();

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    (page.getByRole('button', { name: 'Enhance with AI' }).element() as HTMLButtonElement).click();
    await tick();
    expect(target.querySelector('progress')?.value).toBe(20);
    expect(target.querySelector('[role="status"][aria-live="polite"]')).toBe(status);
    expect(status?.textContent).toBe('Estimated progress: Extracting repository context…');
    expect(target.textContent).toContain('Extracting repository context…');
    await vi.advanceTimersByTimeAsync(2_000);
    await tick();
    expect(target.querySelector('progress')?.value).toBe(55);
    await unmount(instance!);
    instance = undefined;
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5_000);
  } finally {
    vi.useRealTimers();
  }
});

it('opens the newest associated run and keeps unmatched pull requests disabled', async () => {
  const fetchMock = vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url === '/api/runs?range=10y') return Response.json({ runs: [
      { runId: 'old', connectionId: 'c1', pull: { number: 84, url: samplePull.url }, state: 'working', createdAt: '2026-12-01', updatedAt: '2026-12-01' },
      { runId: 'new:run', connectionId: 'c1', pull: { number: 84, url: `${samplePull.url}/files` }, state: 'completed', createdAt: '2026-12-02', updatedAt: '2026-12-02' },
      { runId: 'other', connectionId: 'c1', pull: { number: 86, url: 'https://github.com/contoso/catalog-api/pull/86' }, state: 'working', createdAt: '2026-12-03', updatedAt: '2026-12-03' },
    ] });
    if (url.includes('/pull-requests?state=')) {
      return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [
        samplePull,
        { ...samplePull, key: '85', title: 'Manual PR', url: 'https://github.com/contoso/catalog-api/pull/85', origin: 'mine' },
        { ...samplePull, key: '86', title: 'Active run PR', url: 'https://github.com/contoso/catalog-api/pull/86' },
      ], nextCursor: null });
    }
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);

  instance = mount(PullRequestsPage, { target, context: shellContext({}) });
  const link = page.getByRole('link', { name: 'Open run for PR contoso/catalog-api#84' });
  await expect.element(link).toHaveAttribute('href', '/runs/new%3Arun');
  await expect.element(page.getByRole('link', { name: 'Open run for PR contoso/catalog-api#86' })).toHaveAttribute('href', '/runs/other');
  const disabled = page.getByRole('button', { name: 'Open run for PR contoso/catalog-api#85' });
  await expect.element(disabled).toBeDisabled();
  await expect.element(disabled).toHaveAttribute('title', 'No Software Factory run is associated with this pull request');
  const descriptionId = disabled.element().getAttribute('aria-describedby');
  expect(descriptionId && document.getElementById(descriptionId)?.textContent).toBe('No Software Factory run is associated with this pull request.');
  expect(target.querySelector('th')?.textContent).toBe('PR');
  expect(target.textContent).not.toContain('Failing checks');
  await expect.element(page.getByRole('columnheader', { name: 'Recorded checks' })).toBeVisible();
  const anchor = link.element() as HTMLAnchorElement;
  const clicked = vi.fn((event: Event) => event.preventDefault());
  anchor.addEventListener('click', clicked);
  anchor.focus();
  await userEvent.keyboard('{Enter}');
  expect(clicked).toHaveBeenCalledOnce();
  expect(anchor.matches(':focus-visible')).toBe(true);
  await page.getByRole('button', { name: 'Implement cursor pagination' }).click();
  expect(target.querySelector('.detail-meta')?.textContent).toContain('Author: Alice');
  await expect.element(page.getByRole('link', { name: 'Open Copilot session' })).toBeVisible();
  expect(fetchMock.mock.calls.some(([url]) => url.includes('/checks'))).toBe(false);
});

it('shows signed-out panels cleanly for both Issues and Pull requests', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 401 })));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await expect.element(page.getByText('Sign in to browse issues and start runs')).toBeVisible();
  await unmount(instance);

  // Follows nextCursor pagination, surfaces unavailable repositories, and polls sync operations to completion
  const second = { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'contoso/outage-repo' };
  let opChecks = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]!, second] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/connections/c1/sync' && init?.method === 'POST') return Response.json({ operationId: 'op-sync-1' }, { status: 202 });
    if (url === '/api/connections/c2/sync' && init?.method === 'POST') return new Response(null, { status: 503 });
    if (url === '/api/operations/op-sync-1') {
      opChecks += 1;
      return Response.json({ id: 'op-sync-1', kind: 'sync', state: opChecks >= 2 ? 'partial' : 'running', problemCode: null });
    }
    if (url.includes('/c1/issues?state=open&cursor=p2')) {
      return Response.json({
        freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z',
        items: [{ ...sampleIssue, key: '99', title: 'Page two issue' }], nextCursor: null,
      });
    }
    if (url.includes('/c1/issues?state=open')) {
      return Response.json({
        freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z',
        items: [sampleIssue], nextCursor: 'p2',
      });
    }
    if (url.includes('/c2/issues?')) {
      return Response.json({ freshness: 'unavailable', fetchedAt: null, items: null, nextCursor: null });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await expect.element(page.getByText('Page two issue')).toBeVisible();
  await expect.element(page.getByRole('alert')).toHaveTextContent('Could not load issues for contoso/outage-repo.');
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await vi.waitFor(() => expect(opChecks).toBeGreaterThanOrEqual(2));
  await unmount(instance);

  // PullRequestsPage surfaces rejected snapshot reads and truncated partial results with Load more
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]!] });
    return new Response(null, { status: 502 });
  }));
  instance = mount(PullRequestsPage, { target, context: shellContext({}) });
  await expect.element(page.getByRole('alert')).toHaveTextContent('Could not load pull requests for contoso/catalog-api.');
  await unmount(instance);

  const pageOf = (url: string) => {
    const match = /cursor=(?:pr-)?cur-(\d+)/.exec(url);
    return match ? Number(match[1]) : 1;
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]!] });
    const n = pageOf(url);
    return Response.json({
      freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z',
      items: [{ ...sampleIssue, key: String(200 + n), title: `Paged issue ${n}` }],
      nextCursor: n >= 11 ? null : `cur-${n + 1}`,
    });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await expect.element(page.getByText(/Showing partial results for contoso\/catalog-api\./)).toBeVisible();
  await page.getByRole('button', { name: 'Load more', exact: true }).click();
  await expect.element(page.getByText('Paged issue 11')).toBeVisible();
  await unmount(instance);

  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]!] });
    const n = pageOf(url);
    return Response.json({
      freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z',
      items: [{ ...samplePull, key: String(300 + n), title: `Paged PR ${n}` }],
      nextCursor: n >= 11 ? null : `pr-cur-${n + 1}`,
    });
  }));
  instance = mount(PullRequestsPage, { target, context: shellContext({}) });
  await expect.element(page.getByText(/Showing partial results for contoso\/catalog-api\./)).toBeVisible();
  await page.getByRole('button', { name: 'Load more', exact: true }).click();
  await expect.element(page.getByText('Paged PR 11')).toBeVisible();
  await unmount(instance);

  // Load more recovers from SNAPSHOT_CHANGED by reloading from page 1 and resetting the cursor
  let snapshotChangedOnce = true;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]!] });
    if (url.includes('cursor=cur-11') && snapshotChangedOnce) {
      snapshotChangedOnce = false;
      return Response.json({ code: 'SNAPSHOT_CHANGED', message: 'Snapshot changed.' }, { status: 409 });
    }
    const n = pageOf(url);
    if (!snapshotChangedOnce) {
      return Response.json({
        freshness: 'current', fetchedAt: '2026-12-03T10:05:00.000Z',
        items: [{ ...sampleIssue, key: '900', title: 'Fresh snapshot issue' }],
        nextCursor: null,
      });
    }
    return Response.json({
      freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z',
      items: [{ ...sampleIssue, key: String(200 + n), title: `Paged issue ${n}` }],
      nextCursor: `cur-${n + 1}`,
    });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await expect.element(page.getByText(/Showing partial results for contoso\/catalog-api\./)).toBeVisible();
  await page.getByRole('button', { name: 'Load more', exact: true }).click();
  await expect.element(page.getByText('Fresh snapshot issue')).toBeVisible();
  await expect.element(page.getByText(/Showing partial results/)).not.toBeInTheDocument();
  await unmount(instance);

  // Unsynced work page auto-polls every 4s without overlapping a slow in-flight poll
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    let syncedNow = false;
    let slowResolve: (() => void) | undefined;
    let pollCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/connections') return Response.json({ items: [connections[0]!] });
      if (!syncedNow) return Response.json({ freshness: 'not_synced', fetchedAt: null, items: null, nextCursor: null });
      pollCalls += 1;
      if (pollCalls === 1) {
        await new Promise<void>((resolve) => { slowResolve = resolve; });
      }
      return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [sampleIssue], nextCursor: null });
    }));
    instance = mount(IssuesPage, { target, context: shellContext({}) });
    await expect.element(page.getByText(/has not synced yet\./)).toBeVisible();
    syncedNow = true;
    await vi.advanceTimersByTimeAsync(4_500);
    await vi.waitFor(() => expect(slowResolve).toBeDefined());
    // While the first poll is still in flight, another tick must not overlap or discard it.
    await vi.advanceTimersByTimeAsync(4_500);
    expect(pollCalls).toBe(1);
    slowResolve!();
    await expect.element(page.getByText('Add cursor pagination')).toBeVisible();
    // Once synced, another interval tick does not re-poll
    await vi.advanceTimersByTimeAsync(4_500);
    await unmount(instance);
    instance = undefined;

    // PullRequestsPage auto-polls unsynced repos too
    syncedNow = false;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/connections') return Response.json({ items: [connections[0]!] });
      if (!syncedNow) return Response.json({ freshness: 'not_synced', fetchedAt: null, items: null, nextCursor: null });
      return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [samplePull], nextCursor: null });
    }));
    instance = mount(PullRequestsPage, { target, context: shellContext({}) });
    await expect.element(page.getByText(/has not synced yet\./)).toBeVisible();
    syncedNow = true;
    await vi.advanceTimersByTimeAsync(4_500);
    await expect.element(page.getByText('Implement cursor pagination')).toBeVisible();
  } finally {
    vi.useRealTimers();
    await unmount(instance!);
    instance = undefined;
  }

  // Snapshot 401 propagates to signed-out panel rather than showing an empty list
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]!] });
    return new Response(null, { status: 401 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await expect.element(page.getByText('Sign in to browse issues and start runs')).toBeVisible();
  await unmount(instance);

  instance = mount(PullRequestsPage, { target, context: shellContext({}) });
  await expect.element(page.getByText('Sign in to track pull requests')).toBeVisible();
});

it('collapses PR details, shows syncing and multi-unsynced banners, and checks coverage on PullRequestsPage', async () => {
  const second = { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'contoso/web' };
  const uncheckedConn = { ...connections[0]!, id: 'c3', repoId: 'r3', name: 'contoso/hidden', access: 'unchecked' };
  const passingPull = {
    ...samplePull, key: '85', title: 'Passing PR',
  };
  let phase: 'list' | 'syncing' | 'unsynced' = 'list';
  const currentPhase = (): 'list' | 'syncing' | 'unsynced' => phase;
  let connectionReads = 0;
  const checkAccess = vi.fn(async () => {});
  const pendingSync = Promise.withResolvers<Response>();

  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') {
      connectionReads += 1;
      if (currentPhase() === 'unsynced') return Response.json({ items: [connections[0]!, second] });
      return Response.json({ items: [connections[0]!, uncheckedConn] });
    }
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.endsWith('/sync') && init?.method === 'POST') return pendingSync.promise;
    if (url.includes('/pull-requests?')) {
      if (currentPhase() === 'syncing') return Response.json({ freshness: 'syncing', fetchedAt: null, items: null, nextCursor: null });
      if (currentPhase() === 'unsynced') return Response.json({ freshness: 'not_synced', fetchedAt: null, items: null, nextCursor: null });
      return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [samplePull, passingPull], nextCursor: null });
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(PullRequestsPage, { target, context: shellContext({ checkAccess }) });
  await expect.element(page.getByText('Passing PR')).toBeVisible();

  // Expand then collapse the PR detail row
  const toggle = page.getByRole('button', { name: 'Implement cursor pagination' });
  await toggle.click();
  await expect.element(toggle).toHaveAttribute('aria-expanded', 'true');
  await toggle.click();
  await expect.element(toggle).toHaveAttribute('aria-expanded', 'false');

  // Coverage Check access reloads PullRequestsPage
  const beforeCheck = connectionReads;
  await page.getByRole('button', { name: 'Check access to contoso/hidden' }).click();
  await vi.waitFor(() => expect(connectionReads).toBeGreaterThan(beforeCheck));
  expect(checkAccess).toHaveBeenCalledWith('c3');

  // Re-entrant syncScope guard while syncing
  const syncBtn = page.getByRole('button', { name: 'Sync', exact: true }).element() as HTMLButtonElement;
  syncBtn.click();
  await vi.waitFor(() => expect(syncBtn.disabled).toBe(true));
  syncBtn.disabled = false;
  syncBtn.click();
  pendingSync.resolve(Response.json({}));
  await pendingSync.promise;
  await vi.waitFor(() => expect(page.getByRole('button', { name: 'Sync', exact: true }).element()).not.toBeDisabled());
  await unmount(instance);

  // Switching expanded PR details
  const pr2 = { ...samplePull, key: '86', title: 'Second PR' };
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]!] });
    if (url.includes('/pull-requests?')) {
      return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [samplePull, pr2], nextCursor: null });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(PullRequestsPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: 'Implement cursor pagination' }).click();
  await page.getByRole('button', { name: 'Second PR' }).click();
  await expect.element(page.getByRole('button', { name: 'Implement cursor pagination' })).toHaveAttribute('aria-expanded', 'false');
  await expect.element(page.getByRole('button', { name: 'Second PR' })).toHaveAttribute('aria-expanded', 'true');
  await unmount(instance);

  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    let pollPhase: 'syncing' | 'unavailable' | 'done' = 'syncing';
    let pollReads = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/connections') return Response.json({ items: [connections[0]!] });
      pollReads += 1;
      if (pollPhase === 'syncing') return Response.json({ freshness: 'syncing', fetchedAt: null, items: null, nextCursor: null });
      if (pollPhase === 'unavailable') return Response.json({ freshness: 'unavailable', fetchedAt: null, items: null, nextCursor: null });
      return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [samplePull], nextCursor: null });
    }));
    instance = mount(PullRequestsPage, { target, context: shellContext({}) });
    await expect.element(page.getByText('Syncing contoso/catalog-api in the background…')).toBeVisible();
    pollPhase = 'unavailable';
    await vi.advanceTimersByTimeAsync(4_500);
    await expect.element(page.getByRole('alert')).toHaveTextContent('Could not load pull requests for contoso/catalog-api.');
    pollPhase = 'done';
    await vi.advanceTimersByTimeAsync(4_500);
    await expect.element(page.getByText('Implement cursor pagination')).toBeVisible();
    expect(pollReads).toBeGreaterThanOrEqual(3);
  } finally {
    vi.useRealTimers();
    await unmount(instance!);
    instance = undefined;
  }

  // Multiple unsynced repos banner ("have not synced yet")
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]!, second] });
    return Response.json({ freshness: 'not_synced', fetchedAt: null, items: null, nextCursor: null });
  }));
  instance = mount(PullRequestsPage, { target, context: shellContext({}) });
  await expect.element(page.getByText(/contoso\/catalog-api, contoso\/web have not synced yet\./)).toBeVisible();
});

it('covers IssuesPage search, RunLaunch start, composer edge cases, coverage refresh, and scope-sync boundaries', async () => {
  const second = { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'contoso/web' };
  const uncheckedConn = { ...connections[0]!, id: 'c3', repoId: 'r3', name: 'contoso/hidden', access: 'unchecked' };
  const openLaunchIssue = {
    ...sampleIssue, key: '77', title: 'Launchable issue', author: null,
    launch: { available: true }, run: null,
  };
  const refreshSummary = vi.fn();
  const checkAccess = vi.fn(async () => {});
  let connectionReads = 0;
  let runOptionsMode: 'unavailable' | 'ok' = 'ok';
  let createdCount = 0;

  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: labelChoices });
    if (url === '/api/connections') {
      connectionReads += 1;
      return Response.json({ items: [connections[0]!, second, uncheckedConn] });
    }
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.includes('/c1/issues?')) {
      return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [openLaunchIssue], nextCursor: null });
    }
    if (url.includes('/c2/issues?')) {
      return Response.json({ freshness: 'not_synced', fetchedAt: null, items: null, nextCursor: null });
    }
    if (url === '/api/connections/c1/issues/77') {
      return Response.json({
        issue: openLaunchIssue, description: { format: 'text', content: 'Body text' },
        comments: { items: [], nextCursor: null },
      });
    }
    if (url.endsWith('/run-options')) {
      return Response.json(runOptionsMode === 'unavailable'
        ? { ...runOptions, start: { available: false, reasonCode: 'MODE_DISABLED' } }
        : runOptions);
    }
    if (url.endsWith('/runs') && init?.method === 'POST') {
      return Response.json({ runId: `run-${++createdCount}`, state: 'planning' }, { status: 202 });
    }
    if (url.endsWith('/issues') && init?.method === 'POST') {
      const n = ++createdCount;
      return Response.json({
        issue: { ...openLaunchIssue, key: String(500 + n), title: `Created ${n}` },
        description: { format: 'markdown', content: '' },
      }, { status: 201 });
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(IssuesPage, { target, context: shellContext({ refreshSummary, checkAccess }) });
  await expect.element(page.getByText('Launchable issue')).toBeVisible();

  // Clicking already-active Open button is a no-op
  const readsBeforeNoop = connectionReads;
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  expect(connectionReads).toBe(readsBeforeNoop);

  // Search filters out non-matching issues (including author: null)
  const search = page.getByLabelText('Search issues');
  await search.fill('no-such-issue');
  await expect.element(page.getByText('No open issues match')).toBeVisible();
  await search.fill('');
  await expect.element(page.getByText('Launchable issue')).toBeVisible();

  // Coverage Check access reloads IssuesPage
  await page.getByRole('button', { name: 'Check access to contoso/hidden' }).click();
  await vi.waitFor(() => expect(connectionReads).toBeGreaterThan(readsBeforeNoop));
  expect(checkAccess).toHaveBeenCalledWith('c3');

  // Expand launchable issue and start a run via RunLaunch onStarted callback
  await page.getByRole('button', { name: 'Launchable issue' }).click();
  await page.getByRole('button', { name: 'Start run', exact: true }).click();
  await expect.element(page.getByRole('link', { name: 'Open started run' })).toBeVisible();
  expect(refreshSummary).toHaveBeenCalled();

  // Create one work item first (selecting second repo), then create a second work item with start failing on unavailable run options and retrying
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Repository').selectOptions('c2');
  // Whitespace-only title submit guard
  await page.getByLabelText('Title').fill('   ');
  target.querySelector('form.composer')?.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
  await page.getByLabelText('Title').fill('First created');
  await page.getByRole('button', { name: 'Create work item', exact: true }).click();
  await expect.element(page.getByText(/Created work item #502 in contoso\/web/)).toBeVisible();

  runOptionsMode = 'unavailable';
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill('Second created');
  await page.getByRole('button', { name: 'Create work item and start agentic run', exact: true }).click();
  await expect.element(page.getByRole('button', { name: 'Retry starting run' })).toBeVisible();

  runOptionsMode = 'ok';
  await page.getByRole('button', { name: 'Retry starting run' }).click();
  await expect.element(page.getByText(/and started a run\./)).toBeVisible();
  await unmount(instance);

  // Stale issue detail responses (resolve & reject) + re-entrant syncScope and startPendingRun guards
  const issue2 = { ...sampleIssue, key: '78', title: 'Second issue', run: null, launch: { available: true } };
  const detail1Ok = Promise.withResolvers<Response>();
  const detail1Err = Promise.withResolvers<Response>();
  const pendingRetry = Promise.withResolvers<Response>();
  const pendingSync = Promise.withResolvers<Response>();
  let detail1Calls = 0;
  let runStarts = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: labelChoices });
    if (url === '/api/connections') return Response.json({ items: [connections[0]!] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.endsWith('/sync') && init?.method === 'POST') return pendingSync.promise;
    if (url.endsWith('/issues') && init?.method === 'POST') {
      return Response.json({
        issue: { ...openLaunchIssue, key: '599', title: 'Guarded run' },
        description: { format: 'markdown', content: '' },
      }, { status: 201 });
    }
    if (url.endsWith('/run-options')) return Response.json(runOptions);
    if (url.endsWith('/runs') && init?.method === 'POST') {
      runStarts += 1;
      return runStarts === 1 ? new Response(null, { status: 500 }) : pendingRetry.promise;
    }
    if (url.includes('/issues/77')) {
      detail1Calls += 1;
      return detail1Calls === 1 ? detail1Ok.promise : detail1Err.promise;
    }
    if (url.includes('/issues/78')) {
      return Response.json({ issue: issue2, description: { format: 'text', content: 'Issue two body' }, comments: { items: [], nextCursor: null } });
    }
    if (url.includes('/issues?')) {
      return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [openLaunchIssue, issue2], nextCursor: null });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: 'Launchable issue' }).click();
  await page.getByRole('button', { name: 'Second issue' }).click();
  await expect.element(page.getByText('Issue two body')).toBeVisible();
  detail1Ok.resolve(Response.json({ issue: openLaunchIssue, description: { format: 'text', content: 'Stale ok' }, comments: { items: [], nextCursor: null } }));
  await detail1Ok.promise;
  await page.getByRole('button', { name: 'Launchable issue' }).click();
  await page.getByRole('button', { name: 'Second issue' }).click();
  detail1Err.reject(new Error('stale err'));
  await detail1Err.promise.catch(() => {});

  // Re-entrant syncScope guard on IssuesPage
  const syncBtn = page.getByRole('button', { name: 'Sync', exact: true }).element() as HTMLButtonElement;
  syncBtn.click();
  await vi.waitFor(() => expect(syncBtn.disabled).toBe(true));
  syncBtn.disabled = false;
  syncBtn.click();
  pendingSync.resolve(Response.json({}));
  await pendingSync.promise;
  await vi.waitFor(() => expect(page.getByRole('button', { name: 'Sync', exact: true }).element()).not.toBeDisabled());

  // Re-entrant startPendingRun guard on IssuesPage
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill('Guarded run');
  await page.getByRole('button', { name: 'Create work item and start agentic run', exact: true }).click();
  await expect.element(page.getByRole('button', { name: 'Retry starting run' })).toBeVisible();
  const retryBtn = page.getByRole('button', { name: 'Retry starting run' }).element() as HTMLButtonElement;
  retryBtn.click();
  await vi.waitFor(() => expect(retryBtn.disabled).toBe(true));
  retryBtn.disabled = false;
  retryBtn.click();
  pendingRetry.resolve(Response.json({ runId: 'run-guarded', state: 'planning' }, { status: 202 }));
  await pendingRetry.promise;
  await expect.element(page.getByText(/and started a run\./)).toBeVisible();
  await unmount(instance);

  // Two unsynced repos + scopeName null fallback + stale AI draft CSRF & error after closing composer
  const csrfDeferred = Promise.withResolvers<Response>();
  const draftDeferred = Promise.withResolvers<Response>();
  let holdCsrf = true;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: labelChoices });
    if (url === '/api/connections') return Response.json({ items: [connections[0]!, second] });
    if (url === '/api/auth/csrf') return holdCsrf ? csrfDeferred.promise : Response.json({ csrfToken: 'tok' });
    if (url.endsWith('/issues/draft') && init?.method === 'POST') return draftDeferred.promise;
    return Response.json({ freshness: 'not_synced', fetchedAt: null, items: null, nextCursor: null });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await expect.element(page.getByText(/contoso\/catalog-api, contoso\/web have not synced yet\./)).toBeVisible();
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText(/Idea or enhancement prompt/).fill('Draft idea');
  await page.getByRole('button', { name: 'Generate with AI' }).click();
  // Close composer while /api/auth/csrf is in flight
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  csrfDeferred.resolve(Response.json({ csrfToken: 'tok' }));
  await csrfDeferred.promise;

  // Now hold /issues/draft, close composer, then reject it
  holdCsrf = false;
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByRole('button', { name: 'Generate with AI' }).click();
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  draftDeferred.reject(new Error('network fail'));
  await draftDeferred.promise.catch(() => {});
  await unmount(instance);

  // scope-sync edge cases: null scopeName, null items across pages, non-SNAPSHOT_CHANGED loadMore error, multi-batch truncation, and aborted sync op wait
  let loadMoreFail = false;
  const pageOf = (url: string) => {
    const match = /cursor=cur-(\d+)/.exec(url);
    return match ? Number(match[1]) : 1;
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]!] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.endsWith('/sync') && init?.method === 'POST') return Response.json({ operationId: 'op-slow' }, { status: 202 });
    if (url === '/api/operations/op-slow') return Response.json({ id: 'op-slow', kind: 'sync', state: 'running', problemCode: null });
    if (url.includes('cursor=cur-11') && loadMoreFail) return new Response(null, { status: 500 });
    const n = pageOf(url);
    if (n === 1 || n === 2) {
      return Response.json({
        freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z',
        items: null, nextCursor: `cur-${n + 1}`,
      });
    }
    return Response.json({
      freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z',
      items: [{ ...sampleIssue, key: String(600 + n), title: `Batch issue ${n}` }],
      nextCursor: n >= 25 ? null : `cur-${n + 1}`,
    });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({ scope: 'r1', scopeName: null }) });
  await expect.element(page.getByText('r1 only', { exact: true })).toBeVisible();
  await expect.element(page.getByText(/Showing partial results for contoso\/catalog-api\./)).toBeVisible();
  // Load more stays truncated because 25 pages > 20; then a null-items unavailable batch clears truncation cleanly
  let loadMoreNullItems = false;
  await page.getByRole('button', { name: 'Load more', exact: true }).click();
  await expect.element(page.getByText('Batch issue 20')).toBeVisible();
  await expect.element(page.getByText(/Showing partial results for contoso\/catalog-api\./)).toBeVisible();
  loadMoreNullItems = true;
  const originalFetch = globalThis.fetch;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (loadMoreNullItems && url.includes('cursor=cur-21')) {
      return Response.json({ freshness: 'unavailable', fetchedAt: null, items: null, nextCursor: null });
    }
    return originalFetch(url, init);
  }));
  await page.getByRole('button', { name: 'Load more', exact: true }).click();
  await expect.element(page.getByText(/Showing partial results for contoso\/catalog-api\./)).not.toBeInTheDocument();
  loadMoreNullItems = false;
  vi.stubGlobal('fetch', originalFetch);

  // Trigger Sync with perpetually-running operation, then unmount to abort waitForSyncOperation
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await vi.waitFor(() => expect(page.getByRole('button', { name: 'Syncing…' }).element()).toBeDisabled());
  await unmount(instance);

  // Non-SNAPSHOT_CHANGED error during Load more rethrows and resets loadingMore
  loadMoreFail = true;
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await expect.element(page.getByText(/Showing partial results for contoso\/catalog-api\./)).toBeVisible();
  const unhandled = vi.fn();
  const onRejection = (event: PromiseRejectionEvent) => { event.preventDefault(); unhandled(event.reason); };
  window.addEventListener('unhandledrejection', onRejection);
  try {
    await page.getByRole('button', { name: 'Load more', exact: true }).click();
    await vi.waitFor(() => expect(unhandled).toHaveBeenCalled());
  } finally {
    window.removeEventListener('unhandledrejection', onRejection);
  }
});

it('generates and undoes title and description fields with AI and rejects invalid field responses', async () => {
  let titleAttempts = 0;
  let descAttempts = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]!] });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: labelChoices });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [], nextCursor: null });
    if (url.endsWith('/draft-field') && init?.method === 'POST') {
      const { field } = JSON.parse(String(init.body)) as { field: string };
      if (field === 'title') {
        titleAttempts++;
        return titleAttempts === 1 ? Response.json({ field: 'title', value: '' }) : Response.json({ field: 'title', value: 'AI Title' });
      }
      descAttempts++;
      return descAttempts === 1 ? Response.json({ field: 'description', value: 123 }) : Response.json({ field: 'description', value: 'AI Description' });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill('My title');
  await page.getByLabelText('Description (Markdown)').fill('My body');

  await page.getByRole('button', { name: 'Generate title with AI' }).click();
  await page.getByRole('button', { name: 'Retry title' }).click();
  await expect.element(page.getByLabelText('Title')).toHaveValue('AI Title');
  await page.getByRole('button', { name: 'Undo title AI edit' }).click();
  await expect.element(page.getByLabelText('Title')).toHaveValue('My title');

  await page.getByRole('button', { name: 'Generate description with AI' }).click();
  await page.getByRole('button', { name: 'Retry description' }).click();
  await expect.element(page.getByLabelText('Description (Markdown)')).toHaveValue('AI Description');
  // Non-empty issue edit dialog open/close and save flow on IssuesPage (covers onClose, onSaved, editedRows reconciliation).
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]!] });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: labelChoices });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [sampleIssue], nextCursor: null });
    if (url.endsWith('/issues/42') && init?.method === 'PATCH') {
      return Response.json({ issue: { ...sampleIssue, title: 'Edited title', revision: 'rev-2' } });
    }
    if (url.includes('/issues/42')) {
      return Response.json({
        issue: { ...sampleIssue, revision: 'rev-1' },
        description: { format: 'markdown', content: 'Body' },
        edit: {
          available: true,
          revision: 'rev-1',
          fields: [
            { name: 'title', required: true, generation: 'available', value: sampleIssue.title },
            { name: 'description', required: false, generation: 'available', value: { format: 'markdown', content: 'Body' } },
          ],
        },
        fields: [],
        related: [],
        comments: { items: [], nextCursor: null },
      });
    }
    return new Response(null, { status: 404 });
  }));
  await unmount(instance);
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: new RegExp(sampleIssue.title) }).click();
  await page.getByRole('button', { name: 'Edit work item #42' }).click();
  await expect.element(page.getByRole('dialog', { name: 'Edit work item #42' })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect.element(page.getByRole('dialog', { name: 'Edit work item #42' })).not.toBeInTheDocument();

  await page.getByRole('button', { name: 'Edit work item #42' }).click();
  await page.getByRole('dialog').getByLabelText('Title', { exact: true }).fill('Edited title');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect.element(page.getByText(/Updated work item #42/)).toBeVisible();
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
  instance = mount(IssuesPage, { target, context: shellContext({}) });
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
  instance = mount(IssuesPage, { target, context: shellContext({}) });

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

  instance = mount(IssuesPage, { target, context: shellContext({}) });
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

it('displays a duplicate-run collision banner offering Stop local run and Stop remote run', async () => {
  const posts: { url: string; body: unknown }[] = [];
  let issueListLoads = 0;
  let remoteStops = 0;
  let localStops = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]!] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/copilot/accounts') {
      return Response.json({
        defaultAccountId: 'acc-1',
        items: [{ id: 'acc-1', host: 'github.com', accountLabel: 'alice', state: 'connected', entitlement: 'verified' }],
      });
    }
    if (url.includes('/issues?')) {
      issueListLoads += 1;
      return Response.json({
        freshness: 'current',
        fetchedAt: '2026-12-10T10:00:00.000Z',
        items: [sampleIssue],
        nextCursor: null,
      });
    }
    if (url.startsWith('/api/runs?')) {
      return Response.json({
        days: 7, range: '7d', repositories: [], unchecked: [],
        runs: [
          {
            runId: 'run-local-2', connectionId: 'c1', repoId: 'r1', repoName: 'contoso/catalog-api',
            workItemKey: '42', title: 'Add cursor pagination', issueUrl: sampleIssue.url,
            state: 'working', workMode: 'github_managed', stage: 'build',
            attention: null, pendingItems: [], pull: null, pieces: [], liveSessions: 1,
            plannerModel: 'claude-sonnet-5', usage: { measured: null, unmeasuredSessions: 0, premiumRequests: null },
            hasFailedChecks: false, usedAllReviewRounds: false, planRevisions: 1,
            createdAt: '2026-12-10T10:00:00.000Z', updatedAt: '2026-12-10T10:05:00.000Z',
            ownership: { syncMode: 'owned', deviceId: 'dev-a', deviceName: 'Home-PC', epoch: 1 },
          },
          {
            runId: 'run-remote-1', connectionId: 'c1', repoId: 'r1', repoName: 'contoso/catalog-api',
            workItemKey: '42', title: 'Add cursor pagination', issueUrl: sampleIssue.url,
            state: 'working', workMode: 'github_managed', stage: 'build',
            attention: null, pendingItems: [], pull: null, pieces: [], liveSessions: 1,
            plannerModel: 'claude-sonnet-5', usage: { measured: null, unmeasuredSessions: 0, premiumRequests: null },
            hasFailedChecks: false, usedAllReviewRounds: false, planRevisions: 1,
            createdAt: '2026-12-10T09:50:00.000Z', updatedAt: '2026-12-10T10:04:00.000Z',
            ownership: { syncMode: 'mirrored', deviceId: 'dev-b', deviceName: 'Work-Laptop', epoch: 2 },
          },
        ],
        summary: {
          runsInFlight: 2, activeSessions: 2, needsYouRuns: 0, needsYouHasDecision: false,
          oldestWaitAt: null, prsOpened: 0, prsMerged: 0, prsClosedUnmerged: 0,
          credits: { measured: null, unmeasuredSessions: 0, premiumRequests: null },
          medianCreditsPerMergedPr: { value: null, sampleSize: 0 },
          dailyCredits: [], dailyRunsInFlight: [], models: [],
          friction: { usedAllReviewRounds: 0, failedChecks: 0, agentQuestions: 0, planRevisionsRequested: 0, strayChanges: 0, retries: 0 },
        },
      });
    }
    if (url === '/api/runs/run-remote-1/takeover-preview') {
      return Response.json({
        runId: 'run-remote-1', state: 'working', workMode: 'github_managed', ownerDeviceName: 'Work-Laptop',
        epoch: 2, snapshotBlobSha: 'd'.repeat(40), lastSnapshotAt: '2026-12-10T11:30:00.000Z',
        liveDeviceWarning: false, provenanceVerified: true, provenanceReason: null,
        models: { planner: 'claude-sonnet-5', implementer: 'gpt-5', reviewer: 'claude-sonnet-5', merger: 'gpt-5' },
        customInstructions: null, pendingFeedback: null, pieceRetryGuidance: [], conflictGuidance: null,
      });
    }
    if (init?.method === 'POST') {
      posts.push({ url, body: init.body ? JSON.parse(String(init.body)) : {} });
      if (url === '/api/runs/run-remote-1/takeover') {
        remoteStops += 1;
        if (remoteStops === 1) return Response.json({ code: 'TEMPORARILY_UNAVAILABLE' }, { status: 503 });
      }
      if (url === '/api/runs/run-local-2/stop') {
        localStops += 1;
        if (localStops === 1) return Response.json({ code: 'TEMPORARILY_UNAVAILABLE' }, { status: 503 });
      }
      return Response.json(url.endsWith('/takeover') ? { run: { runId: 'run-remote-1', state: 'stopping' } } : { operationId: 'op-1' }, { status: url.endsWith('/takeover') ? 200 : 202 });
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await expect.element(page.getByRole('button', { name: 'Stop local run' })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Stop remote run' })).toBeVisible();

  await page.getByRole('button', { name: 'Stop remote run' }).click();
  await expect.element(page.getByText('Unavailable · reason not recognized', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Stop remote run' }).click();
  await vi.waitFor(() => expect(posts.some((p) => p.url === '/api/runs/run-remote-1/takeover' && (p.body as { intent?: string }).intent === 'stop')).toBe(true));
  await vi.waitFor(() => expect(issueListLoads).toBeGreaterThanOrEqual(2));

  const loadsBeforeLocalStop = issueListLoads;
  await page.getByRole('button', { name: 'Stop local run' }).click();
  await expect.element(page.getByText('Unavailable · reason not recognized', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Stop local run' }).click();
  await vi.waitFor(() => expect(posts.some((p) => p.url === '/api/runs/run-local-2/stop')).toBe(true));
  await vi.waitFor(() => expect(issueListLoads).toBeGreaterThan(loadsBeforeLocalStop));
});

function reactiveComposerState<T extends object>(initial: T): T {
  let notify = () => {};
  const subscribe = createSubscriber((update) => { notify = update; });
  return new Proxy(initial, {
    get(obj, key, receiver) { subscribe(); return Reflect.get(obj, key, receiver); },
    set(obj, key, value, receiver) {
      const ok = Reflect.set(obj, key, value, receiver);
      notify();
      return ok;
    },
  });
}

it('propagates ui.action.run.launch traceparent across await readRunOptions on pending-start retry', async () => {
  let runOptionsReads = 0;
  let recordingRetry = false;
  const retryTraceparents: { url: string; traceparent: string | null }[] = [];
  const ingestedRecords: BrowserIngestRecord[] = [];

  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/telemetry/config') {
      return Response.json({
        enabled: true,
        serviceName: 'software-factory-web',
        serviceVersion: '0.1.0',
        deploymentEnvironment: 'test',
        samplingRatio: 1,
        ingestPath: '/api/telemetry/ingest',
        flushIntervalMs: 60_000,
      });
    }
    if (url === '/api/telemetry/ingest' && init?.method === 'POST') {
      const parsed = JSON.parse(String(init.body ?? '{}')) as { records?: BrowserIngestRecord[] };
      ingestedRecords.push(...(parsed.records ?? []));
      return new Response(null, { status: 204 });
    }
    if (recordingRetry && (url.includes('/run-options') || url === '/api/auth/csrf' || url.endsWith('/runs'))) {
      retryTraceparents.push({ url, traceparent: new Headers(init?.headers).get('traceparent') });
    }
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: [] });
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    if (url.endsWith('/issues') && init?.method === 'POST') {
      return Response.json({
        issue: { ...sampleIssue, key: '99', title: 'Traced retry', run: null, launch: { available: true } },
        description: { format: 'markdown', content: '' },
      }, { status: 201 });
    }
    if (url.includes('/run-options')) {
      runOptionsReads += 1;
      await Promise.resolve();
      return runOptionsReads === 1
        ? new Response(null, { status: 503 })
        : Response.json(runOptions);
    }
    if (url.endsWith('/runs') && init?.method === 'POST') {
      return Response.json({ runId: 'run-99', state: 'planning' }, { status: 202 });
    }
    return new Response(null, { status: 404 });
  }));

  const telemetry = initBrowserTelemetry({ flushIntervalMs: 60_000 });
  await telemetry.ready;

  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill('Traced retry');
  await page.getByRole('button', { name: 'Create work item and start agentic run', exact: true }).click();
  await vi.waitFor(() => expect(target.querySelector('[role="alert"]')?.textContent).toContain(
    'Work item #99 was created, but its run could not be started. The work item will not be created again.',
  ));

  recordingRetry = true;
  await page.getByRole('button', { name: 'Retry starting run' }).click();
  await expect.element(page.getByRole('link', { name: 'Open started run' })).toHaveAttribute('href', '/runs/run-99');
  recordingRetry = false;

  await telemetry.flush();
  const launchSpans = ingestedRecords.filter(
    (record): record is Extract<BrowserIngestRecord, { signal: 'trace' }> =>
      record.signal === 'trace' && record.name === 'ui.action.run.launch',
  );
  expect(launchSpans).toHaveLength(1);
  const expectedTracePattern = new RegExp(`^00-${launchSpans[0]!.traceId}-[0-9a-f]{16}-01$`);
  expect(retryTraceparents.map((entry) => entry.url)).toEqual([
    '/api/connections/c1/run-options',
    '/api/auth/csrf',
    '/api/connections/c1/runs',
  ]);
  for (const entry of retryTraceparents) {
    expect(entry.traceparent).toMatch(expectedTracePattern);
  }

  // Also verify implicit context.active() fallback in launchPendingIssueRun across await readRunOptions.
  const implicitHeaders: (string | null)[] = [];
  recordingRetry = true;
  retryTraceparents.length = 0;
  let directTraceId = '';
  await trace.getTracer(BROWSER_TRACER_NAME).startActiveSpan('ui.action.direct_parent', async (span) => {
    directTraceId = span.spanContext().traceId;
    try {
      await launchPendingIssueRun(
        {
          connection: connections[0]!,
          issue: { ...sampleIssue, key: '100', run: null, launch: { available: true } },
          requestId: 'req-direct',
          launch: undefined,
          error: '',
        },
        new AbortController().signal,
        () => false,
      );
    } finally {
      span.end();
    }
  });
  implicitHeaders.push(...retryTraceparents.map((entry) => entry.traceparent));
  expect(implicitHeaders).toHaveLength(3);
  for (const header of implicitHeaders) {
    expect(header).toMatch(new RegExp(`^00-${directTraceId}-[0-9a-f]{16}-01$`));
  }
});

it('resets stale receipts and rotates batch when selecting files on a new connection', async () => {
  const conn1 = connections[0]!;
  const conn2 = { ...conn1, id: 'c2', repoId: 'r2', name: 'contoso/other' };
  const staleBatch = '11111111-1111-4111-8111-111111111111' as ReturnType<typeof crypto.randomUUID>;
  const stalePinned = `https://github.com/contoso/catalog-api/raw/${'a'.repeat(40)}/attachments/stale.png`;
  const freshPinned = `https://github.com/contoso/other/raw/${'b'.repeat(40)}/attachments/fresh.png`;
  const uploadedPayloads: { url: string; body: Record<string, unknown> }[] = [];

  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: [], hasMore: false });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    if (url.endsWith('/attachments') && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      uploadedPayloads.push({ url, body });
      return Response.json({
        id: 'fresh-receipt',
        url: freshPinned,
        previewUrl: '/api/connections/c2/attachments/fresh-receipt/preview',
        mimeType: 'image/png',
        sizeBytes: 68,
        displayName: 'fresh.png',
      });
    }
    return new Response(null, { status: 404 });
  }));

  const composer = reactiveComposerState<ComposerDraftState>({
    creating: true,
    targetConnectionId: conn2.id,
    prompt: '',
    title: 'Fresh connection upload',
    body: '',
    labels: [],
    receipts: [{
      id: 'stale-receipt',
      url: stalePinned,
      previewUrl: '/api/connections/c1/attachments/stale-receipt/preview',
      mimeType: 'image/png',
      sizeBytes: 68,
      displayName: 'stale.png',
    }],
    recoveries: [],
    uploadsPending: 0,
    batch: staleBatch,
    connectionId: conn1.id,
    createBusy: false,
    createError: '',
  });

  const key2 = JSON.stringify(['issue', conn2.repoId, conn2.id]);
  instance = mount(IssueComposerPanel, {
    target,
    context: shellContext({}),
    props: {
      uid: 'reset-batch-test',
      composer,
      githubTargets: [conn1, conn2],
      selectedCreateConn: conn2,
      editingKey: key2,
      composerKey: key2,
      unsafeToLeave: false,
      runStartBusy: false,
      hasScopedStarts: false,
      signedOut: false,
      lifetime: new AbortController().signal,
      onDiscard: () => {},
      onIssueCreated: async () => {},
    },
  });

  const bytes = Uint8Array.from(
    atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='),
    (c) => c.charCodeAt(0),
  );
  const transfer = new DataTransfer();
  transfer.items.add(new File([bytes], 'fresh.png', { type: 'image/png' }));
  const picker = target.querySelector('input[type=file]') as HTMLInputElement;
  picker.files = transfer.files;
  picker.dispatchEvent(new Event('change', { bubbles: true }));

  await vi.waitFor(() => expect(uploadedPayloads).toHaveLength(1));
  expect(uploadedPayloads[0]!.url).toBe('/api/connections/c2/attachments');
  expect(uploadedPayloads[0]!.body['batchId']).not.toBe(staleBatch);
  expect(composer.batch).toBe(uploadedPayloads[0]!.body['batchId']);
  await vi.waitFor(() => expect(composer.receipts.map((r) => r.id)).toEqual(['fresh-receipt']));
  expect(composer.connectionId).toBe('c2');
});

it('blocks createWorkItem when referencedReceipts belong to a different connection', async () => {
  const conn1 = connections[0]!;
  const conn2 = { ...conn1, id: 'c2', repoId: 'r2', name: 'contoso/other' };
  const pinned = `https://github.com/contoso/catalog-api/raw/${'a'.repeat(40)}/attachments/a.png`;
  let issueCreatePosts = 0;

  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: [], hasMore: false });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    if (url.endsWith('/issues') && init?.method === 'POST') {
      issueCreatePosts += 1;
      return Response.json({ issue: sampleIssue, description: { format: 'markdown', content: '' } }, { status: 201 });
    }
    return new Response(null, { status: 404 });
  }));

  let sawCreateBusy = false;
  let notify = () => {};
  const subscribe = createSubscriber((update) => { notify = update; });
  const rawComposer: ComposerDraftState = {
    creating: true,
    targetConnectionId: conn2.id,
    prompt: '',
    title: 'Cross-connection publish attempt',
    body: `Screenshot from c1: ![screenshot](${pinned})`,
    labels: [],
    receipts: [{
      id: 'c1-receipt',
      url: pinned,
      previewUrl: '/api/connections/c1/attachments/c1-receipt/preview',
      mimeType: 'image/png',
      sizeBytes: 68,
      displayName: 'screen.png',
    }],
    recoveries: [],
    uploadsPending: 0,
    batch: '22222222-2222-4222-8222-222222222222',
    connectionId: conn1.id,
    createBusy: false,
    createError: '',
  };
  const composer = new Proxy(rawComposer, {
    get(obj, key, receiver) { subscribe(); return Reflect.get(obj, key, receiver); },
    set(obj, key, value, receiver) {
      if (key === 'createBusy' && value === true) sawCreateBusy = true;
      const ok = Reflect.set(obj, key, value, receiver);
      notify();
      return ok;
    },
  });

  const key2 = JSON.stringify(['issue', conn2.repoId, conn2.id]);
  instance = mount(IssueComposerPanel, {
    target,
    context: shellContext({}),
    props: {
      uid: 'cross-conn-guard-test',
      composer,
      githubTargets: [conn1, conn2],
      selectedCreateConn: conn2,
      editingKey: key2,
      composerKey: key2,
      unsafeToLeave: false,
      runStartBusy: false,
      hasScopedStarts: false,
      signedOut: false,
      lifetime: new AbortController().signal,
      onDiscard: () => {},
      onIssueCreated: async () => {},
    },
  });

  await page.getByRole('button', { name: 'Create work item', exact: true }).click();
  await expect.element(page.getByRole('alert')).toHaveTextContent(
    'Return to the original repository or remove its screenshots before publishing.',
  );
  expect(sawCreateBusy).toBe(false);
  expect(issueCreatePosts).toBe(0);
});

it('preserves composer AI undo buffers, page-2 labels, and safe Close across Open/Closed queue switches', async () => {
  let resolveClosedIssues: ((response: Response) => void) | undefined;
  let resolveArchivedIssues: ((response: Response) => void) | undefined;
  const createdBodies: Record<string, unknown>[] = [];

  const snapshotOf = (items: typeof sampleIssue[]) => ({
    freshness: 'current' as const,
    fetchedAt: '2026-12-01T10:00:00Z',
    items,
    nextCursor: null,
  });

  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const parsed = new URL(url, location.origin);
    if (parsed.pathname === '/api/connections') return Response.json({ items: connections });
    if (parsed.pathname === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-tok' });
    if (parsed.pathname === '/api/connections/c1/issue-create-options') {
      const p = parsed.searchParams.get('page') ?? '1';
      return p === '2'
        ? Response.json({ labels: ['page-two-only'], hasMore: false })
        : Response.json({ labels: ['bug'], hasMore: true });
    }
    if (parsed.pathname === '/api/connections/c1/issues/draft' && init?.method === 'POST') {
      return Response.json({
        title: 'AI suggested title',
        body: 'AI suggested body',
        labels: ['page-two-only'],
      });
    }
    if (parsed.pathname === '/api/connections/c1/issues' && init?.method === 'POST') {
      createdBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return Response.json({
        issue: { ...sampleIssue, key: '99', title: 'Original manual title' },
        description: { format: 'markdown', content: 'Original manual body' },
      }, { status: 201 });
    }
    if (parsed.pathname === '/api/connections/c1/issues') {
      const state = parsed.searchParams.get('state');
      if (state === 'closed') {
        return await new Promise<Response>((resolve) => { resolveClosedIssues = resolve; });
      }
      if (state === 'archived') {
        return await new Promise<Response>((resolve) => { resolveArchivedIssues = resolve; });
      }
      return Response.json(snapshotOf([sampleIssue]));
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: /New work item/ }).click();

  // Load page 2 of labels and select 'page-two-only'
  await page.getByRole('button', { name: 'Next labels' }).click();
  await page.getByRole('checkbox', { name: 'page-two-only' }).click();

  // Enter manual text and run whole-draft AI so the undo buffer is populated
  await page.getByLabelText('Title', { exact: true }).fill('Original manual title');
  await page.getByLabelText('Description (Markdown)', { exact: true }).fill('Original manual body');
  await page.getByRole('button', { name: 'Enhance with AI' }).click();
  await expect.element(page.getByLabelText('Title', { exact: true })).toHaveValue('AI suggested title');
  await expect.element(page.getByRole('button', { name: 'Undo AI edit' })).toBeVisible();

  // Switch to Closed: queue snapshot stays pending first, then resolves
  await page.getByRole('button', { name: 'Closed', exact: true }).click();
  await vi.waitFor(() => expect(resolveClosedIssues).toBeDefined());
  resolveClosedIssues!(Response.json(snapshotOf([])));

  // Composer must retain both its AI Undo buffer AND remembered page-2 label validity!
  await expect.element(page.getByRole('button', { name: 'Undo AI edit' })).toBeVisible();
  await page.getByRole('button', { name: 'Undo AI edit' }).click();
  await expect.element(page.getByLabelText('Title', { exact: true })).toHaveValue('Original manual title');

  const submitBtn = page.getByRole('button', { name: 'Create work item', exact: true });
  await expect.element(submitBtn).toBeEnabled();

  // Also verify clicking header 'Close' while Archived queue load is still pending never throws
  await page.getByRole('button', { name: 'Archived', exact: true }).click();
  await vi.waitFor(() => expect(resolveArchivedIssues).toBeDefined());
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await expect.element(page.getByRole('button', { name: /New work item/ })).toBeVisible();
  resolveArchivedIssues!(Response.json(snapshotOf([])));
  expect(createdBodies).toHaveLength(0);
});

