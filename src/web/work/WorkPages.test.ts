import { mount, unmount } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { ATTACHMENT_MAX_BYTES, ATTACHMENT_MAX_COUNT } from '../../shared/attachments.js';
import { shellContext } from '../shell/context.js';
import IssuesPage from './IssuesPage.svelte';
import PullRequestsPage from './PullRequestsPage.svelte';

let target: HTMLDivElement;
let instance: ReturnType<typeof mount> | undefined;

beforeEach(() => {
  target = document.createElement('div');
  document.body.append(target);
});

afterEach(async () => {
  if (instance) await unmount(instance);
  instance = undefined;
  vi.unstubAllGlobals();
  target.remove();
});

const connections = [
  {
    id: 'c1', repoId: 'r1', name: 'contoso/catalog-api', provider: 'github', host: 'github.com',
    repositoryUrl: 'https://github.com/contoso/catalog-api', accountLabel: 'alice', state: 'connected', access: 'checked',
  },
];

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
  checks: { headRevision: 'abc1234', availability: { available: true }, passed: 3, total: 4 },
  session: { kind: 'github_cloud', url: 'https://github.com/contoso/catalog-api/tasks/1' },
};

it('uploads screenshots at the cursor and preserves concurrent edits on failure', async () => {
  const pending = Promise.withResolvers<Response>();
  const pinned = `https://github.com/contoso/catalog-api/raw/${'a'.repeat(40)}/.software-factory/attachments/a.png`;
  const proxy = '/api/connections/c1/attachments/receipt/preview';
  const secondPinned = pinned.replace('/a.png', '/b.png');
  let uploads = 0;
  let issuePayload: Record<string, unknown> | undefined;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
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
      return Response.json({ issue: sampleIssue }, { status: 201 });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: '✨ New work item' }).click();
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
  await expect.element(page.getByRole('status')).toHaveTextContent('Uploading screenshots…');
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

it('recovers a lost upload response using the original command and can cancel a known effect', async () => {
  const pinned = `https://github.com/contoso/catalog-api/raw/${'a'.repeat(40)}/.software-factory/attachments/a.png`;
  const requests: Record<string, unknown>[] = [];
  let rechecks = 0;
  let cancelled = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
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
    if (url.endsWith('/cancel')) { cancelled += 1; return new Response(null, { status: 204 }); }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: '✨ New work item' }).click();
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
  await vi.waitFor(() => expect(cancelled).toBe(1));
  await expect.element(page.getByRole('button', { name: 'Create work item', exact: true })).toBeEnabled();
});

it('keeps a successful upload when repository scope changes during the request', async () => {
  const pending = Promise.withResolvers<Response>();
  const pinned = `https://github.com/contoso/catalog-api/raw/${'a'.repeat(40)}/.software-factory/attachments/a.png`;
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
  await page.getByRole('button', { name: '✨ New work item' }).click();
  await page.getByLabelText('Description (Markdown)').fill('body');
  const input = page.getByLabelText('Description (Markdown)').element() as HTMLTextAreaElement;
  const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), (c) => c.charCodeAt(0));
  const transfer = new DataTransfer();
  transfer.items.add(new File([bytes], 'screen.png', { type: 'image/png' }));
  input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(uploads).toBe(1));
  scope.set('value', 'r2');
  await vi.waitFor(() => expect(page.getByText('contoso/other').elements().length).toBeGreaterThan(0));
  pending.resolve(Response.json({ id: 'receipt', url: pinned, previewUrl: '/api/connections/c1/attachments/receipt/preview',
    mimeType: 'image/png', sizeBytes: bytes.length, displayName: 'screen.png' }));
  await expect.element(page.getByRole('status')).toHaveTextContent('Screenshot uploaded.');
  scope.set('value', 'r1');
  await vi.waitFor(() => expect((page.getByLabelText('Description (Markdown)').element() as HTMLTextAreaElement).value)
    .toContain(`![screenshot](${pinned})`));
});

it('counts unresolved effects and allows another upload after cancelling one', async () => {
  let uploads = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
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
  await page.getByRole('button', { name: '✨ New work item' }).click();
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
  const pinned = `https://github.com/contoso/catalog-api/raw/${'a'.repeat(40)}/.software-factory/attachments/a.png`;
  let uploads = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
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
  await page.getByRole('button', { name: '✨ New work item' }).click();
  await page.getByLabelText('Description (Markdown)').fill('original');
  const input = page.getByLabelText('Description (Markdown)').element() as HTMLTextAreaElement;
  const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), (c) => c.charCodeAt(0));
  const transfer = new DataTransfer();
  transfer.items.add(new File([bytes], 'screen.png', { type: 'image/png' }));
  input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole('button', { name: 'Recheck screenshot' })).toBeVisible();
  await page.getByRole('button', { name: '✨ Enhance with AI' }).click();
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
  const pinned = `https://github.com/contoso/catalog-api/raw/${'a'.repeat(40)}/.software-factory/attachments/c.png`;
  let uploads = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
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
  await page.getByRole('button', { name: '✨ New work item' }).click();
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
  await expect.element(page.getByRole('status')).toHaveTextContent('Screenshot uploaded.');
  expect(input.value).toBe('owner edits');
  input.setSelectionRange(6, 6);
  input.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(input.value).toBe(`owner ![screenshot](${pinned})edits`));
});

it('shows automatic Sync progress and re-reads until the repository becomes current', { timeout: 15_000 }, async () => {
  let snapshotReads = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) {
      snapshotReads += 1;
      if (snapshotReads === 1) {
        return Response.json({ freshness: 'unavailable', fetchedAt: null, items: null, nextCursor: null });
      }
      if (snapshotReads === 2) {
        return Response.json({ freshness: 'syncing', fetchedAt: null, items: null, nextCursor: null });
      }
      return Response.json({
        freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [sampleIssue], nextCursor: null,
      });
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

it('aggregates issues across repositories, expands details in place, creates work items, filters, and triggers sync', async () => {
  const synced: string[] = [];
  const createdPayloads: unknown[] = [];
  let failCreate = true;
  const twoGitHub = [connections[0]!, { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'contoso/web-portal' }];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: twoGitHub });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.endsWith('/sync') && init?.method === 'POST') {
      synced.push(url);
      return Response.json({ operationId: 'op-1' }, { status: 202 });
    }
    if (url.endsWith('/issues') && init?.method === 'POST') {
      if (failCreate) { failCreate = false; return new Response(null, { status: 403 }); }
      createdPayloads.push(JSON.parse(String(init.body)));
      return Response.json({
        issue: { ...sampleIssue, key: String(98 + createdPayloads.length), title: 'New feature request', run: null, launch: { available: true } },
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
  await page.getByRole('button', { name: '✨ New work item' }).click();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('button', { name: '✨ New work item' }).click();
  await page.getByLabelText('Repository').selectOptions('c2');
  await page.getByLabelText('Title').fill('New feature request');
  await page.getByLabelText('Description (Markdown)').fill('Details here');
  await page.getByLabelText('Labels (optional, comma-separated)').fill('enhancement, ui');
  await page.getByRole('button', { name: 'Create work item', exact: true }).click();
  await expect.element(page.getByText(/Could not create the work item/)).toBeVisible();
  await page.getByRole('button', { name: 'Create work item', exact: true }).click();
  await vi.waitFor(() => expect(createdPayloads).toEqual([
    { title: 'New feature request', body: 'Details here', labels: ['enhancement', 'ui'] },
  ]));
  await expect.element(page.getByText(/Created work item #99/)).toBeVisible();
  await page.getByRole('button', { name: '✨ New work item' }).click();
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('button', { name: '✨ New work item' }).click();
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

  // PR filters (Factory, Mine, Draft, Closed, Search), Sync, empty checks, unknown check, error + Retry
  let failPrs = true;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (failPrs) { failPrs = false; return new Response(null, { status: 503 }); }
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.endsWith('/sync') && init?.method === 'POST') return Response.json({ operationId: 'op-1' }, { status: 202 });
    if (url.includes('/checks?')) {
      return Response.json({
        headRevision: 'abc1234', availability: { available: true }, passed: 0, total: 0,
        items: { items: [], nextCursor: null },
      });
    }
    if (url.includes('/pull-requests?')) {
      return Response.json({
        freshness: 'stale', fetchedAt: '2026-12-03T10:00:00.000Z', nextCursor: null,
        items: [
          { ...samplePull, state: 'active', draft: false, origin: 'factory', author: null, session: null, checks: { headRevision: 'abc1234', availability: { available: true }, passed: 0, total: 0 } },
          { ...samplePull, key: '86', title: 'Merged PR', state: 'merged', draft: false, origin: 'mine', checks: null },
          { ...samplePull, key: '85', title: 'Closed PR', state: 'closed', draft: false, origin: 'other', checks: { headRevision: 'def', availability: { available: false, reasonCode: 'UNAVAILABLE' }, passed: null, total: null } },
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
  await expect.element(page.getByText('No individual check runs reported.')).toBeVisible();
  await page.getByPlaceholder('Filter by #number, title, branch, or repository…').fill('');
  await page.getByRole('button', { name: 'Merged PR' }).click();
  await page.getByRole('button', { name: 'Active', exact: true }).click();
  await unmount(instance);

  // Pull requests checks fetch failure + unchecked repo + partial multi-repo sync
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
    if (url.includes('/checks?')) return new Response(null, { status: 503 });
    if (url.includes('/c1/pull-requests?')) return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [samplePull], nextCursor: null });
    return new Response(null, { status: 503 });
  }));
  instance = mount(PullRequestsPage, { target, context: shellContext({}) });
  await expect.element(page.getByText('Implement cursor pagination')).toBeVisible();
  await page.getByRole('button', { name: 'Implement cursor pagination' }).click();
  await expect.element(page.getByText('Detailed check runs are unavailable for this head revision.')).toBeVisible();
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

it('creates a new GitHub work item inline and surfaces creation errors', async () => {
  let failCreate = true;
  const secondRepo = { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'contoso/payments' };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]!, secondRepo] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [sampleIssue], nextCursor: null });
    if (url === '/api/connections/c2/issues' && init?.method === 'POST') {
      if (failCreate) {
        failCreate = false;
        return new Response(null, { status: 403 });
      }
      return Response.json({
        issue: { ...sampleIssue, key: '88', title: 'Add health metrics', labels: ['telemetry'] },
      }, { status: 201 });
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await expect.element(page.getByRole('button', { name: '✨ New work item' })).toBeVisible();
  await page.getByRole('button', { name: '✨ New work item' }).click();
  await page.getByLabelText('Repository').selectOptions('c2');
  await page.getByLabelText('Title').fill('Add health metrics');
  await page.getByLabelText('Description (Markdown)').fill('Track p95 latency');
  await page.getByLabelText('Labels (optional, comma-separated)').fill('telemetry, ops');
  await page.getByRole('button', { name: 'Create work item', exact: true }).click();
  await expect.element(page.getByRole('alert')).toHaveTextContent('Could not create the work item. Confirm the GitHub App has Issues: write permission on this repository.');

  await page.getByRole('button', { name: 'Create work item', exact: true }).click();
  await expect.element(page.getByText('✨ Created work item #88 in contoso/payments.')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Add health metrics' })).toBeVisible();

  await page.getByRole('button', { name: '✨ New work item' }).click();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect.element(page.getByRole('heading', { name: '✨ Create work item' })).not.toBeInTheDocument();
});

it('creates and starts a run with defaults while disabling every create action', async () => {
  let issueRequests = 0;
  const starts: unknown[] = [];
  let releaseIssue: (() => void) | undefined;
  const issueGate = new Promise<void>((resolve) => { releaseIssue = resolve; });
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    if (url.includes('/run-options')) return Response.json(runOptions);
    if (url.endsWith('/issues') && init?.method === 'POST') {
      issueRequests++;
      await issueGate;
      return Response.json({
        issue: { ...sampleIssue, key: '90', title: 'Create and start', run: null, launch: { available: true } },
      }, { status: 201 });
    }
    if (url.endsWith('/runs') && init?.method === 'POST') {
      starts.push(JSON.parse(String(init.body)));
      return Response.json({ runId: 'run-90', state: 'planning' }, { status: 202 });
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: '✨ New work item' }).click();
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
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    if (url.includes('/run-options')) return Response.json(runOptions);
    if (url.endsWith('/issues') && init?.method === 'POST') {
      issueRequests++;
      return Response.json({
        issue: { ...sampleIssue, key: '91', title: 'Custom start', run: null, launch: { available: true } },
      }, { status: 201 });
    }
    if (url.endsWith('/runs') && init?.method === 'POST') {
      starts.push(JSON.parse(String(init.body)));
      return Response.json({ runId: 'run-91', state: 'planning' }, { status: 202 });
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: '✨ New work item' }).click();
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
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    if (url.includes('/run-options')) return Response.json(runOptions);
    if (url.endsWith('/issues') && init?.method === 'POST') {
      createAttempts++;
      if (createAttempts === 1) return new Response(null, { status: 403 });
      return Response.json({
        issue: { ...sampleIssue, key: '92', title: 'Retry start', run: null, launch: { available: true } },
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
  await page.getByRole('button', { name: '✨ New work item' }).click();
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

it('keeps an unconfirmed start receipt retryable without changing its request', async () => {
  const starts: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'token' });
    if (url.includes('/run-options')) return Response.json(runOptions);
    if (url.endsWith('/issues') && init?.method === 'POST') return Response.json({
      issue: { ...sampleIssue, key: '93', title: 'Retry receipt', run: null, launch: { available: true } },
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
  await page.getByRole('button', { name: '✨ New work item' }).click();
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
  await page.getByRole('button', { name: '✨ New work item' }).click();

  // Empty preview state
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect.element(page.getByText(/Nothing to preview yet/)).toBeVisible();
  await page.getByRole('button', { name: 'Write', exact: true }).click();

  // Generate mode error uses the Generate verb and preserves the prompt
  await page.getByLabelText(/Idea or enhancement prompt/).fill('Add webhook retry backoff');
  draftError = new Response(null, { status: 500 });
  await page.getByRole('button', { name: '✨ Generate with AI' }).click();
  await expect.element(page.getByRole('alert')).toHaveTextContent(
    'AI could not generate a work item because of an unexpected error. Try again; if it repeats, check the server logs. Your draft was left unchanged.',
  );

  // Generate from an idea prompt
  await page.getByRole('button', { name: '✨ Generate with AI' }).click();
  await expect.element(page.getByRole('status')).toHaveTextContent('✨ Generated a structured title, description, and labels — review before creating.');
  await expect.element(page.getByLabelText('Title')).toHaveValue('Add webhook retry backoff with dead-letter visibility');
  await expect.element(page.getByLabelText('Labels (optional, comma-separated)')).toHaveValue('enhancement, backend');
  expect(draftCalls[1]).toMatchObject({ mode: 'generate', prompt: 'Add webhook retry backoff' });

  // Preview renders the structured Markdown
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect.element(page.getByRole('heading', { name: 'Summary' })).toBeVisible();
  await page.getByRole('button', { name: 'Write', exact: true }).click();

  // Enhance existing draft + Undo restores prior draft
  await page.getByRole('button', { name: '✨ Enhance with AI' }).click();
  await expect.element(page.getByRole('status')).toHaveTextContent('✨ Enhanced your draft with clear structure and acceptance criteria — review before creating.');
  await expect.element(page.getByLabelText('Title')).toHaveValue('Add configurable webhook retry backoff and dead-letter queue');
  expect(draftCalls[2]).toMatchObject({ mode: 'enhance', title: 'Add webhook retry backoff with dead-letter visibility' });

  const beforeFailure = {
    idea: (page.getByLabelText(/Idea or enhancement prompt/).element() as HTMLTextAreaElement).value,
    title: (page.getByLabelText('Title').element() as HTMLInputElement).value,
    body: (page.getByLabelText('Description (Markdown)').element() as HTMLTextAreaElement).value,
    labels: (page.getByLabelText('Labels (optional, comma-separated)').element() as HTMLInputElement).value,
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
    await page.getByRole('button', { name: '✨ Enhance with AI' }).click();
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
    await expect.element(page.getByLabelText('Labels (optional, comma-separated)')).toHaveValue(beforeFailure.labels);
    await expect.element(page.getByRole('button', { name: '✨ Enhance with AI' })).toBeEnabled();
  }
  expect(messages).toHaveLength(failures.length);

  await page.getByRole('button', { name: 'Undo AI edit' }).click();
  await expect.element(page.getByLabelText('Title')).toHaveValue('Add webhook retry backoff with dead-letter visibility');
  await expect.element(page.getByLabelText('Labels (optional, comma-separated)')).toHaveValue('enhancement, backend');

  // Two activations during one in-flight request produce one request; destroying the page aborts it.
  holdDraftResponse = true;
  const callCountBeforePending = draftCalls.length;
  const enhanceButton = page.getByRole('button', { name: '✨ Enhance with AI' }).element();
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

it('aggregates pull requests across repositories, filters, and expands individual checks in place', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.includes('/checks?')) {
      return Response.json({
        headRevision: 'abc1234', availability: { available: true }, passed: 3, total: 4,
        items: {
          items: [
            { id: 'ck1', name: 'unit-tests', state: 'passed', url: 'https://github.com/contoso/catalog-api/runs/1' },
            { id: 'ck2', name: 'contract-tests', state: 'failed', url: null },
            { id: 'ck3', name: 'lint-check', state: 'unknown', url: null },
          ],
          nextCursor: null,
        },
      });
    }
    if (url.includes('/pull-requests?state=')) {
      return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [samplePull], nextCursor: null });
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(PullRequestsPage, { target, context: shellContext({}) });
  await expect.element(page.getByText('Implement cursor pagination')).toBeVisible();
  await expect.element(page.getByText('3/4 passed')).toBeVisible();

  await page.getByRole('button', { name: /Failing checks/ }).click();
  await expect.element(page.getByText('Implement cursor pagination')).toBeVisible();

  // Expand checks in place
  await page.getByRole('button', { name: 'Implement cursor pagination' }).click();
  await expect.element(page.getByText('unit-tests')).toBeVisible();
  await expect.element(page.getByText('contract-tests')).toBeVisible();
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
  await expect.element(page.getByText('Sign in to track pull requests and checks')).toBeVisible();
});

it('filters failing checks, collapses PR details, shows syncing and multi-unsynced banners, and checks coverage on PullRequestsPage', async () => {
  const second = { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'contoso/web' };
  const uncheckedConn = { ...connections[0]!, id: 'c3', repoId: 'r3', name: 'contoso/hidden', access: 'unchecked' };
  const passingPull = {
    ...samplePull, key: '85', title: 'Passing PR',
    checks: { headRevision: 'def5678', availability: { available: true }, passed: 4, total: 4 },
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
    if (url.includes('/checks?')) {
      return Response.json({
        headRevision: 'abc1234', availability: { available: true }, passed: 3, total: 4,
        items: { items: [], nextCursor: null },
      });
    }
    if (url.includes('/pull-requests?')) {
      if (currentPhase() === 'syncing') return Response.json({ freshness: 'syncing', fetchedAt: null, items: null, nextCursor: null });
      if (currentPhase() === 'unsynced') return Response.json({ freshness: 'not_synced', fetchedAt: null, items: null, nextCursor: null });
      return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [samplePull, passingPull], nextCursor: null });
    }
    return new Response(null, { status: 404 });
  }));

  instance = mount(PullRequestsPage, { target, context: shellContext({ checkAccess }) });
  await expect.element(page.getByText('Passing PR')).toBeVisible();
  await page.getByRole('button', { name: /Failing checks/ }).click();
  await expect.element(page.getByText('Implement cursor pagination')).toBeVisible();
  expect(target.textContent).not.toContain('Passing PR');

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

  // Syncing banner and auto-poll on PullRequestsPage for syncing and failed repos, plus stale check reads
  const pr2 = { ...samplePull, key: '86', title: 'Second PR', checks: { headRevision: 'xyz9999', availability: { available: true }, passed: 1, total: 2 } };
  const checks1Ok = Promise.withResolvers<Response>();
  const checks1Err = Promise.withResolvers<Response>();
  let checks1Calls = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: [connections[0]!] });
    if (url.includes('/pull-requests/84/checks')) {
      checks1Calls += 1;
      return checks1Calls === 1 ? checks1Ok.promise : checks1Err.promise;
    }
    if (url.includes('/pull-requests/86/checks')) {
      return Response.json({ headRevision: 'xyz9999', availability: { available: true }, passed: 1, total: 2, items: { items: [], nextCursor: null } });
    }
    if (url.includes('/pull-requests?')) {
      return Response.json({ freshness: 'current', fetchedAt: '2026-12-03T10:00:00.000Z', items: [samplePull, pr2], nextCursor: null });
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(PullRequestsPage, { target, context: shellContext({}) });
  await page.getByRole('button', { name: 'Implement cursor pagination' }).click();
  await page.getByRole('button', { name: 'Second PR' }).click();
  await expect.element(page.getByText('No individual check runs reported.')).toBeVisible();
  checks1Ok.resolve(Response.json({ headRevision: 'abc1234', availability: { available: true }, passed: 3, total: 4, items: { items: [], nextCursor: null } }));
  await checks1Ok.promise;
  // Repeat with stale rejection
  await page.getByRole('button', { name: 'Implement cursor pagination' }).click();
  await page.getByRole('button', { name: 'Second PR' }).click();
  checks1Err.reject(new Error('network fail'));
  await checks1Err.promise.catch(() => {});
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
  await page.getByRole('button', { name: '✨ New work item' }).click();
  await page.getByLabelText('Repository').selectOptions('c2');
  // Whitespace-only title submit guard
  await page.getByLabelText('Title').fill('   ');
  target.querySelector('form.composer')?.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
  await page.getByLabelText('Title').fill('First created');
  await page.getByRole('button', { name: 'Create work item', exact: true }).click();
  await expect.element(page.getByText(/Created work item #502 in contoso\/web/)).toBeVisible();

  runOptionsMode = 'unavailable';
  await page.getByRole('button', { name: '✨ New work item' }).click();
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
    if (url === '/api/connections') return Response.json({ items: [connections[0]!] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.endsWith('/sync') && init?.method === 'POST') return pendingSync.promise;
    if (url.endsWith('/issues') && init?.method === 'POST') {
      return Response.json({ issue: { ...openLaunchIssue, key: '599', title: 'Guarded run' } }, { status: 201 });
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
  await page.getByRole('button', { name: '✨ New work item' }).click();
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
    if (url === '/api/connections') return Response.json({ items: [connections[0]!, second] });
    if (url === '/api/auth/csrf') return holdCsrf ? csrfDeferred.promise : Response.json({ csrfToken: 'tok' });
    if (url.endsWith('/issues/draft') && init?.method === 'POST') return draftDeferred.promise;
    return Response.json({ freshness: 'not_synced', fetchedAt: null, items: null, nextCursor: null });
  }));
  instance = mount(IssuesPage, { target, context: shellContext({}) });
  await expect.element(page.getByText(/contoso\/catalog-api, contoso\/web have not synced yet\./)).toBeVisible();
  await page.getByRole('button', { name: '✨ New work item' }).click();
  await page.getByLabelText(/Idea or enhancement prompt/).fill('Draft idea');
  await page.getByRole('button', { name: '✨ Generate with AI' }).click();
  // Close composer while /api/auth/csrf is in flight
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  csrfDeferred.resolve(Response.json({ csrfToken: 'tok' }));
  await csrfDeferred.promise;

  // Now hold /issues/draft, close composer, then reject it
  holdCsrf = false;
  await page.getByRole('button', { name: '✨ New work item' }).click();
  await page.getByRole('button', { name: '✨ Generate with AI' }).click();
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
