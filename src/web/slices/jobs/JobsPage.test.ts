import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { BrowserIngestRecord, TelemetryConfigResponse } from '../../../shared/core/telemetry-schemas.js';
import type { ArtifactBranchDriftResponse } from '../../../shared/slices/artifacts/schemas.js';
import type { JobDto } from '../../../shared/slices/jobs/schemas.js';
import { listJobs } from './api.js';
import { loadFactoryCatalogs } from './model.js';
import { getBrowserTelemetry, initBrowserTelemetry } from '../../shell/telemetry/bootstrap/bootstrap.js';
import JobsPage from './JobsPage.svelte';
import Portal from '../../routes/Portal.test-helper.svelte';
import { shellContext } from '../../shell/context.js';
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

const ENABLED_TELEMETRY_CONFIG: TelemetryConfigResponse = {
  enabled: true,
  serviceName: 'software-factory-web',
  serviceVersion: '0.1.0',
  deploymentEnvironment: 'test',
  samplingRatio: 1,
  ingestPath: '/api/telemetry/ingest',
  flushIntervalMs: 60_000,
};

function allIngestedTelemetryRecords(calls: readonly (readonly unknown[])[]): BrowserIngestRecord[] {
  return calls
    .filter(([url, init]) => String(url) === '/api/telemetry/ingest' && (init as RequestInit | undefined)?.method === 'POST')
    .flatMap(([, rawInit]) => {
      const body = JSON.parse(String((rawInit as RequestInit | undefined)?.body ?? '{}')) as { records?: BrowserIngestRecord[] };
      return body.records ?? [];
    });
}

it('loads persisted jobs from GET /api/jobs without localStorage, supports Sync, and guides initialization when no branch is ready', async () => {
  const getItemSpy = vi.spyOn(Storage.prototype, 'getItem');
  const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');

  const uninitializedRepo = makeRepo({
    connectionId: 'conn-init',
    name: 'org/uninit-repo',
    artifactBranch: null,
  });
  const syncedJob: JobDto = {
    ...makeSeededJobs()[1]!,
    id: 'remote-job',
    connectionId: 'conn-init',
    targetRepo: 'org/uninit-repo',
    name: 'remote-job',
    status: 'active',
  };
  const state: MockServerState = {
    jobs: [],
    repositories: [uninitializedRepo],
    onSync: (body) => {
      if (!body?.['connectionId']) {
        state.jobs = [syncedJob];
      }
      return { items: state.jobs, repositories: state.repositories, syncedCount: 1 };
    },
  };
  const { calls } = installMockApi(state);

  app = mount(JobsPage, { target, props });
  await expect.element(page.getByRole('heading', { name: 'Jobs', level: 1 })).toBeVisible();
  await expect.element(page.getByText('No scheduled jobs yet')).toBeVisible();
  expect(calls.some((c) => c.method === 'GET' && c.url === '/api/jobs')).toBe(true);
  expect(getItemSpy).not.toHaveBeenCalled();
  expect(setItemSpy).not.toHaveBeenCalled();

  // Opening New job when no repo branch is ready shows inline Initialize artifact branch guidance and disables Create job.
  await page.getByRole('button', { name: 'Browse starter templates' }).click();
  await expect.element(page.getByText(/A connected GitHub repository with a ready artifact branch is required/i)).toBeVisible();
  await page.getByRole('button', { name: 'Initialize artifact branch' }).nth(1).click();
  expect(calls.some((c) => c.method === 'POST' && c.url === '/api/connections/conn-init/artifacts/branch/initialize')).toBe(true);
  await expect.element(page.getByRole('button', { name: 'Create job from template' })).toBeEnabled();
  await page.getByRole('tab', { name: /My Jobs/ }).click();

  // Open blank job form, cancel via button and Escape, then trigger Sync (both error and success).
  await page.getByRole('button', { name: 'Create blank job' }).click();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: 'New blank job' }).click();
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  await expect.element(page.getByText('Select a scheduled job or start from a template')).toBeVisible();

  state.nextError = { pathMatch: '/api/jobs/sync', method: 'POST', status: 502, code: 'PROVIDER_ERROR', title: 'Provider failed' };
  await page.getByRole('button', { name: 'Sync' }).click();
  await expect.element(page.getByText('Provider failed')).toBeVisible();
  await page.getByRole('button', { name: 'Dismiss' }).first().click();

  await page.getByRole('button', { name: 'Sync' }).click();
  expect(calls.some((c) => c.method === 'POST' && c.url === '/api/jobs/sync')).toBe(true);
  await expect.element(page.getByRole('heading', { name: 'remote-job', level: 2 })).toBeVisible();
  await page.getByRole('button', { name: 'Dismiss' }).click();
});

it('keeps the studio open on Escape, restores focus and never transfers consent across jobs or access loss', async () => {
  const previous = location.href, title = document.title, entry = history.state;
  const access = Promise.withResolvers<Response>();
  const state: MockServerState = { jobs: makeSeededJobs().reverse(), repositories: [makeRepo()] };
  const { spy, writes } = installMockApi(state);
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/me') return Response.json({ user: { id: 'owner', displayName: 'Owner' }, accounts: [] });
    if (url === '/api/connections') return Response.json({ items: [{
      id: 'conn-1', repoId: 'repo-1', name: 'org/repo-a', repositoryUrl: 'https://github.com/org/repo-a',
      provider: 'github', host: 'github.com', accountLabel: 'owner', state: 'connected', access: 'checked',
    }] });
    if (url === '/api/access-checks') return access.promise;
    return spy(url, init);
  });
  history.replaceState(null, '', '/jobs');
  try {
    app = mount(Portal, { target });
    const btn = (name: string) => page.getByRole('button', { name, exact: true });
    const run = btn('Run now');
    const note = page.getByLabelText('Version change note');
    const prompt = page.getByRole('dialog', { name: 'Run the saved job?' });
    await btn('Expand').click();
    await note.fill('Unsaved');
    await run.click();
    await expect.element(btn('Keep editing')).toHaveFocus();
    await expect.element(prompt).toMatchTextContent(/Report only.*saves the report/s);
    await userEvent.keyboard('{Escape}');
    await expect.element(run).toHaveFocus();
    await expect.element(btn('Show contract')).toBeVisible();
    await run.click();
    await btn('Keep editing').click();
    await expect.element(run).toHaveFocus();
    await expect.element(note).toHaveValue('Unsaved');
    const competing = run.element() as HTMLButtonElement;
    await run.click();
    competing.click();
    await expect.element(prompt).toBeVisible();
    expect(writes).toEqual([]);
    for (const [width, height, zoom] of [[1440, 900, 1], [1080, 720, 1], [616, 720, 1], [390, 844, 1], [320, 640, 1], [1080, 720, 2]] as const) {
      await page.viewport(width, height);
      target.style.zoom = String(zoom);
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(innerWidth);
      expect(prompt.element().scrollWidth).toBeLessThanOrEqual(prompt.element().clientWidth);
    }
    target.style.zoom = '';
    await btn('Run saved job').click();
    await expect.element(run).toBeDisabled();
    await expect.element(page.getByRole('heading', { name: 'pr-digest' })).toHaveFocus();
    await expect.element(note).toHaveValue('Unsaved');
    expect(writes).toEqual(['POST /api/connections/conn-1/jobs/pr-digest/run']);
    await page.getByRole('button', { name: /ci-triage/ }).click();
    await note.fill('Pending');
    const editor = note.element();
    await run.click();
    state.jobs = []; state.repositories = [];
    access.resolve(Response.json({ items: [] }));
    await expect.poll(() => editor.isConnected).toBe(false);
    await btn('Run saved job').click();
    await expect.element(prompt).not.toBeInTheDocument();
    expect(writes).toEqual(['POST /api/connections/conn-1/jobs/pr-digest/run']);
  } finally {
    if (app) await unmount(app);
    app = undefined;
    history.replaceState(entry, '', previous);
    document.title = title;
  }
});

it('keeps polling during review and rechecks the saved contract after fetching CSRF', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const jobs = makeSeededJobs();
  const job = jobs[0]!;
  job.contract = { ...job.contract, runtime: 'factory_managed', skills: [], mcpServers: [] };
  jobs[1]!.executions.push(makeExecution({ outcome: 'running' }));
  const state: MockServerState = { jobs, repositories: [makeRepo()] };
  const { writes } = installMockApi(state);
  const prompt = Promise.withResolvers<boolean>();
  const ask = vi.fn<(_request: ConfirmRequest) => Promise<boolean>>().mockReturnValueOnce(prompt.promise).mockResolvedValue(true);
  app = mount(JobsPage, { target, props, context: shellContext({ confirm: ask }) });
  const run = page.getByRole('button', { name: 'Run now', exact: true });
  const note = page.getByLabelText('Version change note');
  const branch = page.getByLabelText('Target branch');
  await note.fill('Pending');
  await run.click();
  expect(ask.mock.calls[0]![0].detail).toMatch(/choose which issues to publish/i);
  job.updatedAt = '2026-12-10T12:00:00Z';
  job.contract.targetBranch = 'release';
  await vi.advanceTimersByTimeAsync(5_000);
  await expect.element(branch).toHaveValue('release');
  prompt.resolve(true);
  await expect.element(page.getByRole('alert')).toMatchTextContent(/Sync.*review/i);
  expect(writes).toEqual([]);

  const csrf = Promise.withResolvers<void>();
  state.pendingCsrf = csrf.promise;
  await run.click();
  await expect.element(run).toBeDisabled();
  job.updatedAt = '2026-12-10T13:00:00Z';
  job.contract.targetBranch = 'candidate';
  await vi.advanceTimersByTimeAsync(5_000);
  await expect.element(branch).toHaveValue('candidate');
  csrf.resolve();
  await expect.element(page.getByRole('button', { name: 'Pause', exact: true })).toBeEnabled();
  expect(writes).toEqual([]);
  await expect.element(page.getByRole('alert')).toMatchTextContent(/Sync.*review/i);
  await expect.element(note).toHaveValue('Pending');
});

it('requires review if an edit appears during a clean launch and never treats missing confirmation as consent', async () => {
  const state: MockServerState = { jobs: [makeSeededJobs()[1]!], repositories: [makeRepo()] };
  const { writes } = installMockApi(state);
  app = mount(JobsPage, { target, props });
  const run = page.getByRole('button', { name: 'Run now', exact: true });
  const branch = page.getByLabelText('Target branch');
  await expect.element(run).toBeEnabled();
  const pending = Promise.withResolvers<void>();
  state.pendingCsrf = pending.promise;
  await run.click();
  await branch.fill('local');
  expect(writes).toEqual([]);
  pending.resolve();
  await expect.element(page.getByRole('button', { name: 'Resume', exact: true })).toBeEnabled();
  expect(writes).toEqual([]);
  await run.click();
  await expect.element(branch).toHaveValue('local');
  expect(writes).toEqual([]);
});

it('expires a review on switching repositories even if the same job is reselected', async () => {
  const job = makeSeededJobs()[1]!;
  const other = { ...job, connectionId: 'conn-2', repositoryId: 'repo-2', targetRepo: 'org/repo-b' };
  const { writes } = installMockApi({ jobs: [job, other], repositories: [makeRepo(), makeRepo({
    connectionId: other.connectionId, repositoryId: other.repositoryId, name: other.targetRepo,
  })] });
  const pending = Promise.withResolvers<boolean>();
  const ask = vi.fn().mockReturnValue(pending.promise);
  app = mount(JobsPage, { target, props, context: shellContext({ confirm: ask }) });
  const branch = page.getByLabelText('Target branch');
  await branch.fill('local-only');
  await page.getByRole('button', { name: 'Run now', exact: true }).click();
  await page.getByRole('button', { name: /pr-digest.*org\/repo-b/ }).click();
  await expect.element(branch).toHaveValue('main');
  await page.getByRole('button', { name: /pr-digest.*org\/repo-a/ }).click();
  await expect.element(branch).toHaveValue('local-only');
  pending.resolve(true);
  await new Promise(requestAnimationFrame);
  expect(writes).toEqual([]);
  await expect.element(page.getByRole('alert')).toMatchTextContent(/Sync.*review/i);
});

it('does not roll back a polled revision, completed execution or parked edits when a run response is late', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const pending = Promise.withResolvers<void>();
  const state = { jobs: makeSeededJobs(), repositories: [makeRepo()], pendingRun: pending.promise };
  state.jobs[0]!.contract = { ...state.jobs[0]!.contract, runtime: 'factory_managed', skills: [], mcpServers: [] };
  state.jobs[1]!.executions.push(makeExecution({ outcome: 'running' }));
  const { writes } = installMockApi(state);
  app = mount(JobsPage, { target, props, context: shellContext({ confirm: vi.fn().mockResolvedValue(true) }) });
  const editor = page.getByLabelText('Session instructions in Markdown');
  await page.getByRole('button', { name: 'v1', exact: true }).click();
  await editor.fill('Parked edit');
  await page.getByRole('button', { name: 'v2', exact: true }).click();
  await editor.fill('Active edit');
  await page.getByRole('button', { name: 'Run now', exact: true }).click();
  expect(writes).toEqual(['POST /api/connections/conn-1/jobs/ci-triage/run']);
  const job = state.jobs[0]!;
  job.contract.targetBranch = 'updated';
  job.updatedAt = '2026-12-10T12:00:00Z';
  job.executions[2] = { ...job.executions[2]!, outcome: 'succeeded', summary: 'Already finished.' };
  await vi.advanceTimersByTimeAsync(5_000);
  await expect.element(page.getByLabelText('Target branch')).toHaveValue('updated');
  pending.resolve();
  await expect.element(page.getByRole('button', { name: 'Pause', exact: true })).toBeEnabled();
  await expect.element(page.getByLabelText('Target branch')).toHaveValue('updated');
  await expect.element(page.getByText('Already finished.')).toBeVisible();
  await expect.element(editor).toHaveValue('Active edit');
  await page.getByRole('button', { name: 'v1', exact: true }).click();
  await expect.element(editor).toHaveValue('Parked edit');
});

it('requires Sync before reviewing a stale or unavailable saved job', async () => {
  const repo = makeRepo({ syncErrorCode: 'PROVIDER_ERROR' });
  const job = makeSeededJobs()[1]!;
  const { writes } = installMockApi({ jobs: [job], repositories: [repo] });
  const ask = vi.fn().mockResolvedValue(false);
  app = mount(JobsPage, { target, props, context: shellContext({ confirm: ask }) });
  const run = page.getByRole('button', { name: 'Run now', exact: true });
  const sync = page.getByRole('button', { name: 'Sync', exact: true });
  await page.getByLabelText('Version change note').fill('Pending');
  await run.click();
  expect(ask).not.toHaveBeenCalled();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/Sync.*review/i);
  expect(writes).toEqual([]);
  repo.syncErrorCode = null;
  repo.syncedHeadSha = 'a'.repeat(40);
  await sync.click();
  await run.click();
  expect(ask).not.toHaveBeenCalled();
  repo.syncedHeadSha = repo.artifactBranch!.lastFactoryCommitSha;
  await sync.click();
  await run.click();
  expect(ask).toHaveBeenCalledOnce();
  expect(writes).toEqual(['POST /api/jobs/sync', 'POST /api/jobs/sync']);
});

it('does not review a retained definition after a conflicting save or failed Sync', async () => {
  const state: MockServerState = { jobs: makeSeededJobs(), repositories: [makeRepo()] };
  const { writes } = installMockApi(state);
  const ask = vi.fn().mockResolvedValue(false);
  app = mount(JobsPage, { target, props, context: shellContext({ confirm: ask }) });
  const run = page.getByRole('button', { name: 'Run now', exact: true });
  const sync = page.getByRole('button', { name: 'Sync', exact: true });
  await page.getByLabelText('Target branch').fill('local');
  state.nextError = { pathMatch: '/contract', status: 409, code: 'JOB_CHANGED', title: 'Job changed' };
  await page.getByRole('button', { name: 'Save contract' }).click();
  await run.click();
  expect(ask).not.toHaveBeenCalled();
  await page.getByRole('button', { name: /pr-digest/ }).click();
  await run.click();
  expect(writes.filter((entry) => entry.endsWith('/run'))).toEqual(['POST /api/connections/conn-1/jobs/pr-digest/run']);
  await page.getByRole('button', { name: /ci-triage/ }).click();
  await sync.click();
  state.nextError = { pathMatch: '/jobs/sync', status: 503, code: 'PROVIDER_ERROR', title: 'Unavailable' };
  await sync.click();
  await run.click();
  expect(ask).not.toHaveBeenCalled();
  await expect.element(page.getByRole('alert')).toMatchTextContent(/Sync.*review/i);
  await sync.click();
  await run.click();
  expect(ask).toHaveBeenCalledOnce();
  expect(writes.filter((entry) => entry.endsWith('/run'))).toEqual(['POST /api/connections/conn-1/jobs/pr-digest/run']);
});

it('loads drift diffs on Review drift and enables Acknowledge drift only when valid === true', async () => {
  const driftedRepo = makeRepo({
    connectionId: 'conn-drift',
    name: 'org/drifted-repo',
    artifactBranch: {
      connectionId: 'conn-drift',
      branchName: 'software-factory-artifacts-owner',
      ownerAlias: 'owner',
      state: 'drifted',
      reasonCode: 'EXTERNAL_COMMITS_DETECTED',
      rootCommitSha: 'a'.repeat(40),
      lastFactoryCommitSha: 'b'.repeat(40),
      observedHeadSha: 'c'.repeat(40),
      lastVerifiedAt: '2026-12-10T09:00:00Z',
    },
  });
  const recoveryRepo = makeRepo({
    connectionId: 'conn-rec',
    name: 'org/recovery-repo',
    artifactBranch: {
      connectionId: 'conn-rec',
      branchName: null,
      ownerAlias: null,
      state: 'needs_recovery',
      reasonCode: 'OWNER_ALIAS_UNAVAILABLE',
      rootCommitSha: null,
      lastFactoryCommitSha: null,
      observedHeadSha: null,
      lastVerifiedAt: null,
    },
  });

  const invalidDrift: ArtifactBranchDriftResponse = {
    baseSha: 'b'.repeat(40),
    headSha: 'c'.repeat(40),
    valid: false,
    totalFiles: 1,
    offset: 0,
    limit: 50,
    hasMore: false,
    truncated: false,
    omittedCount: 0,
    files: [{
      path: 'jobs/ci-triage/job.yaml',
      status: 'modified',
      patch: '-cron: "0 8 * * *"\n+cron: "invalid"',
      valid: false,
      validationError: 'Invalid cron expression: "invalid".',
    }],
  };
  const validDrift: ArtifactBranchDriftResponse = {
    baseSha: 'b'.repeat(40),
    headSha: 'd'.repeat(40),
    valid: true,
    totalFiles: 1,
    offset: 0,
    limit: 50,
    hasMore: false,
    truncated: false,
    omittedCount: 0,
    files: [{
      path: 'jobs/ci-triage/job.yaml',
      status: 'modified',
      patch: '--- a/jobs/ci-triage/job.yaml\n+++ b/jobs/ci-triage/job.yaml\n name: ci-triage\n\n-status: active\n+status: paused',
      valid: true,
      validationError: null,
    }],
  };

  const state: MockServerState = {
    jobs: [],
    repositories: [driftedRepo, recoveryRepo],
    driftByConn: { 'conn-drift': invalidDrift },
  };
  const { calls } = installMockApi(state);

  app = mount(JobsPage, { target, props });
  await expect.element(page.getByRole('region', { name: 'Artifact branch status' }).getByText('org/drifted-repo')).toBeVisible();

  // Review invalid drift -> Acknowledge drift must be disabled; Escape closes drift panel
  await page.getByRole('button', { name: 'Review drift' }).click();
  expect(calls.some((c) => c.method === 'GET' && c.url === '/api/connections/conn-drift/artifacts/branch/drift')).toBe(true);
  await expect.element(page.getByText('jobs/ci-triage/job.yaml')).toBeVisible();
  await expect.element(page.getByText(/Invalid cron expression/)).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Acknowledge drift' })).toBeDisabled();
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  await expect.element(page.getByRole('button', { name: 'Acknowledge drift' })).not.toBeInTheDocument();

  // Empty drift file list renders calm message and Close button dismisses it
  state.driftByConn!['conn-drift'] = {
    baseSha: null,
    headSha: null,
    files: [],
    valid: true,
    totalFiles: 0,
    offset: 0,
    limit: 50,
    hasMore: false,
    truncated: false,
    omittedCount: 0,
  };
  await page.getByRole('button', { name: 'Review drift' }).click();
  await expect.element(page.getByText(/No changed job files found/i)).toBeVisible();
  await page.getByRole('button', { name: 'Close' }).click();

  // Switch to valid drift -> Acknowledge drift is enabled and calls POST .../acknowledge-drift
  state.driftByConn!['conn-drift'] = validDrift;
  await page.getByRole('button', { name: 'Review drift' }).click();
  await expect.element(page.getByRole('button', { name: 'Acknowledge drift' })).toBeEnabled();
  await page.getByRole('button', { name: 'Acknowledge drift' }).click();
  expect(calls.some((c) => c.method === 'POST' && c.url === '/api/connections/conn-drift/artifacts/branch/acknowledge-drift')).toBe(true);

  // Recheck on needs_recovery repo
  await page.getByRole('button', { name: 'Recheck' }).click();
  expect(calls.some((c) => c.method === 'POST' && c.url === '/api/connections/conn-rec/artifacts/branch/recheck')).toBe(true);
});

it('handles duplicate job IDs across repositories independently without crashing', async () => {
  const repoA = makeRepo({ connectionId: 'conn-a', repositoryId: 'repo-a', name: 'org/repo-a' });
  const repoB = makeRepo({ connectionId: 'conn-b', repositoryId: 'repo-b', name: 'org/repo-b' });
  const base = makeSeededJobs()[0]!;
  const jobA: JobDto = {
    ...base,
    id: 'nightly-ci-triage',
    name: 'nightly-ci-triage',
    connectionId: 'conn-a',
    repositoryId: 'repo-a',
    targetRepo: 'org/repo-a',
    contract: { ...base.contract, targetBranch: 'main', cron: '30 7 * * 1-5' },
    versions: [{
      version: 1,
      savedAt: '2026-12-01T07:00:00Z',
      note: 'Initial A',
      contractSnapshot: { ...base.contract, targetBranch: 'main', cron: '30 7 * * 1-5' },
      instructions: '# Repo A Triage',
    }],
    currentVersion: 1,
    executions: [],
  };
  const jobB: JobDto = {
    ...base,
    id: 'nightly-ci-triage',
    name: 'nightly-ci-triage',
    connectionId: 'conn-b',
    repositoryId: 'repo-b',
    targetRepo: 'org/repo-b',
    contract: { ...base.contract, targetBranch: 'develop', cron: '0 8 * * *' },
    versions: [{
      version: 1,
      savedAt: '2026-12-02T08:00:00Z',
      note: 'Initial B',
      contractSnapshot: { ...base.contract, targetBranch: 'develop', cron: '0 8 * * *' },
      instructions: '# Repo B Triage',
    }],
    currentVersion: 1,
    executions: [],
  };

  const state: MockServerState = {
    jobs: [jobA, jobB],
    repositories: [repoA, repoB],
  };
  installMockApi(state);

  app = mount(JobsPage, { target, props });
  await expect.element(page.getByTestId('readonly-target-repo')).toHaveTextContent('org/repo-a');
  await expect.element(page.getByLabelText('Target branch')).toHaveValue('main');
  await expect.element(page.getByLabelText('Session instructions in Markdown')).toHaveValue('# Repo A Triage');
  await page.getByLabelText('Target branch').fill('candidate');
  await page.getByLabelText('Session instructions in Markdown').fill('Pending changes to A');
  await page.getByLabelText('Version change note').fill('Repo A only');

  // Select the second job with the same id on org/repo-b
  const repoFilter = page.getByLabelText('Filter jobs by repository');
  await repoFilter.selectOptions('conn-b');
  await expect.element(page.getByRole('button', { name: /nightly-ci-triage.*org\/repo-a/ })).not.toBeInTheDocument();
  await page.getByRole('button', { name: /nightly-ci-triage.*org\/repo-b/ }).click();
  await expect.element(page.getByTestId('readonly-target-repo')).toHaveTextContent('org/repo-b');
  await expect.element(page.getByLabelText('Target branch')).toHaveValue('develop');
  await expect.element(page.getByLabelText('Session instructions in Markdown')).toHaveValue('# Repo B Triage');

  // Switch back to org/repo-a and confirm its distinct contract & instructions are displayed
  await repoFilter.selectOptions('All repositories');
  await page.getByRole('button', { name: /nightly-ci-triage.*org\/repo-a/ }).click();
  await expect.element(page.getByTestId('readonly-target-repo')).toHaveTextContent('org/repo-a');
  await expect.element(page.getByLabelText('Target branch')).toHaveValue('candidate');
  await expect.element(page.getByLabelText('Session instructions in Markdown')).toHaveValue('Pending changes to A');
  await expect.element(page.getByLabelText('Version change note')).toHaveValue('Repo A only');
});

it('projects synced jobs immediately after Initialize and Recheck when ready, and falls back to GET /api/jobs otherwise', async () => {
  const uninitRepo = makeRepo({
    connectionId: 'conn-init-2',
    repositoryId: 'repo-init-2',
    name: 'org/init-repo',
    artifactBranch: null,
  });
  const recoveryRepo = makeRepo({
    connectionId: 'conn-rec-2',
    repositoryId: 'repo-rec-2',
    name: 'org/rec-repo',
    artifactBranch: {
      connectionId: 'conn-rec-2',
      branchName: null,
      ownerAlias: null,
      state: 'needs_recovery',
      reasonCode: 'OWNER_ALIAS_UNAVAILABLE',
      rootCommitSha: null,
      lastFactoryCommitSha: null,
      observedHeadSha: null,
      lastVerifiedAt: null,
    },
  });

  const initSyncedJob: JobDto = {
    ...makeSeededJobs()[1]!,
    id: 'adopted-from-init',
    connectionId: 'conn-init-2',
    repositoryId: 'repo-init-2',
    targetRepo: 'org/init-repo',
    name: 'adopted-from-init',
    status: 'active',
  };
  const recheckSyncedJob: JobDto = {
    ...makeSeededJobs()[1]!,
    id: 'adopted-from-recheck',
    connectionId: 'conn-rec-2',
    repositoryId: 'repo-rec-2',
    targetRepo: 'org/rec-repo',
    name: 'adopted-from-recheck',
    status: 'active',
  };

  let initReady = false;
  let recheckReady = false;
  const state: MockServerState = {
    jobs: [],
    repositories: [uninitRepo, recoveryRepo],
    onBranchAction: (connId, action) => {
      if (action === 'initialize') {
        if (!initReady) {
          return {
            connectionId: connId,
            branchName: 'software-factory-artifacts-owner',
            ownerAlias: 'owner',
            state: 'unavailable',
            reasonCode: 'EMPTY_REPOSITORY',
            rootCommitSha: null,
            lastFactoryCommitSha: null,
            observedHeadSha: null,
            lastVerifiedAt: null,
          };
        }
        return makeRepo({ connectionId: connId }).artifactBranch!;
      }
      if (action === 'recheck') {
        if (!recheckReady) {
          return recoveryRepo.artifactBranch!;
        }
        return makeRepo({ connectionId: connId }).artifactBranch!;
      }
      return makeRepo({ connectionId: connId }).artifactBranch!;
    },
    onSync: (body) => {
      if (body?.['connectionId'] === 'conn-init-2') {
        state.jobs = [...state.jobs, initSyncedJob];
      } else if (body?.['connectionId'] === 'conn-rec-2') {
        state.jobs = [...state.jobs, recheckSyncedJob];
      }
      return { items: state.jobs, repositories: state.repositories, syncedCount: 1 };
    },
  };
  const { calls } = installMockApi(state);

  app = mount(JobsPage, { target, props });
  const branchStatus = page.getByRole('region', { name: 'Artifact branch status' });
  await expect.element(branchStatus.getByText('org/init-repo')).toBeVisible();
  await expect.element(branchStatus.getByText('org/rec-repo')).toBeVisible();

  // Recheck returning non-ready falls back to GET /api/jobs without calling POST /api/jobs/sync
  const getBeforeRecheck = calls.filter((c) => c.method === 'GET' && c.url === '/api/jobs').length;
  await page.getByRole('button', { name: 'Recheck' }).first().click();
  await expect.element(page.getByText('Rechecked artifact branch for org/rec-repo.')).toBeVisible();
  expect(calls.filter((c) => c.method === 'POST' && c.url === '/api/jobs/sync')).toHaveLength(0);
  expect(calls.filter((c) => c.method === 'GET' && c.url === '/api/jobs').length).toBe(getBeforeRecheck + 1);

  // Now Recheck returns ready -> calls POST /api/jobs/sync with { connectionId: 'conn-rec-2' } and immediately projects job
  recheckReady = true;
  await page.getByRole('button', { name: 'Recheck' }).first().click();
  await expect.element(page.getByRole('heading', { name: 'adopted-from-recheck', level: 2 })).toBeVisible();
  expect(calls.some((c) => c.method === 'POST' && c.url === '/api/jobs/sync' && c.body?.['connectionId'] === 'conn-rec-2')).toBe(true);

  // Initialize returning non-ready falls back to GET /api/jobs without calling POST /api/jobs/sync
  const syncCountBeforeInit = calls.filter((c) => c.method === 'POST' && c.url === '/api/jobs/sync').length;
  const getBeforeInit = calls.filter((c) => c.method === 'GET' && c.url === '/api/jobs').length;
  await page.getByRole('button', { name: 'Initialize artifact branch' }).first().click();
  await expect.element(page.getByText('Initialized artifact branch for org/init-repo.')).toBeVisible();
  expect(calls.filter((c) => c.method === 'POST' && c.url === '/api/jobs/sync')).toHaveLength(syncCountBeforeInit);
  expect(calls.filter((c) => c.method === 'GET' && c.url === '/api/jobs').length).toBe(getBeforeInit + 1);

  // Reset org/init-repo back to uninitialized and Initialize returning ready -> syncs & projects immediately
  state.repositories = state.repositories.map((r) => (r.connectionId === 'conn-init-2' ? { ...r, artifactBranch: null } : r));
  await unmount(app);
  app = undefined;

  initReady = true;
  app = mount(JobsPage, { target, props });
  await expect.element(branchStatus.getByText('org/init-repo')).toBeVisible();
  await page.getByRole('button', { name: 'Initialize artifact branch' }).first().click();
  await expect.element(page.getByRole('button', { name: /adopted-from-init/ })).toBeVisible();
  expect(calls.some((c) => c.method === 'POST' && c.url === '/api/jobs/sync' && c.body?.['connectionId'] === 'conn-init-2')).toBe(true);
});

it('paginates drift review files and keeps Acknowledge drift disabled until all changed files are loaded', async () => {
  const driftedRepo = makeRepo({
    connectionId: 'conn-paged',
    name: 'org/paged-drift-repo',
    artifactBranch: {
      connectionId: 'conn-paged',
      branchName: 'software-factory-artifacts-owner',
      ownerAlias: 'owner',
      state: 'drifted',
      reasonCode: 'EXTERNAL_COMMITS_DETECTED',
      rootCommitSha: 'a'.repeat(40),
      lastFactoryCommitSha: 'b'.repeat(40),
      observedHeadSha: 'c'.repeat(40),
      lastVerifiedAt: '2026-12-10T09:00:00Z',
    },
  });

  const page1: ArtifactBranchDriftResponse = {
    baseSha: 'b'.repeat(40),
    headSha: 'c'.repeat(40),
    valid: true,
    totalFiles: 2,
    offset: 0,
    limit: 1,
    hasMore: true,
    truncated: true,
    omittedCount: 1,
    files: [{
      path: 'jobs/job-a/job.yaml',
      status: 'modified',
      patch: '-status: active\n+status: paused',
      valid: true,
      validationError: null,
    }],
  };
  const page2: ArtifactBranchDriftResponse = {
    baseSha: 'b'.repeat(40),
    headSha: 'c'.repeat(40),
    valid: true,
    totalFiles: 2,
    offset: 1,
    limit: 1,
    hasMore: false,
    truncated: false,
    omittedCount: 0,
    files: [{
      path: 'jobs/job-b/job.yaml',
      status: 'added',
      patch: '+name: job-b',
      valid: true,
      validationError: null,
    }],
  };

  let truncatedFinal = false;
  const state: MockServerState = {
    jobs: [],
    repositories: [driftedRepo],
    onGetDrift: (_connId, offset) => {
      if (truncatedFinal) {
        return {
          ...page2,
          files: [page1.files[0]!, page2.files[0]!],
          totalFiles: 5,
          offset: 0,
          hasMore: false,
          truncated: true,
          omittedCount: 3,
        };
      }
      return offset === 0 ? page1 : page2;
    },
  };
  const { calls } = installMockApi(state);

  app = mount(JobsPage, { target, props });
  await expect.element(page.getByText('org/paged-drift-repo')).toBeVisible();

  await page.getByRole('button', { name: 'Review drift' }).click();
  await expect.element(page.getByText('Showing 1 of 2 changed files')).toBeVisible();
  await expect.element(page.getByRole('dialog', { name: /Drift review/ })).toBeVisible();
  await expect.element(page.getByText('jobs/job-a/job.yaml')).toBeVisible();
  await expect.element(page.getByText('Load all remaining changed files before acknowledging drift.')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Acknowledge drift' })).toBeDisabled();

  await page.getByRole('button', { name: 'Load all remaining files' }).click();
  expect(calls.some((c) => c.method === 'GET' && c.url === '/api/connections/conn-paged/artifacts/branch/drift?offset=1')).toBe(true);
  await expect.element(page.getByText('Showing 2 of 2 changed files')).toBeVisible();
  await expect.element(page.getByText('jobs/job-a/job.yaml')).toBeVisible();
  await expect.element(page.getByText('jobs/job-b/job.yaml')).toBeVisible();
  await page.getByRole('button', { name: 'Jump to jobs/job-b/job.yaml' }).click();
  expect(document.activeElement?.textContent).toContain('jobs/job-b/job.yaml');
  await expect.element(page.getByRole('button', { name: 'Load more files' })).not.toBeInTheDocument();
  await expect.element(page.getByRole('button', { name: 'Acknowledge drift' })).toBeEnabled();

  await page.getByRole('button', { name: 'Close' }).click();

  // Fail closed when compare itself was truncated with omittedCount > 0 even when hasMore is false
  truncatedFinal = true;
  await page.getByRole('button', { name: 'Review drift' }).click();
  await expect.element(page.getByText('Load all remaining changed files before acknowledging drift.')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Acknowledge drift' })).toBeDisabled();
});

it('displays lastScheduleProblem inline inside the health header and safely handles empty versions', async () => {
  const base = makeSeededJobs()[0]!;
  const problematicJob: JobDto = {
    ...base,
    id: 'sched-problem-job',
    name: 'sched-problem-job',
    versions: [],
    executions: [],
    lastScheduleProblem: {
      code: 'CAPABILITY_UNAVAILABLE',
      at: '2026-12-10T07:30:00Z',
    },
  };

  installMockApi({ jobs: [problematicJob], repositories: [makeRepo()] });
  app = mount(JobsPage, { target, props });
  await expect.element(page.getByRole('heading', { name: 'sched-problem-job', level: 2 })).toBeVisible();
  await expect.element(page.getByText(/Last scheduled slot skipped.*UTC.*Check the artifact branch and runtime/)).toBeVisible();
  expect(target.textContent).not.toContain('CAPABILITY_UNAVAILABLE');
  expect(getComputedStyle(page.getByText(/Last scheduled slot skipped/).element()).backgroundColor).not.toBe('rgb(255, 240, 215)');
  await expect.element(page.getByRole('tab', { name: 'Instructions (v0)' })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Save as v1' })).toBeDisabled();
});

it('routes jobs api and loadFactoryCatalogs fetches through tracedFetch with traceparent', async () => {
  const seen = new Map<string, string | null>();
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/telemetry/config') return Response.json(ENABLED_TELEMETRY_CONFIG);
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-clients' });
    if (url === '/api/telemetry/ingest') return new Response(null, { status: 204 });
    seen.set(`${(init?.method ?? 'GET').toUpperCase()} ${url}`, new Headers(init?.headers).get('traceparent'));
    if (url === '/api/jobs') return Response.json({ items: [], repositories: [] });
    if (url === '/api/settings/skills') return Response.json({ items: [{ name: 'audit-skill' }] });
    if (url === '/api/settings/mcp-servers') return Response.json({ items: [{ name: 'docs-mcp' }] });
    if (url === '/api/copilot/accounts') return Response.json({ defaultAccountId: null, items: [] });
    return Response.json({});
  });
  vi.stubGlobal('fetch', fetchMock);

  const handle = initBrowserTelemetry({ flushIntervalMs: 60_000 });
  try {
    await handle.ready;
    const controller = new AbortController();
    await listJobs(controller.signal);
    await loadFactoryCatalogs(async () => ({ models: [] }), controller.signal);

    await handle.flush();
    const records = allIngestedTelemetryRecords(fetchMock.mock.calls);

    expect(seen.get('GET /api/jobs')).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(seen.get('GET /api/settings/skills')).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(seen.get('GET /api/settings/mcp-servers')).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(seen.get('GET /api/copilot/accounts')).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);

    const httpRoutes = records
      .filter((r) => r.signal === 'trace' && r.name === 'ui.http.request')
      .map((r) => `${String(r.attrs['http.request.method'])} ${String(r.attrs['http.route'])}`);
    expect(httpRoutes).toContain('GET /api/jobs');
    expect(httpRoutes).toContain('GET /api/settings/skills');
    expect(httpRoutes).toContain('GET /api/copilot/accounts');
  } finally {
    await handle.shutdown();
    const stray = getBrowserTelemetry();
    if (stray) await stray.shutdown();
  }
});

it('wraps JobsPage job pause toggle in ui.action.job.toggle linked to POST /api/connections/:id/jobs/:jobId/status', async () => {
  const jobFixture: JobDto = {
    ...makeSeededJobs()[0]!,
    id: 'job-1',
    connectionId: 'conn-1',
    targetRepo: 'org/repo',
    name: 'nightly-triage',
    description: 'Daily triage',
    status: 'active',
  };
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/telemetry/config') return Response.json(ENABLED_TELEMETRY_CONFIG);
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-job' });
    if (url === '/api/telemetry/ingest') return new Response(null, { status: 204 });
    if (url === '/api/jobs') {
      return Response.json({
        items: [jobFixture],
        repositories: [makeRepo({ connectionId: 'conn-1', name: 'org/repo' })],
      });
    }
    if (url === '/api/settings/skills' || url === '/api/settings/mcp-servers') return Response.json({ items: [] });
    if (url === '/api/copilot/accounts') return Response.json({ defaultAccountId: null, items: [] });
    if (url === '/api/connections/conn-1/jobs/job-1/status' && init?.method === 'POST') {
      return Response.json({ ...jobFixture, status: 'paused', updatedAt: '2026-12-13T10:05:00.000Z' });
    }
    return Response.json({});
  });
  vi.stubGlobal('fetch', fetchMock);

  const handle = initBrowserTelemetry({ flushIntervalMs: 60_000 });
  try {
    await handle.ready;
    app = mount(JobsPage, { target, props });
    const pauseBtn = page.getByRole('button', { name: 'Pause' });
    await expect.element(pauseBtn).toBeVisible();
    await pauseBtn.click();
    await expect.element(page.getByRole('button', { name: 'Resume' })).toBeVisible();

    await handle.flush();
    const records = allIngestedTelemetryRecords(fetchMock.mock.calls);

    const actionSpan = records.find((r) => r.signal === 'trace' && r.name === 'ui.action.job.toggle');
    expect(actionSpan).toBeDefined();
    if (actionSpan?.signal === 'trace') {
      expect(actionSpan.attrs['job.id']).toBe('job-1');
      expect(actionSpan.attrs['connection.id']).toBe('conn-1');
      const childPost = records.find(
        (r) =>
          r.signal === 'trace' &&
          r.name === 'ui.http.request' &&
          r.attrs['http.request.method'] === 'POST' &&
          r.attrs['http.route'] === '/api/connections/:id/jobs/:jobId/status' &&
          r.traceId === actionSpan.traceId &&
          r.parentSpanId === actionSpan.spanId,
      );
      expect(childPost).toBeDefined();
    }
    expect(records.filter((r) => r.signal === 'metric' && r.name === 'ui.actions.count')).toHaveLength(1);
  } finally {
    await handle.shutdown();
    const stray = getBrowserTelemetry();
    if (stray) await stray.shutdown();
  }
});

it.each([401, 403])('does not present denied jobs as an empty register (%s)', async (status) => {
  const { calls } = installMockApi({
    jobs: [], repositories: [],
    nextError: { pathMatch: '/api/jobs', method: 'GET', status, code: 'ACCESS_DENIED', title: 'Access denied' },
  });
  app = mount(JobsPage, { target, props });
  await expect.element(page.getByRole('alert')).toMatchTextContent(/sign-in and repository access/);
  expect(page.getByRole('tab', { name: 'My Jobs (0)' }).elements()).toHaveLength(0);
  expect(page.getByText('No scheduled jobs yet').elements()).toHaveLength(0);
  await page.getByRole('button', { name: 'Retry jobs' }).click();
  await expect.element(page.getByText('No scheduled jobs yet')).toBeVisible();
  expect(calls.filter(({ url }) => url.startsWith('/api/jobs')).map(({ method }) => method)).toEqual(['GET', 'GET']);
});

it('handles empty repositories, initial server errors and empty catalogs gracefully', async () => {
  installMockApi({ jobs: [], repositories: [] });
  app = mount(JobsPage, { target, props });
  await expect.element(page.getByRole('heading', { name: 'Jobs', level: 1 })).toBeVisible();
  await expect.element(page.getByText('No scheduled jobs yet')).toBeVisible();

  // Empty repos guidance in New job form & Starter Templates links to Settings
  await page.getByRole('button', { name: 'Create blank job' }).click();
  await expect.element(page.getByText(/Connect a GitHub repository/i)).toBeVisible();
  await page.getByRole('tab', { name: /Starter Templates/ }).click();
  await expect.element(page.getByText(/Connect a GitHub repository/i)).toBeVisible();
  await unmount(app);
  app = undefined;

  // Non-401 initial load failure surfaces alert banner
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({ code: 'INTERNAL_ERROR', title: 'Server down' }, { status: 500 }))));
  app = mount(JobsPage, { target, props });
  await expect.element(page.getByText('Server down')).toBeVisible();
  expect(page.getByText('No scheduled jobs yet').elements()).toHaveLength(0);
  await unmount(app);
  app = undefined;

  // Empty catalogs (no models/skills/MCP) on a BYOC job with a non-ready branch, plus deleting the last job and initializing from New job form
  const uninitRepo = makeRepo({ connectionId: 'conn-empty', name: 'org/empty-repo', artifactBranch: null });
  const soleJob: JobDto = {
    ...makeSeededJobs()[0]!,
    id: 'sole-byoc',
    connectionId: 'conn-empty',
    targetRepo: 'org/empty-repo',
    name: 'sole-byoc',
    contract: { ...makeSeededJobs()[0]!.contract, model: '', skills: [], mcpServers: [] },
    executions: [],
  };
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok' });
    if (url === '/api/jobs') return Response.json({ items: soleJob ? [soleJob] : [], repositories: [uninitRepo] });
    if (url === '/api/jobs/sync') return Response.json({ items: [soleJob], repositories: [uninitRepo], syncedCount: 2 });
    if (url.endsWith('/artifacts/branch/initialize')) {
      uninitRepo.artifactBranch = makeRepo({ connectionId: 'conn-empty' }).artifactBranch;
      return Response.json(uninitRepo.artifactBranch);
    }
    if (init?.method === 'DELETE') return Response.json({ deleted: true });
    return Response.json({ items: [] });
  }));

  app = mount(JobsPage, { target, props });
  await expect.element(page.getByRole('heading', { name: 'sole-byoc', level: 2 })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Run now' })).toBeDisabled();
  await expect.element(page.getByText(/No skills in this factory yet/i)).toBeVisible();
  await expect.element(page.getByText(/No MCP servers configured yet/i)).toBeVisible();
  await expect.element(page.getByText(/Link a Copilot account/i)).toBeVisible();

  await page.getByRole('button', { name: 'Sync' }).click();
  await expect.element(page.getByText('Synced 2 repositories from GitHub.')).toBeVisible();

  // Initialize from inside New job guidance banner
  await page.getByRole('button', { name: 'New job' }).click();
  await page.getByRole('button', { name: 'Initialize artifact branch' }).nth(1).click();
  await expect.element(page.getByRole('button', { name: 'Create job' })).toBeEnabled();
  await page.getByRole('button', { name: 'Cancel' }).click();

  // Deleting the sole job returns to empty register + empty inspector
  await page.getByRole('button', { name: 'Delete' }).click();
  await page.getByRole('button', { name: 'Confirm delete' }).click();
  await expect.element(page.getByText('No scheduled jobs yet')).toBeVisible();
  await page.getByRole('button', { name: 'Open Starter Templates' }).click();
  await expect.element(page.getByRole('heading', { name: 'Nightly CI Failure Triage', level: 2 })).toBeVisible();
});
