import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import Statistics from './Statistics.svelte';
import { shellContext, type ShellPorts } from './shell/context.js';
import './portal.css';

let target: HTMLDivElement;
let app: ReturnType<typeof mount> | undefined;
let originalUrl: string;
const defaultViewport = { width: window.innerWidth, height: window.innerHeight };

beforeEach(() => {
  originalUrl = location.href;
  target = document.createElement('div');
  document.body.append(target);
});

afterEach(async () => {
  if (app) await unmount(app);
  app = undefined;
  vi.unstubAllGlobals();
  history.replaceState(null, '', originalUrl);
  target.remove();
  if (window.innerWidth !== defaultViewport.width || window.innerHeight !== defaultViewport.height) {
    await page.viewport(defaultViewport.width, defaultViewport.height);
  }
});

function browse(
  path: string,
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
  shell?: Partial<ShellPorts>,
) {
  history.replaceState(null, '', path);
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => handler(url, init)));
  app = mount(Statistics, { target, ...(shell ? { context: shellContext(shell) } : {}) });
}

async function press(label: string) {
  await vi.waitFor(() => {
    const button = [...target.querySelectorAll('button')].find((entry) => entry.textContent?.trim() === label);
    expect(button?.disabled).toBe(false);
    button?.click();
  });
}

const noTasks = {
  activeTasks: 0, completed: 0, failed: 0, stopped: 0, draftPrs: 0,
  credits: { measured: null, unmeasuredTasks: 0 }, weekly: [], repositories: [],
};

async function teamRunLines() {
  const block = page.getByRole('region', { name: 'Team runs' });
  await expect.element(block).toBeVisible();
  return block.getByRole('listitem').elements().map((line) => line.textContent);
}

it('titles the page, and keeps when it was read and Refresh beside the title', async () => {
  browse('/statistics', () => Response.json(noTasks));
  await expect.element(page.getByRole('heading', { level: 1 })).toHaveTextContent('Statistics');
  const header = page.elementLocator(target.querySelector('.page-header') as Element);
  await expect.element(header.getByText('All repositories', { exact: true })).toBeVisible();
  await expect.element(header.getByRole('button', { name: 'Refresh' })).toBeEnabled();
  await expect.element(header.getByText(/^Last read: /)).toBeVisible();
});

it('reports that statistics are unavailable without displaying zeroes', async () => {
  browse('/statistics', () => new Response(null, { status: 503 }));
  await vi.waitFor(() => expect(target.textContent).toContain('Statistics are unavailable'));
  expect(target.querySelector('dl')).toBeNull();
});

it('does not invent a reporting range or repository comparison when no series was measured', async () => {
  browse('/statistics', () => Response.json(noTasks));
  await vi.waitFor(() => expect(target.textContent).toContain('Weekly outcomes'));
  expect(target.textContent).not.toContain('Week starts:');
  expect(target.querySelector('meter')).toBeNull();
  expect(target.textContent).not.toContain('Team runs');
});

it('shows team runs and delivered PRs', async () => {
  browse('/statistics', () => Response.json({
    ...noTasks,
    runs: { active: 2, completed: 5, deliveredPrs: 3, usage: { aiCredits: 41.2, premiumRequests: 0, unmeasuredSessions: 0 } },
  }));
  expect(await teamRunLines()).toEqual(['Active 2 · Completed 5', 'Delivered PRs 3', 'Credits 41.2', 'Premium requests 0']);
  await expect.element(page.getByRole('heading', { level: 2, name: 'Team runs' })).toBeVisible();
  // Its title and lines start where the tables' text does.
  const textStart = (selector: string) => {
    const element = target.querySelector(selector)!;
    return Math.round((element.getBoundingClientRect().left + Number.parseFloat(getComputedStyle(element).paddingLeft)) * 10) / 10;
  };
  expect([textStart('.team-runs h2'), textStart('.team-runs ul')]).toEqual([textStart('caption'), textStart('caption')]);
});

it('shows not measured instead of zero credits', async () => {
  let reads = 0;
  browse('/statistics', () => Response.json({
    ...noTasks,
    runs: { active: 1, completed: 0, deliveredPrs: 0, usage: reads++ === 0
      ? { aiCredits: null, premiumRequests: null, unmeasuredSessions: 3 }
      : { aiCredits: 0, premiumRequests: null, unmeasuredSessions: 2 } },
  }));
  expect(await teamRunLines()).toEqual([
    'Active 1 · Completed 0', 'Delivered PRs 0', 'Credits Not measured (3 sessions not measured)',
  ]);
  // A measured zero is still a measurement.
  await press('Refresh');
  await vi.waitFor(() => expect(target.textContent).toContain('Credits 0 (2 sessions not measured)'));
});

it('shows measured outcomes without treating unknown usage as zero', async () => {
  let calls = 0;
  await page.viewport(1080, 720);
  browse('/statistics', (url) => {
    expect(url).toBe('/api/statistics');
    return Response.json({
      activeTasks: 2, completed: 12, failed: 1, stopped: 2, draftPrs: 7,
      credits: { measured: calls++ ? 10 : null, unmeasuredTasks: 3 },
      repositories: calls === 1 ? [] : [{
        repoId: 'r-catalog', name: 'contoso/catalog-api', activeTasks: 2, completed: 8, stopped: 1, failed: 1, draftPrs: 3,
        credits: { measured: 10, unmeasuredTasks: 3 },
      }], weekly: [
        { weekStart: '2026-11-23', completed: null, credits: 10 },
        { weekStart: '2026-11-30', completed: 0, credits: null },
      ],
    });
  });
  await vi.waitFor(() => expect(target.querySelector('table td')?.textContent).toBe('Not measured'));
  const cell = getComputedStyle(page.getByRole('cell').first().element());
  expect([cell.paddingBlock, cell.paddingInline]).toEqual(['5px', '12px']);
  expect(target.textContent).toContain('3 tasks have no recorded credits');
  expect(target.textContent).toContain('12');
  await press('Refresh');
  await vi.waitFor(() => expect(target.textContent).toContain('Measured credits: 10'));
  expect(target.textContent).toContain('2026-11-23 through 2026-11-30');
  expect(target.querySelector('meter')?.value).toBe(8);
  await expect.element(page.getByRole('rowheader', { name: 'contoso/catalog-api', exact: true })).toBeVisible();
  await expect.element(page.getByRole('meter', { name: 'Completed tasks for contoso/catalog-api', exact: true })).toBeVisible();
  expect(target.textContent).not.toContain('r-catalog');
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(1080);
  await page.viewport(390, 720);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
});

it('keeps column heads whole when a table is tight, without scrolling the page sideways', async () => {
  await page.viewport(390, 720);
  browse('/statistics', () => Response.json({
    ...noTasks,
    repositories: [{
      repoId: 'r-catalog', name: 'contoso/catalog-api', activeTasks: 2, completed: 8, stopped: 1, failed: 1, draftPrs: 3,
      credits: { measured: 10, unmeasuredTasks: 3 },
    }],
  }));
  const table = page.getByRole('table', { name: 'Repository outcomes' });
  await expect.element(table).toBeVisible();
  const lines = (element: Element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
  };
  const heads = table.getByRole('columnheader').elements().filter((head) => !head.textContent?.includes(' '));
  expect(heads.map((head) => [head.textContent, lines(head)]))
    .toEqual([['Repository', 1], ['Completed', 1], ['Stopped', 1], ['Failed', 1]]);
  for (const name of ['Weekly outcomes', 'Repository outcomes']) {
    const wrap = page.getByRole('region', { name });
    await expect.element(wrap).toHaveAttribute('tabindex', '0');
    (wrap.element() as HTMLElement).focus();
    expect(document.activeElement).toBe(wrap.element());
  }
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
});

it('narrows the figures to the scoped repository', async () => {
  const payload = {
    activeTasks: 5, completed: 19, failed: 2, stopped: 3, draftPrs: 6,
    credits: { measured: 40, unmeasuredTasks: 4 },
    weekly: [{ weekStart: '2026-11-30', completed: 19, credits: 40 }],
    repositories: [
      { repoId: 'r-catalog', name: 'catalog-api', activeTasks: 2, completed: 11, stopped: 1, failed: 0, draftPrs: 4, credits: { measured: 24, unmeasuredTasks: 1 } },
      { repoId: 'r-portal', name: 'portal', activeTasks: 3, completed: 8, stopped: 2, failed: 2, draftPrs: 2, credits: { measured: 16, unmeasuredTasks: 3 } },
    ],
    runs: { active: 2, completed: 5, deliveredPrs: 3, usage: { aiCredits: 41.2, premiumRequests: null, unmeasuredSessions: 0 } },
  };
  browse('/statistics', () => Response.json(payload), { scope: 'r-catalog', scopeName: 'catalog-api' });
  await expect.element(page.getByText('catalog-api only', { exact: true })).toBeVisible();
  await expect.element(page.getByText("Weekly outcomes and team runs aren't split by repository, so they show under All repositories.", { exact: true })).toBeVisible();
  expect([...target.querySelectorAll('dl div')].map((row) => row.textContent)).toEqual([
    'Active tasks2', 'Completed11', 'Stopped1', 'Failed0', 'Draft PRs4',
  ]);
  expect(target.textContent).toContain('Measured credits: 24. 1 tasks have no recorded credits.');
  expect(target.querySelector('table')).toBeNull();
  expect(target.textContent).not.toContain('Team runs');
  expect(target.textContent).not.toContain('Week starts:');

  await unmount(app!);
  browse('/statistics', () => Response.json(payload), { scope: 'r-missing', scopeName: 'other-repo' });
  await expect.element(page.getByText('No statistics for this repository scope.', { exact: true })).toBeVisible();
  expect(target.querySelector('dl')).toBeNull();

  await unmount(app!);
  const unmeasuredPayload = {
    ...payload,
    repositories: [{ ...payload.repositories[0]!, credits: { measured: null, unmeasuredTasks: 2 } }],
  };
  browse('/statistics', () => Response.json(unmeasuredPayload), { scope: 'r-catalog', scopeName: null });
  await expect.element(page.getByText('r-catalog only', { exact: true })).toBeVisible();
  await expect.element(page.getByText('Measured credits: Not measured. 2 tasks have no recorded credits.', { exact: true })).toBeVisible();
});

it('shows coverage notes under All and the check-access panel when narrowed to an unchecked repository', async () => {
  const payload = {
    ...noTasks,
    repositories: [
      { repoId: 'r1', activeTasks: 0, completed: 1, stopped: 0, failed: 0, draftPrs: 0, credits: { measured: null, unmeasuredTasks: 0 } },
      { repoId: 'r2', activeTasks: 0, completed: 2, stopped: 0, failed: 0, draftPrs: 0, credits: { measured: null, unmeasuredTasks: 0 } },
    ],
    unchecked: [{ id: 'r3', connectionId: 'c3', name: 'Hidden', provider: 'github' }],
  };
  let fetches = 0;
  const checkAccess = vi.fn(async () => {});
  browse('/statistics', () => { fetches += 1; return Response.json(payload); }, { checkAccess });
  await expect.element(page.getByText('2 of 3 repositories', { exact: true })).toBeVisible();
  await expect.element(page.getByText('Showing 2 of 3 repositories.', { exact: true })).toBeVisible();
  await expect.element(page.getByText('Hidden: access needs a check', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Check access to Hidden' }).click();
  await vi.waitFor(() => expect(fetches).toBe(2));
  expect(checkAccess).toHaveBeenCalledWith('c3');

  await unmount(app!);
  fetches = 0;
  browse('/statistics', () => { fetches += 1; return Response.json(payload); }, { scope: 'r3', scopeName: 'Hidden', checkAccess });
  await expect.element(page.getByText('Access to Hidden needs a check', { exact: true })).toBeVisible();
  expect(target.textContent).not.toContain('No statistics for this repository scope.');
  await page.getByRole('button', { name: 'Check access' }).click();
  await vi.waitFor(() => expect(fetches).toBe(2));
});
