import { randomUUID } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import Value from 'typebox/value';
import type { Requester } from '../../../shared/core/types.js';
import {
  LinkedAuthorizationInputSchema, type LinkedAuthorizationInput, type LinkedFlowDto,
} from '../../../shared/slices/repo-connectors/schemas.js';
import { ApiFailure } from '../../core/http/problems.js';
import { sha256Hex } from '../../core/security/digest.js';
import { logEvent } from '../../core/telemetry/logger.js';
import { DEVICE_FLOW_SLOW_DOWN_INCREMENT_MS, PRE_AUTH_SESSION_TTL_MS } from './constants.js';
import { withVaultCompensation, type CredentialVault } from './credentials.js';
import { createGitHubDeviceFlow } from './device-flow.js';
import type { Registry } from './github-hosts.js';
import { AuthorizationDenied, type createOAuthTransport, type VerifiedAuthorization } from './oauth.js';
import type { Intent } from './records.js';
import type { Registration, Tokens } from './types.js';

interface FlowRow {
  id: string;
  user_id: string;
  session_hash: string;
  profile_id: string;
  profile_generation: number;
  purpose: 'repository' | 'copilot';
  host_id: string;
  registration_binding: string;
  intent_json: string | null;
  state: 'pending' | 'authorized' | 'failed';
  grant_id: string | null;
  reason_code: string | null;
  credential_ref: string | null;
  cleanup_ref: string | null;
  expires_at: number;
  next_poll: number;
  interval_ms: number;
}

type FlowSecret = { userCode: string } & ({ deviceCode: string } | { tokens: Tokens });

interface LinkedAuthorizationOptions {
  db: SQLite.Database;
  vault: CredentialVault;
  registry: Registry;
  fetcher: typeof fetch;
  now: () => number;
  isRequesterSession(sessionHash: string, requester: Requester): boolean;
  connectionIntent(requester: Requester, connectionId: string): Intent;
  verifyIdentity: ReturnType<typeof createOAuthTransport>['verifyIdentity'];
  persist(
    requester: Requester, sessionHash: string, registration: Registration,
    proof: VerifiedAuthorization, intent: Intent | null, confirm: (grantId: string) => void,
  ): string;
}

export function createLinkedAuthorization(options: LinkedAuthorizationOptions) {
  const { db, vault, registry, fetcher, now } = options;
  const inFlight = new Map<string, Promise<LinkedFlowDto>>();
  const select = db.prepare<[string, string], FlowRow>('SELECT * FROM identity_linked_flows WHERE id=? AND user_id=?');
  const clearReference = {
    cleanup_ref: db.prepare('UPDATE identity_linked_flows SET cleanup_ref=NULL WHERE id=? AND cleanup_ref=?'),
    credential_ref: db.prepare('UPDATE identity_linked_flows SET credential_ref=NULL WHERE id=? AND credential_ref=?'),
  };
  const vaultBinding = (id: string) => `identity-linked-flow:${id}`;

  function read(requester: Requester, id: string): FlowRow {
    const row = select.get(id, requester.id);
    if (!row) throw new ApiFailure('NOT_FOUND');
    return row;
  }

  function cleanup(row: FlowRow) {
    const fields = row.state === 'pending'
      ? ['cleanup_ref'] as const : ['cleanup_ref', 'credential_ref'] as const;
    for (const field of fields) {
      const ref = row[field];
      if (!ref) continue;
      vault.delete(ref);
      clearReference[field].run(row.id, ref);
    }
  }

  function status(row: FlowRow): LinkedFlowDto {
    cleanup(row);
    if (row.state === 'authorized' && row.grant_id) {
      return { state: 'authorized', flowId: row.id, grantId: row.grant_id };
    }
    if (row.state === 'failed' && row.reason_code) {
      return { state: 'failed', flowId: row.id, reasonCode: row.reason_code };
    }
    const secret = row.credential_ref && vault.get<FlowSecret>(row.credential_ref, vaultBinding(row.id));
    if (!secret) throw new ApiFailure('ACCESS_UNVERIFIED');
    return {
      state: 'pending', flowId: row.id, verificationUrl: `https://${row.host_id}/login/device`,
      userCode: secret.userCode, expiresAt: row.expires_at,
    };
  }

  const failFlow = db.prepare(`UPDATE identity_linked_flows
    SET state='failed',reason_code=? WHERE id=? AND user_id=?
    AND state='pending' AND credential_ref IS ?`);
  const expiredFlows = db.prepare<[number], FlowRow>(`
      SELECT * FROM identity_linked_flows WHERE state='pending' AND expires_at<=? LIMIT 32`);
  const flowsToClean = db.prepare<[], FlowRow>(`SELECT * FROM identity_linked_flows
    WHERE cleanup_ref IS NOT NULL OR (state<>'pending' AND credential_ref IS NOT NULL) LIMIT 32`);
  const deleteFinishedFlows = db.prepare(`DELETE FROM identity_linked_flows WHERE state<>'pending'
    AND credential_ref IS NULL AND cleanup_ref IS NULL AND expires_at<?`);
  const checkpointFlow = db.prepare(
    'UPDATE identity_linked_flows SET cleanup_ref=credential_ref,credential_ref=? WHERE id=?',
  );
  const claimPoll = db.prepare(`UPDATE identity_linked_flows SET next_poll=?
    WHERE id=? AND state='pending' AND next_poll<=? AND credential_ref=?`);
  const reschedulePoll = db.prepare(`UPDATE identity_linked_flows SET next_poll=?,interval_ms=?
    WHERE id=? AND state='pending'`);
  const authorizeFlow = db.prepare(`UPDATE identity_linked_flows
    SET state='authorized',grant_id=? WHERE id=?`);
  const countPending = db.prepare<[string], { total: number }>(
    "SELECT count(*) AS total FROM identity_linked_flows WHERE user_id=? AND state='pending'",
  );
  const insertFlow = db.prepare(`INSERT INTO identity_linked_flows
    (id,user_id,session_hash,profile_id,profile_generation,purpose,host_id,registration_binding,
     intent_json,state,expires_at,next_poll,interval_ms,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,'pending',?,?,0,?)`);
  const startPolling = db.prepare(`UPDATE identity_linked_flows
    SET credential_ref=?,expires_at=?,next_poll=?,interval_ms=? WHERE id=?`);

  function finish(row: FlowRow, reasonCode: string): LinkedFlowDto {
    failFlow.run(reasonCode, row.id, row.user_id, row.credential_ref);
    return status(read({ id: row.user_id }, row.id));
  }

  function evidence(row: FlowRow): { registration: Registration } | { reasonCode: string } {
    if (row.expires_at <= now()) return { reasonCode: 'AUTHORIZATION_EXPIRED' };
    if (!options.isRequesterSession(row.session_hash, { id: row.user_id })) return { reasonCode: 'AUTH_REQUIRED' };
    let profile;
    try {
      profile = registry.profile({ id: row.user_id }, row.profile_id, row.purpose);
    } catch (error) {
      if (error instanceof ApiFailure && error.code === 'NOT_FOUND') return { reasonCode: 'SNAPSHOT_CHANGED' };
      throw error;
    }
    if (
      profile.profileGeneration !== row.profile_generation ||
      profile.registration.binding !== row.registration_binding ||
      profile.registration.hostId !== row.host_id
    ) {
      return { reasonCode: 'SNAPSHOT_CHANGED' };
    }
    return { registration: profile.registration };
  }

  function assertLive(row: FlowRow): void {
    const current = read({ id: row.user_id }, row.id);
    if (current.state !== 'pending' || current.credential_ref !== row.credential_ref) {
      throw new ApiFailure('AUTH_FLOW_NOT_READY');
    }
    if ('reasonCode' in evidence(current)) throw new ApiFailure('AUTH_FLOW_NOT_READY');
  }

  function sweep() {
    const expired = expiredFlows.all(now());
    for (const row of expired) finish(row, 'AUTHORIZATION_EXPIRED');
    const obsolete = flowsToClean.all();
    for (const row of obsolete) cleanup(row);
    deleteFinishedFlows.run(now() - PRE_AUTH_SESSION_TTL_MS);
  }

  function checkpoint(row: FlowRow, secret: FlowSecret): FlowRow {
    const updated = withVaultCompensation(vault, (stage) => db.transaction(() => {
      assertLive(row);
      const ref = stage.put(vaultBinding(row.id), secret);
      checkpointFlow.run(ref, row.id);
      return read({ id: row.user_id }, row.id);
    }).immediate());
    cleanup(updated);
    return read({ id: row.user_id }, row.id);
  }

  async function poll(row: FlowRow): Promise<LinkedFlowDto> {
    if (row.state !== 'pending') return status(row);
    const current = evidence(row);
    if ('reasonCode' in current) return finish(row, current.reasonCode);
    if (!row.credential_ref) return finish(row, 'ACCESS_UNVERIFIED');
    if (row.next_poll > now()) return status(row);
    const claimed = claimPoll.run(now() + row.interval_ms, row.id, now(), row.credential_ref);
    if (!claimed.changes) return status(read({ id: row.user_id }, row.id));
    try {
      cleanup(row);
      const secret = vault.get<FlowSecret>(row.credential_ref, vaultBinding(row.id));
      if (!secret) return finish(row, 'ACCESS_UNVERIFIED');
      let tokens: Tokens;
      if ('tokens' in secret) tokens = secret.tokens;
      else {
        const client = createGitHubDeviceFlow(fetcher, now, current.registration.hostId);
        const result = await client.poll(current.registration.clientId, secret.deviceCode);
        const latest = read({ id: row.user_id }, row.id);
        if (latest.state !== 'pending') return status(latest);
        const availability = evidence(latest);
        if ('reasonCode' in availability) return finish(latest, availability.reasonCode);
        if (result.kind === 'pending') return status(read({ id: row.user_id }, row.id));
        if (result.kind === 'slow_down') {
          reschedulePoll.run(
            now() + row.interval_ms + DEVICE_FLOW_SLOW_DOWN_INCREMENT_MS,
            row.interval_ms + DEVICE_FLOW_SLOW_DOWN_INCREMENT_MS, row.id,
          );
          return status(read({ id: row.user_id }, row.id));
        }
        if (result.kind !== 'authorized') {
          return finish(row, result.kind === 'expired' ? 'AUTHORIZATION_EXPIRED' : 'ACCESS_DENIED');
        }
        tokens = result.tokens;
        row = checkpoint(row, { userCode: secret.userCode, tokens });
      }
      const proof = await options.verifyIdentity(
        current.registration, tokens, row.intent_json ? (JSON.parse(row.intent_json) as Intent).target : null,
      );
      options.persist(
        { id: row.user_id }, row.session_hash, current.registration, proof,
        row.intent_json ? JSON.parse(row.intent_json) as Intent : null,
        (grantId) => {
          assertLive(row);
          authorizeFlow.run(grantId, row.id);
        },
      );
      return status(read({ id: row.user_id }, row.id));
    } catch (error) {
      const latest = read({ id: row.user_id }, row.id);
      if (latest.state !== 'pending' && error instanceof ApiFailure) return status(latest);
      logEvent('warn', 'LINKED_AUTHORIZATION_FAILED', {
        'flow.id': row.id, code: error instanceof ApiFailure ? error.code : 'UNEXPECTED',
      });
      if (latest.state !== 'pending') throw error;
      const availability = evidence(latest);
      if ('reasonCode' in availability) return finish(latest, availability.reasonCode);
      if (error instanceof ApiFailure && error.code === 'RATE_LIMITED') {
        const retryAfter = error.retryAfter;
        const retryMs = typeof retryAfter === 'number' && Number.isFinite(retryAfter) && retryAfter >= 0
          ? Math.min(Math.ceil(retryAfter * 1_000), PRE_AUTH_SESSION_TTL_MS) : 0;
        const interval = Math.max(row.interval_ms + DEVICE_FLOW_SLOW_DOWN_INCREMENT_MS, retryMs);
        reschedulePoll.run(now() + interval, interval, row.id);
        return status(latest);
      }
      return finish(latest, error instanceof AuthorizationDenied
        ? error.reasonCode : error instanceof ApiFailure ? error.code : 'PROVIDER_ERROR');
    }
  }

  sweep();
  return {
    async begin(requester: Requester, sessionId: string, input: LinkedAuthorizationInput): Promise<LinkedFlowDto> {
      if (!options.isRequesterSession(sha256Hex(sessionId), requester)) throw new ApiFailure('AUTH_REQUIRED');
      if (!Value.Check(LinkedAuthorizationInputSchema, input) ||
        (input.purpose === 'copilot' && input.connectionId !== undefined)) throw new ApiFailure('INVALID_REQUEST');
      const profile = registry.profile(requester, input.profileId, input.purpose);
      const intent = input.connectionId ? options.connectionIntent(requester, input.connectionId) : null;
      if (intent && intent.target?.host !== profile.registration.hostId) throw new ApiFailure('INVALID_REQUEST');
      sweep();
      const id = randomUUID();
      db.transaction(() => {
        const active = countPending.get(requester.id);
        if (active && active.total >= 8) throw new ApiFailure('RATE_LIMITED', 60);
        insertFlow.run(
          id, requester.id, sha256Hex(sessionId), profile.profileId, profile.profileGeneration,
          input.purpose, profile.registration.hostId, profile.registration.binding,
          intent ? JSON.stringify(intent) : null, now() + PRE_AUTH_SESSION_TTL_MS,
          now() + PRE_AUTH_SESSION_TTL_MS, now(),
        );
      }).immediate();
      let row = read(requester, id);
      try {
        const client = createGitHubDeviceFlow(fetcher, now, profile.registration.hostId);
        const challenge = await client.start(profile.registration.clientId);
        row = withVaultCompensation(vault, (stage) => db.transaction(() => {
          assertLive(row);
          const ref = stage.put(vaultBinding(id), {
            deviceCode: challenge.deviceCode, userCode: challenge.userCode,
          } satisfies FlowSecret);
          startPolling.run(
            ref, Math.min(row.expires_at, challenge.expiresAt), now() + challenge.intervalMs,
            challenge.intervalMs, id,
          );
          return read(requester, id);
        }).immediate());
        return status(row);
      } catch (error) {
        logEvent('warn', 'LINKED_AUTHORIZATION_START_FAILED', {
          'flow.id': id, code: error instanceof ApiFailure ? error.code : 'UNEXPECTED',
        });
        const latest = read(requester, id);
        const availability = evidence(latest);
        return finish(latest, 'reasonCode' in availability
          ? availability.reasonCode : error instanceof ApiFailure ? error.code : 'PROVIDER_ERROR');
      }
    },
    async poll(requester: Requester, flowId: string): Promise<LinkedFlowDto> {
      const row = read(requester, flowId);
      const existing = inFlight.get(flowId);
      if (existing) return existing;
      const pending = poll(row).finally(() => inFlight.delete(flowId));
      inFlight.set(flowId, pending);
      return pending;
    },
    cancel(requester: Requester, flowId: string): LinkedFlowDto {
      return finish(read(requester, flowId), 'AUTHORIZATION_CANCELLED');
    },
  };
}
