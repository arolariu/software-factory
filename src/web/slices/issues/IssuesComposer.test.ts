import { readIssueQueue } from './model.js';
import { mount, tick, unmount } from 'svelte';
import { createSubscriber, SvelteMap } from 'svelte/reactivity';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { ATTACHMENT_MAX_COUNT } from '../../../shared/core/constants.js';
import { ATTACHMENT_MAX_BYTES } from '../../../shared/slices/artifacts/attachments.js';
import { createDrafts, shellContext } from '../../shell/context.js';
import { getBrowserTelemetry } from '../../shell/telemetry/bootstrap/bootstrap.js';
import IssueComposerPanel from './components/IssueComposerPanel.svelte';
import IssuesPage from './IssuesPage.svelte';
import type { ComposerDraftState } from './types.js';
import { connections, labelChoices, sampleIssue, reactiveComposerState } from './work-pages.test-helper.js';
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

it('creates a Classic Git issue with a receipt, posts discussion and explicitly closes the latest revision', async () => {
  const local = { ...connections[0]!, provider: 'local_git', host: 'local', repositoryUrl: '/issues?repo=r1' };
  const item = { ...sampleIssue, url: '/issues?repo=r1&issue=42', revision: '1', author: null };
  const posts: object[] = [];
  let commented = false;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: [local] });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf' });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: [], hasMore: false });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [item], nextCursor: null });
    if (url.endsWith('/issues/42')) return Response.json({
      issue: { ...item, revision: commented ? '2' : '1' }, description: { format: 'markdown', content: 'Review here' },
      comments: { items: commented ? [{ id: '1', createdAt: item.createdAt, author: null,
        body: { format: 'markdown', content: 'Check the boundary' } }] : [], nextCursor: null },
    });
    if (init?.method === 'POST') {
      posts.push(JSON.parse(String(init.body)));
      if (url.endsWith('/comments')) { commented = true; return new Response(null, { status: 204 }); }
      if (url.endsWith('/close')) return Response.json({ issue: { ...item, state: 'closed', revision: '3' } });
      if (url.endsWith('/issues')) return Response.json({ issue: { ...item, title: 'Add tests', key: '43' },
        description: { format: 'text', content: '' } });
    }
    return new Response(null, { status: 404 });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await page.getByRole('button', { name: item.title }).click();
  await expect.element(page.getByText('Review here')).toBeVisible();
  expect(target.textContent).not.toContain('Open on Azure DevOps');
  await page.getByLabelText('Add a comment').fill('Check the boundary');
  await page.getByRole('button', { name: 'Post comment' }).click();
  await expect.element(page.getByText('Check the boundary', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Close issue', exact: true }).click();
  expect(posts).toEqual([{ body: 'Check the boundary', expectedRevision: '1', requestId: expect.any(String) }]);
  await page.getByRole('button', { name: 'Confirm close' }).click();
  await vi.waitFor(() => expect(posts[1]).toMatchObject({ expectedRevision: '2', confirmed: true }));
  await page.getByRole('button', { name: /New work item/ }).click();
  await page.getByLabelText('Title', { exact: true }).fill('Add tests');
  const label = page.getByRole('textbox', { name: 'New label' });
  const add = page.getByRole('button', { name: 'Add label' });
  await label.fill('   ');
  await expect.element(add).toBeDisabled();
  await label.fill('  testing  ');
  await add.click();
  await expect.element(page.getByRole('checkbox', { name: 'testing', exact: true })).toBeChecked();
  await label.fill('testing');
  await expect.element(add).toBeDisabled();
  await label.fill('regression');
  await userEvent.keyboard('{Enter}');
  expect(posts).toHaveLength(2);
  await page.getByRole('button', { name: 'Create work item', exact: true }).click();
  await vi.waitFor(() => expect(posts[2]).toMatchObject({
    title: 'Add tests', labels: ['testing', 'regression'], requestId: expect.any(String),
  }));
});

async function openLocalDraft() {
  const context = shellContext({ confirm: async () => true });
  const local = { ...connections[0]!, provider: 'local_git', host: 'local' };
  const receipts: string[] = [];
  let uploads = 0;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: [local] });
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'guard' });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: ['bug'], hasMore: false });
    if (url.endsWith('/attachments')) {
      const id = `receipt-${++uploads}`;
      return Response.json({
        id, url: `https://example.test/${id}.png`, previewUrl: `/api/connections/c1/attachments/${id}/preview`,
        mimeType: 'image/png', sizeBytes: 68, displayName: 'screen.png',
      });
    }
    if (url.endsWith('/issues')) receipts.push(JSON.parse(String(init?.body)).requestId);
    return new Response(null, { status: 503 });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context });
  await button('New work item').click();
  const title = page.getByLabelText('Title', { exact: true });
  await title.fill('Local note');
  return { context, local, receipts, title, create: button('Create work item') };
}

it('reuses the Classic Git creation ID for trimmed or reverted edits, not changed labels or text', async () => {
  const { context, receipts, title, create } = await openLocalDraft();
  const body = page.getByLabelText('Description (Markdown)');
  const label = page.getByRole('checkbox', { name: 'bug', exact: true });
  await body.fill('Details');
  await create.click();
  await expect.element(page.getByText(/Could not confirm the local issue/)).toBeVisible();
  await title.fill('Local note ');
  await create.click();
  expect(receipts[1]).toBe(receipts[0]);

  await body.fill('Temporary change');
  await label.click();
  await button('Minimize draft').click();
  await unmount(instance!);
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context });
  await button('New work item').click();
  await body.fill('  Details\n');
  await label.click();
  await create.click();
  expect(receipts[2]).toBe(receipts[0]);

  await label.click();
  await create.click();
  expect(receipts[3]).not.toBe(receipts[2]);
  await body.fill('Different details');
  await create.click();
  expect(receipts).toHaveLength(5);
  expect(receipts[4]).not.toBe(receipts[3]);
});

it('changes the Classic Git creation ID only for referenced screenshot receipts with identical Markdown', async () => {
  const { receipts, create } = await openLocalDraft();
  const body = page.getByLabelText('Description (Markdown)');
  const markdown = '![First](https://example.test/receipt-1.png)\n![Last](https://example.test/receipt-3.png)';
  for (const count of [1, 2, 3]) {
    await uploadScreenshot();
    await expect.element(button(`View screenshots (${count})`)).toBeVisible();
    await body.fill(markdown);
    await create.click();
    await expect.element(page.getByText(/Could not confirm the local issue/)).toBeVisible();
  }
  expect(receipts).toHaveLength(3);
  expect(receipts[1]).toBe(receipts[0]);
  expect(receipts[2]).not.toBe(receipts[1]);
});

it.each(['edit', 'discard', 'access loss'])('keeps a Classic Git creation receipt across retries and remount until %s', async (change) => {
  const { context, local, receipts, title, create } = await openLocalDraft();
  await create.click();
  await expect.element(page.getByText(/Could not confirm the local issue/)).toBeVisible();
  await create.click();
  expect(receipts[0]).toBeTypeOf('string');
  expect(receipts[1]).toBe(receipts[0]);

  await button('Minimize draft').click();
  await unmount(instance!);
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context });
  await button('New work item').click();
  await expect.element(title).toHaveValue('Local note');
  await create.click();
  expect(receipts[2]).toBe(receipts[0]);

  if (change === 'discard') await button('Discard draft').click();
  if (change === 'access loss') {
    local.access = 'unchecked';
    await button('Closed').click();
    await expect.element(button(`Check access to ${local.name}`)).toBeVisible();
    local.access = 'checked';
    await button('Open').click();
  }
  if (change !== 'edit') await button('New work item').click();
  await title.fill(change === 'edit' ? 'Different work' : 'Local note');
  await create.click();
  expect(receipts).toHaveLength(4);
  expect(receipts[3]).toBeTypeOf('string');
  expect(receipts[3]).not.toBe(receipts[0]);
});

const button = (name: string) => page.getByRole('button', { name, exact: true });

function screenshot() {
  return new File([Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), (c) => c.charCodeAt(0))],
    'screen.png', { type: 'image/png' });
}

function uploadScreenshot() {
  return page.elementLocator(target.querySelector('input[type="file"]')!).upload(screenshot());
}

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

it('rechecks an uncertain GitHub publication with the original request ID', async () => {
  await openDraft(shellContext({}), []);
  const ids: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'guard' });
    if (url.endsWith('/issues')) ids.push(JSON.parse(String(init?.body)).requestId);
    return Response.json({ code: 'ISSUE_UPDATE_UNCERTAIN' }, { status: 409 });
  });
  await page.getByLabelText('Title', { exact: true }).fill('Check outcome');
  await button('Create work item').click();
  await expect.poll(() => ids.length).toBe(1);
  expect(ids[0]).toEqual(expect.any(String));
  await expect.element(page.getByText(/recheck/i)).toBeVisible();
  await button('Create work item').click();
  await expect.poll(() => ids).toEqual([ids[0], ids[0]]);
  const transport = globalThis.fetch;
  await unmount(instance!);
  await openDraft(shellContext({}), []);
  vi.stubGlobal('fetch', transport);
  await page.getByLabelText('Title', { exact: true }).fill('Check outcome');
  await button('Create work item').click();
  await expect.poll(() => ids.length).toBe(3);
  expect(ids[2]).toBe(ids[0]);
  expect(JSON.stringify(sessionStorage)).not.toContain('Check outcome');
});

it('shows how to correct a refused publication and keeps the draft intact', async () => {
  await openDraft(shellContext({}), []);
  const failures = [
    { code: 'REQUEST_ID_REUSED' },
    { code: 'INVALID_REQUEST', fields: [{ field: 'body', code: 'TOO_LONG' }] },
  ];
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'guard' });
    if (url.endsWith('/issues')) return Response.json(failures.shift(), { status: 400 });
    return new Response(null, { status: 404 });
  });
  const title = page.getByLabelText('Title', { exact: true });
  const body = page.getByLabelText('Description (Markdown)');
  await title.fill('Check outcome');
  await button('Create work item').click();
  await expect.element(page.getByText(/previous submission has different fields/i)).toBeVisible();
  await body.fill('Revised description');
  await button('Create work item').click();
  await expect.element(page.getByText(/shorten the description/i)).toBeVisible();
  await expect.element(title).toHaveValue('Check outcome');
  await expect.element(body).toHaveValue('Revised description');
});

it('confirms a recovered issue without starting a paid run even with Create and start', async () => {
  await openDraft(shellContext({}), []);
  const posts: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') posts.push(url);
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'guard' });
    if (url.endsWith('/issues')) return Response.json({
      issue: { ...sampleIssue, run: null }, description: { format: 'markdown', content: '' }, recovered: true,
    });
    return new Response(null, { status: 404 });
  });
  await page.getByLabelText('Title', { exact: true }).fill(sampleIssue.title);
  await button('Create work item and start agentic run').click();
  await expect.element(page.getByText(/Confirmed work item #42.*No run was started/)).toBeVisible();
  expect(posts).toEqual(['/api/connections/c1/issues']);
});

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

  await uploadScreenshot();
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
  await uploadScreenshot();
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
  await uploadScreenshot();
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

it('shows similar loaded issues locally, without switching the draft or querying the provider', async () => {
  const items = [...connections, { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'other' }];
  const fetch = vi.fn(async (url: string) => {
    if (url === '/api/connections') return Response.json({ items });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: [], hasMore: false });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null,
      items: url.includes('/c1/') ? [sampleIssue] : [], nextCursor: null });
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal('fetch', fetch);
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await button('New work item').click();
  const title = page.getByLabelText('Title', { exact: true });
  const disclosure = page.getByText('Similar open issues in loaded items');
  await vi.waitFor(() => expect(fetch.mock.calls.some(([url]) => url.endsWith('/issue-create-options'))).toBe(true));
  const reads = fetch.mock.calls.length;
  await title.fill('Improve cursor pagination');
  await disclosure.click();
  await expect.element(page.getByRole('link', { name: /#42.*Add cursor pagination/ })).toHaveAttribute('href', sampleIssue.url);
  await expect.element(title).toHaveValue('Improve cursor pagination');
  expect(fetch).toHaveBeenCalledTimes(reads);
  const repo = page.getByRole('combobox', { name: 'Repository', exact: true });
  await repo.selectOptions('c2');
  await title.fill('Improve cursor pagination');
  await expect.element(disclosure).not.toBeInTheDocument();
  await repo.selectOptions('c1');
  await expect.element(title).toHaveValue('Improve cursor pagination');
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
  const guards = new Set<() => boolean | string>();
  const context = shellContext({ guardLeave: (fn) => { guards.add(fn); return () => guards.delete(fn); } });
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
  expect([...guards].map((guard) => guard())).toContainEqual(expect.stringMatching(/recovery.*cannot undo/i));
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
  await uploadScreenshot();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/shorten.*before attaching/i);
  expect(writes).toEqual([]);
  const almostFull = 'y'.repeat(65_450);
  await body.fill(almostFull);
  await uploadScreenshot();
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
  let delay = phase === 'upload';
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/csrf')) {
      if (!delay) return Response.json({ csrfToken: 'fixture' });
      started.resolve();
      return held.promise;
    }
    const action = url.split('/').at(-1)!;
    seen.push(action);
    if (phase === 'result' || action === 'cancel' || action === 'recheck') { started.resolve(); return held.promise; }
    return Response.json({ code: 'ATTACHMENT_UNCERTAIN', existingId: 'effect' }, { status: 409 });
  });
  await uploadScreenshot();
  if (phase !== 'upload' && phase !== 'result') {
    const recover = button(phase === 'cancel' ? 'Cancel screenshot upload' : 'Recheck screenshot');
    // The upload asks for its own token first, so hold tokens only once it has finished.
    await expect.element(recover).toBeEnabled();
    delay = phase === 'recheck';
    await recover.click();
  }
  await started.promise;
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
  await uploadScreenshot();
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
  await uploadScreenshot();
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


async function enhanceDraft(context = shellContext({})) {
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: labelChoices });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'test' });
    if (url.endsWith('/issues/draft')) return Response.json({ title: 'Revised', body: 'New content', labels: ['enhanced'] });
    if (url.endsWith('/issues/draft-field')) return Response.json({ field: 'title', value: 'Suggested title' });
    return Response.json({ freshness: 'current', items: [], nextCursor: null });
  });
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context });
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

it('sends only complete characters and reviews the retained suffix for both composer draft paths', async () => {
  const { title, body } = await enhanceDraft();
  const prefix = 'a'.repeat(19_999);
  const suffix = '\u{1F642} preserve this tail\n';
  await body.fill(prefix + suffix);
  const sent: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'fixture' });
    sent.push(JSON.parse(String(init?.body)).body);
    return Response.json(url.endsWith('/draft') ? { title: 'Shorter', body: 'Proposal', labels: [] }
      : { field: 'description', value: 'Field' });
  });
  await button('Enhance with AI').click();
  const apply = button('Apply reviewed draft');
  await expect.element(apply).toBeVisible();
  await expect.element(title).toHaveValue('Revised');
  await expect.element(body).toHaveValue(prefix + suffix);
  await body.fill(prefix.slice(2) + suffix);
  await expect.element(apply).toBeDisabled();
  await expect.element(page.getByText(/description changed since/i)).toBeVisible();
  await button('Keep editing').click();
  await body.fill(prefix + suffix);
  await button('Generate description with AI').click();
  await apply.click();
  expect(sent).toEqual([prefix, prefix]);
  await expect.element(body).toHaveValue(`Field${suffix}`);
  await button('Undo description AI edit').click();
  await expect.element(body).toHaveValue(prefix + suffix);
  await button('Enhance with AI').click();
  await page.getByLabelText('Apply title', { exact: true }).click();
  await page.getByLabelText('Apply description', { exact: true }).click();
  await apply.click();
  await expect.element(body).toHaveValue(prefix + suffix);
  await expect.element(title).toHaveValue('Revised');
  await expect.element(page.getByRole('checkbox', { name: 'enhanced' })).not.toBeChecked();
  await button('Enhance with AI').click();
  await apply.click();
  await expect.element(body).toHaveValue(`Proposal${suffix}`);
  await expect.element(title).toHaveValue('Shorter');
});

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
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill('Original');
  await page.getByRole('button', { name: 'Generate labels with AI' }).click();
  await expect.element(page.getByRole('checkbox', { name: 'bug, urgent' })).toBeChecked();
  await expect.element(page.getByText('Whole-draft AI considers the first 10 labels. Your full selection will be preserved.')).toBeVisible();
  const brainstorm = page.getByRole('button', { name: 'Brainstorm with AI' });
  await expect.element(brainstorm).toBeDisabled();
  await expect.element(brainstorm).toHaveAccessibleDescription(expect.stringContaining('10 labels'));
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
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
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
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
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
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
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
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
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
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill('Original');
  await page.getByLabelText('Description (Markdown)').fill('Keep body');
  await page.getByRole('checkbox', { name: 'bug', exact: true }).click();
  await page.getByRole('button', { name: 'Generate title with AI' }).click();
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  expect(requests[0]?.body.field).toBe('title');
  await expect.element(page.getByRole('button', { name: 'Generating title…' })).toBeDisabled();
  await expect.element(button('Discard draft')).toBeDisabled();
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

  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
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

it('cancels a whole enhancement without leaving or losing the previous Undo', async () => {
  const { title } = await enhanceDraft();
  const pending = Promise.withResolvers<Response>();
  let request: AbortSignal | null | undefined;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'test' });
    request = init?.signal;
    return pending.promise;
  });
  await button('Enhance with AI').click();
  await expect.poll(() => request?.aborted).toBe(false);
  await button('Cancel generation').click();
  expect(request?.aborted).toBe(true);
  pending.resolve(Response.json({ title: 'Late', body: 'Late', labels: [] }));
  await expect.element(title).toBeEnabled();
  await expect.element(title).toHaveValue('Revised');
  await button('Undo AI edit').click();
  await expect.element(title).toHaveValue('First');
});

it('shows indeterminate progress and elapsed time until a generated draft replaces the placeholders together', async () => {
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
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText(/Idea or enhancement prompt/).fill('Add retries');
  const status = target.querySelector('[role="status"][aria-live="polite"]');
  expect(status).not.toBeNull();
  expect(status?.textContent).toBe('');
  const motion = matchMedia('(prefers-reduced-motion: reduce)').matches ? 'reduce' : 'no-preference';
  await cdp().send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  try {
    (page.getByRole('button', { name: 'Generate with AI' }).element() as HTMLButtonElement).click();
    await tick();
    for (const id of ['draft-loading-title', 'draft-loading-description', 'draft-loading-labels']) {
      expect(target.querySelector(`[data-testid="${id}"]`)).not.toBeNull();
    }
    const progress = target.querySelector('progress');
    expect(progress).not.toBeNull();
    expect(progress?.getAttribute('aria-label')).toBe('AI drafting');
    expect(progress?.hasAttribute('value')).toBe(false);
    expect(target.querySelector('[role="status"][aria-live="polite"]')).toBe(status);
    expect(status?.textContent).toBe('Generating draft…');
    expect(getComputedStyle(target.querySelector('[data-testid="draft-loading-title"]')!).animationName).not.toBe('none');
    await cdp().send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    expect(matchMedia('(prefers-reduced-motion: reduce)').matches).toBe(true);
    for (const id of ['draft-loading-title', 'draft-loading-description', 'draft-loading-labels']) {
      expect(getComputedStyle(target.querySelector(`[data-testid="${id}"]`)!).animationName).toBe('none');
    }
    expect(target.querySelector('button[type="submit"]:not([disabled])')).toBeNull();

    await vi.advanceTimersByTimeAsync(10_000);
    const slow = status?.textContent;
    expect(slow).toMatch(/longer than usual/i);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(status?.textContent).toBe(slow);
    expect(target.textContent).toContain('40s');
    expect(progress?.hasAttribute('value')).toBe(false);
    resolveDraft(Response.json({ title: 'Retry deliveries', body: '## Requirements\n\nRetry safely.', labels: ['backend', 'reliability'] }));
  } finally {
    vi.useRealTimers();
    // Clearing CDP features can leave the shared browser tab in reduced motion for subsequent suites.
    await cdp().send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: motion }] });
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
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context });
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

it('cancels a pending draft on minimize and ignores its stale response and timers after re-entry', async () => {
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
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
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
    (button('Minimize draft').element() as HTMLButtonElement).click();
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
    expect(target.querySelector('progress')?.hasAttribute('value')).toBe(false);
    expect((page.getByLabelText('Title').element() as HTMLInputElement).value).toBe('');
    await vi.advanceTimersByTimeAsync(5_000);
    await tick();
    expect(target.querySelector('progress')?.hasAttribute('value')).toBe(false);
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
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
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
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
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

it('preserves an enhanced draft and undo on failure, and resets elapsed progress on retry and unmount', async () => {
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
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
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
  expect(status?.textContent).toBe('Generating draft…');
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
    expect(target.querySelector('progress')?.hasAttribute('value')).toBe(false);
    expect(target.querySelector('[role="status"][aria-live="polite"]')).toBe(status);
    expect(status?.textContent).toBe('Generating draft…');
    await vi.advanceTimersByTimeAsync(2_000);
    await tick();
    expect(target.querySelector('progress')?.hasAttribute('value')).toBe(false);
    await unmount(instance!);
    instance = undefined;
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5_000);
  } finally {
    vi.useRealTimers();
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
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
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
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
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
    uploads: [],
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
      createTargets: [conn1, conn2],
      selectedCreateConn: conn2,
      editingKey: key2,
      composerKey: key2,
      unsafeToLeave: false,
      runStartBusy: false,
      hasScopedStarts: false,
      signedOut: false,
      lifetime: new AbortController().signal,
      onDiscard: () => {},
      localCreateRequestId: () => crypto.randomUUID(),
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
    uploads: [],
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
      createTargets: [conn1, conn2],
      selectedCreateConn: conn2,
      editingKey: key2,
      composerKey: key2,
      unsafeToLeave: false,
      runStartBusy: false,
      hasScopedStarts: false,
      signedOut: false,
      lifetime: new AbortController().signal,
      onDiscard: () => {},
      localCreateRequestId: () => crypto.randomUUID(),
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

it('preserves composer AI undo buffers, page-2 labels, and safe minimization across Open/Closed queue switches', async () => {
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

  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context: shellContext({}) });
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

  // Minimizing while the Archived queue load is still pending must not throw.
  await page.getByRole('button', { name: 'Archived', exact: true }).click();
  await vi.waitFor(() => expect(resolveArchivedIssues).toBeDefined());
  await button('Minimize draft').click();
  await expect.element(page.getByRole('button', { name: /New work item/ })).toBeVisible();
  resolveArchivedIssues!(Response.json(snapshotOf([])));
  expect(createdBodies).toHaveLength(0);
});

