import { expect, test } from '../../shell/e2e.test-helper.js';

test('saves a setting and signs out of a factory that was just paired', async ({ page, signedInOrigin }) => {
  const refused: string[] = [];
  page.on('response', (response) => {
    if (response.status() >= 400) refused.push(`${response.status()} ${response.request().method()} ${new URL(response.url()).pathname}`);
  });

  const runtimes = page.getByRole('tab', { name: 'Managed Runtimes' });
  await runtimes.click();
  await page.getByRole('tab', { name: 'Factory', exact: true }).click();
  await page.getByLabel('Device name').fill('Office');
  await page.getByRole('button', { name: 'Save team runs' }).click();
  await expect(runtimes).toContainText('Office');
  expect(refused).toEqual([]);

  await page.getByRole('button', { name: 'Account: owner' }).click();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  expect((await page.request.get(`${signedInOrigin}/api/me`)).status()).toBe(401);
});
