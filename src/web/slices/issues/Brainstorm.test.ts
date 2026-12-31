import { mount, tick, unmount } from 'svelte';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import type { BrainstormPost } from '../../../shared/slices/issues/brainstorm.js';
import Portal from '../../routes/Portal.test-helper.svelte';
import { fakeDesktop } from '../../shell/desktop.test-helper.js';
import { pulseFixture } from '../../shell/shell-pulse.test-helper.js';
import { connections, sampleIssue } from './work-pages.test-helper.js';
import '../../portal.css';

const button = (name: string) => page.getByRole('button', { name, exact: true });
const backToIssues = () => button('Back to issues').click();
const tab = (name: RegExp) => page.getByRole('tab', { name });
const at = '2026-12-18T12:00:00Z';
const enterprise = {
  ...connections[0], id: 'enterprise', repoId: 'enterprise', name: 'contoso/enterprise',
  host: 'contoso.ghe.com', repositoryUrl: 'https://contoso.ghe.com/contoso/enterprise',
};
const models = [
  { id: 'gpt-5', name: 'GPT-5', family: 'openai', reasoning: ['low', 'high'], defaultReasoning: 'low' },
  { id: 'gpt-4', name: 'GPT-4', family: 'openai', reasoning: [], defaultReasoning: null },
  { id: 'claude', name: 'Claude', family: 'anthropic', reasoning: ['high'], defaultReasoning: null },
];
let cleanup: () => Promise<void>;
afterEach(async () => { await cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

type Transport = (url: string, init?: RequestInit) => Response | Promise<Response> | undefined;
async function open(local = false, respond?: Transport, path = '/issues') {
  const original = location.href;
  history.replaceState(null, '', path);
  sessionStorage.removeItem('factory.scope');
  const target = document.createElement('div');
  document.body.append(target);
  const writes: Array<{ url: string; input: Record<string, unknown> }> = [];
  const control = { state: 'discussing', sequence: 2, available: 20, models, fail: false, closed: false, respond,
    startRequestId: null as string | null };
  let source: EventTarget | undefined;
  vi.stubGlobal('EventSource', class extends EventTarget {
    // oxlint-disable-next-line typescript/no-this-alias -- the tests send events to it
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
  let selected = 'c1';
  let generation = 1;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/me') return Response.json({ user: { id: 'owner', displayName: 'Owner' }, accounts: [] });
    if (url === '/api/run-pulse') return Response.json(pulseFixture({ runs: [] }));
    if (url === '/healthz') return Response.json({ status: 'ok' });
    if (url === '/api/build') return Response.json({ revision: null, builtAt: null, runUrl: null });
    if (url === '/api/access-checks') return new Response(null, { status: 503 });
    if (url.startsWith('/api/brainstorms/')) {
      const snapshot = await control.respond?.(`${url}?afterSeq=0`, init);
      if (snapshot && !snapshot.ok) return snapshot;
      return Response.json({ connectionId: selected, repoId: selected === 'c2' ? 'r2' : 'r1',
        generation, startRequestId: control.startRequestId, board: snapshot ? await snapshot.json() : detail() });
    }
    if (url.startsWith('/api/brainstorms')) {
      const repo = new URL(url, location.href).searchParams.get('repo');
      if (repo) selected = repo === 'r2' ? 'c2' : 'c1';
      const response = await control.respond?.(url, init);
      if (response && !response.ok) return response;
      const list = response ? await response.json() : { items: [detail()], nextCursor: null };
      return Response.json({ counts: { [control.state]: list.items.length }, ...list, items: list.items.map((item: object) =>
        ({ connectionId: selected, repoId: selected === 'c2' ? 'r2' : 'r1', round: 2, agents: 2, ...item })) });
    }
    if (url.endsWith('/brainstorms/options')) selected = url.includes('/c2/') ? 'c2' : 'c1';
    if (init?.method === 'POST' && !url.endsWith('/options')) writes.push({ url, input: JSON.parse(String(init.body)) });
    const response = control.respond?.(url, init);
    if (response) return response;
    if (url === '/api/connections') return (control.respond !== respond && respond?.(url, init)) ||
      Response.json({ items: local ? [{ ...connections[0], provider: 'local_git', host: 'local' }] : connections });
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'test' });
    if (url.includes('/issues?')) return Response.json({ freshness: 'current', fetchedAt: null, items: [], nextCursor: null });
    if (url.endsWith('/issue-create-options')) return Response.json({ labels: ['bug'], hasMore: false });
    if (url.endsWith('/issues/42')) return Response.json({ issue: { ...sampleIssue, run: null }, description: { format: 'markdown', content: 'All pages' }, comments: { items: [], nextCursor: null } });
    if (url.endsWith('/brainstorms/options')) return Response.json({
      availability: { available: true }, accountId: 'account', models: control.models, available: control.available, total: 20,
    });
    if (init?.method === 'POST') {
      const input = JSON.parse(String(init.body));
      if (input.expectedGeneration !== undefined) generation = input.expectedGeneration;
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
  const instance = mount(Portal, { target });
  cleanup = async () => {
    await unmount(instance);
    target.remove();
    history.replaceState(null, '', original);
    sessionStorage.removeItem('factory.scope');
  };
  if (path === '/issues') await button('New work item').click();
  return { control, writes, detail, disconnect: () => source?.dispatchEvent(new Event('error')), change(state: string) {
    control.state = state;
    control.sequence++;
    source?.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id: 'board', state, sequence: control.sequence }) }));
  } };
}

it('opens without a title, pins the connection and two families, and never submits the composer or starts a run', async () => {
  const { writes, control } = await open(false, url => url === '/api/connections'
    ? Response.json({ items: [{ ...connections[0], generation: 3 }] }) : undefined);
  await button('Brainstorm with AI').click();
  await expect.poll(() => location.pathname).toBe('/issues/brainstorming');
  await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
  await expect.element(button('Start brainstorming')).toBeDisabled();
  await page.getByLabelText('What are you exploring?').fill('Export orders');
  await page.getByLabelText('Agents', { exact: true }).selectOptions('3');
  await page.getByLabelText('Reasoning effort', { exact: true }).selectOptions('high');
  await page.getByRole('checkbox', { name: 'Include a second model family' }).click();
  await expect.element(page.getByLabelText('Second model', { exact: true })).toHaveValue('claude');
  await page.getByLabelText('Second reasoning effort').selectOptions('high');
  await expect.element(page.getByText(/21 model turns.*30 with corrections/i)).toBeVisible();
  await button('Start brainstorming').click();
  await expect.element(tab(/Message board/)).toBeVisible();
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({ url: '/api/connections/c1/issues/brainstorms', input: {
    expectedGeneration: 3, agents: 3, primary: { model: 'gpt-5', reasoningEffort: 'high' }, secondary: { model: 'claude', reasoningEffort: 'high' },
  } });
  await page.getByLabelText('Message the agents').fill('Include all pages');
  await button('Post message').click();
  await vi.waitFor(() => expect(writes[1]?.input).toMatchObject({ action: 'post', text: 'Include all pages' }));
  await backToIssues();
  expect(control.closed).toBe(true);
  expect(writes.map(w => w.input['action'])).toEqual([undefined, 'post']);
  await expect.element(button('Generate with AI')).toBeVisible();
});

it('compares enabled token prices across units and batches, then keeps manual model and effort choices on refresh', async () => {
  const { control, writes } = await open();
  const candidates = [
    { ...models[0]!, tokenPricing: { unit: 'ai_credits', batchSize: 100, inputPrice: 0, outputPrice: null } },
    { ...models[1]!, tokenPricing: { unit: 'ai_credits', batchSize: 1_000, inputPrice: 2.5, outputPrice: 2 } },
    { ...models[2]!, reasoning: ['high', 'low'], tokenPricing: { unit: 'ai_credits', batchSize: 1_000, inputPrice: 1, outputPrice: 7 } },
    { ...models[1]!, id: 'fast', name: 'Fast', reasoning: ['high', 'low', 'none'],
      tokenPricing: { unit: 'nano_aiu', batchSize: 100, inputPrice: 100_000_000, outputPrice: 700_000_000 } },
  ];
  control.respond = url => url.endsWith('/options') ? Response.json({
    availability: { available: true }, accountId: 'account', models: candidates, available: 20, total: 20,
  }) : undefined;
  await button('Brainstorm with AI').click();
  const model = page.getByLabelText('Model', { exact: true });
  const effort = page.getByLabelText('Reasoning effort', { exact: true });
  await expect.element(model).toHaveValue('fast');
  await expect.element(effort).toHaveValue('none');
  await expect.element(page.getByText(/4 input tokens/)).toBeVisible();
  await page.getByRole('checkbox', { name: 'Include a second model family' }).click();
  await expect.element(page.getByLabelText('Second model', { exact: true })).toHaveValue('claude');
  await expect.element(page.getByLabelText('Second reasoning effort')).toHaveValue('low');
  await model.selectOptions('gpt-5');
  await effort.selectOptions('high');
  await button('Refresh availability').click();
  await expect.element(model).toHaveValue('gpt-5');
  await expect.element(effort).toHaveValue('high');
  await page.getByLabelText('What are you exploring?').fill('Export');
  await button('Start brainstorming').click();
  await expect.element(tab(/Message board/)).toBeVisible();
  expect(writes[0]?.input).toMatchObject({
    primary: { model: 'gpt-5', reasoningEffort: 'high' }, secondary: { model: 'claude', reasoningEffort: 'low' },
  });
});

it('prices the full requested group before start and never silently reduces it on contention', async () => {
  const { control, writes } = await open();
  await button('Brainstorm with AI').click();
  await page.getByLabelText('What are you exploring?').fill('Export orders');
  const size = page.getByLabelText('Agents', { exact: true });
  await expect.element(size).toHaveValue('2');
  await expect.element(page.getByText(/no complete token prices/i)).toBeVisible();
  await size.selectOptions('20');
  await page.getByRole('checkbox', { name: 'Include a second model family' }).click();
  await expect.element(page.getByText(/10 × GPT-5 \+ 10 × Claude/)).toBeVisible();
  await expect.element(page.getByText(/123 model turns.*132 with corrections/i)).toBeVisible();
  control.available = 2;
  await button('Refresh availability').click();
  await expect.element(page.getByText(/2 of 20 agents available/)).toBeVisible();
  await expect.element(size).toHaveValue('20');
  await expect.element(button('Start brainstorming')).toBeDisabled();
  expect(writes).toHaveLength(0);
  control.available = 20;
  await button('Refresh availability').click();
  await button('Start brainstorming').click();
  await expect.element(tab(/Message board/)).toBeVisible();
  expect(writes[0]?.input).toMatchObject({ agents: 20, primary: { model: 'gpt-5' }, secondary: { model: 'claude' } });
});

it('selects real posts and current objections locally without mistaking motion controls for a discussion pause', async () => {
  const { control, detail, writes, change } = await open();
  const roster = Array.from({ length: 20 }, (_, i) => ({
    peer: i + 1, model: i % 2 ? 'claude' : 'gpt-5', reasoningEffort: null, credits: 1,
  }));
  const posts = roster.map(({ peer }) => ({
    sequence: peer, peer, round: 2, version: 2, kind: peer === 14 ? 'object' : 'proposal', at, text: `Check ${peer}`,
  }));
  const votes = [{ peer: 14, verdict: 'object', explanation: 'Check 14' }];
  control.sequence = 20;
  control.respond = url => url.includes('/brainstorms/board?') ? Response.json({ ...detail(), roster, posts, votes }) : undefined;
  const motion = matchMedia('(prefers-reduced-motion: reduce)').matches ? 'reduce' : 'no-preference';
  const emulate = (value: string) => cdp().send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value }] });
  try {
    await emulate('no-preference');
    await button('Brainstorms').click();
    await page.getByRole('button', { name: /Export orders/ }).click();
    const sky = page.getByRole('region', { name: 'Event horizon' });
    const agent = (n: number) => sky.getByRole('button', { name: new RegExp(`^Agent ${n} ·`) });
    const log = page.getByRole('log', { name: 'Shared messages' });
    await expect.element(sky).toBeVisible();
    await expect.element(agent(20)).toHaveAttribute('aria-current', 'true');
    expect(sky.getByRole('button', { name: /^Agent \d+ ·/ }).elements()).toHaveLength(20);
    await button('Pause animation').click();
    await expect.element(button('Pause agents')).toBeEnabled();
    await tab(/Work item/).click();
    await tab(/Message board/).click();
    await button('Play animation').click();
    await agent(1).click();
    await expect.element(log.getByRole('row', { name: /Check 1$/ })).toHaveAttribute('aria-current', 'true');
    await button('View objection').click();
    await expect.element(agent(14)).toHaveAttribute('aria-current', 'true');
    await expect.element(log.getByRole('row', { name: /Check 14$/ })).toHaveAttribute('aria-current', 'true');
    await emulate('reduce');
    await expect.element(button('Play animation')).toBeVisible();
    await expect.element(log.getByRole('table')).toBeVisible();
    posts.push({ ...posts[0]!, sequence: 21, peer: 4, text: 'Updated proposal' });
    change('discussing');
    await expect.element(button('Jump to 1 new message')).toBeVisible();
    await expect.element(agent(14)).toHaveAttribute('aria-current', 'true');
    await button('Jump to 1 new message').click();
    await expect.element(agent(4)).toHaveAttribute('aria-current', 'true');
    await tab(/Work item/).click();
    await expect.element(sky).not.toBeInTheDocument();
    expect(writes).toHaveLength(0);
  } finally { await emulate(motion); }
});

it('does not imply agents are starting on a session paused or archived before round one', async () => {
  const { control, detail, writes } = await open();
  control.state = 'paused';
  control.respond = url => {
    const board = { ...detail(), round: 0, current: null, previous: null, votes: [], posts: [detail().posts[0]] };
    if (url === '/api/brainstorms') return Response.json({ items: [board], nextCursor: null });
    if (url.includes('/brainstorms/board?')) return Response.json(board);
    return undefined;
  };
  await button('Brainstorms').click();
  await expect.element(page.getByText(/No rounds yet · 2 agents/)).toBeVisible();
  await button('Export orders').click();
  await expect.element(button('Continue one round')).toBeVisible();
  await expect.element(page.getByText('No rounds yet', { exact: true })).toBeVisible();
  await button('Archive').click();
  await expect.element(button('Resume')).toBeVisible();
  await expect.element(page.getByText('No rounds yet', { exact: true })).toBeVisible();
  await expect.element(page.getByText('Preparing agents')).not.toBeInTheDocument();
  expect(writes.map(w => w.input['action'])).toEqual(['archive']);
});

it('attributes the initial idea to the owner and submits keyboard guidance without spending a blank turn', async () => {
  const { control, detail, writes, change } = await open();
  control.sequence = 1;
  control.respond = url => url.includes('/brainstorms/board?') && control.sequence === 1 ? Response.json({
    ...detail(), round: 0, remaining: 3, current: null, previous: null, votes: [], posts: [detail().posts[0]],
  }) : undefined;
  await button('Brainstorms').click();
  await page.getByRole('button', { name: /Export orders/ }).click();
  await expect.element(page.getByText('Preparing agents')).toBeVisible();
  await expect.element(page.getByRole('region', { name: 'Event horizon' })).toMatchTextContent(/You.*All agents/);
  const field = page.getByLabelText('Message the agents');
  const send = () => userEvent.keyboard('{Control>}{Enter}{/Control}');
  await field.fill('  ');
  await send();
  expect(writes).toHaveLength(0);
  await field.fill('Include every match');
  await send();
  await expect.element(field).toHaveValue('');
  expect(writes[0]?.input).toMatchObject({ action: 'post', text: 'Include every match' });
  change('ready');
  await button('Refine').click();
  await field.fill('Keep the sort order');
  await send();
  await expect.element(field).toHaveValue('');
  expect(writes[1]?.input).toMatchObject({ action: 'refine', text: 'Keep the sort order' });
});

it('asks before an unsent message to the agents is lost', async () => {
  const { writes } = await open();
  await button('Brainstorms').click();
  await page.getByRole('button', { name: /Export orders/ }).click();
  const field = page.getByLabelText('Message the agents');
  await field.fill('Include every match');
  await backToIssues();
  const question = page.getByRole('dialog', { name: 'Discard unsaved changes?' });
  await expect.element(question).toBeVisible();
  await button('Keep editing').click();
  await expect.element(field).toHaveValue('Include every match');
  // The field would go, but not its text.
  await expect.element(button('Archive')).toHaveAttribute('aria-disabled', 'true');
  await expect.element(button('Archive')).toHaveAccessibleDescription('Post or clear your message first.');
  await button('Post message').click();
  await expect.element(field).toHaveValue('');
  await expect.element(button('Archive')).not.toHaveAttribute('aria-disabled');
  expect(writes).toHaveLength(1);
  await backToIssues();
  await expect.element(button('Generate with AI')).toBeVisible();
});

it('asks before an idea for a new discussion is lost, but not once the discussion starts', async () => {
  await open();
  await button('Brainstorm with AI').click();
  const idea = page.getByLabelText('What are you exploring?');
  await idea.fill('Export orders');
  await backToIssues();
  await expect.element(page.getByRole('dialog', { name: 'Discard unsaved changes?' })).toBeVisible();
  await button('Keep editing').click();
  await expect.element(idea).toHaveValue('Export orders');
  await button('Start brainstorming').click();
  await expect.element(tab(/Message board/)).toBeVisible();
});

it('tells the app of an idea whose start is not confirmed', async () => {
  const desktop = fakeDesktop('windows');
  onTestFinished(() => { delete window.__factoryDesktop; });
  const { control } = await open();
  const unsaved = () => (JSON.parse(desktop.drafts!()) as { data: { unsaved: boolean } }).data.unsaved;
  control.respond = (url, init) => url.endsWith('/brainstorms') && init?.method === 'POST'
    ? Promise.reject(new TypeError('Response lost')) : undefined;
  await button('Brainstorm with AI').click();
  expect(unsaved()).toBe(false);
  await page.getByLabelText('What are you exploring?').fill('Export orders');
  expect(unsaved()).toBe(true);
  await button('Start brainstorming').click();
  await expect.element(button('Retry start')).toBeEnabled();
  expect(unsaved()).toBe(true);
  control.respond = undefined;
  await button('Retry start').click();
  await expect.element(tab(/Message board/)).toBeVisible();
  expect(unsaved()).toBe(false);
});

it('moves committed posts into the disk without replaying a historical selection as new activity', async () => {
  const { control, detail, change, writes } = await open();
  const roster = [1, 2, 3].map(peer => ({ ...detail().roster[0], peer }));
  const posts = [
    { ...detail().posts[0]!, sequence: 1 },
    { ...detail().posts[1]!, sequence: 2, peer: 1, kind: 'revision', text: 'Updated the acceptance criteria for exports.' },
  ];
  control.respond = url => url.includes('/brainstorms/board?') ? Response.json({ ...detail(), roster, posts, votes: [] }) : undefined;
  const query = matchMedia('(prefers-reduced-motion: reduce)');
  const previous = query.matches ? 'reduce' : 'no-preference';
  const emulate = (value: string) => cdp().send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value }] });
  const original = [innerWidth, innerHeight] as const;
  try {
    await emulate('no-preference');
    await page.viewport(1080, 720);
    await button('Brainstorms').click();
    await page.getByRole('button', { name: /Export orders/ }).click();
    const sky = page.getByRole('region', { name: 'Event horizon' });
    await expect.element(sky.getByRole('button', { name: /^Agent 3 ·/ })).toBeDisabled();
    const [disk, foreground] = sky.element().querySelectorAll('canvas');
    const overlay = foreground!.getContext('2d')!;
    await sky.getByRole('button', { name: /^Agent 1 ·/ }).click();
    await expect.element(button('Back to latest')).toBeVisible();
    const snapshot = foreground!.toDataURL();
    await new Promise(resolve => setTimeout(resolve, 140));
    expect(foreground!.toDataURL() === snapshot).toBe(false);
    const draw = vi.spyOn(overlay, 'fillText');
    const repaint = vi.spyOn(disk!.getContext('2d')!, 'fillRect');
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'] });
    try {
      (button('Back to latest').element() as HTMLButtonElement).click();
      await tick();
      draw.mockClear();
      posts.push(
        { ...posts[1]!, sequence: 3, peer: 2, kind: 'proposal', text: 'Keep the sort order.' },
        { ...posts[1]!, sequence: 4, peer: 3, kind: 'proposal', text: 'Check the last page.' },
      );
      control.sequence = 3;
      change('discussing');
      await expect.element(sky.getByRole('button', { name: /^Agent 3 ·/ })).toHaveAttribute('aria-current', 'true');
      vi.advanceTimersByTime(800);
      const positions = draw.mock.calls.filter(([text]) => text === 'Check the last page.').map(([, x]) => x);
      expect(new Set(positions).size).toBeGreaterThan(2);
      vi.advanceTimersByTime(1600);
      draw.mockClear();
      vi.advanceTimersByTime(500);
      expect(draw).not.toHaveBeenCalled();
      expect(repaint.mock.calls.length).toBe(0);
      change('paused');
      await expect.element(button('Continue one round')).toBeEnabled();
      expect(writes).toHaveLength(0);
    } finally { vi.useRealTimers(); draw.mockRestore(); repaint.mockRestore(); }
  } finally { await emulate(previous); await page.viewport(...original); }
});

async function openLiveHorizon() {
  const { control, detail, change } = await open();
  const posts = detail().posts;
  control.respond = url => url.includes('/brainstorms/board?') ? Response.json({ ...detail(), posts }) : undefined;
  await page.viewport(1080, 720);
  await button('Brainstorms').click();
  await button('Export orders').click();
  await expect.element(button('Pause animation')).toBeVisible();
  const canvas = page.getByRole('region', { name: 'Event horizon' }).element().querySelectorAll('canvas')[1]!;
  const ctx = canvas.getContext('2d')!;
  await vi.waitFor(() => {
    expect(canvas.width).toBeGreaterThan(500);
    expect(ctx.getImageData(0, 0, canvas.width, canvas.height).data.some(value => value > 0)).toBe(true);
  });
  return { control, posts, change, canvas, ctx };
}

it.each(['ready', 'paused'])('drains queued verdicts and the final revision before stopping motion on %s', async state => {
  const original = [innerWidth, innerHeight] as const;
  try {
    const { control, posts, change, ctx } = await openLiveHorizon();
    const draw = vi.spyOn(ctx, 'fillText'), paint = vi.spyOn(ctx, 'clearRect');
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'] });
    try {
      posts.push({ ...posts[1]!, sequence: 3, kind: 'agree', text: 'First verdict' });
      change('discussing');
      await expect.element(page.getByText('First verdict')).toBeVisible();
      posts.push({ ...posts[1]!, sequence: 4, kind: 'agree', text: 'Second verdict' },
        { ...posts[1]!, sequence: 5, kind: 'revision', text: 'Final revision' });
      control.sequence = 4;
      change(state);
      await expect.element(button('Round 2 recap')).toBeVisible();
      await expect.element(button('Pause agents')).not.toBeInTheDocument();
      vi.advanceTimersByTime(1_200);
      for (const text of ['First verdict', 'Second verdict', 'Final revision']) {
        const positions = draw.mock.calls.filter(([label]) => label === text).map(([, x]) => x);
        expect(new Set(positions).size, text).toBeGreaterThan(1);
      }
      vi.advanceTimersByTime(3_000);
      await tick();
      paint.mockClear();
      vi.advanceTimersByTime(500);
      expect(paint).not.toHaveBeenCalled();
      await expect.element(button('Pause animation')).not.toBeInTheDocument();
    } finally { vi.useRealTimers(); draw.mockRestore(); paint.mockRestore(); }
  } finally { await page.viewport(...original); }
});

it('retains the closing revision when a full burst is grouped and lets the owner stop its animation', async () => {
  const original = [innerWidth, innerHeight] as const;
  try {
    const { control, posts, change, canvas, ctx } = await openLiveHorizon();
    const draw = vi.spyOn(ctx, 'fillText');
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'] });
    try {
      for (let sequence = 3; sequence <= 22; sequence++) posts.push({ ...posts[1]!, sequence, text: `Point ${sequence}` });
      control.sequence = 21;
      change('discussing');
      await expect.element(page.getByText(/messages grouped/)).toBeVisible();
      posts.push({ ...posts[1]!, sequence: 23, kind: 'agree', text: 'Closing verdict' },
        { ...posts[1]!, sequence: 24, kind: 'revision', text: 'Final draft' });
      control.sequence = 23;
      change('ready');
      await expect.element(button('Round 2 recap')).toBeVisible();
      vi.advanceTimersByTime(2_100);
      expect(draw.mock.calls.some(([label]) => label === 'Final draft')).toBe(true);
      (button('Pause animation').element() as HTMLButtonElement).click();
      await tick();
      const still = canvas.toDataURL();
      vi.advanceTimersByTime(700);
      expect(canvas.toDataURL() === still).toBe(true);
      await expect.element(page.getByText(/messages grouped/)).not.toBeInTheDocument();
      expect(page.getByRole('log').element().querySelectorAll('tbody tr')).toHaveLength(24);
    } finally { vi.useRealTimers(); draw.mockRestore(); }
  } finally { await page.viewport(...original); }
});

it('lets a reduced-motion visitor play once, groups a burst without dropping rows, then resets on another visit', async () => {
  const { control, detail, change } = await open();
  const posts = detail().posts;
  control.respond = url => url.includes('/brainstorms/board?') ? Response.json({ ...detail(), posts }) : undefined;
  const previous = matchMedia('(prefers-reduced-motion: reduce)').matches ? 'reduce' : 'no-preference';
  const emulate = (value: string) => cdp().send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value }] });
  const visit = async () => {
    await button('Brainstorms').click();
    await page.getByRole('button', { name: /Export orders/ }).click();
    await expect.element(button('Play animation')).toBeVisible();
  };
  try {
    await emulate('reduce');
    await visit();
    const overlay = page.getByRole('region', { name: 'Event horizon' }).element().querySelectorAll('canvas')[1]!;
    await vi.waitFor(() => {
      const pixels = overlay.getContext('2d')!.getImageData(0, 0, overlay.width, overlay.height);
      expect(pixels.data.some(value => value > 0)).toBe(true);
    });
    const still = overlay.toDataURL();
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(overlay.toDataURL() === still).toBe(true);
    await button('Play animation').click();
    await vi.waitFor(() => expect(overlay.toDataURL() === still).toBe(false));
    for (let i = 3; i <= 22; i++) posts.push({ ...posts[1]!, sequence: i, text: `Point ${i}` });
    control.sequence = 21;
    change('discussing');
    await expect.element(page.getByText(/messages grouped/)).toBeVisible();
    expect(page.getByRole('log').element().querySelectorAll('tbody tr')).toHaveLength(22);
    const moving = overlay.toDataURL();
    await vi.waitFor(() => expect(overlay.toDataURL() === moving).toBe(false));
    await button('Pause animation').click();
    const paused = overlay.toDataURL();
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(overlay.toDataURL() === paused).toBe(true);
    await backToIssues();
    await visit();
    expect(overlay.isConnected).toBe(false);
  } finally { await emulate(previous); }
});

it('keeps a ten-agent log navigable without canvas, including multiple objections and a keyboard-accessible roster', async () => {
  const { control, detail, writes } = await open();
  const roster = Array.from({ length: 10 }, (_, i) => ({ ...detail().roster[0], peer: i + 1 }));
  const votes = [6, 9].map(peer => ({ peer, verdict: 'object', explanation: `Check ${peer}` }));
  const posts = votes.map(({ peer, explanation }, i) => ({
    ...detail().posts[1], peer, sequence: i + 2, kind: 'object', version: 2, text: explanation,
  }));
  control.sequence = 3;
  control.state = 'paused';
  control.respond = url => url.includes('/brainstorms/board?') ? Response.json({ ...detail(), roster, votes, posts }) : undefined;
  const unavailable = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  try {
    await button('Brainstorms').click();
    await page.getByRole('button', { name: /Export orders/ }).click();
    await expect.element(page.getByText('Animation unavailable')).toBeVisible();
    await button('Objections (2)').click();
    await expect.element(page.getByRole('row', { name: /Check 6$/ })).toHaveAttribute('aria-current', 'true');
    await button('Objections (2)').click();
    await expect.element(page.getByRole('row', { name: /Check 9$/ })).toHaveAttribute('aria-current', 'true');
    const usage = button('Usage not measured');
    await usage.click();
    await userEvent.keyboard('{Tab}');
    await expect.element(page.getByRole('region', { name: 'Agents' })).toHaveFocus();
    await usage.click();
    await tab(/Work item/).click();
    await userEvent.keyboard('{Tab}');
    await expect.element(page.getByRole('tabpanel')).toHaveFocus();
    expect(writes).toHaveLength(0);
  } finally { unavailable.mockRestore(); }
});

it('keeps a blocker visible across guidance and a new draft until that same agent replaces its vote', async () => {
  const { control, detail, writes, change } = await open();
  const posts = [
    { ...detail().posts[1]!, sequence: 2, kind: 'object', peer: 1, version: 1, text: 'Check page size.' },
    { ...detail().posts[1]!, sequence: 3, kind: 'guidance', peer: null, version: 1, text: 'Use all pages.' },
    { ...detail().posts[1]!, sequence: 4, kind: 'revision', peer: 2, version: 2, text: 'Updated scope.' },
    { ...detail().posts[1]!, sequence: 5, kind: 'agree', peer: 2, version: 2, text: 'Verified the scope.' },
  ];
  control.sequence = 5;
  control.state = 'paused';
  control.respond = url => url.includes('/brainstorms/board?') ? Response.json({
    ...detail(), guidanceSequence: 3, posts, votes: detail().votes.filter(v => v.peer === 2 || control.state === 'ready')
      .map(v => ({ ...v, verdict: 'agree' })),
  }) : undefined;
  await button('Brainstorms').click();
  await page.getByRole('button', { name: /Export orders/ }).click();
  await expect.element(page.getByText('1 of 2 agree')).toBeVisible();
  await button('View objection').click();
  await expect.element(page.getByRole('row', { name: /Check page size/ })).toHaveAttribute('aria-current', 'true');
  await button('Back to latest').click();
  posts.push({ ...posts[3]!, peer: 1, sequence: 6, text: 'Page size confirmed.' });
  change('ready');
  await expect.element(button('Review work item')).toBeVisible();
  await expect.element(button('View objection')).not.toBeInTheDocument();
  const labelColor = (label: RegExp) => getComputedStyle(page.getByRole('log').getByText(label).element()).color;
  expect(labelColor(/Objects · v1/)).toBe(labelColor(/Guidance · v1/));
  expect(writes).toHaveLength(0);
});

it('keeps the latest row and the owner controls in view through a narrow reflow, then follows keyboard selection', async () => {
  const { control, detail, writes } = await open();
  const roster = Array.from({ length: 5 }, (_, i) => ({ ...detail().roster[0], peer: i + 1 }));
  const posts = Array.from({ length: 24 }, (_, i) => ({
    ...detail().posts[1], sequence: i + 1, peer: i % 5 + 1, text: `Check ${i + 1}: Keep all the matching rows in their original order.`,
  }));
  control.sequence = 24;
  control.respond = url => url.includes('/brainstorms/board?') ? Response.json({
    ...detail(), title: 'W'.repeat(256), roster, posts, votes: [],
  }) : undefined;
  const original = [innerWidth, innerHeight] as const;
  try {
    await page.viewport(1080, 720);
    await button('Brainstorms').click();
    await page.getByRole('button', { name: /Export orders/ }).click();
    const messages = page.getByRole('log');
    await expect.element(messages).toBeVisible();
    const log = messages.element();
    const gap = () => log.scrollHeight - log.scrollTop - log.clientHeight;
    await vi.waitFor(() => expect(gap()).toBeLessThan(2));
    await page.viewport(390, 720);
    await vi.waitFor(() => expect(gap()).toBeLessThan(2));
    expect(button('Pause agents').element().getBoundingClientRect().bottom).toBeLessThanOrEqual(innerHeight);
    const sky = page.getByRole('region', { name: 'Event horizon' });
    const box = (n: number) => sky.getByRole('button', { name: new RegExp(`^Agent ${n} ·`) }).element().getBoundingClientRect();
    expect(box(1).bottom).toBeLessThanOrEqual(box(3).top);
    await tab(/Message board/).click();
    await userEvent.keyboard('{Tab}{Tab}{ArrowUp}');
    await expect.element(messages.getByRole('row', { name: /Check 23:/ })).toHaveAttribute('aria-current', 'true');
    await userEvent.keyboard('{ArrowDown}');
    await expect.element(messages.getByRole('row', { name: /Check 24:/ })).toHaveAttribute('aria-current', 'true');
    await userEvent.keyboard('{ArrowDown}{ArrowRight}');
    await expect.element(messages.getByRole('row', { name: /Check 24:/ })).toHaveAttribute('aria-current', 'true');
    log.scrollTop = 160;
    await new Promise(requestAnimationFrame);
    await button('Usage not measured').click();
    await new Promise(requestAnimationFrame);
    expect(log.scrollTop).toBe(160);
    await button('Back to latest').click();
    expect(writes).toHaveLength(0);
  } finally { await page.viewport(...original); }
});

it('keeps a confirmed issue and the Sync remedy when a lost reply is followed by a failed detail read', async () => {
  const { control, detail, writes, disconnect } = await open();
  const title = page.getByLabelText('Title', { exact: true });
  await title.fill('Unrelated draft');
  control.state = 'uncertain';
  let reads = 0;
  control.respond = url => {
    if (url.endsWith('/commands')) {
      control.state = 'published';
      control.sequence++;
      return Promise.reject(new TypeError('Response lost'));
    }
    if (url.includes('/brainstorms/board')) {
      reads++;
      return Response.json({ ...detail(), problem: control.state === 'uncertain' ? 'ISSUE_UPDATE_UNCERTAIN' : null });
    }
    if (url.endsWith('/issues/42')) return new Response(null, { status: 503 });
    return undefined;
  };
  await button('Brainstorms').click();
  await page.getByRole('button', { name: /Export orders/ }).click();
  await expect.element(page.getByText(/Creation is unconfirmed/)).toBeVisible();
  await expect.element(button('Approve and create GitHub issue')).not.toBeInTheDocument();
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  disconnect();
  disconnect();
  await expect.element(page.getByText(/Live updates disconnected/)).toBeVisible();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(reads).toBe(2);
  await button('Recheck').click();
  await expect.element(page.getByRole('link', { name: 'GitHub issue #42' })).toHaveAttribute('href', sampleIssue.url);
  const notice = page.getByText(/issue was created.*Sync/);
  await expect.element(notice).toBeVisible();
  const before = reads;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(reads).toBe(before);
  await expect.element(page.getByText(/Live updates disconnected/)).not.toBeInTheDocument();
  await expect.element(notice).toBeVisible();
  await expect.element(button('Recheck')).not.toBeInTheDocument();
  await backToIssues();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(reads).toBe(before);
  expect(writes.map(w => w.input['action'])).toEqual(['recheck']);
  await expect.element(title).toHaveValue('Unrelated draft');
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
  await expect.element(page.getByText(/1 of 20 agents available/)).toBeVisible();
  await expect.element(page.getByText(/15 model turns.*24 with corrections/i)).toBeVisible();
  await page.getByLabelText('Model', { exact: true }).selectOptions('gpt-4');
  await expect.element(page.getByLabelText('Reasoning effort', { exact: true })).toBeDisabled();
  await expect.element(button('Start brainstorming')).toBeDisabled();
  await backToIssues();
  control.state = 'archived';
  await button('Brainstorms').click();
  await page.getByRole('button', { name: /Export orders/ }).click();
  await button('Resume').click();
  await expect.element(button('Continue one round')).toBeVisible();
  await backToIssues();
  await expect.element(title).toHaveValue('Original draft');
  expect(writes).toHaveLength(1);
  expect(writes[0]?.input['action']).toBe('resume');
});

it('requires an explicit choice when refresh removes the selected effort or second family', async () => {
  const { control, writes } = await open();
  await page.getByLabelText('Title', { exact: true }).fill('Export orders');
  await page.getByLabelText('Description (Markdown)').fill('All filtered pages.');
  await button('Brainstorm with AI').click();
  const effort = page.getByLabelText('Reasoning effort', { exact: true });
  await effort.selectOptions('high');
  const cross = page.getByRole('checkbox', { name: 'Include a second model family' });
  await cross.click();
  await page.getByLabelText('Second reasoning effort').selectOptions('high');
  control.models = [{ ...models[0]!, reasoning: ['low'] }];
  await button('Refresh availability').click();
  await expect.element(page.getByText(/second enabled, recognizable model family/)).toBeVisible();
  await expect.element(button('Start brainstorming')).toBeDisabled();
  await expect.element(cross).toBeEnabled();
  await cross.click();
  await expect.element(button('Start brainstorming')).toBeDisabled();
  await effort.selectOptions('low');
  await button('Start brainstorming').click();
  await expect.element(tab(/Message board/)).toBeVisible();
  expect(writes).toHaveLength(1);
  expect(writes[0]?.input).toMatchObject({
    primary: { model: 'gpt-5', reasoningEffort: 'low' },
    seed: { title: 'Export orders', body: 'All filtered pages.' },
  });
  expect(writes[0]?.input).not.toHaveProperty('secondary');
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

it('recovers from unavailable setup without losing a body-only draft or starting an unselected model', async () => {
  const { control, writes } = await open();
  const body = page.getByLabelText('Description (Markdown)');
  await body.fill('Export matching rows');
  control.respond = url => url.endsWith('/options') ? Response.json({
    accountId: null, models: [], total: 3, available: 0, availability: { available: false, reasonCode: 'COPILOT_REAUTH_REQUIRED' },
  }) : undefined;
  await button('Brainstorm with AI').click();
  await expect.element(page.getByText(/Connect your Copilot account/)).toBeVisible();
  await expect.element(button('Start brainstorming')).toBeDisabled();
  control.respond = undefined;
  await button('Retry setup').click();
  await page.getByRole('checkbox', { name: 'Include a second model family' }).click();
  control.models = [models[1]!, { ...models[2]!, id: 'claude-new', name: 'Claude New' }];
  await button('Refresh availability').click();
  await expect.element(button('Start brainstorming')).toBeDisabled();
  await page.getByLabelText('Model', { exact: true }).selectOptions('gpt-4');
  await page.getByLabelText('Second model', { exact: true }).selectOptions('claude-new');
  await button('Start brainstorming').click();
  await expect.element(tab(/Message board/)).toBeVisible();
  expect(writes[0]?.input).toMatchObject({
    seed: { body: 'Export matching rows', labels: [] }, primary: { model: 'gpt-4' }, secondary: { model: 'claude-new' },
  });
  await backToIssues();
  await expect.element(body).toHaveValue('Export matching rows');
});

it('counts filtered sessions, opens inline setup and archives without starting another discussion', async () => {
  const { control, detail, writes } = await open();
  const reads: string[] = [];
  control.state = 'paused';
  control.respond = url => {
    if (!url.startsWith('/api/brainstorms')) return;
    reads.push(url);
    return Response.json({ items: [{ ...detail(), displayName: 'Private export' }], counts: { paused: 51 }, nextCursor: null });
  };
  await button('Brainstorms').click();
  await button('Paused 51').click();
  await expect.element(button('Private export')).toBeVisible();
  expect(reads.at(-1)).toBe('/api/brainstorms?state=paused');
  await expect.element(button('Archive')).toHaveAccessibleDescription('Private export');
  await button('Archive').click();
  await expect.element(button('Resume')).toHaveAccessibleDescription('Private export');
  await button('Resume').click();
  await button('New brainstorm').click();
  await expect.element(page.getByLabelText('What are you exploring?')).toBeVisible();
  await button('Cancel').click();
  await expect.element(button('Private export')).toBeVisible();
  expect(writes.map(w => w.input['action'])).toEqual(['archive', 'resume']);
});

it('returns directly to the parked composer on Back after a successful start', async () => {
  const { writes } = await open();
  const title = page.getByLabelText('Title', { exact: true });
  await title.fill('Keep this draft');
  await button('Brainstorm with AI').click();
  await button('Start brainstorming').click();
  await expect.element(tab(/Message board/)).toBeVisible();
  history.back();
  await expect.poll(() => location.pathname).toBe('/issues');
  await expect.element(title).toHaveValue('Keep this draft');
  history.forward();
  await expect.element(tab(/Message board/)).toBeVisible();
  expect(writes).toHaveLength(1);
});

it.each(['retry', 'library'])('reconciles an interrupted start through the %s and retires only its original draft', async path => {
  const { control, writes } = await open();
  const pending = Promise.withResolvers<Response>();
  control.respond = (url, init) => url.endsWith('/brainstorms') && init?.method === 'POST' ? pending.promise : undefined;
  const title = page.getByLabelText('Title', { exact: true });
  await title.fill('Original idea');
  await button('Brainstorm with AI').click();
  await page.getByLabelText('What are you exploring?').fill('Only filtered orders');
  await page.getByLabelText('Agents', { exact: true }).selectOptions('5');
  await button('Start brainstorming').click();
  await vi.waitFor(() => expect(writes).toHaveLength(1));
  await backToIssues();
  await expect.element(title).toHaveValue('Original idea');
  pending.reject(new DOMException('Left setup', 'AbortError'));
  control.respond = undefined;
  control.state = 'ready';
  const requestId = writes[0]!.input['requestId'];
  if (typeof requestId !== 'string') throw new Error('Missing start request ID');
  control.startRequestId = requestId;
  if (path === 'retry') {
    await button('Brainstorm with AI').click();
    await expect.element(page.getByText(/5 agents.*42 model turns/i)).toBeVisible();
    await expect.element(button('Start brainstorming')).not.toBeInTheDocument();
    expect(writes).toHaveLength(1);
    await button('Retry start').click();
    await expect.element(tab(/Message board/)).toBeVisible();
    expect(writes[1]).toEqual(writes[0]);
  } else {
    await button('Brainstorms').click();
    await button('Export orders').click();
    await expect.element(tab(/Message board/)).toBeVisible();
    expect(writes).toHaveLength(1);
  }
  await button('Review work item').click();
  await button('Approve and create GitHub issue').click();
  await expect.element(page.getByText(/Created work item #42 in/)).toBeVisible();
  await backToIssues();
  await button('New work item').click();
  await expect.element(title).toHaveValue('');
  await button('Brainstorm with AI').click();
  await expect.element(button('Start brainstorming')).toBeDisabled();
  expect(JSON.stringify([location.href, history.state, localStorage, sessionStorage])).not.toContain('Only filtered orders');
});

it('keeps an ambiguous start across navigation and explains a definitive retry refusal', async () => {
  const { control, writes } = await open();
  let lost = true;
  control.respond = (url, init) => url.endsWith('/brainstorms') && init?.method === 'POST'
    ? lost ? Promise.reject(new TypeError('Response lost')) : Response.json({ code: 'MODELS_UNAVAILABLE' }, { status: 409 })
    : undefined;
  await page.getByLabelText('Title', { exact: true }).fill('Use previous brief');
  await button('Brainstorm with AI').click();
  await page.getByRole('checkbox', { name: 'Include a second model family' }).click();
  await button('Start brainstorming').click();
  await expect.element(button('Retry start')).toBeEnabled();
  await button('Cancel').click();
  await button('Brainstorm with AI').click();
  await expect.element(page.getByText(/gpt-5 \+ claude/)).toBeVisible();
  lost = false;
  await button('Retry start').click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/selected Copilot models/);
  await expect.element(button('Start brainstorming')).toBeEnabled();
  expect(writes).toHaveLength(2);
  expect(writes[1]).toEqual(writes[0]);
});

it('starts over with the idea of an unconfirmed start after leaving the page', async () => {
  const { control } = await open();
  control.respond = (url, init) => url.endsWith('/brainstorms') && init?.method === 'POST'
    ? Promise.reject(new TypeError('Response lost')) : undefined;
  await button('Brainstorm with AI').click();
  await page.getByLabelText('What are you exploring?').fill('Export orders');
  await button('Start brainstorming').click();
  await expect.element(button('Retry start')).toBeEnabled();
  await backToIssues();
  await button('Brainstorm with AI').click();
  await button('Start over').click();
  await button('Abandon request').click();
  await expect.element(page.getByLabelText('What are you exploring?')).toHaveValue('Export orders');
  // Now it's only here.
  await backToIssues();
  await expect.element(page.getByRole('dialog', { name: 'Discard unsaved changes?' })).toBeVisible();
});

it('asks before the idea from the composer comes back after it was cleared', async () => {
  await open();
  await page.getByLabelText(/^Idea or enhancement prompt/).fill('Export orders');
  await button('Brainstorm with AI').click();
  await page.getByLabelText('What are you exploring?').fill('');
  await backToIssues();
  await expect.element(page.getByRole('dialog', { name: 'Discard unsaved changes?' })).toBeVisible();
});

it.each([
  ['the edited idea', 'Export orders as CSV', undefined, 'Export orders as CSV'],
  ['no idea if that was cleared', '', undefined, ''],
  ['the draft that was changed since', 'Export orders as CSV', 'Import orders', 'Import orders'],
  ['no idea if the draft was cleared since', 'Export orders as CSV', '', ''],
])('after an unconfirmed start, starts over with %s', async (_what, sent, changed, expected) => {
  const { control } = await open();
  control.respond = (url, init) => url.endsWith('/brainstorms') && init?.method === 'POST'
    ? Promise.reject(new TypeError('Response lost')) : undefined;
  const prompt = page.getByLabelText(/^Idea or enhancement prompt/);
  const idea = page.getByLabelText('What are you exploring?');
  // A draft with a title can go without an idea.
  await page.getByLabelText('Title', { exact: true }).fill('Orders');
  await prompt.fill('Export orders');
  await button('Brainstorm with AI').click();
  await expect.element(idea).toHaveValue('Export orders');
  await idea.fill(sent);
  await button('Start brainstorming').click();
  await expect.element(button('Retry start')).toBeEnabled();
  await button('Cancel').click();
  if (changed !== undefined) await prompt.fill(changed);
  await button('Brainstorm with AI').click();
  await button('Start over').click();
  await button('Abandon request').click();
  await expect.element(idea).toHaveValue(expected);
});

it('requires confirmation to abandon an uncertain start before using a newer composer draft', async () => {
  const { control, writes } = await open();
  control.respond = (url, init) => url.endsWith('/brainstorms') && init?.method === 'POST'
    ? Promise.reject(new TypeError('Response lost')) : undefined;
  const title = page.getByLabelText('Title', { exact: true });
  await title.fill('First idea');
  await button('Brainstorm with AI').click();
  await button('Start brainstorming').click();
  await expect.element(button('Retry start')).toBeEnabled();
  await button('Cancel').click();
  await title.fill('Replacement idea');
  await button('Brainstorm with AI').click();
  await button('Start over').click();
  const dialog = page.getByRole('dialog', { name: 'Abandon unconfirmed start?' });
  await expect.element(dialog).toMatchTextContent(/may already.*library/i);
  await button('Keep request').click();
  await expect.element(page.getByText('First idea', { exact: true })).toBeVisible();
  await button('Start over').click();
  await button('Abandon request').click();
  await expect.element(button('Start brainstorming')).toBeEnabled();
  expect(writes).toHaveLength(1);
  control.respond = undefined;
  await button('Start brainstorming').click();
  await expect.element(tab(/Message board/)).toBeVisible();
  expect(writes).toHaveLength(2);
  expect(writes[1]!.input['requestId']).not.toBe(writes[0]!.input['requestId']);
  expect(writes[1]!.input['seed']).toMatchObject({ title: 'Replacement idea' });
});

it('does not turn a reloaded composer handoff into a blank session or a model request', async () => {
  const requests: string[] = [];
  const { writes } = await open(false, url => {
    if (url.includes('brainstorm')) requests.push(url);
    return undefined;
  }, '/issues/brainstorming?new=1');
  await expect.element(page.getByRole('alert')).toMatchTextContent(/draft is no longer available/);
  await expect.element(button('Start brainstorming')).not.toBeInTheDocument();
  await backToIssues();
  await expect.element(button('New work item')).toBeVisible();
  expect(requests).toEqual([]);
  expect(writes).toHaveLength(0);
});

it.each(['Cancel', 'Back to issues'])('removes consumed setup from history on %s while model selection is pending', async exit => {
  const { control, writes } = await open();
  const delayed = Promise.withResolvers<Response>();
  control.respond = url => url.endsWith('/options') ? delayed.promise : undefined;
  const title = page.getByLabelText('Title', { exact: true });
  await title.fill('Original idea');
  await button('Brainstorm with AI').click();
  await expect.element(page.getByText(/Checking agents/)).toBeVisible();
  await button(exit).click();
  delayed.reject(new DOMException('Left setup', 'AbortError'));
  await expect.element(title).toHaveValue('Original idea');
  const popped = new Promise<void>(resolve => window.addEventListener('popstate', () => resolve(), { once: true }));
  history.back();
  await popped;
  expect(location.pathname).toBe('/issues');
  await expect.element(title).toHaveValue('Original idea');
  expect(writes).toHaveLength(0);
});

it('does not retarget a scoped library to a different supported repository', async () => {
  const { writes } = await open(false, url => {
    if (url === '/api/connections') return Response.json({ items: [enterprise, ...connections] });
    if (url.endsWith('/brainstorms?repo=enterprise')) return Response.json({ items: [], nextCursor: null });
    return undefined;
  }, '/issues/brainstorming?repo=enterprise');
  await expect.element(button('New brainstorm')).toBeDisabled();
  await expect.element(page.getByText(/Choose a GitHub.com or Classic Git repository/)).toBeVisible();
  await expect.element(button('Export orders')).not.toBeInTheDocument();
  expect(writes).toHaveLength(0);
});

it('uses the selected library destination for setup and retires the private idea on access loss', async () => {
  const { control, writes } = await open(false, url => {
    if (url === '/api/connections') return Response.json({ items: [...connections,
      { ...connections[0], id: 'c2', repoId: 'r2', name: 'Storefront', provider: 'local_git', host: 'local' }] });
    if (url.startsWith('/api/brainstorms')) return Response.json({ items: [], nextCursor: null });
    return undefined;
  }, '/issues/brainstorming');
  await expect.element(page.getByText('No brainstorms yet')).toBeVisible();
  await button('Archived 0').click();
  await expect.element(page.getByText('No sessions with this status')).toBeVisible();
  await button('New brainstorm').click();
  const field = page.getByLabelText('What are you exploring?');
  await field.fill('For the first repository only');
  control.respond = url => {
    if (url.endsWith('/c2/issues/brainstorms/options')) return Response.json({
      accountId: 'account', total: 20, available: 20, availability: { available: true },
      models: [{ ...models[0], tokenPricing: { unit: 'ai_credits', batchSize: 100, inputPrice: 1, outputPrice: 2 } }, models[2]],
    });
    if (url.endsWith('/c2/issues/brainstorms')) return Response.json({ code: 'ACCESS_DENIED' }, { status: 403 });
    return undefined;
  };
  await page.getByRole('main').getByRole('combobox', { name: 'Repository' }).selectOptions('r2');
  await expect.element(field).toHaveValue('');
  await expect.element(button('Start brainstorming')).toBeDisabled();
  await field.fill('For the local tracker');
  await page.getByRole('checkbox', { name: 'Include a second model family' }).click();
  await expect.element(page.getByText(/No complete token prices.*second family/)).toBeVisible();
  await button('Start brainstorming').click();
  await expect.element(page.getByText(/Reopen Brainstorms after restoring access/)).toBeVisible();
  await expect.element(field).not.toBeInTheDocument();
  expect(writes).toMatchObject([{ url: '/api/connections/c2/issues/brainstorms', input: { seed: { prompt: 'For the local tracker' } } }]);
});

it.each(['pointer', 'keyboard'])('keeps the Archive target still during a live reorder under the %s', async input => {
  const { control, detail, writes } = await open();
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  let changed = false;
  control.respond = url => {
    if (url !== '/api/brainstorms') return;
    const paused = { ...detail(), state: 'paused', title: 'Saved discussion' };
    const live = { ...detail(), id: 'other', title: 'Live discussion', stage: changed ? 'verdict' : 'propose' };
    return Response.json({ items: changed ? [live, paused] : [paused, live], nextCursor: null });
  };
  await button('Brainstorms').click();
  const first = button('Archive').nth(0);
  await expect.element(first).toHaveAccessibleDescription('Saved discussion');
  const outside = button('New brainstorm');
  await outside.hover();
  if (input === 'pointer') await first.hover();
  else (first.element() as HTMLButtonElement).focus();
  changed = true;
  await vi.advanceTimersByTimeAsync(10_000);
  await expect.element(page.getByText('Idea verdicts', { exact: true })).toBeVisible();
  await expect.element(first).toHaveAccessibleDescription('Saved discussion');
  if (input === 'pointer') await outside.hover();
  else {
    await expect.element(first).toHaveFocus();
    (outside.element() as HTMLButtonElement).focus();
  }
  await expect.element(first).toHaveAccessibleDescription('Live discussion');
  expect(writes).toHaveLength(0);
});

it.each(['repository', 'status'])('ignores an old archive failure after changing the %s filter', async filter => {
  const { control, detail, writes } = await open(false, url => url === '/api/connections' ? Response.json({ items: [
    ...connections, { ...connections[0], id: 'c2', repoId: 'r2', name: 'contoso/other' },
  ] }) : undefined);
  const delayed = Promise.withResolvers<Response>();
  control.respond = url => {
    if (url.endsWith('/commands')) return delayed.promise;
    if (url.startsWith('/api/brainstorms?')) return Response.json({
      items: [{ ...detail(), id: 'other', title: 'New results' }], nextCursor: null,
    });
    return undefined;
  };
  await button('Brainstorms').click();
  await button('Archive').click();
  await vi.waitFor(() => expect(writes).toHaveLength(1));
  const main = page.getByRole('main');
  if (filter === 'repository') await main.getByLabelText('Repository', { exact: true }).selectOptions('r2');
  else await button('Discussing 1').click();
  await expect.element(button('New results')).toBeVisible();
  delayed.resolve(Response.json({ code: 'BRAINSTORM_CHANGED' }, { status: 409 }));
  await main.getByRole('heading', { name: 'Brainstorming' }).hover();
  await expect.element(main.getByRole('alert')).not.toBeInTheDocument();
  await expect.element(button('Archive')).toHaveAccessibleDescription('New results');
  expect(writes).toHaveLength(1);
});

it('distinguishes unavailable library counts from a successful empty response', async () => {
  const { control } = await open();
  let failed = true;
  control.respond = url => url === '/api/brainstorms'
    ? failed ? new Response(null, { status: 503 }) : Response.json({ items: [], nextCursor: null })
    : undefined;
  await button('Brainstorms').click();
  await expect.element(button('Retry')).toBeVisible();
  const filters = page.getByRole('group', { name: 'Session status' });
  expect(filters.element().textContent).not.toContain('0');
  failed = false;
  await button('Retry').click();
  await expect.element(button('All 0')).toBeVisible();
  await expect.element(button('Paused 0')).toBeVisible();
});

it('refreshes live stages and reconciles an archive error by re-reading instead of sending a second command', async () => {
  const { control, writes, detail } = await open();
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  let initial = true;
  control.respond = url => {
    if (url.endsWith('/commands')) {
      control.state = 'archived';
      return Response.json({ code: 'BRAINSTORM_CHANGED' }, { status: 409 });
    }
    if (url === '/api/brainstorms') return Response.json({ items: initial ? [
      { ...detail(), stage: 'propose' }, { ...detail(), id: 'second', stage: 'verdict', title: 'Search' },
      { ...detail(), id: 'third', round: 0, title: 'Starting' },
    ] : [{ ...detail(), stage: 'draft' }], nextCursor: null });
    return undefined;
  };
  await button('Brainstorms').click();
  await expect.element(page.getByText('Proposals', { exact: true })).toBeVisible();
  await expect.element(page.getByText('Idea verdicts', { exact: true })).toBeVisible();
  await expect.element(page.getByText(/Preparing · 2 agents/)).toBeVisible();
  initial = false;
  control.state = 'paused';
  await vi.advanceTimersByTimeAsync(10_000);
  await expect.element(page.getByText('Drafting', { exact: true })).toBeVisible();
  await button('Archive').click();
  await expect.element(page.getByText(/discussion changed/)).toBeVisible();
  await expect.element(button('Export orders')).not.toBeInTheDocument();
  await button('Retry').click();
  await expect.element(button('Resume')).toBeEnabled();
  expect(writes.map(w => w.input['action'])).toEqual(['archive']);
});

it('follows a creation to an uncertain result in the library without reissuing the create', async () => {
  const { control, writes } = await open();
  control.state = 'publishing';
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  await button('Brainstorms').click();
  await expect.element(button('Creating 1')).toBeVisible();
  await expect.element(button('Archive')).not.toBeInTheDocument();
  control.state = 'uncertain';
  await vi.advanceTimersByTimeAsync(10_000);
  await expect.element(button('Check creation 1')).toBeVisible();
  await button('Export orders').click();
  await expect.element(button('Recheck')).toBeEnabled();
  expect(writes).toHaveLength(0);
});

it('discovers a session started elsewhere when an idle library becomes visible again', async () => {
  const { control, writes, detail } = await open();
  let started = false;
  control.respond = url => url === '/api/brainstorms'
    ? Response.json({ items: started ? [detail()] : [], nextCursor: null }) : undefined;
  await button('Brainstorms').click();
  await expect.element(page.getByText('No brainstorms yet')).toBeVisible();
  started = true;
  document.dispatchEvent(new Event('visibilitychange'));
  await expect.element(button('Export orders')).toBeVisible();
  await expect.element(button('Discussing 1')).toBeVisible();
  expect(writes).toHaveLength(0);
});

it('keeps the library repository and status filters when returning from a workspace', async () => {
  const { control, writes } = await open(false, url => url === '/api/connections' ? Response.json({ items: [
    ...connections, { ...connections[0], id: 'c2', repoId: 'r2', name: 'contoso/other' },
  ] }) : undefined);
  const reads: string[] = [];
  control.state = 'paused';
  control.respond = url => {
    if (url.startsWith('/api/brainstorms?')) reads.push(url);
    return undefined;
  };
  const main = page.getByRole('main');
  await button('Brainstorms').click();
  const repository = main.getByLabelText('Repository', { exact: true });
  await repository.selectOptions('r2');
  await button('Paused 1').click();
  await button('Export orders').click();
  await expect.element(tab(/Message board/)).toBeVisible();
  const before = reads.length;
  await main.getByRole('link', { name: 'Brainstorming' }).click();
  await expect.element(button('Export orders')).toBeVisible();
  expect(reads.slice(before)).toEqual(['/api/brainstorms?repo=r2&state=paused']);
  await expect.element(repository).toHaveValue('r2');
  await expect.element(button('Paused 1')).toHaveAttribute('aria-pressed', 'true');
  expect(writes).toHaveLength(0);
});

it('renames a session without modifying its draft or putting its new name into history', async () => {
  const { writes, detail, control } = await open();
  await button('Brainstorms').click();
  await page.getByRole('button', { name: /Export orders/ }).click();
  await button('Rename').click();
  await page.getByLabelText('Session name').fill('Saved export idea');
  control.respond = url => url.includes('/brainstorms/board?') ? Response.json({ ...detail(), displayName: 'Saved export idea' }) : undefined;
  await button('Save name').click();
  await expect.element(page.getByRole('heading', { name: 'Saved export idea' })).toBeVisible();
  await button('Rename').click();
  await expect.element(page.getByLabelText('Session name')).toHaveValue('Saved export idea');
  await page.getByLabelText('Session name').fill('  ');
  await expect.element(button('Save name')).toBeDisabled();
  await button('Cancel').click();
  expect(writes).toHaveLength(1);
  expect(writes[0]?.input).toMatchObject({ action: 'rename', name: 'Saved export idea', expectedSequence: 2 });
  expect(`${location.href} ${JSON.stringify(history.state)}`).not.toContain('Saved export idea');
});

it('keeps a refused name editable, then ends editing when approval in another tab locks the session', async () => {
  const { control, writes, change } = await open();
  control.state = 'ready';
  control.respond = url => url.endsWith('/commands') ? Response.json({ code: 'BRAINSTORM_CHANGED' }, { status: 409 }) : undefined;
  await button('Brainstorms').click();
  await button('Export orders').click();
  await button('Rename').click();
  const field = page.getByLabelText('Session name');
  await field.fill('Queued export');
  await button('Save name').click();
  await expect.element(page.getByText(/discussion changed/)).toBeVisible();
  await expect.element(field).toHaveValue('Queued export');
  change('publishing');
  await expect.element(page.getByText('Creating work item')).toBeVisible();
  await expect.element(field).not.toBeInTheDocument();
  await expect.element(button('Rename')).not.toBeInTheDocument();
  expect(writes.map(w => w.input['action'])).toEqual(['rename']);
});

it('explains both unavailable brainstorm actions on Enterprise without blocking ordinary composing', async () => {
  await open(false, url => url === '/api/connections' ? Response.json({ items: [enterprise] }) : undefined);
  await page.getByLabelText('Title', { exact: true }).fill('Ordinary issue');
  await expect.element(button('Create work item')).toBeEnabled();
  for (const action of [button('Brainstorms'), button('Brainstorm with AI')]) {
    await expect.element(action).toBeDisabled();
    await expect.element(action).toHaveAccessibleDescription(/GitHub\.com.*Classic Git/);
  }
});

it('only browses supported repositories when the composer targets Enterprise', async () => {
  const { control } = await open(false, url => url === '/api/connections' ? Response.json({ items: [
    enterprise, ...connections, { ...connections[0], id: 'local', repoId: 'local', name: 'Local', provider: 'local_git', host: 'local' },
  ] }) : undefined);
  const repository = page.getByLabelText('Repository', { exact: true });
  await expect.element(repository).toHaveValue('enterprise');
  await button('Brainstorms').click();
  const picker = page.getByRole('main').getByLabelText('Repository', { exact: true });
  await expect.element(picker).toBeVisible();
  expect(Array.from((picker.element() as HTMLSelectElement).options, option => option.value)).toEqual(['', 'r1', 'local']);
  await expect.element(picker).toHaveValue('');
  control.respond = url => url.includes('/brainstorms?repo=local') ? Response.json({ code: 'CAPABILITY_UNAVAILABLE' }, { status: 409 }) : undefined;
  await picker.selectOptions('local');
  const alert = page.getByRole('main').getByRole('alert');
  await expect.element(alert).toBeVisible();
  expect(alert.element().textContent).toMatch(/GitHub\.com.*Classic Git/);
  await backToIssues();
  await expect.element(repository).toHaveValue('enterprise');
  await expect.element(button('Brainstorm with AI')).toBeDisabled();
  await repository.selectOptions('local');
  await expect.element(button('Brainstorm with AI')).toBeEnabled();
});

it.each(['NOT_FOUND', 'SNAPSHOT_CHANGED'])('restarts the filtered library from its first page for a stale cursor (%s)', async code => {
  const { control, detail, writes } = await open();
  control.state = 'paused';
  let invalidated = false;
  const reads: string[] = [];
  control.respond = url => {
    if (!url.startsWith('/api/brainstorms?state=paused')) return;
    reads.push(url);
    if (url.includes('cursor=')) {
      invalidated = true;
      return Response.json({ code }, { status: code === 'NOT_FOUND' ? 404 : 409 });
    }
    return Response.json({
      items: [{ ...detail(), title: invalidated ? 'Still paused' : 'Moved to archive' }],
      nextCursor: invalidated ? null : 'old-boundary',
    });
  };
  await button('Brainstorms').click();
  await button('Paused 1').click();
  await button('Load more').click();
  await expect.element(button('Still paused')).toBeVisible();
  await expect.element(button('Moved to archive')).not.toBeInTheDocument();
  await expect.element(page.getByRole('main').getByRole('alert')).not.toBeInTheDocument();
  expect(reads).toEqual(['/api/brainstorms?state=paused', '/api/brainstorms?state=paused&cursor=old-boundary', '/api/brainstorms?state=paused']);
  expect(writes).toHaveLength(0);
});

it('isolates a paginated archive from a previous repository and drops late responses on retarget', async () => {
  const late = Promise.withResolvers<Response>();
  const first = { id: 'board', title: 'Storefront search', state: 'paused', updatedAt: at, sequence: 2 };
  const second = { ...first, id: 'other', title: 'Release notes', state: 'archived' };
  let pageTwo = false;
  let oldView: AbortSignal | null | undefined;
  const { writes } = await open(false, (url, init) => {
    if (url === '/api/connections') return Response.json({ items: [
      ...connections, { ...connections[0], id: 'c2', repoId: 'r2', name: 'contoso/other' },
    ] });
    if (url === '/api/brainstorms') {
      oldView = init?.signal;
      return late.promise;
    }
    if (url.endsWith('/brainstorms?repo=r2')) return Response.json({ items: [second], nextCursor: 'other' });
    if (url.endsWith('/brainstorms?repo=r2&cursor=other')) {
      pageTwo = true;
      return Response.json({ items: [second, first], nextCursor: null });
    }
    if (url.endsWith('/brainstorms/board?afterSeq=0')) return Response.json({ code: 'ACCESS_DENIED' }, { status: 403 });
    return undefined;
  });
  await button('Brainstorms').click();
  const dialog = page.getByRole('main');
  await dialog.getByLabelText('Repository', { exact: true }).selectOptions('r2');
  await expect.element(dialog.getByRole('button', { name: /Release notes/ })).toBeVisible();
  expect(oldView?.aborted).toBe(true);
  late.resolve(Response.json({ items: [{ ...first, title: 'Private old title' }], nextCursor: null }));
  await button('Load more').click();
  await expect.element(dialog.getByRole('button', { name: /Storefront search/ })).toBeVisible();
  expect(pageTwo).toBe(true);
  expect(dialog.getByRole('button', { name: /Release notes/ }).elements()).toHaveLength(1);
  await expect.element(page.getByText('Private old title')).not.toBeInTheDocument();
  await dialog.getByRole('button', { name: /Storefront search/ }).click();
  await expect.element(page.getByText(/Settings to check your sign-in.*access to the original repository in Repositories/)).toBeVisible();
  await expect.element(page.getByText('Release notes')).not.toBeInTheDocument();
  expect(writes).toHaveLength(0);
});

it('retries a failed repository lookup before revealing an already loaded discussion', async () => {
  let offline = true;
  const { writes } = await open(false, url => url === '/api/connections' && offline
    ? new Response(null, { status: 503 }) : undefined, '/issues/brainstorming/board');
  const main = page.getByRole('main');
  await expect.element(main.getByRole('alert')).toMatchTextContent(/could not load repositories/i);
  await expect.element(main.getByText('Export orders')).not.toBeInTheDocument();
  await expect.element(main.getByRole('log')).not.toBeInTheDocument();
  offline = false;
  await main.getByRole('button', { name: 'Retry' }).click();
  await expect.element(main.getByRole('heading', { name: 'Export orders' })).toBeVisible();
  await expect.element(main.getByRole('log')).toMatchTextContent(/Check pagination/);
  await expect.element(main.getByRole('alert')).not.toBeInTheDocument();
  expect(writes).toHaveLength(0);
});

it('retires in-flight board reads on access loss, even if a late page still returns private content', async () => {
  const { control, change, detail } = await open();
  await button('Brainstorms').click();
  await page.getByRole('button', { name: /Export orders/ }).click();
  await page.getByLabelText('Message the agents').fill('Respect the page limit');
  const late = Promise.withResolvers<Response>();
  let reading: AbortSignal | null | undefined;
  control.respond = (url, init) => {
    if (url.endsWith('/commands')) return Response.json({ code: 'ACCESS_UNVERIFIED' }, { status: 403 });
    if (url.includes('/brainstorms/board?')) { reading = init?.signal; return late.promise; }
    return undefined;
  };
  change('discussing');
  await vi.waitFor(() => expect(reading?.aborted).toBe(false));
  await button('Post message').click();
  await expect.element(page.getByText(/access to the original repository/)).toBeVisible();
  late.resolve(Response.json(detail()));
  expect(reading?.aborted).toBe(true);
  expect(control.closed).toBe(true);
  await expect.element(page.getByRole('log')).not.toBeInTheDocument();
  await expect.element(page.getByLabelText('Message the agents')).not.toBeInTheDocument();
});

it('marks partial usage for the board and only the affected peer even when both have measured totals', async () => {
  const { control, detail } = await open();
  control.respond = url => url.includes('/brainstorms/board?') ? Response.json({
    ...detail(), roster: [
      { peer: 1, model: 'gpt-5', reasoningEffort: 'high', credits: 1.5, usageIncomplete: true },
      { peer: 2, model: 'claude', reasoningEffort: null, credits: 0.5, usageIncomplete: false },
    ],
  }) : undefined;
  await button('Brainstorms').click();
  await page.getByRole('button', { name: /Export orders/ }).click();
  const usage = button('2 measured credits (partial)');
  await expect.element(usage).toBeVisible();
  await usage.click();
  await expect.element(page.getByText(/Agent 1.*1\.5 credits \(partial\)/)).toBeVisible();
  await expect.element(page.getByText(/Agent 2.*0\.5 credits$/)).toBeVisible();
});

it('names only missing repository context alongside a real alert and through consensus', async () => {
  const { control, detail, change } = await open();
  control.state = 'paused';
  let missingContext = ['documentation'];
  control.respond = url => url.includes('/brainstorms/board?') ? Response.json({
    ...detail(), missingContext, problem: control.state === 'paused' ? 'DRAFT_TIMEOUT' : null,
  }) : undefined;
  await button('Brainstorms').click();
  await page.getByRole('button', { name: /Export orders/ }).click();
  const warning = page.getByRole('status', { name: 'Missing repository context' });
  await expect.element(page.getByText(/round timed out/)).toBeVisible();
  await expect.element(warning).toBeVisible();
  expect(warning.element().textContent).toMatch(/documentation/);
  expect(warning.element().textContent).not.toMatch(/labels/);
  missingContext = ['labels'];
  change('ready');
  await expect.element(page.getByText(/All agents agree/)).toBeVisible();
  await button('Review work item').click();
  await expect.element(button('Approve and create GitHub issue')).toBeEnabled();
  expect(warning.element().textContent).toMatch(/labels/);
  expect(warning.element().textContent).not.toMatch(/documentation/);
  await expect.element(page.getByRole('main').getByRole('alert')).not.toBeInTheDocument();
  missingContext = ['documentation', 'labels'];
  change('ready');
  await expect.element(page.getByText(/documentation and labels/)).toBeVisible();
  missingContext = ['recent_issues'];
  change('ready');
  await expect.element(warning).toMatchTextContent(/recent issues/);
  missingContext = [];
  change('ready');
  await expect.element(warning).not.toBeInTheDocument();
});

it('distinguishes pausing before a candidate from an exhausted discussion and stops at Archive', async () => {
  const { control, writes, detail, change } = await open();
  let problem: string | null = null;
  control.respond = url => url.includes('/brainstorms/board?') ? Response.json({
    ...detail(), current: null, previous: null, votes: [], problem,
    roster: [
      { peer: 1, model: 'gpt-5', reasoningEffort: 'high', credits: 1.5 },
      { peer: 2, model: 'claude', reasoningEffort: null, credits: null },
    ],
  }) : undefined;
  await button('Brainstorm with AI').click();
  await page.getByLabelText('What are you exploring?').fill('All orders');
  await button('Start brainstorming').click();
  await expect.element(button('1.5 measured credits (partial)')).toBeVisible();
  const messages = page.getByRole('log', { name: 'Shared messages' });
  await expect.element(messages.getByText(/Agent 2.*claude/)).toBeVisible();
  await expect.element(messages.getByText(/Round 2.*Proposal/)).toBeVisible();
  await tab(/Work item/).click();
  await expect.element(page.getByText('No draft yet.')).toBeVisible();
  await button('Pause agents').click();
  await tab(/Message board/).click();
  await page.getByLabelText('Message the agents').fill('Check the sort order');
  await expect.element(button('Continue one round')).toBeDisabled();
  await page.getByLabelText('Message the agents').fill('');
  control.fail = true;
  await button('Continue one round').click();
  const busy = page.getByRole('main').getByRole('alert');
  await expect.element(busy).toBeVisible();
  expect(busy.element().textContent).toMatch(/running or restarting.*try again shortly/i);
  expect(busy.element().textContent).not.toMatch(/refresh availability/i);
  control.fail = false;
  await button('Continue one round').click();
  await expect.element(button('Pause agents')).toBeVisible();
  problem = 'BRAINSTORM_CONTEXT_FULL';
  change('paused');
  await expect.element(page.getByText(/start with a shorter brief/)).toBeVisible();
  await expect.element(button('Continue one round')).toBeDisabled();
  problem = null;
  await button('Archive').click();
  await expect.element(button('Resume')).toBeVisible();
  await expect.element(page.getByLabelText('Message the agents')).not.toBeInTheDocument();
  expect(writes.map(w => w.input['action'])).toEqual([undefined, 'pause', 'continue', 'continue', 'archive']);
});

it('explains a withheld agent reply without blaming the owner or automatically retrying', async () => {
  const { control, detail, writes } = await open();
  control.state = 'paused';
  control.respond = url => url.includes('/brainstorms/board?')
    ? Response.json({ ...detail(), problem: 'BRAINSTORM_REPLY_WITHHELD' }) : undefined;
  await button('Brainstorms').click();
  await button('Export orders').click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/agent reply.*withheld.*Continue one round/i);
  await expect.element(button('Continue one round')).toBeEnabled();
  expect(writes).toHaveLength(0);
});

it('explains a writer timeout, charges only after recovery confirmation, and never offers the old draft for approval', async () => {
  const { control, detail, writes } = await open();
  control.state = 'paused';
  control.respond = url => {
    if (url.endsWith('/recovery')) return Response.json({
      action: 'retry', attempt: 1, stage: 'draft', planId: 'reviewed', peers: [2], context: 'unchanged', normal: 1, maximum: 2,
    });
    if (url.includes('/brainstorms/board?')) return Response.json({
      ...detail(), decisionBasis: 'idea', problem: 'DRAFT_TIMEOUT', current: detail().previous, previous: null,
      votes: [1, 2].map(peer => ({ peer, verdict: 'agree', explanation: 'Fits' })),
      progress: { stage: 'draft', proposals: 2, verdicts: 2, writer: 2, corrections: 0,
        steps: [{ peer: 2, status: 'failed', problem: 'DRAFT_TIMEOUT' }] }, recovery: 'retry',
    });
    return undefined;
  };
  await button('Brainstorms').click();
  await page.getByRole('button', { name: /Export orders/ }).click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/v2.*not saved.*v1.*unchanged/i);
  await expect.element(button('Approve and create GitHub issue')).not.toBeInTheDocument();
  expect(writes).toHaveLength(0);
  await button('Retry drafting').click();
  await expect.element(page.getByText(/1 model turn.*up to 2/i)).toBeVisible();
  expect(writes.map(w => w.input['action'])).toEqual([undefined]);
  await button('Confirm retry').click();
  await vi.waitFor(() => expect(writes[1]?.input).toMatchObject({ action: 'retry', attempt: 1, planId: 'reviewed', expectedSequence: 2 }));
});

it('distinguishes proposals, a correcting reviewer, writing and a saved provisional draft with an objection', async () => {
  const { control, detail, change, writes } = await open();
  const snapshot = detail();
  const posts: BrainstormPost[] = [
    { ...snapshot.posts[0]!, kind: 'idea' }, { ...snapshot.posts[1]!, kind: 'proposal' },
  ];
  let stage = 'propose';
  control.respond = url => {
    if (!url.includes('/brainstorms/board?')) return;
    const complete = stage === 'complete';
    return Response.json({
      ...detail(), decisionBasis: 'idea', current: complete ? snapshot.current : snapshot.previous, previous: null,
      posts, votes: stage === 'draft' || complete
        ? [snapshot.votes[0], { peer: 2, verdict: 'object', explanation: 'Check the limit.' }] : [],
      progress: { stage, writer: 2, attempt: 1, proposals: stage === 'propose' ? 1 : 2,
        verdicts: stage === 'draft' || complete ? 2 : 0, corrections: stage === 'propose' ? 0 : 1,
        steps: complete ? [] : [{ peer: 2, status: stage === 'verdict' ? 'correcting' : 'working', problem: null }] },
    });
  };
  await button('Brainstorms').click();
  await button('Export orders').click();
  await expect.element(page.getByText('Proposals 1/2')).toBeVisible();
  await expect.element(page.getByText('Idea verdicts 0/2')).toBeVisible();
  stage = 'verdict';
  posts.push({ ...posts[1]!, sequence: 3, peer: 1, text: 'Review export limits' });
  change('discussing');
  await expect.element(page.getByText('Corrections 1/3')).toBeVisible();
  await expect.element(page.getByRole('button', { name: /Agent 2 .* correcting/ })).toBeVisible();
  stage = 'draft';
  posts.push({ ...posts[1]!, sequence: 4, peer: 1, version: null, kind: 'agree', text: 'Clear goal.' },
    { ...posts[1]!, sequence: 5, version: null, kind: 'object', text: 'Check the limit.' });
  control.sequence = 4;
  change('discussing');
  await expect.element(page.getByText(/Agent 2 writing v2/)).toBeVisible();
  await expect.element(button('Round 2 recap')).not.toBeInTheDocument();
  await tab(/Work item/).click();
  await expect.element(page.getByText(/Last saved draft · v1/)).toBeVisible();
  stage = 'complete';
  posts.push({ ...posts[1]!, sequence: 6, kind: 'revision', version: 2, text: 'Includes all pages' });
  change('discussing');
  await expect.element(page.getByText('Round saved')).toBeVisible();
  change('paused');
  await expect.element(page.getByText('Provisional draft')).toBeVisible();
  await expect.element(button('Approve and create GitHub issue')).not.toBeInTheDocument();
  await tab(/Message board/).click();
  await expect.element(button('View objection')).toBeVisible();
  await expect.element(page.getByRole('region', { name: 'Round 2 recap' })).toMatchTextContent(/1 of 2 agree/);
  await button('View objection').click();
  await expect.element(page.getByRole('region', { name: 'Event horizon' })).toMatchTextContent(/Agent 2.*Idea/);
  expect(writes).toHaveLength(0);
});

it('reviews the remaining steps of an upgraded round without claiming that every agent proposed', async () => {
  const { control, detail, writes } = await open();
  control.state = 'paused';
  control.respond = url => {
    if (url.endsWith('/recovery')) return Response.json({
      action: 'review_saved', attempt: 1, stage: 'propose', planId: 'missing', peers: [2], context: 'unknown', normal: 4, maximum: 7,
    });
    if (url.includes('/brainstorms/board?')) return Response.json({
      ...detail(), decisionBasis: 'idea', recovery: 'review_saved', problem: 'DRAFT_TIMEOUT', votes: [], current: detail().previous, previous: null,
      progress: { stage: 'propose', attempt: 1, writer: 2, corrections: 0, proposals: 1, verdicts: 0,
        steps: [{ peer: 1, status: 'submitted', problem: null }, { peer: 2, status: 'queued', problem: null }] },
    });
    return undefined;
  };
  await button('Brainstorms').click();
  await button('Export orders').click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/1 of 2 proposals saved.*context cannot be verified/);
  await expect.element(button('Review saved proposals')).not.toBeInTheDocument();
  await button('Review remaining steps').click();
  await expect.element(page.getByText(/4 model turns.*up to 7/)).toMatchTextContent(/Agents: 2\./);
  expect(writes.some(w => w.input['action'])).toBe(false);
  await button('Confirm review').click();
  await vi.waitFor(() => expect(writes.at(-1)?.input).toMatchObject({ action: 'review_saved', attempt: 1, planId: 'missing' }));
});

it('offers six turns, not approval, for an upgraded v1 with five saved proposals mentioning agreement on v2', async () => {
  const { control, detail, writes } = await open();
  control.state = 'paused';
  control.sequence = 6;
  const peers = [1, 2, 3, 4, 5];
  control.respond = url => {
    if (url.endsWith('/recovery')) return Response.json({
      action: 'review_saved', attempt: 1, stage: 'verdict', planId: 'fresh', peers, context: 'unknown', normal: 6, maximum: 9,
    });
    if (url.includes('/brainstorms/board?')) return Response.json({
      ...detail(), decisionBasis: 'idea', recovery: 'review_saved', problem: 'DRAFT_TIMEOUT', current: detail().previous, previous: null, votes: [],
      progress: { stage: 'verdict', attempt: 1, writer: 2, corrections: 0, proposals: 5, verdicts: 0,
        steps: peers.map(peer => ({ peer, status: 'queued', problem: null })) },
      roster: peers.map(peer => ({ ...detail().roster[0], peer })),
      posts: [detail().posts[0], ...peers.map(peer => ({ ...detail().posts[1], sequence: peer + 1, peer, text: 'Agree on v2' }))],
    });
    return undefined;
  };
  await button('Brainstorms').click();
  await button('Export orders').click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/5 of 5 proposals saved.*No idea verdicts/);
  await expect.element(page.getByText('0 of 5 agree')).toBeVisible();
  await button('Review saved proposals').click();
  await expect.element(page.getByText(/6 model turns.*up to 9/)).toBeVisible();
  await expect.element(page.getByText(/Repository context could not be verified/)).toBeVisible();
  await button('Cancel').click();
  await tab(/Work item/).click();
  await expect.element(button('Approve and create GitHub issue')).not.toBeInTheDocument();
  expect(writes.some(w => w.input['action'])).toBe(false);
  await button('Review saved proposals').click();
  await button('Confirm review').click();
  await vi.waitFor(() => expect(writes.at(-1)?.input).toMatchObject({ action: 'review_saved', attempt: 1, expectedSequence: 6 }));
});

it('reuses the priced group retry after a lost acknowledgement without authorizing another round', async () => {
  const { control, detail, writes } = await open();
  control.state = 'paused';
  let lost = true;
  control.respond = url => {
    if (url.endsWith('/recovery')) return Response.json({
      action: 'retry', attempt: 1, stage: 'propose', planId: 'group', peers: [1, 2], context: 'unchanged', normal: 5, maximum: 8,
    });
    if (url.endsWith('/commands')) {
      if (lost) return Promise.reject(new TypeError('Response lost'));
      control.state = 'discussing';
      return Response.json({ id: 'board', sequence: 3 }, { status: 202 });
    }
    if (url.includes('/brainstorms/board?')) return Response.json({
      ...detail(), current: null, previous: null, votes: [], problem: 'DRAFT_TIMEOUT', recovery: 'retry',
      progress: { stage: 'propose', proposals: 0, verdicts: 0, writer: 2, corrections: 0,
        steps: [1, 2].map(peer => ({ peer, status: 'failed', problem: 'DRAFT_TIMEOUT' })) },
    });
    return undefined;
  };
  await button('Brainstorms').click();
  await button('Export orders').click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/agent timed out.*Agent 1, Agent 2/);
  await button('Retry 2 failed agents').click();
  await expect.element(page.getByText(/5 model turns.*up to 8/)).toBeVisible();
  await button('Confirm retry').click();
  await expect.element(page.getByText(/request could not be completed/)).toBeVisible();
  lost = false;
  await button('Confirm retry').click();
  await expect.element(button('Pause agents')).toBeVisible();
  const commands = writes.filter(w => w.url.endsWith('/commands'));
  expect(commands.map(w => w.input['action'])).toEqual(['retry', 'retry']);
  expect(commands[1]?.input).toEqual(commands[0]?.input);
});

it('names the failed step and requires a new review when the repository changed after automatic correction', async () => {
  const { control, detail, writes } = await open();
  control.state = 'paused';
  control.respond = url => {
    if (url.endsWith('/recovery')) return Response.json({
      action: 'review_saved', attempt: 1, stage: 'verdict', planId: 'changed', peers: [1, 2], context: 'changed', normal: 3, maximum: 5,
    });
    if (url.includes('/brainstorms/board?')) return Response.json({
      ...detail(), decisionBasis: 'idea', problem: 'DRAFT_INVALID_RESPONSE', votes: [],
      progress: { stage: 'verdict', proposals: 2, verdicts: 1, writer: 2, corrections: 1,
        steps: [{ peer: 1, status: 'submitted', problem: null }, { peer: 2, status: 'failed', problem: 'DRAFT_INVALID_RESPONSE' }] },
      recovery: 'retry',
    });
    return undefined;
  };
  await button('Brainstorms').click();
  await button('Export orders').click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/idea verdict.*automatic correction.*Agent 2/i);
  await button('Retry this agent').click();
  await expect.element(page.getByText(/repository context changed/i)).toMatchTextContent(/labels.*fresh verdicts/i);
  await expect.element(page.getByText(/3 model turns.*up to 5/)).toBeVisible();
  expect(writes.some(w => w.input['action'])).toBe(false);
  await button('Confirm review').click();
  await vi.waitFor(() => expect(writes.at(-1)?.input).toMatchObject({ action: 'review_saved', planId: 'changed' }));
});

it('retires an outdated recovery estimate and drops the board if access disappears during recheck', async () => {
  const { control, change, detail, writes } = await open();
  control.state = 'paused';
  const pending = Promise.withResolvers<Response>();
  let previews = 0;
  control.respond = url => {
    if (url.endsWith('/recovery')) {
      if (++previews === 1) return Response.json({ code: 'BRAINSTORM_BUSY' }, { status: 409 });
      if (previews === 2) return pending.promise;
      return Response.json({ code: 'NOT_FOUND' }, { status: 404 });
    }
    if (url.includes('/brainstorms/board?')) return Response.json({
      ...detail(), current: null, previous: null, recovery: 'retry', problem: 'BRAINSTORM_ROUND_TIMEOUT',
      displayName: control.sequence > 2 ? 'Renamed elsewhere' : 'Export orders',
      progress: { stage: 'verdict', proposals: 2, verdicts: 0, writer: 2, corrections: 0,
        steps: [1, 2].map(peer => ({ peer, status: 'queued', problem: null })) },
    });
    return undefined;
  };
  await button('Brainstorms').click();
  await button('Export orders').click();
  await expect.element(page.getByText(/round reached its time limit/)).toBeVisible();
  await button('Review remaining steps').click();
  await expect.element(page.getByText(/running or restarting/i)).toBeVisible();
  await button('Review remaining steps').click();
  await expect.element(button('Checking context…')).toBeDisabled();
  change('paused');
  await expect.element(page.getByRole('heading', { name: 'Renamed elsewhere' })).toBeVisible();
  pending.resolve(Response.json({ action: 'retry', planId: 'obsolete', peers: [1, 2], normal: 3, maximum: 6 }));
  await expect.element(button('Review remaining steps')).toBeEnabled();
  await expect.element(button('Confirm retry')).not.toBeInTheDocument();
  await button('Review remaining steps').click();
  await expect.element(page.getByText(/access to the original repository/)).toBeVisible();
  await expect.element(page.getByRole('log')).not.toBeInTheDocument();
  expect(control.closed).toBe(true);
  expect(writes.every(w => w.url.endsWith('/recovery'))).toBe(true);
});

it('keeps the first draft absent and does not repeat review when a writer needs help', async () => {
  const { control, change, detail, writes } = await open();
  control.state = 'paused';
  let problem: string | null = 'DRAFT_INVALID_RESPONSE';
  control.respond = url => url.includes('/brainstorms/board?') ? Response.json({
    ...detail(), current: null, previous: null, problem, recovery: 'retry',
    progress: { stage: 'draft', proposals: 2, verdicts: 2, writer: 2, corrections: 1,
      steps: [{ peer: 2, status: 'failed', problem }] },
  }) : undefined;
  await button('Brainstorms').click();
  await button('Export orders').click();
  const alert = page.getByRole('alert');
  await expect.element(alert).toMatchTextContent(/automatic correction limit.*v1 was not saved.*No draft yet/);
  problem = 'BRAINSTORM_REPLY_TOO_LONG';
  change('paused');
  await expect.element(alert).toMatchTextContent(/reply limit.*no automatic retry/i);
  problem = 'COPILOT_REAUTH_REQUIRED';
  change('paused');
  await expect.element(alert).toMatchTextContent(/Connect your Copilot account.*2 idea verdicts saved/);
  problem = 'DRAFT_NETWORK';
  change('paused');
  await expect.element(alert).toMatchTextContent(/connection to Copilot.*2 idea verdicts saved/i);
  problem = 'BRAINSTORM_CHANGED';
  change('paused');
  await expect.element(alert).toMatchTextContent(/context changed.*estimate/i);
  problem = null;
  change('paused');
  await expect.element(alert).toMatchTextContent(/Writing stopped.*2 idea verdicts saved/);
  await expect.element(button('Retry drafting')).toBeEnabled();
  await expect.element(button('Continue one round')).not.toBeInTheDocument();
  expect(writes).toHaveLength(0);
});

it('distinguishes approval, uncertain creation and a published work item from a provisional draft', async () => {
  const { control, detail, change, writes } = await open();
  control.state = 'publishing';
  control.respond = url => url.includes('/brainstorms/board?') ? Response.json({
    ...detail(), decisionBasis: 'idea',
    progress: { stage: 'complete', attempt: 1, proposals: 2, verdicts: 2, writer: 2, steps: [], corrections: 0 },
  }) : undefined;
  await button('Brainstorms').click();
  await button('Export orders').click();
  await tab(/Work item/).click();
  const panel = page.getByRole('tabpanel');
  await expect.element(panel).toMatchTextContent(/Approved draft/);
  change('uncertain');
  await expect.element(button('Recheck')).toBeEnabled();
  await expect.element(panel).toMatchTextContent(/Approved draft/);
  change('published');
  await expect.element(panel).toMatchTextContent(/Published work item/);
  await expect.element(page.getByText('Provisional draft')).not.toBeInTheDocument();
  await expect.element(button('Approve and create GitHub issue')).not.toBeInTheDocument();
  expect(writes).toHaveLength(0);
});

it('labels idea agreement honestly and opens the attributed recap and a previous version', async () => {
  const { control, detail, writes } = await open();
  control.state = 'ready';
  control.respond = url => {
    if (url.endsWith('/rounds')) return Response.json({ nextCursor: null, items: [
      { round: 2, basis: 'idea', current: detail().current, votes: detail().votes, guidanceSequence: 1 },
      { round: 1, basis: 'draft', current: detail().previous, guidanceSequence: 1, votes: [
        { peer: 1, verdict: 'object', explanation: 'Needs pagination.' },
        { peer: 2, verdict: 'agree', explanation: 'One page works.' },
      ] },
    ] });
    if (url.includes('/brainstorms/board?')) return Response.json({ ...detail(), decisionBasis: 'idea',
      progress: { stage: 'complete', proposals: 2, verdicts: 2, writer: 2, steps: [], corrections: 1 },
      posts: [...detail().posts, { sequence: 3, kind: 'revision', text: 'Includes all pages', round: 2, version: 2, peer: 2, at }],
      sequence: 3 });
    return undefined;
  };
  await button('Brainstorms').click();
  await page.getByRole('button', { name: /Export orders/ }).click();
  await expect.element(page.getByText(/Idea agreed.*Draft for your review/)).toBeVisible();
  const recap = page.getByRole('region', { name: 'Round 2 recap' });
  await expect.element(recap).toMatchTextContent(/2 of 2 agree/);
  await expect.element(recap).toMatchTextContent(/Includes all pages/);
  await button('Round 2 recap').click();
  await expect.element(page.getByText(/Agent 2.*gpt-5.*Agreed/)).toBeVisible();
  await expect.element(page.getByText('Check pagination', { exact: true })).toBeVisible();
  await button('Round 1 · v1').click();
  await expect.element(page.getByText('One page', { exact: true })).toBeVisible();
  await expect.element(page.getByText(/Agent 1.*Objected/)).toBeVisible();
  const background = (text: string) => getComputedStyle(page.getByText(text, { exact: true }).element()).backgroundColor;
  expect(background('Needs pagination.')).toBe(background('One page works.'));
  await expect.element(button('Approve and create GitHub issue')).not.toBeInTheDocument();
  await button('Review work item').click();
  await expect.element(page.getByText(/Review the exact text/)).toBeVisible();
  await expect.element(page.getByText('All pages', { exact: true })).toBeVisible();
  expect(writes).toHaveLength(0);
});

it('opens an older recap by version, deduplicates overlapping pages and jumps to the attributed proposal', async () => {
  const { control, detail, writes } = await open();
  control.state = 'paused';
  control.sequence = 9;
  const saved = detail();
  const earlier = {
    round: 2, basis: 'idea', guidanceSequence: 2, current: saved.current,
    votes: [saved.votes[0], { peer: 2, verdict: 'object', explanation: 'Keep the result bounded' }],
  };
  const later = { ...earlier, round: 3, current: { ...saved.current, version: 3 }, guidanceSequence: 7 };
  const latest = { ...later, round: 4, current: { ...saved.current, version: 4 } };
  const oldest = { ...earlier, round: 1, basis: 'draft', current: saved.previous, votes: [], guidanceSequence: 1 };
  const proposal = { ...saved.posts[1]!, sequence: 3 };
  const reads: string[] = [];
  control.respond = url => {
    if (url.includes('/rounds')) {
      const before = new URL(url, location.href).searchParams.get('before');
      reads.push(before ?? 'latest');
      if (before === '3') return Response.json({ items: [earlier, oldest], nextCursor: null });
      if (before === '4') return Response.json({ items: [later, earlier, oldest], nextCursor: null });
      return Response.json({ items: [latest], nextCursor: 4 });
    }
    if (url.includes('/brainstorms/board?')) return Response.json({
      ...detail(), current: latest.current, previous: later.current, round: 4, posts: [
        saved.posts[0], { ...saved.posts[0], sequence: 2, kind: 'guidance', round: 1, text: 'Set a page limit' },
        proposal, { ...proposal, kind: 'agree', peer: 1, version: null, sequence: 4, text: 'Fits' },
        { ...proposal, kind: 'object', version: null, sequence: 5, text: 'Keep the result bounded' },
        { ...proposal, kind: 'revision', version: 2, sequence: 6, text: 'Includes all pages' },
        { ...saved.posts[0], sequence: 7, kind: 'guidance', round: 2, text: 'Support all rows' },
        { ...proposal, sequence: 8, round: 3, text: 'Next suggestion' },
        { ...proposal, sequence: 9, round: 3, kind: 'revision', version: 3, text: 'New version' },
      ],
    });
    return undefined;
  };
  await button('Brainstorms').click();
  await button('Export orders').click();
  await expect.element(page.getByRole('region', { name: 'Round 2 recap' })).toMatchTextContent(/1 of 2 agree/);
  await button('Round 2 recap').click();
  await expect.element(page.getByText(/Latest guidance: Set a page limit/)).toBeVisible();
  await expect.element(page.getByText(/Agent 2 .* Objected/)).toBeVisible();
  await expect.element(page.getByText('Keep the result bounded')).toBeVisible();
  await button('Older rounds').click();
  await expect.element(button('Round 1 · v1')).toBeVisible();
  const savedRounds = page.getByRole('group', { name: 'Saved rounds' }).getByRole('button');
  expect(savedRounds.elements().map(el => el.textContent?.trim())).toEqual([
    'Round 4 · v4', 'Round 3 · v3', 'Round 2 · v2', 'Round 1 · v1',
  ]);
  await expect.element(button('Round 2 · v2')).toHaveAttribute('aria-pressed', 'true');
  await button('Show in log').click();
  await expect.element(page.getByRole('row', { name: /Check pagination/ })).toHaveAttribute('aria-current', 'true');
  expect(reads).toEqual(['latest', '3', '4']);
  expect(writes).toHaveLength(0);
});

it('keeps the inspected recap selected as a later round saves a new version', async () => {
  const { control, change, detail, writes } = await open();
  const earlier = { round: 1, basis: 'draft', current: detail().previous, votes: [], guidanceSequence: 1 };
  const later = { round: 2, basis: 'idea', current: detail().current, votes: detail().votes, guidanceSequence: 1 };
  const latest = { ...later, round: 3, current: { ...later.current, version: 3, title: 'Third version' } };
  control.respond = url => {
    if (url.endsWith('/rounds')) return Response.json({
      items: control.state === 'ready' ? [latest, later, earlier] : [later, earlier], nextCursor: null,
    });
    if (url.includes('/brainstorms/board?') && control.state === 'ready') {
      return Response.json({ ...detail(), current: latest.current, previous: later.current, round: 3 });
    }
    return undefined;
  };
  await button('Brainstorms').click();
  await button('Export orders').click();
  await tab(/Recaps/).click();
  await button('Round 1 · v1').click();
  await expect.element(page.getByText(/Saved work item v1/)).toBeVisible();
  change('ready');
  await expect.element(button('Round 3 · v3')).toBeVisible();
  await expect.element(button('Round 1 · v1')).toHaveAttribute('aria-pressed', 'true');
  await expect.element(page.getByText(/Saved work item v1/)).toBeVisible();
  await button('Review work item').click();
  await expect.element(page.getByRole('heading', { name: 'Third version' })).toBeVisible();
  expect(writes).toHaveLength(0);
});

it('retries an unavailable history read and removes saved text on later revocation', async () => {
  const { control, detail, writes } = await open();
  control.state = 'paused';
  let reads = 0;
  control.respond = url => {
    if (!url.includes('/rounds')) return;
    if (++reads === 1) return new Response(null, { status: 503 });
    if (reads === 2) return Response.json({ items: [{
      round: 2, basis: 'idea', current: detail().current, votes: detail().votes, guidanceSequence: 1,
    }], nextCursor: 2 });
    return Response.json({ code: 'ACCESS_DENIED' }, { status: 403 });
  };
  await button('Brainstorms').click();
  await button('Export orders').click();
  await tab(/Recaps/).click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/request could not be completed/);
  await button('Retry').click();
  await expect.element(page.getByText('Check pagination')).toBeVisible();
  await button('Older rounds').click();
  await expect.element(page.getByText(/access to the original repository/)).toBeVisible();
  await expect.element(page.getByText('Check pagination')).not.toBeInTheDocument();
  expect(control.closed).toBe(true);
  expect(writes).toHaveLength(0);
});

it('does not show a historical response that arrives after leaving Recaps', async () => {
  const { control, detail, writes } = await open();
  control.state = 'discussing';
  const held = Promise.withResolvers<Response>();
  let reading: AbortSignal | null | undefined;
  control.respond = (url, init) => {
    if (!url.endsWith('/rounds')) return;
    reading = init?.signal;
    return held.promise;
  };
  await button('Brainstorms').click();
  await button('Export orders').click();
  await tab(/Recaps/).click();
  await expect.element(page.getByText(/Reading saved rounds/)).toBeVisible();
  await tab(/Message board/).click();
  expect(reading?.aborted).toBe(true);
  held.resolve(Response.json({ items: [{ round: 1, current: detail().previous, votes: [] }], nextCursor: null }));
  control.respond = url => url.endsWith('/rounds') ? Response.json({ items: [], nextCursor: null }) : undefined;
  await tab(/Recaps/).click();
  await expect.element(page.getByText(/Recaps appear here when a round finishes/)).toBeVisible();
  await expect.element(button('Round 1 · v1')).not.toBeInTheDocument();
  expect(writes).toHaveLength(0);
});

it('never presents a different version as the requested recap if it expired during a read', async () => {
  const { control, detail, writes } = await open();
  control.state = 'published';
  control.respond = url => {
    if (url.endsWith('/rounds')) return Response.json({ nextCursor: 2, items: [{
      round: 2, basis: 'idea', current: detail().current, votes: detail().votes, guidanceSequence: 1,
    }] });
    if (url.endsWith('/rounds?before=2')) return Response.json({ items: [], nextCursor: null });
    if (url.includes('/brainstorms/board?')) return Response.json({ ...detail(),
      posts: [detail().posts[0], { ...detail().posts[1], kind: 'revision', version: 1, round: 1 }],
    });
    return undefined;
  };
  await button('Brainstorms').click();
  await button('Export orders').click();
  await button('Round 1 recap').click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/recap.*no longer available/);
  await expect.element(page.getByText(/Saved work item v2/)).not.toBeInTheDocument();
  expect(writes).toHaveLength(0);
});

it.each(['stalled', 'regressed'] as const)('rejects a %s cursor before showing a partial saved discussion', async mode => {
  const { control, detail, writes } = await open();
  control.respond = url => {
    if (url.endsWith('/brainstorms/board?afterSeq=0')) {
      return Response.json({ ...detail(), nextCursor: 2, sequence: 5 });
    }
    if (url.endsWith('/brainstorms/board?afterSeq=2')) {
      return Response.json({ ...detail(), nextCursor: mode === 'stalled' ? 2 : null, sequence: mode === 'stalled' ? 5 : 1 });
    }
    return undefined;
  };
  await button('Brainstorms').click();
  await button('Export orders').click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/could not be completed/);
  await expect.element(page.getByRole('log')).not.toBeInTheDocument();
  expect(writes).toHaveLength(0);
});

it('catches up across pages without scrolling away from older posts or counting repeated notices', async () => {
  const { control, detail, change } = await open();
  const posts = Array.from({ length: 22 }, (_, n) => ({
    sequence: n + 1, round: 1, peer: 1, kind: 'proposal', text: `Proposal number ${n + 1}`, version: 1, at,
  }));
  control.sequence = 20;
  const delayed = Promise.withResolvers<Response>();
  control.respond = url => {
    if (!url.includes('/brainstorms/board?')) return;
    const start = Number(new URL(url, location.href).searchParams.get('afterSeq'));
    if (start === 20) return delayed.promise;
    const end = start === 0 ? 10 : control.sequence;
    return Response.json({ ...detail(), posts: posts.slice(start, end), nextCursor: start === 0 ? end : null });
  };
  await button('Brainstorms').click();
  await page.getByRole('button', { name: /Export orders/ }).click();
  await expect.element(page.getByText('Proposal number 20')).toBeVisible();
  const log = page.getByRole('log').element();
  await vi.waitFor(() => expect(log.scrollTop).toBeGreaterThan(0));
  await tab(/Message board/).click();
  await userEvent.keyboard('{Tab}');
  await expect.element(page.getByRole('log')).toHaveFocus();
  expect(log.getAttribute('tabindex')).toBe('0');
  await userEvent.keyboard('{Home}');
  await vi.waitFor(() => expect(log.scrollTop).toBe(0));
  change('discussing');
  const pending = { ...detail(), posts: [posts[20]] };
  change('discussing');
  delayed.resolve(Response.json(pending));
  await expect.element(button('Jump to 2 new messages')).toBeVisible();
  expect(log.scrollTop).toBe(0);
  expect(page.getByText('Proposal number 21').elements()).toHaveLength(1);
  await button('Jump to 2 new messages').click();
  expect(log.scrollTop).toBeGreaterThan(0);
  await expect.element(button('Jump to 2 new messages')).not.toBeInTheDocument();
});

it('opens a retained hosted receipt after discussion expiry without subscribing or offering another create', async () => {
  const { control, detail, writes } = await open();
  control.state = 'published';
  control.respond = url => url.includes('/brainstorms/board?') ? Response.json({
    ...detail(), current: null, previous: null, posts: [], votes: [],
    publication: { key: '42', url: sampleIssue.url, missingLabels: [], unverified: ['labels'] },
  }) : undefined;
  await button('Brainstorms').click();
  await page.getByRole('button', { name: /Export orders/ }).click();
  await expect.element(page.getByText(/Check these fields on the issue: labels/)).toBeVisible();
  await expect.element(page.getByText('No shared messages.')).toBeVisible();
  await tab(/Work item/).click();
  await expect.element(page.getByText(/discussion is no longer retained/)).toBeVisible();
  await expect.element(button('Approve and create GitHub issue')).not.toBeInTheDocument();
  await expect.element(button('Refine')).not.toBeInTheDocument();
  expect(writes).toHaveLength(0);
});

it('rejects a stale approval and shows the new direction without inventing votes or replaying the write', async () => {
  const { control, detail, writes } = await open();
  control.state = 'ready';
  await page.getByLabelText('Title', { exact: true }).fill('Download');
  await page.getByLabelText('Description (Markdown)').fill('Download orders');
  await page.getByLabelText(/Idea or enhancement prompt/).fill('Verify scope');
  await button('Brainstorm with AI').click();
  await button('Start brainstorming').click();
  await button('Review work item').click();
  expect(writes[0]?.input['seed']).toEqual({ title: 'Download', body: 'Download orders', prompt: 'Verify scope', labels: [] });
  control.respond = url => {
    if (url.endsWith('/commands')) {
      control.sequence++;
      control.state = 'paused';
      return Response.json({ code: 'BRAINSTORM_NO_CONSENSUS' }, { status: 409 });
    }
    if (url.includes('/brainstorms/board?')) {
      const next = detail();
      return Response.json({ ...next, current: { ...next.current, labels: [] }, previous: null, votes: [],
        roster: next.roster.map(member => ({ ...member, credits: 0.25 })) });
    }
    return undefined;
  };
  const approve = button('Approve and create GitHub issue');
  await approve.click();
  await expect.element(page.getByText(/discussion changed/)).toBeVisible();
  await expect.element(page.getByText('No votes on the current direction yet.')).toBeVisible();
  await expect.element(page.getByText('Labels: None')).toBeVisible();
  await expect.element(button('0.5 measured credits')).toBeVisible();
  await expect.element(approve).not.toBeInTheDocument();
  expect(writes).toHaveLength(2);
});

it('distinguishes invalid model choices from a GitHub issue rejected after approval', async () => {
  const { control, detail, writes } = await open();
  control.state = 'ready';
  control.respond = url => url.endsWith('/brainstorms') ? Response.json({ code: 'INVALID_REQUEST' }, { status: 400 }) : undefined;
  await page.getByLabelText('Title', { exact: true }).fill('Export orders');
  await button('Brainstorm with AI').click();
  await button('Start brainstorming').click();
  await expect.element(page.getByText(/models and reasoning effort/)).toBeVisible();
  control.respond = url => {
    if (url.endsWith('/commands')) {
      control.sequence++;
      return Response.json({ id: 'board', sequence: control.sequence }, { status: 202 });
    }
    if (url.includes('/brainstorms/board?') && control.sequence > 2) return Response.json({ ...detail(), problem: 'INVALID_REQUEST' });
    return undefined;
  };
  await button('Start brainstorming').click();
  await button('Review work item').click();
  const approve = button('Approve and create GitHub issue');
  await approve.click();
  const alert = page.getByRole('main').getByRole('alert');
  await expect.element(alert).toBeVisible();
  expect(alert.element().textContent).toMatch(/GitHub.*rejected.*issue.*refine/i);
  await expect.element(approve).toBeEnabled();
  expect(writes.map(w => w.input['action'])).toEqual([undefined, undefined, 'approve']);
});

it.each([
  ['LOCAL_GIT_CHECKED_OUT', /switch.*artifact branch/i],
  ['ISSUE_NOT_CREATED', /not created.*approve again/i],
  ['PROVIDER_ERROR', /repository.*reachable/i],
] as const)('explains how to recover from %s and waits for explicit approval again', async (problem, remedy) => {
  const local = problem !== 'PROVIDER_ERROR';
  const { control, detail, writes } = await open(local);
  control.state = 'ready';
  control.respond = url => url.includes('/brainstorms/board?') ? Response.json({ ...detail(), problem }) : undefined;
  await button('Brainstorms').click();
  await page.getByRole('button', { name: /Export orders/ }).click();
  await expect.element(page.getByText(remedy)).toBeVisible();
  await button('Review work item').click();
  await expect.element(button(`Approve and create ${local ? 'local' : 'GitHub'} issue`)).toBeEnabled();
  await expect.element(button('Recheck')).not.toBeInTheDocument();
  expect(writes).toHaveLength(0);
});

async function startFromDraftAndClose() {
  await page.getByLabelText('Title', { exact: true }).fill('Export orders');
  await button('Brainstorm with AI').click();
  await button('Start brainstorming').click();
  await expect.element(tab(/Message board/)).toBeVisible();
  await backToIssues();
}

it.each(['unchanged', 'edited', 'replaced'])('checks the %s originating draft when approving a reopened brainstorm', async draft => {
  const { control } = await open();
  await startFromDraftAndClose();
  const title = page.getByLabelText('Title', { exact: true });
  const body = page.getByLabelText('Description (Markdown)');
  if (draft === 'edited') await body.fill('New instructions');
  if (draft === 'replaced') {
    await button('Discard draft').click();
    await page.getByRole('dialog', { name: 'Discard draft?' }).getByRole('button', { name: 'Discard draft' }).click();
    await button('New work item').click();
    await title.fill('Export orders');
  }
  control.state = 'ready';
  await button('Brainstorms').click();
  await page.getByRole('button', { name: /Export orders/ }).click();
  await button('Review work item').click();
  await button('Approve and create GitHub issue').click();
  await expect.element(page.getByText(/Created work item #42 in/)).toBeVisible();
  await backToIssues();
  if (draft === 'unchanged') await button('New work item').click();
  await expect.element(title).toHaveValue(draft === 'unchanged' ? '' : 'Export orders');
  await expect.element(body).toHaveValue(draft === 'edited' ? 'New instructions' : '');
});

it.each(['same', 'replaced'])('carries a published issue over a stale snapshot only for the %s connection', async binding => {
  const { control, writes } = await open();
  control.state = 'ready';
  await button('Brainstorms').click();
  await button('Export orders').click();
  await button('Review work item').click();
  await button('Approve and create GitHub issue').click();
  await expect.element(page.getByText(/Created work item #42 in/)).toBeVisible();
  if (binding === 'replaced') control.respond = url => url === '/api/connections'
    ? Response.json({ items: [{ ...connections[0], generation: 2 }] }) : undefined;
  await backToIssues();
  await expect.element(button('Brainstorms')).toBeVisible();
  const created = page.getByRole('button', { name: new RegExp(sampleIssue.title) });
  if (binding === 'same') {
    await expect.element(created).toBeVisible();
    await button('Brainstorms').click();
    await backToIssues();
    await expect.element(created).toBeVisible();
    expect(created.elements()).toHaveLength(1);
    await created.click();
    await expect.element(page.getByText('All pages', { exact: true })).toBeVisible();
    await button('Brainstorms').click();
    control.respond = url => url.includes('/issues?') ? Response.json({
      freshness: 'current', fetchedAt: at, items: [{ ...sampleIssue, title: 'Synced export', run: null }], nextCursor: null,
    }) : undefined;
    await backToIssues();
    await expect.element(page.getByRole('button', { name: /Synced export/ })).toBeVisible();
    await expect.element(created).not.toBeInTheDocument();
    await button('Brainstorms').click();
    control.respond = undefined;
    await backToIssues();
    await expect.element(button('Brainstorms')).toBeVisible();
    await expect.element(created).not.toBeInTheDocument();
  } else await expect.element(created).not.toBeInTheDocument();
  expect(writes.map(w => w.input['action'])).toEqual(['approve']);
});

it('keeps a newer Classic Git retry receipt when an older brainstorm is published', async () => {
  const { control, writes } = await open(true, url => url.endsWith('/issues') ? new Response(null, { status: 503 }) : undefined);
  await startFromDraftAndClose();
  await button('Create work item').click();
  await expect.element(page.getByText(/Could not confirm the local issue/)).toBeVisible();
  control.state = 'published';
  await button('Brainstorms').click();
  await page.getByRole('button', { name: /Export orders/ }).click();
  await expect.element(page.getByRole('main').getByRole('link', { name: /#42/ })).toBeVisible();
  await backToIssues();
  await expect.element(page.getByLabelText('Title', { exact: true })).toHaveValue('Export orders');
  await button('Create work item').click();
  const attempts = writes.filter(write => write.url.endsWith('/issues'));
  expect(attempts).toHaveLength(2);
  expect(attempts[0]!.input['requestId']).toBeTypeOf('string');
  expect(attempts[1]!.input['requestId']).toBe(attempts[0]!.input['requestId']);
});

it('matches a confirmed board by destination and ID without clearing another repository’s active draft', async () => {
  const { control, detail, writes } = await open(false, url => url === '/api/connections' ? Response.json({ items: [
    ...connections, { ...connections[0], id: 'c2', repoId: 'r2', name: 'contoso/other' },
  ] }) : undefined);
  await startFromDraftAndClose();
  const repository = page.getByLabelText('Repository', { exact: true });
  const title = page.getByLabelText('Title', { exact: true });
  await repository.selectOptions('c2');
  await startFromDraftAndClose();
  control.state = 'published';
  const unrelated = { ...detail(), id: 'other', title: 'Other board' };
  control.respond = url => {
    if (url.endsWith('/brainstorms')) return Response.json({ items: [unrelated, detail()], nextCursor: null });
    if (url.includes('/brainstorms/other?')) return Response.json(unrelated);
    return undefined;
  };
  await button('Brainstorms').click();
  await page.getByRole('button', { name: /Other board/ }).click();
  await expect.element(page.getByRole('link', { name: 'GitHub issue #42' })).toBeVisible();
  await backToIssues();
  await expect.element(title).toHaveValue('Export orders');
  await button('Brainstorms').click();
  await page.getByRole('main').getByLabelText('Repository', { exact: true }).selectOptions('r1');
  await page.getByRole('button', { name: /Export orders/ }).click();
  await expect.element(page.getByRole('link', { name: 'GitHub issue #42' })).toBeVisible();
  await backToIssues();
  await expect.element(title).toHaveValue('Export orders');
  await repository.selectOptions('c1');
  await expect.element(title).toHaveValue('');
  expect(writes).toHaveLength(2);
});

it.each(['accepted', 'lost'])('honors live confirmation before the %s approval response and clears the originating draft', async outcome => {
  const { control, change, writes } = await open();
  control.state = 'ready';
  const pending = Promise.withResolvers<Response>();
  control.respond = url => url.endsWith('/commands') ? pending.promise : undefined;
  await page.getByLabelText('Title', { exact: true }).fill('Export orders');
  await button('Brainstorm with AI').click();
  await button('Start brainstorming').click();
  await button('Review work item').click();
  await button('Approve and create GitHub issue').click();
  await vi.waitFor(() => expect(writes.at(-1)?.input['action']).toBe('approve'));
  change('published');
  await expect.element(page.getByRole('link', { name: 'GitHub issue #42' })).toBeVisible();
  await expect.element(page.getByText(/Created work item #42 in/)).toBeVisible();
  if (outcome === 'lost') pending.reject(new TypeError('Connection closed'));
  else pending.resolve(Response.json({ id: 'board', sequence: control.sequence }, { status: 202 }));
  await tab(/Message board/).click();
  await expect.element(page.getByRole('main').getByRole('alert')).not.toBeInTheDocument();
  await backToIssues();
  await button('New work item').click();
  await expect.element(page.getByLabelText('Title', { exact: true })).toHaveValue('');
  expect(writes.map(w => w.input['action'])).toEqual([undefined, 'approve']);
});

it.each(['post', 'refine'])('replays the original %s receipt after a lost response even if the board advances', async action => {
  const { control, writes } = await open();
  control.state = action === 'refine' ? 'ready' : 'discussing';
  control.respond = url => {
    if (!url.endsWith('/commands') || writes.length !== 1) return;
    control.sequence = 5;
    control.state = 'discussing';
    return Promise.reject(new TypeError('Lost response'));
  };
  await button('Brainstorms').click();
  await page.getByRole('button', { name: /Export orders/ }).click();
  if (action === 'refine') await button('Refine').click();
  const field = page.getByLabelText('Message the agents');
  await field.fill('Include all results');
  await button(action === 'refine' ? 'Refine for one round' : 'Post message').click();
  await expect.element(page.getByRole('main').getByRole('alert')).toBeVisible();
  await expect.element(field).toHaveValue('Include all results');
  await button('Post message').click();
  await expect.element(field).toHaveValue('');
  expect(writes[0]?.input).toMatchObject({ action, text: 'Include all results', expectedSequence: 2 });
  expect(writes[1]).toEqual(writes[0]);

  await field.fill('Include all results');
  await button('Post message').click();
  await expect.element(field).toHaveValue('');
  expect(writes[2]?.input['requestId']).not.toBe(writes[0]?.input['requestId']);
  expect(writes[2]?.input['expectedSequence']).toBeGreaterThan(2);
});

it('keeps unsent text on validation failure and when a conflicting owner message wins', async () => {
  const { control, writes } = await open();
  let code = 'DRAFT_INVALID_INPUT';
  control.respond = url => url.endsWith('/commands') ? Response.json({ code }, { status: 409 }) : undefined;
  await button('Brainstorms').click();
  await page.getByRole('button', { name: /Export orders/ }).click();
  const field = page.getByLabelText('Message the agents');
  await field.fill('Keep the original order');
  await button('Post message').click();
  await expect.element(page.getByText(/Remove sensitive information/)).toBeVisible();
  await expect.element(field).toHaveValue('Keep the original order');
  code = 'BRAINSTORM_CHANGED';
  await button('Post message').click();
  await expect.element(page.getByText(/Review the latest version/)).toBeVisible();
  await expect.element(field).toHaveValue('Keep the original order');
  expect(writes.map(w => w.input['action'])).toEqual(['post', 'post']);
  expect(writes[1]?.input['requestId']).not.toBe(writes[0]?.input['requestId']);
});

it('removes the board rather than showing private confirmation when the detail read loses access', async () => {
  const { control } = await open();
  control.state = 'ready';
  control.respond = url => url.endsWith('/issues/42') ? Response.json({ code: 'AUTH_REQUIRED' }, { status: 401 }) : undefined;
  await button('Brainstorms').click();
  await page.getByRole('button', { name: /Export orders/ }).click();
  await button('Review work item').click();
  await button('Approve and create GitHub issue').click();
  await expect.element(page.getByText(/Reopen Brainstorms after restoring access/)).toBeVisible();
  await expect.element(page.getByRole('link', { name: 'GitHub issue #42' })).not.toBeInTheDocument();
  await expect.element(tab(/Work item/)).not.toBeInTheDocument();
});

it.each(['setup', 'start', 'publication'] as const)('ignores late %s results after Close and keeps the replacement draft', async stage => {
  const { control, writes } = await open();
  const title = page.getByLabelText('Title', { exact: true });
  await title.fill('Initial idea');
  const delayed = Promise.withResolvers<Response>();
  let pending: AbortSignal | null | undefined;
  control.state = 'ready';
  const suffix = { setup: '/options', start: '/brainstorms', publication: '/issues/42' }[stage];
  control.respond = (url, init) => {
    if (!url.endsWith(suffix)) return undefined;
    pending = init?.signal;
    return delayed.promise;
  };
  await button('Brainstorm with AI').click();
  if (stage !== 'setup') await button('Start brainstorming').click();
  if (stage === 'publication') {
    await button('Review work item').click();
    await button('Approve and create GitHub issue').click();
  }
  await vi.waitFor(() => expect(pending?.aborted).toBe(false));
  await backToIssues();
  expect(pending?.aborted).toBe(true);
  if (stage === 'publication') {
    await button('New work item').click();
    await expect.element(title).toHaveValue('');
  } else await expect.element(title).toHaveValue('Initial idea');
  await title.fill('Different idea');
  control.respond = undefined;
  delayed.resolve(Response.json(stage === 'publication' ? { issue: sampleIssue, description: { format: 'markdown', content: 'Published' } }
    : stage === 'start' ? { id: 'board', sequence: 1 } : { models }));
  await button('Brainstorms').click();
  await expect.element(page.getByRole('button', { name: /Export orders/ })).toBeVisible();
  await backToIssues();
  await expect.element(title).toHaveValue('Different idea');
  expect(writes.some(w => w.url.endsWith('/runs'))).toBe(false);
});

it('rejects a mismatched room response, then reads only the selected board after retry', async () => {
  const { control, detail, writes } = await open();
  control.respond = url => url.includes('/brainstorms/board?') ? Response.json({ ...detail(), id: 'wrong' }) : undefined;
  await button('Brainstorms').click();
  const saved = page.getByRole('button', { name: /Export orders/ });
  await saved.click();
  await expect.element(page.getByText(/request could not be completed/)).toBeVisible();
  await expect.element(page.getByRole('log')).not.toBeInTheDocument();
  control.respond = undefined;
  await button('Retry').click();
  await expect.element(page.getByText('Check pagination')).toBeVisible();
  expect(writes).toHaveLength(0);
});

it('uses a single polling loop without EventSource and shows actionable pause reasons without starting work', async () => {
  const { control, detail, writes } = await open();
  vi.stubGlobal('EventSource', undefined);
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  control.state = 'paused';
  let problem = 'DRAFT_CANCELLED';
  let reads = 0;
  control.respond = url => {
    if (!url.includes('/brainstorms/board?')) return;
    reads++;
    return Response.json({ ...detail(), problem });
  };
  await button('Brainstorms').click();
  await page.getByRole('button', { name: /Export orders/ }).click();
  await expect.element(page.getByText(/discussion was interrupted/)).toBeVisible();
  const situations = [
    ['DRAFT_TIMEOUT', /timed out/], ['DRAFT_INVALID_RESPONSE', /invalid response/],
    ['DRAFT_QUOTA', /quota/], ['DRAFT_AUTH', /Copilot account/], ['MODELS_UNAVAILABLE', /selected Copilot models/],
  ] as const;
  for (const [reason, remedy] of situations) {
    problem = reason;
    control.sequence++;
    await vi.advanceTimersByTimeAsync(5_000);
    await expect.element(page.getByText(remedy)).toBeVisible();
  }
  await backToIssues();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(reads).toBe(situations.length + 1);
  expect(writes).toHaveLength(0);
});

it('recovers the final consensus after its notice arrives but the board read fails', async () => {
  const { control, detail, change, writes } = await open();
  await button('Brainstorms').click();
  await page.getByRole('button', { name: /Export orders/ }).click();
  await expect.element(button('Pause agents')).toBeVisible();
  const cursors: string[] = [];
  control.respond = url => {
    if (!url.includes('/brainstorms/board?')) return;
    cursors.push(new URL(url, location.href).search);
    if (cursors.length === 1) return new Response(null, { status: 503 });
    return Response.json({ ...detail(), posts: [
      { sequence: 3, peer: 2, round: 2, version: 2, kind: 'agree', text: 'All pages accounted for.', at },
    ] });
  };
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  change('ready');
  await expect.element(page.getByRole('main').getByRole('alert')).toBeVisible();
  await vi.advanceTimersByTimeAsync(5_000);
  await expect.element(button('Review work item')).toBeVisible();
  expect(cursors).toEqual(['?afterSeq=2', '?afterSeq=2']);
  await expect.element(page.getByText('All pages accounted for.')).toBeVisible();
  await expect.element(page.getByRole('main').getByRole('alert')).not.toBeInTheDocument();
  expect(writes).toHaveLength(0);
});
