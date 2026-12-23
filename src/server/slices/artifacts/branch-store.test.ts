import type SQLite from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { openMigratedTestDb } from '../../core/persistence/test-db.test-helper.js';
import { createArtifactBranchStore } from './branch-store.js';

const databases: SQLite.Database[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

const sha = (hexChar: string) => hexChar.repeat(40);

function fixture() {
  const db = openMigratedTestDb();
  databases.push(db);
  db.exec(`
    INSERT INTO users VALUES ('alice'), ('bob');
    INSERT INTO identities (id, user_id, provider, issuer, subject) VALUES
      ('id-alice', 'alice', 'github', 'portal:github.com', '1'),
      ('id-bob', 'bob', 'github', 'portal:github.com', '2');
    INSERT INTO repositories (id, provider, canonical_host, provider_scope, provider_repo_id, canonical_url) VALUES
      ('repo-1', 'github', 'github.com', 'org', '101', 'https://github.com/org/repo-1'),
      ('repo-2', 'github', 'github.com', 'org', '102', 'https://github.com/org/repo-2'),
      ('repo-3', 'github', 'github.com', 'org', '103', 'https://github.com/org/repo-3'),
      ('repo-4', 'github', 'github.com', 'org', '104', 'https://github.com/org/repo-4'),
      ('repo-5', 'github', 'github.com', 'org', '105', 'https://github.com/org/repo-5'),
      ('repo-6', 'github', 'github.com', 'org', '106', 'https://github.com/org/repo-6'),
      ('repo-7', 'github', 'github.com', 'org', '107', 'https://github.com/org/repo-7');
    INSERT INTO repo_connections (id, repo_id, user_id, identity_id, connected_at) VALUES
      ('conn-1', 'repo-1', 'alice', 'id-alice', 1),
      ('conn-2', 'repo-2', 'alice', 'id-alice', 2),
      ('conn-3', 'repo-3', 'alice', 'id-alice', 3),
      ('conn-4', 'repo-4', 'alice', 'id-alice', 4),
      ('conn-5', 'repo-5', 'alice', 'id-alice', 5),
      ('conn-6', 'repo-6', 'alice', 'id-alice', 6),
      ('conn-bob', 'repo-7', 'bob', 'id-bob', 7);
  `);
  const clock = { now: 1_000 };
  const store = createArtifactBranchStore(db, () => clock.now);
  return { db, clock, store };
}

describe('artifact-branch-store', () => {
  it('ensureRecord inserts pending with derived branch_name and keeps bound branch_name immutable', () => {
    const { store, clock } = fixture();

    const first = store.ensureRecord({
      connectionId: 'conn-1',
      userId: 'alice',
      host: 'github.com',
      ownerAlias: 'arolariu',
    });
    expect(first).toEqual({
      connectionId: 'conn-1',
      userId: 'alice',
      host: 'github.com',
      ownerAlias: 'arolariu',
      branchName: 'software-factory-artifacts-arolariu',
      manifestVersion: 2,
      state: 'pending',
      reasonCode: null,
      rootCommitSha: null,
      lastFactoryCommitSha: null,
      lastHydratedCommitSha: null,
      observedHeadSha: null,
      etag: null,
      lastVerifiedAt: null,
      createdAt: 1_000,
      updatedAt: 1_000,
    });

    clock.now = 2_000;
    const repeated = store.ensureRecord({
      connectionId: 'conn-1',
      userId: 'alice',
      host: 'github.com',
      ownerAlias: 'renamed-owner',
    });
    expect(repeated).toEqual(first);
    expect(repeated.branchName).toBe('software-factory-artifacts-arolariu');
    expect(repeated.ownerAlias).toBe('arolariu');

    expect(store.get('conn-1')).toEqual(first);
    expect(store.get('missing')).toBeUndefined();
    expect(store.getForUser('conn-1', 'alice')).toEqual(first);
    expect(store.getForUser('conn-1', 'bob')).toBeUndefined();

    clock.now = 3_000;
    const second = store.ensureRecord({
      connectionId: 'conn-2',
      userId: 'alice',
      host: 'localhost',
      ownerAlias: 'arolariu',
    });
    store.ensureRecord({
      connectionId: 'conn-bob',
      userId: 'bob',
      host: 'github.com',
      ownerAlias: 'bob',
    });
    expect(store.listForUser('alice')).toEqual([first, second]);
  });

  it('rejects unowned/retired connections, invalid aliases, and invalid hosts', () => {
    const { db, store } = fixture();
    expect(() => store.ensureRecord({
      connectionId: 'conn-bob',
      userId: 'alice',
      host: 'github.com',
      ownerAlias: 'arolariu',
    })).toThrow('not owned or active');

    expect(() => store.ensureRecord({
      connectionId: 'conn-1',
      userId: 'alice',
      host: 'not a host',
      ownerAlias: 'arolariu',
    })).toThrow('host is invalid');

    expect(() => store.ensureRecord({
      connectionId: 'conn-1',
      userId: 'alice',
      host: 'github.com',
      ownerAlias: 'Bad/Alias',
    })).toThrow(TypeError);

    db.exec("UPDATE repo_connections SET retired_at = 500 WHERE id = 'conn-2'");
    expect(() => store.ensureRecord({
      connectionId: 'conn-2',
      userId: 'alice',
      host: 'github.com',
      ownerAlias: 'arolariu',
    })).toThrow('not owned or active');

    expect(() => store.markAliasUnavailable({
      connectionId: 'conn-2',
      userId: 'alice',
      host: 'github.com',
    })).toThrow('not owned or active');

    expect(() => store.markAliasUnavailable({
      connectionId: 'conn-1',
      userId: 'alice',
      host: 'bad host!',
    })).toThrow('host is invalid');
  });

  it('supports nullable owner_alias/branch_name for OWNER_ALIAS_UNAVAILABLE and binds once resolved', () => {
    const { store, clock } = fixture();

    const unavailable = store.markAliasUnavailable({
      connectionId: 'conn-1',
      userId: 'alice',
      host: 'github.com',
    });
    expect(unavailable).toEqual({
      connectionId: 'conn-1',
      userId: 'alice',
      host: 'github.com',
      ownerAlias: null,
      branchName: null,
      manifestVersion: 2,
      state: 'needs_recovery',
      reasonCode: 'OWNER_ALIAS_UNAVAILABLE',
      rootCommitSha: null,
      lastFactoryCommitSha: null,
      lastHydratedCommitSha: null,
      observedHeadSha: null,
      etag: null,
      lastVerifiedAt: null,
      createdAt: 1_000,
      updatedAt: 1_000,
    });

    // Cannot provision or mark ready while alias is unbound
    expect(store.markProvisioning('conn-1')).toBeUndefined();
    expect(store.markReady('conn-1', { lastFactoryCommitSha: sha('a'), observedHeadSha: sha('a') })).toBeUndefined();

    // Repeated markAliasUnavailable updates timestamp cleanly
    clock.now = 1_500;
    expect(store.markAliasUnavailable({
      connectionId: 'conn-1',
      userId: 'alice',
      host: 'github.com',
    })).toMatchObject({
      ownerAlias: null,
      branchName: null,
      state: 'needs_recovery',
      reasonCode: 'OWNER_ALIAS_UNAVAILABLE',
      updatedAt: 1_500,
    });

    // Once resolved, ensureRecord binds owner_alias and branch_name and transitions to pending
    clock.now = 2_000;
    const bound = store.ensureRecord({
      connectionId: 'conn-1',
      userId: 'alice',
      host: 'github.com',
      ownerAlias: 'arolariu',
    });
    expect(bound).toMatchObject({
      ownerAlias: 'arolariu',
      branchName: 'software-factory-artifacts-arolariu',
      state: 'pending',
      reasonCode: null,
      createdAt: 1_000,
      updatedAt: 2_000,
    });

    // Already-bound branch_name remains immutable even if markAliasUnavailable is later called
    clock.now = 3_000;
    expect(store.markAliasUnavailable({
      connectionId: 'conn-1',
      userId: 'alice',
      host: 'github.com',
    })).toEqual(bound);
  });

  it('tracks lifecycle transitions: pending -> provisioning -> ready -> drifted -> ready and unavailable', () => {
    const { store, clock } = fixture();
    store.ensureRecord({ connectionId: 'conn-1', userId: 'alice', host: 'github.com', ownerAlias: 'arolariu' });

    clock.now = 2_000;
    const provisioning = store.markProvisioning('conn-1');
    expect(provisioning).toMatchObject({ state: 'provisioning', reasonCode: null, updatedAt: 2_000 });
    // Single-flight guard: cannot markProvisioning again while already provisioning
    expect(store.markProvisioning('conn-1')).toBeUndefined();

    // Rejects invalid SHAs on markReady
    expect(store.markReady('conn-1', {
      rootCommitSha: 'bad',
      lastFactoryCommitSha: sha('a'),
      observedHeadSha: sha('a'),
    })).toBeUndefined();
    expect(store.markReady('conn-1', {
      lastFactoryCommitSha: 'bad',
      observedHeadSha: sha('a'),
    })).toBeUndefined();

    clock.now = 3_000;
    const ready = store.markReady('conn-1', {
      rootCommitSha: sha('1'),
      lastFactoryCommitSha: sha('1'),
      observedHeadSha: sha('1'),
      etag: '"etag-1"',
    });
    expect(ready).toMatchObject({
      state: 'ready',
      reasonCode: null,
      rootCommitSha: sha('1'),
      lastFactoryCommitSha: sha('1'),
      observedHeadSha: sha('1'),
      etag: '"etag-1"',
      lastVerifiedAt: 3_000,
      updatedAt: 3_000,
    });
    expect(store.markProvisioning('conn-1')).toBeUndefined();

    // advanceFactoryHead & recordVerification
    clock.now = 4_000;
    expect(store.advanceFactoryHead('conn-1', { commitSha: 'invalid' })).toBeUndefined();
    const advanced = store.advanceFactoryHead('conn-1', { commitSha: sha('2'), etag: '"etag-2"' });
    expect(advanced).toMatchObject({
      state: 'ready',
      rootCommitSha: sha('1'),
      lastFactoryCommitSha: sha('2'),
      observedHeadSha: sha('2'),
      etag: '"etag-2"',
      lastVerifiedAt: 4_000,
      updatedAt: 4_000,
    });

    clock.now = 5_000;
    expect(store.recordVerification('conn-1', { observedHeadSha: 'invalid' })).toBeUndefined();
    const verified = store.recordVerification('conn-1', { observedHeadSha: sha('2'), etag: '"etag-3"' });
    expect(verified).toMatchObject({
      state: 'ready',
      observedHeadSha: sha('2'),
      etag: '"etag-3"',
      lastVerifiedAt: 5_000,
      updatedAt: 5_000,
    });

    // ready -> drifted (external commits) -> ready (preserving rootCommitSha when omitted)
    clock.now = 6_000;
    expect(store.markDrifted('conn-1', {
      reasonCode: 'EXTERNAL_COMMITS_DETECTED',
      observedHeadSha: 'not-a-sha',
    })).toBeUndefined();
    const drifted = store.markDrifted('conn-1', {
      reasonCode: 'EXTERNAL_COMMITS_DETECTED',
      observedHeadSha: sha('3'),
      etag: '"etag-4"',
    });
    expect(drifted).toMatchObject({
      state: 'drifted',
      reasonCode: 'EXTERNAL_COMMITS_DETECTED',
      rootCommitSha: sha('1'),
      lastFactoryCommitSha: sha('2'),
      observedHeadSha: sha('3'),
      etag: '"etag-4"',
      lastVerifiedAt: 6_000,
      updatedAt: 6_000,
    });
    // advanceFactoryHead and recordVerification refuse non-ready rows
    expect(store.advanceFactoryHead('conn-1', { commitSha: sha('4') })).toBeUndefined();
    expect(store.recordVerification('conn-1', { observedHeadSha: sha('3') })).toBeUndefined();

    clock.now = 7_000;
    const acknowledged = store.markReady('conn-1', {
      lastFactoryCommitSha: sha('3'),
      observedHeadSha: sha('3'),
      etag: '"etag-4"',
    });
    expect(acknowledged).toMatchObject({
      state: 'ready',
      reasonCode: null,
      rootCommitSha: sha('1'),
      lastFactoryCommitSha: sha('3'),
      observedHeadSha: sha('3'),
      lastVerifiedAt: 7_000,
      updatedAt: 7_000,
    });

    // Branch deleted drift allows null observedHeadSha
    clock.now = 8_000;
    expect(store.markDrifted('conn-1', {
      reasonCode: 'BRANCH_DELETED',
      observedHeadSha: null,
    })).toMatchObject({
      state: 'drifted',
      reasonCode: 'BRANCH_DELETED',
      observedHeadSha: null,
      etag: null,
    });

    // Unavailable and needs_recovery transitions
    store.ensureRecord({ connectionId: 'conn-2', userId: 'alice', host: 'github.com', ownerAlias: 'arolariu' });
    expect(store.markUnavailable('conn-2', 'EMPTY_REPOSITORY')).toMatchObject({
      state: 'unavailable',
      reasonCode: 'EMPTY_REPOSITORY',
    });
    expect(store.markUnavailable('conn-2', 'MISSING_WRITE_PERMISSION')).toMatchObject({
      state: 'unavailable',
      reasonCode: 'MISSING_WRITE_PERMISSION',
    });
    expect(store.markProvisioning('conn-2')).toMatchObject({ state: 'provisioning', reasonCode: null });
    expect(store.markNeedsRecovery('conn-2', 'PROVISIONING_UNCERTAIN')).toMatchObject({
      state: 'needs_recovery',
      reasonCode: 'PROVISIONING_UNCERTAIN',
    });
  });

  it('recoverInterrupted transitions only provisioning rows to needs_recovery (PROVISIONING_UNCERTAIN)', () => {
    const { store, clock } = fixture();
    // conn-1: provisioning -> should recover
    store.ensureRecord({ connectionId: 'conn-1', userId: 'alice', host: 'github.com', ownerAlias: 'arolariu' });
    store.markProvisioning('conn-1');
    // conn-2: provisioning -> should recover
    store.ensureRecord({ connectionId: 'conn-2', userId: 'alice', host: 'github.com', ownerAlias: 'arolariu' });
    store.markProvisioning('conn-2');
    // conn-3: ready -> untouched
    store.ensureRecord({ connectionId: 'conn-3', userId: 'alice', host: 'github.com', ownerAlias: 'arolariu' });
    store.markReady('conn-3', { rootCommitSha: sha('a'), lastFactoryCommitSha: sha('a'), observedHeadSha: sha('a') });
    // conn-4: drifted -> untouched
    store.ensureRecord({ connectionId: 'conn-4', userId: 'alice', host: 'github.com', ownerAlias: 'arolariu' });
    store.markDrifted('conn-4', { reasonCode: 'EXTERNAL_COMMITS_DETECTED', observedHeadSha: sha('b') });
    // conn-5: unavailable -> untouched
    store.ensureRecord({ connectionId: 'conn-5', userId: 'alice', host: 'github.com', ownerAlias: 'arolariu' });
    store.markUnavailable('conn-5', 'MISSING_WRITE_PERMISSION');
    // conn-6: OWNER_ALIAS_UNAVAILABLE -> untouched
    store.markAliasUnavailable({ connectionId: 'conn-6', userId: 'alice', host: 'github.com' });

    clock.now = 9_000;
    expect(store.recoverInterrupted()).toBe(2);
    expect(store.recoverInterrupted()).toBe(0);

    expect(store.get('conn-1')).toMatchObject({
      state: 'needs_recovery',
      reasonCode: 'PROVISIONING_UNCERTAIN',
      updatedAt: 9_000,
    });
    expect(store.get('conn-2')).toMatchObject({
      state: 'needs_recovery',
      reasonCode: 'PROVISIONING_UNCERTAIN',
      updatedAt: 9_000,
    });
    expect(store.get('conn-3')).toMatchObject({ state: 'ready', reasonCode: null, updatedAt: 1_000 });
    expect(store.get('conn-4')).toMatchObject({ state: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', updatedAt: 1_000 });
    expect(store.get('conn-5')).toMatchObject({ state: 'unavailable', reasonCode: 'MISSING_WRITE_PERMISSION', updatedAt: 1_000 });
    expect(store.get('conn-6')).toMatchObject({
      ownerAlias: null,
      branchName: null,
      state: 'needs_recovery',
      reasonCode: 'OWNER_ALIAS_UNAVAILABLE',
      updatedAt: 1_000,
    });
  });

  it('advanceHead upgrades manifestVersion from 1 to 2 alongside advancing head SHAs', () => {
    const { db, store, clock } = fixture();
    store.ensureRecord({ connectionId: 'conn-1', userId: 'alice', host: 'github.com', ownerAlias: 'arolariu' });
    store.markReady('conn-1', {
      rootCommitSha: sha('1'),
      lastFactoryCommitSha: sha('1'),
      observedHeadSha: sha('1'),
      etag: '"etag-1"',
    });
    // Simulate a pre-existing v1 branch record
    db.exec("UPDATE artifact_branches SET manifest_version = 1 WHERE connection_id = 'conn-1'");
    expect(store.get('conn-1')?.manifestVersion).toBe(1);

    clock.now = 4_500;
    const upgraded = store.advanceHead('conn-1', {
      commitSha: sha('2'),
      etag: '"etag-2"',
      manifestVersion: 2,
    });
    expect(upgraded).toMatchObject({
      state: 'ready',
      manifestVersion: 2,
      rootCommitSha: sha('1'),
      lastFactoryCommitSha: sha('2'),
      observedHeadSha: sha('2'),
      etag: '"etag-2"',
      lastVerifiedAt: 4_500,
      updatedAt: 4_500,
    });

    // Calling advanceHead without manifestVersion preserves current manifestVersion
    clock.now = 5_500;
    const kept = store.advanceHead('conn-1', { commitSha: sha('3'), etag: '"etag-3"' });
    expect(kept).toMatchObject({
      manifestVersion: 2,
      lastFactoryCommitSha: sha('3'),
      observedHeadSha: sha('3'),
      etag: '"etag-3"',
      lastVerifiedAt: 5_500,
      updatedAt: 5_500,
    });

    // Rejects invalid commitSha, invalid manifestVersion, and non-ready rows
    expect(store.advanceHead('conn-1', { commitSha: 'bad' })).toBeUndefined();
    expect(store.advanceHead('conn-1', { commitSha: sha('4'), manifestVersion: 0 })).toBeUndefined();
    expect(store.advanceHead('conn-1', { commitSha: sha('4'), manifestVersion: 1.5 })).toBeUndefined();
    store.markDrifted('conn-1', { reasonCode: 'EXTERNAL_COMMITS_DETECTED', observedHeadSha: sha('4') });
    expect(store.advanceHead('conn-1', { commitSha: sha('5'), manifestVersion: 2 })).toBeUndefined();
  });

  it('enforces SQLite CHECK constraints on owner_alias, branch_name, state, and SHAs', () => {
    const { db } = fixture();
    const insert = db.prepare(`INSERT INTO artifact_branches
      (connection_id, user_id, host, owner_alias, branch_name, manifest_version, state, reason_code,
        root_commit_sha, last_factory_commit_sha, observed_head_sha, etag, last_verified_at, created_at, updated_at)
      VALUES (?, 'alice', 'github.com', ?, ?, 1, ?, ?, ?, ?, ?, NULL, NULL, 1, 1)`);

    // NULL alias/branch forbidden outside needs_recovery + OWNER_ALIAS_UNAVAILABLE
    expect(() => insert.run('conn-1', null, null, 'pending', null, null, null, null)).toThrow(/CHECK/);
    expect(() => insert.run('conn-1', null, null, 'needs_recovery', 'PROVISIONING_UNCERTAIN', null, null, null)).toThrow(/CHECK/);
    expect(() => insert.run('conn-1', 'arolariu', null, 'pending', null, null, null, null)).toThrow(/CHECK/);
    expect(() => insert.run('conn-1', null, 'software-factory-artifacts-arolariu', 'needs_recovery', 'OWNER_ALIAS_UNAVAILABLE', null, null, null)).toThrow(/CHECK/);

    // Mismatched branch_name prefix or alias rejected
    expect(() => insert.run('conn-1', 'arolariu', 'software-factory-artifacts-other', 'pending', null, null, null, null)).toThrow(/CHECK/);
    expect(() => insert.run('conn-1', 'BadAlias', 'software-factory-artifacts-BadAlias', 'pending', null, null, null, null)).toThrow(/CHECK/);
    expect(() => insert.run('conn-1', 'a--b', 'software-factory-artifacts-a--b', 'pending', null, null, null, null)).toThrow(/CHECK/);
    expect(() => insert.run('conn-1', '-lead', 'software-factory-artifacts--lead', 'pending', null, null, null, null)).toThrow(/CHECK/);

    // Ready requires non-null SHAs and null reason_code
    expect(() => insert.run('conn-1', 'arolariu', 'software-factory-artifacts-arolariu', 'ready', null, null, null, null)).toThrow(/CHECK/);
    expect(() => insert.run('conn-1', 'arolariu', 'software-factory-artifacts-arolariu', 'ready', 'EMPTY_REPOSITORY', sha('a'), sha('a'), sha('a'))).toThrow(/CHECK/);

    // Invalid SHA rejected
    expect(() => insert.run('conn-1', 'arolariu', 'software-factory-artifacts-arolariu', 'ready', null, 'short', sha('a'), sha('a'))).toThrow(/CHECK/);
  });

  it('keeps the pre-upgrade disputed head available until its affected paths can be identified', () => {
    const { store } = fixture();
    store.ensureRecord({ connectionId: 'conn-1', userId: 'alice', host: 'github.com', ownerAlias: 'arolariu' });
    store.markReady('conn-1', { lastFactoryCommitSha: sha('2'), observedHeadSha: sha('2') });
    store.markDrifted('conn-1', { reasonCode: 'EXTERNAL_COMMITS_DETECTED', observedHeadSha: sha('2') });
    const next = { lastFactoryCommitSha: sha('3'), observedHeadSha: sha('3') };
    expect(store.markReady('conn-1', next)).toMatchObject({ state: 'drifted', lastFactoryCommitSha: sha('2') });
    store.markHydrated('conn-1', sha('2'));
    expect(store.markReady('conn-1', next)).toMatchObject({ state: 'ready', lastFactoryCommitSha: sha('3') });
  });

  it('retains every disputed run through restart, partial verification and stale hydration', () => {
    const { db, store } = fixture();
    store.ensureRecord({ connectionId: 'conn-1', userId: 'alice', host: 'github.com', ownerAlias: 'arolariu' });
    store.markReady('conn-1', { lastFactoryCommitSha: sha('1'), observedHeadSha: sha('1') });
    store.markHydrated('conn-1', sha('1'));
    store.markReady('conn-1', { lastFactoryCommitSha: sha('2'), observedHeadSha: sha('2') });
    const paths = ['runs/first.json', 'runs/second.json'];
    for (const disputedRunPath of paths) {
      store.markDrifted('conn-1', { reasonCode: 'EXTERNAL_COMMITS_DETECTED', observedHeadSha: sha('2'), disputedRunPath });
    }
    const reopened = createArtifactBranchStore(db);
    const held = { state: 'drifted', reasonCode: 'EXTERNAL_COMMITS_DETECTED', lastHydratedCommitSha: sha('1') };
    expect(reopened.markReady('conn-1', { lastFactoryCommitSha: sha('3'), observedHeadSha: sha('3') })).toMatchObject(held);
    reopened.markHydrated('conn-1', sha('3'), new Set([paths[0]!]));
    reopened.markHydrated('conn-1', sha('2'), new Set(paths));
    expect(reopened.get('conn-1')).toMatchObject(held);
    expect(reopened.markHydrated('conn-1', sha('3'), new Set(paths))).toMatchObject({
      state: 'ready', reasonCode: null, lastHydratedCommitSha: sha('3'),
    });
    expect(reopened.markReady('conn-1', { lastFactoryCommitSha: sha('4'), observedHeadSha: sha('4') })?.state).toBe('ready');
  });

  it('ignores a late hydration of an older head, before and after the current head is hydrated', () => {
    const { store } = fixture();
    store.ensureRecord({ connectionId: 'conn-1', userId: 'alice', host: 'github.com', ownerAlias: 'arolariu' });
    store.markReady('conn-1', { lastFactoryCommitSha: sha('1'), observedHeadSha: sha('1') });
    store.advanceHead('conn-1', { commitSha: sha('2') });
    expect(store.markHydrated('conn-1', sha('1'))).toBeUndefined();
    expect(store.get('conn-1')?.lastHydratedCommitSha).toBeNull();
    store.markHydrated('conn-1', sha('2'));
    expect(store.markHydrated('conn-1', sha('1'))).toBeUndefined();
    expect(store.get('conn-1')?.lastHydratedCommitSha).toBe(sha('2'));
  });

  it('markHydrated persists lastHydratedCommitSha independently from lastFactoryCommitSha and validates SHAs', () => {
    const { store, clock } = fixture();
    store.ensureRecord({ connectionId: 'conn-1', userId: 'alice', host: 'github.com', ownerAlias: 'arolariu' });
    store.markReady('conn-1', {
      rootCommitSha: sha('1'),
      lastFactoryCommitSha: sha('2'),
      observedHeadSha: sha('2'),
      etag: '"etag-2"',
    });
    expect(store.get('conn-1')?.lastHydratedCommitSha).toBeNull();

    expect(store.markHydrated('conn-1', 'not-a-sha')).toBeUndefined();
    expect(store.markHydrated('missing', sha('2'))).toBeUndefined();

    clock.now = 6_000;
    const hydrated = store.markHydrated('conn-1', sha('2'));
    expect(hydrated).toMatchObject({
      connectionId: 'conn-1',
      lastFactoryCommitSha: sha('2'),
      lastHydratedCommitSha: sha('2'),
      updatedAt: 6_000,
    });

    // Advancing head leaves lastHydratedCommitSha behind until markHydrated is called again
    clock.now = 7_000;
    const advanced = store.advanceHead('conn-1', { commitSha: sha('3'), etag: '"etag-3"' });
    expect(advanced).toMatchObject({
      lastFactoryCommitSha: sha('3'),
      lastHydratedCommitSha: sha('2'),
    });
  });
});
