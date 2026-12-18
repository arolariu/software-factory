import { mount, unmount } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { shellContext } from '../../shell/context.js';
import IssuesPage from './IssuesPage.svelte';
import { connections, sampleIssue } from './work-pages.test-helper.js';
import '../../portal.css';

const button = (name: string) => page.getByRole('button', { name, exact: true });
const closeDialog = () => page.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
const tab = (name: RegExp) => page.getByRole('tab', { name });
const at = '2026-12-18T12:00:00Z';
const models = [
  { id: 'gpt-5', name: 'GPT-5', family: 'openai', reasoning: ['low', 'high'], defaultReasoning: 'low' },
  { id: 'gpt-4', name: 'GPT-4', family: 'openai', reasoning: [], defaultReasoning: null },
  { id: 'claude', name: 'Claude', family: 'anthropic', reasoning: ['high'], defaultReasoning: null },
];
let cleanup: () => Promise<void>;
afterEach(async () => { await cleanup(); vi.unstubAllGlobals(); });

async function open(local = false) {
  const target = document.createElement('div');
  document.body.append(target);
  const writes: Array<{ url: string; input: Record<string, unknown> }> = [];
  const control = { state: 'discussing', sequence: 2, available: 3, models, fail: false, closed: false };
  let source: EventTarget | undefined;
  vi.stubGlobal('EventSource', class extends EventTarget {
    constructor() { super(); source = this; control.closed = false; }
    close() { control.closed = true; }
  });
  const detail = () => ({
    id: 'board', title: 'Export orders', updatedAt: at, state: control.state, sequence: control.sequence,
    round: 2, remaining: 1, guidanceSequence: 1, problem: null,
    roster: [1, 2].map(peer => ({ peer, model: 'gpt-5', reasoningEffort: null, credits: null })),
    posts: [{ sequence: 1, round: 0, peer: null, kind: 'idea', text: 'Export matching orders', version: null, at },
      { sequence: 2, round: 2, peer: 2, kind: 'proposal', text: 'Check pagination', version: 1, at }],
    nextCursor: null,
    current: { version: 2, summary: 'Includes all pages', title: 'Export orders', body: '**All pages**', labels: ['bug'] },
    previous: { version: 1, summary: 'First', title: 'Export', body: 'One page', labels: [] },
    votes: [1, 2].map(peer => ({ peer, verdict: control.state === 'paused' && peer === 2 ? 'object' : 'agree', explanation: 'Check limits' })),
    publication: control.state === 'published' ? {
      key: '42', url: local ? '/issues?repo=r1&issue=42' : sampleIssue.url, missingLabels: ['bug'], unverified: [],
    } : null,
  });
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/connections') return Response.json({ items: local ? [{ ...connections[0], provider: 'local_git', host: 'local' }] : connections });
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'test' });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: ['bug'], hasMore: false });
    if (url.endsWith('/issues/42')) return Response.json({ issue: { ...sampleIssue, run: null }, description: { format: 'markdown', content: 'All pages' }, comments: { items: [], nextCursor: null } });
    if (url.endsWith('/brainstorms/options')) return Response.json({
      availability: { available: true }, accountId: 'account', models: control.models, available: control.available, total: 3,
    });
    if (init?.method === 'POST') {
      const input = JSON.parse(String(init.body));
      writes.push({ url, input });
      if (control.fail) return Response.json({ code: 'BRAINSTORM_BUSY' }, { status: 409 });
      if (url.endsWith('/commands')) {
        control.state = ({ archive: 'archived', resume: 'paused', approve: 'published', pause: 'paused' } as Record<string, string>)[input.action] ?? 'discussing';
        control.sequence++;
      }
      return Response.json({ id: 'board', sequence: control.sequence }, { status: 202 });
    }
    if (url.endsWith('/brainstorms')) return Response.json({ items: [detail()], nextCursor: null });
    if (url.includes('/brainstorms/board')) return Response.json(detail());
    return new Response(null, { status: 404 });
  });
  const instance = mount(IssuesPage, { target, context: shellContext({}) });
  cleanup = async () => { await unmount(instance); target.remove(); };
  await button('New work item').click();
  return { control, writes, change(state: string) {
    control.state = state;
    control.sequence++;
    source?.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id: 'board', state, sequence: control.sequence }) }));
  } };
}

it('opens without a title, configures two families, and never submits the composer or starts a run', async () => {
  const { writes, control } = await open();
  await button('Brainstorm with AI').click();
  await expect.element(button('Start brainstorming')).toBeDisabled();
  await page.getByLabelText('What are you exploring?').fill('Export orders');
  await page.getByLabelText('Agents', { exact: true }).selectOptions('3');
  await page.getByLabelText('Reasoning effort', { exact: true }).selectOptions('high');
  await page.getByRole('checkbox', { name: 'Include a second model family' }).click();
  await expect.element(page.getByLabelText('Second model', { exact: true })).toHaveValue('claude');
  await page.getByLabelText('Second reasoning effort').selectOptions('high');
  await button('Start brainstorming').click();
  await expect.element(tab(/Message board/)).toBeVisible();
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({ url: '/api/connections/c1/issues/brainstorms', input: {
    agents: 3, primary: { model: 'gpt-5', reasoningEffort: 'high' }, secondary: { model: 'claude', reasoningEffort: 'high' },
  } });
  await page.getByLabelText('Message the agents').fill('Include all pages');
  await button('Post message').click();
  await vi.waitFor(() => expect(writes[1]?.input).toMatchObject({ action: 'post', text: 'Include all pages' }));
  await closeDialog();
  expect(control.closed).toBe(true);
  expect(writes.map(w => w.input['action'])).toEqual([undefined, 'post']);
  await expect.element(button('Generate with AI')).toBeVisible();
});

it('requires the work item tab and agreement, then approves only its version via Classic Git', async () => {
  const { writes, control, change } = await open(true);
  const title = page.getByRole('textbox', { name: 'Title', exact: true });
  await title.fill('Unsaved draft');
  await button('Brainstorm with AI').click();
  control.state = 'paused';
  await button('Start brainstorming').click();
  await tab(/Message board/).click();
  await userEvent.keyboard('{ArrowRight}');
  await expect.element(tab(/Work item/)).toHaveAttribute('aria-selected', 'true');
  await expect.element(button('Approve and create local issue')).not.toBeInTheDocument();
  await expect.element(page.getByText('All pages', { exact: true })).toBeVisible();
  await tab(/Message board/).click();
  change('ready');
  await expect.element(button('Refine')).toBeVisible();
  await expect.element(button('Approve and create local issue')).not.toBeInTheDocument();
  await tab(/Work item/).click();
  await button('Approve and create local issue').click();
  await vi.waitFor(() => expect(writes[1]?.input).toEqual({
    requestId: expect.any(String), expectedSequence: 3, version: 2, action: 'approve',
  }));
  await expect.element(page.getByText(/missing.*bug/i)).toBeVisible();
  expect(writes.some(w => w.url.endsWith('/runs'))).toBe(false);
});

it('keeps the original draft, exposes capacity and model limits, and reopens archived boards', async () => {
  const { control, writes } = await open();
  control.available = 1;
  control.models = models.slice(0, 2);
  const title = page.getByRole('textbox', { name: 'Title', exact: true });
  await title.fill('Original draft');
  await button('Brainstorm with AI').click();
  await expect.element(page.getByRole('checkbox', { name: 'Include a second model family' })).toBeDisabled();
  await expect.element(page.getByText(/1 of 3 agents available/)).toBeVisible();
  await expect.element(button('Start brainstorming')).toBeDisabled();
  await closeDialog();
  control.state = 'archived';
  await button('Brainstorms').click();
  await page.getByRole('button', { name: /Export orders/ }).click();
  await button('Resume').click();
  await expect.element(button('Continue one round')).toBeVisible();
  await closeDialog();
  await expect.element(title).toHaveValue('Original draft');
  expect(writes).toHaveLength(1);
  expect(writes[0]?.input['action']).toBe('resume');
});

it('resets an incompatible effort and keeps unsent guidance when another tab reaches consensus', async () => {
  const { control, change, writes } = await open();
  await button('Brainstorm with AI').click();
  await page.getByLabelText('What are you exploring?').fill('Export');
  const effort = page.getByLabelText('Reasoning effort', { exact: true });
  await effort.selectOptions('high');
  await page.getByLabelText('Model', { exact: true }).selectOptions('gpt-4');
  await expect.element(effort).toBeDisabled();
  control.fail = true;
  await button('Start brainstorming').click();
  await expect.element(page.getByText(/Not enough agents/)).toBeVisible();
  control.fail = false;
  await button('Start brainstorming').click();
  expect(writes[1]?.input).toMatchObject({ requestId: writes[0]?.input['requestId'], agents: 2, primary: { model: 'gpt-4' } });
  expect(writes[1]?.input['primary']).not.toHaveProperty('reasoningEffort');
  const field = page.getByLabelText('Message the agents');
  await field.fill('Include all matches.');
  change('ready');
  await button('Review work item').click();
  await expect.element(button('Approve and create GitHub issue')).toBeDisabled();
  await button('Refine').click();
  await expect.element(field).toHaveValue('Include all matches.');
  await button('Refine for one round').click();
  await vi.waitFor(() => expect(writes[2]?.input).toMatchObject({ action: 'refine', text: 'Include all matches.' }));
});
