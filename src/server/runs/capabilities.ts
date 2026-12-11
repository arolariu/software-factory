import type { ApiDto } from '../../shared/api/schemas.js';
import type { Requester } from '../http/portal-modules.js';
import { ApiFailure } from '../http/problems.js';
import type { TeamRunSettings } from '../management/settings.js';
import type { NewRun, RunDefaults } from '../persistence/run-store.js';
import type { RepositoryAccess } from '../repositories/provider.js';
import { marker } from './instructions.js';
import { modelFamily, pickReviewer } from './models.js';
import {
  RunAccessLost, runLimits, workModes, type GitHubPort, type PieceRecord, type RunPorts, type WorkMode,
} from './types.js';

export interface CatalogModel { id: string; name: string; supportedEfforts: string[]; enabled: boolean }
// A run binds to the identity behind the connection, which the identity module's repository context carries.
export type RunConnection = RepositoryAccess & { identityId: string; subject?: string };
// What admission needs to know of a nonterminal run's piece.
export type ActivePiece = Pick<PieceRecord, 'runId' | 'pieceId' | 'issueNumber'>;
export interface CapabilityDeps {
  settings(): TeamRunSettings;
  connection(requester: Requester, connectionId: string): RunConnection | undefined;
  access(connectionId: string, requester: Requester): 'valid' | 'denied' | 'unverified';
  copilotAccounts(requester: Requester): ApiDto<'copilotAccounts'>;
  models(requester: Requester, accountId: string): Promise<readonly CatalogModel[]>;
  portsFor(requester: Requester, connectionId: string, accountId: string, signal?: AbortSignal): Promise<RunPorts>;
  defaults(requester: Requester): RunDefaults | undefined;
  // The pieces of the repository's nonterminal runs, whoever started them.
  activePieces(repoId: string): readonly ActivePiece[];
  now?: () => number;
}
export type RunCapabilities = ReturnType<typeof createRunCapabilities>;

type Options = ApiDto<'runOptions'>;
type Availability = Options['start'];
type Model = Options['models']['items'][number];
// The probe's verdict: why a run can't start, and why GitHub-managed work isn't available, or null.
interface Probe { start: string | null; githubManaged: string | null }
// Everything a start needs once every check has passed.
interface Offer {
  connection: RunConnection; accountId: string; githubManaged: string | null; models: CatalogModel[] | null;
  saved: RunDefaults | undefined;
}
type Refusal = { accountId: string | null; reason: string };

const probeLifetime = 60_000;
const runPermissions = [
  ['issues', 'write'], ['pull_requests', 'write'], ['actions', 'write'], ['checks', 'read'], ['statuses', 'read'],
] as const;
const available: Availability = { available: true };
const unavailable = (reasonCode: string): Availability => ({ available: false, reasonCode });
// Factory-managed work runs in Copilot cloud sessions, which GitHub doesn't let Factory start yet.
const cloudSessions = 'CLOUD_SESSIONS_UNAVAILABLE';
const granted = (permissions: Readonly<Record<string, string>>, name: string, level: 'read' | 'write') =>
  permissions[name] === 'write' || permissions[name] === level;
const onGitHubCom = (connection: RepositoryAccess) => connection.provider === 'github' && connection.target.host === 'github.com';
const issueNumber = /^[1-9][0-9]*$/;

function closed({ accountId, reason }: Refusal): Options {
  const refused = unavailable(reason);
  return {
    copilotAccountId: accountId, start: refused, workModes: { github_managed: refused, factory_managed: refused },
    models: { availability: refused, items: [] }, defaults: null, limits: { ...runLimits },
  };
}

function reviewerFor(implementer: string, enabled: readonly string[], saved: RunDefaults | undefined): string {
  return enabled.find((id) => id === saved?.reviewerModel) ?? pickReviewer(implementer, enabled).model;
}

function plannerFor(implementer: string, enabled: readonly string[], saved: RunDefaults | undefined): string {
  return enabled.find((id) => id === saved?.plannerModel) ?? implementer;
}

function mergerFor(implementer: string, enabled: readonly string[], saved: RunDefaults | undefined): string {
  return enabled.find((id) => id === saved?.mergerModel) ?? implementer;
}

function supports(items: readonly Model[], model: string): boolean {
  return items.some(({ id }) => id === model);
}

// The piece of a nonterminal run that an issue is: by the sub-issue the run recorded for the piece or, given the issue's body, by
// the marker the piece's issue was filed with, which a run whose filing is uncertain hasn't recorded yet.
export function pieceOfActiveRun<T extends ActivePiece>(pieces: readonly T[], issueNumber: number, body?: string): T | undefined {
  return pieces.find((piece) => piece.issueNumber === issueNumber ||
    (body !== undefined && body.includes(marker(piece.runId, `issue:${piece.pieceId}`))));
}

async function inspect(github: GitHubPort, githubManaged: boolean): Promise<Probe> {
  const refused = (reason: string): Probe => ({ start: reason, githubManaged: reason });
  const permissions = await github.installationPermissions();
  if (permissions === null) return refused('APP_NOT_INSTALLED');
  if (!(await github.repository()).canPush) return refused('WRITE_ACCESS_REQUIRED');
  if (!runPermissions.every(([name, level]) => granted(permissions, name, level))) return refused('PERMISSIONS_MISSING');
  if (!githubManaged) return { start: null, githubManaged: 'MODE_DISABLED' };
  if (!granted(permissions, 'contents', 'write')) return { start: null, githubManaged: 'PERMISSIONS_MISSING' };
  return { start: null, githubManaged: await github.copilotAssignable() ? null : 'COPILOT_NOT_ASSIGNABLE' };
}

export function createRunCapabilities(deps: CapabilityDeps) {
  const { now = Date.now } = deps;
  const probes = new Map<string, { probe: Probe; expiresAt: number }>();

  // Lost access is a reason the run can't start, not a failed request.
  async function open(requester: Requester, connectionId: string, accountId: string): Promise<RunPorts | string> {
    try {
      return await deps.portsFor(requester, connectionId, accountId);
    } catch (error) {
      if (error instanceof RunAccessLost) return error.code;
      throw error;
    }
  }

  async function probe(requester: Requester, connection: RunConnection, accountId: string, githubManaged: boolean): Promise<Probe> {
    const key = JSON.stringify([requester.id, connection.id, connection.generation, accountId, githubManaged]);
    const at = now();
    const cached = probes.get(key);
    if (cached && at < cached.expiresAt) return cached.probe;
    const ports = await open(requester, connection.id, accountId);
    if (typeof ports === 'string') return { start: ports, githubManaged: ports };
    const found = await inspect(ports.github, githubManaged);
    for (const [stale, entry] of probes) if (entry.expiresAt <= at) probes.delete(stale);
    probes.set(key, { probe: found, expiresAt: at + probeLifetime });
    return found;
  }

  async function enabledModels(requester: Requester, accountId: string): Promise<CatalogModel[] | null> {
    try {
      return (await deps.models(requester, accountId)).filter(({ enabled }) => enabled);
    } catch {
      return null;
    }
  }

  // The first failing check names the reason. A missing connection or a failed access check is an error instead.
  async function check(requester: Requester, connectionId: string, query: ApiDto<'runOptionsQuery'>): Promise<Offer | Refusal> {
    const { mode } = deps.settings();
    if (mode === 'off') return { accountId: null, reason: 'RUNS_DISABLED' };
    const connection = deps.connection(requester, connectionId);
    if (!connection) throw new ApiFailure('NOT_FOUND');
    if (!onGitHubCom(connection)) return { accountId: null, reason: 'NOT_GITHUB_COM' };
    const access = deps.access(connectionId, requester);
    if (access === 'denied') throw new ApiFailure('ACCESS_DENIED');
    if (access === 'unverified') throw new ApiFailure('ACCESS_UNVERIFIED');
    const accounts = deps.copilotAccounts(requester);
    const account = accounts.items.find(({ id }) => id === (query.copilotAccountId ?? accounts.defaultAccountId));
    if (!account) return { accountId: null, reason: 'COPILOT_ACCOUNT_REQUIRED' };
    if (account.state === 'needs_auth') return { accountId: account.id, reason: 'COPILOT_REAUTH_REQUIRED' };
    // Nothing verifies the entitlement yet, so only a known lack of it refuses. An account without it still can't act:
    // GitHub-managed work needs Copilot to be assignable, and a factory-managed session fails to start.
    if (account.entitlement === 'unavailable') return { accountId: account.id, reason: 'CLOUD_AGENT_UNAVAILABLE' };
    const found = await probe(requester, connection, account.id, mode === 'all');
    if (found.start !== null) return { accountId: account.id, reason: found.start };
    return {
      connection, accountId: account.id, githubManaged: found.githubManaged, models: await enabledModels(requester, account.id),
      saved: deps.defaults(requester),
    };
  }

  function present({ accountId, githubManaged, models, saved }: Offer): Options {
    const items = (models ?? []).map(({ id, name, supportedEfforts }) => ({
      id, name, family: modelFamily(id), supportedEfforts, workModes: [...workModes],
    }));
    const modes = {
      github_managed: githubManaged === null ? available : unavailable(githubManaged), factory_managed: unavailable(cloudSessions),
    };
    const enabled = items.map(({ id }) => id);
    const implementer = enabled.find((id) => id === saved?.implementerModel) ?? enabled[0];
    const workMode = workModes.find((mode) => mode === saved?.workMode && modes[mode].available) ?? 'github_managed';
    // Only GitHub-managed work can start a run, so its reason is the start's. Where the owner allows only factory-managed runs,
    // it's GitHub's refusal of cloud sessions that keeps them from starting.
    const start = githubManaged === null ? available : unavailable(githubManaged === 'MODE_DISABLED' ? cloudSessions : githubManaged);
    return {
      copilotAccountId: accountId, start, workModes: modes,
      models: { availability: models ? available : unavailable('MODELS_UNAVAILABLE'), items },
      defaults: implementer === undefined ? null : {
        workMode, planner: { model: plannerFor(implementer, enabled, saved) }, implementer: { model: implementer },
        reviewer: { model: reviewerFor(implementer, enabled, saved) },
        merger: { model: mergerFor(workMode === 'github_managed' ? 'auto' : implementer, enabled, saved) },
      },
      limits: { ...runLimits },
    };
  }

  return {
    async options(requester: Requester, connectionId: string, query: ApiDto<'runOptionsQuery'>): Promise<Options> {
      const offer = await check(requester, connectionId, query);
      return 'reason' in offer ? closed(offer) : present(offer);
    },
    async admit(requester: Requester, connectionId: string, input: ApiDto<'startRun'>): Promise<NewRun> {
      const offer = await check(requester, connectionId, { copilotAccountId: input.copilotAccountId });
      if ('reason' in offer) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      const options = present(offer);
      const workMode = workModes.find((mode) => mode === input.workMode && options.workModes[mode].available);
      // Factory-managed work is never available, so a run is admitted as GitHub-managed work. The merger is pinned for a later
      // conflict stage. Copilot's immediate pull-request work uses Auto, so its implementer/reviewer choices are left out.
      if (workMode !== 'github_managed' || !options.models.availability.available) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      const merger = input.merger?.model ?? options.defaults?.merger?.model;
      if (merger === undefined || (merger !== 'auto' && !supports(options.models.items, merger))) throw new ApiFailure('INVALID_REQUEST');
      const planner = input.planner?.model ?? options.defaults?.planner.model;
      if (planner === undefined || !supports(options.models.items, planner)) throw new ApiFailure('INVALID_REQUEST');
      const parentIssueNumber = Number(input.workItemKey);
      if (!issueNumber.test(input.workItemKey) || !Number.isSafeInteger(parentIssueNumber)) throw new ApiFailure('INVALID_REQUEST');
      const ports = await open(requester, connectionId, offer.accountId);
      if (typeof ports === 'string') throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      const { github } = ports;
      const [viewer, repository, issue] = await Promise.all([github.viewer(), github.repository(), github.issue(parentIssueNumber)]);
      if (!issue) throw new ApiFailure('NOT_FOUND');
      if (issue.state !== 'open') throw new ApiFailure('ISSUE_CHANGED');
      const { connection } = offer;
      // The repository is found by name, so it must still be the connected one by its immutable ID.
      if (repository.id !== connection.repositoryId) throw new ApiFailure('ACCESS_DENIED');
      // An issue that already has a nonterminal run is refused as the run is created, by the one active run per issue.
      if (pieceOfActiveRun(deps.activePieces(connection.repoId), issue.number, issue.body)) throw new ApiFailure('PIECE_OF_ACTIVE_RUN');
      return {
        requesterId: requester.id, connectionId, repoId: connection.repoId, identityId: connection.identityId,
        connectionGeneration: connection.generation, copilotAccountId: offer.accountId, repoOwner: connection.target.scope,
        repoName: connection.target.name, providerRepoId: repository.id, defaultBranch: repository.defaultBranch,
        requesterLogin: viewer.login, requesterGithubId: viewer.id, workItemKey: input.workItemKey, parentIssueNumber: issue.number,
        title: issue.title, issueUrl: issue.url, workMode,
        customInstructions: input.customInstructions?.trim() || null,
        planner: { model: planner, reasoningEffort: null }, implementer: { model: 'auto', reasoningEffort: null },
        reviewer: { model: 'auto', reasoningEffort: null, sameFamily: false }, merger: { model: merger, reasoningEffort: null },
      };
    },
    // Runs are offered on a connection to a GitHub.com repository while team runs are on; a work mode, only while the owner
    // enables it too. The engine holds a run that is no longer offered.
    offered(requester: Requester, connectionId: string, workMode?: WorkMode): boolean {
      const { mode } = deps.settings();
      if (mode === 'off' || (workMode === 'github_managed' && mode !== 'all')) return false;
      const connection = deps.connection(requester, connectionId);
      return connection !== undefined && onGitHubCom(connection);
    },
  };
}
