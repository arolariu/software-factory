import { randomUUID } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import {
  ATTACHMENT_BRANCH, createAttachmentPath, sanitizeAttachmentDisplayName, type AttachmentMimeType,
} from '../../shared/attachments.js';

export type AttachmentEffectState = 'reserved' | 'in_flight' | 'confirmed' | 'uncertain' | 'failed' | 'abandoned';
export type AttachmentEvidenceKind = 'path_confirmed' | 'path_absent' | 'provider_unavailable';

export type AttachmentEvidence = {
  kind: AttachmentEvidenceKind;
  providerRef: string | null;
  path: string | null;
  blobSha: string | null;
  commitSha: string | null;
  observedAt: number;
};

export type NewAttachmentEffect = {
  userId: string;
  connectionId: string;
  uploadBatchId: string;
  requestId: string;
  displayName: string;
  mimeType: AttachmentMimeType;
  sizeBytes: number;
  contentDigest: string;
  host: string;
  issueUrl: string | null;
};

export type AttachmentEffect = NewAttachmentEffect & {
  id: string;
  kind: 'upload_attachment';
  branch: string;
  repositoryPath: string;
  blobSha: string | null;
  commitSha: string | null;
  attempts: number;
  state: AttachmentEffectState;
  evidence: AttachmentEvidence | null;
  reservedAt: number;
  updatedAt: number;
};

export interface AttachmentEffectStore {
  reserve(input: NewAttachmentEffect): AttachmentEffect;
  get(id: string): AttachmentEffect | undefined;
  begin(id: string): AttachmentEffect | undefined;
  confirm(id: string, evidence: AttachmentEvidence): AttachmentEffect | undefined;
  uncertain(id: string, evidence: AttachmentEvidence): AttachmentEffect | undefined;
  fail(id: string, evidence: AttachmentEvidence): AttachmentEffect | undefined;
  releaseAfterAbsence(id: string, evidence: AttachmentEvidence): AttachmentEffect | undefined;
  abandon(id: string): number;
  confirmedCount(userId: string, connectionId: string, uploadBatchId: string): number;
  recoverInterrupted(): number;
}

type Row = {
  id: string; user_id: string; connection_id: string; upload_batch_id: string; kind: 'upload_attachment'; request_id: string;
  display_name: string; mime_type: AttachmentMimeType; size_bytes: number; content_digest: string;
  host: string; issue_url: string | null;
  branch: string; repository_path: string; blob_sha: string | null; commit_sha: string | null; attempts: number;
  state: AttachmentEffectState; evidence_kind: AttachmentEvidenceKind | null; evidence_provider_ref: string | null;
  evidence_path: string | null; evidence_blob_sha: string | null; evidence_commit_sha: string | null;
  evidence_observed_at: number | null; reserved_at: number; updated_at: number;
};

const toEffect = (row: Row): AttachmentEffect => ({
  id: row.id, userId: row.user_id, connectionId: row.connection_id, uploadBatchId: row.upload_batch_id,
  kind: row.kind, requestId: row.request_id, displayName: row.display_name, mimeType: row.mime_type,
  sizeBytes: row.size_bytes, contentDigest: row.content_digest, host: row.host, issueUrl: row.issue_url,
  branch: row.branch, repositoryPath: row.repository_path,
  blobSha: row.blob_sha, commitSha: row.commit_sha, attempts: row.attempts, state: row.state,
  evidence: row.evidence_kind === null || row.evidence_observed_at === null ? null : {
    kind: row.evidence_kind, providerRef: row.evidence_provider_ref, path: row.evidence_path,
    blobSha: row.evidence_blob_sha, commitSha: row.evidence_commit_sha, observedAt: row.evidence_observed_at,
  },
  reservedAt: row.reserved_at, updatedAt: row.updated_at,
});

const equivalent = (left: AttachmentEffect, right: NewAttachmentEffect) =>
  left.userId === right.userId && left.connectionId === right.connectionId && left.uploadBatchId === right.uploadBatchId &&
  left.requestId === right.requestId && left.displayName === sanitizeAttachmentDisplayName(right.displayName) && left.mimeType === right.mimeType &&
  left.sizeBytes === right.sizeBytes && left.contentDigest === right.contentDigest &&
  left.host === right.host && left.issueUrl === right.issueUrl &&
  left.branch === ATTACHMENT_BRANCH;

export function createAttachmentEffectStore(db: SQLite.Database, now: () => number = Date.now): AttachmentEffectStore {
  const byId = db.prepare<[string], Row>('SELECT * FROM attachment_effects WHERE id=?');
  const byKey = db.prepare<[string, string, string, string], Row>(`SELECT * FROM attachment_effects
    WHERE user_id=? AND connection_id=? AND upload_batch_id=? AND kind='upload_attachment' AND request_id=?`);
  const activeConnection = db.prepare<[string, string], { id: string }>(`SELECT id FROM repo_connections
    WHERE id=? AND user_id=? AND retired_at IS NULL AND removal_requested_at IS NULL`);
  const insert = db.prepare(`INSERT INTO attachment_effects
    (id,user_id,connection_id,upload_batch_id,kind,request_id,display_name,mime_type,size_bytes,content_digest,host,issue_url,branch,
      repository_path,state,reserved_at,updated_at)
    VALUES (?,?,?,?,'upload_attachment',?,?,?,?,?,?,?,?,?,'reserved',?,?)`);
  const begin = db.prepare<[number, string], Row>(`UPDATE attachment_effects
    SET state='in_flight',attempts=attempts+1,updated_at=?
    WHERE id=? AND state='reserved' AND attempts<3 RETURNING *`);
  const setUncertain = db.prepare<[AttachmentEvidenceKind, string | null, string | null, string | null, string | null, number, number, string], Row>(
    `UPDATE attachment_effects SET state='uncertain',
      evidence_kind=?,evidence_provider_ref=?,evidence_path=?,evidence_blob_sha=?,evidence_commit_sha=?,
      evidence_observed_at=?,updated_at=? WHERE id=? AND state='in_flight' RETURNING *`);
  const setFailed = db.prepare<[AttachmentEvidenceKind, string | null, string | null, string | null, string | null, number, number, string], Row>(
    `UPDATE attachment_effects SET state='failed',
      evidence_kind=?,evidence_provider_ref=?,evidence_path=?,evidence_blob_sha=?,evidence_commit_sha=?,
      evidence_observed_at=?,updated_at=? WHERE id=? AND state IN ('in_flight','uncertain') RETURNING *`);
  const setConfirmed = db.prepare<[string, string, string | null, string, string, number, number, string], Row>(
    `UPDATE attachment_effects SET state='confirmed',blob_sha=?,commit_sha=?,evidence_kind='path_confirmed',
      evidence_provider_ref=?,evidence_path=repository_path,evidence_blob_sha=?,evidence_commit_sha=?,
      evidence_observed_at=?,updated_at=?
      WHERE id=? AND state IN ('in_flight','uncertain') RETURNING *`);
  const proveAbsent = db.prepare<[string | null, string, number, number, string], Row>(
    `UPDATE attachment_effects SET state='reserved',evidence_kind='path_absent',
      evidence_provider_ref=?,evidence_path=?,evidence_blob_sha=NULL,evidence_commit_sha=NULL,
      evidence_observed_at=?,updated_at=?
      WHERE id=? AND state IN ('uncertain','failed') AND attempts<3 RETURNING *`);

  function get(id: string): AttachmentEffect | undefined {
    const row = byId.get(id);
    return row && toEffect(row);
  }

  const reserve = db.transaction((input: NewAttachmentEffect): AttachmentEffect => {
    if (!activeConnection.get(input.connectionId, input.userId)) throw new Error('Attachment connection is not owned or active.');
    if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(input.host) &&
      input.host !== 'localhost') throw new Error('Attachment host is invalid.');
    const previous = byKey.get(input.userId, input.connectionId, input.uploadBatchId, input.requestId);
    if (previous) {
      const result = toEffect(previous);
      if (!equivalent(result, input)) throw new Error('Attachment request id was reused for different content.');
      return result;
    }
    const at = now();
    const id = randomUUID();
    const displayName = sanitizeAttachmentDisplayName(input.displayName);
    const repositoryPath = createAttachmentPath(id, input.mimeType);
    insert.run(id, input.userId, input.connectionId, input.uploadBatchId, input.requestId, displayName,
      input.mimeType, input.sizeBytes, input.contentDigest, input.host, input.issueUrl, ATTACHMENT_BRANCH,
      repositoryPath, at, at);
    return get(id) as AttachmentEffect;
  }).immediate;

  return {
    reserve,
    get,
    begin(idValue) {
      const row = begin.get(now(), idValue);
      return row && toEffect(row);
    },
    confirm(idValue, evidence) {
      if (evidence.kind !== 'path_confirmed' || !evidence.path || !evidence.blobSha || !evidence.commitSha) return undefined;
      const current = get(idValue);
      if (!current || evidence.path !== current.repositoryPath) return undefined;
      const row = setConfirmed.get(
        evidence.blobSha, evidence.commitSha, evidence.providerRef, evidence.blobSha, evidence.commitSha,
        evidence.observedAt, now(), idValue,
      );
      return row && toEffect(row);
    },
    uncertain(idValue, evidence) {
      if (evidence.kind === 'path_confirmed') return undefined;
      const row = setUncertain.get(evidence.kind, evidence.providerRef, evidence.path, evidence.blobSha, evidence.commitSha,
        evidence.observedAt, now(), idValue);
      return row && toEffect(row);
    },
    fail(idValue, evidence) {
      if (evidence.kind === 'path_confirmed') return undefined;
      const row = setFailed.get(evidence.kind, evidence.providerRef, evidence.path, evidence.blobSha, evidence.commitSha,
        evidence.observedAt, now(), idValue);
      return row && toEffect(row);
    },
    releaseAfterAbsence(idValue, evidence) {
      const current = get(idValue);
      if (evidence.kind !== 'path_absent' || evidence.blobSha !== null || evidence.commitSha !== null ||
        !current || evidence.path !== current.repositoryPath) return undefined;
      const row = proveAbsent.get(evidence.providerRef, evidence.path, evidence.observedAt, now(), idValue);
      return row && toEffect(row);
    },
    abandon(idValue) {
      return db.prepare(`UPDATE attachment_effects SET state='abandoned',updated_at=?
        WHERE id=? AND state IN ('reserved','in_flight','uncertain','failed') AND state<>'confirmed'`).run(now(), idValue).changes;
    },
    confirmedCount(userId, connectionId, uploadBatchId) {
      const row = db.prepare<[string, string, string], { count: number }>(`SELECT count(*) AS count FROM attachment_effects
        WHERE user_id=? AND connection_id=? AND upload_batch_id=? AND kind='upload_attachment' AND state='confirmed'`)
        .get(userId, connectionId, uploadBatchId);
      return row?.count ?? 0;
    },
    recoverInterrupted() {
      return db.prepare(`UPDATE attachment_effects SET state='uncertain',evidence_kind='provider_unavailable',
        evidence_observed_at=?,updated_at=? WHERE state='in_flight'`).run(now(), now()).changes;
    },
  };
}
