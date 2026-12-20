import { describe, expect, it } from 'vitest';
import * as jobsModel from './model.js';
import { jobGuidance, scheduleProblem } from './contract-guidance.js';
import {
  averageCredits,
  buildTemplateCreateInput,
  canAcknowledgeDrift,
  canInitializeRepoBranch,
  canRecheckRepoBranch,
  canReviewRepoDrift,
  describeCron,
  formatDuration,
  formatPreview,
  hasRunningExecution,
  hasUnloadedDriftFiles,
  isRepoReadyForJobs,
  jobAttention,
  nextAvailableJobSlug,
  nextScheduledRuns,
  olderPendingRunLabel,
  olderPendingRunsFor,
  isValidCron,
  passRate,
  previewSchedule,
  repoBranchLabel,
  repoBranchTone,
  runPendingDraftCount,
  slugifyJobName,
  starterTemplates,
  validateTimezone,
  type ArtifactBranchDrift,
  type JobExecution,
  type JobRepositoryStatus,
  type ScheduledJob,
} from './model.js';

function makeExecution(overrides: Partial<JobExecution> = {}): JobExecution {
  return {
    runKey: 'manual-20261209T073000Z-abcdef',
    number: 1,
    trigger: 'manual',
    scheduledSlot: null,
    version: 1,
    claimedByInstanceId: 'inst-1',
    leaseExpiresAt: '2026-12-09T08:15:00Z',
    startedAt: '2026-12-09T07:30:00Z',
    finishedAt: '2026-12-09T07:31:00Z',
    durationSec: 60,
    runtime: 'factory_managed',
    model: 'claude-sonnet-4.6',
    reasoningEffort: 'medium',
    outputPolicy: 'draft_issues',
    credits: 1.2,
    outcome: 'succeeded',
    summary: 'Completed.',
    errorDetail: null,
    externalRef: null,
    inputSnapshot: null,
    output: null,
    drafts: [],
    ...overrides,
  };
}

function makeJob(overrides: Partial<ScheduledJob> = {}): ScheduledJob {
  const contract = {
    cron: '30 7 * * 1-5',
    timezone: 'UTC',
    targetBranch: 'main',
    model: 'claude-sonnet-4.6',
    reasoningEffort: 'medium' as const,
    runtime: 'byoc' as const,
    skills: [],
    mcpServers: [],
    outputPolicy: 'draft_issues' as const,
    ...overrides.contract,
  };
  return {
    id: 'ci-triage',
    connectionId: 'conn-1',
    repositoryId: 'repo-1',
    targetRepo: 'org/repo-a',
    name: 'ci-triage',
    description: 'Triage CI',
    status: 'active',
    currentVersion: 1,
    createdAt: '2026-12-09T00:00:00Z',
    updatedAt: '2026-12-09T00:00:00Z',
    contract,
    versions: [{
      version: 1,
      savedAt: '2026-12-09T00:00:00Z',
      note: 'Initial',
      contractSnapshot: contract,
      instructions: '# Triage',
    }],
    executions: [],
    ...overrides,
  };
}

function makeRepo(overrides: Partial<JobRepositoryStatus> = {}): JobRepositoryStatus {
  return {
    connectionId: 'conn-1',
    repositoryId: 'repo-1',
    name: 'org/repo-a',
    provider: 'github',
    host: 'github.com',
    artifactBranch: {
      connectionId: 'conn-1',
      branchName: 'software-factory-artifacts-owner',
      ownerAlias: 'owner',
      state: 'ready',
      reasonCode: null,
      rootCommitSha: 'a'.repeat(40),
      lastFactoryCommitSha: 'b'.repeat(40),
      observedHeadSha: 'b'.repeat(40),
      lastVerifiedAt: '2026-12-10T09:00:00Z',
    },
    syncedHeadSha: 'b'.repeat(40),
    lastSyncedAt: '2026-12-10T09:00:00Z',
    syncErrorCode: null,
    ...overrides,
  };
}

describe('jobs-model', () => {
  it('only offers executable output pairs and exposes unknown schedule codes without provider text', () => {
    for (const policy of ['draft_pr', 'draft_issues', 'report_only'] as const) {
      expect(jobGuidance('byoc', policy)).toMatch(/definition only/i);
      expect(jobGuidance('factory_managed', policy) === null).toBe(policy !== 'draft_pr');
      expect(jobGuidance('github_managed', policy) === null).toBe(policy === 'draft_pr');
    }
    expect(jobGuidance('github_managed', 'report_only')).toContain('Draft PR');
    expect(scheduleProblem('NEW_REASON').detail).toBe('NEW_REASON');
    expect(scheduleProblem('untrusted text').detail).toBeUndefined();
    expect(scheduleProblem('constructor').message).toContain('Check');
  });
  it('removes legacy localStorage helpers and FACTORY_WIDE_REPO completely', () => {
    expect('FACTORY_WIDE_REPO' in jobsModel).toBe(false);
    expect('JOBS_STORAGE_KEY' in jobsModel).toBe(false);
    expect('loadJobsState' in jobsModel).toBe(false);
    expect('saveJobsState' in jobsModel).toBe(false);
  });

  it('re-exports IANA-aware cron helpers from shared jobs-cron', () => {
    expect(describeCron('30 7 * * 1-5')).toEqual({ valid: true, text: 'Weekdays at 07:30' });
    expect(describeCron('0 8 * * *')).toEqual({ valid: true, text: 'Daily at 08:00' });
    expect(describeCron('0 9 * * 1')).toEqual({ valid: true, text: 'Every Mon at 09:00' });
    expect(describeCron('0 */6 * * *')).toEqual({ valid: true, text: 'Every 6 hours at :00' });
    expect(describeCron('invalid cron').valid).toBe(false);
    expect(isValidCron('70 8 * * *')).toBe(false);
    expect(isValidCron('0 9 1 * +MON')).toBe(true);
    expect(validateTimezone('America/New_York')).toBe(true);
    expect(validateTimezone('Mars/Olympus')).toBe(false);

    // 2026-12-09T13:30:00Z is 08:30 in America/New_York (EST, UTC-5) and 15:30 in Europe/Bucharest (EET, UTC+2).
    const anchor = new Date('2026-12-09T13:30:00Z');
    expect(nextScheduledRuns('0 9 * * *', 'America/New_York', anchor, 2)).toEqual([
      'Wed Dec 9 09:00 New_York',
      'Thu Dec 10 09:00 New_York',
    ]);
    expect(nextScheduledRuns('0 9 * * *', 'UTC', anchor, 1)).toEqual(['Thu Dec 10 09:00']);
    expect(nextScheduledRuns('0 9 * * *', 'Europe/Bucharest', anchor, 1)).toEqual(['Thu Dec 10 09:00 Bucharest']);
    expect(nextScheduledRuns('bad', 'UTC', anchor, 3)).toEqual([]);
  });

  it('disambiguates only colliding labels and reformats the same instants for other zones', () => {
    const ny = 'America/New_York';
    const result = previewSchedule('*/30 1 * * *', ny, new Date('2026-11-01T04:59Z'));
    expect(result.instants).toHaveLength(3);
    expect(formatPreview(result.instants, ny)).toEqual([
      'Sun Nov 1 01:00 New_York (UTC-04:00)', 'Sun Nov 1 01:30 New_York', 'Sun Nov 1 01:00 New_York (UTC-05:00)',
    ]);
    expect(formatPreview(result.instants, 'UTC')).toEqual(['Sun Nov 1 05:00', 'Sun Nov 1 05:30', 'Sun Nov 1 06:00']);
    expect(formatPreview(result.instants, 'Mars/Olympus')).toEqual([]);
  });

  it('keeps valid sparse schedules distinct from invalid previews', () => {
    const now = new Date('2026-04-01T00:00Z');
    expect(previewSchedule('0 9 29 2 *', 'UTC', now)).toEqual({ valid: true, instants: [] });
    expect(previewSchedule('bad', 'UTC', now)).toEqual({ valid: false, instants: [] });
    expect(previewSchedule('0 9 * * *', 'Mars/Olympus', now)).toEqual({ valid: false, instants: [] });
    const draft = { ...jobsModel.createInitialNewJobForm(), name: 'daily-report', timezone: 'Mars/Olympus' };
    expect(jobsModel.buildBlankJobCreateInput(draft, [])).toEqual({ ok: false, error: 'Choose a valid timezone.' });
  });

  it('keeps all starterTemplates repo-scoped and builds clean create payloads', () => {
    for (const tpl of starterTemplates) {
      expect(tpl.description.toLowerCase()).not.toContain('across connected repositories');
      expect(tpl.instructions.toLowerCase()).not.toContain('across connected repositories');
      expect(tpl.description.toLowerCase()).not.toContain('factory-wide');
    }

    const payload = buildTemplateCreateInput(starterTemplates[0]!, ['nightly-ci-triage'], 'claude-sonnet-4.6', 'develop');
    expect(payload.name).toBe('nightly-ci-triage-2');
    expect(payload.contract.targetBranch).toBe('develop');
    expect(payload.contract.model).toBe('claude-sonnet-4.6');
    expect(payload.contract.skills).toEqual([]);
    expect(payload.contract.mcpServers).toEqual([]);
    expect(payload.versionNote).toContain(starterTemplates[0]!.name);

    expect(slugifyJobName('  Nightly Security Sweep!! ')).toBe('nightly-security-sweep');
    expect(slugifyJobName('!!!')).toBe('');
    expect(nextAvailableJobSlug('ci-triage', ['ci-triage', 'ci-triage-2'])).toBe('ci-triage-3');
  });

  it('reserves decision attention strictly for pending drafts and tracks running state', () => {
    const pendingDraft = {
      id: 'd1',
      kind: 'issue' as const,
      title: 'Flake',
      summary: 'Details',
      body: 'Full body',
      labels: [],
      status: 'pending' as const,
      publishedAt: null,
      publishedUrl: null,
      publishedNumber: null,
    };
    const decisionJob = makeJob({
      executions: [makeExecution({ outcome: 'needs_decision', drafts: [pendingDraft] })],
    });
    expect(jobAttention(decisionJob)).toEqual({ family: 'decision', label: '1 draft to publish', pendingDrafts: 1 });
    expect(jobAttention(makeJob({
      executions: [makeExecution({ outcome: 'needs_decision', drafts: [pendingDraft, { ...pendingDraft, id: 'd2' }] })],
    })).label).toBe('2 drafts to publish');

    const runningJob = makeJob({
      executions: [makeExecution({ outcome: 'running', durationSec: 42, credits: null, finishedAt: null })],
    });
    expect(jobAttention(runningJob).family).toBe('working');
    expect(hasRunningExecution([decisionJob])).toBe(false);
    expect(hasRunningExecution([decisionJob, runningJob])).toBe(true);

    expect(jobAttention(makeJob()).family).toBe('ready');
    expect(jobAttention(makeJob({
      executions: [makeExecution({ outcome: 'failed', durationSec: 12, credits: 0 })],
    })).family).toBe('failed');
    expect(jobAttention(makeJob({ status: 'paused' })).family).toBe('waiting');
  });

  it('computes artifact branch readiness, actions, tones, and labels', () => {
    const ready = makeRepo();
    expect(isRepoReadyForJobs(ready)).toBe(true);
    expect(canInitializeRepoBranch(ready)).toBe(false);
    expect(canRecheckRepoBranch(ready)).toBe(true);
    expect(canReviewRepoDrift(ready)).toBe(false);
    expect(repoBranchTone(ready)).toBe('ready');
    expect(repoBranchLabel(ready)).toBe('Branch ready');

    const pending = makeRepo({ artifactBranch: null });
    expect(isRepoReadyForJobs(pending)).toBe(false);
    expect(canInitializeRepoBranch(pending)).toBe(true);
    expect(canRecheckRepoBranch(pending)).toBe(false);
    expect(repoBranchTone(pending)).toBe('waiting');
    expect(repoBranchLabel(pending)).toBe('Branch not initialized');

    const readyBranch = {
      connectionId: 'conn-1',
      branchName: 'software-factory-artifacts-owner',
      ownerAlias: 'owner',
      rootCommitSha: 'a'.repeat(40),
      lastFactoryCommitSha: 'b'.repeat(40),
      observedHeadSha: 'b'.repeat(40),
      lastVerifiedAt: '2026-12-10T09:00:00Z',
    } as const;

    const driftedExternal = makeRepo({
      artifactBranch: {
        ...readyBranch,
        state: 'drifted',
        reasonCode: 'EXTERNAL_COMMITS_DETECTED',
      },
    });
    expect(canReviewRepoDrift(driftedExternal)).toBe(true);
    expect(canInitializeRepoBranch(driftedExternal)).toBe(false);
    expect(canRecheckRepoBranch(driftedExternal)).toBe(true);
    expect(repoBranchTone(driftedExternal)).toBe('failed');
    expect(repoBranchLabel(driftedExternal)).toBe('Branch drifted');

    const driftedDeleted = makeRepo({
      artifactBranch: {
        ...readyBranch,
        state: 'drifted',
        reasonCode: 'BRANCH_DELETED',
      },
    });
    expect(canInitializeRepoBranch(driftedDeleted)).toBe(true);
    expect(canReviewRepoDrift(driftedDeleted)).toBe(false);

    const provisioning = makeRepo({
      artifactBranch: { ...readyBranch, state: 'provisioning', reasonCode: null },
    });
    expect(repoBranchTone(provisioning)).toBe('working');
    expect(repoBranchLabel(provisioning)).toBe('Branch initializing');

    const recovery = makeRepo({
      artifactBranch: {
        connectionId: 'conn-1',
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
    expect(repoBranchTone(recovery)).toBe('failed');
    expect(repoBranchLabel(recovery)).toBe('Needs recovery');

    const unavailable = makeRepo({
      artifactBranch: { ...readyBranch, state: 'unavailable', reasonCode: 'MISSING_WRITE_PERMISSION' },
    });
    expect(repoBranchTone(unavailable)).toBe('waiting');
    expect(repoBranchLabel(unavailable)).toBe('Branch unavailable');

    const ado = makeRepo({ provider: 'azure_devops', artifactBranch: null });
    expect(isRepoReadyForJobs(ado)).toBe(false);
    expect(canInitializeRepoBranch(ado)).toBe(false);
    expect(canRecheckRepoBranch(ado)).toBe(false);
    expect(canReviewRepoDrift(ado)).toBe(false);
    expect(repoBranchLabel(ado)).toBe('GitHub required');
  });

  it('computes metrics, durations, labels, and loads model/skill/mcp catalogs', async () => {
    const runs = [
      makeExecution({ number: 1, durationSec: 90, credits: 1.4, outcome: 'succeeded' }),
      makeExecution({ number: 2, durationSec: 10, credits: 0, outcome: 'failed' }),
    ];
    expect(passRate(runs)).toBe(50);
    expect(averageCredits(runs)).toBe(0.7);
    expect(passRate([])).toBeNull();
    expect(averageCredits([])).toBeNull();
    expect(formatDuration(45)).toBe('45s');
    expect(formatDuration(120)).toBe('2m');
    expect(formatDuration(108)).toBe('1m 48s');

    const baseRun = makeExecution({ number: 3, durationSec: 90, credits: null, version: 2, outcome: 'running', finishedAt: null });
    expect(jobsModel.runTileTone('needs_decision')).toBe('decision');
    expect(jobsModel.runTileTone('failed')).toBe('failed');
    expect(jobsModel.runTileTone('running')).toBe('working');
    expect(jobsModel.runTileTone('succeeded')).toBe('ready');
    expect(jobsModel.outcomeLabel('needs_decision')).toBe('Needs publish');
    expect(jobsModel.outcomeLabel('failed')).toBe('Failed');
    expect(jobsModel.outcomeLabel('running')).toBe('Running');
    expect(jobsModel.outcomeLabel('succeeded')).toBe('Succeeded');
    expect(jobsModel.formatRunCredits(baseRun, true)).toBe('live');
    expect(jobsModel.formatRunCredits(baseRun, false)).toBe('running');
    expect(jobsModel.formatRunCredits({ ...baseRun, outcome: 'succeeded' }, true)).toBe('—');
    expect(jobsModel.formatRunCredits({ ...baseRun, outcome: 'succeeded' }, false)).toBe('unmeasured');
    expect(jobsModel.formatRunCredits({ ...baseRun, credits: 1.5 }, true)).toBe('1.5cr');
    expect(jobsModel.formatRunCredits({ ...baseRun, credits: 1.5 }, false)).toBe('1.5 cr');
    expect(jobsModel.formatShortDate('not-a-date')).toBe('not-a-date');
    expect(jobsModel.formatShortDate('2026-12-09T07:30:00Z')).toContain('UTC');
    expect(jobsModel.runTileMetric({
      ...baseRun,
      outcome: 'needs_decision',
      drafts: [{
        id: 'a', kind: 'pr', title: 't', summary: 's', body: 'b', labels: [],
        status: 'pending', publishedAt: null, publishedUrl: null, publishedNumber: null,
      }],
    })).toBe('1 draft');
    expect(jobsModel.runTileMetric({ ...baseRun, outcome: 'needs_decision', drafts: [] })).toBe('1 draft');
    expect(jobsModel.runTileMetric({ ...baseRun, outcome: 'failed' })).toBe('failed');
    expect(jobsModel.runTileMetric(baseRun)).toBe('live');
    expect(jobsModel.jobMetricsText(makeJob())).toBe('Not run yet');
    expect(jobsModel.jobMetricsText(makeJob({ executions: [{ ...baseRun, outcome: 'succeeded', credits: null }] }))).toBe('100% ok');
    expect(jobsModel.jobMetricsText(makeJob({ executions: [{ ...baseRun, outcome: 'succeeded', credits: 1.2 }] }))).toBe('100% ok · 1.2 cr avg');
    const schedule = { valid: true, instants: [Date.parse('2026-12-10T07:30Z')] };
    expect(jobsModel.healthMetaText(makeJob(), schedule, 'UTC')).toBe('Next fire: Thu Dec 10 07:30');
    expect(jobsModel.healthMetaText(makeJob({ status: 'paused' }), schedule, 'UTC')).toBe('Schedule paused');
    expect(jobsModel.healthMetaText(makeJob(), { valid: false, instants: [] }, 'UTC')).toBe('Check cron syntax');
    expect(jobsModel.healthMetaText(makeJob(), { valid: true, instants: [] }, 'UTC')).toBe('Next fire: none in the preview window');
    expect(jobsModel.runSummaryHeading(baseRun)).toContain('Run #3');
    expect(jobsModel.runAriaLabel(baseRun)).toContain('Execution #3');
    expect(jobsModel.runNowTitle(true, true)).toContain('already active');
    expect(jobsModel.runNowTitle(false, false)).toContain('artifact branch');
    expect(jobsModel.runNowTitle(false, true)).toContain('manual run');
    expect(jobsModel.externalRefLinks(null)).toEqual([]);
    expect(jobsModel.externalRefLinks({
      pullNumber: null,
      pullUrl: null,
      issueNumber: null,
      issueUrl: null,
      taskId: null,
      taskUrl: null,
    })).toEqual([]);
    expect(jobsModel.externalRefLinks({
      pullNumber: null,
      pullUrl: 'https://github.com/org/repo/pull/1',
      issueNumber: null,
      issueUrl: 'https://github.com/org/repo/issues/2',
      taskId: 't1',
      taskUrl: 'https://github.com/org/repo/tasks/t1',
    })).toEqual([
      { label: 'View PR', url: 'https://github.com/org/repo/pull/1' },
      { label: 'Tracking issue', url: 'https://github.com/org/repo/issues/2' },
      { label: 'Agent task', url: 'https://github.com/org/repo/tasks/t1' },
    ]);
    expect(jobsModel.externalRefLinks({
      pullNumber: 9,
      pullUrl: 'https://github.com/org/repo/pull/9',
      issueNumber: 8,
      issueUrl: 'https://github.com/org/repo/issues/8',
      taskId: null,
      taskUrl: null,
    })).toEqual([
      { label: 'PR #9', url: 'https://github.com/org/repo/pull/9' },
      { label: 'Issue #8', url: 'https://github.com/org/repo/issues/8' },
    ]);
    expect(jobsModel.jobKey(makeJob({ connectionId: 'conn-2', id: 'ci-triage' }))).toBe('conn-2:ci-triage');
    expect(jobsModel.publishedDraftLabel({
      id: 'd1', kind: 'issue', title: 't', summary: 's', body: 'b', labels: [],
      status: 'published', publishedAt: '2026-12-10T00:00:00Z',
      publishedUrl: 'https://github.com/org/repo/issues/5', publishedNumber: 5,
    })).toBe('Issue #5');
    expect(jobsModel.publishedDraftLabel({
      id: 'd2', kind: 'pr', title: 't', summary: 's', body: 'b', labels: [],
      status: 'published', publishedAt: '2026-12-10T00:00:00Z',
      publishedUrl: 'https://github.com/org/repo/pull/7', publishedNumber: 7,
    })).toBe('PR #7');
    expect(jobsModel.publishedDraftLabel({
      id: 'd3', kind: 'pr', title: 't', summary: 's', body: 'b', labels: [],
      status: 'published', publishedAt: '2026-12-10T00:00:00Z',
      publishedUrl: 'https://github.com/org/repo/pull/7', publishedNumber: null,
    })).toBe('View on GitHub');

    const publishingJob = makeJob({
      executions: [
        makeExecution({
          outcome: 'needs_decision',
          drafts: [
            {
              id: 'd-pub',
              kind: 'issue',
              title: 'Publishing issue',
              summary: 'In flight',
              body: 'Details',
              labels: [],
              status: 'publishing',
              publishedAt: null,
              publishedUrl: null,
              publishedNumber: null,
              publishClaimedBy: 'inst-1',
              publishClaimExpiresAt: '2026-12-10T10:20:00Z',
            },
          ],
        }),
      ],
    });
    expect(jobsModel.pendingDraftCount(publishingJob)).toBe(1);
    expect(jobsModel.runTileMetric(publishingJob.executions[0]!)).toBe('1 draft');

    const ac = new AbortController();
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = async (url) => {
        const href = String(url);
        if (href.includes('/api/settings/skills')) return Response.json({ items: [{ name: 'ci-triage' }, { name: '' }] });
        if (href.includes('/api/settings/mcp-servers')) return new Response(null, { status: 500 });
        return Response.json({ items: [{ id: 'a1', state: 'connected' }] });
      };
      const loaded = await jobsModel.loadFactoryCatalogs(async () => ({
        models: [{ id: 'm1', policy: 'enabled' }, { id: 'm2', policy: 'disabled' }],
      }), ac.signal);
      expect(loaded).toEqual({ models: ['m1'], skills: ['ci-triage'], mcpServers: [] });

      globalThis.fetch = async () => Response.json({ items: [{ id: 'a1', state: 'needs_auth' }] });
      const needsAuth = await jobsModel.loadFactoryCatalogs(async () => ({ models: null }), ac.signal);
      expect(needsAuth.models).toEqual([]);

      globalThis.fetch = async () => Response.json({});
      const emptyAccounts = await jobsModel.loadFactoryCatalogs(async () => ({ models: null }), ac.signal);
      expect(emptyAccounts.models).toEqual([]);

      globalThis.fetch = async () => new Response(null, { status: 500 });
      const failedAccounts = await jobsModel.loadFactoryCatalogs(async () => ({ models: null }), ac.signal);
      expect(failedAccounts.models).toEqual([]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('evaluates drift acknowledgement readiness and older pending runs helpers', () => {
    const baseDrift: ArtifactBranchDrift = {
      baseSha: 'a'.repeat(40),
      headSha: 'b'.repeat(40),
      files: [],
      valid: true,
      totalFiles: 2,
      offset: 0,
      limit: 50,
      hasMore: false,
      truncated: false,
      omittedCount: 0,
    };
    expect(hasUnloadedDriftFiles(baseDrift)).toBe(false);
    expect(canAcknowledgeDrift(baseDrift)).toBe(true);
    expect(canAcknowledgeDrift({ ...baseDrift, valid: false })).toBe(false);
    expect(hasUnloadedDriftFiles({ ...baseDrift, hasMore: true })).toBe(true);
    expect(canAcknowledgeDrift({ ...baseDrift, hasMore: true })).toBe(false);
    expect(hasUnloadedDriftFiles({ ...baseDrift, truncated: true, omittedCount: 2 })).toBe(true);
    expect(canAcknowledgeDrift({ ...baseDrift, truncated: true, omittedCount: 2 })).toBe(false);
    expect(canAcknowledgeDrift({ ...baseDrift, truncated: true, omittedCount: 0 })).toBe(true);
    const file = { path: 'jobs/example/job.yaml', status: 'modified' as const, valid: true, validationError: null, patch: null };
    const unavailable = { ...baseDrift, files: [file], totalFiles: 1 };
    expect(canAcknowledgeDrift(unavailable)).toBe(false);
    expect(canAcknowledgeDrift(unavailable, true)).toBe(false);
    expect(canAcknowledgeDrift({ ...unavailable, files: [{ ...file, patch: '' }] })).toBe(true);
    expect(canAcknowledgeDrift({ ...unavailable, valid: false }, true)).toBe(false);
    expect(canAcknowledgeDrift({ ...unavailable, hasMore: true }, true)).toBe(false);

    const draft = {
      id: 'd1', kind: 'issue' as const, title: 'T', summary: 'S', body: 'B', labels: [],
      status: 'pending' as const, publishedAt: null, publishedUrl: null, publishedNumber: null,
    };
    const r1 = makeExecution({ number: 1, outcome: 'needs_decision', drafts: [draft, { ...draft, id: 'd2', status: 'publishing' }] });
    const r2 = makeExecution({ number: 2, outcome: 'needs_decision', drafts: [] });
    const r3 = makeExecution({ number: 3, outcome: 'succeeded', drafts: [draft] });
    const newer = Array.from({ length: 10 }, (_, idx) => makeExecution({ number: idx + 4, outcome: 'succeeded', drafts: [] }));

    expect(runPendingDraftCount(r1)).toBe(2);
    expect(runPendingDraftCount(r2)).toBe(0);
    expect(olderPendingRunsFor(newer)).toEqual([]);
    expect(olderPendingRunsFor([r1, r2, r3, ...newer]).map((r) => r.number)).toEqual([1, 2, 3]);
    expect(olderPendingRunLabel(r1)).toBe('Older run #1 · 2 drafts');
    expect(olderPendingRunLabel(r2)).toBe('Older run #2 · needs decision');
    expect(olderPendingRunLabel(r3)).toBe('Older run #3 · 1 draft');
  });
});
