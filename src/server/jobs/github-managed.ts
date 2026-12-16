import {
  redactForbiddenSecrets,
  type JobContractDocument,
  type JobRunExternalRef,
} from '../../shared/jobs-schema.js';
import type { Requester } from '../http/portal-modules.js';
import { ApiFailure } from '../http/problems.js';
import type { RepositoryAccess } from '../slices/repositories/provider.js';
import { isCopilotLogin } from '../runs/evidence.js';
import { createAgentTasks } from '../runs/github/agent-tasks.js';
import { createGitHubPort } from '../runs/github/github-port.js';
import { createGitHubRest, lookup } from '../runs/github/rest.js';
import { neutralizeGitHubText } from '../runs/instructions.js';
import type { AgentTask, AgentTaskState, PullInfo } from '../runs/types.js';
import { logEvent } from '../telemetry/logger.js';
import type { HydratedJobRecord, JobStore } from './store.js';

export interface GitHubManagedRepoAccess {
  connection: RepositoryAccess;
  token: string;
}

export interface GitHubManagedJobExecutorDeps {
  store: Pick<
    JobStore,
    | 'beginGitHubLaunch'
    | 'confirmGitHubLaunch'
    | 'failGitHubLaunch'
    | 'uncertainGitHubLaunch'
  >;
  resolveRepository(
    requester: Requester,
    connectionId: string,
  ): Promise<GitHubManagedRepoAccess | null>;
  resolveCopilotToken(requester: Requester): Promise<string | null>;
  fetcher?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface GitHubManagedLaunchInput {
  requester: Requester;
  connectionId: string;
  job: Pick<HydratedJobRecord, 'jobId' | 'name' | 'description' | 'contract'>;
  runKey: string;
  instructions: string;
  startedAt: string;
}

export interface GitHubManagedLaunchResult {
  issueNumber: number;
  issueUrl: string;
}

export interface GitHubManagedPollInput {
  requester: Requester;
  connectionId: string;
  jobName: string;
  outputPolicy: JobContractDocument['outputPolicy'];
  startedAt: string;
  externalRef: JobRunExternalRef;
}

export interface GitHubManagedReconcileMarkerInput {
  requester: Requester;
  connectionId: string;
  jobId: string;
  runKey: string;
  startedAt: string;
}

export type GitHubManagedPollResult =
  | {
    done: false;
    externalRef: JobRunExternalRef;
  }
  | {
    done: true;
    outcome: 'succeeded' | 'failed';
    summary: string;
    credits: number | null;
    errorDetail: string | null;
    externalRef: JobRunExternalRef;
  };

export interface GitHubManagedJobExecutor {
  checkAvailability(
    requester: Requester,
    connectionId: string,
    job: Pick<HydratedJobRecord, 'contract'>,
  ): Promise<void>;
  launch(input: GitHubManagedLaunchInput): Promise<GitHubManagedLaunchResult>;
  reconcileMarkerIssue(input: GitHubManagedReconcileMarkerInput): Promise<GitHubManagedLaunchResult | null>;
  poll(input: GitHubManagedPollInput): Promise<GitHubManagedPollResult>;
}

interface RepoMetadataResponse {
  id?: number | string;
  fork?: boolean;
  is_enterprise_managed?: boolean;
  permissions?: { push?: boolean } | null;
  owner?: {
    type?: string;
    login?: string;
    is_enterprise_managed?: boolean;
    enterprise_managed?: boolean;
  } | null;
}

interface RawIssueMetadata {
  id?: number;
  node_id?: string;
  number?: number;
  assignees?: Array<{ login?: string } | null> | null;
}

interface RawAgentTaskArtifact {
  type?: string;
  data?: {
    id?: number;
    global_id?: string | null;
    number?: number;
  } | null;
}

interface RawAgentTaskEntry {
  id?: string;
  creator?: { id?: number } | null;
  artifacts?: RawAgentTaskArtifact[] | null;
}

interface RawIssueTimelineEvent {
  event?: string;
}

const GITHUB_API_ORIGIN = 'https://api.github.com';
const AGENT_TASKS_API_VERSION = '2026-03-10';
const DISCOVERY_WINDOW_MS = 300_000;
const FAILED_TASK_STATES = new Set<AgentTaskState>(['failed', 'timed_out', 'cancelled']);
const DEFINITE_CREATE_REFUSALS = new Set<ApiFailure['code']>([
  'INVALID_REQUEST',
  'ACCESS_DENIED',
  'AUTH_REQUIRED',
  'NOT_FOUND',
  'CAPABILITY_UNAVAILABLE',
]);

export function jobRunMarker(jobId: string, runKey: string): string {
  return `<!-- software-factory:job-run:${jobId}:${runKey} -->`;
}

function isManagedUserRepository(repo: RepoMetadataResponse): boolean {
  if (repo.is_enterprise_managed === true) return true;
  const owner = repo.owner;
  if (!owner) return false;
  if (owner.is_enterprise_managed === true || owner.enterprise_managed === true) return true;
  if (owner.type === 'EnterpriseManagedUser') return true;
  if (owner.type === 'User' && typeof owner.login === 'string' && owner.login.includes('_')) return true;
  return false;
}

function failureCodeOf(error: unknown): ApiFailure['code'] {
  return error instanceof ApiFailure ? error.code : 'PROVIDER_ERROR';
}

function buildTrackingIssue(
  job: Pick<HydratedJobRecord, 'jobId' | 'name' | 'description'>,
  runKey: string,
  instructions: string,
): { title: string; body: string; assignInstructions: string } {
  const cleanName = redactForbiddenSecrets(job.name).text;
  const cleanDescription = redactForbiddenSecrets(job.description).text;
  const cleanInstructions = redactForbiddenSecrets(instructions).text;

  const title = neutralizeGitHubText(`[Scheduled Job] ${cleanName} (${runKey})`).trim();
  const assignInstructions = neutralizeGitHubText(cleanInstructions);
  const neutralizedBody = [
    neutralizeGitHubText(cleanDescription.trim() || `Scheduled job \`${cleanName}\`.`),
    '### Job instructions',
    assignInstructions,
  ].join('\n\n');
  // Append our reconciliation marker AFTER neutralization so neutralizeGitHubText does not escape it.
  const body = `${neutralizedBody}\n\n${jobRunMarker(job.jobId, runKey)}`;

  return { title, body, assignInstructions };
}

export function createGitHubManagedJobExecutor(
  deps: GitHubManagedJobExecutorDeps,
): GitHubManagedJobExecutor {
  const {
    store,
    resolveRepository,
    resolveCopilotToken,
    fetcher = fetch,
    now = Date.now,
    sleep,
  } = deps;

  async function resolveGitHubRepo(
    requester: Requester,
    connectionId: string,
  ): Promise<GitHubManagedRepoAccess> {
    const repo = await resolveRepository(requester, connectionId);
    if (!repo) {
      throw new ApiFailure('NOT_FOUND');
    }
    if (repo.connection.provider !== 'github' || repo.connection.target.host !== 'github.com') {
      throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    }
    return repo;
  }

  async function resolvePreconditions(
    requester: Requester,
    connectionId: string,
    outputPolicy: JobContractDocument['outputPolicy'],
  ): Promise<{ repo: GitHubManagedRepoAccess; copilotToken: string }> {
    if (outputPolicy !== 'draft_pr') {
      throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    }
    const repo = await resolveGitHubRepo(requester, connectionId);
    const copilotToken = await resolveCopilotToken(requester);
    if (!copilotToken) {
      throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    }
    return { repo, copilotToken };
  }

  function makeRepoClient(repo: GitHubManagedRepoAccess) {
    const owner = repo.connection.target.scope;
    const name = repo.connection.target.name;
    const repoId = repo.connection.repositoryId;
    const restOptions = {
      fetcher,
      origin: GITHUB_API_ORIGIN,
      now,
      ...(sleep !== undefined ? { sleep } : {}),
    };
    const repoRest = createGitHubRest({ token: repo.token, ...restOptions });
    const github = createGitHubPort({ rest: repoRest, owner, name, repoId });
    return { repoRest, github, owner, name, repoId, restOptions };
  }

  function makeClients(repo: GitHubManagedRepoAccess, copilotToken: string) {
    const { repoRest, github, owner, name, repoId, restOptions } = makeRepoClient(repo);
    const copilotRest = createGitHubRest({ token: copilotToken, ...restOptions });
    const agentTasks = createAgentTasks({
      rest: copilotRest,
      resolver: repoRest,
      owner,
      name,
      repoId,
    });
    return { repoRest, copilotRest, github, agentTasks, owner, name, repoId };
  }

  async function findClosingPullForIssue(
    github: ReturnType<typeof createGitHubPort>,
    repoId: string,
    issueNumber: number,
    pullNumbers: readonly number[],
  ): Promise<PullInfo | null> {
    for (const pullNumber of pullNumbers) {
      const closing = await github.closingIssueNumbers(pullNumber);
      if (!closing.includes(issueNumber)) continue;
      const pull = await github.pull(pullNumber);
      if (pull !== null && pull.headRepoId === repoId) {
        return pull;
      }
    }
    return null;
  }

  return {
    async checkAvailability(requester, connectionId, job) {
      const { repo, copilotToken } = await resolvePreconditions(
        requester,
        connectionId,
        job.contract.outputPolicy,
      );
      const { repoRest, github, owner, name, repoId } = makeClients(repo, copilotToken);
      const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
      const { data: meta } = await repoRest.request<RepoMetadataResponse>('GET', path);

      if (!meta || String(meta.id) !== repoId) {
        throw new ApiFailure('ACCESS_DENIED');
      }
      if (meta.fork === true || isManagedUserRepository(meta) || meta.permissions?.push !== true) {
        throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      }
      const assignable = await github.copilotAssignable();
      if (!assignable) {
        throw new ApiFailure('CAPABILITY_UNAVAILABLE');
      }
    },

    async launch(input) {
      const { requester, connectionId, job, runKey, instructions, startedAt } = input;
      logEvent('info', 'GITHUB_JOB_LAUNCH_STARTED', {
        'connection.id': connectionId,
        'job.id': job.jobId,
        'execution.id': runKey,
        'job.runtime': 'github_managed',
      });
      const { repo, copilotToken } = await resolvePreconditions(
        requester,
        connectionId,
        job.contract.outputPolicy,
      );
      const started = store.beginGitHubLaunch({
        userId: requester.id,
        connectionId,
        jobId: job.jobId,
        runKey,
      });

      if (started.state === 'confirmed') {
        return { issueNumber: started.issueNumber, issueUrl: started.issueUrl };
      }
      if (started.state === 'pending') {
        throw new ApiFailure('TASK_OPERATION_PENDING');
      }
      if (started.state === 'failed') {
        throw new ApiFailure(started.code);
      }

      const { github } = makeClients(repo, copilotToken);
      const { title, body, assignInstructions } = buildTrackingIssue(job, runKey, instructions);
      const model = job.contract.model.trim() || 'auto';
      const assignment = {
        baseBranch: job.contract.targetBranch,
        instructions: assignInstructions,
        model,
      };

      const recordUncertain = (error: unknown) => {
        if (started.state === 'perform') {
          store.uncertainGitHubLaunch(started.id, failureCodeOf(error));
        }
      };

      let targetIssue: { number: number; url: string } | null = null;
      let alreadyAssigned = false;

      if (started.state === 'uncertain') {
        const viewer = await github.viewer();
        const createdSince = Math.max(0, Date.parse(startedAt) - DISCOVERY_WINDOW_MS);
        const found = await github.findIssueByMarker(jobRunMarker(job.jobId, runKey), createdSince, viewer.login);
        if (found !== null) {
          targetIssue = { number: found.number, url: found.url };
          const detail = await github.issue(found.number);
          alreadyAssigned = detail?.assigneeLogins.some(isCopilotLogin) === true;
        }
      }

      if (targetIssue === null) {
        try {
          const created = await github.createIssue({ title, body });
          targetIssue = { number: created.number, url: created.url };
        } catch (error) {
          const code = failureCodeOf(error);
          if (error instanceof ApiFailure && DEFINITE_CREATE_REFUSALS.has(code)) {
            store.failGitHubLaunch(started.id, code);
          } else {
            recordUncertain(error);
          }
          throw error;
        }
      }

      if (!alreadyAssigned) {
        try {
          await github.assignCopilot(targetIssue.number, assignment);
        } catch (error) {
          // Tracking issue already exists on GitHub; keep/mark uncertain so retry reconciles by marker.
          recordUncertain(error);
          throw error;
        }
      }

      store.confirmGitHubLaunch(started.id, targetIssue.number, targetIssue.url);
      return { issueNumber: targetIssue.number, issueUrl: targetIssue.url };
    },

    async reconcileMarkerIssue(input) {
      const { requester, connectionId, jobId, runKey, startedAt } = input;
      const repo = await resolveGitHubRepo(requester, connectionId);
      const { github } = makeRepoClient(repo);
      const viewer = await github.viewer();
      const createdSince = Math.max(0, Date.parse(startedAt) - DISCOVERY_WINDOW_MS);
      const found = await github.findIssueByMarker(jobRunMarker(jobId, runKey), createdSince, viewer.login);
      return found ? { issueNumber: found.number, issueUrl: found.url } : null;
    },

    async poll(input) {
      const { requester, connectionId, jobName, outputPolicy, startedAt, externalRef } = input;
      const { repo, copilotToken } = await resolvePreconditions(requester, connectionId, outputPolicy);
      if (externalRef.issueNumber === null) {
        return { done: false, externalRef };
      }

      const { repoRest, copilotRest, github, agentTasks, owner, name, repoId } = makeClients(repo, copilotToken);
      const safeJobName = neutralizeGitHubText(redactForbiddenSecrets(jobName).text);
      const repoPath = `${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
      let matchedTask: AgentTask | null = null;
      let matchedPull: PullInfo | null = null;

      let issueMetaLoaded = false;
      let issueMeta: RawIssueMetadata | null = null;
      const loadIssueMeta = async (): Promise<RawIssueMetadata | null> => {
        if (issueMetaLoaded) return issueMeta;
        issueMetaLoaded = true;
        const response = await lookup(
          repoRest.request<RawIssueMetadata>(
            'GET',
            `/repos/${repoPath}/issues/${externalRef.issueNumber}`,
          ),
        );
        issueMeta = response?.data ?? null;
        return issueMeta;
      };

      if (externalRef.taskId !== null) {
        matchedTask = await agentTasks.task(externalRef.taskId);
        if (matchedTask !== null && externalRef.pullNumber === null && matchedTask.pullNumbers.length > 0) {
          matchedPull = await findClosingPullForIssue(
            github,
            repoId,
            externalRef.issueNumber,
            matchedTask.pullNumbers,
          );
        } else if (externalRef.pullNumber !== null && externalRef.pullUrl === null) {
          const pull = await github.pull(externalRef.pullNumber);
          if (pull !== null && pull.headRepoId === repoId) {
            matchedPull = pull;
          }
        }
      } else {
        const ownerSubject = repo.connection.subject ?? (await github.viewer()).id;
        const sinceMs = Math.max(0, Date.parse(startedAt) - DISCOVERY_WINDOW_MS);
        const tasks = await agentTasks.tasksSince(ownerSubject, sinceMs);
        for (const candidate of tasks) {
          if (candidate.creatorId !== ownerSubject || candidate.pullNumbers.length === 0) continue;
          const pull = await findClosingPullForIssue(
            github,
            repoId,
            externalRef.issueNumber,
            candidate.pullNumbers,
          );
          if (pull !== null) {
            matchedPull = pull;
            matchedTask = candidate.hasSessionDetail === false
              ? (await agentTasks.task(candidate.id)) ?? candidate
              : candidate;
            break;
          }
        }

        // Correlate pre-PR tasks via type === 'issue' artifacts without altering AgentTask's shape.
        if (
          matchedTask === null
          && tasks.some((candidate) => candidate.creatorId === ownerSubject && candidate.pullNumbers.length === 0)
        ) {
          const meta = await loadIssueMeta();
          const { items: rawTasks } = await copilotRest.paginate<RawAgentTaskEntry>(
            `/agents/repos/${repoPath}/tasks`,
            {
              apiVersion: AGENT_TASKS_API_VERSION,
              maxPages: 3,
              key: 'tasks',
              query: {
                creator_id: [ownerSubject],
                since: new Date(sinceMs).toISOString(),
                sort: 'created_at',
                direction: 'desc',
              },
            },
          );

          for (const rawTask of rawTasks) {
            if (!rawTask.id || String(rawTask.creator?.id ?? '') !== ownerSubject) continue;
            const matchesIssue = (rawTask.artifacts ?? []).some((art) => {
              if (art.type !== 'issue' || !art.data) return false;
              return (
                art.data.number === externalRef.issueNumber
                || (meta?.id !== undefined && art.data.id === meta.id)
                || (meta?.node_id !== undefined && art.data.global_id === meta.node_id)
              );
            });
            if (!matchesIssue) continue;

            const candidate = tasks.find((item) => item.id === rawTask.id);
            if (candidate) {
              matchedTask = candidate.hasSessionDetail === false
                ? (await agentTasks.task(candidate.id)) ?? candidate
                : candidate;
              break;
            }
          }
        }

        // Fallback: inspect issue timeline events for pre-PR Copilot failures.
        if (matchedTask === null) {
          const timelineResponse = await lookup(
            repoRest.request<RawIssueTimelineEvent[]>(
              'GET',
              `/repos/${repoPath}/issues/${externalRef.issueNumber}/timeline`,
              {
                query: { per_page: 100 },
                accept: 'application/vnd.github+json',
              },
            ),
          );
          const events = timelineResponse?.data ?? [];
          if (events.some((entry) => entry.event === 'copilot_work_finished_failure')) {
            return {
              done: true,
              outcome: 'failed',
              summary: `GitHub Copilot failed for job ${safeJobName} before opening a pull request.`,
              credits: null,
              errorDetail: 'GitHub Copilot failed before opening a pull request.',
              externalRef,
            };
          }
          if (events.some((entry) => entry.event === 'copilot_work_finished')) {
            const meta = await loadIssueMeta();
            const stillAssigned = (meta?.assignees ?? []).some(
              (assignee) => typeof assignee?.login === 'string' && isCopilotLogin(assignee.login),
            );
            if (!stillAssigned) {
              return {
                done: true,
                outcome: 'failed',
                summary: `GitHub Copilot finished without opening a pull request for job ${safeJobName}.`,
                credits: null,
                errorDetail: 'GitHub Copilot finished without opening a pull request.',
                externalRef,
              };
            }
          }
        }
      }

      const nextExternalRef: JobRunExternalRef = {
        issueNumber: externalRef.issueNumber,
        issueUrl: externalRef.issueUrl,
        taskId: matchedTask?.id ?? externalRef.taskId,
        taskUrl: matchedTask?.url ?? externalRef.taskUrl,
        pullNumber: matchedPull?.number ?? externalRef.pullNumber,
        pullUrl: matchedPull?.url ?? externalRef.pullUrl,
      };

      if (matchedTask === null) {
        return { done: false, externalRef: nextExternalRef };
      }

      if (matchedTask.state === 'completed') {
        const summary = nextExternalRef.pullNumber !== null
          ? `Copilot completed job ${safeJobName} and opened pull request #${nextExternalRef.pullNumber}.`
          : `Copilot completed job ${safeJobName}.`;
        return {
          done: true,
          outcome: 'succeeded',
          summary,
          credits: matchedTask.usage?.aiCredits ?? null,
          errorDetail: null,
          externalRef: nextExternalRef,
        };
      }

      if (FAILED_TASK_STATES.has(matchedTask.state)) {
        const rawError = matchedTask.error ?? `GitHub Copilot task ended with state "${matchedTask.state}".`;
        const errorDetail = neutralizeGitHubText(redactForbiddenSecrets(rawError).text).slice(0, 4_000);
        return {
          done: true,
          outcome: 'failed',
          summary: `GitHub Copilot task ${matchedTask.state} for job ${safeJobName}.`,
          credits: matchedTask.usage?.aiCredits ?? null,
          errorDetail,
          externalRef: nextExternalRef,
        };
      }

      return { done: false, externalRef: nextExternalRef };
    },
  };
}
