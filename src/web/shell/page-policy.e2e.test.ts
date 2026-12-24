import { once } from 'node:events';
import { globSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Locator } from '@playwright/test';
import { expect, reviewedQueue, test } from './e2e.test-helper.js';

// Every page there is, so that a new one is opened too.
const addresses = globSync('**/+page.svelte', { cwd: 'src/web/routes' }).map((file) => `/${file.replaceAll('\\', '/')}`
  .replace('/+page.svelte', '').replace('[...missing=portal]', 'nowhere').replace(/\[\w+=opaque\]/, 'example'));

const showsPicture = (image: Locator) =>
  expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBeGreaterThan(0);

test('shows every page and the profile picture', async ({ page, signedInOrigin }) => {
  expect(addresses.length).toBeGreaterThan(14);
  for (const address of addresses) {
    await page.goto(signedInOrigin + address);
    await expect(page, address).toHaveTitle(address === '/nowhere' ? /^Page not found · / : /^(?!Page not found).+ · Software Factory$/);
    await expect(page.getByRole('main'), address).toHaveText(/\w/);
  }
  await showsPicture(page.getByRole('button', { name: 'Account: owner' }).locator('img'));
});

test('shows a diagram, the icon of an outside link and a pasted screenshot', async ({ page }) => {
  await reviewedQueue(page);
  await page.route('**/issue-create-options', (route) => route.fulfill({ json: { labels: [] } }));
  await page.goto('/issues?repo=r1&new=1');
  const description = page.getByLabel('Description (Markdown)');
  await description.fill('See [the guide](https://docs.example).\n\n```mermaid\nflowchart LR\n  Plan --> Build\n```');
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect(page.getByRole('link', { name: 'the guide' })).toBeVisible();
  await expect(page.getByRole('img', { name: 'Rendered Mermaid diagram' })).toContainText('Build');

  await page.getByRole('button', { name: 'Write', exact: true }).click();
  await description.evaluate((element) => {
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([Uint8Array.from(atob(png), (byte) => byte.charCodeAt(0))], 'screen.png', { type: 'image/png' }));
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  });
  await showsPicture(page.getByRole('dialog', { name: 'Review screenshots' }).getByRole('img'));
});

test('fails when the browser blocks something, even just after the last step', async ({ page }) => {
  test.fail();
  await page.goto('/information');
  await page.evaluate(() => { setTimeout(() => { new Image().src = 'https://outside.example/picture.png'; }, 20); });
});

test('passes when it ends while another page is loading', async ({ page }) => {
  await page.goto('/information');
  await page.evaluate(() => { location.href = '/overview'; });
});

test('lets no other site embed the portal', async ({ page, baseURL }) => {
  // On this machine, because the browser already keeps other sites away from local addresses.
  const site = createServer((_request, response) => {
    response.setHeader('Content-Type', 'text/html').end(`<iframe src="${baseURL}/information"></iframe>`);
  }).listen(0, '127.0.0.1');
  await once(site, 'listening');
  try {
    await page.goto(`http://127.0.0.1:${(site.address() as AddressInfo).port}`);
    const [, frame] = page.frames();
    expect(await frame?.content()).not.toContain('id="app"');
  } finally {
    site.close();
  }
});
