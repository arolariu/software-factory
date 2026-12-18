import { expect, it, vi } from 'vitest';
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
