import type { Requester } from '../../../shared/core/types.js';
import type { CopilotAccountsDto } from '../../../shared/slices/identity/schemas.js';
import type { ModelRole } from '../../../shared/slices/runs/constants.js';
import type {
  RunDefaultsDto,
  RunOptionsDto,
  RunOptionsQueryDto,
  StartRunDto,
} from '../../../shared/slices/runs/schemas.js';
import { ApiFailure } from '../../core/http/problems.js';
import type { BoundRepositoryAccess as RepositoryAccess } from '../repositories/types.js';
import type { TeamRunSettings } from '../settings/types.js';
import { CAPABILITY_PROBE_LIFETIME_MS, RUN_LIMITS, RUN_WORK_MODES } from './constants.js';
import { marker } from './instructions/shared-instructions.js';
import { modelFamily, pickReviewer } from './models.js';
import { probeGit as defaultProbeGit, type GitProbeResult } from './runtimes/factory-managed/git-exec.js';
import type { NewRun } from './store/store.js';
import {
  RunAccessLost, type GitHubPort, type ModelChoice, type PieceRecord, type RunPorts, type WorkMode,
} from './types.js';

export interface CatalogModel { id: string; name: string; supportedEfforts: string[]; enabled: boolean }
export type RunConnection = RepositoryAccess & { identityId: string; subject?: string };
export type ActivePiece = Pick<PieceRecord, 'runId' | 'pieceId' | 'issueNumber'>;

/** Dependencies required to construct {@link createRunCapabilities}. */
export interface CapabilityDeps {
  settings(): TeamRunSettings;
  connection(requester: Requester, connectionId: string): RunConnection | undefined;
  access(connectionId: string, requester: Requester): 'valid' | 'denied' | 'unverified';
  copilotAccounts(requester: Requester): CopilotAccountsDto;
  models(requester: Requester, accountId: string): Promise<readonly CatalogModel[]>;
  portsFor(requester: Requester, connectionId: string, accountId: string, signal?: AbortSignal): Promise<RunPorts>;
  defaults(requester: Requester): RunDefaultsDto | undefined;
  activePieces(repoId: string): readonly ActivePiece[];
  probeGit?: (options: { force: boolean }) => Promise<GitProbeResult>;
  now?: () => number;
}
export type RunCapabilities = ReturnType<typeof createRunCapabilities>;

type Options = RunOptionsDto;
type Availability = Options['start'];
type Model = Options['models']['items'][number];
// The probe's verdict: a shared refusal reason, or independent refusal reasons for each work mode.
interface Probe { start: string | null; githubManaged: string | null; factoryManaged: string | null; transient?: boolean }
// Everything a start needs once shared checks have passed.
interface Offer {
  connection: RunConnection; accountId: string; githubManaged: string | null; factoryManaged: string | null;
  models: CatalogModel[] | null; saved: RunDefaultsDto | undefined;
}
type Refusal = { accountId: string | null; reason: string; supported?: readonly WorkMode[] };

const factoryPermissions = [
  ['contents', 'write'], ['pull_requests', 'write'], ['issues', 'read'], ['actions', 'read'], ['checks', 'read'], ['statuses', 'read'],
] as const;
const githubExtraPermissions = [
  ['issues', 'write'], ['actions', 'write'],
] as const;
const available: Availability = { available: true };
const unavailable = (reasonCode: string): Availability => ({ available: false, reasonCode });
const granted = (permissions: Readonly<Record<string, string>>, name: string, level: 'read' | 'write') =>
  permissions[name] === 'write' || permissions[name] === level;
const onGitHubCom = (connection: RepositoryAccess) => connection.provider === 'github' && connection.target.host === 'github.com';
function supportedModes(connection: RunConnection): readonly WorkMode[] {
  if ('runModes' in connection) return connection.runModes;
  return onGitHubCom(connection) ? RUN_WORK_MODES : [];
}
const issueNumber = /^[1-9][0-9]*$/;

function closed({ accountId, reason, supported = RUN_WORK_MODES }: Refusal): Options {
  const refused = unavailable(reason);
  const forMode = (mode: WorkMode) => supported.includes(mode) ? refused : unavailable('PLATFORM_UNSUPPORTED');
  return {
    copilotAccountId: accountId, start: refused,
    workModes: { github_managed: forMode('github_managed'), factory_managed: forMode('factory_managed') },
    models: { availability: refused, items: [] }, defaults: null, limits: { ...RUN_LIMITS },
  };
}

function reviewerFor(implementer: string, enabled: readonly string[], saved: RunDefaultsDto | undefined): string {
  return enabled.find((id) => id === saved?.reviewerModel) ?? pickReviewer(implementer, enabled).model;
}

function plannerFor(implementer: string, enabled: readonly string[], saved: RunDefaultsDto | undefined): string {
  return enabled.find((id) => id === saved?.plannerModel) ?? implementer;
}

function mergerFor(implementer: string, enabled: readonly string[], saved: RunDefaultsDto | undefined): string {
  return enabled.find((id) => id === saved?.mergerModel) ?? implementer;
}

function supports(items: readonly Model[], model: string): boolean {
  return items.some(({ id }) => id === model);
}

function unavailableModel(role: ModelRole) {
  return new ApiFailure('INVALID_REQUEST', undefined, [{ field: `${role}.model`, code: 'MODEL_UNAVAILABLE' }]);
}

function resolveModelChoice(
  role: ModelRole,
  items: readonly Model[],
  requested: { model: string; reasoningEffort?: string } | undefined,
  fallbackModel: string | undefined,
): ModelChoice {
  const model = requested?.model ?? fallbackModel;
  const entry = items.find(({ id }) => id === model);
  if (!entry) throw unavailableModel(role);
  const effort = requested?.reasoningEffort ?? null;
  if (effort !== null && !entry.supportedEfforts.includes(effort)) throw new ApiFailure('INVALID_REQUEST');
  return { model: entry.id, reasoningEffort: effort };
}

/** Finds the active piece matching `issueNumber` or carrying the Software Factory issue marker in `body`. */
export function pieceOfActiveRun<T extends ActivePiece>(pieces: readonly T[], issueNumber: number, body?: string): T | undefined {
  return pieces.find((piece) => piece.issueNumber === issueNumber ||
    (body !== undefined && body.includes(marker(piece.runId, `issue:${piece.pieceId}`))));
}

async function inspect(
  github: GitHubPort,
  githubManagedEnabled: boolean,
  gitProbe: () => Promise<GitProbeResult>,
): Promise<Probe> {
  const refused = (reason: string): Probe => ({ start: reason, githubManaged: reason, factoryManaged: reason });
  const permissions = await github.installationPermissions();
  if (permissions === null) return refused('APP_NOT_INSTALLED');
  if (!(await github.repository()).canPush) return refused('WRITE_ACCESS_REQUIRED');
  if (!factoryPermissions.every(([name, level]) => granted(permissions, name, level))) return refused('PERMISSIONS_MISSING');

  let githubManaged: string | null;
  let transient = false;
  if (!githubManagedEnabled) {
    githubManaged = 'MODE_DISABLED';
  } else if (!githubExtraPermissions.every(([name, level]) => granted(permissions, name, level))) {
    githubManaged = 'PERMISSIONS_MISSING';
  } else {
    try {
      githubManaged = (await github.copilotAssignable()) ? null : 'COPILOT_NOT_ASSIGNABLE';
    } catch {
      githubManaged = 'COPILOT_ASSIGNMENT_UNVERIFIED';
      transient = true;
    }
  }

  const git = await gitProbe();
  const factoryManaged = git.available ? null : 'GIT_UNAVAILABLE';
  return { start: null, githubManaged, factoryManaged, ...(transient && { transient }) };
}

/** Evaluates run-launch capabilities, model availability, and start admission. */
export function createRunCapabilities(deps: CapabilityDeps) {
  const { now = Date.now, probeGit = defaultProbeGit } = deps;
  const probeKey = (requester: Requester, connectionId: string, accountId: string) =>
    JSON.stringify([requester.id, connectionId, accountId]);
  const probes = new Map<string, { generation: number; allowGitHub: boolean; probe: Probe; expiresAt: number }>();

  function policyRefusal(workMode?: WorkMode) {
    const { mode } = deps.settings();
    if (mode === 'off') return 'RUNS_DISABLED';
    return workMode !== undefined && mode !== 'all' && mode !== workMode ? 'MODE_DISABLED' : null;
  }

  // Lost access is a reason the run can't start, not a failed request.
  async function open(requester: Requester, connectionId: string, accountId: string): Promise<RunPorts | string> {
    try {
      return await deps.portsFor(requester, connectionId, accountId);
    } catch (error) {
      if (error instanceof RunAccessLost) return error.code;
      throw error;
    }
  }

  async function probe(
    requester: Requester, connection: RunConnection, accountId: string, allowGitHub: boolean,
    requestedMode?: WorkMode, refresh = false,
  ): Promise<Probe> {
    const checkGit = () => probeGit({ force: refresh || requestedMode === 'factory_managed' });
    if (connection.grantId === null) {
      const ports = await open(requester, connection.id, accountId);
      const start = typeof ports === 'string' ? ports :
        !(await ports.github.repository()).canPush ? 'WRITE_ACCESS_REQUIRED' :
          (await checkGit()).available ? null : 'GIT_UNAVAILABLE';
      return { start, githubManaged: 'PLATFORM_UNSUPPORTED', factoryManaged: start };
    }
    const githubManaged = allowGitHub && (requestedMode === undefined || requestedMode === 'github_managed');
    const key = probeKey(requester, connection.id, accountId);
    const at = now();
    // Only the picker reads and caches complete offers. Admission checks the requested mode.
    if (refresh) probes.delete(key);
    const cached = requestedMode === undefined ? probes.get(key) : undefined;
    if (cached && cached.generation === connection.generation && cached.allowGitHub === allowGitHub && at < cached.expiresAt) {
      return cached.probe;
    }
    const ports = await open(requester, connection.id, accountId);
    if (typeof ports === 'string') return { start: ports, githubManaged: ports, factoryManaged: ports };
    const found = await inspect(ports.github, githubManaged, checkGit);
    for (const [stale, entry] of probes) if (entry.expiresAt <= at) probes.delete(stale);
    if (requestedMode === undefined && !found.transient) {
      probes.set(key, { generation: connection.generation, allowGitHub, probe: found, expiresAt: at + CAPABILITY_PROBE_LIFETIME_MS });
    }
    return found;
  }

  async function enabledModels(requester: Requester, accountId: string): Promise<CatalogModel[] | null> {
    try {
      return (await deps.models(requester, accountId)).filter(({ enabled }) => enabled);
    } catch {
      return null;
    }
  }

  function requireAccess(connectionId: string, requester: Requester) {
    const access = deps.access(connectionId, requester);
    if (access === 'denied') throw new ApiFailure('ACCESS_DENIED');
    if (access === 'unverified') throw new ApiFailure('ACCESS_UNVERIFIED');
  }

  // The first failing check names the reason. A missing connection or a failed access check is an error instead.
  async function check(
    requester: Requester,
    connectionId: string,
    query: RunOptionsQueryDto,
    requestedMode?: WorkMode,
    expectedGeneration?: number,
  ): Promise<Offer | Refusal> {
    const { mode } = deps.settings();
    if (mode === 'off') return { accountId: null, reason: 'RUNS_DISABLED' };
    const connection = deps.connection(requester, connectionId);
    if (!connection) throw new ApiFailure('NOT_FOUND');
    if (expectedGeneration !== undefined && connection.generation !== expectedGeneration) {
      return { accountId: null, reason: 'GENERATION_ADVANCED' };
    }
    const supported = supportedModes(connection);
    if (!supported.length) return { accountId: null, reason: 'NOT_GITHUB_COM' };
    requireAccess(connectionId, requester);
    const accounts = deps.copilotAccounts(requester);
    const account = accounts.items.find(({ id }) => id === (query.copilotAccountId ?? accounts.defaultAccountId));
    if (!account) return { accountId: null, reason: 'COPILOT_ACCOUNT_REQUIRED', supported };
    if (account.state === 'needs_auth') return { accountId: account.id, reason: 'COPILOT_REAUTH_REQUIRED', supported };
    if (account.entitlement === 'unavailable') return { accountId: account.id, reason: 'CLOUD_AGENT_UNAVAILABLE', supported };
    const found = await probe(requester, connection, account.id, mode === 'all', requestedMode, query.refresh === '1');
    if (found.start !== null) return { accountId: account.id, reason: found.start, supported };
    return {
      connection, accountId: account.id, githubManaged: found.githubManaged, factoryManaged: found.factoryManaged,
      models: await enabledModels(requester, account.id), saved: deps.defaults(requester),
    };
  }

  function present({ connection, accountId, githubManaged, factoryManaged, models, saved }: Offer): Options {
    const items = (models ?? []).map(({ id, name, supportedEfforts }) => ({
      id, name, family: modelFamily(id), supportedEfforts, workModes: [...supportedModes(connection)],
    }));
    const modes = {
      github_managed: githubManaged === null ? available : unavailable(githubManaged),
      factory_managed: factoryManaged === null ? available : unavailable(factoryManaged),
    };
    const enabled = items.map(({ id }) => id);
    const implementer = enabled.find((id) => id === saved?.implementerModel) ?? enabled[0];
    const workMode = RUN_WORK_MODES.find((mode) => mode === saved?.workMode && modes[mode].available)
      ?? RUN_WORK_MODES.find((mode) => modes[mode].available);
    const start = githubManaged === null || factoryManaged === null
      ? available
      : unavailable(githubManaged === 'MODE_DISABLED' || githubManaged === 'PLATFORM_UNSUPPORTED'
        ? factoryManaged : githubManaged);
    return {
      copilotAccountId: accountId, start, workModes: modes,
      models: { availability: models ? available : unavailable('MODELS_UNAVAILABLE'), items },
      defaults: workMode === undefined || implementer === undefined ? null : {
        workMode, planner: { model: plannerFor(implementer, enabled, saved) }, implementer: { model: implementer },
        reviewer: { model: reviewerFor(implementer, enabled, saved) },
        merger: { model: mergerFor(workMode === 'github_managed' ? 'auto' : implementer, enabled, saved) },
      },
      limits: { ...RUN_LIMITS },
    };
  }

  return {
    async options(requester: Requester, connectionId: string, query: RunOptionsQueryDto): Promise<Options> {
      const offer = await check(requester, connectionId, query);
      return 'reason' in offer ? closed(offer) : present(offer);
    },
    async admit(requester: Requester, connectionId: string, input: StartRunDto): Promise<NewRun> {
      function refused(code: string) {
        probes.delete(probeKey(requester, connectionId, input.copilotAccountId));
        return new ApiFailure('CAPABILITY_UNAVAILABLE', undefined, [{ field: 'workMode', code }]);
      }
      const workMode = RUN_WORK_MODES.find((mode) => mode === input.workMode);
      if (!workMode) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      const offer = await check(requester, connectionId, { copilotAccountId: input.copilotAccountId },
        workMode, input.expectedConnectionGeneration);
      if ('reason' in offer) throw refused(offer.reason);
      const options = present(offer);
      const mode = options.workModes[workMode];
      if (!mode.available) throw refused(mode.reasonCode);
      if (!options.models.availability.available) throw refused(options.models.availability.reasonCode);

      let planner: ModelChoice;
      let implementer: ModelChoice;
      let reviewer: ModelChoice & { sameFamily: boolean };
      let merger: ModelChoice;

      if (workMode === 'github_managed') {
        const mergerModel = input.merger?.model ?? options.defaults?.merger?.model;
        if (mergerModel === undefined || (mergerModel !== 'auto' && !supports(options.models.items, mergerModel))) {
          throw unavailableModel('merger');
        }
        const plannerModel = input.planner?.model ?? options.defaults?.planner.model;
        if (plannerModel === undefined || !supports(options.models.items, plannerModel)) {
          throw unavailableModel('planner');
        }
        planner = { model: plannerModel, reasoningEffort: null };
        implementer = { model: 'auto', reasoningEffort: null };
        reviewer = { model: 'auto', reasoningEffort: null, sameFamily: false };
        merger = { model: mergerModel, reasoningEffort: null };
      } else {
        planner = resolveModelChoice('planner', options.models.items, input.planner, options.defaults?.planner.model);
        implementer = resolveModelChoice('implementer', options.models.items, input.implementer, options.defaults?.implementer.model);
        const reviewerChoice = resolveModelChoice('reviewer', options.models.items, input.reviewer, options.defaults?.reviewer.model);
        reviewer = {
          ...reviewerChoice,
          sameFamily: modelFamily(reviewerChoice.model) === modelFamily(implementer.model),
        };
        const rawMergerModel = input.merger?.model ?? options.defaults?.merger?.model ?? implementer.model;
        const resolvedMergerModel = rawMergerModel === 'auto' ? implementer.model : rawMergerModel;
        merger = resolveModelChoice(
          'merger',
          options.models.items,
          {
            model: resolvedMergerModel,
            ...(input.merger?.reasoningEffort !== undefined && { reasoningEffort: input.merger.reasoningEffort }),
          },
          undefined,
        );
      }

      const parentIssueNumber = Number(input.workItemKey);
      if (!issueNumber.test(input.workItemKey) || !Number.isSafeInteger(parentIssueNumber)) throw new ApiFailure('INVALID_REQUEST');
      const ports = await open(requester, connectionId, offer.accountId);
      if (typeof ports === 'string') throw refused(ports);
      const { github } = ports;
      const [viewer, repository, issue] = await Promise.all([github.viewer(), github.repository(), github.issue(parentIssueNumber)]);
      if (!issue) throw new ApiFailure('NOT_FOUND');
      if (issue.state !== 'open') throw new ApiFailure('ISSUE_CHANGED');
      const { connection } = offer;
      if (deps.connection(requester, connectionId)?.generation !== connection.generation) throw refused('GENERATION_ADVANCED');
      requireAccess(connectionId, requester);
      // The repository is found by name, so it must still be the connected one by its immutable ID.
      if (repository.id !== connection.repositoryId) throw new ApiFailure('ACCESS_DENIED');
      if (!repository.canPush) throw refused('WRITE_ACCESS_REQUIRED');
      const reason = policyRefusal(workMode);
      if (reason) throw refused(reason);
      // An issue that already has a nonterminal run is refused as the run is created, by the one active run per issue.
      if (pieceOfActiveRun(deps.activePieces(connection.repoId), issue.number, issue.body)) throw new ApiFailure('PIECE_OF_ACTIVE_RUN');
      return {
        requesterId: requester.id, connectionId, repoId: connection.repoId, identityId: connection.identityId,
        connectionGeneration: connection.generation, copilotAccountId: offer.accountId, repoOwner: connection.target.scope,
        repoName: connection.target.name, providerRepoId: repository.id, defaultBranch: repository.defaultBranch,
        requesterLogin: viewer.login, requesterGithubId: viewer.id, workItemKey: input.workItemKey, parentIssueNumber: issue.number,
        title: issue.title, issueUrl: issue.url, workMode,
        customInstructions: input.customInstructions?.trim() || null,
        planner, implementer, reviewer, merger,
      };
    },
    // Runs are offered on a connection to a GitHub.com repository while team runs are on; a work mode, only while the owner
    // enables it too. The engine holds a run that is no longer offered.
    offered(requester: Requester, connectionId: string, workMode?: WorkMode): boolean {
      if (policyRefusal(workMode)) return false;
      const connection = deps.connection(requester, connectionId);
      if (!connection) return false;
      const supported = supportedModes(connection);
      return workMode === undefined ? supported.length > 0 : supported.includes(workMode);
    },
  };
}
