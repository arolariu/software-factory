import { describe, expect, it } from 'vitest';
import {
  averageCredits, createInitialJobs, createJobFromTemplate, describeCron, formatDuration, jobAttention,
  JOBS_STORAGE_KEY, loadJobsState, nextScheduledRuns, parseCron, passRate, saveJobsState, starterTemplates,
} from './jobs-model.js';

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
    const jobs = createInitialJobs();
    expect(jobAttention(jobs[0]!).family).toBe('decision');
    expect(jobAttention(jobs[1]!).family).toBe('working');
    expect(jobAttention(jobs[2]!).family).toBe('ready');
    expect(jobAttention(jobs[3]!).family).toBe('failed');
    expect(jobAttention(jobs[4]!).family).toBe('waiting');
    const singleDraft = {
      ...jobs[0]!,
      executions: [{
        ...jobs[0]!.executions.at(-1)!,
        drafts: [jobs[0]!.executions.at(-1)!.drafts![0]!],
      }],
    };
    expect(jobAttention(singleDraft).label).toBe('1 draft to publish');
  });

  it('computes pass rate, average credits, and duration formatting including empty inputs', () => {
    const [ciJob] = createInitialJobs();
    expect(passRate(ciJob!.executions)).toBe(90);
    expect(averageCredits(ciJob!.executions)).toBe(1.3);
    expect(passRate([])).toBeNull();
    expect(averageCredits([])).toBeNull();
    expect(formatDuration(45)).toBe('45s');
    expect(formatDuration(120)).toBe('2m');
    expect(formatDuration(108)).toBe('1m 48s');
  });

  it('clones starter templates with unique slugs and persists state safely', () => {
    const created = createJobFromTemplate(starterTemplates[0]!, ['nightly-ci-triage'], 'arolariu/software-factory');
    expect(created.name).toBe('nightly-ci-triage-2');
    expect(created.versions).toHaveLength(1);
    expect(created.executions).toEqual([]);
    const factoryTpl = createJobFromTemplate(starterTemplates[2]!, [], 'arolariu/software-factory');
    expect(factoryTpl.targetRepo).toBe('Factory-wide (all repositories)');

    localStorage.setItem(JOBS_STORAGE_KEY, '{bad json');
    expect(loadJobsState().length).toBeGreaterThan(0);
    saveJobsState([created]);
    expect(loadJobsState().map((j) => j.name)).toEqual(['nightly-ci-triage-2']);
    localStorage.removeItem(JOBS_STORAGE_KEY);
  });
});
