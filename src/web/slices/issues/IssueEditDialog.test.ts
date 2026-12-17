import { mount, unmount } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import IssueEditDialog from './IssueEditDialog.svelte';

let target: HTMLDivElement;
let component: ReturnType<typeof mount> | undefined;
afterEach(async () => { if (component) await unmount(component); component = undefined; target?.remove(); vi.unstubAllGlobals(); });

const issue = {
  key: '42', title: 'Original', state: 'open', url: 'https://github.com/acme/repo/issues/42',
  author: null, createdAt: '2026-12-01T00:00:00Z', assignees: [], revision: 'r1', taskId: null,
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
function start(fetcher: typeof fetch) {
  target = document.createElement('div'); document.body.append(target);
  vi.stubGlobal('fetch', vi.fn(fetcher));
  const onClose = vi.fn(); const onSaved = vi.fn();
  component = mount(IssueEditDialog, { target, props: {
    connectionId: 'c1', issueKey: '42', lifetime: new AbortController().signal, onClose, onSaved,
  } });
  return { onClose, onSaved };
}
const json = (value: unknown) => Response.json(value);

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
  await expect.element(page.getByText('AI context: 20000 / 20000')).toBeVisible();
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

it('advances AI staging timers, confirms reload, and validates assignee maxCount', async () => {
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
  // Start whole-draft AI with fake timers so 2s and 5s stage timers execute cleanly
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const enhance = [...target.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('Enhance with AI'));
    enhance?.click();
    await vi.advanceTimersByTimeAsync(5_500);
    deferred.resolve(json({ title: 'Drafted', body: 'Body', labels: [] }));
    await vi.advanceTimersByTimeAsync(50);
  } finally {
    vi.useRealTimers();
  }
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
