import { expect, it, vi } from 'vitest';
import { DRAFT_SESSION_START_TIMEOUT_MS } from '../constants.js';
import { createSdkWorkerFactory } from './peer.js';
import { createBrainstormPool, type WorkerFactory } from './pool.js';
import { rosterFor } from './store.js';

const roster = rosterFor({ requestId: 'open', accountId: 'a', seed: { title: 'Export' }, agents: 3, primary: { model: 'm' } });

function workers() {
  const active = new Set<number>();
  const ask = vi.fn();
  let index = 0;
  let broken = 0;
  let denied = 0;
  const factory: WorkerFactory = async () => {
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
  expect(pool.available()).toBe(3);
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
  expect(pool.available()).toBe(3);
  await pool.close();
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

it.each(['confirmed', 'unconfirmed'])('reserves a timed-out slot through late startup and a second stop (%s)', async outcome => {
  vi.useFakeTimers();
  const starting = Promise.withResolvers<void>();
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
        if (stops === 2) await stopping.promise;
        if (outcome === 'unconfirmed' && stops < 3) throw new Error('Stop not confirmed');
      },
      async createSession() { throw new Error('No model calls expected'); },
    };
  }));
  try {
    const warm = pool.warm();
    await vi.advanceTimersByTimeAsync(DRAFT_SESSION_START_TIMEOUT_MS);
    await warm;
    expect(stops).toBe(1);
    await pool.warm();
    expect(spawned).toBe(3);
    starting.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(stops).toBe(2);
    await pool.warm();
    expect(pool.available()).toBe(2);
    stopping.resolve();
    await vi.advanceTimersByTimeAsync(0);
    await pool.warm();
    expect(spawned).toBe(outcome === 'confirmed' ? 4 : 3);
    expect(pool.available()).toBe(outcome === 'confirmed' ? 3 : 2);
  } finally {
    starting.resolve();
    stopping.resolve();
    await pool.close();
    vi.useRealTimers();
  }
  expect(stops).toBe(outcome === 'confirmed' ? 2 : 3);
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
