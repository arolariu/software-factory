import SQLite from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { ARTIFACT_MANIFEST_PATH } from '../../../shared/slices/artifacts/manifest.js';
import { ATTACHMENT_MAX_COUNT } from '../../../shared/slices/artifacts/attachments.js';
import { migrate } from '../../core/persistence/migrations.js';
import {
  ARTIFACT_CANDIDATE_REF,
  ArtifactRequestIdReuseError,
  createArtifactEffectStore,
  type ArtifactEvidence,
  type NewArtifactEffect,
} from './effect-store.js';

const databases: SQLite.Database[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

const sha = (hexChar: string) => hexChar.repeat(40);
const digest = (hexChar: string) => hexChar.repeat(64);

function fixture() {
  const db = new SQLite(':memory:');
  databases.push(db);
  db.pragma('foreign_keys = ON');
  migrate(db);
  db.exec(`
    INSERT INTO users VALUES ('alice'), ('bob');
    INSERT INTO identities (id, user_id, provider, issuer, subject) VALUES
      ('id-alice', 'alice', 'github', 'portal:github.com', '1'),
      ('id-bob', 'bob', 'github', 'portal:github.com', '2');
    INSERT INTO repositories (id, provider, canonical_host, provider_scope, provider_repo_id, canonical_url)
      VALUES ('repo-1', 'github', 'github.com', 'org', '7', 'https://github.com/org/repo-1');
    INSERT INTO repo_connections (id, repo_id, user_id, identity_id, connected_at) VALUES
      ('conn-1', 'repo-1', 'alice', 'id-alice', 1),
      ('conn-bob', 'repo-1', 'bob', 'id-bob', 1);
  `);
  const clock = { now: 1_000 };
  const store = createArtifactEffectStore(db, () => clock.now);
  const input: NewArtifactEffect = {
    userId: 'alice',
    connectionId: 'conn-1',
    scopeId: 'batch-1',
    namespace: 'attachments',
    operation: 'put_artifact',
    requestId: 'req-1',
    branchName: 'software-factory-artifacts-arolariu',
    repositoryPath: 'attachments/11111111-1111-1111-1111-111111111111.png',
    displayName: 'screen.png',
    mimeType: 'image/png',
    sizeBytes: 256,
    contentDigest: digest('a'),
    host: 'github.com',
    referenceUrl: null,
  };
  return { db, clock, store, input };
}

const unavailable: ArtifactEvidence = {
  kind: 'provider_unavailable',
  providerRef: 'git:org/repo-1',
  path: null,
  blobSha: null,
  commitSha: null,
  observedAt: 2_000,
};

describe('artifact-effects', () => {
  it('reserves idempotently under (user, connection, scope, operation, request) and throws ArtifactRequestIdReuseError on mismatch', () => {
    const { store, input } = fixture();
    const first = store.reserve(input);
    expect(first).toMatchObject({
      ...input,
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      blobSha: null,
      commitSha: null,
      attempts: 0,
      state: 'reserved',
      evidence: null,
      reservedAt: 1_000,
      updatedAt: 1_000,
    });

    expect(store.reserve(input)).toEqual(first);
    expect(store.findByKey('alice', 'conn-1', 'batch-1', 'put_artifact', 'req-1')).toEqual(first);
    expect(store.findByKey('alice', 'conn-1', 'batch-1', 'put_artifact', 'missing')).toBeUndefined();

    for (const mutated of [
      { contentDigest: digest('b') },
      { sizeBytes: 257 },
      { repositoryPath: 'attachments/22222222-2222-2222-2222-222222222222.png' },
      { displayName: 'other.png' },
      { mimeType: 'image/jpeg' },
      { branchName: 'software-factory-artifacts-other' },
      { referenceUrl: 'https://github.com/org/repo-1/issues/1' },
    ]) {
      let caught: unknown;
      try {
        store.reserve({ ...input, ...mutated });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ArtifactRequestIdReuseError);
      expect((caught as ArtifactRequestIdReuseError).effectId).toBe(first.id);
    }

    // Distinct requestId or scopeId creates a separate effect
    expect(store.reserve({ ...input, requestId: 'req-2' }).id).not.toBe(first.id);
    expect(store.reserve({ ...input, scopeId: 'batch-2' }).id).not.toBe(first.id);
  });

  it('auto-generates attachment paths when omitted and supports init_branch, jobs, and workers namespaces', () => {
    const { store, input } = fixture();
    const { repositoryPath: _ignored, ...withoutPath } = input;
    const auto = store.reserve(withoutPath);
    expect(auto.repositoryPath).toBe(`attachments/${auto.id}.png`);
    expect(store.reserve(withoutPath)).toEqual(auto);
    expect(() => store.reserve({ ...withoutPath, contentDigest: digest('c') })).toThrow(ArtifactRequestIdReuseError);

    const init = store.reserve({
      userId: 'alice',
      connectionId: 'conn-1',
      scopeId: 'conn-1',
      namespace: 'manifest',
      operation: 'init_branch',
      requestId: 'init-1',
      branchName: 'software-factory-artifacts-arolariu',
      displayName: ARTIFACT_MANIFEST_PATH,
      mimeType: 'application/json',
      sizeBytes: 120,
      contentDigest: digest('1'),
      host: 'github.com',
    });
    expect(init.repositoryPath).toBe(ARTIFACT_MANIFEST_PATH);
    expect(init.operation).toBe('init_branch');

    const job = store.reserve({
      userId: 'alice',
      connectionId: 'conn-1',
      scopeId: 'job-nightly',
      namespace: 'jobs',
      operation: 'put_artifact',
      requestId: 'job-req-1',
      branchName: 'software-factory-artifacts-arolariu',
      repositoryPath: 'jobs/nightly.yaml',
      displayName: 'nightly.yaml',
      mimeType: 'application/x-yaml',
      sizeBytes: 512,
      contentDigest: digest('2'),
      host: 'github.com',
    });
    expect(job.repositoryPath).toBe('jobs/nightly.yaml');

    const worker = store.reserve({
      userId: 'alice',
      connectionId: 'conn-1',
      scopeId: 'worker-1',
      namespace: 'workers',
      operation: 'put_artifact',
      requestId: 'worker-req-1',
      branchName: 'software-factory-artifacts-arolariu',
      repositoryPath: 'workers/worker-1/skills/lint/SKILL.md',
      displayName: 'SKILL.md',
      mimeType: 'text/markdown',
      sizeBytes: 300,
      contentDigest: digest('3'),
      host: 'localhost',
    });
    expect(worker.repositoryPath).toBe('workers/worker-1/skills/lint/SKILL.md');
  });

  it('enforces ATTACHMENT_MAX_COUNT (10) across reserved, in_flight, uncertain, and confirmed for attachments only', () => {
    const { store, input } = fixture();
    const effects = Array.from({ length: ATTACHMENT_MAX_COUNT }, (_, idx) =>
      store.reserve({
        ...input,
        requestId: `req-${idx}`,
        repositoryPath: `attachments/00000000-0000-0000-0000-${String(idx).padStart(12, '0')}.png`,
      }));

    // Put entries into all 4 occupied states: reserved (0..6), in_flight (7), uncertain (8), confirmed (9)
    store.begin(effects[7]!.id);
    store.begin(effects[8]!.id);
    store.uncertain(effects[8]!.id, unavailable);
    store.begin(effects[9]!.id);
    store.confirm(effects[9]!.id, {
      kind: 'path_confirmed',
      providerRef: 'git:org/repo-1',
      path: effects[9]!.repositoryPath,
      blobSha: sha('b'),
      commitSha: sha('c'),
      observedAt: 2_000,
    });

    // Idempotent retry of existing request still succeeds at limit
    expect(store.reserve({
      ...input,
      requestId: 'req-8',
      repositoryPath: effects[8]!.repositoryPath,
    }).id).toBe(effects[8]!.id);

    // 11th distinct attachment in the same batch is rejected
    expect(() => store.reserve({
      ...input,
      requestId: 'req-overflow',
      repositoryPath: 'attachments/ffffffff-ffff-ffff-ffff-ffffffffffff.png',
    })).toThrow('ATTACHMENT_COUNT_EXCEEDED');

    // Abandoning an uncertain entry frees capacity
    expect(store.abandon(effects[8]!.id)).toBe(1);
    const added = store.reserve({
      ...input,
      requestId: 'req-overflow',
      repositoryPath: 'attachments/ffffffff-ffff-ffff-ffff-ffffffffffff.png',
    });
    expect(added.state).toBe('reserved');

    // Non-attachment namespaces are not capped by ATTACHMENT_MAX_COUNT
    for (let idx = 0; idx < ATTACHMENT_MAX_COUNT + 2; idx += 1) {
      store.reserve({
        ...input,
        scopeId: 'batch-1',
        namespace: 'jobs',
        requestId: `job-${idx}`,
        repositoryPath: `jobs/job-${idx}.yaml`,
        displayName: `job-${idx}.yaml`,
        mimeType: 'application/x-yaml',
      });
    }
    expect(store.confirmedCount('alice', 'conn-1', 'batch-1', 'attachments')).toBe(1);
    expect(store.confirmedCount('alice', 'conn-1', 'batch-1', 'jobs')).toBe(0);
  });

  it('guards attempt limits, candidate immutability, confirmation, retry release, and abandonment', () => {
    const { store, input, clock } = fixture();
    const effect = store.reserve(input);
    const absent: ArtifactEvidence = {
      kind: 'path_absent',
      providerRef: 'git:org/repo-1',
      path: effect.repositoryPath,
      blobSha: null,
      commitSha: null,
      observedAt: 2_000,
    };

    expect(store.begin(effect.id)).toMatchObject({ state: 'in_flight', attempts: 1 });
    expect(store.begin(effect.id)).toBeUndefined();

    // Candidate SHA validation and immutability
    expect(store.recordCandidate(effect.id, 'bad', sha('c'))).toBeUndefined();
    const withCandidate = store.recordCandidate(effect.id, sha('b'), sha('c'));
    expect(withCandidate?.evidence).toMatchObject({
      kind: 'provider_unavailable',
      providerRef: ARTIFACT_CANDIDATE_REF,
      path: effect.repositoryPath,
      blobSha: sha('b'),
      commitSha: sha('c'),
    });
    expect(store.recordCandidate(effect.id, sha('d'), sha('e'))).toBeUndefined();
    // Cannot fail once candidate is recorded
    expect(store.fail(effect.id, unavailable)).toBeUndefined();

    // Marking uncertain retains candidate evidence
    clock.now = 3_000;
    const uncertain = store.uncertain(effect.id, unavailable);
    expect(uncertain).toMatchObject({
      state: 'uncertain',
      evidence: withCandidate?.evidence,
      updatedAt: 3_000,
    });
    expect(store.uncertain(effect.id, { ...unavailable, kind: 'path_confirmed' })).toBeUndefined();

    // Uncertain effects are NEVER released via releaseForRetry
    expect(store.releaseForRetry(effect.id, absent)).toBeUndefined();

    // Confirm rejects mismatched SHA or path, accepts matching candidate SHA
    const confirmedEvidence: ArtifactEvidence = {
      kind: 'path_confirmed',
      providerRef: 'git:org/repo-1',
      path: effect.repositoryPath,
      blobSha: sha('b'),
      commitSha: sha('c'),
      observedAt: 4_000,
    };
    expect(store.confirm(effect.id, { ...confirmedEvidence, commitSha: sha('d') })).toBeUndefined();
    expect(store.confirm(effect.id, { ...confirmedEvidence, path: 'attachments/wrong.png' })).toBeUndefined();
    expect(store.confirm(effect.id, { ...confirmedEvidence, kind: 'path_absent' })).toBeUndefined();
    const confirmed = store.confirm(effect.id, confirmedEvidence);
    expect(confirmed).toMatchObject({
      state: 'confirmed',
      blobSha: sha('b'),
      commitSha: sha('c'),
      evidence: confirmedEvidence,
    });
    // Confirmed effect can never be abandoned
    expect(store.abandon(effect.id)).toBe(0);

    // Retry cycle up to 3 attempts max via fail -> releaseForRetry
    const retryable = store.reserve({
      ...input,
      requestId: 'retryable',
      repositoryPath: 'attachments/33333333-3333-3333-3333-333333333333.png',
    });
    const retryAbsent: ArtifactEvidence = { ...absent, path: retryable.repositoryPath };
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      expect(store.begin(retryable.id)?.attempts).toBe(attempt);
      expect(store.fail(retryable.id, { ...unavailable, kind: 'path_confirmed' })).toBeUndefined();
      expect(store.fail(retryable.id, unavailable)?.state).toBe('failed');
      // Rejects invalid release evidence
      expect(store.releaseForRetry(retryable.id, { ...retryAbsent, blobSha: sha('a') })).toBeUndefined();
      expect(store.releaseForRetry(retryable.id, { ...retryAbsent, path: 'attachments/other.png' })).toBeUndefined();
      const released = store.releaseForRetry(retryable.id, retryAbsent);
      expect(released?.state).toBe(attempt < 3 ? 'reserved' : undefined);
    }
    expect(store.get(retryable.id)).toMatchObject({ state: 'failed', attempts: 3 });
  });

  it('checks attachment batch capacity when releasing a failed attachment for retry', () => {
    const { store, input } = fixture();
    const failed = store.reserve(input);
    store.begin(failed.id);
    store.fail(failed.id, unavailable);
    for (let idx = 0; idx < ATTACHMENT_MAX_COUNT; idx += 1) {
      store.reserve({
        ...input,
        requestId: `fill-${idx}`,
        repositoryPath: `attachments/10000000-0000-0000-0000-${String(idx).padStart(12, '0')}.png`,
      });
    }
    expect(() => store.releaseForRetry(failed.id, {
      kind: 'path_absent',
      providerRef: 'git:org/repo-1',
      path: failed.repositoryPath,
      blobSha: null,
      commitSha: null,
      observedAt: 2_000,
    })).toThrow('ATTACHMENT_COUNT_EXCEEDED');
    expect(store.get(failed.id)?.state).toBe('failed');
  });

  it('rejects invalid reserve inputs cleanly', () => {
    const { store, input } = fixture();
    expect(() => store.reserve({ ...input, connectionId: 'conn-bob' })).toThrow('not owned or active');
    expect(() => store.reserve({ ...input, host: 'bad host!' })).toThrow('host is invalid');
    expect(() => store.reserve({ ...input, branchName: 'software-factory/issue-attachments' })).toThrow(TypeError);
    expect(() => store.reserve({ ...input, repositoryPath: 'attachments/../jobs/evil.yaml' })).toThrow(TypeError);
    expect(() => store.reserve({ ...input, namespace: 'manifest', operation: 'put_artifact' })).toThrow(TypeError);
    expect(() => store.reserve({ ...input, namespace: 'attachments', operation: 'init_branch' })).toThrow(TypeError);
    expect(() => store.reserve({
      ...input,
      namespace: 'manifest',
      operation: 'init_branch',
      repositoryPath: 'other.json',
    })).toThrow(TypeError);
    const { repositoryPath: _omitted, ...withoutPath } = input;
    expect(() => store.reserve({
      ...withoutPath,
      namespace: 'jobs',
    })).toThrow(TypeError);

    // Non-attachment releaseForRetry works without attachment count limit, and retired connection blocks release
    const job = store.reserve({
      ...input,
      namespace: 'jobs',
      requestId: 'job-retry',
      repositoryPath: 'jobs/retry.yaml',
      displayName: 'retry.yaml',
      mimeType: 'application/x-yaml',
    });
    store.begin(job.id);
    expect(store.fail(job.id, { ...unavailable, providerRef: ARTIFACT_CANDIDATE_REF })).toBeUndefined();
    store.fail(job.id, unavailable);
    expect(store.releaseForRetry(job.id, {
      kind: 'path_absent',
      providerRef: 'git:org/repo-1',
      path: job.repositoryPath,
      blobSha: null,
      commitSha: null,
      observedAt: 2_000,
    })?.state).toBe('reserved');
    expect(store.confirm('missing-id', {
      kind: 'path_confirmed',
      providerRef: 'git:org/repo-1',
      path: 'jobs/retry.yaml',
      blobSha: sha('a'),
      commitSha: sha('b'),
      observedAt: 2_000,
    })).toBeUndefined();
    expect(store.confirmedCount('alice', 'conn-1', 'no-such-scope', 'jobs')).toBe(0);
  });

  it('recoverInterrupted transitions all in_flight rows to uncertain with provider_unavailable while preserving candidate evidence', () => {
    const { db, store, input, clock } = fixture();
    const plain = store.reserve(input);
    store.begin(plain.id);

    const withCandidate = store.reserve({
      ...input,
      requestId: 'with-candidate',
      repositoryPath: 'attachments/44444444-4444-4444-4444-444444444444.png',
    });
    store.begin(withCandidate.id);
    store.recordCandidate(withCandidate.id, sha('b'), sha('c'));

    const reserved = store.reserve({
      ...input,
      requestId: 'still-reserved',
      repositoryPath: 'attachments/55555555-5555-5555-5555-555555555555.png',
    });

    clock.now = 9_000;
    expect(store.recoverInterrupted()).toBe(2);
    expect(store.recoverInterrupted()).toBe(0);

    const fresh = createArtifactEffectStore(db);
    expect(fresh.get(plain.id)).toMatchObject({
      state: 'uncertain',
      evidence: { kind: 'provider_unavailable', observedAt: 9_000 },
      updatedAt: 9_000,
    });
    expect(fresh.get(withCandidate.id)).toMatchObject({
      state: 'uncertain',
      evidence: {
        kind: 'provider_unavailable',
        providerRef: ARTIFACT_CANDIDATE_REF,
        path: withCandidate.repositoryPath,
        blobSha: sha('b'),
        commitSha: sha('c'),
        observedAt: 9_000,
      },
      updatedAt: 9_000,
    });
    expect(fresh.get(reserved.id)?.state).toBe('reserved');
  });

  it('enforces SQLite CHECK constraints on confirmation evidence, attempt limits, and traversal paths', () => {
    const { db } = fixture();
    const insert = db.prepare(`INSERT INTO artifact_effects
      (id, user_id, connection_id, scope_id, namespace, operation, request_id, branch_name, repository_path,
        display_name, mime_type, size_bytes, content_digest, host, reference_url,
        blob_sha, commit_sha, attempts, state,
        evidence_kind, evidence_provider_ref, evidence_path, evidence_blob_sha, evidence_commit_sha, evidence_observed_at,
        reserved_at, updated_at)
      VALUES (?, 'alice', 'conn-1', 'batch-1', ?, ?, ?, ?, ?,
        'screen.png', 'image/png', 100, ?, 'github.com', NULL,
        ?, ?, ?, ?,
        ?, 'ref', ?, ?, ?, ?,
        1, 1)`);

    // Confirmed requires full matching evidence
    expect(() => insert.run(
      'e1', 'attachments', 'put_artifact', 'r1', 'software-factory-artifacts-arolariu', 'attachments/a.png',
      digest('a'), sha('b'), sha('c'), 1, 'confirmed',
      'provider_unavailable', 'attachments/a.png', sha('b'), sha('c'), 2,
    )).toThrow(/CHECK/);
    expect(() => insert.run(
      'e2', 'attachments', 'put_artifact', 'r2', 'software-factory-artifacts-arolariu', 'attachments/a.png',
      digest('a'), sha('b'), sha('c'), 1, 'confirmed',
      'path_confirmed', 'attachments/a.png', sha('b'), sha('d'), 2,
    )).toThrow(/CHECK/);
    expect(() => insert.run(
      'e3', 'attachments', 'put_artifact', 'r3', 'software-factory-artifacts-arolariu', 'attachments/a.png',
      digest('a'), null, sha('c'), 1, 'confirmed',
      'path_confirmed', 'attachments/a.png', sha('b'), sha('c'), 2,
    )).toThrow(/CHECK/);
    expect(() => insert.run(
      'e3b', 'attachments', 'put_artifact', 'r3b', 'software-factory-artifacts-arolariu', 'attachments/a.png',
      digest('a'), sha('b'), sha('c'), 1, 'confirmed',
      'path_confirmed', null, sha('b'), sha('c'), 2,
    )).toThrow(/CHECK/);
    expect(() => insert.run(
      'e3c', 'attachments', 'put_artifact', 'r3c', 'software-factory-artifacts-arolariu', 'attachments/a.png',
      digest('a'), sha('b'), sha('c'), 1, 'confirmed',
      null, 'attachments/a.png', sha('b'), sha('c'), 2,
    )).toThrow(/CHECK/);
    // Non-confirmed cannot have path_confirmed or blob/commit SHAs
    expect(() => insert.run(
      'e4', 'attachments', 'put_artifact', 'r4', 'software-factory-artifacts-arolariu', 'attachments/a.png',
      digest('a'), sha('b'), sha('c'), 1, 'uncertain',
      'provider_unavailable', 'attachments/a.png', sha('b'), sha('c'), 2,
    )).toThrow(/CHECK/);
    expect(() => insert.run(
      'e5', 'attachments', 'put_artifact', 'r5', 'software-factory-artifacts-arolariu', 'attachments/a.png',
      digest('a'), null, null, 1, 'uncertain',
      'path_confirmed', 'attachments/a.png', null, null, 2,
    )).toThrow(/CHECK/);

    // Rejects attempts > 3
    expect(() => insert.run(
      'e6', 'attachments', 'put_artifact', 'r6', 'software-factory-artifacts-arolariu', 'attachments/a.png',
      digest('a'), null, null, 4, 'failed',
      'provider_unavailable', null, null, null, 2,
    )).toThrow(/CHECK/);

    // Rejects traversal paths and namespace mismatches
    for (const [idx, badPath] of [
      'attachments/../jobs/a.yaml',
      'attachments/..',
      'attachments/./a.png',
      'attachments/a\\b.png',
      'attachments//a.png',
      'attachments/a.png/',
      '/attachments/a.png',
      'jobs/a.yaml',
      'manifest.json',
    ].entries()) {
      expect(() => insert.run(
        `bad-path-${idx}`, 'attachments', 'put_artifact', `rp-${idx}`, 'software-factory-artifacts-arolariu', badPath,
        digest('a'), null, null, 0, 'reserved',
        null, null, null, null, null,
      ), badPath).toThrow(/CHECK/);
    }

    // Valid confirmed row succeeds
    insert.run(
      'e-ok', 'attachments', 'put_artifact', 'r-ok', 'software-factory-artifacts-arolariu', 'attachments/a.png',
      digest('a'), sha('b'), sha('c'), 1, 'confirmed',
      'path_confirmed', 'attachments/a.png', sha('b'), sha('c'), 2,
    );
  });
});
