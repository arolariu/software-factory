import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import Value from 'typebox/value';
import type { Requester } from '../../../shared/core/types.js';
import { RUN_SNAPSHOT_MAX_BYTES } from '../../../shared/slices/artifacts/constants.js';
import {
  assertLocalPath, LocalCheckpoint, LocalHistory, type LocalEntry,
} from '../../../shared/slices/artifacts/local-records.js';
import { ApiFailure } from '../../core/http/problems.js';
import { sha256Hex } from '../../core/security/digest.js';
import { recordSafeFailure } from '../../core/telemetry/errors.js';
import type { LocalGitConnector } from '../repo-connectors/module.js';
import { CommittedCommandRefusal } from './commands/decisions-and-actions.js';
import { runBranchName } from './runtimes/factory-managed/workspace/git-ops.js';
import { projectRunSnapshot, reviewWindow, type SerializeRunSnapshotInput } from './snapshot-codec.js';
import { validSnapshotHandoffs } from './snapshot-handoffs.js';
import type { RunStore } from './store/store.js';
import type { RevisionRecord, RunRecord } from './types.js';

function invalid(): never {
  throw new ApiFailure('LOCAL_GIT_DRIFT');
}

function historyPath(record: LocalHistory) {
  const prefix = `history/${record.runId}`;
  if (record.kind === 'piece_decision') return assertLocalPath(`${prefix}/piece-decisions/${record.pieceId}/${record.id}.json`);
  return assertLocalPath(record.kind === 'review'
    ? `${prefix}/reviews/${record.pieceId}/${record.attempt}.json`
    : `${prefix}/${record.kind}s/${record.revision}.json`);
}

export function historyEntry(record: LocalHistory): LocalEntry {
  if (!Value.Check(LocalHistory, record)) invalid();
  return { path: historyPath(record), bytes: Buffer.from(`${JSON.stringify(record)}\n`) };
}

export function parseHistoryEntry(runId: string, entry: LocalEntry) {
  if (entry.bytes.length > RUN_SNAPSHOT_MAX_BYTES) invalid();
  let record: unknown;
  try {
    record = JSON.parse(Buffer.from(entry.bytes).toString('utf8'));
  } catch (error) {
    if (error instanceof SyntaxError) invalid();
    throw error;
  }
  if (!Value.Check(LocalHistory, record) || record.runId !== runId || entry.path !== historyPath(record)) invalid();
  return record;
}

function references(entries: readonly LocalEntry[]) {
  return entries.map(({ path, bytes }) => ({ path, digest: createHash('sha256').update(bytes).digest('hex') }))
    .sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

/** Immutable records, not the bounded display snapshot, are authoritative for plans and verdicts. */
export function restoreLocalHistory(summary: LocalCheckpoint, entries: readonly LocalEntry[]) {
  const refs = references(entries);
  if (!Value.Check(LocalCheckpoint, summary) || !isDeepStrictEqual(summary.history, refs) ||
    sha256Hex(JSON.stringify(refs)) !== summary.historyDigest || new Set(refs.map((r) => r.path)).size !== refs.length ||
    summary.runRef !== runBranchName(Number(summary.issueKey), summary.runId)) invalid();
  const records = entries.map((entry) => parseHistoryEntry(summary.runId, entry));
  const plans = records.filter((r) => r.kind === 'plan').sort((a, b) => a.revision - b.revision);
  const decisions = records.filter((r) => r.kind === 'decision');
  if (decisions.some((d) => d.headSha !== plans[d.revision - 1]?.headSha)) invalid();
  const revisions: RevisionRecord[] = plans.map(({ runId, revision, plan, headSha, outsideFiles, createdAt }, index) => {
    if (revision !== index + 1 || (plan.issueNumber !== undefined && plan.issueNumber !== Number(summary.issueKey))) invalid();
    const decision = decisions.find((item) => item.revision === revision);
    if (index < plans.length - 1 && decision?.decision !== 'request_changes') invalid();
    return { runId, revision, plan, headSha, outsideFiles, createdAt, decision: decision?.decision ?? null,
      feedback: decision?.feedback ?? null, decidedAt: decision?.decidedAt ?? null };
  });
  const reviews = records.filter((r) => r.kind === 'review')
    .sort((a, b) => a.pieceId.localeCompare(b.pieceId) || a.attempt - b.attempt);
  const reviewIndex = new Map(reviews.map((r) => [`${r.pieceId}:${r.attempt}`, r]));
  const highWater = new Map<string, number>();
  const reviewRounds = summary.reviewRounds.map((round) => {
    const review = reviewIndex.get(`${round.pieceId}:${round.attempt}`);
    highWater.set(round.pieceId, Math.max(round.attempt, highWater.get(round.pieceId) ?? 0));
    if (round.verdict !== null || (['posted', 'followed_up', 'concluded'].includes(round.state) && !review) ||
        (review && review.headSha !== round.headSha)) invalid();
    return { ...round, verdict: review?.verdict ?? null };
  });
  for (const review of reviews) {
    const { pieceId, attempt, headSha, verdict } = review;
    // Older archived documents outlive their display rows. The latest attempt can never be trimmed.
    if (attempt > (highWater.get(pieceId) ?? 0) ||
      (verdict.round !== undefined && verdict.round !== attempt) ||
      (verdict.headSha !== undefined && verdict.headSha !== headSha) ||
      (verdict.pieceId !== undefined && verdict.pieceId !== pieceId)) invalid();
  }
  const pieceDecisions = records.filter((r) => r.kind === 'piece_decision').map(({ kind: _kind, schemaVersion: _v, ...row }) => {
    const review = reviewIndex.get(`${row.pieceId}:${row.reviewAttempt}`);
    if (review?.headSha !== row.reviewedSha || review.documentSha !== row.branchHeadSha) invalid();
    return row;
  }).sort((a, b) => a.decidedAt - b.decidedAt || a.version - b.version);
  if (!validSnapshotHandoffs({ ...summary, reviewRounds }, pieceDecisions) ||
      summary.costCheckpoints.some((cp) => cp.sourceId !== cp.runSessionId || !summary.sessions.some((s) => s.id === cp.runSessionId))) invalid();
  return { revisions, reviews, reviewRounds, pieceDecisions };
}

interface LocalCheckpointInput extends SerializeRunSnapshotInput {
  history: LocalEntry[];
  source: { baseSha: string; issueRevision: number };
}

export function encodeCheckpoint(summary: LocalCheckpoint): Buffer {
  if (!Value.Check(LocalCheckpoint, summary)) invalid();
  const bytes = Buffer.from(`${JSON.stringify(summary)}\n`);
  if (bytes.length > RUN_SNAPSHOT_MAX_BYTES) throw new ApiFailure('ARTIFACT_BRANCH_NEEDS_RECOVERY');
  return bytes;
}

export function buildLocalCheckpoint(input: LocalCheckpointInput) {
  const { run, history, source } = input;
  if (run.workMode !== 'factory_managed') throw new ApiFailure('CAPABILITY_UNAVAILABLE');
  const material = projectRunSnapshot({
    ...input, now: run.updatedAt, revisions: [],
    rounds: input.rounds.map((round) => ({ ...round, verdict: null })),
    sessions: input.sessions.map((session) => ({ ...session, sessionId: null, sessionUrl: null, pendingTurnId: null })),
    costCheckpoints: input.costCheckpoints.map((cost) => ({ ...cost, sourceId: cost.runSessionId })),
    activity: input.activity.filter(({ kind }) => kind === 'state' || kind === 'effect'),
  });
  if (material.effects.length !== input.effects.length || material.costCheckpoints.length !== input.costCheckpoints.length ||
    material.pieces.length !== input.pieces.length || material.conflictAttempts.length !== input.conflictAttempts.length) {
    throw new ApiFailure('ARTIFACT_BRANCH_NEEDS_RECOVERY');
  }
  const refs = references(history);
  const summary: LocalCheckpoint = {
    schemaVersion: 1, kind: 'software-factory-local-run', provider: 'local_git',
    runId: run.id, repositoryId: run.providerRepoId, snapshotVersion: run.snapshotVersion,
    ownership: { ...material.ownership, deviceName: 'Local factory' },
    createdAt: material.createdAt, updatedAt: material.updatedAt,
    issueKey: run.workItemKey, issueRevision: source.issueRevision, title: run.title,
    targetRef: run.defaultBranch, baseSha: input.conflictStage?.expectedBaseSha ?? source.baseSha,
    runRef: runBranchName(run.parentIssueNumber, run.id),
    config: { ...material.config, workMode: run.workMode },
    status: { ...material.status, attentionNote: null, pull: run.pull && {
      number: run.pull.number, headSha: run.pull.headSha, draft: run.pull.draft ?? true,
    } },
    ...(material.phaseHold && { phaseHold: material.phaseHold }),
    pieces: material.pieces, sessions: material.sessions, reviewRounds: material.reviewRounds,
    costCheckpoints: material.costCheckpoints, conflictStage: material.conflictStage,
    conflictAttempts: material.conflictAttempts.map((attempt) => ({ ...attempt, problemNote: null })),
    effects: material.effects, activity: material.activity, history: refs, historyDigest: sha256Hex(JSON.stringify(refs)),
  };
  if (Buffer.byteLength(JSON.stringify(summary)) >= RUN_SNAPSHOT_MAX_BYTES) summary.activity = [];
  if (Buffer.byteLength(JSON.stringify(summary)) >= RUN_SNAPSHOT_MAX_BYTES) Object.assign(summary, reviewWindow(summary, true));
  const restored = restoreLocalHistory(summary, history);
  if (!isDeepStrictEqual(restored.revisions, input.revisions) ||
    !isDeepStrictEqual(new Map(restored.pieceDecisions.map((r) => [r.id, r])), new Map(input.pieceDecisions?.map((r) => [r.id, r]))) ||
    input.rounds.some((round) => !isDeepStrictEqual(round.verdict, restored.reviews.find((r) =>
      r.pieceId === round.pieceId && r.attempt === round.attempt)?.verdict ?? null))) invalid();
  encodeCheckpoint(summary);
  return { summary, history };
}

export function createLocalCheckpointSync(
  connector: LocalGitConnector | undefined, store: RunStore,
  snapshotInput: (runId: string) => SerializeRunSnapshotInput | null,
  verifyHosted?: (run: RunRecord, signal?: AbortSignal, requireFresh?: boolean) => Promise<'owned' | 'stepped_down' | 'unverified'>,
) {
  function localCheckpointWriter(requester: Requester, connectionId: string) {
    if (!connector?.resolve(connectionId, requester)) return undefined;
    return async (runId: string, version: number) => {
      const binding = await connector.verify(connectionId, requester);
      const input = snapshotInput(runId);
      if (!input) return;
      const { run } = input;
      if (run.connectionId !== connectionId || run.requesterId !== requester.id ||
        binding.repositoryId !== run.providerRepoId || binding.generation !== run.connectionGeneration ||
        binding.targetBranch !== run.defaultBranch || run.snapshotVersion < version) {
        throw new ApiFailure('RUN_STATE_CHANGED');
      }
      if (run.syncedSnapshotVersion >= run.snapshotVersion && run.remoteBlobSha) return;
      const history = store.localHistory(runId);
      const blob = await connector.checkpoints(binding).write(run,
        (source) => buildLocalCheckpoint({ ...input, history, source }));
      const latest = store.run(runId);
      if (latest?.syncMode === 'owned' && latest.ownershipEpoch === run.ownershipEpoch &&
        latest.syncedSnapshotVersion < run.snapshotVersion) {
        store.markSnapshotSynced(runId, blob, run.snapshotVersion);
      }
    };
  }

  function flushCheckpoint(runId: string) {
    const run = store.run(runId);
    if (run?.syncMode !== 'owned' || run.syncedSnapshotVersion >= run.snapshotVersion) return;
    return localCheckpointWriter({ id: run.requesterId }, run.connectionId)?.(runId, run.snapshotVersion);
  }

  return {
    localCheckpointWriter, flushCheckpoint,
    afterCommand<T>(runId: string, result: T | Promise<T>) {
      const finish = (receipt: T) => flushCheckpoint(runId)?.then(() => receipt) ?? receipt;
      if (!(result instanceof Promise)) return finish(result);
      return result.then(finish, async (error: unknown) => {
        if (error instanceof CommittedCommandRefusal) await flushCheckpoint(runId);
        throw error;
      });
    },
    async verifyOwnershipBeforeWrite(run: RunRecord, signal?: AbortSignal, requireFresh = false): Promise<'owned' | 'stepped_down' | 'unverified'> {
      const writer = localCheckpointWriter({ id: run.requesterId }, run.connectionId);
      if (!writer) return verifyHosted?.(run, signal, requireFresh) ?? 'owned';
      if (requireFresh && connector) {
        const binding = await connector.verify(run.connectionId, { id: run.requesterId });
        return await connector.checkpoints(binding).isCurrent(run) ? 'owned' : 'unverified';
      }
      try {
        await writer(run.id, run.snapshotVersion);
        return 'owned';
      } catch (error) {
        recordSafeFailure(error, 'warn', { 'error.code': 'LOCAL_GIT_OWNERSHIP_UNVERIFIED' });
        return 'unverified';
      }
    },
  };
}
