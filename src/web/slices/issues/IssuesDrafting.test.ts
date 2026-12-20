import { readIssueQueue } from './model.js';
import { mount, tick, unmount } from 'svelte';
import { createSubscriber } from 'svelte/reactivity';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { shellContext } from '../../shell/context.js';
import { getBrowserTelemetry } from '../../shell/telemetry/bootstrap/bootstrap.js';
import IssuesPage from './IssuesPage.svelte';
import { connections, labelChoices, sampleIssue } from './work-pages.test-helper.js';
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
  const started = Promise.withResolvers<AbortSignal>();
  const pending = Promise.withResolvers<Response>();
  const twoGitHub = [connections[0]!, { ...connections[0]!, id: 'c2', repoId: 'r2', name: 'contoso/web-portal' }];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: labelChoices });
    if (url === '/api/connections') return Response.json({ items: twoGitHub });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url.endsWith('/issues/draft') && init?.method === 'POST') {
      started.resolve(init.signal!);
      return pending.promise;
    }
    return new Response(null, { status: 404 });
  }));
  instance = mount(IssuesPage, { target, props: { read: readIssueQueue }, context });
  await page.getByRole('button', { name: 'New work item' }).click();
  await page.getByLabelText('Title').fill('Keep this draft');
  await page.getByRole('button', { name: 'Enhance with AI' }).click();
  const draftSignal = await started.promise;
  await expect.element(page.getByTestId('draft-loading-title')).toBeVisible();
  scope = 'r2';
  updateScope();
  await tick();
  expect(draftSignal.aborted).toBe(true);
  await expect.element(page.getByLabelText('Title')).toHaveValue('');
  expect(target.querySelector('[data-testid="draft-loading-title"]')).toBeNull();
  expect(target.querySelector('progress')).toBeNull();
  const consumed = Promise.withResolvers<void>();
  const staleResponse = Response.json({ title: 'Stale response', body: 'Stale body', labels: ['stale'] });
  const staleJson = staleResponse.json.bind(staleResponse);
  staleResponse.json = async () => { const result: unknown = await staleJson(); consumed.resolve(); return result; };
  pending.resolve(staleResponse);
  await consumed.promise;
  await new Promise(requestAnimationFrame);
  expect((page.getByLabelText('Title').element() as HTMLInputElement).value).toBe('');
  expect((page.getByLabelText('Description (Markdown)').element() as HTMLTextAreaElement).value).toBe('');
  scope = 'r1';
  updateScope();
  await expect.element(page.getByLabelText('Title')).toHaveValue('Keep this draft');
});

it('cancels a pending draft on minimize and ignores its stale response and timers after re-entry', async () => {
  const first = Promise.withResolvers<Response>();
  const second = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<AbortSignal>();
  const restarted = Promise.withResolvers<void>();
  let requests = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: labelChoices });
    if (url === '/api/connections') return Response.json({ items: connections });
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url.endsWith('/issues/draft') && init?.method === 'POST') {
      if (++requests === 1) {
        started.resolve(init.signal!);
        return first.promise;
      }
      restarted.resolve();
      return second.promise;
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
    const firstSignal = await started.promise;
    await vi.advanceTimersByTimeAsync(1_000);
    (button('Minimize draft').element() as HTMLButtonElement).click();
    await tick();
    expect(firstSignal.aborted).toBe(true);
    expect(target.querySelector('progress')).toBeNull();
    (page.getByRole('button', { name: 'New work item' }).element() as HTMLButtonElement).click();
    await tick();
    await waitFor(() => !(page.getByRole('button', { name: 'Generate with AI' }).element() as HTMLButtonElement).disabled);
    (page.getByRole('button', { name: 'Generate with AI' }).element() as HTMLButtonElement).click();
    await restarted.promise;
    expect(requests).toBe(2);
    const consumed = Promise.withResolvers<void>();
    const staleResponse = Response.json({ title: 'Stale title', body: 'Stale body', labels: ['stale'] });
    const staleJson = staleResponse.json.bind(staleResponse);
    staleResponse.json = async () => { const result: unknown = await staleJson(); consumed.resolve(); return result; };
    first.resolve(staleResponse);
    await consumed.promise;
    await tick();
    expect(target.querySelector('progress')?.hasAttribute('value')).toBe(false);
    await vi.advanceTimersByTimeAsync(5_000);
    await tick();
    expect(target.querySelector('progress')?.hasAttribute('value')).toBe(false);
    expect((page.getByLabelText('Title').element() as HTMLInputElement).value).toBe('');
    expect((page.getByLabelText('Description (Markdown)').element() as HTMLTextAreaElement).value).toBe('');
    second.resolve(Response.json({ title: 'Fresh title', body: 'Fresh body', labels: ['fresh'] }));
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
