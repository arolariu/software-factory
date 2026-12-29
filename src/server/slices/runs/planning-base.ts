import type { PlanningBaseDto } from '../../../shared/slices/runs/schemas.js';
import { RunStopping } from './effects-runner.js';
import type { PhaseContext } from './phase.js';
import { RunAccessLost, type RefreshOutcome, type RunRecord } from './types.js';

type LaunchContext = Pick<PhaseContext, 'store' | 'run' | 'ports' | 'signal'>;

export function planningBaseOf(run: RunRecord): PlanningBaseDto {
  return run.planningBase ?? {
    quality: 'unverified', source: null, branch: run.defaultBranch, sha: null, verifiedAt: null, reason: null,
  };
}

export function requirePlanningAccess({ run, ports, signal, store }: LaunchContext): void {
  const live = store.run(run.id);
  if (signal?.aborted || live?.state !== 'planning' || live.syncMode !== 'owned' || live.ownershipEpoch !== run.ownershipEpoch ||
    live.connectionGeneration !== run.connectionGeneration || live.identityId !== run.identityId ||
    live.providerRepoId !== run.providerRepoId || live.defaultBranch !== run.defaultBranch) throw new RunStopping();
  ports.planning?.check();
}

export async function confirmPlanningAccess(ctx: PhaseContext): Promise<void> {
  requirePlanningAccess(ctx);
  if (ctx.verifyOwnershipBeforeWrite && await ctx.verifyOwnershipBeforeWrite(ctx.run, ctx.signal) !== 'owned') {
    throw new RunStopping();
  }
  requirePlanningAccess(ctx);
}

export async function matchesPlanningTarget(ctx: LaunchContext): Promise<boolean> {
  const { run, ports } = ctx;
  requirePlanningAccess(ctx);
  const repository = await ports.github.repository();
  requirePlanningAccess(ctx);
  if (repository.id !== run.providerRepoId) throw new RunAccessLost('TARGET_GONE');
  if (!repository.canPush) throw new RunAccessLost('ACCESS_LOST');
  return repository.defaultBranch === run.defaultBranch;
}

export async function refreshPlanningBase(ctx: LaunchContext): Promise<RefreshOutcome | null> {
  const { run, ports, signal, store } = ctx;
  requirePlanningAccess(ctx);
  if (!ports.planning) throw new RunAccessLost('ACCESS_LOST');
  const result = await ports.planning.refresh(signal);
  if (!await matchesPlanningTarget(ctx) ||
    (result.kind === 'unavailable' && result.reason === 'SOURCE_CHANGED') ||
    (result.kind === 'fresh' && result.source.branch !== run.defaultBranch)) {
    store.block(run.id, 'needs_attention', 'PLANNING_FAILED',
      'The default branch changed. Check the repository, then retry planning or stop and start a new run.');
    return null;
  }
  // A stale copy can predate admission. Never use it to infer a live rename or to seed a different branch.
  if (result.kind === 'stale' && result.source.branch !== run.defaultBranch) {
    return { kind: 'unavailable', reason: result.reason };
  }
  return result;
}
