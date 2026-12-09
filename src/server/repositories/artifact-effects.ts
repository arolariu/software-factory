import { randomUUID } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import {
  ARTIFACT_BRANCH_PREFIX,
  ARTIFACT_MANIFEST_PATH,
  artifactBranchName,
  artifactNamespaces,
  assertArtifactPath,
  type ArtifactNamespace,
} from '../../shared/artifacts.js';
import {
  createAttachmentPath,
  sanitizeAttachmentDisplayName,
  validateAttachmentCount,
  type AttachmentMimeType,
} from '../../shared/attachments.js';

export type ArtifactEffectOperation = 'init_branch' | 'put_artifact';
export type ArtifactEffectNamespace = 'manifest' | ArtifactNamespace;
export type ArtifactEffectState = 'reserved' | 'in_flight' | 'confirmed' | 'uncertain' | 'failed' | 'abandoned';
export type ArtifactEvidenceKind = 'path_confirmed' | 'path_absent' | 'provider_unavailable';
export type AttachmentBatchState = 'active' | 'publishing' | 'published' | 'abandoned';

export const ARTIFACT_CANDIDATE_REF = 'candidate:artifact_write';

export class ArtifactRequestIdReuseError extends Error {
  readonly effectId: string;
  constructor(effectId: string) {
    super('Artifact request id was reused for different content or path.');
    this.name = 'ArtifactRequestIdReuseError';
    this.effectId = effectId;
  }
}

export class AttachmentBatchEndedError extends Error {
  readonly batchState: AttachmentBatchState;
  constructor(batchState: AttachmentBatchState) {
    super(`Attachment batch is no longer active (${batchState}).`);
    this.name = 'AttachmentBatchEndedError';
    this.batchState = batchState;
  }
}

export type AttachmentBatch = {
  userId: string;
  connectionId: string;
  batchId: string;
  state: AttachmentBatchState;
  issueUrl: string | null;
  createdAt: number;
  updatedAt: number;
};

export type ArtifactEvidence = {
  kind: ArtifactEvidenceKind;
  providerRef: string | null;
  path: string | null;
  blobSha: string | null;
  commitSha: string | null;
  observedAt: number;
};

export type NewArtifactEffect = {
  userId: string;
  connectionId: string;
  scopeId: string;
  namespace: ArtifactEffectNamespace;
  operation: ArtifactEffectOperation;
  requestId: string;
  branchName: string;
  repositoryPath?: string;
  displayName: string;
  mimeType: string;
  sizeBytes: number;
  contentDigest: string;
  host: string;
  referenceUrl?: string | null;
};

export type ArtifactEffect = {
  id: string;
  userId: string;
  connectionId: string;
  scopeId: string;
  namespace: ArtifactEffectNamespace;
  operation: ArtifactEffectOperation;
  requestId: string;
  branchName: string;
  repositoryPath: string;
  displayName: string;
  mimeType: string;
  sizeBytes: number;
  contentDigest: string;
  host: string;
  referenceUrl: string | null;
  blobSha: string | null;
  commitSha: string | null;
  attempts: number;
  state: ArtifactEffectState;
  evidence: ArtifactEvidence | null;
  reservedAt: number;
  updatedAt: number;
};

export interface ArtifactEffectStore {
  reserve(input: NewArtifactEffect): ArtifactEffect;
  get(id: string): ArtifactEffect | undefined;
  findByKey(
    userId: string,
    connectionId: string,
    scopeId: string,
    operation: ArtifactEffectOperation,
    requestId: string,
  ): ArtifactEffect | undefined;
  listUnsettled(connectionId: string, operation?: ArtifactEffectOperation): ArtifactEffect[];
  findLatestReusableInit(userId: string, connectionId: string): ArtifactEffect | undefined;
  begin(id: string, providerRef?: string | null): ArtifactEffect | undefined;
  recordCandidate(id: string, blobSha: string, commitSha: string): ArtifactEffect | undefined;
  confirm(id: string, evidence: ArtifactEvidence): ArtifactEffect | undefined;
  uncertain(id: string, evidence: ArtifactEvidence): ArtifactEffect | undefined;
  fail(id: string, evidence: ArtifactEvidence): ArtifactEffect | undefined;
  releaseForRetry(id: string, evidence: ArtifactEvidence): ArtifactEffect | undefined;
  releaseAfterAbsence(id: string, evidence: ArtifactEvidence): ArtifactEffect | undefined;
  abandon(id: string): number;
  confirmedCount(
    userId: string,
    connectionId: string,
    scopeId: string,
    namespace: ArtifactEffectNamespace,
  ): number;
  getAttachmentBatch(userId: string, connectionId: string, batchId: string): AttachmentBatch | undefined;
  isAttachmentBatchPublishable(userId: string, connectionId: string, batchId: string): boolean;
  beginAttachmentBatchPublish(userId: string, connectionId: string, batchId: string): boolean;
  revertAttachmentBatchPublish(userId: string, connectionId: string, batchId: string): void;
  completeAttachmentBatchPublish(userId: string, connectionId: string, batchId: string, issueUrl: string): void;
  abandonAttachmentBatch(userId: string, connectionId: string, batchId: string): void;
  recoverInterrupted(): number;
}

type Row = {
  id: string;
  user_id: string;
  connection_id: string;
  scope_id: string;
  namespace: ArtifactEffectNamespace;
  operation: ArtifactEffectOperation;
  request_id: string;
  branch_name: string;
  repository_path: string;
  display_name: string;
  mime_type: string;
  size_bytes: number;
  content_digest: string;
  host: string;
  reference_url: string | null;
  blob_sha: string | null;
  commit_sha: string | null;
  attempts: number;
  state: ArtifactEffectState;
  evidence_kind: ArtifactEvidenceKind | null;
  evidence_provider_ref: string | null;
  evidence_path: string | null;
  evidence_blob_sha: string | null;
  evidence_commit_sha: string | null;
  evidence_observed_at: number | null;
  reserved_at: number;
  updated_at: number;
};

const hostPattern = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const shaPattern = /^[0-9a-f]{40,64}$/;

const isValidHost = (host: string) => host === 'localhost' || hostPattern.test(host);
const isValidSha = (value: string) => shaPattern.test(value);

const toEffect = (row: Row): ArtifactEffect => ({
  id: row.id,
  userId: row.user_id,
  connectionId: row.connection_id,
  scopeId: row.scope_id,
  namespace: row.namespace,
  operation: row.operation,
  requestId: row.request_id,
  branchName: row.branch_name,
  repositoryPath: row.repository_path,
  displayName: row.display_name,
  mimeType: row.mime_type,
  sizeBytes: row.size_bytes,
  contentDigest: row.content_digest,
  host: row.host,
  referenceUrl: row.reference_url,
  blobSha: row.blob_sha,
  commitSha: row.commit_sha,
  attempts: row.attempts,
  state: row.state,
  evidence: row.evidence_kind === null || row.evidence_observed_at === null ? null : {
    kind: row.evidence_kind,
    providerRef: row.evidence_provider_ref,
    path: row.evidence_path,
    blobSha: row.evidence_blob_sha,
    commitSha: row.evidence_commit_sha,
    observedAt: row.evidence_observed_at,
  },
  reservedAt: row.reserved_at,
  updatedAt: row.updated_at,
});

function assertValidBranchName(branchName: string): void {
  if (!branchName.startsWith(ARTIFACT_BRANCH_PREFIX)) {
    throw new TypeError(`Invalid artifact branch name: "${branchName}".`);
  }
  artifactBranchName(branchName.slice(ARTIFACT_BRANCH_PREFIX.length));
}

function validateOperationAndPath(input: NewArtifactEffect): string | undefined {
  if (input.operation === 'init_branch') {
    if (input.namespace !== 'manifest') {
      throw new TypeError('init_branch operation requires the "manifest" namespace.');
    }
    const path = input.repositoryPath ?? ARTIFACT_MANIFEST_PATH;
    if (path !== ARTIFACT_MANIFEST_PATH) {
      throw new TypeError(`init_branch path must be "${ARTIFACT_MANIFEST_PATH}".`);
    }
    return path;
  }
  if (!artifactNamespaces.includes(input.namespace as ArtifactNamespace)) {
    throw new TypeError(`put_artifact operation does not support namespace "${input.namespace}".`);
  }
  if (input.repositoryPath !== undefined) {
    return assertArtifactPath(input.namespace as ArtifactNamespace, input.repositoryPath);
  }
  if (input.namespace !== 'attachments') {
    throw new TypeError(`repositoryPath is required for namespace "${input.namespace}".`);
  }
  return undefined;
}

function equivalent(
  existing: ArtifactEffect,
  input: NewArtifactEffect,
  displayName: string,
  explicitPath: string | undefined,
): boolean {
  return existing.userId === input.userId
    && existing.connectionId === input.connectionId
    && existing.scopeId === input.scopeId
    && existing.namespace === input.namespace
    && existing.operation === input.operation
    && existing.requestId === input.requestId
    && existing.branchName === input.branchName
    && (explicitPath === undefined || existing.repositoryPath === explicitPath)
    && existing.displayName === displayName
    && existing.mimeType === input.mimeType
    && existing.sizeBytes === input.sizeBytes
    && existing.contentDigest === input.contentDigest
    && existing.host === input.host
    && existing.referenceUrl === (input.referenceUrl ?? null);
}

export function createArtifactEffectStore(db: SQLite.Database, now: () => number = Date.now): ArtifactEffectStore {
  const byId = db.prepare<[string], Row>('SELECT * FROM artifact_effects WHERE id = ?');
  const byKey = db.prepare<[string, string, string, ArtifactEffectOperation, string], Row>(
    `SELECT * FROM artifact_effects
      WHERE user_id = ? AND connection_id = ? AND scope_id = ? AND operation = ? AND request_id = ?`,
  );
  const unsettledAll = db.prepare<[string], Row>(
    `SELECT * FROM artifact_effects
      WHERE connection_id = ? AND state IN ('in_flight', 'uncertain')
      ORDER BY reserved_at ASC, id ASC`,
  );
  const unsettledByOp = db.prepare<[string, ArtifactEffectOperation], Row>(
    `SELECT * FROM artifact_effects
      WHERE connection_id = ? AND state IN ('in_flight', 'uncertain') AND operation = ?
      ORDER BY reserved_at ASC, id ASC`,
  );
  const reusableInitStmt = db.prepare<[string, string], Row>(
    `SELECT * FROM artifact_effects
      WHERE user_id = ? AND connection_id = ? AND operation = 'init_branch'
        AND state = 'reserved' AND attempts < 3
      ORDER BY updated_at DESC, id DESC LIMIT 1`,
  );
  const activeConnection = db.prepare<[string, string], { id: string }>(
    `SELECT id FROM repo_connections
      WHERE id = ? AND user_id = ? AND retired_at IS NULL AND removal_requested_at IS NULL`,
  );
  const occupiedAttachments = db.prepare<[string, string, string], { count: number }>(
    `SELECT count(*) AS count FROM artifact_effects
      WHERE user_id = ? AND connection_id = ? AND scope_id = ?
        AND namespace = 'attachments'
        AND state IN ('reserved', 'in_flight', 'uncertain', 'confirmed')`,
  );
  const insert = db.prepare(`INSERT INTO artifact_effects
    (id, user_id, connection_id, scope_id, namespace, operation, request_id, branch_name, repository_path,
      display_name, mime_type, size_bytes, content_digest, host, reference_url, state, reserved_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', ?, ?)`);
  const beginStmt = db.prepare<[string | null, number, number, string], Row>(
    `UPDATE artifact_effects
      SET state = 'in_flight', attempts = attempts + 1,
          evidence_kind = 'provider_unavailable', evidence_provider_ref = ?,
          evidence_path = NULL, evidence_blob_sha = NULL, evidence_commit_sha = NULL,
          evidence_observed_at = ?, updated_at = ?
      WHERE id = ? AND state = 'reserved' AND attempts < 3
      RETURNING *`,
  );
  const candidateStmt = db.prepare<[string, string, number, number, string], Row>(
    `UPDATE artifact_effects
      SET evidence_kind = 'provider_unavailable',
          evidence_provider_ref = '${ARTIFACT_CANDIDATE_REF}',
          evidence_path = repository_path,
          evidence_blob_sha = ?,
          evidence_commit_sha = ?,
          evidence_observed_at = ?,
          updated_at = ?
      WHERE id = ? AND state = 'in_flight'
        AND (evidence_provider_ref IS NULL OR evidence_provider_ref <> '${ARTIFACT_CANDIDATE_REF}')
      RETURNING *`,
  );
  const confirmStmt = db.prepare<[string, string, string | null, string, string, number, number, string], Row>(
    `UPDATE artifact_effects
      SET state = 'confirmed', blob_sha = ?, commit_sha = ?,
          evidence_kind = 'path_confirmed', evidence_provider_ref = ?, evidence_path = repository_path,
          evidence_blob_sha = ?, evidence_commit_sha = ?, evidence_observed_at = ?, updated_at = ?
      WHERE id = ? AND state IN ('in_flight', 'uncertain')
      RETURNING *`,
  );
  const uncertainStmt = db.prepare<[
    ArtifactEvidenceKind, string | null, string | null, string | null, string | null, number, number, string,
  ], Row>(
    `UPDATE artifact_effects
      SET state = 'uncertain',
          evidence_kind = ?, evidence_provider_ref = ?, evidence_path = ?,
          evidence_blob_sha = ?, evidence_commit_sha = ?, evidence_observed_at = ?, updated_at = ?
      WHERE id = ? AND state = 'in_flight'
      RETURNING *`,
  );
  const failStmt = db.prepare<[
    ArtifactEvidenceKind, string | null, string | null, string | null, string | null, number, number, string,
  ], Row>(
    `UPDATE artifact_effects
      SET state = 'failed',
          evidence_kind = ?, evidence_provider_ref = ?, evidence_path = ?,
          evidence_blob_sha = ?, evidence_commit_sha = ?, evidence_observed_at = ?, updated_at = ?
      WHERE id = ? AND state = 'in_flight'
        AND (evidence_provider_ref IS NULL OR evidence_provider_ref <> '${ARTIFACT_CANDIDATE_REF}')
      RETURNING *`,
  );
  const releaseStmt = db.prepare<[string | null, string, number, number, string], Row>(
    `UPDATE artifact_effects
      SET state = 'reserved', evidence_kind = 'path_absent',
          evidence_provider_ref = ?, evidence_path = ?,
          evidence_blob_sha = NULL, evidence_commit_sha = NULL,
          evidence_observed_at = ?, updated_at = ?
      WHERE id = ? AND state = 'failed' AND attempts < 3
      RETURNING *`,
  );
  const releaseAfterAbsenceStmt = db.prepare<[string | null, string, number, number, string], Row>(
    `UPDATE artifact_effects
      SET state = 'reserved', evidence_kind = 'path_absent',
          evidence_provider_ref = ?, evidence_path = ?,
          evidence_blob_sha = NULL, evidence_commit_sha = NULL,
          evidence_observed_at = ?, updated_at = ?
      WHERE id = ? AND state IN ('failed', 'uncertain') AND attempts < 3
      RETURNING *`,
  );
  const abandonStmt = db.prepare<[number, string]>(
    `UPDATE artifact_effects
      SET state = 'abandoned', updated_at = ?
      WHERE id = ? AND state IN ('reserved', 'in_flight', 'uncertain', 'failed') AND state <> 'confirmed'`,
  );
  const confirmedCountStmt = db.prepare<[string, string, string, ArtifactEffectNamespace], { count: number }>(
    `SELECT count(*) AS count FROM artifact_effects
      WHERE user_id = ? AND connection_id = ? AND scope_id = ? AND namespace = ? AND state = 'confirmed'`,
  );
  const recoverStmt = db.prepare<[number, number]>(
    `UPDATE artifact_effects
      SET state = 'uncertain', evidence_kind = 'provider_unavailable', evidence_observed_at = ?, updated_at = ?
      WHERE state = 'in_flight'`,
  );
  type BatchRow = {
    user_id: string;
    connection_id: string;
    batch_id: string;
    state: AttachmentBatchState;
    issue_url: string | null;
    created_at: number;
    updated_at: number;
  };
  const toBatch = (row: BatchRow): AttachmentBatch => ({
    userId: row.user_id,
    connectionId: row.connection_id,
    batchId: row.batch_id,
    state: row.state,
    issueUrl: row.issue_url,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
  const getBatchStmt = db.prepare<[string, string, string], BatchRow>(
    'SELECT * FROM attachment_batches WHERE user_id = ? AND connection_id = ? AND batch_id = ?',
  );
  const ensureBatchStmt = db.prepare<[string, string, string, number, number]>(
    `INSERT OR IGNORE INTO attachment_batches (user_id, connection_id, batch_id, state, issue_url, created_at, updated_at)
      VALUES (?, ?, ?, 'active', NULL, ?, ?)`,
  );
  const beginBatchPublishStmt = db.prepare<[number, string, string, string]>(
    `UPDATE attachment_batches SET state = 'publishing', updated_at = ?
      WHERE user_id = ? AND connection_id = ? AND batch_id = ? AND state IN ('active', 'publishing')`,
  );
  const revertBatchPublishStmt = db.prepare<[number, string, string, string]>(
    `UPDATE attachment_batches SET state = 'active', updated_at = ?
      WHERE user_id = ? AND connection_id = ? AND batch_id = ? AND state = 'publishing'`,
  );
  const completeBatchPublishStmt = db.prepare<[string, number, string, string, string]>(
    `UPDATE attachment_batches SET state = 'published', issue_url = ?, updated_at = ?
      WHERE user_id = ? AND connection_id = ? AND batch_id = ? AND state IN ('active', 'publishing')`,
  );
  const linkBatchReferenceStmt = db.prepare<[string, number, string, string, string]>(
    `UPDATE artifact_effects SET reference_url = ?, updated_at = ?
      WHERE user_id = ? AND connection_id = ? AND scope_id = ? AND namespace = 'attachments' AND state = 'confirmed'`,
  );
  const abandonBatchStmt = db.prepare<[string, string, string, number, number, number]>(
    `INSERT INTO attachment_batches (user_id, connection_id, batch_id, state, issue_url, created_at, updated_at)
      VALUES (?, ?, ?, 'abandoned', NULL, ?, ?)
      ON CONFLICT (user_id, connection_id, batch_id) DO UPDATE SET state = 'abandoned', updated_at = ?
      WHERE attachment_batches.state = 'active'`,
  );

  function get(id: string): ArtifactEffect | undefined {
    const row = byId.get(id);
    return row && toEffect(row);
  }

  const reserve = db.transaction((input: NewArtifactEffect): ArtifactEffect => {
    if (!activeConnection.get(input.connectionId, input.userId)) {
      throw new Error('Artifact connection is not owned or active.');
    }
    if (!isValidHost(input.host)) {
      throw new Error('Artifact host is invalid.');
    }
    assertValidBranchName(input.branchName);
    const explicitPath = validateOperationAndPath(input);
    const displayName = sanitizeAttachmentDisplayName(input.displayName);

    const previous = byKey.get(input.userId, input.connectionId, input.scopeId, input.operation, input.requestId);
    if (previous) {
      const existing = toEffect(previous);
      if (!equivalent(existing, input, displayName, explicitPath)) {
        throw new ArtifactRequestIdReuseError(existing.id);
      }
      return existing;
    }

    const at = now();
    if (input.namespace === 'attachments') {
      ensureBatchStmt.run(input.userId, input.connectionId, input.scopeId, at, at);
      const batch = getBatchStmt.get(input.userId, input.connectionId, input.scopeId);
      if (!batch || batch.state !== 'active') {
        throw new AttachmentBatchEndedError(batch?.state ?? 'abandoned');
      }
      validateAttachmentCount(occupiedAttachments.get(input.userId, input.connectionId, input.scopeId)?.count ?? 0);
    }

    const id = randomUUID();
    const repositoryPath = explicitPath ?? createAttachmentPath(id, input.mimeType as AttachmentMimeType);
    insert.run(
      id,
      input.userId,
      input.connectionId,
      input.scopeId,
      input.namespace,
      input.operation,
      input.requestId,
      input.branchName,
      repositoryPath,
      displayName,
      input.mimeType,
      input.sizeBytes,
      input.contentDigest,
      input.host,
      input.referenceUrl ?? null,
      at,
      at,
    );
    return get(id) as ArtifactEffect;
  }).immediate;

  const releaseForRetry = db.transaction((id: string, evidence: ArtifactEvidence): ArtifactEffect | undefined => {
    const current = get(id);
    if (
      !current
      || current.state !== 'failed'
      || current.attempts >= 3
      || evidence.kind !== 'path_absent'
      || evidence.blobSha !== null
      || evidence.commitSha !== null
      || evidence.path !== current.repositoryPath
      || !activeConnection.get(current.connectionId, current.userId)
    ) {
      return undefined;
    }
    if (current.namespace === 'attachments') {
      validateAttachmentCount(occupiedAttachments.get(current.userId, current.connectionId, current.scopeId)?.count ?? 0);
    }
    const row = releaseStmt.get(evidence.providerRef, evidence.path, evidence.observedAt, now(), id);
    return row && toEffect(row);
  }).immediate;

  const releaseAfterAbsence = db.transaction((id: string, evidence: ArtifactEvidence): ArtifactEffect | undefined => {
    const current = get(id);
    if (
      !current
      || (current.state !== 'failed' && current.state !== 'uncertain')
      || current.attempts >= 3
      || evidence.kind !== 'path_absent'
      || evidence.blobSha !== null
      || evidence.commitSha !== null
      || evidence.path !== current.repositoryPath
      || !activeConnection.get(current.connectionId, current.userId)
    ) {
      return undefined;
    }
    if (current.namespace === 'attachments') {
      validateAttachmentCount(occupiedAttachments.get(current.userId, current.connectionId, current.scopeId)?.count ?? 0);
    }
    const row = releaseAfterAbsenceStmt.get(evidence.providerRef, evidence.path, evidence.observedAt, now(), id);
    return row && toEffect(row);
  }).immediate;

  return {
    reserve,
    get,
    findByKey(userId, connectionId, scopeId, operation, requestId) {
      const row = byKey.get(userId, connectionId, scopeId, operation, requestId);
      return row && toEffect(row);
    },
    listUnsettled(connectionId, operation) {
      const rows = operation === undefined
        ? unsettledAll.all(connectionId)
        : unsettledByOp.all(connectionId, operation);
      return rows.map(toEffect);
    },
    findLatestReusableInit(userId, connectionId) {
      const row = reusableInitStmt.get(userId, connectionId);
      return row && toEffect(row);
    },
    begin(id, providerRef = null) {
      const at = now();
      const row = beginStmt.get(providerRef, at, at, id);
      return row && toEffect(row);
    },
    recordCandidate(id, blobSha, commitSha) {
      if (!isValidSha(blobSha) || !isValidSha(commitSha)) return undefined;
      const at = now();
      const row = candidateStmt.get(blobSha, commitSha, at, at, id);
      return row && toEffect(row);
    },
    confirm(id, evidence) {
      if (
        evidence.kind !== 'path_confirmed'
        || !evidence.path
        || !evidence.blobSha
        || !evidence.commitSha
        || !isValidSha(evidence.blobSha)
        || !isValidSha(evidence.commitSha)
      ) {
        return undefined;
      }
      const current = get(id);
      if (!current || evidence.path !== current.repositoryPath) return undefined;
      if (
        current.evidence?.providerRef === ARTIFACT_CANDIDATE_REF
        && (evidence.blobSha !== current.evidence.blobSha || evidence.commitSha !== current.evidence.commitSha)
      ) {
        return undefined;
      }
      const row = confirmStmt.get(
        evidence.blobSha,
        evidence.commitSha,
        evidence.providerRef,
        evidence.blobSha,
        evidence.commitSha,
        evidence.observedAt,
        now(),
        id,
      );
      return row && toEffect(row);
    },
    uncertain(id, evidence) {
      if (evidence.kind === 'path_confirmed') return undefined;
      const current = get(id);
      const retained = current?.evidence?.providerRef === ARTIFACT_CANDIDATE_REF ? current.evidence : evidence;
      const row = uncertainStmt.get(
        retained.kind,
        retained.providerRef,
        retained.path,
        retained.blobSha,
        retained.commitSha,
        retained.observedAt,
        now(),
        id,
      );
      return row && toEffect(row);
    },
    fail(id, evidence) {
      if (evidence.kind === 'path_confirmed' || evidence.providerRef === ARTIFACT_CANDIDATE_REF) return undefined;
      const row = failStmt.get(
        evidence.kind,
        evidence.providerRef,
        evidence.path,
        evidence.blobSha,
        evidence.commitSha,
        evidence.observedAt,
        now(),
        id,
      );
      return row && toEffect(row);
    },
    releaseForRetry,
    releaseAfterAbsence,
    abandon(id) {
      return abandonStmt.run(now(), id).changes;
    },
    confirmedCount(userId, connectionId, scopeId, namespace) {
      return confirmedCountStmt.get(userId, connectionId, scopeId, namespace)?.count ?? 0;
    },
    getAttachmentBatch(userId, connectionId, batchId) {
      const row = getBatchStmt.get(userId, connectionId, batchId);
      return row && toBatch(row);
    },
    isAttachmentBatchPublishable(userId, connectionId, batchId) {
      const row = getBatchStmt.get(userId, connectionId, batchId);
      return row !== undefined && (row.state === 'active' || row.state === 'publishing');
    },
    beginAttachmentBatchPublish(userId, connectionId, batchId) {
      return beginBatchPublishStmt.run(now(), userId, connectionId, batchId).changes > 0;
    },
    revertAttachmentBatchPublish(userId, connectionId, batchId) {
      revertBatchPublishStmt.run(now(), userId, connectionId, batchId);
    },
    completeAttachmentBatchPublish(userId, connectionId, batchId, issueUrl) {
      db.transaction(() => {
        const at = now();
        completeBatchPublishStmt.run(issueUrl, at, userId, connectionId, batchId);
        linkBatchReferenceStmt.run(issueUrl, at, userId, connectionId, batchId);
      }).immediate();
    },
    abandonAttachmentBatch(userId, connectionId, batchId) {
      if (!activeConnection.get(connectionId, userId)) return;
      const at = now();
      abandonBatchStmt.run(userId, connectionId, batchId, at, at, at);
    },
    recoverInterrupted() {
      const at = now();
      return recoverStmt.run(at, at).changes;
    },
  };
}
