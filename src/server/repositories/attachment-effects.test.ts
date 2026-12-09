import SQLite from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { ATTACHMENT_BRANCH } from '../../shared/attachments.js';
import { migrate } from '../persistence/migrations.js';
import { createAttachmentEffectStore, type AttachmentEvidence, type NewAttachmentEffect } from './attachment-effects.js';

const databases: SQLite.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

function fixture() {
  const db = new SQLite(':memory:');
  databases.push(db);
  db.pragma('foreign_keys=ON');
  migrate(db);
  db.exec(`
    INSERT INTO users VALUES ('alice'),('bob');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES
      ('identity','alice','github','github.com','1'),('identity-bob','bob','github','github.com','2');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url)
      VALUES ('repo','github','github.com','org','7','https://github.com/org/repo');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at)
      VALUES ('conn','repo','alice','identity',1),('conn-bob','repo','bob','identity-bob',1);
  `);
  const clock = { now: 1_000 };
  const store = createAttachmentEffectStore(db, () => clock.now);
  const input: NewAttachmentEffect = {
    userId: 'alice', connectionId: 'conn', uploadBatchId: 'batch', requestId: 'request',
    displayName: 'screen.png', mimeType: 'image/png', sizeBytes: 100, contentDigest: 'a'.repeat(64),
    host: 'github.com', issueUrl: null,
  };
  return { db, clock, store, input };
}

const unavailable: AttachmentEvidence = {
  kind: 'provider_unavailable', providerRef: 'contents:org/repo', path: null, blobSha: null, commitSha: null, observedAt: 2_000,
};

it('reserves idempotently under the owner-command key and rejects reuse with different metadata', () => {
  const { store, input } = fixture();
  const first = store.reserve(input);
  expect(first).toMatchObject({
    ...input, id: expect.stringMatching(/^[0-9a-f-]{36}$/), kind: 'upload_attachment', state: 'reserved',
    attempts: 0, evidence: null, blobSha: null, commitSha: null, reservedAt: 1_000, updatedAt: 1_000,
  });
  expect(first.branch).toBe(ATTACHMENT_BRANCH);
  expect(first.repositoryPath).toBe(`.software-factory/attachments/${first.id}.png`);
  expect(store.reserve(input)).toEqual(first);
  expect(() => store.reserve({ ...input, sizeBytes: 101 })).toThrow('reused');
  expect(() => store.reserve({ ...input, contentDigest: 'b'.repeat(64) })).toThrow('reused');
  expect(store.reserve({ ...input, requestId: 'other' }).id).not.toBe(first.id);
  expect(store.reserve({ ...input, uploadBatchId: 'other-batch' }).id).not.toBe(first.id);
});

it('begins at most three times, and never releases uncertain work based on absence', () => {
  const { store, input } = fixture();
  const effect = store.reserve(input);
  const id = effect.id;
  expect(store.begin(id)).toMatchObject({ state: 'in_flight', attempts: 1 });
  expect(store.begin(id)).toBeUndefined();
  expect(store.uncertain(id, unavailable)).toMatchObject({ state: 'uncertain', evidence: unavailable, attempts: 1 });
  expect(store.begin(id)).toBeUndefined();
  expect(store.releaseAfterAbsence(id, { ...unavailable, kind: 'path_absent', path: effect.repositoryPath }))
    .toBeUndefined();
  expect(store.fail(id, unavailable)).toBeUndefined();
  expect(store.begin(id)).toBeUndefined();
  expect(store.get(id)).toMatchObject({ state: 'uncertain', attempts: 1 });
  const retry = store.reserve({ ...input, requestId: 'retry' });
  for (let attempt = 1; attempt <= 3; attempt++) {
    expect(store.begin(retry.id)?.attempts).toBe(attempt);
    store.rejectImage(retry.id);
    const released = store.releaseAfterAbsence(retry.id, { ...unavailable, kind: 'path_absent', path: retry.repositoryPath });
    expect(released?.state).toBe(attempt < 3 ? 'reserved' : undefined);
  }
});

it('guards rejected-image release and immutable candidate evidence across restart', () => {
  const { db, store, input } = fixture();
  const effect = store.reserve(input);
  const absent: AttachmentEvidence = { ...unavailable, kind: 'path_absent', path: effect.repositoryPath };
  store.begin(effect.id);
  expect(store.recordCandidate(effect.id, 'invalid', 'c'.repeat(40))).toBeUndefined();
  expect(store.recordCandidate(effect.id, 'b'.repeat(40), 'c'.repeat(40))).toMatchObject({
    evidence: { providerRef: 'candidate:image_write', blobSha: 'b'.repeat(40), commitSha: 'c'.repeat(40) },
  });
  expect(store.recordCandidate(effect.id, 'd'.repeat(40), 'e'.repeat(40))).toBeUndefined();
  expect(store.rejectImage(effect.id)).toBeUndefined();
  expect(store.fail(effect.id, unavailable)).toBeUndefined();
  expect(store.recoverInterrupted()).toBe(1);
  const recovered = createAttachmentEffectStore(db);
  expect(recovered.get(effect.id)).toMatchObject({ state: 'uncertain', evidence: {
    providerRef: 'candidate:image_write', blobSha: 'b'.repeat(40), commitSha: 'c'.repeat(40),
  } });
  expect(recovered.releaseAfterAbsence(effect.id, absent)).toBeUndefined();
  const confirmed: AttachmentEvidence = { ...absent, kind: 'path_confirmed', blobSha: 'b'.repeat(40), commitSha: 'c'.repeat(40) };
  expect(recovered.confirm(effect.id, { ...confirmed, commitSha: 'd'.repeat(40) })).toBeUndefined();
  expect(recovered.confirm(effect.id, confirmed)?.state).toBe('confirmed');

  const failed = store.reserve({ ...input, requestId: 'generic-failure' });
  store.begin(failed.id);
  expect(store.fail(failed.id, { ...unavailable, providerRef: 'rejected:image_write' })).toBeUndefined();
  expect(store.fail(failed.id, { ...unavailable, providerRef: 'rejected:branch_create' })).toBeUndefined();
  store.fail(failed.id, unavailable);
  expect(store.releaseAfterAbsence(failed.id, { ...absent, path: failed.repositoryPath })).toBeUndefined();
});

it('retains the complete candidate evidence when marking an image write uncertain', () => {
  const { db, store, input, clock } = fixture();
  const effect = store.reserve(input);
  store.begin(effect.id);
  const candidate = store.recordCandidate(effect.id, 'b'.repeat(40), 'c'.repeat(40))!;
  clock.now = 3_000;
  expect(store.uncertain(effect.id, unavailable)).toMatchObject({
    state: 'uncertain', evidence: candidate.evidence, updatedAt: 3_000,
  });
  const recovered = createAttachmentEffectStore(db);
  expect(recovered.recoverInterrupted()).toBe(0);
  expect(recovered.get(effect.id)).toMatchObject({ state: 'uncertain', evidence: candidate.evidence });
});

it('checks batch capacity when releasing a rejected image', () => {
  const { store, input } = fixture();
  const effect = store.reserve(input);
  store.begin(effect.id);
  store.rejectImage(effect.id);
  for (let n = 0; n < 10; n++) store.reserve({ ...input, requestId: `other-${n}` });
  const absent: AttachmentEvidence = { ...unavailable, kind: 'path_absent', path: effect.repositoryPath };
  expect(() => store.releaseAfterAbsence(effect.id, absent)).toThrow('ATTACHMENT_COUNT_EXCEEDED');
  expect(store.get(effect.id)?.state).toBe('failed');
});

it('reserves batch capacity atomically, including uncertain uploads', () => {
  const { store, input } = fixture();
  const first = store.reserve(input);
  store.begin(first.id);
  store.uncertain(first.id, unavailable);
  for (let n = 1; n < 10; n++) store.reserve({ ...input, requestId: `request-${n}` });
  expect(store.reserve(input).id).toBe(first.id);
  expect(() => store.reserve({ ...input, requestId: 'over' })).toThrow('ATTACHMENT_COUNT_EXCEEDED');
  store.abandon(first.id);
  expect(store.reserve({ ...input, requestId: 'over' }).state).toBe('reserved');
});

it('persists write phases and only releases uncertain branch creation with a verified branch', () => {
  const { store, input } = fixture();
  const branch = store.reserve(input);
  expect(store.begin(branch.id, 'branch_create')?.evidence?.providerRef).toBe('phase:branch_create');
  expect(store.recoverInterrupted()).toBe(1);
  const ready: AttachmentEvidence = { kind: 'path_absent', providerRef: `branch-ready@${'a'.repeat(40)}`,
    path: branch.repositoryPath, blobSha: null, commitSha: null, observedAt: 2_000 };
  expect(store.releaseAfterBranchReady(branch.id, { ...ready, path: 'wrong' })).toBeUndefined();
  expect(store.releaseAfterBranchReady(branch.id, ready)).toMatchObject({ state: 'reserved', evidence: ready });

  const image = store.reserve({ ...input, requestId: 'image' });
  store.begin(image.id, 'branch_create');
  expect(store.markImageWrite(image.id)?.evidence?.providerRef).toBe('phase:image_write');
  store.recoverInterrupted();
  expect(store.releaseAfterBranchReady(image.id, { ...ready, path: image.repositoryPath })).toBeUndefined();
  expect(store.get(image.id)?.state).toBe('uncertain');
});

it('releases only a definitively rejected branch creation and retains the attempt limit', () => {
  const { store, input } = fixture();
  const effect = store.reserve(input);
  for (let attempt = 1; attempt <= 3; attempt++) {
    expect(store.begin(effect.id, 'branch_create')?.attempts).toBe(attempt);
    expect(store.rejectBranch(effect.id)?.state).toBe('failed');
    expect(store.releaseRejectedBranch(effect.id)?.state).toBe(attempt < 3 ? 'reserved' : undefined);
  }
  const image = store.reserve({ ...input, requestId: 'image' });
  store.begin(image.id, 'image_write');
  expect(store.rejectBranch(image.id)).toBeUndefined();
});

it('confirms only with matching path/blob/commit evidence and then leaves the receipt immutable', () => {
  const { store, input } = fixture();
  const effect = store.reserve(input);
  const id = effect.id;
  store.begin(id);
  expect(store.confirm(id, {
    kind: 'path_confirmed', providerRef: 'main/commit', path: 'wrong', blobSha: 'b'.repeat(40),
    commitSha: 'c'.repeat(40), observedAt: 2_000,
  })).toBeUndefined();
  const evidence: AttachmentEvidence = {
    kind: 'path_confirmed', providerRef: 'main/commit', path: effect.repositoryPath,
    blobSha: 'b'.repeat(40), commitSha: 'c'.repeat(40), observedAt: 2_000,
  };
  expect(store.confirm(id, evidence)).toMatchObject({
    state: 'confirmed', blobSha: evidence.blobSha, commitSha: evidence.commitSha, evidence,
  });
  expect(store.confirm(id, evidence)).toBeUndefined();
  expect(store.begin(id)).toBeUndefined();
  expect(store.uncertain(id, unavailable)).toBeUndefined();
  expect(store.fail(id, unavailable)).toBeUndefined();
  expect(store.abandon(id)).toBe(0);
  expect(store.confirmedCount('alice', 'conn', 'batch')).toBe(1);
});

it.each(['uncertain response', 'restart'])('confirms an upload after an %s without another attempt', (scenario) => {
  const { store, input } = fixture();
  const effect = store.reserve(input);
  store.begin(effect.id);
  if (scenario === 'restart') store.recoverInterrupted();
  else store.uncertain(effect.id, unavailable);
  const evidence: AttachmentEvidence = {
    kind: 'path_confirmed', providerRef: effect.branch, path: effect.repositoryPath,
    blobSha: 'b'.repeat(40), commitSha: 'c'.repeat(40), observedAt: 2_000,
  };
  expect(store.confirm(effect.id, { ...evidence, path: 'wrong' })).toBeUndefined();
  expect(store.confirm(effect.id, evidence)).toMatchObject({ state: 'confirmed', attempts: 1, evidence });
  expect(store.begin(effect.id)).toBeUndefined();
});

it('guards failure, abandonment and recovery transitions', () => {
  const { db, store, input, clock } = fixture();
  const inFlight = store.reserve(input).id;
  store.begin(inFlight);
  const uncertain = store.reserve({ ...input, requestId: 'uncertain' }).id;
  store.begin(uncertain);
  store.uncertain(uncertain, unavailable);
  const failed = store.reserve({ ...input, requestId: 'failed' }).id;
  store.begin(failed);
  expect(store.fail(failed, unavailable)).toMatchObject({ state: 'failed' });
  const reserved = store.reserve({ ...input, requestId: 'reserved' }).id;
  clock.now = 3_000;

  expect(store.recoverInterrupted()).toBe(1);
  expect(store.get(inFlight)).toMatchObject({
    state: 'uncertain', evidence: { kind: 'provider_unavailable', observedAt: 3_000 }, updatedAt: 3_000,
  });
  for (const id of [inFlight, uncertain, failed, reserved]) expect(store.abandon(id)).toBe(1);
  expect(store.abandon(reserved)).toBe(0);
  expect(store.begin(uncertain)).toBeUndefined();
  expect(db.prepare("SELECT count(*) AS count FROM attachment_effects WHERE state='abandoned'").get()).toEqual({ count: 4 });
});

it('enforces required database bounds and the owner-command uniqueness key', () => {
  const { db, store, input } = fixture();
  const reserved = store.reserve(input);
  const id = reserved.id;
  expect(() => db.prepare('INSERT INTO attachment_effects SELECT * FROM attachment_effects WHERE id=?').run(id)).toThrow();
  expect(() => store.reserve({ ...input, userId: 'bob', connectionId: 'conn' })).toThrow();
  expect(() => db.prepare("UPDATE attachment_effects SET attempts=4 WHERE id=?").run(id)).toThrow();
  expect(() => db.prepare("UPDATE attachment_effects SET state='confirmed' WHERE id=?").run(id)).toThrow();
  expect(() => store.reserve({ ...input, requestId: 'invalid-digest', contentDigest: 'not-a-digest' })).toThrow();
  const effect = store.get(id);
  expect(effect?.repositoryPath).toBe(reserved.repositoryPath);
  expect(store.reserve({ ...input, requestId: 'unsafe-name', displayName: '../../unsafe\\name.png' }).displayName).not.toContain('/');
  expect(() => store.reserve({ ...input, requestId: 'bad-host', host: 'https://example.com/path' })).toThrow('host');
});
