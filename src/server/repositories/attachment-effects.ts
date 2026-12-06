import { randomUUID } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import {
  ATTACHMENT_BRANCH, createAttachmentPath, sanitizeAttachmentDisplayName, validateAttachmentCount, type AttachmentMimeType,
} from '../../shared/attachments.js';

export type AttachmentEffectState = 'reserved' | 'in_flight' | 'confirmed' | 'uncertain' | 'failed' | 'abandoned';
export type AttachmentEvidenceKind = 'path_confirmed' | 'path_absent' | 'provider_unavailable';
export type AttachmentWritePhase = 'branch_create' | 'image_write';
export const ATTACHMENT_BRANCH_CREATE_PHASE = 'phase:branch_create';
const IMAGE_WRITE_PHASE = 'phase:image_write';
const REJECTED_BRANCH = 'rejected:branch_create';
export const ATTACHMENT_REJECTED_IMAGE = 'rejected:image_write';
export const ATTACHMENT_CANDIDATE_IMAGE = 'candidate:image_write';
export const ATTACHMENT_BRANCH_READY = 'branch-ready@';

export class AttachmentRequestIdReuseError extends Error {
  readonly effectId: string;
  constructor(effectId: string) {
    super('Attachment request id was reused for different content.');
    this.name = 'AttachmentRequestIdReuseError';
    this.effectId = effectId;
  }
}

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
  begin(id: string, phase?: AttachmentWritePhase): AttachmentEffect | undefined;
  markImageWrite(id: string): AttachmentEffect | undefined;
  recordCandidate(id: string, blobSha: string, commitSha: string): AttachmentEffect | undefined;
  confirm(id: string, evidence: AttachmentEvidence): AttachmentEffect | undefined;
  uncertain(id: string, evidence: AttachmentEvidence): AttachmentEffect | undefined;
  fail(id: string, evidence: AttachmentEvidence): AttachmentEffect | undefined;
  rejectBranch(id: string): AttachmentEffect | undefined;
  rejectImage(id: string): AttachmentEffect | undefined;
  releaseAfterAbsence(id: string, evidence: AttachmentEvidence): AttachmentEffect | undefined;
  releaseAfterBranchReady(id: string, evidence: AttachmentEvidence): AttachmentEffect | undefined;
  releaseRejectedBranch(id: string): AttachmentEffect | undefined;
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
  const occupied = db.prepare<[string, string, string], { count: number }>(`SELECT count(*) AS count FROM attachment_effects
    WHERE user_id=? AND connection_id=? AND upload_batch_id=?
      AND state IN ('reserved','in_flight','uncertain','confirmed')`);
  const insert = db.prepare(`INSERT INTO attachment_effects
    (id,user_id,connection_id,upload_batch_id,kind,request_id,display_name,mime_type,size_bytes,content_digest,host,issue_url,branch,
      repository_path,state,reserved_at,updated_at)
    VALUES (?,?,?,?,'upload_attachment',?,?,?,?,?,?,?,?,?,'reserved',?,?)`);
  const begin = db.prepare<[string, number, number, string], Row>(`UPDATE attachment_effects
    SET state='in_flight',attempts=attempts+1,evidence_kind='provider_unavailable',evidence_provider_ref=?,
      evidence_path=NULL,evidence_blob_sha=NULL,evidence_commit_sha=NULL,evidence_observed_at=?,updated_at=?
    WHERE id=? AND state='reserved' AND attempts<3 RETURNING *`);
  const markImage = db.prepare<[number, number, string], Row>(`UPDATE attachment_effects
    SET evidence_provider_ref='phase:image_write',evidence_observed_at=?,updated_at=?
    WHERE id=? AND state='in_flight' AND evidence_provider_ref='phase:branch_create' RETURNING *`);
  const candidate = db.prepare<[string, string, number, number, string], Row>(`UPDATE attachment_effects
    SET evidence_kind='provider_unavailable',evidence_provider_ref='candidate:image_write',evidence_path=repository_path,
      evidence_blob_sha=?,evidence_commit_sha=?,evidence_observed_at=?,updated_at=?
    WHERE id=? AND state='in_flight' AND evidence_provider_ref='phase:image_write' RETURNING *`);
  const setUncertain = db.prepare<[AttachmentEvidenceKind, string | null, string | null, string | null, string | null, number, number, string], Row>(
    `UPDATE attachment_effects SET state='uncertain',
      evidence_kind=?,evidence_provider_ref=?,evidence_path=?,evidence_blob_sha=?,evidence_commit_sha=?,
      evidence_observed_at=?,updated_at=? WHERE id=? AND state='in_flight' RETURNING *`);
  const setFailed = db.prepare<[AttachmentEvidenceKind, string | null, string | null, string | null, string | null, number, number, string], Row>(
    `UPDATE attachment_effects SET state='failed',
      evidence_kind=?,evidence_provider_ref=?,evidence_path=?,evidence_blob_sha=?,evidence_commit_sha=?,
      evidence_observed_at=?,updated_at=? WHERE id=? AND state='in_flight'
        AND evidence_provider_ref<>'candidate:image_write' RETURNING *`);
  const rejectBranch = db.prepare<[number, number, string], Row>(`UPDATE attachment_effects SET state='failed',
    evidence_kind='provider_unavailable',evidence_provider_ref='rejected:branch_create',evidence_path=NULL,
    evidence_blob_sha=NULL,evidence_commit_sha=NULL,evidence_observed_at=?,updated_at=?
    WHERE id=? AND state='in_flight' AND evidence_provider_ref='phase:branch_create' RETURNING *`);
  const rejectImage = db.prepare<[number, number, string], Row>(`UPDATE attachment_effects SET state='failed',
    evidence_kind='provider_unavailable',evidence_provider_ref='rejected:image_write',evidence_path=NULL,
    evidence_blob_sha=NULL,evidence_commit_sha=NULL,evidence_observed_at=?,updated_at=?
    WHERE id=? AND state='in_flight' AND evidence_provider_ref='phase:image_write' RETURNING *`);
  const setConfirmed = db.prepare<[string, string, string | null, string, string, number, number, string], Row>(
    `UPDATE attachment_effects SET state='confirmed',blob_sha=?,commit_sha=?,evidence_kind='path_confirmed',
      evidence_provider_ref=?,evidence_path=repository_path,evidence_blob_sha=?,evidence_commit_sha=?,
      evidence_observed_at=?,updated_at=?
      WHERE id=? AND state IN ('in_flight','uncertain') RETURNING *`);
  const proveAbsent = db.prepare<[string | null, string, number, number, string], Row>(
    `UPDATE attachment_effects SET state='reserved',evidence_kind='path_absent',
      evidence_provider_ref=?,evidence_path=?,evidence_blob_sha=NULL,evidence_commit_sha=NULL,
      evidence_observed_at=?,updated_at=?
      WHERE id=? AND state='failed' AND evidence_provider_ref='rejected:image_write' AND attempts<3 RETURNING *`);
  const branchReady = db.prepare<[string, string, number, number, string], Row>(`UPDATE attachment_effects
    SET state='reserved',evidence_kind='path_absent',evidence_provider_ref=?,evidence_path=?,
      evidence_blob_sha=NULL,evidence_commit_sha=NULL,evidence_observed_at=?,updated_at=?
    WHERE id=? AND state='uncertain' AND evidence_provider_ref='phase:branch_create' AND attempts<3 RETURNING *`);
  const branchRejected = db.prepare<[number, string], Row>(`UPDATE attachment_effects SET state='reserved',updated_at=?
    WHERE id=? AND state='failed' AND evidence_provider_ref='rejected:branch_create' AND attempts<3 RETURNING *`);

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
      if (!equivalent(result, input)) throw new AttachmentRequestIdReuseError(result.id);
      return result;
    }
    validateAttachmentCount(occupied.get(input.userId, input.connectionId, input.uploadBatchId)?.count ?? 0);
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
    begin(idValue, phase = 'image_write') {
      const at = now();
      const row = begin.get(phase === 'branch_create' ? ATTACHMENT_BRANCH_CREATE_PHASE : IMAGE_WRITE_PHASE, at, at, idValue);
      return row && toEffect(row);
    },
    markImageWrite(idValue) {
      const at = now();
      const row = markImage.get(at, at, idValue);
      return row && toEffect(row);
    },
    recordCandidate(idValue, blobSha, commitSha) {
      if (!/^[0-9a-f]{40}$/.test(blobSha) || !/^[0-9a-f]{40}$/.test(commitSha)) return undefined;
      const at = now();
      const row = candidate.get(blobSha, commitSha, at, at, idValue);
      return row && toEffect(row);
    },
    confirm(idValue, evidence) {
      if (evidence.kind !== 'path_confirmed' || !evidence.path || !evidence.blobSha || !evidence.commitSha) return undefined;
      const current = get(idValue);
      if (!current || evidence.path !== current.repositoryPath) return undefined;
      if (current.evidence?.providerRef === ATTACHMENT_CANDIDATE_IMAGE &&
        (evidence.blobSha !== current.evidence.blobSha || evidence.commitSha !== current.evidence.commitSha)) return undefined;
      const row = setConfirmed.get(
        evidence.blobSha, evidence.commitSha, evidence.providerRef, evidence.blobSha, evidence.commitSha,
        evidence.observedAt, now(), idValue,
      );
      return row && toEffect(row);
    },
    uncertain(idValue, evidence) {
      if (evidence.kind === 'path_confirmed') return undefined;
      const current = get(idValue);
      const retained = current?.evidence?.providerRef === ATTACHMENT_CANDIDATE_IMAGE ? current.evidence : evidence;
      const ref = current?.evidence?.providerRef === ATTACHMENT_BRANCH_CREATE_PHASE
        ? ATTACHMENT_BRANCH_CREATE_PHASE : retained.providerRef;
      const row = setUncertain.get(retained.kind, ref, retained.path, retained.blobSha, retained.commitSha,
        retained.observedAt, now(), idValue);
      return row && toEffect(row);
    },
    fail(idValue, evidence) {
      if (evidence.kind === 'path_confirmed' ||
        [ATTACHMENT_REJECTED_IMAGE, REJECTED_BRANCH, ATTACHMENT_CANDIDATE_IMAGE].includes(evidence.providerRef ?? '')) return undefined;
      const row = setFailed.get(evidence.kind, evidence.providerRef, evidence.path, evidence.blobSha, evidence.commitSha,
        evidence.observedAt, now(), idValue);
      return row && toEffect(row);
    },
    rejectBranch(idValue) {
      const at = now();
      const row = rejectBranch.get(at, at, idValue);
      return row && toEffect(row);
    },
    rejectImage(idValue) {
      const at = now();
      const row = rejectImage.get(at, at, idValue);
      return row && toEffect(row);
    },
    releaseAfterAbsence: db.transaction((idValue: string, evidence: AttachmentEvidence) => {
      const current = get(idValue);
      if (evidence.kind !== 'path_absent' || evidence.blobSha !== null || evidence.commitSha !== null ||
        !current || current.state !== 'failed' || current.evidence?.providerRef !== ATTACHMENT_REJECTED_IMAGE ||
        current.attempts >= 3 || evidence.path !== current.repositoryPath ||
        !activeConnection.get(current.connectionId, current.userId)) return undefined;
      validateAttachmentCount(occupied.get(current.userId, current.connectionId, current.uploadBatchId)?.count ?? 0);
      const row = proveAbsent.get(evidence.providerRef, evidence.path, evidence.observedAt, now(), idValue);
      return row && toEffect(row);
    }).immediate,
    releaseAfterBranchReady(idValue, evidence) {
      const current = get(idValue);
      if (!current || current.state !== 'uncertain' || current.evidence?.providerRef !== ATTACHMENT_BRANCH_CREATE_PHASE ||
        evidence.kind !== 'path_absent' || evidence.path !== current.repositoryPath ||
        evidence.blobSha !== null || evidence.commitSha !== null ||
        !evidence.providerRef || !/^branch-ready@[0-9a-f]{40}$/.test(evidence.providerRef) ||
        !activeConnection.get(current.connectionId, current.userId)) return undefined;
      const row = branchReady.get(evidence.providerRef, evidence.path, evidence.observedAt, now(), idValue);
      return row && toEffect(row);
    },
    releaseRejectedBranch: db.transaction((idValue: string) => {
      const current = get(idValue);
      if (!current || current.state !== 'failed' || current.evidence?.providerRef !== REJECTED_BRANCH || current.attempts >= 3 ||
        !activeConnection.get(current.connectionId, current.userId)) return undefined;
      validateAttachmentCount(occupied.get(current.userId, current.connectionId, current.uploadBatchId)?.count ?? 0);
      const row = branchRejected.get(now(), idValue);
      return row && toEffect(row);
    }).immediate,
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
