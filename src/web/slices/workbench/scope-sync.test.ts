import { afterEach, expect, it, vi } from 'vitest';
import { loadMoreSnapshotPages, loadScopedSnapshots, type Connection } from './scope-sync.js';

const connection = (id: string): Connection => ({
  id, repoId: `repo-${id}`, name: `example/${id}`, provider: 'github', host: 'github.com',
  repositoryUrl: `https://github.com/example/${id}`, accountLabel: 'owner', state: 'connected', access: 'checked',
});
const snapshot = (path: string, nextCursor: string | null = null) =>
  Response.json({ items: [path], freshness: 'current', fetchedAt: '2026-12-01T00:00:00Z', nextCursor });

afterEach(() => { vi.unstubAllGlobals(); });

it('shares four slots across views and Load more without crossing abort signals', async () => {
  const full = Promise.withResolvers<void>();
  const releases: Array<() => void> = [];
  const started: string[] = [];
  vi.stubGlobal('fetch', async (path: string) => {
    started.push(path);
    if (started.length <= 4) {
      const gate = Promise.withResolvers<void>();
      releases.push(gate.resolve);
      if (started.length === 4) full.resolve();
      await gate.promise;
    }
    if (path === '/more?state=open&cursor=old') return Response.json({ code: 'SNAPSHOT_CHANGED' }, { status: 409 });
    return snapshot(path, path === '/a?state=open' ? 'next' : null);
  });
  let filter = 'open';
  const pathFor = (c: Connection) => `/${c.id}?state=${filter}`;
  const signal = new AbortController().signal;
  const cancelled = new AbortController();
  const first = loadScopedSnapshots<string>(['a', 'b', 'c', 'd'].map(connection), pathFor, signal);
  const stopped = loadScopedSnapshots([connection('cancelled')], pathFor, cancelled.signal);
  const later = loadMoreSnapshotPages<string>([{ connection: connection('more'), nextCursor: 'old' }], pathFor, signal);
  const outcomes = Promise.allSettled([first, stopped, later]);
  await full.promise;
  const initial = started.length;
  filter = 'closed';
  cancelled.abort();
  for (const release of releases.reverse()) release();
  const [loaded, aborted, more] = await outcomes;
  expect(initial).toBe(4);
  expect(aborted).toMatchObject({ status: 'rejected', reason: { name: 'AbortError' } });
  expect(started).not.toContain('/cancelled?state=open');
  expect(loaded.status === 'fulfilled' && loaded.value.entries.map(({ item }) => item)).toEqual([
    '/a?state=open', '/a?state=open&cursor=next', '/b?state=open', '/c?state=open', '/d?state=open',
  ]);
  expect(more).toMatchObject({ status: 'fulfilled', value: { entries: [{ item: '/more?state=open' }] } });
});

it.each([1, 4, 30])('bounds peak reads for %i repositories without dropping ordered results', async (count) => {
  const targets = Array.from({ length: count }, (_, id) => connection(String(id)));
  let active = 0;
  let peak = 0;
  vi.stubGlobal('fetch', async (path: string) => {
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    return path === '/5' ? Response.json({ code: 'ACCESS_DENIED' }, { status: 403 }) : snapshot(path);
  });
  const result = await loadScopedSnapshots(targets, (c) => `/${c.id}`, new AbortController().signal);
  expect(peak).toBe(Math.min(count, 4));
  expect(result.entries.map((entry) => entry.connection)).toEqual(targets.filter((c) => c.id !== '5'));
  if (count === 30) {
    expect(result.failures).toEqual([{ connection: targets[5], reasonCode: 'ACCESS_DENIED' }]);
    expect(result.freshness?.kind).toBe('stale');
  }
});
