import type SQLite from 'better-sqlite3';
import {
  ARTIFACT_MANIFEST_SCHEMA_VERSION,
  artifactBranchName,
  type ArtifactBranchReasonCode,
  type ArtifactBranchState,
} from '../../../shared/slices/artifacts/manifest.js';
import { ARTIFACT_HOST_PATTERN, GIT_SHA_40_64_PATTERN } from './constants.js';
import type { ArtifactBranchRecord, ArtifactBranchStore } from './types.js';

export type { ArtifactBranchRecord, ArtifactBranchStore };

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

const isValidHost = (host: string) => host === 'local' || host === 'localhost' || ARTIFACT_HOST_PATTERN.test(host);
const isValidSha = (value: string) => GIT_SHA_40_64_PATTERN.test(value);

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

/** A previously verified Git head can still have an unresolved run ownership check. */
export function unhydratedDriftHead(branch: ArtifactBranchRecord | undefined) {
  const head = branch?.lastFactoryCommitSha;
  return head && branch.state === 'drifted' && branch.reasonCode === 'EXTERNAL_COMMITS_DETECTED' &&
    branch.observedHeadSha === head && branch.lastHydratedCommitSha !== head ? head : undefined;
}

/** The head of a ready branch that is fully hydrated and has no run ownership in dispute. */
export function settledHead(
  branches: Pick<ArtifactBranchStore, 'getForUser' | 'ownershipHolds'>,
  connectionId: string,
  userId: string,
) {
  const branch = branches.getForUser(connectionId, userId);
  const head = branch?.lastFactoryCommitSha;
  return head && branch.state === 'ready' && branch.lastHydratedCommitSha === head &&
    !branches.ownershipHolds(connectionId).size ? head : undefined;
}

/** Creates the SQLite store for artifact branches and their run ownership holds. */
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
  const heldPaths = db.prepare<[string], string>(
    'SELECT repository_path FROM artifact_ownership_holds WHERE connection_id = ?',
  ).pluck();
  const holdPath = db.prepare(
    'INSERT INTO artifact_ownership_holds (connection_id, repository_path) VALUES (?, ?) ON CONFLICT DO NOTHING',
  );
  const clearHolds = db.prepare('DELETE FROM artifact_ownership_holds WHERE connection_id = ?');
  // A branch can return to a head that was hydrated before, after a pass over a newer one already changed local records.
  const hydratedUnlessReturning = `CASE WHEN last_factory_commit_sha IS NOT @head AND last_hydrated_commit_sha = @head
    THEN NULL ELSE last_hydrated_commit_sha END`;
  // Verifying Git history can advance the candidate head, but cannot settle disputed runs.
  const setVerifiedHead = db.prepare<{
    id: string; held: number; replaceRoot: number; root: string | null;
    head: string; observed: string; etag: string | null; at: number;
  }, Row>(
    `UPDATE artifact_branches SET
       state = CASE WHEN @held THEN 'drifted' ELSE 'ready' END,
       reason_code = CASE WHEN @held THEN 'EXTERNAL_COMMITS_DETECTED' END,
       root_commit_sha = CASE WHEN @replaceRoot THEN @root ELSE root_commit_sha END,
       last_hydrated_commit_sha = ${hydratedUnlessReturning},
       last_factory_commit_sha = @head, observed_head_sha = @observed,
       etag = @etag, last_verified_at = @at, updated_at = @at
     WHERE connection_id = @id AND owner_alias IS NOT NULL AND branch_name IS NOT NULL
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
  const setAdvanceHead = db.prepare<{
    id: string; head: string; etag: string | null; manifestVersion: number | null; at: number;
  }, Row>(
    `UPDATE artifact_branches
      SET last_hydrated_commit_sha = ${hydratedUnlessReturning},
          last_factory_commit_sha = @head, observed_head_sha = @head, etag = @etag,
          manifest_version = COALESCE(@manifestVersion, manifest_version), last_verified_at = @at, updated_at = @at
      WHERE connection_id = @id AND state = 'ready'
      RETURNING *`,
  );
  const setVerified = db.prepare<[string, string | null, number, number, string], Row>(
    `UPDATE artifact_branches
      SET observed_head_sha = ?, etag = ?, last_verified_at = ?, updated_at = ?
      WHERE connection_id = ? AND state = 'ready'
      RETURNING *`,
  );
  // Only the current head can be marked: a slow read of an older one must not undo what a newer one settled.
  const setHydrated = db.prepare<[string, number, string, string], Row>(
    `UPDATE artifact_branches
      SET last_hydrated_commit_sha = ?, updated_at = ?
      WHERE connection_id = ? AND last_factory_commit_sha = ?
      RETURNING *`,
  );
  const finishOwnershipCheck = db.prepare<[string, number, string, string], Row>(
    `UPDATE artifact_branches
        SET state = 'ready', reason_code = NULL, last_hydrated_commit_sha = ?, updated_at = ?
      WHERE connection_id = ? AND last_factory_commit_sha = ? AND observed_head_sha = last_factory_commit_sha
        AND state = 'drifted' AND reason_code = 'EXTERNAL_COMMITS_DETECTED'
      RETURNING *`,
  );
  const markDrifted = db.transaction((connectionId: string, patch: Parameters<ArtifactBranchStore['markDrifted']>[1]) => {
    if (patch.observedHeadSha !== null && !isValidSha(patch.observedHeadSha)) return undefined;
    const at = now();
    const row = setDrifted.get(patch.reasonCode, patch.observedHeadSha, patch.etag ?? null, at, at, connectionId);
    if (row && patch.disputedRunPath) holdPath.run(connectionId, patch.disputedRunPath);
    return row && toRecord(row);
  }).immediate;
  const markHydrated = db.transaction((connectionId: string, commitSha: string, verifiedRuns?: ReadonlySet<string>) => {
    if (!isValidSha(commitSha)) return undefined;
    const held = heldPaths.all(connectionId);
    if (held.length) {
      if (!held.every((path) => verifiedRuns?.has(path))) return undefined;
      const row = finishOwnershipCheck.get(commitSha, now(), connectionId, commitSha);
      if (!row) return undefined;
      clearHolds.run(connectionId);
      return toRecord(row);
    }
    const row = setHydrated.get(commitSha, now(), connectionId, commitSha);
    return row && toRecord(row);
  }).immediate;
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
    const row = setAdvanceHead.get({
      id: connectionId, head: patch.commitSha, etag: patch.etag ?? null, manifestVersion: patch.manifestVersion ?? null, at: now(),
    });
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
      const held = heldPaths.get(connectionId) !== undefined;
      if (!held) {
        const prior = byId.get(connectionId);
        const previous = prior && toRecord(prior);
        if (unhydratedDriftHead(previous)) return previous;
      }
      const row = setVerifiedHead.get({
        id: connectionId, held: Number(held),
        replaceRoot: Number(patch.rootCommitSha !== undefined), root: patch.rootCommitSha ?? null,
        head: patch.lastFactoryCommitSha, observed: patch.observedHeadSha, etag: patch.etag ?? null, at: now(),
      });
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
    markDrifted,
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
    ownershipHolds: (connectionId) => new Set(heldPaths.all(connectionId)),
    markHydrated,
    recoverInterrupted() {
      return recoverStmt.run(now()).changes;
    },
  };
}
