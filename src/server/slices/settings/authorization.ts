import { randomUUID } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import type { AuthorizationIntent } from '../../../shared/slices/identity/schemas.js';
import { GITHUB_DEVICE_VERIFICATION_URL } from '../../../shared/slices/settings/constants.js';
import type { FlowStart, FlowStatus } from '../../../shared/slices/settings/schemas.js';
import { ApiFailure } from '../../core/http/problems.js';
import { logEvent } from '../../core/telemetry/logger.js';
import {
  purposeOf,
  RepositoryAuthorizationDenied,
  type createGitHubDeviceFlow,
  type createOAuthTransport,
  type CredentialVault,
  type Intent,
  type Registry,
  type Tokens,
  type VerifiedAuthorization,
} from '../identity/module.js';
import {
  ADMISSION_WINDOW_MS,
  DEVICE_FLOW_SWEEP_BATCH_LIMIT,
  DEVICE_FLOW_TTL_MS,
  DEVICE_SLOW_DOWN_BACKOFF_MS,
  GITHUB_DOTCOM_HOST,
  MAX_ACTIVE_DEVICE_FLOWS,
  MAX_ANONYMOUS_ACTIVE_DEVICE_FLOWS,
  MAX_ANONYMOUS_FLOW_STARTS_PER_MINUTE,
  RATE_LIMIT_RETRY_AFTER_SECONDS,
} from './constants.js';
import { sessionHash, type SetupStore } from './setup.js';
import type { AuthorizationIdentityPort, VerifiedPortalAccount } from './types.js';

type PendingSecret = { userCode: string; deviceCode: string } | { userCode: string; tokens: Tokens };
type ReadySecret = { userCode: string; proof: VerifiedAuthorization };
type Row = {
  id: string;
  state: FlowStatus['state'];
  host: string;
  binding: string;
  purpose: ReturnType<typeof purposeOf>;
  requester_id: string | null;
  intent_json: string;
  credential_ref: string | null;
  expires_at: number;
  next_poll: number;
  interval_ms: number;
  session_hash: string;
};

/** Dependencies required to construct {@link createAuthorizationService}. */
interface AuthorizationServiceOptions {
  db: SQLite.Database;
  vault: CredentialVault;
  setup: SetupStore;
  registry: Registry;
  identity: AuthorizationIdentityPort;
  device: ReturnType<typeof createGitHubDeviceFlow>;
  transport: Pick<ReturnType<typeof createOAuthTransport>, 'verifyIdentity'>;
  clock?: () => number;
  repositoryAllowed?: () => boolean;
  copilotEnabled?: boolean;
}

/**
 * Creates the durable GitHub device-flow authorization service managing `management_flows`,
 * anonymous admission rate limits, background polling, and initial owner claim binding.
 */
export function createAuthorizationService({
  db,
  vault,
  setup,
  registry,
  identity,
  device,
  transport,
  clock = Date.now,
  repositoryAllowed = () => true,
  copilotEnabled = false,
}: AuthorizationServiceOptions) {
  const intentOf = (row: Row) => JSON.parse(row.intent_json) as Intent;
  const binding = (id: string) => `management-flow:${id}`;
  const find = db.prepare<[string, string], Row>(
    'SELECT * FROM management_flows WHERE id=? AND session_hash=?',
  );
  const active = (state: Row['state']) => state === 'pending' || state === 'ready';
  function changed(owner: string | null, connection: Intent['connection']) {
    return !!connection && (!owner || identity.connectionGeneration(connection.id, { id: owner }) !== connection.generation);
  }
  function stateOf(row: Row) {
    if (!active(row.state)) return row.state;
    if (row.expires_at <= clock()) return 'expired';
    if (row.purpose === 'repository' && changed(row.requester_id, intentOf(row).connection)) return 'failed';
    return row.state;
  }
  function read(sessionId: string, id: string): Row {
    const flow = find.get(id, sessionHash(sessionId));
    if (!flow) throw new ApiFailure('NOT_FOUND');
    return flow;
  }
  const finishFlow = db.prepare(`UPDATE management_flows SET state=?,credential_ref=NULL WHERE id=? AND credential_ref IS ?
    AND state IN ('pending','ready')`);
  const expiredFlows = db.prepare<[number, number], Row>(`SELECT * FROM management_flows WHERE state IN ('pending','ready')
    AND expires_at<=? LIMIT ?`);
  const deleteExpiredFlows = db.prepare('DELETE FROM management_flows WHERE expires_at<? AND credential_ref IS NULL');
  const activeFlowOfSession = db.prepare(
    "SELECT 1 FROM management_flows WHERE session_hash=? AND state IN ('pending','ready')",
  );
  const countActiveFlows = db.prepare<[], { total: number; anonymous: number }>(`SELECT count(*) AS total,
    count(*) FILTER (WHERE requester_id IS NULL) AS anonymous
    FROM management_flows WHERE state IN ('pending','ready')`);
  const admitFlow = db.prepare<[number], { attempts: number }>(`INSERT INTO management_flow_admission (singleton,window,attempts) VALUES (1,?,1)
    ON CONFLICT(singleton) DO UPDATE SET attempts=CASE WHEN window=excluded.window THEN attempts+1 ELSE 1 END,
    window=excluded.window RETURNING attempts`);
  const insertFlow = db.prepare(`INSERT INTO management_flows
    (id,session_hash,state,host,binding,purpose,requester_id,intent_json,credential_ref,expires_at,next_poll,interval_ms)
    VALUES (?,?,'pending',?,?,?,?,?,NULL,?,?,0)`);
  const startPolling = db.prepare(`UPDATE management_flows SET credential_ref=?,expires_at=?,next_poll=?,interval_ms=?
    WHERE id=? AND state='pending' AND expires_at>?`);
  const currentFlow = db.prepare<[string, number], Row>(`SELECT * FROM management_flows WHERE session_hash=? AND expires_at>?
    AND state IN ('pending','ready')`);
  const completeFlow = db.prepare(`UPDATE management_flows SET state='complete',credential_ref=NULL
    WHERE id=? AND state='ready' AND expires_at>? AND credential_ref=?`);
  const nextFlow = db.prepare<[number], Row>(`SELECT * FROM management_flows WHERE state='pending' AND next_poll<=? AND credential_ref IS NOT NULL
    ORDER BY (requester_id IS NULL),next_poll LIMIT 1`);
  const reschedulePoll = db.prepare("UPDATE management_flows SET next_poll=?,interval_ms=? WHERE id=? AND state='pending'");
  const checkpointTokens = db.prepare(`UPDATE management_flows SET credential_ref=?
    WHERE id=? AND state='pending' AND expires_at>? AND credential_ref=?`);
  const readyFlow = db.prepare(`UPDATE management_flows SET state='ready',credential_ref=?
    WHERE id=? AND state='pending' AND expires_at>? AND credential_ref=?`);
  const pollingFlow = db.prepare(`SELECT 1 FROM management_flows
    WHERE id=? AND session_hash=? AND state='pending' AND expires_at>? AND credential_ref=?`);

  function finish(row: Row, state: Row['state']) {
    if (
      finishFlow.run(state, row.id, row.credential_ref).changes &&
      row.credential_ref
    ) {
      vault.delete(row.credential_ref);
    }
  }
  function sweep() {
    const expired = expiredFlows.all(clock(), DEVICE_FLOW_SWEEP_BATCH_LIMIT);
    for (const row of expired) finish(row, 'expired');
    deleteExpiredFlows.run(
      clock() - DEVICE_FLOW_TTL_MS,
    );
  }
  function startPurpose(intent: AuthorizationIntent) {
    const purpose = purposeOf(intent);
    if (purpose === 'copilot' && !copilotEnabled) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    if (purpose === 'repository' && !repositoryAllowed()) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    return purpose;
  }
  function approvalTarget(purpose: Row['purpose'], pending: Intent): FlowStart['target'] {
    const { intent, target, connection } = pending;
    if (purpose === 'repository') {
      if (!target) throw new ApiFailure('AUTH_FLOW_NOT_READY');
      const repository = `${target.scope}/${target.name}`;
      if (!connection) return { purpose, repository };
      return intent.intent === 'reconnect' ? { purpose, repository, reconnect: connection } : { purpose, repository, existing: connection };
    }
    if (purpose === 'copilot' && intent.intent === 'reconnect_copilot') return { purpose, accountId: intent.copilotAccountId };
    return { purpose };
  }
  function instructions(row: Pick<Row, 'id' | 'expires_at' | 'purpose' | 'requester_id'>, pending: Intent, userCode: string): FlowStart {
    const flow = { flowId: row.id, expiresAt: row.expires_at };
    const target = approvalTarget(row.purpose, pending);
    const browserInstructions = { url: GITHUB_DEVICE_VERIFICATION_URL, userCode } as const;
    if ('existing' in target || 'reconnect' in target) {
      return { ...flow, target, browserInstructions: changed(row.requester_id, pending.connection) ? null : browserInstructions };
    }
    return { ...flow, target, browserInstructions };
  }

  return {
    async start(sessionId: string, intent: AuthorizationIntent) {
      const owner = setup.owner();
      const requester = identity.resolveRequester(sessionId);
      if (!owner && !setup.hasClaim(sessionId)) throw new ApiFailure('SETUP_CODE_INVALID');
      const purpose = startPurpose(intent);
      const { registration, pending } = identity.selectAuthorization(
        'github',
        intent,
        sessionId,
        requester,
      );
      if (registration.flow !== 'device' || registration.hostId !== GITHUB_DOTCOM_HOST) {
        throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      }
      sweep();
      const id = randomUUID();
      const admission = db
        .transaction(() => {
          if (
            activeFlowOfSession.get(sessionHash(sessionId))
          ) {
            return 'active';
          }
          const count = countActiveFlows.get();
          if (
            count &&
            (count.total >= MAX_ACTIVE_DEVICE_FLOWS ||
              (!requester && count.anonymous >= MAX_ANONYMOUS_ACTIVE_DEVICE_FLOWS))
          ) {
            return 'limited';
          }
          if (!requester) {
            const limit = admitFlow.get(Math.floor(clock() / ADMISSION_WINDOW_MS));
            if (limit && limit.attempts > MAX_ANONYMOUS_FLOW_STARTS_PER_MINUTE) return 'limited';
          }
          const expiresAt = clock() + DEVICE_FLOW_TTL_MS;
          insertFlow.run(
            id,
            sessionHash(sessionId),
            registration.hostId,
            registration.binding,
            purpose,
            requester?.id ?? null,
            JSON.stringify(pending),
            expiresAt,
            expiresAt,
          );
          return 'reserved';
        })
        .immediate();
      if (admission === 'active') throw new ApiFailure('AUTH_FLOW_ACTIVE');
      if (admission === 'limited') {
        throw new ApiFailure('RATE_LIMITED', RATE_LIMIT_RETRY_AFTER_SECONDS);
      }
      try {
        const grant = await device.start(registration.clientId);
        if (!owner) setup.extendClaim(sessionId, grant.expiresAt);
        const ref = vault.put(binding(id), {
          deviceCode: grant.deviceCode,
          userCode: grant.userCode,
        } satisfies PendingSecret);
        const result = startPolling.run(
          ref,
          grant.expiresAt,
          clock() + grant.intervalMs,
          grant.intervalMs,
          id,
          clock(),
        );
        if (result.changes !== 1) {
          vault.delete(ref);
          throw new ApiFailure('AUTH_FLOW_NOT_READY');
        }
        return instructions({ id, expires_at: grant.expiresAt, purpose, requester_id: requester?.id ?? null }, pending, grant.userCode);
      } catch (error) {
        const row = find.get(id, sessionHash(sessionId));
        if (row) finish(row, 'failed');
        throw error;
      }
    },
    active(sessionId: string) {
      const row = currentFlow.get(sessionHash(sessionId), clock());
      if (!row?.credential_ref) return null;
      if (row.requester_id && !identity.isRequesterSession(row.session_hash, { id: row.requester_id })) return null;
      const secret = vault.get<PendingSecret | ReadySecret>(row.credential_ref, binding(row.id));
      return secret ? instructions(row, intentOf(row), secret.userCode) : null;
    },
    status(sessionId: string, id: string): FlowStatus {
      return { state: stateOf(read(sessionId, id)) };
    },
    cancel(sessionId: string, id: string) {
      const row = read(sessionId, id);
      if (active(row.state)) finish(row, 'cancelled');
    },
    complete(sessionId: string, id: string) {
      const row = read(sessionId, id);
      if (stateOf(row) !== 'ready' || !row.credential_ref) {
        throw new ApiFailure('AUTH_FLOW_NOT_READY');
      }
      if (row.purpose === 'repository' && !repositoryAllowed()) {
        throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      }
      const registration = registry.bound(row.host, row.purpose, row.binding);
      const proof = vault.get<ReadySecret>(row.credential_ref, binding(id))?.proof;
      if (!registration || !proof) throw new ApiFailure('AUTH_FLOW_NOT_READY');
      const completed = identity.persistAuthorization(
        sessionId,
        intentOf(row),
        registration,
        proof,
        () => {
          const matched = completeFlow.run(id, clock(), row.credential_ref);
          if (!matched.changes) throw new ApiFailure('AUTH_FLOW_NOT_READY');
          if (row.purpose !== 'portal') return;
          const account = {
            provider: 'github',
            host: registration.hostId,
            subject: proof.subject,
            registrationId: registration.binding,
          } satisfies VerifiedPortalAccount;
          const owner = setup.owner();
          if (!owner) setup.claimOwner(sessionId, account);
          else if (
            owner.provider !== account.provider ||
            owner.host !== account.host ||
            owner.subject !== account.subject ||
            owner.registrationId !== account.registrationId
          ) {
            throw new ApiFailure('ACCESS_DENIED');
          }
        },
      );
      vault.delete(row.credential_ref);
      return completed;
    },
    async pollNext() {
      sweep();
      const row = nextFlow.get(clock());
      if (!row || !row.credential_ref) return;
      if (row.purpose === 'repository' && !repositoryAllowed()) {
        finish(row, 'failed');
        return;
      }
      const registration = registry.bound(row.host, row.purpose, row.binding);
      const deviceSecret = vault.get<PendingSecret>(row.credential_ref, binding(row.id));
      if (!registration || !deviceSecret) {
        finish(row, 'failed');
        return;
      }
      const intent = intentOf(row);
      const retry = (delay: number) => reschedulePoll.run(clock() + delay, delay, row.id);
      try {
        retry(row.interval_ms);
        let secret: { userCode: string; tokens: Tokens };
        const originalRef = row.credential_ref;
        if ('tokens' in deviceSecret) secret = deviceSecret;
        else {
          const result = await device.poll(registration.clientId, deviceSecret.deviceCode);
          if (result.kind === 'pending') return;
          if (result.kind === 'slow_down') {
            retry(row.interval_ms + DEVICE_SLOW_DOWN_BACKOFF_MS);
            return;
          }
          if (result.kind !== 'authorized') {
            finish(row, result.kind === 'expired' ? 'expired' : 'failed');
            return;
          }
          secret = { userCode: deviceSecret.userCode, tokens: result.tokens };
          const checkpoint = vault.put(binding(row.id), secret);
          const checkpointed = checkpointTokens.run(checkpoint, row.id, clock(), originalRef);
          if (!checkpointed.changes) {
            vault.delete(checkpoint);
            return;
          }
          vault.delete(originalRef);
          row.credential_ref = checkpoint;
        }
        const proof = await transport.verifyIdentity(
          registration,
          secret.tokens,
          intent.target,
        );
        const ref = vault.put(binding(row.id), {
          userCode: secret.userCode,
          proof,
        } satisfies ReadySecret);
        const changed = readyFlow.run(ref, row.id, clock(), row.credential_ref);
        vault.delete(changed.changes ? row.credential_ref : ref);
      } catch (error) {
        if (error instanceof RepositoryAuthorizationDenied && row.requester_id) {
          const requester = { id: row.requester_id };
          identity.recordRepositoryDenial(requester, intent, error.subject, () =>
            !!pollingFlow.get(row.id, row.session_hash, clock(), row.credential_ref) &&
            identity.isRequesterSession(row.session_hash, requester));
        }
        if (error instanceof ApiFailure && error.code === 'RATE_LIMITED') {
          retry(row.interval_ms + DEVICE_SLOW_DOWN_BACKOFF_MS);
        } else {
          logEvent('warn', 'AUTHORIZATION_POLL_FAILED', {
            'flow.id': row.id,
            'reason.code': 'AUTHORIZATION_POLL_FAILED',
            code: error instanceof ApiFailure ? error.code : 'UNEXPECTED',
          });
          finish(row, 'failed');
        }
      }
    },
  };
}

/** Return type of {@link createAuthorizationService}. */
export type AuthorizationService = ReturnType<typeof createAuthorizationService>;
