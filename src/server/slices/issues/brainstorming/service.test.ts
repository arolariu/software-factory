import Fastify from 'fastify';
import { expect, it, onTestFinished, vi } from 'vitest';
import { COPILOT_FORCE_STOP_TIMEOUT_MS } from '../../../core/copilot/constants.js';
import { createSessionGuards } from '../../../core/http/guards.js';
import { ApiFailure } from '../../../core/http/problems.js';
import { createRouteRegistrar } from '../../../core/http/route-builder.js';
import { createSseSessionRegistry } from '../../../core/http/sse-registry.js';
import { migrate } from '../../../core/persistence/migrations.js';
import { openMigratedTestDb, openTestDbAtVersion } from '../../../core/persistence/test-db.test-helper.js';
import * as telemetry from '../../../core/telemetry/errors.js';
import type {
  BrainstormNoticeDto, BrainstormRecoveryDto, DraftContextSource, StartBrainstormDto,
} from '../../../../shared/slices/issues/brainstorm.js';
import { createSdkWorkerFactory } from './peer.js';
import type { BrainstormWorkerFactory } from './pool.js';
import { createBrainstormPublisher } from './publisher.js';
import { createBrainstormService } from './service.js';
import { registerBrainstormRoutes } from './routes.js';
import { addOldRound } from './old-round.test-helper.js';
import { createBrainstormStore } from './store.js';

const owner = { id: 'owner' };
const input: StartBrainstormDto = {
  requestId: 'start', accountId: 'a', seed: { prompt: 'Export' }, agents: 2,
  primary: { model: 'gpt-5' }, secondary: { model: 'claude-sonnet' },
};
const effortTeam = { ...input, primary: { model: 'gpt-5', reasoningEffort: 'high' },
  secondary: { model: 'claude-sonnet', reasoningEffort: 'high' } };
function recoveryCommand({ action, planId, attempt }: BrainstormRecoveryDto, expectedSequence: number, requestId: string) {
  return { action, planId, attempt, expectedSequence, requestId };
}
function setup(workerFactory?: BrainstormWorkerFactory, db = openMigratedTestDb()) {
  const store = createBrainstormStore(db);
  const wait = Promise.withResolvers<void>();
  const control = {
    generation: 1, host: 'github.com', connected: true, enabled: true, model: true,
    disabledModel: '', unsupportedEffort: '',
    beforeContext: vi.fn(async () => {}), beforeOpen: vi.fn(async () => {}),
    access: 'valid' as 'valid' | 'denied' | 'unverified', calls: 0, signal: undefined as AbortSignal | undefined,
    writes: 0, workers: 0, stopped: 0, failStop: false, failStartup: false, pendingStop: undefined as Promise<void> | undefined,
    grantGone: false,
    missingContext: new Array<DraftContextSource>(),
    recentIssues: new Array<string>(),
    timeoutWriter: false, timeoutStage: 'review', timeoutPeers: new Set<number>(), stages: new Array<string>(),
  };
  const publisher = createBrainstormPublisher({
    store, prepareCandidate: draft => draft, localItems: () => undefined, sync() {},
    async publishHosted(_binding, _draft, _intent, recheck, beforeDispatch) {
      if (!recheck) { beforeDispatch(); control.writes++; throw new Error('Lost reply'); }
      return { key: '42', url: 'https://github.com/example/app/issues/42', missingLabels: [], unverified: [] };
    },
  });
  const readGrant = vi.fn(() => control.access);
  const service = createBrainstormService({
    store, publisher,
    connections: () => ({ items: control.connected ? [{ id: 'c', repoId: 'r', access: 'checked', state: 'connected' }] : [] }),
    identity: {
      repositoryContext: () => {
        // The identity module throws only for a grant that is gone. After any other denial it still answers.
        if (control.grantGone) throw new ApiFailure('ACCESS_DENIED');
        return !control.connected ? undefined : ({
          id: 'c', repoId: 'r', generation: control.generation, repositoryId: '9', grantId: 'g',
          provider: 'github', scope: 'sample', target: { host: control.host, scope: 'sample', name: 'app', project: null },
        });
      },
      readGrant,
      copilotAccounts: () => ({ defaultAccountId: null, items: control.enabled
        ? [{ id: 'a', accountLabel: 'Account', host: 'github.com', state: 'connected', entitlement: 'verified' }] : [] }),
      readCopilotToken: async () => 'test',
    },
    catalog: async () => ({ models: control.model ? ['gpt-5', 'claude-sonnet', 'custom', 'auto'].map(id => ({
      id, name: id, policy: id === control.disabledModel ? 'disabled' as const : 'enabled' as const,
      reasoning: id === control.unsupportedEffort ? [] : ['high'], defaultReasoning: 'high',
      ...(id === 'gpt-5' && { tokenPricing: { unit: 'nano_aiu' as const, batchSize: 100, inputPrice: 5, outputPrice: 12 } }),
    })) : null }),
    workerFactory: workerFactory ?? (async () => ({
      async ping() {
        control.workers++;
        if (control.failStartup) throw new Error('Runtime unavailable');
      },
      async close() {
        control.stopped++;
        if (control.failStop && control.stopped === 1) throw new Error('Stop not confirmed');
        return control.pendingStop && control.stopped === 1 ? { stopped: control.pendingStop } : undefined;
      },
      async open(member) {
        await control.beforeOpen();
        return { async ask({ stage }, signal) {
          control.signal = signal;
          control.calls++;
          control.stages.push(`${stage}:${member.peer}`);
          await wait.promise;
          if ((stage === 'revise' && control.timeoutWriter) || (stage === control.timeoutStage && control.timeoutPeers.has(member.peer))) {
            throw new ApiFailure('DRAFT_TIMEOUT');
          }
          if (stage === 'contribute') return { stage, text: 'A proposal', credits: 1 };
          if (stage === 'review') return { stage, verdict: 'agree', explanation: 'Complete.', credits: 1 };
          return { stage, summary: 'Combined', draft: { title: 'Export', body: 'Download orders.', labels: [] }, credits: 1 };
        } };
      },
    })),
    loadDraftContext: async (_owner, _id, seed) => {
      await control.beforeContext();
      return { repoName: 'sample', recentIssues: control.recentIssues, input: seed, missingContext: control.missingContext };
    },
    prepareCandidate: draft => draft,
  });
  onTestFinished(async () => { wait.resolve(); await service.close(); db.close(); });
  return { service, control, wait, store, readGrant };
}

it.each(['writer', 'group', 'changed', 'unverified', 'legacy'])('resumes only the reviewed steps after a timeout (%s)', async mode => {
  const db = mode === 'legacy' ? openTestDbAtVersion(55) : openMigratedTestDb();
  const { service, control, store, wait } = setup(undefined, db);
  const team = { ...input, agents: 5 };
  const binding = { ownerId: owner.id, connectionId: 'c', generation: 1, repositoryId: '9', provider: 'github' } as const;
  let id: string;
  wait.resolve();
  if (mode === 'unverified') control.missingContext.push('recent_issues');
  if (mode === 'legacy') {
    id = store.start(binding, team).id;
    addOldRound(db, id, { draft: { title: 'Export', body: 'One page.', labels: [] }, votes: [1, 2, 3, 4, 5], state: 'ready' });
    store.command(binding, id, {
      action: 'refine', text: 'Include all pages', requestId: 'refine', expectedSequence: store.read(binding, id).sequence,
    });
    addOldRound(db, id, { proposals: [1, 2, 3, 4, 5], state: 'paused' });
    migrate(db);
  } else {
    if (mode === 'group') control.timeoutPeers = new Set([2, 4]);
    else control.timeoutWriter = true;
    id = (await service.start(owner, 'c', team)).id;
  }
  const read = () => service.read(owner, 'c', id);
  await vi.waitFor(() => expect(read().state).toBe('paused'));
  if (mode === 'legacy') {
    expect(read()).toMatchObject({ votes: [], current: { version: 1 }, recovery: 'review_saved' });
    expect(control.calls).toBe(0);
  } else expect(read().current).toBeNull();
  if (mode === 'writer') expect(read().votes).toHaveLength(5);
  if (mode === 'group') expect(read().votes).toHaveLength(3);
  control.stages.length = 0;
  control.timeoutPeers.clear();
  control.timeoutWriter = false;
  if (mode === 'changed') control.recentIssues.push('New issue since the review');
  const plan = await service.preview(owner, 'c', id);
  expect(plan.normal).toBe(mode === 'writer' ? 1 : mode === 'group' ? 3 : 6);
  expect(plan.action).toBe(['changed', 'legacy', 'unverified'].includes(mode) ? 'review_saved' : 'retry');
  if (mode === 'unverified') expect(plan.context).toBe('unknown');
  if (mode === 'changed') expect(plan.context).toBe('changed');
  expect(control.stages).toHaveLength(0);
  const command = recoveryCommand(plan, read().sequence, 'recover');
  const result = await service.command(owner, 'c', id, command);
  expect(await service.command(owner, 'c', id, command)).toEqual(result);
  await vi.waitFor(() => expect(read().state).toBe('ready'));
  expect(control.stages).toHaveLength(plan.normal);
  expect(control.stages.at(-1)).toBe(mode === 'legacy' ? 'revise:2' : 'revise:1');
  expect(control.stages).not.toContain('contribute:1');
  if (mode === 'group') expect(control.stages.slice(0, 2).sort()).toEqual(['review:2','review:4']);
  const version = mode === 'legacy' ? 2 : 1;
  expect(read()).toMatchObject({ round: version, current: { version }, decisionBasis: 'idea' });
  if (mode === 'legacy') {
    const history = service.history(owner, 'c', id).items;
    expect(history.map(item => [item.round, item.basis, item.votes.length])).toEqual([[2, 'idea', 5], [1, 'draft', 5]]);
  }
});

it.each([
  { writer: 1, required: 'gpt-5', completed: 'claude-sonnet', credits: [3, 2] },
  { writer: 2, required: 'claude-sonnet', completed: 'gpt-5', credits: [5, 5] },
])('validates only writer $writer for draft recovery and keeps the numbered roster', async ({ writer, required, completed, credits }) => {
  const { service, control, wait } = setup();
  control.timeoutWriter = writer === 1;
  wait.resolve();
  const { id } = await service.start(owner, 'c', effortTeam);
  const read = () => service.read(owner, 'c', id);
  if (writer === 2) {
    await vi.waitFor(() => expect(read().state).toBe('ready'));
    control.timeoutWriter = true;
    await service.command(owner, 'c', id, { action: 'refine', text: 'Include all pages',
      requestId: 'refine', expectedSequence: read().sequence });
  }
  await vi.waitFor(() => expect(read().state).toBe('paused'));
  const plan = await service.preview(owner, 'c', id);
  expect(plan).toMatchObject({ stage: 'draft', peers: [writer], normal: 1 });
  const command = recoveryCommand(plan, read().sequence, 'recover');
  control.timeoutWriter = false;
  control.stages.length = 0;
  control.disabledModel = required;
  await expect(service.command(owner, 'c', id, command)).rejects.toThrow('INVALID_REQUEST');
  control.disabledModel = completed;
  control.unsupportedEffort = required;
  await expect(service.command(owner, 'c', id, command)).rejects.toThrow('INVALID_REQUEST');
  expect(control.stages).toEqual([]);
  control.unsupportedEffort = '';
  const receipt = await service.command(owner, 'c', id, command);
  expect(await service.command(owner, 'c', id, command)).toEqual(receipt);
  await vi.waitFor(() => expect(read().state).toBe('ready'));
  expect(control.stages).toEqual([`revise:${writer}`]);
  expect(read().roster).toMatchObject([
    { peer: 1, model: 'gpt-5', reasoningEffort: 'high', credits: credits[0], usageIncomplete: writer === 1 },
    { peer: 2, model: 'claude-sonnet', reasoningEffort: 'high', credits: credits[1], usageIncomplete: writer === 2 },
  ]);
});

it.each([
  { stage: 'contribute', peer: 3, needsSecondary: true, turns: ['contribute:3', 'review:1', 'review:2', 'review:3', 'revise:1'] },
  { stage: 'review', peer: 2, needsSecondary: true, turns: ['review:2', 'revise:1'] },
  { stage: 'review', peer: 3, needsSecondary: false, turns: ['review:3', 'revise:1'] },
])('checks pending reviewers and writer after $stage fails for peer $peer', async ({ stage, peer, needsSecondary, turns }) => {
  const { service, control, wait } = setup();
  control.timeoutStage = stage;
  control.timeoutPeers.add(peer);
  wait.resolve();
  const { id } = await service.start(owner, 'c', { ...effortTeam, agents: 3 });
  const read = () => service.read(owner, 'c', id);
  await vi.waitFor(() => expect(read().state).toBe('paused'));
  const plan = await service.preview(owner, 'c', id);
  expect(plan).toMatchObject({ peers: [peer], normal: turns.length });
  const command = recoveryCommand(plan, read().sequence, 'recover');
  control.timeoutPeers.clear();
  control.stages.length = 0;
  control.unsupportedEffort = 'gpt-5';
  await expect(service.command(owner, 'c', id, command)).rejects.toThrow('INVALID_REQUEST');
  control.unsupportedEffort = '';
  control.disabledModel = 'claude-sonnet';
  if (needsSecondary) {
    await expect(service.command(owner, 'c', id, command)).rejects.toThrow('INVALID_REQUEST');
    control.disabledModel = '';
  }
  await service.command(owner, 'c', id, command);
  await vi.waitFor(() => expect(read().state).toBe('ready'));
  expect(control.stages).toEqual(turns);
});

it.each(['retry', 'review_saved'])('requires renewed review if context changes while opening a %s session', async action => {
  const { service, control, wait } = setup();
  control.timeoutWriter = true;
  wait.resolve();
  const { id } = await service.start(owner, 'c', input);
  const read = () => service.read(owner, 'c', id);
  await vi.waitFor(() => expect(read().state).toBe('paused'));
  const saved = read();
  if (action === 'review_saved') control.recentIssues = ['First change'];
  const plan = await service.preview(owner, 'c', id);
  expect(plan.action).toBe(action);
  const command = recoveryCommand(plan, saved.sequence, 'recover');
  control.timeoutWriter = false;
  control.stages.length = 0;
  control.beforeOpen.mockImplementationOnce(async () => { control.recentIssues = ['Changed during open']; });
  const receipt = await service.command(owner, 'c', id, command);
  await vi.waitFor(() => expect(read().state).not.toBe('discussing'));
  expect(control.stages).toEqual([]);
  expect(read()).toMatchObject({ state: 'paused', problem: 'BRAINSTORM_CHANGED', current: null,
    roster: saved.roster, progress: { proposals: 2, corrections: 0 } });
  expect(await service.command(owner, 'c', id, command)).toEqual(receipt);
  const next = await service.preview(owner, 'c', id);
  expect(next).toMatchObject({ context: 'changed', action: 'review_saved', stage: 'verdict', normal: 3 });
  await service.command(owner, 'c', id, recoveryCommand(next, read().sequence, 'review'));
  await vi.waitFor(() => expect(read().state).toBe('ready'));
  expect(control.stages).toEqual(['review:1', 'review:2', 'revise:1']);
  expect(read().posts.filter(p => p.kind === 'proposal')).toEqual(saved.posts.filter(p => p.kind === 'proposal'));
});

it.each(['same', 'revoked'])('rechecks the receipt when an overlapping recovery wins during context loading (%s binding)', async mode => {
  const { service, control, wait } = setup();
  control.timeoutWriter = true;
  wait.resolve();
  const { id } = await service.start(owner, 'c', input);
  const read = () => service.read(owner, 'c', id);
  await vi.waitFor(() => expect(read().state).toBe('paused'));
  const plan = await service.preview(owner, 'c', id);
  const command = recoveryCommand(plan, read().sequence, 'same-retry');
  const waiting = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  control.timeoutWriter = false;
  control.beforeContext.mockImplementationOnce(() => { waiting.resolve(); return resume.promise; });
  const delayed = service.command(owner, 'c', id, command);
  await waiting.promise;
  const receipt = await service.command(owner, 'c', id, command);
  await vi.waitFor(() => expect(read().state).toBe('ready'));
  if (mode === 'revoked') control.generation++;
  resume.resolve();
  if (mode === 'revoked') await expect(delayed).rejects.toThrow('ACCESS_UNVERIFIED');
  else await expect(delayed).resolves.toEqual(receipt);
  expect(control.calls).toBe(6);
});

it('yields between full retention batches and cancels a scheduled follow-up on shutdown', async () => {
  const { service, store } = setup();
  vi.useFakeTimers();
  try {
    const prune = vi.spyOn(store, 'prunePublished').mockReturnValueOnce(50).mockReturnValueOnce(50).mockReturnValueOnce(1);
    service.recoverInterrupted();
    expect(prune).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(prune).toHaveBeenCalledTimes(3);
    prune.mockReturnValueOnce(50);
    await vi.advanceTimersToNextTimerAsync();
    expect(prune).toHaveBeenCalledTimes(4);
    await service.close();
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(prune).toHaveBeenCalledTimes(4);
  } finally { vi.useRealTimers(); }
});

it('logs a failed hourly retention sweep and retries on the next tick', async () => {
  const { service, store } = setup();
  vi.useFakeTimers();
  const failed = vi.spyOn(telemetry, 'recordSafeFailure');
  try {
    service.recoverInterrupted();
    const prune = vi.spyOn(store, 'prunePublished').mockImplementationOnce(() => { throw new Error('Busy'); });
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(failed).toHaveBeenCalledWith('BRAINSTORM_PRUNE_FAILED');
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(prune).toHaveBeenCalledTimes(2);
  } finally {
    failed.mockRestore();
    await service.close();
    vi.useRealTimers();
  }
});

it('leaves consensus approvable after worker cleanup fails', async () => {
  const { service, control, wait } = setup();
  control.failStop = true;
  wait.resolve();
  const { id } = await service.start(owner, 'c', input);
  await vi.waitFor(() => expect(control.stopped).toBe(2));
  const board = service.read(owner, 'c', id);
  expect(board).toMatchObject({ state: 'ready', problem: null, current: { version: 1 } });
  await service.command(owner, 'c', id, { action: 'approve', requestId: 'create', version: 1, expectedSequence: board.sequence });
  expect(control.writes).toBe(1);
  expect(control.calls).toBe(5);
});

it.each(['failed', 'pending'])('blocks a writer retry until its own lease has stopped (%s)', async mode => {
  const { service, control, wait } = setup();
  const stop = Promise.withResolvers<void>();
  control.timeoutWriter = true;
  if (mode === 'pending') control.pendingStop = stop.promise;
  else control.failStop = true;
  wait.resolve();
  const { id } = await service.start(owner, 'c', input);
  await vi.waitFor(() => expect(control.workers).toBe(4));
  const board = service.read(owner, 'c', id);
  expect(board).toMatchObject({ state: 'paused', problem: 'DRAFT_TIMEOUT', recovery: 'retry' });
  expect((await service.options(owner, 'c')).available).toBe(2);
  const command = { expectedSequence: board.sequence, requestId: 'resume' };
  await expect(service.preview(owner, 'c', id)).rejects.toThrow('BRAINSTORM_BUSY');
  await expect(service.command(owner, 'c', id, { ...command, action: 'continue' })).rejects.toThrow('BRAINSTORM_BUSY');
  expect(control.calls).toBe(5);
  if (mode === 'pending') {
    stop.resolve();
    control.timeoutWriter = false;
    const plan = await vi.waitFor(() => service.preview(owner, 'c', id));
    await service.command(owner, 'c', id, { ...command, action: 'retry', attempt: plan.attempt, planId: plan.planId });
    await vi.waitFor(() => expect(service.read(owner, 'c', id).state).toBe('ready'));
    expect(control.calls).toBe(6);
  }
});

it.each(['confirmed', 'failed', 'shutdown'])('holds the board and slot through an SDK stop timeout (%s)', async outcome => {
  const stopping = Promise.withResolvers<void>();
  let spawned = 0, stops = 0, turns = 0;
  const { service } = setup(createSdkWorkerFactory(async () => {
    const worker = ++spawned;
    return {
      async start() {}, async ping() {},
      async forceStop() { if (worker === 1 && ++stops === 1) await stopping.promise; },
      async createSession() {
        return {
          async sendAndWait() { turns++; throw new ApiFailure('DRAFT_TIMEOUT'); },
          async disconnect() {},
          rpc: { abort: async () => ({ success: true }), usage: { getMetrics: async () => null } },
        };
      },
    };
  }));
  vi.useFakeTimers();
  try {
    const { id } = await service.start(owner, 'c', input);
    await vi.advanceTimersByTimeAsync(COPILOT_FORCE_STOP_TIMEOUT_MS);
    const board = service.read(owner, 'c', id);
    expect(board).toMatchObject({ state: 'paused', problem: 'DRAFT_TIMEOUT' });
    expect(spawned).toBe(4);
    expect((await service.options(owner, 'c')).available).toBe(2);
    await expect(service.preview(owner, 'c', id)).rejects.toThrow('BRAINSTORM_BUSY');
    await expect(service.command(owner, 'c', id, { action: 'continue', expectedSequence: board.sequence,
      requestId: 'resume' })).rejects.toThrow('BRAINSTORM_BUSY');
    if (outcome === 'shutdown') {
      let closed = false;
      const closing = service.close().then(() => { closed = true; });
      await vi.advanceTimersByTimeAsync(COPILOT_FORCE_STOP_TIMEOUT_MS);
      expect(closed).toBe(true);
      await closing;
    }
    expect(stops).toBe(1);
    if (outcome === 'failed') stopping.reject(new Error('Stop failed'));
    else stopping.resolve();
    await vi.advanceTimersByTimeAsync(0);
    if (outcome === 'confirmed') {
      await expect(service.preview(owner, 'c', id)).resolves.toMatchObject({ action: 'retry', normal: 5 });
      expect(spawned).toBe(5);
      expect((await service.options(owner, 'c')).available).toBe(20);
    } else {
      await expect(service.preview(owner, 'c', id)).rejects.toThrow('BRAINSTORM_BUSY');
      expect(spawned).toBe(4);
    }
    expect(turns).toBe(2);
  } finally {
    stopping.resolve();
    await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();
  }
});

it('continues when a view disconnects, sends only committed notices, and denies a reconnected generation', async () => {
  const { service, control, wait } = setup();
  expect(await service.options(owner, 'c')).toMatchObject({ available: 20, total: 20 });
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

it('aborts a detached discussion on access loss without waiting for the peer or an open view', async () => {
  const { service, control, wait } = setup();
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    const { id } = await service.start(owner, 'c', input);
    await vi.waitFor(() => expect(control.calls).toBe(2));
    control.access = 'denied';
    await vi.advanceTimersByTimeAsync(5_000);
    expect(control.signal?.aborted).toBe(true);
    expect(() => service.read(owner, 'c', id)).toThrow('ACCESS_DENIED');
    wait.resolve();
    control.access = 'valid';
    expect(service.read(owner, 'c', id)).toMatchObject({ state: 'paused', problem: 'ACCESS_DENIED', current: null, votes: [] });
    expect((await service.options(owner, 'c')).available).toBe(20);
  } finally { vi.useRealTimers(); }
});

it('shows what waits for the owner unless access is denied or the repository was reconnected', async () => {
  const { service, control, wait } = setup();
  const { id } = await service.start(owner, 'c', input);
  const { waiting, localSessions } = service.desktop;
  expect([waiting(owner), localSessions()]).toEqual([[], 1]);
  wait.resolve();
  await vi.waitFor(() => expect(localSessions()).toBe(0));
  const ready = [{ id, connectionId: 'c', title: 'Export', state: 'ready', since: service.read(owner, 'c', id).updatedAt }];
  expect(waiting(owner)).toEqual(ready);
  control.access = 'unverified';
  expect(waiting(owner)).toEqual(ready);
  control.access = 'denied';
  expect(waiting(owner)).toEqual([]);
  control.grantGone = true;
  expect(waiting(owner)).toEqual([]);
  control.grantGone = false;
  control.access = 'valid';
  control.generation++;
  expect(waiting(owner)).toEqual([]);
  control.connected = false;
  expect(waiting(owner)).toEqual([]);
});

it('checks a repository once for all its discussions that wait', () => {
  const { service, store, readGrant } = setup();
  const binding = { ownerId: owner.id, connectionId: 'c', generation: 1, repositoryId: '9', provider: 'github' } as const;
  for (const requestId of ['first', 'second']) {
    store.pauseIfDiscussing(store.start(binding, { ...input, requestId }).id, 'DRAFT_TIMEOUT');
  }
  expect(service.desktop.waiting(owner)).toHaveLength(2);
  expect(readGrant.mock.calls).toEqual([['c', owner]]);
});

it('drains a running team during shutdown without starting replacement clients', async () => {
  const { service, control } = setup();
  const { id } = await service.start(owner, 'c', input);
  await vi.waitFor(() => expect(control.calls).toBe(2));
  const initial = control.workers;
  await service.close();
  expect(control.signal?.aborted).toBe(true);
  expect(service.read(owner, 'c', id).state).toBe('paused');
  expect(control.workers).toBe(initial);
  expect(control.stopped).toBe(initial);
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

it('does not transfer authorization across a catalog request, a denied host or a lost Copilot account', async () => {
  const { service, control, wait } = setup();
  control.connected = false;
  expect(() => service.list(owner, 'c')).toThrow('NOT_FOUND');
  control.connected = true;
  control.access = 'unverified';
  expect(() => service.list(owner, 'c')).toThrow('ACCESS_UNVERIFIED');
  control.access = 'valid';
  control.host = 'enterprise.example';
  expect(() => service.list(owner, 'c')).toThrow('CAPABILITY_UNAVAILABLE');
  control.host = 'github.com';
  const pending = service.start(owner, 'c', input);
  control.generation++;
  await expect(pending).rejects.toThrow('ACCESS_UNVERIFIED');
  const stale = { ...input, expectedGeneration: 1 };
  await expect(service.start(owner, 'c', stale)).rejects.toThrow('ACCESS_UNVERIFIED');
  expect(service.list(owner, 'c').items).toHaveLength(0);
  const choices = await service.options(owner, 'c');
  expect(choices.models.map(m => [m.id, m.family])).toEqual([
    ['gpt-5', 'openai'], ['claude-sonnet', 'anthropic'], ['custom', null],
  ]);
  const { id } = await service.start(owner, 'c', input);
  await vi.waitFor(() => expect(control.calls).toBe(2));
  control.enabled = false;
  wait.resolve();
  await vi.waitFor(() => expect(service.read(owner, 'c', id)).toMatchObject({
    state: 'paused', problem: 'COPILOT_REAUTH_REQUIRED', current: null,
  }));
  expect(control.calls).toBe(2);
});

it('revalidates the pinned team on continuation and never issues an extra turn or create on replay', async () => {
  const { service, control, wait } = setup();
  const team = { ...input, agents: 3 as const, primary: { model: 'gpt-5', reasoningEffort: 'high' } };
  const [first, replay] = await Promise.all([service.start(owner, 'c', team), service.start(owner, 'c', team)]);
  expect(first).toEqual(replay);
  const { id } = first;
  const read = () => service.read(owner, 'c', id);
  await vi.waitFor(() => expect(control.calls).toBe(3));
  await expect(service.command(owner, 'c', id, {
    action: 'continue', expectedSequence: read().sequence, requestId: 'too-early',
  })).rejects.toThrow('BRAINSTORM_BUSY');
  await service.command(owner, 'c', id, { action: 'pause', expectedSequence: read().sequence, requestId: 'pause' });
  await vi.waitFor(async () => expect((await service.options(owner, 'c')).available).toBe(20));
  const next = { action: 'continue', expectedSequence: read().sequence, requestId: 'next' } as const;
  control.enabled = false;
  await expect(service.command(owner, 'c', id, next)).rejects.toThrow('COPILOT_REAUTH_REQUIRED');
  control.enabled = true;
  control.model = false;
  await expect(service.command(owner, 'c', id, next)).rejects.toThrow('CAPABILITY_UNAVAILABLE');
  expect(read().state).toBe('paused');
  control.model = true;
  wait.resolve();
  const accepted = await service.command(owner, 'c', id, next);
  expect(await service.command(owner, 'c', id, next)).toEqual(accepted);
  await vi.waitFor(() => expect(read().state).toBe('ready'));
  expect(control.calls).toBe(10);
  expect(read().roster.map(p => [p.model, p.reasoningEffort])).toEqual([
    ['gpt-5', 'high'], ['claude-sonnet', null], ['gpt-5', 'high'],
  ]);
  const approve = { action: 'approve', version: 1, expectedSequence: read().sequence, requestId: 'approve' } as const;
  await service.command(owner, 'c', id, approve);
  expect(read().state).toBe('uncertain');
  await service.command(owner, 'c', id, { action: 'recheck', expectedSequence: read().sequence, requestId: 'recover' });
  await service.command(owner, 'c', id, approve);
  expect(read()).toMatchObject({ state: 'published', publication: { key: '42' } });
  expect(control.writes).toBe(1);
  expect(control.calls).toBe(10);
});

it('cancels queued turns and continues all 20 pinned peers without starting another process per peer', async () => {
  const { service, control, wait } = setup();
  const { id } = await service.start(owner, 'c', { ...input, agents: 20 });
  const read = () => service.read(owner, 'c', id);
  await vi.waitFor(() => expect(control.calls).toBe(3));
  expect(control.workers).toBe(3);
  expect((await service.options(owner, 'c')).available).toBe(0);
  await service.command(owner, 'c', id, { action: 'pause', expectedSequence: read().sequence, requestId: 'pause' });
  await vi.waitFor(async () => expect((await service.options(owner, 'c')).available).toBe(20));
  wait.resolve();
  expect(control.calls).toBe(3);
  await service.command(owner, 'c', id, { action: 'continue', expectedSequence: read().sequence, requestId: 'more' });
  await vi.waitFor(() => expect(read().state).toBe('ready'));
  expect(control.calls).toBe(44);
  expect(read().votes).toHaveLength(20);
  expect(read().roster[19]).toMatchObject({ peer: 20, model: 'claude-sonnet', credits: 2 });
  expect(read().roster[1]).toMatchObject({ peer: 2, model: 'claude-sonnet', credits: 3 });
  expect(control.writes).toBe(0);
});

it('only refines a ready board and releases the entire team when a stale refinement loses the race', async () => {
  const { service, control, wait } = setup();
  control.missingContext.push('documentation');
  wait.resolve();
  const { id } = await service.start(owner, 'c', {
    requestId: 'new', seed: { body: 'Report metrics' }, accountId: 'a', agents: 2, primary: { model: 'gpt-5' },
  });
  const read = () => service.read(owner, 'c', id);
  await vi.waitFor(() => expect(read().state).toBe('ready'));
  expect(read().missingContext).toEqual(['documentation']);
  control.missingContext.length = 0;
  const refine = { action: 'refine', text: 'Include a chart', expectedSequence: read().sequence, requestId: 'more' } as const;
  await service.command(owner, 'c', id, refine);
  await vi.waitFor(() => expect(read().current?.version).toBe(2));
  expect(read().missingContext ?? []).toEqual([]);
  await expect(service.command(owner, 'c', id, { ...refine, requestId: 'stale' })).rejects.toThrow('BRAINSTORM_CHANGED');
  expect((await service.options(owner, 'c')).available).toBe(20);
  expect(control.calls).toBe(10);
  expect(read().roster.map(p => p.credits)).toEqual([5, 5]);
});

async function portal(highWaterMark?: number) {
  const { service, wait, control, store } = setup();
  const app = Fastify(highWaterMark ? { http: { highWaterMark } } : {});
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
  return { service, wait, control, store, app, sseRegistry, host, headers, root, post };
}

it('round-trips a filtered library cursor across an archive and rejects it after reconnection', async () => {
  const { app, store, control, headers } = await portal();
  const binding = { ownerId: owner.id, connectionId: 'c', generation: 1, repositoryId: '9', provider: 'github' } as const;
  for (let i = 0; i < 51; i++) store.start(binding, { ...input, requestId: `open-${i}` });
  const first = await app.inject({ url: '/api/brainstorms?state=discussing', headers });
  expect(first.statusCode).toBe(200);
  const { nextCursor, items } = first.json();
  const last = items.at(-1);
  store.command(binding, last.id, { requestId: 'save', action: 'archive', expectedSequence: last.sequence });
  const url = `/api/brainstorms?state=discussing&cursor=${encodeURIComponent(nextCursor)}`;
  const more = await app.inject({ url, headers });
  expect(more.statusCode).toBe(200);
  expect(more.json().items).toHaveLength(1);
  control.generation++;
  expect((await app.inject({ url, headers })).json().code).toBe('SNAPSHOT_CHANGED');
  expect(control.calls).toBe(0);
});

it('resolves private links, lists full scoped counts and serves history without starting a session', async () => {
  const { app, root, headers, post, control, wait } = await portal();
  control.timeoutWriter = true;
  wait.resolve();
  const { id } = (await post(root, input)).json();
  const get = (url: string) => app.inject({ url, headers });
  const detail = () => get(`/api/brainstorms/${id}`);
  await vi.waitFor(async () => expect((await detail()).json().board?.state).toBe('paused'));
  expect((await detail()).json().startRequestId).toBe(input.requestId);
  const response = await get('/api/brainstorms?repo=r&state=paused');
  expect(response.headers['cache-control']).toContain('no-store');
  expect(response.json()).toMatchObject({ counts: { paused: 1 }, items: [{ id, connectionId: 'c', repoId: 'r', stage: 'draft' }] });
  expect((await get('/api/brainstorms?repo=other')).json().items).toEqual([]);
  expect((await get('/api/brainstorms?state=ready')).json()).toMatchObject({ counts: { paused: 1 }, items: [] });
  const path = `${root}/${id}`;
  const current = (await detail()).json().board;
  const rename = { action: 'rename', requestId: 'label', expectedSequence: current.sequence, name: 'Saved' };
  expect((await post(`${path}/commands`, rename)).statusCode).toBe(202);
  expect((await post(`${path}/commands`, rename)).statusCode).toBe(202);
  expect((await detail()).json().startRequestId).toBe(input.requestId);
  expect((await detail()).json().board).toMatchObject({ displayName: 'Saved', current: null });
  expect((await get(`${path}/rounds`)).json().items).toEqual([]);
  expect((await post(`${path}/recovery`, {})).json()).toMatchObject({ action: 'retry', stage: 'draft', normal: 1 });
  expect((await app.inject({ method: 'POST', url: `${path}/recovery`, headers: { cookie: headers.cookie }, payload: {} })).statusCode).not.toBe(200);
  expect(control.calls).toBe(5);
  control.generation++;
  expect((await detail()).statusCode).toBe(404);
  expect((await get('/api/brainstorms')).json()).toMatchObject({ counts: { paused: 0 }, items: [] });
  control.access = 'denied';
  expect((await detail()).statusCode).toBe(404);
  expect((await get('/api/brainstorms')).json().items).toEqual([]);
});

it('closes an idle live view after repository access changes, even without a new board post', async () => {
  const { service, wait, control, app, host, headers, root, post } = await portal();
  wait.resolve();
  const id = (await post(root, input)).json().id;
  await vi.waitFor(() => expect(service.read(owner, 'c', id).state).toBe('ready'));
  const path = `${root}/${id}`;
  const current = (await app.inject({ url: path, headers })).json();
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    const stream = await fetch(`${host}${path}/stream?afterSeq=0`, {
      headers: { ...headers, 'Last-Event-ID': String(current.sequence) }, signal: AbortSignal.timeout(5_000),
    });
    const reader = stream.body!.getReader();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(': keepalive\n\n');
    control.generation++;
    await vi.advanceTimersByTimeAsync(15_000);
    expect((await reader.read()).done).toBe(true);
  } finally { vi.useRealTimers(); }
});

it('catches up to the final committed sequence after a burst fills the live stream buffer', async () => {
  const { service, wait, host, headers, root, post, sseRegistry } = await portal(1024);
  const { id } = (await post(root, { ...input, agents: 20 })).json();
  const stream = await fetch(`${host}${root}/${id}/stream`, { headers, signal: AbortSignal.timeout(5_000) });
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  const first = await reader.read();
  expect(first.value).toContain('"state":"discussing"');
  wait.resolve();
  let notices = '';
  while (!notices.includes('"state":"ready"')) {
    const next = await reader.read();
    if (next.done) break;
    notices += next.value;
  }
  const board = service.read(owner, 'c', id);
  expect(board.state).toBe('ready');
  expect(notices).toContain(`id: ${board.sequence}\n`);
  expect(notices).not.toContain('A proposal');
  sseRegistry.closeForSession('sample');
  expect((await reader.read()).done).toBe(true);
});

it('exposes comparable prices and recovers from a cold start without dispatching a model turn', async () => {
  const { control, root, post } = await portal();
  control.failStartup = true;
  const cold = await post(`${root}/options`, {});
  expect(cold.json()).toMatchObject({ available: 0, total: 20 });
  expect(control.stopped).toBe(3);
  control.failStartup = false;
  const recovered = (await post(`${root}/options`, {})).json();
  expect(recovered.available).toBe(20);
  expect(recovered.models[0]).toMatchObject({
    id: 'gpt-5', tokenPricing: { unit: 'nano_aiu', batchSize: 100, inputPrice: 5, outputPrice: 12 },
  });
  expect(recovered.models[1]).not.toHaveProperty('tokenPricing');
  expect(control.calls).toBe(0);
});

it('replays the latest notice without discussion text, serves scoped reads and closes the stream on logout', async () => {
  const { service, control, wait, app, sseRegistry, host, headers, root, post } = await portal();
  control.missingContext.push('documentation', 'labels', 'recent_issues');
  expect((await post(`${root}/options`, {})).json().available).toBe(20);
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
  expect(detail.json().missingContext).toEqual(['documentation', 'labels', 'recent_issues']);
  expect((await post(`${path}/commands`, {
    action: 'archive', requestId: 'archive', expectedSequence: detail.json().sequence,
  })).statusCode).toBe(202);
});
