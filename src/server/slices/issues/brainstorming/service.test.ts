import Fastify from 'fastify';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createSessionGuards } from '../../../core/http/guards.js';
import { createRouteRegistrar } from '../../../core/http/route-builder.js';
import { createSseSessionRegistry } from '../../../core/http/sse-registry.js';
import { openMigratedTestDb } from '../../../core/persistence/test-db.test-helper.js';
import type { BrainstormNoticeDto, StartBrainstormDto } from '../../../../shared/slices/issues/brainstorm.js';
import { createBrainstormService } from './service.js';
import { registerBrainstormRoutes } from './routes.js';
import { createBrainstormStore } from './store.js';

const owner = { id: 'owner' };
const input: StartBrainstormDto = {
  requestId: 'start', accountId: 'a', seed: { prompt: 'Export' }, agents: 2,
  primary: { model: 'gpt-5' }, secondary: { model: 'claude-sonnet' },
};
function setup() {
  const db = openMigratedTestDb();
  const store = createBrainstormStore(db);
  const wait = Promise.withResolvers<void>();
  const control = { generation: 1, enabled: true, model: true, allowed: true, calls: 0, signal: undefined as AbortSignal | undefined };
  const service = createBrainstormService({
    store,
    identity: {
      repositoryContext: () => ({
        id: 'c', repoId: 'r', generation: control.generation, repositoryId: '9', grantId: 'g',
        provider: 'github', scope: 'sample', target: { host: 'github.com', scope: 'sample', name: 'app', project: null },
      }),
      readGrant: () => control.allowed ? 'valid' : 'denied',
      copilotAccounts: () => ({ defaultAccountId: 'a', items: control.enabled
        ? [{ id: 'a', accountLabel: 'Account', host: 'github.com', state: 'connected', entitlement: 'verified' }] : [] }),
      readCopilotToken: async () => 'test',
    },
    catalog: async () => ({ models: control.model ? ['gpt-5', 'claude-sonnet'].map(id => ({
      id, name: id, policy: 'enabled' as const, reasoning: ['high'], defaultReasoning: 'high',
    })) : null }),
    workerFactory: async () => ({
      async ping() {}, async close() {},
      async open() {
        return { async ask({ stage }, signal) {
          control.signal = signal;
          control.calls++;
          await wait.promise;
          if (stage === 'contribute') return { stage, text: 'A proposal', credits: 1 };
          if (stage === 'review') return { stage, verdict: 'agree', explanation: 'Complete.', credits: 1 };
          return { stage, summary: 'Combined', draft: { title: 'Export', body: 'Download orders.', labels: [] }, credits: 1 };
        } };
      },
    }),
    loadDraftContext: async (_owner, _id, seed) => ({ repoName: 'sample', recentIssues: [], input: seed }),
    prepareCandidate: draft => draft,
    publisher: { approve: vi.fn(), recheck: vi.fn() },
  });
  onTestFinished(async () => { wait.resolve(); await service.close(); db.close(); });
  return { service, control, wait };
}

it('continues when a view disconnects, sends only committed notices, and denies a reconnected generation', async () => {
  const { service, control, wait } = setup();
  expect(await service.options(owner, 'c')).toMatchObject({ available: 3, total: 3 });
  const first = await service.start(owner, 'c', input);
  const { id } = first;
  await vi.waitFor(() => expect(control.calls).toBe(2));
  const read = () => service.read(owner, 'c', id);
  const unsubscribe = service.subscribe(owner, 'c', id, () => {});
  unsubscribe();
  expect(control.signal?.aborted).toBe(false);
  expect(await service.start(owner, 'c', input)).toEqual(first);
  await expect(service.start(owner, 'c', { ...input, requestId: 'busy' })).rejects.toThrow('BRAINSTORM_BUSY');
  const notices: BrainstormNoticeDto[] = [];
  const stop = service.subscribe(owner, 'c', id, notice => {
    expect(read().sequence).toBe(notice.sequence);
    notices.push(notice);
  });
  wait.resolve();
  await vi.waitFor(() => expect(read().state).toBe('ready'));
  expect(control.calls).toBe(5);
  expect(notices.at(-1)?.state).toBe('ready');
  expect(Object.keys(notices[0]!).sort()).toEqual(['id', 'sequence', 'state']);
  stop();
  const seq = read().sequence;
  await service.command(owner, 'c', id, { action: 'archive', expectedSequence: seq, requestId: 'archive' });
  expect(service.list(owner, 'c').items[0]?.state).toBe('archived');
  control.generation++;
  expect(service.list(owner, 'c').items).toHaveLength(0);
  expect(read).toThrow('NOT_FOUND');
});

it('stops an in-flight discussion on access loss without accepting the result', async () => {
  const { service, control, wait } = setup();
  const { id } = await service.start(owner, 'c', input);
  await vi.waitFor(() => expect(control.calls).toBe(2));
  control.allowed = false;
  expect(() => service.read(owner, 'c', id)).toThrow('ACCESS_DENIED');
  wait.resolve();
  await vi.waitFor(() => expect(control.signal?.aborted).toBe(true));
  control.allowed = true;
  expect(service.read(owner, 'c', id)).toMatchObject({ state: 'paused', current: null, votes: [] });
});

it('refuses unavailable account or catalog without creating boards or billing sessions', async () => {
  const { service, control } = setup();
  control.enabled = false;
  expect((await service.options(owner, 'c')).availability.available).toBe(false);
  control.enabled = true;
  control.model = false;
  await expect(service.start(owner, 'c', input)).rejects.toThrow('CAPABILITY_UNAVAILABLE');
  expect(service.list(owner, 'c').items).toEqual([]);
  expect(control.calls).toBe(0);
});

it('replays the latest notice without discussion text, serves scoped reads and closes the stream on logout', async () => {
  const { service, wait } = setup();
  const app = Fastify();
  const sseRegistry = createSseSessionRegistry();
  const origin = 'https://factory.example';
  const guards = createSessionGuards({ origin, resolveRequester: () => owner, verifyCsrf: () => true });
  const unused = (): never => { throw new Error('Not a manual issue operation'); };
  registerBrainstormRoutes(createRouteRegistrar(app), {
    guards, sseRegistry, issues: { brainstorms: service, issue: unused, issues: unused, closeIssue: unused },
  });
  const host = await app.listen({ host: '127.0.0.1', port: 0 });
  onTestFinished(async () => { sseRegistry.closeAll(); await app.close(); });
  const headers = { cookie: 'factory_session=sample', origin, 'x-csrf-token': 'csrf' };
  const root = '/api/connections/c/issues/brainstorms';
  const post = (url: string, payload: object) => app.inject({ method: 'POST', url, headers, payload });
  expect((await post(`${root}/options`, {})).json().available).toBe(3);
  const started = await post(root, input);
  expect(started.statusCode).toBe(202);
  const path = `${root}/${started.json().id}`;
  expect(started.headers.location).toBe(path);
  const list = await app.inject({ url: root, headers });
  expect(list.json().items).toHaveLength(1);
  const stream = await fetch(`${host}${path}/stream`, { headers, signal: AbortSignal.timeout(5_000) });
  const reader = stream.body!.getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  expect(first).toContain('"state":"discussing"');
  expect(first).not.toContain('Export');
  sseRegistry.closeForSession('sample');
  expect((await reader.read()).done).toBe(true);
  wait.resolve();
  await vi.waitFor(() => expect(service.list(owner, 'c').items[0]!.state).toBe('ready'));
  const detail = await app.inject({ url: `${path}?afterSeq=1`, headers });
  expect(detail.headers['cache-control']).toContain('no-store');
  expect(detail.json().posts).toHaveLength(5);
  expect((await post(`${path}/commands`, {
    action: 'archive', requestId: 'archive', expectedSequence: detail.json().sequence,
  })).statusCode).toBe(202);
});
