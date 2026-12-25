import { createHash } from 'node:crypto';
import type { CopilotAccountsDto } from '../../../../shared/slices/identity/schemas.js';
import type { TakeoverPreviewDto, TakeoverRunDto } from '../../../../shared/slices/runs/schemas.js';
import type { Requester } from '../../../../shared/core/types.js';
import {
  matchesRunRuntime,
  parseRunBranchSnapshot,
  RUN_SNAPSHOT_MAX_BYTES,
  type RunBranchSnapshot,
} from '../../../../shared/slices/artifacts/branch-metadata.js';
import { runSnapshotPath } from '../../../../shared/slices/artifacts/manifest.js';
import type { LocalCheckpoint } from '../../../../shared/slices/artifacts/local-records.js';
import { ApiFailure } from '../../../core/http/problems.js';
import { logEvent } from '../../../core/telemetry/logger.js';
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
import { neutralizeGitHubText } from '../instructions/shared-instructions.js';
import { check, isTerminal } from '../states.js';
import type { RequestKind, RunStore, RunTakeoverIntent } from '../store/store.js';
import type { RunRecord, RunState } from '../types.js';
import {
  LIVE_HEARTBEAT_WINDOW_MS,
  MAX_TAKEOVER_DEVICE_NAME_CHARS,
  MAX_TAKEOVER_GUIDANCE_CHARS,
  MAX_TAKEOVER_PIECE_TITLE_CHARS,
  MAX_TAKEOVER_PREVIEW_PIECES,
  PROVENANCE_REASON_CODES,
} from './constants.js';
import {
  buildTakeoverSnapshot,
  clipUtf16,
  type LocalProof,
  type RemoteRunSnapshot,
  type TakeoverSnapshot,
} from './takeover-snapshot.js';

/** Port abstracting artifact-branch snapshot reads, provenance verification, and CAS commits during takeover. */
export interface RunTakeoverPort {
  readRemoteSnapshot(requester: Requester, run: RunRecord): Promise<RemoteRunSnapshot | null>;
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
  ): Promise<{
    commitSha: string;
    blobSha: string;
    /** Set when the commit followed others that this device has not read. Call it once the takeover is recorded. */
    hydrateHead?: (() => Promise<void>) | undefined;
  }>;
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
interface ArtifactTakeoverPortDeps {
  readonly store: RunStore;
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

  // A snapshot read at an older head must not replace the blob that the current head recorded.
  function recordSyncedRun(run: RunRecord, headSha: string, blobSha: string): void {
    if (artifacts.getBranchStatus({ id: run.requesterId }, run.connectionId)?.lastFactoryCommitSha !== headSha) return;
    metadata?.recordSyncedBlobs(run.connectionId, headSha, [{ repositoryPath: runSnapshotPath(run.id), blobSha }]);
  }

  return {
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
      if (!snapshot) return null;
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
      const hydrate = async (headSha: string) => {
        await metadataSync?.hydrateConnection?.(requester, run.connectionId, headSha).catch(() => {});
      };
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
        if (fastForwardedHeadSha !== null) await hydrate(fastForwardedHeadSha);
        throw error;
      }
      const blobSha =
        result.blobs.find((item) => item.repositoryPath === path)?.blobSha ??
        createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
      return {
        commitSha: result.commitSha,
        blobSha,
        hydrateHead: fastForwardedHeadSha === null ? undefined : () => hydrate(result.commitSha),
      };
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
      recordSyncedRun(run, remote.headSha, remote.blobSha);
    },
    recordCommitted(run, { commitSha, blobSha, stateChanged }) {
      recordSyncedRun(run, commitSha, blobSha);
      metadata?.cancelOutbox(run.connectionId, 'run', run.id);
      if (stateChanged) {
        metadataSync?.notifyWorkItemRunChanged(run.connectionId, run.requesterId, run.workItemKey);
      }
    },
  };
}

function sanitizeNullableNonEmpty(raw: string | null | undefined, maxLength: number): string | null {
  if (raw === null || raw === undefined) return null;
  const cleaned = clipUtf16(neutralizeGitHubText(raw.replace(/\0/g, '')), maxLength);
  return cleaned.trim().length === 0 ? null : cleaned;
}

/** What a takeover request asks for, with its defaults. */
type TakeoverChoice = ReturnType<typeof readTakeoverRequest>;
/** The commit that published a takeover. */
type PublishedTakeover = Awaited<ReturnType<RunTakeoverPort['commitSnapshot']>>;

/** A takeover request that this device can try, and what it read to try it. */
interface TakeoverAttempt {
  readonly requester: Requester;
  readonly run: RunRecord;
  readonly port: RunTakeoverPort;
  readonly device: FactoryInstanceIdentity;
  readonly input: TakeoverRunDto;
  readonly choice: TakeoverChoice;
  readonly signed: string;
  readonly connectionGeneration: number;
  readonly remote: RemoteRunSnapshot;
}

/** Reads what the request asks for. Resuming needs the snapshot that the owner saw. */
function readTakeoverRequest(input: TakeoverRunDto) {
  const intent: 'resume' | 'stop' = input.intent === 'stop' ? 'stop' : 'resume';
  if (intent === 'resume' && !input.expectedBlobSha) throw new ApiFailure('INVALID_REQUEST');
  return { intent, clearGuidance: input.clearGuidance === true, copilotAccountId: input.copilotAccountId ?? '' };
}

/** What the request signs. Stored receipts and intents are compared with its fingerprint, so its keys keep their order. */
function signedTakeover(input: TakeoverRunDto, { intent, clearGuidance, copilotAccountId }: TakeoverChoice) {
  return {
    expectedEpoch: input.expectedEpoch,
    expectedBlobSha: input.expectedBlobSha ?? null,
    copilotAccountId,
    intent,
    clearGuidance,
    ...(input.local && { local: input.local }),
  };
}

/**
 * What makes the request impossible for `run`, or `null`. The run must be mirrored and unfinished. A Classic Git takeover
 * carries the claim that the owner confirmed and the snapshot they saw, and only stopping one needs no account.
 */
function requestProblem(
  run: RunRecord,
  local: boolean,
  input: TakeoverRunDto,
  { intent, copilotAccountId }: TakeoverChoice,
): 'TAKEOVER_UNAVAILABLE' | 'INVALID_REQUEST' | null {
  if (run.syncMode !== 'mirrored' || isTerminal(run.state)) return 'TAKEOVER_UNAVAILABLE';
  const unconfirmed = local ? !input.local?.confirmed || !input.expectedBlobSha : input.local !== undefined;
  const accountMissing = !copilotAccountId && (!local || intent !== 'stop');
  return unconfirmed || accountMissing ? 'INVALID_REQUEST' : null;
}

/** Whether this device's takeover `intent` arrived: the run shows its epoch and snapshot, owned by `device`. */
function arrived(remote: RemoteRunSnapshot, intent: RunTakeoverIntent, device: FactoryInstanceIdentity): boolean {
  return remote.snapshot.ownership.deviceId === device.instanceId &&
    remote.snapshot.ownership.epoch === intent.targetEpoch &&
    remote.blobSha === intent.targetBlobSha;
}

/** Whether the request asks for the same takeover as the earlier `intent`, and can finish with it. */
function asksTheSame({ input, choice }: TakeoverAttempt, intent: RunTakeoverIntent): boolean {
  return input.expectedEpoch === intent.expectedEpoch &&
    (input.expectedBlobSha ?? null) === intent.expectedBlobSha &&
    choice.intent === intent.intent &&
    choice.clearGuidance === intent.clearGuidance &&
    choice.copilotAccountId === intent.copilotAccountId;
}

/** Which branch of a Classic Git run moved since the owner confirmed where it stood, or `null`. */
function movedBranchReason(remote: RemoteRunSnapshot, claim: TakeoverRunDto['local']): string | null {
  if (!remote.local) return null;
  return check(claim?.artifactHead === remote.headSha, 'ARTIFACT_BRANCH_MOVED')
    ?? check(claim?.targetSha === remote.local.targetSha, 'TARGET_BRANCH_MOVED')
    ?? check(claim?.runSha === remote.local.runSha, 'RUN_BRANCH_MOVED');
}

/** What changed in the run since the owner saw it, or `null` when it is still what they saw. */
function changedReason({ remote, input, device }: TakeoverAttempt): string | null {
  const { ownership, status } = remote.snapshot;
  return check(!isTerminal(status.state as RunState), 'RUN_FINISHED')
    ?? movedBranchReason(remote, input.local)
    ?? check(ownership.epoch === input.expectedEpoch, 'EPOCH_CHANGED')
    ?? check(ownership.deviceId !== device.instanceId, 'ALREADY_OWNED_HERE')
    ?? check(input.expectedBlobSha === undefined || remote.blobSha === input.expectedBlobSha, 'SNAPSHOT_CHANGED');
}

/** Dependencies required to construct `takeoverPreview` and `takeover` command handlers. */
interface TakeoverCommandsDeps {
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

  async function readTakeoverSnapshot(port: RunTakeoverPort, requester: Requester, run: RunRecord) {
    const remote = await port.readRemoteSnapshot(requester, run);
    if (!remote || !matchesRunRuntime(remote.snapshot, run.workMode)) throw new ApiFailure('TAKEOVER_UNAVAILABLE');
    return remote;
  }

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

  /** Checks that the account can run the work, and that no run this device owns works on the same issue. Returns its generation. */
  async function connectionFor(port: RunTakeoverPort, requester: Requester, run: RunRecord, choice: TakeoverChoice) {
    const { connectionGeneration } = await port.validateAccount(requester, run, choice.copilotAccountId, choice.intent);
    if (choice.intent === 'resume' && store.collidingActiveRun(run.repoId, run.workItemKey, run.id)?.syncMode === 'owned') {
      throw new ApiFailure('RUN_ALREADY_ACTIVE');
    }
    return connectionGeneration;
  }

  /**
   * Finishes or drops an earlier takeover of this device that was saved but not recorded. Returns `true` when the request
   * asks for the same takeover, which is then done. Throws when the request asks for another, or the run moved past it.
   */
  function settleEarlierTakeover(attempt: TakeoverAttempt, earlier: RunTakeoverIntent): boolean {
    const { requester, run, port, device, input, signed, remote } = attempt;
    if (arrived(remote, earlier, device)) {
      if (input.requestId === earlier.requestId && signed !== earlier.fingerprint) throw new ApiFailure('REQUEST_ID_REUSED');
      const same = asksTheSame(attempt, earlier);
      const receipt = same && input.requestId !== earlier.requestId
        ? { requesterId: requester.id, requestId: input.requestId, fingerprint: signed }
        : undefined;
      reconcilePendingTakeover(port, requester, run, device, remote, earlier, receipt);
      if (same) return true;
      throw new ApiFailure('RUN_STATE_CHANGED');
    }
    if (remote.snapshot.ownership.epoch < earlier.targetEpoch) return false;
    store.deleteTakeoverIntent(run.id);
    port.hydrateRemote(requester, run, remote);
    throw new ApiFailure('RUN_STATE_CHANGED');
  }

  /** Refuses a run that is no longer what the owner saw: logs what changed, and shows them the run as it is now. */
  function refuseIfChanged(attempt: TakeoverAttempt): void {
    const reason = changedReason(attempt);
    if (reason === null) return;
    logEvent('warn', 'RUN_TAKEOVER_REFUSED', { 'run.id': attempt.run.id, 'reason.code': reason });
    attempt.port.hydrateRemote(attempt.requester, attempt.run, attempt.remote);
    throw new ApiFailure('RUN_STATE_CHANGED');
  }

  /**
   * After the run moved during the commit, reads it again. When it shows the commit of `savedIntent`, records the takeover
   * from it and returns `true`. Otherwise drops the intent, if the run could be read.
   */
  async function settleMovedCommit({ requester, run, port, device }: TakeoverAttempt, savedIntent: RunTakeoverIntent) {
    const afterError = await readTakeoverSnapshot(port, requester, run).catch(() => null);
    if (afterError && arrived(afterError, savedIntent, device)) {
      reconcilePendingTakeover(port, requester, run, device, afterError, savedIntent);
      return true;
    }
    if (afterError) store.deleteTakeoverIntent(run.id);
    return false;
  }

  /**
   * Saves the intent before it publishes `next`, so that a crash in between can be repaired. Records the takeover as soon
   * as the commit returns, before any other request runs, so that none sees the run published here but not owned here.
   * When the run moved during the commit but shows it after all, the takeover is recorded from the intent instead.
   */
  async function publishTakeover(attempt: TakeoverAttempt, next: TakeoverSnapshot): Promise<void> {
    const { requester, run, port, device, input, choice, signed, remote } = attempt;
    const savedIntent = store.saveTakeoverIntent({
      runId: run.id, requesterId: requester.id, requestId: input.requestId, fingerprint: signed,
      expectedEpoch: input.expectedEpoch, targetEpoch: next.nextEpoch, expectedBlobSha: input.expectedBlobSha ?? null,
      targetBlobSha: createHash('sha1').update(`blob ${next.bytes.length}\0`).update(next.bytes).digest('hex'),
      copilotAccountId: choice.copilotAccountId, connectionGeneration: attempt.connectionGeneration, intent: choice.intent,
      clearGuidance: choice.clearGuidance, factoryManagedTransfer: next.factoryManagedTransfer,
    });
    const commitMessage = choice.intent === 'stop'
      ? `Stop run ${run.id} from ${device.deviceLabel} (epoch ${next.nextEpoch})`
      : `Take over run ${run.id} on ${device.deviceLabel} (epoch ${next.nextEpoch})`;
    let committed: PublishedTakeover;
    try {
      committed = await port.commitSnapshot(requester, run, {
        snapshot: next.snapshot,
        ...(remote.local && { local: remote.local }),
        bytes: next.bytes,
        commitMessage,
        expectedHeadSha: remote.headSha,
      });
    } catch (error) {
      const moved = error instanceof ApiFailure && error.code === 'RUN_STATE_CHANGED';
      if (moved && await settleMovedCommit(attempt, savedIntent)) return;
      throw error;
    }
    await recordTakeover(attempt, next, committed);
  }

  /** Records the takeover in one transaction, unless the same request finished while this one waited for the commit. */
  async function recordTakeover(attempt: TakeoverAttempt, next: TakeoverSnapshot, committed: PublishedTakeover) {
    const { requester, run, port, device, input, choice, signed } = attempt;
    let applied = false;
    store.atomic(() => {
      if (store.receipt(requester.id, input.requestId, 'takeover', signed)) return;
      port.hydrateRemote(requester, run, attempt.remote);
      store.claimTakeover(run.id, {
        ownerDeviceId: device.instanceId,
        ownerDeviceName: device.deviceLabel,
        expectedEpoch: input.expectedEpoch,
        ownershipEpoch: next.nextEpoch,
        snapshotVersion: next.nextSnapshotVersion,
        copilotAccountId: choice.copilotAccountId,
        connectionGeneration: attempt.connectionGeneration,
        remoteBlobSha: committed.blobSha,
        intent: choice.intent,
        clearGuidance: choice.clearGuidance,
        factoryManagedTransfer: next.factoryManagedTransfer,
      });
      store.recordRequest(requester.id, input.requestId, 'takeover', signed, run.id);
      applied = true;
    });
    if (applied) {
      port.recordCommitted(run, {
        commitSha: committed.commitSha,
        blobSha: committed.blobSha,
        stateChanged: choice.intent === 'stop' || next.factoryManagedTransfer,
      });
    }
    await committed.hydrateHead?.();
  }

  return {
    async takeoverPreview(requester: Requester, runId: string): Promise<TakeoverPreviewDto> {
      const run = owned(requester, runId);
      const port = deps.localTakeover?.(requester, run) ?? deps.takeover;
      if (run.syncMode !== 'mirrored' || isTerminal(run.state) || !port) {
        throw new ApiFailure('TAKEOVER_UNAVAILABLE');
      }
      const existingIntent = store.getTakeoverIntent(runId);
      const remote = await readTakeoverSnapshot(port, requester, run);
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
      const choice = readTakeoverRequest(input);
      const signed = fingerprint('takeover', runId, signedTakeover(input, choice));
      const initial = owned(requester, runId);
      const replayed = () => store.receipt(requester.id, input.requestId, 'takeover', signed);
      if (replayed()) return;
      const local = deps.localTakeover?.(requester, initial);
      const port = local ?? deps.takeover;
      if (!port || !deps.instance) throw new ApiFailure('TAKEOVER_UNAVAILABLE');
      const problem = requestProblem(initial, local !== undefined, input, choice);
      if (problem) throw new ApiFailure(problem);
      const connectionGeneration = await connectionFor(port, requester, initial, choice);
      const earlier = store.getTakeoverIntent(runId);
      const remote = await readTakeoverSnapshot(port, requester, initial);
      if (replayed()) return;
      const device = deps.instance.get();
      const attempt = { requester, run: initial, port, device, input, choice, signed, connectionGeneration, remote };
      if (earlier && settleEarlierTakeover(attempt, earlier)) return;
      refuseIfChanged(attempt);
      const next = buildTakeoverSnapshot({
        remote, run: initial, device, intent: choice.intent, clearGuidance: choice.clearGuidance,
        expectedEpoch: input.expectedEpoch, at: now(),
      });
      await publishTakeover(attempt, next);
    },
  };
}
