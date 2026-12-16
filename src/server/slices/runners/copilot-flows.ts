import { randomUUID } from 'node:crypto';
import type { Static } from 'typebox';
import type { Requester } from '../../../shared/core/types.js';
import type { FlowStart, FlowStatus } from '../../../shared/slices/runners/schemas.js';
import { ApiFailure } from '../../core/http/problems.js';
import { domainOperation, domainSyncOperation, recordAuthFlow } from '../../core/telemetry/domain.js';
import { logEvent } from '../../core/telemetry/logger.js';
import type { Tokens } from '../identity/credentials.js';
import { githubDeviceApproval, type createGitHubDeviceFlow } from '../identity/device-flow.js';
import { sessionHash, type SetupStore } from '../settings/setup.js';
import {
  GITHUB_TOKEN_ENDPOINT,
  ROTATION_TIMEOUT_MS,
  SLOW_DOWN_STEP_MS,
} from './constants.js';
import type { ByocStore } from './store/store.js';
import type {
  ReadyCopilotFlowSecret,
  RunnerCopilotFlowRecord,
  RunnerRecord,
} from './types.js';

/** Device-flow start payload returned by `POST /api/runners/:id/copilot-grant`. */
export type RunnerFlowStart = Static<typeof FlowStart>;

/** Dependencies for {@link createRunnerCopilotFlows}. */
export interface RunnerCopilotFlowsOptions {
  store: ByocStore;
  setup: Pick<SetupStore, 'owner'>;
  githubClientId: string;
  registrationBinding: string;
  hostId?: string;
  device: ReturnType<typeof createGitHubDeviceFlow>;
  verifyIdentity: (tokens: Tokens) => Promise<{ subject: string }>;
  resolveIdentityId: (userId: string, host: string, subject: string) => string | null;
  fetcher?: typeof fetch;
  now?: () => number;
  onPaired?: (runner: RunnerRecord) => void;
  onBackground?: (promise: Promise<void>) => void;
  onLog?: (level: 'warn' | 'error', message: string) => void;
}

/** Coordinator managing dedicated runner GitHub Copilot device authorization flows and token rotation. */
export interface RunnerCopilotFlows {
  start(requester: Requester, sessionId: string, runnerId: string): Promise<RunnerFlowStart>;
  status(requester: Requester, sessionId: string, runnerId: string, flowId: string): FlowStatus;
  complete(requester: Requester, sessionId: string, runnerId: string, flowId: string): RunnerRecord;
  cancel(requester: Requester, sessionId: string, runnerId: string, flowId: string): void;
  pollNext(): Promise<void>;
  rotateTokensBestEffort(tokens: Tokens): Promise<void>;
}

function isRotatableGrant(tokens: Tokens): boolean {
  return tokens.refreshToken !== null && tokens.refreshToken.length > 0 && tokens.expiresAt !== null;
}

/** Creates the runner Copilot device-flow coordinator isolated from portal `/api/authorization/flows`. */
export function createRunnerCopilotFlows(options: RunnerCopilotFlowsOptions): RunnerCopilotFlows {
  const {
    store,
    setup,
    githubClientId,
    registrationBinding,
    device,
    verifyIdentity,
    resolveIdentityId,
    onPaired,
    onBackground,
    onLog,
  } = options;
  const hostId = options.hostId ?? 'github.com';
  const fetcher = options.fetcher ?? fetch;
  const now = options.now ?? Date.now;

  async function rotateTokensBestEffort(tokens: Tokens): Promise<void> {
    if (!tokens.refreshToken) return;
    try {
      const response = await fetcher(GITHUB_TOKEN_ENDPOINT, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(ROTATION_TIMEOUT_MS),
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          client_id: githubClientId,
          grant_type: 'refresh_token',
          refresh_token: tokens.refreshToken,
        }),
      });
      await response.body?.cancel();
    } catch {
      logEvent('warn', 'BYOC_TOKEN_ROTATION_FAILED', { 'byoc.event': 'token_rotation' });
      onLog?.('warn', 'Best-effort runner Copilot token rotation failed');
    }
  }

  function scheduleRotation(tokens: Tokens | null | undefined): void {
    if (!tokens?.refreshToken) return;
    const task = rotateTokensBestEffort(tokens);
    if (onBackground) {
      onBackground(task);
    } else {
      void task;
    }
  }

  function readSessionFlow(
    requester: Requester,
    sessionId: string,
    runnerId: string,
    flowId: string,
  ): RunnerCopilotFlowRecord {
    const flow = store.getCopilotFlow(requester.id, runnerId, flowId);
    if (!flow || flow.sessionHash !== sessionHash(sessionId)) {
      throw new ApiFailure('NOT_FOUND');
    }
    return flow;
  }

  return {
    async start(requester, sessionId, runnerId): Promise<RunnerFlowStart> {
      return domainOperation('byoc.copilot_grant', {
        'runner.id': runnerId,
        'byoc.event': 'grant_start',
      }, async () => {
        const runner = store.getRunner(requester.id, runnerId);
        if (!runner) throw new ApiFailure('NOT_FOUND');
        const allowed =
          runner.state === 'needs_copilot' ||
          (runner.state === 'paired' && runner.copilotGrantState === 'needs_reauth');
        if (!allowed) throw new ApiFailure('ACTION_UNAVAILABLE');

        const currentSessionHash = sessionHash(sessionId);
        const active = store.getActiveCopilotFlowForRunner(runnerId);
        if (active && active.flow.sessionHash === currentSessionHash) {
          throw new ApiFailure('AUTH_FLOW_ACTIVE');
        }

        const grant = await device.start(githubClientId);
        const flowId = randomUUID();
        const { replacedTokens } = store.createCopilotFlow({
          id: flowId,
          runnerId,
          userId: requester.id,
          sessionHash: currentSessionHash,
          expiresAt: grant.expiresAt,
          nextPoll: now() + grant.intervalMs,
          intervalMs: grant.intervalMs,
          secret: { userCode: grant.userCode, deviceCode: grant.deviceCode },
        });
        scheduleRotation(replacedTokens);
        recordAuthFlow('github_byoc', 'started');

        return {
          flowId,
          expiresAt: grant.expiresAt,
          browserInstructions: { url: githubDeviceApproval, userCode: grant.userCode },
        };
      });
    },

    status(requester, sessionId, runnerId, flowId): FlowStatus {
      const flow = readSessionFlow(requester, sessionId, runnerId, flowId);
      return { state: flow.state };
    },

    complete(requester, sessionId, runnerId, flowId): RunnerRecord {
      return domainSyncOperation('byoc.copilot_grant', {
        'runner.id': runnerId,
        'flow.id': flowId,
        'byoc.event': 'grant_complete',
      }, () => {
        const flow = readSessionFlow(requester, sessionId, runnerId, flowId);
        if (flow.state !== 'ready' || flow.expiresAt <= now() || !flow.credentialRef) {
          throw new ApiFailure('AUTH_FLOW_NOT_READY');
        }
        const readySecret = store.readRunnerCopilotFlowSecret(
          flow.id,
          flow.credentialRef,
        ) as ReadyCopilotFlowSecret | null;
        if (!readySecret?.tokens || !readySecret.identity) {
          throw new ApiFailure('AUTH_FLOW_NOT_READY');
        }
        if (!isRotatableGrant(readySecret.tokens)) {
          const { orphanedTokens } = store.finishCopilotFlow(flow.id, 'failed');
          scheduleRotation(orphanedTokens ?? readySecret.tokens);
          throw new ApiFailure('AUTH_FLOW_NOT_READY');
        }

        const owner = setup.owner();
        if (!owner || readySecret.identity.subject !== owner.subject || readySecret.identity.host !== owner.host) {
          const { orphanedTokens } = store.finishCopilotFlow(flow.id, 'failed');
          scheduleRotation(orphanedTokens ?? readySecret.tokens);
          throw new ApiFailure('ACCESS_DENIED');
        }

        const identityId = resolveIdentityId(requester.id, hostId, readySecret.identity.subject);
        if (!identityId) {
          const { orphanedTokens } = store.finishCopilotFlow(flow.id, 'failed');
          scheduleRotation(orphanedTokens ?? readySecret.tokens);
          throw new ApiFailure('ACCESS_DENIED');
        }

        const runner = store.completeCopilotGrant({
          userId: requester.id,
          runnerId,
          flowId: flow.id,
          identityId,
          hostId,
          registrationBinding,
          tokens: readySecret.tokens,
        });
        recordAuthFlow('github_byoc', 'completed');
        onPaired?.(runner);
        return runner;
      });
    },

    cancel(requester, sessionId, runnerId, flowId): void {
      const flow = readSessionFlow(requester, sessionId, runnerId, flowId);
      const { orphanedTokens } = store.finishCopilotFlow(flow.id, 'cancelled');
      scheduleRotation(orphanedTokens);
    },

    async pollNext(): Promise<void> {
      const swept = store.sweepExpiredCopilotFlows();
      for (const orphaned of swept.orphanedTokens) {
        scheduleRotation(orphaned);
      }

      const due = store.listDueCopilotFlows();
      if (due.length === 0) return;

      const { flow, secret } = due[0]!;
      store.bumpCopilotFlowPoll(flow.id, now() + flow.intervalMs, flow.intervalMs);

      let issuedTokens: Tokens | null = null;
      try {
        let tokens: Tokens;
        if ('tokens' in secret) {
          tokens = secret.tokens;
          issuedTokens = tokens;
        } else {
          const result = await device.poll(githubClientId, secret.deviceCode);
          if (result.kind === 'pending') return;
          if (result.kind === 'slow_down') {
            const nextInterval = flow.intervalMs + SLOW_DOWN_STEP_MS;
            store.bumpCopilotFlowPoll(flow.id, now() + nextInterval, nextInterval);
            return;
          }
          if (result.kind !== 'authorized') {
            const { orphanedTokens } = store.finishCopilotFlow(
              flow.id,
              result.kind === 'expired' ? 'expired' : 'failed',
            );
            scheduleRotation(orphanedTokens);
            return;
          }
          tokens = result.tokens;
          if (!isRotatableGrant(tokens)) {
            const { orphanedTokens } = store.finishCopilotFlow(flow.id, 'failed');
            scheduleRotation(orphanedTokens ?? tokens);
            recordAuthFlow('github_byoc', 'failed');
            logEvent('warn', 'BYOC_COPILOT_GRANT_NON_ROTATABLE', {
              'runner.id': flow.runnerId,
              'flow.id': flow.id,
              'byoc.event': 'grant_poll',
            });
            onLog?.('warn', 'Runner Copilot grant requires an expiring rotatable token');
            return;
          }
          issuedTokens = tokens;
          if (!store.checkpointCopilotFlowTokens(flow.id, { userCode: secret.userCode, tokens })) {
            scheduleRotation(tokens);
            return;
          }
        }

        const verified = await verifyIdentity(tokens);
        const owner = setup.owner();
        if (!owner || verified.subject !== owner.subject || hostId !== owner.host) {
          const { orphanedTokens } = store.finishCopilotFlow(flow.id, 'failed');
          scheduleRotation(orphanedTokens ?? tokens);
          return;
        }
        if (
          !store.markCopilotFlowReady(flow.id, {
            userCode: secret.userCode,
            tokens,
            identity: { subject: verified.subject, host: hostId },
          })
        ) {
          scheduleRotation(tokens);
        }
      } catch (error) {
        if (error instanceof ApiFailure && error.code === 'RATE_LIMITED') {
          const nextInterval = flow.intervalMs + SLOW_DOWN_STEP_MS;
          store.bumpCopilotFlowPoll(flow.id, now() + nextInterval, nextInterval);
          return;
        }
        const code = error instanceof ApiFailure ? error.code : 'UNEXPECTED';
        recordAuthFlow('github_byoc', 'failed');
        logEvent('warn', 'BYOC_COPILOT_POLL_FAILED', {
          'runner.id': flow.runnerId,
          'flow.id': flow.id,
          'byoc.event': 'grant_poll',
          'error.code': code,
        });
        onLog?.('warn', `Runner Copilot authorization poll failed (flowId=${flow.id}, code=${code})`);
        const { orphanedTokens } = store.finishCopilotFlow(flow.id, 'failed');
        scheduleRotation(orphanedTokens ?? issuedTokens);
      }
    },

    rotateTokensBestEffort,
  };
}
