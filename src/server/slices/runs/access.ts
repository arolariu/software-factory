import type { Requester } from '../../../shared/core/types.js';
import { ApiFailure } from '../../core/http/problems.js';
import { ABSENT_TASKS } from './engine/reconcile.js';
import type { RunConnection } from './capabilities.js';
import type { GitAuth } from './runtimes/factory-managed/git-exec.js';
import { toPullRequestHostPort } from './runtimes/factory-managed/host-port.js';
import { createAgentTasks } from './github/agent-tasks.js';
import { createGitHubPort } from './github/github-port.js';
import { createGitHubRest } from '../../core/provider/github-rest.js';
import {
  RunAccessLost, type LocalGitPort, type LocalRunAccessPorts, type RefreshForRun, type RunAccess, type RunPorts, type RunRecord,
} from './types.js';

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

/** Opens repository, agent-task, and local ports bound to the run's identity and generation. */
export function createRunAccess(deps: {
  identity: AccessIdentity;
  refreshForRun?: RefreshForRun | undefined;
  seedWorkspace?: ((owner: Requester, id: string, generation: number) => NonNullable<GitAuth['seed']>) | undefined;
  fetcher: typeof fetch;
  localGit?: LocalGitPort | undefined;
}): RunAccessService {
  const { identity, fetcher } = deps;

  async function localHost(requester: Requester, id: string, run?: RunRecord) {
    if (!deps.localGit) throw new RunAccessLost('TARGET_GONE');
    return deps.localGit.runHost(requester, id, run);
  }

  // The connection, while it reaches its repository (the run's, given its GitHub ID) on github.com under a grant that isn't
  // denied.
  function connected(requester: Requester, connectionId: string, providerRepoId?: string): RunConnection {
    const connection = identity.repositoryContext(connectionId, requester);
    if (!connection) throw new RunAccessLost('CONNECTION_REMOVED');
    if ((!onGitHubCom(connection) && connection.grantId !== null) ||
      connection.repositoryId !== (providerRepoId ?? connection.repositoryId)) {
      throw new RunAccessLost('TARGET_GONE');
    }
    if (identity.readGrant(connectionId, requester) === 'denied') throw new RunAccessLost('ACCESS_LOST');
    return connection;
  }

  function verifyRunConnection(requester: Requester, run: RunRecord): RunConnection {
    const connection = connected(requester, run.connectionId, run.providerRepoId);
    if (connection.generation < run.connectionGeneration) throw new RunAccessLost('ACCESS_LOST');
    if (connection.identityId !== run.identityId) throw new RunAccessLost('ACCOUNT_CHANGED');
    if (connection.generation > run.connectionGeneration) throw new RunAccessLost('GENERATION_ADVANCED', connection.generation);
    return connection;
  }

  function planning(run: RunRecord, grantId: string): NonNullable<RunPorts['planning']> {
    const requester = { id: run.requesterId };
    function check() {
      const latest = verifyRunConnection(requester, run);
      if (!onGitHubCom(latest) || latest.grantId !== grantId || latest.repoId !== run.repoId ||
        identity.readGrant(run.connectionId, requester) !== 'valid') throw new RunAccessLost('ACCESS_LOST');
      if (identity.copilotLaunchAccount(requester, run.copilotAccountId)?.identityId !== run.identityId) {
        throw new RunAccessLost('ACCOUNT_CHANGED');
      }
    }
    return {
      check,
      async refresh(signal) {
        signal?.throwIfAborted();
        check();
        if (!deps.refreshForRun) return { kind: 'unavailable', reason: 'FETCH_FAILED' };
        const result = await deps.refreshForRun(requester, run.connectionId, run.connectionGeneration, signal);
        signal?.throwIfAborted();
        check();
        return result;
      },
    };
  }

  async function ports(requester: Requester, connection: RunConnection, accountId: string, repository: Repository): Promise<RunPorts> {
    if (connection.grantId === null) {
      if (!identity.copilotLaunchAccount(requester, accountId)) throw new RunAccessLost('REAUTH_REQUIRED');
      const { host } = await localHost(requester, connection.id);
      return { github: host, tasks: ABSENT_TASKS };
    }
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
    };
  }

  return {
    async open(run) {
      const requester = { id: run.requesterId };
      const connection = verifyRunConnection(requester, run);
      const opened = await ports(requester, connection, run.copilotAccountId, {
        owner: run.repoOwner, name: run.repoName, repoId: run.providerRepoId,
      });
      if (connection.grantId !== null) opened.planning = planning(run, connection.grantId);
      return opened;
    },
    async openRepository(run) {
      const requester = { id: run.requesterId };
      const connection = verifyRunConnection(requester, run);
      if (connection.grantId === null) return (await localHost(requester, connection.id, run)).host;
      const repositoryToken = await token(async () => (await identity.readTokens(connection.grantId, requester)).accessToken);
      return createGitHubPort({
        rest: createGitHubRest({ token: repositoryToken, fetcher }),
        owner: run.repoOwner, name: run.repoName, repoId: run.providerRepoId,
      });
    },
    async openLocal(run): Promise<LocalRunAccessPorts> {
      const requester = { id: run.requesterId };
      const connection = verifyRunConnection(requester, run);
      if (connection.grantId === null) {
        const { host, transport } = await localHost(requester, connection.id, run);
        if (!transport) throw new RunAccessLost('TARGET_GONE');
        const copilotToken = async () => {
          verifyRunConnection(requester, run);
          if (!identity.copilotLaunchAccount(requester, run.copilotAccountId)) throw new RunAccessLost('REAUTH_REQUIRED');
          return token(() => identity.readCopilotToken(run.copilotAccountId, requester));
        };
        if (run.state !== 'stopping' && run.state !== 'ready_for_review') await copilotToken();
        return {
          host: toPullRequestHostPort(host), github: host, remoteUrl: null, copilotToken,
          gitAuth: async () => {
            verifyRunConnection(requester, run);
            return transport;
          },
          author: { name: 'Software Factory', email: 'factory@localhost.invalid' },
        };
      }
      if (identity.copilotLaunchAccount(requester, run.copilotAccountId)?.identityId !== connection.identityId) {
        throw new RunAccessLost('ACCOUNT_CHANGED');
      }
      const repositoryToken = await token(async () => (await identity.readTokens(connection.grantId, requester)).accessToken);
      await token(() => identity.readCopilotToken(run.copilotAccountId, requester));
      const github = createGitHubPort({
        rest: createGitHubRest({ token: repositoryToken, fetcher }),
        owner: run.repoOwner, name: run.repoName, repoId: run.providerRepoId,
      });
      const gitAuth = async (): Promise<GitAuth> => {
        const latest = verifyRunConnection(requester, run);
        if (latest.grantId === null) throw new RunAccessLost('ACCOUNT_CHANGED');
        const accessToken = await token(async () => (await identity.readTokens(latest.grantId, requester)).accessToken);
        return { username: 'x-access-token', token: accessToken,
          ...(deps.seedWorkspace && { seed: deps.seedWorkspace(requester, latest.id, latest.generation) }) };
      };
      const copilotToken = async (): Promise<string> => {
        const latest = verifyRunConnection(requester, run);
        if (identity.copilotLaunchAccount(requester, run.copilotAccountId)?.identityId !== latest.identityId) {
          throw new RunAccessLost('ACCOUNT_CHANGED');
        }
        return token(() => identity.readCopilotToken(run.copilotAccountId, requester));
      };
      return {
        host: toPullRequestHostPort(github),
        github,
        planning: planning(run, connection.grantId),
        gitAuth,
        copilotToken,
        remoteUrl: `https://github.com/${encodeURIComponent(run.repoOwner)}/${encodeURIComponent(run.repoName)}.git`,
        author: {
          name: run.requesterLogin,
          email: `${run.requesterGithubId}+${run.requesterLogin}@users.noreply.github.com`,
        },
      };
    },
    async forRequester(requester, connectionId, accountId) {
      const connection = connected(requester, connectionId);
      return ports(requester, connection, accountId, {
        owner: connection.target.scope, name: connection.target.name, repoId: connection.repositoryId,
      });
    },
  };
}
