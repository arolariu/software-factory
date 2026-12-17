import { createHash } from 'node:crypto';
import type { Requester } from '../../../shared/core/types.js';
import type { ArtifactBranchStatus } from '../../../shared/slices/artifacts/schemas.js';
import type { JobDto } from '../../../shared/slices/jobs/schemas.js';
import {
  redactForbiddenSecrets,
  serializeJobRunYaml,
  type JobRunDraft,
  type JobRunYamlDocument,
} from '../../../shared/slices/jobs/yaml-schema.js';
import { ApiFailure } from '../../core/http/problems.js';
import { domainOperation } from '../../core/telemetry/domain.js';
import { neutralizeGitHubText } from '../runs/instructions/shared-instructions.js';
import {
  ArtifactStaleHeadError,
  type ArtifactGitHubService,
} from '../artifacts/module.js';
import {
  DEFINITE_DRAFT_CREATE_REFUSALS,
  DRAFT_PUBLISH_LEASE_MS,
  MARKER_DISCOVERY_WINDOW_MS,
  MAX_DISCARD_IDEMPOTENCY_ENTRIES,
  MAX_REPLAY_CONFLICT_RETRIES,
  YAML_MIME_TYPE,
} from './constants.js';
import { toJobDto } from './crud.js';
import { jobDraftPublishFingerprint } from './store/store.js';
import type {
  HydratedJobRun,
  JobConnectionInfo,
  JobStore,
  JobSyncService,
  JobTargetRepository,
} from './types.js';

/** Sanitized GitHub issue payload created when publishing a staged job draft. */
export interface CreatePublishedDraftIssueInput {
  title: string;
  body: string;
  labels: string[];
}

/** GitHub issue coordinates returned after publishing a staged job draft. */
export interface PublishedDraftIssueResult {
  number: number;
  url: string;
}

/** Dependencies required to construct {@link createJobDraftPublisher}. */
export interface JobDraftPublisherDeps {
  artifacts: Pick<ArtifactGitHubService, 'commitArtifacts' | 'getBranchStatus'>;
  store: Pick<
    JobStore,
    | 'instanceId'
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
  findIssueByMarker?: (
    requester: Requester,
    connectionId: string,
    marker: string,
    sinceIso: string,
  ) => Promise<PublishedDraftIssueResult | null>;
  now?: () => number;
}

/** Effect-ledger-backed service publishing or discarding staged job drafts. */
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

/** Formats the hidden HTML comment marker appended to published draft issues for crash reconciliation. */
export function draftPublishMarker(jobId: string, runKey: string, draftId: string): string {
  return `<!-- software-factory:job-draft:${jobId}:${runKey}:${draftId} -->`;
}

const runFilePath = (jobId: string, runKey: string) => `jobs/${jobId}/runs/${runKey}.yaml`;

function deriveCommitRequestId(base: string, suffix: string): string {
  const combined = `${base}${suffix}`;
  if (combined.length <= 128) return combined;
  const hash = createHash('sha256').update(combined).digest('hex').slice(0, 16);
  return `${base.slice(0, 128 - hash.length - 1)}-${hash}`;
}

function isPublishClaimActive(draft: JobRunDraft, currentMs: number): boolean {
  if (draft.status !== 'publishing' || !draft.publishClaimExpiresAt) {
    return false;
  }
  const expiresMs = Date.parse(draft.publishClaimExpiresAt);
  return Number.isFinite(expiresMs) && expiresMs > currentMs;
}

function withoutPublishClaim(draft: JobRunDraft): JobRunDraft {
  const { publishClaimedBy: _by, publishClaimExpiresAt: _exp, ...rest } = draft;
  return rest;
}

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
  if (
    currentOutcome === 'needs_decision'
    && !drafts.some((draft) => draft.status === 'pending' || draft.status === 'publishing')
  ) {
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

/**
 * Creates the staged-draft publication and discard coordinator enforcing cross-instance leases,
 * effect-ledger reservation/reconciliation, and GitHub text neutralization.
 */
export function createJobDraftPublisher(deps: JobDraftPublisherDeps): JobDraftPublisher {
  const { artifacts, store, sync, getConnection, createIssue, findIssueByMarker } = deps;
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
      const baseRequestId =
        replayConflictAttempt === 0
          ? requestId
          : deriveCommitRequestId(requestId, `-replay-${replayConflictAttempt}`);
      const commitRequestId =
        casAttempt === 0
          ? baseRequestId
          : deriveCommitRequestId(baseRequestId, `-cas-${casAttempt}`);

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

  async function bestEffortReleaseClaim(params: {
    requester: Requester;
    connectionId: string;
    target: JobTargetRepository;
    jobId: string;
    runKey: string;
    draftId: string;
    requestId: string;
    instanceId: string;
  }): Promise<void> {
    try {
      await commitRunUpdateWithCasRetry({
        ...params,
        commitMessage: `Release draft ${params.draftId} claim for job ${params.jobId} run ${params.runKey}`,
        transformDraft(_currentRun, currentDraft) {
          if (currentDraft.status !== 'publishing' || currentDraft.publishClaimedBy !== params.instanceId) {
            return { alreadyApplied: true };
          }
          return {
            alreadyApplied: false,
            nextDraft: {
              ...withoutPublishClaim(currentDraft),
              status: 'pending',
            },
          };
        },
      });
    } catch {
      // Best-effort release: original refusal error takes precedence;
      // retry or lease expiry will reconcile via marker if the claim remains.
    }
  }

  return {
    async publishDraft(requester, connectionId, jobId, runKey, draftId, requestId) {
      return domainOperation(
        'job.draft_publish',
        {
          'connection.id': connectionId,
          'job.id': jobId,
          'execution.id': runKey,
          'draft.id': draftId,
          'request.id': requestId,
        },
        async () => {
          const connection = await resolveGitHubConnection(requester, connectionId);
          const target: JobTargetRepository = {
            repositoryId: connection.repoId,
            targetRepo: connection.name,
          };

          const { branch } = await sync.syncConnection(requester, connectionId, { force: true });
          assertBranchWritable(branch);

          const job = store.getJob(requester.id, connectionId, jobId);
          if (!job) throw new ApiFailure('NOT_FOUND');
          const run = store.getJobRun(connectionId, jobId, runKey);
          if (!run) throw new ApiFailure('NOT_FOUND');
          const draft = run.drafts.find((item) => item.id === draftId);
          if (!draft) throw new ApiFailure('NOT_FOUND');

          const instanceId = store.instanceId();
          if (
            draft.status === 'publishing'
            && draft.publishClaimedBy !== instanceId
            && isPublishClaimActive(draft, now())
          ) {
            throw new ApiFailure('ISSUE_UPDATE_PENDING');
          }

          const fingerprint = jobDraftPublishFingerprint({ connectionId, jobId, runKey, draftId });
          let started = store.beginDraftPublish({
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
          if (started.state === 'failed') {
            throw new ApiFailure(started.code);
          }

          if (draft.status === 'published' || draft.status === 'discarded') {
            if (started.state === 'confirmed') {
              if (started.matchedBy === 'request') {
                return toJobDto(job, target);
              }
              throw new ApiFailure('JOB_DRAFT_ALREADY_RESOLVED');
            }
            if (
              started.state === 'uncertain'
              && draft.status === 'published'
              && draft.publishedNumber !== null
              && draft.publishedUrl !== null
            ) {
              store.confirmDraftPublish(started.id, draft.publishedNumber, draft.publishedUrl);
              if (started.matchedBy === 'request') {
                return toJobDto(job, target);
              }
              throw new ApiFailure('JOB_DRAFT_ALREADY_RESOLVED');
            }
            store.failDraftPublish(started.id, 'JOB_DRAFT_ALREADY_RESOLVED');
            throw new ApiFailure('JOB_DRAFT_ALREADY_RESOLVED');
          }

          const marker = draftPublishMarker(jobId, runKey, draftId);
          const sinceIso = new Date(
            Math.max(0, Date.parse(run.startedAt) - MARKER_DISCOVERY_WINDOW_MS),
          ).toISOString();

          let publishedNumber!: number;
          let publishedUrl!: string;
          let confirmedAt!: number;
          let allowReplayConflictRetry = false;

          if (started.state === 'confirmed') {
            allowReplayConflictRetry = true;
            publishedNumber = started.issueNumber;
            publishedUrl = started.issueUrl;
            confirmedAt = started.confirmedAt;
          } else {
            let reconciled: PublishedDraftIssueResult | null = null;
            const needsMarkerReconcile = started.state === 'uncertain' || draft.status === 'publishing';

            if (needsMarkerReconcile) {
              if (!findIssueByMarker) {
                if (started.state === 'perform') {
                  store.uncertainDraftPublish(started.id, 'ISSUE_UPDATE_UNCERTAIN');
                }
                throw new ApiFailure('ISSUE_UPDATE_UNCERTAIN');
              }

              try {
                reconciled = await findIssueByMarker(requester, connectionId, marker, sinceIso);
              } catch (error) {
                if (started.state === 'perform') {
                  store.uncertainDraftPublish(
                    started.id,
                    error instanceof ApiFailure ? error.code : 'PROVIDER_ERROR',
                  );
                }
                throw error;
              }

              if (reconciled !== null) {
                publishedNumber = reconciled.number;
                publishedUrl = reconciled.url;
                confirmedAt = store.confirmDraftPublish(started.id, publishedNumber, publishedUrl);
                allowReplayConflictRetry = true;
              } else if (started.state === 'uncertain') {
                store.failDraftPublish(started.id, 'PROVIDER_ERROR');
                const restarted = store.beginDraftPublish({
                  userId: requester.id,
                  connectionId,
                  jobId,
                  runKey,
                  draftId,
                  requestId,
                  fingerprint,
                  retryFailedRequest: true,
                });
                if (restarted.state !== 'perform') {
                  throw new ApiFailure('ISSUE_UPDATE_PENDING');
                }
                started = restarted;
              }
            }

            if (reconciled === null) {
              const claimExpiresAt = new Date(now() + DRAFT_PUBLISH_LEASE_MS).toISOString();
              try {
                await commitRunUpdateWithCasRetry({
                  requester,
                  connectionId,
                  target,
                  jobId,
                  runKey,
                  draftId,
                  requestId: deriveCommitRequestId(requestId, '-claim'),
                  commitMessage: `Claim draft ${draftId} for job ${jobId} run ${runKey}`,
                  transformDraft(_currentRun, currentDraft, attempt) {
                    if (currentDraft.status === 'published' || currentDraft.status === 'discarded') {
                      throw new ApiFailure('JOB_DRAFT_ALREADY_RESOLVED');
                    }
                    if (
                      currentDraft.status === 'publishing'
                      && currentDraft.publishClaimedBy !== instanceId
                      && (attempt > 0 || isPublishClaimActive(currentDraft, now()))
                    ) {
                      throw new ApiFailure('ISSUE_UPDATE_PENDING');
                    }
                    return {
                      alreadyApplied: false,
                      nextDraft: {
                        ...currentDraft,
                        status: 'publishing',
                        publishedAt: null,
                        publishedUrl: null,
                        publishedNumber: null,
                        publishClaimedBy: instanceId,
                        publishClaimExpiresAt: claimExpiresAt,
                      },
                    };
                  },
                });
              } catch (error) {
                const code = error instanceof ApiFailure ? error.code : 'PROVIDER_ERROR';
                store.failDraftPublish(started.id, code);
                throw error;
              }

              const title = neutralizeGitHubText(redactForbiddenSecrets(draft.title).text).trim();
              const neutralizedBody = neutralizeGitHubText(redactForbiddenSecrets(draft.body).text).trim();
              const body = neutralizedBody.length > 0 ? `${neutralizedBody}\n\n${marker}` : marker;
              const labels = [...draft.labels];

              try {
                const created = await createIssue(requester, connectionId, { title, body, labels });
                publishedNumber = created.number;
                publishedUrl = created.url;
              } catch (error) {
                const code = error instanceof ApiFailure ? error.code : 'PROVIDER_ERROR';
                if (error instanceof ApiFailure && DEFINITE_DRAFT_CREATE_REFUSALS.has(code)) {
                  store.failDraftPublish(started.id, code);
                  await bestEffortReleaseClaim({
                    requester,
                    connectionId,
                    target,
                    jobId,
                    runKey,
                    draftId,
                    requestId: deriveCommitRequestId(requestId, '-release'),
                    instanceId,
                  });
                } else {
                  store.uncertainDraftPublish(started.id, code);
                }
                throw error;
              }

              confirmedAt = store.confirmDraftPublish(started.id, publishedNumber, publishedUrl);
            }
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
            allowReplayConflictRetry,
            transformDraft(_currentRun, currentDraft) {
              if (currentDraft.status === 'published' && currentDraft.publishedNumber === publishedNumber) {
                return { alreadyApplied: true };
              }
              return {
                alreadyApplied: false,
                nextDraft: {
                  ...withoutPublishClaim(currentDraft),
                  status: 'published',
                  publishedAt,
                  publishedUrl,
                  publishedNumber,
                },
              };
            },
          });
        },
      );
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
        const { branch } = await sync.syncConnection(requester, connectionId, { force: true });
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
            if (currentDraft.status === 'publishing') {
              if (isPublishClaimActive(currentDraft, now())) {
                throw new ApiFailure('ISSUE_UPDATE_PENDING');
              }
            } else if (currentDraft.status !== 'pending') {
              throw new ApiFailure('JOB_DRAFT_ALREADY_RESOLVED');
            }
            return {
              alreadyApplied: false,
              nextDraft: {
                ...withoutPublishClaim(currentDraft),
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
