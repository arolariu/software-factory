import { expect, it, onTestFinished, vi } from 'vitest';
import { openMigratedTestDb } from '../../../core/persistence/test-db.test-helper.js';
import { ApiFailure } from '../../../core/http/problems.js';
import { prepareIssueCandidate } from '../mutations.js';
import { runDiscussion } from './discussion.js';
import { createSdkWorkerFactory, InvalidPeerReply, type Peer, type PeerReply, type PeerRequest } from './peer.js';
import { createBrainstormPool } from './pool.js';
import { createBrainstormStore } from './store.js';

function scenario(agents: number, object = false) {
  const db = openMigratedTestDb();
  onTestFinished(() => { db.close(); });
  const binding = { ownerId: 'a', connectionId: 'c', generation: 1, provider: 'github', repositoryId: 'repo' } as const;
  const store = createBrainstormStore(db);
  const seed = { prompt: 'Export orders' };
  const { id } = store.start(binding, { requestId: 'start', accountId: 'account', agents, seed, primary: { model: 'm' } });
  const calls: { peer: number; request: PeerRequest }[] = [];
  const peers = Array.from({ length: agents }, (_, index): Peer => ({
    async ask(request): Promise<PeerReply> {
      calls.push({ peer: index + 1, request });
      const { stage } = request;
      if (stage === 'contribute') return { stage, text: 'Check the export', credits: null };
      if (stage === 'revise') return {
        stage, credits: null, summary: 'Clarified export',
        draft: { title: 'Export orders', body: 'Export all pages.', labels: ['ui'] },
      };
      const dissent = object && index === 0;
      return { stage, verdict: dissent ? 'object' : 'agree', explanation: dissent ? 'Check limits' : 'Complete', credits: null };
    },
  }));
  const release = vi.fn(async () => {});
  const run = (checkAccess = () => {}) => runDiscussion({
    id, binding, store, lease: { peers, release, stopped: Promise.resolve(), open: async () => {}, fresh: async () => {} },
    context: { repoName: 'sample', input: seed, recentIssues: [], availableLabels: ['ui'] },
    prepareCandidate: draft => prepareIssueCandidate(draft, 'github', true), checkAccess,
  }, new AbortController().signal);
  const read = () => store.read(binding, id);
  return { run, store, id, binding, read, peers, calls, release };
}

it.each([[2, 5], [3, 7], [5, 11], [10, 21], [20, 41]] as const)('every one of %i peers reviews the other proposals before synthesis', async (n, turns) => {
  const f = scenario(n);
  const busy = new Set<number>();
  let peak = 0, overlap = false;
  f.peers.forEach((peer, index) => {
    const ask = peer.ask;
    peer.ask = async (request, signal) => {
      const client = index % 3;
      if (busy.has(client)) overlap = true;
      busy.add(client);
      peak = Math.max(peak, busy.size);
      await Promise.resolve();
      try { return await ask(request, signal); }
      finally { busy.delete(client); }
    };
  });
  await f.run();
  expect(overlap).toBe(false);
  expect(peak).toBe(n === 2 ? 2 : 3);
  expect(f.calls).toHaveLength(turns);
  const reviews = f.calls.filter(c => c.request.stage === 'review');
  expect(new Set(reviews.map(c => c.peer)).size).toBe(n);
  expect(reviews.every(c => c.request.current === null)).toBe(true);
  expect(reviews.every(c => c.request.posts.every(p => p.kind !== 'agree'))).toBe(true);
  for (const review of reviews) {
    expect(review.request.posts.filter(p => p.kind === 'proposal')).toHaveLength(n - 1);
    expect(review.request.posts.some(p => p.peer === review.peer)).toBe(false);
  }
  expect(f.calls.at(-1)?.request.stage).toBe('revise');
  expect(f.calls.at(-1)?.request.posts.filter(p => p.kind === 'agree')).toHaveLength(n);
  expect(f.calls.at(-1)?.request.posts.filter(p => p.kind === 'proposal')).toHaveLength(n);
  expect(f.read().current?.body).toContain('## Before and after');
  expect(f.read().state).toBe('ready');
  expect(f.read().roster[0]!.credits).toBeNull();
  expect(f.release).toHaveBeenCalledOnce();
});

it('rotates the writer, pauses after three rounds with a dissent, then runs only one more', async () => {
  const f = scenario(3, true);
  await f.run();
  expect(f.read()).toMatchObject({ round: 3, remaining: 0, state: 'paused' });
  expect(f.calls).toHaveLength(21);
  expect(f.calls.filter(c => c.request.stage === 'revise').map(c => c.peer)).toEqual([1, 2, 3]);
  f.store.command(f.binding, f.id, { action: 'continue', expectedSequence: f.read().sequence, requestId: 'again' });
  await f.run();
  expect(f.calls).toHaveLength(28);
  expect(f.read().state).toBe('paused');
});

it('keeps measured credits and a persistent gap when a middle round omits a reading', async () => {
  const f = scenario(2, true);
  f.peers.forEach((peer, index) => {
    const ask = peer.ask;
    peer.ask = async (request, signal) => {
      const reply = await ask(request, signal);
      const missing = index === 0 && request.round === 2 && request.stage === 'review';
      return { ...reply, credits: missing ? null : 0.5 };
    };
  });
  await f.run();
  expect(f.read().roster).toMatchObject([
    { peer: 1, credits: 3.5, usageIncomplete: true },
    { peer: 2, credits: 3.5, usageIncomplete: false },
  ]);
});

it('reserves at most three corrections across concurrent failures without dropping valid siblings', async () => {
  const f = scenario(5);
  const attempts = new Map<number, number>();
  f.peers.forEach((peer, index) => {
    const ask = peer.ask;
    peer.ask = async (request, signal) => {
      attempts.set(index, (attempts.get(index) ?? 0) + 1);
      if (index < 4 && !request.correction) throw new InvalidPeerReply(0.25);
      return ask(request, signal);
    };
  });
  await f.run();
  expect([...attempts.values()].sort((a, b) => a - b)).toEqual([1, 1, 2, 2, 2]);
  expect(f.read()).toMatchObject({ state: 'paused', problem: 'DRAFT_INVALID_RESPONSE',
    progress: { corrections: 3, proposals: 4, stage: 'propose' }, recovery: 'retry' });
  expect(f.read().roster.slice(0, 4).map(p => p.credits)).toEqual([0.25, 0.25, 0.25, 0.25]);
});

it.each([
  { stage: 'contribute', error: new ApiFailure('DRAFT_NETWORK'), proposals: 4, verdicts: 0 },
  { stage: 'review', error: new Error('Connection reset'), proposals: 5, verdicts: 4 },
] as const)('finishes eligible peers after an isolated $stage network failure without retrying', async ({ stage, error, proposals, verdicts }) => {
  const f = scenario(5);
  const first = f.peers[0]!.ask, second = f.peers[1]!.ask;
  let failures = 0;
  f.peers[0]!.ask = async (request, signal) => {
    if (request.stage !== stage) return first(request, signal);
    failures++;
    throw error;
  };
  f.peers[1]!.ask = async (request, signal) => {
    if (request.stage === stage) await new Promise(resolve => setImmediate(resolve));
    return second(request, signal);
  };
  await f.run();
  const board = f.read();
  expect(board).toMatchObject({ state: 'paused', problem: 'DRAFT_NETWORK', recovery: 'retry', current: null,
    progress: { proposals, verdicts, corrections: 0 } });
  expect(board.progress?.steps[0]).toMatchObject({ peer: 1, status: 'failed', problem: 'DRAFT_NETWORK' });
  expect(board.roster[0]?.usageIncomplete).toBe(true);
  expect(failures).toBe(1);
  expect(f.calls.filter(c => c.request.stage === stage).map(c => c.peer).sort((a, b) => a - b)).toEqual([2, 3, 4, 5]);
  expect(f.calls).toHaveLength(proposals + verdicts);
});

it('does not correct unsafe content or turn it into an endorsement', async () => {
  const f = scenario(2);
  const invalid = vi.fn(async (): Promise<PeerReply> => { throw new InvalidPeerReply(1, 'BRAINSTORM_REPLY_WITHHELD'); });
  f.peers[0]!.ask = invalid;
  await f.run();
  expect(invalid).toHaveBeenCalledOnce();
  expect(f.read()).toMatchObject({ state: 'paused', problem: 'BRAINSTORM_REPLY_WITHHELD', votes: [] });
  expect(f.read().recovery).toBeUndefined();
});

it.each(['reset', 'open'])('continues a redirected round when guidance interrupts stage %s', async phase => {
  const f = scenario(2);
  const replacing = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  let overlaps = 0;
  const pool = createBrainstormPool(async () => {
    let opens = 0, resets = 0, occupied = false;
    async function hold() {
      occupied = true;
      replacing.resolve();
      await resume.promise;
      occupied = false;
    }
    return {
      async ping() {}, async close() {},
      async reset() {
        if (occupied) overlaps++;
        if (++resets === 1 && phase === 'reset') await hold();
      },
      async open(member, _token, signal) {
        if (++opens === 2 && phase === 'open') {
          if (member.peer === 2) await hold();
          else await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
          signal.throwIfAborted();
        }
        return f.peers[member.peer - 1]!;
      },
    };
  });
  try {
    await pool.warm();
    const lease = pool.acquire(2), signal = new AbortController().signal;
    await lease.open(f.read().roster, 'test', signal, () => {});
    const done = runDiscussion({ ...f, lease, context: { repoName: 'sample', input: {}, recentIssues: [] },
      checkAccess() {}, prepareCandidate: draft => draft }, signal);
    await replacing.promise;
    f.store.command(f.binding, f.id, { action: 'post', text: 'Use all pages', requestId: 'steer', expectedSequence: f.read().sequence });
    await new Promise(resolve => setImmediate(resolve));
    resume.resolve();
    await done;
    expect(overlaps).toBe(0);
    expect(f.read()).toMatchObject({ state: 'ready', round: 2, remaining: 1, problem: null, current: { version: 1 } });
    expect(f.calls.map(c => c.request.round)).toEqual([1, 1, 2, 2, 2, 2, 2]);
    expect(f.calls.at(-1)?.request.posts.some(p => p.kind === 'guidance')).toBe(true);
  } finally { resume.resolve(); await pool.close(); }
});

it.each(['malformed', 'oversized'])('meters %s SDK output without publishing it and corrects only safe format errors', async mode => {
  const f = scenario(2);
  let calls = 0;
  const worker = await createSdkWorkerFactory(async () => ({
    async start() {}, async ping() {}, async forceStop() {},
    async createSession() {
      return {
        async sendAndWait() {
          const content = ++calls === 1 ? '{"text":"Check limits"}' :
            mode === 'oversized' ? 'x'.repeat(100_001) : '```json\n' + ' '.repeat(99_980) + 'invalid';
          return { data: { content } };
        },
        async disconnect() {},
        rpc: {
          abort: async () => ({ success: true }),
          usage: { getMetrics: async () => ({ aiCreditsStatus: 'complete', totalNanoAiu: calls * 250_000_000 }) },
        },
      };
    },
  }))();
  try {
    await worker.ping();
    f.peers[0] = await worker.open(f.read().roster[0]!, 'fixture', new AbortController().signal, () => {});
    await f.run();
    expect(calls).toBe(mode === 'oversized' ? 2 : 3);
    expect(f.read()).toMatchObject({ state: 'paused', current: null,
      problem: mode === 'oversized' ? 'BRAINSTORM_REPLY_TOO_LONG' : 'DRAFT_INVALID_RESPONSE' });
    expect(f.read().roster[0]).toMatchObject({ credits: mode === 'oversized' ? 0.5 : 0.75, usageIncomplete: false });
    expect(f.read().posts.filter(p => p.kind === 'proposal')).toHaveLength(2);
    expect(f.read().posts.some(p => p.kind === 'revision')).toBe(false);
  } finally { await worker.close(); }
});

it.each(['post', 'pause', 'archive'] as const)('honors %s across live replies and discards a late agreement', async action => {
  const f = scenario(2);
  const delayed = Promise.withResolvers<PeerReply>();
  const reached = Promise.withResolvers<void>();
  const first = f.peers[0]!.ask;
  f.peers[0]!.ask = async (request, signal) => {
    if (request.stage !== 'review' || request.round !== 1) return { ...await first(request, signal), credits: 0.5 };
    reached.resolve();
    return delayed.promise;
  };
  const expectedSequence = f.read().sequence;
  const done = f.run();
  await reached.promise;
  expect(f.read().sequence).toBeGreaterThan(expectedSequence);
  const command = action === 'post' ? { action, text: 'Include all rows' } : { action };
  expect(() => f.store.command(f.binding, f.id, {
    ...command, requestId: 'future', expectedSequence: f.read().sequence + 1,
  })).toThrow('BRAINSTORM_CHANGED');
  f.store.command(f.binding, f.id, { ...command, requestId: 'act', expectedSequence });
  delayed.resolve({ stage: 'review', verdict: 'agree', explanation: 'Obsolete', credits: null });
  await done;
  expect(f.read().posts.some(p => p.text === 'Obsolete')).toBe(false);
  expect(f.read().roster[0]).toMatchObject({ credits: action === 'post' ? 1.5 : 0.5, usageIncomplete: true });
  expect(f.read().state).toBe(action === 'post' ? 'ready' : action === 'pause' ? 'paused' : 'archived');
  expect(() => f.store.command(f.binding, f.id, { action: 'archive', requestId: 'late', expectedSequence }))
    .toThrow('BRAINSTORM_CHANGED');
  if (action === 'post') {
    expect(f.read().current?.version).toBe(1);
    expect(f.calls.at(-1)?.request.posts.some(p => p.kind === 'guidance')).toBe(true);
  }
});

it('pauses without further requests on lost access or mandatory context overflow', async () => {
  const f = scenario(2);
  await f.run(() => { throw new ApiFailure('ACCESS_DENIED'); });
  expect(f.read()).toMatchObject({ state: 'paused', problem: 'ACCESS_DENIED' });
  expect(f.read().roster.every(peer => !peer.usageIncomplete)).toBe(true);
  for (let n = 0; n < 9; n++) {
    f.store.command(f.binding, f.id, { action: 'post', text: 'x'.repeat(4000), requestId: `add${n}`, expectedSequence: f.read().sequence });
  }
  f.store.command(f.binding, f.id, { action: 'continue', requestId: 'again', expectedSequence: f.read().sequence });
  await f.run();
  expect(f.read().problem).toBe('BRAINSTORM_CONTEXT_FULL');
  expect(f.calls).toHaveLength(0);
});

it.each([[2, 180_000], [20, 720_000]] as const)('bounds the round deadline for %i peers and releases all workers', async (count, limit) => {
  const f = scenario(count);
  vi.useFakeTimers();
  try {
    f.peers[0]!.ask = () => new Promise(() => {});
    const pending = f.run();
    await vi.advanceTimersByTimeAsync(limit - 1);
    expect(f.read().state).toBe('discussing');
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(f.read()).toMatchObject({ state: 'paused', problem: 'BRAINSTORM_ROUND_TIMEOUT' });
    expect(f.read().roster[0]).toMatchObject({ credits: null, usageIncomplete: true });
    expect(f.release).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); }
});

it('never settles a partial team, a reply for the wrong stage, or a draft exceeding connector limits', async () => {
  const missing = scenario(3);
  missing.peers.pop();
  await missing.run();
  expect(missing.read()).toMatchObject({ state: 'paused', problem: 'BRAINSTORM_BUSY', votes: [] });
  expect(missing.calls).toHaveLength(0);

  const wrong = scenario(2);
  wrong.peers[0]!.ask = async () => ({ stage: 'review', verdict: 'agree', explanation: 'Premature', credits: 0.75 });
  await wrong.run();
  expect(wrong.read()).toMatchObject({ state: 'paused', problem: 'DRAFT_INVALID_RESPONSE', votes: [] });
  expect(wrong.read().roster[0]).toMatchObject({ credits: 1.5, usageIncomplete: false });

  const oversize = scenario(2);
  const original = oversize.peers[0]!.ask;
  oversize.peers[0]!.ask = (request, signal) => request.stage === 'revise'
    ? Promise.resolve({ stage: 'revise', summary: 'New body', credits: null,
        draft: { title: 'Export', body: 'X'.repeat(20_000), labels: ['ui'] } })
    : original(request, signal);
  await oversize.run();
  expect(oversize.read()).toMatchObject({ state: 'paused', problem: 'DRAFT_INVALID_RESPONSE', current: null,
    votes: [{ verdict: 'agree' }, { verdict: 'agree' }], progress: { stage: 'draft' } });
});

it('fits every distinct long proposal and last objection at 20 peers without spending the reserve on history', async () => {
  const f = scenario(20);
  const guidance = 'g'.repeat(4_000);
  f.store.command(f.binding, f.id, { requestId: 'scope', action: 'post', text: guidance, expectedSequence: f.read().sequence });
  const note = (peer: number, round: number) => `${peer}:${round}`.padEnd(1_000, 'x');
  f.peers.forEach((peer, index) => {
    const ask = peer.ask;
    peer.ask = async (request, signal) => {
      const reply = await ask(request, signal);
      const text = note(index + 1, request.round);
      if (reply.stage === 'contribute') return { ...reply, text };
      if (reply.stage === 'revise') return { ...reply, summary: text };
      return { ...reply, explanation: text, verdict: request.round === 3 ? 'agree' : 'object' };
    };
  });
  await f.run();
  expect(f.read()).toMatchObject({ state: 'ready', round: 3, problem: null });
  expect(f.calls).toHaveLength(123);
  const last = f.calls.at(-1)!.request;
  expect(last.omitted).toBe(true);
  expect(last.posts).toHaveLength(41);
  expect(last.posts[0]).toMatchObject({ kind: 'guidance', text: guidance });
  expect(last.posts.every(post => !('at' in post))).toBe(true);
  for (let peer = 1; peer <= 20; peer++) {
    expect(last.posts.find(p => p.kind === 'agree' && p.peer === peer)?.text).toBe(note(peer, 3));
    expect(last.posts.find(p => p.kind === 'proposal' && p.peer === peer)?.text).toBe(note(peer, 3));
  }
  expect(JSON.stringify(last.posts).length).toBeLessThanOrEqual(49_000);
  const review = f.calls.find(c => c.request.stage === 'review' && c.request.round === 3)!.request;
  expect(review.posts.filter(p => p.kind === 'object' && p.round === 2)).toHaveLength(20);
  const before = f.calls.filter(c => c.request.stage === 'contribute' && c.request.round === 3)[0]!.request;
  expect(JSON.stringify(before.posts).length).toBeLessThanOrEqual(32_000);
});

it('preserves owner messages and the latest blocker when a long board drops optional context', async () => {
  const f = scenario(3, true);
  const propose = f.peers[1]!.ask;
  f.peers[1]!.ask = (request, signal) => request.stage === 'contribute'
    ? Promise.resolve({ stage: 'contribute', text: 'x'.repeat(1_000), credits: null })
    : propose(request, signal);
  for (let i = 0; i < 6; i++) {
    f.store.command(f.binding, f.id, { action: 'post', text: 'a'.repeat(4_000), requestId: `idea-${i}`, expectedSequence: f.read().sequence });
  }
  await f.run();
  for (let n = 0; n < 5; n++) {
    f.store.command(f.binding, f.id, { action: 'continue', requestId: `more-${n}`, expectedSequence: f.read().sequence });
    await f.run();
  }
  const last = f.calls.findLast(c => c.request.stage === 'review')!.request;
  expect(last.omitted).toBe(true);
  expect(last.posts.filter(p => p.kind === 'guidance')).toHaveLength(6);
  expect(last.posts.filter(p => p.kind === 'object')).toMatchObject([{ peer: 1, round: 7, text: 'Check limits' }]);
  expect(last.posts.filter(p => p.kind === 'proposal' && p.round === 8)).toHaveLength(2);
  expect(JSON.stringify(last.posts).length).toBeLessThanOrEqual(32_000);
});
