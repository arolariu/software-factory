import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import JobsPage from './JobsPage.svelte';
import { JOBS_STORAGE_KEY } from './jobs-model.js';
import '../portal.css';

let target: HTMLDivElement;
let app: ReturnType<typeof mount> | undefined;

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

it('renders the master-detail Jobs workbench, switches runs, saves a contract and instruction version, and resolves staged drafts', async () => {
  vi.stubGlobal('fetch', vi.fn((url: string | URL) => {
    const href = String(url);
    if (href.includes('/api/connections')) return Promise.resolve(new Response(JSON.stringify({ items: [{ name: 'arolariu/live-repo' }] }), { status: 200 }));
    if (href.includes('/api/settings/skills')) return Promise.resolve(new Response(JSON.stringify({ items: [{ name: 'live-skill' }] }), { status: 200 }));
    if (href.includes('/api/settings/mcp-servers')) return Promise.resolve(new Response(JSON.stringify({ items: [{ name: 'live-mcp' }] }), { status: 200 }));
    return Promise.resolve(new Response(JSON.stringify({ items: [] }), { status: 200 }));
  }));

  app = mount(JobsPage, { target });
  await expect.element(page.getByRole('heading', { name: 'Jobs', level: 1 })).toBeVisible();
  await expect.element(page.getByRole('heading', { name: 'nightly-ci-triage', level: 2 })).toBeVisible();

  // Clicking an earlier failed run block updates the selected run evidence bar and Output tab.
  await page.getByRole('button', { name: /Execution #8/ }).click();
  await expect.element(page.getByText(/win-dev-01 was offline/i)).toBeVisible();
  await page.getByRole('button', { name: 'Inspect output' }).click();
  await expect.element(page.getByText(/Runner heartbeat missed/i)).toBeVisible();

  // Clicking back to run #14 lets the owner publish one draft and discard the second.
  await page.getByRole('button', { name: /Execution #14/ }).click();
  await page.getByRole('button', { name: 'Review 2 drafts' }).click();
  await page.getByRole('button', { name: 'Publish to GitHub' }).first().click();
  await expect.element(page.getByText('Draft published to target repository.')).toBeVisible();
  await page.getByRole('button', { name: 'Discard' }).first().click();
  await expect.element(page.getByText('Draft discarded.')).toBeVisible();
  await page.getByRole('button', { name: 'Dismiss' }).click();

  // Historical version preview, discard, save as v5, and diff version comparison.
  await page.getByRole('tab', { name: /Instructions \(v4\)/ }).click();
  await page.getByRole('button', { name: 'v2', exact: true }).click();
  await expect.element(page.getByText(/Viewing historical version v2/i)).toBeVisible();
  await page.getByRole('button', { name: 'v4', exact: true }).click();
  const editor = page.getByLabelText('Session instructions in Markdown');
  await editor.fill('# Temporary edit');
  await page.getByRole('button', { name: 'Discard' }).click();
  await editor.fill('# Updated CI Triage\n\nCheck main workflows and stage drafts.');
  await page.getByLabelText('Version change note').fill('Trimmed prompt');
  await page.getByRole('button', { name: 'Save as v5' }).click();
  await expect.element(page.getByText('Saved nightly-ci-triage instructions as v5.')).toBeVisible();

  await page.getByRole('tab', { name: /Diff v4 → v5/ }).click();
  await expect.element(page.getByRole('region', { name: 'Instruction line diff' })).toBeVisible();
  await page.getByLabelText('Compare against:').selectOptions('1');
  await expect.element(page.getByRole('tab', { name: /Diff v1 → v5/ })).toBeVisible();
});

it('edits live contract controls, toggles BYOC loadouts, runs now, pauses/resumes, expands studio, and filters jobs', async () => {
  app = mount(JobsPage, { target });
  await expect.element(page.getByRole('heading', { name: 'nightly-ci-triage', level: 2 })).toBeVisible();

  // Schedule presets, invalid cron guard, effort, BYOC loadout toggle, revert, then save.
  await page.getByRole('button', { name: 'Daily 08:00' }).click();
  await page.getByRole('button', { name: 'High' }).click();
  await page.getByRole('button', { name: 'dependency-audit', exact: true }).click();
  await page.getByRole('button', { name: 'playwright-mcp', exact: true }).click();
  await page.getByRole('button', { name: 'Draft PR', exact: true }).click();
  await page.getByRole('button', { name: 'Revert' }).click();
  await expect.element(page.getByText('Reverted unsaved contract changes.')).toBeVisible();

  // Switch runtime to Factory (clears skills/MCP on save) and save contract.
  await page.getByRole('button', { name: 'Factory', exact: true }).click();
  await expect.element(page.getByText(/Skills and MCP tools attach to BYOC Runner sessions only/i)).toBeVisible();
  await page.getByRole('button', { name: 'Save contract' }).click();
  await expect.element(page.getByText('Saved execution contract for nightly-ci-triage.')).toBeVisible();

  // Expand studio and exit via Escape.
  await page.getByRole('button', { name: 'Expand' }).click();
  await expect.element(page.getByRole('button', { name: 'Show contract' })).toBeVisible();
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  await expect.element(page.getByRole('button', { name: 'Expand' })).toBeVisible();

  // Pause & resume + Run now.
  await page.getByRole('button', { name: 'Pause' }).click();
  await expect.element(page.getByText('Paused nightly-ci-triage.')).toBeVisible();
  await page.getByRole('button', { name: 'Resume' }).click();
  await expect.element(page.getByText('Resumed nightly-ci-triage.')).toBeVisible();
  await page.getByRole('button', { name: 'Run now' }).click();
  await expect.element(page.getByText(/Started manual execution #15/i)).toBeVisible();
  await new Promise((resolve) => setTimeout(resolve, 1000));

  // Filter jobs by status and search, then clear empty filter state.
  await page.getByLabelText('Status filter').selectOptions('paused');
  await page.getByLabelText('Status filter').selectOptions('failed');
  await page.getByLabelText('Status filter').selectOptions('active');
  await page.getByLabelText('Status filter').selectOptions('decision');
  await page.getByLabelText('Filter jobs').fill('nonexistent-xyz');
  await expect.element(page.getByText('No jobs match this filter')).toBeVisible();
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await expect.element(page.getByRole('button', { name: /daily-pr-digest/ })).toBeVisible();
  await page.getByRole('button', { name: /daily-pr-digest/ }).click();
  await expect.element(page.getByRole('heading', { name: 'daily-pr-digest', level: 2 })).toBeVisible();
});

it('creates a new blank job with validation and clones starter templates', async () => {
  app = mount(JobsPage, { target });

  // Inline creation validation (duplicate name, bad cron, then valid submit).
  await page.getByRole('button', { name: 'New job' }).click();
  await page.getByLabelText('Job name').fill('nightly-ci-triage');
  await page.getByRole('button', { name: 'Create job' }).click();
  await expect.element(page.getByText(/already exists/i)).toBeVisible();

  await page.getByLabelText('Job name').fill('security-sweep');
  await page.getByLabelText(/Schedule \(5-field cron\)/).fill('bad cron');
  await page.getByRole('button', { name: 'Create job' }).click();
  await expect.element(page.getByRole('alert')).toBeVisible();

  await page.getByRole('button', { name: 'Daily 08:00' }).click();
  await page.getByRole('button', { name: 'Factory-managed' }).click();
  await page.getByRole('button', { name: 'Report only' }).click();
  await page.getByRole('button', { name: 'Create job' }).click();
  await expect.element(page.getByRole('heading', { name: 'security-sweep', level: 2 })).toBeVisible();
  await expect.element(page.getByText(/No executions recorded yet/i)).toBeVisible();
  await page.getByRole('button', { name: 'Run now' }).click();
  await new Promise((resolve) => setTimeout(resolve, 1000));

  // Switch to Starter Templates and clone a template into My Jobs.
  await page.getByRole('tab', { name: /Starter Templates/ }).click();
  await page.getByRole('button', { name: /Weekly Dependency & CVE Audit/ }).click();
  await page.getByRole('button', { name: 'Use this template' }).click();
  await expect.element(page.getByRole('heading', { name: 'weekly-dep-audit-2', level: 2 })).toBeVisible();
});

it('requires two-step delete confirmation and shows the onboarding empty state when all jobs are removed', async () => {
  localStorage.setItem(JOBS_STORAGE_KEY, JSON.stringify([]));
  app = mount(JobsPage, { target });
  await expect.element(page.getByText('No scheduled jobs yet')).toBeVisible();
  await page.getByRole('button', { name: 'Load sample jobs' }).click();
  await expect.element(page.getByRole('heading', { name: 'nightly-ci-triage', level: 2 })).toBeVisible();

  await page.getByRole('button', { name: 'Delete' }).click();
  await expect.element(page.getByRole('button', { name: 'Confirm delete' })).toBeVisible();
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  await expect.element(page.getByRole('button', { name: 'Delete' })).toBeVisible();

  await page.getByRole('button', { name: 'Delete' }).click();
  await page.getByRole('button', { name: 'Confirm delete' }).click();
  await expect.element(page.getByText('Deleted job nightly-ci-triage.')).toBeVisible();
});
