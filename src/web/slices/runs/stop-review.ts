import { isMirroredRun, isRunTerminal, type ControlRoomRun, type RunsOverview } from './control-room-client.js';

export type StopTarget = Pick<ControlRoomRun, 'runId' | 'connectionId' | 'repoId' | 'workItemKey' | 'repoName' | 'ownership'>;

/** Capture eligible subjects in selection order, independent of the held or filtered rows. */
export function stopTargets(data: RunsOverview, scope: string | null, selected: ReadonlySet<string>): StopTarget[] {
  const checked = new Map(data.repositories.map((repo) => [repo.connectionId, repo.id]));
  const runs = new Map(data.runs.map((run) => [run.runId, run]));
  const targets: StopTarget[] = [];
  for (const runId of selected) {
    const run = runs.get(runId);
    if (!run || (scope !== null && run.repoId !== scope) || checked.get(run.connectionId) !== run.repoId ||
        isRunTerminal(run.state) || run.state === 'stopping' || isMirroredRun(run.ownership, run.state)) continue;
    const { connectionId, repoId, workItemKey, repoName, ownership } = run;
    targets.push({ runId, connectionId, repoId, workItemKey, repoName, ...(ownership && { ownership: { ...ownership } }) });
  }
  return targets;
}

/** A change in row order or progress does not change the subject of a stop. */
export function sameTargets(a: readonly StopTarget[], b: readonly StopTarget[]): boolean {
  if (a.length !== b.length) return false;
  const byId = new Map(b.map((target) => [target.runId, target]));
  return a.every((target) => {
    const other = byId.get(target.runId);
    return other?.connectionId === target.connectionId && other.repoId === target.repoId &&
      other.workItemKey === target.workItemKey && other.repoName === target.repoName &&
      other.ownership?.syncMode === target.ownership?.syncMode && other.ownership?.epoch === target.ownership?.epoch &&
      other.ownership?.deviceId === target.ownership?.deviceId && other.ownership?.deviceName === target.ownership?.deviceName;
  });
}
