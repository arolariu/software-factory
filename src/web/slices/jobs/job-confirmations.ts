import type { ShellPorts } from '../../shell/context.js';
import type { ConfirmRequest } from '../../shell/feedback/confirm.svelte.js';
import { JobsApiError, runSyncJobsAction, runTriggerJobAction } from './api.js';
import {
  contractsEqual, hasRunningExecution, isRepoReadyForJobs, jobKey, jobRevisionKey, outputPolicyHints, outputPolicyLabels,
  runtimeLabels, type JobDraftStore, type JobExecution, type JobRepositoryStatus, type ScheduledJob, type StagedDraft,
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

export function discardJobPrompt(job: ScheduledJob, run: JobExecution, draft: StagedDraft): ConfirmRequest {
  return {
    title: 'Discard this staged draft?',
    message: `Discard “${draft.title}” in ${job.targetRepo}, ${job.name} execution #${run.number}?`,
    detail: 'This draft will no longer be available to publish. Other staged drafts will not change.',
    tone: 'danger', cancelLabel: 'Keep draft', confirmLabel: 'Discard draft',
  };
}

export function savedJobForReview(job: ScheduledJob | null, repo: JobRepositoryStatus | null): ScheduledJob | null {
  if (!job || !repo || !isRepoReadyForJobs(repo) || repo.syncErrorCode || !repo.syncedHeadSha ||
      repo.syncedHeadSha !== repo.artifactBranch?.lastFactoryCommitSha || repo.syncedHeadSha !== repo.artifactBranch.observedHeadSha ||
      job.connectionId !== repo.connectionId || job.repositoryId !== repo.repositoryId || job.targetRepo !== repo.name) return null;
  return job;
}

type RunHold =
  | { requestId: string; state: 'sending' | 'unknown' | 'retryable' }
  | { requestId: string; state: 'accepted'; runKey: string };

// A synced definition alone cannot prove that a manual request was or was not claimed.
const runHolds = new WeakMap<JobDraftStore, Map<string, RunHold>>();

export async function syncJobsForReview(drafts: ShellPorts['drafts'], signal: AbortSignal) {
  const result = await runSyncJobsAction();
  signal.throwIfAborted();
  const repos = new Map(result.repositories.map((repo) => [repo.connectionId, repo]));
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
  return result;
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
