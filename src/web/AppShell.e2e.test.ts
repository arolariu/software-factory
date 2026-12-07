import { expect, test, type Page } from '@playwright/test';

const scrollsSideways = () => document.documentElement.scrollWidth > innerWidth;

async function fitsEachWidth(page: Page, name: string) {
  for (const width of [1080, 390, 320]) {
    await page.setViewportSize({ width, height: 720 });
    expect(await page.evaluate(scrollsSideways), `${name} at ${width} CSS px`).toBe(false);
  }
}

test('serves the signed-out shell at a direct link without fixtures or horizontal overflow', async ({ page }) => {
  const response = await page.goto('/connections/example/issues');
  expect(response?.status()).toBe(200);
  const rail = page.getByRole('navigation', { name: 'Factory' });
  await expect(rail.getByRole('link', { name: 'Issues', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('heading', { level: 1, name: 'Issues', exact: true })).toBeVisible();
  await expect(page.getByText('Signed out. Use Settings to sign in.')).toBeVisible();
  await expect(page.getByRole('banner')).toBeVisible();
  await expect(page.getByRole('contentinfo')).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Skip to workspace' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('main')).toBeFocused();
  await fitsEachWidth(page, 'The workbench');
  await page.setViewportSize({ width: 1080, height: 720 });
  await rail.getByRole('link', { name: 'Insights', exact: true }).click();
  await expect(page).toHaveURL(/\/insights$/);
  await expect(page).toHaveTitle('Insights · Software Factory');
  await expect(page.locator('body')).not.toContainText('Welcome to Vite');
  await fitsEachWidth(page, 'Insights');
  await page.setViewportSize({ width: 390, height: 720 });
  const menu = page.getByRole('button', { name: 'Menu' });
  await menu.click();
  await expect(rail.getByRole('link', { name: 'Overview', exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(rail).toBeHidden();
  await expect(menu).toBeFocused();
  await page.setViewportSize({ width: 1080, height: 720 });
  await page.goto('/overview');
  await expect(page.getByRole('heading', { level: 1, name: 'Overview', exact: true })).toBeVisible();
  await fitsEachWidth(page, 'Overview');
  await page.setViewportSize({ width: 1080, height: 720 });
  await page.keyboard.press('Control+k');
  await expect(page.getByRole('combobox', { name: 'Go to a page or repository' })).toBeFocused();
  await page.keyboard.type('ins');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/insights$/);
});

test('generates and edits a skill before explicitly saving it', async ({ page }) => {
  const proposal = '---\nname: review-helper\ndescription: Review changes\n---\nReview the diff.';
  const edited = `${proposal}\nCheck the tests.`;
  const writes: { path: string; body: unknown }[] = [];
  const row = {
    id: 'review-helper-id', name: 'review-helper', origin: 'owner', archived: false, latestVersion: 1,
    description: 'Review changes', sourceRelease: null, hiddenCharacters: 0, updatedAt: '2026-11-28T09:30:00.000Z',
  };
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    if (!path.startsWith('/api/')) return route.continue();
    if (path === '/api/build') return route.fulfill({ json: { revision: null, builtAt: null, runUrl: null } });
    if (path === '/api/auth/csrf') return route.fulfill({ json: { csrfToken: 'fixture' } });
    if (path === '/api/settings/skills' && request.method() === 'GET') {
      return route.fulfill({ json: { items: writes.some((write) => write.path === path) ? [row] : [], nextCursor: null } });
    }
    if (path === '/api/settings/skills/generate' && request.method() === 'POST') {
      writes.push({ path, body: request.postDataJSON() });
      return route.fulfill({ json: { skillMd: proposal } });
    }
    if (path === '/api/settings/skills' && request.method() === 'POST') {
      writes.push({ path, body: request.postDataJSON() });
      return route.fulfill({ status: 201, json: {
        detail: { skill: row, versions: [], references: { defaultLoadouts: 0 } }, version: 1, created: true,
      } });
    }
    return route.fulfill({ status: 401 });
  });
  await page.goto('/settings/skills');
  await page.getByRole('button', { name: 'New skill' }).click();
  await page.getByLabel('Describe the skill you want Copilot to create').fill('Help review changes.');
  await page.getByRole('button', { name: 'Generate with AI' }).click();
  await expect(page.getByLabel('SKILL.md')).toHaveValue(proposal);
  expect(writes).toEqual([{ path: '/api/settings/skills/generate', body: { description: 'Help review changes.' } }]);
  await page.getByLabel('SKILL.md').fill(edited);
  expect(writes).toHaveLength(1);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Saved review-helper v1.');
  expect(writes).toEqual([
    { path: '/api/settings/skills/generate', body: { description: 'Help review changes.' } },
    { path: '/api/settings/skills', body: { files: [{ path: 'SKILL.md', text: edited }] } },
  ]);
});
