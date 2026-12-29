import { afterEach, expect, it, vi } from 'vitest';
import type { ConnectionItemDto } from '../../../shared/slices/repositories/schemas.js';
import {
  failedSyncTargets, loadMoreSnapshotPages, loadScopedSnapshots, mergeSync, syncDetails, type SyncConnectionsResult,
} from './scope-sync.js';

const repository = (id: string): ConnectionItemDto => ({
  id, repoId: `r-${id}`, name: `contoso/${id}`, provider: 'github', host: 'github.com', repositoryUrl: `https://github.com/contoso/${id}`,
  accountLabel: 'me', state: 'connected', access: 'checked',
});
type Outcome = SyncConnectionsResult['outcomes'][number];
const outcome = (id: string, patch: Partial<Outcome>): Outcome =>
  ({ connectionId: id, repoId: `r-${id}`, started: true, state: 'completed', problemCode: null, ...patch });
const result = (outcomes: Outcome[]): SyncConnectionsResult => ({ outcomes, successful: false, message: '' });

afterEach(() => { vi.unstubAllGlobals(); });

const snapshot = (path: string, nextCursor: string | null = null) =>
  Response.json({ items: [path], freshness: 'current', fetchedAt: '2026-12-01T00:00:00Z', nextCursor });

it('rebuilds all loaded batches plus the requested batch on a rotated cursor', async () => {
  vi.stubGlobal('fetch', async (path: string) => {
    if (path.endsWith('old')) return Response.json({ code: 'SNAPSHOT_CHANGED' }, { status: 409 });
    const page = Number(path.split('cursor=')[1] ?? 1);
    return snapshot(String(page), String(page + 1));
  });
  const next = await loadMoreSnapshotPages([{ connection: repository('a'), nextCursor: 'old' }],
    () => '/a?state=open', new AbortController().signal, new Map([['a', 2]]));
  expect(next.entries).toHaveLength(30);
  expect(next.truncated[0]?.nextCursor).toBe('31');
});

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
  const pathFor = (c: ConnectionItemDto) => `/${c.id}?state=${filter}`;
  const signal = new AbortController().signal;
  const cancelled = new AbortController();
  const first = loadScopedSnapshots<string>(['a', 'b', 'c', 'd'].map(repository), pathFor, signal);
  const stopped = loadScopedSnapshots([repository('cancelled')], pathFor, cancelled.signal);
  const later = loadMoreSnapshotPages<string>([{ connection: repository('more'), nextCursor: 'old' }], pathFor, signal);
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

it('bounds peak reads without dropping ordered results after a partial failure', async () => {
  const targets = Array.from({ length: 30 }, (_, id) => repository(String(id)));
  let active = 0;
  let peak = 0;
  vi.stubGlobal('fetch', async (path: string) => {
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    return path === '/5' ? Response.json({ code: 'ACCESS_DENIED' }, { status: 403 }) : snapshot(path);
  });
  const loaded = await loadScopedSnapshots(targets, (c) => `/${c.id}`, new AbortController().signal);
  expect(peak).toBe(4);
  expect(loaded.entries.map((entry) => entry.connection)).toEqual(targets.filter((c) => c.id !== '5'));
  expect(loaded.failures).toEqual([{ connection: targets[5], reasonCode: 'ACCESS_DENIED' }]);
  expect(loaded.freshness?.kind).toBe('stale');
});

it('names each incomplete sync without repeating a provider problem', () => {
  const ids = ['done', 'refused', 'unconfirmed', 'pending', 'failed'];
  expect(syncDetails(ids.slice(0, 4).map(repository), result([
    outcome('done', {}),
    outcome('refused', { started: false, state: 'not_started', retryable: true, problemCode: 'SECRET_DETAIL' }),
    outcome('unconfirmed', { started: false, state: 'not_started' }),
    outcome('pending', { state: 'pending' }),
    outcome('failed', { state: 'failed', problemCode: 'SECRET_DETAIL' }),
  ])).split('\n')).toEqual([
    'contoso/done: Completed.', 'contoso/refused: Request refused.',
    'contoso/unconfirmed: Request not confirmed. Check the repository before syncing again.',
    'contoso/pending: Completion not yet confirmed.', 'Repository: Sync did not complete. Check repository access.',
  ]);
  expect(syncDetails([], { ...result([]), successful: true })).toBe('');
});

it('retries only confirmed failures of the same binding and keeps earlier successes in the merged result', () => {
  const [one, two] = [repository('one'), repository('two')];
  const first = result([outcome('one', {}), outcome('two', { state: 'failed' })]);
  expect(failedSyncTargets(first, [one, two])).toEqual([two]);
  expect(failedSyncTargets(first, [one, { ...two, repoId: 'replacement' }])).toEqual([]);
  expect(mergeSync(first, result([outcome('two', {})]))).toEqual({
    outcomes: [outcome('one', {}), outcome('two', {})], successful: true, message: 'Sync requested for 2 repositories.',
  });
});
