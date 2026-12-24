import type SQLite from 'better-sqlite3';
import {
  assertArtifactPath,
  runSnapshotPath,
  workItemMetadataPath,
} from '../../../shared/slices/artifacts/manifest.js';
import { GIT_SHA_40_64_PATTERN } from './constants.js';
import type {
  DueOutboxGroup,
  MetadataEntityKind,
  MetadataOutboxItem,
  MetadataStore,
  SyncedBlobRecord,
  WorkItemAttachmentMeta,
  WorkItemDraftMeta,
  WorkItemMetadataOrigin,
  WorkItemMetadataRecord,
} from './types.js';

export type {
  DueOutboxGroup,
  MetadataEntityKind,
  MetadataOutboxItem,
  MetadataStore,
  SyncedBlobRecord,
  WorkItemAttachmentMeta,
  WorkItemDraftMeta,
  WorkItemMetadataOrigin,
  WorkItemMetadataRecord,
};

type WorkItemRow = {
  connection_id: string;
  work_item_key: string;
  user_id: string;
  repo_id: string;
  created_in_factory: number;
  origin: WorkItemMetadataOrigin;
  issue_url: string;
  title: string;
  created_by_device_id: string | null;
  created_by_device_name: string | null;
  created_at: number;
  updated_at: number;
  remote_blob_sha: string | null;
  draft_enhanced_with_copilot: number | null;
  draft_visual_evidence_included: number | null;
};

type SyncedBlobRow = {
  connection_id: string;
  repository_path: string;
  blob_sha: string;
  commit_sha: string;
  synced_at: number;
};

type OutboxRow = {
  connection_id: string;
  entity_kind: MetadataEntityKind;
  entity_key: string;
  user_id: string;
  repository_path: string;
  target_version: number;
  attempts: number;
  last_error_code: string | null;
  next_attempt_at: number;
  updated_at: number;
};

const assertSha = (value: string, label: string): void => {
  if (!GIT_SHA_40_64_PATTERN.test(value)) {
    throw new TypeError(`Invalid ${label}: expected 40-64 lowercase hex characters.`);
  }
};

const assertMetadataPath = (repositoryPath: string): void => {
  if (repositoryPath.startsWith('work-items/')) {
    assertArtifactPath('work-items', repositoryPath);
    return;
  }
  if (repositoryPath.startsWith('runs/')) {
    assertArtifactPath('runs', repositoryPath);
    return;
  }
  throw new TypeError(`Unsupported metadata artifact path: "${repositoryPath}".`);
};

const toDraftMeta = (row: WorkItemRow): WorkItemDraftMeta | null => row.draft_enhanced_with_copilot === null ? null : {
  enhancedWithCopilot: row.draft_enhanced_with_copilot === 1,
  visualEvidenceIncluded: row.draft_visual_evidence_included === 1,
};

const toWorkItemRecord = (row: WorkItemRow, attachments: WorkItemAttachmentMeta[]): WorkItemMetadataRecord => ({
  connectionId: row.connection_id,
  workItemKey: row.work_item_key,
  userId: row.user_id,
  repoId: row.repo_id,
  createdInFactory: row.created_in_factory === 1,
  origin: row.origin,
  issueUrl: row.issue_url,
  title: row.title,
  createdByDeviceId: row.created_by_device_id,
  createdByDeviceName: row.created_by_device_name,
  draftMeta: toDraftMeta(row),
  attachments,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  remoteBlobSha: row.remote_blob_sha,
});

const toSyncedBlobRecord = (row: SyncedBlobRow): SyncedBlobRecord => ({
  connectionId: row.connection_id,
  repositoryPath: row.repository_path,
  blobSha: row.blob_sha,
  commitSha: row.commit_sha,
  syncedAt: row.synced_at,
});

const toOutboxItem = (row: OutboxRow): MetadataOutboxItem => ({
  connectionId: row.connection_id,
  entityKind: row.entity_kind,
  entityKey: row.entity_key,
  userId: row.user_id,
  repositoryPath: row.repository_path,
  targetVersion: row.target_version,
  attempts: row.attempts,
  lastErrorCode: row.last_error_code,
  nextAttemptAt: row.next_attempt_at,
  updatedAt: row.updated_at,
});

/** Creates the SQLite persistence store owning `work_item_metadata`, `work_item_attachments`, `synced_artifact_blobs`, and `artifact_metadata_outbox`. */
export function createMetadataStore(db: SQLite.Database, now: () => number = Date.now): MetadataStore {
  const upsertWorkItemStmt = db.prepare<[
    string, string, string, string, number, WorkItemMetadataOrigin, string, string,
    string | null, string | null, number, number, string | null, number | null, number | null,
    number, number, number, number, number,
  ], WorkItemRow>(
    `INSERT INTO work_item_metadata (
      connection_id, work_item_key, user_id, repo_id, created_in_factory, origin, issue_url, title,
      created_by_device_id, created_by_device_name,
      created_at, updated_at, remote_blob_sha, draft_enhanced_with_copilot, draft_visual_evidence_included
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(connection_id, work_item_key) DO UPDATE SET
      user_id = excluded.user_id,
      repo_id = excluded.repo_id,
      created_in_factory = MAX(work_item_metadata.created_in_factory, excluded.created_in_factory),
      origin = excluded.origin,
      issue_url = excluded.issue_url,
      title = excluded.title,
      created_by_device_id = CASE WHEN ? = 1 THEN excluded.created_by_device_id ELSE work_item_metadata.created_by_device_id END,
      created_by_device_name = CASE WHEN ? = 1 THEN excluded.created_by_device_name ELSE work_item_metadata.created_by_device_name END,
      draft_enhanced_with_copilot = CASE WHEN ? = 1
        THEN excluded.draft_enhanced_with_copilot ELSE work_item_metadata.draft_enhanced_with_copilot END,
      draft_visual_evidence_included = CASE WHEN ? = 1
        THEN excluded.draft_visual_evidence_included ELSE work_item_metadata.draft_visual_evidence_included END,
      created_at = MIN(work_item_metadata.created_at, excluded.created_at),
      updated_at = MAX(work_item_metadata.updated_at, excluded.updated_at),
      remote_blob_sha = CASE WHEN ? = 1 THEN excluded.remote_blob_sha ELSE work_item_metadata.remote_blob_sha END
    RETURNING *`,
  );

  const attachmentsOfStmt = db.prepare<[string, string], WorkItemAttachmentMeta>(
    `SELECT repository_path AS repositoryPath, commit_sha AS commitSha, mime_type AS mimeType, display_name AS displayName
    FROM work_item_attachments WHERE connection_id = ? AND work_item_key = ? ORDER BY ordinal`,
  );
  const deleteAttachmentsStmt = db.prepare<[string, string]>(
    'DELETE FROM work_item_attachments WHERE connection_id = ? AND work_item_key = ?',
  );
  const insertAttachmentStmt = db.prepare<[string, string, number, string, string, string, string]>(
    `INSERT INTO work_item_attachments (
      connection_id, work_item_key, ordinal, repository_path, commit_sha, mime_type, display_name
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const withAttachments = (row: WorkItemRow) => toWorkItemRecord(row, attachmentsOfStmt.all(row.connection_id, row.work_item_key));

  const getWorkItemStmt = db.prepare<[string, string], WorkItemRow>(
    'SELECT * FROM work_item_metadata WHERE connection_id = ? AND work_item_key = ?',
  );

  const newestWorkItemStmt = db.prepare<[string], WorkItemRow>(
    'SELECT * FROM work_item_metadata WHERE connection_id = ? ORDER BY created_at DESC, work_item_key LIMIT 1',
  );

  const updateWorkItemRemoteBlobShaStmt = db.prepare<[string, string, string, number]>(
    `UPDATE work_item_metadata
    SET remote_blob_sha = ?
    WHERE connection_id = ?
      AND work_item_key = ?
      AND updated_at <= ?`,
  );

  const listFactoryKeysStmt = db.prepare<[string], { work_item_key: string }>(
    'SELECT work_item_key FROM work_item_metadata WHERE connection_id = ? AND created_in_factory = 1',
  );

  const listSyncedBlobsStmt = db.prepare<[string], SyncedBlobRow>(
    'SELECT * FROM synced_artifact_blobs WHERE connection_id = ? ORDER BY repository_path ASC',
  );

  const upsertSyncedBlobStmt = db.prepare<[string, string, string, string, number]>(
    `INSERT INTO synced_artifact_blobs (connection_id, repository_path, blob_sha, commit_sha, synced_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(connection_id, repository_path) DO UPDATE SET
      blob_sha = excluded.blob_sha,
      commit_sha = excluded.commit_sha,
      synced_at = excluded.synced_at`,
  );

  const enqueueOutboxStmt = db.prepare<[
    string, MetadataEntityKind, string, string, string, number, number, number,
  ]>(
    `INSERT INTO artifact_metadata_outbox (
      connection_id, entity_kind, entity_key, user_id, repository_path,
      target_version, attempts, last_error_code, next_attempt_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)
    ON CONFLICT(connection_id, entity_kind, entity_key) DO UPDATE SET
      user_id = excluded.user_id,
      repository_path = excluded.repository_path,
      target_version = MAX(artifact_metadata_outbox.target_version, excluded.target_version),
      next_attempt_at = MIN(artifact_metadata_outbox.next_attempt_at, excluded.next_attempt_at),
      updated_at = excluded.updated_at`,
  );

  const listDueOutboxStmt = db.prepare<[number, number, number], OutboxRow>(
    `WITH due_connections AS (
      SELECT connection_id, MIN(next_attempt_at) AS first_due
      FROM artifact_metadata_outbox
      WHERE next_attempt_at <= ?
      GROUP BY connection_id
      ORDER BY first_due ASC, connection_id ASC
      LIMIT ?
    )
    SELECT o.*
    FROM artifact_metadata_outbox o
    JOIN due_connections dc ON dc.connection_id = o.connection_id
    WHERE o.next_attempt_at <= ?
    ORDER BY dc.first_due ASC, o.connection_id ASC, o.next_attempt_at ASC, o.entity_kind ASC, o.entity_key ASC`,
  );

  const completeOutboxStmt = db.prepare<[string, MetadataEntityKind, string, number]>(
    `DELETE FROM artifact_metadata_outbox
    WHERE connection_id = ?
      AND entity_kind = ?
      AND entity_key = ?
      AND target_version <= ?`,
  );

  const cancelOutboxStmt = db.prepare<[string, MetadataEntityKind, string]>(
    `DELETE FROM artifact_metadata_outbox
    WHERE connection_id = ? AND entity_kind = ? AND entity_key = ?`,
  );

  const deferOutboxStmt = db.prepare<[string, number, number, string, MetadataEntityKind, string]>(
    `UPDATE artifact_metadata_outbox
    SET attempts = attempts + 1,
        last_error_code = ?,
        next_attempt_at = ?,
        updated_at = ?
    WHERE connection_id = ? AND entity_kind = ? AND entity_key = ?`,
  );

  const pendingCountStmt = db.prepare<[string], { count: number }>(
    'SELECT COUNT(*) AS count FROM artifact_metadata_outbox WHERE connection_id = ?',
  );

  const upsertWorkItemTx = db.transaction((
    input: Parameters<MetadataStore['upsertWorkItem']>[0],
    createdAt: number,
    updatedAt: number,
  ) => {
    const { connectionId, workItemKey, draftMeta, attachments } = input;
    const row = upsertWorkItemStmt.get(
      connectionId,
      workItemKey,
      input.userId,
      input.repoId,
      input.createdInFactory ? 1 : 0,
      input.origin,
      input.issueUrl,
      input.title,
      input.createdByDeviceId ?? null,
      input.createdByDeviceName ?? null,
      createdAt,
      updatedAt,
      input.remoteBlobSha ?? null,
      draftMeta ? Number(draftMeta.enhancedWithCopilot) : null,
      draftMeta ? Number(draftMeta.visualEvidenceIncluded) : null,
      input.createdByDeviceId !== undefined ? 1 : 0,
      input.createdByDeviceName !== undefined ? 1 : 0,
      draftMeta !== undefined ? 1 : 0,
      draftMeta !== undefined ? 1 : 0,
      input.remoteBlobSha !== undefined ? 1 : 0,
    )!;
    if (attachments !== undefined) {
      deleteAttachmentsStmt.run(connectionId, workItemKey);
      attachments.forEach((attachment, index) => insertAttachmentStmt.run(
        connectionId, workItemKey, index + 1,
        attachment.repositoryPath, attachment.commitSha, attachment.mimeType, attachment.displayName,
      ));
    }
    return withAttachments(row);
  }).immediate;

  const recordSyncedBlobsTx = db.transaction((
    connectionId: string,
    commitSha: string,
    entries: Array<{ repositoryPath: string; blobSha: string }>,
  ) => {
    const at = now();
    for (const entry of entries) {
      upsertSyncedBlobStmt.run(connectionId, entry.repositoryPath, entry.blobSha, commitSha, at);
    }
  }).immediate;

  const completeOutboxTx = db.transaction((
    connectionId: string,
    published: Array<{ entityKind: MetadataEntityKind; entityKey: string; targetVersion: number }>,
  ) => {
    for (const item of published) {
      completeOutboxStmt.run(connectionId, item.entityKind, item.entityKey, item.targetVersion);
    }
  }).immediate;

  const deferOutboxTx = db.transaction((
    connectionId: string,
    keys: Array<{ entityKind: MetadataEntityKind; entityKey: string }>,
    errorCode: string,
    nextAttemptAt: number,
  ) => {
    const at = now();
    for (const key of keys) {
      deferOutboxStmt.run(errorCode, nextAttemptAt, at, connectionId, key.entityKind, key.entityKey);
    }
  }).immediate;

  return {
    upsertWorkItem(input) {
      workItemMetadataPath(input.workItemKey);
      if (input.remoteBlobSha !== undefined && input.remoteBlobSha !== null) {
        assertSha(input.remoteBlobSha, 'remoteBlobSha');
      }
      if (input.attachments !== undefined) {
        for (const attachment of input.attachments) {
          assertArtifactPath('attachments', attachment.repositoryPath);
          assertSha(attachment.commitSha, 'attachment.commitSha');
        }
      }
      const at = now();
      return upsertWorkItemTx(input, input.createdAt ?? at, input.updatedAt ?? at);
    },

    updateWorkItemRemoteBlobSha(connectionId, workItemKey, remoteBlobSha, maxUpdatedAt) {
      workItemMetadataPath(workItemKey);
      assertSha(remoteBlobSha, 'remoteBlobSha');
      return updateWorkItemRemoteBlobShaStmt.run(remoteBlobSha, connectionId, workItemKey, maxUpdatedAt).changes > 0;
    },

    getWorkItem(connectionId, workItemKey) {
      const row = getWorkItemStmt.get(connectionId, workItemKey);
      return row && withAttachments(row);
    },

    newestWorkItem(connectionId) {
      const row = newestWorkItemStmt.get(connectionId);
      return row && withAttachments(row);
    },

    listWorkItemKeysCreatedInFactory(connectionId) {
      return new Set(listFactoryKeysStmt.all(connectionId).map((row) => row.work_item_key));
    },

    listSyncedBlobs(connectionId) {
      const map = new Map<string, SyncedBlobRecord>();
      for (const row of listSyncedBlobsStmt.all(connectionId)) {
        map.set(row.repository_path, toSyncedBlobRecord(row));
      }
      return map;
    },

    recordSyncedBlobs(connectionId, commitSha, entries) {
      assertSha(commitSha, 'commitSha');
      if (entries.length === 0) return;
      for (const entry of entries) {
        assertMetadataPath(entry.repositoryPath);
        assertSha(entry.blobSha, 'blobSha');
      }
      recordSyncedBlobsTx(connectionId, commitSha, entries);
    },

    enqueueOutbox(input) {
      const expectedPath = input.entityKind === 'work_item'
        ? workItemMetadataPath(input.entityKey)
        : runSnapshotPath(input.entityKey);
      if (input.repositoryPath !== expectedPath) {
        throw new TypeError(`Outbox repositoryPath "${input.repositoryPath}" must equal "${expectedPath}".`);
      }
      if (!Number.isInteger(input.targetVersion) || input.targetVersion < 1) {
        throw new TypeError('Outbox targetVersion must be a positive integer.');
      }
      const at = now();
      enqueueOutboxStmt.run(
        input.connectionId,
        input.entityKind,
        input.entityKey,
        input.userId,
        input.repositoryPath,
        input.targetVersion,
        input.readyAt ?? at,
        at,
      );
    },

    listDueOutbox(limitConnections) {
      if (limitConnections !== undefined && limitConnections <= 0) return [];
      const limit = limitConnections === undefined ? -1 : Math.floor(limitConnections);
      const at = now();
      const rows = listDueOutboxStmt.all(at, limit, at);
      const groups: DueOutboxGroup[] = [];
      const byConnection = new Map<string, DueOutboxGroup>();
      for (const row of rows) {
        let group = byConnection.get(row.connection_id);
        if (!group) {
          group = { connectionId: row.connection_id, userId: row.user_id, items: [] };
          byConnection.set(row.connection_id, group);
          groups.push(group);
        }
        group.items.push(toOutboxItem(row));
      }
      return groups;
    },

    completeOutbox(connectionId, published) {
      if (published.length === 0) return;
      completeOutboxTx(connectionId, published);
    },

    cancelOutbox(connectionId, entityKind, entityKey) {
      cancelOutboxStmt.run(connectionId, entityKind, entityKey);
    },

    deferOutbox(connectionId, keys, errorCode, nextAttemptAt) {
      if (keys.length === 0) return;
      deferOutboxTx(connectionId, keys, errorCode, nextAttemptAt);
    },

    pendingCount(connectionId) {
      return pendingCountStmt.get(connectionId)!.count;
    },
  };
}
