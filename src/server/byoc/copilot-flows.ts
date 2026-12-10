import { randomUUID } from 'node:crypto';
import type { Static } from 'typebox';
import type { FlowStart, FlowStatus } from '../../shared/api/byoc-schemas.js';
import type { Requester } from '../http/portal-modules.js';
import { ApiFailure } from '../http/problems.js';
import type { Tokens } from '../identity/credentials.js';
import { githubDeviceApproval, type createGitHubDeviceFlow } from '../identity/device-flow.js';
import { sessionHash, type SetupStore } from '../management/setup.js';
import type { ByocStore, RunnerCopilotFlowRecord, RunnerRecord } from './store.js';

export type RunnerFlowStart = Static<typeof FlowStart>;

interface ReadyCopilotFlowSecret {
  userCode: string;
  tokens: Tokens;
  identity: { subject: string; host: string };
}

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
  onLog?: (level: 'warn' | 'error', message: string) => void;
}

export interface RunnerCopilotFlows {
  start(requester: Requester, sessionId: string, runnerId: string): Promise<RunnerFlowStart>;
  status(requester: Requester, sessionId: string, runnerId: string, flowId: string): FlowStatus;
  complete(requester: Requester, sessionId: string, runnerId: string, flowId: string): RunnerRecord;
  cancel(requester: Requester, sessionId: string, runnerId: string, flowId: string): void;
  pollNext(): Promise<void>;
  rotateTokensBestEffort(tokens: Tokens): Promise<void>;
}

const GITHUB_TOKEN_ENDPOINT = 'https://github.com/login/oauth/access_token';
const ROTATION_TIMEOUT_MS = 5_000;
const SLOW_DOWN_STEP_MS = 5_000;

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
    onLog,
  } = options;
  const hostId = options.hostId ?? 'github.com';
  const fetcher = options.fetcher ?? fetch;
  const now = options.now ?? Date.now;

  function readSessionFlow(requester: Requester, sessionId: string, runnerId: string, flowId: string): RunnerCopilotFlowRecord {
    const flow = store.getCopilotFlow(requester.id, runnerId, flowId);
    if (!flow || flow.sessionHash !== sessionHash(sessionId)) {
      throw new ApiFailure('NOT_FOUND');
    }
    return flow;
  }

  return {
    async start(requester, sessionId, runnerId): Promise<RunnerFlowStart> {
      const runner = store.getRunner(requester.id, runnerId);
      if (!runner) throw new ApiFailure('NOT_FOUND');
      const allowed =
        runner.state === 'needs_copilot'
        || (runner.state === 'paired' && runner.copilotGrantState === 'needs_reauth');
      if (!allowed) throw new ApiFailure('ACTION_UNAVAILABLE');

      const currentSessionHash = sessionHash(sessionId);
      const active = store.getActiveCopilotFlowForRunner(runnerId);
      if (active && active.flow.sessionHash === currentSessionHash) {
        throw new ApiFailure('AUTH_FLOW_ACTIVE');
      }

      const grant = await device.start(githubClientId);
      const flowId = randomUUID();
      store.createCopilotFlow({
        id: flowId,
        runnerId,
        userId: requester.id,
        sessionHash: currentSessionHash,
        expiresAt: grant.expiresAt,
        nextPoll: now() + grant.intervalMs,
        intervalMs: grant.intervalMs,
        secret: { userCode: grant.userCode, deviceCode: grant.deviceCode },
      });

      return {
        flowId,
        expiresAt: grant.expiresAt,
        browserInstructions: { url: githubDeviceApproval, userCode: grant.userCode },
      };
    },

    status(requester, sessionId, runnerId, flowId): FlowStatus {
      const flow = readSessionFlow(requester, sessionId, runnerId, flowId);
      return { state: flow.state };
    },

    complete(requester, sessionId, runnerId, flowId): RunnerRecord {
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

      const owner = setup.owner();
      if (!owner || readySecret.identity.subject !== owner.subject || readySecret.identity.host !== owner.host) {
        store.finishCopilotFlow(flow.id, 'failed');
        throw new ApiFailure('ACCESS_DENIED');
      }

      const identityId = resolveIdentityId(requester.id, hostId, readySecret.identity.subject);
      if (!identityId) {
        store.finishCopilotFlow(flow.id, 'failed');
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
      onPaired?.(runner);
      return runner;
    },

    cancel(requester, sessionId, runnerId, flowId): void {
      const flow = readSessionFlow(requester, sessionId, runnerId, flowId);
      store.finishCopilotFlow(flow.id, 'cancelled');
    },

    async pollNext(): Promise<void> {
      const due = store.listDueCopilotFlows();
      if (due.length === 0) return;

      const { flow, secret } = due[0]!;
      store.bumpCopilotFlowPoll(flow.id, now() + flow.intervalMs, flow.intervalMs);

      try {
        let tokens: Tokens;
        if ('tokens' in secret) {
          tokens = secret.tokens;
        } else {
          const result = await device.poll(githubClientId, secret.deviceCode);
          if (result.kind === 'pending') return;
          if (result.kind === 'slow_down') {
            const nextInterval = flow.intervalMs + SLOW_DOWN_STEP_MS;
            store.bumpCopilotFlowPoll(flow.id, now() + nextInterval, nextInterval);
            return;
          }
          if (result.kind !== 'authorized') {
            store.finishCopilotFlow(flow.id, result.kind === 'expired' ? 'expired' : 'failed');
            return;
          }
          tokens = result.tokens;
          if (!store.checkpointCopilotFlowTokens(flow.id, { userCode: secret.userCode, tokens })) {
            return;
          }
        }

        const verified = await verifyIdentity(tokens);
        const owner = setup.owner();
        if (!owner || verified.subject !== owner.subject || hostId !== owner.host) {
          store.finishCopilotFlow(flow.id, 'failed');
          return;
        }
        store.markCopilotFlowReady(flow.id, {
          userCode: secret.userCode,
          tokens,
          identity: { subject: verified.subject, host: hostId },
        });
      } catch (error) {
        if (error instanceof ApiFailure && error.code === 'RATE_LIMITED') {
          const nextInterval = flow.intervalMs + SLOW_DOWN_STEP_MS;
          store.bumpCopilotFlowPoll(flow.id, now() + nextInterval, nextInterval);
          return;
        }
        const code = error instanceof ApiFailure ? error.code : 'UNEXPECTED';
        onLog?.('warn', `Runner Copilot authorization poll failed (flowId=${flow.id}, code=${code})`);
        store.finishCopilotFlow(flow.id, 'failed');
      }
    },

    async rotateTokensBestEffort(tokens: Tokens): Promise<void> {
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
        onLog?.('warn', 'Best-effort runner Copilot token rotation failed');
      }
    },
  };
}
