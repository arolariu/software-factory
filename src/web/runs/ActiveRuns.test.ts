import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { ApiDto } from '../../shared/api/schemas.js';
import { accessProblem } from '../portal-read.js';
import type { Family } from '../status/families.js';
import ActiveRuns from './ActiveRuns.svelte';

type Row = ApiDto<'runs'>['items'][number];
type Page = ApiDto<'runs'>;

let target: HTMLDivElement;
let app: ReturnType<typeof mount> | undefined;

beforeEach(() => {
  target = document.createElement('div');
  document.body.append(target);
});

afterEach(async () => {
  if (app) await unmount(app);
  app = undefined;
  vi.unstubAllGlobals();
  target.remove();
});

const at = '2026-11-28T10:00:00.000Z';
const closed = { available: false, reasonCode: 'NOT_AWAITING_APPROVAL' } as const;

function row(runId: string, patch: Partial<Row> = {}): Row {
  return {
    runId, workItemKey: '42', title: 'Fix pagination on large imports', issueUrl: 'https://github.com/org/repo/issues/42',
    state: 'working', workMode: 'factory_managed', runtime: 'factory_managed', pieceCounts: { ready: 1, implementing: 2 }, liveSessions: 2,
    usage: { measured: 41.2, unmeasuredSessions: 0 }, updatedAt: at, ...patch,
  };
}

const searchRun = row('run-2', {
  workItemKey: '43', title: 'Index search', state: 'awaiting_approval', workMode: 'github_managed', runtime: 'github_managed',
  usage: { measured: 3, unmeasuredSessions: 1 },
});

function detailOf(run: Row): ApiDto<'runDetail'> {
  return {
    run, pull: null, planner: { model: 'gpt-5', reasoningEffort: null }, implementer: { model: 'gpt-5', reasoningEffort: null },
    reviewer: { model: 'claude-sonnet-4.5', reasoningEffort: null, sameFamily: false },
    attention: null, plan: null, previousPlan: null, revisionsLeft: 3, pieces: [], sessions: [],
    actions: { approve: closed, requestChanges: closed, reject: closed, retryPlanning: closed, recheck: closed, stop: { available: true } },
    activity: [], observedAt: null,
  };
}

function list(pages: (Page | Response)[], focusRunId: string | null = null, accessLost = false) {
  const cursors: (string | null)[] = [];
  const known = new Map<string, Row>();
  const fetcher = vi.fn(async (url: string) => {
    const [path = '', query = ''] = url.split('?');
    if (path === '/api/connections/r.1/runs') {
      cursors.push(new URLSearchParams(query).get('cursor'));
      const reply = pages.shift();
      if (!reply) throw new Error('No more pages');
      if (reply instanceof Response) return reply;
      for (const item of reply.items) known.set(item.runId, item);
      return Response.json(reply);
    }
    const run = known.get(decodeURIComponent(path.replace('/api/runs/', '')));
    if (run) return Response.json(detailOf(run));
    throw new Error(`Unexpected request: ${url}`);
  });
  vi.stubGlobal('fetch', fetcher);
  const onAccessLost = vi.fn((_error: unknown) => accessLost);
  app = mount(ActiveRuns, { target, props: { connectionId: 'r.1', lifetime: new AbortController().signal, focusRunId, onAccessLost } });
  return { cursors, fetcher, onAccessLost };
}

const runButton = (name: string) => page.getByRole('button', { name, exact: true });
const runItem = (name: string) => page.getByRole('listitem').filter({ hasText: name });

// The row in this work mode shows the run's state in a chip of its family.
async function expectState(mode: string, label: string, family: Family) {
  const chip = page.getByRole('listitem').filter({ has: page.getByText(mode) }).getByText(label);
  await expect.element(chip).toHaveClass('status');
  await expect.element(chip).toHaveAttribute('data-family', family);
}

it('lists runs with runtime, state and usage', async () => {
  list([{ items: [row('run-1'), searchRun], nextCursor: null }]);
  const pagination = runItem('#42 Fix pagination on large imports');
  await expectState('software-factory', 'Working', 'working');
  await expect.element(pagination.getByText('41.2 credits')).toBeVisible();
  const search = runItem('#43 Index search');
  await expectState('GitHub', 'Awaiting your approval', 'decision');
  await expect.element(search.getByText('3 credits (1 session not measured)')).toBeVisible();
  await expect.element(runButton('#42 Fix pagination on large imports')).toHaveAttribute('aria-expanded', 'false');
  await expect.element(runButton('#43 Index search')).toHaveAttribute('aria-expanded', 'false');
  expect(page.getByRole('list', { name: 'Active runs' }).getByRole('listitem').elements()).toHaveLength(2);
  expect(target.textContent).not.toContain('Load more');
});

it('shows every normalized runtime and Unknown for missing or unknown values', async () => {
  const missing = row('run-missing', { workItemKey: '44', title: 'Missing runtime' });
  Reflect.deleteProperty(missing, 'runtime');
  const unknown = row('run-unknown', { workItemKey: '45', title: 'Unknown runtime' });
  Reflect.set(unknown, 'runtime', 'future_runtime');
  list([{
    items: [
      row('run-github', { workItemKey: '46', title: 'GitHub runtime', runtime: 'github_managed' }),
      row('run-factory', { workItemKey: '47', title: 'Factory runtime', runtime: 'factory_managed' }),
      row('run-byoc', { workItemKey: '48', title: 'BYOC runtime', workMode: 'byoc', runtime: 'byoc' }),
      missing,
      unknown,
    ],
    nextCursor: null,
  }]);
  await expect.element(runItem('GitHub runtime').getByText('GitHub', { exact: true })).toBeVisible();
  await expect.element(runItem('Factory runtime').getByText('software-factory', { exact: true })).toBeVisible();
  await expect.element(runItem('BYOC runtime').getByText('BYOC', { exact: true })).toBeVisible();
  await expect.element(runItem('Missing runtime').getByText('Unknown', { exact: true })).toBeVisible();
  await expect.element(runItem('Unknown runtime').getByText('Unknown', { exact: true })).toBeVisible();
});

it('shows Usage not measured instead of zero', async () => {
  list([{ items: [row('run-1', { usage: { measured: null, unmeasuredSessions: 2 } })], nextCursor: null }]);
  await expect.element(page.getByText('Usage not measured (2 sessions)')).toBeVisible();
  expect(target.textContent).not.toMatch(/\b0 credits/);
});

it('lists a run that needs attention as the neutral Needs you', async () => {
  list([{ items: [row('run-1', { state: 'needs_attention' })], nextCursor: null }]);
  await expectState('software-factory', 'Needs you', 'action');
});

it('expands a run inline', async () => {
  const { fetcher } = list([{ items: [row('run-1'), searchRun], nextCursor: null }]);
  const pagination = runButton('#42 Fix pagination on large imports');
  const search = runButton('#43 Index search');
  await pagination.click();
  await expect.element(pagination).toHaveAttribute('aria-expanded', 'true');
  await expect.element(page.getByRole('heading', { name: '#42 Fix pagination on large imports' })).toBeVisible();
  await search.click();
  await expect.element(page.getByRole('heading', { name: '#43 Index search' })).toBeVisible();
  await expect.element(pagination).toHaveAttribute('aria-expanded', 'false');
  await expect.element(page.getByRole('heading', { name: '#42 Fix pagination on large imports' })).not.toBeInTheDocument();
  await search.click();
  await expect.element(search).toHaveAttribute('aria-expanded', 'false');
  await expect.element(page.getByRole('heading', { name: '#43 Index search' })).not.toBeInTheDocument();
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    '/api/connections/r.1/runs?state=active', '/api/runs/run-1', '/api/runs/run-2',
  ]);
});

it('starts with the focused run expanded', async () => {
  list([{ items: [row('run-1'), searchRun], nextCursor: null }], 'run-2');
  const search = runButton('#43 Index search');
  await expect.element(search).toHaveAttribute('aria-expanded', 'true');
  await expect.element(search).toHaveFocus();
  await expect.element(page.getByRole('heading', { name: '#43 Index search' })).toBeVisible();
  await expect.element(runButton('#42 Fix pagination on large imports')).toHaveAttribute('aria-expanded', 'false');
});

it('loads more with the cursor', async () => {
  const { cursors } = list([
    { items: [row('run-1')], nextCursor: 'page/2' },
    { items: [searchRun], nextCursor: null },
  ]);
  await page.getByRole('button', { name: 'Load more' }).click();
  await expect.element(runButton('#43 Index search')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Load more' })).not.toBeInTheDocument();
  expect(page.getByRole('list', { name: 'Active runs' }).getByRole('listitem').elements().map((item) => item.querySelector('button')?.textContent?.trim()))
    .toEqual(['#42 Fix pagination on large imports', '#43 Index search']);
  expect(cursors).toEqual([null, 'page/2']);
});

it('says when there are no active runs', async () => {
  list([{ items: [], nextCursor: null }]);
  await expect.element(page.getByText('No active runs.')).toBeVisible();
  expect(target.querySelector('ul')).toBeNull();
});

it('retries a list that could not be loaded', async () => {
  const { cursors, onAccessLost } = list([
    new Response(null, { status: 502 }),
    { items: [row('run-1')], nextCursor: 'page/2' },
    new Response(null, { status: 502 }),
    { items: [searchRun], nextCursor: null },
  ]);
  const retry = page.getByRole('button', { name: 'Retry' });
  await expect.element(page.getByRole('alert')).toHaveTextContent("Runs couldn't be loaded.");
  await retry.click();
  await expect.element(runButton('#42 Fix pagination on large imports')).toBeVisible();
  expect(target.querySelector('[role="alert"]')).toBeNull();
  await page.getByRole('button', { name: 'Load more' }).click();
  await expect.element(page.getByRole('alert')).toHaveTextContent("Runs couldn't be loaded.");
  await expect.element(runButton('#42 Fix pagination on large imports')).toBeVisible();
  await retry.click();
  await expect.element(runButton('#43 Index search')).toBeVisible();
  expect(cursors).toEqual([null, null, 'page/2', 'page/2']);
  expect(onAccessLost).toHaveBeenCalledTimes(2);
});

it('hands an access problem to onAccessLost', async () => {
  const { onAccessLost } = list([Response.json({ code: 'ACCESS_DENIED' }, { status: 403 })], null, true);
  await vi.waitFor(() => expect(onAccessLost).toHaveBeenCalledOnce());
  expect(accessProblem(onAccessLost.mock.calls[0]?.[0])).toBe('ACCESS_DENIED');
  expect(target.querySelector('[role="alert"]')).toBeNull();
});

it('renders Active on <deviceName> badge for active mirrored runs', async () => {
  list([{
    items: [
      row('run-m1', { ownership: { syncMode: 'mirrored', deviceId: 'dev-b', deviceName: 'Studio-Mac', epoch: 2 } }),
      row('run-m2', { workItemKey: '44', title: 'Unnamed mirrored', ownership: { syncMode: 'mirrored', deviceId: 'dev-c', deviceName: null, epoch: 1 } }),
    ],
    nextCursor: null,
  }]);
  await expect.element(page.getByText('Active on Studio-Mac', { exact: true })).toBeVisible();
  await expect.element(page.getByText('Active on another device', { exact: true })).toBeVisible();
});

it('moves focus between run rows with J and K', async () => {
  list([{ items: [row('run-1'), searchRun], nextCursor: null }]);
  const first = runButton('#42 Fix pagination on large imports');
  const second = runButton('#43 Index search');
  await expect.element(first).toBeVisible();
  (first.element() as HTMLElement).focus();
  await userEvent.keyboard('j');
  await expect.element(second).toHaveFocus();
  await userEvent.keyboard('k');
  await expect.element(first).toHaveFocus();
});
