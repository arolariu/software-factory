import type {
  ControlRoomRunDto,
  RunDetailDto,
  RunOwnershipDto,
  RunsOverviewDto,
  TakeoverPreviewDto,
} from '../../../shared/slices/runs/schemas.js';
import type { ShellPorts } from '../../shell/context.js';
import type { ConfirmRequest } from '../../shell/feedback/confirm.svelte.js';
import { PortalReadError } from '../../shell/http/client.js';
import { isMirroredRun, isRunTerminal } from './control-room-client.js';

export type StopTarget = Pick<ControlRoomRunDto, 'runId' | 'connectionId' | 'repoId' | 'workItemKey' | 'repoName' | 'ownership'>;
export type StopResult = { target: StopTarget; state: 'accepted' | 'refused' | 'unconfirmed' | 'not_sent' };

export function stopFailure(error: unknown): 'refused' | 'unconfirmed' {
  return error instanceof PortalReadError && (error.effectFailed ||
    (error.status >= 400 && error.status < 500 && error.status !== 408)) ? 'refused' : 'unconfirmed';
}

type CollisionChoice = {
  repo: string;
  issue: string;
  stopId: string;
  keepId: string;
  remote: boolean;
  stopDevice?: string;
  keepDevice?: string;
};

export function collisionPrompt(c: CollisionChoice): ConfirmRequest {
  const label = c.remote ? 'Stop remote run' : 'Stop local run';
  // Use the same window of each ID, including the first difference even for a long shared prefix.
  let common = 0;
  while (common < c.stopId.length && c.stopId[common] === c.keepId[common]) common++;
  const start = Math.max(0, common - 8);
  const attempt = (id: string, device?: string) => {
    const ref = id.length <= 16 ? id
      : `${start ? '…' : ''}${id.slice(start, start + 16)}${id.length > start + 16 ? '…' : ''}`;
    return device?.trim() ? `${ref} (${device.trim()})` : ref;
  };
  return {
    title: `${label}?`,
    message: `Request a stop for ${c.repo} #${c.issue}, attempt ${attempt(c.stopId, c.stopDevice)}.`,
    detail: `No stop will be requested for attempt ${attempt(c.keepId, c.keepDevice)}.`,
    confirmLabel: label,
    tone: 'danger',
  };
}

function snapshot({ runId, connectionId, repoId, workItemKey, repoName, ownership }: StopTarget): StopTarget {
  return { runId, connectionId, repoId, workItemKey, repoName, ...(ownership && { ownership: { ...ownership } }) };
}

function sameOwnership(a?: Partial<RunOwnershipDto>, b?: Partial<RunOwnershipDto>): boolean {
  return a?.syncMode === b?.syncMode && a?.epoch === b?.epoch &&
    a?.deviceId === b?.deviceId && a?.deviceName === b?.deviceName;
}

// Run detail exposes only the other attempt's ID and sync mode. Issues has both full owners.
type CollisionPair = { first: StopTarget; second: { runId: string; ownership?: Partial<RunOwnershipDto> } };
export const REVIEW_DUPLICATES = 'The duplicate runs or access changed. Review both attempts again.';
export type CollisionGuard = (preview?: Pick<TakeoverPreviewDto, 'runId' | 'state' | 'epoch' | 'ownerDeviceName' | 'local'>) => void;

export class CollisionReviewError extends DOMException {
  constructor(message = REVIEW_DUPLICATES) { super(message, 'AbortError'); }
}

export function collisionModes(first: RunOwnershipDto['syncMode'], second: RunOwnershipDto['syncMode']): boolean {
  return first === 'mirrored' ? second === 'owned' || second === 'mirrored'
    : first === 'owned' && second === 'mirrored';
}

export function detailCollision(detail: RunDetailDto): CollisionPair | undefined {
  const { run, meta, duplicateCollisionRunId: other, duplicateCollisionSyncMode: syncMode } = detail;
  const ownership = detail.ownership ?? run.ownership;
  if (!meta || !other || !ownership || !syncMode || other === run.runId || isRunTerminal(run.state) ||
      run.state === 'stopping' || !collisionModes(ownership.syncMode, syncMode) ||
      (run.ownership && !sameOwnership(ownership, run.ownership))) return;
  return {
    first: { ...meta, runId: run.runId, workItemKey: run.workItemKey, ownership },
    second: { runId: other, ownership: { syncMode } },
  };
}

/** Keep consent bound to the observed pair even if a later poll restores the same IDs. */
export function collisionReview(shell: ShellPorts, read: () => CollisionPair | undefined, stopId: string) {
  const pair = read();
  if (!pair) return;
  const first = snapshot(pair.first);
  const second = { runId: pair.second.runId, ownership: { ...pair.second.ownership } };
  if (!first.ownership || !second.ownership.syncMode || !first.runId || !second.runId || first.runId === second.runId ||
      (stopId !== first.runId && stopId !== second.runId)) return;
  const stop = stopId === first.runId ? first : second;
  const keep = stopId === first.runId ? second : first;
  const remote = stop.ownership?.syncMode === 'mirrored';
  const { scope, accessVersion, drafts } = shell;
  const store = drafts.forConnection(first.connectionId);
  let expired = false;
  const prompt = collisionPrompt({
    repo: first.repoName, issue: first.workItemKey, stopId, keepId: keep.runId, remote,
    ...(stop.ownership?.deviceName && { stopDevice: stop.ownership.deviceName }),
    ...(keep.ownership?.deviceName && { keepDevice: keep.ownership.deviceName }),
  });
  const current = () => {
    if (expired) return false;
    const next = read();
    return !!next && scope === shell.scope && accessVersion === shell.accessVersion &&
      drafts === shell.drafts && store === drafts.forConnection(first.connectionId) &&
      sameTargets([first], [next.first]) && second.runId === next.second.runId &&
      sameOwnership(second.ownership, next.second.ownership);
  };
  const beforeDispatch: CollisionGuard = (preview) => {
    if (!current()) throw new CollisionReviewError();
    if (!remote) return;
    const { epoch, deviceName } = stop.ownership!;
    if (!preview || preview.runId !== stopId || isRunTerminal(preview.state) || preview.state === 'stopping' ||
        (epoch !== undefined && preview.epoch !== epoch) ||
        (deviceName?.trim() && preview.ownerDeviceName?.trim() !== deviceName.trim())) {
      throw new CollisionReviewError();
    }
    if (preview.local) {
      throw new CollisionReviewError('Open the Classic Git attempt and choose Recover or retire run.');
    }
  };
  return { prompt, current, remote, beforeDispatch, expire() { expired = true; } };
}

/** Capture eligible subjects in selection order, independent of the held or filtered rows. */
export function stopTargets(data: RunsOverviewDto, scope: string | null, selected: ReadonlySet<string>): StopTarget[] {
  const checked = new Map(data.repositories.map((repo) => [repo.connectionId, repo.id]));
  const runs = new Map(data.runs.map((run) => [run.runId, run]));
  const targets: StopTarget[] = [];
  for (const runId of selected) {
    const run = runs.get(runId);
    if (!run || (scope !== null && run.repoId !== scope) || checked.get(run.connectionId) !== run.repoId ||
        isRunTerminal(run.state) || run.state === 'stopping' || isMirroredRun(run.ownership, run.state)) continue;
    targets.push(snapshot(run));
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
      sameOwnership(other.ownership, target.ownership);
  });
}
