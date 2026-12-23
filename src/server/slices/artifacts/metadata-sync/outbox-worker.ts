import type { Requester } from '../../../../shared/core/types.js';
import { ATTACHMENT_MIME_TYPES } from '../../../../shared/slices/artifacts/constants.js';
import {
  getBranchMetadataSchemaArtifacts,
  parseBranchMetadataSchemaArtifact,
  parseRunBranchSnapshot,
  parseWorkItemBranchMetadata,
  RUN_SNAPSHOT_MAX_BYTES,
  WORK_ITEM_METADATA_MAX_BYTES,
  type RunBranchSnapshot,
  type WorkItemBranchMetadata,
} from '../../../../shared/slices/artifacts/branch-metadata.js';
import {
  ARTIFACT_MANIFEST_PATH,
  branchMetadataSchemaPaths,
} from '../../../../shared/slices/artifacts/manifest.js';
import type { RepositoryAccess } from '../../repositories/types.js';
import { ApiFailure } from '../../../core/http/problems.js';
import { logEvent } from '../../../core/telemetry/logger.js';
import type { FactoryInstanceStore } from '../../settings/module.js';
import { settledHead } from '../branch-store.js';
import {
  DEFAULT_DEVICE_FALLBACK_NAME,
  METADATA_BASE_BACKOFF_MS,
  METADATA_MANIFEST_RESERVE_BYTES,
  METADATA_MAX_BACKOFF_EXPONENT,
  METADATA_MAX_BACKOFF_MS,
  METADATA_MAX_BATCH_BYTES,
  METADATA_MAX_CONNECTIONS_PER_FLUSH,
  METADATA_MAX_FILES_V1,
  METADATA_MAX_FILES_V2,
} from '../constants.js';
import type {
  ArtifactGitHubService,
  FastForwardDelta,
  PutMetadataFile,
} from '../github/types.js';
import type {
  ArtifactBranchStore,
  MetadataOutboxItem,
  MetadataStore,
  WorkItemMetadataRecord,
} from '../types.js';
import { onlyUnreadableWorkItems, sanitizeMetadataField, type MetadataHydrator } from './hydrator.js';

const ALLOWED_ATTACHMENT_MIMES: ReadonlySet<string> = new Set(ATTACHMENT_MIME_TYPES);

function backoffMs(attempts: number): number {
  const exponent = Math.min(Math.max(0, attempts), METADATA_MAX_BACKOFF_EXPONENT);
  return Math.min(METADATA_MAX_BACKOFF_MS, METADATA_BASE_BACKOFF_MS * (2 ** exponent));
}

function serializeJsonBytes(value: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

/** Outbox flusher and ready-branch poller for `MetadataSyncService`. */
export interface MetadataOutboxWorker {
  flushDueOutbox(signal?: AbortSignal): Promise<void>;
  pollBranches(signal?: AbortSignal): Promise<void>;
}

export type LocalCheckpointWriter = (requester: Requester, connectionId: string) =>
  ((runId: string, version: number) => Promise<void>) | undefined;

/** Creates the outbox batch flusher and ETag branch poller for cross-device metadata sync. */
export function createMetadataOutboxWorker(deps: {
  metadata: MetadataStore;
  branches: ArtifactBranchStore;
  artifacts: ArtifactGitHubService;
  instance: FactoryInstanceStore;
  hydrator: MetadataHydrator;
  listReadyBranches(): Array<{ connection_id: string; user_id: string }>;
  resolveConnection(connectionId: string, requester: Requester): RepositoryAccess | undefined;
  resolveOwnerAlias(requester: Requester): Promise<{ ownerAlias: string }>;
  listWorkItemRuns?: ((connectionId: string, workItemKey: string) => WorkItemBranchMetadata['runs']) | undefined;
  runSerializer?: ((connection: RepositoryAccess, userId: string, runId: string) => RunBranchSnapshot | null) | undefined;
  onRunSnapshotSynced?: ((runId: string, blobSha: string, syncedVersion?: number) => void) | undefined;
  isRunPublished?: ((runId: string) => boolean) | undefined;
  localCheckpointWriter?: LocalCheckpointWriter | undefined;
  enqueueFormatUpgrade(connectionId: string, userId: string): boolean;
  now: () => number;
}): MetadataOutboxWorker {
  const {
    metadata,
    branches,
    artifacts,
    instance,
    hydrator,
    listReadyBranches,
    resolveConnection,
    resolveOwnerAlias,
    listWorkItemRuns,
    runSerializer,
    onRunSnapshotSynced,
    now,
  } = deps;

  // The last head of each branch known to be in the current format, or whose upgrade was queued. It is checked once.
  const checkedFormatHeads = new Map<string, string>();
  // Checks that failed at a head. Polls repeat them with a growing delay, and only the first failure is logged.
  const failedFormatChecks = new Map<string, { head: string; attempts: number; retryAt: number }>();

  async function upgradeOutdatedFormat(requester: Requester, connectionId: string): Promise<void> {
    const head = settledHead(branches, connectionId, requester.id);
    if (!head || checkedFormatHeads.get(connectionId) === head) return;
    const lastFailure = failedFormatChecks.get(connectionId);
    const failed = lastFailure?.head === head ? lastFailure : undefined;
    if (failed && now() < failed.retryAt) return;
    let outdated: boolean;
    try {
      outdated = await artifacts.isFormatOutdated(requester, connectionId, head);
    } catch (error) {
      const attempts = failed?.attempts ?? 0;
      failedFormatChecks.set(connectionId, { head, attempts: attempts + 1, retryAt: now() + backoffMs(attempts) });
      if (!failed) {
        logEvent('warn', 'ARTIFACT_FORMAT_CHECK_FAILED', {
          'connection.id': connectionId,
          'reason.code': error instanceof ApiFailure ? error.code : 'PROVIDER_ERROR',
        });
      }
      throw error;
    }
    if (settledHead(branches, connectionId, requester.id) !== head) return;
    if (outdated) deps.enqueueFormatUpgrade(connectionId, requester.id);
    checkedFormatHeads.set(connectionId, head);
    failedFormatChecks.delete(connectionId);
  }

  function cancelItem({ connectionId, entityKind, entityKey }: MetadataOutboxItem): void {
    metadata.cancelOutbox(connectionId, entityKind, entityKey);
    // This may have been the queued format upgrade, so the next poll checks the head again.
    checkedFormatHeads.delete(connectionId);
  }

  function serializeWorkItem(
    connection: RepositoryAccess,
    ownerAlias: string,
    record: WorkItemMetadataRecord,
  ): Buffer | null {
    const localIdentity = instance.get();
    const deviceId = record.createdByDeviceId ?? localIdentity.instanceId;
    const deviceName =
      sanitizeMetadataField(record.createdByDeviceName ?? localIdentity.deviceLabel, 64)
      || DEFAULT_DEVICE_FALLBACK_NAME;
    const payload: WorkItemBranchMetadata = {
      schemaVersion: 1,
      kind: 'software-factory-work-item',
      provider: 'github',
      repositoryId: connection.repositoryId,
      workItemKey: record.workItemKey,
      issueUrl: record.issueUrl,
      title: sanitizeMetadataField(record.title, 1024),
      createdInFactory: record.createdInFactory,
      origin: record.origin === 'draft' ? 'composer' : record.origin,
      createdAt: new Date(record.createdAt).toISOString(),
      updatedAt: new Date(record.updatedAt).toISOString(),
      createdBy: {
        ownerAlias,
        deviceId,
        deviceName,
      },
      ...(record.draftMeta ? { draft: record.draftMeta } : {}),
      attachments: record.attachments
        .filter((att) => ALLOWED_ATTACHMENT_MIMES.has(att.mimeType))
        .slice(0, 50) as WorkItemBranchMetadata['attachments'],
      runs: (listWorkItemRuns ? listWorkItemRuns(connection.id, record.workItemKey) : []).slice(0, 200),
    };
    const bytes = serializeJsonBytes(payload);
    if (
      bytes.length > WORK_ITEM_METADATA_MAX_BYTES
      || !parseWorkItemBranchMetadata(bytes.toString('utf8'), {
        provider: 'github',
        repositoryId: connection.repositoryId,
        workItemKey: record.workItemKey,
      })
    ) {
      return null;
    }
    return bytes;
  }

  async function flushDueOutbox(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return;
    const groups = metadata.listDueOutbox(METADATA_MAX_CONNECTIONS_PER_FLUSH);

    for (const group of groups) {
      if (signal?.aborted) return;
      const requester: Requester = { id: group.userId };
      const local = deps.localCheckpointWriter?.(requester, group.connectionId);
      if (local) {
        for (const item of group.items) {
          if (signal?.aborted) return;
          try {
            if (item.entityKind !== 'run') throw new ApiFailure('CAPABILITY_UNAVAILABLE');
            await local(item.entityKey, item.targetVersion);
            metadata.completeOutbox(group.connectionId, [item]);
          } catch (error) {
            if (!(error instanceof ApiFailure)) throw error;
            metadata.deferOutbox(group.connectionId, [item], error.code, now() + backoffMs(item.attempts));
          }
        }
        continue;
      }
      const connection = resolveConnection(group.connectionId, requester);
      let items = group.items;
      const retryAt = () => now() + backoffMs(items.reduce((max, item) => Math.max(max, item.attempts), 0));
      const defer = (code: string) => metadata.deferOutbox(group.connectionId, items, code, retryAt());

      if (!connection || connection.provider !== 'github') {
        defer('CONNECTION_UNAVAILABLE');
        continue;
      }

      let branch = branches.getForUser(group.connectionId, group.userId);
      // Jobs Sync can advance the head without reading it. The expected-head check then passes, so any stale local record,
      // run or work item, would overwrite a newer one on the branch. Hydrate before serializing.
      if (branch?.state === 'ready' && branch.lastFactoryCommitSha && branch.lastHydratedCommitSha !== branch.lastFactoryCommitSha) {
        let hydration;
        try {
          hydration = await hydrator.hydrateConnection(requester, group.connectionId, branch.lastFactoryCommitSha);
        } catch (error) {
          logEvent('warn', 'ARTIFACT_METADATA_HYDRATION_FAILED', { 'connection.id': group.connectionId }, error);
          defer(error instanceof ApiFailure ? error.code : 'PROVIDER_ERROR');
          continue;
        }
        if (signal?.aborted) return;
        if (hydration.schemaRejected) {
          defer('METADATA_SCHEMA_INVALID');
          continue;
        }
        branch = branches.getForUser(group.connectionId, group.userId);
        const unreadable = onlyUnreadableWorkItems(branches, group.connectionId, group.userId, hydration);
        if (unreadable) {
          // The expected-head check would not stop a stale record from replacing one of these, so each waits until it was read.
          for (const item of items.filter(({ repositoryPath }) => unreadable.has(repositoryPath))) {
            metadata.deferOutbox(group.connectionId, [item], 'TEMPORARILY_UNAVAILABLE', now() + backoffMs(item.attempts));
          }
          items = items.filter(({ repositoryPath }) => !unreadable.has(repositoryPath));
          if (items.length === 0) continue;
        } else if (branch?.state === 'ready' && branch.lastHydratedCommitSha !== branch.lastFactoryCommitSha) {
          defer('RUN_STATE_CHANGED');
          continue;
        }
      }
      if (!branch || branch.state !== 'ready' || !branch.lastFactoryCommitSha) {
        defer(branch ? `ARTIFACT_BRANCH_${branch.state.toUpperCase()}` : 'ARTIFACT_BRANCH_NOT_READY');
        continue;
      }

      const previousBaseSha = branch.lastFactoryCommitSha;
      let ownerAlias = branch.ownerAlias;
      if (!ownerAlias) {
        try {
          ({ ownerAlias } = await resolveOwnerAlias(requester));
        } catch {
          defer('OWNER_ALIAS_UNAVAILABLE');
          continue;
        }
      }

      const upgradeManifestIfV1 = branch.manifestVersion < 2;
      let schemaBytes: number;
      try {
        const schemas = getBranchMetadataSchemaArtifacts();
        const paths = new Set(schemas.map((schema) => schema.repositoryPath));
        if (
          paths.size !== schemas.length
          || schemas.some((schema) => !branchMetadataSchemaPaths.some((path) => path === schema.repositoryPath))
        ) {
          throw new Error('Invalid metadata schema catalog.');
        }
        for (const schema of schemas) parseBranchMetadataSchemaArtifact(schema.repositoryPath, schema.bytes);
        schemaBytes = schemas.reduce((sum, schema) => sum + schema.bytes.length, 0);
      } catch {
        defer('METADATA_SCHEMA_INVALID');
        continue;
      }

      const maxFiles =
        (upgradeManifestIfV1 ? METADATA_MAX_FILES_V1 : METADATA_MAX_FILES_V2)
        - branchMetadataSchemaPaths.length;
      const maxBytes =
        (upgradeManifestIfV1
          ? METADATA_MAX_BATCH_BYTES - METADATA_MANIFEST_RESERVE_BYTES
          : METADATA_MAX_BATCH_BYTES)
        - schemaBytes;

      const batchFiles: PutMetadataFile[] = [];
      const batchItems: MetadataOutboxItem[] = [];
      const workItemUpdatedAt = new Map<string, number>();
      const runSnapshotVersions = new Map<string, number>();
      let batchBytes = 0;

      for (const item of items) {
        if (batchFiles.length >= maxFiles) break;

        if (item.entityKind === 'work_item') {
          const record = metadata.getWorkItem(group.connectionId, item.entityKey);
          if (!record) {
            cancelItem(item);
            continue;
          }
          let bytes: Buffer | null;
          try {
            bytes = serializeWorkItem(connection, ownerAlias, record);
          } catch {
            logEvent('warn', 'ARTIFACT_METADATA_SERIALIZATION_FAILED', {
              'connection.id': group.connectionId,
              'reason.code': 'ARTIFACT_METADATA_SERIALIZATION_FAILED',
            });
            metadata.deferOutbox(
              group.connectionId,
              [{ entityKind: item.entityKind, entityKey: item.entityKey }],
              'METADATA_SERIALIZATION_FAILED',
              now() + backoffMs(item.attempts),
            );
            continue;
          }
          if (!bytes) {
            metadata.deferOutbox(
              group.connectionId,
              [{ entityKind: item.entityKind, entityKey: item.entityKey }],
              'METADATA_SERIALIZATION_INVALID',
              now() + backoffMs(item.attempts),
            );
            continue;
          }
          if (batchBytes + bytes.length > maxBytes) {
            if (batchFiles.length > 0) break;
            metadata.deferOutbox(
              group.connectionId,
              [{ entityKind: item.entityKind, entityKey: item.entityKey }],
              'METADATA_TOO_LARGE',
              now() + backoffMs(item.attempts),
            );
            continue;
          }
          batchFiles.push({ repositoryPath: item.repositoryPath, bytes });
          batchItems.push(item);
          workItemUpdatedAt.set(item.repositoryPath, record.updatedAt);
          batchBytes += bytes.length;
          continue;
        }

        if (!runSerializer) {
          metadata.deferOutbox(
            group.connectionId,
            [{ entityKind: item.entityKind, entityKey: item.entityKey }],
            'RUN_SERIALIZER_UNAVAILABLE',
            now() + backoffMs(item.attempts),
          );
          continue;
        }
        let snapshot: RunBranchSnapshot | null;
        let bytes: Buffer;
        try {
          snapshot = runSerializer(connection, group.userId, item.entityKey);
          if (!snapshot) {
            cancelItem(item);
            continue;
          }
          bytes = serializeJsonBytes(snapshot);
        } catch {
          logEvent('warn', 'ARTIFACT_METADATA_SERIALIZATION_FAILED', {
            'connection.id': group.connectionId,
            'run.id': item.entityKey,
            'reason.code': 'ARTIFACT_METADATA_SERIALIZATION_FAILED',
          });
          metadata.deferOutbox(
            group.connectionId,
            [{ entityKind: item.entityKind, entityKey: item.entityKey }],
            'METADATA_SERIALIZATION_FAILED',
            now() + backoffMs(item.attempts),
          );
          continue;
        }
        if (
          bytes.length > RUN_SNAPSHOT_MAX_BYTES
          || !parseRunBranchSnapshot(bytes.toString('utf8'), {
            provider: 'github',
            repositoryId: connection.repositoryId,
            runId: item.entityKey,
          })
        ) {
          metadata.deferOutbox(
            group.connectionId,
            [{ entityKind: item.entityKind, entityKey: item.entityKey }],
            'METADATA_SERIALIZATION_INVALID',
            now() + backoffMs(item.attempts),
          );
          continue;
        }
        if (batchBytes + bytes.length > maxBytes) {
          if (batchFiles.length > 0) break;
          metadata.deferOutbox(
            group.connectionId,
            [{ entityKind: item.entityKind, entityKey: item.entityKey }],
            'METADATA_TOO_LARGE',
            now() + backoffMs(item.attempts),
          );
          continue;
        }
        // Every snapshot has a new heartbeat, so its bytes cannot show that this version is already on the branch.
        const publishedBlobSha = deps.isRunPublished?.(item.entityKey)
          ? metadata.listSyncedBlobs(group.connectionId).get(item.repositoryPath)?.blobSha
          : undefined;
        batchFiles.push({ repositoryPath: item.repositoryPath, bytes, ...(publishedBlobSha && { publishedBlobSha }) });
        batchItems.push(item);
        runSnapshotVersions.set(item.repositoryPath, snapshot.snapshotVersion);
        batchBytes += bytes.length;
      }

      if (batchFiles.length === 0) continue;

      let fastForwardedHeadSha: string | null = null;
      let hydrationHeadSha: string | null = null;
      let activeFiles = [...batchFiles];

      const commitMessage = batchFiles.length === 1
        ? `Update Software Factory metadata (${batchFiles[0]!.repositoryPath})`
        : `Update Software Factory metadata (${batchFiles.length} files)`;

      try {
        const result = await artifacts.putMetadataBatch(requester, group.connectionId, {
          files: activeFiles,
          commitMessage,
          expectedHeadSha: previousBaseSha,
          upgradeManifestIfV1,
          async onFastForward(delta: FastForwardDelta) {
            fastForwardedHeadSha = delta.newHeadSha;
            hydrationHeadSha = delta.newHeadSha;
            const touched = new Set(delta.changedPaths);
            activeFiles = activeFiles.filter((file) => !touched.has(file.repositoryPath));
            return activeFiles.length > 0 ? activeFiles : null;
          },
        });

        if (fastForwardedHeadSha !== null) {
          hydrationHeadSha = result.commitSha;
        }

        const metadataBlobs = result.blobs.filter((blob) =>
          blob.repositoryPath !== ARTIFACT_MANIFEST_PATH
          && !branchMetadataSchemaPaths.some((path) => path === blob.repositoryPath));
        if (metadataBlobs.length > 0) {
          metadata.recordSyncedBlobs(group.connectionId, result.commitSha, metadataBlobs);
          // Every metadata write leaves the current manifest and schemas behind.
          checkedFormatHeads.set(group.connectionId, result.commitSha);
        }

        if (hydrationHeadSha === null) {
          const latestBranch = branches.getForUser(group.connectionId, group.userId);
          if (latestBranch?.lastHydratedCommitSha === previousBaseSha) {
            branches.markHydrated(group.connectionId, result.commitSha);
          }
        }

        const committedPaths = new Map(metadataBlobs.map((blob) => [blob.repositoryPath, blob.blobSha]));
        const published: Array<{ entityKind: MetadataOutboxItem['entityKind']; entityKey: string; targetVersion: number }> = [];
        const dropped: MetadataOutboxItem[] = [];
        for (const item of batchItems) {
          const blobSha = committedPaths.get(item.repositoryPath);
          if (!blobSha) {
            dropped.push(item);
            continue;
          }
          const flushedRunVersion = runSnapshotVersions.get(item.repositoryPath);
          published.push({
            entityKind: item.entityKind,
            entityKey: item.entityKey,
            targetVersion: flushedRunVersion ?? item.targetVersion,
          });
          const flushedUpdatedAt = workItemUpdatedAt.get(item.repositoryPath);
          if (flushedUpdatedAt !== undefined) {
            metadata.updateWorkItemRemoteBlobSha(group.connectionId, item.entityKey, blobSha, flushedUpdatedAt);
          } else if (item.entityKind === 'run') {
            onRunSnapshotSynced?.(item.entityKey, blobSha, flushedRunVersion ?? item.targetVersion);
          }
        }
        if (published.length > 0) {
          metadata.completeOutbox(group.connectionId, published);
        }
        if (dropped.length > 0) {
          const maxDroppedAttempts = dropped.reduce((max, item) => Math.max(max, item.attempts), 0);
          metadata.deferOutbox(
            group.connectionId,
            dropped.map((item) => ({ entityKind: item.entityKind, entityKey: item.entityKey })),
            'FAST_FORWARD_CONFLICT',
            now() + backoffMs(maxDroppedAttempts),
          );
        }
      } catch (error) {
        const code = error instanceof ApiFailure ? error.code : 'PROVIDER_ERROR';
        metadata.deferOutbox(
          group.connectionId,
          batchItems.map((item) => ({ entityKind: item.entityKind, entityKey: item.entityKey })),
          code,
          retryAt(),
        );
      } finally {
        if (hydrationHeadSha !== null && !signal?.aborted) {
          await hydrator.hydrateConnection(requester, group.connectionId, hydrationHeadSha).catch(() => {});
        }
      }
    }
  }

  async function pollBranches(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return;
    const rows = listReadyBranches();
    for (const row of rows) {
      if (signal?.aborted) return;
      const requester: Requester = { id: row.user_id };
      const connection = resolveConnection(row.connection_id, requester);
      if (!connection || connection.provider !== 'github') continue;
      try {
        const check = await artifacts.checkRefHead(requester, row.connection_id);
        if ((check.status === 'moved' || check.status === 'missing') && !signal?.aborted) {
          await hydrator.refreshConnection(requester, row.connection_id);
        } else if (check.status === 'not_modified' && !signal?.aborted) {
          const branch = branches.getForUser(row.connection_id, row.user_id);
          if (
            branch?.state === 'ready'
            && branch.lastFactoryCommitSha
            && branch.lastHydratedCommitSha !== branch.lastFactoryCommitSha
          ) {
            await hydrator.hydrateConnection(requester, row.connection_id, branch.lastFactoryCommitSha);
          }
          if (!signal?.aborted) await upgradeOutdatedFormat(requester, row.connection_id);
        }
      } catch {
        // Polling one connection must never abort remaining connections.
      }
    }
  }

  return { flushDueOutbox, pollBranches };
}
