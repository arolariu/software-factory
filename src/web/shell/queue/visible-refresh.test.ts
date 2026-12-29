import { afterEach, expect, it, vi } from 'vitest';
import type { ConnectionItemDto } from '../../../shared/slices/repositories/schemas.js';
import { watchVisibleRefresh } from './visible-refresh.js';

const connection: ConnectionItemDto = {
  id: 'a', repoId: 'r', generation: 1, provider: 'github', host: 'github.com', name: 'org/repo',
  accountLabel: 'me', state: 'connected', access: 'checked', repositoryUrl: 'https://github.com/org/repo',
};
const refresh = vi.fn(async () => {});
const accessLost = vi.fn();
const report = vi.fn();
const paths: string[] = [];
function json(body: object, status = 200) {
  const response = new Response(null, { status });
  response.json = async () => body;
  return response;
}
function start(read: (path: string) => Response | Promise<Response>, targets = [connection]) {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', async (path: string) => {
    paths.push(path);
    return path.endsWith('/csrf') ? json({ csrfToken: 'token' }) : read(path);
  });
  const controller = new AbortController();
  watchVisibleRefresh({ source: 'work_items', targets, refresh, report, signal: controller.signal, accessLost,
    fetchedAt: () => new Date(0).toISOString() });
  return controller;
}
afterEach(() => {
  paths.length = 0;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it('stops hidden and catches up once without replaying missed intervals', async () => {
  const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  const controller = start(() => json({ state: 'current', checkAfterMs: 1000, fetchedAt: new Date(0).toISOString() }));
  await vi.advanceTimersByTimeAsync(5000);
  expect(paths).toEqual([]);
  visible.mockReturnValue('visible');
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(999);
  expect(paths).toEqual(['/api/auth/csrf', '/api/connections/a/snapshot-refresh']);
  visible.mockReturnValue('hidden');
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(5000);
  expect(paths).toHaveLength(2);
  visible.mockReturnValue('visible');
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(500);
  expect(refresh).toHaveBeenCalledTimes(2);
  controller.abort();
});

it('coalesces completions and observes pending IDs past 20 seconds without redispatch', async () => {
  let done = false;
  const controller = start(path => path.endsWith('refresh')
    ? json({ state: 'joined', operationId: path.split('/')[3] })
    : json({ state: done ? 'completed' : 'running', problemCode: null }),
  [connection, { ...connection, id: 'b' }, { ...connection, access: 'unchecked' }]);
  await vi.advanceTimersByTimeAsync(23_000);
  expect(paths.filter(path => path.endsWith('refresh'))).toHaveLength(2);
  expect(paths.filter(path => path.endsWith('csrf'))).toHaveLength(1);
  expect(refresh).not.toHaveBeenCalled();
  done = true;
  await vi.advanceTimersByTimeAsync(5000);
  expect(refresh).toHaveBeenCalledTimes(1);
  controller.abort();
});

it('ignores late results after disposal and skips connections without generation', async () => {
  const pending = Promise.withResolvers<Response>();
  const { generation: _, ...unbound } = connection;
  const controller = start(() => pending.promise, [unbound, connection, { ...connection, host: 'example.ghe.com' }]);
  await vi.advanceTimersByTimeAsync(500);
  controller.abort();
  pending.resolve(Response.json({ code: 'ACCESS_DENIED' }, { status: 403 }));
  await vi.advanceTimersByTimeAsync(5000);
  expect(paths).toHaveLength(2);
  expect(accessLost).not.toHaveBeenCalled();
  expect(refresh).not.toHaveBeenCalled();
});

it('detects a newer server snapshot even at first admission', async () => {
  const controller = start(() => json({ state: 'current', checkAfterMs: 300_000, fetchedAt: new Date().toISOString() }));
  await vi.advanceTimersByTimeAsync(100);
  expect(refresh).toHaveBeenCalledOnce();
  controller.abort();
});

it('rereads current and invalidated snapshots when another tab won the refresh', async () => {
  let count = 0;
  const controller = start(() => json(++count < 3 ? { state: 'current', checkAfterMs: 1000, fetchedAt: new Date(count - 1).toISOString() } :
    { state: 'not_synced', checkAfterMs: null }));
  await vi.advanceTimersByTimeAsync(2100);
  expect(refresh).toHaveBeenCalledTimes(2);
  controller.abort();
});

it.each(['LOCAL_GIT_DRIFT', 'LOCAL_GIT_UNSAFE', 'LOCAL_GIT_CHANGED'])('withholds invalidated rows immediately on %s', async problemCode => {
  const controller = start(path => path.endsWith('refresh') ? json({ state: 'queued', operationId: 'op' })
    : json({ state: 'failed', problemCode }), [{ ...connection, provider: 'local_git', host: 'local' }]);
  await vi.advanceTimersByTimeAsync(300);
  controller.abort();
  expect(accessLost).toHaveBeenCalledWith('a', false);
});

it('reports failed admission, retries and stops when access is lost', async () => {
  let status = 503;
  const controller = start(() => json({}, status));
  await vi.advanceTimersByTimeAsync(50);
  expect(report).toHaveBeenCalledWith('a', 'failed');
  status = 403;
  await vi.advanceTimersByTimeAsync(120_000);
  expect(accessLost).toHaveBeenCalledTimes(1);
  controller.abort();
});
