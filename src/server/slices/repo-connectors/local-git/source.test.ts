import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createArtifactAttachmentService, createArtifactEffectStore } from '../../artifacts/module.js';
import { fileIdFor } from '../../runs/pull-file.js';
import { connectedFixture } from './fixtures.js';
import { createLocalSource } from './source.js';

it('reads committed documentation and previews a renamed file only at the reviewed tips', async () => {
  const { root, initial, binding, git } = await connectedFixture();
  const source = createLocalSource(binding);
  git('checkout', '-qb', 'change');
  git('mv', 'README.md', 'renamed.md');
  mkdirSync(join(root, 'docs'));
  writeFileSync(join(root, 'docs', 'rules.md'), '# Rules\nCommitted\n');
  writeFileSync(join(root, 'binary'), Buffer.from([0, 1, 2]));
  git('add', '-A');
  git('commit', '-qm', 'Rename');
  const head = git('rev-parse', 'HEAD');
  writeFileSync(join(root, 'docs', 'rules.md'), '# Uncommitted');
  const pull = { number: 1, url: '/runs/example', baseRef: 'main', baseSha: initial,
    headRef: 'change', headSha: head, headRepoId: binding.repositoryId, state: 'open' as const,
    merged: false, draft: true, authorLogin: null };
  const listing = await source.compare(initial, head);
  expect(listing.complete).toBe(true);
  expect(listing.files).toContainEqual({ path: 'renamed.md', previousPath: 'README.md' });
  const key = fileIdFor(pull, { path: 'renamed.md', previousPath: 'README.md' });
  expect((await source.previewPullFile(pull, key)).source).toEqual({ state: 'text', text: 'initial\n' });
  expect((await source.previewPullFile(pull, fileIdFor(pull, { path: 'binary', previousPath: null }))).source.state).toBe('binary');
  expect(await source.fileAt('missing', head)).toBeNull();
  await expect(source.fileAt('../outside', head)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  expect((await source.documentation(head))[0]?.excerpt).toContain('Committed');
  git('commit', '--allow-empty', '-qm', 'Advance');
  await expect(source.previewPullFile(pull, key)).rejects.toMatchObject({ code: 'SNAPSHOT_CHANGED' });
}, 60_000);

it('pins validated images to the local tracker and refuses another owner or a changed digest', async () => {
  const { db, connector, owner, connectionId } = await connectedFixture();
  const service = createArtifactAttachmentService({ effects: createArtifactEffectStore(db), artifacts: connector.media });
  const contentBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const input = { batchId: 'batch', requestId: 'upload', mimeType: 'image/png' as const, displayName: 'screen.png', contentBase64 };
  const receipt = await service.upload(owner, connectionId, input);
  expect(receipt.url).toMatch(/^\/api\/connectors\/local\/attachments\//);
  expect(await service.upload(owner, connectionId, input)).toEqual(receipt);
  expect((await service.preview(owner, connectionId, receipt.id)).bytes.toString('base64')).toBe(contentBase64);
  await expect(service.preview({ id: 'other' }, connectionId, receipt.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await expect(service.preview(owner, 'other', receipt.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  db.prepare('UPDATE artifact_effects SET content_digest=? WHERE id=?').run('b'.repeat(64), receipt.id);
  await expect(service.preview(owner, connectionId, receipt.id)).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
}, 60_000);
