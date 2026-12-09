import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import JobsPage from './JobsPage.svelte';
import { FACTORY_WIDE_REPO, JOBS_STORAGE_KEY, type ScheduledJob } from './jobs-model.js';
import '../portal.css';

let target: HTMLDivElement;
let app: ReturnType<typeof mount> | undefined;

function seedStoredJobs(): ScheduledJob[] {
  return [
    {
      id: 'job-ci',
      name: 'ci-triage',
      description: 'Inspect CI failures and stage draft issues.',
      status: 'active',
      cron: '30 7 * * 1-5',
      timezone: 'UTC',
      targetRepo: 'org/repo-a',
      targetBranch: 'main',
      model: 'claude-sonnet-4.6',
      reasoningEffort: 'medium',
      runtime: 'byoc',
      skills: ['ci-triage'],
      mcpServers: ['github-mcp'],
      outputPolicy: 'draft_issues',
      versions: [
        { version: 1, savedAt: '2026-12-01T07:00:00Z', note: 'Initial', body: '# Triage\n\nCheck workflows.' },
        { version: 2, savedAt: '2026-12-08T07:00:00Z', note: 'Added repro', body: '# Triage\n\nCheck workflows.\nInclude repro command.' },
      ],
      executions: [
        { number: 1, startedAt: '2026-12-08T07:30:00Z', durationSec: 18, credits: 0, version: 1, outcome: 'failed', summary: 'Runner offline.', errorDetail: 'Runner heartbeat missed.' },
        {
          number: 2,
          startedAt: '2026-12-09T07:30:00Z',
          durationSec: 94,
          credits: 1.5,
          version: 2,
          outcome: 'needs_decision',
          summary: 'Staged 2 draft work items.',
          drafts: [
            { id: 'd1', kind: 'issue', title: 'Timeout in e2e suite', summary: 'Fails on main.', repository: 'org/repo-a', status: 'pending' },
            { id: 'd2', kind: 'issue', title: 'Timer leak in worker', summary: 'Observed twice.', repository: 'org/repo-a', status: 'pending' },
          ],
        },
      ],
    },
    {
      id: 'job-digest',
      name: 'pr-digest',
      description: 'Daily open PR digest.',
      status: 'paused',
      cron: '0 8 * * *',
      timezone: 'UTC',
      targetRepo: FACTORY_WIDE_REPO,
      targetBranch: 'main',
      model: '',
      reasoningEffort: 'low',
      runtime: 'factory_managed',
      skills: [],
      mcpServers: [],
      outputPolicy: 'report_only',
      versions: [{ version: 1, savedAt: '2026-12-05T08:00:00Z', note: 'Initial', body: '# Digest' }],
      executions: [],
    },
  ];
}

function stubLiveApis() {
  vi.stubGlobal('fetch', vi.fn((url: string | URL) => {
    const href = String(url);
    if (href.includes('/api/connections')) return Promise.resolve(new Response(JSON.stringify({ items: [{ name: 'org/repo-a' }] }), { status: 200 }));
    if (href.includes('/api/settings/skills')) return Promise.resolve(new Response(JSON.stringify({ items: [{ name: 'ci-triage' }, { name: 'dep-audit' }] }), { status: 200 }));
    if (href.includes('/api/settings/mcp-servers')) return Promise.resolve(new Response(JSON.stringify({ items: [{ name: 'github-mcp' }, { name: 'playwright-mcp' }] }), { status: 200 }));
    if (href.includes('/api/copilot/accounts') && !href.includes('/catalog')) {
      return Promise.resolve(new Response(JSON.stringify({ defaultAccountId: 'acc-1', items: [{ id: 'acc-1', state: 'connected' }] }), { status: 200 }));
    }
    if (href.includes('/api/auth/csrf')) return Promise.resolve(new Response(JSON.stringify({ csrfToken: 'tok' }), { status: 200 }));
    if (href.includes('/catalog')) {
      return Promise.resolve(new Response(JSON.stringify({
        models: [
          { id: 'claude-sonnet-4.6', name: 'Claude Sonnet 4.6', policy: 'enabled', reasoning: ['low', 'medium', 'high'], defaultReasoning: 'medium' },
          { id: 'claude-haiku-4.5', name: 'Claude Haiku 4.5', policy: 'enabled', reasoning: ['low'], defaultReasoning: 'low' },
        ],
        quota: null,
        credits: null,
      }), { status: 200 }));
    }
    return Promise.resolve(new Response(JSON.stringify({ items: [] }), { status: 200 }));
  }));
}

beforeEach(async () => {
  localStorage.removeItem(JOBS_STORAGE_KEY);
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({ items: [] }), { status: 200 }))));
  await page.viewport(1440, 900);
  target = document.createElement('div');
  document.body.append(target);
});

afterEach(async () => {
  if (app) await unmount(app);
  app = undefined;
  target.remove();
  vi.unstubAllGlobals();
  localStorage.removeItem(JOBS_STORAGE_KEY);
});

it('starts empty with no mock jobs, handles failed API reads, and guides the owner to templates or a new blank job', async () => {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(null, { status: 500 }))));
  app = mount(JobsPage, { target });
  await expect.element(page.getByRole('heading', { name: 'Jobs', level: 1 })).toBeVisible();
  await expect.element(page.getByText('No scheduled jobs yet')).toBeVisible();
  await expect.element(page.getByText('Select a scheduled job or start from a template')).toBeVisible();

  // Open blank job form, submit non-slug name, close via Cancel then Escape, switch register tabs.
  await page.getByRole('button', { name: 'Create blank job' }).click();
  await page.getByLabelText('Job name').fill('!!!');
  await page.getByRole('button', { name: 'Create job' }).click();
  await expect.element(page.getByText(/Enter a job name/i)).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: 'Create blank job' }).click();
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  await expect.element(page.getByText('Select a scheduled job or start from a template')).toBeVisible();

  await page.getByRole('tab', { name: /Starter Templates/ }).click();
  await page.getByRole('tab', { name: /My Jobs/ }).click();

  // Browse templates (both BYOC and Factory-managed), clone one, inspect Output tab with 0 executions, delete last job.
  await page.getByRole('button', { name: 'Browse starter templates' }).click();
  await page.getByRole('button', { name: /Daily PR & Review Digest/ }).click();
  await expect.element(page.getByText('No skills or MCP (BYOC only)')).toBeVisible();
  await page.getByRole('button', { name: /Weekly Dependency & CVE Audit/ }).click();
  await page.getByRole('button', { name: 'Use this template' }).click();
  await expect.element(page.getByRole('heading', { name: 'weekly-dep-audit', level: 2 })).toBeVisible();
  await expect.element(page.getByText(/No executions recorded yet/i)).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Run now' })).toBeDisabled();
  await page.getByRole('tab', { name: 'Output' }).click();
  await expect.element(page.getByText('No run output yet')).toBeVisible();

  // Invalid cron editing on existing job & deleting the last job returns to empty state.
  await page.getByLabelText('Schedule & timezone').fill('bad');
  await expect.element(page.getByText('Invalid cron')).toBeVisible();
  await page.getByRole('button', { name: 'Delete' }).click();
  await page.getByRole('button', { name: 'Confirm delete' }).click();
  await expect.element(page.getByText('No scheduled jobs yet')).toBeVisible();
});

it('inspects stored executions including Draft PR, resolves staged drafts, and versions and diffs instructions', async () => {
  stubLiveApis();
  const seeded = seedStoredJobs();
  seeded[0]!.executions[1]!.drafts![1]!.kind = 'pr';
  localStorage.setItem(JOBS_STORAGE_KEY, JSON.stringify(seeded));

  app = mount(JobsPage, { target });
  await expect.element(page.getByRole('heading', { name: 'ci-triage', level: 2 })).toBeVisible();

  await page.getByRole('button', { name: /Execution #1/ }).click();
  await expect.element(page.getByText(/Runner offline/i)).toBeVisible();
  await page.getByRole('button', { name: 'Inspect output' }).click();
  await expect.element(page.getByText(/Runner heartbeat missed/i)).toBeVisible();

  await page.getByRole('button', { name: /Execution #2/ }).click();
  await page.getByRole('button', { name: 'Review 2 drafts' }).click();
  await expect.element(page.getByText('Draft PR', { exact: true }).first()).toBeVisible();
  await page.getByRole('button', { name: 'Publish to GitHub' }).first().click();
  await expect.element(page.getByText('Draft published to target repository.')).toBeVisible();
  await page.getByRole('button', { name: 'Discard' }).first().click();
  await expect.element(page.getByText('Draft discarded.')).toBeVisible();
  await page.getByRole('button', { name: 'Dismiss' }).click();

  await page.getByRole('tab', { name: /Instructions \(v2\)/ }).click();
  await page.getByRole('button', { name: 'v1', exact: true }).click();
  await expect.element(page.getByText(/Viewing historical version v1/i)).toBeVisible();
  await page.getByRole('button', { name: 'v2', exact: true }).click();
  const editor = page.getByLabelText('Session instructions in Markdown');
  await editor.fill('# Temp');
  await page.getByRole('button', { name: 'Discard' }).click();
  await editor.fill('# Updated CI Triage\n\nCheck main workflows.');
  await page.getByLabelText('Version change note').fill('');
  await page.getByRole('button', { name: 'Save as v3' }).click();
  await expect.element(page.getByText('Saved ci-triage instructions as v3.')).toBeVisible();

  await page.getByRole('tab', { name: /Diff v2 → v3/ }).click();
  await expect.element(page.getByRole('region', { name: 'Instruction line diff' })).toBeVisible();
  await page.getByLabelText('Compare against:').selectOptions('1');
  await expect.element(page.getByRole('tab', { name: /Diff v1 → v3/ })).toBeVisible();
});

it('edits live contract controls from real catalogs, filters all statuses, creates a blank job, and deletes with two-step confirmation', async () => {
  stubLiveApis();
  const seeded = seedStoredJobs();
  seeded.push({
    ...seeded[1]!,
    id: 'job-failed',
    name: 'failed-job',
    status: 'active',
    executions: [{ number: 1, startedAt: '2026-12-09T07:30:00Z', durationSec: 12, credits: null, version: 1, outcome: 'failed', summary: 'Failed' }],
  });
  localStorage.setItem(JOBS_STORAGE_KEY, JSON.stringify(seeded));

  app = mount(JobsPage, { target });
  await expect.element(page.getByRole('heading', { name: 'ci-triage', level: 2 })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'dep-audit', exact: true })).toBeVisible();

  // Add & remove loadout items, change select controls, save BYOC contract, then switch to Factory and save.
  await page.getByLabelText('Timezone').selectOptions('Europe/Bucharest');
  await page.getByLabelText('Model & reasoning effort').selectOptions('claude-haiku-4.5');
  await page.getByLabelText('Target repository & output policy').selectOptions(FACTORY_WIDE_REPO);
  await page.getByRole('button', { name: 'Daily 08:00' }).click();
  await page.getByRole('button', { name: 'High' }).click();
  await page.getByRole('button', { name: 'dep-audit', exact: true }).click();
  await page.getByRole('button', { name: 'ci-triage', exact: true }).click();
  await page.getByRole('button', { name: 'playwright-mcp', exact: true }).click();
  await page.getByRole('button', { name: 'github-mcp', exact: true }).click();
  await page.getByRole('button', { name: 'Draft PR', exact: true }).click();
  await page.getByRole('button', { name: 'Save contract' }).click();
  await expect.element(page.getByText('Saved execution contract for ci-triage.')).toBeVisible();

  await page.getByRole('button', { name: 'Low' }).click();
  await page.getByRole('button', { name: 'Revert' }).click();
  await expect.element(page.getByText('Reverted unsaved contract changes.')).toBeVisible();

  await page.getByRole('button', { name: 'Factory', exact: true }).click();
  await expect.element(page.getByText(/Skills and MCP tools attach to BYOC Runner sessions only/i)).toBeVisible();
  await page.getByRole('button', { name: 'Save contract' }).click();

  await page.getByRole('button', { name: 'Expand' }).click();
  await expect.element(page.getByRole('button', { name: 'Show contract' })).toBeVisible();
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  await expect.element(page.getByRole('button', { name: 'Expand' })).toBeVisible();
  // Escape when nothing is open is a no-op; non-Escape keys are ignored.
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }));

  await page.getByRole('button', { name: 'Pause' }).click();
  await expect.element(page.getByText('Paused ci-triage.')).toBeVisible();
  await page.getByRole('button', { name: 'Resume' }).click();
  await expect.element(page.getByText('Resumed ci-triage.')).toBeVisible();

  // Filter jobs across every status option, then clear empty filter state.
  await page.getByLabelText('Status filter').selectOptions('decision');
  await page.getByLabelText('Status filter').selectOptions('failed');
  await page.getByLabelText('Status filter').selectOptions('paused');
  await page.getByLabelText('Status filter').selectOptions('active');
  await page.getByLabelText('Filter jobs').fill('no-such-job');
  await expect.element(page.getByText('No jobs match this filter')).toBeVisible();
  await page.getByRole('button', { name: 'Clear filters' }).click();

  // Select another job (with empty model so "Select a model…" placeholder renders).
  await page.getByRole('button', { name: /pr-digest/ }).click();
  await expect.element(page.getByRole('heading', { name: 'pr-digest', level: 2 })).toBeVisible();

  // Create a new blank job with validation, select controls, and empty branch/instructions fallback.
  await page.getByRole('button', { name: 'New job' }).click();
  await page.getByLabelText('New job timezone').selectOptions('Europe/London');
  await page.getByLabelText('Model & reasoning effort').selectOptions('claude-haiku-4.5');
  await page.getByLabelText('New job reasoning effort').selectOptions('high');
  await page.getByLabelText('Target repository & branch').selectOptions('org/repo-a');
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
  await page.getByRole('button', { name: 'Create job' }).click();
  await expect.element(page.getByRole('heading', { name: 'security-sweep', level: 2 })).toBeVisible();

  // Two-step delete confirmation & Escape cancel.
  await page.getByRole('button', { name: 'Delete' }).click();
  await expect.element(page.getByRole('button', { name: 'Confirm delete' })).toBeVisible();
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  await expect.element(page.getByRole('button', { name: 'Delete' })).toBeVisible();

  await page.getByRole('button', { name: 'Delete' }).click();
  await page.getByRole('button', { name: 'Confirm delete' }).click();
  await expect.element(page.getByText('Deleted job security-sweep.')).toBeVisible();
});
