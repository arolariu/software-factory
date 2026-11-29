import { expect, test } from '@playwright/test';

const scrollsSideways = () => document.documentElement.scrollWidth > innerWidth;

test('serves the signed-out shell at a direct link without fixtures or horizontal overflow', async ({ page }) => {
  const response = await page.goto('/connections/example/issues');
  expect(response?.status()).toBe(200);
  const rail = page.getByRole('navigation', { name: 'Factory' });
  await expect(rail.getByRole('link', { name: 'Issues', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByText('Signed out. Use Settings to sign in.')).toBeVisible();
  await expect(page.getByRole('banner')).toBeVisible();
  await expect(page.getByRole('contentinfo')).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Skip to workspace' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('main')).toBeFocused();
  expect(await page.evaluate(scrollsSideways)).toBe(false);
  await rail.getByRole('link', { name: 'Insights', exact: true }).click();
  await expect(page).toHaveURL(/\/statistics$/);
  await expect(page).toHaveTitle('Statistics · Software Factory');
  await expect(page.locator('body')).not.toContainText('Welcome to Vite');
  for (const width of [1080, 390, 320]) {
    await page.setViewportSize({ width, height: 720 });
    expect(await page.evaluate(scrollsSideways), `${width} CSS px`).toBe(false);
  }
  await page.setViewportSize({ width: 390, height: 720 });
  const menu = page.getByRole('button', { name: 'Menu' });
  await menu.click();
  await expect(rail.getByRole('link', { name: 'Overview', exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(rail).toBeHidden();
  await expect(menu).toBeFocused();
});