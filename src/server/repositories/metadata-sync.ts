import type SQLite from 'better-sqlite3';
import {
  ARTIFACT_MANIFEST_PATH,
  branchMetadataSchemaPaths,
  RUN_METADATA_SCHEMA_PATH,
  WORK_ITEM_METADATA_SCHEMA_PATH,
  runSnapshotPath,
  workItemMetadataPath,
} from '../../shared/artifacts.js';
import {
  parseRunBranchSnapshot,
  parseWorkItemBranchMetadata,
  getBranchMetadataSchemaArtifacts,
  parseBranchMetadataSchemaArtifact,
  compileBranchMetadataSchemaArtifact,
  RUN_SNAPSHOT_MAX_BYTES,
  WORK_ITEM_METADATA_MAX_BYTES,
  type RunBranchSnapshot,
  type WorkItemBranchMetadata,
} from '../../shared/branch-metadata.js';
import type { Requester } from '../http/portal-modules.js';
import { ApiFailure } from '../http/problems.js';
import type { FactoryInstanceStore } from '../slices/settings/instance.js';
import { neutralizeGitHubText } from '../runs/instructions.js';
import type { ArtifactBranchStore } from './artifact-branch-store.js';
import type {
  ArtifactGitHubService,
  FastForwardDelta,
  MetadataTreeEntry,
  PutMetadataFile,
} from './artifact-github.js';
import type {
  MetadataOutboxItem,
  MetadataStore,
  WorkItemAttachmentMeta,
  WorkItemMetadataOrigin,
  WorkItemMetadataRecord,
} from './metadata-store.js';
import type { RepositoryAccess } from './provider.js';
import { domainOperation, observeMetadataOutbox } from '../telemetry/domain.js';
import { logEvent } from '../telemetry/logger.js';
import { recordSafeFailure } from '../telemetry/errors.js';

export interface RecordCreatedWorkItemInput {
  workItemKey: string;
  issueUrl: string;
  title: string;
  origin: WorkItemMetadataOrigin;
  createdAt: number;
  draftMeta?: { enhancedWithCopilot: boolean; visualEvidenceIncluded: boolean };
  attachments?: WorkItemMetadataRecord['attachments'];
}

export interface HydrateConnectionResult {
  workItemsHydrated: number;
  runsHydrated: number;
  skippedInvalid: number;
  schemaRejected?: true;
}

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

export interface MetadataSyncOptions {
  db: SQLite.Database;
  metadata: MetadataStore;
  branches: ArtifactBranchStore;
  artifacts: ArtifactGitHubService;
  instance: FactoryInstanceStore;
  resolveConnection(connectionId: string, requester: Requester): RepositoryAccess | undefined;
  resolveOwnerAlias(requester: Requester): Promise<{ ownerAlias: string }>;
  listWorkItemRuns?: (connectionId: string, workItemKey: string) => WorkItemBranchMetadata['runs'];
  runSerializer?: (
    connection: RepositoryAccess,
    userId: string,
    runId: string,
  ) => RunBranchSnapshot | null;
  onRunSnapshotSynced?: (runId: string, blobSha: string, syncedVersion?: number) => void;
  runHydrator?: (
    requester: Requester,
    connection: RepositoryAccess,
    snapshot: RunBranchSnapshot,
    blobSha: string,
    headSha: string,
  ) => string | void | Promise<string | void>;
  hasActivePortalSession?: () => boolean;
  wrapWork?: <T>(signal: AbortSignal, work: () => Promise<T>) => Promise<T>;
  now?: () => number;
  debounceMs?: number;
  lowCadenceMs?: number;
  outboxPollMs?: number;
  activeBranchPollMs?: number;
  idleBranchPollMs?: number;
  maxBlobConcurrency?: number;
}

const MAX_FILES_V1 = 24;
const MAX_FILES_V2 = 25;
const MAX_BATCH_BYTES = 4 * 1024 * 1024;
const MANIFEST_RESERVE_BYTES = 8 * 1024;
const MAX_CONNECTIONS_PER_FLUSH = 5;
const DEFAULT_OUTBOX_POLL_MS = 2_000;
const DEFAULT_ACTIVE_BRANCH_POLL_MS = 30_000;
const DEFAULT_IDLE_BRANCH_POLL_MS = 120_000;
const DEFAULT_LOW_CADENCE_MS = 60_000;
const BASE_BACKOFF_MS = 5_000;
const MAX_BACKOFF_MS = 5 * 60_000;
const DEFAULT_BLOB_CONCURRENCY = 4;
const ISSUE_URL_KEY_REGEX = /\/issues\/([1-9][0-9]{0,15})(?:[?#].*)?$/u;
const ALLOWED_ATTACHMENT_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

function clipUtf16(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  let clipped = '';
  for (const ch of text) {
    if (clipped.length + ch.length > maxLength) break;
    clipped += ch;
  }
  return clipped;
}

function sanitizeField(raw: string, maxLength: number): string {
  return clipUtf16(neutralizeGitHubText(raw.replace(/\0/g, '')), maxLength);
}

function backoffMs(attempts: number): number {
  const exponent = Math.min(Math.max(0, attempts), 6);
  return Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * (2 ** exponent));
}

function serializeJsonBytes(value: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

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
    lowCadenceMs = DEFAULT_LOW_CADENCE_MS,
    outboxPollMs = DEFAULT_OUTBOX_POLL_MS,
    activeBranchPollMs = DEFAULT_ACTIVE_BRANCH_POLL_MS,
    idleBranchPollMs = DEFAULT_IDLE_BRANCH_POLL_MS,
    maxBlobConcurrency = DEFAULT_BLOB_CONCURRENCY,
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

  let started = false;
  let stopObservingOutbox: (() => void) | null = null;
  let controller: AbortController | null = null;
  let outboxTimer: ReturnType<typeof setInterval> | undefined;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let flushing: Promise<void> | undefined;
  let polling: Promise<void> | undefined;

  function findCachedIssueTitle(connectionId: string, workItemKey: string): string {
    for (const row of cachedIssuesStmt.all(connectionId)) {
      try {
        const parsed = JSON.parse(row.payload) as { key?: unknown; title?: unknown };
        if (parsed.key === workItemKey && typeof parsed.title === 'string') {
          return sanitizeField(parsed.title, 1024);
        }
      } catch {
        // Ignore corrupt cached snapshot rows.
      }
    }
    return '';
  }

  function serializeWorkItem(
    connection: RepositoryAccess,
    ownerAlias: string,
    record: WorkItemMetadataRecord,
  ): Buffer | null {
    const localIdentity = instance.get();
    const deviceId = record.createdByDeviceId ?? localIdentity.instanceId;
    const deviceName = sanitizeField(record.createdByDeviceName ?? localIdentity.deviceLabel, 64) || 'Software Factory';
    const payload: WorkItemBranchMetadata = {
      schemaVersion: 1,
      kind: 'software-factory-work-item',
      provider: 'github',
      repositoryId: connection.repositoryId,
      workItemKey: record.workItemKey,
      issueUrl: record.issueUrl,
      title: sanitizeField(record.title, 1024),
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

  function isActivePolling(): boolean {
    if (hasActivePortalSession) return hasActivePortalSession();
    return activeSessionStmt.get(now()) !== undefined;
  }

  async function hydrateConnection(
    requester: Requester,
    connectionId: string,
    headSha: string,
  ): Promise<HydrateConnectionResult> {
    return domainOperation('metadata.sync', { 'connection.id': connectionId }, () =>
      hydrateConnectionInner(requester, connectionId, headSha));
  }

  async function hydrateConnectionInner(
    requester: Requester,
    connectionId: string,
    headSha: string,
  ): Promise<HydrateConnectionResult> {
    const connection = resolveConnection(connectionId, requester);
    if (!connection || connection.provider !== 'github') {
      return { workItemsHydrated: 0, runsHydrated: 0, skippedInvalid: 0 };
    }

    const entries = await artifacts.listMetadataTree(requester, connectionId, headSha);
    const schemaValidators = new Map<string, (rawText: string) => boolean>();
    for (const schemaPath of branchMetadataSchemaPaths) {
      const schemas = entries.filter((entry) => entry.repositoryPath === schemaPath);
      if (schemas.length === 0) continue;
      const schema = schemas[0]!;
      const maxBytes = schemaPath === WORK_ITEM_METADATA_SCHEMA_PATH
        ? WORK_ITEM_METADATA_MAX_BYTES : RUN_SNAPSHOT_MAX_BYTES;
      try {
        const bytes = schemas.length === 1 && schema.size <= maxBytes
          ? await artifacts.readBlobBySha(requester, connectionId, schema.blobSha, maxBytes)
          : null;
        if (!bytes) throw new TypeError('Unreadable metadata schema.');
        schemaValidators.set(schemaPath, compileBranchMetadataSchemaArtifact(schemaPath, bytes));
      } catch {
        logEvent('warn', 'ARTIFACT_METADATA_SCHEMA_INVALID', { 'connection.id': connectionId });
        return { workItemsHydrated: 0, runsHydrated: 0, skippedInvalid: 1, schemaRejected: true };
      }
    }
    const synced = metadata.listSyncedBlobs(connectionId);
    const changed = entries
      .filter((entry) => !branchMetadataSchemaPaths.some((path) => path === entry.repositoryPath)
        && synced.get(entry.repositoryPath)?.blobSha !== entry.blobSha)
      .sort((left, right) => {
        const leftWorkItem = left.repositoryPath.startsWith('work-items/') ? 0 : 1;
        const rightWorkItem = right.repositoryPath.startsWith('work-items/') ? 0 : 1;
        if (leftWorkItem !== rightWorkItem) return leftWorkItem - rightWorkItem;
        return left.repositoryPath.localeCompare(right.repositoryPath);
      });

    if (changed.length === 0) {
      branches.markHydrated(connectionId, headSha);
      return { workItemsHydrated: 0, runsHydrated: 0, skippedInvalid: 0 };
    }

    let workItemsHydrated = 0;
    let runsHydrated = 0;
    let skippedInvalid = 0;
    let skippedUntrusted = 0;
    let hadTransientFailure = false;
    let firstTransientError: unknown;
    const syncedToRecord: Array<{ repositoryPath: string; blobSha: string }> = [];
    let cursor = 0;

    async function processEntry(entry: MetadataTreeEntry): Promise<void> {
      const isWorkItem = entry.repositoryPath.startsWith('work-items/');
      const isRun = entry.repositoryPath.startsWith('runs/');
      if (!isWorkItem && !isRun) return;
      if (isRun && !runHydrator) return;

      const maxBytes = isWorkItem ? WORK_ITEM_METADATA_MAX_BYTES : RUN_SNAPSHOT_MAX_BYTES;
      if (entry.size > maxBytes) {
        skippedInvalid += 1;
        logEvent('warn', 'ARTIFACT_METADATA_BLOB_OVERSIZED');
        return;
      }

      const bytes = await artifacts.readBlobBySha(requester, connectionId, entry.blobSha, maxBytes);
      if (!bytes) {
        skippedInvalid += 1;
        logEvent('warn', 'ARTIFACT_METADATA_BLOB_UNREADABLE');
        return;
      }

      const rawText = bytes.toString('utf8');
      const validator = schemaValidators.get(isWorkItem ? WORK_ITEM_METADATA_SCHEMA_PATH : RUN_METADATA_SCHEMA_PATH);
      if (validator && !validator(rawText)) {
        skippedInvalid += 1;
        return;
      }
      if (isWorkItem) {
        const workItemKey = entry.repositoryPath.slice('work-items/'.length, -'.json'.length);
        const parsed = parseWorkItemBranchMetadata(rawText, {
          provider: 'github',
          repositoryId: connection!.repositoryId,
          workItemKey,
        });
        if (!parsed) {
          skippedInvalid += 1;
          logEvent('warn', 'WORK_ITEM_METADATA_BLOB_INVALID');
          return;
        }
        const createdAt = Date.parse(parsed.createdAt);
        const updatedAt = Date.parse(parsed.updatedAt);
        metadata.upsertWorkItem({
          connectionId,
          workItemKey: parsed.workItemKey,
          userId: requester.id,
          repoId: connection!.repoId,
          createdInFactory: parsed.createdInFactory,
          origin: parsed.origin as WorkItemMetadataOrigin,
          issueUrl: parsed.issueUrl,
          title: sanitizeField(parsed.title, 1024),
          createdByDeviceId: parsed.createdBy.deviceId,
          createdByDeviceName: sanitizeField(parsed.createdBy.deviceName, 64) || null,
          draftMeta: parsed.draft ?? null,
          attachments: parsed.attachments,
          createdAt: Number.isFinite(createdAt) ? createdAt : now(),
          updatedAt: Number.isFinite(updatedAt) ? updatedAt : now(),
          remoteBlobSha: entry.blobSha,
        });
        syncedToRecord.push({ repositoryPath: entry.repositoryPath, blobSha: entry.blobSha });
        workItemsHydrated += 1;
        return;
      }

      const runId = entry.repositoryPath.slice('runs/'.length, -'.json'.length);
      const parsed = parseRunBranchSnapshot(rawText, {
        provider: 'github',
        repositoryId: connection!.repositoryId,
        runId,
      });
      if (!parsed) {
        skippedInvalid += 1;
        logEvent('warn', 'RUN_SNAPSHOT_BLOB_INVALID');
        return;
      }
      const outcome = await runHydrator!(requester, connection!, parsed, entry.blobSha, headSha);
      if (outcome === 'untrusted_ownership_change') {
        skippedUntrusted += 1;
        skippedInvalid += 1;
        branches.markDrifted(connectionId, {
          reasonCode: 'EXTERNAL_COMMITS_DETECTED',
          observedHeadSha: headSha,
        });
        logEvent('warn', 'UNTRUSTED_RUN_OWNERSHIP_CHANGE_REJECTED');
        return;
      }
      if (outcome === 'invalid') {
        skippedInvalid += 1;
        logEvent('warn', 'RUN_SNAPSHOT_BLOB_INVALID');
        return;
      }
      if (outcome === 'skipped') {
        syncedToRecord.push({ repositoryPath: entry.repositoryPath, blobSha: entry.blobSha });
        return;
      }
      syncedToRecord.push({ repositoryPath: entry.repositoryPath, blobSha: entry.blobSha });
      runsHydrated += 1;
    }

    const workerCount = Math.min(Math.max(1, maxBlobConcurrency), changed.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < changed.length) {
          const next = changed[cursor]!;
          cursor += 1;
          try {
            await processEntry(next);
          } catch (error) {
            hadTransientFailure = true;
            if (firstTransientError === undefined) firstTransientError = error;
            logEvent('warn', 'ARTIFACT_METADATA_BLOB_HYDRATION_FAILED', {
              'connection.id': connectionId,
              'reason.code': 'ARTIFACT_METADATA_BLOB_HYDRATION_FAILED',
            }, error);
          }
        }
      }),
    );

    if (syncedToRecord.length > 0) {
      metadata.recordSyncedBlobs(connectionId, headSha, syncedToRecord);
    }

    if (hadTransientFailure) {
      throw firstTransientError;
    }

    if (skippedUntrusted === 0) {
      branches.markHydrated(connectionId, headSha);
    }

    return { workItemsHydrated, runsHydrated, skippedInvalid };
  }

  async function refreshConnection(requester: Requester, connectionId: string): Promise<HydrateConnectionResult | undefined> {
    const delta = await artifacts.inspectBranchWithDelta(requester, connectionId);
    if (delta.status.state === 'ready' && delta.headSha) {
      const branch = branches.getForUser(connectionId, requester.id);
      if (delta.headChanged || branch?.lastHydratedCommitSha !== delta.headSha) {
        return hydrateConnection(requester, connectionId, delta.headSha);
      }
    }
    return undefined;
  }

  async function flushDueOutbox(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return;
    const groups = metadata.listDueOutbox(MAX_CONNECTIONS_PER_FLUSH);

    for (const group of groups) {
      if (signal?.aborted) return;
      const requester: Requester = { id: group.userId };
      const connection = resolveConnection(group.connectionId, requester);
      const maxAttempts = group.items.reduce((max, item) => Math.max(max, item.attempts), 0);

      if (!connection || connection.provider !== 'github') {
        metadata.deferOutbox(
          group.connectionId,
          group.items.map((item) => ({ entityKind: item.entityKind, entityKey: item.entityKey })),
          'CONNECTION_UNAVAILABLE',
          now() + backoffMs(maxAttempts),
        );
        continue;
      }

      const branch = branches.getForUser(group.connectionId, group.userId);
      if (!branch || branch.state !== 'ready' || !branch.lastFactoryCommitSha) {
        metadata.deferOutbox(
          group.connectionId,
          group.items.map((item) => ({ entityKind: item.entityKind, entityKey: item.entityKey })),
          branch ? `ARTIFACT_BRANCH_${branch.state.toUpperCase()}` : 'ARTIFACT_BRANCH_NOT_READY',
          now() + backoffMs(maxAttempts),
        );
        continue;
      }

      const previousBaseSha = branch.lastFactoryCommitSha;
      let ownerAlias = branch.ownerAlias;
      if (!ownerAlias) {
        try {
          ({ ownerAlias } = await resolveOwnerAlias(requester));
        } catch {
          metadata.deferOutbox(
            group.connectionId,
            group.items.map((item) => ({ entityKind: item.entityKind, entityKey: item.entityKey })),
            'OWNER_ALIAS_UNAVAILABLE',
            now() + backoffMs(maxAttempts),
          );
          continue;
        }
      }

      const upgradeManifestIfV1 = branch.manifestVersion < 2;
      let schemaBytes: number;
      try {
        const schemas = getBranchMetadataSchemaArtifacts();
        const paths = new Set(schemas.map((schema) => schema.repositoryPath));
        if (paths.size !== schemas.length
          || schemas.some((schema) => !branchMetadataSchemaPaths.some((path) => path === schema.repositoryPath))) {
          throw new Error('Invalid metadata schema catalog.');
        }
        for (const schema of schemas) parseBranchMetadataSchemaArtifact(schema.repositoryPath, schema.bytes);
        schemaBytes = schemas.reduce((sum, schema) => sum + schema.bytes.length, 0);
      } catch {
        metadata.deferOutbox(
          group.connectionId,
          group.items.map((item) => ({ entityKind: item.entityKind, entityKey: item.entityKey })),
          'METADATA_SCHEMA_INVALID',
          now() + backoffMs(maxAttempts),
        );
        continue;
      }
      const maxFiles = (upgradeManifestIfV1 ? MAX_FILES_V1 : MAX_FILES_V2) - branchMetadataSchemaPaths.length;
      const maxBytes = (upgradeManifestIfV1 ? MAX_BATCH_BYTES - MANIFEST_RESERVE_BYTES : MAX_BATCH_BYTES) - schemaBytes;

      const batchFiles: PutMetadataFile[] = [];
      const batchItems: MetadataOutboxItem[] = [];
      const workItemUpdatedAt = new Map<string, number>();
      const runSnapshotVersions = new Map<string, number>();
      let batchBytes = 0;

      for (const item of group.items) {
        if (batchFiles.length >= maxFiles) break;

        if (item.entityKind === 'work_item') {
          const record = metadata.getWorkItem(group.connectionId, item.entityKey);
          if (!record) {
            metadata.cancelOutbox(group.connectionId, item.entityKind, item.entityKey);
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

        // entityKind === 'run'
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
            metadata.cancelOutbox(group.connectionId, item.entityKind, item.entityKey);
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
        batchFiles.push({ repositoryPath: item.repositoryPath, bytes });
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
          upgradeManifestIfV1,
          async onFastForward(delta: FastForwardDelta) {
            // Defer remote hydration until putMetadataBatch releases its per-connection lock.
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

        const metadataBlobs = result.blobs.filter((blob) => blob.repositoryPath !== ARTIFACT_MANIFEST_PATH
          && !branchMetadataSchemaPaths.some((path) => path === blob.repositoryPath));
        if (metadataBlobs.length > 0) {
          metadata.recordSyncedBlobs(group.connectionId, result.commitSha, metadataBlobs);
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
          now() + backoffMs(maxAttempts),
        );
      } finally {
        if (hydrationHeadSha !== null && !signal?.aborted) {
          await hydrateConnection(requester, group.connectionId, hydrationHeadSha).catch(() => {});
        }
      }
    }
  }

  async function pollBranches(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return;
    const rows = readyBranchesStmt.all();
    for (const row of rows) {
      if (signal?.aborted) return;
      const requester: Requester = { id: row.user_id };
      const connection = resolveConnection(row.connection_id, requester);
      if (!connection || connection.provider !== 'github') continue;
      try {
        const check = await artifacts.checkRefHead(requester, row.connection_id);
        if ((check.status === 'moved' || check.status === 'missing') && !signal?.aborted) {
          await refreshConnection(requester, row.connection_id);
        } else if (check.status === 'not_modified' && !signal?.aborted) {
          const branch = branches.getForUser(row.connection_id, row.user_id);
          if (
            branch?.state === 'ready'
            && branch.lastFactoryCommitSha
            && branch.lastHydratedCommitSha !== branch.lastFactoryCommitSha
          ) {
            await hydrateConnection(requester, row.connection_id, branch.lastFactoryCommitSha);
          }
        }
      } catch {
        // Polling one connection must never abort remaining connections.
      }
    }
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
      polling = runWithSignal(activeSignal, () => pollBranches(activeSignal))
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
        title: sanitizeField(input.title, 1024),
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

    hydrateConnection,
    refreshConnection,
    flushDueOutbox,
    pollBranches,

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
        flushing = runWithSignal(activeSignal, () => flushDueOutbox(activeSignal))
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
