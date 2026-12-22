import { SvelteMap } from 'svelte/reactivity';
import type { CreateJobRequest } from '../../../shared/slices/jobs/schemas.js';
import type { ShellPorts } from '../../shell/context.js';
import type { ConfirmRequest } from '../../shell/feedback/confirm.svelte.js';
import { JobsApiError, runCreateJobAction, runSyncJobsAction, runTriggerJobAction, type CreateJobInput } from './api.js';
import {
  contractsEqual, hasRunningExecution, isRepoReadyForJobs, jobKey, jobRevisionKey, jobTargetKey, outputPolicyHints, outputPolicyLabels,
  runtimeLabels, type JobDraftStore, type JobExecution, type JobRepositoryStatus, type JobTemplate, type ScheduledJob, type StagedDraft,
} from './model.js';

export const REVIEW_JOB = 'The job, selection or access changed. Sync and review the saved job again.';
export const STALE_JOB = 'The saved job may be out of date. Sync and review the saved job again.';
export const UNKNOWN_RUN = 'Run outcome unknown. Sync and check Last job runs. If still unconfirmed, choose Run now to review the original request.';

export function discardNewJobPrompt(name: string): ConfirmRequest {
  return {
    title: 'Discard the new job?', message: `The unsaved instructions and schedule for ${name || 'this job'} will be lost.`,
    tone: 'danger', cancelLabel: 'Keep editing', confirmLabel: 'Discard job',
  };
}

interface CreateHold {
  request: CreateJobRequest;
  template: JobTemplate | undefined;
  state: 'sending' | 'unknown' | 'retryable' | 'confirmed' | 'closed';
  checkedHead?: string | null;
}

// Keep the submitted slug and payload outside the editor, but never beyond its connection's lifetime.
const createHolds = new WeakMap<JobDraftStore, SvelteMap<string, CreateHold>>();

function createRequests(store: JobDraftStore) {
  const requests = createHolds.get(store) ?? new SvelteMap<string, CreateHold>();
  createHolds.set(store, requests);
  return requests;
}

function verifiedRepo(repo: JobRepositoryStatus) {
  return isRepoReadyForJobs(repo) && !repo.syncErrorCode && !!repo.syncedHeadSha &&
    repo.syncedHeadSha === repo.artifactBranch?.lastFactoryCommitSha && repo.syncedHeadSha === repo.artifactBranch.observedHeadSha;
}

function savedCreation(repo: JobRepositoryStatus, request: CreateJobRequest, jobs: readonly ScheduledJob[]) {
  return jobs.find((job) => job.connectionId === repo.connectionId && job.repositoryId === repo.repositoryId &&
    job.targetRepo === repo.name && job.name === request.name);
}

function confirmsCreation(job: ScheduledJob, repo: JobRepositoryStatus, request: CreateJobRequest) {
  const first = job?.versions?.[0];
  return first?.version === 1 && first.instructions === request.instructions && !!job.id &&
    job.connectionId === repo.connectionId && job.repositoryId === repo.repositoryId && job.targetRepo === repo.name &&
    job.name === request.name && job.description === request.description && job.status === 'active' && job.currentVersion === 1 &&
    contractsEqual(job.contract, request.contract) && contractsEqual(first.contractSnapshot, request.contract) &&
    !job.contract.skills.length && !job.contract.mcpServers.length && Array.isArray(job.executions);
}

export function pendingJobCreates(drafts: ShellPorts['drafts'], repositories: readonly JobRepositoryStatus[], jobs: readonly ScheduledJob[]) {
  return repositories.flatMap((repo) => {
    const requests = createHolds.get(drafts.forConnection(repo.connectionId));
    const key = jobTargetKey(repo), hold = requests?.get(key);
    if (!requests || !hold) return [];
    const saved = savedCreation(repo, hold.request, jobs);
    const retryable = hold.state === 'retryable' && !saved && verifiedRepo(repo) && hold.checkedHead === repo.syncedHeadSha;
    const resolve = () => {
      if (hold.state !== 'sending' && requests.get(key) === hold) requests.delete(key);
    };
    return [{ repo, hold, saved, retryable, resolve }];
  });
}

export type PendingJobCreate = ReturnType<typeof pendingJobCreates>[number];
export type JobCreateAction =
  | { input: CreateJobInput; template?: JobTemplate; retry?: never }
  | { retry: PendingJobCreate; template?: never };

export async function submitJobCreate(
  shell: ShellPorts, signal: AbortSignal, action: JobCreateAction,
  current: () => { repo: JobRepositoryStatus | undefined; jobs: readonly ScheduledJob[] }, dispatch: () => void,
) {
  const { repo } = current(), { retry } = action;
  if (!repo) return;
  const { drafts, accessVersion, scope } = shell, { connectionId } = repo;
  const store = drafts.forConnection(connectionId), requests = createRequests(store), key = jobTargetKey(repo);
  const request = 'input' in action ? { ...action.input, requestId: crypto.randomUUID() } : action.retry.hold.request;
  const template = retry ? retry.hold.template : action.template;
  const valid = () => {
    const { repo: next, jobs } = current();
    return !signal.aborted && shell.drafts === drafts && shell.accessVersion === accessVersion && shell.scope === scope &&
      drafts.forConnection(connectionId) === store && next && jobTargetKey(next) === key &&
      (!retry || (retry.retryable && verifiedRepo(next) && retry.hold.checkedHead === next.syncedHeadSha &&
        !savedCreation(next, request, jobs)));
  };
  let sent = false;
  try {
    const created = await runCreateJobAction(connectionId, request, signal, () => {
      if (!valid() || requests.get(key) !== retry?.hold) throw new DOMException('Job target changed', 'AbortError');
      dispatch();
      requests.set(key, { request, template, state: 'sending' });
      sent = true;
    }, template && 'clone_template', retry?.hold.checkedHead ?? undefined);
    if (!confirmsCreation(created, repo, request)) throw new TypeError('The job creation was not confirmed.');
    if (!valid()) {
      requests.set(key, { request, template, state: 'confirmed' });
      return;
    }
    requests.delete(key);
    return created;
  } catch (error) {
    // A refusal on replay says nothing about the original POST.
    const uncertain = !(error instanceof JobsApiError) || error.effectUncertain ||
      error.status >= 500 || error.status === 408 || error.code.endsWith('_UNCERTAIN');
    if ((sent && (uncertain || retry)) || (retry && requests.get(key) === retry.hold)) {
      requests.set(key, { request, template, state: 'unknown' });
      return;
    }
    if (sent) requests.delete(key);
    throw error;
  }
}

export function discardJobPrompt(job: ScheduledJob, run: JobExecution, draft: StagedDraft): ConfirmRequest {
  return {
    title: 'Discard this staged draft?',
    message: `Discard “${draft.title}” in ${job.targetRepo}, ${job.name} execution #${run.number}?`,
    detail: 'This draft will no longer be available to publish. Other staged drafts will not change.',
    tone: 'danger', cancelLabel: 'Keep draft', confirmLabel: 'Discard draft',
  };
}

export function savedJobForReview(job: ScheduledJob | null, repo: JobRepositoryStatus | null): ScheduledJob | null {
  if (!job || !repo || !verifiedRepo(repo) ||
      job.connectionId !== repo.connectionId || job.repositoryId !== repo.repositoryId || job.targetRepo !== repo.name) return null;
  return job;
}

type RunHold =
  | { requestId: string; state: 'sending' | 'unknown' | 'retryable' }
  | { requestId: string; state: 'accepted'; runKey: string };

// A synced definition alone cannot prove that a manual request was or was not claimed.
const runHolds = new WeakMap<JobDraftStore, Map<string, RunHold>>();

export async function syncJobsForReview(drafts: ShellPorts['drafts'], signal: AbortSignal, pending: readonly PendingJobCreate[]) {
  const checks = pending.filter(({ hold, saved }) => !saved && (hold.state === 'unknown' || hold.state === 'retryable'));
  const result = await runSyncJobsAction(signal, checks.map(({ repo, hold: { request } }) => ({
    connectionId: repo.connectionId, name: request.name, requestId: request.requestId,
  })));
  signal.throwIfAborted();
  const repos = new Map(result.repositories.map((repo) => [repo.connectionId, repo]));
  for (const { repo, hold } of checks) {
    const key = jobTargetKey(repo), next = repos.get(repo.connectionId);
    const requests = createHolds.get(drafts.forConnection(repo.connectionId));
    if (requests?.get(key) !== hold) continue;
    const check = next && jobTargetKey(next) === key && verifiedRepo(next) ? next.creationCheck : undefined;
    const status = check?.requestId === hold.request.requestId ? check.status : undefined;
    const state = status === 'closed' || status === 'retryable' ? status : 'unknown';
    requests.set(key, { ...hold, state, checkedHead: next?.syncedHeadSha ?? null });
  }
  for (const job of result.items) {
    const held = runHolds.get(drafts.forConnection(job.connectionId));
    const request = held?.get(job.id);
    if (!held || !request || !savedJobForReview(job, repos.get(job.connectionId) ?? null)) continue;
    if (request.state === 'accepted' && job.executions.some((run) => run.runKey === request.runKey)) {
      held.delete(job.id);
    } else if (request.state === 'unknown') {
      held.set(job.id, { ...request, state: 'retryable' });
    }
  }
  const unchecked = result.repositories.filter((repo) => isRepoReadyForJobs(repo) && repo.syncErrorCode);
  const withoutNotice = unchecked.filter((repo) => !checks.some((item) =>
    jobTargetKey(item.repo) === jobTargetKey(repo) && !savedCreation(repo, item.hold.request, result.items)));
  return {
    snapshot: result,
    syncWarning: withoutNotice.map((repo) => repo.syncErrorCode === 'ARTIFACT_BRANCH_NEEDS_RECOVERY'
      ? `Job writes are blocked on ${repo.name}. Check the pending write on the artifact branch, then sync again.`
      : `Could not verify jobs on ${repo.name}. Check write access and the artifact branch, then sync again.`).join(' '),
    statusNotice: unchecked.length ? '' : result.syncedCount === 1
      ? 'Synced 1 repository from GitHub.' : `Synced ${result.syncedCount} repositories from GitHub.`,
  };
}

export function savedJobPrompt(job: ScheduledJob): ConfirmRequest {
  const { targetBranch, runtime, outputPolicy } = job.contract;
  return {
    title: 'Run the saved job?',
    message: `Last observed: ${job.name} · v${job.currentVersion}\n${job.targetRepo} · branch ${targetBranch}\n` +
      `${runtimeLabels[runtime]} · ${outputPolicyLabels[outputPolicy]}`,
    detail: `The server uses the latest saved job. Unsaved edits and historical versions aren’t included.\n${outputPolicyHints[outputPolicy]}`,
    confirmLabel: 'Run saved job',
    cancelLabel: 'Keep editing',
  };
}

/** A poll can observe a new definition or even finish this execution before the POST returns. */
export function includeJobRun(jobs: readonly ScheduledJob[], job: ScheduledJob, execution: JobExecution): ScheduledJob[] {
  return jobs.map((latest) => {
    if (jobKey(latest) !== jobKey(job) || latest.repositoryId !== job.repositoryId ||
        latest.executions.some((run) => run.runKey === execution.runKey)) return latest;
    return { ...latest, executions: [...latest.executions, execution].sort((a, b) => a.number - b.number) };
  });
}

export async function reviewJobRun(
  shell: ShellPorts, current: () => ScheduledJob | null, job: ScheduledJob, needsReview: boolean, signal: AbortSignal,
) {
  const { drafts, accessVersion } = shell;
  const store = drafts.forConnection(job.connectionId);
  const held = runHolds.get(store) ?? new Map<string, RunHold>();
  runHolds.set(store, held);
  const previous = held.get(job.id);
  if (previous && previous.state !== 'retryable') return 'unknown';
  const revision = jobRevisionKey(job);
  const hasAccess = () => !signal.aborted && shell.drafts === drafts && shell.accessVersion === accessVersion &&
    drafts.forConnection(job.connectionId) === store;
  const valid = () => {
    if (!hasAccess() || held.get(job.id) !== previous) return false;
    const next = current();
    return !!next && jobRevisionKey(next) === revision && next.repositoryId === job.repositoryId &&
      next.targetRepo === job.targetRepo && next.name === job.name && contractsEqual(next.contract, job.contract) &&
      next.versions.at(-1)?.version === next.currentVersion && !hasRunningExecution([next]);
  };
  if (!valid()) return 'changed';
  if (needsReview || previous) {
    const prompt = savedJobPrompt(job);
    if (previous) {
      prompt.title = 'Retry the original run request?';
      prompt.detail = `This reuses the original request ID. If it was not accepted, this may start the saved job.\n${prompt.detail}`;
      prompt.confirmLabel = 'Retry original request';
    }
    if (!await shell.confirm?.(prompt)) return 'cancel';
  }
  return {
    valid, retry: !!previous,
    async trigger() {
      const requestId = previous?.requestId ?? crypto.randomUUID();
      let sent = false;
      try {
        const execution = await runTriggerJobAction(job, requestId, signal, () => {
          if (!valid()) throw new DOMException(REVIEW_JOB, 'AbortError');
          held.set(job.id, { requestId, state: 'sending' });
          sent = true;
        });
        if (!hasAccess()) {
          held.set(job.id, { requestId, state: 'accepted', runKey: execution.runKey });
          return 'unknown';
        }
        held.delete(job.id);
        return execution;
      } catch (error) {
        if (!sent && !valid()) return 'changed';
        if (sent && (!(error instanceof JobsApiError) || error.status >= 500 || error.status === 408 || error.code === 'ATTACHMENT_UNCERTAIN')) {
          held.set(job.id, { requestId, state: 'unknown' });
          return 'unknown';
        }
        if (sent && previous) held.set(job.id, { requestId, state: 'unknown' });
        else if (sent) held.delete(job.id);
        throw error;
      }
    },
  };
}
