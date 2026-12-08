import { addAbortListener } from 'node:events';
import { ApiFailure } from '../../http/problems.js';
import { createSdk, withCopilotRuntime, type Runtime, type RuntimeFactory } from '../../identity/copilot-runtime.js';
import { readCopilotUsage } from '../../persistence/task-usage.js';
import { startCloudSession, type CloudEvent, type CloudLaunchClient } from '../../tasks/cloud-launch.js';
import type { ActivityEvent, SessionPort, SessionUsage, TurnRead } from '../types.js';

type Deny = { kind: 'denied-no-approval-rule-and-could-not-request-from-user' };
export interface SessionClient extends CloudLaunchClient {
  resumeSession(sessionId: string, config: {
    availableTools: []; continuePendingWork: true; suppressResumeEvent: true; onPermissionRequest: () => Deny;
  }):
    Promise<{ sessionId: string; getEvents(): Promise<CloudEvent[]>; on(handler: (event: CloudEvent) => void): () => void;
      send(input: { prompt: string; clientTurnId: string }): Promise<string>;
      rpc: { usage: { getMetrics(): Promise<unknown> } } }>;
}
type CloudSession = Awaited<ReturnType<SessionClient['resumeSession']>>;
type ClassifiedTurn = Exclude<TurnRead, { status: 'ended' }> | Omit<Extract<TurnRead, { status: 'ended' }>, 'usage'>;

// createSdk constructs the SDK's CopilotClient, which also implements resumeSession.
const createSessionSdk = createSdk as RuntimeFactory<Awaited<ReturnType<typeof createSdk>> & SessionClient>;
const nanoUnitsPerCredit = 1e9;
const toolLabels: readonly (readonly [RegExp, string])[] = [
  [/^(?:apply_patch|create|edit)$/, 'Edited files'],
  [/^(?:(?:list|read|stop|write)_)?(?:bash|powershell)$/, 'Ran a command'],
  [/^(?:glob|grep|rg)$|search/, 'Searched'],
];

const isRoot = ({ agentId, data }: CloudEvent) => !agentId && !data?.parentToolCallId;
const toolLabel = (name: string) => toolLabels.find(([pattern]) => pattern.test(name))?.[1] ?? 'Used a tool';
const resume = (client: SessionClient, sessionId: string) => client.resumeSession(sessionId, {
  // Every poll resumes, so resuming must have no side effects: no persisted session.resume event, and the SDK's
  // default of treating pending work as interrupted must never stop a running turn.
  availableTools: [], continuePendingWork: true, suppressResumeEvent: true,
  onPermissionRequest: () => ({ kind: 'denied-no-approval-rule-and-could-not-request-from-user' }),
});

async function providerCall<T>(pending: Promise<T>) {
  try {
    return await pending;
  } catch (error) {
    throw error instanceof ApiFailure ? error : new ApiFailure('PROVIDER_ERROR');
  }
}

async function withDeadline<T>(timeoutMs: number, parent: AbortSignal | undefined,
  work: (cancelled: Promise<never>) => Promise<T>) {
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = parent ? AbortSignal.any([parent, deadline]) : deadline;
  signal.throwIfAborted();
  const cancelled = Promise.withResolvers<never>();
  const listener = addAbortListener(signal, () => cancelled.reject(signal.reason));
  try {
    return await work(cancelled.promise);
  } finally {
    listener[Symbol.dispose]();
  }
}

async function deliver(session: CloudSession, prompt: string, turnId: string, cancelled: Promise<never>) {
  const consumed = Promise.withResolvers<void>();
  const unsubscribe = session.on((event) => {
    if (event.type === 'user.message' && isRoot(event) && event.data?.clientTurnId === turnId) consumed.resolve();
  });
  try {
    const sent = session.send({ prompt, clientTurnId: turnId });
    await Promise.race([consumed.promise, sent.then(() => consumed.promise), cancelled]);
  } finally {
    unsubscribe();
  }
}

function classify(events: readonly CloudEvent[], turnId: string): ClassifiedTurn {
  const start = events.findIndex((event) =>
    event.type === 'user.message' && isRoot(event) && event.data?.clientTurnId === turnId);
  if (start < 0) return { status: 'missing' };
  const interaction = events[start]?.data?.interactionId;
  const ours = (data: CloudEvent['data']) => interaction !== undefined && data?.interactionId === interaction;
  const activity: ActivityEvent[] = [];
  const note = (event: CloudEvent, kind: ActivityEvent['kind'], label: string) => {
    const at = Date.parse(event.timestamp ?? '');
    if (!Number.isNaN(at)) activity.push({ kind, label, at });
  };
  // SDK turn events mark single model iterations. The turn ends with a root iteration whose last reply requests no tools.
  let phase: 'waiting' | 'working' | 'ended' = 'waiting';
  let open: string | undefined;
  let reply: { text: string; final: boolean } | undefined;
  for (const event of events.slice(start + 1)) {
    const { type, data } = event;
    if (type === 'tool.execution_start' && phase === 'working' && data?.toolName !== undefined) {
      note(event, 'tool', toolLabel(data.toolName));
    }
    if (!isRoot(event)) continue;
    if (type === 'assistant.turn_start' && ours(data)) {
      if (phase !== 'working') note(event, 'turn_started', 'Turn started');
      phase = 'working';
      open = data?.turnId;
    } else if (type === 'assistant.message' && ours(data) && data?.content !== undefined) {
      reply = { text: data.content, final: !data.toolRequests?.length };
    } else if (type === 'assistant.turn_end' && open !== undefined && data?.turnId === open) {
      open = undefined;
      if (reply?.final) {
        phase = 'ended';
        note(event, 'turn_ended', 'Turn ended');
      }
    }
  }
  return phase === 'ended' && reply ? { status: 'ended', text: reply.text, activity } : { status: 'pending', activity };
}

function sessionUsage(raw: unknown): SessionUsage | null {
  const sample = readCopilotUsage(raw);
  if (!sample) return null;
  const usage = {
    aiCredits: sample.nanoAiu === null ? null : sample.nanoAiu / nanoUnitsPerCredit, premiumRequests: sample.premiumRequests,
  };
  // A fresh runtime may not have counted a remote session's usage, so a sample with no positive unit stays unmeasured.
  return [usage.aiCredits, usage.premiumRequests].some((value) => value !== null && value > 0) ? usage : null;
}

async function read(session: CloudSession, turnId: string, cancelled: Promise<never>): Promise<TurnRead> {
  const turn = classify(await Promise.race([session.getEvents(), cancelled]), turnId);
  if (turn.status !== 'ended') return turn;
  const usage = await Promise.race([session.rpc.usage.getMetrics(), cancelled]).then(sessionUsage, () => null);
  return { ...turn, usage };
}

export function createSessionPort(input: { token: string; repository: { owner: string; name: string }; expectedLogin: string;
  create?: RuntimeFactory<Runtime & SessionClient> }): SessionPort {
  const { token, repository, expectedLogin, create = createSessionSdk } = input;
  const resumed = <T>(sessionId: string, timeoutMs: number, signal: AbortSignal | undefined,
    work: (session: CloudSession, cancelled: Promise<never>) => Promise<T>) =>
    providerCall(withCopilotRuntime(token, create, (client) => withDeadline(timeoutMs, signal, async (cancelled) => {
      const status = await Promise.race([client.getAuthStatus(), cancelled]);
      if (!status.isAuthenticated || status.authType !== 'token') throw new ApiFailure('COPILOT_REAUTH_REQUIRED');
      if (status.login?.toLowerCase() !== expectedLogin.toLowerCase()) throw new ApiFailure('ACCESS_UNVERIFIED');
      const session = await Promise.race([resume(client, sessionId), cancelled]);
      return work(session, cancelled);
    }), timeoutMs));
  return {
    // The SDK's own errors can quote provider text, so a start that fails other than on the account check is only a
    // PROVIDER_ERROR.
    async start({ sessionId, branch, model, reasoningEffort, prompt, turnId }, signal) {
      const { sessionUrl } = await providerCall(withCopilotRuntime(token, create, (client) => startCloudSession(client, {
        requestedSessionId: sessionId, repository: { owner: repository.owner, name: repository.name, branch }, expectedLogin,
        turnId, prompt, model, ...(reasoningEffort !== null && { reasoningEffort }),
      }, signal), 65_000));
      return { sessionUrl: sessionUrl ?? null };
    },
    send: ({ sessionId, prompt, turnId }, signal) =>
      resumed(sessionId, 65_000, signal, (session, cancelled) => deliver(session, prompt, turnId, cancelled)),
    readTurn: ({ sessionId, turnId }, signal) =>
      resumed(sessionId, 30_000, signal, (session, cancelled) => read(session, turnId, cancelled)),
    readUsage: (sessionId, signal) =>
      resumed(sessionId, 30_000, signal, (session, cancelled) =>
        Promise.race([session.rpc.usage.getMetrics(), cancelled]).then(sessionUsage)),
  };
}
