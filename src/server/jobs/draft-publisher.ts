import type { ArtifactBranchStatus } from '../../shared/artifacts.js';
import type { JobDto } from '../../shared/api/job-schemas.js';
import {
  redactForbiddenSecrets,
  serializeJobRunYaml,
  type JobRunDraft,
  type JobRunYamlDocument,
} from '../../shared/jobs-schema.js';
import type { Requester } from '../http/portal-modules.js';
import { ApiFailure } from '../http/problems.js';
import {
  ArtifactStaleHeadError,
  type ArtifactGitHubService,
} from '../repositories/artifact-github.js';
import { neutralizeGitHubText } from '../runs/instructions.js';
import { toJobDto, type JobTargetRepository } from './crud.js';
import {
  jobDraftPublishFingerprint,
  type HydratedJobRun,
  type JobStore,
} from './store.js';
import type { JobConnectionInfo, JobSyncService } from './sync.js';

export interface CreatePublishedDraftIssueInput {
  title: string;
  body: string;
  labels: string[];
}

export interface PublishedDraftIssueResult {
  number: number;
  url: string;
}

export interface JobDraftPublisherDeps {
  artifacts: Pick<ArtifactGitHubService, 'commitArtifacts' | 'getBranchStatus'>;
  store: Pick<
    JobStore,
    | 'getBranchSync'
    | 'setBranchSync'
    | 'getJob'
    | 'getJobRun'
    | 'upsertJobRun'
    | 'beginDraftPublish'
    | 'confirmDraftPublish'
    | 'failDraftPublish'
    | 'uncertainDraftPublish'
  >;
  sync: Pick<JobSyncService, 'syncConnection'>;
  getConnection(
    requester: Requester,
    connectionId: string,
  ): JobConnectionInfo | undefined | Promise<JobConnectionInfo | undefined>;
  createIssue(
    requester: Requester,
    connectionId: string,
    input: CreatePublishedDraftIssueInput,
  ): Promise<PublishedDraftIssueResult>;
  now?: () => number;
}

export interface JobDraftPublisher {
  publishDraft(
    requester: Requester,
    connectionId: string,
    jobId: string,
    runKey: string,
    draftId: string,
    requestId: string,
  ): Promise<JobDto>;
  discardDraft(
    requester: Requester,
    connectionId: string,
    jobId: string,
    runKey: string,
    draftId: string,
    requestId: string,
  ): Promise<JobDto>;
}

const YAML_MIME_TYPE = 'application/x-yaml';
const MAX_DISCARD_IDEMPOTENCY_ENTRIES = 512;
const MAX_REPLAY_CONFLICT_RETRIES = 4;
const DEFINITE_CREATE_REFUSALS = new Set<ApiFailure['code']>([
  'INVALID_REQUEST',
  'ACCESS_DENIED',
  'AUTH_REQUIRED',
  'NOT_FOUND',
  'CAPABILITY_UNAVAILABLE',
]);

const runFilePath = (jobId: string, runKey: string) => `jobs/${jobId}/runs/${runKey}.yaml`;

interface DiscardIdempotencyEntry {
  fingerprint: string;
  promise: Promise<JobDto> | undefined;
}

function assertBranchWritable(branch: ArtifactBranchStatus | null): void {
  if (!branch) {
    throw new ApiFailure('CAPABILITY_UNAVAILABLE');
  }
  if (branch.state === 'drifted') {
    throw new ApiFailure('ARTIFACT_BRANCH_DRIFTED');
  }
  if (branch.state === 'needs_recovery') {
    throw new ApiFailure('ARTIFACT_BRANCH_NEEDS_RECOVERY');
  }
  if (branch.state !== 'ready') {
    throw new ApiFailure('CAPABILITY_UNAVAILABLE');
  }
}

function nextRunOutcome(
  currentOutcome: JobRunYamlDocument['outcome'],
  drafts: readonly JobRunDraft[],
): JobRunYamlDocument['outcome'] {
  if (currentOutcome === 'needs_decision' && !drafts.some((draft) => draft.status === 'pending')) {
    return 'succeeded';
  }
  return currentOutcome;
}

function toRunYamlDocument(
  run: HydratedJobRun,
  drafts: JobRunDraft[],
  outcome: JobRunYamlDocument['outcome'],
): JobRunYamlDocument {
  return {
    schemaVersion: 1,
    kind: 'software-factory-job-run',
    jobId: run.jobId,
    runKey: run.runKey,
    runNumber: run.runNumber,
    trigger: run.trigger,
    scheduledSlot: run.scheduledSlot,
    version: run.version,
    claimedByInstanceId: run.claimedByInstanceId,
    leaseExpiresAt: run.leaseExpiresAt,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    durationSec: run.durationSec,
    runtime: run.runtime,
    model: run.model,
    reasoningEffort: run.reasoningEffort,
    outputPolicy: run.outputPolicy,
    credits: run.credits,
    outcome,
    summary: run.summary,
    errorDetail: run.errorDetail,
    externalRef: run.externalRef,
    inputSnapshot: run.inputSnapshot,
    output: run.output,
    drafts,
  };
}

export function createJobDraftPublisher(deps: JobDraftPublisherDeps): JobDraftPublisher {
  const { artifacts, store, sync, getConnection, createIssue } = deps;
  const now = deps.now ?? Date.now;
  const discardCache = new Map<string, DiscardIdempotencyEntry>();

  async function resolveGitHubConnection(
    requester: Requester,
    connectionId: string,
  ): Promise<JobConnectionInfo> {
    const connection = await getConnection(requester, connectionId);
    if (!connection) {
      throw new ApiFailure('NOT_FOUND');
    }
    if (connection.provider !== 'github') {
      throw new ApiFailure('CAPABILITY_UNAVAILABLE');
    }
    return connection;
  }

  async function commitRunUpdateWithCasRetry(params: {
    requester: Requester;
    connectionId: string;
    target: JobTargetRepository;
    jobId: string;
    runKey: string;
    draftId: string;
    requestId: string;
    commitMessage: string;
    allowReplayConflictRetry?: boolean;
    transformDraft: (
      run: HydratedJobRun,
      draft: JobRunDraft,
      attempt: number,
    ) => { alreadyApplied: true } | { alreadyApplied: false; nextDraft: JobRunDraft };
  }): Promise<JobDto> {
    const {
      requester,
      connectionId,
      target,
      jobId,
      runKey,
      draftId,
      requestId,
      commitMessage,
      allowReplayConflictRetry = false,
      transformDraft,
    } = params;
    const path = runFilePath(jobId, runKey);

    let casAttempt = 0;
    let replayConflictAttempt = 0;

    while (true) {
      const job = store.getJob(requester.id, connectionId, jobId);
      if (!job) throw new ApiFailure('NOT_FOUND');
      const run = store.getJobRun(connectionId, jobId, runKey);
      if (!run) throw new ApiFailure('NOT_FOUND');
      const draftIndex = run.drafts.findIndex((item) => item.id === draftId);
      if (draftIndex === -1) throw new ApiFailure('NOT_FOUND');

      const transformed = transformDraft(run, run.drafts[draftIndex]!, casAttempt);
      if (transformed.alreadyApplied) {
        return toJobDto(job, target);
      }

      const updatedDrafts = run.drafts.map((item, idx) =>
        idx === draftIndex ? transformed.nextDraft : item,
      );
      const outcome = nextRunOutcome(run.outcome, updatedDrafts);
      const runDoc = toRunYamlDocument(run, updatedDrafts, outcome);
      const bytes = serializeJobRunYaml(runDoc);
      const expectedBaseSha = store.getBranchSync(connectionId)?.syncedHeadSha ?? null;
      const baseRequestId = replayConflictAttempt === 0
        ? requestId
        : `${requestId}-replay-${replayConflictAttempt}`;
      const commitRequestId = casAttempt === 0 ? baseRequestId : `${baseRequestId}-cas-${casAttempt}`;

      try {
        const committed = await artifacts.commitArtifacts(requester, connectionId, {
          scopeId: jobId,
          namespace: 'jobs',
          requestId: commitRequestId,
          primaryPath: path,
          files: [
            {
              repositoryPath: path,
              displayName: `${runKey}.yaml`,
              mimeType: YAML_MIME_TYPE,
              bytes,
            },
          ],
          commitMessage,
          expectedBaseSha,
        });

        store.upsertJobRun(connectionId, committed.fileShas[path]!, runDoc);
        store.setBranchSync({
          connectionId,
          userId: requester.id,
          syncedHeadSha: committed.commitSha,
          lastSyncedAt: now(),
          syncErrorCode: null,
        });
        return toJobDto(store.getJob(requester.id, connectionId, jobId)!, target);
      } catch (error) {
        if (error instanceof ArtifactStaleHeadError) {
          if (casAttempt > 0) {
            throw new ApiFailure('JOB_CHANGED');
          }
          casAttempt += 1;
          const synced = await sync.syncConnection(requester, connectionId, { force: true });
          assertBranchWritable(synced.branch);
          continue;
        }
        if (
          allowReplayConflictRetry
          && error instanceof ApiFailure
          && (error.code === 'ATTACHMENT_CONFLICT' || error.code === 'REQUEST_ID_REUSED')
          && replayConflictAttempt < MAX_REPLAY_CONFLICT_RETRIES
        ) {
          replayConflictAttempt += 1;
          continue;
        }
        throw error;
      }
    }
  }

  return {
    async publishDraft(requester, connectionId, jobId, runKey, draftId, requestId) {
      const connection = await resolveGitHubConnection(requester, connectionId);
      const target: JobTargetRepository = {
        repositoryId: connection.repoId,
        targetRepo: connection.name,
      };

      const { branch } = await sync.syncConnection(requester, connectionId);
      assertBranchWritable(branch);

      const job = store.getJob(requester.id, connectionId, jobId);
      if (!job) throw new ApiFailure('NOT_FOUND');
      const run = store.getJobRun(connectionId, jobId, runKey);
      if (!run) throw new ApiFailure('NOT_FOUND');
      const draft = run.drafts.find((item) => item.id === draftId);
      if (!draft) throw new ApiFailure('NOT_FOUND');

      const fingerprint = jobDraftPublishFingerprint({ connectionId, jobId, runKey, draftId });
      const started = store.beginDraftPublish({
        userId: requester.id,
        connectionId,
        jobId,
        runKey,
        draftId,
        requestId,
        fingerprint,
      });

      if (started.state === 'pending') {
        throw new ApiFailure('ISSUE_UPDATE_PENDING');
      }
      if (started.state === 'uncertain') {
        throw new ApiFailure('ISSUE_UPDATE_UNCERTAIN');
      }
      if (started.state === 'failed') {
        throw new ApiFailure(started.code);
      }

      let publishedNumber: number;
      let publishedUrl: string;
      let confirmedAt: number;
      const isConfirmedReplay = started.state === 'confirmed';

      if (started.state === 'confirmed') {
        if (draft.status !== 'pending') {
          if (started.matchedBy === 'request') {
            return toJobDto(job, target);
          }
          throw new ApiFailure('JOB_DRAFT_ALREADY_RESOLVED');
        }
        publishedNumber = started.issueNumber;
        publishedUrl = started.issueUrl;
        confirmedAt = started.confirmedAt;
      } else {
        if (draft.status !== 'pending') {
          store.failDraftPublish(started.id, 'JOB_DRAFT_ALREADY_RESOLVED');
          throw new ApiFailure('JOB_DRAFT_ALREADY_RESOLVED');
        }

        const title = neutralizeGitHubText(redactForbiddenSecrets(draft.title).text).trim();
        const body = neutralizeGitHubText(redactForbiddenSecrets(draft.body).text).trim();
        const labels = [...draft.labels];

        try {
          const created = await createIssue(requester, connectionId, { title, body, labels });
          publishedNumber = created.number;
          publishedUrl = created.url;
        } catch (error) {
          const code = error instanceof ApiFailure ? error.code : 'PROVIDER_ERROR';
          if (error instanceof ApiFailure && DEFINITE_CREATE_REFUSALS.has(code)) {
            store.failDraftPublish(started.id, code);
          } else {
            store.uncertainDraftPublish(started.id, code);
          }
          throw error;
        }

        confirmedAt = store.confirmDraftPublish(started.id, publishedNumber, publishedUrl);
      }

      const publishedAt = new Date(confirmedAt).toISOString();
      return commitRunUpdateWithCasRetry({
        requester,
        connectionId,
        target,
        jobId,
        runKey,
        draftId,
        requestId,
        commitMessage: `Publish draft ${draftId} for job ${jobId} run ${runKey}`,
        allowReplayConflictRetry: isConfirmedReplay,
        transformDraft(_currentRun, currentDraft) {
          if (currentDraft.status === 'published' && currentDraft.publishedNumber === publishedNumber) {
            return { alreadyApplied: true };
          }
          return {
            alreadyApplied: false,
            nextDraft: {
              ...currentDraft,
              status: 'published',
              publishedAt,
              publishedUrl,
              publishedNumber,
            },
          };
        },
      });
    },

    async discardDraft(requester, connectionId, jobId, runKey, draftId, requestId) {
      const connection = await resolveGitHubConnection(requester, connectionId);
      const target: JobTargetRepository = {
        repositoryId: connection.repoId,
        targetRepo: connection.name,
      };
      const fingerprint = jobDraftPublishFingerprint({ connectionId, jobId, runKey, draftId });
      const cacheKey = `${requester.id}\0${connectionId}\0${requestId}`;
      const existing = discardCache.get(cacheKey);
      if (existing) {
        if (existing.fingerprint !== fingerprint) {
          throw new ApiFailure('REQUEST_ID_REUSED');
        }
        if (existing.promise) {
          return existing.promise;
        }
      }

      if (!existing && discardCache.size >= MAX_DISCARD_IDEMPOTENCY_ENTRIES) {
        discardCache.delete(discardCache.keys().next().value!);
      }

      const entry: DiscardIdempotencyEntry = existing ?? { fingerprint, promise: undefined };
      const promise = (async () => {
        const { branch } = await sync.syncConnection(requester, connectionId);
        assertBranchWritable(branch);

        return commitRunUpdateWithCasRetry({
          requester,
          connectionId,
          target,
          jobId,
          runKey,
          draftId,
          requestId,
          commitMessage: `Discard draft ${draftId} for job ${jobId} run ${runKey}`,
          transformDraft(_currentRun, currentDraft) {
            if (currentDraft.status !== 'pending') {
              throw new ApiFailure('JOB_DRAFT_ALREADY_RESOLVED');
            }
            return {
              alreadyApplied: false,
              nextDraft: {
                ...currentDraft,
                status: 'discarded',
              },
            };
          },
        });
      })();

      entry.promise = promise;
      discardCache.set(cacheKey, entry);
      try {
        return await promise;
      } catch (error) {
        if (entry.promise === promise) {
          entry.promise = undefined;
        }
        throw error;
      }
    },
  };
}
