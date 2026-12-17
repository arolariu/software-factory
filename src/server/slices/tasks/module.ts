import type SQLite from 'better-sqlite3';
import type { Static } from 'typebox';
import type { Requester } from '../../../shared/core/types.js';
import type { CopilotCatalogResponse } from '../../../shared/slices/identity/schemas.js';
import type { IssueRowDto } from '../../../shared/slices/issues/schemas.js';
import type { ConnectionsDto } from '../../../shared/slices/repositories/schemas.js';
import type {
  ActiveSessionSummary,
  CloudTaskStatusDto,
  RecordCloudOutcomeDto,
  RecordedCloudOutcomeDto,
  StartTask,
  StatisticsDto,
  TaskAcceptedDto,
  TaskActivityDto,
  TaskDetailDto,
  TaskOptionsDto,
  TaskOptionsQueryDto,
  TaskQueryDto,
  TasksDto,
  UnlinkedSessionsDto,
} from '../../../shared/slices/tasks/schemas.js';
import { ApiFailure } from '../../core/http/problems.js';
import {
  probeCloudTask,
  probeCloudTaskWithSdk,
  type CloudEvent,
  type CloudLaunchClient,
  type CloudRequest,
} from './cloud-launch.js';
import { verifiedCloudSessionUrl } from './cloud-session-link.js';
import {
  readCloudTaskEvidence,
  type CloudOutcome,
  type CloudStatusTarget,
  type CloudTaskEvidence,
} from './cloud-task-status.js';
import {
  cloudTrialOrigin,
  createGitHubCloudAdmission,
  type AdmissionPorts,
  type CloudAccount,
  type CloudConnection,
  type TrialTarget,
} from './github-cloud-admission.js';
import {
  isLaunchChoice,
  launchPreferences,
  type LaunchPreferences,
} from './launch-preferences.js';
import type { TaskRoutesPort } from './routes.js';
import { createTaskOutcomes } from './store/outcomes.js';
import { createTaskReads, type TaskReadAccess } from './store/reads.js';
import { createTaskStarts, type StartBinding, type StartClaim } from './store/start.js';
import { createTaskUsage, readCopilotUsage, type UsageAccessReader, type UsageTarget } from './store/usage.js';
import { createSupervisedLaunch, startClaimKey, type LaunchRuntime } from './supervised-launch.js';

export {
  cloudTrialOrigin,
  createGitHubCloudAdmission,
  createSupervisedLaunch,
  createTaskOutcomes,
  createTaskReads,
  createTaskStarts,
  createTaskUsage,
  isLaunchChoice,
  launchPreferences,
  probeCloudTask,
  probeCloudTaskWithSdk,
  readCloudTaskEvidence,
  readCopilotUsage,
  startClaimKey,
  verifiedCloudSessionUrl,
  type AdmissionPorts,
  type CloudAccount,
  type CloudConnection,
  type CloudEvent,
  type CloudLaunchClient,
  type CloudOutcome,
  type CloudRequest,
  type CloudStatusTarget,
  type CloudTaskEvidence,
  type LaunchPreferences,
  type LaunchRuntime,
  type StartBinding,
  type StartClaim,
  type TaskReadAccess,
  type TrialTarget,
  type UsageAccessReader,
  type UsageTarget,
};

/** Identity port dependencies required by {@link createTasksModule}. */
export interface TasksIdentityPort {
  repositoryContext(id: string, requester: Requester): CloudConnection | undefined;
  readGrant: TaskReadAccess;
  copilotLaunchAccount(requester: Requester, id?: string): CloudAccount | undefined;
  readCopilotToken(accountId: string, requester: Requester): Promise<string>;
  connections(requester: Requester): ConnectionsDto;
}

/** Optional team-runs aggregation hooks merged into `/api/active-sessions` and `/api/statistics`. */
export interface TasksRunsHooks {
  activeSessions(requester: Requester): ActiveSessionSummary['sessions'];
  statistics(requester: Requester): NonNullable<StatisticsDto['runs']>;
}

/** Launch runtime or approved GitHub cloud trial configuration passed to {@link createTasksModule}. */
export type TasksLaunchConfig =
  | LaunchRuntime
  | {
      approvedTarget: TrialTarget;
      probe?: typeof probeCloudTaskWithSdk | undefined;
      verify(
        connection: CloudConnection,
        account: CloudAccount,
        requester: Requester,
      ): Promise<{ token: string; login: string }>;
      issue(
        connectionId: string,
        key: string,
        requester: Requester,
      ): Promise<Pick<IssueRowDto, 'key' | 'state'>>;
      models?: ((requester: Requester, accountId: string) => Promise<Static<typeof CopilotCatalogResponse>['models']>) | undefined;
    };

/** Configuration options for {@link createTasksModule}. */
export interface TasksModuleOptions {
  readonly db: SQLite.Database;
  readonly cursorKey: Uint8Array;
  readonly identity: TasksIdentityPort;
  readonly fetcher?: typeof fetch | undefined;
  readonly now?: (() => number) | undefined;
  readonly launch?: TasksLaunchConfig | undefined;
  readonly resolveRuns?: (() => TasksRunsHooks | undefined) | undefined;
}

/** Composed `tasks` vertical slice module surface. */
export interface TasksModule {
  readonly port: {
    tasks(requester: Requester, connectionId: string, query: TaskQueryDto): TasksDto;
    activeSessions(requester: Requester): ActiveSessionSummary;
    unlinkedSessions(requester: Requester, query: { cursor?: string; limit?: string }): UnlinkedSessionsDto;
    task(requester: Requester, taskId: string): TaskDetailDto;
    cloudStatus?(requester: Requester, taskId: string): Promise<CloudTaskStatusDto>;
    recordCloudOutcome?(
      requester: Requester,
      taskId: string,
      input: RecordCloudOutcomeDto,
    ): Promise<RecordedCloudOutcomeDto>;
    activity(requester: Requester, taskId: string, query: { cursor?: string; limit?: string }): TaskActivityDto;
    options(requester: Requester, connectionId: string, query: TaskOptionsQueryDto): TaskOptionsDto | Promise<TaskOptionsDto>;
    statistics(requester: Requester): StatisticsDto;
    start(requester: Requester, connectionId: string, input: StartTask): Promise<TaskAcceptedDto>;
  };
  readonly routesPort: TaskRoutesPort;
  readonly hasLauncher: boolean;
  decorateIssueDetailRow(requester: Requester, connectionId: string, key: string, issue: IssueRowDto): IssueRowDto;
  recoverInterrupted(): number | undefined;
  runNext(signal?: AbortSignal): Promise<void> | undefined;
}

/**
 * Constructs the `tasks` domain module composing SQLite task reads, SDK usage & outcome writers,
 * supervised cloud admission/launch, and team-run session/statistics aggregation.
 */
export function createTasksModule(options: TasksModuleOptions): TasksModule {
  const {
    db,
    cursorKey,
    identity,
    fetcher = fetch,
    now = Date.now,
    launch,
    resolveRuns,
  } = options;

  const taskReads = createTaskReads(db, cursorKey, identity.readGrant, now);
  const trialTarget = launch && 'approvedTarget' in launch ? launch.approvedTarget : undefined;
  const taskUsage = trialTarget && createTaskUsage(db, identity.readGrant);
  const taskOutcomes = createTaskOutcomes(db);

  const launchRuntime: LaunchRuntime | undefined =
    launch && 'approvedTarget' in launch
      ? createGitHubCloudAdmission(launch.approvedTarget, {
          resolveConnection: identity.repositoryContext,
          resolveAccount: identity.copilotLaunchAccount,
          verify: launch.verify,
          issue: launch.issue,
          probe: launch.probe ?? probeCloudTaskWithSdk,
          ...(launch.models && { models: launch.models }),
        })
      : launch;

  const launcher = launchRuntime && createSupervisedLaunch(db, launchRuntime, identity.readGrant, now);

  const unavailable = (): never => {
    throw new ApiFailure('TEMPORARILY_UNAVAILABLE');
  };
  const disabled = (): never => {
    throw new ApiFailure('CAPABILITY_UNAVAILABLE');
  };

  function cloudContext(requester: Requester, taskId: string) {
    const { sessionUrl } = taskReads.task(requester, taskId);
    const binding = taskUsage?.target(requester, taskId);
    if (!sessionUrl || !binding || !trialTarget) return undefined;
    const connection = identity.repositoryContext(binding.connectionId, requester);
    const account = identity.copilotLaunchAccount(requester, binding.copilotAccountId);
    if (
      !connection
      || connection.repositoryId !== trialTarget.repoId
      || connection.scope !== trialTarget.ownerId
      || account?.identityId !== connection.identityId
      || account.subject !== trialTarget.ownerId
    ) {
      return undefined;
    }
    return {
      binding,
      credentialVersion: account.credentialVersion,
      target: {
        sessionId: binding.sessionId,
        sessionUrl,
        owner: connection.target.scope,
        repository: connection.target.name,
        repositoryId: trialTarget.repoId,
        ownerId: trialTarget.ownerId,
      },
    };
  }

  async function cloudEvidence(requester: Requester, taskId: string) {
    const scoped = cloudContext(requester, taskId);
    if (!scoped) return undefined;
    const grantId = scoped.binding.copilotAccountId;
    const token = await identity.readCopilotToken(grantId, requester).catch(() => undefined);
    if (!token) return undefined;
    const evidence = await readCloudTaskEvidence(scoped.target, token, fetcher);
    if (JSON.stringify(cloudContext(requester, taskId)) !== JSON.stringify(scoped)) return undefined;
    return { ...evidence, scoped };
  }

  async function cloudStatus(requester: Requester, taskId: string): Promise<CloudTaskStatusDto> {
    const evidence = await cloudEvidence(requester, taskId);
    if (!evidence) return { state: null };
    return { ...evidence.status, ...(evidence.outcome && { recordableOutcome: evidence.outcome.state }) };
  }

  async function recordCloudOutcome(
    requester: Requester,
    taskId: string,
    input: RecordCloudOutcomeDto,
  ): Promise<RecordedCloudOutcomeDto> {
    const evidence = await cloudEvidence(requester, taskId);
    if (!evidence?.outcome || evidence.outcome.state !== input.expectedState) {
      throw new ApiFailure('TASK_OUTCOME_UNVERIFIED');
    }
    const { outcome } = evidence;
    return db
      .transaction(() => {
        if (JSON.stringify(cloudContext(requester, taskId)) !== JSON.stringify(evidence.scoped)) {
          throw new ApiFailure('TASK_OUTCOME_UNVERIFIED');
        }
        return taskOutcomes(taskId, outcome, now());
      })
      .immediate();
  }

  function taskOptions(requester: Requester, id: string, query: TaskOptionsQueryDto): TaskOptionsDto {
    const describe = launchRuntime?.describe;
    if (!describe) return unavailable();
    const connection = identity.repositoryContext(id, requester);
    if (!connection) throw new ApiFailure('NOT_FOUND');
    if (connection.provider !== 'github' || connection.target.host !== 'github.com') return disabled();
    const access = identity.readGrant(id, requester);
    if (access === 'denied') throw new ApiFailure('ACCESS_DENIED');
    if (access !== 'valid') throw new ApiFailure('ACCESS_UNVERIFIED');
    return describe(requester, id, query);
  }

  function decorateIssueDetailRow(
    requester: Requester,
    connectionId: string,
    key: string,
    issue: IssueRowDto,
  ): IssueRowDto {
    if (!launchRuntime?.describe || issue.state !== 'open') return issue;
    const connection = identity.repositoryContext(connectionId, requester);
    if (connection?.provider !== 'github' || connection.target.host !== 'github.com') return issue;
    const association = taskReads.issueTask(requester, connectionId, key);
    const launchAvailability = association.busy
      ? { available: false as const, reasonCode: 'CAPABILITY_UNAVAILABLE' }
      : taskOptions(requester, connectionId, {}).launch;
    return { ...issue, taskId: association.taskId, launch: launchAvailability };
  }

  function activeSessions(requester: Requester): ActiveSessionSummary {
    const summary = taskReads.activeSessions(requester);
    const teamRuns = resolveRuns?.();
    if (!teamRuns) return summary;
    const sessions = teamRuns.activeSessions(requester);
    const known = new Set(summary.repositories.map(({ id }) => id));
    const missing = identity
      .connections(requester)
      .items.filter(({ repoId }) => !known.has(repoId) && sessions.some((session) => session.repoId === repoId))
      .map(({ repoId: id, name, provider }) => ({ id, name, provider }));
    return {
      ...summary,
      repositories: [...summary.repositories, ...missing],
      sessions: [...summary.sessions, ...sessions],
    };
  }

  function statistics(requester: Requester): StatisticsDto {
    const tasks = taskReads.statistics(requester);
    const teamRuns = resolveRuns?.();
    return teamRuns ? { ...tasks, runs: teamRuns.statistics(requester) } : tasks;
  }

  const port: TasksModule['port'] = {
    tasks: taskReads.tasks,
    unlinkedSessions: unavailable,
    activeSessions,
    statistics,
    task(requester, id) {
      const task = taskReads.task(requester, id);
      return trialTarget && task.sessionUrl ? { ...task, cloudStatusAvailable: true as const } : task;
    },
    ...(trialTarget && { cloudStatus, recordCloudOutcome }),
    activity: unavailable,
    options(requester, id, query) {
      const base = taskOptions(requester, id, query);
      return query.includeModels === '1' && launchRuntime?.modelOptions
        ? launchRuntime.modelOptions(requester, id, query)
        : base;
    },
    start: launcher ? launcher.reserve : disabled,
  };

  return {
    port,
    routesPort: port,
    hasLauncher: launcher !== undefined,
    decorateIssueDetailRow,
    recoverInterrupted: () => launcher?.recoverInterrupted(),
    runNext: (signal) => launcher?.runNext(signal),
  };
}
