import { expect, test } from '../../shell/e2e.test-helper.js';

test('restores the setup sheet without moving work scope and fits long names at narrow widths', async ({ page, signedInOrigin }) => {
  const name = `catalog-${'abcdefgh'.repeat(12)}`;
  const base = { state: 'connected', access: 'checked', generation: 1, accountLabel: 'Owner' };
  await page.route('**/api/connections', route => route.fulfill({ json: { items: [
    { ...base, id: 'one', repoId: 'work', name: 'Maps', provider: 'github', host: 'github.com', repositoryUrl: 'https://github.com/org/maps' },
    { ...base, id: 'two', repoId: 'other', name, provider: 'local_git', host: 'local', repositoryUrl: '/issues?repo=other', targetBranch: name },
  ] } }));
  await page.route('**/api/access-checks', route => route.fulfill({ status: 503 }));
  await page.goto(`${signedInOrigin}/settings/repository?repo=work`);
  const picker = page.getByRole('combobox', { name: 'Repository', exact: true });
  await expect(picker).toHaveValue('one');
  await expect(page.getByRole('tab', { name: 'Local copy' })).toBeVisible();
  await picker.selectOption('two');
  await expect(page.getByRole('tab', { name: 'Local copy' })).toHaveCount(0);
  await page.getByRole('tab', { name: 'Connection' }).press('ArrowRight');
  await expect(page.getByRole('tab', { name: 'Artifact branch' })).toBeFocused();
  await expect(page).toHaveURL(/\/settings\/repository\?connection=two#artifact-branch$/);
  const rail = page.getByRole('navigation', { name: 'Factory' });
  await expect(rail.getByRole('link', { name: 'Issues', exact: true })).toHaveAttribute('href', '/issues?repo=work');
  await rail.getByRole('link', { name: 'Settings', exact: true }).click();
  await expect(page.getByRole('link', { name: 'Manage repositories' })).toBeVisible();
  await page.goBack();
  await expect(picker).toHaveValue('two');
  await expect(page.getByRole('tab', { name: 'Artifact branch' })).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('tab', { name: 'Connection' }).click();
  for (const width of [1440, 1080, 616, 390, 320]) {
    await page.setViewportSize({ width, height: 720 });
    await expect(page.getByRole('button', { name: `Reconnect ${name}` })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  }
  await page.getByRole('button', { name: 'Connect repository' }).click();
  await expect(page.getByLabel('GitHub repository URL')).toBeFocused();
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Connect repository' })).toBeFocused();
});
