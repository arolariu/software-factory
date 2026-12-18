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
  for (const secondary of [{ model: 'gpt-4' }, { model: 'custom' }, { model: 'off' }, { model: 'claude', reasoningEffort: 'low' }]) {
    expect(() => resolveRoster(options, { ...input, secondary })).toThrow('INVALID_REQUEST');
  }
});

it('warms an isolated client, confines the session and accepts only the requested public response', async () => {
  let home = '';
  const replies = [
    '{\n  "text": "Consider all pages."\n}', '{"verdict":"object","explanation":"Page limit missing"}',
    '{"summary":"Covers pagination","draft":{"title":"Export","body":"All pages","labels":["UI"]}}',
    '{"text":"Extra field","private":"excluded"}', 'not json',
  ];
  const send = vi.fn(async () => ({ data: { content: replies.shift()! } }));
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
        expect(choice.onPermissionRequest().kind).toBe('reject');
        return { sendAndWait: send, async disconnect() {}, async abort() {},
          rpc: { usage: { getMetrics: async () => ({ aiCreditsStatus: 'complete', totalNanoAiu: 500_000_000 }) } } };
      },
    };
  });
  const worker = await factory();
  const signal = new AbortController().signal;
  try {
    await worker.ping();
    expect(send).not.toHaveBeenCalled();
    const peer = await worker.open(resolveRoster(options, input)[0]!, 'test', signal);
    const common: Omit<PeerRequest, 'stage'> = {
      context: { repoName: 'sample', input: input.seed, availableLabels: ['ui'], recentIssues: [] },
      posts: [], current: null, round: 1, omitted: false,
    };
    expect(await peer.ask({ ...common, stage: 'contribute' }, signal)).toMatchObject({ text: 'Consider all pages.', credits: 0.5 });
    expect(await peer.ask({ ...common, stage: 'review' }, signal)).toMatchObject({ verdict: 'object', credits: 0 });
    expect(await peer.ask({ ...common, stage: 'revise' }, signal)).toMatchObject({ draft: { labels: ['ui'] } });
    for (let i = 0; i < 2; i++) {
      await expect(peer.ask({ ...common, stage: 'contribute' }, signal)).rejects.toThrow('DRAFT_INVALID_RESPONSE');
    }
  } finally { await worker.close(); }
  expect(stopped).toHaveBeenCalledOnce();
  expect(existsSync(home)).toBe(false);
});
