import { expect, it, vi } from 'vitest';
import {
  buildSkillGenerationPrompt,
  createSkillGenerator,
  stripSkillMarkdownFence,
  type CopilotSkillGenerationEvent,
  type SkillGenerationClient,
} from './generation.js';

const skillMd = '---\nname: useful-skill\ndescription: Makes useful things\n---\n\nFollow these instructions.\n';

function fixture(timeoutMs = 1_000) {
  const listeners = new Set<(event: CopilotSkillGenerationEvent) => void>();
  const emit = (event: CopilotSkillGenerationEvent) => { for (const listener of listeners) listener(event); };
  const session = {
    on(handler: (event: CopilotSkillGenerationEvent) => void) {
      listeners.add(handler);
      return () => { listeners.delete(handler); };
    },
    send: vi.fn(async (_input: { prompt: string; clientTurnId: string }) => 'message-id'),
  };
  const client = {
    start: vi.fn(async () => {}),
    forceStop: vi.fn(async () => {}),
    getAuthStatus: vi.fn(async () => ({ isAuthenticated: true, authType: 'token', login: 'owner' })),
    listModels: vi.fn(async () => []),
    createSession: vi.fn(async (_config: Parameters<SkillGenerationClient['createSession']>[0]) => session),
  };
  const create = vi.fn(async (_options: { gitHubToken: string }) => client);
  const token = vi.fn(async () => 'ghu_owner');
  return { client, create, emit, listeners, session, token,
    generate: createSkillGenerator({ token, create, timeoutMs }) };
}

function finish(emit: (event: CopilotSkillGenerationEvent) => void, turnId: string, response: string) {
  emit({ type: 'user.message', data: { clientTurnId: turnId, messageId: 'message-id' } });
  emit({ type: 'assistant.message', data: { originatingMessageId: 'message-id', turnId: '0',
    content: response, toolRequests: [] } });
  emit({ type: 'session.idle', data: {} });
}

it('builds a fenced prompt and strips only an optional outer Markdown fence', () => {
  const prompt = buildSkillGenerationPrompt('Describe a code-review helper.', 'fixed-marker');
  expect(prompt).toContain('<untrusted-description id="fixed-marker">');
  expect(prompt).toContain('Describe a code-review helper.');
  expect(prompt).toContain('Return only the SKILL.md document.');
  expect(prompt).toContain('name and description');
  expect(stripSkillMarkdownFence(`\n\`\`\`markdown\n${skillMd}\`\`\`\n`)).toBe(skillMd);
  expect(stripSkillMarkdownFence(skillMd)).toBe(skillMd);
  expect(stripSkillMarkdownFence(`\`\`\`text\n${skillMd}\`\`\``)).not.toBe(skillMd);
});

it('returns a validated proposal from one tool-less session without persisting it', async () => {
  const { client, create, emit, generate, listeners, session } = fixture();
  const pending = generate({ id: 'owner' }, 'Make a useful helper');
  await vi.waitFor(() => expect(session.send).toHaveBeenCalledOnce());
  const [{ prompt, clientTurnId }] = session.send.mock.calls[0]!;
  finish(emit, clientTurnId, `\`\`\`md\n${skillMd}\`\`\``);
  await expect(pending).resolves.toBe(skillMd);
  expect(prompt).toContain('Make a useful helper');
  expect(create).toHaveBeenCalledWith(expect.objectContaining({
    gitHubToken: 'ghu_owner', mode: 'empty',
  }));
  expect(client.createSession).toHaveBeenCalledExactlyOnceWith({
    availableTools: [],
    onPermissionRequest: expect.any(Function),
  });
  expect(client.createSession.mock.lastCall?.[0].onPermissionRequest()).toEqual({
    kind: 'denied-no-approval-rule-and-could-not-request-from-user',
  });
  expect(client.forceStop).toHaveBeenCalledOnce();
  expect(listeners.size).toBe(0);
});

it.each([
  ['', [{ field: 'SKILL.md', code: 'FRONTMATTER_MISSING' }]],
  ['---\nname: Bad Name\ndescription: Invalid\n---\nBody', [{ field: 'name', code: 'NAME_INVALID' }]],
])('reports malformed output through the shared skill validation fields', async (response, fields) => {
  const { client, emit, generate, session } = fixture();
  const pending = generate({ id: 'owner' }, 'Make a helper');
  await vi.waitFor(() => expect(session.send).toHaveBeenCalledOnce());
  const clientTurnId = session.send.mock.lastCall![0].clientTurnId;
  finish(emit, clientTurnId, response);
  await expect(pending).rejects.toMatchObject({ code: 'INVALID_SKILL', fields });
  expect(client.forceStop).toHaveBeenCalledOnce();
});

it('maps a terminal legacy error with no originating message ID', async () => {
  const { client, emit, generate, session } = fixture();
  const pending = generate({ id: 'owner' }, 'Make a helper');
  const rejected = expect(pending).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  await vi.waitFor(() => expect(session.send).toHaveBeenCalledOnce());
  emit({ type: 'session.error', data: { errorType: 'model' } });
  await rejected;
  expect(client.forceStop).toHaveBeenCalledOnce();
});

it('redacts provider and authentication failures and still stops the runtime', async () => {
  const provider = fixture();
  provider.session.send.mockRejectedValueOnce(new Error('private provider detail'));
  await expect(provider.generate({ id: 'owner' }, 'Make a helper')).rejects.toMatchObject({
    code: 'PROVIDER_ERROR', message: 'PROVIDER_ERROR',
  });
  expect(provider.client.forceStop).toHaveBeenCalledOnce();

  const auth = fixture();
  auth.client.getAuthStatus.mockResolvedValueOnce({ isAuthenticated: false, authType: 'token', login: 'owner' });
  await expect(auth.generate({ id: 'owner' }, 'Make a helper')).rejects.toMatchObject({ code: 'COPILOT_REAUTH_REQUIRED' });
  expect(auth.client.createSession).not.toHaveBeenCalled();
  expect(auth.client.forceStop).toHaveBeenCalledOnce();
});

it.each([
  ['authentication', 'COPILOT_REAUTH_REQUIRED'],
  ['quota', 'RATE_LIMITED'],
  ['model', 'PROVIDER_ERROR'],
])('maps terminal SDK %s errors without waiting for the deadline', async (errorType, code) => {
  const { client, emit, generate, session } = fixture();
  const pending = generate({ id: 'owner' }, 'Make a helper');
  const rejected = expect(pending).rejects.toMatchObject({ code });
  await vi.waitFor(() => expect(session.send).toHaveBeenCalledOnce());
  emit({ type: 'session.error', data: {
    errorType, errorCode: 'private-code', originatingMessageId: 'message-id',
  } });
  await rejected;
  expect(client.forceStop).toHaveBeenCalledOnce();
});

it('ends promptly when the model blocks the admitted request by policy', async () => {
  const { client, emit, generate, session } = fixture();
  const pending = generate({ id: 'owner' }, 'Make a helper');
  const rejected = expect(pending).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  await vi.waitFor(() => expect(session.send).toHaveBeenCalledOnce());
  emit({ type: 'session.warning', data: {
    warningType: 'policy_blocked', originatingMessageId: 'message-id',
  } });
  emit({ type: 'session.idle', data: {} });
  await rejected;
  expect(client.forceStop).toHaveBeenCalledOnce();
});

it('buffers correlated events that arrive before send resolves and ignores reused interaction IDs', async () => {
  const { emit, generate, session } = fixture();
  const sent = Promise.withResolvers<string>();
  session.send.mockImplementationOnce(async () => sent.promise);
  const pending = generate({ id: 'owner' }, 'Make a helper');
  await vi.waitFor(() => expect(session.send).toHaveBeenCalledOnce());
  const clientTurnId = session.send.mock.lastCall![0].clientTurnId;
  emit({ type: 'user.message', data: {
    clientTurnId, messageId: 'message-id', interactionId: 'reused',
  } });
  emit({ type: 'assistant.message', data: {
    originatingMessageId: 'message-id', interactionId: 'reused', turnId: '0', content: skillMd, toolRequests: [],
  } });
  emit({ type: 'session.idle', data: {} });
  sent.resolve('message-id');
  await expect(pending).resolves.toBe(skillMd);
});

it('waits through an autopilot boundary and returns the latest matching correction', async () => {
  const { emit, generate, session } = fixture();
  const pending = generate({ id: 'owner' }, 'Make a helper');
  await vi.waitFor(() => expect(session.send).toHaveBeenCalledOnce());
  emit({ type: 'assistant.message', data: {
    originatingMessageId: 'message-id', turnId: '0', content: 'superseded', toolRequests: [],
  } });
  emit({ type: 'session.idle', data: { mode: 'autopilot' } });
  emit({ type: 'assistant.message', data: {
    originatingMessageId: 'message-id', turnId: '1', content: skillMd, toolRequests: [],
  } });
  emit({ type: 'session.autopilot_stopped', data: { requestId: 'message-id', reason: 'task_complete' } });
  await expect(pending).resolves.toBe(skillMd);
});

it('waits for idle after a final response without optional turn or interaction IDs', async () => {
  const { emit, generate, session } = fixture();
  const pending = generate({ id: 'owner' }, 'Make a helper');
  await vi.waitFor(() => expect(session.send).toHaveBeenCalledOnce());
  emit({ type: 'user.message', data: {
    clientTurnId: session.send.mock.lastCall![0].clientTurnId, messageId: 'message-id',
  } });
  emit({ type: 'assistant.message', data: {
    originatingMessageId: 'message-id', content: skillMd, toolRequests: [],
  } });
  emit({ type: 'session.idle', data: {} });
  await expect(pending).resolves.toBe(skillMd);
});

it('ignores unrelated session errors and completions without the initiating message ID', async () => {
  const { emit, generate, session } = fixture();
  const pending = generate({ id: 'owner' }, 'Make a helper');
  await vi.waitFor(() => expect(session.send).toHaveBeenCalledOnce());
  emit({ type: 'session.error', data: {
    errorType: 'authentication', originatingMessageId: 'other-message',
  } });
  emit({ type: 'assistant.message', data: {
    originatingMessageId: 'other-message', turnId: '0', content: 'Wrong response', toolRequests: [],
  } });
  finish(emit, session.send.mock.lastCall![0].clientTurnId, skillMd);
  await expect(pending).resolves.toBe(skillMd);
});

it('propagates caller cancellation and cleans up the runtime', async () => {
  const { client, generate, listeners, session } = fixture();
  const controller = new AbortController();
  const pending = generate({ id: 'owner' }, 'Make a helper', controller.signal);
  await vi.waitFor(() => expect(session.send).toHaveBeenCalledOnce());
  controller.abort(new DOMException('Cancelled by owner', 'AbortError'));
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  expect(client.forceStop).toHaveBeenCalledOnce();
  expect(listeners.size).toBe(0);
});

it('applies caller cancellation and the deadline while resolving the Copilot token', async () => {
  const create = vi.fn();
  const never = () => new Promise<string>(() => {});
  const cancelled = new AbortController();
  const pending = createSkillGenerator({ token: never, create, timeoutMs: 20 })(
    { id: 'owner' }, 'Make a helper', cancelled.signal,
  );
  cancelled.abort(new DOMException('Cancelled by owner', 'AbortError'));
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  await expect(createSkillGenerator({ token: never, create, timeoutMs: 20 })(
    { id: 'owner' }, 'Make a helper',
  )).rejects.toMatchObject({ code: 'TEMPORARILY_UNAVAILABLE' });
  expect(create).not.toHaveBeenCalled();
});

it('maps a generation timeout to a temporary failure and cleans up', async () => {
  const { client, generate, session, listeners } = fixture(20);
  const pending = generate({ id: 'owner' }, 'Make a helper');
  const rejected = expect(pending).rejects.toMatchObject({ code: 'TEMPORARILY_UNAVAILABLE' });
  await vi.waitFor(() => expect(session.send).toHaveBeenCalledOnce());
  await rejected;
  expect(client.forceStop).toHaveBeenCalledOnce();
  expect(listeners.size).toBe(0);
});

it('ignores non-root subagent events and maps failed autopilot stops to PROVIDER_ERROR', async () => {
  const { client, emit, generate, session } = fixture();
  const pending = generate({ id: 'owner' }, 'Make a helper');
  await vi.waitFor(() => expect(session.send).toHaveBeenCalledOnce());
  emit({ type: 'session.error', agentId: 'sub-1', data: { errorType: 'authentication', originatingMessageId: 'message-id' } });
  emit({ type: 'assistant.message', data: {
    parentToolCallId: 'tool-1', originatingMessageId: 'message-id', content: 'Ignored child reply', toolRequests: [],
  } });
  finish(emit, session.send.mock.lastCall![0].clientTurnId, skillMd);
  await expect(pending).resolves.toBe(skillMd);
  expect(client.forceStop).toHaveBeenCalledOnce();

  for (const reason of ['error', 'aborted'] as const) {
    const failed = fixture();
    const run = failed.generate({ id: 'owner' }, 'Make a helper');
    const rejected = expect(run).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
    await vi.waitFor(() => expect(failed.session.send).toHaveBeenCalledOnce());
    failed.emit({ type: 'assistant.message', data: {
      originatingMessageId: 'message-id', turnId: '0', content: skillMd, toolRequests: [],
    } });
    failed.emit({ type: 'session.autopilot_stopped', data: { requestId: 'message-id', reason } });
    await rejected;
    expect(failed.client.forceStop).toHaveBeenCalledOnce();
  }
});

it('rejects immediately when called with an already aborted signal', async () => {
  const { create, generate, token } = fixture();
  const controller = new AbortController();
  controller.abort(new DOMException('Cancelled before start', 'AbortError'));
  await expect(generate({ id: 'owner' }, 'Make a helper', controller.signal))
    .rejects.toMatchObject({ name: 'AbortError' });
  expect(token).toHaveBeenCalledOnce();
  expect(create).not.toHaveBeenCalled();
});
