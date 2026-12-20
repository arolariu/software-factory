import Value from 'typebox/value';
import { expect, it, vi } from 'vitest';
import { openMigratedTestDb } from '../../../core/persistence/test-db.test-helper.js';
import { IssueDetailResponse } from '../../../../shared/slices/issues/schemas.js';
import { connectedFixture } from './fixtures.js';
import * as commands from './git.js';
import { jsonEntry } from './tracker.js';

it('serializes creates, replays the original issue and reads full text from the artifact ref', async () => {
  const { owner, connector, connectionId, binding, git } = await connectedFixture(openMigratedTestDb());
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
  const text = vi.spyOn(commands, 'gitText');
  const bytes = vi.spyOn(commands, 'gitBytes');
  try {
    expect((await reopened.issues()).map((item) => item.key)).toEqual(['2', '1']);
    expect(text.mock.calls.filter(([, args]) => args[0] === 'ls-tree')).toHaveLength(1);
    expect(bytes.mock.calls.map(([, args]) => args)).toEqual([['cat-file', '--batch']]);
  } finally {
    text.mockRestore();
    bytes.mockRestore();
  }
  expect(git('ls-tree', '-r', '--name-only', 'main')).toBe('README.md');
}, 60_000);

it('persists comments and closing and rejects stale or unsupported edits', async () => {
  const { owner, connector, connectionId } = await connectedFixture(openMigratedTestDb());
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

it('pages recent discussion newest first and refuses malformed, misplaced or recycled records', async () => {
  const { connector, owner, connectionId, binding } = await connectedFixture(openMigratedTestDb());
  const items = connector.workItems(connectionId, owner);
  const tracker = connector.tracker(binding);
  await expect(items.issue('1', 5, null)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await expect(items.issue('1~1', 5, null)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  await expect(items.create({ title: ' ', requestId: 'blank' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  await expect(items.create({ title: 'Note', labels: ['a', 'a'], requestId: 'labels' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  const { key } = await items.create({ requestId: 'issue', title: 'One' });
  await expect(items.comment(key, { requestId: 'empty', body: ' ', expectedRevision: '1' }))
    .rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  await items.comment(key, { requestId: 'note', body: 'One', expectedRevision: '1' });
  await items.comment(key, { requestId: 'reply', body: 'Two', expectedRevision: '2' });
  const page = await items.issue(key, 1, null);
  expect(page.comments).toMatchObject({ items: [{ body: { content: 'Two' } }], nextCursor: '1' });
  expect((await items.issue(key, 1, page.comments.nextCursor)).comments)
    .toMatchObject({ items: [{ body: { content: 'One' } }], nextCursor: null });
  await expect(items.issue(key, 1, '-1')).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  const head = await tracker.currentHead();
  const original = await items.read(head, key);
  await tracker.publish(head, 'foreign', [jsonEntry('work-items/1.json', { ...original, key: '2' })]);
  await expect(items.issue(key, 1, null)).rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
  await tracker.publish(await tracker.currentHead(), 'unknown', [
    jsonEntry('work-items/1.json', { ...original, revision: 4, nextComment: 4 }),
    jsonEntry('comments/1/3.json', { schemaVersion: 1, issueKey: '2', key: '3', body: 'Other', createdAt: original.createdAt }),
  ]);
  await expect(items.issue(key, 1, '3')).rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
  await expect(connector.checkpoints(binding).readAll(await tracker.currentHead())).rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
}, 100_000);

it('lets the owner seed a new tracker with labels but never records an empty label', async () => {
  const { connector, connectionId, owner } = await connectedFixture(openMigratedTestDb());
  const items = connector.workItems(connectionId, owner);
  await expect(items.create({ requestId: 'empty', title: 'Test', labels: ['   '] }))
    .rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  const item = await items.create({ requestId: 'first', title: 'Test', labels: ['documentation'] });
  await expect(items.update(item.key, { requestId: 'edit', expectedRevision: '1', changes: { labels: [' '] } }))
    .rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  expect(await items.labels()).toEqual(['documentation']);
  expect((await items.issue(item.key, 5, null)).issue.revision).toBe('1');
}, 45_000);

it('requires every comment number to be present on import, not just the expected count', async () => {
  const { connector, owner, connectionId, binding } = await connectedFixture(openMigratedTestDb());
  const items = connector.workItems(connectionId, owner);
  const tracker = connector.tracker(binding);
  const { key } = await items.create({ requestId: 'create', title: 'Missing reply' });
  const start = await tracker.currentHead();
  const first = await items.read(start, key);
  const read = (head: string) => connector.checkpoints(binding).readAll(head, binding.head);
  const bumped = await tracker.publish(start, 'counter', [
    jsonEntry('work-items/1.json', { ...first, revision: 2, nextComment: 2 }),
  ]);
  await expect(read(bumped)).rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
  const gap = await tracker.publish(bumped, 'wrong-number', [
    jsonEntry('comments/1/2.json', { schemaVersion: 1, issueKey: key, key: '2', body: 'Reply', createdAt: first.createdAt }),
  ]);
  await expect(read(gap)).rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
  const rollback = await tracker.publish(gap, 'rollback', [jsonEntry('local/counters.json', { nextIssue: 1, nextPull: 1 })]);
  await expect(read(rollback)).rejects.toMatchObject({ code: 'LOCAL_GIT_DRIFT' });
}, 45_000);
