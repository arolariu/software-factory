import { listJobs } from './api.js';
import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { JobDto } from '../../../shared/slices/jobs/schemas.js';
import JobsPage from './JobsPage.svelte';
import { createDrafts, shellContext } from '../../shell/context.js';
import ShellBanners from '../../shell/layout/ShellBanners.svelte';
import { createShellPulse } from '../../shell/shell-pulse.svelte.js';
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

it('protects instructions typed before a new job has a name, including when switching the register', async () => {
  installMockApi({ jobs: makeSeededJobs(), repositories: [makeRepo()] });
  let unsafe: () => boolean | string = () => false;
  const confirm = vi.fn().mockResolvedValue(false);
  const context = shellContext({ confirm, guardLeave: (check) => { unsafe = check; return () => { unsafe = () => false; }; } });
  app = mount(JobsPage, { target, props, context });
  await page.getByRole('button', { name: 'New job', exact: true }).click();
  const instructions = page.getByLabelText(/Session instructions \(Markdown/);
  await instructions.fill('Pending instructions');
  expect(unsafe()).toBe(true);
  const templates = page.getByRole('tab', { name: /Starter Templates/ });
  await templates.click();
  await expect.element(instructions).toHaveValue('Pending instructions');
  await page.getByRole('button', { name: /pr-digest/ }).click();
  await expect.element(instructions).toHaveValue('Pending instructions');
  expect(confirm).toHaveBeenCalledTimes(2);
  confirm.mockResolvedValue(true);
  await templates.click();
  await expect.element(templates).toHaveAttribute('aria-selected', 'true');
  expect(unsafe()).toBe(false);
});

async function showSeededJobs() {
  const state: MockServerState = {
    jobs: makeSeededJobs(),
    repositories: [makeRepo()],
  };
  const { calls } = installMockApi(state);
  app = mount(JobsPage, { target, props });
  await expect.element(page.getByRole('heading', { name: 'ci-triage', level: 2 })).toBeVisible();
  return { calls, state };
}

it('keeps targetRepo read-only, saves the contract and reports conflicting edits', async () => {
  const { calls, state } = await showSeededJobs();
  await expect.element(page.getByTestId('readonly-target-repo')).toHaveTextContent('org/repo-a');

  // Edit contract fields and save via PATCH .../contract
  await page.getByRole('button', { name: 'Weekdays 09:00' }).click();
  await expect.element(page.getByLabelText('Schedule & timezone')).toHaveValue('0 9 * * 1-5');
  await page.getByRole('searchbox', { name: 'Find timezone' }).fill('Bucharest');
  await page.getByLabelText('Timezone').selectOptions('Europe/Bucharest');
  const next = page.getByRole('list', { name: 'Next scheduled times' });
  const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const rows = next.getByRole('listitem').elements();
  expect(rows).toHaveLength(3);
  for (const row of rows) {
    const times = [...row.querySelectorAll('time')];
    expect(times).toHaveLength(local === 'Europe/Bucharest' ? 1 : 2);
    expect(new Set(times.map((time) => time.dateTime)).size).toBe(1);
    expect(times[0]?.textContent).toMatch(/09:00.*GMT\+[23]/);
  }
  expect(next.element().textContent).toContain('Europe/Bucharest');
  expect(next.element().textContent).toContain(local);
  await expect.element(page.getByLabelText('Timezone')).toHaveValue('Europe/Bucharest');
  await page.getByLabelText('Model & reasoning effort').selectOptions('claude-haiku-4.5');
  await page.getByLabelText('Target branch').fill('release');
  await page.getByRole('button', { name: 'Daily 08:00' }).click();
  await page.getByRole('button', { name: 'High' }).click();
  await page.getByRole('button', { name: 'dep-audit', exact: true }).click();
  await page.getByRole('button', { name: 'ci-triage', exact: true }).click();
  await page.getByRole('button', { name: 'playwright-mcp', exact: true }).click();
  await page.getByRole('button', { name: 'github-mcp', exact: true }).click();
  await expect.element(page.getByText(/You choose which issues to publish/)).toBeVisible();
  await page.getByRole('button', { name: 'Draft PR', exact: true }).click();
  await expect.element(page.getByText(/GitHub-managed creates a tracking issue with your instructions/)).toBeVisible();
  await page.getByRole('button', { name: 'Save contract' }).click();

  const patchCall = calls.find((c) => c.method === 'PATCH' && c.url === '/api/connections/conn-1/jobs/ci-triage/contract');
  expect(patchCall).toBeDefined();
  expect(patchCall?.body?.['expectedUpdatedAt']).toBe('2026-12-08T07:00:00Z');
  expect((patchCall?.body?.['contract'] as Record<string, unknown>)?.['targetBranch']).toBe('release');
  await expect.element(page.getByText('Saved execution contract for ci-triage.')).toBeVisible();

  // Revert contract, switch to Factory runtime, and surface JOB_CHANGED conflict notice cleanly
  await page.getByRole('button', { name: 'Low' }).click();
  await page.getByRole('button', { name: 'Revert' }).click();
  await expect.element(page.getByText('Reverted unsaved contract changes.')).toBeVisible();

  await page.getByRole('button', { name: 'Factory', exact: true }).click();
  state.nextError = { pathMatch: '/contract', method: 'PATCH', status: 409, code: 'JOB_CHANGED', title: 'Job has changed' };
  await page.getByRole('button', { name: 'Save contract' }).click();
  await expect.element(page.getByRole('alert')).toBeVisible();
  await expect.element(page.getByText(/Click Sync to load the latest version/i)).toBeVisible();

  await page.getByLabelText('Schedule & timezone').fill('bad');
  await expect.element(page.getByText('Invalid cron')).toBeVisible();
  await page.getByRole('button', { name: 'Revert' }).click();
});

it('discards edits, saves instruction versions and compares their changes', async () => {
  const { calls } = await showSeededJobs();
  await page.getByRole('button', { name: 'v1', exact: true }).click();
  await expect.element(page.getByText(/Viewing historical version v1/i)).toBeVisible();
  await page.getByRole('button', { name: 'v2', exact: true }).click();
  const editor = page.getByLabelText('Session instructions in Markdown');
  await editor.fill('# Temp');
  await page.getByRole('button', { name: 'Discard edits' }).click();
  await editor.fill('# Updated CI Triage\n\nCheck release workflows.');
  await page.getByLabelText('Version change note').fill('');
  await editor.click();
  await userEvent.keyboard('{Control>}s{/Control}');
  const verCall = calls.find((c) => c.method === 'POST' && c.url === '/api/connections/conn-1/jobs/ci-triage/versions');
  expect(verCall?.body?.['expectedVersion']).toBe(2);
  await expect.element(page.getByText('Saved ci-triage instructions as v3.')).toBeVisible();

  await editor.fill('# Updated CI Triage\n\nCheck release workflows.\n\nAdd retry note.');
  await page.getByLabelText('Version change note').fill('Add retry note');
  await page.getByRole('button', { name: 'Save as v4' }).click();
  await expect.element(page.getByText('Saved ci-triage instructions as v4.')).toBeVisible();

  await page.getByRole('tab', { name: /Diff v3 → v4/ }).click();
  await expect.element(page.getByRole('region', { name: 'Instruction line diff' })).toBeVisible();
  await page.getByLabelText('Compare against:').selectOptions('1');
  await expect.element(page.getByRole('tab', { name: /Diff v1 → v4/ })).toBeVisible();
  await page.getByRole('tab', { name: /Instructions \(v4\)/ }).click();

});

it('expands the studio, pauses and resumes jobs, and clears the register filters', async () => {
  const { calls } = await showSeededJobs();
  await page.getByRole('button', { name: 'Expand' }).click();
  await expect.element(page.getByRole('button', { name: 'Show contract' })).toBeVisible();
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  await expect.element(page.getByRole('button', { name: 'Expand' })).toBeVisible();
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }));

  await page.getByRole('button', { name: 'Pause' }).click();
  expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/status') && c.body?.['status'] === 'paused')).toBe(true);
  await page.getByRole('button', { name: 'Resume' }).click();
  expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/status') && c.body?.['status'] === 'active')).toBe(true);

  // Filter register statuses across all modes & clear empty filter
  await page.getByLabelText('Status filter').selectOptions('decision');
  await page.getByLabelText('Status filter').selectOptions('failed');
  await page.getByLabelText('Status filter').selectOptions('paused');
  await page.getByLabelText('Status filter').selectOptions('active');
  await page.getByLabelText('Filter jobs').fill('no-such-job');
  await expect.element(page.getByText('No jobs match this filter')).toBeVisible();
  await page.getByRole('button', { name: 'Clear filters' }).click();

  // Select second job (0 executions) and inspect Output tab empty state
  await page.getByRole('button', { name: /pr-digest/ }).click();
  await expect.element(page.getByRole('heading', { name: 'pr-digest', level: 2 })).toBeVisible();
  await page.getByRole('tab', { name: 'Last Run', exact: true }).click();
  await expect.element(page.getByText('No run output yet')).toBeVisible();
});

it('validates blank job creation and requires confirmation to delete the new job', async () => {
  const { calls, state } = await showSeededJobs();
  await page.getByRole('button', { name: 'New job' }).click();
  await page.getByLabelText('Short description').fill('Sweep security findings nightly');
  await page.getByLabelText('New job timezone').selectOptions('Europe/Bucharest');
  await page.getByLabelText('Model & reasoning effort').selectOptions('claude-haiku-4.5');
  await page.getByLabelText('New job reasoning effort').selectOptions('low');
  await page.getByLabelText('Job name').fill('!!!');
  await page.getByRole('button', { name: 'Create job' }).click();
  await expect.element(page.getByText(/Enter a job name/i)).toBeVisible();

  await page.getByLabelText('Job name').fill('ci-triage');
  await page.getByRole('button', { name: 'Create job' }).click();
  await expect.element(page.getByText(/already exists/i)).toBeVisible();

  await page.getByLabelText('Job name').fill('security-sweep');
  await page.getByLabelText(/Schedule \(5-field cron\)/).fill('bad cron');
  await page.getByRole('button', { name: 'Create job' }).click();
  await expect.element(page.getByRole('alert')).toBeVisible();

  await page.getByRole('button', { name: 'Daily 08:00' }).click();
  await page.getByLabelText('New job target branch').fill('');
  await page.getByLabelText(/Session instructions \(Markdown · saved as v1\)/).fill('');
  await page.getByRole('button', { name: 'Factory-managed' }).click();
  await page.getByRole('button', { name: 'Report only' }).click();
  state.nextError = { pathMatch: '/jobs', method: 'POST', status: 409, code: 'JOB_NAME_TAKEN', title: 'Taken' };
  await page.getByRole('button', { name: 'Create job' }).click();
  await expect.element(page.getByText(/already exists on this repository/i)).toBeVisible();

  await page.getByRole('button', { name: 'Create job' }).click();
  await expect.element(page.getByRole('heading', { name: 'security-sweep', level: 2 })).toBeVisible();

  // Delete via two-step confirm (Cancel, Escape, then Confirm delete)
  await page.getByRole('button', { name: 'Delete' }).click();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: 'Delete' }).click();
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  await page.getByRole('button', { name: 'Delete' }).click();
  await page.getByRole('button', { name: 'Confirm delete' }).click();
  expect(calls.some((c) => c.method === 'DELETE' && c.url === '/api/connections/conn-1/jobs/security-sweep')).toBe(true);
  await expect.element(page.getByText('Deleted job security-sweep.')).toBeVisible();
});

it('creates repository jobs from quick-fill recipes and starter templates', async () => {
  await showSeededJobs();
  await page.getByRole('button', { name: 'New job' }).click();
  await page.getByRole('button', { name: 'Nightly CI Failure Triage' }).click();
  await expect.element(page.getByRole('heading', { name: 'nightly-ci-triage', level: 2 })).toBeVisible();

  await page.getByRole('tab', { name: /Starter Templates/ }).click();
  await page.getByRole('button', { name: /Weekly Dependency & CVE Audit/ }).click();
  await expect.element(page.getByText('You can save this job, but BYOC jobs cannot run yet.')).toBeVisible();
  await page.getByRole('button', { name: /Daily PR & Review Digest/ }).click();
  await page.getByRole('button', { name: 'Use this template' }).click();
  await expect.element(page.getByRole('heading', { name: 'daily-pr-digest', level: 2 })).toBeVisible();
  await page.getByRole('tab', { name: /Starter Templates/ }).click();
  await page.getByRole('button', { name: 'Create job from template' }).click();
  await expect.element(page.getByRole('heading', { name: 'daily-pr-digest-2', level: 2 })).toBeVisible();
});

it('uses the New Job form repository and branch when cloning a quick-fill recipe', async () => {
  const repoA = makeRepo({ connectionId: 'conn-a', repositoryId: 'repo-a', name: 'org/repo-a' });
  const repoB = makeRepo({ connectionId: 'conn-b', repositoryId: 'repo-b', name: 'org/repo-b' });
  const state: MockServerState = {
    jobs: [],
    repositories: [repoA, repoB],
  };
  const { calls } = installMockApi(state);

  app = mount(JobsPage, { target, props });
  await expect.element(page.getByText('No scheduled jobs yet')).toBeVisible();

  await page.getByRole('button', { name: 'New job' }).click();
  await page.getByLabelText('Target repository & branch').selectOptions('conn-b');
  await page.getByLabelText('New job target branch').fill('release/v2');
  await page.getByRole('button', { name: 'Nightly CI Failure Triage' }).click();

  const createCall = calls.find((c) => c.method === 'POST' && c.url === '/api/connections/conn-b/jobs');
  expect(createCall).toBeDefined();
  expect((createCall?.body?.['contract'] as Record<string, unknown>)?.['targetBranch']).toBe('release/v2');
  await expect.element(page.getByTestId('readonly-target-repo')).toHaveTextContent('org/repo-b');
  await expect.element(page.getByLabelText('Target branch')).toHaveValue('release/v2');

  // Blank branch falls back to 'main' on the selected repository
  await page.getByRole('button', { name: 'New job' }).click();
  await page.getByLabelText('Target repository & branch').selectOptions('conn-b');
  await page.getByLabelText('New job target branch').fill('   ');
  await page.getByRole('button', { name: 'Daily PR & Review Digest' }).click();

  const fallbackCall = calls.filter((c) => c.method === 'POST' && c.url === '/api/connections/conn-b/jobs').at(-1);
  expect((fallbackCall?.body?.['contract'] as Record<string, unknown>)?.['targetBranch']).toBe('main');
});

it('displays and preserves non-preset IANA timezones in the contract editor', async () => {
  const base = makeSeededJobs()[0]!;
  const tokyoJob: JobDto = {
    ...base,
    contract: { ...base.contract, timezone: 'Asia/Tokyo' },
  };
  const state: MockServerState = {
    jobs: [tokyoJob],
    repositories: [makeRepo()],
  };
  const { calls } = installMockApi(state);

  app = mount(JobsPage, { target, props });
  await expect.element(page.getByLabelText('Timezone')).toHaveValue('Asia/Tokyo');

  // Make an unrelated contract edit (and clear branch to verify fallback to 'main'); Asia/Tokyo must be preserved
  await page.getByRole('button', { name: 'High' }).click();
  await page.getByLabelText('Target branch').fill('   ');
  await page.getByRole('button', { name: 'Save contract' }).click();

  const patchCall = calls.find((c) => c.method === 'PATCH' && c.url.endsWith('/contract'));
  expect((patchCall?.body?.['contract'] as Record<string, unknown>)?.['timezone']).toBe('Asia/Tokyo');
  expect((patchCall?.body?.['contract'] as Record<string, unknown>)?.['targetBranch']).toBe('main');
  await expect.element(page.getByLabelText('Timezone')).toHaveValue('Asia/Tokyo');
});

it('retains both draft panes when Sync discovers a new revision and a filtered execution', async () => {
  const job = makeSeededJobs()[1]!;
  installMockApi({ jobs: [job], repositories: [makeRepo()] });
  app = mount(JobsPage, { target, props });
  const branch = page.getByLabelText('Target branch');
  const instructions = page.getByLabelText('Session instructions in Markdown');
  const note = page.getByLabelText('Version change note');
  await branch.fill('release');
  await instructions.fill('Draft digest');
  await note.fill('Pending revision');
  await page.getByRole('tab', { name: 'Last job runs' }).click();
  const ledger = page.getByRole('region', { name: 'Execution ledger' });
  await expect.element(ledger.getByText('No executions recorded yet.')).toBeVisible();
  await ledger.getByRole('button', { name: 'Failed', exact: true }).click();
  job.updatedAt = '2026-12-15T10:00:00Z';
  job.currentVersion = 2;
  job.versions.push({ ...job.versions[0]!, version: 2, instructions: 'Different published digest' });
  job.executions.push(makeExecution({ number: 1, version: 2 }));
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await expect.element(ledger.getByText('No job runs match this filter.')).toBeVisible();
  await page.getByRole('tab', { name: 'Instructions (v2)' }).click();
  await expect.element(page.getByText(/Viewing historical version v1/)).toBeVisible();
  await expect.element(branch).toHaveValue('release');
  await expect.element(instructions).toHaveValue('Draft digest');
  await expect.element(note).toHaveValue('Pending revision');
  await page.getByRole('button', { name: 'v2', exact: true }).click();
  await expect.element(instructions).toHaveValue('Different published digest');
});

it('reviewing a build reload preserves active and parked work', async () => {
  const drafts = createDrafts();
  const context = shellContext({ drafts });
  const job = makeSeededJobs()[0]!;
  const { spy } = installMockApi({ jobs: [job], repositories: [makeRepo()] });
  const pulse = createShellPulse();
  const reload = vi.fn();
  const banners = mount(ShellBanners, { target, context, props: { pulse, reload, refresh: vi.fn() } });
  try {
    drafts.forConnection(job.connectionId).put('issue', { title: 'Parked item' }, 'Issues');
    app = mount(JobsPage, { target, props, context });
    const note = page.getByLabelText('Version change note');
    await note.fill('Local note');
    pulse.recordInitialBuild('old');
    spy.mockResolvedValueOnce(Response.json({ revision: 'new' }));
    await pulse.checkBuildNow();
    await page.getByRole('button', { name: 'Reload when ready' }).click();
    expect(reload).not.toHaveBeenCalled();
    const review = page.getByRole('dialog', { name: 'Review drafts' });
    await expect.element(review.getByRole('link', { name: 'Issues' })).toHaveAttribute('href', '/issues');
    await expect.element(review.getByRole('link', { name: 'Jobs' })).toHaveAttribute('href', '/jobs');
    expect(review.element().textContent).not.toMatch(/Parked item|Local note/);
    await review.getByRole('button', { name: 'Stay' }).click();
    expect(drafts.areas()).toEqual(expect.arrayContaining(['Issues', 'Jobs']));
    expect(reload).not.toHaveBeenCalled();
    await expect.element(note).toHaveValue('Local note');
    await expect.element(page.getByRole('button', { name: 'Reload when ready' })).toHaveFocus();
    drafts.retireConnection(job.connectionId);
    drafts.queues.put('scroll:1', 210);
    expect(drafts.areas()).toEqual([]);
    await page.getByRole('button', { name: 'Reload when ready' }).click();
    expect(reload).toHaveBeenCalledOnce();
  } finally { await unmount(banners); pulse.dispose(); }
});

it('does not park repository edits after losing checked access during teardown', async () => {
  const drafts = createDrafts();
  const context = shellContext({ drafts });
  const job = makeSeededJobs()[0]!;
  installMockApi({ jobs: [job], repositories: [makeRepo()] });
  app = mount(JobsPage, { target, props, context });
  const branch = page.getByLabelText('Target branch');
  const instructions = page.getByLabelText('Session instructions in Markdown');
  await branch.fill('local');
  expect(drafts.areas()).toEqual(['Jobs']);
  await branch.fill('main');
  expect(drafts.areas()).toEqual([]);
  await instructions.fill('Local edit');
  expect(drafts.areas()).toEqual(['Jobs']);
  await branch.fill('local');
  drafts.retireConnection(job.connectionId);
  await unmount(app);
  expect(drafts.areas()).toEqual([]);
  app = mount(JobsPage, { target, props, context });
  await expect.element(branch).toHaveValue('main');
  await expect.element(instructions).toHaveValue(job.versions[1]!.instructions);
});

it('recovers a parked contract and requires review before replacing a newer saved contract', async () => {
  const jobs = makeSeededJobs();
  const job = jobs[0]!;
  const { calls } = installMockApi({ jobs, repositories: [makeRepo()] });
  const drafts = createDrafts();
  const context = shellContext({ drafts });
  app = mount(JobsPage, { target, props, context });
  const branch = page.getByLabelText('Target branch');
  const save = page.getByRole('button', { name: 'Save contract' });
  await branch.fill('local-release');
  await page.getByRole('button', { name: /pr-digest/ }).click();
  expect(drafts.areas()).toEqual(['Jobs']);
  job.updatedAt = '2026-12-15T10:00:00Z';
  job.contract = { ...job.contract, targetBranch: 'published-elsewhere' };
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await page.getByRole('button', { name: /ci-triage/ }).click();
  await expect.element(branch).toHaveValue('local-release');
  await expect.element(save).toBeDisabled();
  await expect.element(page.getByRole('alert')).toMatchTextContent('published-elsewhere');
  await unmount(app);
  app = mount(JobsPage, { target, props, context });
  await expect.element(branch).toHaveValue('local-release');
  await expect.element(save).toBeDisabled();
  await page.getByRole('button', { name: 'Keep my contract' }).click();
  expect(calls.filter(({ method }) => method === 'PATCH')).toHaveLength(0);
  await save.click();
  await expect.element(page.getByText('Saved execution contract for ci-triage.')).toBeVisible();
  expect(drafts.areas()).toEqual([]);
  expect(calls.find(({ method }) => method === 'PATCH')?.body).toMatchObject({
    expectedUpdatedAt: job.updatedAt, contract: { targetBranch: 'local-release' },
  });
});

it('keeps a parked draft editable when only the job instructions advanced', async () => {
  const jobs = makeSeededJobs();
  const job = jobs[0]!;
  installMockApi({ jobs, repositories: [makeRepo()] });
  app = mount(JobsPage, { target, props });
  const branch = page.getByLabelText('Target branch');
  await branch.fill('release');
  await page.getByRole('button', { name: /pr-digest/ }).click();
  job.updatedAt = '2026-12-15T10:00:00Z';
  job.currentVersion = 3;
  job.versions.push({ ...job.versions[1]!, version: 3, instructions: 'Updated instructions' });
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await page.getByRole('button', { name: /ci-triage/ }).click();
  await expect.element(page.getByLabelText('Session instructions in Markdown')).toHaveValue('Updated instructions');
  await expect.element(branch).toHaveValue('release');
  await expect.element(page.getByRole('button', { name: 'Save contract' })).toBeEnabled();
  await page.getByRole('button', { name: 'Revert' }).click();
  await expect.element(branch).toHaveValue('main');
});

it('marks and discards instruction edits against the selected historical version, not the latest', async () => {
  const job = makeSeededJobs()[0]!;
  installMockApi({ jobs: [job], repositories: [makeRepo()] });
  app = mount(JobsPage, { target, props });
  const tab = page.getByRole('tab', { name: /Instructions/ });
  const editor = page.getByLabelText('Session instructions in Markdown');
  const note = page.getByLabelText('Version change note');
  const discard = page.getByRole('button', { name: 'Discard edits' });
  await page.getByRole('button', { name: 'v1', exact: true }).click();
  await expect.element(tab).not.toHaveClass('dirty');
  await expect.element(discard).not.toBeInTheDocument();
  await editor.fill(job.versions[1]!.instructions);
  await expect.element(tab).toHaveClass('dirty');
  await note.fill('Temporary note');
  await discard.click();
  await expect.element(editor).toHaveValue('# Triage\n\nCheck workflows.');
  await expect.element(note).toHaveValue('');
  await expect.element(tab).not.toHaveClass('dirty');
  await expect.element(page.getByText(/Viewing historical version v1/)).toBeVisible();
});

it.each(['Control', 'Meta'])('saves only valid edits to historical instructions with %s+S', async (modifier) => {
  const { calls } = installMockApi({ jobs: makeSeededJobs(), repositories: [makeRepo()] });
  app = mount(JobsPage, { target, props });
  const editor = page.getByLabelText('Session instructions in Markdown');
  const save = page.getByRole('button', { name: 'Save as v3' });
  const shortcut = `{${modifier}>}s{/${modifier}}`;
  await page.getByRole('button', { name: 'v1', exact: true }).click();
  await expect.element(save).toBeEnabled();
  await editor.click();
  await userEvent.keyboard(shortcut);
  await editor.fill(' ');
  await expect.element(save).toBeDisabled();
  await userEvent.keyboard(shortcut);
  expect(calls.some(({ url }) => url.endsWith('/versions'))).toBe(false);

  await editor.fill('Revised triage');
  await page.getByLabelText('Version change note').fill('Based on v1');
  await userEvent.keyboard(shortcut);
  await expect.element(page.getByText('Saved ci-triage instructions as v3.')).toBeVisible();
  expect(calls.find(({ url }) => url.endsWith('/versions'))?.body).toMatchObject({
    expectedVersion: 2, instructions: 'Revised triage', note: 'Based on v1',
  });
});

it('reopens parked instructions and their note on the original version after another job was selected', async () => {
  const jobs = makeSeededJobs();
  const job = jobs[0]!;
  const { calls } = installMockApi({ jobs, repositories: [makeRepo()] });
  const context = shellContext({});
  app = mount(JobsPage, { target, props, context });
  const editor = page.getByLabelText('Session instructions in Markdown');
  const note = page.getByLabelText('Version change note');
  await editor.fill('Local triage instructions');
  await note.fill('Pending revision');
  await page.getByRole('button', { name: /pr-digest/ }).click();
  job.currentVersion = 3;
  job.versions.push({ ...job.versions[1]!, version: 3, instructions: 'Published elsewhere' });
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  await page.getByRole('button', { name: /ci-triage/ }).click();
  await expect.element(editor).toHaveValue('Local triage instructions');
  await expect.element(note).toHaveValue('Pending revision');
  await expect.element(page.getByText(/Viewing historical version v2/)).toBeVisible();
  await page.getByRole('button', { name: 'v3', exact: true }).click();
  await expect.element(editor).toHaveValue('Published elsewhere');
  await expect.element(note).toHaveValue('');
  await unmount(app);
  app = mount(JobsPage, { target, props, context });
  await expect.element(editor).toHaveValue('Local triage instructions');
  await page.getByRole('button', { name: 'Save as v4' }).click();
  await expect.element(page.getByText('Saved ci-triage instructions as v4.')).toBeVisible();
  expect(calls.find(({ url }) => url.endsWith('/versions'))?.body).toMatchObject({
    expectedVersion: 3, instructions: 'Local triage instructions', note: 'Pending revision',
  });
});

it('keeps a delayed contract save on its originating job without losing later changes on either job', async () => {
  const pending = Promise.withResolvers<void>();
  installMockApi({ jobs: makeSeededJobs(), repositories: [makeRepo()], pendingSave: pending.promise });
  app = mount(JobsPage, { target, props });
  const branch = page.getByLabelText('Target branch');
  await branch.fill('submitted');
  await page.getByRole('button', { name: 'Save contract' }).click();
  await branch.fill('triage-next');
  await page.getByRole('button', { name: /pr-digest/ }).click();
  await branch.fill('digest-next');
  pending.resolve();
  await expect.element(page.getByRole('button', { name: 'Resume' })).toBeEnabled();
  await expect.element(branch).toHaveValue('digest-next');
  await page.getByRole('button', { name: /ci-triage/ }).click();
  await expect.element(branch).toHaveValue('triage-next');
  await page.getByRole('button', { name: 'Revert' }).click();
  await expect.element(branch).toHaveValue('submitted');
});

it('only clears the submitted job version when its instructions finish saving in the background', async () => {
  const pending = Promise.withResolvers<void>();
  installMockApi({ jobs: makeSeededJobs(), repositories: [makeRepo()], pendingSave: pending.promise });
  app = mount(JobsPage, { target, props });
  const editor = page.getByLabelText('Session instructions in Markdown');
  const note = page.getByLabelText('Version change note');
  await editor.fill('Submitted triage');
  await note.fill('Triage update');
  await page.getByRole('button', { name: 'Save as v3' }).click();
  await page.getByRole('button', { name: 'v1', exact: true }).click();
  await editor.fill('Earlier triage draft');
  await page.getByRole('button', { name: /pr-digest/ }).click();
  await editor.fill('Unrelated digest');
  pending.resolve();
  await expect.element(page.getByRole('button', { name: 'Resume' })).toBeEnabled();
  await expect.element(editor).toHaveValue('Unrelated digest');
  await page.getByRole('button', { name: /ci-triage/ }).click();
  await expect.element(editor).toHaveValue('Earlier triage draft');
  await expect.element(page.getByText(/Viewing historical version v1/)).toBeVisible();
  await page.getByRole('button', { name: 'v3', exact: true }).click();
  await expect.element(editor).toHaveValue('Submitted triage');
  await page.getByRole('button', { name: 'v2', exact: true }).click();
  await expect.element(note).toHaveValue('');
  await expect.element(editor).toHaveValue('# Triage\n\nCheck workflows.\nInclude repro command.');
});

it('keeps the selected instruction version and newer text when a save advances the latest version', async () => {
  const pending = Promise.withResolvers<void>();
  installMockApi({ jobs: makeSeededJobs(), repositories: [makeRepo()], pendingSave: pending.promise });
  app = mount(JobsPage, { target, props });
  const editor = page.getByLabelText('Session instructions in Markdown');
  await editor.fill('Sent for save');
  await page.getByRole('button', { name: 'Save as v3' }).click();
  await editor.fill('Later unsubmitted edit');
  await page.getByRole('button', { name: 'v1', exact: true }).click();
  pending.resolve();
  await expect.element(page.getByRole('tab', { name: 'Instructions (v3)' })).toBeVisible();
  await expect.element(editor).toHaveValue('# Triage\n\nCheck workflows.');
  await page.getByRole('button', { name: 'v2', exact: true }).click();
  await expect.element(editor).toHaveValue('Later unsubmitted edit');
});

it('can restore the contract with its draft after narrowing an expanded studio', async () => {
  installMockApi({ jobs: makeSeededJobs(), repositories: [makeRepo()] });
  app = mount(JobsPage, { target, props });
  const branch = page.getByLabelText('Target branch');
  await branch.fill('pending');
  await page.getByRole('button', { name: 'Expand' }).click();
  await expect.element(branch).not.toBeInTheDocument();
  await page.viewport(390, 844);
  const restore = page.getByRole('button', { name: 'Show contract' });
  await expect.element(restore).toBeVisible();
  await restore.click();
  await expect.element(branch).toHaveValue('pending');
  await expect.element(page.getByRole('button', { name: 'Expand' })).toHaveFocus();
});

it('preserves unsaved edits in the untouched pane when saving contract or instructions on the same job', async () => {
  const state: MockServerState = {
    jobs: [makeSeededJobs()[0]!],
    repositories: [makeRepo()],
  };
  const { calls } = installMockApi(state);

  app = mount(JobsPage, { target, props });
  await expect.element(page.getByRole('heading', { name: 'ci-triage', level: 2 })).toBeVisible();

  // Direction 1: Unsaved instructions + changeNote survive saving the contract
  const editor = page.getByLabelText('Session instructions in Markdown');
  const noteInput = page.getByLabelText('Version change note');
  await editor.fill('# Unsaved instruction edits');
  await noteInput.fill('Pending instruction note');

  await page.getByLabelText('Target branch').fill('staging');
  await page.getByRole('button', { name: 'Save contract' }).click();
  await expect.element(page.getByText('Saved execution contract for ci-triage.')).toBeVisible();
  expect(calls.some((c) => c.method === 'PATCH' && c.url.endsWith('/contract'))).toBe(true);
  await expect.element(editor).toHaveValue('# Unsaved instruction edits');
  await expect.element(noteInput).toHaveValue('Pending instruction note');

  // Direction 2: Unsaved contract edits survive saving a new instruction version
  await page.getByLabelText('Target branch').fill('canary');
  await expect.element(page.getByText('Unsaved contract changes')).toBeVisible();

  await page.getByRole('button', { name: 'Save as v3' }).click();
  await expect.element(page.getByText('Saved ci-triage instructions as v3.')).toBeVisible();
  expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/versions'))).toBe(true);
  await expect.element(page.getByLabelText('Target branch')).toHaveValue('canary');
  await expect.element(page.getByText('Unsaved contract changes')).toBeVisible();
  await expect.element(noteInput).toHaveValue('');
});
