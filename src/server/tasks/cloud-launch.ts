import { addAbortListener } from 'node:events';
import { createSdk, withCopilotRuntime } from '../identity/copilot-runtime.js';
import { ApiFailure } from '../http/problems.js';
import { readCopilotUsage } from '../persistence/task-usage.js';
import { verifiedCloudSessionUrl } from './cloud-session-link.js';

export type CloudEvent = {
  type: string; id?: string; agentId?: string; timestamp?: string; data?: {
    producer?: string; clientTurnId?: string; messageId?: string; turnId?: string; interactionId?: string; parentToolCallId?: string;
    infoType?: string; url?: string; content?: string; toolName?: string; toolRequests?: readonly unknown[];
    errorType?: string; errorCode?: string; warningType?: string; originatingMessageId?: string; requestId?: string;
    mode?: string; aborted?: boolean; reason?: string;
  };
};
type CloudRequest = {
  requestedSessionId: string;
  repository: { owner: string; name: string; branch?: string };
  expectedLogin?: string;
  turnId: string;
  prompt: string;
  model?: string;
  reasoningEffort?: string;
  verifyCredential?: () => void;
};
type Deny = { kind: 'denied-no-approval-rule-and-could-not-request-from-user' };
export interface CloudLaunchClient {
  getAuthStatus(): Promise<{ isAuthenticated: boolean; authType?: string; login?: string }>;
  createSession(config: {
    sessionId: string; cloud: { repository: CloudRequest['repository'] }; availableTools: []; onPermissionRequest: () => Deny;
    model?: string; reasoningEffort?: string;
  }): Promise<{
    sessionId: string;
    getEvents(): Promise<CloudEvent[]>;
    on(handler: (event: CloudEvent) => void): () => void;
    send(input: { prompt: string; clientTurnId: string }): Promise<string>;
    rpc: { usage: { getMetrics(): Promise<unknown> } };
  }>;
}

async function sampleCloudUsage(readMetrics: () => Promise<unknown>, turnEnded: Promise<void>, signal: AbortSignal) {
  const window = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  const cancelled = Promise.withResolvers<null>();
  const cleanup = addAbortListener(window, () => cancelled.resolve(null));
  try {
    const sample = turnEnded.then(async () => window.aborted ? null : readCopilotUsage(await readMetrics()));
    return await Promise.race([sample.catch(() => null), cancelled.promise]);
  } finally {
    cleanup[Symbol.dispose]();
  }
}

async function dispatch(client: CloudLaunchClient, request: CloudRequest, sample: boolean, parent?: AbortSignal) {
  const deadline = AbortSignal.timeout(60_000);
  const signal = parent ? AbortSignal.any([parent, deadline]) : deadline;
  signal.throwIfAborted();
  const cancel = Promise.withResolvers<never>();
  const cancellation = addAbortListener(signal, () => cancel.reject(signal.reason));
  let unsubscribe: (() => void) | undefined;
  try {
    const status = await Promise.race([client.getAuthStatus(), cancel.promise]);
    if (!status.isAuthenticated || status.authType !== 'token') throw new ApiFailure('COPILOT_REAUTH_REQUIRED');
    if (request.expectedLogin && status.login?.toLowerCase() !== request.expectedLogin.toLowerCase()) {
      throw new ApiFailure('ACCESS_UNVERIFIED');
    }
    signal.throwIfAborted();
    request.verifyCredential?.();
    const session = await Promise.race([
      client.createSession({
        sessionId: request.requestedSessionId, cloud: { repository: request.repository }, availableTools: [],
        ...(request.model !== undefined && { model: request.model }),
        ...(request.reasoningEffort !== undefined && { reasoningEffort: request.reasoningEffort }),
        onPermissionRequest: () => ({ kind: 'denied-no-approval-rule-and-could-not-request-from-user' }),
      }),
      cancel.promise,
    ]);
    if (session.sessionId !== request.requestedSessionId) throw new ApiFailure('ACCESS_UNVERIFIED');
    const ready = Promise.withResolvers<void>();
    const consumed = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    let interaction: string | undefined;
    let rootTurn: string | undefined;
    let sessionUrl: string | undefined;
    let sending = false;
    let deliveryConfirmed = false;
    const observe = ({ type, data, agentId }: CloudEvent) => {
      if (type === 'session.start' && data?.producer === 'copilot-agent') ready.resolve();
      if (type === 'session.info' && data?.infoType === 'remote' && !agentId) {
        sessionUrl ??= verifiedCloudSessionUrl(session.sessionId, data.url);
      }
      if (!sending || !data || agentId || data.parentToolCallId) return;
      if (type === 'user.message' && data.clientTurnId === request.turnId) {
        deliveryConfirmed = true;
        interaction ??= data.interactionId;
        consumed.resolve();
      } else if (type === 'assistant.turn_start' && interaction && data.interactionId === interaction) {
        rootTurn ??= data.turnId;
      } else if (type === 'assistant.turn_end' && rootTurn && data.turnId === rootTurn) {
        finished.resolve();
      }
    };
    unsubscribe = session.on(observe);
    // A worker can start before createSession returns. Prefer the cached event when present.
    void session.getEvents().then((history) => history.forEach((event) => {
      if (event.type === 'session.start' || event.type === 'session.info') observe(event);
    })).catch(() => undefined);
    await Promise.race([ready.promise, cancel.promise]);
    signal.throwIfAborted();
    request.verifyCredential?.();
    sending = true;
    const send = session.send({ prompt: request.prompt, clientTurnId: request.turnId });
    try {
      await Promise.race([consumed.promise, send.then(() => consumed.promise), cancel.promise]);
    } catch (error) {
      if (!deliveryConfirmed) throw error;
    }
    const usage = sample ? await sampleCloudUsage(() => session.rpc.usage.getMetrics(), finished.promise, signal) : null;
    return { sessionId: session.sessionId, usage, ...(sessionUrl && { sessionUrl }) };
  } finally {
    cancellation[Symbol.dispose]();
    unsubscribe?.();
  }
}

// Not registered by any production entry point: provider behavior must be proven on the approved target.
export async function dispatchCloudTask(client: CloudLaunchClient, request: CloudRequest, signal?: AbortSignal) {
  return (await dispatch(client, request, false, signal)).sessionId;
}

export function probeCloudTask(client: CloudLaunchClient, request: CloudRequest, signal?: AbortSignal) {
  return dispatch(client, request, true, signal);
}

export async function startCloudSession(client: CloudLaunchClient, request: CloudRequest, signal?: AbortSignal):
  Promise<{ sessionId: string; sessionUrl?: string }> {
  const { sessionId, sessionUrl } = await dispatch(client, request, false, signal);
  return { sessionId, ...(sessionUrl && { sessionUrl }) };
}

export function probeCloudTaskWithSdk(token: string, request: CloudRequest, signal?: AbortSignal) {
  return withCopilotRuntime(token, createSdk, (client) => probeCloudTask(client, request, signal), 65_000);
}
