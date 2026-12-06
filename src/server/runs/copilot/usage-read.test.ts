import { expect, it, vi } from 'vitest';
import type { Runtime, RuntimeFactory } from '../../identity/copilot-runtime.js';
import { createSessionPort, type SessionClient } from './sessions.js';

vi.mock('../../identity/copilot-runtime.js', () => ({
  createSdk: vi.fn(),
  withCopilotRuntime: async (_token: string, create: () => Promise<Runtime>, read: (client: Runtime) => Promise<unknown>) =>
    read(await create()),
}));

it('resumes only to read normalized usage without retrieving or sending a turn', async () => {
  const session = {
    getEvents: vi.fn(), send: vi.fn(),
    rpc: { usage: { getMetrics: vi.fn(async () => ({
      aiCreditsStatus: 'complete', totalNanoAiu: 1_500_000_000, totalPremiumRequestCost: 2,
    })) } },
  };
  const client = {
    getAuthStatus: vi.fn(async () => ({ isAuthenticated: true, authType: 'token', login: 'owner' })),
    resumeSession: vi.fn(async () => session),
  };
  const create = (async () => client) as unknown as RuntimeFactory<Runtime & SessionClient>;
  const port = createSessionPort({ token: 'unused', repository: { owner: 'org', name: 'repo' }, expectedLogin: 'owner', create });
  await expect(port.readUsage!('session')).resolves.toEqual({ aiCredits: 1.5, premiumRequests: 2 });
  expect(client.resumeSession).toHaveBeenCalledExactlyOnceWith('session', expect.objectContaining({
    availableTools: [], continuePendingWork: true, suppressResumeEvent: true,
  }));
  expect(session.getEvents).not.toHaveBeenCalled();
  expect(session.send).not.toHaveBeenCalled();
});
