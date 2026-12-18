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
  await lease.open(roster.slice(0, 2), 'test', new AbortController().signal);
  const original = [...active];
  expect(pool.available()).toBe(0);
  await Promise.all([lease.release(), lease.release()]);
  expect(pool.available()).toBe(3);
  const replacement = pool.acquire(3);
  await replacement.open(roster, 'test', new AbortController().signal);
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
  await expect(lease.open(roster, 'test', new AbortController().signal)).rejects.toThrow('session refused');
  expect(active.size).toBe(0);
  expect(pool.available()).toBe(3);
  await pool.close();
});
