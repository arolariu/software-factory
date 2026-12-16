import { randomBytes, randomUUID } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import { ApiFailure } from '../http/problems.js';
import type { CredentialVault, Tokens } from '../slices/identity/credentials.js';
import {
  createRunnerCopilotGrantStore,
  type RunnerCopilotGrantState,
  type RunnerCopilotGrantStore,
} from '../slices/identity/runner-grants.js';

export type { RunnerCopilotGrantState };
export type RunnerPlatform = 'windows' | 'macos' | 'linux';
export type RunnerArch = 'x64' | 'arm64';
export type LinkPath = 'direct' | 'relay';
export type RelayMode = 'none' | 'n0' | 'url';
export type RunnerState = 'needs_copilot' | 'paired' | 'unpaired';
export type PairingState = 'waiting' | 'needs_copilot' | 'paired' | 'expired';
export type RunnerCopilotFlowState = 'pending' | 'ready' | 'complete' | 'cancelled' | 'expired' | 'failed';

export interface ByocSettingsRecord {
  version: number;
  gatewayKeyRef: string | null;
  gatewayPort: number | null;
  relayMode: RelayMode;
  relayUrl: string | null;
  accountSessionLimit: number;
  updatedAt: number;
}

export interface RunnerRecord {
  id: string;
  userId: string;
  publicKey: string;
  name: string;
  platform: RunnerPlatform;
  arch: RunnerArch;
  version: string;
  protocolVersion: number;
  state: RunnerState;
  isDefault: boolean;
  metadataRevision: number;
  capacity: number;
  runningSessions: number;
  parkedSessions: number;
  engineAvailable: boolean;
  copilotTokenLent: boolean;
  linkPath: LinkPath | null;
  connectedAt: number | null;
  lastHeartbeatAt: number | null;
  createdAt: number;
  updatedAt: number;
  unpairedAt: number | null;
  copilotGrantState: RunnerCopilotGrantState | null;
}

export interface PairingRecord {
  id: string;
  userId: string;
  secretHash: string;
  state: PairingState;
  expiresAt: number;
  runnerId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface RunnerCopilotFlowRecord {
  id: string;
  runnerId: string;
  userId: string;
  sessionHash: string;
  state: RunnerCopilotFlowState;
  credentialRef: string | null;
  expiresAt: number;
  nextPoll: number;
  intervalMs: number;
}

export type PendingCopilotFlowSecret =
  | { userCode: string; deviceCode: string }
  | { userCode: string; tokens: Tokens };

export type ClaimPairingResult =
  | { kind: 'revoked_key' }
  | { kind: 'duplicate_key' }
  | { kind: 'invalid_or_expired' }
  | { kind: 'already_claimed'; runner: RunnerRecord; pairingId: string }
  | { kind: 'claimed'; runner: RunnerRecord; pairingId: string };

export interface ByocStore {
  getSettings(): ByocSettingsRecord;
  ensureGatewayKey(): { secretHex: string; keyRef: string };
  saveGatewayPort(port: number): void;
  updateSettings(input: {
    version: number;
    relayMode: RelayMode;
    relayUrl: string | null;
    accountSessionLimit?: number;
  }): ByocSettingsRecord;
  createPairing(userId: string, secretHash: string, expiresAt: number): PairingRecord;
  getPairing(userId: string, pairingId: string): PairingRecord | undefined;
  cancelPairing(userId: string, pairingId: string): boolean;
  sweepExpiredPairings(): number;
  hasActivePairing(): boolean;
  claimPairing(input: {
    secretHash: string;
    publicKey: string;
    name: string;
    platform: RunnerPlatform;
    arch: RunnerArch;
    version: string;
    protocolVersion: number;
  }): ClaimPairingResult;
  listRunners(userId: string): RunnerRecord[];
  listAllRunnersForUser(userId: string): RunnerRecord[];
  getPublishedRevision(runnerId: string, connectionId: string): number;
  recordPublishedRevision(runnerId: string, connectionId: string, revision: number): void;
  saveArtifactSnapshot(runnerId: string, revision: number, payloadJson: string): string;
  getArtifactSnapshot(runnerId: string, revision: number): string | null;
  getRunner(userId: string, runnerId: string): RunnerRecord | undefined;
  getRunnerById(runnerId: string): RunnerRecord | undefined;
  getRunnerByKey(publicKey: string): RunnerRecord | undefined;
  listActiveRunners(): RunnerRecord[];
  getCopilotTokenLent(runnerId: string): boolean;
  setCopilotTokenLent(runnerId: string, lent: boolean): void;
  policyKeys(): { allowedKeys: string[]; revokedKeys: string[]; allowPairing: boolean };
  recordHello(
    runnerId: string,
    patch: {
      version: string;
      platform: RunnerPlatform;
      arch: RunnerArch;
      capacity: number;
      linkPath: LinkPath | null;
      engineAvailable?: boolean | undefined;
    },
  ): RunnerRecord | undefined;
  recordHeartbeat(
    runnerId: string,
    patch: {
      capacity: number;
      runningSessions: number;
      parkedSessions: number;
      linkPath: LinkPath | null;
      engineAvailable?: boolean | undefined;
    },
  ): RunnerRecord | undefined;
  updateRunner(
    userId: string,
    runnerId: string,
    patch: { name?: string; isDefault?: boolean },
  ): RunnerRecord | undefined;
  unpairRunner(
    runnerId: string,
    userId?: string,
  ):
    | { runner: RunnerRecord; priorTokens: Tokens | null; canceledFlowCount: number; canceledFlowTokens: Tokens[] }
    | undefined;
  createCopilotFlow(input: {
    id: string;
    runnerId: string;
    userId: string;
    sessionHash: string;
    expiresAt: number;
    nextPoll: number;
    intervalMs: number;
    secret: { userCode: string; deviceCode: string };
  }): { flow: RunnerCopilotFlowRecord; replacedTokens: Tokens | null };
  getCopilotFlow(userId: string, runnerId: string, flowId: string): RunnerCopilotFlowRecord | undefined;
  getActiveCopilotFlowForRunner(runnerId: string): { flow: RunnerCopilotFlowRecord; userCode: string } | undefined;
  listDueCopilotFlows(): { flow: RunnerCopilotFlowRecord; secret: PendingCopilotFlowSecret }[];
  bumpCopilotFlowPoll(flowId: string, nextPoll: number, intervalMs: number): void;
  checkpointCopilotFlowTokens(flowId: string, secret: { userCode: string; tokens: Tokens }): boolean;
  markCopilotFlowReady(
    flowId: string,
    readySecret: { userCode: string; tokens: Tokens; identity: { subject: string; host: string } },
  ): boolean;
  finishCopilotFlow(
    flowId: string,
    state: 'cancelled' | 'expired' | 'failed',
  ): { finished: boolean; orphanedTokens: Tokens | null };
  sweepExpiredCopilotFlows(): { count: number; orphanedTokens: Tokens[] };
  completeCopilotGrant(input: {
    userId: string;
    runnerId: string;
    flowId: string;
    identityId: string;
    hostId: string;
    registrationBinding: string;
    tokens: Tokens;
  }): RunnerRecord;
  readRunnerCopilotFlowSecret(flowId: string, credentialRef: string): unknown;
}

interface SettingsRow {
  version: number;
  gateway_key_ref: string | null;
  gateway_port: number | null;
  relay_mode: RelayMode;
  relay_url: string | null;
  account_session_limit: number;
  updated_at: number;
}

interface RunnerRow {
  id: string;
  user_id: string;
  public_key: string;
  name: string;
  platform: RunnerPlatform;
  arch: RunnerArch;
  version: string;
  protocol_version: number;
  state: RunnerState;
  is_default: number;
  metadata_revision: number;
  capacity: number;
  running_sessions: number;
  parked_sessions: number;
  engine_available: number;
  copilot_token_lent: number;
  link_path: LinkPath | null;
  connected_at: number | null;
  last_heartbeat_at: number | null;
  created_at: number;
  updated_at: number;
  unpaired_at: number | null;
}

interface PairingRow {
  id: string;
  user_id: string;
  secret_hash: string;
  state: PairingState;
  expires_at: number;
  runner_id: string | null;
  created_at: number;
  updated_at: number;
}

interface FlowRow {
  id: string;
  runner_id: string;
  user_id: string;
  session_hash: string;
  state: RunnerCopilotFlowState;
  credential_ref: string | null;
  expires_at: number;
  next_poll: number;
  interval_ms: number;
}

const gatewayKeyBinding = JSON.stringify(['byoc', 'gateway-key', 'v1']);
const copilotFlowBinding = (flowId: string) => `runner-copilot-flow:${flowId}`;

const defaultSettings: ByocSettingsRecord = {
  version: 0,
  gatewayKeyRef: null,
  gatewayPort: null,
  relayMode: 'none',
  relayUrl: null,
  accountSessionLimit: 3,
  updatedAt: 0,
};

function mapSettings(row: SettingsRow | undefined): ByocSettingsRecord {
  if (!row) return { ...defaultSettings };
  return {
    version: row.version,
    gatewayKeyRef: row.gateway_key_ref,
    gatewayPort: row.gateway_port,
    relayMode: row.relay_mode,
    relayUrl: row.relay_url,
    accountSessionLimit: row.account_session_limit,
    updatedAt: row.updated_at,
  };
}

function mapRunner(row: RunnerRow, copilotGrantState: RunnerCopilotGrantState | null): RunnerRecord {
  return {
    id: row.id,
    userId: row.user_id,
    publicKey: row.public_key,
    name: row.name,
    platform: row.platform,
    arch: row.arch,
    version: row.version,
    protocolVersion: row.protocol_version,
    state: row.state,
    isDefault: row.is_default === 1,
    metadataRevision: row.metadata_revision,
    capacity: row.capacity,
    runningSessions: row.running_sessions,
    parkedSessions: row.parked_sessions,
    engineAvailable: row.engine_available === 1,
    copilotTokenLent: row.copilot_token_lent === 1,
    linkPath: row.link_path,
    connectedAt: row.connected_at,
    lastHeartbeatAt: row.last_heartbeat_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    unpairedAt: row.unpaired_at,
    copilotGrantState,
  };
}

function mapPairing(row: PairingRow): PairingRecord {
  return {
    id: row.id,
    userId: row.user_id,
    secretHash: row.secret_hash,
    state: row.state,
    expiresAt: row.expires_at,
    runnerId: row.runner_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapFlow(row: FlowRow): RunnerCopilotFlowRecord {
  return {
    id: row.id,
    runnerId: row.runner_id,
    userId: row.user_id,
    sessionHash: row.session_hash,
    state: row.state,
    credentialRef: row.credential_ref,
    expiresAt: row.expires_at,
    nextPoll: row.next_poll,
    intervalMs: row.interval_ms,
  };
}

export function createByocStore(
  db: SQLite.Database,
  vault: CredentialVault,
  now: () => number = Date.now,
  runnerGrants: RunnerCopilotGrantStore = createRunnerCopilotGrantStore(db, vault, now),
): ByocStore {
  const selectSettings = db.prepare<[], SettingsRow>(
    'SELECT version, gateway_key_ref, gateway_port, relay_mode, relay_url, account_session_limit, updated_at FROM byoc_settings WHERE singleton = 1',
  );
  const selectRunnerById = db.prepare<[string], RunnerRow>('SELECT * FROM runners WHERE id = ?');
  const selectRunnerByUserAndId = db.prepare<[string, string], RunnerRow>(
    'SELECT * FROM runners WHERE user_id = ? AND id = ?',
  );
  const selectRunnerByKey = db.prepare<[string], RunnerRow>('SELECT * FROM runners WHERE public_key = ?');
  const selectRunnersByUser = db.prepare<[string], RunnerRow>(
    "SELECT * FROM runners WHERE user_id = ? AND state <> 'unpaired' ORDER BY is_default DESC, created_at ASC, id ASC",
  );
  const selectAllRunnersByUser = db.prepare<[string], RunnerRow>(
    'SELECT * FROM runners WHERE user_id = ? ORDER BY is_default DESC, created_at ASC, id ASC',
  );
  const selectPublishedRevision = db.prepare<[string, string], { published_revision: number }>(
    'SELECT published_revision FROM runner_artifact_publications WHERE runner_id = ? AND connection_id = ?',
  );
  const selectArtifactSnapshot = db.prepare<[string, number], { payload_json: string }>(
    'SELECT payload_json FROM runner_artifact_snapshots WHERE runner_id = ? AND revision = ?',
  );
  const selectPairingByIdAndUser = db.prepare<[string, string], PairingRow>(
    'SELECT * FROM runner_pairings WHERE id = ? AND user_id = ?',
  );
  const selectFlowById = db.prepare<[string, string, string], FlowRow>(
    'SELECT * FROM runner_copilot_flows WHERE id = ? AND runner_id = ? AND user_id = ?',
  );

  function getSettings(): ByocSettingsRecord {
    return mapSettings(selectSettings.get());
  }

  function sweepExpiredPairings(): number {
    const at = now();
    return db.prepare(
      "UPDATE runner_pairings SET state = 'expired', updated_at = ? WHERE state = 'waiting' AND expires_at <= ?",
    ).run(at, at).changes;
  }

  function hasActivePairing(): boolean {
    const row = db.prepare<[number], { present: number }>(
      "SELECT 1 AS present FROM runner_pairings WHERE state = 'waiting' AND expires_at > ? LIMIT 1",
    ).get(now());
    return row !== undefined;
  }

  function extractFlowTokens(flowId: string, credentialRef: string | null): Tokens | null {
    if (!credentialRef) return null;
    const secret = vault.get<{ tokens?: Tokens }>(credentialRef, copilotFlowBinding(flowId));
    return secret?.tokens ?? null;
  }

  function sweepExpiredCopilotFlows(): { count: number; orphanedTokens: Tokens[] } {
    const outcome = db.transaction(() => {
      const at = now();
      const rows = db.prepare<[number], { id: string; credential_ref: string | null }>(
        "SELECT id, credential_ref FROM runner_copilot_flows WHERE state IN ('pending', 'ready') AND expires_at <= ?",
      ).all(at);
      if (rows.length === 0) return { count: 0, entries: [] as Array<{ id: string; ref: string }> };
      const result = db.prepare(
        "UPDATE runner_copilot_flows SET state = 'expired', credential_ref = NULL WHERE state IN ('pending', 'ready') AND expires_at <= ?",
      ).run(at);
      const entries = rows
        .filter((r): r is { id: string; credential_ref: string } => r.credential_ref !== null)
        .map((r) => ({ id: r.id, ref: r.credential_ref }));
      return { count: result.changes, entries };
    }).immediate();
    const orphanedTokens: Tokens[] = [];
    for (const entry of outcome.entries) {
      const tokens = extractFlowTokens(entry.id, entry.ref);
      if (tokens) orphanedTokens.push(tokens);
      vault.delete(entry.ref);
    }
    return { count: outcome.count, orphanedTokens };
  }

  function deleteVaultRef(ref: string | null): void {
    if (ref) vault.delete(ref);
  }

  function readGatewayKey(keyRef: string): { secretHex: string; keyRef: string } {
    const stored = vault.get<{ secretHex: string }>(keyRef, gatewayKeyBinding);
    if (!stored) throw new Error('Gateway key missing from credential vault.');
    return { secretHex: stored.secretHex, keyRef };
  }

  return {
    getSettings,

    ensureGatewayKey(): { secretHex: string; keyRef: string } {
      const existingRef = selectSettings.get()?.gateway_key_ref;
      if (existingRef) return readGatewayKey(existingRef);

      const secretHex = randomBytes(32).toString('hex');
      const newRef = vault.put(gatewayKeyBinding, { secretHex });
      let outcome: { won: boolean; keyRef: string };
      try {
        outcome = db.transaction(() => {
          const currentRef = selectSettings.get()?.gateway_key_ref;
          if (currentRef) return { won: false, keyRef: currentRef };
          db.prepare(`
            INSERT INTO byoc_settings (singleton, version, gateway_key_ref, updated_at)
            VALUES (1, 0, ?, ?)
            ON CONFLICT(singleton) DO UPDATE SET
              gateway_key_ref = excluded.gateway_key_ref,
              updated_at = excluded.updated_at
          `).run(newRef, now());
          return { won: true, keyRef: newRef };
        }).immediate();
      } catch (error) {
        vault.delete(newRef);
        throw error;
      }

      if (!outcome.won) {
        vault.delete(newRef);
        return readGatewayKey(outcome.keyRef);
      }
      return { secretHex, keyRef: newRef };
    },

    saveGatewayPort(port: number): void {
      db.prepare(`
        INSERT INTO byoc_settings (singleton, version, gateway_port, updated_at)
        VALUES (1, 0, ?, ?)
        ON CONFLICT(singleton) DO UPDATE SET
          gateway_port = excluded.gateway_port,
          updated_at = excluded.updated_at
      `).run(port, now());
    },

    updateSettings(input): ByocSettingsRecord {
      return db.transaction(() => {
        const current = getSettings();
        if (current.version !== input.version) throw new ApiFailure('SETTINGS_CHANGED');
        const nextLimit = input.accountSessionLimit ?? current.accountSessionLimit;
        db.prepare(`
          INSERT INTO byoc_settings (singleton, version, relay_mode, relay_url, account_session_limit, updated_at)
          VALUES (1, ?, ?, ?, ?, ?)
          ON CONFLICT(singleton) DO UPDATE SET
            version = excluded.version,
            relay_mode = excluded.relay_mode,
            relay_url = excluded.relay_url,
            account_session_limit = excluded.account_session_limit,
            updated_at = excluded.updated_at
        `).run(input.version + 1, input.relayMode, input.relayUrl, nextLimit, now());
        return getSettings();
      }).immediate();
    },

    createPairing(userId: string, secretHash: string, expiresAt: number): PairingRecord {
      const id = randomUUID();
      const at = now();
      db.prepare(`
        INSERT INTO runner_pairings (id, user_id, secret_hash, state, expires_at, runner_id, created_at, updated_at)
        VALUES (?, ?, ?, 'waiting', ?, NULL, ?, ?)
      `).run(id, userId, secretHash, expiresAt, at, at);
      return mapPairing(selectPairingByIdAndUser.get(id, userId)!);
    },

    getPairing(userId: string, pairingId: string): PairingRecord | undefined {
      sweepExpiredPairings();
      const row = selectPairingByIdAndUser.get(pairingId, userId);
      return row ? mapPairing(row) : undefined;
    },

    cancelPairing(userId: string, pairingId: string): boolean {
      sweepExpiredPairings();
      const result = db.prepare(
        "UPDATE runner_pairings SET state = 'expired', updated_at = ? WHERE id = ? AND user_id = ? AND state = 'waiting'",
      ).run(now(), pairingId, userId);
      return result.changes > 0;
    },

    sweepExpiredPairings,
    hasActivePairing,

    claimPairing(input): ClaimPairingResult {
      return db.transaction((): ClaimPairingResult => {
        const existingRunner = selectRunnerByKey.get(input.publicKey);
        if (existingRunner) {
          if (existingRunner.state === 'unpaired') {
            return { kind: 'revoked_key' };
          }
          const matchedPairing = db.prepare<[string, string], { id: string }>(
            "SELECT id FROM runner_pairings WHERE secret_hash = ? AND runner_id = ? AND state IN ('needs_copilot', 'paired')",
          ).get(input.secretHash, existingRunner.id);
          if (matchedPairing) {
            return {
              kind: 'already_claimed',
              runner: mapRunner(existingRunner, runnerGrants.getState(existingRunner.id)),
              pairingId: matchedPairing.id,
            };
          }
          return { kind: 'duplicate_key' };
        }

        const at = now();
        const pairing = db.prepare<[string, number], PairingRow>(
          "SELECT * FROM runner_pairings WHERE secret_hash = ? AND state = 'waiting' AND expires_at > ?",
        ).get(input.secretHash, at);
        if (!pairing) return { kind: 'invalid_or_expired' };

        const hasDefault = db.prepare<[string], { present: number }>(
          "SELECT 1 AS present FROM runners WHERE user_id = ? AND is_default = 1 AND state <> 'unpaired' LIMIT 1",
        ).get(pairing.user_id) !== undefined;
        const runnerId = randomUUID();
        db.prepare(`
          INSERT INTO runners (
            id, user_id, public_key, name, platform, arch, version, protocol_version,
            state, is_default, metadata_revision, capacity, running_sessions, parked_sessions,
            link_path, connected_at, last_heartbeat_at, created_at, updated_at, unpaired_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'needs_copilot', ?, 1, 0, 0, 0, NULL, NULL, NULL, ?, ?, NULL)
        `).run(
          runnerId,
          pairing.user_id,
          input.publicKey,
          input.name,
          input.platform,
          input.arch,
          input.version,
          input.protocolVersion,
          hasDefault ? 0 : 1,
          at,
          at,
        );
        db.prepare(
          "UPDATE runner_pairings SET state = 'needs_copilot', runner_id = ?, updated_at = ? WHERE id = ? AND state = 'waiting'",
        ).run(runnerId, at, pairing.id);

        return {
          kind: 'claimed',
          runner: mapRunner(selectRunnerById.get(runnerId)!, runnerGrants.getState(runnerId)),
          pairingId: pairing.id,
        };
      }).immediate();
    },

    listRunners(userId: string): RunnerRecord[] {
      const grantStates = runnerGrants.listStatesForUser(userId);
      return selectRunnersByUser.all(userId).map((row) => mapRunner(row, grantStates.get(row.id) ?? null));
    },

    listAllRunnersForUser(userId: string): RunnerRecord[] {
      const grantStates = runnerGrants.listStatesForUser(userId);
      return selectAllRunnersByUser.all(userId).map((row) => mapRunner(row, grantStates.get(row.id) ?? null));
    },

    getPublishedRevision(runnerId: string, connectionId: string): number {
      return selectPublishedRevision.get(runnerId, connectionId)?.published_revision ?? 0;
    },

    recordPublishedRevision(runnerId: string, connectionId: string, revision: number): void {
      db.prepare(`
        INSERT INTO runner_artifact_publications (runner_id, connection_id, published_revision, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(runner_id, connection_id) DO UPDATE SET
          published_revision = max(published_revision, excluded.published_revision),
          updated_at = excluded.updated_at
      `).run(runnerId, connectionId, revision, now());
    },

    saveArtifactSnapshot(runnerId: string, revision: number, payloadJson: string): string {
      db.prepare(`
        INSERT INTO runner_artifact_snapshots (runner_id, revision, payload_json, created_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(runner_id, revision) DO NOTHING
      `).run(runnerId, revision, payloadJson, now());
      return selectArtifactSnapshot.get(runnerId, revision)!.payload_json;
    },

    getArtifactSnapshot(runnerId: string, revision: number): string | null {
      return selectArtifactSnapshot.get(runnerId, revision)?.payload_json ?? null;
    },

    getRunner(userId: string, runnerId: string): RunnerRecord | undefined {
      const row = selectRunnerByUserAndId.get(userId, runnerId);
      return row ? mapRunner(row, runnerGrants.getState(row.id)) : undefined;
    },

    getRunnerById(runnerId: string): RunnerRecord | undefined {
      const row = selectRunnerById.get(runnerId);
      return row ? mapRunner(row, runnerGrants.getState(row.id)) : undefined;
    },

    getRunnerByKey(publicKey: string): RunnerRecord | undefined {
      const row = selectRunnerByKey.get(publicKey);
      return row ? mapRunner(row, runnerGrants.getState(row.id)) : undefined;
    },

    listActiveRunners(): RunnerRecord[] {
      const rows = db.prepare<[], RunnerRow>(
        "SELECT * FROM runners WHERE state <> 'unpaired' ORDER BY is_default DESC, created_at ASC, id ASC",
      ).all();
      return rows.map((row) => mapRunner(row, runnerGrants.getState(row.id)));
    },

    getCopilotTokenLent(runnerId: string): boolean {
      const row = db.prepare<[string], { copilot_token_lent: number }>(
        'SELECT copilot_token_lent FROM runners WHERE id = ?',
      ).get(runnerId);
      return row?.copilot_token_lent === 1;
    },

    setCopilotTokenLent(runnerId: string, lent: boolean): void {
      db.prepare('UPDATE runners SET copilot_token_lent = ?, updated_at = ? WHERE id = ?')
        .run(lent ? 1 : 0, now(), runnerId);
    },

    policyKeys(): { allowedKeys: string[]; revokedKeys: string[]; allowPairing: boolean } {
      const allowedKeys = db.prepare<[], { public_key: string }>(
        "SELECT public_key FROM runners WHERE state <> 'unpaired' ORDER BY id ASC",
      ).all().map((r) => r.public_key);
      const revokedKeys = db.prepare<[], { public_key: string }>(
        "SELECT public_key FROM runners WHERE state = 'unpaired' ORDER BY id ASC",
      ).all().map((r) => r.public_key);
      return { allowedKeys, revokedKeys, allowPairing: hasActivePairing() };
    },

    recordHello(runnerId, patch): RunnerRecord | undefined {
      const at = now();
      const engineParam = patch.engineAvailable === undefined ? null : (patch.engineAvailable ? 1 : 0);
      const result = db.prepare(`
        UPDATE runners
        SET version = ?, platform = ?, arch = ?, capacity = ?, link_path = ?,
            engine_available = COALESCE(?, engine_available),
            connected_at = ?, last_heartbeat_at = ?, updated_at = ?
        WHERE id = ? AND state <> 'unpaired'
      `).run(patch.version, patch.platform, patch.arch, patch.capacity, patch.linkPath, engineParam, at, at, at, runnerId);
      if (result.changes === 0) return undefined;
      return mapRunner(selectRunnerById.get(runnerId)!, runnerGrants.getState(runnerId));
    },

    recordHeartbeat(runnerId, patch): RunnerRecord | undefined {
      const at = now();
      const engineParam = patch.engineAvailable === undefined ? null : (patch.engineAvailable ? 1 : 0);
      const result = db.prepare(`
        UPDATE runners
        SET capacity = ?, running_sessions = ?, parked_sessions = ?, link_path = ?,
            engine_available = COALESCE(?, engine_available),
            last_heartbeat_at = ?, updated_at = ?
        WHERE id = ? AND state <> 'unpaired'
      `).run(
        patch.capacity,
        patch.runningSessions,
        patch.parkedSessions,
        patch.linkPath,
        engineParam,
        at,
        at,
        runnerId,
      );
      if (result.changes === 0) return undefined;
      return mapRunner(selectRunnerById.get(runnerId)!, runnerGrants.getState(runnerId));
    },

    updateRunner(userId, runnerId, patch): RunnerRecord | undefined {
      return db.transaction(() => {
        const existing = selectRunnerByUserAndId.get(userId, runnerId);
        if (!existing) return undefined;
        if (existing.state === 'unpaired') throw new ApiFailure('ACTION_UNAVAILABLE');

        const at = now();
        const nextName = patch.name ?? existing.name;
        const nameChanged = nextName !== existing.name;
        const nextRevision = nameChanged ? existing.metadata_revision + 1 : existing.metadata_revision;
        const nextDefault = patch.isDefault !== undefined ? (patch.isDefault ? 1 : 0) : existing.is_default;

        if (patch.isDefault === true) {
          db.prepare(
            "UPDATE runners SET is_default = 0, updated_at = ? WHERE user_id = ? AND is_default = 1 AND id <> ? AND state <> 'unpaired'",
          ).run(at, userId, runnerId);
        }

        db.prepare(
          'UPDATE runners SET name = ?, is_default = ?, metadata_revision = ?, updated_at = ? WHERE id = ? AND user_id = ?',
        ).run(nextName, nextDefault, nextRevision, at, runnerId, userId);

        return mapRunner(selectRunnerByUserAndId.get(userId, runnerId)!, runnerGrants.getState(runnerId));
      }).immediate();
    },

    unpairRunner(runnerId: string, userId?: string) {
      const revoke = runnerGrants.prepareRevoke(runnerId);
      const outcome = db.transaction(() => {
        const existing = userId !== undefined
          ? selectRunnerByUserAndId.get(userId, runnerId)
          : selectRunnerById.get(runnerId);
        if (!existing) return null;

        if (existing.state === 'unpaired') {
          return {
            runner: mapRunner(existing, runnerGrants.getState(existing.id)),
            didUnpair: false,
            priorTokens: null as Tokens | null,
            canceledFlowCount: 0,
            activeFlowEntries: [] as Array<{ id: string; ref: string }>,
          };
        }

        const at = now();
        revoke.applyInTransaction(at);

        const activeFlows = db.prepare<[string], { id: string; credential_ref: string | null }>(
          "SELECT id, credential_ref FROM runner_copilot_flows WHERE runner_id = ? AND state IN ('pending', 'ready')",
        ).all(runnerId);
        const activeFlowEntries = activeFlows
          .filter((flow): flow is { id: string; credential_ref: string } => flow.credential_ref !== null)
          .map((flow) => ({ id: flow.id, ref: flow.credential_ref }));

        const flowResult = db.prepare(
          "UPDATE runner_copilot_flows SET state = 'cancelled', credential_ref = NULL WHERE runner_id = ? AND state IN ('pending', 'ready')",
        ).run(runnerId);

        db.prepare(`
          UPDATE runners
          SET state = 'unpaired', is_default = 0, unpaired_at = ?, updated_at = ?, metadata_revision = metadata_revision + 1
          WHERE id = ?
        `).run(at, at, runnerId);

        return {
          runner: mapRunner(selectRunnerById.get(runnerId)!, runnerGrants.getState(runnerId)),
          didUnpair: true,
          priorTokens: revoke.priorTokens,
          canceledFlowCount: flowResult.changes,
          activeFlowEntries,
        };
      }).immediate();

      if (!outcome) return undefined;
      if (outcome.didUnpair) {
        revoke.cleanupAfterCommit();
      }
      const canceledFlowTokens: Tokens[] = [];
      for (const entry of outcome.activeFlowEntries) {
        const tokens = extractFlowTokens(entry.id, entry.ref);
        if (tokens) canceledFlowTokens.push(tokens);
        vault.delete(entry.ref);
      }
      return {
        runner: outcome.runner,
        priorTokens: outcome.priorTokens,
        canceledFlowCount: outcome.canceledFlowCount,
        canceledFlowTokens,
      };
    },

    createCopilotFlow(input): { flow: RunnerCopilotFlowRecord; replacedTokens: Tokens | null } {
      const credentialRef = vault.put(copilotFlowBinding(input.id), input.secret);
      let outcome: { flow: RunnerCopilotFlowRecord; replacedEntries: Array<{ id: string; ref: string }> };
      try {
        outcome = db.transaction(() => {
          const at = now();
          const runner = selectRunnerByUserAndId.get(input.userId, input.runnerId);
          if (!runner) throw new ApiFailure('NOT_FOUND');
          const grantState = runnerGrants.getState(runner.id);
          const allowed =
            runner.state === 'needs_copilot'
            || (runner.state === 'paired' && grantState === 'needs_reauth');
          if (!allowed) throw new ApiFailure('ACTION_UNAVAILABLE');

          const activeRows = db.prepare<
            [string],
            { id: string; session_hash: string; credential_ref: string | null; expires_at: number }
          >(
            "SELECT id, session_hash, credential_ref, expires_at FROM runner_copilot_flows WHERE runner_id = ? AND state IN ('pending', 'ready')",
          ).all(input.runnerId);
          const expiredRows = activeRows.filter((row) => row.expires_at <= at);
          const liveRows = activeRows.filter((row) => row.expires_at > at);
          if (liveRows.some((row) => row.session_hash === input.sessionHash)) {
            throw new ApiFailure('AUTH_FLOW_ACTIVE');
          }

          const replacedEntries: Array<{ id: string; ref: string }> = [];
          if (expiredRows.length > 0) {
            for (const row of expiredRows) {
              if (row.credential_ref) replacedEntries.push({ id: row.id, ref: row.credential_ref });
            }
            db.prepare(
              "UPDATE runner_copilot_flows SET state = 'expired', credential_ref = NULL WHERE runner_id = ? AND state IN ('pending', 'ready') AND expires_at <= ?",
            ).run(input.runnerId, at);
          }
          if (liveRows.length > 0) {
            for (const row of liveRows) {
              if (row.credential_ref) replacedEntries.push({ id: row.id, ref: row.credential_ref });
            }
            db.prepare(
              "UPDATE runner_copilot_flows SET state = 'cancelled', credential_ref = NULL WHERE runner_id = ? AND state IN ('pending', 'ready') AND session_hash <> ?",
            ).run(input.runnerId, input.sessionHash);
          }

          db.prepare(`
            INSERT INTO runner_copilot_flows (
              id, runner_id, user_id, session_hash, state, credential_ref, expires_at, next_poll, interval_ms
            ) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?)
          `).run(
            input.id,
            input.runnerId,
            input.userId,
            input.sessionHash,
            credentialRef,
            input.expiresAt,
            input.nextPoll,
            input.intervalMs,
          );
          return {
            flow: mapFlow(selectFlowById.get(input.id, input.runnerId, input.userId)!),
            replacedEntries,
          };
        }).immediate();
      } catch (error) {
        vault.delete(credentialRef);
        throw error;
      }

      let replacedTokens: Tokens | null = null;
      for (const entry of outcome.replacedEntries) {
        const tokens = extractFlowTokens(entry.id, entry.ref);
        if (tokens && !replacedTokens) replacedTokens = tokens;
        vault.delete(entry.ref);
      }
      return { flow: outcome.flow, replacedTokens };
    },

    getCopilotFlow(userId: string, runnerId: string, flowId: string): RunnerCopilotFlowRecord | undefined {
      const row = selectFlowById.get(flowId, runnerId, userId);
      if (!row) return undefined;
      if ((row.state === 'pending' || row.state === 'ready') && row.expires_at <= now()) {
        return { ...mapFlow(row), state: 'expired', credentialRef: null };
      }
      return mapFlow(row);
    },

    getActiveCopilotFlowForRunner(runnerId: string): { flow: RunnerCopilotFlowRecord; userCode: string } | undefined {
      const row = db.prepare<[string, number], FlowRow>(
        "SELECT * FROM runner_copilot_flows WHERE runner_id = ? AND state IN ('pending', 'ready') AND expires_at > ?",
      ).get(runnerId, now());
      if (!row?.credential_ref) return undefined;
      const secret = vault.get<{ userCode: string }>(row.credential_ref, copilotFlowBinding(row.id));
      if (!secret) return undefined;
      return { flow: mapFlow(row), userCode: secret.userCode };
    },

    listDueCopilotFlows(): { flow: RunnerCopilotFlowRecord; secret: PendingCopilotFlowSecret }[] {
      const at = now();
      const rows = db.prepare<[number, number], FlowRow>(`
        SELECT * FROM runner_copilot_flows
        WHERE state = 'pending' AND next_poll <= ? AND expires_at > ? AND credential_ref IS NOT NULL
        ORDER BY next_poll ASC, id ASC
      `).all(at, at);
      const results: { flow: RunnerCopilotFlowRecord; secret: PendingCopilotFlowSecret }[] = [];
      for (const row of rows) {
        const secret = vault.get<PendingCopilotFlowSecret>(row.credential_ref!, copilotFlowBinding(row.id));
        if (secret) results.push({ flow: mapFlow(row), secret });
      }
      return results;
    },

    bumpCopilotFlowPoll(flowId: string, nextPoll: number, intervalMs: number): void {
      db.prepare("UPDATE runner_copilot_flows SET next_poll = ?, interval_ms = ? WHERE id = ? AND state = 'pending'")
        .run(nextPoll, intervalMs, flowId);
    },

    checkpointCopilotFlowTokens(flowId: string, secret: { userCode: string; tokens: Tokens }): boolean {
      const newRef = vault.put(copilotFlowBinding(flowId), secret);
      let outcome: { updated: boolean; oldRef: string | null };
      try {
        outcome = db.transaction(() => {
          const at = now();
          const row = db.prepare<[string, number], { credential_ref: string | null }>(
            "SELECT credential_ref FROM runner_copilot_flows WHERE id = ? AND state = 'pending' AND expires_at > ?",
          ).get(flowId, at);
          if (!row) return { updated: false, oldRef: null };
          const result = db.prepare(
            "UPDATE runner_copilot_flows SET credential_ref = ? WHERE id = ? AND state = 'pending' AND expires_at > ?",
          ).run(newRef, flowId, at);
          return { updated: result.changes === 1, oldRef: row.credential_ref };
        }).immediate();
      } catch (error) {
        vault.delete(newRef);
        throw error;
      }

      if (!outcome.updated) {
        vault.delete(newRef);
        return false;
      }
      deleteVaultRef(outcome.oldRef);
      return true;
    },

    markCopilotFlowReady(flowId, readySecret): boolean {
      const newRef = vault.put(copilotFlowBinding(flowId), readySecret);
      let outcome: { updated: boolean; oldRef: string | null };
      try {
        outcome = db.transaction(() => {
          const at = now();
          const row = db.prepare<[string, number], { credential_ref: string | null }>(
            "SELECT credential_ref FROM runner_copilot_flows WHERE id = ? AND state = 'pending' AND expires_at > ?",
          ).get(flowId, at);
          if (!row) return { updated: false, oldRef: null };
          const result = db.prepare(
            "UPDATE runner_copilot_flows SET state = 'ready', credential_ref = ? WHERE id = ? AND state = 'pending' AND expires_at > ?",
          ).run(newRef, flowId, at);
          return { updated: result.changes === 1, oldRef: row.credential_ref };
        }).immediate();
      } catch (error) {
        vault.delete(newRef);
        throw error;
      }

      if (!outcome.updated) {
        vault.delete(newRef);
        return false;
      }
      deleteVaultRef(outcome.oldRef);
      return true;
    },

    finishCopilotFlow(
      flowId: string,
      state: 'cancelled' | 'expired' | 'failed',
    ): { finished: boolean; orphanedTokens: Tokens | null } {
      const outcome = db.transaction(() => {
        const row = db.prepare<[string], { credential_ref: string | null }>(
          "SELECT credential_ref FROM runner_copilot_flows WHERE id = ? AND state IN ('pending', 'ready')",
        ).get(flowId);
        if (!row) return { finished: false, oldRef: null as string | null };
        const result = db.prepare(
          "UPDATE runner_copilot_flows SET state = ?, credential_ref = NULL WHERE id = ? AND state IN ('pending', 'ready')",
        ).run(state, flowId);
        return { finished: result.changes === 1, oldRef: row.credential_ref };
      }).immediate();

      if (!outcome.finished) return { finished: false, orphanedTokens: null };
      const orphanedTokens = extractFlowTokens(flowId, outcome.oldRef);
      deleteVaultRef(outcome.oldRef);
      return { finished: true, orphanedTokens };
    },

    sweepExpiredCopilotFlows,

    completeCopilotGrant(input): RunnerRecord {
      const upsert = runnerGrants.prepareUpsert({
        runnerId: input.runnerId,
        userId: input.userId,
        identityId: input.identityId,
        hostId: input.hostId,
        registrationBinding: input.registrationBinding,
        tokens: input.tokens,
      });
      let outcome: { runner: RunnerRecord; flowRef: string | null };
      try {
        outcome = db.transaction(() => {
          const at = now();
          const runner = selectRunnerByUserAndId.get(input.userId, input.runnerId);
          if (!runner) throw new ApiFailure('NOT_FOUND');
          if (runner.state === 'unpaired') throw new ApiFailure('ACTION_UNAVAILABLE');

          const flow = selectFlowById.get(input.flowId, input.runnerId, input.userId);
          if (!flow || flow.state !== 'ready' || flow.expires_at <= at) {
            throw new ApiFailure('AUTH_FLOW_NOT_READY');
          }

          upsert.applyInTransaction(at);

          db.prepare("UPDATE runner_copilot_flows SET state = 'complete', credential_ref = NULL WHERE id = ? AND state = 'ready'")
            .run(input.flowId);

          db.prepare(`
            UPDATE runners
            SET state = 'paired', metadata_revision = metadata_revision + 1, updated_at = ?
            WHERE id = ? AND user_id = ? AND state <> 'unpaired'
          `).run(at, input.runnerId, input.userId);

          db.prepare(
            "UPDATE runner_pairings SET state = 'paired', updated_at = ? WHERE runner_id = ? AND state = 'needs_copilot'",
          ).run(at, input.runnerId);

          return {
            runner: mapRunner(
              selectRunnerByUserAndId.get(input.userId, input.runnerId)!,
              runnerGrants.getState(input.runnerId),
            ),
            flowRef: flow.credential_ref,
          };
        }).immediate();
      } catch (error) {
        upsert.compensate();
        throw error;
      }

      upsert.cleanupAfterCommit();
      deleteVaultRef(outcome.flowRef);
      return outcome.runner;
    },

    readRunnerCopilotFlowSecret(flowId: string, credentialRef: string): unknown {
      return vault.get(credentialRef, copilotFlowBinding(flowId));
    },
  };
}
