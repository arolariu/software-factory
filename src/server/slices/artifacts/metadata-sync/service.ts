import type SQLite from 'better-sqlite3';
import type { Requester } from '../../../../shared/core/types.js';
import { ATTACHMENT_MIME_TYPES } from '../../../../shared/slices/artifacts/constants.js';
import type {
  RunBranchSnapshot,
  WorkItemBranchMetadata,
} from '../../../../shared/slices/artifacts/branch-metadata.js';
import {
  runSnapshotPath,
  workItemMetadataPath,
} from '../../../../shared/slices/artifacts/manifest.js';
import type { RepositoryAccess } from '../../repositories/types.js';
import { observeMetadataOutbox } from '../../../core/telemetry/domain.js';
import { recordSafeFailure } from '../../../core/telemetry/errors.js';
import type { FactoryInstanceStore } from '../../settings/module.js';
import { settledHead } from '../branch-store.js';
import {
  DEFAULT_ACTIVE_BRANCH_POLL_MS,
  DEFAULT_IDLE_BRANCH_POLL_MS,
  DEFAULT_METADATA_BLOB_CONCURRENCY,
  DEFAULT_METADATA_LOW_CADENCE_MS,
  DEFAULT_METADATA_OUTBOX_POLL_MS,
} from '../constants.js';
import type { ArtifactGitHubService } from '../github/types.js';
import type {
  ArtifactBranchStore,
  MetadataStore,
  WorkItemAttachmentMeta,
  WorkItemMetadataOrigin,
  WorkItemMetadataRecord,
} from '../types.js';
import {
  createMetadataHydrator,
  onlyUnreadableWorkItems,
  sanitizeMetadataField,
  type HydrateConnectionResult,
  type OwnsRun,
  type RunSnapshotHydrator,
} from './hydrator.js';
import { createMetadataOutboxWorker, type LocalCheckpointWriter } from './outbox-worker.js';

export { onlyUnreadableWorkItems, type HydrateConnectionResult };

/** Input recorded when a work item is created in the portal composer or run-piece filer. */
export interface RecordCreatedWorkItemInput {
  workItemKey: string;
  issueUrl: string;
  title: string;
  origin: WorkItemMetadataOrigin;
  createdAt: number;
  draftMeta?: { enhancedWithCopilot: boolean; visualEvidenceIncluded: boolean };
  attachments?: WorkItemMetadataRecord['attachments'];
}

/** Cross-device metadata synchronization service managing outbox commits, branch polling, and hydration. */
export interface MetadataSyncService {
  recordCreatedWorkItem(
    requester: Requester,
    connection: RepositoryAccess,
    input: RecordCreatedWorkItemInput,
  ): void;
  notifyWorkItemRunChanged(
    connectionId: string,
    userId: string,
    workItemKey: string,
  ): void;
  enqueueWorkItemBackfill(): number;
  enqueueRunSnapshot(
    connectionId: string,
    userId: string,
    runId: string,
    snapshotVersion: number,
    options?: { urgent?: boolean },
  ): void;
  /**
   * Republishes the newest owned run, or else the newest work item, so that its ordinary write also upgrades the
   * branch's manifest and schemas. Returns `false` when there is no such record or the branch may not be written.
   */
  enqueueFormatUpgrade(connectionId: string, userId: string): boolean;
  hydrateConnection(
    requester: Requester,
    connectionId: string,
    headSha: string,
  ): Promise<HydrateConnectionResult>;
  refreshConnection(requester: Requester, connectionId: string): Promise<HydrateConnectionResult | undefined>;
  flushDueOutbox(signal?: AbortSignal): Promise<void>;
  pollBranches(signal?: AbortSignal): Promise<void>;
  start(): void;
  stop(): Promise<void>;
}

/** Construction options for {@link createMetadataSyncService}. */
export interface MetadataSyncOptions {
  db: SQLite.Database;
  metadata: MetadataStore;
  branches: ArtifactBranchStore;
  artifacts: ArtifactGitHubService;
  instance: FactoryInstanceStore;
  resolveConnection(connectionId: string, requester: Requester): RepositoryAccess | undefined;
  resolveOwnerAlias(requester: Requester): Promise<{ ownerAlias: string }>;
  listWorkItemRuns?: ((connectionId: string, workItemKey: string) => WorkItemBranchMetadata['runs']) | undefined;
  runSerializer?:
    | ((
        connection: RepositoryAccess,
        userId: string,
        runId: string,
      ) => RunBranchSnapshot | null)
    | undefined;
  onRunSnapshotSynced?: ((runId: string, blobSha: string, syncedVersion?: number) => void) | undefined;
  /** Whether the run's current version was already published to the branch. */
  isRunPublished?: ((runId: string) => boolean) | undefined;
  newestOwnedRun?:
    | ((connectionId: string, userId: string) => { runId: string; snapshotVersion: number } | undefined)
    | undefined;
  localCheckpointWriter?: LocalCheckpointWriter | undefined;
  ownsRun?: OwnsRun | undefined;
  runHydrator?: RunSnapshotHydrator | undefined;
  hasActivePortalSession?: (() => boolean) | undefined;
  wrapWork?: (<T>(signal: AbortSignal, work: () => Promise<T>) => Promise<T>) | undefined;
  now?: (() => number) | undefined;
  debounceMs?: number | undefined;
  lowCadenceMs?: number | undefined;
  outboxPollMs?: number | undefined;
  activeBranchPollMs?: number | undefined;
  idleBranchPollMs?: number | undefined;
  maxBlobConcurrency?: number | undefined;
}

const ISSUE_URL_KEY_REGEX = /\/issues\/([1-9][0-9]{0,15})(?:[?#].*)?$/u;
const ALLOWED_ATTACHMENT_MIMES: ReadonlySet<string> = new Set(ATTACHMENT_MIME_TYPES);

function workItemKeyFromIssueUrl(issueUrl: string): string | null {
  const match = ISSUE_URL_KEY_REGEX.exec(issueUrl);
  return match?.[1] ?? null;
}

type PublishedBatchRow = {
  user_id: string;
  connection_id: string;
  batch_id: string;
  repo_id: string;
  issue_url: string;
  created_at: number;
  updated_at: number;
};

type ConfirmedAttachmentRow = {
  repository_path: string;
  commit_sha: string;
  mime_type: string;
  display_name: string;
};

type ReadyBranchRow = {
  connection_id: string;
  user_id: string;
};

/** Creates the `MetadataSyncService` composing `createMetadataHydrator` and `createMetadataOutboxWorker`. */
export function createMetadataSyncService(options: MetadataSyncOptions): MetadataSyncService {
  const {
    db,
    metadata,
    branches,
    artifacts,
    instance,
    resolveConnection,
    resolveOwnerAlias,
    listWorkItemRuns,
    runSerializer,
    onRunSnapshotSynced,
    runHydrator,
    hasActivePortalSession,
    wrapWork,
    now = Date.now,
    debounceMs = 0,
    lowCadenceMs = DEFAULT_METADATA_LOW_CADENCE_MS,
    outboxPollMs = DEFAULT_METADATA_OUTBOX_POLL_MS,
    activeBranchPollMs = DEFAULT_ACTIVE_BRANCH_POLL_MS,
    idleBranchPollMs = DEFAULT_IDLE_BRANCH_POLL_MS,
    maxBlobConcurrency = DEFAULT_METADATA_BLOB_CONCURRENCY,
  } = options;

  const publishedBatchesStmt = db.prepare<[], PublishedBatchRow>(`
    SELECT ab.user_id, ab.connection_id, ab.batch_id, rc.repo_id, ab.issue_url, ab.created_at, ab.updated_at
    FROM attachment_batches ab
    JOIN repo_connections rc ON rc.id = ab.connection_id AND rc.user_id = ab.user_id
    WHERE ab.state = 'published'
      AND ab.issue_url IS NOT NULL
      AND rc.retired_at IS NULL
      AND rc.removal_requested_at IS NULL
    ORDER BY ab.created_at ASC, ab.batch_id ASC
  `);

  const batchAttachmentsStmt = db.prepare<[string, string, string], ConfirmedAttachmentRow>(`
    SELECT repository_path, commit_sha, mime_type, display_name
    FROM artifact_effects
    WHERE user_id = ?
      AND connection_id = ?
      AND scope_id = ?
      AND namespace = 'attachments'
      AND state = 'confirmed'
      AND commit_sha IS NOT NULL
    ORDER BY reserved_at ASC, id ASC
  `);

  const cachedIssuesStmt = db.prepare<[string], { payload: string }>(`
    SELECT payload FROM repository_rows
    WHERE connection_id = ? AND source = 'work_items'
  `);

  const readyBranchesStmt = db.prepare<[], ReadyBranchRow>(`
    SELECT ab.connection_id, ab.user_id
    FROM artifact_branches ab
    JOIN repo_connections rc ON rc.id = ab.connection_id AND rc.user_id = ab.user_id
    WHERE ab.state = 'ready'
      AND rc.retired_at IS NULL
      AND rc.removal_requested_at IS NULL
    ORDER BY ab.connection_id ASC
  `);

  const activeSessionStmt = db.prepare<[number], { found: number }>(`
    SELECT 1 AS found FROM portal_sessions
    WHERE user_id IS NOT NULL AND expires_at > ?
    LIMIT 1
  `);

  const outboxDepthStmt = db.prepare<[], { count: number }>(
    'SELECT COUNT(*) AS count FROM artifact_metadata_outbox',
  );

  const hydrator = createMetadataHydrator({
    metadata,
    branches,
    artifacts,
    resolveConnection,
    ownsRun: options.ownsRun,
    runHydrator,
    now,
    atomically: db.transaction((change: () => void) => change()).immediate,
    maxBlobConcurrency,
  });

  const outboxWorker = createMetadataOutboxWorker({
    localCheckpointWriter: options.localCheckpointWriter,
    metadata,
    branches,
    artifacts,
    instance,
    hydrator,
    listReadyBranches: () => readyBranchesStmt.all(),
    resolveConnection,
    resolveOwnerAlias,
    listWorkItemRuns,
    runSerializer,
    onRunSnapshotSynced,
    isRunPublished: options.isRunPublished,
    enqueueFormatUpgrade,
    now,
  });

  let started = false;
  let stopObservingOutbox: (() => void) | null = null;
  let controller: AbortController | null = null;
  let outboxTimer: ReturnType<typeof setInterval> | undefined;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let flushing: Promise<void> | undefined;
  let polling: Promise<void> | undefined;

  function enqueueFormatUpgrade(connectionId: string, userId: string): boolean {
    if (!settledHead(branches, connectionId, userId)) return false;
    const run = options.newestOwnedRun?.(connectionId, userId);
    const workItem = run ? undefined : metadata.newestWorkItem(connectionId);
    const record = run
      ? {
        entityKind: 'run' as const,
        entityKey: run.runId,
        repositoryPath: runSnapshotPath(run.runId),
        targetVersion: run.snapshotVersion,
      }
      : workItem && {
        entityKind: 'work_item' as const,
        entityKey: workItem.workItemKey,
        repositoryPath: workItemMetadataPath(workItem.workItemKey),
        targetVersion: Math.max(1, workItem.updatedAt),
      };
    if (!record) return false;
    metadata.enqueueOutbox({ connectionId, userId, ...record });
    return true;
  }

  function findCachedIssueTitle(connectionId: string, workItemKey: string): string {
    for (const row of cachedIssuesStmt.all(connectionId)) {
      try {
        const parsed = JSON.parse(row.payload) as { key?: unknown; title?: unknown };
        if (parsed.key === workItemKey && typeof parsed.title === 'string') {
          return sanitizeMetadataField(parsed.title, 1024);
        }
      } catch {
        // Ignore corrupt cached snapshot rows.
      }
    }
    return '';
  }

  function isActivePolling(): boolean {
    if (hasActivePortalSession) return hasActivePortalSession();
    return activeSessionStmt.get(now()) !== undefined;
  }

  function runWithSignal<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    return wrapWork ? wrapWork(signal, work) : work();
  }

  function scheduleNextPoll(): void {
    if (!started || !controller || controller.signal.aborted) return;
    const delay = isActivePolling() ? activeBranchPollMs : idleBranchPollMs;
    pollTimer = setTimeout(() => {
      pollTimer = undefined;
      if (!started || !controller || controller.signal.aborted) return;
      const activeSignal = controller.signal;
      if (polling) {
        scheduleNextPoll();
        return;
      }
      polling = runWithSignal(activeSignal, () => outboxWorker.pollBranches(activeSignal))
        .catch(() => {
          recordSafeFailure('ARTIFACT_BRANCH_METADATA_POLLER_FAILED');
        })
        .finally(() => {
          polling = undefined;
          scheduleNextPoll();
        });
    }, delay).unref();
  }

  return {
    recordCreatedWorkItem(requester, connection, input) {
      const identity = instance.get();
      const at = now();
      const updatedAt = Math.max(input.createdAt, at);
      const record = metadata.upsertWorkItem({
        connectionId: connection.id,
        workItemKey: input.workItemKey,
        userId: requester.id,
        repoId: connection.repoId,
        createdInFactory: true,
        origin: input.origin,
        issueUrl: input.issueUrl,
        title: sanitizeMetadataField(input.title, 1024),
        createdByDeviceId: identity.instanceId,
        createdByDeviceName: identity.deviceLabel,
        draftMeta: input.draftMeta ?? null,
        attachments: input.attachments ?? [],
        createdAt: input.createdAt,
        updatedAt,
      });
      metadata.enqueueOutbox({
        connectionId: connection.id,
        userId: requester.id,
        entityKind: 'work_item',
        entityKey: record.workItemKey,
        repositoryPath: workItemMetadataPath(record.workItemKey),
        targetVersion: Math.max(1, record.updatedAt),
        readyAt: at + debounceMs,
      });
    },

    notifyWorkItemRunChanged(connectionId, userId, workItemKey) {
      const existing = metadata.getWorkItem(connectionId, workItemKey);
      if (!existing) return;
      const at = now();
      const nextVersion = Math.max(1, at, existing.updatedAt + 1);
      const updated = metadata.upsertWorkItem({
        connectionId: existing.connectionId,
        workItemKey: existing.workItemKey,
        userId: existing.userId,
        repoId: existing.repoId,
        createdInFactory: existing.createdInFactory,
        origin: existing.origin,
        issueUrl: existing.issueUrl,
        title: existing.title,
        createdAt: existing.createdAt,
        updatedAt: nextVersion,
      });
      metadata.enqueueOutbox({
        connectionId,
        userId,
        entityKind: 'work_item',
        entityKey: updated.workItemKey,
        repositoryPath: workItemMetadataPath(updated.workItemKey),
        targetVersion: updated.updatedAt,
        readyAt: at + debounceMs,
      });
    },

    enqueueWorkItemBackfill() {
      const identity = instance.get();
      let count = 0;
      for (const batch of publishedBatchesStmt.all()) {
        const workItemKey = workItemKeyFromIssueUrl(batch.issue_url);
        if (!workItemKey) continue;
        if (metadata.getWorkItem(batch.connection_id, workItemKey)) continue;

        const attachments: WorkItemAttachmentMeta[] = batchAttachmentsStmt
          .all(batch.user_id, batch.connection_id, batch.batch_id)
          .filter((att) => ALLOWED_ATTACHMENT_MIMES.has(att.mime_type))
          .map((att) => ({
            repositoryPath: att.repository_path,
            commitSha: att.commit_sha,
            mimeType: att.mime_type,
            displayName: att.display_name,
          }));

        const title = findCachedIssueTitle(batch.connection_id, workItemKey);
        const record = metadata.upsertWorkItem({
          connectionId: batch.connection_id,
          workItemKey,
          userId: batch.user_id,
          repoId: batch.repo_id,
          createdInFactory: true,
          origin: 'backfill',
          issueUrl: batch.issue_url,
          title,
          createdByDeviceId: identity.instanceId,
          createdByDeviceName: identity.deviceLabel,
          attachments,
          createdAt: batch.created_at,
          updatedAt: batch.updated_at,
        });
        metadata.enqueueOutbox({
          connectionId: batch.connection_id,
          userId: batch.user_id,
          entityKind: 'work_item',
          entityKey: workItemKey,
          repositoryPath: workItemMetadataPath(workItemKey),
          targetVersion: Math.max(1, record.updatedAt),
          readyAt: now(),
        });
        count += 1;
      }
      return count;
    },

    enqueueRunSnapshot(connectionId, userId, runId, snapshotVersion, enqueueOptions) {
      const urgent = enqueueOptions?.urgent ?? true;
      metadata.enqueueOutbox({
        connectionId,
        userId,
        entityKind: 'run',
        entityKey: runId,
        repositoryPath: runSnapshotPath(runId),
        targetVersion: snapshotVersion,
        readyAt: urgent ? now() : now() + lowCadenceMs,
      });
    },

    enqueueFormatUpgrade,
    hydrateConnection: hydrator.hydrateConnection,
    refreshConnection: hydrator.refreshConnection,
    flushDueOutbox: outboxWorker.flushDueOutbox,
    pollBranches: outboxWorker.pollBranches,

    start() {
      if (started) return;
      started = true;
      stopObservingOutbox = observeMetadataOutbox(() => {
        try {
          return db.open ? (outboxDepthStmt.get()?.count ?? 0) : 0;
        } catch {
          return 0;
        }
      });
      controller = new AbortController();
      const activeSignal = controller.signal;
      outboxTimer = setInterval(() => {
        if (!started || activeSignal.aborted || flushing) return;
        flushing = runWithSignal(activeSignal, () => outboxWorker.flushDueOutbox(activeSignal))
          .catch(() => {
            recordSafeFailure('ARTIFACT_METADATA_OUTBOX_FLUSHER_FAILED');
          })
          .finally(() => {
            flushing = undefined;
          });
      }, outboxPollMs).unref();
      scheduleNextPoll();
    },

    async stop() {
      started = false;
      stopObservingOutbox?.();
      stopObservingOutbox = null;
      if (outboxTimer) {
        clearInterval(outboxTimer);
        outboxTimer = undefined;
      }
      if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = undefined;
      }
      controller?.abort();
      await Promise.allSettled([flushing, polling]);
    },
  };
}
