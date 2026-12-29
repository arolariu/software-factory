import { expect, test } from '../../shell/e2e.test-helper.js';

test('requires an explicit confirmation before indexing a connected repository', async ({ page, signedInOrigin }) => {
  const source = { ref: 'refs/heads/stable', commit: 'a'.repeat(40) };
  const commands: unknown[] = [];
  await page.route('**/api/connections', route => route.fulfill({ json: { items: [{
    id: 'catalog', repoId: 'project', name: 'Catalog', provider: 'github', host: 'github.com', accountLabel: 'Team',
    repositoryUrl: 'https://github.com/org/catalog', state: 'connected', access: 'checked', artifactBranch: null,
  }] } }));
  await page.route('**/api/connections/catalog/repository-information**', route => {
    if (route.request().method() === 'POST') commands.push(route.request().postDataJSON());
    return route.fulfill({ json: {
      generation: 1, source, head: commands.length ? 'b'.repeat(40) : null, state: commands.length ? 'current' : 'not_indexed',
      reason: null, operationId: null, phase: 'idle', done: 0, total: 0, audit: null, counts: null,
    } });
  });
  await page.goto(`${signedInOrigin}/settings`);
  await page.getByRole('tab', { name: /Connections/ }).click();
  await page.getByRole('button', { name: 'Repository index for Catalog' }).press('Enter');
  const group = page.getByRole('group', { name: 'Repository index for Catalog' });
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
  expect(commands).toMatchObject([{ action: 'index', expectedHead: null, expectedSource: source, generation: 1 }]);
});
