import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import SQLite from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { migrate } from '../persistence/migrations.js';
import { openDatabase } from '../persistence/open.js';
import { createIssueDraftStore } from './issue-drafts.js';

const alice = { id: 'alice' };
const bob = { id: 'bob' };
const sha = (character: string) => character.repeat(40);
const databases: SQLite.Database[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) {
    if (db.open) db.close();
  }
});

function seedConnections(db: SQLite.Database) {
  db.exec(`
    INSERT INTO users VALUES ('alice'), ('bob');
    INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES
      ('id-alice','alice','github','portal:github.com','1'),
      ('id-bob','bob','github','portal:github.com','2');
    INSERT INTO repositories (id,provider,canonical_host,provider_scope,provider_repo_id,canonical_url) VALUES
      ('repo-1','github','github.com','org','1','https://github.com/org/repo-1'),
      ('repo-2','github','github.com','org','2','https://github.com/org/repo-2'),
      ('repo-3','github','github.com','org','3','https://github.com/org/repo-3');
    INSERT INTO repo_connections (id,repo_id,user_id,identity_id,connected_at) VALUES
      ('conn-1','repo-1','alice','id-alice',1),
      ('conn-2','repo-2','alice','id-alice',2),
      ('conn-bob','repo-3','bob','id-bob',3);
  `);
}

function seedBatch(
  db: SQLite.Database,
  batchId: string,
  options: { userId?: string; connectionId?: string; state?: 'active' | 'publishing' | 'published' | 'abandoned' } = {},
) {
  const state = options.state ?? 'active';
  db.prepare(`
    INSERT INTO attachment_batches
      (user_id,connection_id,batch_id,state,issue_url,created_at,updated_at)
      VALUES (?,?,?,?,?,1,1)
  `).run(
    options.userId ?? 'alice',
    options.connectionId ?? 'conn-1',
    batchId,
    state,
    state === 'published' ? 'https://github.com/org/repo/issues/1' : null,
  );
}

function seedReceipt(
  db: SQLite.Database,
  id: string,
  options: {
    userId?: string;
    connectionId?: string;
    batchId?: string;
    state?: 'reserved' | 'confirmed';
  } = {},
) {
  const userId = options.userId ?? 'alice';
  const connectionId = options.connectionId ?? 'conn-1';
  const batchId = options.batchId ?? 'batch-1';
  const state = options.state ?? 'confirmed';
  const path = `attachments/11111111-1111-4111-8111-${id.padStart(12, '0').slice(-12)}.png`;
  db.prepare(`
    INSERT INTO artifact_effects (
      id,user_id,connection_id,scope_id,namespace,operation,request_id,branch_name,repository_path,
      display_name,mime_type,size_bytes,content_digest,host,reference_url,blob_sha,commit_sha,
      attempts,state,evidence_kind,evidence_provider_ref,evidence_path,evidence_blob_sha,
      evidence_commit_sha,evidence_observed_at,reserved_at,updated_at
    ) VALUES (?,?,?,?,?,'put_artifact',?,'software-factory-artifacts-owner',?,
      'screen.png','image/png',64,?,'github.com',NULL,?,?,?,?,?,?,?,?,?,? ,1,1)
  `).run(
    id,
    userId,
    connectionId,
    batchId,
    'attachments',
    `request-${id}`,
    path,
    'd'.repeat(64),
    state === 'confirmed' ? sha('a') : null,
    state === 'confirmed' ? sha('b') : null,
    state === 'confirmed' ? 1 : 0,
    state,
    state === 'confirmed' ? 'path_confirmed' : null,
    state === 'confirmed' ? 'git:org/repo' : null,
    state === 'confirmed' ? path : null,
    state === 'confirmed' ? sha('a') : null,
    state === 'confirmed' ? sha('b') : null,
    state === 'confirmed' ? 1 : null,
  );
}

function fixture() {
  const db = new SQLite(':memory:');
  databases.push(db);
  db.pragma('foreign_keys = ON');
  migrate(db);
  seedConnections(db);
  const clock = { now: 1_000 };
  return { db, clock, store: createIssueDraftStore(db, () => clock.now) };
}

describe('issue draft store', () => {
  it('replaces one exact snapshot, preserves createdAt, and removes an empty save with batch cleanup', () => {
    const { db, clock, store } = fixture();
    seedBatch(db, 'batch-1');
    seedBatch(db, 'batch-2');
    seedReceipt(db, 'receipt-1');
    seedReceipt(db, 'receipt-2');
    seedReceipt(db, 'receipt-3', { batchId: 'batch-2' });

    const first = store.upsert(alice, 'conn-1', {
      title: '  Draft title  ',
      body: 'Body\n\n![screen](attachment-url)',
      labels: ['bug', 'accessibility'],
      prompt: 'Make the issue concise.',
      attachmentBatchId: 'batch-1',
      attachmentReceiptIds: ['receipt-2', 'receipt-1'],
    });
    expect(first).toEqual({
      userId: 'alice',
      connectionId: 'conn-1',
      title: '  Draft title  ',
      body: 'Body\n\n![screen](attachment-url)',
      labels: ['bug', 'accessibility'],
      prompt: 'Make the issue concise.',
      attachmentBatchId: 'batch-1',
      attachmentReceiptIds: ['receipt-2', 'receipt-1'],
      createdAt: 1_000,
      updatedAt: 1_000,
    });

    clock.now = 2_000;
    const replacement = store.upsert(alice, 'conn-1', {
      title: 'Replacement',
      body: '',
      labels: ['enhancement'],
      prompt: null,
      attachmentBatchId: 'batch-2',
      attachmentReceiptIds: ['receipt-3'],
    });
    expect(replacement).toMatchObject({
      title: 'Replacement',
      body: '',
      labels: ['enhancement'],
      prompt: null,
      attachmentBatchId: 'batch-2',
      attachmentReceiptIds: ['receipt-3'],
      createdAt: 1_000,
      updatedAt: 2_000,
    });
    expect(db.prepare("SELECT state, updated_at FROM attachment_batches WHERE batch_id = 'batch-1'").get())
      .toEqual({ state: 'abandoned', updated_at: 2_000 });
    expect(db.prepare("SELECT count(*) AS count FROM issue_composer_drafts WHERE user_id = 'alice'")
      .get()).toEqual({ count: 1 });

    clock.now = 3_000;
    expect(store.upsert(alice, 'conn-1', {
      title: ' ',
      body: '\n',
      labels: [],
      prompt: ' ',
      attachmentBatchId: null,
      attachmentReceiptIds: [],
    })).toBeUndefined();
    expect(store.get(alice, 'conn-1')).toBeUndefined();
    expect(db.prepare("SELECT state, updated_at FROM attachment_batches WHERE batch_id = 'batch-2'").get())
      .toEqual({ state: 'abandoned', updated_at: 3_000 });
  });

  it('isolates owners and connections and never exposes another owner through get, upsert, or delete', () => {
    const { db, store } = fixture();
    const aliceDraft = store.upsert(alice, 'conn-1', { title: 'Alice only' });
    expect(aliceDraft).toBeDefined();

    expect(store.get(bob, 'conn-1')).toBeUndefined();
    expect(store.delete(bob, 'conn-1')).toBe(false);
    expect(() => store.upsert(bob, 'conn-1', { title: 'Foreign write' }))
      .toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));
    expect(store.get(alice, 'conn-1')).toEqual(aliceDraft);
    expect(store.get(alice, 'conn-2')).toBeUndefined();

    store.upsert(alice, 'conn-2', { title: 'Second connection' });
    expect(db.prepare("SELECT count(*) AS count FROM issue_composer_drafts WHERE user_id = 'alice'")
      .get()).toEqual({ count: 2 });

    db.exec("UPDATE repo_connections SET retired_at = 2 WHERE id = 'conn-2'");
    expect(store.get(alice, 'conn-2')).toBeUndefined();
  });

  it('accepts only an owned active batch and ordered confirmed receipts from that exact batch', () => {
    const { db, store } = fixture();
    seedBatch(db, 'batch-1');
    seedBatch(db, 'batch-other', { connectionId: 'conn-2' });
    seedBatch(db, 'batch-bob', { userId: 'bob', connectionId: 'conn-bob' });
    seedBatch(db, 'batch-ended', { state: 'abandoned' });
    seedReceipt(db, 'receipt-1');
    seedReceipt(db, 'receipt-other', { connectionId: 'conn-2', batchId: 'batch-other' });
    seedReceipt(db, 'receipt-bob', { userId: 'bob', connectionId: 'conn-bob', batchId: 'batch-bob' });
    seedReceipt(db, 'receipt-unconfirmed', { state: 'reserved' });

    expect(store.upsert(alice, 'conn-1', {
      title: 'Valid',
      attachmentBatchId: 'batch-1',
      attachmentReceiptIds: ['receipt-1'],
    })).toMatchObject({ attachmentReceiptIds: ['receipt-1'] });

    const invalidInputs = [
      { attachmentBatchId: 'missing' },
      { attachmentBatchId: 'batch-ended' },
      { attachmentBatchId: 'batch-bob' },
      { attachmentReceiptIds: ['receipt-1'] },
      { attachmentBatchId: 'batch-1', attachmentReceiptIds: ['receipt-other'] },
      { attachmentBatchId: 'batch-1', attachmentReceiptIds: ['receipt-bob'] },
      { attachmentBatchId: 'batch-1', attachmentReceiptIds: ['receipt-unconfirmed'] },
      { attachmentBatchId: 'batch-1', attachmentReceiptIds: ['receipt-1', 'receipt-1'] },
    ];
    for (const input of invalidInputs) {
      expect(() => store.upsert(alice, 'conn-1', { title: 'Invalid', ...input }))
        .toThrow(expect.objectContaining({ code: 'INVALID_REQUEST' }));
    }
    expect(store.get(alice, 'conn-1')).toMatchObject({
      title: 'Valid',
      attachmentReceiptIds: ['receipt-1'],
    });
  });

  it('rejects receipt-only input without changing the current draft or active batch', () => {
    const { db, clock, store } = fixture();
    seedBatch(db, 'batch-1');
    seedReceipt(db, 'receipt-1');
    const saved = store.upsert(alice, 'conn-1', {
      title: 'Keep this draft',
      attachmentBatchId: 'batch-1',
      attachmentReceiptIds: ['receipt-1'],
    });

    clock.now = 2_000;
    expect(() => store.upsert(alice, 'conn-1', {
      attachmentReceiptIds: ['receipt-1'],
    })).toThrow(expect.objectContaining({ code: 'INVALID_REQUEST' }));
    expect(store.get(alice, 'conn-1')).toEqual(saved);
    expect(db.prepare("SELECT state, updated_at FROM attachment_batches WHERE batch_id = 'batch-1'").get())
      .toEqual({ state: 'active', updated_at: 1 });
  });

  it('deletes the row and abandons only the still-active referenced batch', () => {
    const { db, clock, store } = fixture();
    seedBatch(db, 'batch-active');
    seedBatch(db, 'batch-published', { connectionId: 'conn-2' });
    seedBatch(db, 'batch-abandoned', { userId: 'bob', connectionId: 'conn-bob' });

    store.upsert(alice, 'conn-1', { title: 'Active', attachmentBatchId: 'batch-active' });
    store.upsert(alice, 'conn-2', { title: 'Published', attachmentBatchId: 'batch-published' });
    store.upsert(bob, 'conn-bob', { title: 'Abandoned', attachmentBatchId: 'batch-abandoned' });
    db.exec(`
      UPDATE attachment_batches
        SET state = 'published', issue_url = 'https://github.com/org/repo/issues/2'
        WHERE batch_id = 'batch-published';
      UPDATE attachment_batches SET state = 'abandoned' WHERE batch_id = 'batch-abandoned';
    `);

    clock.now = 5_000;
    expect(store.delete(alice, 'conn-1')).toBe(true);
    expect(store.delete(alice, 'conn-2')).toBe(true);
    expect(store.delete(bob, 'conn-bob')).toBe(true);
    expect(store.delete(alice, 'conn-1')).toBe(false);
    expect(db.prepare(`
      SELECT batch_id, state, updated_at FROM attachment_batches
      ORDER BY batch_id
    `).all()).toEqual([
      { batch_id: 'batch-abandoned', state: 'abandoned', updated_at: 1 },
      { batch_id: 'batch-active', state: 'abandoned', updated_at: 5_000 },
      {
        batch_id: 'batch-published',
        state: 'published',
        updated_at: 1,
      },
    ]);
  });

  it('stores only reference fields and survives database and store recreation', () => {
    const directory = mkdtempSync(join(tmpdir(), 'issue-draft-durability-'));
    const path = join(directory, 'factory.sqlite');
    let db: SQLite.Database | undefined;
    try {
      db = openDatabase(path);
      databases.push(db);
      migrate(db);
      seedConnections(db);
      seedBatch(db, 'batch-1');
      seedReceipt(db, 'receipt-1');
      const store = createIssueDraftStore(db, () => 10_000);
      const saved = store.upsert(alice, 'conn-1', {
        title: 'Durable',
        body: 'Body',
        labels: ['bug'],
        prompt: 'Prompt',
        attachmentBatchId: 'batch-1',
        attachmentReceiptIds: ['receipt-1'],
        contentBase64: 'iVBORw0KGgo=',
      } as Parameters<typeof store.upsert>[2]);

      const columns = db.prepare("SELECT name FROM pragma_table_info('issue_composer_drafts') ORDER BY cid")
        .all() as Array<{ name: string }>;
      expect(columns.map(({ name }) => name)).toEqual([
        'user_id',
        'connection_id',
        'title',
        'body',
        'labels_json',
        'prompt',
        'attachment_batch_id',
        'attachment_receipt_ids_json',
        'created_at',
        'updated_at',
      ]);
      expect(db.prepare("SELECT * FROM issue_composer_drafts").get())
        .not.toHaveProperty('contentBase64');

      db.close();
      db = openDatabase(path);
      databases.push(db);
      migrate(db);
      const reopened = createIssueDraftStore(db, () => 20_000);
      expect(reopened.get(alice, 'conn-1')).toEqual(saved);
    } finally {
      if (db?.open) db.close();
      rmSync(directory, { recursive: true });
    }
  });
});
