import type { Requester } from '../../../shared/core/types.js';
import type { CopilotAccountsDto } from '../../../shared/slices/identity/schemas.js';
import { LOADOUT_ROLES } from '../../../shared/slices/loadouts/constants.js';
import type { LoadoutPreview } from '../../../shared/slices/loadouts/schemas.js';
import type {
  RunOptionsDto,
  RunOptionsQueryDto,
  StartRunDto,
} from '../../../shared/slices/runs/schemas.js';
import { ApiFailure } from '../../core/http/problems.js';
import type { BoundRepositoryAccess as RepositoryAccess } from '../repositories/types.js';
import type { ByocRunOptionRunner } from '../runners/module.js';
import type { TeamRunSettings } from '../settings/types.js';
import { CAPABILITY_PROBE_LIFETIME_MS } from './constants.js';
import { marker } from './instructions/shared-instructions.js';
import { modelFamily, pickReviewer } from './models.js';
import { probeGit as defaultProbeGit, type GitProbeResult } from './runtimes/factory-managed/git-exec.js';
import type { NewRun, RunDefaults } from './store/store.js';
import {
  RunAccessLost, runLimits, workModes, type GitHubPort, type ModelChoice, type PieceRecord, type RunPorts, type WorkMode,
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
  defaults(requester: Requester): RunDefaults | undefined;
  activePieces(repoId: string): readonly ActivePiece[];
  probeGit?: () => Promise<GitProbeResult>;
  byocRunners?: (requester: Requester) => readonly ByocRunOptionRunner[];
  previewLoadouts?: (requester: Requester) => LoadoutPreview;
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
  byoc: string | null; byocRunners: readonly ByocRunOptionRunner[];
  models: CatalogModel[] | null; saved: RunDefaults | undefined;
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
  return onGitHubCom(connection) ? workModes : [];
}
const issueNumber = /^[1-9][0-9]*$/;

function isRunnerEligible(runner: ByocRunOptionRunner): boolean {
  return runner.state === 'paired'
    && runner.copilotGrantState === 'active'
    && runner.online
    && runner.engineAvailable;
}

/** For automatic selection or owner-requested recovery, never an explicit start override. */
export function selectOnlineRunner(
  runners: readonly ByocRunOptionRunner[],
  preferredRunnerId?: string | null,
): string | null {
  const eligible = runners.filter(isRunnerEligible);
  return eligible.find(({ id }) => id === preferredRunnerId)?.id
    ?? eligible.find(({ isDefault }) => isDefault)?.id
    ?? eligible[0]?.id
    ?? null;
}

function evaluateByoc(
  requester: Requester,
  byocRunners: CapabilityDeps['byocRunners'],
  previewLoadouts: CapabilityDeps['previewLoadouts'],
): { reason: string | null; runners: readonly ByocRunOptionRunner[] } {
  const runners = byocRunners ? byocRunners(requester) : [];
  if (runners.length === 0) return { reason: 'BYOC_NO_RUNNER', runners };
  const withCopilot = runners.filter((r) => r.state === 'paired' && r.copilotGrantState === 'active');
  if (withCopilot.length === 0) return { reason: 'BYOC_RUNNER_NEEDS_COPILOT', runners };
  const online = withCopilot.filter((r) => r.online);
  if (online.length === 0) return { reason: 'BYOC_RUNNER_OFFLINE', runners };
  const ready = online.filter((r) => r.engineAvailable);
  if (ready.length === 0) return { reason: 'BYOC_ENGINE_UNAVAILABLE', runners };
  if (previewLoadouts) {
    const preview = previewLoadouts(requester);
    const problems = LOADOUT_ROLES.flatMap((role) => preview.roles[role].problems);
    if (problems.some((problem) => problem.code === 'LOCAL_MCP_UNSUPPORTED')) {
      return { reason: 'BYOC_LOCAL_MCP_UNSUPPORTED', runners };
    }
    if (problems.length > 0) {
      return { reason: 'BYOC_LOADOUT_INVALID', runners };
    }
  }
  return { reason: null, runners };
}

function toRunnerOptionDto(runner: ByocRunOptionRunner): NonNullable<Options['byocRunners']>[number] {
  return {
    id: runner.id,
    name: runner.name,
    online: runner.online,
    linkPath: runner.linkPath,
    capacity: runner.capacity,
    runningSessions: runner.runningSessions,
    engineAvailable: runner.engineAvailable,
    isDefault: runner.isDefault,
  };
}

function closed({ accountId, reason, supported = workModes }: Refusal): Options {
  const refused = unavailable(reason);
  const forMode = (mode: WorkMode) => supported.includes(mode) ? refused : unavailable('PLATFORM_UNSUPPORTED');
  return {
    copilotAccountId: accountId, start: refused,
    workModes: { github_managed: forMode('github_managed'), factory_managed: forMode('factory_managed'), byoc: forMode('byoc') },
    byocRunners: [],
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

function resolveModelChoice(
  items: readonly Model[],
  requested: { model: string; reasoningEffort?: string } | undefined,
  fallbackModel: string | undefined,
): ModelChoice {
  const model = requested?.model ?? fallbackModel;
  if (model === undefined) throw new ApiFailure('INVALID_REQUEST');
  const entry = items.find(({ id }) => id === model);
  if (!entry) throw new ApiFailure('INVALID_REQUEST');
  const effort = requested?.reasoningEffort ?? null;
  if (effort !== null && !entry.supportedEfforts.includes(effort)) throw new ApiFailure('INVALID_REQUEST');
  return { model, reasoningEffort: effort };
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
      githubManaged = 'COPILOT_NOT_ASSIGNABLE';
      transient = true;
    }
  }

  const git = await gitProbe();
  const factoryManaged = git.available ? null : 'GIT_UNAVAILABLE';
  return { start: null, githubManaged, factoryManaged, ...(transient && { transient }) };
}

/** Evaluates run-launch capabilities, model availability, BYOC readiness, and start admission. */
export function createRunCapabilities(deps: CapabilityDeps) {
  const { now = Date.now, probeGit = defaultProbeGit } = deps;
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
    if (connection.grantId === null) {
      const ports = await open(requester, connection.id, accountId);
      const start = typeof ports === 'string' ? ports :
        !(await ports.github.repository()).canPush ? 'WRITE_ACCESS_REQUIRED' :
          (await probeGit()).available ? null : 'GIT_UNAVAILABLE';
      return { start, githubManaged: 'PLATFORM_UNSUPPORTED', factoryManaged: start };
    }
    const key = JSON.stringify([requester.id, connection.id, connection.generation, accountId, githubManaged]);
    const at = now();
    const cached = probes.get(key);
    if (cached && at < cached.expiresAt) return cached.probe;
    const ports = await open(requester, connection.id, accountId);
    if (typeof ports === 'string') return { start: ports, githubManaged: ports, factoryManaged: ports };
    const found = await inspect(ports.github, githubManaged, probeGit);
    for (const [stale, entry] of probes) if (entry.expiresAt <= at) probes.delete(stale);
    if (!found.transient) probes.set(key, { probe: found, expiresAt: at + CAPABILITY_PROBE_LIFETIME_MS });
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
  async function check(
    requester: Requester,
    connectionId: string,
    query: RunOptionsQueryDto,
    probeGithubManaged = true,
  ): Promise<Offer | Refusal> {
    const { mode } = deps.settings();
    if (mode === 'off') return { accountId: null, reason: 'RUNS_DISABLED' };
    const connection = deps.connection(requester, connectionId);
    if (!connection) throw new ApiFailure('NOT_FOUND');
    const supported = supportedModes(connection);
    if (!supported.length) return { accountId: null, reason: 'NOT_GITHUB_COM' };
    const access = deps.access(connectionId, requester);
    if (access === 'denied') throw new ApiFailure('ACCESS_DENIED');
    if (access === 'unverified') throw new ApiFailure('ACCESS_UNVERIFIED');
    const accounts = deps.copilotAccounts(requester);
    const account = accounts.items.find(({ id }) => id === (query.copilotAccountId ?? accounts.defaultAccountId));
    if (!account) return { accountId: null, reason: 'COPILOT_ACCOUNT_REQUIRED', supported };
    if (account.state === 'needs_auth') return { accountId: account.id, reason: 'COPILOT_REAUTH_REQUIRED', supported };
    if (account.entitlement === 'unavailable') return { accountId: account.id, reason: 'CLOUD_AGENT_UNAVAILABLE', supported };
    const found = await probe(requester, connection, account.id, mode === 'all' && probeGithubManaged);
    if (found.start !== null) return { accountId: account.id, reason: found.start, supported };
    const byocStatus = !supported.includes('byoc') ? { reason: 'PLATFORM_UNSUPPORTED', runners: [] } : mode === 'all'
      ? evaluateByoc(requester, deps.byocRunners, deps.previewLoadouts)
      : { reason: 'MODE_DISABLED', runners: [] };
    return {
      connection, accountId: account.id, githubManaged: found.githubManaged, factoryManaged: found.factoryManaged,
      byoc: byocStatus.reason, byocRunners: byocStatus.runners,
      models: await enabledModels(requester, account.id), saved: deps.defaults(requester),
    };
  }

  function present({ connection, accountId, githubManaged, factoryManaged, byoc, byocRunners, models, saved }: Offer): Options {
    const items = (models ?? []).map(({ id, name, supportedEfforts }) => ({
      id, name, family: modelFamily(id), supportedEfforts, workModes: [...supportedModes(connection)],
    }));
    const modes = {
      github_managed: githubManaged === null ? available : unavailable(githubManaged),
      factory_managed: factoryManaged === null ? available : unavailable(factoryManaged),
      byoc: byoc === null ? available : unavailable(byoc),
    };
    const enabled = items.map(({ id }) => id);
    const implementer = enabled.find((id) => id === saved?.implementerModel) ?? enabled[0];
    const workMode = workModes.find((mode) => mode === saved?.workMode && modes[mode].available)
      ?? (modes.github_managed.available
        ? 'github_managed'
        : modes.factory_managed.available
          ? 'factory_managed'
          : 'byoc');
    const anyAvailable = githubManaged === null || factoryManaged === null || byoc === null;
    const primaryReason = githubManaged === 'MODE_DISABLED'
      ? (factoryManaged ?? (byoc as string))
      : (githubManaged ?? factoryManaged ?? (byoc as string));
    const start = anyAvailable ? available : unavailable(primaryReason);
    const selectableByocRunners = byocRunners.filter(
      (runner) => runner.state === 'paired' && runner.copilotGrantState === 'active',
    );
    return {
      copilotAccountId: accountId, start, workModes: modes,
      byocRunners: selectableByocRunners.map(toRunnerOptionDto),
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
    async options(requester: Requester, connectionId: string, query: RunOptionsQueryDto): Promise<Options> {
      const offer = await check(requester, connectionId, query);
      return 'reason' in offer ? closed(offer) : present(offer);
    },
    async admit(requester: Requester, connectionId: string, input: StartRunDto): Promise<NewRun> {
      const offer = await check(
        requester,
        connectionId,
        { copilotAccountId: input.copilotAccountId },
        input.workMode === 'github_managed',
      );
      if ('reason' in offer) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      const options = present(offer);
      const workMode = workModes.find((mode) => mode === input.workMode && options.workModes[mode]?.available);
      if (!workMode || !options.models.availability.available) throw new ApiFailure('CAPABILITY_UNAVAILABLE');

      let boundRunnerId: string | null = null;
      if (workMode === 'byoc') {
        if (input.runnerId !== undefined) {
          const requested = offer.byocRunners.find((candidate) => candidate.id === input.runnerId);
          if (!requested) throw new ApiFailure('INVALID_REQUEST');
          if (!isRunnerEligible(requested)) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
          boundRunnerId = requested.id;
        } else {
          boundRunnerId = selectOnlineRunner(offer.byocRunners);
          if (!boundRunnerId) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
        }
      }

      let planner: ModelChoice;
      let implementer: ModelChoice;
      let reviewer: ModelChoice & { sameFamily: boolean };
      let merger: ModelChoice;

      if (workMode === 'github_managed') {
        const mergerModel = input.merger?.model ?? options.defaults?.merger?.model;
        if (mergerModel === undefined || (mergerModel !== 'auto' && !supports(options.models.items, mergerModel))) {
          throw new ApiFailure('INVALID_REQUEST');
        }
        const plannerModel = input.planner?.model ?? options.defaults?.planner.model;
        if (plannerModel === undefined || !supports(options.models.items, plannerModel)) {
          throw new ApiFailure('INVALID_REQUEST');
        }
        planner = { model: plannerModel, reasoningEffort: null };
        implementer = { model: 'auto', reasoningEffort: null };
        reviewer = { model: 'auto', reasoningEffort: null, sameFamily: false };
        merger = { model: mergerModel, reasoningEffort: null };
      } else {
        planner = resolveModelChoice(options.models.items, input.planner, options.defaults?.planner.model);
        implementer = resolveModelChoice(options.models.items, input.implementer, options.defaults?.implementer.model);
        const reviewerChoice = resolveModelChoice(options.models.items, input.reviewer, options.defaults?.reviewer.model);
        reviewer = {
          ...reviewerChoice,
          sameFamily: modelFamily(reviewerChoice.model) === modelFamily(implementer.model),
        };
        const rawMergerModel = input.merger?.model ?? options.defaults?.merger?.model ?? implementer.model;
        const resolvedMergerModel = rawMergerModel === 'auto' ? implementer.model : rawMergerModel;
        merger = resolveModelChoice(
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
        title: issue.title, issueUrl: issue.url, workMode, runnerId: boundRunnerId,
        customInstructions: input.customInstructions?.trim() || null,
        planner, implementer, reviewer, merger,
      };
    },
    // Runs are offered on a connection to a GitHub.com repository while team runs are on; a work mode, only while the owner
    // enables it too. The engine holds a run that is no longer offered.
    offered(requester: Requester, connectionId: string, workMode?: WorkMode): boolean {
      const { mode } = deps.settings();
      if (mode === 'off' || ((workMode === 'github_managed' || workMode === 'byoc') && mode !== 'all')) return false;
      const connection = deps.connection(requester, connectionId);
      if (!connection) return false;
      const supported = supportedModes(connection);
      return workMode === undefined ? supported.length > 0 : supported.includes(workMode);
    },
  };
}
