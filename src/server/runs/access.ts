import type { Requester } from '../http/portal-modules.js';
import { ApiFailure } from '../http/problems.js';
import type { RunConnection } from './capabilities.js';
import { createSessionPort } from './copilot/sessions.js';
import { createAgentTasks } from './github/agent-tasks.js';
import { createGitHubPort } from './github/github-port.js';
import { createGitHubRest } from './github/rest.js';
import { RunAccessLost, type GitHubPort, type RunAccess, type RunPorts, type SessionPort } from './types.js';

// The requester's grants, as the identity module holds them. A run binds to the identity behind its connection, which the
// repository context carries.
export interface AccessIdentity {
  repositoryContext(connectionId: string, requester: Requester): RunConnection | undefined;
  readGrant(connectionId: string, requester: Requester): 'valid' | 'denied' | 'unverified';
  readTokens(grantId: string, requester: Requester): Promise<{ accessToken: string }>;
  readCopilotToken(accountId: string, requester: Requester): Promise<string>;
  copilotLaunchAccount(requester: Requester, accountId: string): { id: string; identityId: string } | undefined;
}
export type RunAccessService = RunAccess & {
  forRequester(requester: Requester, connectionId: string, accountId: string, signal?: AbortSignal): Promise<RunPorts>;
};
type Repository = { owner: string; name: string; repoId: string };
type Sessions = (copilotToken: string, github: GitHubPort) => SessionPort;

const reauthorize = new Set<ApiFailure['code']>(['AUTH_REQUIRED', 'COPILOT_REAUTH_REQUIRED', 'ACCESS_DENIED']);
const onGitHubCom = ({ provider, target }: RunConnection) => provider === 'github' && target.host === 'github.com';

// A grant the requester must authorize again ends access until they do. Other failures are the caller's to handle.
async function token(read: () => Promise<string>): Promise<string> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof ApiFailure && reauthorize.has(error.code)) throw new RunAccessLost('REAUTH_REQUIRED');
    throw error;
  }
}

// Before a run exists, a session is bound to the GitHub user behind the repository grant, read only once a session is used.
function viewerSessions(github: GitHubPort, open: (expectedLogin: string) => SessionPort): SessionPort {
  const session = async () => open((await github.viewer()).login);
  return {
    start: async (input, signal) => (await session()).start(input, signal),
    send: async (input, signal) => (await session()).send(input, signal),
    readTurn: async (input, signal) => (await session()).readTurn(input, signal),
    readUsage: async (sessionId, signal) => (await session()).readUsage?.(sessionId, signal) ?? null,
  };
}

// Opens ports with the requester's own grants: GitHub writes with the repository grant, agent tasks and sessions with the
// Copilot grant, and each only while it belongs to the identity behind the connection.
export function createRunAccess(deps: { identity: AccessIdentity; fetcher: typeof fetch; sessionPort?: typeof createSessionPort }):
  RunAccessService {
  const { identity, fetcher, sessionPort = createSessionPort } = deps;

  // The connection, while it reaches its repository (the run's, given its GitHub ID) on github.com under a grant that isn't
  // denied.
  function connected(requester: Requester, connectionId: string, providerRepoId?: string): RunConnection {
    const connection = identity.repositoryContext(connectionId, requester);
    if (!connection) throw new RunAccessLost('CONNECTION_REMOVED');
    if (!onGitHubCom(connection) || connection.repositoryId !== (providerRepoId ?? connection.repositoryId)) {
      throw new RunAccessLost('TARGET_GONE');
    }
    if (identity.readGrant(connectionId, requester) === 'denied') throw new RunAccessLost('ACCESS_LOST');
    return connection;
  }

  async function ports(requester: Requester, connection: RunConnection, accountId: string, repository: Repository,
    sessions: Sessions): Promise<RunPorts> {
    if (identity.copilotLaunchAccount(requester, accountId)?.identityId !== connection.identityId) {
      throw new RunAccessLost('ACCOUNT_CHANGED');
    }
    const repositoryToken = await token(async () => (await identity.readTokens(connection.grantId, requester)).accessToken);
    const copilotToken = await token(() => identity.readCopilotToken(accountId, requester));
    const repositoryGrant = createGitHubRest({ token: repositoryToken, fetcher });
    const github = createGitHubPort({ rest: repositoryGrant, ...repository });
    return {
      github,
      // Agent tasks take the Copilot grant, which may not read the pull requests they link; the repository grant can.
      tasks: createAgentTasks({ rest: createGitHubRest({ token: copilotToken, fetcher }), resolver: repositoryGrant, ...repository }),
      sessions: sessions(copilotToken, github),
    };
  }

  return {
    async open(run) {
      const requester = { id: run.requesterId };
      const connection = connected(requester, run.connectionId, run.providerRepoId);
      if (connection.generation < run.connectionGeneration) throw new RunAccessLost('ACCESS_LOST');
      if (connection.identityId !== run.identityId) throw new RunAccessLost('ACCOUNT_CHANGED');
      if (connection.generation > run.connectionGeneration) throw new RunAccessLost('GENERATION_ADVANCED', connection.generation);
      const repository = { owner: run.repoOwner, name: run.repoName };
      return ports(requester, connection, run.copilotAccountId, { ...repository, repoId: run.providerRepoId },
        (copilotToken) => sessionPort({ token: copilotToken, repository, expectedLogin: run.requesterLogin }));
    },
    async openRepository(run) {
      const requester = { id: run.requesterId };
      const connection = connected(requester, run.connectionId, run.providerRepoId);
      if (connection.generation < run.connectionGeneration) throw new RunAccessLost('ACCESS_LOST');
      if (connection.identityId !== run.identityId) throw new RunAccessLost('ACCOUNT_CHANGED');
      if (connection.generation > run.connectionGeneration) throw new RunAccessLost('GENERATION_ADVANCED', connection.generation);
      const repositoryToken = await token(async () => (await identity.readTokens(connection.grantId, requester)).accessToken);
      return createGitHubPort({
        rest: createGitHubRest({ token: repositoryToken, fetcher }),
        owner: run.repoOwner, name: run.repoName, repoId: run.providerRepoId,
      });
    },
    async forRequester(requester, connectionId, accountId) {
      const connection = connected(requester, connectionId);
      const repository = { owner: connection.target.scope, name: connection.target.name };
      return ports(requester, connection, accountId, { ...repository, repoId: connection.repositoryId },
        (copilotToken, github) => viewerSessions(github, (expectedLogin) =>
          sessionPort({ token: copilotToken, repository, expectedLogin })));
    },
  };
}
