import Value from 'typebox/value';
import { expect, it } from 'vitest';
import { IssueDetailResponse } from '../../../../shared/slices/issues/schemas.js';
import { connectedFixture } from './fixtures.js';

it('serializes creates, replays the original issue and reads full text from the artifact ref', async () => {
  const { owner, connector, connectionId, binding, git } = await connectedFixture();
  const items = connector.workItems(connectionId, owner);
  const body = 'work '.repeat(12_000) + '\u2605'.repeat(5_000);
  const input = { requestId: 'publish', title: 'Release notes', labels: ['docs'], body };
  const [first, second] = await Promise.all([items.create(input), items.create({ title: 'Second', requestId: 'other' })]);
  expect([first.key, second.key].sort()).toEqual(['1', '2']);
  expect((await items.create(input)).key).toBe(first.key);
  await expect(items.create({ ...input, title: 'Changed' })).rejects.toMatchObject({ code: 'REQUEST_ID_REUSED' });
  expect(git('rev-list', '--count', binding.artifactBranch)).toBe('3');
  const reopened = connector.workItems(connectionId, owner);
  const detail = await reopened.issue(first.key, 20, null);
  expect(Value.Check(IssueDetailResponse, detail)).toBe(true);
  expect(detail.description.content).toBe(body);
  expect(detail.issue.url).toMatch(/^\/issues\?repo=/);
  expect((await reopened.issues()).map((item) => item.key)).toEqual(['2', '1']);
  expect(git('ls-tree', '-r', '--name-only', 'main')).toBe('README.md');
}, 60_000);

it('persists comments and closing and rejects stale or unsupported edits', async () => {
  const { owner, connector, connectionId } = await connectedFixture();
  const items = connector.workItems(connectionId, owner);
  const first = await items.create({ requestId: 'create', title: 'Example' });
  const updated = await items.update(first.key, { requestId: 'update', expectedRevision: '1', changes: { title: 'Revision' } });
  expect(updated.revision).toBe('2');
  await expect(items.update(first.key, { requestId: 'stale', expectedRevision: '1', changes: { title: 'Old' } }))
    .rejects.toMatchObject({ code: 'ISSUE_CHANGED' });
  await expect(items.update(first.key, { requestId: 'actor', expectedRevision: '2', changes: { assignees: ['unknown'] } }))
    .rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  const comment = { requestId: 'comment', body: 'Please check', expectedRevision: '2' };
  await items.comment(first.key, comment);
  await items.comment(first.key, comment);
  const detail = await items.issue(first.key, 5, null);
  expect(detail.comments.items.map((row) => row.body.content)).toEqual(['Please check']);
  expect(detail.issue.revision).toBe('3');
  await items.close(first.key, '3', 'close');
  const final = await items.issue(first.key, 5, null);
  expect(final.issue.state).toBe('closed');
  expect(final.edit.available).toBe(false);
}, 60_000);
