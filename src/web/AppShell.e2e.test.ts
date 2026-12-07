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

test('uploads, previews and publishes referenced screenshots for a private GitHub repository', async ({ page }) => {
    const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    const connection = {
      id: 'private-connection', repoId: 'private-repo', name: 'example/private-repo', provider: 'github', host: 'github.com',
      repositoryUrl: 'https://github.com/example/private-repo', accountLabel: 'owner', state: 'connected', access: 'checked',
    };
    const issue = {
      key: '42', title: 'Document screenshot', url: 'https://github.com/example/private-repo/issues/42',
      state: 'open', author: null, createdAt: '2026-12-02T10:00:00.000Z', assignees: [], revision: 'rev',
      taskId: null, linkedPr: null, launch: { available: false, reasonCode: 'RUN_ALREADY_ACTIVE' }, run: null,
    };
    const uploads: Record<string, unknown>[] = [];
    let issueBody: Record<string, unknown> | undefined;
    const base = '/api/connections/private-connection';
    const pinned = (index: number) => `https://github.com/example/private-repo/raw/${'a'.repeat(40)}/.software-factory/attachments/${index}.png`;
    await page.route('**/api/**', async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (!path.startsWith('/api/')) return route.continue();
      if (path === '/api/connections') return route.fulfill({ json: { items: [connection] } });
      if (path === '/api/auth/csrf') return route.fulfill({ json: { csrfToken: 'fixture' } });
      if (path === '/api/access-checks') return route.fulfill({ json: { items: [connection] } });
      if (path === '/api/build') return route.fulfill({ json: { revision: null, builtAt: null, runUrl: null } });
      if (path === `${base}/issues` && request.method() === 'GET') {
        return route.fulfill({ json: { freshness: 'current', fetchedAt: null, items: [], nextCursor: null } });
      }
      if (path === `${base}/attachments` && request.method() === 'POST') {
        uploads.push(request.postDataJSON() as Record<string, unknown>);
        const index = uploads.length;
        return route.fulfill({ status: 201, json: {
          id: `receipt-${index}`, url: pinned(index), previewUrl: `${base}/attachments/receipt-${index}/preview`,
          mimeType: 'image/png', sizeBytes: image.length, displayName: 'screen.png',
        } });
      }
      if (path === `${base}/attachments/receipt-2/preview`) {
        return route.fulfill({ status: 200, contentType: 'image/png', headers: {
          'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
        }, body: image });
      }
      if (path === `${base}/issues` && request.method() === 'POST') {
        issueBody = request.postDataJSON() as Record<string, unknown>;
        return route.fulfill({ status: 201, json: { issue } });
      }
      return route.fulfill({ status: 401 });
    });

    const accessCheck = page.waitForResponse((response) => response.url().endsWith('/api/access-checks'));
    await page.goto('/issues');
    await accessCheck;
    await expect(page.getByRole('heading', { name: 'Issues', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '✨ New work item' })).toBeVisible({ timeout: 5000 });
    await page.getByRole('button', { name: '✨ New work item' }).click();
    await page.getByLabel('Title').fill('Document screenshot');
    const description = page.getByLabel('Description (Markdown)');
    await description.fill('Before after');
    for (let index = 1; index <= 2; index++) {
      await description.evaluate((element: HTMLTextAreaElement) => {
        const position = element.value.indexOf('after');
        element.setSelectionRange(position, position);
      });
      const chooser = page.waitForEvent('filechooser');
      await page.getByRole('button', { name: 'Attach screenshot' }).click();
      await (await chooser).setFiles({ name: 'screen.png', mimeType: 'image/png', buffer: image });
      await expect.poll(async () => (await description.inputValue()).includes(pinned(index))).toBe(true);
    }
    const current = await description.inputValue();
    await description.fill(current.replace(`![screenshot](${pinned(1)})`, ''));
    await page.getByRole('button', { name: 'Preview', exact: true }).click();
    const preview = page.getByRole('img', { name: 'screenshot' });
    await expect(preview).toHaveAttribute('src', `${base}/attachments/receipt-2/preview`);
    await expect.poll(() => preview.evaluate((element: HTMLImageElement) => element.complete && element.naturalWidth > 0)).toBe(true);
    await page.getByRole('button', { name: 'Create work item', exact: true }).click();
    await expect.poll(() => issueBody).toMatchObject({
      title: 'Document screenshot',
      body: `Before ![screenshot](${pinned(2)})after`,
      attachmentBatchId: uploads[0]?.['batchId'],
      attachmentReceiptIds: ['receipt-2'],
    });
    expect(uploads[0]?.['batchId']).toEqual(uploads[1]?.['batchId']);
    expect(issueBody?.['body']).not.toContain('fixture');
});
