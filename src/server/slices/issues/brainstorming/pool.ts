import type { BrainstormMember } from '../../../../shared/slices/issues/brainstorm.js';
import { BRAINSTORM_SLOTS } from '../../../../shared/slices/issues/constants.js';
import { ApiFailure } from '../../../core/http/problems.js';
import { recordSafeFailure } from '../../../core/telemetry/errors.js';
import type { Peer } from './peer.js';

interface Worker {
  ping(): Promise<void>;
  open(member: BrainstormMember, token: string, signal: AbortSignal, checkAccess: () => void): Promise<Peer>;
  close(): Promise<void | { stopped: Promise<void> }>;
}
export type WorkerFactory = () => Promise<Worker>;
export interface PeerLease {
  readonly peers: readonly Peer[];
  open(roster: readonly BrainstormMember[], token: string, signal: AbortSignal, checkAccess: () => void): Promise<void>;
  release(): Promise<void>;
}

export function createBrainstormPool(factory: WorkerFactory) {
  const idle: Worker[] = [];
  const leases = new Set<PeerLease>();
  const unconfirmed = new Set<Worker>();
  let size = 0;
  let closed = false;
  let warming: Promise<void> | undefined;

  async function retire(worker: Worker) {
    // An unconfirmed stop still consumes capacity. Never replace a possibly live worker.
    const confirmed = () => {
      unconfirmed.delete(worker);
      size--;
    };
    try {
      const pending = await worker.close();
      if (!pending) confirmed();
      else void pending.stopped.then(confirmed, () => {
        unconfirmed.add(worker);
        recordSafeFailure('BRAINSTORM_WORKER_STOP_FAILED');
      });
    } catch (error) { unconfirmed.add(worker); throw error; }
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

  function acquire(count: 2 | 3): PeerLease {
    if (closed || idle.length < count) throw new ApiFailure('BRAINSTORM_BUSY');
    const workers = idle.splice(0, count);
    const peers: Peer[] = [];
    let releasing: Promise<void> | undefined;
    let opened = false;
    const lease: PeerLease = {
      peers,
      async open(roster, token, signal, checkAccess) {
        if (opened || releasing || roster.length !== count) throw new ApiFailure('BRAINSTORM_CHANGED');
        opened = true;
        try {
          signal.throwIfAborted();
          const results = await Promise.all(workers.map((worker, i) => worker.open(roster[i]!, token, signal, checkAccess)));
          signal.throwIfAborted();
          peers.push(...results);
        } catch (error) {
          await lease.release();
          throw error;
        }
      },
      release() {
        releasing ??= Promise.allSettled(workers.map(retire)).then(async results => {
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
    warm, acquire,
    available: () => idle.length,
    async close() {
      closed = true;
      const results = await Promise.allSettled([
        warming, ...idle.splice(0).map(retire), ...[...leases].map(lease => lease.release()),
      ]);
      const retries = await Promise.allSettled([...unconfirmed].map(retire));
      if ([...results, ...retries].some(r => r.status === 'rejected')) recordSafeFailure('BRAINSTORM_WORKER_STOP_FAILED');
    },
  };
}
export type BrainstormPool = ReturnType<typeof createBrainstormPool>;
