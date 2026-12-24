import { expect, it, vi } from 'vitest';
import { COPILOT_FORCE_STOP_TIMEOUT_MS } from '../../../core/copilot/constants.js';
import { DRAFT_SESSION_START_TIMEOUT_MS } from '../constants.js';
import { createSdkWorkerFactory } from './peer.js';
import { createBrainstormPool, type BrainstormWorkerFactory } from './pool.js';
import { rosterFor } from './store.js';

const roster = rosterFor({ requestId: 'open', accountId: 'a', seed: { title: 'Export' }, agents: 3, primary: { model: 'm' } });

function workers() {
  const active = new Set<number>();
  const ask = vi.fn();
  let index = 0;
  let broken = 0;
  let denied = 0;
  const factory: BrainstormWorkerFactory = async () => {
    const id = ++index;
    return {
      async ping() { if (id === broken) throw new Error('offline'); },
      async open() {
        if (id === denied) throw new Error('session refused');
        active.add(id);
        return { ask };
      },
      async close() { active.delete(id); },
    };
  };
  return { pool: createBrainstormPool(factory), active, ask,
    failPing: (id: number) => { broken = id; }, refuse: (id: number) => { denied = id; } };
}

it('reserves an entire team or none, then replaces used workers without idle model calls', async () => {
  const { pool, active, ask, failPing } = workers();
  failPing(1);
  await Promise.all([pool.warm(), pool.warm()]);
  expect(pool.available()).toBe(2);
  expect(() => pool.acquire(3)).toThrow('BRAINSTORM_BUSY');
  expect(pool.available()).toBe(2);
  const lease = pool.acquire(2);
  await lease.open(roster.slice(0, 2), 'test', new AbortController().signal, () => {});
  const original = [...active];
  expect(pool.available()).toBe(0);
  await Promise.all([lease.release(), lease.release()]);
  expect(pool.available()).toBe(20);
  const replacement = pool.acquire(3);
  await replacement.open(roster, 'test', new AbortController().signal, () => {});
  expect([...active].some(id => original.includes(id))).toBe(false);
  expect(ask).not.toHaveBeenCalled();
  await pool.close();
  expect(active.size).toBe(0);
  expect(pool.available()).toBe(0);
});

it('tears down the other sessions if the last worker cannot join', async () => {
  const { pool, active, refuse } = workers();
  await pool.warm();
  refuse(3);
  const lease = pool.acquire(3);
  await expect(lease.open(roster, 'test', new AbortController().signal, () => {})).rejects.toThrow('session refused');
  expect(active.size).toBe(0);
  expect(pool.available()).toBe(20);
  await pool.close();
});

it('does not tear down a sibling still resetting when another reset fails', async () => {
  const finish = Promise.withResolvers<void>();
  const events: string[] = [];
  let spawned = 0;
  const pool = createBrainstormPool(async () => {
    const id = ++spawned;
    return {
      async ping() {}, async open() { return { ask: vi.fn() }; },
      async reset() {
        if (id === 1) throw new Error('Disconnect failed');
        await finish.promise;
        events.push('reset');
      },
      async close() { if (id === 2) events.push('closed'); },
    };
  });
  try {
    await pool.warm();
    const lease = pool.acquire(2), signal = new AbortController().signal;
    await lease.open(roster.slice(0, 2), 'test', signal, () => {});
    // oxlint-disable-next-line typescript/no-misused-promises -- finally() waits for the promise
    const replacing = expect(lease.fresh([1, 2], signal).finally(() => lease.release())).rejects.toThrow('Disconnect failed');
    await new Promise(resolve => setImmediate(resolve));
    finish.resolve();
    await replacing;
    expect(events).toEqual(['reset', 'closed']);
  } finally { finish.resolve(); await pool.close(); }
});

it.each([false, true])('bounds a 20-session lease to three clients and disconnects every opened session (refusal: %s)', async refuse => {
  let clients = 0, opened = 0, disconnected = 0;
  let concurrentOpen = false;
  const pool = createBrainstormPool(createSdkWorkerFactory(async () => {
    clients++;
    let opening = false;
    return {
      async start() {}, async ping() {}, async forceStop() {},
      async createSession() {
        if (opening) concurrentOpen = true;
        opening = true;
        await Promise.resolve();
        opening = false;
        if (refuse && opened === 17) throw new Error('Session refused');
        opened++;
        return {
          async sendAndWait() { throw new Error('No idle turns'); },
          async disconnect() { disconnected++; },
          rpc: { abort: async () => ({ success: true }), usage: { getMetrics: async () => null } },
        };
      },
    };
  }));
  try {
    await pool.warm();
    expect(clients).toBe(3);
    expect(opened).toBe(0);
    expect(() => pool.acquire(21)).toThrow('INVALID_REQUEST');
    const team = rosterFor({ requestId: 'large', accountId: 'a', seed: { title: 'Export' }, agents: 20, primary: { model: 'm' } });
    const lease = pool.acquire(20);
    expect(pool.available()).toBe(0);
    expect(() => pool.acquire(2)).toThrow('BRAINSTORM_BUSY');
    const opening = lease.open(team, 'test', new AbortController().signal, () => {});
    if (refuse) {
      await expect(opening).rejects.toThrow('Session refused');
      expect(lease.peers).toHaveLength(0);
      expect(opened).toBe(17);
    } else {
      await opening;
      expect(new Set(lease.peers).size).toBe(20);
      expect(opened).toBe(20);
      const contributors = new Set(lease.peers);
      await lease.fresh(team.map(p => p.peer), new AbortController().signal);
      expect(lease.peers.some(p => contributors.has(p))).toBe(false);
      expect(disconnected).toBe(20);
      expect(opened).toBe(40);
      await lease.fresh([8], new AbortController().signal);
      expect(lease.peers[7]).toBeDefined();
      expect(lease.peers.filter(Boolean)).toHaveLength(1);
      expect(disconnected).toBe(40);
      expect(opened).toBe(41);
      expect(clients).toBe(3);
    }
    await lease.release();
    expect(concurrentOpen).toBe(false);
    expect(disconnected).toBe(opened);
    expect(pool.available()).toBe(20);
  } finally { await pool.close(); }
});

it('does not refill a slot whose previous process could not be stopped', async () => {
  let spawned = 0;
  const pool = createBrainstormPool(async () => {
    const id = ++spawned;
    return {
      async ping() {},
      async open() { return { ask: vi.fn() }; },
      async close() { if (id === 1) throw new Error('Stop unconfirmed'); },
    };
  });
  await pool.warm();
  const lease = pool.acquire(2);
  await expect(lease.release()).rejects.toThrow('DRAFT_UNKNOWN');
  await expect(lease.open(roster.slice(0, 2), 'test', new AbortController().signal, () => {})).rejects.toThrow('BRAINSTORM_CHANGED');
  expect(pool.available()).toBe(2);
  expect(spawned).toBe(4);
  await pool.close();
});

it('keeps a failed SDK startup in its slot until shutdown can confirm termination', async () => {
  let spawned = 0;
  const live = new Set<number>();
  const pool = createBrainstormPool(createSdkWorkerFactory(async () => {
    const id = ++spawned;
    let refused = false;
    return {
      async start() {
        live.add(id);
        if (id === 1) throw new Error('Startup failed after spawn');
      },
      async forceStop() {
        if (id === 1 && !refused) { refused = true; throw new Error('Stop not confirmed'); }
        live.delete(id);
      },
      async ping() {},
      async createSession() { throw new Error('No model calls expected'); },
    };
  }));
  try {
    const [initial] = await Promise.allSettled([pool.warm()]);
    await pool.warm();
    expect(live.size).toBe(3);
    expect(pool.available()).toBe(2);
    expect(initial.status).toBe('rejected');
    expect(() => pool.acquire(3)).toThrow('BRAINSTORM_BUSY');
  } finally { await pool.close(); }
  expect(live.size).toBe(0);
});

it.each(['confirmed', 'delayed', 'unconfirmed'])('reserves a timed-out slot through late startup and a second stop (%s)', async outcome => {
  vi.useFakeTimers();
  const starting = Promise.withResolvers<void>();
  const firstStop = Promise.withResolvers<void>();
  const stopping = Promise.withResolvers<void>();
  let spawned = 0, stops = 0;
  const pool = createBrainstormPool(createSdkWorkerFactory(async () => {
    const id = ++spawned;
    return {
      async start() { if (id === 1) await starting.promise; },
      async ping() {},
      async forceStop() {
        if (id !== 1) return;
        stops++;
        if (stops === 1 && outcome === 'delayed') await firstStop.promise;
        if (stops === 2) await stopping.promise;
        if (outcome === 'unconfirmed' && stops < 3) throw new Error('Stop not confirmed');
      },
      async createSession() { throw new Error('No model calls expected'); },
    };
  }));
  try {
    const warm = pool.warm();
    await vi.advanceTimersByTimeAsync(DRAFT_SESSION_START_TIMEOUT_MS + COPILOT_FORCE_STOP_TIMEOUT_MS);
    await warm;
    expect(stops).toBe(1);
    await pool.warm();
    expect(spawned).toBe(3);
    starting.resolve();
    await vi.advanceTimersByTimeAsync(0);
    if (outcome === 'delayed') {
      expect(stops).toBe(1);
      firstStop.resolve();
      await vi.advanceTimersByTimeAsync(COPILOT_FORCE_STOP_TIMEOUT_MS);
    }
    expect(stops).toBe(2);
    await pool.warm();
    expect(pool.available()).toBe(2);
    stopping.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(spawned).toBe(3);
    await pool.warm();
    expect(spawned).toBe(outcome === 'unconfirmed' ? 3 : 4);
    expect(pool.available()).toBe(outcome === 'unconfirmed' ? 2 : 20);
  } finally {
    starting.resolve();
    firstStop.resolve();
    stopping.resolve();
    await vi.advanceTimersByTimeAsync(0);
    await pool.close();
    vi.useRealTimers();
  }
  expect(stops).toBe(outcome === 'unconfirmed' ? 3 : 2);
});

it('drains late workers during shutdown even if another slot never started', async () => {
  const ready = Promise.withResolvers<void>();
  let spawned = 0, live = 0;
  const pool = createBrainstormPool(async () => {
    if (++spawned === 1) throw new Error('Unavailable worker');
    await ready.promise;
    live++;
    return { async ping() {}, async open() { throw new Error('Not available'); }, async close() { live--; } };
  });
  const warm = pool.warm();
  const closing = pool.close();
  ready.resolve();
  await Promise.all([warm, closing]);
  expect(live).toBe(0);
  expect(pool.available()).toBe(0);
  expect(() => pool.acquire(2)).toThrow('BRAINSTORM_BUSY');
});

it('keeps warming and shutdown pending while sibling preparations are still outstanding after a stop failure', async () => {
  const pending = Promise.withResolvers<void>();
  const failed = Promise.withResolvers<void>();
  const stopped = new Set<number>();
  let spawned = 0;
  let failStop = true;
  const pool = createBrainstormPool(async () => {
    const id = ++spawned;
    if (id !== 1) await pending.promise;
    return {
      async ping() { if (id === 1) throw new Error('Worker unavailable'); },
      async open() { throw new Error('No session expected'); },
      async close() {
        if (id === 1 && failStop) {
          failStop = false;
          failed.resolve();
          throw new Error('Stop failed');
        }
        stopped.add(id);
      },
    };
  });
  let warmed = false, closed = false;
  const results = Promise.allSettled([pool.warm().finally(() => { warmed = true; })]);
  await failed.promise;
  await new Promise(resolve => setImmediate(resolve));
  const closing = pool.close().then(() => { closed = true; });
  await new Promise(resolve => setImmediate(resolve));
  const early = { warmed, closed };
  pending.resolve();
  const [result] = await results;
  await closing;
  expect(early).toEqual({ warmed: false, closed: false });
  expect(result.status).toBe('rejected');
  expect(stopped).toEqual(new Set([1, 2, 3]));
});
