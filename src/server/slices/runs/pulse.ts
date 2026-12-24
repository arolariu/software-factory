import type { Requester } from '../../../shared/core/types.js';
import type { RunPulseDto } from '../../../shared/slices/runs/schemas.js';
import { periodCredits, periodStart, runPendingItems, runStage } from './control-room.js';
import type { RunReadsDeps } from './reads.js';
import type { RunRecord } from './types.js';
import { durableUsage } from './usage.js';

/** Only active runs need decisions; finished runs can still contribute weekly credits. */
export function buildRunPulse(
  deps: RunReadsDeps, requester: Requester, active: readonly RunRecord[], now: number,
): RunPulseDto {
  const { store } = deps;
  const connections = deps.connections?.(requester).items ?? [];
  const names = new Map(connections.map(({ id, name }) => [id, name]));
  const repositories = connections.filter(({ access }) => access === 'checked')
    .map(({ repoId: id, id: connectionId }) => ({ id, connectionId }));
  const uncheckedIds = connections.filter(({ access }) => access === 'unchecked').map(({ repoId }) => repoId);
  const runs = active.map((run) => {
    const pieces = store.pieces(run.id);
    const pending = runPendingItems(run, store.revisions(run.id), pieces, store.sessions(run.id));
    const [first] = pending;
    return {
      runId: run.id, repoId: run.repoId, repoName: names.get(run.connectionId) ?? `${run.repoOwner}/${run.repoName}`,
      connectionId: run.connectionId, stage: runStage(run, pieces),
      decisionCount: pending.filter((item) => item.kind === 'decision').length, pendingIds: pending.map(({ id }) => id),
      workItemKey: run.workItemKey, title: run.title, state: run.state,
      pending: first ? { id: first.id, kind: first.kind, label: first.label, since: first.since } : null,
    };
  });

  const start = periodStart('7d', now);
  const credits = periodCredits(start, now);
  const candidates = store.usageCandidates(requester.id, start, now);
  const allowed = new Set(candidates.map(({ connectionId }) => connectionId));
  for (const id of allowed) {
    if (deps.access(id, requester) !== 'valid') allowed.delete(id);
  }
  const ids = candidates.filter(({ connectionId }) => allowed.has(connectionId)).map(({ runId }) => runId);
  for (const { sessions, costs } of store.usageMaterials(ids)) {
    for (const row of durableUsage(sessions, costs)) credits.add(row);
  }
  const { measured, unmeasuredSessions } = credits.result();
  return {
    repositories, uncheckedIds, uncheckedCount: uncheckedIds.length,
    summary: {
      runsInFlight: runs.length,
      needsYouRuns: runs.filter(({ pending }) => pending !== null).length,
      needsYouHasDecision: runs.some(({ pending }) => pending?.kind === 'decision'),
      credits: { measured, unmeasuredSessions },
    },
    runs,
  };
}
