import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import InformationReport from './InformationReport.svelte';
import type { InformationRecordId, InformationSectionId } from './information-content.js';

let target: HTMLDivElement;
let app: ReturnType<typeof mount> | undefined;

beforeEach(() => {
  target = document.createElement('div');
  document.body.append(target);
});

afterEach(async () => {
  if (app) await unmount(app);
  app = undefined;
  target.remove();
});

function mountReport(section: InformationSectionId, record: InformationRecordId, onSelectSection = vi.fn()) {
  app = mount(InformationReport, {
    target,
    props: { selection: { section, record }, onSelectSection },
  });
  return onSelectSection;
}

it('keeps exactly three accordion headers and one exposed report', async () => {
  const onSelectSection = mountReport('runtimes', 'runtime-contract');

  const headers = page.elementLocator(target.querySelector('.report-headers')!).getByRole('button');
  await expect.element(headers.nth(0)).toHaveAccessibleName('The factory');
  await expect.element(headers.nth(1)).toHaveAccessibleName('The runtimes');
  await expect.element(headers.nth(2)).toHaveAccessibleName('Production path');
  expect(headers.elements()).toHaveLength(3);
  expect(target.querySelectorAll('[data-report-panel][data-open="true"]')).toHaveLength(1);
  expect(target.querySelectorAll('[data-record="runtime-contract"]')).toHaveLength(1);

  for (const header of headers.elements()) {
    const controlId = header.getAttribute('aria-controls');
    expect(controlId).toBeTruthy();
    expect(target.querySelector(`#${controlId}`)).not.toBeNull();
  }

  await page.getByRole('button', { name: 'The factory' }).click();
  await page.getByRole('button', { name: 'Production path' }).click();
  expect(onSelectSection).toHaveBeenNthCalledWith(1, 'factory');
  expect(onSelectSection).toHaveBeenNthCalledWith(2, 'path');
});

it('compares both GitHub.com runtimes accurately', async () => {
  mountReport('runtimes', 'runtime-contract');

  const table = page.getByRole('table', { name: 'Runtime comparison' });
  await expect.element(table).toBeVisible();
  expect(table.getByRole('columnheader').elements().map((header) => header.textContent?.trim())).toEqual([
    'Runtime',
    'Repository support',
    'Best fit',
    'Session creation',
    'Compute location',
    'Communication',
    'Session shape',
    'Plan',
    'Review',
    'Customizations',
    'Pull-request output',
  ]);
  expect(table.getByRole('row').elements()).toHaveLength(3);
  const github = table.getByRole('row', { name: /GitHub-managed/ }).element().textContent;
  const factory = table.getByRole('row', { name: /Factory-managed/ }).element().textContent;
  for (const row of [github, factory]) {
    expect(row).toContain('Open GitHub.com issues');
    expect(row).toContain('One draft pull request per run.');
    expect(row).toContain('not owner libraries');
  }
  expect(target.querySelector('.comparison-heading')?.textContent).toMatch(/Classic Git.*Factory-managed only/i);
  expect(github).not.toContain('Classic Git');
  expect(factory).toMatch(/Classic Git.*separate clone/i);
  expect(factory).toMatch(/trusted repositories.*host/i);
  expect(factory).toMatch(/local pull request.*no hosted checks/i);
  expect(github).toContain('@copilot and the GitHub API.');
  expect(factory).toContain('not a container sandbox');
  expect(factory).toContain('file and shell access');
  await page.getByRole('button', { name: 'Execution', exact: true }).click();
  expect(table.getByRole('columnheader').elements().map((cell) => cell.textContent))
    .toEqual(['Runtime', 'Session creation', 'Compute location', 'Communication', 'Session shape']);
  await page.getByRole('button', { name: 'Delivery', exact: true }).click();
  expect(table.getByRole('columnheader').elements().map((cell) => cell.textContent))
    .toEqual(['Runtime', 'Plan', 'Review', 'Customizations', 'Pull-request output']);
  await page.getByRole('button', { name: 'All fields' }).click();
  expect(table.getByRole('columnheader').elements()).toHaveLength(11);
});

it('shows the Factory-managed plan stage on the production chain', async () => {
  mountReport('path', 'factory-direct');

  await expect.element(page.getByRole('heading', {
    name: 'Factory-managed plans locally on a draft pull request.',
  })).toBeVisible();
  expect(target.querySelector<HTMLElement>('.production-chain .on')?.textContent).toContain('Plan');
});

const routeRecords: readonly [InformationSectionId, InformationRecordId, string, string][] = [
  ['path', 'factory-direct', 'Factory-managed plans locally on a draft pull request.', 'draft pull request'],
  ['path', 'github-plan', 'GitHub-managed plans on a draft pull request.', 'Plan files committed'],
];

for (const [section, record, heading, evidence] of routeRecords) {
  it(`renders the ${record} record with route-specific evidence`, async () => {
    mountReport(section, record);
    await expect.element(page.getByRole('heading', { name: heading })).toBeVisible();
    expect(target.textContent).toContain(evidence);
    expect(target.querySelectorAll('input, select, textarea, a')).toHaveLength(0);
  });
}

it('lets the owner jump to stages and runtimes from the stage rail and comparison table', async () => {
  const onSelectRecord = vi.fn();
  app = mount(InformationReport, {
    target,
    props: {
      selection: { section: 'runtimes', record: 'github-managed' },
      onSelectSection: vi.fn(),
      onSelectRecord,
    },
  });

  expect(target.querySelector('tr[data-runtime="github"]')?.getAttribute('data-selected')).toBe('true');

  await page.getByRole('button', { name: 'Stage 3: Implement' }).click();
  expect(onSelectRecord).toHaveBeenLastCalledWith('github-implement');

  await page.getByRole('button', { name: 'Factory-managed' }).click();
  expect(onSelectRecord).toHaveBeenLastCalledWith('factory-managed');

  const githubRow = target.querySelector<HTMLTableRowElement>('tr[data-runtime="github"]')!;
  githubRow.click();
  expect(onSelectRecord).toHaveBeenLastCalledWith('github-managed');

  target.style.inlineSize = '720px';
  const wrap = target.querySelector<HTMLDivElement>('.table-wrap')!;
  wrap.scrollLeft = 120;
  flushSync(() => wrap.dispatchEvent(new Event('scroll')));
  expect(target.querySelector('.table-frame')?.getAttribute('data-scroll-left')).toBe('true');
});

it('ignores row clicks when no record selector is supplied', () => {
  mountReport('runtimes', 'runtime-contract');
  const row = target.querySelector<HTMLTableRowElement>('tr[data-runtime="github"]')!;
  expect(() => row.click()).not.toThrow();
});
