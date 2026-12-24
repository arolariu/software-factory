import { existsSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { createSdkWorkerFactory, resolveRoster, type PeerRequest } from './peer.js';

const input = { agents: 3, requestId: 'open', seed: { title: 'Export' }, accountId: 'a',
  primary: { model: 'gpt-5', reasoningEffort: 'high' }, secondary: { model: 'claude' } } as const;
const options = {
  accountId: 'a', available: 3, total: 3, availability: { available: true } as const,
  models: ['gpt-5', 'claude', 'gpt-4', 'custom'].map((id, index) => ({
    id, name: id, family: ['openai', 'anthropic', 'openai'][index] ?? null, reasoning: ['high'], defaultReasoning: null,
  })),
};

it('requires enabled, supported, distinct families and gives all seats to peers', () => {
  expect(resolveRoster(options, input).map(p => p.model)).toEqual(['gpt-5', 'claude', 'gpt-5']);
  expect(resolveRoster(options, { ...input, agents: 5 }).map(p => [p.model, p.reasoningEffort])).toEqual([
    ['gpt-5', 'high'], ['claude', null], ['gpt-5', 'high'], ['claude', null], ['gpt-5', 'high'],
  ]);
  for (const secondary of [{ model: 'gpt-4' }, { model: 'custom' }, { model: 'off' }, { model: 'claude', reasoningEffort: 'low' }]) {
    expect(() => resolveRoster(options, { ...input, secondary })).toThrow('INVALID_REQUEST');
  }
});

it('warms an isolated client, confines the session and accepts only the requested public response', async () => {
  let home = '';
  const replies = [
    '```JSON\n{\n  "text": "Consider all pages."\n}\n```', '{"verdict":"object","explanation":"Page limit missing"}',
    '{"summary":"Covers pagination","draft":{"title":"Export","body":"All pages","labels":["UI"]}}',
    JSON.stringify({ text: '{ "headers": { "Accept": "application/json" } }' }),
    '{"text":"Extra field","private":"excluded"}', 'not json',
    '{"text":"fixture-sensitive-value"}', 'x'.repeat(100_001),
    '{"summary":"Changed","draft":{"title":"Export","body":"All pages","labels":["unavailable"]}}',
  ];
  const send = vi.fn(async () => replies.length ? { data: { content: replies.shift()! } } : undefined);
  const stopped = vi.fn(async () => {});
  const factory = createSdkWorkerFactory(async config => {
    home = config.baseDirectory;
    expect(config).toMatchObject({ mode: 'empty', useLoggedInUser: false });
    expect('gitHubToken' in config).toBe(false);
    expect(config.env['GITHUB_TOKEN']).toBeUndefined();
    return {
      async start() {}, async ping() {}, forceStop: stopped,
      async createSession(choice) {
        expect(choice).toMatchObject({ model: 'gpt-5', reasoningEffort: 'high', availableTools: [], enableSkills: false, enableConfigDiscovery: false });
        expect(choice.onPermissionRequest()).toEqual({ kind: 'reject', feedback: expect.stringMatching(/\S/) });
        return { sendAndWait: send, async disconnect() {},
          rpc: { abort: async () => ({ success: true }), usage: { getMetrics: async () => ({ aiCreditsStatus: 'complete', totalNanoAiu: 500_000_000 }) } } };
      },
    };
  });
  const worker = await factory();
  const signal = new AbortController().signal;
  try {
    await worker.ping();
    expect(send).not.toHaveBeenCalled();
    const peer = await worker.open(resolveRoster(options, input)[0]!, 'fixture-sensitive-value', signal, () => {});
    const common: Omit<PeerRequest, 'stage'> = {
      context: { repoName: 'sample', input: input.seed, availableLabels: ['ui'], recentIssues: [] },
      posts: [], current: null, round: 1, omitted: false,
    };
    expect(await peer.ask({ ...common, stage: 'contribute' }, signal)).toMatchObject({ text: 'Consider all pages.', credits: 0.5 });
    expect(await peer.ask({ ...common, stage: 'review' }, signal)).toMatchObject({ verdict: 'object', credits: 0 });
    expect(await peer.ask({ ...common, stage: 'revise' }, signal)).toMatchObject({ draft: { labels: ['ui'] } });
    expect(await peer.ask({ ...common, stage: 'contribute' }, signal)).toMatchObject({
      text: '{ "headers": { "Accept": "application/json" } }',
    });
    for (const [stage, code] of [
      ['contribute', 'DRAFT_INVALID_RESPONSE'], ['contribute', 'DRAFT_INVALID_RESPONSE'],
      ['contribute', 'BRAINSTORM_REPLY_WITHHELD'], ['contribute', 'BRAINSTORM_REPLY_TOO_LONG'],
      ['revise', 'DRAFT_INVALID_RESPONSE'], ['review', 'DRAFT_INVALID_RESPONSE'],
    ] as const) {
      await expect(peer.ask({ ...common, stage }, signal)).rejects.toThrow(code);
    }
    expect(send).toHaveBeenCalledTimes(10);
  } finally { await worker.close(); }
  expect(stopped).toHaveBeenCalledOnce();
  expect(existsSync(home)).toBe(false);
});

it('gives synthesis its own deadline and never copies an invalid reply into a correction', async () => {
  const waits: number[] = [];
  let correction = false;
  const worker = await createSdkWorkerFactory(async () => ({
    async start() {}, async ping() {}, async forceStop() {},
    async createSession() {
      return {
        async sendAndWait({ prompt }, timeout) {
          waits.push(timeout!);
          if (waits.length === 2) correction = prompt.includes('Correct') && !prompt.includes('invalid fixture');
          return { data: { content: waits.length === 1 ? 'invalid fixture' : '{"text":"fixture-sensitive-value"}' } };
        },
        async disconnect() {},
        rpc: { abort: async () => ({ success: true }), usage: { getMetrics: async () => null } },
      };
    },
  }))();
  const signal = new AbortController().signal;
  const request: PeerRequest = { context: { repoName: 'sample', input: input.seed, recentIssues: [] },
    stage: 'revise', posts: [], current: null, round: 1, omitted: false };
  try {
    const agent = await worker.open(resolveRoster(options, input)[0]!, 'fixture-sensitive-value', signal, () => {});
    await expect(agent.ask(request, signal)).rejects.toMatchObject({ code: 'DRAFT_INVALID_RESPONSE' });
    await expect(agent.ask({ ...request, correction: true }, signal)).rejects.toMatchObject({ code: 'BRAINSTORM_REPLY_WITHHELD' });
    expect(waits).toEqual([90_000, 20_000]);
    expect(correction).toBe(true);
  } finally { await worker.close(); }
});

it('disconnects a session that finishes opening after a cancelled lease has already been released', async () => {
  const starting = Promise.withResolvers<void>();
  const controller = new AbortController();
  let connected = false;
  const factory = createSdkWorkerFactory(async () => ({
    async start() {}, async ping() {}, async forceStop() {},
    async createSession() {
      await starting.promise;
      connected = true;
      return {
        async sendAndWait() { throw new Error('no turns allowed'); },
        async disconnect() { connected = false; },
        rpc: { abort: async () => ({ success: true }), usage: { getMetrics: async () => null } },
      };
    },
  }));
  const worker = await factory();
  const opening = worker.open(resolveRoster(options, input)[0]!, 'fixture', controller.signal, () => {});
  controller.abort();
  await expect(opening).rejects.toMatchObject({ name: 'AbortError' });
  await worker.close();
  starting.resolve();
  await starting.promise;
  await vi.waitFor(() => expect(connected).toBe(false));
});

it('drains a cancelled SDK open and its late disconnect before resetting the client for new guidance', async () => {
  const created = Promise.withResolvers<void>(), disconnected = Promise.withResolvers<void>();
  const events: string[] = [];
  const worker = await createSdkWorkerFactory(async () => ({
    async start() {}, async ping() {}, async forceStop() {},
    async createSession() {
      await created.promise;
      events.push('opened');
      return {
        async sendAndWait() { throw new Error('No turn expected'); },
        async disconnect() { await disconnected.promise; events.push('disconnected'); },
        rpc: { abort: async () => ({ success: true }), usage: { getMetrics: async () => null } },
      };
    },
  }))();
  try {
    const redirect = new AbortController();
    const opening = worker.open(resolveRoster(options, input)[0]!, 'fixture', redirect.signal, () => {});
    redirect.abort();
    await expect(opening).rejects.toMatchObject({ name: 'AbortError' });
    const resetting = worker.reset!().then(() => events.push('reset'));
    await new Promise(resolve => setImmediate(resolve));
    created.resolve();
    await new Promise(resolve => setImmediate(resolve));
    disconnected.resolve();
    await resetting;
    expect(events).toEqual(['opened', 'disconnected', 'reset']);
  } finally { created.resolve(); disconnected.resolve(); await worker.close(); }
});

it.each(['confirmed', 'failed', 'revoked'])('rechecks authorization after the preceding turn aborts (%s)', async outcome => {
  const aborted = Promise.withResolvers<void>();
  let sends = 0, authorized = true;
  const factory = createSdkWorkerFactory(async () => ({
    async start() {}, async ping() {}, async forceStop() {},
    async createSession() {
      return {
        async sendAndWait() {
          if (++sends === 1) await aborted.promise;
          return { data: { content: '{"text":"Use all pages."}' } };
        },
        async disconnect() {},
        rpc: {
          async abort() {
            await aborted.promise;
            if (outcome === 'failed') throw new Error('No acknowledgement');
            return { success: true };
          },
          usage: { getMetrics: async () => null },
        },
      };
    },
  }));
  const worker = await factory();
  try {
    const end = new AbortController(), redirect = new AbortController();
    const open = (peer: number) => worker.open({ peer, model: 'gpt-5', reasoningEffort: null, credits: null }, 'fixture', end.signal,
      () => { if (!authorized) throw new Error('Access lost'); });
    const peer = await open(1);
    const request: PeerRequest = {
      context: { repoName: 'sample', input: input.seed, recentIssues: [] },
      stage: 'contribute', posts: [], current: null, round: 1, omitted: false,
    };
    const first = peer.ask(request, redirect.signal);
    redirect.abort();
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    const next = peer.ask({ ...request, round: 2 }, end.signal);
    expect(sends).toBe(1);
    authorized = outcome !== 'revoked';
    aborted.resolve();
    if (outcome === 'confirmed') await expect(next).resolves.toMatchObject({ text: 'Use all pages.', credits: null });
    else if (outcome === 'revoked') await expect(next).rejects.toThrow('Access lost');
    else await expect(next).rejects.toThrow('DRAFT_CANCELLED');
    expect(sends).toBe(outcome === 'confirmed' ? 2 : 1);
  } finally { await worker.close(); }
});

it.each(['drained', 'refused', 'stuck'])('does not start another session on an interrupted client until confirmed and drained (%s)', async outcome => {
  const pending = Promise.withResolvers<void>();
  let sends = 0;
  const factory = createSdkWorkerFactory(async () => ({
    async start() {}, async ping() {}, async forceStop() {},
    async createSession() {
      return {
        async sendAndWait() {
          if (++sends === 1) await pending.promise;
          return { data: { content: '{"text":"Check all pages."}' } };
        },
        async disconnect() {},
        rpc: {
          abort: async () => ({ success: outcome !== 'refused' }),
          usage: { getMetrics: async () => null },
        },
      };
    },
  }));
  const worker = await factory();
  vi.useFakeTimers();
  try {
    const live = new AbortController().signal, redirect = new AbortController();
    const open = (peer: number) => worker.open({ peer, model: 'gpt-5', reasoningEffort: null, credits: null }, 'fixture', live, () => {});
    const fourth = await open(4), first = await open(1);
    const request: PeerRequest = {
      context: { repoName: 'sample', input: input.seed, recentIssues: [] },
      stage: 'contribute', posts: [], current: null, round: 1, omitted: false,
    };
    const old = fourth.ask(request, redirect.signal);
    redirect.abort();
    await expect(old).rejects.toMatchObject({ name: 'AbortError' });
    const next = Promise.allSettled([first.ask({ ...request, round: 2 }, live)]);
    await vi.advanceTimersByTimeAsync(100);
    const beforeDrain = sends;
    if (outcome !== 'stuck') pending.resolve();
    await vi.advanceTimersByTimeAsync(5_000);
    const [result] = await next;
    if (outcome === 'drained') expect(result).toMatchObject({ status: 'fulfilled', value: { text: 'Check all pages.' } });
    else expect(result).toMatchObject({ status: 'rejected', reason: { code: 'DRAFT_CANCELLED' } });
    expect(beforeDrain).toBe(1);
    expect(sends).toBe(outcome === 'drained' ? 2 : 1);
  } finally {
    pending.resolve();
    vi.useRealTimers();
    await worker.close();
  }
});

it('cleans the isolated home even when SDK startup fails before the first session', async () => {
  let home = '';
  const factory = createSdkWorkerFactory(async config => {
    home = config.baseDirectory;
    throw new Error('Client unavailable');
  });
  await expect(factory()).rejects.toThrow('Client unavailable');
  expect(existsSync(home)).toBe(false);
});
