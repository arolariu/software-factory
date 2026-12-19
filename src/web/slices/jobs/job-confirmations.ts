import type { ShellPorts } from '../../shell/context.js';
import type { ConfirmRequest } from '../../shell/feedback/confirm.svelte.js';
import { JobsApiError, runSyncJobsAction, runTriggerJobAction } from './api.js';
import {
  contractsEqual, hasRunningExecution, isRepoReadyForJobs, jobKey, jobRevisionKey, outputPolicyHints, outputPolicyLabels,
  runtimeLabels, type JobDraftStore, type JobExecution, type JobRepositoryStatus, type ScheduledJob, type StagedDraft,
} from './model.js';

export const REVIEW_JOB = 'The job, selection or access changed. Sync and review the saved job again.';
export const STALE_JOB = 'The saved job may be out of date. Sync and review the saved job again.';
export const UNKNOWN_RUN = 'Run outcome unknown. Sync and check Last job runs before starting another run.';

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

// The connection store's identity survives navigation even before owner discovery permits parking edits.
const runHolds = new WeakMap<JobDraftStore, Set<string>>();

export async function syncJobsForReview(drafts: ShellPorts['drafts'], signal: AbortSignal) {
  const result = await runSyncJobsAction();
  signal.throwIfAborted();
  const repos = new Map(result.repositories.map((repo) => [repo.connectionId, repo]));
  for (const job of result.items) {
    if (savedJobForReview(job, repos.get(job.connectionId) ?? null)) {
      runHolds.get(drafts.forConnection(job.connectionId))?.delete(job.id);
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
  const held = runHolds.get(store) ?? new Set<string>();
  runHolds.set(store, held);
  const revision = jobRevisionKey(job);
  const hasAccess = () => !signal.aborted && shell.drafts === drafts && shell.accessVersion === accessVersion &&
    drafts.forConnection(job.connectionId) === store;
  const valid = () => {
    if (!hasAccess() || held.has(job.id)) return false;
    const next = current();
    return !!next && jobRevisionKey(next) === revision && next.repositoryId === job.repositoryId &&
      next.targetRepo === job.targetRepo && next.name === job.name && contractsEqual(next.contract, job.contract) &&
      next.versions.at(-1)?.version === next.currentVersion && !hasRunningExecution([next]);
  };
  if (held.has(job.id)) return 'unknown';
  if (!valid()) return 'changed';
  if (needsReview && !await shell.confirm?.(savedJobPrompt(job))) return 'cancel';
  return {
    valid,
    async trigger() {
      let sent = false;
      try {
        const execution = await runTriggerJobAction(job, signal, () => {
          if (!valid()) throw new DOMException(REVIEW_JOB, 'AbortError');
          // Navigation may abort the response after the server has accepted the run.
          held.add(job.id);
          sent = true;
        });
        if (!hasAccess()) return 'unknown';
        held.delete(job.id);
        return execution;
      } catch (error) {
        if (!sent && !valid()) return 'changed';
        if (sent && (!(error instanceof JobsApiError) || error.status >= 500 || error.status === 408)) return 'unknown';
        if (sent && hasAccess()) held.delete(job.id);
        throw error;
      }
    },
  };
}
