import type { BrainstormMember } from '../../../../shared/slices/issues/brainstorm.js';
import { BRAINSTORM_MAX_AGENTS, BRAINSTORM_MIN_AGENTS, BRAINSTORM_SLOTS } from '../../../../shared/slices/issues/constants.js';
import { ApiFailure } from '../../../core/http/problems.js';
import { recordSafeFailure } from '../../../core/telemetry/errors.js';
import type { Peer } from './peer.js';

interface Worker {
  ping(): Promise<void>;
  reset?(): Promise<void>;
  open(member: BrainstormMember, token: string, signal: AbortSignal, checkAccess: () => void): Promise<Peer>;
  close(): Promise<void | { stopped: Promise<void> }>;
}
export type WorkerFactory = () => Promise<Worker>;
export interface PeerLease {
  readonly peers: readonly (Peer | undefined)[];
  readonly stopped: Promise<void>;
  open(roster: readonly BrainstormMember[], token: string, signal: AbortSignal, checkAccess: () => void, selected?: readonly number[]): Promise<void>;
  fresh(selected: readonly number[], signal: AbortSignal): Promise<void>;
  release(): Promise<void>;
}

// Opening and dispatch must use the same assignment: one outstanding operation per process.
function peerSlots(count: number, visit: (index: number, slot: number) => Promise<void>) {
  const width = Math.min(count, BRAINSTORM_SLOTS);
  let stopped = false;
  return Array.from({ length: width }, async (_, slot) => {
    try {
      for (let i = slot; i < count && !stopped; i += width) await visit(i, slot);
    } catch (error) {
      stopped = true;
      throw error;
    }
  });
}

export async function forEachPeer(count: number, visit: (index: number, slot: number) => Promise<void>) {
  await Promise.all(peerSlots(count, visit));
}

export function createBrainstormPool(factory: WorkerFactory) {
  const idle: Worker[] = [];
  const leases = new Set<PeerLease>();
  const unconfirmed = new Map<Worker, (() => void) | undefined>();
  let size = 0;
  let closed = false;
  let warming: Promise<void> | undefined;

  async function retire(worker: Worker, onStopped?: () => void) {
    // An unconfirmed stop still consumes capacity. Never replace a possibly live worker.
    unconfirmed.delete(worker);
    const confirmed = () => {
      size--;
      onStopped?.();
    };
    try {
      const pending = await worker.close();
      if (!pending) confirmed();
      else void pending.stopped.then(() => {
        confirmed();
        // Replenish a released lease, but never loop on a failed startup with no new demand.
        if (!onStopped) return;
        void Promise.resolve(warming).then(warm, warm).catch(() => recordSafeFailure('BRAINSTORM_WORKER_START_FAILED'));
      }, () => {
        unconfirmed.set(worker, onStopped);
        recordSafeFailure('BRAINSTORM_WORKER_STOP_FAILED');
      });
    } catch (error) { unconfirmed.set(worker, onStopped); throw error; }
  }

  async function prepare() {
    size++;
    let worker: Worker | undefined;
    try {
      worker = await factory();
      await worker.ping();
      if (!closed) {
        idle.push(worker);
        return;
      }
    } catch {
      recordSafeFailure('BRAINSTORM_WORKER_START_FAILED');
      if (!worker) size--;
    }
    if (worker) await retire(worker);
  }

  async function warm(): Promise<void> {
    if (warming) return warming;
    if (closed || size >= BRAINSTORM_SLOTS) return;
    warming = Promise.allSettled(Array.from({ length: BRAINSTORM_SLOTS - size }, prepare))
      .then(results => {
        if (results.some(result => result.status === 'rejected')) throw new ApiFailure('DRAFT_UNKNOWN');
      }).finally(() => { warming = undefined; });
    await warming;
  }

  function available() {
    if (closed) return 0;
    return idle.length === BRAINSTORM_SLOTS ? BRAINSTORM_MAX_AGENTS : idle.length;
  }

  function acquire(count: number): PeerLease {
    if (!Number.isInteger(count) || count < BRAINSTORM_MIN_AGENTS || count > BRAINSTORM_MAX_AGENTS) {
      throw new ApiFailure('INVALID_REQUEST');
    }
    if (available() < count) throw new ApiFailure('BRAINSTORM_BUSY');
    const workers = idle.splice(0, Math.min(count, BRAINSTORM_SLOTS));
    const stopped = Promise.withResolvers<void>();
    let running = workers.length;
    const confirmStop = () => { if (--running === 0) stopped.resolve(); };
    const peers: (Peer | undefined)[] = [];
    const lifetime = new AbortController();
    let releasing: Promise<void> | undefined;
    let openStage: PeerLease['fresh'] | undefined;
    let preparing: Promise<unknown>[] = [];
    async function prepareStage(operations: Promise<unknown>[]) {
      preparing = operations;
      const results = await Promise.allSettled(operations);
      preparing = [];
      const failure = results.find(result => result.status === 'rejected');
      if (failure) throw failure.reason;
    }
    const lease: PeerLease = {
      peers, stopped: stopped.promise,
      async open(roster, token, signal, checkAccess, selected = roster.map(member => member.peer)) {
        if (openStage || releasing || roster.length !== count) throw new ApiFailure('BRAINSTORM_CHANGED');
        openStage = async (numbers, stageSignal) => {
          const opening = AbortSignal.any([signal, stageSignal, lifetime.signal]);
          const results: Peer[] = [];
          await prepareStage(peerSlots(count, async (i, slot) => {
            if (!numbers.includes(i + 1)) return;
            opening.throwIfAborted();
            checkAccess();
            results[i] = await workers[slot]!.open(roster[i]!, token, opening, checkAccess);
          }));
          opening.throwIfAborted();
          peers.length = count;
          for (const number of numbers) peers[number - 1] = results[number - 1]!;
        };
        try { await openStage(selected, signal); }
        catch (error) {
          await lease.release();
          throw error;
        }
      },
      async fresh(selected, signal) {
        if (!openStage || releasing || preparing.length) throw new ApiFailure('BRAINSTORM_CHANGED');
        // A redirect invalidates the sessions, not the roster or its slot assignment.
        peers.fill(undefined);
        await prepareStage(workers.map(async worker => worker.reset?.()));
        signal.throwIfAborted();
        lifetime.signal.throwIfAborted();
        await openStage(selected, signal);
      },
      release() {
        lifetime.abort();
        openStage = undefined;
        releasing ??= Promise.allSettled(preparing).then(async () => {
          const results = await Promise.allSettled(workers.map(worker => retire(worker, confirmStop)));
          leases.delete(lease);
          peers.length = 0;
          await warm();
          if (results.some(result => result.status === 'rejected')) throw new ApiFailure('DRAFT_UNKNOWN');
        });
        return releasing;
      },
    };
    leases.add(lease);
    return lease;
  }

  return {
    warm, acquire, available,
    async close() {
      closed = true;
      const results = await Promise.allSettled([
        warming, ...idle.splice(0).map(worker => retire(worker)), ...[...leases].map(lease => lease.release()),
      ]);
      const retries = await Promise.allSettled([...unconfirmed].map(([worker, confirm]) => retire(worker, confirm)));
      if ([...results, ...retries].some(r => r.status === 'rejected')) recordSafeFailure('BRAINSTORM_WORKER_STOP_FAILED');
    },
  };
}
export type BrainstormPool = ReturnType<typeof createBrainstormPool>;
