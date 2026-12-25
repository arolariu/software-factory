import {
  RUN_SNAPSHOT_MAX_ACTIVITY,
  type RunBranchSnapshot,
} from '../../../../shared/slices/artifacts/branch-metadata.js';
import type { LocalCheckpoint, LocalRunArchive } from '../../../../shared/slices/artifacts/local-records.js';
import type { TakeoverPreviewDto } from '../../../../shared/slices/runs/schemas.js';
import { ApiFailure } from '../../../core/http/problems.js';
import type { FactoryInstanceIdentity } from '../../settings/types.js';
import { encodeCheckpoint } from '../local-checkpoint.js';
import { compactRunBranchSnapshot } from '../snapshot-codec.js';
import { RESUMABLE_RUN_STATES } from '../store/constants.js';
import type { PieceBlocker, RunRecord, RunState } from '../types.js';
import {
  MAX_TAKEOVER_ACTIVITY_LABEL_CHARS,
  MAX_TAKEOVER_DEVICE_ID_CHARS,
  MAX_TAKEOVER_DEVICE_NAME_CHARS,
} from './constants.js';

/** Where the branches of a Classic Git run stood when the owner previewed its takeover. */
export type LocalProof = NonNullable<TakeoverPreviewDto['local']>;
/** Remote run snapshot blob and commit metadata read from the repository artifact branch, or from Classic Git. */
export type RemoteRunSnapshot = {
  snapshot: RunBranchSnapshot;
  blobSha: string;
  headSha: string;
  local?: never;
} | (LocalRunArchive & { local: LocalProof });
type Snapshot = RemoteRunSnapshot['snapshot'];
type AgentRole = 'implementer' | 'reviewer';
/** The pieces whose agent of each role the takeover stopped. */
type StoppedAgents = Record<AgentRole, ReadonlySet<string | null>>;

/** Who takes over the run read as `remote`, for what, and when. */
interface TakeoverSnapshotInput {
  readonly remote: RemoteRunSnapshot;
  readonly run: Pick<RunRecord, 'id' | 'providerRepoId'>;
  readonly device: FactoryInstanceIdentity;
  readonly intent: 'resume' | 'stop';
  readonly clearGuidance: boolean;
  readonly expectedEpoch: number;
  /** The time of the takeover, read once. */
  readonly at: number;
}

/** The snapshot that a takeover publishes, its bytes, and what it changes. */
export interface TakeoverSnapshot {
  readonly snapshot: RunBranchSnapshot | LocalCheckpoint;
  readonly bytes: Buffer;
  readonly nextEpoch: number;
  readonly nextSnapshotVersion: number;
  readonly factoryManagedTransfer: boolean;
}

/** Cuts `text` to at most `maxLength` UTF-16 code units, without splitting a character. */
export function clipUtf16(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  let clipped = '';
  for (const ch of text) {
    if (clipped.length + ch.length > maxLength) break;
    clipped += ch;
  }
  return clipped;
}

function encodeTakeoverSnapshot(
  candidate: RunBranchSnapshot,
  expected: { repositoryId: string; runId: string },
): { snapshot: RunBranchSnapshot; bytes: Buffer } {
  try {
    return compactRunBranchSnapshot(candidate, expected);
  } catch {
    throw new ApiFailure('INTERNAL_ERROR');
  }
}

/** The status after the takeover: stopping, or waiting for the owner after a transfer. Keeps the owner's feedback unless cleared. */
function nextStatus(status: Snapshot['status'], intent: 'resume' | 'stop', clearGuidance: boolean, transfer: boolean) {
  const remoteState = status.state as RunState;
  return {
    pendingFeedback: clearGuidance ? null : status.pendingFeedback,
    ...(intent === 'stop'
      ? { state: 'stopping' as const, resumeState: null }
      : transfer
        ? {
            state: 'needs_attention' as const,
            attentionCode: 'LOCAL_SESSION_TRANSFERRED',
            attentionNote: null,
            resumeState: RESUMABLE_RUN_STATES.includes(remoteState) ? remoteState : status.resumeState,
          }
        : {}),
  };
}

/**
 * The sessions after the takeover. The agents of a factory-managed run worked on the other device, so all of them stop:
 * `readTakeoverSnapshot` accepted the snapshot only because every session has the work mode of the run.
 */
function nextSessions(snapshot: Snapshot, isoNow: string) {
  if (snapshot.config.workMode !== 'factory_managed') return snapshot.sessions;
  return snapshot.sessions.map((session) =>
    session.active ? { ...session, active: false, updatedAt: isoNow } : session,
  );
}

/** The pieces that had an active agent with `role` before the takeover stopped them. */
function activePieces(sessions: readonly { active: boolean; role: string; pieceId: string | null }[], role: AgentRole) {
  return new Set(sessions.filter((session) => session.active && session.role === role).map((session) => session.pieceId));
}

/**
 * The blocker of a piece after a transfer stopped every agent of the run, or `null` to keep its own. A piece in review or
 * in work lost its agent. A piece blocked by something other than an agent stays blocked by it.
 */
function blockerAfterTransfer(
  piece: { pieceId: string; state: string; blocker: string | null },
  stopped: StoppedAgents,
): PieceBlocker | null {
  if (piece.blocker !== null && piece.blocker !== 'agent_waiting') return null;
  if (piece.state === 'in_review') return 'reviewer_failed';
  if (piece.state === 'implementing' || piece.state === 'revising') return 'implementer_failed';
  if (stopped.implementer.has(piece.pieceId)) return 'implementer_failed';
  return stopped.reviewer.has(piece.pieceId) ? 'reviewer_failed' : null;
}

/** The pieces after the takeover, without the owner's retry guidance if cleared, and failed where a transfer stopped their agent. */
function nextPieces(snapshot: Snapshot, transfer: boolean, clearGuidance: boolean, isoNow: string) {
  const stopped = {
    implementer: activePieces(snapshot.sessions, 'implementer'),
    reviewer: activePieces(snapshot.sessions, 'reviewer'),
  };
  return snapshot.pieces.map((piece) => {
    const blocker = transfer ? blockerAfterTransfer(piece, stopped) : null;
    return {
      ...piece,
      ...(clearGuidance && { retryGuidance: null }),
      ...(blocker !== null && { blocker, updatedAt: isoNow }),
    };
  });
}

/** The activity with a note of the takeover, keeping as many of the newest entries as a snapshot holds. */
function nextActivity(activity: Snapshot['activity'], note: string, isoNow: string): RunBranchSnapshot['activity'] {
  return [
    ...activity,
    { pieceId: null, kind: 'note' as const, label: clipUtf16(note, MAX_TAKEOVER_ACTIVITY_LABEL_CHARS), occurredAt: isoNow },
  ].slice(-RUN_SNAPSHOT_MAX_ACTIVITY);
}

/**
 * The snapshot that hands the run read as `remote` to `device`: the next epoch and version, the owner's choices, and the
 * agents of the other device stopped. Its keys keep the order of `remote`, because its bytes are hashed and published.
 */
export function buildTakeoverSnapshot(input: TakeoverSnapshotInput): TakeoverSnapshot {
  const { remote, intent, clearGuidance } = input;
  const isoNow = new Date(input.at).toISOString();
  const nextEpoch = input.expectedEpoch + 1;
  const nextSnapshotVersion = remote.snapshot.snapshotVersion + 1;
  const factoryManagedTransfer = intent === 'resume' && remote.snapshot.config.workMode === 'factory_managed';
  const deviceName = remote.local ? 'Local factory' : input.device.deviceLabel;
  const changes = {
    ownership: {
      deviceId: clipUtf16(input.device.instanceId, MAX_TAKEOVER_DEVICE_ID_CHARS),
      deviceName: clipUtf16(deviceName, MAX_TAKEOVER_DEVICE_NAME_CHARS),
      epoch: nextEpoch,
      claimedAt: isoNow,
      lastHeartbeatAt: isoNow,
    },
    snapshotVersion: nextSnapshotVersion,
    updatedAt: isoNow,
    pieces: nextPieces(remote.snapshot, factoryManagedTransfer, clearGuidance, isoNow),
    sessions: nextSessions(remote.snapshot, isoNow),
    conflictAttempts: clearGuidance
      ? remote.snapshot.conflictAttempts.map((attempt) => ({ ...attempt, guidance: null }))
      : remote.snapshot.conflictAttempts,
    effects: remote.snapshot.effects.map((effect) =>
      effect.state === 'in_flight' ? { ...effect, state: 'uncertain' as const, updatedAt: isoNow } : effect,
    ),
    activity: nextActivity(remote.snapshot.activity, `Taken over by ${deviceName} (epoch ${nextEpoch})`, isoNow),
  };
  const status = nextStatus(remote.snapshot.status, intent, clearGuidance, factoryManagedTransfer);
  const customInstructions = clearGuidance ? null : remote.snapshot.config.customInstructions;
  const next = { nextEpoch, nextSnapshotVersion, factoryManagedTransfer };
  if (remote.local) {
    const snapshot: LocalCheckpoint = {
      ...remote.snapshot, ...changes, status: { ...remote.snapshot.status, ...status },
      config: { ...remote.snapshot.config, customInstructions },
    };
    return { snapshot, bytes: encodeCheckpoint(snapshot), ...next };
  }
  return {
    ...encodeTakeoverSnapshot({
      ...remote.snapshot, ...changes, status: { ...remote.snapshot.status, ...status },
      config: { ...remote.snapshot.config, customInstructions },
    }, { repositoryId: input.run.providerRepoId, runId: input.run.id }),
    ...next,
  };
}
