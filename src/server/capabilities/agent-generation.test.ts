import { describe, expect, it, vi } from 'vitest';
import type { CloudEvent } from '../tasks/cloud-launch.js';
import { ApiFailure } from '../http/problems.js';
import {
  buildAgentGenerationPrompt,
  createAgentGenerator,
  type AgentGenerationClient,
} from './agent-generation.js';

const validAgent = `\`\`\`markdown
---
name: a11y-reviewer
description: Reviews UI components for accessibility.
phase: review
model: factory-default
---

# Accessibility Reviewer

Verify contrast and keyboard focus.
\`\`\``;

function fakeClient(events: (sendId: string, turnId: string) => CloudEvent[], auth = { isAuthenticated: true, authType: 'token', login: 'owner' }) {
  return async (): Promise<AgentGenerationClient> => ({
    start: vi.fn(async () => {}),
    forceStop: vi.fn(async () => {}),
    getAuthStatus: vi.fn(async () => auth),
    listModels: vi.fn(async () => []),
    createSession: vi.fn(async () => {
      const listeners = new Set<(event: CloudEvent) => void>();
      return {
        on(handler: (event: CloudEvent) => void) {
          listeners.add(handler);
          return () => listeners.delete(handler);
        },
        async send({ clientTurnId }: { prompt: string; clientTurnId: string }) {
          const messageId = 'msg-1';
          queueMicrotask(() => {
            for (const event of events(messageId, clientTurnId)) {
              for (const listener of listeners) listener(event);
            }
          });
          return messageId;
        },
      };
    }),
  });
}

describe('agent-generation', () => {
  it('fences untrusted descriptions in the prompt', () => {
    const prompt = buildAgentGenerationPrompt('Review SQL queries', 'mark-1');
    expect(prompt).toContain('<untrusted-description id="mark-1">\nReview SQL queries\n</untrusted-description id="mark-1">');
  });

  it('returns validated .agent.md text stripped of markdown code fences', async () => {
    const generate = createAgentGenerator({
      token: async () => 'tok',
      create: fakeClient((id, turnId) => [
        { type: 'user.message', data: { messageId: id, clientTurnId: turnId } },
        { type: 'assistant.message', data: { originatingMessageId: id, content: validAgent } },
        { type: 'session.idle', data: {} },
      ]),
    });
    const result = await generate({ id: 'u1' }, 'Accessibility reviewer');
    expect(result).toContain('name: a11y-reviewer');
    expect(result).not.toContain('```markdown');
  });

  it('rejects invalid generated .agent.md, unauthenticated clients, rate limits, and provider errors', async () => {
    const invalidGen = createAgentGenerator({
      token: async () => 'tok',
      create: fakeClient((id, turnId) => [
        { type: 'user.message', data: { messageId: id, clientTurnId: turnId } },
        { type: 'assistant.message', data: { originatingMessageId: id, content: 'not valid frontmatter' } },
        { type: 'session.idle', data: {} },
      ]),
    });
    await expect(invalidGen({ id: 'u1' }, 'bad')).rejects.toMatchObject({ code: 'INVALID_AGENT' });

    const unauthGen = createAgentGenerator({
      token: async () => 'tok',
      create: fakeClient(() => [], { isAuthenticated: false, authType: 'none', login: '' }),
    });
    await expect(unauthGen({ id: 'u1' }, 'test')).rejects.toMatchObject({ code: 'COPILOT_REAUTH_REQUIRED' });

    const rateGen = createAgentGenerator({
      token: async () => 'tok',
      create: fakeClient((id) => [{ type: 'session.error', data: { originatingMessageId: id, errorType: 'rate_limit' } }]),
    });
    await expect(rateGen({ id: 'u1' }, 'test')).rejects.toMatchObject({ code: 'RATE_LIMITED' });

    const abort = new AbortController();
    abort.abort(new Error('cancelled'));
    const abortedGen = createAgentGenerator({
      token: () => new Promise(() => {}),
      create: fakeClient(() => []),
    });
    await expect(abortedGen({ id: 'u1' }, 'test', abort.signal)).rejects.toThrow('cancelled');

    const timeoutGen = createAgentGenerator({
      token: async () => {
        const err = new Error('timed out');
        err.name = 'TimeoutError';
        throw err;
      },
      create: fakeClient(() => []),
    });
    await expect(timeoutGen({ id: 'u1' }, 'test')).rejects.toBeInstanceOf(ApiFailure);

    const authErrGen = createAgentGenerator({
      token: async () => 'tok',
      create: fakeClient((id) => [{ type: 'session.error', data: { originatingMessageId: id, errorType: 'authentication' } }]),
    });
    await expect(authErrGen({ id: 'u1' }, 'test')).rejects.toMatchObject({ code: 'COPILOT_REAUTH_REQUIRED' });

    const providerErrGen = createAgentGenerator({
      token: async () => 'tok',
      create: fakeClient((id) => [{ type: 'session.error', data: { originatingMessageId: id, errorType: 'other' } }]),
    });
    await expect(providerErrGen({ id: 'u1' }, 'test')).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });

    const abortedSessionGen = createAgentGenerator({
      token: async () => 'tok',
      create: fakeClient((id, turnId) => [
        { type: 'user.message', data: { messageId: id, clientTurnId: turnId } },
        { type: 'session.idle', data: { aborted: true } },
      ]),
    });
    await expect(abortedSessionGen({ id: 'u1' }, 'test')).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });

    const autopilotGen = createAgentGenerator({
      token: async () => 'tok',
      create: fakeClient((id) => [
        { type: 'session.warning', data: { originatingMessageId: id, warningType: 'policy_blocked' } },
        { type: 'assistant.message', data: { originatingMessageId: id, content: validAgent } },
        { type: 'session.autopilot_stopped', data: { requestId: id, reason: 'done' } },
      ]),
    });
    await expect(autopilotGen({ id: 'u1' }, 'test')).resolves.toContain('name: a11y-reviewer');

    const autopilotErrGen = createAgentGenerator({
      token: async () => 'tok',
      create: fakeClient((id) => [
        { type: 'session.autopilot_stopped', data: { requestId: id, reason: 'error' } },
      ]),
    });
    await expect(autopilotErrGen({ id: 'u1' }, 'test')).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });

    const genericErrGen = createAgentGenerator({
      token: async () => { throw new Error('boom'); },
      create: fakeClient(() => []),
    });
    await expect(genericErrGen({ id: 'u1' }, 'test')).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });

    // Exercise onPermissionRequest denial, non-root/foreign event filtering, early events before send() resolves, and live abort during wait
    let permResult: unknown;
    const earlyGen = createAgentGenerator({
      token: async () => 'tok',
      create: async () => ({
        start: async () => {},
        forceStop: async () => {},
        getAuthStatus: async () => ({ isAuthenticated: true, authType: 'token', login: 'owner' }),
        listModels: async () => [],
        createSession: async (cfg: { onPermissionRequest?: () => unknown }) => {
          permResult = cfg.onPermissionRequest?.();
          let listener: ((e: unknown) => void) | undefined;
          return {
            on: (fn: (e: unknown) => void) => {
              listener = fn;
              // Emit an early event before messageId is assigned
              fn({ type: 'assistant.message', data: { originatingMessageId: 'msg-early', content: validAgent } });
              return () => {};
            },
            send: async () => {
              queueMicrotask(() => {
                // Non-root event (agentId set) and foreign session.error originatingMessageId are ignored
                listener?.({ type: 'assistant.message', agentId: 'sub-1', data: { originatingMessageId: 'msg-early', content: 'ignored' } });
                listener?.({ type: 'session.error', data: { originatingMessageId: 'other-msg', errorType: 'other' } });
                listener?.({ type: 'session.idle', data: {} });
              });
              return 'msg-early';
            },
            disconnect: async () => {},
          };
        },
      }) as never,
    });
    await expect(earlyGen({ id: 'u1' }, 'test')).resolves.toContain('name: a11y-reviewer');
    expect(permResult).toEqual({ kind: 'denied-no-approval-rule-and-could-not-request-from-user' });

    const liveAbort = new AbortController();
    const waitAbortGen = createAgentGenerator({
      token: async () => 'tok',
      create: fakeClient(() => []),
    });
    const pendingAbort = waitAbortGen({ id: 'u1' }, 'test', liveAbort.signal);
    setTimeout(() => liveAbort.abort(new Error('live-cancel')), 10);
    await expect(pendingAbort).rejects.toThrow('live-cancel');
  });
});
