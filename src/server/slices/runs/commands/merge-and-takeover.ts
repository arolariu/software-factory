import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { CopilotAccountsDto } from '../../../../shared/slices/identity/schemas.js';
import type { TakeoverPreviewDto, TakeoverRunDto } from '../../../../shared/slices/runs/schemas.js';
import type { Requester } from '../../../../shared/core/types.js';
import {
  parseRunBranchSnapshot,
  RUN_SNAPSHOT_MAX_ACTIVITY,
  RUN_SNAPSHOT_MAX_BYTES,
  type RunBranchSnapshot,
} from '../../../../shared/slices/artifacts/branch-metadata.js';
import { runSnapshotPath } from '../../../../shared/slices/artifacts/manifest.js';
import type { LocalCheckpoint, LocalRunArchive } from '../../../../shared/slices/artifacts/local-records.js';
import { ApiFailure } from '../../../core/http/problems.js';
import type {
  ArtifactGitHubService,
  FileCommitProvenanceReason,
  MetadataStore,
  MetadataSyncService,
  PutMetadataBatchResult,
} from '../../artifacts/module.js';
import type { FactoryInstanceIdentity } from '../../settings/types.js';
import type { AccessIdentity } from '../access.js';
import type { RunConnection } from '../capabilities.js';
import { ACCESS_LOSS_PROBLEM } from '../engine/constants.js';
import { reviewPath } from '../instructions/document-contracts.js';
import { neutralizeGitHubText } from '../instructions/shared-instructions.js';
import { validateReviewDocument } from '../instructions/verdict-v2.js';
import { compactRunBranchSnapshot } from '../snapshot-codec.js';
import { transferredHoldId, validSnapshotHandoffs } from '../snapshot-handoffs.js';
import { encodeCheckpoint } from '../local-checkpoint.js';
import { isTerminal, pieceDecisionAttention } from '../states.js';
import type { RequestKind, RunStore, RunTakeoverIntent } from '../store/store.js';
import { RunAccessLost, type GitHubPort, type RunRecord, type RunState } from '../types.js';
import {
  LIVE_HEARTBEAT_WINDOW_MS,
  MAX_TAKEOVER_ACTIVITY_LABEL_CHARS,
  MAX_TAKEOVER_DEVICE_ID_CHARS,
  MAX_TAKEOVER_DEVICE_NAME_CHARS,
  MAX_TAKEOVER_GUIDANCE_CHARS,
  MAX_TAKEOVER_PIECE_TITLE_CHARS,
  MAX_TAKEOVER_PREVIEW_PIECES,
  PROVENANCE_REASON_CODES,
  RESUMABLE_RUN_STATES,
} from './constants.js';

/** Remote run snapshot blob and commit metadata read from the repository artifact branch. */
type LocalProof = NonNullable<TakeoverPreviewDto['local']>;
export type RemoteRunSnapshot = {
  snapshot: RunBranchSnapshot;
  blobSha: string;
  headSha: string;
  local?: never;
} | (LocalRunArchive & { local: LocalProof });

/** Port abstracting artifact-branch snapshot reads, provenance verification, and CAS commits during takeover. */
export interface RunTakeoverPort {
  readRemoteSnapshot(requester: Requester, run: RunRecord): Promise<RemoteRunSnapshot | null>;
  openRepository?: ((run: RunRecord) => Promise<Pick<GitHubPort, 'fileAt'>>) | undefined;
  inspectProvenance(
    requester: Requester,
    run: RunRecord,
    commitSha: string,
  ): Promise<{ verified: boolean; reason: FileCommitProvenanceReason }>;
  commitSnapshot(
    requester: Requester,
    run: RunRecord,
    input: {
      snapshot: RunBranchSnapshot | LocalCheckpoint;
      local?: LocalProof;
      bytes: Buffer;
      commitMessage: string;
      expectedHeadSha: string;
    },
  ): Promise<{ commitSha: string; blobSha: string }>;
  validateAccount(
    requester: Requester,
    run: RunRecord,
    copilotAccountId: string,
    intent: 'resume' | 'stop',
  ): { connectionGeneration: number } | Promise<{ connectionGeneration: number }>;
  hydrateRemote(requester: Requester, run: RunRecord, remote: RemoteRunSnapshot): void;
  recordCommitted(
    run: RunRecord,
    input: { commitSha: string; blobSha: string; stateChanged: boolean },
  ): void;
}

/** Dependencies required to build {@link createArtifactTakeoverPort}. */
export interface ArtifactTakeoverPortDeps {
  readonly store: RunStore;
  readonly openRepository: RunTakeoverPort['openRepository'];
  readonly artifacts: Pick<
    ArtifactGitHubService,
    | 'getBranchStatus'
    | 'inspectBranchWithDelta'
    | 'listMetadataTree'
    | 'readBlobBySha'
    | 'inspectFileCommitProvenance'
    | 'putMetadataBatch'
  >;
  readonly identity: AccessIdentity & {
    copilotAccounts(requester: Requester): CopilotAccountsDto;
  };
  readonly metadata?: Pick<MetadataStore, 'recordSyncedBlobs' | 'cancelOutbox'> | undefined;
  readonly metadataSync?:
    | (Pick<MetadataSyncService, 'notifyWorkItemRunChanged'> &
        Partial<Pick<MetadataSyncService, 'hydrateConnection'>>)
    | undefined;
  hydrateRemoteRunSnapshot(input: {
    snapshot: RunBranchSnapshot;
    blobSha: string;
    connection: RunConnection;
    requesterId: string;
  }): void;
}

/** Creates the GitHub artifact-branch {@link RunTakeoverPort} adapter backing cross-device run takeover. */
export function createArtifactTakeoverPort(deps: ArtifactTakeoverPortDeps): RunTakeoverPort {
  const { store, artifacts, identity, metadata, metadataSync } = deps;

  return {
    openRepository: deps.openRepository,
    async readRemoteSnapshot(requester, run) {
      const current = artifacts.getBranchStatus(requester, run.connectionId);
      if (!current || current.state !== 'ready') return null;
      const delta = await artifacts.inspectBranchWithDelta(requester, run.connectionId);
      if (delta.status.state !== 'ready' || !delta.headSha) return null;
      if (delta.headChanged) {
        await metadataSync?.hydrateConnection?.(requester, run.connectionId, delta.headSha).catch(() => {});
        const refreshed = artifacts.getBranchStatus(requester, run.connectionId);
        if (!refreshed || refreshed.state !== 'ready') return null;
      }
      const path = runSnapshotPath(run.id);
      const entries = await artifacts.listMetadataTree(requester, run.connectionId, delta.headSha);
      const entry = entries.find((item) => item.repositoryPath === path);
      if (!entry) return null;
      const bytes = await artifacts.readBlobBySha(
        requester,
        run.connectionId,
        entry.blobSha,
        RUN_SNAPSHOT_MAX_BYTES,
      );
      if (!bytes) return null;
      const snapshot = parseRunBranchSnapshot(bytes.toString('utf8'), {
        provider: 'github',
        repositoryId: run.providerRepoId,
        runId: run.id,
      });
      if (!snapshot || !validSnapshotHandoffs(snapshot)) return null;
      return { snapshot, blobSha: entry.blobSha, headSha: delta.headSha };
    },
    async inspectProvenance(requester, run, commitSha) {
      const connection = identity.repositoryContext(run.connectionId, requester);
      if (!connection?.subject) {
        return { verified: false, reason: 'provider_error' };
      }
      const result = await artifacts.inspectFileCommitProvenance(
        requester,
        run.connectionId,
        runSnapshotPath(run.id),
        connection.subject,
        commitSha,
      );
      return { verified: result.verified, reason: result.reason };
    },
    async commitSnapshot(requester, run, { bytes, commitMessage, expectedHeadSha }) {
      const path = runSnapshotPath(run.id);
      let fastForwardedHeadSha: string | null = null;
      let result: PutMetadataBatchResult;
      try {
        result = await artifacts.putMetadataBatch(requester, run.connectionId, {
          files: [{ repositoryPath: path, bytes }],
          commitMessage,
          expectedHeadSha,
          upgradeManifestIfV1: true,
          onFastForward: async (delta) => {
            fastForwardedHeadSha = delta.newHeadSha;
            if (delta.changedPaths.includes(path)) {
              throw new ApiFailure('RUN_STATE_CHANGED');
            }
            return [{ repositoryPath: path, bytes }];
          },
        });
      } catch (error) {
        if (
          fastForwardedHeadSha === null &&
          error instanceof ApiFailure &&
          error.code === 'RUN_STATE_CHANGED'
        ) {
          fastForwardedHeadSha =
            artifacts.getBranchStatus(requester, run.connectionId)?.lastFactoryCommitSha ?? null;
        }
        throw error;
      } finally {
        if (fastForwardedHeadSha !== null) {
          await metadataSync
            ?.hydrateConnection?.(requester, run.connectionId, fastForwardedHeadSha)
            .catch(() => {});
        }
      }
      const blobSha =
        result.blobs.find((item) => item.repositoryPath === path)?.blobSha ??
        createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
      return { commitSha: result.commitSha, blobSha };
    },
    validateAccount(requester, run, copilotAccountId) {
      const connection = identity.repositoryContext(run.connectionId, requester);
      if (!connection) throw new ApiFailure('NOT_FOUND');
      const grant = identity.readGrant(run.connectionId, requester);
      if (grant === 'denied') throw new ApiFailure('ACCESS_DENIED');
      if (grant === 'unverified') throw new ApiFailure('ACCESS_UNVERIFIED');
      const account = identity.copilotLaunchAccount(requester, copilotAccountId);
      if (!account) {
        const listed = identity.copilotAccounts(requester).items.find(({ id }) => id === copilotAccountId);
        throw new ApiFailure(
          listed?.state === 'needs_auth' ? 'COPILOT_REAUTH_REQUIRED' : 'TAKEOVER_UNAVAILABLE',
        );
      }
      if (account.identityId !== connection.identityId) {
        throw new ApiFailure('COPILOT_REPO_IDENTITY_MISMATCH');
      }
      return { connectionGeneration: connection.generation };
    },
    hydrateRemote(requester, run, remote) {
      if (remote.local) throw new ApiFailure('INVALID_REQUEST');
      if (store.run(run.id)?.syncMode !== 'mirrored') return;
      const connection = identity.repositoryContext(run.connectionId, requester);
      if (!connection) return;
      deps.hydrateRemoteRunSnapshot({
        snapshot: remote.snapshot,
        blobSha: remote.blobSha,
        connection,
        requesterId: requester.id,
      });
      metadata?.recordSyncedBlobs(run.connectionId, remote.headSha, [
        { repositoryPath: runSnapshotPath(run.id), blobSha: remote.blobSha },
      ]);
    },
    recordCommitted(run, { commitSha, blobSha, stateChanged }) {
      metadata?.recordSyncedBlobs(run.connectionId, commitSha, [
        { repositoryPath: runSnapshotPath(run.id), blobSha },
      ]);
      metadata?.cancelOutbox(run.connectionId, 'run', run.id);
      if (stateChanged) {
        metadataSync?.notifyWorkItemRunChanged(run.connectionId, run.requesterId, run.workItemKey);
      }
    },
  };
}

function clipUtf16(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  let clipped = '';
  for (const ch of text) {
    if (clipped.length + ch.length > maxLength) break;
    clipped += ch;
  }
  return clipped;
}

function sanitizeNullableNonEmpty(raw: string | null | undefined, maxLength: number): string | null {
  if (raw === null || raw === undefined) return null;
  const cleaned = clipUtf16(neutralizeGitHubText(raw.replace(/\0/g, '')), maxLength);
  return cleaned.trim().length === 0 ? null : cleaned;
}

function encodeTakeoverSnapshot(
  candidate: RunBranchSnapshot,
  expected: { repositoryId: string; runId: string },
): { snapshot: RunBranchSnapshot; bytes: Buffer } {
  try {
    return compactRunBranchSnapshot(candidate, expected);
  } catch (error) {
    if (error instanceof ApiFailure) throw error;
    throw new ApiFailure('INTERNAL_ERROR');
  }
}

/** A fresh mirror has no previous disclosure to compare. Check the exact publication, not the latest PR head. */
async function verifyAcceptedVerdicts(port: RunTakeoverPort, run: RunRecord, snapshot: RunBranchSnapshot) {
  try {
    const github = await port.openRepository?.(run);
    if (!github) throw new ApiFailure('TAKEOVER_UNAVAILABLE');
    for (const { pieceId, reviewControl, acceptanceChecks } of snapshot.pieces) {
      const decision = reviewControl?.decision;
      if (decision?.disposition !== 'accepted') continue;
      const { reviewAttempt: round, reviewedSha: headSha, branchHeadSha } = decision;
      const recorded = snapshot.reviewRounds.find((r) => r.pieceId === pieceId && r.attempt === round);
      const text = await github.fileAt(reviewPath(run.parentIssueNumber, pieceId, round), branchHeadSha);
      const published = validateReviewDocument({ text, expected: { pieceId, round, headSha,
        acceptanceCheckCount: acceptanceChecks.length } }, 'history');
      if (!published.ok || !isDeepStrictEqual(recorded?.verdict, published.verdict)) throw new ApiFailure('TAKEOVER_UNAVAILABLE');
    }
  } catch (error) {
    if (error instanceof RunAccessLost) throw new ApiFailure(ACCESS_LOSS_PROBLEM[error.code]);
    throw error;
  }
}

/** Dependencies required to construct `takeoverPreview` and `takeover` command handlers. */
export interface TakeoverCommandsDeps {
  readonly store: RunStore;
  owned(requester: Requester, runId: string): RunRecord;
  fingerprint(kind: RequestKind, target: string, input: unknown): string;
  readonly instance?: { get(): FactoryInstanceIdentity } | undefined;
  readonly takeover?: RunTakeoverPort | undefined;
  readonly localTakeover?: ((owner: Requester, run: RunRecord) => RunTakeoverPort | undefined) | undefined;
  now(): number;
}

/**
 * Builds `takeoverPreview` and CAS-checked `takeover` command handlers for mirrored cross-device runs.
 */
export function createTakeoverCommands(deps: TakeoverCommandsDeps) {
  const { store, owned, fingerprint, now } = deps;

  function reconcilePendingTakeover(
    takeoverPort: RunTakeoverPort,
    requester: Requester,
    run: RunRecord,
    localInstance: FactoryInstanceIdentity,
    remote: RemoteRunSnapshot,
    intent: RunTakeoverIntent,
    extraReceipt?: { requesterId: string; requestId: string; fingerprint: string },
  ): void {
    let applied = false;
    store.atomic(() => {
      const current = store.run(run.id);
      if (current?.syncMode === 'mirrored') {
        takeoverPort.hydrateRemote(requester, run, remote);
        const afterHydrate = store.run(run.id);
        if (afterHydrate?.syncMode === 'mirrored') {
          if (afterHydrate.ownershipEpoch === intent.targetEpoch) {
            store.claimTakeover(run.id, {
              ownerDeviceId: localInstance.instanceId,
              ownerDeviceName: localInstance.deviceLabel,
              expectedEpoch: intent.expectedEpoch,
              ownershipEpoch: intent.targetEpoch,
              snapshotVersion: remote.snapshot.snapshotVersion,
              copilotAccountId: intent.copilotAccountId,
              connectionGeneration: intent.connectionGeneration,
              remoteBlobSha: remote.blobSha,
              intent: intent.intent,
              clearGuidance: intent.clearGuidance,
              factoryManagedTransfer: intent.factoryManagedTransfer,
              reconciled: true,
            });
          } else if (afterHydrate.ownershipEpoch === intent.expectedEpoch) {
            store.claimTakeover(run.id, {
              ownerDeviceId: localInstance.instanceId,
              ownerDeviceName: localInstance.deviceLabel,
              expectedEpoch: intent.expectedEpoch,
              ownershipEpoch: intent.targetEpoch,
              snapshotVersion: remote.snapshot.snapshotVersion,
              copilotAccountId: intent.copilotAccountId,
              connectionGeneration: intent.connectionGeneration,
              remoteBlobSha: remote.blobSha,
              intent: intent.intent,
              clearGuidance: intent.clearGuidance,
              factoryManagedTransfer: intent.factoryManagedTransfer,
            });
          }
        }
        applied = true;
      } else if (current?.syncMode === 'owned') {
        store.deleteTakeoverIntent(run.id);
        applied = true;
      }
      if (!store.receipt(intent.requesterId, intent.requestId, 'takeover', intent.fingerprint)) {
        store.recordRequest(intent.requesterId, intent.requestId, 'takeover', intent.fingerprint, run.id);
      }
      if (
        extraReceipt &&
        !store.receipt(extraReceipt.requesterId, extraReceipt.requestId, 'takeover', extraReceipt.fingerprint)
      ) {
        store.recordRequest(
          extraReceipt.requesterId,
          extraReceipt.requestId,
          'takeover',
          extraReceipt.fingerprint,
          run.id,
        );
      }
    });
    if (applied) {
      takeoverPort.recordCommitted(run, {
        commitSha: remote.headSha,
        blobSha: remote.blobSha,
        stateChanged: intent.intent === 'stop' || intent.factoryManagedTransfer,
      });
    }
  }

  return {
    async takeoverPreview(requester: Requester, runId: string): Promise<TakeoverPreviewDto> {
      const run = owned(requester, runId);
      const port = deps.localTakeover?.(requester, run) ?? deps.takeover;
      if (run.syncMode !== 'mirrored' || isTerminal(run.state) || !port) {
        throw new ApiFailure('TAKEOVER_UNAVAILABLE');
      }
      const existingIntent = store.getTakeoverIntent(runId);
      const remote = await port.readRemoteSnapshot(requester, run);
      if (!remote) throw new ApiFailure('TAKEOVER_UNAVAILABLE');
      const localInstance = deps.instance?.get();
      if (
        existingIntent &&
        localInstance !== undefined &&
        remote.snapshot.ownership.deviceId === localInstance.instanceId &&
        remote.snapshot.ownership.epoch === existingIntent.targetEpoch &&
        remote.blobSha === existingIntent.targetBlobSha
      ) {
        reconcilePendingTakeover(port, requester, run, localInstance, remote, existingIntent);
        throw new ApiFailure('TAKEOVER_UNAVAILABLE');
      }
      const remoteState = remote.snapshot.status.state as RunState;
      if (
        isTerminal(remoteState) ||
        (localInstance !== undefined && remote.snapshot.ownership.deviceId === localInstance.instanceId)
      ) {
        throw new ApiFailure('TAKEOVER_UNAVAILABLE');
      }
      const provenance = await port.inspectProvenance(requester, run, remote.headSha);
      const lastHeartbeatMs = Date.parse(remote.snapshot.ownership.lastHeartbeatAt);
      const liveDeviceWarning =
        Number.isFinite(lastHeartbeatMs) && now() - lastHeartbeatMs < LIVE_HEARTBEAT_WINDOW_MS;
      const pieceRetryGuidance = remote.snapshot.pieces
        .flatMap((piece) => {
          const guidance = sanitizeNullableNonEmpty(piece.retryGuidance, MAX_TAKEOVER_GUIDANCE_CHARS);
          if (guidance === null) return [];
          const title =
            sanitizeNullableNonEmpty(piece.title, MAX_TAKEOVER_PIECE_TITLE_CHARS) ?? piece.pieceId;
          return [{ pieceId: piece.pieceId, title, guidance }];
        })
        .slice(0, MAX_TAKEOVER_PREVIEW_PIECES);
      let conflictGuidance: string | null = null;
      for (let i = remote.snapshot.conflictAttempts.length - 1; i >= 0; i -= 1) {
        const cleaned = sanitizeNullableNonEmpty(
          remote.snapshot.conflictAttempts[i]!.guidance,
          MAX_TAKEOVER_GUIDANCE_CHARS,
        );
        if (cleaned !== null) {
          conflictGuidance = cleaned;
          break;
        }
      }
      return {
        runId: remote.snapshot.runId,
        ...(remote.local && { local: remote.local }),
        state: remoteState,
        workMode: remote.snapshot.config.workMode as RunRecord['workMode'],
        ownerDeviceName: sanitizeNullableNonEmpty(
          remote.snapshot.ownership.deviceName,
          MAX_TAKEOVER_DEVICE_NAME_CHARS,
        ),
        epoch: remote.snapshot.ownership.epoch,
        snapshotBlobSha: remote.blobSha,
        lastSnapshotAt: remote.snapshot.ownership.lastHeartbeatAt,
        liveDeviceWarning,
        provenanceVerified: provenance.verified,
        provenanceReason: provenance.verified
          ? null
          : (PROVENANCE_REASON_CODES[provenance.reason] ?? 'COMMIT_UNVERIFIED'),
        models: {
          planner: remote.snapshot.config.planner.model,
          implementer: remote.snapshot.config.implementer.model,
          reviewer: remote.snapshot.config.reviewer.model,
          merger: remote.snapshot.config.merger.model,
        },
        customInstructions: sanitizeNullableNonEmpty(
          remote.snapshot.config.customInstructions,
          MAX_TAKEOVER_GUIDANCE_CHARS,
        ),
        pendingFeedback: sanitizeNullableNonEmpty(
          remote.snapshot.status.pendingFeedback,
          MAX_TAKEOVER_GUIDANCE_CHARS,
        ),
        pieceRetryGuidance,
        conflictGuidance,
      };
    },
    async takeover(requester: Requester, runId: string, input: TakeoverRunDto): Promise<void> {
      const intent: 'resume' | 'stop' = input.intent === 'stop' ? 'stop' : 'resume';
      const clearGuidance = input.clearGuidance === true;
      const copilotAccountId = input.copilotAccountId ?? '';
      if (intent === 'resume' && !input.expectedBlobSha) {
        throw new ApiFailure('INVALID_REQUEST');
      }
      const signed = fingerprint('takeover', runId, {
        expectedEpoch: input.expectedEpoch,
        expectedBlobSha: input.expectedBlobSha ?? null,
        copilotAccountId,
        intent,
        clearGuidance,
        ...(input.local && { local: input.local }),
      });
      const initial = owned(requester, runId);
      if (store.receipt(requester.id, input.requestId, 'takeover', signed)) return;
      const local = deps.localTakeover?.(requester, initial);
      const takeoverPort = local ?? deps.takeover;
      if (initial.syncMode !== 'mirrored' || isTerminal(initial.state) || !takeoverPort || !deps.instance) {
        throw new ApiFailure('TAKEOVER_UNAVAILABLE');
      }
      if ((local ? !input.local?.confirmed || !input.expectedBlobSha : input.local !== undefined) ||
        (!copilotAccountId && (!local || intent !== 'stop'))) {
        throw new ApiFailure('INVALID_REQUEST');
      }
      const { connectionGeneration } = await takeoverPort.validateAccount(
        requester,
        initial,
        copilotAccountId,
        intent,
      );
      if (intent === 'resume') {
        const colliding = store.collidingActiveRun(initial.repoId, initial.workItemKey, initial.id);
        if (colliding && colliding.syncMode === 'owned') {
          throw new ApiFailure('RUN_ALREADY_ACTIVE');
        }
      }
      const existingIntent = store.getTakeoverIntent(runId);
      const remote = await takeoverPort.readRemoteSnapshot(requester, initial);
      if (!remote) throw new ApiFailure('TAKEOVER_UNAVAILABLE');
      if (store.receipt(requester.id, input.requestId, 'takeover', signed)) return;
      const localInstance = deps.instance.get();
      if (existingIntent) {
        const matchesPending =
          remote.snapshot.ownership.deviceId === localInstance.instanceId &&
          remote.snapshot.ownership.epoch === existingIntent.targetEpoch &&
          remote.blobSha === existingIntent.targetBlobSha;
        if (matchesPending) {
          if (input.requestId === existingIntent.requestId && signed !== existingIntent.fingerprint) {
            throw new ApiFailure('REQUEST_ID_REUSED');
          }
          const sameTakeover =
            input.expectedEpoch === existingIntent.expectedEpoch &&
            (input.expectedBlobSha ?? null) === existingIntent.expectedBlobSha &&
            intent === existingIntent.intent &&
            clearGuidance === existingIntent.clearGuidance &&
            copilotAccountId === existingIntent.copilotAccountId;
          reconcilePendingTakeover(
            takeoverPort,
            requester,
            initial,
            localInstance,
            remote,
            existingIntent,
            sameTakeover && input.requestId !== existingIntent.requestId
              ? { requesterId: requester.id, requestId: input.requestId, fingerprint: signed }
              : undefined,
          );
          if (sameTakeover) return;
          throw new ApiFailure('RUN_STATE_CHANGED');
        }
        if (remote.snapshot.ownership.epoch >= existingIntent.targetEpoch) {
          store.deleteTakeoverIntent(runId);
          takeoverPort.hydrateRemote(requester, initial, remote);
          throw new ApiFailure('RUN_STATE_CHANGED');
        }
      }
      const remoteState = remote.snapshot.status.state as RunState;
      const mirror = store.run(runId);
      if (!mirror || mirror.syncMode !== 'mirrored' || mirror.ownershipEpoch > remote.snapshot.ownership.epoch ||
          (mirror.ownershipEpoch === remote.snapshot.ownership.epoch && mirror.snapshotVersion > remote.snapshot.snapshotVersion)) {
        throw new ApiFailure('RUN_STATE_CHANGED');
      }
      if (
        isTerminal(remoteState) ||
        (remote.local && (input.local?.artifactHead !== remote.headSha ||
          input.local.targetSha !== remote.local.targetSha || input.local.runSha !== remote.local.runSha)) ||
        remote.snapshot.ownership.epoch !== input.expectedEpoch ||
        remote.snapshot.ownership.deviceId === localInstance.instanceId ||
        (input.expectedBlobSha !== undefined && remote.blobSha !== input.expectedBlobSha)
      ) {
        takeoverPort.hydrateRemote(requester, initial, remote);
        throw new ApiFailure('RUN_STATE_CHANGED');
      }
      if (intent === 'resume' && !remote.local &&
          remote.snapshot.pieces.some((p) => p.reviewControl?.decision?.disposition === 'accepted')) {
        await verifyAcceptedVerdicts(takeoverPort, mirror, remote.snapshot);
        const fresh = await takeoverPort.validateAccount(requester, mirror, copilotAccountId, intent);
        if (store.receipt(requester.id, input.requestId, 'takeover', signed)) return;
        if (fresh.connectionGeneration !== connectionGeneration || !isDeepStrictEqual(owned(requester, runId), mirror)) {
          throw new ApiFailure('RUN_STATE_CHANGED');
        }
      }
      // Even a legacy replacement must not roll back known progress or bypass a rejected hydration.
      if (mirror.remoteBlobSha !== remote.blobSha) {
        takeoverPort.hydrateRemote(requester, initial, remote);
        if (store.run(runId)?.remoteBlobSha !== remote.blobSha) throw new ApiFailure('RUN_STATE_CHANGED');
      }

      const at = now();
      const isoNow = new Date(at).toISOString();
      const nextEpoch = input.expectedEpoch + 1;
      const nextSnapshotVersion = remote.snapshot.snapshotVersion + 1;
      const factoryManagedTransfer = intent === 'resume' && remote.snapshot.config.workMode === 'factory_managed';
      const hold = remote.snapshot.phaseHold;
      const nextStatus = {
        pendingFeedback: clearGuidance ? null : remote.snapshot.status.pendingFeedback,
        ...(intent === 'stop'
          ? { state: 'stopping' as const, resumeState: null }
          : hold ? {}
          : factoryManagedTransfer
            ? {
                state: 'needs_attention' as const,
                attentionCode: 'LOCAL_SESSION_TRANSFERRED',
                attentionNote: null,
                resumeState: RESUMABLE_RUN_STATES.has(remoteState)
                  ? remoteState
                  : remote.snapshot.status.resumeState,
              }
            : remoteState === 'needs_attention' && remote.snapshot.status.attentionCode === pieceDecisionAttention
              ? { state: 'working' as const, resumeState: null, attentionCode: null, attentionNote: null }
              : {}),
      };

      const deactivatedImplementerPieces = new Set<string>();
      const deactivatedReviewerPieces = new Set<string>();
      if (factoryManagedTransfer) {
        for (const session of remote.snapshot.sessions) {
          if (session.workMode === 'factory_managed' && session.active && session.pieceId !== null) {
            if (session.role === 'implementer') deactivatedImplementerPieces.add(session.pieceId);
            else if (session.role === 'reviewer') deactivatedReviewerPieces.add(session.pieceId);
          }
        }
      }

      const nextSessions =
        remote.snapshot.config.workMode === 'factory_managed'
          ? remote.snapshot.sessions.map((session) =>
              session.workMode === 'factory_managed' && session.active
                ? { ...session, active: false, updatedAt: isoNow }
                : session,
            )
          : remote.snapshot.sessions;

      const remainingActiveImplementer = new Set(
        nextSessions
          .filter((s) => s.active && s.role === 'implementer' && s.pieceId !== null)
          .map((s) => s.pieceId!),
      );
      const remainingActiveReviewer = new Set(
        nextSessions
          .filter((s) => s.active && s.role === 'reviewer' && s.pieceId !== null)
          .map((s) => s.pieceId!),
      );

      const nextPieces = remote.snapshot.pieces.map((piece) => {
        let nextBlocker = piece.blocker;
        let blockerChanged = false;
        if (factoryManagedTransfer && !hold && !piece.reviewControl?.decision &&
            (piece.blocker === null || piece.blocker === 'agent_waiting')) {
          if (
            piece.state === 'in_review' &&
            (deactivatedReviewerPieces.has(piece.pieceId) || !remainingActiveReviewer.has(piece.pieceId))
          ) {
            nextBlocker = 'reviewer_failed';
            blockerChanged = true;
          } else if (
            (piece.state === 'implementing' || piece.state === 'revising') &&
            (deactivatedImplementerPieces.has(piece.pieceId) || !remainingActiveImplementer.has(piece.pieceId))
          ) {
            nextBlocker = 'implementer_failed';
            blockerChanged = true;
          } else if (deactivatedImplementerPieces.has(piece.pieceId)) {
            nextBlocker = 'implementer_failed';
            blockerChanged = true;
          } else if (deactivatedReviewerPieces.has(piece.pieceId)) {
            nextBlocker = 'reviewer_failed';
            blockerChanged = true;
          }
        }
        return {
          ...piece,
          ...(clearGuidance && { retryGuidance: null }),
          ...(blockerChanged && { blocker: nextBlocker, updatedAt: isoNow }),
        };
      });

      const deviceName = remote.local ? 'Local factory' : localInstance.deviceLabel;
      const nextActivity: RunBranchSnapshot['activity'] = [
        ...remote.snapshot.activity,
        {
          pieceId: null,
          kind: 'note',
          label: clipUtf16(
            `Taken over by ${deviceName} (epoch ${nextEpoch})`,
            MAX_TAKEOVER_ACTIVITY_LABEL_CHARS,
          ),
          occurredAt: isoNow,
        },
      ].slice(-RUN_SNAPSHOT_MAX_ACTIVITY);

      const changes = {
        ownership: {
          deviceId: clipUtf16(localInstance.instanceId, MAX_TAKEOVER_DEVICE_ID_CHARS),
          deviceName: clipUtf16(deviceName, MAX_TAKEOVER_DEVICE_NAME_CHARS),
          epoch: nextEpoch,
          claimedAt: isoNow,
          lastHeartbeatAt: isoNow,
        },
        snapshotVersion: nextSnapshotVersion,
        updatedAt: isoNow,
        ...(hold && { phaseHold: { ...hold, id: transferredHoldId(runId, hold.id, nextEpoch) } }),
        pieces: nextPieces,
        sessions: nextSessions,
        conflictAttempts: clearGuidance
          ? remote.snapshot.conflictAttempts.map((attempt) => ({ ...attempt, guidance: null }))
          : remote.snapshot.conflictAttempts,
        effects: remote.snapshot.effects.map((effect) =>
          effect.state === 'in_flight'
            ? { ...effect, state: 'uncertain' as const, updatedAt: isoNow }
            : effect,
        ),
        activity: nextActivity,
      };

      const customInstructions = clearGuidance ? null : remote.snapshot.config.customInstructions;
      const encode = () => {
        if (remote.local) {
          const snapshot: LocalCheckpoint = {
            ...remote.snapshot, ...changes, status: { ...remote.snapshot.status, ...nextStatus },
            config: { ...remote.snapshot.config, customInstructions },
          };
          return { snapshot, bytes: encodeCheckpoint(snapshot) };
        }
        return encodeTakeoverSnapshot({
          ...remote.snapshot, ...changes, status: { ...remote.snapshot.status, ...nextStatus },
          config: { ...remote.snapshot.config, customInstructions },
        }, { repositoryId: initial.providerRepoId, runId: initial.id });
      };
      const encoded = encode();
      const targetBlobSha = createHash('sha1')
        .update(`blob ${encoded.bytes.length}\0`)
        .update(encoded.bytes)
        .digest('hex');
      const savedIntent = store.saveTakeoverIntent({
        runId,
        requesterId: requester.id,
        requestId: input.requestId,
        fingerprint: signed,
        expectedEpoch: input.expectedEpoch,
        targetEpoch: nextEpoch,
        expectedBlobSha: input.expectedBlobSha ?? null,
        targetBlobSha,
        copilotAccountId,
        connectionGeneration,
        intent,
        clearGuidance,
        factoryManagedTransfer,
      });

      const commitMessage =
        intent === 'stop'
          ? `Stop run ${initial.id} from ${localInstance.deviceLabel} (epoch ${nextEpoch})`
          : `Take over run ${initial.id} on ${localInstance.deviceLabel} (epoch ${nextEpoch})`;
      let committed: { commitSha: string; blobSha: string };
      try {
        committed = await takeoverPort.commitSnapshot(requester, initial, {
          snapshot: encoded.snapshot,
          ...(remote.local && { local: remote.local }),
          bytes: encoded.bytes,
          commitMessage,
          expectedHeadSha: remote.headSha,
        });
      } catch (error) {
        if (error instanceof ApiFailure && error.code === 'RUN_STATE_CHANGED') {
          const afterError = await takeoverPort.readRemoteSnapshot(requester, initial).catch(() => null);
          if (
            afterError &&
            afterError.snapshot.ownership.deviceId === localInstance.instanceId &&
            afterError.snapshot.ownership.epoch === nextEpoch &&
            afterError.blobSha === targetBlobSha
          ) {
            reconcilePendingTakeover(takeoverPort, requester, initial, localInstance, afterError, savedIntent);
            return;
          }
          if (afterError) {
            store.deleteTakeoverIntent(runId);
          }
        }
        throw error;
      }

      let applied = false;
      store.atomic(() => {
        if (store.receipt(requester.id, input.requestId, 'takeover', signed)) return;
        takeoverPort.hydrateRemote(requester, initial, remote);
        store.claimTakeover(runId, {
          ownerDeviceId: localInstance.instanceId,
          ownerDeviceName: localInstance.deviceLabel,
          expectedEpoch: input.expectedEpoch,
          ownershipEpoch: nextEpoch,
          snapshotVersion: nextSnapshotVersion,
          copilotAccountId,
          connectionGeneration,
          remoteBlobSha: committed.blobSha,
          intent,
          clearGuidance,
          factoryManagedTransfer,
        });
        store.recordRequest(requester.id, input.requestId, 'takeover', signed, runId);
        applied = true;
      });

      if (applied) {
        takeoverPort.recordCommitted(initial, {
          commitSha: committed.commitSha,
          blobSha: committed.blobSha,
          stateChanged: encoded.snapshot.status.state !== remoteState || factoryManagedTransfer,
        });
      }
    },
  };
}
