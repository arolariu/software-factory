import {
  LAPSE_WINDOW_MS,
  OFFER_TIMEOUT_MS,
  ONLINE_WINDOW_MS,
} from './constants.js';
import type { ByocLeaseStore } from './leases.js';
import type { RotateReason } from './token-broker.js';
import type {
  ByocLeaseRecord,
  LeaseOfferResult,
  RunnerCopilotGrantState,
  RunnerState,
} from './types.js';

/** Runner snapshot fields evaluated by {@link createByocScheduler}. */
export interface SchedulerRunnerInfo {
  id: string;
  state: RunnerState;
  copilotGrantState: RunnerCopilotGrantState | null;
  engineAvailable: boolean;
  capacity: number;
  lastHeartbeatAt: number | null;
}

/** Dependencies for {@link createByocScheduler}. */
export interface ByocSchedulerDeps {
  leases: Pick<
    ByocLeaseStore,
    | 'listTimedOutOffers'
    | 'recordOfferDeclineOrTimeout'
    | 'markLapsedForRunner'
    | 'failExpiredLapsedLeases'
    | 'countUsedSlots'
    | 'listQueuedLeases'
    | 'markOffered'
    | 'markAccepted'
  >;
  getAccountSessionLimit: () => number;
  getRunner: (runnerId: string) => SchedulerRunnerInfo | undefined;
  listRunners: () => SchedulerRunnerInfo[];
  isRunnerConnected: (runnerId: string) => boolean;
  sendOffer: (lease: ByocLeaseRecord) => boolean;
  onOfferCleared?: ((leaseId: string, epoch: number) => void) | undefined;
  onLeaseChanged?: ((lease: ByocLeaseRecord) => void) | undefined;
  onRunnerLost?: ((runId: string, runnerId: string, leaseIds: string[]) => void) | undefined;
  onRotateCopilot?: ((runnerId: string, reason: RotateReason) => void) | undefined;
  now?: (() => number) | undefined;
  offerTimeoutMs?: number | undefined;
  onlineWindowMs?: number | undefined;
  lapseWindowMs?: number | undefined;
}

/** Re-entrant FIFO BYOC lease scheduler enforcing per-runner and account-wide concurrency caps. */
export interface ByocScheduler {
  trigger(): void;
  handleOfferResponse(leaseId: string, epoch: number, result: LeaseOfferResult): void;
}

/** Creates the FIFO BYOC lease scheduler sweeping offer timeouts, runner lapses, and queued dispatches. */
export function createByocScheduler(deps: ByocSchedulerDeps): ByocScheduler {
  const {
    leases,
    getAccountSessionLimit,
    getRunner,
    listRunners,
    isRunnerConnected,
    sendOffer,
    onOfferCleared,
    onLeaseChanged,
    onRunnerLost,
    onRotateCopilot,
  } = deps;
  const now = deps.now ?? Date.now;
  const offerTimeoutMs = deps.offerTimeoutMs ?? OFFER_TIMEOUT_MS;
  const onlineWindowMs = deps.onlineWindowMs ?? ONLINE_WINDOW_MS;
  const lapseWindowMs = deps.lapseWindowMs ?? LAPSE_WINDOW_MS;

  let running = false;
  let rerunRequested = false;

  function isRunnerOnline(runner: SchedulerRunnerInfo, at: number): boolean {
    return (
      isRunnerConnected(runner.id) &&
      runner.lastHeartbeatAt !== null &&
      at - runner.lastHeartbeatAt < onlineWindowMs
    );
  }

  function sweepTimedOutOffers(): void {
    const timedOut = leases.listTimedOutOffers(offerTimeoutMs);
    for (const lease of timedOut) {
      onOfferCleared?.(lease.id, lease.epoch);
      const outcome = leases.recordOfferDeclineOrTimeout(lease.id, lease.epoch, 'OFFER_TIMEOUT');
      if (outcome) {
        onLeaseChanged?.(outcome.lease);
      }
    }
  }

  function sweepLapses(at: number): void {
    for (const runner of listRunners()) {
      const heartbeatStale = runner.lastHeartbeatAt === null || at - runner.lastHeartbeatAt >= onlineWindowMs;
      if (!heartbeatStale) continue;
      const lapsed = leases.markLapsedForRunner(runner.id, lapseWindowMs);
      for (const lease of lapsed) {
        onLeaseChanged?.(lease);
      }
    }

    const expired = leases.failExpiredLapsedLeases();
    if (expired.length === 0) return;

    const groupedByRunAndRunner = new Map<string, { runId: string; runnerId: string; leaseIds: string[] }>();
    const affectedRunners = new Set<string>();
    for (const lease of expired) {
      onLeaseChanged?.(lease);
      affectedRunners.add(lease.runnerId);
      const key = `${lease.runId}:${lease.runnerId}`;
      let group = groupedByRunAndRunner.get(key);
      if (!group) {
        group = { runId: lease.runId, runnerId: lease.runnerId, leaseIds: [] };
        groupedByRunAndRunner.set(key, group);
      }
      group.leaseIds.push(lease.id);
    }

    for (const group of groupedByRunAndRunner.values()) {
      onRunnerLost?.(group.runId, group.runnerId, group.leaseIds);
    }
    for (const runnerId of affectedRunners) {
      onRotateCopilot?.(runnerId, 'lapsed');
    }
  }

  function dispatchQueued(at: number): void {
    const accountLimit = Math.max(1, getAccountSessionLimit());
    const used = leases.countUsedSlots(at);
    if (used.total >= accountLimit) return;

    const queued = leases.listQueuedLeases();
    for (const lease of queued) {
      if (used.total >= accountLimit) break;

      const runner = getRunner(lease.runnerId);
      if (
        !runner ||
        runner.state !== 'paired' ||
        runner.copilotGrantState !== 'active' ||
        !runner.engineAvailable ||
        runner.capacity <= 0 ||
        !isRunnerOnline(runner, at)
      ) {
        continue;
      }

      const runnerUsed = used.byRunner.get(runner.id) ?? 0;
      if (runnerUsed >= runner.capacity) {
        continue;
      }

      // Persist queued -> offered BEFORE notifying the runner (ADR 0005).
      const offered = leases.markOffered(lease.id);
      if (!offered) continue;

      used.total += 1;
      used.byRunner.set(runner.id, runnerUsed + 1);
      onLeaseChanged?.(offered);
      sendOffer(offered);
    }
  }

  function runSinglePass(): void {
    const at = now();
    sweepTimedOutOffers();
    sweepLapses(at);
    dispatchQueued(at);
  }

  function trigger(): void {
    if (running) {
      rerunRequested = true;
      return;
    }
    running = true;
    try {
      do {
        rerunRequested = false;
        runSinglePass();
      } while (rerunRequested);
    } finally {
      running = false;
    }
  }

  return {
    trigger,

    handleOfferResponse(leaseId: string, epoch: number, result: LeaseOfferResult): void {
      if (result.accepted) {
        const accepted = leases.markAccepted(leaseId, epoch);
        if (accepted) {
          onLeaseChanged?.(accepted);
        }
        return;
      }

      const outcome = leases.recordOfferDeclineOrTimeout(leaseId, epoch, result.reason);
      if (outcome) {
        onLeaseChanged?.(outcome.lease);
        if (result.reason !== 'CAPACITY_FULL') {
          trigger();
        }
      }
    },
  };
}
