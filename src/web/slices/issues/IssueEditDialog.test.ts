import { mount, tick, unmount } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import AppShell from '../../routes/Portal.test-helper.svelte';
import { createDrafts, shellContext } from '../../shell/context.js';
import { fakeDesktop } from '../../shell/desktop.test-helper.js';
import IssueEditDialog from './IssueEditDialog.svelte';
import { reconcileEdit } from './edit-values.js';
import { connections, reactiveComposerState } from './work-pages.test-helper.js';

let target: HTMLDivElement;
let component: ReturnType<typeof mount> | undefined;
afterEach(async () => {
  if (component) await unmount(component);
  component = undefined;
  target?.remove();
  vi.unstubAllGlobals();
  delete window.__factoryDesktop;
});

const issue = {
  key: '42', title: 'Original', state: 'open', url: 'https://github.com/acme/repo/issues/42',
  author: null, createdAt: '2026-12-01T00:00:00Z', assignees: [], revision: 'r1',
  linkedPr: null, launch: { available: false, reasonCode: 'UNAVAILABLE' },
};
const detail = {
  issue, description: { format: 'markdown', content: 'Original body' }, comments: { items: [], nextCursor: null },
  edit: { available: true, revision: 'r1', fields: [
    { name: 'title', required: true, generation: 'available', value: 'Original' },
    { name: 'description', required: false, generation: 'available', value: { format: 'markdown', content: 'Original body' } },
    { name: 'labels', required: false, generation: 'available', value: ['bug'], options: ['bug', 'feature'] },
    { name: 'assignees', required: false, generation: 'unavailable', value: [], options: [{ id: 'alice', displayName: 'Alice' }] },
  ] },
};
function start(fetcher: typeof fetch, context = shellContext({})) {
  target = document.createElement('div'); document.body.append(target);
  vi.stubGlobal('fetch', vi.fn(fetcher));
  const onClose = vi.fn(); const onSaved = vi.fn();
  const lifetime = new AbortController();
  const props = reactiveComposerState({
    connectionId: 'c1', issueKey: '42', lifetime: lifetime.signal, onClose, onSaved,
  });
  component = mount(IssueEditDialog, { target, context, props });
  return { onClose, onSaved, lifetime, props };
}
const json = (value: unknown) => Response.json(value);
const btn = (name: string) => page.getByRole('button', { name, exact: true });

function suggestions(writes: string[] = []): typeof fetch {
  return async (input, init) => {
    const url = String(input);
    if (url === '/api/auth/csrf') return json({ csrfToken: 'test' });
    if (init?.method === 'POST' || init?.method === 'PATCH') writes.push(`${init.method} ${url}`);
    if (url.endsWith('/draft')) return json({ title: 'Suggested', body: 'Suggested body', labels: ['bug'] });
    if (url.endsWith('/draft-field')) return json({ field: 'title', value: 'Field title' });
    if (init?.method === 'PATCH') return json({ issue });
    if (url.includes('/issues/42?')) return json(detail);
    return new Response(null, { status: 404 });
  };
}

it('previews Markdown side by side, counts nearing limits and compares only edited fields', async () => {
  await page.viewport(1280, 800);
  start(async () => json(detail));
  await page.getByLabelText('Title', { exact: true }).fill('x'.repeat(201));
  await expect.element(page.getByText('201 / 256')).toBeVisible();
  await page.getByRole('button', { name: 'Split' }).click();
  await page.getByLabelText('Description (markdown)').fill('**Revised**');
  await expect.element(page.getByText('Revised', { exact: true })).toBeVisible();
  await page.getByRole('checkbox', { name: 'feature' }).click();
  await page.getByRole('button', { name: 'Review changes' }).click();
  await expect.element(page.getByText('- Original body')).toBeVisible();
  await expect.element(page.getByText('+ feature')).toBeVisible();
  expect(target.querySelector('[aria-label="Assignee changes"]')).toBeNull();
  await page.getByRole('checkbox', { name: 'Alice' }).click();
  await page.getByRole('checkbox', { name: 'bug' }).click();
  await expect.element(page.getByRole('group', { name: 'Assignee changes' })).toMatchTextContent('+ Alice');
  await expect.element(page.getByRole('group', { name: 'Label changes' })).toMatchTextContent('- bug');
  await page.getByLabelText('Description (markdown)').fill('Original body\nNew ending');
  await expect.element(page.getByRole('region', { name: 'description changes' })).toMatchTextContent('Original body');
  await page.getByLabelText('Description (markdown)').fill('body line\n'.repeat(2100));
  await expect.element(page.getByText(/description changes is too long/)).toBeVisible();
  await expect.element(page.getByText(/20000 included.*1000 omitted/i)).toBeVisible();
});

it('links selected Markdown on paste and blocks a shortcut save when the required title is blank', async () => {
  const { onSaved } = start(async () => json(detail));
  const title = page.getByLabelText('Title', { exact: true });
  await title.fill('A'.repeat(256));
  await expect.element(page.getByText('256 / 256')).toBeVisible();
  await title.fill('');
  const field = page.getByLabelText('Description (markdown)');
  await field.click();
  const textarea = field.element() as HTMLTextAreaElement;
  textarea.select();
  const data = new DataTransfer();
  data.setData('text/plain', 'https://example.com/guide(2)');
  textarea.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, clipboardData: data }));
  await expect.element(field).toHaveValue('[Original body](https://example.com/guide%282%29)');
  await userEvent.keyboard('{Control>}{Enter}{/Control}');
  await expect.element(page.getByText('Title is required.')).toBeVisible();
  expect(onSaved).not.toHaveBeenCalled();
});

it('prefills capability fields, validates, and saves a sparse patch', async () => {
  const updates: Record<string, unknown>[] = [];
  const { onSaved } = start(async (input, init) => {
    const url = String(input);
    if (url === '/api/auth/csrf') return json({ csrfToken: 'test' });
    if (init?.method === 'PATCH') {
      updates.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return json({ issue: { ...issue, title: 'Changed', revision: 'r2' } });
    }
    return json(detail);
  });
  await expect.element(page.getByRole('dialog', { name: 'Edit work item #42' })).toBeVisible();
  await expect.element(page.getByLabelText('Title', { exact: true })).toHaveValue('Original');
  await expect.element(page.getByRole('checkbox', { name: 'bug' })).toBeChecked();
  await page.getByLabelText('Title', { exact: true }).fill('');
  await expect.element(page.getByText('Title is required.')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Save changes' })).toBeDisabled();
  await page.getByLabelText('Title', { exact: true }).fill('Changed');
  await page.getByLabelText('Description (markdown)').click();
  await userEvent.keyboard('{Control>}{Enter}{/Control}');
  await vi.waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  expect(updates[0]).toMatchObject({ expectedRevision: 'r1', changes: { title: 'Changed' } });
  expect(updates[0]?.['requestId']).toBeTruthy();
});

it('preserves edits on conflict and confirms discard before reloading or closing', async () => {
  const { onClose } = start(async (input, init) => {
    if (String(input) === '/api/auth/csrf') return json({ csrfToken: 'test' });
    if (init?.method === 'PATCH') return Response.json({ code: 'ISSUE_CHANGED' }, { status: 409 });
    return json(detail);
  });
  await page.getByLabelText('Title', { exact: true }).fill('Local change');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect.element(page.getByRole('alert')).toHaveTextContent('This work item changed or closed remotely. Reload from the host to continue.');
  await expect.element(page.getByLabelText('Title', { exact: true })).toHaveValue('Local change');
  await page.getByRole('button', { name: 'Reload from host' }).click();
  await page.getByRole('button', { name: 'Keep editing' }).click();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  expect(onClose).not.toHaveBeenCalled();
  await page.getByRole('button', { name: 'Discard edits' }).click();
  expect(onClose).toHaveBeenCalledOnce();
});

it('reconciles unordered choices and separates competing changes from withdrawn capabilities', () => {
  const base = { title: 'Original', description: 'Text', labels: ['bug'], assignees: ['a', 'b'] };
  const mine = { ...base, title: 'Mine', description: 'New', assignees: ['b', 'a'] };
  const host = { ...base, labels: ['feature'], assignees: ['c'] };
  const result = reconcileEdit(base, mine, host, ['title', 'labels', 'assignees']);
  expect(result.proposed).toEqual({ ...host, title: 'Mine' });
  expect(result.conflicts).toEqual([]);
  expect(result.unavailable).toEqual(['description']);
  expect(reconcileEdit(base, mine, { ...host, title: 'Remote' }, ['title']).conflicts).toEqual(['title']);
  const local = { ...base, labels: ['feature', 'bug'], assignees: ['b'] };
  const matching = { ...base, labels: ['bug', 'feature'] };
  expect(reconcileEdit(base, local, matching, ['labels', 'assignees'])).toEqual({
    proposed: { ...matching, assignees: ['b'] }, conflicts: [], unavailable: [],
  });
});

it.each(['<p>Remote</p>', '**Local**'])('requires explicit discard for a changed format and invalid label with host HTML %s', async (content) => {
  let newer = false;
  start(async (input, init) => {
    if (String(input).endsWith('/csrf')) return json({ csrfToken: 'test' });
    if (init?.method === 'PATCH') { newer = true; return Response.json({ code: 'ISSUE_CHANGED' }, { status: 409 }); }
    if (!newer) return json(detail);
    return json({ ...detail, edit: { available: true, revision: 'r2', fields: [
      { name: 'description', value: { format: 'html', content } },
      { name: 'labels', value: ['bug'], options: ['bug'] },
    ] } });
  });
  await page.getByLabelText('Description (markdown)').fill('**Local**');
  await page.getByRole('checkbox', { name: 'feature' }).click();
  await btn('Save changes').click();
  await btn('Compare with latest').click();
  await expect.element(btn('Use reviewed values')).toBeDisabled();
  await expect.element(btn('Copy my edits')).toBeVisible();
  await page.getByLabelText('Drop my labels change').click();
  await expect.element(btn('Use reviewed values')).toBeDisabled();
  const drop = page.getByLabelText('Drop my description change');
  await drop.click();
  await expect.element(btn('Use reviewed values')).toBeEnabled();
  await drop.click();
  await expect.element(btn('Use reviewed values')).toBeDisabled();
  await btn('Back to my edits').click();
  await expect.element(page.getByLabelText('Description (markdown)')).toHaveValue('**Local**');
});

it('lets the owner keep a conflicting label set but take the latest title without writing', async () => {
  let saves = 0;
  start(async (input, init) => {
    if (String(input).endsWith('/csrf')) return json({ csrfToken: 'test' });
    if (init?.method === 'PATCH') { saves++; return Response.json({ code: 'ISSUE_CHANGED' }, { status: 409 }); }
    if (!saves) return json(detail);
    return json({ ...detail, edit: { ...detail.edit, revision: 'r2', fields: detail.edit.fields.map((field) =>
      field.name === 'title' ? { ...field, value: 'New title' } :
      field.name === 'labels' ? { ...field, value: [] } : field) } });
  });
  const title = page.getByLabelText('Title', { exact: true });
  await title.fill('My title');
  await page.getByRole('checkbox', { name: 'feature' }).click();
  await btn('Save changes').click();
  await btn('Compare with latest').click();
  await page.getByRole('group', { name: 'Labels', exact: true }).getByLabelText('Keep mine').click();
  await expect.element(btn('Use reviewed values')).toBeDisabled();
  await page.getByRole('group', { name: 'Title', exact: true }).getByLabelText('Use latest').click();
  await btn('Use reviewed values').click();
  await expect.element(title).toHaveValue('New title');
  await expect.element(page.getByRole('checkbox', { name: 'feature' })).toBeChecked();
  expect(saves).toBe(1);
});

it('compares without discarding edits, carries host labels and saves only a reviewed title against the new revision', async () => {
  let revision = 1;
  const writes: { requestId: string; expectedRevision: string; changes: object }[] = [];
  const { onSaved } = start(async (input, init) => {
    if (String(input).endsWith('/csrf')) return json({ csrfToken: 'test' });
    if (init?.method === 'PATCH') {
      writes.push(JSON.parse(String(init.body)));
      if (++revision < 4) return Response.json({ code: 'ISSUE_CHANGED' }, { status: 409 });
      return json({ issue });
    }
    return json({ ...detail, edit: { ...detail.edit, revision: `r${revision}`, fields: detail.edit.fields.map((field) =>
      field.name === 'title' && revision === 3 ? { ...field, value: 'Remote title' } :
      field.name === 'labels' && revision > 1 ? { ...field, value: ['feature'] } : field) } });
  });
  const title = page.getByLabelText('Title', { exact: true });
  await title.fill('Mine');
  await btn('Save changes').click();
  await btn('Compare with latest').click();
  await btn('Use reviewed values').click();
  await expect.element(title).toHaveValue('Mine');
  await expect.element(page.getByRole('checkbox', { name: 'feature' })).toBeChecked();
  expect(writes).toHaveLength(1);
  await btn('Save changes').click();
  await btn('Compare with latest').click();
  await expect.element(btn('Use reviewed values')).toBeDisabled();
  const group = page.getByRole('group', { name: 'Title', exact: true });
  await expect.element(group).toMatchTextContent(/Original.*Mine.*Remote title/);
  await group.getByLabelText('Keep mine').click();
  await btn('Use reviewed values').click();
  expect(writes).toHaveLength(2);
  await btn('Save changes').click();
  await vi.waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  expect(writes.map((write) => write.expectedRevision)).toEqual(['r1', 'r2', 'r3']);
  expect(new Set(writes.map((write) => write.requestId)).size).toBe(3);
  expect(writes[2]!.changes).toEqual({ title: 'Mine' });
});

it('keeps local work through a failed comparison and permits only rescue for a closed issue', async () => {
  let reads = 0;
  start(async (input, init) => {
    if (String(input).endsWith('/csrf')) return json({ csrfToken: 'test' });
    if (init?.method === 'PATCH') return Response.json({ code: 'ISSUE_CHANGED' }, { status: 409 });
    if (++reads === 1) return json(detail);
    if (reads === 2) return new Response(null, { status: 503 });
    return json({ ...detail, issue: { ...issue, state: 'closed' }, edit: { available: false, reasonCode: 'ISSUE_CLOSED' } });
  });
  const title = page.getByLabelText('Title', { exact: true });
  await title.fill('Local');
  await btn('Save changes').click();
  await btn('Compare with latest').click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/could not load the latest/i);
  await expect.element(title).toHaveValue('Local');
  await btn('Compare with latest').click();
  await expect.element(btn('Copy my edits')).toBeVisible();
  await expect.element(btn('Use reviewed values')).not.toBeInTheDocument();
  await expect.element(btn('Save changes')).toBeDisabled();
  await userEvent.keyboard('{Escape}');
  await expect.element(title).toHaveValue('Local');
  expect(target.querySelector('[aria-label="Compare issue edits"]')).toBeNull();
});

it('keeps edits after cancelling a stalled comparison or receiving the wrong work item', async () => {
  const stalled = Promise.withResolvers<Response>();
  let reads = 0;
  const { onClose } = start(async (input, init) => {
    if (String(input).endsWith('/csrf')) return json({ csrfToken: 'fixture' });
    if (init?.method === 'PATCH') return Response.json({ code: 'ISSUE_CHANGED' }, { status: 409 });
    if (++reads === 1) return json(detail);
    if (reads === 2) return stalled.promise;
    return json({ ...detail, issue: { ...detail.issue, key: 'another' } });
  });
  const title = page.getByLabelText('Title', { exact: true });
  await title.fill('Keep locally');
  await btn('Save changes').click();
  await btn('Compare with latest').click();
  await expect.element(page.getByText('Loading latest issue…')).toBeVisible();
  await userEvent.keyboard('{Escape}');
  stalled.reject(new DOMException('Cancelled', 'AbortError'));
  await expect.element(title).toHaveValue('Keep locally');
  await btn('Compare with latest').click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/could not load the latest/i);
  expect(target.querySelector('[aria-label="Compare issue edits"]')).toBeNull();
  expect(onClose).not.toHaveBeenCalled();
});

it('does not apply a deferred comparison to a replacement subject and clears work on confirmed access loss', async () => {
  const late = Promise.withResolvers<Response>();
  let reads = 0;
  const { props, onClose } = start(async (input, init) => {
    if (String(input).endsWith('/csrf')) return json({ csrfToken: 'test' });
    if (init?.method === 'PATCH') return Response.json({ code: 'ISSUE_CHANGED' }, { status: 409 });
    if (++reads === 1) return json(detail);
    if (reads === 2) return late.promise;
    return new Response(null, { status: 403 });
  });
  await page.getByLabelText('Title', { exact: true }).fill('Mine');
  await btn('Save changes').click();
  await btn('Compare with latest').click();
  props.issueKey = '43';
  late.resolve(json(detail));
  await new Promise(requestAnimationFrame);
  expect(target.querySelector('[aria-label="Compare issue edits"]')).toBeNull();
  props.issueKey = '42';
  await btn('Compare with latest').click();
  await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  await expect.element(page.getByLabelText('Title', { exact: true })).not.toBeInTheDocument();
});

it('replays the same request after an uncertain save without allowing edits', async () => {
  const updates: Record<string, unknown>[] = [];
  const { onSaved } = start(async (input, init) => {
    if (String(input) === '/api/auth/csrf') return json({ csrfToken: 'test' });
    if (init?.method === 'PATCH') {
      updates.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      if (updates.length === 1) return Response.json({ code: 'ISSUE_UPDATE_UNCERTAIN' }, { status: 409 });
      return json({ issue: { ...issue, title: 'Changed', revision: 'r2' } });
    }
    return json(detail);
  });
  await page.getByLabelText('Title', { exact: true }).fill('Changed');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect.element(page.getByLabelText('Title', { exact: true })).toBeDisabled();
  await expect.element(btn('Compare with latest')).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'Save changes' }).click();
  await vi.waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  expect(updates[1]).toEqual(updates[0]);
});

it('uses a fresh request ID after a definitive rate-limit failure', async () => {
  const updates: Record<string, unknown>[] = [];
  const { onSaved } = start(async (input, init) => {
    if (String(input) === '/api/auth/csrf') return json({ csrfToken: 'test' });
    if (init?.method === 'PATCH') {
      updates.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return updates.length === 1 ? Response.json({ code: 'RATE_LIMITED' }, { status: 429 }) : json({ issue });
    }
    return json(detail);
  });
  await page.getByLabelText('Title', { exact: true }).fill('Changed');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect.element(page.getByRole('alert')).toHaveTextContent('Could not save the work item. Your edits are preserved; retry or reload.');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await vi.waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  expect(updates[0]?.['requestId']).not.toEqual(updates[1]?.['requestId']);
  expect(updates[1]?.['changes']).toEqual(updates[0]?.['changes']);
});

it('replays an uncertain save until a definitive failure allows a fresh request', async () => {
  const updates: Record<string, unknown>[] = [];
  const { onSaved } = start(async (input, init) => {
    if (String(input) === '/api/auth/csrf') return json({ csrfToken: 'test' });
    if (init?.method === 'PATCH') {
      updates.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      if (updates.length === 1) throw new TypeError('Network failure');
      if (updates.length === 2) return Response.json({ code: 'ISSUE_UPDATE_PENDING' }, { status: 409 });
      if (updates.length === 3) return Response.json({ code: 'ISSUE_UPDATE_UNCERTAIN' }, { status: 409 });
      if (updates.length === 4) return Response.json({ code: 'RATE_LIMITED' }, { status: 429 });
      if (updates.length === 5) return Response.json({ code: 'RATE_LIMITED' }, { status: 429, headers: { 'X-Effect-State': 'failed' } });
      return json({ issue });
    }
    return json(detail);
  });
  await page.getByLabelText('Title', { exact: true }).fill('Changed');
  for (let attempt = 0; attempt < 4; attempt++) {
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect.element(page.getByLabelText('Title', { exact: true })).toBeDisabled();
  }
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect.element(page.getByRole('alert')).toHaveTextContent('Could not save the work item. Your edits are preserved; retry or reload.');
  await expect.element(page.getByLabelText('Title', { exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Save changes' }).click();
  await vi.waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  expect(updates.slice(0, 5).every((update) => update['requestId'] === updates[0]?.['requestId'])).toBe(true);
  expect(updates[5]?.['requestId']).not.toEqual(updates[0]?.['requestId']);
});

it('omits reordered labels and assignees from the sparse patch', async () => {
  let update: Record<string, unknown> | undefined;
  const { onSaved } = start(async (input, init) => {
    if (String(input) === '/api/auth/csrf') return json({ csrfToken: 'test' });
    if (init?.method === 'PATCH') {
      update = JSON.parse(String(init.body)) as Record<string, unknown>;
      return json({ issue });
    }
    return json({ ...detail, edit: { ...detail.edit, fields: [
      detail.edit.fields[0],
      { name: 'labels', required: false, generation: 'available', value: ['bug', 'feature'], options: ['bug', 'feature'] },
      { name: 'assignees', required: false, generation: 'unavailable', value: [{ id: 'alice', displayName: 'Alice' }, { id: 'bob', displayName: 'Bob' }], options: [{ id: 'alice', displayName: 'Alice' }, { id: 'bob', displayName: 'Bob' }] },
    ] } });
  });
  await page.getByRole('checkbox', { name: 'bug' }).click();
  await page.getByRole('checkbox', { name: 'bug' }).click();
  await page.getByRole('checkbox', { name: 'Alice' }).click();
  await page.getByRole('checkbox', { name: 'Alice' }).click();
  await expect.element(page.getByRole('button', { name: 'Save changes' })).toBeDisabled();
  await page.getByLabelText('Title', { exact: true }).fill('Changed');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await vi.waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  expect(update?.['changes']).toEqual({ title: 'Changed' });
});

it('allows unrelated edits with unavailable current choices and permits their removal', async () => {
  const updates: Record<string, unknown>[] = [];
  start(async (input, init) => {
    if (String(input) === '/api/auth/csrf') return json({ csrfToken: 'test' });
    if (init?.method === 'PATCH') {
      updates.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return Response.json({ code: 'RATE_LIMITED' }, { status: 429 });
    }
    return json({ ...detail, edit: { ...detail.edit, fields: [
      detail.edit.fields[0],
      { name: 'labels', required: false, generation: 'available', value: ['old'], options: ['bug'] },
      { name: 'assignees', required: false, generation: 'unavailable', value: [{ id: 'old', displayName: 'Former user' }], options: [] },
    ] } });
  });
  await page.getByLabelText('Title', { exact: true }).fill('Changed');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await vi.waitFor(() => expect(updates).toHaveLength(1));
  await expect.element(page.getByRole('button', { name: 'Save changes' })).toBeEnabled();
  expect(updates[0]?.['changes']).toEqual({ title: 'Changed' });
  await page.getByRole('checkbox', { name: /old\s*\(unavailable\)/ }).click();
  await page.getByRole('checkbox', { name: 'Former user (unavailable)' }).click();
  await page.getByRole('button', { name: 'Save changes' }).click();
  await vi.waitFor(() => expect(updates).toHaveLength(2));
  expect(updates[1]?.['changes']).toEqual({ title: 'Changed', labels: [], assignees: [] });
});

it('retries and cancels field generation without changing sibling fields', async () => {
  let attempts = 0;
  const deferred = Promise.withResolvers<Response>();
  start(async (input) => {
    const url = String(input);
    if (url === '/api/auth/csrf') return json({ csrfToken: 'test' });
    if (url.endsWith('/draft-field')) {
      attempts++;
      if (attempts === 1) return Response.json({ code: 'UNAVAILABLE' }, { status: 503 });
      if (attempts === 2) return deferred.promise;
      return json({ field: 'title', value: 'Generated' });
    }
    return json(detail);
  });
  await page.getByRole('button', { name: 'Generate title with AI' }).click();
  await page.getByRole('button', { name: 'Retry title' }).click();
  await page.getByRole('button', { name: 'Cancel title generation' }).click();
  deferred.resolve(json({ field: 'title', value: 'Cancelled' }));
  await page.getByRole('button', { name: 'Generate title with AI' }).click();
  await expect.element(page.getByLabelText('Title', { exact: true })).toHaveValue('Generated');
  await expect.element(page.getByLabelText('Description (markdown)')).toHaveValue('Original body');
});

it('limits both edit requests, applies only selected fields and preserves manual edits outside Undo', async () => {
  const sent: string[] = [];
  const { onSaved } = start(async (input, init) => {
    if (init?.method === 'POST') sent.push(JSON.parse(String(init.body)).body);
    return suggestions()(input, init);
  });
  const description = page.getByLabelText('Description (markdown)');
  const body = 'x'.repeat(21_000);
  await description.fill(body);
  await btn('Enhance with AI').click();
  await page.getByLabelText('Apply description', { exact: true }).click();
  await page.getByLabelText('Apply labels', { exact: true }).click();
  await btn('Apply reviewed draft').click();
  await expect.element(page.getByLabelText('Title', { exact: true })).toHaveValue('Suggested');
  await expect.element(description).toHaveValue(body);
  await description.fill(body + '!');
  await btn('Undo AI edit').click();
  await expect.element(description).toHaveValue(body + '!');
  await btn('Generate title with AI').click();
  await expect.element(page.getByLabelText('Title', { exact: true })).toHaveValue('Field title');
  expect(sent.map((text) => text.length)).toEqual([20_000, 20_000]);
  expect(onSaved).not.toHaveBeenCalled();
});

it('cannot replace a description edited across the AI cutoff while reviewing a suggestion', async () => {
  start(suggestions());
  const body = page.getByLabelText('Description (markdown)');
  const original = 'x'.repeat(19_999) + '\u{1F642}z';
  await body.fill(original);
  await btn('Enhance with AI').click();
  const apply = btn('Apply reviewed draft');
  await expect.element(apply).toBeEnabled();
  await body.fill(original.slice(2));
  await expect.element(apply).toBeDisabled();
  await expect.element(page.getByText(/description changed since/i)).toBeVisible();
  await page.getByLabelText('Apply description', { exact: true }).click();
  await apply.click();
  await expect.element(body).toHaveValue(original.slice(2));
  await expect.element(page.getByLabelText('Title', { exact: true })).toHaveValue('Suggested');
  await btn('Enhance with AI').click();
  await expect.element(apply).toBeEnabled();
  await body.fill(original);
  await expect.element(apply).toBeDisabled();
});

it('retires a reviewed suggestion when its issue changes', async () => {
  const { props } = start(suggestions());
  await btn('Enhance with AI').click();
  await expect.element(btn('Apply reviewed draft')).toBeVisible();
  props.issueKey = '43';
  await tick();
  expect(target.querySelector('[aria-label="Review AI draft"]')).toBeNull();
});

it('requires explicit replacement for long HTML and never splices an HTML suffix', async () => {
  const html = `<p>${'x'.repeat(21_000)}</p>`;
  start(async (input) => {
    if (String(input).endsWith('/csrf')) return json({ csrfToken: 'test' });
    if (String(input).endsWith('/draft-field')) return json({ field: 'description', value: '**Reviewed**' });
    return json({ ...detail, edit: { ...detail.edit, fields: [
      { name: 'description', required: false, generation: 'available', value: { format: 'html', content: html } },
    ] } });
  });
  await btn('Generate description with AI').click();
  await expect.element(btn('Apply reviewed draft')).toBeDisabled();
  await expect.element(page.getByLabelText('Description (html)')).toHaveValue(html);
  await page.getByLabelText(/Replace the entire description/).click();
  await btn('Apply reviewed draft').click();
  await expect.element(page.getByLabelText('Description (html)')).toHaveValue('<p><strong>Reviewed</strong></p>\n');
});

it('rejects an oversized merged description instead of dropping the last character', async () => {
  const original = 'x'.repeat(19_999) + '\u{1F642}' + 'z'.repeat(45_535);
  start(async (input) => String(input).endsWith('/draft')
    ? json({ title: 'Draft', body: 'y'.repeat(20_000), labels: [] }) : suggestions()(input));
  const field = page.getByLabelText('Description (markdown)');
  await field.fill(original);
  await btn('Enhance with AI').click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/65536/);
  await expect.element(btn('Apply reviewed draft')).toBeDisabled();
  await btn('Keep editing').click();
  await expect.element(field).toHaveValue(original);
});

it('stages whole draft until apply, and supports whole and field undo', async () => {
  start(async (input) => {
    const url = String(input);
    if (url === '/api/auth/csrf') return json({ csrfToken: 'test' });
    if (url.endsWith('/draft')) return json({ title: 'Suggested', body: 'Suggested body', labels: ['feature'] });
    if (url.endsWith('/draft-field')) return json({ field: 'title', value: 'Field title' });
    return json(detail);
  });
  await page.getByRole('button', { name: 'Enhance with AI' }).click();
  await expect.element(page.getByRole('region', { name: 'Review AI draft' })).toBeVisible();
  await expect.element(page.getByLabelText('Title', { exact: true })).toHaveValue('Original');
  await page.getByRole('button', { name: 'Apply reviewed draft' }).click();
  await expect.element(page.getByLabelText('Title', { exact: true })).toHaveValue('Suggested');
  await page.getByRole('button', { name: 'Undo AI edit' }).click();
  await expect.element(page.getByLabelText('Title', { exact: true })).toHaveValue('Original');
  await page.getByRole('button', { name: 'Generate title with AI' }).click();
  await expect.element(page.getByLabelText('Title', { exact: true })).toHaveValue('Field title');
  await expect.element(page.getByLabelText('Description (markdown)')).toHaveValue('Original body');
  await page.getByRole('button', { name: 'Undo title AI edit' }).click();
  await expect.element(page.getByLabelText('Title', { exact: true })).toHaveValue('Original');
});

it('undo protects a manual title and leaves unrelated changes', async () => {
  const writes: string[] = [];
  const ask = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  start(suggestions(writes), shellContext({ confirm: ask }));
  const title = page.getByLabelText('Title', { exact: true });
  const description = page.getByLabelText('Description (markdown)');
  const assignee = page.getByRole('checkbox', { name: 'Alice' });
  const label = page.getByRole('checkbox', { name: 'feature' });
  await btn('Enhance with AI').click();
  await description.fill('Edited during review');
  await btn('Apply reviewed draft').click();
  await title.fill('Kept');
  await assignee.click();
  await label.click();
  await btn('Undo AI edit').click();
  await expect.element(title).toHaveValue('Kept');
  await expect.element(description).toHaveValue('Suggested body');
  expect(ask.mock.calls[0]?.[0].message).toContain('title');
  expect(ask.mock.calls[0]?.[0].message).not.toMatch(/description|labels|assignees/);
  await btn('Undo AI edit').click();
  await expect.element(title).toHaveValue('Original');
  await expect.element(description).toHaveValue('Edited during review');
  await expect.element(assignee).toBeChecked();
  await expect.element(label).toBeChecked();
  await expect.element(btn('Undo AI edit')).not.toBeInTheDocument();
  expect(writes.filter((x) => x.startsWith('PATCH'))).toEqual([]);
});

it('rejects an old field undo answer after more typing or a second suggestion', async () => {
  const typing = Promise.withResolvers<boolean>();
  const replacement = Promise.withResolvers<boolean>();
  const ask = vi.fn().mockReturnValueOnce(typing.promise).mockReturnValueOnce(replacement.promise).mockResolvedValue(true);
  start(suggestions(), shellContext({ confirm: ask }));
  const title = page.getByLabelText('Title', { exact: true });
  const undo = btn('Undo title AI edit');
  await btn('Generate title with AI').click();
  await title.fill('Kept');
  await undo.click();
  await title.fill('Newer');
  typing.resolve(true);
  await expect.element(page.getByRole('alert')).toMatchTextContent(/Review/);
  await expect.element(title).toHaveValue('Newer');

  await undo.click();
  await title.fill('Before second suggestion');
  await btn('Generate title with AI').click();
  await expect.element(title).toHaveValue('Field title');
  await title.fill('Newer');
  replacement.resolve(true);
  await tick();
  await expect.element(title).toHaveValue('Newer');
  await undo.click();
  await expect.element(title).toHaveValue('Before second suggestion');
});

it('skips identical suggestions and fields already restored by hand', async () => {
  const ask = vi.fn().mockResolvedValue(false);
  start(suggestions(), shellContext({ confirm: ask }));
  const title = page.getByLabelText('Title', { exact: true });
  await title.fill('Field title');
  await btn('Generate title with AI').click();
  await expect.element(btn('Generate title with AI')).toBeEnabled();
  await expect.element(btn('Undo title AI edit')).not.toBeInTheDocument();
  await btn('Enhance with AI').click();
  await btn('Apply reviewed draft').click();
  await title.fill('Field title');
  await btn('Undo AI edit').click();
  await expect.element(page.getByLabelText('Description (markdown)')).toHaveValue('Original body');
  expect(ask).not.toHaveBeenCalled();
});

it('keeps independent field undos across a whole edit and treats reordered choices as sets', async () => {
  const ask = vi.fn().mockResolvedValue(false);
  const people = [{ id: 'alice', displayName: 'Alice' }, { id: 'bob', displayName: 'Bob' }];
  start(async (input, init) => {
    const url = String(input);
    if (url.endsWith('/csrf')) return json({ csrfToken: 'test' });
    if (url.endsWith('/draft')) return json({ title: 'Suggested', body: 'Original body', labels: ['feature', 'bug'] });
    if (url.endsWith('/draft-field')) {
      const { field } = JSON.parse(String(init?.body)) as { field: string };
      return json({ field, value: field === 'title' ? 'Field title' : field === 'labels' ? ['bug', 'feature'] : ['alice', 'bob'] });
    }
    return json({ ...detail, edit: { ...detail.edit, fields: [
      ...detail.edit.fields.slice(0, 3),
      { name: 'assignees', generation: 'available', required: false, value: [], options: people },
    ] } });
  }, shellContext({ confirm: ask }));
  await btn('Generate assignees with AI').click();
  await btn('Generate labels with AI').click();
  await btn('Enhance with AI').click();
  await btn('Apply reviewed draft').click();
  await btn('Generate title with AI').click();
  await btn('Undo AI edit').click();
  await expect.element(page.getByLabelText('Title', { exact: true })).toHaveValue('Original');
  await expect.element(btn('Undo title AI edit')).not.toBeInTheDocument();
  await expect.element(page.getByRole('checkbox', { name: 'feature' })).toBeChecked();
  await btn('Undo labels AI edit').click();
  await expect.element(page.getByRole('checkbox', { name: 'bug' })).toBeChecked();
  await expect.element(page.getByRole('checkbox', { name: 'feature' })).not.toBeChecked();
  expect(ask).not.toHaveBeenCalled();
  const alice = page.getByRole('checkbox', { name: 'Alice' });
  const bob = page.getByRole('checkbox', { name: 'Bob' });
  await alice.click();
  await btn('Undo assignees AI edit').click();
  expect(ask.mock.calls[0]?.[0].message).toMatch(/assignees/);
  await expect.element(bob).toBeChecked();
  await alice.click();
  await btn('Undo assignees AI edit').click();
  await expect.element(bob).not.toBeChecked();
  await expect.element(alice).not.toBeChecked();
  expect(ask).toHaveBeenCalledOnce();
  await expect.element(btn('Save changes')).toBeDisabled();
});

it.each(['missing confirmation', 'expired editor', 'changed issue', 'changed connection', 'retired connection'])(
  'preserves manual changes on Undo with %s', async (reason) => {
    const decision = Promise.withResolvers<boolean>();
    const ask = vi.fn().mockReturnValue(decision.promise);
    const drafts = createDrafts();
    const { lifetime, props } = start(suggestions(), shellContext(reason === 'missing confirmation' ? {} : { confirm: ask, drafts }));
    const title = page.getByLabelText('Title', { exact: true });
    await btn('Generate title with AI').click();
    await title.fill('Kept');
    await btn('Undo title AI edit').click();
    if (reason === 'expired editor') lifetime.abort();
    if (reason === 'changed issue') props.issueKey = '43';
    if (reason === 'changed connection') props.connectionId = 'c2';
    if (reason === 'retired connection') drafts.retireConnection('c1');
    decision.resolve(true);
    await tick();
    await expect.element(title).toHaveValue('Kept');
    await expect.element(btn('Undo title AI edit')).toBeVisible();
    if (reason.startsWith('changed')) await expect.element(page.getByRole('alert')).toMatchTextContent(/Review/);
  },
);

it('clears both undo records on reload or a successful save, not a rejected save', async () => {
  let conflict = true;
  const reply = suggestions();
  const { onSaved } = start(async (input, init) => init?.method === 'PATCH' && conflict
    ? Response.json({ code: 'ISSUE_CHANGED' }, { status: 409 }) : reply(input, init));
  for (const reload of [true, false]) {
    await btn('Enhance with AI').click();
    await btn('Apply reviewed draft').click();
    await btn('Generate title with AI').click();
    await btn('Save changes').click();
    if (reload) {
      await expect.element(btn('Undo AI edit')).toBeVisible();
      await expect.element(btn('Undo title AI edit')).toBeVisible();
      await btn('Reload from host').click();
      await btn('Discard edits').click();
      await expect.element(page.getByLabelText('Title', { exact: true })).toHaveValue('Original');
      conflict = false;
    } else await vi.waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    await expect.element(btn('Undo AI edit')).not.toBeInTheDocument();
    await expect.element(btn('Undo title AI edit')).not.toBeInTheDocument();
  }
});

it('keeps the editor open and returns focus after nested Undo prompts, including competing requests', async () => {
  const previous = location.href;
  history.replaceState(null, '', '/issues?repo=r1');
  const access = Promise.withResolvers<Response>();
  const writes: string[] = [];
  const reply = suggestions(writes);
  let items = connections;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/me') return json({ user: { id: 'owner', displayName: 'Owner', avatarUrl: null }, accounts: [] });
    if (url === '/api/connections') return json({ items });
    if (url === '/api/access-checks') return access.promise;
    if (url.includes('/issues?')) return json({ freshness: 'current', fetchedAt: null, items: [issue], nextCursor: null });
    return reply(url, init);
  });
  target = document.createElement('div'); document.body.append(target);
  try {
    component = mount(AppShell, { target });
    await btn('Edit work item #42').click();
    const title = page.getByLabelText('Title', { exact: true });
    const undo = btn('Undo title AI edit');
    const prompt = page.getByRole('dialog', { name: 'Revert title?' });
    await btn('Enhance with AI').click();
    await btn('Apply reviewed draft').click();
    await btn('Generate title with AI').click();
    await title.fill('Manual');
    await undo.click();
    await expect.element(prompt.getByRole('button', { name: 'Keep editing' })).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    await expect.element(undo).toHaveFocus();
    await undo.click();
    await btn('Keep editing').click();
    await expect.element(undo).toHaveFocus();
    await expect.element(title).toHaveValue('Manual');

    const competing = btn('Undo AI edit').element() as HTMLButtonElement;
    await undo.click();
    competing.click();
    await expect.element(prompt).toBeVisible();
    for (const [width, height, zoom] of [[1080, 720, 1], [1440, 900, 1], [616, 720, 1], [390, 844, 1], [320, 640, 1], [1080, 720, 2]] as const) {
      await page.viewport(width, height);
      target.style.zoom = String(zoom);
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(innerWidth);
      expect(prompt.element().scrollWidth).toBeLessThanOrEqual(prompt.element().clientWidth);
    }
    target.style.zoom = '';
    await btn('Discard changes').click();
    await expect.element(title).toHaveValue('Suggested');
    await expect.element(btn('Generate title with AI')).toHaveFocus();
    await title.fill('Changed again');
    await btn('Undo AI edit').click();
    await btn('Discard changes').click();
    await expect.element(title).toHaveValue('Original');
    await expect.element(btn('Enhance with AI')).toHaveFocus();

    const editor = page.getByRole('dialog', { name: 'Edit work item #42' }).element();
    await btn('Generate title with AI').click();
    await title.fill('Manual');
    await undo.click();
    items = [];
    access.resolve(json({ items }));
    await expect.poll(() => editor.isConnected).toBe(false);
    await btn('Discard changes').click();
    await expect.element(title).not.toBeInTheDocument();
    expect(writes.filter((x) => x.startsWith('PATCH'))).toEqual([]);
  } finally {
    history.replaceState(null, '', previous);
    sessionStorage.removeItem('factory.scope');
    await page.viewport(1280, 720);
  }
});

it('renders only declared fields and restores trigger focus on close', async () => {
  const trigger = document.createElement('button'); document.body.append(trigger); trigger.focus();
  const { onClose } = start(async () => json({ ...detail, edit: { available: true, revision: 'r1', fields: [detail.edit.fields[0]] } }));
  await expect.element(page.getByLabelText('Title', { exact: true })).toBeVisible();
  await expect.element(page.getByLabelText('Description (markdown)')).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  expect(onClose).toHaveBeenCalledOnce();
  if (component) await unmount(component);
  component = undefined;
  expect(document.activeElement).toBe(trigger);
  trigger.remove();
});

it('converts generated markdown to safe HTML for HTML descriptions', async () => {
  start(async (input) => {
    const url = String(input);
    if (url === '/api/auth/csrf') return json({ csrfToken: 'test' });
    if (url.endsWith('/draft-field')) return json({ field: 'description', value: '**Generated** <script>alert(1)</script>' });
    return json({ ...detail, description: { format: 'html', content: '<p>Original</p>' }, edit: {
      ...detail.edit, fields: [{ name: 'description', required: false, generation: 'available', value: { format: 'html', content: '<p>Original</p>' } }],
    } });
  });
  await page.getByRole('button', { name: 'Generate description with AI' }).click();
  await expect.element(page.getByLabelText('Description (html)')).toHaveValue('<p><strong>Generated</strong> </p>\n');
  await page.getByRole('button', { name: 'Undo description AI edit' }).click();
  await expect.element(page.getByLabelText('Description (html)')).toHaveValue('<p>Original</p>');
});

it('recovers from load errors and shows unavailable editing state', async () => {
  let attempts = 0;
  start(async () => {
    attempts++;
    if (attempts === 1) return new Response(null, { status: 503 });
    return json({ ...detail, edit: { available: false, reasonCode: 'READ_ONLY' } });
  });
  await expect.element(page.getByText('Could not load the work item. Try again.')).toBeVisible();
  await page.getByRole('button', { name: 'Retry loading' }).click();
  await expect.element(page.getByText('Editing is unavailable (READ_ONLY).')).toBeVisible();
});

it('handles AI failures, label field generation/undo, description saves, >10 labels note, Keep editing, and backdrop close', async () => {
  const updates: Record<string, unknown>[] = [];
  let draftAttempts = 0;
  let fieldAttempts = 0;
  const manyLabels = Array.from({ length: 12 }, (_, i) => `lbl-${i}`);
  const { onClose } = start(async (input, init) => {
    const url = String(input);
    if (url === '/api/auth/csrf') return json({ csrfToken: 'test' });
    if (url.endsWith('/draft')) {
      draftAttempts++;
      if (draftAttempts === 1) return json({ title: '', body: '', labels: [] });
      return json({ title: 'Better', body: 'Better body', labels: ['lbl-0'] });
    }
    if (url.endsWith('/draft-field')) {
      fieldAttempts++;
      if (fieldAttempts === 1) return json({ field: 'wrong', value: 'bad' });
      if (fieldAttempts === 2) return json({ field: 'labels', value: 'not-an-array' });
      return json({ field: 'labels', value: ['lbl-1'] });
    }
    if (init?.method === 'PATCH') {
      updates.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return json({ issue: { ...detail.issue, revision: 'r2' } });
    }
    return json({
      ...detail,
      edit: {
        available: true,
        revision: 'r1',
        fields: [
          { name: 'title', required: true, generation: 'available', value: 'Original' },
          { name: 'description', required: true, generation: 'available', value: { format: 'markdown', content: 'Original body' } },
          { name: 'labels', required: true, generation: 'available', value: manyLabels.slice(0, 11), options: manyLabels },
        ],
      },
    });
  });

  await expect.element(page.getByText(/Whole-draft AI considers the first 10 labels/)).toBeVisible();
  await page.getByRole('button', { name: 'Enhance with AI' }).click();
  await expect.element(page.getByText('Could not generate a draft. Your edits are preserved; try again.')).toBeVisible();
  await page.getByRole('button', { name: 'Enhance with AI' }).click();
  await expect.element(page.getByRole('region', { name: 'Review AI draft' })).toBeVisible();
  await page.getByRole('button', { name: 'Keep editing' }).click();
  await expect.element(page.getByRole('region', { name: 'Review AI draft' })).not.toBeInTheDocument();

  // Field generation error paths, then valid labels generation and undo.
  await page.getByRole('button', { name: 'Generate labels with AI' }).click();
  await page.getByRole('button', { name: 'Retry labels' }).click();
  await page.getByRole('button', { name: 'Retry labels' }).click();
  await expect.element(page.getByRole('button', { name: 'Undo labels AI edit' })).toBeVisible();
  await page.getByRole('button', { name: 'Undo labels AI edit' }).click();

  // Edit description, save changes, wait for save completion, then close via backdrop click.
  await page.getByLabelText('Description (markdown)').fill('Updated body text');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await vi.waitFor(() => expect(updates).toHaveLength(1));
  await expect.element(page.getByRole('button', { name: 'Save changes' })).toBeEnabled();
  expect(updates[0]?.['changes']).toEqual({ body: 'Updated body text' });
  const dialog = target.querySelector('dialog')!;
  dialog.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  await expect.element(page.getByRole('button', { name: 'Discard edits' })).toBeVisible();
  await page.getByRole('button', { name: 'Discard edits' }).click();
  expect(onClose).toHaveBeenCalled();
});

it('cancels a whole request in place and ignores its late response while a newer request is busy', async () => {
  const requests = [Promise.withResolvers<Response>(), Promise.withResolvers<Response>()];
  const signals: AbortSignal[] = [];
  const { onClose } = start(async (input, init) => {
    if (String(input).endsWith('/draft')) {
      signals.push(init!.signal!);
      return requests[signals.length - 1]!.promise;
    }
    return suggestions()(input, init);
  });
  const title = page.getByLabelText('Title', { exact: true });
  await btn('Generate title with AI').click();
  await expect.element(title).toHaveValue('Field title');
  await btn('Enhance with AI').click();
  await expect.poll(() => signals.length).toBe(1);
  await btn('Cancel generation').click();
  expect(signals[0]?.aborted).toBe(true);
  await expect.element(btn('Undo title AI edit')).toBeEnabled();
  await btn('Enhance with AI').click();
  await expect.poll(() => signals.length).toBe(2);
  requests[0]!.resolve(json({ title: 'Late', body: 'Late', labels: [] }));
  await new Promise(requestAnimationFrame);
  await expect.element(title).toBeDisabled();
  await expect.element(page.getByRole('region', { name: 'Review AI draft' })).not.toBeInTheDocument();
  requests[1]!.resolve(json({ title: 'Current', body: 'New', labels: [] }));
  await expect.element(page.getByRole('region', { name: 'Review AI draft' })).toMatchTextContent('Current');
  await expect.element(title).toHaveValue('Field title');
  expect(onClose).not.toHaveBeenCalled();
});

it('shows indeterminate progress while required assignees are invalid', async () => {
  const deferred = Promise.withResolvers<Response>();
  start(async (input) => {
    const url = String(input);
    if (url === '/api/auth/csrf') return json({ csrfToken: 'test' });
    if (url.endsWith('/draft')) return deferred.promise;
    return json({
      ...detail,
      edit: {
        available: true,
        revision: 'r1',
        fields: [
          { name: 'title', required: true, generation: 'available', value: 'Original' },
          {
            name: 'assignees', required: true, maxCount: 1, generation: 'unavailable',
            value: [{ id: 'alice', displayName: 'Alice' }],
            options: [{ id: 'alice', displayName: 'Alice' }, { id: 'bob', displayName: 'Bob' }],
          },
        ],
      },
    });
  });
  await expect.element(page.getByLabelText('Alice')).toBeVisible();
  // Unchecking the sole required assignee makes assignees invalid -> Save disabled
  await page.getByLabelText('Alice').click();
  await expect.element(page.getByRole('button', { name: 'Save changes' })).toBeDisabled();
  await btn('Enhance with AI').click();
  expect(target.querySelector('progress')?.hasAttribute('value')).toBe(false);
  deferred.resolve(json({ title: 'Drafted', body: 'Body', labels: [] }));
  await expect.element(page.getByRole('region', { name: 'Review AI draft' })).toBeVisible();
});

it('validates required labels and assignees, generates assignees with AI, passes custom prompts, and supports clean reload', async () => {
  let loads = 0;
  let titleAttempts = 0;
  start(async (input, init) => {
    const url = String(input);
    if (url === '/api/auth/csrf') return json({ csrfToken: 'test' });
    if (url.endsWith('/draft')) return json({ title: 'Prompted', body: 'Body', labels: ['bug'] });
    if (url.endsWith('/draft-field')) {
      const { field } = JSON.parse(String(init?.body)) as { field: string };
      if (field === 'title') {
        titleAttempts++;
        return titleAttempts === 1 ? json({ field: 'title', value: '   ' }) : json({ field: 'title', value: 'Valid' });
      }
      return json({ field: 'assignees', value: ['u1'] });
    }
    loads++;
    return json({
      ...detail,
      edit: {
        available: true,
        revision: `r${loads}`,
        fields: [
          { name: 'title', required: true, generation: 'available', value: 'Original' },
          { name: 'labels', required: true, generation: 'available', value: ['bug'], options: ['bug'] },
          {
            name: 'assignees', required: true, generation: 'available',
            value: [{ id: 'u1', displayName: 'Alice' }],
            options: [{ id: 'u1', displayName: 'Alice' }],
          },
        ],
      },
    });
  });

  // Uncheck required label and assignee to trigger required alerts.
  await page.getByRole('checkbox', { name: 'bug', exact: true }).click();
  await expect.element(page.getByText('Select at least one label.')).toBeVisible();
  await page.getByRole('checkbox', { name: 'Alice', exact: true }).click();
  await expect.element(page.getByText('Select at least one assignee.')).toBeVisible();

  // Generate assignees with AI, pass custom prompt into whole draft, and handle empty title field response.
  await page.getByRole('button', { name: 'Generate assignees with AI' }).click();
  await expect.element(page.getByRole('checkbox', { name: 'Alice', exact: true })).toBeChecked();
  await page.getByLabelText(/Idea or enhancement prompt/).fill('Tighten scope');
  await page.getByRole('button', { name: 'Enhance with AI' }).click();
  await expect.element(page.getByRole('region', { name: 'Review AI draft' })).toBeVisible();
  await page.getByRole('button', { name: 'Apply reviewed draft' }).click();
  await page.getByRole('button', { name: 'Generate title with AI' }).click();
  await page.getByRole('button', { name: 'Retry title' }).click();
  await expect.element(page.getByLabelText('Title', { exact: true })).toHaveValue('Valid');
});

it.each([
  ['in the app', 'Open sign-in', () => { fakeDesktop('linux'); }],
  ['in a browser', 'Open sign-in in a new tab', () => {}],
])('offers sign-in beside the edits it could not save, %s', async (_where, name, prepare) => {
  prepare();
  start(async (input, init) => {
    if (String(input).endsWith('/csrf')) return json({ csrfToken: 'test' });
    if (init?.method === 'PATCH') return new Response(null, { status: 401 });
    return json(detail);
  });
  await page.getByLabelText('Title', { exact: true }).fill('Mine');
  await btn('Save changes').click();
  await expect.element(page.getByRole('link', { name, exact: true })).toHaveAttribute('href', '/settings');
  await expect.element(btn('Copy unsaved text')).toBeVisible();
});
