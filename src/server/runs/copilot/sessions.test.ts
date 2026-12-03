import { afterEach, expect, it, vi } from 'vitest';
import type { CloudEvent } from '../../tasks/cloud-launch.js';
import type { ActivityEvent, SessionUsage } from '../types.js';
import { createSessionPort, type SessionClient } from './sessions.js';

const base = 1_795_860_000_000; // 2026-11-28T10:00:00.000Z
const time = (second: number) => `2026-11-28T10:00:${String(second).padStart(2, '0')}.000Z`;
const tool = (second: number, toolName: string) => ({
  type: 'tool.execution_start', timestamp: time(second),
  data: { toolCallId: `call-${second}`, toolName, turnId: '0', arguments: { command: `echo private-${second}` } },
});

function fixture() {
  const listeners = new Set<(event: CloudEvent) => void>();
  const emit = (event: CloudEvent) => { for (const listener of listeners) listener(event); };
  const session = {
    sessionId: 'reserved-session',
    on(handler: (event: CloudEvent) => void) {
      listeners.add(handler);
      return () => { listeners.delete(handler); };
    },
    getEvents: vi.fn(async (): Promise<CloudEvent[]> => []),
    send: vi.fn(async (_input: { prompt: string; clientTurnId: string }) => 'not-a-delivery-receipt'),
    rpc: { usage: { getMetrics: vi.fn(async (): Promise<unknown> => ({
      aiCreditsStatus: 'complete', totalNanoAiu: 1_500_000_000, totalPremiumRequestCost: 2, raw: 'private',
    })) } },
  };
  const client = {
    start: vi.fn(async () => {}),
    forceStop: vi.fn(async () => {}),
    listModels: vi.fn(async () => []),
    getAuthStatus: vi.fn(async (): Promise<{ isAuthenticated: boolean; authType: string; login?: string }> =>
      ({ isAuthenticated: true, authType: 'token', login: 'Requester' })),
    createSession: vi.fn(async (_config: Parameters<SessionClient['createSession']>[0]) => session),
    resumeSession: vi.fn(async (_sessionId: string, _config: Parameters<SessionClient['resumeSession']>[1]) => session),
  };
  const create = vi.fn(async (_options: { gitHubToken: string }) => client);
  const port = createSessionPort({
    token: 'ghu_requester', repository: { owner: 'octo', name: 'widgets' }, expectedLogin: 'requester', create,
  });
  return { client, create, emit, listeners, port, session };
}

afterEach(() => {
  vi.useRealTimers();
});

const start = {
  sessionId: 'reserved-session', branch: 'main', model: 'gpt-5.4', reasoningEffort: 'high', prompt: 'Plan the issue.',
  turnId: 'turn-1',
};
const followUp = { sessionId: 'reserved-session', prompt: 'Address the findings.', turnId: 'turn-2' };
const endedTurn: CloudEvent[] = [
  { type: 'user.message', timestamp: time(1), data: { clientTurnId: 'turn-1', interactionId: 'planning', content: 'Plan.' } },
  { type: 'assistant.turn_start', timestamp: time(2), data: { interactionId: 'planning', turnId: '0' } },
  { type: 'assistant.message', timestamp: time(3), data: { interactionId: 'planning', turnId: '0', content: 'Done',
    toolRequests: [] } },
  { type: 'assistant.turn_end', timestamp: time(4), data: { turnId: '0' } },
];
const endedActivity: ActivityEvent[] = [
  { kind: 'turn_started', label: 'Turn started', at: base + 2_000 },
  { kind: 'turn_ended', label: 'Turn ended', at: base + 4_000 },
];

it('starts with the reserved session ID and expected login', async () => {
  const { client, create, emit, port, session } = fixture();
  client.getAuthStatus.mockResolvedValueOnce({ isAuthenticated: true, authType: 'token', login: 'someone-else' });
  await expect(port.start(start)).rejects.toThrow('ACCESS_UNVERIFIED');
  expect(client.createSession).not.toHaveBeenCalled();
  session.getEvents.mockResolvedValueOnce([
    { type: 'session.start', data: { producer: 'copilot-agent' } },
    { type: 'session.info', data: { infoType: 'remote', url: 'https://github.com/copilot/tasks/reserved-session' } },
  ]);
  session.send.mockImplementationOnce(async ({ clientTurnId }) => {
    emit({ type: 'user.message', data: { clientTurnId } });
    return 'not-a-delivery-receipt';
  });
  await expect(port.start(start)).resolves.toEqual({ sessionUrl: 'https://github.com/copilot/tasks/reserved-session' });
  expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ gitHubToken: 'ghu_requester' }));
  expect(client.createSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    sessionId: 'reserved-session', cloud: { repository: { owner: 'octo', name: 'widgets', branch: 'main' } },
    model: 'gpt-5.4', reasoningEffort: 'high',
  }));
  expect(session.send).toHaveBeenCalledExactlyOnceWith({ prompt: 'Plan the issue.', clientTurnId: 'turn-1' });
});

it('reports any other failed start as PROVIDER_ERROR, without its message', async () => {
  const { client, create, port } = fixture();
  client.getAuthStatus.mockResolvedValueOnce({ isAuthenticated: false, authType: 'token', login: 'Requester' });
  await expect(port.start(start)).rejects.toMatchObject({ code: 'COPILOT_REAUTH_REQUIRED' });
  client.createSession.mockRejectedValueOnce(new Error('private policy detail'));
  await expect(port.start(start)).rejects.toMatchObject({ code: 'PROVIDER_ERROR', message: 'PROVIDER_ERROR' });
  create.mockRejectedValueOnce(new Error('private runtime detail'));
  await expect(port.start(start)).rejects.toMatchObject({ code: 'PROVIDER_ERROR', message: 'PROVIDER_ERROR' });
  await expect(port.start(start, AbortSignal.abort())).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
});

it('omits an unset reasoning effort and reports no unverified session URL', async () => {
  const { client, emit, port, session } = fixture();
  session.getEvents.mockResolvedValueOnce([{ type: 'session.start', data: { producer: 'copilot-agent' } }]);
  session.send.mockImplementationOnce(async ({ clientTurnId }) => {
    emit({ type: 'user.message', data: { clientTurnId } });
    return 'not-a-delivery-receipt';
  });
  await expect(port.start({ ...start, reasoningEffort: null })).resolves.toEqual({ sessionUrl: null });
  expect(client.createSession.mock.lastCall?.[0]).not.toHaveProperty('reasoningEffort');
});

it('confirms follow-up delivery by client turn ID', async () => {
  const { client, emit, listeners, port, session } = fixture();
  session.send.mockImplementationOnce(async () => {
    emit({ type: 'user.message', data: { clientTurnId: 'turn-1' } });
    emit({ type: 'user.message', agentId: 'explorer', data: { clientTurnId: 'turn-2' } });
    return 'not-a-delivery-receipt';
  });
  let delivered = false;
  const pending = port.send(followUp).then(() => { delivered = true; });
  await vi.waitFor(() => expect(session.send).toHaveBeenCalledOnce());
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(delivered).toBe(false);
  emit({ type: 'user.message', data: { clientTurnId: 'turn-2' } });
  await pending;
  expect(client.resumeSession).toHaveBeenCalledExactlyOnceWith('reserved-session', expect.objectContaining({
    availableTools: [],
  }));
  expect(client.resumeSession.mock.lastCall?.[1].onPermissionRequest()).toEqual({
    kind: 'denied-no-approval-rule-and-could-not-request-from-user',
  });
  expect(session.send).toHaveBeenCalledExactlyOnceWith({ prompt: 'Address the findings.', clientTurnId: 'turn-2' });
  expect(listeners.size).toBe(0);
  session.send.mockImplementationOnce(async ({ clientTurnId }) => {
    emit({ type: 'user.message', data: { clientTurnId } });
    return 'not-a-delivery-receipt';
  });
  await expect(port.send({ ...followUp, turnId: 'turn-3' })).resolves.toBeUndefined();
  expect(client.createSession).not.toHaveBeenCalled();
});

it('resumes reads and follow-ups without a resume event or interrupting pending work', async () => {
  const { client, emit, port, session } = fixture();
  session.getEvents.mockResolvedValueOnce(endedTurn);
  await port.readTurn({ sessionId: 'reserved-session', turnId: 'turn-1' });
  session.send.mockImplementationOnce(async ({ clientTurnId }) => {
    emit({ type: 'user.message', data: { clientTurnId } });
    return 'not-a-delivery-receipt';
  });
  await port.send(followUp);
  expect(client.resumeSession.mock.calls).toEqual([
    ['reserved-session', expect.objectContaining({ continuePendingWork: true, suppressResumeEvent: true })],
    ['reserved-session', expect.objectContaining({ continuePendingWork: true, suppressResumeEvent: true })],
  ]);
});

it('throws PROVIDER_ERROR when delivery is never confirmed', async () => {
  const { client, listeners, port, session } = fixture();
  const controller = new AbortController();
  const unconfirmed = expect(port.send(followUp, controller.signal)).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  await vi.waitFor(() => expect(session.send).toHaveBeenCalledOnce());
  controller.abort();
  await unconfirmed;
  expect(listeners.size).toBe(0);
  session.send.mockRejectedValueOnce(new Error('private transport detail'));
  await expect(port.send(followUp)).rejects.toMatchObject({ code: 'PROVIDER_ERROR', message: 'PROVIDER_ERROR' });
  client.resumeSession.mockRejectedValueOnce(new Error('private resume detail'));
  await expect(port.send(followUp)).rejects.toMatchObject({ code: 'PROVIDER_ERROR', message: 'PROVIDER_ERROR' });
  expect(client.forceStop).toHaveBeenCalledTimes(3);
});

it.each<[string, { isAuthenticated: boolean; authType: string; login?: string }, string]>([
  ['signed out', { isAuthenticated: false, authType: 'token', login: 'Requester' }, 'COPILOT_REAUTH_REQUIRED'],
  ['not a token grant', { isAuthenticated: true, authType: 'oauth', login: 'Requester' }, 'COPILOT_REAUTH_REQUIRED'],
  ['another account', { isAuthenticated: true, authType: 'token', login: 'someone-else' }, 'ACCESS_UNVERIFIED'],
  ['no login', { isAuthenticated: true, authType: 'token' }, 'ACCESS_UNVERIFIED'],
])('checks the Copilot account before resuming (%s)', async (_case, status, code) => {
  const { client, port, session } = fixture();
  client.getAuthStatus.mockResolvedValue(status);
  await expect(port.readTurn({ sessionId: 'reserved-session', turnId: 'turn-1' })).rejects.toMatchObject({ code });
  await expect(port.send(followUp)).rejects.toMatchObject({ code });
  expect(client.resumeSession).not.toHaveBeenCalled();
  expect(session.send).not.toHaveBeenCalled();
});

it('gives up on a hung read after 30 seconds and a hung follow-up after 65 seconds', async () => {
  vi.useFakeTimers();
  const { client, port } = fixture();
  client.resumeSession.mockImplementation(() => new Promise<never>(() => {}));
  const failures: string[] = [];
  const record = (call: string) => (error: { code?: string }) => { failures.push(`${call} ${error.code}`); };
  void port.send(followUp).catch(record('send'));
  void port.readTurn({ sessionId: 'reserved-session', turnId: 'turn-1' }).catch(record('read'));
  await vi.advanceTimersByTimeAsync(29_999);
  expect(failures).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(failures).toEqual(['read PROVIDER_ERROR']);
  await vi.advanceTimersByTimeAsync(34_999);
  expect(failures).toEqual(['read PROVIDER_ERROR']);
  await vi.advanceTimersByTimeAsync(1);
  expect(failures).toEqual(['read PROVIDER_ERROR', 'send PROVIDER_ERROR']);
});

it('reads the final assistant message of the turn', async () => {
  const { client, port, session } = fixture();
  session.getEvents.mockResolvedValueOnce([
    { type: 'session.start', timestamp: time(0), data: { producer: 'copilot-agent' } },
    { type: 'user.message', timestamp: time(1), data: { clientTurnId: 'turn-1', interactionId: 'planning', content: 'Plan.' } },
    { type: 'assistant.turn_start', timestamp: time(2), data: { interactionId: 'planning', turnId: '0' } },
    { type: 'assistant.message', timestamp: time(3), data: { interactionId: 'planning', turnId: '0', content: 'First plan',
      toolRequests: [] } },
    { type: 'assistant.turn_end', timestamp: time(4), data: { turnId: '0' } },
    { type: 'user.message', timestamp: time(5), data: { clientTurnId: 'turn-2', interactionId: 'revision', content: 'Revise.' } },
    { type: 'assistant.turn_start', timestamp: time(6), data: { interactionId: 'revision', turnId: '0' } },
    { type: 'assistant.message', timestamp: time(7), data: { interactionId: 'revision', turnId: '0', content: 'Reading.',
      toolRequests: [{ toolCallId: 'call-8', name: 'view' }] } },
    tool(8, 'view'),
    { type: 'assistant.turn_end', timestamp: time(9), data: { turnId: '0' } },
    { type: 'assistant.turn_start', timestamp: time(10), data: { interactionId: 'revision', turnId: '1' } },
    { type: 'assistant.message', timestamp: time(11), data: { interactionId: 'revision', turnId: '1', content: 'Revised plan',
      toolRequests: [] } },
    { type: 'assistant.message', agentId: 'explorer', timestamp: time(12), data: { interactionId: 'revision',
      content: 'Sub-agent notes' } },
    { type: 'assistant.message', timestamp: time(13), data: { interactionId: 'revision', parentToolCallId: 'call-2',
      content: 'Tool-scoped notes' } },
    { type: 'assistant.turn_end', timestamp: time(14), data: { turnId: '1' } },
    { type: 'user.message', timestamp: time(15), data: { clientTurnId: 'turn-3', interactionId: 'later', content: 'Later.' } },
    { type: 'assistant.turn_start', timestamp: time(16), data: { interactionId: 'later', turnId: '0' } },
    { type: 'assistant.message', timestamp: time(17), data: { interactionId: 'later', turnId: '0', content: 'Later reply' } },
  ]);
  await expect(port.readTurn({ sessionId: 'reserved-session', turnId: 'turn-2' })).resolves.toEqual({
    status: 'ended', text: 'Revised plan', usage: { aiCredits: 1.5, premiumRequests: 2 },
    activity: [
      { kind: 'turn_started', label: 'Turn started', at: base + 6_000 },
      { kind: 'tool', label: 'Used a tool', at: base + 8_000 },
      { kind: 'turn_ended', label: 'Turn ended', at: base + 14_000 },
    ],
  });
  expect(client.resumeSession).toHaveBeenCalledExactlyOnceWith('reserved-session', expect.objectContaining({
    availableTools: [],
  }));
  expect(session.send).not.toHaveBeenCalled();
});

const revision: CloudEvent = {
  type: 'user.message', timestamp: time(1), data: { clientTurnId: 'turn-2', interactionId: 'revision', content: 'Revise.' },
};
const firstModelTurn: CloudEvent[] = [
  { type: 'assistant.turn_start', timestamp: time(2), data: { interactionId: 'revision', turnId: '0' } },
  { type: 'assistant.message', timestamp: time(3), data: { interactionId: 'revision', turnId: '0', content: 'Searching.',
    toolRequests: [{ toolCallId: 'call-4', name: 'rg' }] } },
  tool(4, 'rg'),
  { type: 'assistant.turn_end', timestamp: time(5), data: { turnId: '0' } },
];
const searching: ActivityEvent[] = [
  { kind: 'turn_started', label: 'Turn started', at: base + 2_000 },
  { kind: 'tool', label: 'Searched', at: base + 4_000 },
];
it.each<[string, CloudEvent[], ActivityEvent[]]>([
  ['before the first model turn', [revision], []],
  ['between model turns', [revision, ...firstModelTurn], searching],
  ['until the root turn ends', [revision, ...firstModelTurn,
    { type: 'assistant.turn_start', timestamp: time(6), data: { interactionId: 'revision', turnId: '1' } },
    { type: 'assistant.message', timestamp: time(7), data: { interactionId: 'revision', turnId: '1', content: 'Revised plan',
      toolRequests: [] } },
    { type: 'assistant.turn_end', agentId: 'explorer', timestamp: time(8), data: { turnId: '1' } },
    { type: 'assistant.turn_end', timestamp: time(9), data: { turnId: '1', parentToolCallId: 'call-2' } },
  ], searching],
  ['without an interaction to match', [
    { type: 'user.message', timestamp: time(1), data: { clientTurnId: 'turn-2', content: 'Revise.' } },
    { type: 'assistant.turn_start', timestamp: time(2), data: { turnId: '0' } },
    { type: 'assistant.message', timestamp: time(3), data: { turnId: '0', content: 'Unattributed', toolRequests: [] } },
    { type: 'assistant.turn_end', timestamp: time(4), data: { turnId: '0' } },
  ], []],
])('reports pending while the turn runs (%s)', async (_case, history, activity) => {
  const { port, session } = fixture();
  session.getEvents.mockResolvedValueOnce(history);
  await expect(port.readTurn({ sessionId: 'reserved-session', turnId: 'turn-2' })).resolves.toEqual({
    status: 'pending', activity,
  });
  expect(session.rpc.usage.getMetrics).not.toHaveBeenCalled();
});

it('reports missing for an unknown turn', async () => {
  const { port, session } = fixture();
  session.getEvents.mockResolvedValueOnce([
    { type: 'user.message', timestamp: time(1), data: { clientTurnId: 'turn-1', interactionId: 'planning', content: 'Plan.' } },
    { type: 'user.message', agentId: 'explorer', timestamp: time(2), data: { clientTurnId: 'turn-2', interactionId: 'planning',
      content: 'Delegated.' } },
    { type: 'assistant.turn_start', timestamp: time(3), data: { interactionId: 'planning', turnId: '0' } },
  ]);
  await expect(port.readTurn({ sessionId: 'reserved-session', turnId: 'turn-2' })).resolves.toEqual({ status: 'missing' });
  expect(session.rpc.usage.getMetrics).not.toHaveBeenCalled();
});

it('normalizes tool activity without arguments', async () => {
  const { port, session } = fixture();
  const untimed = { type: 'tool.execution_start', data: { toolCallId: 'call-untimed', toolName: 'glob', turnId: '0' } };
  session.getEvents.mockResolvedValueOnce([
    { type: 'user.message', timestamp: time(1), data: { clientTurnId: 'turn-1', interactionId: 'planning', content: 'private' } },
    tool(2, 'bash'),
    { type: 'assistant.turn_start', timestamp: time(3), data: { interactionId: 'planning', turnId: '0' } },
    { type: 'assistant.message', timestamp: time(4), data: { interactionId: 'planning', turnId: '0', content: 'private',
      toolRequests: [{ toolCallId: 'call-5', name: 'edit', arguments: { path: 'private.ts' } }] } },
    tool(5, 'edit'), tool(6, 'apply_patch'), tool(7, 'bash'), tool(8, 'read_powershell'), tool(9, 'rg'),
    tool(10, 'web_search'), tool(11, 'view'), { ...tool(12, 'grep'), agentId: 'explorer' }, untimed,
    { type: 'assistant.turn_end', timestamp: time(13), data: { turnId: '0' } },
    { type: 'assistant.turn_start', timestamp: time(14), data: { interactionId: 'planning', turnId: '1' } },
    { type: 'assistant.message', timestamp: time(15), data: { interactionId: 'planning', turnId: '1', content: 'Done',
      toolRequests: [] } },
    { type: 'assistant.turn_end', timestamp: time(16), data: { turnId: '1' } },
    tool(17, 'bash'),
  ]);
  await expect(port.readTurn({ sessionId: 'reserved-session', turnId: 'turn-1' })).resolves.toEqual({
    status: 'ended', text: 'Done', usage: { aiCredits: 1.5, premiumRequests: 2 },
    activity: [
      { kind: 'turn_started', label: 'Turn started', at: base + 3_000 },
      { kind: 'tool', label: 'Edited files', at: base + 5_000 },
      { kind: 'tool', label: 'Edited files', at: base + 6_000 },
      { kind: 'tool', label: 'Ran a command', at: base + 7_000 },
      { kind: 'tool', label: 'Ran a command', at: base + 8_000 },
      { kind: 'tool', label: 'Searched', at: base + 9_000 },
      { kind: 'tool', label: 'Searched', at: base + 10_000 },
      { kind: 'tool', label: 'Used a tool', at: base + 11_000 },
      { kind: 'tool', label: 'Searched', at: base + 12_000 },
      { kind: 'turn_ended', label: 'Turn ended', at: base + 16_000 },
    ],
  });
});

it.each<[string, () => Promise<unknown>]>([
  ['the read fails', () => Promise.reject(new Error('private metrics failure'))],
  ['nothing was measured', async () => ({ aiCreditsStatus: 'partial', totalNanoAiu: 500 })],
])('returns null usage when metrics fail (%s)', async (_case, metrics) => {
  const { port, session } = fixture();
  session.getEvents.mockResolvedValueOnce(endedTurn);
  session.rpc.usage.getMetrics.mockImplementationOnce(metrics);
  await expect(port.readTurn({ sessionId: 'reserved-session', turnId: 'turn-1' })).resolves.toEqual({
    status: 'ended', text: 'Done', usage: null, activity: endedActivity,
  });
});

it.each<[string, unknown, SessionUsage | null]>([
  ['an all-zero sample', { aiCreditsStatus: 'complete', totalNanoAiu: 0, totalPremiumRequestCost: 0 }, null],
  ['AI credits from nano units', { aiCreditsStatus: 'complete', totalNanoAiu: 2_500_000_000, totalPremiumRequestCost: 0 },
    { aiCredits: 2.5, premiumRequests: 0 }],
  ['premium requests without AI credits', { aiCreditsStatus: 'partial', totalNanoAiu: 7, totalPremiumRequestCost: 1.5 },
    { aiCredits: null, premiumRequests: 1.5 }],
])('reports usage only when a unit was counted (%s)', async (_case, metrics, usage) => {
  const { port, session } = fixture();
  session.getEvents.mockResolvedValueOnce(endedTurn);
  session.rpc.usage.getMetrics.mockResolvedValueOnce(metrics);
  await expect(port.readTurn({ sessionId: 'reserved-session', turnId: 'turn-1' })).resolves.toEqual({
    status: 'ended', text: 'Done', usage, activity: endedActivity,
  });
});
