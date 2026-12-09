import { describe, expect, it } from 'vitest';
import {
  averageCredits, createJobFromTemplate, describeCron, FACTORY_WIDE_REPO, formatDuration, jobAttention,
  JOBS_STORAGE_KEY, loadJobsState, nextScheduledRuns, parseCron, passRate, saveJobsState, starterTemplates,
  type ScheduledJob,
} from './jobs-model.js';

function makeJob(overrides: Partial<ScheduledJob> = {}): ScheduledJob {
  return {
    id: 'job-1',
    name: 'ci-triage',
    description: 'Triage CI',
    status: 'active',
    cron: '30 7 * * 1-5',
    timezone: 'UTC',
    targetRepo: FACTORY_WIDE_REPO,
    targetBranch: 'main',
    model: 'claude-sonnet-4.6',
    reasoningEffort: 'medium',
    runtime: 'byoc',
    skills: [],
    mcpServers: [],
    outputPolicy: 'draft_issues',
    versions: [{ version: 1, savedAt: '2026-12-09T00:00:00Z', note: 'Initial', body: '# Triage' }],
    executions: [],
    ...overrides,
  };
}

describe('jobs-model', () => {
  it('parses and describes standard and custom cron expressions', () => {
    expect(describeCron('30 7 * * 1-5')).toEqual({ valid: true, text: 'Weekdays at 07:30' });
    expect(describeCron('0 8 * * *')).toEqual({ valid: true, text: 'Daily at 08:00' });
    expect(describeCron('0 9 * * 1')).toEqual({ valid: true, text: 'Every Mon at 09:00' });
    expect(describeCron('0 */6 * * *')).toEqual({ valid: true, text: 'Every 6 hours at :00' });
    expect(describeCron('15 10 1 * *')).toEqual({ valid: true, text: 'Custom schedule (15 10 1 * *)' });
    expect(describeCron('0,30 8-10/2 * * *').valid).toBe(true);
    expect(describeCron('invalid cron').valid).toBe(false);
    expect(parseCron('70 8 * * *')).toBeNull();
    expect(parseCron('0 8/0 * * *')).toBeNull();
    expect(parseCron('0 10-8 * * *')).toBeNull();
    expect(parseCron(', 8 * * *')).toBeNull();
  });

  it('computes the next scheduled fire times with timezone suffix when non-UTC', () => {
    const base = new Date('2026-12-09T10:00:00Z'); // Wednesday
    expect(nextScheduledRuns('30 7 * * 1-5', 'UTC', base, 3)).toEqual(['Thu Dec 10 07:30', 'Fri Dec 11 07:30', 'Mon Dec 14 07:30']);
    expect(nextScheduledRuns('0 9 * * 1', 'Europe/Bucharest', base, 2)).toEqual(['Mon Dec 14 09:00 Bucharest', 'Mon Dec 21 09:00 Bucharest']);
    expect(nextScheduledRuns('bad', 'UTC', base, 3)).toEqual([]);
  });

  it('reserves decision attention strictly for pending drafts', () => {
    const pendingDraft = { id: 'd1', kind: 'issue' as const, title: 'Flake', summary: 'Details', repository: 'org/repo', status: 'pending' as const };
    const decisionJob = makeJob({
      executions: [{ number: 1, startedAt: '2026-12-09T07:30:00Z', durationSec: 60, credits: 1.2, version: 1, outcome: 'needs_decision', summary: 'Staged', drafts: [pendingDraft] }],
    });
    expect(jobAttention(decisionJob)).toEqual({ family: 'decision', label: '1 draft to publish', pendingDrafts: 1 });
    expect(jobAttention(makeJob({
      executions: [{ number: 1, startedAt: '2026-12-09T07:30:00Z', durationSec: 60, credits: 1.2, version: 1, outcome: 'needs_decision', summary: 'Staged', drafts: [pendingDraft, { ...pendingDraft, id: 'd2' }] }],
    })).label).toBe('2 drafts to publish');
    expect(jobAttention(makeJob({
      executions: [{ number: 1, startedAt: '2026-12-09T07:30:00Z', durationSec: 42, credits: null, version: 1, outcome: 'running', summary: 'Running' }],
    })).family).toBe('working');
    expect(jobAttention(makeJob()).family).toBe('ready');
    expect(jobAttention(makeJob({
      executions: [{ number: 1, startedAt: '2026-12-09T07:30:00Z', durationSec: 12, credits: 0, version: 1, outcome: 'failed', summary: 'Offline' }],
    })).family).toBe('failed');
    expect(jobAttention(makeJob({ status: 'paused' })).family).toBe('waiting');
  });

  it('computes pass rate, average credits, and duration formatting including empty inputs', () => {
    const runs = [
      { number: 1, startedAt: '2026-12-08T07:30:00Z', durationSec: 90, credits: 1.4, version: 1, outcome: 'succeeded' as const, summary: 'Ok' },
      { number: 2, startedAt: '2026-12-09T07:30:00Z', durationSec: 10, credits: 0, version: 1, outcome: 'failed' as const, summary: 'Err' },
    ];
    expect(passRate(runs)).toBe(50);
    expect(averageCredits(runs)).toBe(0.7);
    expect(passRate([])).toBeNull();
    expect(averageCredits([])).toBeNull();
    expect(formatDuration(45)).toBe('45s');
    expect(formatDuration(120)).toBe('2m');
    expect(formatDuration(108)).toBe('1m 48s');
  });

  it('starts empty by default, clones starter templates cleanly, and persists state safely', () => {
    localStorage.removeItem(JOBS_STORAGE_KEY);
    expect(loadJobsState()).toEqual([]);

    const created = createJobFromTemplate(starterTemplates[0]!, ['nightly-ci-triage'], 'org/repo', 'claude-sonnet-4.6');
    expect(created.name).toBe('nightly-ci-triage-2');
    expect(created.targetRepo).toBe('org/repo');
    expect(created.model).toBe('claude-sonnet-4.6');
    expect(created.skills).toEqual([]);
    expect(created.mcpServers).toEqual([]);
    expect(created.versions).toHaveLength(1);
    expect(created.executions).toEqual([]);

    const factoryTpl = createJobFromTemplate(starterTemplates[2]!, [], 'org/repo');
    expect(factoryTpl.targetRepo).toBe(FACTORY_WIDE_REPO);
    expect(factoryTpl.model).toBe('');

    localStorage.setItem(JOBS_STORAGE_KEY, '{bad json');
    expect(loadJobsState()).toEqual([]);
    saveJobsState([created]);
    expect(loadJobsState().map((j) => j.name)).toEqual(['nightly-ci-triage-2']);
    localStorage.removeItem(JOBS_STORAGE_KEY);
  });

  it('formats run tones, labels, credits, dates, metrics, and health summaries', async () => {
    const mod = await import('./jobs-model.js');
    const baseRun = { number: 3, startedAt: '2026-12-09T07:30:00Z', durationSec: 90, credits: null, version: 2, outcome: 'running' as const, summary: 'Working' };
    expect(mod.runTileTone('needs_decision')).toBe('decision');
    expect(mod.runTileTone('failed')).toBe('failed');
    expect(mod.runTileTone('running')).toBe('working');
    expect(mod.runTileTone('succeeded')).toBe('ready');
    expect(mod.outcomeLabel('needs_decision')).toBe('Needs publish');
    expect(mod.outcomeLabel('failed')).toBe('Failed');
    expect(mod.outcomeLabel('running')).toBe('Running');
    expect(mod.outcomeLabel('succeeded')).toBe('Succeeded');
    expect(mod.formatRunCredits(baseRun, true)).toBe('live');
    expect(mod.formatRunCredits(baseRun, false)).toBe('running');
    expect(mod.formatRunCredits({ ...baseRun, outcome: 'succeeded' }, true)).toBe('—');
    expect(mod.formatRunCredits({ ...baseRun, outcome: 'succeeded' }, false)).toBe('unmeasured');
    expect(mod.formatRunCredits({ ...baseRun, credits: 1.5 }, true)).toBe('1.5cr');
    expect(mod.formatRunCredits({ ...baseRun, credits: 1.5 }, false)).toBe('1.5 cr');
    expect(mod.formatShortDate('not-a-date')).toBe('not-a-date');
    expect(mod.formatShortDate('2026-12-09T07:30:00Z')).toContain('UTC');
    expect(mod.runTileMetric({ ...baseRun, outcome: 'needs_decision', drafts: [{ id: 'a', kind: 'pr', title: 't', summary: 's', repository: 'r', status: 'pending' }] })).toBe('1 draft');
    expect(mod.runTileMetric({ ...baseRun, outcome: 'needs_decision' })).toBe('1 draft');
    expect(mod.runTileMetric({ ...baseRun, outcome: 'failed' })).toBe('failed');
    expect(mod.runTileMetric(baseRun)).toBe('live');
    expect(mod.jobMetricsText(makeJob())).toBe('Not run yet');
    expect(mod.jobMetricsText(makeJob({ executions: [{ ...baseRun, outcome: 'succeeded', credits: null }] }))).toBe('100% ok');
    expect(mod.jobMetricsText(makeJob({ executions: [{ ...baseRun, outcome: 'succeeded', credits: 1.2 }] }))).toBe('100% ok · 1.2 cr avg');
    expect(mod.healthMetaText(makeJob(), 'Thu 07:30')).toBe('Next fire: Thu 07:30');
    expect(mod.healthMetaText(makeJob({ status: 'paused' }), 'Thu 07:30')).toBe('Schedule paused');
    expect(mod.healthMetaText(makeJob(), undefined)).toBe('Check cron syntax');
    expect(mod.runSummaryHeading(baseRun)).toContain('Run #3');
    expect(mod.runAriaLabel(baseRun)).toContain('Execution #3');

    // loadFactoryCatalogs handles missing/needs_auth accounts, null models, and live catalogs.
    const ac = new AbortController();
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = async (url) => {
        const href = String(url);
        if (href.includes('/api/connections')) return Response.json({ items: [{ name: 'org/a' }, { name: '' }] });
        if (href.includes('/api/settings/skills')) return Response.json({});
        if (href.includes('/api/settings/mcp-servers')) return new Response(null, { status: 500 });
        return Response.json({ items: [{ id: 'a1', state: 'connected' }] });
      };
      const loaded = await mod.loadFactoryCatalogs(async () => ({
        models: [{ id: 'm1', policy: 'enabled' }, { id: 'm2', policy: 'disabled' }],
      }), ac.signal);
      expect(loaded).toEqual({ repos: [FACTORY_WIDE_REPO, 'org/a'], models: ['m1'], skills: [], mcpServers: [] });

      globalThis.fetch = async () => Response.json({ items: [{ id: 'a1', state: 'needs_auth' }] });
      const needsAuth = await mod.loadFactoryCatalogs(async () => ({ models: null }), ac.signal);
      expect(needsAuth.models).toEqual([]);

      globalThis.fetch = async () => Response.json({});
      const emptyAccounts = await mod.loadFactoryCatalogs(async () => ({ models: null }), ac.signal);
      expect(emptyAccounts.models).toEqual([]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
