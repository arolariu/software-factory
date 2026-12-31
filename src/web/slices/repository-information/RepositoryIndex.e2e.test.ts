import { expect, test } from '../../shell/e2e.test-helper.js';
import { configuration, defaults, fullCatalog as catalog, indexStatus, plan, repositories, storage } from './information.test-helper.js';

for (const provider of ['github', 'local_git']) {
test(`requires a reviewed choice and explicit confirmation on ${provider}`, async ({ page, signedInOrigin }) => {
  const source = indexStatus.source!;
  const fingerprint = 'c'.repeat(64);
  const commands: unknown[] = [];
  await page.route('**/api/access-checks', route => route.fulfill({ status: 503 }));
  await page.route('**/api/connections', route => route.fulfill({ json: { items: [{
    id: 'catalog', repoId: 'project', generation: 1, name: 'Catalog', provider, accountLabel: 'Team',
    ...provider === 'github' ? { host: 'github.com', repositoryUrl: 'https://github.com/org/catalog' } :
      { host: 'local', repositoryUrl: '/issues?repo=project', targetBranch: 'stable' },
    state: 'connected', access: 'checked', artifactBranch: null,
  }] } }));
  const warm = provider === 'local_git';
  const files = [
    { ...plan.files[0]!, name: 'onnx/model_quint8_avx2.onnx', installed: warm },
    plan.files[1]!,
    { ...plan.files[1]!, name: 'config.json', bytes: 1216 },
    { ...plan.files[1]!, name: 'tokenizer_config.json', bytes: 12860 },
    { ...plan.files[1]!, name: 'special_tokens_map.json', bytes: 871 },
  ].map(file => ({ ...file, source: 'ibm-granite/granite-embedding-97m-multilingual-r2' }));
  const stored = files.reduce((sum, file) => sum + (file.installed ? file.bytes : 0), 0);
  await page.route('**/api/repository-information/packs', route => route.fulfill({ json: {
    ...storage, storageBytes: storage.storageBytes + stored, packs: storage.packs.map(pack => pack.id === 'granite'
      ? { ...pack, state: warm ? 'installed' : 'partial', installedBytes: stored, affected: ['catalog'] } : { ...pack, affected: ['catalog'] }),
  } }));
  await page.route('**/api/connections/catalog/repository-information**', route => {
    if (route.request().url().endsWith('/configuration')) {
      return route.fulfill({ json: { ...configuration, connectionId: 'catalog' } });
    }
    if (route.request().url().endsWith('/plan')) {
      return route.fulfill({ json: { ...plan, files, missingBytes: warm ? 0 : plan.missingBytes, storageBytes: warm ? 0 : plan.storageBytes } });
    }
    if (route.request().url().endsWith('/discover')) {
      const { offset } = route.request().postDataJSON();
      const group = { directory: '資料', format: 'markdown', label: 'Markdown', requiresPack: true, files: 1, bytes: 20, approved: false };
      return route.fulfill({ json: { generation: 1, source, head: null, fingerprint, skipped: 1,
        detected: [{ format: 'markdown', files: 101 }],
        nextOffset: offset ? null : 100, groups: offset ? [{ ...group, position: 100 }] :
          Array.from({ length: 100 }, (_, position) => ({ ...group, position,
            directory: ['.', 'Repository root'][position] ?? `item-${position}` })) } });
    }
    if (route.request().method() === 'POST') commands.push(route.request().postDataJSON());
    return route.fulfill({ json: {
      generation: 1, source, head: commands.length ? 'b'.repeat(40) : null, state: commands.length ? 'current' : 'not_indexed',
      reason: null, operationId: null, phase: 'idle', done: 0, total: 0, audit: null, counts: null,
    } });
  });
  await page.goto(`${signedInOrigin}/repositories`);
  await page.getByRole('tab', { name: 'Information' }).press('Enter');
  const group = page.getByRole('group', { name: 'Repository index for Catalog' });
  const review = group.getByRole('button', { name: 'Review folders and formats' });
  await expect(review).toBeEnabled();
  await review.press('Enter');
  await group.getByRole('button', { name: 'Cancel review' }).press('Enter');
  await expect(review).toBeFocused();
  await review.press('Enter');
  await group.getByRole('button', { name: 'Select this page' }).press('Enter');
  const first = group.getByRole('checkbox', { name: /^Repository root.*Markdown/ });
  await expect(first).toBeChecked();
  await first.press('Space');
  await expect(first).not.toBeChecked();
  await expect(group.getByRole('checkbox', { name: /^\.\/Repository root.*Markdown/ })).toBeChecked();
  await group.getByRole('button', { name: 'Next page' }).press('Enter');
  const last = group.getByRole('checkbox', { name: /^\.\/資料.*Markdown/ });
  await expect(last).not.toBeChecked();
  await last.press('Space');
  const action = warm ? 'Index repository' : 'Download and index';
  const button = group.getByRole('button', { name: action, exact: true });
  await expect(group.getByRole('complementary', { name: 'Reviewed files' })).toContainText('Verified, reuse');
  await expect(button).toBeEnabled();
  await button.press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Git history');
  await expect(dialog).toContainText(source.commit);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(button).toBeFocused();
  expect(commands).toEqual([]);
  await button.press('Enter');
  await dialog.getByRole('button', { name: action }).press('Enter');
  await expect(group.getByRole('status')).toContainText('Current');
  expect(commands).toMatchObject([{ action: 'index', expectedHead: null, expectedSource: source, generation: 1,
    discovery: fingerprint, planDigest: plan.digest, selected: Array.from({ length: 100 }, (_, i) => i + 1) }]);
});
}

test('guards repository editors across native hash links and Kit history', async ({ page, signedInOrigin }) => {
  await page.route('**/api/connections', route => route.fulfill({ json: { items: repositories } }));
  await page.route('**/api/access-checks', route => route.fulfill({ status: 503 }));
  await page.route('**/api/connections/one/repository-information', route => route.fulfill({ json: indexStatus }));
  await page.route('**/api/connections/one/repository-information/configuration', route => route.fulfill({ json: configuration }));
  await page.route('**/api/repository-information/defaults', route => route.fulfill({ json: defaults }));
  await page.route('**/api/repository-information/packs', route => route.fulfill({ json: storage }));
  await page.goto(`${signedInOrigin}/repositories?connection=one#information`);
  const field = page.getByRole('checkbox', { name: 'Markdown' });
  const keep = page.getByRole('button', { name: 'Keep editing' });
  const discard = page.getByRole('dialog').getByRole('button', { name: 'Discard changes' });
  await field.press('Space');
  await page.evaluate(() => {
    const link = document.createElement('a');
    link.href = '#defaults';
    link.textContent = 'Defaults link';
    document.querySelector('main')!.append(link);
  });
  const link = page.getByRole('link', { name: 'Defaults link' });
  await link.press('Enter');
  await keep.press('Enter');
  await expect(field).not.toBeChecked();
  await link.press('Enter');
  await discard.press('Enter');
  await expect(page).toHaveURL(/\?connection=one#defaults$/);
  await expect(page.getByRole('button', { name: 'Back to repositories' })).toBeVisible();
  await field.press('Space');
  await page.goBack();
  await keep.press('Enter');
  await expect(page).toHaveURL(/\?connection=one#defaults$/);
  await expect(field).not.toBeChecked();
  await page.goBack();
  await discard.press('Enter');
  await expect(page).toHaveURL(/\?connection=one#information$/);
  await expect(field).toBeChecked();
});

test('keeps Information costs beside the editor or before its actions', async ({ page, signedInOrigin }, testInfo) => {
  await page.route('**/api/connections', route => route.fulfill({ json: { items: repositories } }));
  await page.route('**/api/access-checks', route => route.fulfill({ status: 503 }));
  await page.route('**/api/connections/one/repository-information', route => route.fulfill({ json: indexStatus }));
  await page.route('**/api/connections/one/repository-information/configuration', route => route.fulfill({ json: { ...configuration, catalog } }));
  await page.route('**/api/repository-information/defaults', route => route.fulfill({ json: { ...defaults, catalog } }));
  const packs = [...catalog.formats, ...catalog.models].filter(entry => entry.bytes).map(({ id }) =>
    storage.packs.find(item => item.id === id) ?? { id, state: id === 'tsx' ? 'partial' : 'missing',
      installedBytes: id === 'tsx' ? 1775 : 0, busy: false, affected: ['one', 'two'] });
  await page.route('**/api/repository-information/packs', route => route.fulfill({ json: { ...storage, packs } }));
  const writes: string[] = [];
  page.on('request', request => {
    if (request.url().includes('repository-information') && request.method() !== 'GET') writes.push(request.method());
  });
  await page.goto(`${signedInOrigin}/repositories?connection=one#information`);
  const editor = page.getByRole('group', { name: 'Repository settings' });
  const costs = page.getByRole('complementary', { name: 'Information costs' });
  const review = page.getByRole('button', { name: 'Review folders and formats' });
  await expect(costs).toContainText('Reuse');
  await expect(review).toBeEnabled();
  for (const width of [1440, 1080, 616, 390, 320]) {
    await page.setViewportSize({ width, height: 720 });
    const a = (await editor.boundingBox())!, b = (await costs.boundingBox())!;
    if (width >= 1080) expect(b.x).toBeGreaterThanOrEqual(a.x + a.width - 1);
    else {
      expect(b.y).toBeGreaterThanOrEqual(a.y + a.height - 1);
      expect((await review.boundingBox())!.y).toBeGreaterThanOrEqual(b.y + b.height - 1);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await testInfo.attach(`information-${width}`, { body: await page.screenshot(), contentType: 'image/png' });
  }
  await page.setViewportSize({ width: 1080, height: 720 });
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  await editor.getByRole('checkbox', { name: 'C#' }).press('Space');
  await expect(review).toBeDisabled();
  await page.getByRole('tab', { name: 'Information' }).press('Home');
  await page.getByRole('button', { name: 'Keep editing' }).press('Enter');
  await expect(editor.getByRole('checkbox', { name: 'C#' })).not.toBeChecked();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1080);
  expect(writes).toEqual([]);
});
