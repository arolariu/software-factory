import { createHash } from 'node:crypto';
import type { Requester } from '../../../shared/core/types.js';
import type { ArtifactBranchStatus } from '../../../shared/slices/artifacts/schemas.js';
import { parseCron, validateTimezone } from '../../../shared/slices/jobs/cron.js';
import type {
  JobDto,
  JobExecutionDto,
  JobInstructionVersionDto,
} from '../../../shared/slices/jobs/schemas.js';
import {
  containsForbiddenSecret,
  JOB_INSTRUCTIONS_MAX_BYTES,
  jobIdPattern,
  serializeJobVersionYaml,
  serializeJobYaml,
  type JobContractDocument,
  type JobVersionYamlDocument,
  type JobYamlDocument,
} from '../../../shared/slices/jobs/yaml-schema.js';
import { ApiFailure } from '../../core/http/problems.js';
import {
  ArtifactStaleHeadError,
  type ArtifactGitHubService,
  type CommitArtifactsInput,
} from '../artifacts/module.js';
import { MAX_IDEMPOTENCY_ENTRIES, YAML_MIME_TYPE } from './constants.js';
import type {
  HydratedJobRecord,
  HydratedJobRun,
  HydratedJobVersion,
  JobConnectionInfo,
  JobCrudService,
  JobStore,
  JobSyncService,
  JobTargetRepository,
} from './types.js';

export type { JobCrudService, JobTargetRepository };

/** Dependencies required to construct {@link createJobCrudService}. */
export interface JobCrudDependencies {
  artifacts: Pick<ArtifactGitHubService, 'commitArtifacts' | 'getBranchStatus' | 'checkJobCreation' | 'hasArtifactWrite'>;
  store: Pick<
    JobStore,
    | 'getBranchSync'
    | 'setBranchSync'
    | 'upsertJobRecord'
    | 'upsertJobVersion'
    | 'getJob'
    | 'hasJobSlug'
  >;
  sync: Pick<JobSyncService, 'syncConnection'>;
  getConnection(
    requester: Requester,
    connectionId: string,
  ): JobConnectionInfo | undefined | Promise<JobConnectionInfo | undefined>;
  now?: () => number;
}

const jobIdRegex = new RegExp(jobIdPattern);
const controlCharRegex = /[\u0000-\u001f\u007f]/;

/** Normalizes a human-readable job name into a valid `1..63` lowercase slug. */
export function slugifyJobName(name: string): string {
  return name
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, '-')
    .replace(/-+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 63)
    .replace(/-+$/gu, '');
}

/** Projects a hydrated SQLite `job_versions` row into a wire {@link JobInstructionVersionDto}. */
export function toJobVersionDto(version: HydratedJobVersion): JobInstructionVersionDto {
  return {
    version: version.version,
    savedAt: version.savedAt,
    note: version.note,
    contractSnapshot: version.contractSnapshot,
    instructions: version.instructions,
  };
}

/** Projects a hydrated SQLite `job_runs` row into a wire {@link JobExecutionDto}. */
export function toJobExecutionDto(run: HydratedJobRun): JobExecutionDto {
  return {
    runKey: run.runKey,
    number: run.runNumber,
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
    outcome: run.outcome,
    summary: run.summary,
    errorDetail: run.errorDetail,
    externalRef: run.externalRef,
    inputSnapshot: run.inputSnapshot,
    output: run.output,
    drafts: run.drafts,
  };
}

/** Projects a non-deleted hydrated SQLite `HydratedJobRecord` into a wire {@link JobDto}. */
export function toJobDto(record: HydratedJobRecord, target: JobTargetRepository): JobDto {
  if (record.status === 'deleted') {
    throw new ApiFailure('NOT_FOUND');
  }
  return {
    id: record.jobId,
    connectionId: record.connectionId,
    repositoryId: target.repositoryId,
    targetRepo: target.targetRepo,
    name: record.name,
    description: record.description,
    status: record.status,
    currentVersion: record.currentVersion,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    contract: record.contract,
    versions: record.versions.map(toJobVersionDto),
    executions: record.runs.map(toJobExecutionDto),
    ...(record.lastScheduleProblem !== undefined
      ? { lastScheduleProblem: record.lastScheduleProblem }
      : {}),
  };
}

function assertNoForbiddenSecret(field: string, value: string | readonly string[]): void {
  const values = typeof value === 'string' ? [value] : value;
  if (values.some(containsForbiddenSecret)) {
    throw new ApiFailure('INVALID_REQUEST', undefined, [{ field, code: 'FORBIDDEN_SECRET' }]);
  }
}

function validateContract(contract: JobContractDocument): JobContractDocument {
  const cron = contract.cron.trim();
  if (!parseCron(cron)) {
    throw new ApiFailure('INVALID_REQUEST', undefined, [{ field: 'contract.cron', code: 'INVALID_CRON' }]);
  }
  const timezone = contract.timezone.trim();
  if (!validateTimezone(timezone)) {
    throw new ApiFailure('INVALID_REQUEST', undefined, [{ field: 'contract.timezone', code: 'INVALID_TIMEZONE' }]);
  }
  const targetBranch = contract.targetBranch.trim();
  if (targetBranch.length === 0 || targetBranch.length > 255 || controlCharRegex.test(targetBranch)) {
    throw new ApiFailure('INVALID_REQUEST', undefined, [
      { field: 'contract.targetBranch', code: 'INVALID_TARGET_BRANCH' },
    ]);
  }
  const model = contract.model.trim();
  if (model.length > 128 || controlCharRegex.test(model)) {
    throw new ApiFailure('INVALID_REQUEST', undefined, [{ field: 'contract.model', code: 'INVALID_MODEL' }]);
  }

  assertNoForbiddenSecret('contract.targetBranch', targetBranch);
  assertNoForbiddenSecret('contract.model', model);
  assertNoForbiddenSecret('contract.skills', contract.skills);
  assertNoForbiddenSecret('contract.mcpServers', contract.mcpServers);

  if (contract.skills.length > 0 || contract.mcpServers.length > 0) {
    throw new ApiFailure('INVALID_REQUEST', undefined, [
      { field: contract.skills.length ? 'contract.skills' : 'contract.mcpServers', code: 'UNSUPPORTED_SELECTION' },
    ]);
  }

  return {
    cron,
    timezone,
    targetBranch,
    model,
    reasoningEffort: contract.reasoningEffort,
    runtime: contract.runtime,
    skills: [],
    mcpServers: [],
    outputPolicy: contract.outputPolicy,
  };
}

function validateInstructions(instructions: string): string {
  if (instructions.trim().length === 0 || Buffer.byteLength(instructions, 'utf8') > JOB_INSTRUCTIONS_MAX_BYTES) {
    throw new ApiFailure('INVALID_REQUEST', undefined, [
      { field: 'instructions', code: 'INVALID_INSTRUCTIONS' },
    ]);
  }
  assertNoForbiddenSecret('instructions', instructions);
  return instructions;
}

function assertBranchWritable(branch: ArtifactBranchStatus | null): void {
  if (!branch) return;
  if (branch.state === 'drifted') throw new ApiFailure('ARTIFACT_BRANCH_DRIFTED');
  if (branch.state === 'unavailable') throw new ApiFailure('CAPABILITY_UNAVAILABLE');
  if (branch.state === 'needs_recovery') throw new ApiFailure('ARTIFACT_BRANCH_NEEDS_RECOVERY');
}

function serializeJobOrFail(doc: JobYamlDocument): Buffer {
  try {
    return serializeJobYaml(doc);
  } catch {
    throw new ApiFailure('INVALID_REQUEST');
  }
}

function serializeVersionOrFail(doc: JobVersionYamlDocument): Buffer {
  try {
    return serializeJobVersionYaml(doc);
  } catch {
    throw new ApiFailure('INVALID_REQUEST');
  }
}

function requestFingerprint(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

const jobFilePath = (jobId: string) => `jobs/${jobId}/job.yaml`;
const versionFilePath = (jobId: string, version: number) => `jobs/${jobId}/versions/v${version}.yaml`;

interface IdempotencyEntry {
  fingerprint: string;
  timestampIso: string;
  creation: string | undefined;
  checkedHead?: string;
  promise: Promise<unknown> | undefined;
}

/**
 * Creates the CAS-verified CRUD service writing `job.yaml` and `versions/vN.yaml` artifacts onto
 * the orphan artifact branch and updating the local SQLite projection.
 */
export function createJobCrudService(deps: JobCrudDependencies): JobCrudService {
  const { artifacts, store, sync, getConnection } = deps;
  const now = deps.now ?? Date.now;
  const idempotencyCache = new Map<string, IdempotencyEntry>();
  const requestKey = (requester: Requester, connectionId: string, requestId: string) =>
    `${requester.id}\0${connectionId}\0${requestId}`;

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

  async function ensureSyncedForWrite(requester: Requester, connectionId: string): Promise<void> {
    const existingSync = store.getBranchSync(connectionId);
    if (!existingSync || existingSync.syncedHeadSha === null) {
      const { branch } = await sync.syncConnection(requester, connectionId);
      assertBranchWritable(branch);
      return;
    }
    assertBranchWritable(artifacts.getBranchStatus(requester, connectionId));
  }

  async function withIdempotency<T>(
    requester: Requester,
    connectionId: string,
    requestId: string,
    fingerprint: string,
    operation: (timestampIso: string) => Promise<T>,
    creation?: string,
  ): Promise<T> {
    const key = requestKey(requester, connectionId, requestId);
    const existing = idempotencyCache.get(key);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw new ApiFailure('REQUEST_ID_REUSED');
      }
      if (existing.promise) {
        return existing.promise as Promise<T>;
      }
    }

    const timestampIso = existing?.timestampIso ?? new Date(now()).toISOString();
    if (!existing && idempotencyCache.size >= MAX_IDEMPOTENCY_ENTRIES) {
      idempotencyCache.delete(idempotencyCache.keys().next().value!);
    }

    const entry: IdempotencyEntry = existing ?? { fingerprint, timestampIso, creation, promise: undefined };
    const promise = operation(timestampIso);
    entry.promise = promise;
    idempotencyCache.set(key, entry);
    try {
      return await promise;
    } catch (error) {
      if (entry.promise === promise) {
        entry.promise = undefined;
      }
      throw error;
    }
  }

  async function commitWithCasRetry<T>(
    requester: Requester,
    connectionId: string,
    prepare: (attempt: number) => {
      commitInput: Omit<CommitArtifactsInput, 'expectedBaseSha'>;
      applyProjection: (commitSha: string, fileShas: Record<string, string>) => T;
    },
    checkedHead?: string,
  ): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const expectedBaseSha = store.getBranchSync(connectionId)?.syncedHeadSha ?? null;
      if (checkedHead !== undefined && checkedHead !== expectedBaseSha) throw new ApiFailure('JOB_CHANGED');
      const { commitInput, applyProjection } = prepare(attempt);

      try {
        const committed = await artifacts.commitArtifacts(requester, connectionId, {
          ...commitInput,
          expectedBaseSha,
        });
        const result = applyProjection(committed.commitSha, committed.fileShas);
        store.setBranchSync({
          connectionId,
          userId: requester.id,
          syncedHeadSha: committed.commitSha,
          lastSyncedAt: now(),
          syncErrorCode: null,
        });
        return result;
      } catch (error) {
        if (!(error instanceof ArtifactStaleHeadError)) {
          throw error;
        }
        if (checkedHead !== undefined || attempt > 0) {
          throw new ApiFailure('JOB_CHANGED');
        }
        const synced = await sync.syncConnection(requester, connectionId, { force: true });
        assertBranchWritable(synced.branch);
        if (!synced.branch || synced.branch.state !== 'ready') {
          throw new ApiFailure('ARTIFACT_BRANCH_NEEDS_RECOVERY');
        }
      }
    }

    /* c8 ignore next */
    throw new ApiFailure('JOB_CHANGED');
  }

  function createJobEditLoader(
    requester: Requester,
    connectionId: string,
    jobId: string,
  ): (attempt: number) => HydratedJobRecord {
    let initialBlobSha: string | null = null;

    return (attempt: number) => {
      if (!jobIdRegex.test(jobId)) {
        throw new ApiFailure('NOT_FOUND');
      }
      const existing = store.getJob(requester.id, connectionId, jobId);
      if (!existing) {
        if (attempt > 0 && store.hasJobSlug(connectionId, jobId)) {
          throw new ApiFailure('JOB_CHANGED');
        }
        throw new ApiFailure('NOT_FOUND');
      }
      if (attempt === 0) {
        initialBlobSha = existing.blobSha;
      } else if (existing.blobSha !== initialBlobSha) {
        throw new ApiFailure('JOB_CHANGED');
      }
      return existing;
    };
  }

  return {
    async checkCreation(requester, connectionId, jobId, requestId, headSha) {
      if (store.hasJobSlug(connectionId, jobId)) return 'closed';
      const entry = idempotencyCache.get(requestKey(requester, connectionId, requestId));
      if (entry && (entry.creation !== jobId || entry.promise)) return 'unconfirmed';
      const result = await artifacts.checkJobCreation(requester, connectionId, jobId, requestId, headSha);
      // A reserved write requires the original timestamp and request fingerprint.
      if (result === 'reserved' && !entry) return 'closed';
      if (result !== 'missing' && result !== 'reserved') return result;
      if (entry) entry.checkedHead = headSha;
      return 'retryable';
    },

    async createJob(requester, connectionId, input, checkedHead) {
      const connection = await resolveGitHubConnection(requester, connectionId);
      const name = input.name.trim();
      if (name.length === 0 || name.length > 128 || controlCharRegex.test(name)) {
        throw new ApiFailure('INVALID_REQUEST', undefined, [{ field: 'name', code: 'INVALID_NAME' }]);
      }
      const jobId = slugifyJobName(name);
      if (!jobIdRegex.test(jobId)) {
        throw new ApiFailure('INVALID_REQUEST', undefined, [{ field: 'name', code: 'INVALID_SLUG' }]);
      }
      assertNoForbiddenSecret('name', name);
      assertNoForbiddenSecret('description', input.description);
      const versionNote = input.versionNote ?? 'Initial version';
      assertNoForbiddenSecret('versionNote', versionNote);

      const contract = validateContract(input.contract);
      const instructions = validateInstructions(input.instructions);

      const prior = idempotencyCache.get(requestKey(requester, connectionId, input.requestId));
      // A cold cache is not proof of a new request. Never regenerate a reserved creation's YAML.
      if (!prior && artifacts.hasArtifactWrite(requester, connectionId, jobId, input.requestId)) {
        throw new ApiFailure('REQUEST_ID_REUSED');
      }
      if (checkedHead && prior?.checkedHead && checkedHead !== prior.checkedHead) throw new ApiFailure('JOB_CHANGED');

      const fingerprint = requestFingerprint({
        op: 'createJob',
        connectionId,
        jobId,
        name,
        description: input.description,
        contract,
        instructions,
        versionNote,
      });

      return withIdempotency(requester, connectionId, input.requestId, fingerprint, async (timestampIso) => {
        await ensureSyncedForWrite(requester, connectionId);
        const target: JobTargetRepository = { repositoryId: connection.repoId, targetRepo: connection.name };

        return commitWithCasRetry(requester, connectionId, () => {
          if (store.hasJobSlug(connectionId, jobId)) {
            throw new ApiFailure('JOB_NAME_TAKEN');
          }

          const jobDoc: JobYamlDocument = {
            schemaVersion: 1,
            kind: 'software-factory-job',
            id: jobId,
            name,
            description: input.description,
            status: 'active',
            currentVersion: 1,
            createdAt: timestampIso,
            updatedAt: timestampIso,
            deletedAt: null,
            contract,
          };
          const versionDoc: JobVersionYamlDocument = {
            schemaVersion: 1,
            kind: 'software-factory-job-version',
            jobId,
            version: 1,
            savedAt: timestampIso,
            note: versionNote,
            contractSnapshot: contract,
            instructions,
          };

          const v1Path = versionFilePath(jobId, 1);
          const jPath = jobFilePath(jobId);
          const v1Bytes = serializeVersionOrFail(versionDoc);
          const jobBytes = serializeJobOrFail(jobDoc);

          return {
            commitInput: {
              scopeId: jobId,
              namespace: 'jobs',
              requestId: input.requestId,
              primaryPath: jPath,
              files: [
                { repositoryPath: v1Path, displayName: 'v1.yaml', mimeType: YAML_MIME_TYPE, bytes: v1Bytes },
                { repositoryPath: jPath, displayName: 'job.yaml', mimeType: YAML_MIME_TYPE, bytes: jobBytes },
              ],
              commitMessage: `Create job ${jobId} (v1)`,
            },
            applyProjection(_commitSha, fileShas) {
              store.upsertJobRecord(connectionId, requester.id, fileShas[jPath]!, jobDoc);
              store.upsertJobVersion(connectionId, fileShas[v1Path]!, versionDoc);
              return toJobDto(store.getJob(requester.id, connectionId, jobId)!, target);
            },
          };
        }, checkedHead ?? prior?.checkedHead);
      }, jobId);
    },

    async updateContract(requester, connectionId, jobId, input) {
      const connection = await resolveGitHubConnection(requester, connectionId);
      const contract = validateContract(input.contract);
      const fingerprint = requestFingerprint({
        op: 'updateContract',
        connectionId,
        jobId,
        expectedUpdatedAt: input.expectedUpdatedAt,
        contract,
      });

      return withIdempotency(requester, connectionId, input.requestId, fingerprint, async (timestampIso) => {
        await ensureSyncedForWrite(requester, connectionId);
        const target: JobTargetRepository = { repositoryId: connection.repoId, targetRepo: connection.name };
        const loadJobForEdit = createJobEditLoader(requester, connectionId, jobId);

        return commitWithCasRetry(requester, connectionId, (attempt) => {
          const existing = loadJobForEdit(attempt);
          if (existing.updatedAt !== input.expectedUpdatedAt) {
            throw new ApiFailure('JOB_CHANGED');
          }

          const updatedJobDoc: JobYamlDocument = {
            schemaVersion: 1,
            kind: 'software-factory-job',
            id: existing.jobId,
            name: existing.name,
            description: existing.description,
            status: existing.status,
            currentVersion: existing.currentVersion,
            createdAt: existing.createdAt,
            updatedAt: timestampIso,
            deletedAt: null,
            contract,
          };
          const jPath = jobFilePath(jobId);
          const jobBytes = serializeJobOrFail(updatedJobDoc);

          return {
            commitInput: {
              scopeId: jobId,
              namespace: 'jobs',
              requestId: input.requestId,
              primaryPath: jPath,
              files: [
                { repositoryPath: jPath, displayName: 'job.yaml', mimeType: YAML_MIME_TYPE, bytes: jobBytes },
              ],
              commitMessage: `Update job ${jobId} contract`,
            },
            applyProjection(_commitSha, fileShas) {
              store.upsertJobRecord(connectionId, requester.id, fileShas[jPath]!, updatedJobDoc);
              return toJobDto(store.getJob(requester.id, connectionId, jobId)!, target);
            },
          };
        });
      });
    },

    async saveVersion(requester, connectionId, jobId, input) {
      const connection = await resolveGitHubConnection(requester, connectionId);
      const instructions = validateInstructions(input.instructions);
      assertNoForbiddenSecret('note', input.note);
      const fingerprint = requestFingerprint({
        op: 'saveVersion',
        connectionId,
        jobId,
        expectedVersion: input.expectedVersion,
        note: input.note,
        instructions,
      });

      return withIdempotency(requester, connectionId, input.requestId, fingerprint, async (timestampIso) => {
        await ensureSyncedForWrite(requester, connectionId);
        const target: JobTargetRepository = { repositoryId: connection.repoId, targetRepo: connection.name };
        const loadJobForEdit = createJobEditLoader(requester, connectionId, jobId);

        return commitWithCasRetry(requester, connectionId, (attempt) => {
          const existing = loadJobForEdit(attempt);
          if (existing.currentVersion !== input.expectedVersion) {
            throw new ApiFailure('JOB_CHANGED');
          }

          const nextVersion = existing.currentVersion + 1;
          const versionDoc: JobVersionYamlDocument = {
            schemaVersion: 1,
            kind: 'software-factory-job-version',
            jobId: existing.jobId,
            version: nextVersion,
            savedAt: timestampIso,
            note: input.note,
            contractSnapshot: existing.contract,
            instructions,
          };
          const updatedJobDoc: JobYamlDocument = {
            schemaVersion: 1,
            kind: 'software-factory-job',
            id: existing.jobId,
            name: existing.name,
            description: existing.description,
            status: existing.status,
            currentVersion: nextVersion,
            createdAt: existing.createdAt,
            updatedAt: timestampIso,
            deletedAt: null,
            contract: existing.contract,
          };

          const vPath = versionFilePath(jobId, nextVersion);
          const jPath = jobFilePath(jobId);
          const versionBytes = serializeVersionOrFail(versionDoc);
          const jobBytes = serializeJobOrFail(updatedJobDoc);

          return {
            commitInput: {
              scopeId: jobId,
              namespace: 'jobs',
              requestId: input.requestId,
              primaryPath: jPath,
              files: [
                {
                  repositoryPath: vPath,
                  displayName: `v${nextVersion}.yaml`,
                  mimeType: YAML_MIME_TYPE,
                  bytes: versionBytes,
                },
                { repositoryPath: jPath, displayName: 'job.yaml', mimeType: YAML_MIME_TYPE, bytes: jobBytes },
              ],
              commitMessage: `Save job ${jobId} version v${nextVersion}`,
            },
            applyProjection(_commitSha, fileShas) {
              store.upsertJobVersion(connectionId, fileShas[vPath]!, versionDoc);
              store.upsertJobRecord(connectionId, requester.id, fileShas[jPath]!, updatedJobDoc);
              return toJobDto(store.getJob(requester.id, connectionId, jobId)!, target);
            },
          };
        });
      });
    },

    async setStatus(requester, connectionId, jobId, input) {
      const connection = await resolveGitHubConnection(requester, connectionId);
      if (input.status !== 'active' && input.status !== 'paused') {
        throw new ApiFailure('INVALID_REQUEST', undefined, [{ field: 'status', code: 'INVALID_STATUS' }]);
      }
      const nextStatus: 'active' | 'paused' = input.status;
      const fingerprint = requestFingerprint({
        op: 'setStatus',
        connectionId,
        jobId,
        expectedUpdatedAt: input.expectedUpdatedAt,
        status: nextStatus,
      });

      return withIdempotency(requester, connectionId, input.requestId, fingerprint, async (timestampIso) => {
        await ensureSyncedForWrite(requester, connectionId);
        const target: JobTargetRepository = { repositoryId: connection.repoId, targetRepo: connection.name };
        const loadJobForEdit = createJobEditLoader(requester, connectionId, jobId);

        return commitWithCasRetry(requester, connectionId, (attempt) => {
          const existing = loadJobForEdit(attempt);
          if (existing.updatedAt !== input.expectedUpdatedAt) {
            throw new ApiFailure('JOB_CHANGED');
          }

          const updatedJobDoc: JobYamlDocument = {
            schemaVersion: 1,
            kind: 'software-factory-job',
            id: existing.jobId,
            name: existing.name,
            description: existing.description,
            status: nextStatus,
            currentVersion: existing.currentVersion,
            createdAt: existing.createdAt,
            updatedAt: timestampIso,
            deletedAt: null,
            contract: existing.contract,
          };

          const jPath = jobFilePath(jobId);
          const jobBytes = serializeJobOrFail(updatedJobDoc);

          return {
            commitInput: {
              scopeId: jobId,
              namespace: 'jobs',
              requestId: input.requestId,
              primaryPath: jPath,
              files: [
                { repositoryPath: jPath, displayName: 'job.yaml', mimeType: YAML_MIME_TYPE, bytes: jobBytes },
              ],
              commitMessage: `Set job ${jobId} status to ${nextStatus}`,
            },
            applyProjection(_commitSha, fileShas) {
              store.upsertJobRecord(connectionId, requester.id, fileShas[jPath]!, updatedJobDoc);
              return toJobDto(store.getJob(requester.id, connectionId, jobId)!, target);
            },
          };
        });
      });
    },

    async deleteJob(requester, connectionId, jobId, input) {
      await resolveGitHubConnection(requester, connectionId);
      const fingerprint = requestFingerprint({
        op: 'deleteJob',
        connectionId,
        jobId,
        expectedUpdatedAt: input.expectedUpdatedAt,
      });

      return withIdempotency(requester, connectionId, input.requestId, fingerprint, async (timestampIso) => {
        await ensureSyncedForWrite(requester, connectionId);
        const loadJobForEdit = createJobEditLoader(requester, connectionId, jobId);

        return commitWithCasRetry(requester, connectionId, (attempt) => {
          const existing = loadJobForEdit(attempt);
          if (existing.updatedAt !== input.expectedUpdatedAt) {
            throw new ApiFailure('JOB_CHANGED');
          }

          const deletedJobDoc: JobYamlDocument = {
            schemaVersion: 1,
            kind: 'software-factory-job',
            id: existing.jobId,
            name: existing.name,
            description: existing.description,
            status: 'deleted',
            currentVersion: existing.currentVersion,
            createdAt: existing.createdAt,
            updatedAt: timestampIso,
            deletedAt: timestampIso,
            contract: existing.contract,
          };

          const jPath = jobFilePath(jobId);
          const jobBytes = serializeJobOrFail(deletedJobDoc);

          return {
            commitInput: {
              scopeId: jobId,
              namespace: 'jobs',
              requestId: input.requestId,
              primaryPath: jPath,
              files: [
                { repositoryPath: jPath, displayName: 'job.yaml', mimeType: YAML_MIME_TYPE, bytes: jobBytes },
              ],
              commitMessage: `Delete job ${jobId}`,
            },
            applyProjection(_commitSha, fileShas) {
              store.upsertJobRecord(connectionId, requester.id, fileShas[jPath]!, deletedJobDoc);
              return { deleted: true as const };
            },
          };
        });
      });
    },
  };
}
