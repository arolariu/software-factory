import { listJobs } from './api.js';
import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type {
JobDto,
JobExecutionDto
} from '../../../shared/slices/jobs/schemas.js';
import JobsPage from './JobsPage.svelte';
import { createDrafts, shellContext } from '../../shell/context.js';
import type { ConfirmRequest } from '../../shell/feedback/confirm.svelte.js';
import '../../portal.css';

import { makeRepo, makeExecution, makeSeededJobs, type MockServerState, installMockApi, resetJobViewport } from './jobs-page.test-helper.js';

const props = { read: listJobs };
let target: HTMLDivElement;
let app: ReturnType<typeof mount> | undefined;

beforeEach(async () => {
  await resetJobViewport();
  target = document.createElement('div');
  document.body.append(target);
});

afterEach(async () => {
  if (app) await unmount(app);
  app = undefined;
  target.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await resetJobViewport();
});

it('filters the run ledger independently from the pinned output and keeps zero different from missing cost', async () => {
  const job = makeSeededJobs()[0]!;
  job.executions.push(makeExecution({ number: 3, credits: null, model: '', runKey: 'manual-3' }));
  installMockApi({ jobs: [job], repositories: [makeRepo()] });
  app = mount(JobsPage, { target, props });
  const tab = page.getByRole('tab', { name: /Instructions/ });
  await expect.element(tab).toBeVisible();
  (tab.element() as HTMLElement).focus();
  await userEvent.keyboard('{End}');
  const ledger = page.getByRole('region', { name: 'Execution ledger' });
  const row = (number: number) => ledger.getByRole('button', { name: new RegExp(`Execution #${number}`) });
  await expect.element(row(3)).toMatchTextContent('unmeasured');
  await ledger.getByRole('button', { name: 'Pending' }).click();
  await expect.element(row(3)).not.toBeInTheDocument();
  await expect.element(row(2)).toMatchTextContent('1.5 cr');
  await row(2).click();
  await ledger.getByRole('button', { name: 'Failed', exact: true }).click();
  await expect.element(row(2)).not.toBeInTheDocument();
  await expect.element(row(1)).toMatchTextContent('0 cr');
  const pinned = page.getByRole('region', { name: 'Pinned output' });
  await expect.element(pinned.getByText('Execution #2')).toBeVisible();
  await ledger.getByRole('button', { name: 'All', exact: true }).click();
  await expect.element(row(2)).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('tab', { name: 'Last Run', exact: true }).click();
  await expect.element(page.getByRole('region', { name: 'Latest execution' })).toMatchTextContent('Auto · unmeasured');
});

it('keeps pinned evidence independent of the latest job and draft', async () => {
  const job = makeSeededJobs()[0]!;
  job.executions = [
    { ...job.executions[1]!, number: 28 },
    makeExecution({ number: 42, runKey: 'manual-42', summary: 'Newest result', credits: null }),
  ];
  const { calls } = installMockApi({ jobs: [job], repositories: [makeRepo()] });
  app = mount(JobsPage, { target, props });
  const instructions = page.getByLabelText('Session instructions in Markdown');
  await instructions.fill('Uncommitted instructions');
  const register = page.getByRole('separator', { name: 'Job register width' });
  const contract = page.getByRole('separator', { name: 'Execution contract width' });
  const output = page.getByRole('separator', { name: 'Output height' });
  for (const divider of [register, contract, output]) {
    const width = Number(divider.element().getAttribute('aria-valuenow'));
    const edge = divider.element().getBoundingClientRect();
    (divider.element() as HTMLElement).focus();
    await userEvent.keyboard(divider === output ? '{ArrowUp}' : '{ArrowRight}');
    await expect.element(divider).toHaveAttribute('aria-valuenow', String(width + 8));
    const resized = divider.element().getBoundingClientRect();
    expect(divider === output ? edge.top - resized.top : resized.left - edge.left,
      divider.element().getAttribute('aria-label')!).toBeCloseTo(8, 0);
  }
  await page.getByRole('button', { name: 'v1', exact: true }).click();
  await page.getByRole('button', { name: 'v2', exact: true }).click();
  await expect.element(instructions).toHaveValue('Uncommitted instructions');
  await page.getByRole('tab', { name: 'Last job runs' }).click();
  await page.getByRole('button', { name: /Execution #28/ }).click();
  const pinned = page.getByRole('region', { name: 'Pinned output' });
  await expect.element(pinned.getByText('Execution #28')).toBeVisible();
  await page.getByRole('tab', { name: 'Last Run', exact: true }).click();
  const last = page.getByRole('region', { name: 'Latest execution' });
  await expect.element(last.getByText('Execution #42')).toBeVisible();
  await pinned.getByRole('button', { name: 'Compare with latest' }).click();
  const compare = pinned.getByRole('region', { name: 'Execution comparison' });
  expect(compare.element().textContent).toMatch(/Execution #28.*v2.*main.*Execution #42.*v1.*unmeasured/s);
  expect(compare.element().textContent).toContain('truncated');
  expect(compare.element().querySelector('script')).toBeNull();
  expect(compare.element().querySelectorAll('button')).toHaveLength(0);
  job.executions[1]!.summary = 'Later status';
  job.executions.push(makeExecution({ number: 43, runKey: 'manual-43' }));
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await expect.element(last.getByText('Execution #43')).toBeVisible();
  expect(compare.element().textContent).toContain('Execution #42');
  expect(compare.element().textContent).toContain('Newest result');
  expect(compare.element().textContent).not.toMatch(/Execution #43|Later status/);
  await pinned.getByRole('button', { name: 'Update comparison' }).click();
  expect(compare.element().textContent).toMatch(/Execution #28.*Execution #43/s);
  expect(compare.element().textContent).not.toContain('Execution #42');
  await expect.element(pinned.getByText('Pinned #28')).toBeVisible();
  expect(page.getByRole('separator').elements()).toHaveLength(3);
  await pinned.getByRole('button', { name: 'Publish to GitHub' }).first().click();
  expect(calls.filter((c) => c.url.includes('/drafts/draft-1/publish')).map((c) => c.url)).toEqual([
    expect.stringContaining(job.executions[0]!.runKey),
  ]);
  await page.getByRole('tab', { name: /Instructions/ }).click();
  await expect.element(instructions).toHaveValue('Uncommitted instructions');
  await pinned.getByRole('button', { name: 'Follow latest' }).click();
  await expect.element(compare).not.toBeInTheDocument();
  await expect.element(pinned.getByText('Execution #43')).toBeVisible();
  await page.viewport(1080, 720);
  target.style.width = '838px';
  target.style.marginTop = '57px';
  await expect.poll(() => pinned.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(720);
  await page.viewport(616, 720);
  target.style.width = '600px';
  await expect.element(register).not.toBeInTheDocument();
  await expect.element(contract).not.toBeInTheDocument();
  await expect.element(pinned.getByText('Execution #43')).toBeVisible();
  await expect.element(instructions).toHaveValue('Uncommitted instructions');
});

it.each([
  ['', 'Output unavailable'],
  ['row\n'.repeat(2_001), 'Output too large'],
  ['x'.repeat(65_537), 'Output too large'],
])('explains unavailable or oversized evidence without changing the job pin (%#)', async (output, reason) => {
  const job = makeSeededJobs()[0]!;
  job.executions = [makeExecution({ number: 1, summary: 'Previous check' }),
    makeExecution({ number: 2, runKey: 'second', summary: '', output: { reportMarkdown: output, truncated: false } })];
  const { writes } = installMockApi({ jobs: [job], repositories: [makeRepo()] });
  app = mount(JobsPage, { target, props });
  await page.getByRole('tab', { name: 'Last job runs' }).click();
  await page.getByRole('button', { name: /Execution #1,/ }).click();
  await page.getByRole('button', { name: 'Compare with latest' }).click();
  const compare = page.getByRole('region', { name: 'Execution comparison' });
  await expect.element(compare).toMatchTextContent(reason);
  await page.getByRole('button', { name: 'Close comparison' }).click();
  await expect.element(compare).not.toBeInTheDocument();
  await expect.element(page.getByText('Pinned #1')).toBeVisible();
  expect(writes).toEqual([]);
});

it('does not overlap polls or retain compared output when the job repository becomes unavailable', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const job = makeSeededJobs()[0]!;
  job.executions[1]!.outcome = 'running';
  const state: MockServerState = { jobs: [job], repositories: [makeRepo()] };
  const { calls } = installMockApi(state);
  app = mount(JobsPage, { target, props });
  await page.getByRole('tab', { name: 'Last job runs' }).click();
  await page.getByRole('button', { name: /Execution #1,/ }).click();
  await page.getByRole('button', { name: 'Compare with latest' }).click();
  const delayed = Promise.withResolvers<Response>();
  state.nextList = delayed.promise;
  const reads = () => calls.filter(({ url }) => url === '/api/jobs').length;
  const initial = reads();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(reads()).toBe(initial + 1);
  delayed.resolve(new Response(null, { status: 503 }));
  await expect.element(page.getByRole('region', { name: 'Execution comparison' })).not.toBeInTheDocument();
  state.repositories = [];
  await vi.advanceTimersByTimeAsync(5_000);
  await expect.element(page.getByRole('button', { name: 'Compare with latest' })).not.toBeInTheDocument();
  await expect.element(page.getByText('Pinned #1')).toBeVisible();
});

it('keeps output controls on refresh but resets them for the same job and execution number in another repository', async () => {
  const job = makeSeededJobs()[1]!;
  job.executions = [makeExecution({ summary: 'Initial report.' })];
  const repo = makeRepo({ connectionId: 'conn-2', repositoryId: 'repo-2', name: 'org/repo-b' });
  const other = {
    ...job, connectionId: repo.connectionId, repositoryId: repo.repositoryId, targetRepo: repo.name,
    executions: [makeExecution({ summary: 'Separate result.' })],
  };
  installMockApi({ jobs: [job, other], repositories: [makeRepo(), repo] });
  app = mount(JobsPage, { target, props });
  const pinned = page.getByRole('region', { name: 'Pinned output' });
  const search = pinned.getByRole('searchbox', { name: 'Search output' });
  const follow = pinned.getByRole('button', { name: 'Auto-follow' });
  await search.fill('report');
  await follow.click();
  job.updatedAt = '2026-12-15T10:00:00Z';
  job.executions[0]!.summary = 'Updated report.';
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await expect.element(pinned).toMatchTextContent('Updated report.');
  await expect.element(search).toHaveValue('report');
  await expect.element(follow).toHaveAttribute('aria-pressed', 'true');

  await page.getByRole('button', { name: /pr-digest.*org\/repo-b/ }).click();
  await expect.element(page.getByTestId('readonly-target-repo')).toHaveTextContent('org/repo-b');
  await expect.element(search).toHaveValue('');
  await expect.element(follow).toHaveAttribute('aria-pressed', 'false');
  await expect.element(pinned.getByText('Separate result.')).toBeVisible();
});

it('rechecks a staged discard when the selected draft changes during CSRF', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const jobs = makeSeededJobs();
  jobs[1]!.executions.push(makeExecution({ outcome: 'running' }));
  const state: MockServerState = { jobs, repositories: [makeRepo()] };
  const { calls, writes } = installMockApi(state);
  app = mount(JobsPage, { target, props, context: shellContext({ confirm: async () => true }) });
  const discard = page.getByRole('button', { name: 'Discard', exact: true }).first();
  await expect.element(discard).toBeEnabled();
  const csrf = Promise.withResolvers<void>();
  state.pendingCsrf = csrf.promise;
  const baseline = calls.length;
  await discard.click();
  await vi.waitFor(() => expect(calls.slice(baseline).some(({ url }) => url === '/api/auth/csrf')).toBe(true));
  jobs[0]!.executions[1]!.drafts[0]!.title = 'Changed draft';
  await vi.advanceTimersByTimeAsync(5_000);
  await expect.element(page.getByText('Changed draft', { exact: true })).toBeVisible();
  csrf.resolve();
  await expect.element(discard).toBeEnabled();
  expect(writes).toEqual([]);
  expect(target.textContent).not.toContain('Draft discarded.');
});

it('rejects delayed discard across identical jobs but retains the reviewed pinned execution on refresh', async () => {
  const job = makeSeededJobs()[0]!;
  job.executions = [{ ...job.executions[1]!, number: 28, runKey: 'manual-28' }, makeExecution({ number: 42, runKey: 'manual-42' })];
  const other = { ...structuredClone(job), connectionId: 'conn-2', repositoryId: 'repo-2', targetRepo: 'org/repo-b' };
  const { writes } = installMockApi({ jobs: [job, other], repositories: [makeRepo(), makeRepo({
    connectionId: other.connectionId, repositoryId: other.repositoryId, name: other.targetRepo,
  })] });
  const stale = Promise.withResolvers<boolean>(), current = Promise.withResolvers<boolean>();
  const ask = vi.fn().mockReturnValueOnce(stale.promise).mockResolvedValueOnce(false).mockReturnValueOnce(current.promise);
  app = mount(JobsPage, { target, props, context: shellContext({ confirm: ask }) });
  const discard = page.getByRole('button', { name: 'Discard', exact: true }).first();
  const pin = async () => {
    await page.getByRole('tab', { name: 'Last job runs' }).click();
    await page.getByRole('button', { name: /Execution #28/ }).click();
  };
  await pin();
  const comparison = page.getByRole('region', { name: 'Execution comparison' });
  await page.getByRole('button', { name: 'Compare with latest' }).click();
  await expect.element(comparison).toBeVisible();
  await discard.click();
  expect(ask).toHaveBeenCalledOnce();
  expect(ask.mock.calls[0]![0].message).toMatch(/Timeout in e2e suite.*org\/repo-a.*#28/s);
  await page.getByRole('button', { name: /ci-triage.*org\/repo-b/ }).click();
  await pin();
  await expect.element(comparison).not.toBeInTheDocument();
  stale.resolve(true);
  await new Promise(requestAnimationFrame);
  await discard.click();
  expect(writes).toEqual([]);
  await discard.click();
  other.executions.push(makeExecution({ number: 43, runKey: 'manual-43' }));
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await expect.element(page.getByText(/Synced 2 repositories from GitHub/)).toBeVisible();
  await expect.element(page.getByText('Pinned #28')).toBeVisible();
  writes.length = 0;
  current.resolve(true);
  await expect.poll(() => writes).toEqual(['POST /api/connections/conn-2/jobs/ci-triage/runs/manual-28/drafts/draft-1/discard']);
});

it('renders Run Output (sanitized markdown, contextSummary, externalRef links) and resolves drafts via backend APIs', async () => {
  const seeded = makeSeededJobs();
  seeded[0]!.executions.push(makeExecution({
    runKey: 'sched-20261210T0730Z',
    number: 3,
    trigger: 'schedule',
    scheduledSlot: '2026-12-10T07:30:00Z',
    startedAt: '2026-12-10T07:30:00Z',
    durationSec: 45,
    credits: 0.5,
    version: 2,
    outcome: 'succeeded',
    summary: 'Clean report.',
    output: {
      reportMarkdown: '### Clean\n\nAll workflows passed.',
      truncated: false,
    },
    drafts: [],
  }));
  const state: MockServerState = {
    jobs: seeded,
    repositories: [makeRepo()],
  };
  const { calls } = installMockApi(state);

  const confirm = vi.fn().mockResolvedValue(true);
  app = mount(JobsPage, { target, props, context: shellContext({ confirm }) });
  await expect.element(page.getByRole('heading', { name: 'ci-triage', level: 2 })).toBeVisible();

  // Inspect Execution #1 (failed)
  await page.getByRole('tab', { name: 'Last job runs' }).click();
  await page.getByRole('button', { name: /Execution #1/ }).click();
  await expect.element(page.getByText(/Runner offline/i)).toBeVisible();
  await expect.element(page.getByText(/Runner heartbeat missed/i)).toBeVisible();

  // Inspect Execution #3 (report-only, non-truncated markdown, no drafts)
  await page.getByRole('button', { name: /Execution #3/ }).click();
  await expect.element(page.getByText('All workflows passed.')).toBeVisible();
  const output = page.getByRole('searchbox', { name: 'Search output' });
  await output.fill('clean report');
  expect(target.querySelector('.report mark')?.textContent).toBe('Clean report');
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
  await page.getByRole('button', { name: 'Copy output' }).click();
  expect(write).toHaveBeenLastCalledWith('Clean report.\n\n### Clean\n\nAll workflows passed.');

  // Inspect Execution #2 (needs_decision) with markdown report, contextSummary, externalRef, and drafts
  await page.getByRole('button', { name: /Execution #2/ }).click();
  await expect.element(page.getByText('Failure Summary')).toBeVisible();
  await output.fill('flakes');
  expect(target.querySelector('.report mark')?.textContent).toBe('flakes');
  await page.getByRole('button', { name: 'Copy output' }).click();
  expect(write.mock.calls.at(-1)?.[0]).toContain('Failure Summary');
  write.mockRestore();
  await output.fill('');
  await page.getByRole('button', { name: 'Auto-follow' }).click();
  await expect.element(page.getByRole('button', { name: 'Auto-follow' })).toHaveAttribute('aria-pressed', 'true');
  await expect.element(page.getByText(/12 open PRs, 3 failed workflow runs on main/)).toBeVisible();
  await expect.element(page.getByRole('link', { name: /PR #91/ })).toBeVisible();
  await expect.element(page.getByRole('link', { name: /Issue #88/ })).toBeVisible();
  await expect.element(page.getByText(/truncated/i)).toBeVisible();
  // Ensure script tag from reportMarkdown was stripped by DOMPurify
  expect(target.querySelector('script')).toBeNull();

  // Publish draft-1 and discard draft-2 via backend endpoints
  await page.getByRole('button', { name: 'Publish to GitHub' }).first().click();
  expect(calls.some((c) => c.method === 'POST' && c.url.includes('/drafts/draft-1/publish'))).toBe(true);
  await expect.element(page.getByRole('link', { name: /Issue #142/ })).toBeVisible();
  expect(confirm).not.toHaveBeenCalled();

  await page.getByRole('button', { name: 'Discard' }).first().click();
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ tone: 'danger', cancelLabel: 'Keep draft' }));
  expect(calls.some((c) => c.method === 'POST' && c.url.includes('/drafts/draft-2/discard'))).toBe(true);
  await expect.element(page.getByText('Draft discarded.')).toBeVisible();
});

it('run now never submits a draft or historical version', async () => {
  const job = makeSeededJobs()[0]!;
  job.contract = { ...job.contract, runtime: 'github_managed', outputPolicy: 'draft_pr', skills: [], mcpServers: [] };
  const { writes } = installMockApi({ jobs: [job], repositories: [makeRepo()] });
  const ask = vi.fn<(_request: ConfirmRequest) => Promise<boolean>>().mockResolvedValue(false);
  app = mount(JobsPage, { target, props, context: shellContext({ confirm: ask }) });
  const run = page.getByRole('button', { name: 'Run now', exact: true });
  const branch = page.getByLabelText('Target branch');
  const note = page.getByLabelText('Version change note');
  const editor = page.getByLabelText('Session instructions in Markdown');

  await branch.fill('local-only');
  await run.click();
  expect(ask).toHaveBeenCalledWith(expect.objectContaining({ confirmLabel: 'Run saved job', cancelLabel: 'Keep editing' }));
  const prompt = ask.mock.calls[0]![0];
  const copy = `${prompt.message} ${prompt.detail}`;
  for (const fact of ['ci-triage', 'org/repo-a', 'main', 'v2', 'GitHub-managed', 'Draft PR', 'tracking issue', 'Copilot']) {
    expect(copy).toContain(fact);
  }
  expect(copy).toMatch(/last observed/i);
  expect(copy).not.toMatch(/local-only|BYOC/);
  await expect.element(branch).toHaveValue('local-only');
  await branch.fill('main');
  await note.fill('Local note');
  await run.click();
  expect(ask).toHaveBeenCalledTimes(2);
  await expect.element(note).toHaveValue('Local note');
  await note.fill('');
  await page.getByRole('button', { name: 'v1', exact: true }).click();
  await run.click();
  expect(ask).toHaveBeenCalledTimes(3);
  expect(ask.mock.calls[2]![0].message).toContain('v2');
  await expect.element(page.getByText(/Viewing historical version v1/)).toBeVisible();
  expect(writes).toEqual([]);

  await page.getByRole('button', { name: 'v2', exact: true }).click();
  await editor.fill('Local edit');
  const pending = Promise.withResolvers<boolean>();
  ask.mockReturnValueOnce(pending.promise);
  await run.click();
  expect(ask).toHaveBeenCalledTimes(4);
  job.currentVersion = 3;
  job.versions.push({ ...job.versions[1]!, version: 3, contractSnapshot: job.contract });
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await expect.element(page.getByText(/Viewing historical version v2/)).toBeVisible();
  expect(writes.splice(0)).toEqual(['POST /api/jobs/sync']);
  pending.resolve(true);
  await expect.element(page.getByRole('alert')).toMatchTextContent(/Sync.*review/i);
  expect(writes).toEqual([]);

  ask.mockResolvedValueOnce(true);
  await run.click();
  await expect.element(page.getByText('Started run #3 for ci-triage.')).toBeVisible();
  expect(ask.mock.calls[4]![0].message).toContain('v3');
  expect(writes).toEqual(['POST /api/connections/conn-1/jobs/ci-triage/run']);
  await expect.element(editor).toHaveValue('Local edit');
  await expect.element(page.getByText(/Viewing historical version v2/)).toBeVisible();
});

it('rejects a late poll from before dispatch and follows the new execution', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const state: MockServerState = { jobs: makeSeededJobs().reverse(), repositories: [makeRepo()] };
  state.jobs[1]!.executions.push(makeExecution({ outcome: 'running', number: 3 }));
  const { spy, writes } = installMockApi(state);
  app = mount(JobsPage, { target, props });
  const run = page.getByRole('button', { name: 'Run now', exact: true });
  await expect.element(run).toBeEnabled();
  const before = Response.json({ items: state.jobs, repositories: state.repositories });
  const late = Promise.withResolvers<Response>();
  state.nextList = late.promise;
  await vi.advanceTimersByTimeAsync(5_000);
  const poll = spy.mock.calls.findLast(([url]) => url === '/api/jobs')?.[1]?.signal;
  await run.click();
  await expect.element(page.getByText('Started run #1 for pr-digest.')).toBeVisible();
  late.resolve(before);
  await new Promise(requestAnimationFrame);
  expect(poll?.aborted).toBe(true);
  await expect.element(run).toBeDisabled();
  state.jobs[0]!.executions[0]!.outcome = 'succeeded';
  await vi.advanceTimersByTimeAsync(5_000);
  await expect.element(run).toBeEnabled();
  expect(writes).toEqual(['POST /api/connections/conn-1/jobs/pr-digest/run']);
});

it('requires reconciliation instead of repeating an unconfirmed manual run', async () => {
  const job = makeSeededJobs()[1]!;
  const state: MockServerState = {
    jobs: [job], repositories: [makeRepo()],
    nextError: { pathMatch: '/run', method: 'POST', status: 503, code: 'PROVIDER_ERROR', title: 'Unavailable' },
  };
  const { writes } = installMockApi(state);
  app = mount(JobsPage, { target, props });
  const run = page.getByRole('button', { name: 'Run now', exact: true });
  await run.click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/unknown.*Sync.*Last job runs/i);
  await run.click();
  expect(writes).toEqual(['POST /api/connections/conn-1/jobs/pr-digest/run']);
  job.executions.push(makeExecution({ outcome: 'running' }));
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await expect.element(run).toBeDisabled();
  expect(writes).toEqual(['POST /api/connections/conn-1/jobs/pr-digest/run', 'POST /api/jobs/sync']);
});

it.each([503, 409])('reconciles a lost manual run on its connection with the original ID after a %i response', async (status) => {
  const job = makeSeededJobs()[1]!;
  const other = { ...job, connectionId: 'conn-2', repositoryId: 'repo-2', targetRepo: 'org/repo-b', executions: [] };
  const repo = makeRepo();
  const state: MockServerState = {
    jobs: [job, other], repositories: [repo, makeRepo({
      connectionId: other.connectionId, repositoryId: other.repositoryId, name: other.targetRepo,
    })],
    nextError: { pathMatch: '/run', method: 'POST', status, code: status === 409 ? 'ATTACHMENT_UNCERTAIN' : 'PROVIDER_ERROR', title: 'Unavailable' },
  };
  const { writes, calls } = installMockApi(state);
  const confirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
  const context = shellContext({ confirm });
  const run = page.getByRole('button', { name: 'Run now', exact: true });
  const sync = page.getByRole('button', { name: 'Sync', exact: true });
  const firstRun = 'POST /api/connections/conn-1/jobs/pr-digest/run';
  app = mount(JobsPage, { target, props, context });
  await run.click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/unknown.*Sync/i);
  await unmount(app);
  job.executions.push(makeExecution({ outcome: 'succeeded' }));
  app = mount(JobsPage, { target, props, context });
  await run.click();
  expect(writes).toEqual([firstRun]);
  await expect.element(page.getByRole('alert')).toMatchTextContent(/Sync.*Last job runs/i);
  await page.getByRole('button', { name: /pr-digest.*org\/repo-b/ }).click();
  await run.click();
  await expect.element(run).toBeDisabled();
  await page.getByRole('button', { name: /pr-digest.*org\/repo-a/ }).click();
  repo.syncErrorCode = 'PROVIDER_ERROR';
  await sync.click();
  await expect.element(sync).toBeEnabled();
  await unmount(app);
  repo.syncErrorCode = null;
  app = mount(JobsPage, { target, props, context });
  await run.click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/unknown.*Sync/i);
  await sync.click();
  await run.click();
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ confirmLabel: 'Retry original request' }));
  expect(writes.filter((write) => write === firstRun)).toHaveLength(1);
  await run.click();
  await expect.element(page.getByText('Confirmed run #2 for pr-digest.')).toBeVisible();
  expect(writes).toEqual([firstRun, 'POST /api/connections/conn-2/jobs/pr-digest/run', 'POST /api/jobs/sync', 'POST /api/jobs/sync', firstRun]);
  const attempts = calls.filter(({ url }) => url === '/api/connections/conn-1/jobs/pr-digest/run');
  expect(attempts[0]!.body?.['requestId']).toBeTruthy();
  expect(attempts[1]!.body).toEqual(attempts[0]!.body);
});

it('does not treat unrelated execution evidence or a failed replay as a manual run receipt', async () => {
  const state: MockServerState = {
    jobs: [makeSeededJobs()[1]!], repositories: [makeRepo()],
    onRun: () => makeExecution({ trigger: 'schedule', runKey: 'sched-20261210T0730Z' }),
  };
  const { calls } = installMockApi(state);
  const run = page.getByRole('button', { name: 'Run now', exact: true });
  const sync = page.getByRole('button', { name: 'Sync', exact: true });
  app = mount(JobsPage, { target, props, context: shellContext({ confirm: async () => true }) });
  await run.click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/unknown.*Sync/i);
  await sync.click();
  state.nextError = { pathMatch: '/run', status: 409, code: 'JOB_RUN_ALREADY_ACTIVE', title: 'Run active' };
  await run.click();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/already active/i);
  state.onRun = () => makeExecution({ number: 2 });
  await sync.click();
  await run.click();
  await expect.element(page.getByText('Confirmed run #2 for pr-digest.')).toBeVisible();
  const ids = calls.filter(({ url }) => url.endsWith('/run')).map(({ body }) => body?.['requestId']);
  expect(ids).toHaveLength(3);
  expect(new Set(ids).size).toBe(1);
});

it('does not release a pending manual request on Sync before its execution is claimed', async () => {
  const job = makeSeededJobs()[1]!;
  const delayed = Promise.withResolvers<void>();
  const execution = makeExecution({ outcome: 'succeeded' });
  const state: MockServerState = {
    jobs: [job], repositories: [makeRepo()], onRun: () => execution, pendingRun: delayed.promise,
  };
  const { calls } = installMockApi(state);
  const requests = () => calls.filter(({ url }) => url.endsWith('/run')).map(({ body }) => body?.['requestId']);
  const confirm = vi.fn().mockResolvedValue(true);
  const context = shellContext({ confirm });
  const run = page.getByRole('button', { name: 'Run now', exact: true });
  const sync = page.getByRole('button', { name: 'Sync', exact: true });
  app = mount(JobsPage, { target, props, context });
  await run.click();
  await expect.poll(requests).toHaveLength(1);
  await unmount(app);
  state.jobs = [job];
  app = mount(JobsPage, { target, props, context });
  await expect.element(run).toBeEnabled();
  await sync.click();
  await run.click();
  expect(requests()).toHaveLength(1);
  delayed.resolve();
  await new Promise(requestAnimationFrame);
  job.executions = [{ ...execution, runKey: 'manual-20261209T073000Z-999999' }];
  await sync.click();
  await run.click();
  expect(requests()).toHaveLength(1);
  expect(confirm).not.toHaveBeenCalled();
  job.executions = [execution];
  await sync.click();
  await run.click();
  await expect.poll(requests).toHaveLength(2);
  expect(requests()[1]).not.toBe(requests()[0]);
});

it('holds a dispatched run through a remount before owner discovery and retires it with the connection', async () => {
  const job = makeSeededJobs()[1]!;
  const response = Promise.withResolvers<void>();
  const drafts = createDrafts(() => false);
  const context = shellContext({ drafts });
  const { writes } = installMockApi({
    jobs: [job], repositories: [makeRepo()], pendingRun: response.promise,
    onRun: () => makeExecution({ outcome: 'succeeded' }),
  });
  const run = page.getByRole('button', { name: 'Run now', exact: true });
  app = mount(JobsPage, { target, props, context });
  await run.click();
  await expect.poll(() => writes.length).toBe(1);
  await unmount(app);
  app = mount(JobsPage, { target, props, context });
  await run.click();
  response.resolve();
  expect(writes).toHaveLength(1);
  await expect.element(page.getByRole('alert')).toMatchTextContent(/unknown.*Sync/i);
  await unmount(app);
  drafts.retireConnection(job.connectionId);
  app = mount(JobsPage, { target, props, context });
  await run.click();
  await expect.poll(() => writes.length).toBe(2);
});

it('triggers Run now, displays live running tile, polls GET /api/jobs every 5s until completion, and surfaces CAPABILITY_UNAVAILABLE', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const baseJob = makeSeededJobs()[1]!;
  baseJob.status = 'active';
  baseJob.executions = [makeExecution({ runKey: 'sched-20261209T0800Z', number: 1, outcome: 'succeeded', summary: 'Prior run.' })];
  const state: MockServerState = {
    jobs: [baseJob],
    repositories: [makeRepo()],
  };
  const { calls } = installMockApi(state);

  app = mount(JobsPage, { target, props });
  await expect.element(page.getByRole('heading', { name: 'pr-digest', level: 2 })).toBeVisible();

  // First test CAPABILITY_UNAVAILABLE error handling on Run now
  state.nextError = { pathMatch: '/run', method: 'POST', status: 409, code: 'CAPABILITY_UNAVAILABLE', title: 'Capability unavailable' };
  await page.getByRole('button', { name: 'Run now' }).click();
  await expect.element(page.getByText(/Check the artifact branch and runtime/i)).toBeVisible();

  // Now trigger a real run
  await page.getByRole('button', { name: 'Run now' }).click();
  expect(calls.some((c) => c.method === 'POST' && c.url === '/api/connections/conn-1/jobs/pr-digest/run')).toBe(true);
  await expect.element(page.getByRole('region', { name: 'Pinned output' }).getByText('Execution #2')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Run now' })).toBeDisabled();

  // Transient poll error on first tick recovers cleanly on the next 5-second tick
  state.nextError = { pathMatch: '/api/jobs', method: 'GET', status: 503, code: 'TEMPORARILY_UNAVAILABLE', title: 'Busy' };
  await vi.advanceTimersByTimeAsync(5000);

  const pollsBefore = calls.filter((c) => c.method === 'GET' && c.url === '/api/jobs').length;

  // Complete the run on the backend before the next 5-second poll fires
  state.jobs = [{
    ...state.jobs[0]!,
    executions: [
      state.jobs[0]!.executions[0]!,
      {
        ...state.jobs[0]!.executions[1]!,
        outcome: 'succeeded',
        durationSec: 42,
        credits: 0.8,
        finishedAt: '2026-12-10T10:10:42Z',
        summary: 'Digest report complete.',
      },
    ],
  }];

  await vi.advanceTimersByTimeAsync(5000);
  const pollsAfter = calls.filter((c) => c.method === 'GET' && c.url === '/api/jobs').length;
  expect(pollsAfter).toBe(pollsBefore + 1);
  await expect.element(page.getByText('Digest report complete.')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Run now' })).toBeEnabled();

  // Polling stops once no job has a running execution
  await vi.advanceTimersByTimeAsync(10000);
  expect(calls.filter((c) => c.method === 'GET' && c.url === '/api/jobs').length).toBe(pollsAfter);
  await page.getByRole('button', { name: 'Run now' }).click();
  expect(calls.filter((c) => c.method === 'POST' && c.url.endsWith('/run')).length).toBe(3);
});

it('renders a non-clickable Publishing… status chip for drafts currently being published', async () => {
  const base = makeSeededJobs()[0]!;
  const publishingJob: JobDto = {
    ...base,
    executions: [
      makeExecution({
        runKey: 'sched-20261210T0730Z',
        number: 1,
        outcome: 'needs_decision',
        drafts: [
          {
            id: 'draft-inflight',
            kind: 'issue',
            title: 'In-flight draft issue',
            summary: 'Currently being published by an instance.',
            body: 'Body text',
            labels: ['bug'],
            status: 'publishing',
            publishedAt: null,
            publishedUrl: null,
            publishedNumber: null,
            publishClaimedBy: 'inst-other',
            publishClaimExpiresAt: '2026-12-10T10:20:00Z',
          },
        ],
      }),
    ],
  };

  installMockApi({ jobs: [publishingJob], repositories: [makeRepo()] });
  app = mount(JobsPage, { target, props });
  await expect.element(page.getByRole('heading', { name: 'ci-triage', level: 2 })).toBeVisible();
  await expect.element(page.getByRole('region', { name: 'Pinned output' })).toBeVisible();
  await expect.element(page.getByText('In-flight draft issue')).toBeVisible();
  await expect.element(page.getByText('Publishing…')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Publish to GitHub' })).not.toBeInTheDocument();
  await expect.element(page.getByRole('button', { name: 'Discard' })).not.toBeInTheDocument();
});

it('surfaces older runs with pending drafts beyond the latest 10 tiles and opens their Run Output on click', async () => {
  const base = makeSeededJobs()[0]!;
  const executions: JobExecutionDto[] = [
    makeExecution({
      runKey: 'sched-20261201T0730Z',
      number: 1,
      trigger: 'schedule',
      scheduledSlot: '2026-12-01T07:30:00Z',
      startedAt: '2026-12-01T07:30:00Z',
      outcome: 'needs_decision',
      summary: 'Old run with pending draft.',
      drafts: [
        {
          id: 'old-draft-1',
          kind: 'issue',
          title: 'Legacy regression from Run 1',
          summary: 'Needs owner review.',
          body: 'Detailed reproduction.',
          labels: ['ci'],
          status: 'pending',
          publishedAt: null,
          publishedUrl: null,
          publishedNumber: null,
        },
      ],
    }),
    ...Array.from({ length: 11 }, (_, idx) => {
      const num = idx + 2;
      const day = String(num).padStart(2, '0');
      return makeExecution({
        runKey: `sched-202612${day}T0730Z`,
        number: num,
        trigger: 'schedule',
        scheduledSlot: `2026-12-${day}T07:30:00Z`,
        startedAt: `2026-12-${day}T07:30:00Z`,
        outcome: 'succeeded',
        summary: `Run #${num} succeeded.`,
        drafts: [],
      });
    }),
  ];

  const jobWithOlderPending: JobDto = {
    ...base,
    executions,
  };

  installMockApi({ jobs: [jobWithOlderPending], repositories: [makeRepo()] });
  app = mount(JobsPage, { target, props });
  await expect.element(page.getByRole('heading', { name: 'ci-triage', level: 2 })).toBeVisible();

  await page.getByRole('tab', { name: 'Last job runs' }).click();
  const olderBtn = page.getByRole('button', { name: /Execution #1,/ });
  await expect.element(olderBtn).toBeVisible();
  await olderBtn.click();

  await expect.element(page.getByText('Execution #1')).toBeVisible();
  await expect.element(page.getByText('Legacy regression from Run 1')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Publish to GitHub' })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Discard' })).toBeVisible();
});

it('explains unsupported outputs without replacing a saved or new job choice', async () => {
  const { calls } = installMockApi({ jobs: makeSeededJobs(), repositories: [makeRepo()] });
  app = mount(JobsPage, { target, props });
  const runtime = page.getByRole('group', { name: 'Execution runtime' });
  await expect.element(runtime.getByRole('button', { name: 'BYOC' })).toHaveAttribute('aria-pressed', 'true');
  await expect.element(page.getByText(/BYOC is definition only/)).toBeVisible();
  await runtime.getByRole('button', { name: 'GitHub' }).click();
  await expect.element(page.getByRole('button', { name: 'Draft issues' })).toHaveAttribute('aria-pressed', 'true');
  await expect.element(page.getByText(/GitHub-managed.*choose Draft PR/i)).toBeVisible();
  await page.getByRole('button', { name: 'New job', exact: true }).click();
  await page.getByRole('group', { name: 'New job runtime' }).getByRole('button', { name: 'Factory-managed' }).click();
  await page.getByRole('button', { name: 'Draft PR' }).click();
  await expect.element(page.getByText(/Factory-managed.*choose Report only/i)).toBeVisible();
  expect(calls.filter((call) => call.method === 'PATCH')).toHaveLength(0);
});

it('keeps an unknown skipped-slot reason inspectable without inventing a time for an invalid zone', async () => {
  const job = makeSeededJobs()[0]!;
  job.contract.timezone = 'Mars/Olympus';
  job.lastScheduleProblem = { code: 'OTHER_SCHEDULE_PROBLEM', at: '2026-12-10T07:30:00Z' };
  installMockApi({ jobs: [job], repositories: [makeRepo()] });
  app = mount(JobsPage, { target, props });
  await expect.element(page.getByText(/Choose a valid timezone/)).toBeVisible();
  await expect.element(page.getByRole('list', { name: 'Next scheduled times' })).not.toBeInTheDocument();
  await page.getByText('Schedule details').click();
  await expect.element(page.getByText('OTHER_SCHEDULE_PROBLEM')).toBeVisible();
  await page.getByLabelText('Timezone', { exact: true }).selectOptions('UTC');
  await page.getByLabelText('Schedule & timezone').fill('0 8 31 2 *');
  await expect.element(page.getByText(/No scheduled times/)).toBeVisible();
});

it('keeps a historical draft and pinned execution across one slow running-job refresh', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const job = makeSeededJobs()[0]!;
  job.executions.push(makeExecution({ number: 3, outcome: 'running', finishedAt: null }));
  const { calls, spy } = installMockApi({ jobs: [job], repositories: [makeRepo()] });
  app = mount(JobsPage, { target, props });
  await page.getByRole('tab', { name: 'Last job runs' }).click();
  await page.getByRole('button', { name: /Execution #1/ }).click();
  await page.getByRole('tab', { name: 'Instructions (v2)' }).click();
  await page.getByRole('button', { name: 'v1', exact: true }).click();
  const editor = page.getByLabelText('Session instructions in Markdown');
  const note = page.getByLabelText('Version change note');
  await editor.fill('Changes from v1');
  await note.fill('Keep my explanation');
  const catalogPosts = () => calls.filter(({ method, url }) => method === 'POST' && url.endsWith('/catalog')).length;
  expect(catalogPosts()).toBe(1);
  const poll = Promise.withResolvers<void>();
  const fetch = spy.getMockImplementation()!;
  let reads = 0;
  spy.mockImplementation(async (input, init) => {
    if (input === '/api/jobs') { reads++; await poll.promise; }
    return fetch(input, init);
  });
  await vi.advanceTimersByTimeAsync(10_000);
  job.updatedAt = '2026-12-15T10:00:00Z';
  job.currentVersion = 3;
  job.versions.push({ ...job.versions[1]!, version: 3, instructions: 'Published by a different editor' });
  poll.resolve();
  await expect.element(page.getByRole('tab', { name: 'Instructions (v3)' })).toBeVisible();
  await expect.element(page.getByRole('region', { name: 'Pinned output' }).getByText('Execution #1')).toBeVisible();
  await expect.element(page.getByText(/Viewing historical version v1/)).toBeVisible();
  await expect.element(editor).toHaveValue('Changes from v1');
  await expect.element(note).toHaveValue('Keep my explanation');
  expect(catalogPosts()).toBe(1);
  expect(reads).toBe(1);
});

it('supersedes an older running-job poll when Sync commits a newer snapshot', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const job = makeSeededJobs()[0]!;
  job.executions.push(makeExecution({ number: 3, outcome: 'running', finishedAt: null }));
  const state = { jobs: [job], repositories: [makeRepo()] };
  const { spy } = installMockApi(state);
  app = mount(JobsPage, { target, props });
  await expect.element(page.getByRole('heading', { name: job.name, level: 2 })).toBeVisible();
  const poll = Promise.withResolvers<Response>();
  const fetch = spy.getMockImplementation()!;
  let signal: AbortSignal | null | undefined;
  spy.mockImplementation(async (input, init) => {
    if (input !== '/api/jobs') return fetch(input, init);
    signal = init?.signal;
    return poll.promise;
  });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(signal?.aborted).toBe(false);
  const next = makeSeededJobs()[1]!;
  next.executions = [makeExecution({ outcome: 'running', finishedAt: null })];
  state.jobs = [next];
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  const heading = page.getByRole('heading', { name: 'pr-digest', level: 2 });
  await expect.element(heading).toBeVisible();
  poll.resolve(Response.json({ items: [job], repositories: state.repositories }));
  await vi.advanceTimersByTimeAsync(0);
  expect(signal?.aborted).toBe(true);
  await expect.element(heading).toBeVisible();
});

it('retires the running job and its editor if a poll loses authorization', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const job = makeSeededJobs()[0]!;
  job.executions.push(makeExecution({ number: 3, outcome: 'running', finishedAt: null }));
  const state: MockServerState = { jobs: [job], repositories: [makeRepo()] };
  const { calls } = installMockApi(state);
  const context = shellContext({});
  app = mount(JobsPage, { target, props, context });
  const editor = page.getByLabelText('Session instructions in Markdown');
  await editor.fill('Pending changes');
  state.nextError = { pathMatch: '/api/jobs', method: 'GET', status: 401, code: 'AUTH_REQUIRED', title: 'Signed out' };
  await vi.advanceTimersByTimeAsync(10_000);
  await expect.element(page.getByRole('alert')).toMatchTextContent(/sign-in and repository access/);
  expect(editor.elements()).toHaveLength(0);
  expect(page.getByText('No scheduled jobs yet').elements()).toHaveLength(0);
  expect(calls.filter(({ url }) => url === '/api/jobs')).toHaveLength(2);
  await page.getByRole('button', { name: 'Retry jobs' }).click();
  await expect.element(editor).toHaveValue(job.versions[1]!.instructions);
  expect(calls.filter(({ url }) => url === '/api/jobs').map(({ method }) => method)).toEqual(['GET', 'GET', 'GET']);
});
