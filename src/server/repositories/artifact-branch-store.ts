import type SQLite from 'better-sqlite3';
import {
  ARTIFACT_MANIFEST_SCHEMA_VERSION,
  artifactBranchName,
  type ArtifactBranchReasonCode,
  type ArtifactBranchState,
} from '../../shared/artifacts.js';

export type ArtifactBranchRecord = {
  connectionId: string;
  userId: string;
  host: string;
  ownerAlias: string | null;
  branchName: string | null;
  manifestVersion: number;
  state: ArtifactBranchState;
  reasonCode: ArtifactBranchReasonCode | null;
  rootCommitSha: string | null;
  lastFactoryCommitSha: string | null;
  lastHydratedCommitSha: string | null;
  observedHeadSha: string | null;
  etag: string | null;
  lastVerifiedAt: number | null;
  createdAt: number;
  updatedAt: number;
};

export interface ArtifactBranchStore {
  get(connectionId: string): ArtifactBranchRecord | undefined;
  getForUser(connectionId: string, userId: string): ArtifactBranchRecord | undefined;
  listForUser(userId: string): ArtifactBranchRecord[];
  ensureRecord(input: { connectionId: string; userId: string; host: string; ownerAlias: string }): ArtifactBranchRecord;
  markAliasUnavailable(input: { connectionId: string; userId: string; host: string }): ArtifactBranchRecord;
  markPending(connectionId: string): ArtifactBranchRecord | undefined;
  markProvisioning(connectionId: string): ArtifactBranchRecord | undefined;
  markReady(
    connectionId: string,
    patch: { rootCommitSha?: string | null; lastFactoryCommitSha: string; observedHeadSha: string; etag?: string | null },
  ): ArtifactBranchRecord | undefined;
  markUnavailable(connectionId: string, reasonCode: ArtifactBranchReasonCode): ArtifactBranchRecord | undefined;
  markNeedsRecovery(connectionId: string, reasonCode: ArtifactBranchReasonCode): ArtifactBranchRecord | undefined;
  markDrifted(
    connectionId: string,
    patch: { reasonCode: ArtifactBranchReasonCode; observedHeadSha: string | null; etag?: string | null },
  ): ArtifactBranchRecord | undefined;
  advanceHead(
    connectionId: string,
    patch: { commitSha: string; etag?: string | null; manifestVersion?: number },
  ): ArtifactBranchRecord | undefined;
  advanceFactoryHead(
    connectionId: string,
    patch: { commitSha: string; etag?: string | null },
  ): ArtifactBranchRecord | undefined;
  recordVerification(
    connectionId: string,
    patch: { observedHeadSha: string; etag?: string | null },
  ): ArtifactBranchRecord | undefined;
  markHydrated(connectionId: string, commitSha: string): ArtifactBranchRecord | undefined;
  recoverInterrupted(): number;
}

type Row = {
  connection_id: string;
  user_id: string;
  host: string;
  owner_alias: string | null;
  branch_name: string | null;
  manifest_version: number;
  state: ArtifactBranchState;
  reason_code: ArtifactBranchReasonCode | null;
  root_commit_sha: string | null;
  last_factory_commit_sha: string | null;
  last_hydrated_commit_sha: string | null;
  observed_head_sha: string | null;
  etag: string | null;
  last_verified_at: number | null;
  created_at: number;
  updated_at: number;
};

const hostPattern = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const shaPattern = /^[0-9a-f]{40,64}$/;

const isValidHost = (host: string) => host === 'localhost' || hostPattern.test(host);
const isValidSha = (value: string) => shaPattern.test(value);

const toRecord = (row: Row): ArtifactBranchRecord => ({
  connectionId: row.connection_id,
  userId: row.user_id,
  host: row.host,
  ownerAlias: row.owner_alias,
  branchName: row.branch_name,
  manifestVersion: row.manifest_version,
  state: row.state,
  reasonCode: row.reason_code,
  rootCommitSha: row.root_commit_sha,
  lastFactoryCommitSha: row.last_factory_commit_sha,
  lastHydratedCommitSha: row.last_hydrated_commit_sha,
  observedHeadSha: row.observed_head_sha,
  etag: row.etag,
  lastVerifiedAt: row.last_verified_at,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

export function createArtifactBranchStore(db: SQLite.Database, now: () => number = Date.now): ArtifactBranchStore {
  const byId = db.prepare<[string], Row>('SELECT * FROM artifact_branches WHERE connection_id = ?');
  const byIdAndUser = db.prepare<[string, string], Row>(
    'SELECT * FROM artifact_branches WHERE connection_id = ? AND user_id = ?',
  );
  const byUser = db.prepare<[string], Row>(
    'SELECT * FROM artifact_branches WHERE user_id = ? ORDER BY created_at ASC, connection_id ASC',
  );
  const activeConnection = db.prepare<[string, string], { id: string }>(`SELECT id FROM repo_connections
    WHERE id = ? AND user_id = ? AND retired_at IS NULL AND removal_requested_at IS NULL`);

  const insertBound = db.prepare<[string, string, string, string, string, number, number, number], Row>(
    `INSERT INTO artifact_branches
      (connection_id, user_id, host, owner_alias, branch_name, manifest_version, state, reason_code, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?) RETURNING *`,
  );
  const bindUnbound = db.prepare<[string, string, string, number, string], Row>(
    `UPDATE artifact_branches
      SET host = ?, owner_alias = ?, branch_name = ?, state = 'pending', reason_code = NULL, updated_at = ?
      WHERE connection_id = ? AND owner_alias IS NULL AND branch_name IS NULL RETURNING *`,
  );
  const insertUnbound = db.prepare<[string, string, string, number, number, number], Row>(
    `INSERT INTO artifact_branches
      (connection_id, user_id, host, owner_alias, branch_name, manifest_version, state, reason_code, created_at, updated_at)
      VALUES (?, ?, ?, NULL, NULL, ?, 'needs_recovery', 'OWNER_ALIAS_UNAVAILABLE', ?, ?) RETURNING *`,
  );
  const touchUnbound = db.prepare<[string, number, string], Row>(
    `UPDATE artifact_branches
      SET host = ?, state = 'needs_recovery', reason_code = 'OWNER_ALIAS_UNAVAILABLE', updated_at = ?
      WHERE connection_id = ? AND owner_alias IS NULL AND branch_name IS NULL RETURNING *`,
  );
  const setPending = db.prepare<[number, string], Row>(
    `UPDATE artifact_branches
      SET state = 'pending', reason_code = NULL, etag = NULL, updated_at = ?
      WHERE connection_id = ? AND owner_alias IS NOT NULL AND branch_name IS NOT NULL
        AND state IN ('needs_recovery', 'drifted', 'unavailable')
      RETURNING *`,
  );
  const setProvisioning = db.prepare<[number, string], Row>(
    `UPDATE artifact_branches
      SET state = 'provisioning', reason_code = NULL, updated_at = ?
      WHERE connection_id = ? AND owner_alias IS NOT NULL AND branch_name IS NOT NULL
        AND state IN ('pending', 'unavailable', 'needs_recovery', 'drifted')
      RETURNING *`,
  );
  const setReadyKeepRoot = db.prepare<[string, string, string | null, number, number, string], Row>(
    `UPDATE artifact_branches
      SET state = 'ready', reason_code = NULL, last_factory_commit_sha = ?, observed_head_sha = ?,
          etag = ?, last_verified_at = ?, updated_at = ?
      WHERE connection_id = ? AND owner_alias IS NOT NULL AND branch_name IS NOT NULL
      RETURNING *`,
  );
  const setReadyWithRoot = db.prepare<[string | null, string, string, string | null, number, number, string], Row>(
    `UPDATE artifact_branches
      SET state = 'ready', reason_code = NULL, root_commit_sha = ?, last_factory_commit_sha = ?,
          observed_head_sha = ?, etag = ?, last_verified_at = ?, updated_at = ?
      WHERE connection_id = ? AND owner_alias IS NOT NULL AND branch_name IS NOT NULL
      RETURNING *`,
  );
  const setUnavailable = db.prepare<[ArtifactBranchReasonCode, number, number, string], Row>(
    `UPDATE artifact_branches
      SET state = 'unavailable', reason_code = ?, etag = NULL, last_verified_at = ?, updated_at = ?
      WHERE connection_id = ? AND owner_alias IS NOT NULL AND branch_name IS NOT NULL
      RETURNING *`,
  );
  const setNeedsRecovery = db.prepare<[ArtifactBranchReasonCode, number, string], Row>(
    `UPDATE artifact_branches
      SET state = 'needs_recovery', reason_code = ?, updated_at = ?
      WHERE connection_id = ? AND owner_alias IS NOT NULL AND branch_name IS NOT NULL
      RETURNING *`,
  );
  const setDrifted = db.prepare<[ArtifactBranchReasonCode, string | null, string | null, number, number, string], Row>(
    `UPDATE artifact_branches
      SET state = 'drifted', reason_code = ?, observed_head_sha = ?, etag = ?, last_verified_at = ?, updated_at = ?
      WHERE connection_id = ? AND owner_alias IS NOT NULL AND branch_name IS NOT NULL
      RETURNING *`,
  );
  const setAdvanceHead = db.prepare<[string, string, string | null, number | null, number, number, string], Row>(
    `UPDATE artifact_branches
      SET last_factory_commit_sha = ?, observed_head_sha = ?, etag = ?,
          manifest_version = COALESCE(?, manifest_version), last_verified_at = ?, updated_at = ?
      WHERE connection_id = ? AND state = 'ready'
      RETURNING *`,
  );
  const setVerified = db.prepare<[string, string | null, number, number, string], Row>(
    `UPDATE artifact_branches
      SET observed_head_sha = ?, etag = ?, last_verified_at = ?, updated_at = ?
      WHERE connection_id = ? AND state = 'ready'
      RETURNING *`,
  );
  const setHydrated = db.prepare<[string, number, string], Row>(
    `UPDATE artifact_branches
      SET last_hydrated_commit_sha = ?, updated_at = ?
      WHERE connection_id = ?
      RETURNING *`,
  );
  const recoverStmt = db.prepare<[number]>(
    `UPDATE artifact_branches
      SET state = 'needs_recovery', reason_code = 'PROVISIONING_UNCERTAIN', updated_at = ?
      WHERE state = 'provisioning'`,
  );

  function assertConnectionAndHost(connectionId: string, userId: string, host: string) {
    if (!activeConnection.get(connectionId, userId)) {
      throw new Error('Artifact branch connection is not owned or active.');
    }
    if (!isValidHost(host)) {
      throw new Error('Artifact branch host is invalid.');
    }
  }

  const ensureRecord = db.transaction((input: {
    connectionId: string;
    userId: string;
    host: string;
    ownerAlias: string;
  }): ArtifactBranchRecord => {
    const branchName = artifactBranchName(input.ownerAlias);
    assertConnectionAndHost(input.connectionId, input.userId, input.host);
    const existing = byId.get(input.connectionId);
    if (existing) {
      if (existing.branch_name !== null && existing.owner_alias !== null) {
        return toRecord(existing);
      }
      const bound = bindUnbound.get(input.host, input.ownerAlias, branchName, now(), input.connectionId)!;
      return toRecord(bound);
    }
    const at = now();
    const inserted = insertBound.get(
      input.connectionId,
      input.userId,
      input.host,
      input.ownerAlias,
      branchName,
      ARTIFACT_MANIFEST_SCHEMA_VERSION,
      at,
      at,
    )!;
    return toRecord(inserted);
  }).immediate;

  const markAliasUnavailable = db.transaction((input: {
    connectionId: string;
    userId: string;
    host: string;
  }): ArtifactBranchRecord => {
    assertConnectionAndHost(input.connectionId, input.userId, input.host);
    const existing = byId.get(input.connectionId);
    if (existing) {
      if (existing.branch_name !== null && existing.owner_alias !== null) {
        return toRecord(existing);
      }
      const updated = touchUnbound.get(input.host, now(), input.connectionId)!;
      return toRecord(updated);
    }
    const at = now();
    const inserted = insertUnbound.get(
      input.connectionId,
      input.userId,
      input.host,
      ARTIFACT_MANIFEST_SCHEMA_VERSION,
      at,
      at,
    )!;
    return toRecord(inserted);
  }).immediate;

  function advanceHead(
    connectionId: string,
    patch: { commitSha: string; etag?: string | null; manifestVersion?: number },
  ): ArtifactBranchRecord | undefined {
    if (!isValidSha(patch.commitSha)) return undefined;
    if (
      patch.manifestVersion !== undefined &&
      (!Number.isInteger(patch.manifestVersion) || patch.manifestVersion < 1)
    ) {
      return undefined;
    }
    const at = now();
    const row = setAdvanceHead.get(
      patch.commitSha,
      patch.commitSha,
      patch.etag ?? null,
      patch.manifestVersion ?? null,
      at,
      at,
      connectionId,
    );
    return row && toRecord(row);
  }

  return {
    get(connectionId) {
      const row = byId.get(connectionId);
      return row && toRecord(row);
    },
    getForUser(connectionId, userId) {
      const row = byIdAndUser.get(connectionId, userId);
      return row && toRecord(row);
    },
    listForUser(userId) {
      return byUser.all(userId).map(toRecord);
    },
    ensureRecord,
    markAliasUnavailable,
    markPending(connectionId) {
      const row = setPending.get(now(), connectionId);
      return row && toRecord(row);
    },
    markProvisioning(connectionId) {
      const row = setProvisioning.get(now(), connectionId);
      return row && toRecord(row);
    },
    markReady(connectionId, patch) {
      if (!isValidSha(patch.lastFactoryCommitSha) || !isValidSha(patch.observedHeadSha)) return undefined;
      if (patch.rootCommitSha !== undefined && patch.rootCommitSha !== null && !isValidSha(patch.rootCommitSha)) {
        return undefined;
      }
      const at = now();
      const etag = patch.etag ?? null;
      const row = patch.rootCommitSha === undefined
        ? setReadyKeepRoot.get(patch.lastFactoryCommitSha, patch.observedHeadSha, etag, at, at, connectionId)
        : setReadyWithRoot.get(patch.rootCommitSha, patch.lastFactoryCommitSha, patch.observedHeadSha, etag, at, at, connectionId);
      return row && toRecord(row);
    },
    markUnavailable(connectionId, reasonCode) {
      const at = now();
      const row = setUnavailable.get(reasonCode, at, at, connectionId);
      return row && toRecord(row);
    },
    markNeedsRecovery(connectionId, reasonCode) {
      const row = setNeedsRecovery.get(reasonCode, now(), connectionId);
      return row && toRecord(row);
    },
    markDrifted(connectionId, patch) {
      if (patch.observedHeadSha !== null && !isValidSha(patch.observedHeadSha)) return undefined;
      const at = now();
      const row = setDrifted.get(patch.reasonCode, patch.observedHeadSha, patch.etag ?? null, at, at, connectionId);
      return row && toRecord(row);
    },
    advanceHead,
    advanceFactoryHead(connectionId, patch) {
      return advanceHead(connectionId, patch);
    },
    recordVerification(connectionId, patch) {
      if (!isValidSha(patch.observedHeadSha)) return undefined;
      const at = now();
      const row = setVerified.get(patch.observedHeadSha, patch.etag ?? null, at, at, connectionId);
      return row && toRecord(row);
    },
    markHydrated(connectionId, commitSha) {
      if (!isValidSha(commitSha)) return undefined;
      const row = setHydrated.get(commitSha, now(), connectionId);
      return row && toRecord(row);
    },
    recoverInterrupted() {
      return recoverStmt.run(now()).changes;
    },
  };
}
