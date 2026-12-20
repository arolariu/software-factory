import { readRunsPage } from './page-reads.js';
import { mount, unmount } from 'svelte';
import { fromStore, writable } from 'svelte/store';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { IssueDetailDto } from '../../../shared/slices/issues/schemas.js';
import type { BrowserIngestRecord, TelemetryConfigResponse } from '../../../shared/core/telemetry-schemas.js';
import AppShell from '../../routes/Portal.test-helper.svelte';
import { createDrafts, shellContext } from '../../shell/context.js';
import { createShellPulse } from '../../shell/shell-pulse.svelte.js';
import { pulseFixture } from '../../shell/shell-pulse.test-helper.js';
import { shortcuts, shortcutStorageKey } from '../../shell/ui/preferences.svelte.js';
import { getBrowserTelemetry, initBrowserTelemetry } from '../../shell/telemetry/bootstrap/bootstrap.js';
import RunLaunch from './components/RunLaunch.svelte';
import type { RunsOverview } from './control-room-client.js';
import RunsPage from './RunsPage.svelte';
import '../../portal.css';

let target: HTMLDivElement;
let instance: ReturnType<typeof mount> | undefined;

beforeEach(() => {
  history.replaceState(null, '', '/runs');
  target = document.createElement('div');
  document.body.append(target);
});

afterEach(async () => {
  if (instance) await unmount(instance);
  instance = undefined;
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
  target.remove();
});

const overview: RunsOverview = {
  days: 30,
  repositories: [{ id: 'r1', connectionId: 'c1', name: 'contoso/catalog-api', provider: 'github' }],
  unchecked: [],
  runs: [
    {
      runId: 'run-1', connectionId: 'c1', repoId: 'r1', repoName: 'contoso/catalog-api', workItemKey: '42',
      title: 'Validate manifest schema', issueUrl: 'https://github.com/contoso/catalog-api/issues/42',
      state: 'awaiting_approval', workMode: 'github_managed', stage: 'approve', attention: null,
      pendingItems: [{
        id: 'plan', kind: 'decision', type: 'plan_approval', label: 'Plan approval', detail: 'Plan v1',
        pieceId: null, pieceOrdinal: null, since: '2026-12-03T10:00:00.000Z', actionLabel: 'Review plan', externalUrl: null,
      }],
      pull: { number: 71, url: 'https://github.com/contoso/catalog-api/pull/71', status: 'draft' },
      pieces: [], liveSessions: 0, plannerModel: 'claude-sonnet-5',
      usage: { measured: 2.5, unmeasuredSessions: 0, premiumRequests: 1 },
      hasFailedChecks: true, usedAllReviewRounds: false, planRevisions: 1,
      createdAt: '2026-12-02T10:00:00.000Z', updatedAt: '2026-12-03T10:00:00.000Z',
    },
    {
      runId: 'run-2', connectionId: 'c1', repoId: 'r1', repoName: 'contoso/catalog-api', workItemKey: '81',
      title: 'Cache category tree', issueUrl: 'https://github.com/contoso/catalog-api/issues/81',
      state: 'completed', workMode: 'github_managed', stage: 'done', attention: null, pendingItems: [],
      pull: { number: 88, url: 'https://github.com/contoso/catalog-api/pull/88', status: 'merged' },
      pieces: [{ id: 'p1', ordinal: 1, title: 'Cache', state: 'merged', blocker: null, checks: 'passed', checkCounts: { passed: 4, total: 4 }, round: 1, openFindings: 0 }],
      liveSessions: 0, plannerModel: 'claude-sonnet-5',
      usage: { measured: 11.7, unmeasuredSessions: 0, premiumRequests: 2 },
      hasFailedChecks: false, usedAllReviewRounds: true, planRevisions: 1,
      createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-02T10:00:00.000Z',
    },
  ],
  summary: {
    runsInFlight: 1, activeSessions: 0, needsYouRuns: 1, needsYouHasDecision: true, oldestWaitAt: '2026-12-03T10:00:00.000Z',
    prsOpened: 2, prsMerged: 1, prsClosedUnmerged: 0,
    credits: { measured: 14.2, unmeasuredSessions: 0, premiumRequests: 3 },
    medianCreditsPerMergedPr: { value: 11.7, sampleSize: 1 },
    dailyCredits: [], dailyRunsInFlight: [], models: [],
    friction: { usedAllReviewRounds: 1, failedChecks: 1, agentQuestions: 0, planRevisionsRequested: 0, strayChanges: 0, retries: 0 },
  },
};

it('orders by oldest pending wait and discloses external and reconnect requests without changing selection', async () => {
  const first = overview.runs[0]!;
  const pending = first.pendingItems[0]!;
  const older = { ...first, runId: 'older', workItemKey: '19', updatedAt: '2026-12-05T10:00:00Z', pendingItems: [
    pending, { ...pending, id: 'ext', label: 'Question', actionLabel: 'Respond', since: '2026-12-01T10:00:00Z', externalUrl: first.issueUrl },
    { ...pending, id: 'auth', type: 'reconnect', label: 'Access', actionLabel: 'Reconnect' },
  ] };
  const unknown = { ...first, runId: 'unknown', workItemKey: '10', pendingItems: [{ ...pending, since: '' }] };
  const tied = { ...first, runId: 'a-tied', workItemKey: '11' };
  vi.stubGlobal('fetch', async () => Response.json({ ...overview, runs: [unknown, first, tied, older] }));
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
  history.replaceState(null, '', '/runs?sort=waiting');
  instance = mount(RunsPage, { target, props: { read: readRunsPage }, context: shellContext({}) });
  await expect.element(page.getByLabelText('Sort')).toHaveValue('waiting');
  expect([...target.querySelectorAll('a[data-row-primary] .mono')].map((el) => el.textContent)).toEqual(['#19', '#11', '#42', '#10']);
  expect(target.querySelector('tbody tr')?.textContent).toContain('Waiting');
  await page.getByLabelText('Select run #19').click();
  const more = page.getByRole('button', { name: '+2 more' });
  await more.click();
  const ext = page.getByRole('link', { name: /Question.*Respond/ });
  await expect.element(ext).toHaveAttribute('href', first.issueUrl);
  await expect.element(ext).toHaveAttribute('target', '_blank');
  await expect.element(page.getByRole('link', { name: /Access.*Reconnect/ })).toHaveAttribute('href', '/settings/repository');
  await userEvent.keyboard('{Escape}');
  await expect.element(more).toHaveFocus();
  await expect.element(page.getByLabelText('Select run #19')).toBeChecked();
  await page.getByLabelText('Search runs').fill('manifest');
  expect(target.textContent).toMatch(/excludes search and selection/i);
  await page.getByRole('button', { name: 'Copy view link' }).click();
  expect(new URL(write.mock.calls[0]![0]).search).toBe('?sort=waiting');
  expect(location.search).toBe('?sort=waiting');
});

it('offers finished-only search matches but leaves the group closed until explicitly opened', async () => {
  vi.stubGlobal('fetch', async () => Response.json(overview));
  instance = mount(RunsPage, { target, props: { read: readRunsPage }, context: shellContext({}) });
  const query = page.getByLabelText('Search runs');
  await query.fill('category');
  await expect.element(query).toHaveFocus();
  await expect.element(page.getByText('Cache category tree')).not.toBeInTheDocument();
  const show = page.getByRole('button', { name: 'Show 1 finished match' });
  await show.click();
  await expect.element(page.getByRole('link', { name: /Cache category tree/ })).toBeVisible();
  await page.getByRole('button', { name: /Recently finished/ }).click();
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect.element(show).toBeVisible();
});

it('shares only safe facets, removes individual empty-result filters and highlights literal matches', async () => {
  history.replaceState(null, '', '/runs?sort=credits&needs=1');
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
  vi.stubGlobal('fetch', async () => Response.json(overview));
  instance = mount(RunsPage, { target, props: { read: readRunsPage }, context: shellContext({}) });
  await expect.element(page.getByLabelText('Sort')).toHaveValue('credits');
  const search = page.getByLabelText('Search runs');
  await search.fill('manifest');
  expect(target.querySelector('mark')?.textContent).toBe('manifest');
  await page.getByRole('button', { name: 'Copy view link' }).click();
  const url = new URL(write.mock.calls[0]![0]);
  expect(url.searchParams.get('needs')).toBe('1');
  expect(url.searchParams.get('sort')).toBe('credits');
  expect(url.href + location.href).not.toContain('manifest');
  await page.getByRole('button', { name: /^Mirrored/ }).click();
  await page.getByRole('button', { name: 'Remove Mirrored' }).click();
  await expect.element(search).toHaveValue('manifest');
});

it('round-trips scoped facets while keeping search private and allows undo without a fresh request', async () => {
  const facets = 'repo=r1&stage=approve&needs=1&checks=failed&rounds=max&mirrored=1&runtime=byoc&sort=newest&finished=1';
  history.replaceState(null, '', `/runs?${facets}`);
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
  let undo: (() => void) | undefined;
  const fetch = vi.fn(async () => Response.json(overview));
  vi.stubGlobal('fetch', fetch);
  instance = mount(RunsPage, { target, props: { read: readRunsPage }, context: shellContext({
    scope: 'r1', scopeName: 'contoso/catalog-api', pushToast: ({ action }) => { undo = action?.onAction; return 1; },
  }) });
  const search = page.getByLabelText('Search runs');
  await search.fill('private filter');
  await page.getByRole('button', { name: 'Copy view link' }).click();
  const link = new URL(write.mock.calls[0]![0]);
  expect(Object.fromEntries(link.searchParams)).toEqual(Object.fromEntries(new URLSearchParams(facets)));
  await page.getByRole('button', { name: 'Clear filters' }).first().click();
  await expect.element(page.getByText('Validate manifest schema')).toBeVisible();
  undo!();
  await expect.element(search).toHaveValue('private filter');
  for (const name of [/^Remove stage:/, /Remove Needs you/, /Remove Failed checks/, /Remove All review rounds/,
    /Remove Mirrored/, /^Remove search:/, /Remove BYOC/]) {
    await page.getByRole('button', { name }).click();
  }
  await expect.element(page.getByText('Validate manifest schema')).toBeVisible();
  expect(fetch).toHaveBeenCalledOnce();
});

it('selects a visible range, toggles the focused row with X and clears with Escape', async () => {
  const runs = ['42', '43', '44'].map((key) => ({ ...overview.runs[0]!, runId: key, workItemKey: key }));
  vi.stubGlobal('fetch', async () => Response.json({ ...overview, runs }));
  instance = mount(RunsPage, { target, props: { read: readRunsPage }, context: shellContext({}) });
  await page.getByLabelText('Select run #42').click();
  const end = target.querySelector<HTMLInputElement>('[aria-label="Select run #44"]')!;
  end.dispatchEvent(new MouseEvent('click', { shiftKey: true, bubbles: true }));
  await expect.element(page.getByLabelText('Select run #43')).toBeChecked();
  target.querySelector<HTMLAnchorElement>('[data-row-primary]')!.focus();
  await userEvent.keyboard('x');
  await expect.element(page.getByLabelText('Select run #42')).not.toBeChecked();
  await page.getByRole('button', { name: 'Stop runs' }).click();
  await expect.element(page.getByRole('button', { name: 'Confirm stop (2)' })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Cancel' })).toHaveFocus();
  await userEvent.keyboard('{Escape}');
  await expect.element(page.getByRole('button', { name: 'Stop runs' })).toHaveFocus();
  await expect.element(page.getByLabelText('Select run #43')).toBeChecked();
  const primary = target.querySelector<HTMLAnchorElement>('[data-row-primary]')!;
  primary.focus();
  primary.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', code: 'KeyX', repeat: true, bubbles: true }));
  await expect.element(page.getByLabelText('Select run #42')).not.toBeChecked();
  await userEvent.keyboard('{Escape}');
  await expect.element(page.getByRole('region', { name: 'Bulk run actions' })).not.toBeInTheDocument();
});

const button = (name: string) => page.getByRole('button', { name, exact: true });

function stopQueue(...keys: string[]) {
  const data: RunsOverview = structuredClone({
    ...overview,
    runs: keys.map((workItemKey) => ({ ...overview.runs[0]!, runId: `run-${workItemKey}`, workItemKey })),
  });
  const writes: string[] = [];
  const read = vi.fn(async () => Response.json(data));
  const csrf = vi.fn(async () => Response.json({ csrfToken: 'fixture' }));
  const submit = vi.fn(async () => Response.json({ operationId: 'op-1' }, { status: 202 }));
  vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
    if (path === '/api/auth/csrf') return csrf();
    if (init?.method === 'POST') {
      writes.push(`${init.method} ${path}`);
      return submit();
    }
    return read();
  });
  return { data, writes, read, csrf, submit };
}

async function reviewSelection(...keys: string[]) {
  for (const key of keys) await page.getByLabelText(`Select run #${key}`).click();
  await button('Stop runs').click();
}

it('reports per-run stop acceptance, refusal, lost replies and skipped work without replaying a batch', async () => {
  const { data, submit, writes } = stopQueue('42', '43', '44', '45');
  const second = Promise.withResolvers<Response>();
  const third = Promise.withResolvers<Response>();
  submit.mockResolvedValueOnce(Response.json({ operationId: 'first' }, { status: 202 }))
    .mockReturnValueOnce(second.promise).mockReturnValueOnce(third.promise);
  instance = mount(RunsPage, { target, props: { read: readRunsPage }, context: shellContext({}) });
  await reviewSelection('42', '43', '44', '45');
  await button('Confirm stop (4)').click();
  await expect.poll(() => writes.length).toBe(2);
  expect(target.textContent).toContain('1 of 4');
  second.resolve(Response.json({ code: 'ACTION_UNAVAILABLE' }, { status: 409 }));
  await expect.poll(() => writes.length).toBe(3);
  data.runs[3]!.state = 'stopping';
  await button('Refresh').click();
  await expect.element(page.getByLabelText('Select run #45')).toBeDisabled();
  third.reject(new TypeError('Connection lost'));
  const results = page.getByRole('region', { name: 'Stop requests' });
  await expect.element(results).toMatchTextContent('4 of 4');
  for (const [id, outcome] of [['42', 'Accepted'], ['43', 'Refused'], ['44', 'Unconfirmed'], ['45', 'Not sent']]) {
    const link = results.getByRole('link', { name: new RegExp(`#${id}`) });
    await expect.element(link).toHaveAttribute('href', `/runs/run-${id}`);
    expect(link.element().closest('li')?.textContent).toContain(outcome);
  }
  await expect.element(page.getByLabelText('Select run #42')).not.toBeChecked();
  await expect.element(page.getByLabelText('Select run #44')).not.toBeChecked();
  await button('Refresh').click();
  expect(writes).toHaveLength(3);
  data.unchecked.push(data.repositories.shift()!);
  data.runs = [];
  await button('Refresh').click();
  await expect.element(results).not.toBeInTheDocument();
});

it('does not submit a stop after CSRF fails or report an ambiguous receipt as accepted', async () => {
  const { submit, csrf, writes } = stopQueue('42', '43');
  csrf.mockRejectedValueOnce(new TypeError('No reply'));
  submit.mockResolvedValueOnce(Response.json({}, { status: 202 }));
  instance = mount(RunsPage, { target, props: { read: readRunsPage }, context: shellContext({}) });
  await reviewSelection('42', '43');
  await button('Confirm stop (2)').click();
  const results = page.getByRole('region', { name: 'Stop requests' });
  await expect.element(results).toMatchTextContent(/Not sent.*Unconfirmed/);
  expect(writes).toEqual(['POST /api/runs/run-43/stop']);
});

it.each(['access', 'scope'])('requires a successful overview read before bulk review after %s changes', async (change) => {
  const { data, read, writes, csrf } = stopQueue('42');
  const access = fromStore(writable(0));
  const scope = fromStore(writable<string | null>(null));
  const context = shellContext({});
  Object.defineProperty([...context.values()][0], 'accessVersion', { get: () => access.current });
  Object.defineProperty([...context.values()][0], 'scope', { get: () => scope.current });
  instance = mount(RunsPage, { target, props: { read: readRunsPage }, context });
  await page.getByLabelText('Select run #42').click();
  const stop = button('Stop runs');
  const confirm = button('Confirm stop (1)');
  const refresh = Promise.withResolvers<Response>();
  read.mockReturnValueOnce(refresh.promise);
  if (change === 'access') access.current++;
  else scope.current = 'r1';
  await new Promise(requestAnimationFrame);
  (stop.element() as HTMLButtonElement).click();
  await new Promise(requestAnimationFrame);
  if (confirm.query()) await confirm.click();
  expect(writes).toEqual([]);
  expect(csrf).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledTimes(2);
  await expect.element(stop).toBeDisabled();
  await expect.element(confirm).not.toBeInTheDocument();

  refresh.resolve(Response.json(data));
  await stop.click();
  await confirm.click();
  await expect.poll(() => writes).toEqual(['POST /api/runs/run-42/stop']);
});

it('hidden selections are named and mirrored targets invalidate consent', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const { data, writes } = stopQueue('42', '43', '44');
  instance = mount(RunsPage, { target, props: { read: readRunsPage }, context: shellContext({}) });
  for (const key of ['42', '43', '44']) await page.getByLabelText(`Select run #${key}`).click();
  await page.getByLabelText('Search runs').fill('#42');
  await button('Stop runs').click();
  await expect.element(page.getByText('1 visible, 2 hidden by filters', { exact: true })).toBeVisible();
  const list = page.getByRole('list', { name: 'Review stop targets' });
  await expect.element(list).toBeVisible();
  const rows = list.element().querySelectorAll('li');
  expect(rows).toHaveLength(3);
  expect(rows[0]!.textContent).toMatch(/contoso\/catalog-api #42.*Attempt run-42.*Visible/);
  expect(rows[1]!.textContent).toMatch(/contoso\/catalog-api #43.*Attempt run-43.*Hidden by filters/);
  expect(rows[2]!.textContent).toMatch(/contoso\/catalog-api #44.*Attempt run-44.*Hidden by filters/);
  await expect.element(button('Cancel')).toHaveFocus();

  data.runs[1]!.ownership = { syncMode: 'mirrored', deviceId: 'remote', deviceName: null, epoch: 2 };
  await vi.advanceTimersByTimeAsync(30_000);
  await expect.element(list).not.toBeInTheDocument();
  await expect.element(page.getByText(/Review the selection again/)).toBeVisible();
  expect(writes).toEqual([]);
  await button('Stop runs').click();
  await expect.element(page.getByText('1 visible, 1 hidden by filters', { exact: true })).toBeVisible();
  await button('Keep visible only').click();
  await expect.element(button('Stop runs')).toHaveFocus();
  await button('Stop runs').click();
  await button('Confirm stop (1)').click();
  await expect.element(page.getByRole('region', { name: 'Stop requests' })).toMatchTextContent(/1 of 1.*Accepted/);
  expect(writes).toHaveLength(1);
  expect(writes).toEqual(['POST /api/runs/run-42/stop']);
});

it('resets the range anchor and disables newly ineligible rows even while rendering is held', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const { data, writes } = stopQueue('42', '43', '44', '45');
  instance = mount(RunsPage, { target, props: { read: readRunsPage }, context: shellContext({}) });
  await page.getByLabelText('Select run #42').click();
  await page.getByLabelText('Select run #44').click();
  const search = page.getByLabelText('Search runs');
  await search.fill('#42');
  await button('Stop runs').click();
  await button('Keep visible only').click();
  await search.fill('');
  const end = page.getByLabelText('Select run #45');
  end.element().dispatchEvent(new MouseEvent('click', { shiftKey: true, bubbles: true }));
  await expect.element(end).toBeChecked();
  await expect.element(page.getByLabelText('Select run #44')).not.toBeChecked();

  target.querySelector('.group-sheet')!.dispatchEvent(new PointerEvent('pointerenter'));
  data.runs[1]!.state = 'stopping';
  await vi.advanceTimersByTimeAsync(30_000);
  await expect.element(button('Apply updates')).toBeVisible();
  await expect.element(page.getByLabelText('Select run #43')).toBeDisabled();
  await button('Stop runs').click();
  await expect.element(button('Confirm stop (2)')).toBeVisible();
  data.unchecked = data.repositories;
  data.repositories = [];
  await vi.advanceTimersByTimeAsync(30_000);
  await expect.element(page.getByRole('region', { name: 'Bulk run actions' })).not.toBeInTheDocument();
  await expect.element(end).toBeDisabled();
  expect(writes).toEqual([]);
});

it('rechecks every outstanding ownership epoch after deferred CSRF while the queue is held', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const { data, writes, csrf } = stopQueue('42', '43');
  data.runs[1]!.ownership = { syncMode: 'owned', deviceId: 'local', deviceName: null, epoch: 1 };
  const token = Promise.withResolvers<Response>();
  csrf.mockReturnValueOnce(token.promise);
  instance = mount(RunsPage, { target, props: { read: readRunsPage }, context: shellContext({}) });
  await reviewSelection('42', '43');
  await button('Confirm stop (2)').click();
  expect(csrf).toHaveBeenCalledOnce();
  data.runs[1]!.ownership.epoch++;
  await vi.advanceTimersByTimeAsync(30_000);
  await expect.element(button('Apply updates')).toBeVisible();
  token.resolve(Response.json({ csrfToken: 'fixture' }));
  await expect.element(page.getByText('Stopping…')).not.toBeInTheDocument();
  expect(writes).toEqual([]);
  await expect.element(page.getByText(/Review the selection again/)).toBeVisible();
});

it('serializes the reviewed attempts and checks the next device before requesting CSRF', async () => {
  const { data, writes, csrf, submit } = stopQueue('42', '43', '44');
  const first = Promise.withResolvers<Response>();
  const second = Promise.withResolvers<Response>();
  submit.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const last = data.runs[2]!;
  last.ownership = { syncMode: 'owned', deviceId: 'local', deviceName: null, epoch: 1 };
  instance = mount(RunsPage, { target, props: { read: readRunsPage }, context: shellContext({}) });
  await reviewSelection('42', '43', '44');
  await button('Confirm stop (3)').click();
  expect(writes).toEqual(['POST /api/runs/run-42/stop']);

  Object.assign(data.runs[0]!, { state: 'stopping', title: 'Already stopping' });
  data.runs.reverse();
  await button('Refresh').click();
  await expect.element(page.getByText('Already stopping')).toBeVisible();
  first.resolve(Response.json({ operationId: 'first' }, { status: 202 }));
  await expect.poll(() => writes).toEqual(['POST /api/runs/run-42/stop', 'POST /api/runs/run-43/stop']);

  last.ownership.deviceId = 'other';
  last.title = 'Transferred';
  await button('Refresh').click();
  await expect.element(page.getByText('Transferred')).toBeVisible();
  second.resolve(Response.json({ operationId: 'second' }, { status: 202 }));
  await expect.element(page.getByText('Stopping…')).not.toBeInTheDocument();
  expect(csrf).toHaveBeenCalledTimes(2);
  expect(writes).toEqual(['POST /api/runs/run-42/stop', 'POST /api/runs/run-43/stop']);
  await expect.element(page.getByText(/Review the selection again/)).toBeVisible();
});

it('does not continue across repositories when a reviewed connection loses access after dispatch', async () => {
  const { data, writes, csrf, submit } = stopQueue('42', '43');
  data.repositories.push({ id: 'r2', connectionId: 'c2', name: 'contoso/site', provider: 'github' });
  Object.assign(data.runs[1]!, { repoId: 'r2', connectionId: 'c2', repoName: 'contoso/site' });
  const first = Promise.withResolvers<Response>();
  submit.mockReturnValueOnce(first.promise);
  instance = mount(RunsPage, { target, props: { read: readRunsPage }, context: shellContext({}) });
  await reviewSelection('42', '43');
  await button('Confirm stop (2)').click();
  expect(writes).toEqual(['POST /api/runs/run-42/stop']);
  data.unchecked.push(data.repositories.shift()!);
  data.runs.shift();
  await button('Refresh').click();
  await expect.element(page.getByLabelText('Select run #42')).not.toBeInTheDocument();
  first.resolve(Response.json({ operationId: 'first' }, { status: 202 }));
  await expect.element(page.getByText('Stopping…')).not.toBeInTheDocument();
  expect(csrf).toHaveBeenCalledOnce();
  expect(writes).toEqual(['POST /api/runs/run-42/stop']);
  await expect.element(page.getByText(/Review the selection again/)).toBeVisible();
});

it.each(['before confirmation', 'during CSRF', 'during the first stop'])(
  'drops the selection and sends no further requests if repository access retires %s',
  async (when) => {
    const { writes, csrf, submit } = stopQueue('42', '43');
    const pending = Promise.withResolvers<Response>();
    if (when === 'during CSRF') csrf.mockReturnValueOnce(pending.promise);
    if (when === 'during the first stop') submit.mockReturnValueOnce(pending.promise);
    const drafts = createDrafts();
    instance = mount(RunsPage, { target, props: { read: readRunsPage }, context: shellContext({ drafts }) });
    await reviewSelection('42', '43');
    if (when === 'before confirmation') drafts.retireConnection('c1');
    await button('Confirm stop (2)').click();
    if (when !== 'before confirmation') {
      drafts.retireConnection('c1');
      pending.resolve(when === 'during CSRF' ? Response.json({ csrfToken: 'fixture' })
        : Response.json({ operationId: 'first' }, { status: 202 }));
    }
    await expect.element(page.getByText('Stopping…')).not.toBeInTheDocument();
    expect(writes).toEqual(when === 'during the first stop' ? ['POST /api/runs/run-42/stop'] : []);
    await expect.element(page.getByText(/Review the selection again/)).toBeVisible();
    await expect.element(page.getByRole('region', { name: 'Bulk run actions' })).not.toBeInTheDocument();
  },
);

it('does not refresh a replacement view or start a second stop after unmount', async () => {
  const { writes, csrf, submit } = stopQueue('42', '43');
  const first = Promise.withResolvers<Response>();
  submit.mockReturnValueOnce(first.promise);
  const refreshSummary = vi.fn();
  instance = mount(RunsPage, { target, props: { read: readRunsPage }, context: shellContext({ refreshSummary }) });
  await reviewSelection('42', '43');
  await button('Confirm stop (2)').click();
  expect(writes).toEqual(['POST /api/runs/run-42/stop']);
  await unmount(instance);
  instance = mount(RunsPage, { target, props: { read: readRunsPage }, context: shellContext({}) });
  first.resolve(Response.json({ operationId: 'first' }, { status: 202 }));
  await expect.element(page.getByLabelText('Select run #42')).not.toBeChecked();
  await new Promise(requestAnimationFrame);
  expect(csrf).toHaveBeenCalledOnce();
  expect(refreshSummary).not.toHaveBeenCalled();
  expect(writes).toHaveLength(1);
});

it.each([401, 403])('halts dispatch on an observed %s rather than continuing under stale access', async (status) => {
  const { writes, csrf, submit } = stopQueue('42', '43');
  (status === 401 ? csrf : submit).mockResolvedValueOnce(new Response(null, { status }));
  instance = mount(RunsPage, { target, props: { read: readRunsPage }, context: shellContext({}) });
  await reviewSelection('42', '43');
  await button('Confirm stop (2)').click();
  await expect.element(page.getByText('Stopping…')).not.toBeInTheDocument();
  expect(csrf).toHaveBeenCalledOnce();
  expect(writes).toEqual(status === 401 ? [] : ['POST /api/runs/run-42/stop']);
  await expect.element(page.getByRole('region', { name: 'Bulk run actions' })).not.toBeInTheDocument();
  await expect.element(page.getByText(status === 401 ? 'Sign in to supervise your runs' : /Review the selection again/)).toBeVisible();
});

it('keeps shell dialogs separate and cancels a same-target scope change without stealing focus', async () => {
  history.replaceState(null, '', '/runs?repo=r1');
  const writes: string[] = [];
  vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
    if (path === '/api/me') return Response.json({ user: { id: 'u1', displayName: 'Owner', avatarUrl: null }, accounts: [] });
    if (path === '/api/connections' || path === '/api/access-checks') return Response.json({ items: [{
      id: 'c1', repoId: 'r1', name: 'contoso/catalog-api', repositoryUrl: 'https://github.com/contoso/catalog-api',
      provider: 'github', accountLabel: 'owner', state: 'connected', access: 'checked', host: 'github.com',
    }] });
    if (path === '/api/auth/csrf') return Response.json({ csrfToken: 'fixture' });
    if (path === '/api/run-pulse') return Response.json(pulseFixture(overview));
    if (path === '/api/runs?range=30d') return Response.json(overview);
    if (init?.method === 'POST') writes.push(`${init.method} ${path}`);
    return new Response(null, { status: 404 });
  });
  instance = mount(AppShell, { target });
  try {
    await reviewSelection('42');
    await expect.element(button('Cancel')).toHaveFocus();
    await userEvent.keyboard('{Control>}k{/Control}');
    await expect.element(page.getByRole('dialog', { name: 'Command palette' })).toBeVisible();
    await userEvent.keyboard('{Escape}');
    await button('Cancel').click();
    await expect.element(button('Stop runs')).toHaveFocus();
    await button('Stop runs').click();
    await button('contoso/catalog-api').click();
    await page.getByRole('dialog', { name: 'Repository scope' }).getByRole('button', { name: 'All repositories' }).click();
    await expect.element(button('Confirm stop (1)')).not.toBeInTheDocument();
    await expect.element(page.getByText(/Review the selection again/)).toBeVisible();
    await expect.element(button('All repositories')).toHaveFocus();
    expect(writes).toEqual([]);
  } finally {
    sessionStorage.removeItem('factory.scope');
  }
});

it('describes the stop at Cancel and keeps long, otherwise identical attempts keyboard-readable', async () => {
  await page.viewport(1080, 720);
  const { data, writes } = stopQueue(...Array.from({ length: 12 }, (_, i) => String(i + 1)));
  for (const run of data.runs) {
    run.workItemKey = '42';
    run.runId = `${'same-prefix-'.repeat(6)}${run.runId}`;
  }
  instance = mount(RunsPage, { target, props: { read: readRunsPage }, context: shellContext({}) });
  const checks = page.getByLabelText('Select run #42');
  await checks.first().click();
  checks.last().element().dispatchEvent(new MouseEvent('click', { shiftKey: true, bubbles: true }));
  await page.getByLabelText('Search runs').fill('no matches');
  await button('Stop runs').click();
  await expect.element(button('Cancel')).toHaveAccessibleDescription(/0 visible, 12 hidden by filters.*Stop 12 runs\?/);
  await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
  const list = page.getByRole('list', { name: 'Review stop targets' });
  await expect.element(list).toHaveFocus();
  expect(list.element().querySelectorAll('li')).toHaveLength(12);
  expect(list.element().lastElementChild?.textContent).toContain('run-12');
  await userEvent.keyboard('{End}');
  await expect.poll(() => list.element().scrollTop).toBeGreaterThan(0);
  for (const [width, height, zoom] of [[1440, 900, 1], [616, 720, 1], [390, 844, 1], [320, 640, 1], [1080, 720, 2]] as const) {
    await page.viewport(width, height);
    target.style.zoom = String(zoom);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(innerWidth);
    expect(list.element().scrollWidth).toBeLessThanOrEqual(list.element().clientWidth);
  }
  await button('Keep visible only').click();
  await expect.element(button('Refresh')).toHaveFocus();
  await expect.element(page.getByRole('region', { name: 'Bulk run actions' })).not.toBeInTheDocument();
  expect(writes).toEqual([]);
});

it('selects the focused run with Option+X in Require Alt mode even when the typed character changes', async () => {
  const saved = localStorage.getItem(shortcutStorageKey);
  const previous = shortcuts.mode;
  try {
    shortcuts.set('modifier');
    vi.stubGlobal('fetch', async () => Response.json(overview));
    instance = mount(RunsPage, { target, props: { read: readRunsPage }, context: shellContext({}) });
    const selection = page.getByLabelText('Select run #42');
    await expect.element(selection).toBeVisible();
    const primary = target.querySelector<HTMLAnchorElement>('[data-row-primary]')!;
    primary.focus();
    await userEvent.keyboard('x');
    await expect.element(selection).not.toBeChecked();
    const optionX = new KeyboardEvent('keydown', { key: '\u2248', code: 'KeyX', altKey: true, bubbles: true, cancelable: true });
    primary.dispatchEvent(optionX);
    expect(optionX.defaultPrevented).toBe(true);
    await expect.element(selection).toBeChecked();
  } finally {
    shortcuts.set(previous);
    if (saved === null) localStorage.removeItem(shortcutStorageKey);
  }
});

it('filters by BYOC and keeps recorded checks separate from live PR state on retry', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const run = { ...overview.runs[0]!, runId: 'runner', workItemKey: '58', workMode: 'byoc', title: 'Build on runner',
    pieces: ['failed', 'pending', 'awaiting_approval', 'passed'].map((checks, i) => ({
      ...overview.runs[1]!.pieces[0], id: `part-${i}`, ordinal: i + 1, checks,
      checkCounts: i === 0 ? null : { passed: 1, total: 3 },
    })) };
  let failed = false;
  vi.stubGlobal('fetch', async () => failed ? new Response(null, { status: 503 }) : Response.json({ ...overview, runs: [...overview.runs, run] }));
  instance = mount(RunsPage, { target, props: { read: readRunsPage }, context: shellContext({}) });
  await page.getByRole('button', { name: /^BYOC/ }).click();
  await expect.element(page.getByText('Validate manifest schema')).not.toBeInTheDocument();
  const checks = page.getByText(/^Checks /).first();
  await expect.element(checks).toHaveAccessibleDescription(/No count reported.*Failed.*1\/3 passed.*Pending.*Awaiting approval/s);
  failed = true;
  await vi.advanceTimersByTimeAsync(30_000);
  await expect.element(page.getByRole('alert')).toBeVisible();
  await expect.element(page.getByText('Build on runner')).toBeVisible();
  failed = false;
  await page.getByRole('button', { name: 'Retry' }).click();
  await expect.element(page.getByRole('alert')).not.toBeInTheDocument();
  await expect.element(page.getByRole('button', { name: /^BYOC/ })).toHaveAttribute('aria-pressed', 'true');
});

it('holds polling updates as keyboard focus crosses run groups until focus leaves the queue', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  let title = 'In progress';
  vi.stubGlobal('fetch', async () => Response.json({ ...overview, runs: [overview.runs[0],
    { ...overview.runs[0]!, runId: 'second', workItemKey: '43', pendingItems: [], state: 'working', stage: 'build', title },
  ] }));
  instance = mount(RunsPage, { target, props: { read: readRunsPage }, context: shellContext({}) });
  await expect.element(page.getByText('In progress')).toBeVisible();
  await userEvent.keyboard('{Tab}');
  const [first, second] = target.querySelectorAll<HTMLAnchorElement>('[data-row-primary]');
  first!.focus();
  second!.focus();
  expect(second!.matches(':focus-visible')).toBe(true);
  title = 'Updated work';
  await vi.advanceTimersByTimeAsync(30_000);
  await expect.element(page.getByRole('button', { name: 'Apply updates' })).toBeVisible();
  expect(second!.textContent).toContain('In progress');
  second!.blur();
  await expect.element(page.getByText('Updated work')).toBeVisible();
});

it('keeps a hovered group stable when another group unmounts and releases updates on exit', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  let title = 'Original';
  const other = { ...overview.runs[0]!, runId: 'other', workItemKey: '43', state: 'working', stage: 'build', pendingItems: [] };
  vi.stubGlobal('fetch', async () => Response.json({ ...overview, runs: [{ ...overview.runs[0]!, title }, other] }));
  instance = mount(RunsPage, { target, props: { read: readRunsPage }, context: shellContext({}) });
  await expect.element(page.getByText('Original')).toBeVisible();
  expect(target.querySelectorAll('.group-sheet')).toHaveLength(2);
  const sheet = target.querySelector('.group-sheet')!;
  sheet.dispatchEvent(new PointerEvent('pointerenter'));
  await page.getByLabelText('Search runs').fill('#42');
  expect(target.querySelectorAll('.group-sheet')).toHaveLength(1);
  title = 'Updated run';
  await vi.advanceTimersByTimeAsync(30_000);
  await expect.element(page.getByRole('button', { name: 'Apply updates' })).toBeVisible();
  expect(sheet.textContent).toContain('Original');
  sheet.dispatchEvent(new PointerEvent('pointerleave'));
  await expect.element(page.getByText('Updated run')).toBeVisible();
});

it('keeps the action and aligned stages in a laptop workspace without assigning a stage to a hold', async () => {
  await page.viewport(1080, 720);
  target.style.width = '838px';
  const current = overview.runs[0]!;
  vi.stubGlobal('fetch', async () => Response.json({ ...overview, runs: [
    { ...current, title: 'Inspect ' + 'long-title-'.repeat(12) },
    { ...current, runId: 'held', workItemKey: '99', stage: 'held', pendingItems: [] },
  ] }));
  instance = mount(RunsPage, { target, props: { read: readRunsPage }, context: shellContext({}) });
  const action = page.getByRole('link', { name: 'Review plan' });
  await expect.element(action).toBeVisible();
  expect(action.element().getBoundingClientRect().right).toBeLessThanOrEqual(target.getBoundingClientRect().right);
  for (const wrap of target.querySelectorAll('.table-wrap')) expect(wrap.scrollWidth).toBe(wrap.clientWidth);
  await expect.element(page.getByRole('img', { name: 'Current stage: Approve' })).toBeVisible();
  await expect.element(page.getByText('Held', { exact: true }).last()).toBeVisible();
  expect(target.querySelectorAll('[aria-current="step"]')).toHaveLength(1);
});

it('restores the queue through its shell entry key without writing the search to history', async () => {
  vi.stubGlobal('fetch', async () => Response.json(overview));
  const entry = { queue: 'opaque' };
  const context = shellContext({ entry });
  instance = mount(RunsPage, { target, props: { read: readRunsPage }, context });
  const search = page.getByLabelText('Search runs');
  await search.fill('manifest');
  target.addEventListener('click', (event) => event.preventDefault(), { once: true });
  await page.getByRole('link', { name: /Validate manifest schema/ }).click();
  await unmount(instance);
  history.replaceState(null, '', '/runs');
  instance = mount(RunsPage, { target, props: { read: readRunsPage }, context });
  await expect.element(search).toHaveValue('manifest');
  expect(JSON.stringify([entry, history.state])).not.toContain('manifest');
});

it('keeps queue bookmarks independent across repository switches and clears unrelated bulk targets', async () => {
  await page.viewport(1080, 720);
  history.replaceState(null, '', '/runs?repo=r1');
  const first = overview.runs[0]!;
  const second = { ...first, runId: 'run-2', repoId: 'r2', connectionId: 'c2', workItemKey: '82', title: 'Check package' };
  const repositories: RunsOverview['repositories'] = [...overview.repositories, { id: 'r2', connectionId: 'c2', name: 'contoso/site', provider: 'github' }];
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/me') return Response.json({ user: { id: 'u1', displayName: 'Owner', avatarUrl: null }, accounts: [] });
    if (url === '/api/connections') return Response.json({ items: repositories.map((repo) => ({
      ...repo, id: repo.connectionId, repoId: repo.id, repositoryUrl: `https://github.com/${repo.name}`,
      accountLabel: 'owner', state: 'connected', access: 'checked', host: 'github.com',
    })) });
    if (url === '/api/run-pulse') return Response.json(pulseFixture({ repositories, runs: [first, second] }));
    if (url === '/api/runs?range=30d') return Response.json({ ...overview, repositories, runs: [first, second] });
    return new Response(null, { status: 404 });
  });
  instance = mount(AppShell, { target });
  const search = page.getByLabelText('Search runs');
  const title = page.getByRole('link', { name: /Validate manifest schema/ });
  await search.fill('manifest');
  await page.getByLabelText('Select run #42').click();
  await title.click();
  await expect.poll(() => location.pathname).toBe('/runs/run-1');
  history.back();
  await expect.element(title).toHaveFocus();
  await expect.element(page.getByLabelText('Select run #42')).toBeChecked();
  await page.getByRole('button', { name: 'contoso/catalog-api' }).click();
  await page.getByRole('button', { name: 'contoso/site · GitHub' }).click();
  await search.fill('package');
  await expect.element(page.getByRole('region', { name: 'Bulk run actions' })).not.toBeInTheDocument();
  const action = page.getByRole('link', { name: 'Review plan' });
  await action.click();
  await expect.poll(() => location.pathname).toBe('/runs/run-2');
  history.back();
  await expect.element(action).toHaveFocus();
  await expect.element(search).toHaveValue('package');
  history.back();
  await expect.poll(() => location.search).toBe('?repo=r1');
  await expect.element(search).toHaveValue('manifest');
  await expect.element(title).toHaveFocus();
  sessionStorage.removeItem('factory.scope');
});

it('groups runs, filters by search/facets/stages, toggles recently finished, and supports bulk stop', async () => {
  const posts: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.endsWith('/stop') && init?.method === 'POST') {
      posts.push(url);
      return Response.json({ operationId: 'op-1' }, { status: 202 });
    }
    return Response.json(overview);
  }));
  const refreshSummary = vi.fn();
  instance = mount(RunsPage, { target, props: { read: readRunsPage }, context: shellContext({ refreshSummary }) });

  await expect.element(page.getByText('Validate manifest schema')).toBeVisible();
  await expect.element(page.getByRole('link', { name: 'Review plan' })).toHaveAttribute('href', '/runs/run-1#pending-plan');

  // Expand Recently finished
  await page.getByRole('button', { name: /Recently finished/ }).click();
  await expect.element(page.getByText('Cache category tree')).toBeVisible();

  // Filter by search, facets, stages, sort, and clear
  await page.getByPlaceholder('Filter by #issue, title, or repository…').fill('manifest');
  await expect.element(page.getByText('Validate manifest schema')).toBeVisible();
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await page.getByRole('button', { name: /Needs you/ }).click();
  await page.getByRole('button', { name: /Failed checks/ }).click();
  await page.getByRole('button', { name: /All review rounds/ }).click();
  await expect.element(page.getByText('No runs match these filters')).toBeVisible();
  await page.getByRole('button', { name: 'Clear filters' }).first().click();
  await page.getByRole('button', { name: /Approve/ }).click();
  await page.getByRole('button', { name: /All active/ }).click();
  await page.getByLabelText('Sort').selectOptions('updated');
  await page.getByLabelText('Sort').selectOptions('credits');
  await page.getByLabelText('Sort').selectOptions('newest');
  await page.getByLabelText('Sort').selectOptions('progress');

  // Select then deselect, then bulk stop with a failure
  const box = page.getByRole('checkbox', { name: 'Select run #42' });
  await box.click();
  await box.click();
  await box.click();
  await page.getByRole('button', { name: 'Clear' }).click();
  await box.click();
  await page.getByRole('button', { name: 'Stop runs' }).click();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: 'Stop runs' }).click();
  await page.getByRole('button', { name: 'Confirm stop (1)' }).click();
  await vi.waitFor(() => expect(posts).toEqual(['/api/runs/run-1/stop']));
  await vi.waitFor(() => expect(refreshSummary).toHaveBeenCalled());
});

it('groups automatic conflict resolution with working runs', async () => {
  const resolving = {
    ...overview.runs[0]!,
    runId: 'run-resolving',
    workItemKey: '99',
    title: 'Resolve merge conflicts',
    state: 'resolving_conflicts' as const,
    stage: 'resolve_conflicts' as const,
    pendingItems: [],
    conflictStage: {
      outcome: 'running' as const, attempts: 1, maxAttempts: 3,
      expectedBaseSha: 'base', expectedHeadSha: 'head',
      startedAt: '2026-12-03T10:00:00.000Z', deadlineAt: '2026-12-03T10:30:00.000Z', problemCode: null,
    },
  };
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ...overview, runs: [resolving] })));
  instance = mount(RunsPage, { target, props: { read: readRunsPage }, context: shellContext({}) });

  await expect.element(page.getByText('Resolve merge conflicts')).toBeVisible();
  const section = target.querySelector<HTMLAnchorElement>('a[href="/runs/run-resolving"]')?.closest('section');
  expect(section?.querySelector('h2')?.textContent).toBe('Working');
});

it('shows only pulse links still waiting in the latest Runs read, even when the outside count stays the same', async () => {
  const pulse = createShellPulse();
  const waiting = overview.runs[0]!;
  const local = { ...waiting, repoId: 'r2', connectionId: 'c2', repoName: 'shop', runId: 'local', title: 'Check taxes' };
  const data: RunsOverview = {
    ...overview, repositories: [...overview.repositories, { id: 'r2', connectionId: 'c2', name: 'shop', provider: 'github' }],
    unchecked: [{ id: 'r3', connectionId: 'c3', name: 'other', provider: 'github' }], runs: [waiting, local],
    summary: { ...overview.summary, runsInFlight: 2, needsYouRuns: 2 },
  };
  pulse.recordPulse(pulseFixture(data));
  vi.stubGlobal('fetch', async () => Response.json(data));
  try {
    instance = mount(RunsPage, { target, props: { read: readRunsPage }, context: shellContext({ scope: 'r2', scopeName: 'shop', pulse }) });
    await page.getByRole('button', { name: 'Elsewhere' }).click();
    const list = page.getByRole('list', { name: 'Waiting runs in other repositories' });
    await expect.element(list.getByRole('link')).toHaveAttribute('href', '/runs/run-1#pending-plan');
    await expect.element(page.getByText('Only checked repositories are included.')).toBeVisible();
    await expect.element(page.getByRole('button', { name: /^All active 1/ })).toBeVisible();
    data.runs = [local, { ...waiting, runId: 'replacement', title: 'New work' }];
    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
    await expect.element(page.getByText('Run links unavailable.')).toBeVisible();
    await expect.element(page.getByRole('link', { name: /Validate manifest schema/ })).not.toBeInTheDocument();
    await expect.element(page.getByText('1 more run needs you in other repositories.')).toBeVisible();
  } finally { pulse.dispose(); }
});

it('renders empty state, external pending actions, action buttons, +N more, ready/working/waiting groups, and cross-scope notices', async () => {
  const multi: RunsOverview = {
    ...overview,
    unchecked: [{ id: 'ru', connectionId: 'cu', name: 'contoso/unchecked', provider: 'github' }],
    repositories: [
      { id: 'r1', connectionId: 'c1', name: 'contoso/catalog-api', provider: 'github' },
      { id: 'r2', connectionId: 'c2', name: 'contoso/web-portal', provider: 'github' },
    ],
    runs: [
      {
        ...overview.runs[0]!,
        usage: { measured: null, unmeasuredSessions: 1, premiumRequests: null },
        pendingItems: [
          {
            id: 'q1', kind: 'decision', type: 'question', label: 'Question', detail: 'Copilot · piece 1',
            pieceId: 'p1', pieceOrdinal: 1, since: '2026-12-03T09:00:00.000Z', actionLabel: 'Open in GitHub',
            externalUrl: 'https://github.com/contoso/catalog-api/pull/71',
          },
          overview.runs[0]!.pendingItems[0]!,
        ],
      },
      {
        ...overview.runs[0]!, runId: 'run-act', repoId: 'r2', repoName: 'contoso/web-portal', workItemKey: '80',
        hasFailedChecks: false,
        pendingItems: [{
          id: 'rc', kind: 'action', type: 'recheck', label: 'Recovery', detail: 'Unconfirmed',
          pieceId: null, pieceOrdinal: null, since: '2026-12-03T09:30:00.000Z', actionLabel: 'Recheck', externalUrl: null,
        }],
      },
      { ...overview.runs[1]!, runId: 'run-ready', repoId: 'r2', repoName: 'contoso/web-portal', workItemKey: '82', state: 'ready_for_review', stage: 'merge' },
      {
        ...overview.runs[1]!, runId: 'run-resolved', repoId: 'r2', repoName: 'contoso/web-portal', workItemKey: '86',
        state: 'ready_for_review', stage: 'merge', conflictStage: {
          outcome: 'resolved', attempts: 1, maxAttempts: 3, expectedBaseSha: 'base', expectedHeadSha: 'head',
          startedAt: '2026-12-03T10:00:00.000Z', deadlineAt: '2026-12-03T10:30:00.000Z', problemCode: null,
        },
        pendingItems: [{
          id: 'merge', kind: 'decision', type: 'merge_ready', label: 'Ready to merge', detail: 'PR #88',
          pieceId: null, pieceOrdinal: null, since: '2026-12-03T10:30:00.000Z',
          actionLabel: 'Review & merge', externalUrl: null,
        }],
      },
      { ...overview.runs[1]!, runId: 'run-work', repoId: 'r2', repoName: 'contoso/web-portal', workItemKey: '83', state: 'working', stage: 'build', pull: null },
      { ...overview.runs[1]!, runId: 'run-wait', repoId: 'r2', repoName: 'contoso/web-portal', workItemKey: '84', state: 'stopping', stage: 'held', pieces: [], usage: { measured: null, unmeasuredSessions: 1, premiumRequests: null } },
      { ...overview.runs[1]!, runId: 'run-done2', repoId: 'r2', repoName: 'contoso/web-portal', workItemKey: '85', state: 'stopped', stage: 'done', pull: null },
    ],
  };
  const setScope = vi.fn();
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.endsWith('/stop') && init?.method === 'POST') return new Response(null, { status: 503 });
    return Response.json(multi);
  }));
  // First render unscoped to verify external pending link + "+1 more" + failedChecks filtering + null credits sort + coverage check
  const checkAccess = vi.fn(async () => {});
  instance = mount(RunsPage, { target, props: { read: readRunsPage }, context: shellContext({ checkAccess }) });
  await expect.element(page.getByText('+1 more')).toBeVisible();
  await expect.element(page.getByText('Ready to merge · Conflicts resolved', { exact: true })).toBeVisible();
  await expect.element(page.getByRole('link', { name: 'Open in GitHub' })).toBeVisible();
  await page.getByRole('button', { name: 'Check access to contoso/unchecked' }).click();
  await vi.waitFor(() => expect(checkAccess).toHaveBeenCalledWith('cu'));
  await page.getByLabelText('Sort').selectOptions('credits');
  await page.getByLabelText('Sort').selectOptions('progress');
  await page.getByRole('button', { name: /Approve/ }).click();
  await page.getByRole('button', { name: /Approve/ }).click();
  await page.getByRole('button', { name: /Failed checks/ }).click();
  await page.getByRole('button', { name: /Failed checks/ }).click();
  await page.getByRole('button', { name: /Recently finished/ }).click();
  // Test bulk stop failure message
  await page.getByRole('checkbox', { name: 'Select run #42' }).click();
  await page.getByRole('button', { name: 'Stop runs' }).click();
  await page.getByRole('button', { name: 'Confirm stop (1)' }).click();
  await expect.element(page.getByRole('region', { name: 'Stop requests' })).toMatchTextContent(/Unconfirmed/);
  await unmount(instance);

  instance = mount(RunsPage, { target, props: { read: readRunsPage }, context: shellContext({ scope: 'r2', scopeName: 'contoso/web-portal', setScope }) });
  await expect.element(page.getByText(/1 more run needs you in other repositories/)).toBeVisible();
  await expect.element(page.getByRole('heading', { name: 'Ready for review' })).toBeVisible();
  await expect.element(page.getByRole('heading', { name: 'Working' })).toBeVisible();
  await expect.element(page.getByRole('heading', { name: 'Waiting' })).toBeVisible();
  await page.getByRole('button', { name: /Recently finished/ }).click();
  await expect.element(page.getByText('#85')).toBeVisible();
  await page.getByRole('button', { name: 'Show all repositories' }).click();
  expect(setScope).toHaveBeenCalledWith(null);
  await unmount(instance);

  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ...overview, runs: [] })));
  instance = mount(RunsPage, { target, props: { read: readRunsPage }, context: shellContext({}) });
  await expect.element(page.getByText('No runs yet')).toBeVisible();
  // Trigger refresh failure while data is already rendered to verify stale alert and its Retry button
  let failOnce = true;
  vi.stubGlobal('fetch', vi.fn(async () => failOnce ? (failOnce = false, new Response(null, { status: 503 })) : Response.json({ ...overview, runs: [] })));
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect.element(page.getByRole('alert')).toBeVisible();
  await page.getByRole('alert').getByRole('button', { name: 'Retry', exact: true }).click();
  await expect.element(page.getByRole('alert')).not.toBeInTheDocument();
});

it('keeps completed status primary and labels a waiting merge after a skipped conflict stage', async () => {
  const completed: RunsOverview = {
    ...overview,
    runs: [
      {
        ...overview.runs[1]!,
        conflictStage: {
          outcome: 'resolved', attempts: 1, maxAttempts: 3, expectedBaseSha: 'base', expectedHeadSha: 'head',
          startedAt: '2026-12-03T10:00:00.000Z', deadlineAt: '2026-12-03T10:30:00.000Z', problemCode: null,
        },
      },
      {
        ...overview.runs[1]!,
        runId: 'waiting-merge', state: 'waiting_for_merge', stage: 'merge', pendingItems: [],
        conflictStage: {
          outcome: 'skipped', attempts: 0, maxAttempts: 3, expectedBaseSha: null, expectedHeadSha: 'head',
          startedAt: '2026-12-03T10:00:00.000Z', deadlineAt: '2026-12-03T10:30:00.000Z', problemCode: null,
        },
      },
    ],
  };
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(completed)));
  instance = mount(RunsPage, { target, props: { read: readRunsPage }, context: shellContext({}) });

  await expect.element(page.getByText('Merge needed · Conflicts skipped', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: /Recently finished/ }).click();

  await expect.element(page.getByText('Completed', { exact: true })).toBeVisible();
  expect(target.textContent).not.toContain('Conflicts resolved');
});

it('renders Active on <deviceName> badge and disables bulk selection for active mirrored runs', async () => {
  const mirroredOverview: RunsOverview = {
    ...overview,
    runs: [
      {
        ...overview.runs[0]!,
        runId: 'run-mirrored-named',
        workItemKey: '101',
        title: 'Named remote run',
        ownership: { syncMode: 'mirrored', deviceId: 'dev-b', deviceName: 'Work-Laptop', epoch: 2 },
      },
      {
        ...overview.runs[0]!,
        runId: 'run-mirrored-anon',
        workItemKey: '102',
        title: 'Unnamed remote run',
        ownership: { syncMode: 'mirrored', deviceId: 'dev-c', deviceName: null, epoch: 1 },
      },
    ],
  };
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(mirroredOverview)));
  instance = mount(RunsPage, { target, props: { read: readRunsPage }, context: shellContext({}) });

  await expect.element(page.getByText('Active on Work-Laptop', { exact: true })).toBeVisible();
  await expect.element(page.getByText('Active on another device', { exact: true })).toBeVisible();
  await expect.element(page.getByRole('checkbox', { name: 'Select run #101' })).toBeDisabled();
  await expect.element(page.getByRole('checkbox', { name: 'Select run #102' })).toBeDisabled();
});

it('prunes selectedIds when a selected run becomes mirrored or terminal on reload', async () => {
  const twoOwned: RunsOverview = {
    ...overview,
    runs: [
      overview.runs[0]!,
      {
        ...overview.runs[0]!,
        runId: 'run-3',
        workItemKey: '99',
        title: 'Second active run',
      },
    ],
  };
  const afterRefresh: RunsOverview = {
    ...overview,
    runs: [
      {
        ...overview.runs[0]!,
        ownership: { syncMode: 'mirrored', deviceId: 'dev-b', deviceName: 'Work-Laptop', epoch: 2 },
      },
      {
        ...overview.runs[0]!,
        runId: 'run-3',
        workItemKey: '99',
        title: 'Second active run',
        state: 'stopped',
        stage: 'done',
        pendingItems: [],
      },
    ],
  };
  let refreshed = false;
  const stops: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url.endsWith('/stop') && init?.method === 'POST') {
      stops.push(url);
      return Response.json({ operationId: 'op-1' }, { status: 202 });
    }
    return Response.json(refreshed ? afterRefresh : twoOwned);
  }));
  instance = mount(RunsPage, { target, props: { read: readRunsPage }, context: shellContext({}) });

  await expect.element(page.getByText('Validate manifest schema')).toBeVisible();
  await page.getByRole('checkbox', { name: 'Select run #42' }).click();
  await page.getByRole('checkbox', { name: 'Select run #99' }).click();
  await page.getByRole('button', { name: 'Stop runs' }).click();
  await expect.element(page.getByRole('button', { name: 'Confirm stop (2)' })).toBeVisible();

  refreshed = true;
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect.element(page.getByText('Active on Work-Laptop', { exact: true })).toBeVisible();
  await expect.element(page.getByRole('region', { name: 'Bulk run actions' })).not.toBeInTheDocument();
  await expect.element(page.getByRole('checkbox', { name: 'Select run #42' })).toBeDisabled();
  expect(target.querySelector('tr.selected-row')).toBeNull();
  expect(stops).toEqual([]);
});

it('shows signed-out panel on 401 and retry panel on load error', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 401 })));
  instance = mount(RunsPage, { target, props: { read: readRunsPage }, context: shellContext({}) });
  await expect.element(page.getByText('Sign in to supervise your runs')).toBeVisible();
  await unmount(instance);

  const failFetch = vi.fn(async () => new Response(null, { status: 503 }));
  vi.stubGlobal('fetch', failFetch);
  instance = mount(RunsPage, { target, props: { read: readRunsPage }, context: shellContext({}) });
  await expect.element(page.getByText('Runs are unavailable')).toBeVisible();
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await vi.waitFor(() => expect(failFetch.mock.calls.length).toBeGreaterThanOrEqual(2));
});

it('wraps RunLaunch start in ui.action.run.launch linked to child POST /api/connections/:id/runs', async () => {
  const telemetryConfig: TelemetryConfigResponse = {
    enabled: true,
    serviceName: 'software-factory-web',
    serviceVersion: '0.1.0',
    deploymentEnvironment: 'test',
    samplingRatio: 1,
    ingestPath: '/api/telemetry/ingest',
    flushIntervalMs: 60_000,
  };
  let runPostTraceparent: string | null = null;
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/telemetry/config') return Response.json(telemetryConfig);
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-run' });
    if (url === '/api/telemetry/ingest') return new Response(null, { status: 204 });
    if (url === '/api/connections/conn-1/run-options') {
      return Response.json({
        copilotAccountId: 'copilot-1',
        start: { available: true },
        workModes: { github_managed: { available: true }, factory_managed: { available: true } },
        models: {
          availability: { available: true },
          items: [
            { id: 'gpt-5', name: 'GPT-5', family: 'openai', supportedEfforts: [], workModes: ['github_managed', 'factory_managed'] },
            { id: 'claude-sonnet-4.5', name: 'Claude Sonnet 4.5', family: 'anthropic', supportedEfforts: [], workModes: ['github_managed', 'factory_managed'] },
          ],
        },
        defaults: {
          workMode: 'factory_managed',
          planner: { model: 'gpt-5' },
          implementer: { model: 'gpt-5' },
          reviewer: { model: 'claude-sonnet-4.5' },
          merger: { model: 'claude-sonnet-4.5' },
        },
        limits: { maxPieces: 6, maxParallel: 3, maxPlanRevisions: 3, maxReviewRounds: 2, maxConflictAttempts: 3, conflictStageMs: 1_800_000 },
      });
    }
    if (url === '/api/connections/conn-1/runs' && init?.method === 'POST') {
      runPostTraceparent = new Headers(init.headers).get('traceparent');
      return Response.json({ state: 'planning', runId: 'run-42' }, { status: 202 });
    }
    return Response.json({});
  });
  vi.stubGlobal('fetch', fetchMock);

  const handle = initBrowserTelemetry({ flushIntervalMs: 60_000 });
  try {
    await handle.ready;
    const issue: IssueDetailDto['issue'] = {
      key: '42', title: 'Secret internal title should not leak', url: 'https://github.com/org/repo/issues/42',
      state: 'open', author: null, createdAt: '2026-11-28T10:00:00.000Z', assignees: [],
      revision: null, taskId: null, linkedPr: null, launch: { available: true }, run: null,
    };
    const onStarted = vi.fn();
    instance = mount(RunLaunch, {
      target,
      props: { issue, connectionId: 'conn-1', lifetime: new AbortController().signal, onStarted, onAccessLost: () => false },
      context: shellContext({ showToast: vi.fn(), navigate: vi.fn() }),
    });

    const startBtn = page.getByRole('button', { name: 'Start run', exact: true });
    await expect.element(startBtn).toBeEnabled();
    await startBtn.click();
    await vi.waitFor(() => expect(onStarted).toHaveBeenCalledWith('run-42'));

    await handle.flush();
    const records = fetchMock.mock.calls
      .filter(([url, init]) => String(url) === '/api/telemetry/ingest' && (init as RequestInit | undefined)?.method === 'POST')
      .flatMap(([, init]) => (JSON.parse(String((init as RequestInit | undefined)?.body ?? '{}')) as { records?: BrowserIngestRecord[] }).records ?? []);

    const actionSpan = records.find((r) => r.signal === 'trace' && r.name === 'ui.action.run.launch');
    expect(actionSpan).toBeDefined();
    if (actionSpan?.signal === 'trace') {
      expect(actionSpan.attrs['connection.id']).toBe('conn-1');
      expect(actionSpan.attrs['run.mode']).toBe('factory_managed');
      expect(runPostTraceparent).toMatch(new RegExp(`^00-${actionSpan.traceId}-[0-9a-f]{16}-01$`));
      const childPost = records.find(
        (r) =>
          r.signal === 'trace' &&
          r.name === 'ui.http.request' &&
          r.attrs['http.request.method'] === 'POST' &&
          r.attrs['http.route'] === '/api/connections/:id/runs' &&
          r.traceId === actionSpan.traceId &&
          r.parentSpanId === actionSpan.spanId,
      );
      expect(childPost).toBeDefined();
    }
    expect(records.filter((r) => r.signal === 'metric' && r.name === 'ui.actions.count')).toHaveLength(1);
    expect(JSON.stringify(records)).not.toContain('Secret internal title should not leak');
  } finally {
    await handle.shutdown();
    const stray = getBrowserTelemetry();
    if (stray) await stray.shutdown();
  }
});

