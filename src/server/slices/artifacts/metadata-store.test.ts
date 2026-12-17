import SQLite from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { migrate } from '../../core/persistence/migrations.js';
import { createMetadataStore } from './metadata-store.js';

const databases: SQLite.Database[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

const sha = (hexChar: string) => hexChar.repeat(40);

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
    INSERT INTO repositories (id, provider, canonical_host, provider_scope, provider_repo_id, canonical_url) VALUES
      ('repo-1', 'github', 'github.com', 'org', '101', 'https://github.com/org/repo-1'),
      ('repo-2', 'github', 'github.com', 'org', '102', 'https://github.com/org/repo-2');
    INSERT INTO repo_connections (id, repo_id, user_id, identity_id, connected_at) VALUES
      ('conn-1', 'repo-1', 'alice', 'id-alice', 1),
      ('conn-2', 'repo-2', 'bob', 'id-bob', 2);
  `);
  const clock = { now: 1_000 };
  const store = createMetadataStore(db, () => clock.now);
  return { db, clock, store };
}

describe('metadata-store', () => {
  it('upserts work items and preserves createdInFactory=true monotonically', () => {
    const { store, clock } = fixture();

    const created = store.upsertWorkItem({
      connectionId: 'conn-1',
      workItemKey: '42',
      userId: 'alice',
      repoId: 'repo-1',
      createdInFactory: true,
      origin: 'composer',
      issueUrl: 'https://github.com/org/repo-1/issues/42',
      title: 'Add metadata sync',
      createdByDeviceId: 'dev-1',
      createdByDeviceName: 'Workstation',
      draftMeta: { enhancedWithCopilot: true, visualEvidenceIncluded: false },
      attachments: [
        {
          repositoryPath: 'attachments/shot.png',
          commitSha: sha('a'),
          mimeType: 'image/png',
          displayName: 'shot.png',
        },
      ],
      remoteBlobSha: sha('b'),
    });

    expect(created).toEqual({
      connectionId: 'conn-1',
      workItemKey: '42',
      userId: 'alice',
      repoId: 'repo-1',
      createdInFactory: true,
      origin: 'composer',
      issueUrl: 'https://github.com/org/repo-1/issues/42',
      title: 'Add metadata sync',
      createdByDeviceId: 'dev-1',
      createdByDeviceName: 'Workstation',
      draftMeta: { enhancedWithCopilot: true, visualEvidenceIncluded: false },
      attachments: [
        {
          repositoryPath: 'attachments/shot.png',
          commitSha: sha('a'),
          mimeType: 'image/png',
          displayName: 'shot.png',
        },
      ],
      createdAt: 1_000,
      updatedAt: 1_000,
      remoteBlobSha: sha('b'),
    });

    // Subsequent upsert passing createdInFactory: false must NOT downgrade true -> false
    clock.now = 2_500;
    const updated = store.upsertWorkItem({
      connectionId: 'conn-1',
      workItemKey: '42',
      userId: 'alice',
      repoId: 'repo-1',
      createdInFactory: false,
      origin: 'backfill',
      issueUrl: 'https://github.com/org/repo-1/issues/42',
      title: 'Add metadata sync (renamed)',
      createdAt: 2_500,
      updatedAt: 2_500,
    });
    expect(updated.createdInFactory).toBe(true);
    expect(updated.title).toBe('Add metadata sync (renamed)');
    expect(updated.createdAt).toBe(1_000);
    expect(updated.updatedAt).toBe(2_500);
    // Omitted optional metadata preserved on update
    expect(updated.createdByDeviceId).toBe('dev-1');
    expect(updated.createdByDeviceName).toBe('Workstation');
    expect(updated.draftMeta).toEqual({ enhancedWithCopilot: true, visualEvidenceIncluded: false });
    expect(updated.attachments).toHaveLength(1);
    expect(updated.remoteBlobSha).toBe(sha('b'));

    expect(store.getWorkItem('conn-1', '42')).toEqual(updated);
    expect(store.getWorkItem('conn-1', '999')).toBeUndefined();

    // Non-factory work item starts false, can upgrade to true, and listWorkItemKeysCreatedInFactory filters correctly
    store.upsertWorkItem({
      connectionId: 'conn-1',
      workItemKey: '43',
      userId: 'alice',
      repoId: 'repo-1',
      createdInFactory: false,
      origin: 'run_piece',
      issueUrl: 'https://github.com/org/repo-1/issues/43',
      title: 'External issue',
    });
    store.upsertWorkItem({
      connectionId: 'conn-2',
      workItemKey: '10',
      userId: 'bob',
      repoId: 'repo-2',
      createdInFactory: true,
      origin: 'draft',
      issueUrl: 'https://github.com/org/repo-2/issues/10',
      title: 'Other repo issue',
    });

    expect(store.listWorkItemKeysCreatedInFactory('conn-1')).toEqual(new Set(['42']));
    expect(store.listWorkItemKeysCreatedInFactory('conn-2')).toEqual(new Set(['10']));

    // Rejects invalid work-item keys or invalid attachment paths
    expect(() => store.upsertWorkItem({
      connectionId: 'conn-1',
      workItemKey: '0',
      userId: 'alice',
      repoId: 'repo-1',
      createdInFactory: true,
      origin: 'composer',
      issueUrl: 'https://github.com/org/repo-1/issues/0',
      title: 'Invalid',
    })).toThrow(TypeError);

    expect(() => store.upsertWorkItem({
      connectionId: 'conn-1',
      workItemKey: '44',
      userId: 'alice',
      repoId: 'repo-1',
      createdInFactory: true,
      origin: 'composer',
      issueUrl: 'https://github.com/org/repo-1/issues/44',
      title: 'Bad attachment',
      attachments: [
        {
          repositoryPath: '../escape.png',
          commitSha: sha('a'),
          mimeType: 'image/png',
          displayName: 'escape.png',
        },
      ],
    })).toThrow(TypeError);

    expect(() => store.upsertWorkItem({
      connectionId: 'conn-1',
      workItemKey: '45',
      userId: 'alice',
      repoId: 'repo-1',
      createdInFactory: true,
      origin: 'composer',
      issueUrl: 'https://github.com/org/repo-1/issues/45',
      title: 'Bad remote sha',
      remoteBlobSha: 'not-a-sha',
    })).toThrow(TypeError);

    // Explicit null clears optional metadata
    const cleared = store.upsertWorkItem({
      connectionId: 'conn-1',
      workItemKey: '42',
      userId: 'alice',
      repoId: 'repo-1',
      createdInFactory: false,
      origin: 'composer',
      issueUrl: 'https://github.com/org/repo-1/issues/42',
      title: 'Cleared draft',
      draftMeta: null,
      remoteBlobSha: null,
    });
    expect(cleared.createdInFactory).toBe(true);
    expect(cleared.draftMeta).toBeNull();
    expect(cleared.remoteBlobSha).toBeNull();
  });

  it('upserts synced artifact blobs and returns a path-keyed map', () => {
    const { store, clock } = fixture();

    store.recordSyncedBlobs('conn-1', sha('1'), [
      { repositoryPath: 'work-items/42.json', blobSha: sha('a') },
      { repositoryPath: 'runs/run-1.json', blobSha: sha('b') },
    ]);

    expect(store.listSyncedBlobs('conn-1')).toEqual(new Map([
      ['work-items/42.json', {
        connectionId: 'conn-1',
        repositoryPath: 'work-items/42.json',
        blobSha: sha('a'),
        commitSha: sha('1'),
        syncedAt: 1_000,
      }],
      ['runs/run-1.json', {
        connectionId: 'conn-1',
        repositoryPath: 'runs/run-1.json',
        blobSha: sha('b'),
        commitSha: sha('1'),
        syncedAt: 1_000,
      }],
    ]));

    clock.now = 5_000;
    store.recordSyncedBlobs('conn-1', sha('2'), [
      { repositoryPath: 'work-items/42.json', blobSha: sha('c') },
    ]);

    expect(store.listSyncedBlobs('conn-1').get('work-items/42.json')).toEqual({
      connectionId: 'conn-1',
      repositoryPath: 'work-items/42.json',
      blobSha: sha('c'),
      commitSha: sha('2'),
      syncedAt: 5_000,
    });
    expect(store.listSyncedBlobs('conn-1').get('runs/run-1.json')?.blobSha).toBe(sha('b'));

    // Empty entries is a no-op; invalid commit/blob/path rejected
    store.recordSyncedBlobs('conn-1', sha('3'), []);
    expect(() => store.recordSyncedBlobs('conn-1', 'bad-sha', [
      { repositoryPath: 'work-items/42.json', blobSha: sha('a') },
    ])).toThrow(TypeError);
    expect(() => store.recordSyncedBlobs('conn-1', sha('3'), [
      { repositoryPath: 'jobs/evil.json', blobSha: sha('a') },
    ])).toThrow(TypeError);
    expect(() => store.recordSyncedBlobs('conn-1', sha('3'), [
      { repositoryPath: 'runs/run-1.json', blobSha: 'short' },
    ])).toThrow(TypeError);
  });

  it('coalesces outbox dirty marks by max(targetVersion) and min(readyAt) and completes only <= published targetVersion', () => {
    const { store, clock } = fixture();

    store.enqueueOutbox({
      connectionId: 'conn-1',
      userId: 'alice',
      entityKind: 'run',
      entityKey: 'run-1',
      repositoryPath: 'runs/run-1.json',
      targetVersion: 2,
      readyAt: 5_000,
    });
    // Earlier readyAt + higher version coalesces both
    clock.now = 1_500;
    store.enqueueOutbox({
      connectionId: 'conn-1',
      userId: 'alice',
      entityKind: 'run',
      entityKey: 'run-1',
      repositoryPath: 'runs/run-1.json',
      targetVersion: 3,
      readyAt: 2_000,
    });
    // Later readyAt + lower version must NOT regress either
    clock.now = 1_800;
    store.enqueueOutbox({
      connectionId: 'conn-1',
      userId: 'alice',
      entityKind: 'run',
      entityKey: 'run-1',
      repositoryPath: 'runs/run-1.json',
      targetVersion: 1,
      readyAt: 9_000,
    });

    // Not due yet at t=1_800
    expect(store.listDueOutbox()).toEqual([]);
    expect(store.pendingCount('conn-1')).toBe(1);

    // Due at t=2_000 with coalesced targetVersion=3 and nextAttemptAt=2_000
    clock.now = 2_000;
    const due = store.listDueOutbox();
    expect(due).toEqual([
      {
        connectionId: 'conn-1',
        userId: 'alice',
        items: [
          {
            connectionId: 'conn-1',
            entityKind: 'run',
            entityKey: 'run-1',
            userId: 'alice',
            repositoryPath: 'runs/run-1.json',
            targetVersion: 3,
            attempts: 0,
            lastErrorCode: null,
            nextAttemptAt: 2_000,
            updatedAt: 1_800,
          },
        ],
      },
    ]);

    // Add a second item at version 3 and bump run-1 concurrently to version 4 before completing version 3
    store.enqueueOutbox({
      connectionId: 'conn-1',
      userId: 'alice',
      entityKind: 'work_item',
      entityKey: '42',
      repositoryPath: 'work-items/42.json',
      targetVersion: 3,
      readyAt: 2_000,
    });
    store.enqueueOutbox({
      connectionId: 'conn-1',
      userId: 'alice',
      entityKind: 'run',
      entityKey: 'run-1',
      repositoryPath: 'runs/run-1.json',
      targetVersion: 4,
      readyAt: 2_000,
    });

    store.completeOutbox('conn-1', [
      { entityKind: 'work_item', entityKey: '42', targetVersion: 3 },
      { entityKind: 'run', entityKey: 'run-1', targetVersion: 3 },
    ]);

    // work_item 42 (v3 <= v3) is deleted; run-1 (v4 > v3) remains queued!
    expect(store.pendingCount('conn-1')).toBe(1);
    const remaining = store.listDueOutbox();
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.items.map((item) => [item.entityKind, item.entityKey, item.targetVersion])).toEqual([
      ['run', 'run-1', 4],
    ]);

    // Completing v4 clears it
    store.completeOutbox('conn-1', [{ entityKind: 'run', entityKey: 'run-1', targetVersion: 4 }]);
    expect(store.pendingCount('conn-1')).toBe(0);
    expect(store.listDueOutbox()).toEqual([]);
  });

  it('supports limitConnections, deferOutbox backoff, cancelOutbox, and outbox validation', () => {
    const { store, clock } = fixture();

    store.enqueueOutbox({
      connectionId: 'conn-2',
      userId: 'bob',
      entityKind: 'work_item',
      entityKey: '9',
      repositoryPath: 'work-items/9.json',
      targetVersion: 1,
      readyAt: 500,
    });
    store.enqueueOutbox({
      connectionId: 'conn-1',
      userId: 'alice',
      entityKind: 'work_item',
      entityKey: '42',
      repositoryPath: 'work-items/42.json',
      targetVersion: 1,
      readyAt: 800,
    });
    store.enqueueOutbox({
      connectionId: 'conn-2',
      userId: 'bob',
      entityKind: 'run',
      entityKey: 'run-b',
      repositoryPath: 'runs/run-b.json',
      targetVersion: 1,
      readyAt: 900,
    });

    clock.now = 1_000;
    // Earliest connection (conn-2) is returned with ALL its due items when limitConnections=1
    const limited = store.listDueOutbox(1);
    expect(limited).toHaveLength(1);
    expect(limited[0]!.connectionId).toBe('conn-2');
    expect(limited[0]!.userId).toBe('bob');
    expect(limited[0]!.items).toHaveLength(2);
    expect(store.listDueOutbox(0)).toEqual([]);

    // Deferring increments attempts, records error code, and pushes nextAttemptAt into the future
    clock.now = 1_200;
    store.deferOutbox('conn-2', [{ entityKind: 'work_item', entityKey: '9' }], 'BRANCH_DRIFTED', 10_000);
    expect(store.pendingCount('conn-2')).toBe(2);
    expect(store.listDueOutbox().find((g) => g.connectionId === 'conn-2')?.items.map((i) => i.entityKey))
      .toEqual(['run-b']);

    clock.now = 10_000;
    const retried = store.listDueOutbox().find((g) => g.connectionId === 'conn-2')?.items
      .find((i) => i.entityKey === '9');
    expect(retried).toMatchObject({
      attempts: 1,
      lastErrorCode: 'BRANCH_DRIFTED',
      nextAttemptAt: 10_000,
      updatedAt: 1_200,
    });

    // Cancelling removes the row immediately; empty batches are safe no-ops
    store.cancelOutbox('conn-2', 'work_item', '9');
    expect(store.pendingCount('conn-2')).toBe(1);
    store.completeOutbox('conn-2', []);
    store.deferOutbox('conn-2', [], 'IGNORED', 20_000);
    expect(store.pendingCount('conn-2')).toBe(1);

    // Default readyAt uses store clock
    clock.now = 12_000;
    store.enqueueOutbox({
      connectionId: 'conn-1',
      userId: 'alice',
      entityKind: 'run',
      entityKey: 'run-immediate',
      repositoryPath: 'runs/run-immediate.json',
      targetVersion: 1,
    });
    expect(store.listDueOutbox().find((g) => g.connectionId === 'conn-1')?.items.some((i) => i.entityKey === 'run-immediate'))
      .toBe(true);

    // Rejects mismatched repositoryPath or invalid targetVersion
    expect(() => store.enqueueOutbox({
      connectionId: 'conn-1',
      userId: 'alice',
      entityKind: 'work_item',
      entityKey: '42',
      repositoryPath: 'runs/42.json',
      targetVersion: 1,
    })).toThrow(TypeError);
    expect(() => store.enqueueOutbox({
      connectionId: 'conn-1',
      userId: 'alice',
      entityKind: 'run',
      entityKey: 'run-1',
      repositoryPath: 'runs/run-1.json',
      targetVersion: 0,
    })).toThrow(TypeError);
  });
});
