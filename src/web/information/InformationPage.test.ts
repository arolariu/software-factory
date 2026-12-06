import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import InformationPage from './InformationPage.svelte';

let target: HTMLDivElement;
let app: ReturnType<typeof mount> | undefined;

beforeEach(() => {
  target = document.createElement('div');
  document.body.append(target);
});

afterEach(async () => {
  if (app) await unmount(app);
  app = undefined;
  vi.unstubAllGlobals();
  target.remove();
});

it('documents exactly the three runtimes as a read-only comparison without network access', async () => {
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  app = mount(InformationPage, { target });

  await expect.element(page.getByRole('heading', { name: 'Information', level: 1 })).toBeVisible();
  expect(page.getByRole('heading', { level: 2 }).elements().map((heading) => heading.textContent?.trim())).toEqual([
    'GitHub-managed', 'Factory-managed', 'BYOC (Bring-Your-Own-Compute)', 'Runtime comparison',
  ]);
  expect(target.querySelectorAll('[aria-label="Software Factory runtimes"] > section')).toHaveLength(3);
  expect(target.querySelectorAll('input, select, textarea, button')).toHaveLength(0);
  expect(fetchMock).not.toHaveBeenCalled();

  const text = target.textContent ?? '';
  expect(text).toContain('Available only for GitHub repositories.');
  expect(text).toContain('@copilot and the GitHub API to schedule Copilot agentic sessions.');
  expect(text).toContain('Recommended only for small tasks.');
  expect(text).toContain('Copilot SDK');
  expect(text).toContain('AHP');
  expect(text).toContain('Rust-based worker');
  expect(text).toContain('bi-directional');
  expect(text).toContain('any type of Git repository');
  expect(text).toContain('any task complexity, subject to compute capacity');
});

it('uses a semantic, keyboard-scrollable table that reflows at narrow widths', async () => {
  app = mount(InformationPage, { target });

  const table = page.getByRole('table');
  await expect.element(table).toBeVisible();
  expect(table.getByRole('columnheader').elements().map((heading) => heading.textContent?.trim())).toEqual([
    'Runtime', 'Repository support', 'Recommended task size', 'Compute location', 'Communication',
  ]);
  const region = table.element().closest('[role="region"]');
  expect(region?.getAttribute('tabindex')).toBe('0');

  await page.viewport(480, 720);
  expect(target.querySelector('.runtime-sections')?.getAttribute('class')).toContain('runtime-sections');
  expect(getComputedStyle(region!).overflowX).toBe('auto');
});
