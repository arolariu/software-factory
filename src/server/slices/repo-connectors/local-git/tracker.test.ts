import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { localFixture } from './fixtures.js';
import { commitRefs } from './refs.js';
import { createTracker, initialRecords } from './tracker.js';

it('creates an orphan, reconciles a lost response and never changes the checkout', async () => {
  const { db, git, root, repo, initial } = await localFixture();
  const artifactBranch = 'software-factory-artifacts-fixture';
  const target = { ...repo, ownerId: 'owner', repositoryId: '7cc6f49d-d28e-4500-9d41-a308a47ae88c',
    generation: 1, artifactBranch, connectionId: 'local', targetBranch: 'main' };
  const tracker = createTracker(db, target);
  const index = readFileSync(join(root, '.git', 'index'));
  writeFileSync(join(root, 'README.md'), 'not committed');
  const entries = initialRecords(target.repositoryId, 'fixture', '2'.repeat(64));
  const head = await tracker.publish(null, 'init', entries);
  expect(git('rev-list', '--parents', '-1', artifactBranch)).toBe(head);
  expect(git('ls-tree', '-r', '--name-only', head).split('\n')).toEqual(['local/counters.json', 'manifest.json']);
  expect((await tracker.readTracker(head)).manifest.repositoryId).toBe(target.repositoryId);
  db.exec("UPDATE local_git_operations SET state='prepared' WHERE request_id='init'");
  expect(await tracker.publish(null, 'init', entries)).toBe(head);
  expect(git('rev-list', '--count', artifactBranch)).toBe('1');
  expect(git('rev-parse', 'HEAD')).toBe(initial);
  expect(readFileSync(join(root, '.git', 'index'))).toEqual(index);
  expect(readFileSync(join(root, 'README.md'), 'utf8')).toBe('not committed');
  await expect(tracker.publish(null, 'different', entries)).rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
}, 30_000);

it('refuses occupied, symbolic and stale refs and does not partially apply a batch', async () => {
  const { repo, git, initial } = await localFixture();
  git('branch', 'other');
  git('symbolic-ref', 'refs/heads/indirect', 'refs/heads/other');
  const next = git('commit-tree', 'HEAD^{tree}', '-p', initial, '-m', 'new');
  for (const branch of ['main', 'indirect']) {
    await expect(commitRefs(repo, [{ ref: branch, expected: initial, next }])).rejects.toMatchObject({
      code: branch === 'main' ? 'LOCAL_GIT_CHECKED_OUT' : 'LOCAL_GIT_UNSAFE',
    });
  }
  await expect(commitRefs(repo, [
    { ref: 'other', expected: initial, next }, { ref: 'main', expected: next },
  ])).rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
  expect(git('rev-parse', 'other')).toBe(initial);
  expect(git('rev-parse', 'HEAD')).toBe(initial);
}, 30_000);
