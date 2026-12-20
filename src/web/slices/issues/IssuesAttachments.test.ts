import { readIssueQueue } from './model.js';
import { mount, tick, unmount } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { ATTACHMENT_MAX_BYTES, ATTACHMENT_MAX_COUNT } from '../../../shared/slices/artifacts/attachments.js';
import { createDrafts, shellContext } from '../../shell/context.js';
import { getBrowserTelemetry } from '../../shell/telemetry/bootstrap/bootstrap.js';
import IssuesPage from './IssuesPage.svelte';
import { connections, sampleIssue, screenshot, uploadScreenshot } from './work-pages.test-helper.js';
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

const button = (name: string) => page.getByRole('button', { name, exact: true });

async function openDraft(context: Map<unknown, unknown>, writes: string[], upload?: Promise<Response>) {
  const items = [{ ...connections[0]! }, { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'contoso/other' }];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: ['bug'], hasMore: false });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'test' });
    if (init?.method && init.method !== 'GET') writes.push(`${init.method} ${url}`);
    if (url.endsWith('/attachments')) return upload ?? Response.json({
      id: 'receipt', url: 'https://example.test/screen.png', previewUrl: '/api/connections/c1/attachments/receipt/preview',
      mimeType: 'image/png', sizeBytes: 68, displayName: 'screen.png',
    });
    if (url.endsWith('/abandon')) return new Response(null, { status: 204 });
    return new Response(null, { status: 404 });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context });
  await button('New work item').click();
  return items;
}

it('minimize retains a draft; discard requires consent', async () => {
  const ask = vi.fn().mockResolvedValue(false);
  const writes: string[] = [];
  const drafts = createDrafts();
  await openDraft(shellContext({ drafts, confirm: ask }), writes);
  const title = page.getByLabelText('Title', { exact: true });
  const discard = button('Discard draft');
  expect(drafts.areas()).toEqual([]);
  await title.fill('Kept');
  expect(drafts.areas()).toEqual(['Issues']);
  expect(drafts.hasAny()).toBe(false);
  await button('Minimize draft').click();
  expect(drafts.areas()).toEqual(['Issues']);
  expect(drafts.hasAny()).toBe(true);
  await expect.element(title).not.toBeInTheDocument();
  await button('New work item').click();
  await expect.element(page.getByLabelText('Title', { exact: true })).toHaveValue('Kept');
  expect(ask).not.toHaveBeenCalled();
  await title.fill('');
  expect(drafts.areas()).toEqual([]);
  await discard.click();
  await expect.element(button('New work item')).toHaveFocus();
  expect(ask).not.toHaveBeenCalled();

  await button('New work item').click();
  const idea = page.getByLabelText(/Idea or enhancement prompt/);
  await idea.fill('Kept');
  await discard.click();
  await expect.element(idea).toHaveValue('Kept');
  await idea.fill('');
  const label = page.getByRole('checkbox', { name: 'bug', exact: true });
  await label.click();
  expect(drafts.areas()).toEqual(['Issues']);
  await discard.click();
  await expect.element(label).toBeChecked();
  await label.click();
  expect(ask).toHaveBeenCalledTimes(2);
  expect(writes).toEqual([]);

  await uploadScreenshot(target);
  await expect.element(page.getByText('Screenshot uploaded.')).toBeVisible();
  expect(writes).toEqual(['POST /api/connections/c1/attachments']);
  writes.length = 0;
  await page.getByLabelText('Description (Markdown)').fill('');
  expect(drafts.areas()).toEqual(['Issues']);
  await discard.click();
  expect(ask).toHaveBeenCalledTimes(3);
  await expect.element(button('View screenshots (1)')).toBeVisible();
  expect(writes).toEqual([]);
  ask.mockResolvedValue(true);
  await discard.click();
  await expect.poll(() => writes).toEqual([expect.stringMatching(/^POST \/api\/connections\/c1\/attachments\/batches\/[^/]+\/abandon$/)]);
  expect(drafts.areas()).toEqual([]);
  await button('New work item').click();
  await expect.element(button('View screenshots (1)')).not.toBeInTheDocument();
});

it.each(['edit', 'retarget', 'unmount', 'access loss'])('ignores a delayed discard after %s', async (change) => {
  const answer = Promise.withResolvers<boolean>();
  const ask = vi.fn(() => answer.promise);
  const notifyToast = vi.fn();
  const writes: string[] = [];
  const context = shellContext({ confirm: ask, notifyToast });
  const items = await openDraft(context, writes);
  const title = page.getByLabelText('Title', { exact: true });
  await title.fill('Kept');
  await uploadScreenshot(target);
  await expect.element(page.getByText('Screenshot uploaded.')).toBeVisible();
  await page.getByLabelText('Description (Markdown)').fill('');
  writes.length = 0;
  await button('Discard draft').click();
  await expect.element(button('Discard draft')).toBeDisabled();
  expect(ask).toHaveBeenCalledOnce();
  const repo = page.getByLabelText('Repository', { exact: true });
  if (change === 'edit') await title.fill('Edited');
  if (change === 'retarget') {
    await repo.selectOptions('c2');
    await title.fill('Other');
    await repo.selectOptions('c1');
  }
  if (change === 'unmount') {
    await unmount(instance!);
    instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context });
    await expect.element(title).toHaveValue('Kept');
  }
  if (change === 'access loss') {
    items[0]!.access = 'unchecked';
    await button('Closed').click();
    await expect.element(button('Check access to contoso/catalog-api')).toBeVisible();
    await expect.element(title).not.toBeInTheDocument();
    items[0]!.access = 'checked';
    await button('Open').click();
    await button('New work item').click();
    await repo.selectOptions('c1');
  }
  answer.resolve(true);
  await tick();
  await expect.element(title).toHaveValue(change === 'edit' ? 'Edited' : change === 'access loss' ? '' : 'Kept');
  if (change !== 'access loss') await expect.element(button('View screenshots (1)')).toBeVisible();
  if (change === 'unmount') expect(notifyToast).not.toHaveBeenCalled();
  else expect(notifyToast).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/review/i) }));
  expect(writes).toEqual([]);
});

it('keeps upload recovery live when minimized but never parks it on teardown', async () => {
  const pending = Promise.withResolvers<Response>();
  const drafts = createDrafts();
  const context = shellContext({ drafts });
  const writes: string[] = [];
  await openDraft(context, writes, pending.promise);
  const title = page.getByLabelText('Title', { exact: true });
  await title.fill('Kept');
  await button('Discard draft').click();
  await expect.element(title).toHaveValue('Kept');
  await uploadScreenshot(target);
  await expect.element(page.getByText('Uploading screenshots…')).toBeVisible();
  await expect.element(button('Discard draft')).toBeDisabled();
  pending.resolve(Response.json({ code: 'ATTACHMENT_UNCERTAIN', existingId: 'effect' }, { status: 409 }));
  await expect.element(button('Recheck screenshot')).toBeVisible();
  await button('Minimize draft').click();
  await button('New work item').click();
  await expect.element(button('Recheck screenshot')).toBeVisible();
  expect(drafts.areas()).toEqual(['Issues']);
  await unmount(instance!);
  expect(drafts.areas()).toEqual([]);
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context });
  await button('New work item').click();
  await expect.element(title).toHaveValue('');
  await expect.element(button('Recheck screenshot')).not.toBeInTheDocument();
  expect(writes).toEqual(['POST /api/connections/c1/attachments']);
});

it('keeps repository drafts separate on retarget and forgets a discarded draft', async () => {
  const context = shellContext({ confirm: async () => true });
  await openDraft(context, []);
  const repo = page.getByRole('combobox', { name: 'Repository', exact: true });
  const title = page.getByLabelText('Title', { exact: true });
  await title.fill('First workspace');
  await repo.selectOptions('c2');
  await expect.element(title).toHaveValue('');
  await title.fill('Second workspace');
  await repo.selectOptions('c1');
  await expect.element(title).toHaveValue('First workspace');
  await button('Discard draft').click();
  await unmount(instance!);
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context });
  await button('New work item').click();
  await expect.element(title).toHaveValue('');
  await repo.selectOptions('c2');
  await expect.element(title).toHaveValue('Second workspace');
});

it('recovers a single named screenshot among duplicate filenames and reuses only its selected receipt', async () => {
  let guard: (() => boolean | string) | undefined;
  const context = shellContext({ guardLeave: (fn) => { guard = fn; return () => {}; } });
  await openDraft(context, []);
  const calls: string[] = [];
  let referenced: string[] | undefined;
  const receipt = (id: string) => Response.json({ id, displayName: 'screen.png', url: `https://example.test/${id}.png`,
    previewUrl: `/api/connections/c1/attachments/${id}/preview`, mimeType: 'image/png', sizeBytes: 68 });
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'test' });
    if (url.endsWith('/attachments')) {
      calls.push(JSON.parse(String(init?.body)).requestId);
      if (calls.length === 2) return Response.json({ code: 'ATTACHMENT_UNCERTAIN', existingId: 'effect' }, { status: 409 });
      return receipt(`img${calls.length}`);
    }
    if (url.endsWith('/effect/recheck')) return receipt('recovered');
    if (url.endsWith('/issues') && init?.method === 'POST') referenced = JSON.parse(String(init.body)).attachmentReceiptIds;
    return new Response(null, { status: 400 });
  });
  await page.getByLabelText('Title', { exact: true }).fill('Reuse an image');
  await page.elementLocator(target.querySelector('input[type=file]')!).upload([screenshot(), screenshot(), screenshot()]);
  await expect.element(button('Recheck screenshot')).toBeEnabled();
  expect(target.querySelectorAll('[data-upload-state=uncertain]')).toHaveLength(1);
  expect(target.querySelectorAll('[data-upload-state=uploaded]')).toHaveLength(2);
  expect(guard?.()).toMatch(/recovery.*cannot undo/i);
  const row = target.querySelector('[data-upload-state=uncertain]')!;
  expect(row.textContent).toMatch(/\d+\. screen\.png/);
  await button('Recheck screenshot').click();
  await expect.poll(() => row.getAttribute('data-upload-state')).toBe('uploaded');
  expect(row.textContent).toContain('In description');
  await button('View screenshots (3)').click();
  await button('Compare').click();
  await expect.element(page.getByRole('region', { name: 'Screenshot comparison' })).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await expect.element(button('View screenshots (3)')).toHaveFocus();
  const body = page.getByLabelText('Description (Markdown)');
  await body.fill('A B');
  (body.element() as HTMLTextAreaElement).setSelectionRange(2, 2);
  expect(row.textContent).toContain('Uploaded only');
  await page.elementLocator(row).getByRole('textbox').fill('Panel [one]');
  await page.elementLocator(row).getByRole('button', { name: 'Insert screenshot' }).click();
  await expect.element(body).toHaveValue('A ![Panel \\[one\\]](https://example.test/recovered.png)B');
  await button('Create work item').click();
  await expect.poll(() => referenced).toEqual(['recovered']);
  expect(calls).toHaveLength(3);
});

it('rechecks file picker limits independently of paste review and rejects unsupported files before any upload', async () => {
  const writes: string[] = [];
  await openDraft(shellContext({}), writes);
  const picker = target.querySelector<HTMLInputElement>('input[type=file]')!;
  const selection = new DataTransfer();
  selection.items.add(new File(['plain text'], 'not-an-image.txt', { type: 'text/plain' }));
  picker.files = selection.files;
  picker.dispatchEvent(new Event('change', { bubbles: true }));
  await expect.element(page.getByRole('alert')).toMatchTextContent(/PNG|image/i);
  picker.dispatchEvent(new Event('change', { bubbles: true }));
  expect(writes).toEqual([]);
  expect(target.querySelector('[data-upload-state]')).toBeNull();
  await expect.element(page.getByLabelText('Description (Markdown)')).toHaveValue('');
});

it('protects a full description before upload and keeps the receipt if its final link cannot fit', async () => {
  const writes: string[] = [];
  const url = `https://example.test/${'a'.repeat(120)}.png`;
  await openDraft(shellContext({}), writes, Promise.resolve(Response.json({
    id: 'receipt', url, previewUrl: '/api/connections/c1/attachments/receipt/preview',
    displayName: 'screen.png', mimeType: 'image/png', sizeBytes: 68,
  })));
  const body = page.getByLabelText('Description (Markdown)');
  await body.fill('x'.repeat(65_536));
  await uploadScreenshot(target);
  await expect.element(page.getByRole('alert')).toMatchTextContent(/shorten.*before attaching/i);
  expect(writes).toEqual([]);
  const almostFull = 'y'.repeat(65_450);
  await body.fill(almostFull);
  await uploadScreenshot(target);
  await expect.element(button('Insert screenshot')).toBeEnabled();
  await expect.element(body).toHaveValue(almostFull);
  await button('Insert screenshot').click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/link does not fit/i);
  await body.fill('');
  await button('Insert screenshot').click();
  expect((body.element() as HTMLTextAreaElement).value).toContain(`](${url})`);
  expect(writes).toHaveLength(1);
});

it.each(['upload', 'recheck', 'cancel', 'receipt', 'result', 'failed recovery'] as const)('does not continue screenshot recovery after leaving during %s', async (phase) => {
  const drafts = createDrafts();
  await openDraft(shellContext({ drafts }), []);
  const held = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  const seen: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/csrf')) {
      // Selecting the file can finish before its asynchronous read starts the first request.
      const rechecking = phase === 'recheck' && seen.includes('attachments');
      if (phase !== 'upload' && !rechecking) return Response.json({ csrfToken: 'fixture' });
      started.resolve();
      return held.promise;
    }
    const action = url.split('/').at(-1)!;
    seen.push(action);
    if (phase === 'result' || action === 'cancel' || action === 'recheck') { started.resolve(); return held.promise; }
    return Response.json({ code: 'ATTACHMENT_UNCERTAIN', existingId: 'effect' }, { status: 409 });
  });
  await uploadScreenshot(target);
  if (phase !== 'upload' && phase !== 'result') {
    await button(phase === 'cancel' ? 'Cancel screenshot upload' : 'Recheck screenshot').click();
  }
  await started.promise;
  if (phase === 'recheck') expect(seen).toEqual(['attachments']);
  const prior = [...seen];
  await unmount(instance!);
  instance = undefined;
  if (phase === 'receipt') held.resolve(Response.json({ code: 'ATTACHMENT_RETRYABLE' }, { status: 409 }));
  else if (phase === 'failed recovery') held.reject(new TypeError('Lost response'));
  else if (phase === 'result') held.resolve(Response.json({ id: 'late', url: 'https://example.test/late.png', displayName: 'late.png',
    previewUrl: '/api/connections/c1/attachments/late/preview', mimeType: 'image/png', sizeBytes: 68 }));
  else held.resolve(Response.json({ csrfToken: 'test' }));
  await new Promise(requestAnimationFrame);
  expect(seen).toEqual(prior);
  expect(drafts.hasAny()).toBe(false);
});

it('keeps pasted and dropped images local until confirmation, restores selection and frees previews', async () => {
  const writes: string[] = [];
  await openDraft(shellContext({}), writes);
  const body = page.getByLabelText('Description (Markdown)');
  await body.fill('Before and after');
  const input = body.element() as HTMLTextAreaElement;
  input.setSelectionRange(7, 10);
  const transfer = new DataTransfer();
  transfer.items.add(screenshot());
  transfer.items.add(screenshot());
  input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
  input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  for (const type of ['dragover', 'drop']) {
    const event = new DragEvent(type, { dataTransfer: transfer, bubbles: true, cancelable: true });
    input.dispatchEvent(event);
    expect(event.defaultPrevented, type).toBe(true);
  }
  await tick();
  expect(target.querySelector('dialog[open]')).toBeNull();
  expect(writes).toEqual([]);
  input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
  const revoke = vi.spyOn(URL, 'revokeObjectURL');
  try {
    input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
    const modal = page.getByRole('dialog', { name: 'Review screenshots' });
    await expect.element(modal).toMatchTextContent('contoso/catalog-api');
    await expect.element(modal).toMatchTextContent('Repository readers can see these images before you publish the issue.');
    await expect.element(button('Upload screenshots')).toBeEnabled();
    expect(writes).toEqual([]);
    expect(input.value).toBe('Before and after');
    await modal.getByRole('button', { name: 'Cancel' }).click();
    await expect.element(body).toHaveFocus();
    expect([input.selectionStart, input.selectionEnd]).toEqual([7, 10]);
    expect(revoke).toHaveBeenCalledTimes(2);
    expect(writes).toEqual([]);
    input.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }));
    await expect.element(button('Upload screenshots')).toBeEnabled();
    expect(writes).toEqual([]);
    await button('Upload screenshots').click();
    await expect.poll(() => writes.length).toBe(2);
    expect(revoke).toHaveBeenCalledTimes(4);
    expect(input.value).not.toContain('blob:');
  } finally { revoke.mockRestore(); }
});

it('blocks unreadable images, supports removal and rejects a review if the draft changed', async () => {
  const writes: string[] = [];
  await openDraft(shellContext({}), writes);
  const input = page.getByLabelText('Description (Markdown)').element() as HTMLTextAreaElement;
  const transfer = new DataTransfer();
  transfer.items.add(new File(['bad'], 'broken.png', { type: 'image/png' }));
  transfer.items.add(screenshot());
  input.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }));
  await expect.element(page.getByText(/cannot preview/i)).toBeVisible();
  await expect.element(button('Upload screenshots')).toBeDisabled();
  await page.getByRole('button', { name: /Remove.*broken.png/ }).click();
  await expect.element(button('Upload screenshots')).toBeEnabled();
  await page.getByRole('button', { name: /Remove.*screen.png/ }).click();
  await expect.element(page.getByRole('dialog', { name: 'Review screenshots' })).not.toBeInTheDocument();
  expect(writes).toEqual([]);
  transfer.items.remove(0);
  input.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }));
  await expect.element(button('Upload screenshots')).toBeEnabled();
  input.value = 'Newer';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await button('Upload screenshots').click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/description changed/i);
  expect(writes).toEqual([]);
  expect(input.value).toBe('Newer');
});

it('retires local screenshot bytes when scope changes during decoding', async () => {
  const pending = Promise.withResolvers<ArrayBuffer>();
  const scope = new SvelteMap<string, string | null>([['value', null]]);
  const context = shellContext({});
  Object.defineProperty([...context.values()][0], 'scope', { get: () => scope.get('value') });
  const writes: string[] = [];
  await openDraft(context, writes);
  const file = screenshot();
  const bytes = await file.arrayBuffer();
  const read = vi.spyOn(file, 'arrayBuffer').mockReturnValue(pending.promise);
  const transfer = new DataTransfer();
  transfer.items.add(file);
  page.getByLabelText('Description (Markdown)').element().dispatchEvent(
    new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  await expect.poll(() => read.mock.calls.length).toBe(1);
  await expect.element(page.getByRole('dialog', { name: 'Review screenshots' })).toBeVisible();
  scope.set('value', 'r2');
  await expect.element(page.getByRole('dialog', { name: 'Review screenshots' })).not.toBeInTheDocument();
  pending.resolve(bytes);
  await new Promise(requestAnimationFrame);
  expect(writes).toEqual([]);
  await expect.element(page.getByLabelText('Description (Markdown)')).toHaveValue('');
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
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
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
  await button('Upload screenshots').click();
  await vi.waitFor(() => expect(uploads).toBe(1));
  await expect.element(page.getByText('Uploading screenshots…')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Create work item', exact: true })).toBeDisabled();
  const brainstorm = page.getByRole('button', { name: 'Brainstorm with AI' });
  await expect.element(brainstorm).toBeDisabled();
  textarea.value += ' edited';
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
  pending.resolve(Response.json({ id: 'receipt', url: pinned, previewUrl: proxy, mimeType: 'image/png',
    sizeBytes: bytes.length, displayName: 'screen.png' }));
  await vi.waitFor(() => expect(textarea.value).toBe(`before ![screenshot](${pinned})after edited`));
  await expect.element(brainstorm).toBeDisabled();
  await expect.element(brainstorm).toHaveAccessibleDescription(expect.stringContaining('text-only draft'));
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect.element(page.getByRole('img', { name: 'screenshot' })).toHaveAttribute('src', proxy);
  await page.getByRole('button', { name: 'Write', exact: true }).click();
  const current = page.getByLabelText('Description (Markdown)').element() as HTMLTextAreaElement;
  current.setSelectionRange(0, 7);
  current.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }));
  await button('Upload screenshots').click();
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

  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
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
    await button('Upload screenshots').click();
    await vi.waitFor(() => expect(page.getByRole('alert').element().textContent).toMatch(pattern));
    // Placeholder removed, all surrounding user text intact, no recovery buttons spawned
    expect(textarea.value).toBe('Keep before  and after');
    expect(page.getByRole('button', { name: 'Recheck screenshot' }).elements()).toHaveLength(0);
  }

  // Subsequent upload succeeds with attachments/<uuid>.png, renders authenticated same-origin preview, and submits receipts
  textarea.setSelectionRange(12, 12);
  textarea.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  await button('Upload screenshots').click();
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

it('keeps a recovery visible when the provider cannot verify a recheck or a cancellation', async () => {
  await openDraft(shellContext({}), []);
  const attempts: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'fixture' });
    attempts.push(url.split('/').at(-1)!);
    if (url.endsWith('/attachments')) return Response.json({ code: 'ATTACHMENT_UNCERTAIN', existingId: 'effect' }, { status: 409 });
    if (url.endsWith('/cancel')) return new Response(null, { status: 204 });
    return new Response(null, { status: 503 });
  });
  const body = page.getByLabelText('Description (Markdown)');
  await body.fill('Keep this text');
  await uploadScreenshot(target);
  await button('Recheck screenshot').click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/still uncertain/);
  await button('Cancel screenshot upload').click();
  await expect.element(button('Recheck screenshot')).toBeEnabled();
  expect(attempts).toEqual(['attachments', 'recheck', 'cancel', 'recheck']);
  await expect.element(body).toHaveValue('Keep this text');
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
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill('Screenshot');
  await page.getByLabelText('Description (Markdown)').fill('original');
  const input = page.getByLabelText('Description (Markdown)').element() as HTMLTextAreaElement;
  const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), (c) => c.charCodeAt(0));
  const transfer = new DataTransfer();
  transfer.items.add(new File([bytes], 'screen.png', { type: 'image/png' }));
  input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  await button('Upload screenshots').click();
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
  await button('Upload screenshots').click();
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
  const context = shellContext({ notifyToast, confirm: async () => true });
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
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context });
  const open = page.getByRole('button', { name: 'New work item' });
  await open.click();
  await uploadScreenshot(target);
  await expect.element(page.getByText('Screenshot uploaded.')).toBeVisible();
  await button('Minimize draft').click();
  await unmount(instance);
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context });
  await open.click();
  await expect.element(page.getByLabelText('Description (Markdown)')).toHaveValue('![screenshot](https://example.test/screen.png)');
  expect(abandoned).toEqual([]);
  await button('Discard draft').click();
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
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Description (Markdown)').fill('body');
  const input = page.getByLabelText('Description (Markdown)').element() as HTMLTextAreaElement;
  const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), (c) => c.charCodeAt(0));
  const transfer = new DataTransfer();
  transfer.items.add(new File([bytes], 'screen.png', { type: 'image/png' }));
  input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  await button('Upload screenshots').click();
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
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Description (Markdown)').fill('body');
  const input = page.getByLabelText('Description (Markdown)').element() as HTMLTextAreaElement;
  const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), (c) => c.charCodeAt(0));
  const transfer = new DataTransfer();
  transfer.items.add(new File([bytes], 'screen.png', { type: 'image/png' }));
  for (let i = 1; i <= ATTACHMENT_MAX_COUNT; i++) {
    input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
    await button('Upload screenshots').click();
    await vi.waitFor(() => expect(page.getByRole('button', { name: 'Cancel screenshot upload' }).elements()).toHaveLength(i));
  }
  input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole('alert')).toHaveTextContent('A work item can have at most 10 screenshots.');
  expect(uploads).toBe(ATTACHMENT_MAX_COUNT);
  (page.getByRole('button', { name: 'Cancel screenshot upload' }).elements()[0] as HTMLButtonElement).click();
  await vi.waitFor(() => expect(page.getByRole('button', { name: 'Cancel screenshot upload' }).elements()).toHaveLength(ATTACHMENT_MAX_COUNT - 1));
  input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  await button('Upload screenshots').click();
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
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Description (Markdown)').fill('original');
  const input = page.getByLabelText('Description (Markdown)').element() as HTMLTextAreaElement;
  const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), (c) => c.charCodeAt(0));
  const transfer = new DataTransfer();
  transfer.items.add(new File([bytes], 'screen.png', { type: 'image/png' }));
  input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  await button('Upload screenshots').click();
  await expect.element(page.getByRole('button', { name: 'Recheck screenshot' })).toBeVisible();
  await page.getByRole('button', { name: 'Enhance with AI' }).click();
  await expect.element(page.getByRole('button', { name: 'Recheck screenshot' })).toBeDisabled();
  await expect.element(page.getByRole('button', { name: 'Cancel screenshot upload' })).toBeDisabled();
  draft.resolve(Response.json({ title: 'Title', body: 'enhanced', labels: [] }));
  await expect.element(page.getByRole('button', { name: 'Recheck screenshot' })).toBeEnabled();
  await page.getByRole('button', { name: 'Recheck screenshot' }).click();
  await vi.waitFor(() => expect(input.value).toContain(`![screenshot](${pinned})`));
  input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  await button('Upload screenshots').click();
  await expect.element(page.getByRole('button', { name: 'Cancel screenshot upload' })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel screenshot upload' }).click();
  await vi.waitFor(() => expect(page.getByRole('button', { name: 'Cancel screenshot upload' }).elements()).toHaveLength(0));
  expect(input.value).toContain(`![screenshot](${pinned})`);
  for (let i = 0; i < ATTACHMENT_MAX_COUNT - 2; i++) {
    input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
    await button('Upload screenshots').click();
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
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Description (Markdown)').fill('original');
  const input = page.getByLabelText('Description (Markdown)').element() as HTMLTextAreaElement;
  const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), (c) => c.charCodeAt(0));
  const transfer = new DataTransfer();
  transfer.items.add(new File([bytes], 'screen.png', { type: 'image/png' }));
  input.setSelectionRange(0, 0);
  input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  await button('Upload screenshots').click();
  await vi.waitFor(() => expect(uploads).toBe(1));
  input.value = 'owner edits';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  pending.resolve(Response.json({ id: 'receipt1', url: pinned, previewUrl: '/api/connections/c1/attachments/receipt/preview',
    mimeType: 'image/png', sizeBytes: bytes.length, displayName: 'screen.png' }));
  await expect.element(page.getByText('Screenshot uploaded.')).toBeVisible();
  expect(input.value).toBe('owner edits');
  input.setSelectionRange(6, 6);
  input.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }));
  await button('Upload screenshots').click();
  await vi.waitFor(() => expect(input.value).toBe(`owner ![screenshot](${pinned})edits`));
});
