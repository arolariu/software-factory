import { readIssueQueue } from './model.js';
import { mount, unmount } from 'svelte';
import { createSubscriber } from 'svelte/reactivity';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { shellContext } from '../../shell/context.js';
import { getBrowserTelemetry } from '../../shell/telemetry/bootstrap/bootstrap.js';
import IssueComposerPanel from './components/IssueComposerPanel.svelte';
import IssuesPage from './IssuesPage.svelte';
import type { ComposerDraftState } from './types.js';
import { connections, sampleIssue, reactiveComposerState, uploadScreenshot } from './work-pages.test-helper.js';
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
    await uploadScreenshot(target);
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
