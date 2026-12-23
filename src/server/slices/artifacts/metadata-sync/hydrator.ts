import type { Requester } from '../../../../shared/core/types.js';
import {
  parseRunBranchSnapshot,
  parseWorkItemBranchMetadata,
  RUN_SNAPSHOT_MAX_BYTES,
  WORK_ITEM_METADATA_MAX_BYTES,
  type RunBranchSnapshot,
} from '../../../../shared/slices/artifacts/branch-metadata.js';
import {
  branchMetadataSchemaPaths,
  RUN_METADATA_SCHEMA_PATH,
  WORK_ITEM_METADATA_SCHEMA_PATH,
} from '../../../../shared/slices/artifacts/manifest.js';
import type { RepositoryAccess } from '../../repositories/types.js';
import { ApiFailure } from '../../../core/http/problems.js';
import { neutralizeGitHubText } from '../../../core/security/text-neutralizer.js';
import { domainOperation } from '../../../core/telemetry/domain.js';
import { logEvent } from '../../../core/telemetry/logger.js';
import { classifyMetadataPath, compilePublishedSchema } from '../github/manifest-ops.js';
import type { ArtifactGitHubService, MetadataTreeEntry } from '../github/types.js';
import type {
  ArtifactBranchStore,
  MetadataStore,
  WorkItemMetadataOrigin,
} from '../types.js';

/** Result summary returned after hydrating a repository connection's remote metadata blobs. */
export interface HydrateConnectionResult {
  workItemsHydrated: number;
  runsHydrated: number;
  skippedInvalid: number;
  schemaRejected?: true;
  /**
   * Another head was recorded before this pass finished. It then stopped without marking its head hydrated, and says nothing
   * about the current head: read the branch record, or try again.
   */
  superseded?: true;
  /** Work items whose blobs could not be read. Until they are, `headSha` is not marked hydrated. */
  unreadableWorkItems?: { headSha: string; repositoryPaths: string[] };
}

/**
 * The unreadable work items, if they are all that keeps the branch's current head from being hydrated. Every run was then
 * read and none is in dispute, so run ownership is known: a work item says nothing about it.
 */
export function onlyUnreadableWorkItems(
  branches: Pick<ArtifactBranchStore, 'getForUser' | 'ownershipHolds'>,
  connectionId: string,
  userId: string,
  hydration: HydrateConnectionResult | undefined,
): ReadonlySet<string> | undefined {
  const unreadable = hydration?.unreadableWorkItems;
  const branch = branches.getForUser(connectionId, userId);
  return unreadable && branch?.state === 'ready' && branch.lastFactoryCommitSha === unreadable.headSha
    && !branches.ownershipHolds(connectionId).size ? new Set(unreadable.repositoryPaths) : undefined;
}

export type OwnsRun = (requester: Requester, connection: RepositoryAccess, runId: string) => boolean;

/**
 * Callback invoked to hydrate an untrusted remote `RunBranchSnapshot` into the `runs` slice. After its last wait and in the
 * same synchronous step as the import, it must check `isCurrent` and otherwise return `superseded`.
 */
export type RunSnapshotHydrator = (
  requester: Requester,
  connection: RepositoryAccess,
  snapshot: RunBranchSnapshot,
  blobSha: string,
  headSha: string,
  disputed: boolean,
  isCurrent: () => boolean,
) => string | void | Promise<string | void>;

function clipUtf16(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  let clipped = '';
  for (const ch of text) {
    if (clipped.length + ch.length > maxLength) break;
    clipped += ch;
  }
  return clipped;
}

/** Neutralizes `@`-mentions, HTML comments, NUL bytes, and truncates UTF-16 code units to `maxLength`. */
export function sanitizeMetadataField(raw: string, maxLength: number): string {
  return clipUtf16(neutralizeGitHubText(raw.replace(/\0/g, '')), maxLength);
}

/** Hydrator pulling changed `work-items/` and `runs/` blobs from the artifact branch into SQLite. */
export interface MetadataHydrator {
  hydrateConnection(
    requester: Requester,
    connectionId: string,
    headSha: string,
  ): Promise<HydrateConnectionResult>;
  refreshConnection(
    requester: Requester,
    connectionId: string,
  ): Promise<HydrateConnectionResult | undefined>;
}

/** Creates the remote metadata hydrator with bounded blob-read concurrency and JSON Schema validation. */
export function createMetadataHydrator(deps: {
  metadata: MetadataStore;
  branches: ArtifactBranchStore;
  artifacts: ArtifactGitHubService;
  resolveConnection(connectionId: string, requester: Requester): RepositoryAccess | undefined;
  ownsRun?: OwnsRun | undefined;
  runHydrator?: RunSnapshotHydrator | undefined;
  now: () => number;
  atomically: (change: () => void) => void;
  maxBlobConcurrency: number;
}): MetadataHydrator {
  const {
    metadata,
    branches,
    artifacts,
    resolveConnection,
    runHydrator,
    now,
    atomically,
    maxBlobConcurrency,
  } = deps;

  async function hydrateConnectionInner(
    requester: Requester,
    connectionId: string,
    headSha: string,
  ): Promise<HydrateConnectionResult> {
    const connection = resolveConnection(connectionId, requester);
    if (!connection || connection.provider !== 'github') {
      return { workItemsHydrated: 0, runsHydrated: 0, skippedInvalid: 0 };
    }

    // Passes can overlap, so a slow one may resume after a newer head was read. It must then change nothing: local records
    // would go back to older content, and the next write would publish that over the newer head. Every change below follows
    // this check without waiting in between. Once a pass is superseded, it stays so.
    let superseded = false;
    const isCurrent = () => {
      superseded ||= branches.getForUser(connectionId, requester.id)?.lastFactoryCommitSha !== headSha;
      return !superseded;
    };
    const supersededResult = { workItemsHydrated: 0, runsHydrated: 0, skippedInvalid: 0, superseded: true } as const;
    if (!isCurrent()) return supersededResult;

    const entries = await artifacts.listMetadataTree(requester, connectionId, headSha);
    const schemaValidators = new Map<string, (rawText: string) => boolean>();
    for (const schemaPath of branchMetadataSchemaPaths) {
      const schemas = entries.filter((entry) => entry.repositoryPath === schemaPath);
      if (schemas.length === 0) continue;
      const schema = schemas[0]!;
      const maxBytes = schemaPath === WORK_ITEM_METADATA_SCHEMA_PATH
        ? WORK_ITEM_METADATA_MAX_BYTES
        : RUN_SNAPSHOT_MAX_BYTES;
      try {
        const bytes = schemas.length === 1 && schema.size <= maxBytes
          ? await artifacts.readBlobBySha(requester, connectionId, schema.blobSha, maxBytes)
          : null;
        if (!bytes) throw new TypeError('Unreadable metadata schema.');
        schemaValidators.set(schemaPath, compilePublishedSchema(schemaPath, bytes));
      } catch {
        if (!isCurrent()) return supersededResult;
        logEvent('warn', 'ARTIFACT_METADATA_SCHEMA_INVALID', { 'connection.id': connectionId });
        return { workItemsHydrated: 0, runsHydrated: 0, skippedInvalid: 1, schemaRejected: true };
      }
    }

    // Passes over older heads can no longer change anything, so what is known here stays comparable with this tree.
    if (!isCurrent()) return supersededResult;
    const synced = metadata.listSyncedBlobs(connectionId);
    const held = branches.ownershipHolds(connectionId);
    const verified = new Set<string>();
    const records = entries.filter((entry) => !branchMetadataSchemaPaths.some((path) => path === entry.repositoryPath));
    const changed = records
      .filter((entry) => held.has(entry.repositoryPath) || synced.get(entry.repositoryPath)?.blobSha !== entry.blobSha)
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
    const unreadableWorkItems: string[] = [];
    // The records whose local copy comes from this tree: unchanged ones, then each one that this pass imports.
    const pending = new Set(changed);
    const imported = records.filter((entry) => !pending.has(entry));
    let cursor = 0;

    function recordImported(entry: MetadataTreeEntry) {
      metadata.recordSyncedBlobs(connectionId, headSha, [{ repositoryPath: entry.repositoryPath, blobSha: entry.blobSha }]);
      imported.push(entry);
    }

    function holdOwnership(repositoryPath: string) {
      if (!isCurrent()) return;
      skippedUntrusted += 1;
      branches.markDrifted(connectionId, {
        reasonCode: 'EXTERNAL_COMMITS_DETECTED', observedHeadSha: headSha, disputedRunPath: repositoryPath,
      });
      logEvent('warn', 'UNTRUSTED_RUN_OWNERSHIP_CHANGE_REJECTED');
    }

    function skipInvalid(entry: MetadataTreeEntry) {
      skippedInvalid += 1;
      // Use the verified tree path, never an identity from a rejected payload.
      const path = classifyMetadataPath(entry.repositoryPath);
      if (path?.namespace === 'runs' && (held.has(entry.repositoryPath) || deps.ownsRun?.(requester, connection!, path.key))) {
        holdOwnership(entry.repositoryPath);
      }
    }

    async function processEntry(entry: MetadataTreeEntry): Promise<void> {
      const isWorkItem = entry.repositoryPath.startsWith('work-items/');
      const isRun = entry.repositoryPath.startsWith('runs/');
      if (!isWorkItem && !isRun) return;
      if (isRun && !runHydrator) return;

      const maxBytes = isWorkItem ? WORK_ITEM_METADATA_MAX_BYTES : RUN_SNAPSHOT_MAX_BYTES;
      if (entry.size > maxBytes) {
        skipInvalid(entry);
        logEvent('warn', 'ARTIFACT_METADATA_BLOB_OVERSIZED');
        return;
      }

      const bytes = await artifacts.readBlobBySha(requester, connectionId, entry.blobSha, maxBytes);
      if (!bytes) {
        // The tree lists this record, but until its blob is readable we cannot rule out a takeover or a newer work item.
        if (isRun) throw new ApiFailure('TEMPORARILY_UNAVAILABLE');
        unreadableWorkItems.push(entry.repositoryPath);
        return;
      }

      const rawText = bytes.toString('utf8');
      const validator = schemaValidators.get(isWorkItem ? WORK_ITEM_METADATA_SCHEMA_PATH : RUN_METADATA_SCHEMA_PATH);
      if (validator && !validator(rawText)) {
        skipInvalid(entry);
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
        // Both or neither: if this pass is cut short, the next one compares blobs to find what it has to read again.
        atomically(() => {
          if (!isCurrent()) return;
          metadata.upsertWorkItem({
            connectionId,
            workItemKey: parsed.workItemKey,
            userId: requester.id,
            repoId: connection!.repoId,
            createdInFactory: parsed.createdInFactory,
            origin: parsed.origin as WorkItemMetadataOrigin,
            issueUrl: parsed.issueUrl,
            title: sanitizeMetadataField(parsed.title, 1024),
            createdByDeviceId: parsed.createdBy.deviceId,
            createdByDeviceName: sanitizeMetadataField(parsed.createdBy.deviceName, 64) || null,
            draftMeta: parsed.draft ?? null,
            attachments: parsed.attachments,
            createdAt: Number.isFinite(createdAt) ? createdAt : now(),
            updatedAt: Number.isFinite(updatedAt) ? updatedAt : now(),
            remoteBlobSha: entry.blobSha,
          });
          recordImported(entry);
          workItemsHydrated += 1;
        });
        return;
      }

      const runId = entry.repositoryPath.slice('runs/'.length, -'.json'.length);
      const parsed = parseRunBranchSnapshot(rawText, {
        provider: 'github',
        repositoryId: connection!.repositoryId,
        runId,
      });
      if (!parsed) {
        skipInvalid(entry);
        logEvent('warn', 'RUN_SNAPSHOT_BLOB_INVALID');
        return;
      }
      const disputed = held.has(entry.repositoryPath);
      const outcome = await runHydrator!(requester, connection!, parsed, entry.blobSha, headSha, disputed, isCurrent);
      if (outcome === 'superseded' || !isCurrent()) return;
      if (outcome === 'untrusted_ownership_change') {
        skippedInvalid += 1;
        holdOwnership(entry.repositoryPath);
        return;
      }
      if (outcome === 'invalid') {
        skipInvalid(entry);
        logEvent('warn', 'RUN_SNAPSHOT_BLOB_INVALID');
        return;
      }
      recordImported(entry);
      if (outcome === 'skipped') return;
      if (disputed) verified.add(entry.repositoryPath);
      runsHydrated += 1;
    }

    const workerCount = Math.min(Math.max(1, maxBlobConcurrency), changed.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < changed.length && isCurrent()) {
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

    const result = { workItemsHydrated, runsHydrated, skippedInvalid };
    // This head can also have been replaced and then recorded again. Another pass may then have changed what this one relies on.
    const known = metadata.listSyncedBlobs(connectionId);
    if (!isCurrent() || imported.some((entry) => known.get(entry.repositoryPath)?.blobSha !== entry.blobSha)) {
      return { ...result, superseded: true };
    }

    if (hadTransientFailure) {
      throw firstTransientError;
    }

    if (unreadableWorkItems.length > 0) {
      logEvent('warn', 'ARTIFACT_METADATA_BLOB_HYDRATION_FAILED', {
        'connection.id': connectionId,
        'reason.code': 'ARTIFACT_METADATA_BLOB_HYDRATION_FAILED',
      }, new ApiFailure('TEMPORARILY_UNAVAILABLE'));
      return { ...result, unreadableWorkItems: { headSha, repositoryPaths: unreadableWorkItems } };
    }

    if (skippedUntrusted === 0) {
      branches.markHydrated(connectionId, headSha, verified);
    }

    return result;
  }

  async function hydrateConnection(
    requester: Requester,
    connectionId: string,
    headSha: string,
  ): Promise<HydrateConnectionResult> {
    return domainOperation('metadata.sync', { 'connection.id': connectionId }, () =>
      hydrateConnectionInner(requester, connectionId, headSha));
  }

  async function refreshConnection(
    requester: Requester,
    connectionId: string,
  ): Promise<HydrateConnectionResult | undefined> {
    const delta = await artifacts.inspectBranchWithDelta(requester, connectionId);
    if (delta.status.state === 'ready' && delta.headSha) {
      const branch = branches.getForUser(connectionId, requester.id);
      if (delta.headChanged || branch?.lastHydratedCommitSha !== delta.headSha) {
        return hydrateConnection(requester, connectionId, delta.headSha);
      }
    }
    return undefined;
  }

  return { hydrateConnection, refreshConnection };
}
