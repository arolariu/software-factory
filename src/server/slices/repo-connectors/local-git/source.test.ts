import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { openMigratedTestDb } from '../../../core/persistence/test-db.test-helper.js';
import { sha256Hex } from '../../../core/security/digest.js';
import { createArtifactAttachmentService, createArtifactEffectStore, createArtifactVisualUploader } from '../../artifacts/module.js';
import { fileIdFor } from '../../runs/pull-file.js';
import { connectedFixture } from './fixtures.js';
import { createLocalSource } from './source.js';

it('reads committed documentation and previews a renamed file only at the reviewed tips', async () => {
  const { root, initial, binding, git } = await connectedFixture(openMigratedTestDb());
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
  expect(await source.fileForScan('docs', head)).toEqual({ status: 'unavailable' });
  await expect(source.fileAt('../outside', head)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  expect((await source.documentation(head))[0]?.excerpt).toContain('Committed');
  expect(await source.fileForScan('renamed.md', head)).toEqual({ status: 'text', text: 'initial\n' });
  expect(await source.fileForScan('README.md', head)).toEqual({ status: 'missing' });
  expect(await source.fileForScan('binary', head)).toEqual({ status: 'unavailable' });
  expect(await source.compareAncestry(head, initial)).toBe('behind');
  expect(await source.compareAncestry(head, head)).toBe('identical');
  const sibling = git('commit-tree', 'HEAD^{tree}', '-p', initial, '-m', 'other');
  expect(await source.compareAncestry(sibling, head)).toBe('diverged');
  await expect(source.fileAt('README.md', 'main')).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  await expect(source.previewPullFile({ ...pull, headRepoId: 'other' }, key)).rejects.toMatchObject({ code: 'SNAPSHOT_CHANGED' });
  git('commit', '-qam', 'Advance');
  await expect(source.previewPullFile(pull, key)).rejects.toMatchObject({ code: 'SNAPSHOT_CHANGED' });
  git('checkout', '-q', 'main');
  git('merge', '--ff-only', '-q', 'change');
  git('branch', '-D', 'change');
  const merged = { ...pull, state: 'closed' as const, merged: true, mergeCommitSha: head };
  expect((await source.previewPullFile(merged, key)).source).toMatchObject({ state: 'text' });
  await expect(source.previewPullFile({ ...merged, mergeCommitSha: sibling }, key))
    .rejects.toMatchObject({ code: 'SNAPSHOT_CHANGED' });
}, 60_000);

it('bounds documentation and omits non-Markdown, invalid, deep and oversized entries', async () => {
  const { root, git, connector, connectionId, owner, binding } = await connectedFixture(openMigratedTestDb());
  const docs = join(root, 'docs');
  const deep = join(docs, ...Array<string>(10).fill('nested'));
  mkdirSync(deep, { recursive: true });
  writeFileSync(join(deep, 'ignore.md'), 'Too deep');
  writeFileSync(join(docs, 'other.txt'), 'Text');
  writeFileSync(join(docs, 'empty.md'), '  ');
  writeFileSync(join(docs, 'bad.md'), Buffer.from([0xff]));
  writeFileSync(join(docs, 'large.md'), 'x'.repeat(262_145));
  writeFileSync(join(docs, 'notes.md'), 'A note without a heading.');
  git('add', 'docs');
  git('commit', '-qm', 'docs');
  const tip = git('rev-parse', 'HEAD');
  const source = createLocalSource(binding);
  expect(await connector.documentation(connectionId, owner, new AbortController().signal))
    .toMatchObject([{ path: 'docs/notes.md', title: null }]);
  expect(await source.fileForScan('docs/large.md', tip)).toEqual({ status: 'unavailable' });
  mkdirSync(join(root, 'adr'));
  writeFileSync(join(root, 'adr', 'first.md'), '# First decision');
  for (let index = 0; index < 9; index++) writeFileSync(join(docs, `large-${index}.md`), 'x'.repeat(262_144));
  git('add', 'adr', 'docs');
  git('commit', '-qm', 'Exceed the documentation budget');
  const bounded = await connector.documentation(connectionId, owner);
  expect(bounded[0]).toMatchObject({ path: 'adr/first.md', kind: 'adr', title: 'First decision' });
  expect(bounded.map((doc) => doc.path)).not.toContain('docs/large-8.md');
  const stopped = AbortSignal.abort();
  await expect(connector.documentation(connectionId, owner, stopped)).rejects.toMatchObject({ code: 'LOCAL_GIT_UNAVAILABLE' });
  git('checkout', '-q', '--detach');
  git('branch', '-d', 'main');
  await expect(connector.documentation(connectionId, owner)).rejects.toMatchObject({ code: 'LOCAL_GIT_CHANGED' });
}, 60_000);

it('never serves a non-image Git blob or publishes a run checkpoint via the media port', async () => {
  const { connector, binding, connectionId, owner, git } = await connectedFixture(openMigratedTestDb());
  const path = 'attachments/invalid.png';
  const bytes = Buffer.from('Not a screenshot');
  await expect(connector.media.putArtifact(owner, connectionId, {
    namespace: 'runs', repositoryPath: 'runs/run.json', requestId: 'bad', scopeId: 'run',
    displayName: 'invalid.png', mimeType: 'image/png', bytes, commitMessage: 'Incorrect namespace',
  })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  const head = await connector.tracker(binding).publish(binding.head, 'import', [{ path, bytes }]);
  const blob = git('rev-parse', `${head}:${path}`);
  await expect(connector.image(owner, binding.repositoryId, head, blob, `${sha256Hex(bytes.toString())}.png`))
    .rejects.toMatchObject({ code: 'ATTACHMENT_INVALID_IMAGE' });
}, 45_000);

it('pins validated images to the local tracker and refuses another owner or a changed digest', async () => {
  const { db, connector, owner, connectionId, binding, initial } = await connectedFixture(openMigratedTestDb());
  const effects = createArtifactEffectStore(db);
  const service = createArtifactAttachmentService({ effects, artifacts: connector.media });
  const contentBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const input = { batchId: 'batch', requestId: 'upload', mimeType: 'image/png' as const, displayName: 'screen.png', contentBase64 };
  const receipt = await service.upload(owner, connectionId, input);
  expect(receipt.url).toMatch(/^\/api\/connectors\/local\/attachments\//);
  expect(await service.upload(owner, connectionId, input)).toEqual(receipt);
  expect((await service.preview(owner, connectionId, receipt.id)).bytes.toString('base64')).toBe(contentBase64);
  await expect(service.preview({ id: 'other' }, connectionId, receipt.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await expect(service.preview(owner, 'other', receipt.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  const effect = effects.get(receipt.id)!;
  const name = receipt.url.split('/').at(-1)!;
  const image = (commit: string, blob: string) => connector.image(owner, binding.repositoryId, commit, blob, name);
  await expect(image(initial, effect.blobSha!)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await expect(image(effect.commitSha!, initial)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await expect(connector.image(owner, 'wrong-project', effect.commitSha!, effect.blobSha!, name))
    .rejects.toMatchObject({ code: 'NOT_FOUND' });
  await expect(connector.media.readArtifactBlob(owner, connectionId, { ...effect, commitSha: null }))
    .rejects.toMatchObject({ code: 'NOT_FOUND' });
  await expect(service.cancel(owner, connectionId, receipt.id)).rejects.toMatchObject({ code: 'ATTACHMENT_CONFLICT' });
  const uploader = createArtifactVisualUploader(connector.media);
  const proof = await uploader.upload({ requesterId: owner.id, connectionId, runId: 'run-1', key: 'before',
    bytes: Buffer.from(contentBase64, 'base64'), mimeType: 'image/png', displayName: 'before.png' });
  const [commit, blob, file] = proof.url.split('/').slice(-3);
  expect((await connector.image(owner, binding.repositoryId, commit!, blob!, file!)).mime).toBe('image/png');
  db.prepare('UPDATE artifact_effects SET content_digest=? WHERE id=?').run('b'.repeat(64), receipt.id);
  await expect(service.preview(owner, connectionId, receipt.id)).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
}, 60_000);

it('reconciles a lost image confirmation and allows cancelling only a separate unconfirmed effect', async () => {
  const { db, git, connectionId, binding, owner, connector } = await connectedFixture(openMigratedTestDb());
  const effects = createArtifactEffectStore(db);
  const service = createArtifactAttachmentService({ effects, artifacts: connector.media });
  const input = { batchId: 'uploads', requestId: 'diagram', mimeType: 'image/png' as const, displayName: 'example.png',
    contentBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' };
  db.exec(`CREATE TRIGGER lose_image BEFORE UPDATE OF state ON artifact_effects WHEN NEW.state='confirmed'
    BEGIN SELECT RAISE(ABORT,'interrupted confirmation'); END`);
  await expect(service.upload(owner, connectionId, input)).rejects.toThrow('interrupted confirmation');
  db.exec('DROP TRIGGER lose_image');
  const published = git('rev-parse', binding.artifactBranch);
  const receipt = await service.upload(owner, connectionId, input);
  expect(receipt.url).toContain(published);
  expect(git('rev-parse', binding.artifactBranch)).toBe(published);
  git('checkout', '-q', binding.artifactBranch);
  const second = { ...input, requestId: 'cancelled', batchId: 'replacement' };
  await expect(service.upload(owner, connectionId, second)).rejects.toMatchObject({ code: 'LOCAL_GIT_CHECKED_OUT' });
  const interrupted = effects.findByKey(owner.id, connectionId, second.batchId, 'put_artifact', second.requestId)!;
  await expect(service.recheck(owner, connectionId, interrupted.id)).rejects.toMatchObject({ code: 'ATTACHMENT_UNCERTAIN' });
  await expect(connector.media.recheckEffect(owner, connectionId, 'missing')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await expect(connector.media.abandonEffect(owner, connectionId, 'missing')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await service.cancel(owner, connectionId, interrupted.id);
  await service.abandonBatch(owner, connectionId, second.batchId);
  expect(effects.get(interrupted.id)?.state).toBe('abandoned');
  expect(effects.getAttachmentBatch(owner.id, connectionId, second.batchId)?.state).toBe('abandoned');
  expect(git('rev-parse', binding.artifactBranch)).toBe(published);
}, 90_000);

it('releases an unpublished image batch and confirms it exactly once after a lost issue acknowledgement', async () => {
  const { db, git, connectionId, binding, owner, connector } = await connectedFixture(openMigratedTestDb());
  const effects = createArtifactEffectStore(db);
  const service = createArtifactAttachmentService({ effects, artifacts: connector.media });
  const batchId = 'screens';
  const receipt = await service.upload(owner, connectionId, {
    batchId, requestId: 'image', mimeType: 'image/png', displayName: 'one.png',
    contentBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  });
  const items = connector.workItems(connectionId, owner);
  const input = { requestId: 'publish', title: 'Compare', body: `![Screen](${receipt.url})`,
    attachmentBatchId: batchId, attachmentReceiptIds: [receipt.id] };
  const batch = () => effects.getAttachmentBatch(owner.id, connectionId, batchId);
  git('checkout', '-q', binding.artifactBranch);
  await expect(items.create(input)).rejects.toMatchObject({ code: 'LOCAL_GIT_CHECKED_OUT' });
  expect(batch()?.state).toBe('active');
  git('checkout', '-q', 'main');
  db.exec(`CREATE TRIGGER lose_issue BEFORE UPDATE OF state ON local_git_operations WHEN NEW.state='confirmed'
    BEGIN SELECT RAISE(ABORT,'lost issue confirmation'); END`);
  await expect(items.create(input)).rejects.toThrow('lost issue confirmation');
  db.exec('DROP TRIGGER lose_issue');
  expect(batch()?.state).toBe('publishing');
  const published = git('rev-parse', binding.artifactBranch);
  await connector.verify(connectionId, owner);
  expect(batch()?.state).toBe('published');
  const replay = await items.create(input);
  expect(effects.get(receipt.id)?.referenceUrl).toBe(replay.url);
  expect(await items.issues()).toMatchObject([{ key: '1', title: 'Compare' }]);
  expect(git('rev-parse', binding.artifactBranch)).toBe(published);
}, 90_000);
