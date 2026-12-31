import { expect, test } from '../../shell/e2e.test-helper.js';

for (const provider of ['github', 'local_git']) {
test(`requires a reviewed choice and explicit confirmation on ${provider}`, async ({ page, signedInOrigin }) => {
  const source = { ref: 'refs/heads/stable', commit: 'a'.repeat(40) };
  const fingerprint = 'c'.repeat(64);
  const commands: unknown[] = [];
  await page.route('**/api/access-checks', route => route.fulfill({ status: 503 }));
  await page.route('**/api/connections', route => route.fulfill({ json: { items: [{
    id: 'catalog', repoId: 'project', name: 'Catalog', provider, accountLabel: 'Team',
    ...provider === 'github' ? { host: 'github.com', repositoryUrl: 'https://github.com/org/catalog' } :
      { host: 'local', repositoryUrl: '/issues?repo=project', targetBranch: 'stable' },
    state: 'connected', access: 'checked', artifactBranch: null,
  }] } }));
  await page.route('**/api/connections/catalog/repository-information**', route => {
    if (route.request().url().endsWith('/discover')) {
      const { offset } = route.request().postDataJSON();
      const group = { directory: '資料', format: 'markdown', label: 'Markdown', requiresPack: false, files: 1, bytes: 20, approved: false };
      return route.fulfill({ json: { generation: 1, source, head: null, fingerprint, skipped: 1,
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
  const button = group.getByRole('button', { name: 'Index repository', exact: true });
  await button.press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Git history');
  await expect(dialog).toContainText(source.commit);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(button).toBeFocused();
  expect(commands).toEqual([]);
  await button.press('Enter');
  await dialog.getByRole('button', { name: 'Index repository' }).press('Enter');
  await expect(group.getByRole('status')).toContainText('Current');
  expect(commands).toMatchObject([{ action: 'index', expectedHead: null, expectedSource: source, generation: 1,
    discovery: fingerprint, selected: Array.from({ length: 100 }, (_, i) => i + 1) }]);
});
}
