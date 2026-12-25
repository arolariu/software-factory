import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { openDatabase } from '../../../core/persistence/open.js';
import { openMigratedFileTestDb, openMigratedTestDb } from '../../../core/persistence/test-db.test-helper.js';
import { addOldRound, checkpointOldRounds } from './old-round.test-helper.js';
import { createBrainstormStore, type RoundKey } from './store.js';

const binding = { ownerId: 'owner', connectionId: 'repo', generation: 1, provider: 'github', repositoryId: '123' } as const;
const input = {
  requestId: 'start', accountId: 'account', agents: 2, seed: { prompt: 'Export orders' },
  primary: { model: 'gpt-5' }, secondary: { model: 'claude' },
} as const;
const draft = { title: 'Export orders', body: 'All matches', labels: [] };
const vote = { kind: 'verdict', peer: 1, verdict: 'agree', explanation: 'Complete.' } as const;

function setup() {
  const db = openMigratedTestDb();
  onTestFinished(() => { db.close(); });
  const store = createBrainstormStore(db);
  const { id } = store.start(binding, input);
  const propose = (key: RoundKey) => { for (const peer of [1, 2]) store.record(key, { kind: 'proposal', peer, text: 'All pages.' }); };
  return { db, store, id, propose, read: () => store.read(binding, id) };
}

it('preserves formatted JSON in the seed and guidance but rejects nested credentials', () => {
  const { store } = setup();
  const body = '{ "limit": 25, "headers": { "Accept": "application/json" } }';
  const seed = { ...input, requestId: 'with-json', seed: { body } };
  const { id, sequence } = store.start(binding, seed);
  expect(store.seed(binding, id).input.body).toBe(body);
  const text = '[\n  { "offset": 50 }\n]';
  const post = { action: 'post', requestId: 'details', expectedSequence: sequence, text } as const;
  const result = store.command(binding, id, post);
  expect(store.read(binding, id).posts.at(-1)?.text).toBe(text);

  const unsafe = JSON.stringify({ example: JSON.stringify({ access_token: 'fixture' }) });
  expect(() => store.start(binding, { ...seed, requestId: 'invalid', seed: { body: unsafe } })).toThrow('DRAFT_INVALID_INPUT');
  expect(() => store.command(binding, id, {
    ...post, requestId: 'invalid-post', expectedSequence: result.sequence, text: unsafe,
  })).toThrow('DRAFT_INVALID_INPUT');
  expect(store.read(binding, id).sequence).toBe(result.sequence);
});

it('invalidates votes when guidance arrives, rejects a late ballot and deduplicates commands', () => {
  const { store, id, propose, read } = setup();
  const key = store.beginRound(binding, id, 'context')!;
  propose(key);
  expect(store.record(key, vote)).toBe(true);
  expect(store.record(key, vote)).toBe(false);
  const command = { action: 'post', text: 'All pages', expectedSequence: read().sequence, requestId: 'steer' } as const;
  const result = store.command(binding, id, command);
  expect(store.record(key, { ...vote, peer: 2 })).toBe(false);
  expect(store.command(binding, id, command)).toEqual(result);
  expect(store.start(binding, input)).toEqual({ id, sequence: 1 });
  expect(() => store.command(binding, id, { ...command, text: 'Different' })).toThrow('REQUEST_ID_REUSED');
  expect(read().votes).toEqual([]);
  expect(read().posts.at(-1)?.kind).toBe('guidance');
  expect(store.beginRound(binding, id, 'context')).toMatchObject({ round: 2, guidanceSequence: result.sequence });
  expect(() => store.read({ ...binding, generation: 2 }, id)).toThrow('NOT_FOUND');
  expect(store.list({ ...binding, ownerId: 'someone' }).items).toHaveLength(0);
});

it('retains an idea ballot across a writer failure but never approves it without the matching draft', () => {
  const { store, id, read } = setup();
  const key = store.beginRound(binding, id, 'context')!;
  const revision = { kind: 'candidate', peer: 1, draft, summary: 'First' } as const;
  expect(store.record(key, revision)).toBe(false);
  for (const peer of [1, 2]) store.record(key, { kind: 'proposal', peer, text: 'Review this' });
  for (const peer of [1, 2]) expect(store.record(key, { kind: 'verdict', peer, verdict: 'agree', explanation: 'Fits' })).toBe(true);
  expect(read()).toMatchObject({ decisionBasis: 'idea', current: null, progress: { stage: 'draft', verdicts: 2 } });
  store.record(key, { kind: 'pause', problem: 'DRAFT_TIMEOUT' });
  const rename = { requestId: 'name', action: 'rename', name: 'Keep this name', expectedSequence: read().sequence } as const;
  store.command(binding, id, rename);
  expect(read()).toMatchObject({ displayName: rename.name, problem: 'DRAFT_TIMEOUT', recovery: 'retry' });
  const context = { digest: 'context', verified: true };
  const preview = store.preview(binding, id, context);
  expect(preview).toMatchObject({ action: 'retry', normal: 1, peers: [1] });
  const command = { action: preview.action, attempt: preview.attempt, planId: preview.planId,
    requestId: 'retry', expectedSequence: read().sequence };
  expect(() => store.command(binding, id, command, { ...context, verified: false })).toThrow('BRAINSTORM_CHANGED');
  expect(() => store.command(binding, id, command, { ...context, digest: 'new-context' })).toThrow('BRAINSTORM_CHANGED');
  const accepted = store.command(binding, id, command, context);
  expect(store.command(binding, id, command, context)).toEqual(accepted);
  expect(store.record(key, revision)).toBe(false);
  expect(store.record({ ...key, attempt: key.attempt + 1 }, revision)).toBe(true);
  expect(read()).toMatchObject({ state: 'ready', displayName: rename.name, current: { version: 1 } });
  expect(store.history(binding, id).items[0]).toMatchObject({ basis: 'idea', round: 1, votes: [{peer: 1},{peer: 2}] });
  const approval = store.command(binding, id, { action: 'approve', requestId: 'publish', expectedSequence: read().sequence, version: 1 });
  expect(approval.id).toBe(id);
});

it('retains progress and ready approval when a rename races a peer, but rejects future and locked requests', () => {
  const { store, id, read } = setup();
  const rename = { action: 'rename', requestId: 'name', name: 'Orders', expectedSequence: read().sequence } as const;
  const key = store.beginRound(binding, id, 'context')!;
  for (const peer of [1, 2]) store.record(key, { kind: 'proposal', peer, text: 'All pages.' });
  expect(() => store.command(binding, id, { ...rename, expectedSequence: read().sequence + 1 })).toThrow('BRAINSTORM_CHANGED');
  store.command(binding, id, rename);
  expect(read()).toMatchObject({ displayName: rename.name, state: 'discussing', progress: { proposals: 2 } });
  for (const peer of [1, 2]) store.record(key, { kind: 'verdict', peer, verdict: 'agree', explanation: 'Fits' });
  store.record(key, { kind: 'candidate', peer: 1, draft, summary: 'Ready' });
  store.command(binding, id, { ...rename, name: 'Saved', requestId: 'ready' });
  expect(read()).toMatchObject({ state: 'ready', displayName: 'Saved', current: { version: 1 } });
  store.command(binding, id, { action: 'approve', version: 1, expectedSequence: read().sequence, requestId: 'publish' });
  expect(() => store.command(binding, id, { ...rename, requestId: 'locked' })).toThrow('BRAINSTORM_CHANGED');
});

it('prices one fresh correction per retried writer answer without resetting the shared allowance', () => {
  const { store, id, read } = setup();
  const context = { digest: 'source', verified: true };
  let key = store.beginRound(binding, id, context.digest)!;
  for (const peer of [1, 2]) store.record(key, { kind: 'proposal', peer, text: 'All pages.' });
  for (const peer of [1, 2]) store.record(key, { kind: 'verdict', peer, verdict: 'agree', explanation: 'Fits' });
  const progress = { kind: 'progress', stage: 'draft', peer: 1 } as const;
  for (let attempt = 1; attempt <= 3; attempt++) {
    expect(store.record(key, { ...progress, status: 'working' })).toBe(true);
    expect(store.record(key, { ...progress, status: 'correcting' })).toBe(true);
    expect(store.record(key, { ...progress, status: 'correcting' })).toBe(false);
    store.record(key, { kind: 'pause', problem: 'DRAFT_INVALID_RESPONSE' });
    const plan = store.preview(binding, id, context);
    expect(plan).toMatchObject({ normal: 1, maximum: attempt < 3 ? 2 : 1, attempt });
    store.command(binding, id, { action: 'retry', attempt, planId: plan.planId,
      requestId: `retry-${attempt}`, expectedSequence: read().sequence }, context);
    key = { ...key, attempt: attempt + 1 };
    expect(read().progress).toMatchObject({ proposals: 2, verdicts: 2, corrections: attempt });
  }
  store.record(key, { ...progress, status: 'working' });
  expect(store.record(key, { ...progress, status: 'correcting' })).toBe(false);
});

type Store = ReturnType<typeof createBrainstormStore>;
const send = (store: Store, id: string, input: { action: 'archive' | 'resume' | 'continue' } | { action: 'post'; text: string }) =>
  store.command(binding, id, { ...input, requestId: input.action, expectedSequence: store.read(binding, id).sequence });

function upgraded(peers: readonly number[], { pause = true, next }: { pause?: boolean; next?: (store: Store, id: string) => void } = {}) {
  const db = openMigratedTestDb();
  onTestFinished(() => { db.close(); });
  const before = createBrainstormStore(db);
  const { id } = before.start(binding, input);
  addOldRound(db, id, { proposals: peers, state: pause ? 'paused' : 'discussing' });
  next?.(before, id);
  checkpointOldRounds(db);
  const store = createBrainstormStore(db);
  return { store, id, key: { id, round: 1, guidanceSequence: 1 }, read: () => store.read(binding, id) };
}

it('keeps saved proposals and asks for a fresh context review after an upgrade, never a plain retry', () => {
  const { store, id, key, read } = upgraded([1, 2]);
  const saved = read().posts;
  expect(read()).toMatchObject({ state: 'paused', votes: [], current: null, recovery: 'review_saved',
    problem: 'DRAFT_TIMEOUT', progress: { stage: 'verdict', proposals: 2, verdicts: 0 } });
  const context = { digest: 'refreshed', verified: true };
  const plan = store.preview(binding, id, context);
  expect(plan).toMatchObject({ action: 'review_saved', stage: 'verdict', context: 'unknown', peers: [1, 2], attempt: 1, normal: 3, maximum: 6 });
  const command = { requestId: 'review', expectedSequence: read().sequence, planId: plan.planId, attempt: plan.attempt };
  expect(() => store.command(binding, id, { ...command, action: 'retry' }, context)).toThrow('BRAINSTORM_CHANGED');
  store.command(binding, id, { ...command, action: 'review_saved' }, context);
  expect(read()).toMatchObject({ state: 'discussing', remaining: 0,
    progress: { proposals: 2, verdicts: 0, stage: 'verdict', attempt: 2, corrections: 0 } });
  expect(read().posts).toEqual(saved);

  const verdict = { kind: 'verdict', peer: 1, verdict: 'agree', explanation: 'Fits' } as const;
  expect(store.record({ ...key, attempt: 1 }, verdict)).toBe(false);
  const resumed = { ...key, attempt: 2 };
  expect(store.record(resumed, verdict)).toBe(true);
  store.record(resumed, { kind: 'progress', stage: 'verdict', peer: 2, status: 'working' });
  store.record(resumed, { kind: 'pause', problem: 'DRAFT_TIMEOUT' });
  expect(read().recovery).toBe('retry');
  const retry = store.preview(binding, id, context);
  expect(retry).toMatchObject({ action: 'retry', context: 'unchanged', peers: [2], normal: 2, attempt: 2 });
  store.command(binding, id, { requestId: 'retry', expectedSequence: read().sequence, action: 'retry',
    planId: retry.planId, attempt: retry.attempt }, context);
  expect(read().progress).toMatchObject({ proposals: 2, verdicts: 1, steps: [{ status: 'submitted' }, { status: 'queued' }] });
});

it('collects only the missing proposal for an upgraded round that restarted before it was complete', () => {
  const { store, id, key, read } = upgraded([1], { pause: false });
  store.recoverInterrupted();
  expect(read()).toMatchObject({ state: 'paused', problem: 'DRAFT_CANCELLED', recovery: 'review_saved',
    progress: { stage: 'propose', proposals: 1 }, roster: [{ usageIncomplete: true }, { usageIncomplete: false }] });
  const context = { digest: 'refreshed', verified: true };
  const plan = store.preview(binding, id, context);
  expect(plan).toMatchObject({ action: 'review_saved', stage: 'propose', context: 'unknown', peers: [2], normal: 4 });
  store.command(binding, id, { requestId: 'review', action: 'review_saved', expectedSequence: read().sequence,
    planId: plan.planId, attempt: plan.attempt }, context);
  const resumed = { ...key, attempt: 2 };
  expect(store.record(resumed, { kind: 'proposal', peer: 1, text: 'Duplicate' })).toBe(false);
  expect(store.record(resumed, { kind: 'proposal', peer: 2, text: 'All rows' })).toBe(true);
  expect(read().progress).toMatchObject({ stage: 'verdict', proposals: 2, verdicts: 0 });
});

it('keeps an archived discussion archived, then offers its saved proposals after Resume', () => {
  const { store, id, read } = upgraded([1, 2], { next: (before, board) => send(before, board, { action: 'archive' }) });
  const saved = read();
  expect(saved.state).toBe('archived');
  expect(saved.recovery).toBeUndefined();
  send(store, id, { action: 'resume' });
  expect(read()).toMatchObject({ state: 'paused', recovery: 'review_saved' });
  const context = { digest: 'refreshed', verified: true };
  const plan = store.preview(binding, id, context);
  expect(plan).toMatchObject({ action: 'review_saved', stage: 'verdict', context: 'unknown', normal: 3 });
  store.command(binding, id, { requestId: 'review', action: 'review_saved', expectedSequence: read().sequence,
    planId: plan.planId, attempt: plan.attempt }, context);
  expect(read()).toMatchObject({ state: 'discussing', posts: saved.posts, progress: { stage: 'verdict', proposals: 2, verdicts: 0 } });
});

it.each([true, false])('treats a round that received guidance before the upgrade as finished (paused: %s)', pause => {
  const { store, id, read } = upgraded([1, 2], { pause, next: (before, board) => send(before, board, { action: 'post', text: 'All pages' }) });
  store.recoverInterrupted();
  expect(read()).toMatchObject({ state: 'paused', round: 1, decisionBasis: 'draft' });
  expect(read().recovery).toBeUndefined();
  expect(read().progress).toBeUndefined();
  send(store, id, { action: 'continue' });
  expect(store.beginRound(binding, id, 'context')).toMatchObject({ round: 2, attempt: 1 });
});

it('still starts a fresh round when the owner continues or redirects an upgraded board', () => {
  const { store, id, read } = upgraded([1, 2]);
  send(store, id, { action: 'post', text: 'All pages' });
  expect(read()).toMatchObject({ state: 'paused', decisionBasis: 'draft' });
  expect(read().recovery).toBeUndefined();
  send(store, id, { action: 'continue' });
  expect(store.beginRound(binding, id, 'context')).toMatchObject({ round: 2, attempt: 1 });
  expect(read().progress).toMatchObject({ stage: 'propose', proposals: 0 });
});

it('approves an old draft on its own votes, and drops them when the owner refines it', () => {
  const old = () => {
    const db = openMigratedTestDb();
    onTestFinished(() => { db.close(); });
    const store = createBrainstormStore(db);
    const { id } = store.start(binding, input);
    addOldRound(db, id, { draft, votes: [1, 2], state: 'ready' });
    checkpointOldRounds(db);
    return { store, id, read: () => store.read(binding, id) };
  };
  const { store, id, read } = old();
  const votes = [{ peer: 1, verdict: 'agree' }, { peer: 2, verdict: 'agree' }];
  expect(read()).toMatchObject({ state: 'ready', decisionBasis: 'draft', current: { version: 1 }, votes });
  expect(read().progress).toBeUndefined();
  store.command(binding, id, { action: 'approve', requestId: 'publish', version: 1, expectedSequence: read().sequence });
  expect(read().state).toBe('publishing');

  const refined = old();
  refined.store.command(binding, refined.id, {
    action: 'refine', requestId: 'refine', text: 'All pages', expectedSequence: refined.read().sequence,
  });
  expect(refined.store.beginRound(binding, refined.id, 'context')).toMatchObject({ round: 2, attempt: 1 });
  expect(refined.read()).toMatchObject({ decisionBasis: 'idea', votes: [], current: { version: 1 } });
  expect(refined.store.history(binding, refined.id).items).toMatchObject([{ round: 1, basis: 'draft', votes }]);
});

it('requires all peers to agree, including after a refinement', () => {
  const { store, id, propose, read } = setup();
  const key = store.beginRound(binding, id, 'context')!;
  propose(key);
  store.record(key, vote);
  const approve = { action: 'approve', requestId: 'approval', expectedSequence: read().sequence, version: 1 } as const;
  expect(() => store.command(binding, id, approve)).toThrow('BRAINSTORM_NO_CONSENSUS');
  store.record(key, { ...vote, peer: 2 });
  store.record(key, { kind: 'candidate', peer: 1, draft, summary: 'First' });
  expect(read().state).toBe('ready');
  expect(() => store.command(binding, id, approve)).toThrow('BRAINSTORM_CHANGED');
  store.command(binding, id, { action: 'refine', text: 'Specify ordering', expectedSequence: read().sequence, requestId: 'refine' });
  expect(read()).toMatchObject({ state: 'discussing', votes: [], remaining: 1 });
  const next = store.beginRound(binding, id, 'context')!;
  expect(store.record(next, vote)).toBe(false);
  propose(next);
  store.record(next, vote);
  store.record(next, { ...vote, peer: 2, verdict: 'object' });
  store.record(next, { kind: 'candidate', peer: 2, draft, summary: 'Revision' });
  expect(read()).toMatchObject({ state: 'paused', previous: { version: 1 }, current: { version: 2 } });
});

type Board = ReturnType<typeof setup>;
function finishRound({ store, id, propose, read }: Board, verdict: 'agree' | 'object') {
  const key = store.beginRound(binding, id, 'context')!;
  propose(key);
  for (const peer of [1, 2]) store.record(key, { ...vote, peer, verdict });
  store.record(key, { kind: 'candidate', peer: read().progress!.writer, draft, summary: 'Draft' });
}
function disagree(board: Board) {
  for (let round = 1; round <= 3; round++) finishRound(board, 'object');
}
type OwnerCommand = { action: 'pause' | 'archive' | 'resume' } | { action: 'post'; text: string } | { action: 'rename'; name: string }
  | { action: 'approve'; version: number };
const act = ({ store, id, read }: Board, command: OwnerCommand) =>
  store.command(binding, id, { ...command, requestId: command.action, expectedSequence: read().sequence });

it.each<[string, (board: Board) => void, string | null]>([
  ['is ready', board => finishRound(board, 'agree'), 'ready'],
  ['has an unconfirmed publication', board => {
    finishRound(board, 'agree');
    act(board, { action: 'approve', version: 1 });
    board.store.publication.uncertain(board.store.publication.begin(board.id));
  }, 'uncertain'],
  ['hit a problem', ({ store, id }) => {
    store.record(store.beginRound(binding, id, 'context')!, { kind: 'pause', problem: 'DRAFT_TIMEOUT' });
  }, 'paused'],
  ['ended without agreement', disagree, 'paused'],
  ['ended without agreement, then got guidance', board => {
    disagree(board);
    act(board, { action: 'post', text: 'All pages' });
  }, null],
  ['had no round left for guidance that came during the last one', board => {
    for (let round = 1; round <= 2; round++) finishRound(board, 'object');
    board.store.beginRound(binding, board.id, 'context');
    act(board, { action: 'post', text: 'All pages' });
    expect(board.store.beginRound(binding, board.id, 'context')).toBeNull();
    act(board, { action: 'rename', name: 'Orders' });
  }, 'paused'],
  ['the owner paused in its last round, and then gave guidance and a name', board => {
    for (let round = 1; round <= 2; round++) finishRound(board, 'object');
    board.store.beginRound(binding, board.id, 'context');
    act(board, { action: 'pause' });
    act(board, { action: 'post', text: 'All pages' });
    act(board, { action: 'rename', name: 'Orders' });
  }, null],
  ['the owner paused in its second round', board => {
    finishRound(board, 'object');
    board.store.beginRound(binding, board.id, 'context');
    act(board, { action: 'pause' });
  }, null],
  ['the owner archived', board => { finishRound(board, 'agree'); act(board, { action: 'archive' }); }, null],
  ['agreed, and the owner took back out of the archive', board => {
    finishRound(board, 'agree');
    act(board, { action: 'archive' });
    act(board, { action: 'resume' });
  }, null],
  ['is still going', board => finishRound(board, 'object'), null],
])('tells whether a discussion that %s waits for the owner', (_name, prepare, state) => {
  const board = setup();
  prepare(board);
  expect(board.store.waiting('owner').map(waiting => waiting.state)).toEqual(state ? [state] : []);
});

it('names a waiting discussion as the library does, and only to its owner', () => {
  const board = setup();
  const { store, id, read } = board;
  finishRound(board, 'agree');
  const waiting = { id, connectionId: 'repo', generation: 1, title: 'Export orders', state: 'ready', since: read().updatedAt };
  expect(store.waiting('owner')).toEqual([waiting]);
  expect(store.waiting('someone')).toEqual([]);
  store.command(binding, id, { action: 'rename', name: 'Orders', requestId: 'name', expectedSequence: read().sequence });
  expect(store.waiting('owner')).toEqual([{ ...waiting, title: 'Orders', since: read().updatedAt }]);
});

it('keeps guidance submitted while drafting if the draft commits first, without replaying a round', () => {
  const { store, id, propose, read } = setup();
  const key = store.beginRound(binding, id, 'context')!;
  propose(key);
  for (const peer of [1, 2]) store.record(key, { ...vote, peer });
  const inFlight = { requestId: 'guidance', action: 'post', text: 'Include the timezone', expectedSequence: read().sequence } as const;
  store.record(key, { kind: 'candidate', peer: 1, draft, summary: 'First' });
  const ready = read();
  expect(ready.state).toBe('ready');
  store.command(binding, id, inFlight);
  expect(read()).toMatchObject({ state: 'paused', round: 1, votes: [] });
  expect(read().posts.at(-1)?.text).toBe('Include the timezone');
  expect(() => store.command(binding, id, {
    action: 'approve', version: 1, expectedSequence: ready.sequence, requestId: 'approval',
  })).toThrow('BRAINSTORM_CHANGED');
  expect(store.publication.pending(id)).toBeUndefined();
});

it('recovers an interrupted discussion, leaves archives private and resumes only to paused', () => {
  const root = mkdtempSync(join(tmpdir(), 'brainstorm-'));
  const file = join(root, 'factory.sqlite');
  const db = openMigratedFileTestDb(file);
  const store = createBrainstormStore(db);
  const { id } = store.start(binding, input);
  store.setMissingContext(id, ['labels']);
  const archived = store.start(binding, { ...input, requestId: 'another' });
  store.command(binding, archived.id, { action: 'archive', requestId: 'save', expectedSequence: 1 });
  db.close();
  const reopened = openDatabase(file);
  onTestFinished(() => { reopened.close(); rmSync(root, { recursive: true }); });
  const recovered = createBrainstormStore(reopened);
  recovered.recoverInterrupted();
  expect(recovered.prunePublished(Date.now() + 1)).toBe(0);
  expect(recovered.read(binding, id)).toMatchObject({ state: 'paused', missingContext: ['labels'] });
  expect(recovered.seed(binding, id).input).toEqual(input.seed);
  expect(recovered.read(binding, archived.id).state).toBe('archived');
  recovered.command(binding, archived.id, { action: 'resume', requestId: 'open', expectedSequence: 2 });
  expect(recovered.read(binding, archived.id)).toMatchObject({ state: 'paused', posts: [{ kind: 'idea' }] });
});

it('raises the sequence only when the missing context changes', () => {
  const { store, id, read } = setup();
  const notices: number[] = [];
  store.subscribe(id, ({ sequence }) => notices.push(sequence));
  store.setMissingContext(id);
  expect(read().missingContext).toBeUndefined();
  store.setMissingContext(id, ['recent_issues', 'documentation']);
  store.setMissingContext(id, ['recent_issues', 'documentation']);
  expect(read()).toMatchObject({ sequence: 2, missingContext: ['recent_issues', 'documentation'] });
  store.setMissingContext(id, ['labels']);
  expect(read()).toMatchObject({ sequence: 3, missingContext: ['labels'] });
  store.setMissingContext(id, []);
  expect(read().missingContext).toBeUndefined();
  expect(notices).toEqual([2, 3, 4]);
  store.pauseIfDiscussing(id, 'DRAFT_CANCELLED');
  store.setMissingContext(id, ['labels']);
  expect(read()).toMatchObject({ state: 'paused', sequence: 5 });
  expect(read().missingContext).toBeUndefined();
});

it('counts credits for one peer, and marks usage that nobody measured', () => {
  const { store, id, read } = setup();
  const key = store.beginRound(binding, id, 'context')!;
  const other = read().roster[0];
  for (const credits of [0.5, 0.25]) expect(store.record(key, { kind: 'usage', peer: 2, credits })).toBe(true);
  expect(read().roster).toEqual([other, { peer: 2, model: 'claude', reasoningEffort: null, credits: 0.75, usageIncomplete: false }]);
  expect(store.record(key, { kind: 'usage', peer: 2, credits: null })).toBe(true);
  expect(store.record(key, { kind: 'usage', peer: 2, credits: null })).toBe(false);
  store.record(key, { kind: 'usage', peer: 2, credits: 1 });
  expect(read().roster[1]).toMatchObject({ credits: 1.75, usageIncomplete: true });
  for (const peer of [0, 3]) expect(store.record(key, { kind: 'usage', peer, credits: 1 })).toBe(false);
});

it('marks only the peers that were answering when the server stopped', () => {
  const { store, id, read } = setup();
  const key = store.beginRound(binding, id, 'context')!;
  store.record(key, { kind: 'proposal', peer: 1, text: 'All pages.', credits: 1 });
  store.record(key, { kind: 'progress', stage: 'propose', peer: 2, status: 'working' });
  store.recoverInterrupted();
  expect(read()).toMatchObject({ state: 'paused', roster: [{ usageIncomplete: false }, { usageIncomplete: true }],
    progress: { steps: [{ status: 'submitted' }, { status: 'failed', problem: 'DRAFT_CANCELLED' }] } });
});

it('erases missing context with the private idea', () => {
  const { db, store, id, propose, read } = setup();
  store.setMissingContext(id, ['labels']);
  const key = store.beginRound(binding, id, 'context')!;
  propose(key);
  for (const peer of [1, 2]) store.record(key, { ...vote, peer });
  store.record(key, { kind: 'candidate', peer: 1, draft, summary: 'First' });
  store.command(binding, id, { action: 'approve', requestId: 'publish', version: 1, expectedSequence: read().sequence });
  store.publication.confirm(store.publication.begin(id), { key: '5', url: 'https://github.com/org/app/issues/5', missingLabels: [], unverified: [] });
  expect(read()).toMatchObject({ state: 'published', missingContext: ['labels'] });
  const { roster } = read();
  expect(store.prunePublished(Date.now() + 1)).toBe(1);
  expect(read().missingContext).toBeUndefined();
  expect(db.prepare('SELECT count(*) FROM issue_brainstorm_missing_context').pluck().get()).toBe(0);
  expect(read().roster).toEqual(roster);
});

it('rejects stale guidance, non-members and invalid commands without consuming the last round or its receipt', () => {
  const { store, id, read } = setup();
  const key = store.beginRound(binding, id, 'context')!;
  const original = read().sequence;
  expect(store.record(key, { kind: 'proposal', peer: 3, text: 'Not assigned' })).toBe(false);
  const steer = { requestId: 'post', action: 'post', text: 'Include filters', expectedSequence: original } as const;
  expect(() => store.command(binding, id, { ...steer, text: ' ' })).toThrow('DRAFT_INVALID_INPUT');
  expect(() => store.command(binding, id, { ...steer, expectedSequence: original + 1 })).toThrow('BRAINSTORM_CHANGED');
  store.record(key, { kind: 'proposal', peer: 2, text: 'All rows' });
  store.command(binding, id, steer);
  expect(() => store.command(binding, id, { ...steer, requestId: 'old' })).toThrow('BRAINSTORM_CHANGED');
  store.beginRound(binding, id, 'context');
  store.beginRound(binding, id, 'context');
  store.command(binding, id, { ...steer, requestId: 'last', expectedSequence: read().sequence });
  expect(store.beginRound(binding, id, 'context')).toBeNull();
  expect(read()).toMatchObject({ round: 3, state: 'paused', remaining: 0 });
  const expectedSequence = read().sequence;
  expect(() => store.command(binding, id, { action: 'resume', requestId: 'resume', expectedSequence })).toThrow('BRAINSTORM_CHANGED');
  store.command(binding, id, { action: 'archive', requestId: 'save', expectedSequence });
  const archived = read();
  for (const action of ['pause', 'continue', 'archive', 'recheck', 'refine', 'post'] as const) {
    const request = { requestId: `archived-${action}`, expectedSequence: archived.sequence };
    const invalid = action === 'refine' || action === 'post' ? { ...request, action, text: 'Update' } : { ...request, action };
    expect(() => store.command(binding, id, invalid))
      .toThrow('BRAINSTORM_CHANGED');
  }
  expect(read().sequence).toBe(archived.sequence);
});

it('pages tied board timestamps and post sequences once, without accepting another repository cursor', () => {
  const db = openMigratedTestDb();
  onTestFinished(() => { db.close(); });
  const store = createBrainstormStore(db, () => 1000);
  const ids = Array.from({ length: 51 }, (_, i) =>
    store.start(binding, { ...input, requestId: `b${i}`, seed: { title: `Issue ${i}` } }).id);
  const first = store.list(binding);
  const second = store.list(binding, first.nextCursor!);
  expect([...first.items, ...second.items].map(row => row.id)).toEqual(ids.sort());
  expect(second.nextCursor).toBeNull();
  const allowed = [{ ...binding, repoId: 'project' }];
  store.start({ ...binding, generation: 2 }, { ...input, requestId: 'stale' });
  store.start({ ...binding, ownerId: 'other' }, { ...input, requestId: 'inaccessible' });
  const library = store.library(allowed, {});
  expect(library.counts.discussing).toBe(51);
  expect(library.items).toHaveLength(50);
  const more = store.library(allowed, { cursor: library.nextCursor! });
  expect(more.items.map(row => row.id)).toEqual([ids[50]]);
  expect(() => store.library([{ ...allowed[0]!, generation: 2 }], { cursor: library.nextCursor! })).toThrow('SNAPSHOT_CHANGED');
  expect(() => store.list({ ...binding, connectionId: 'other' }, first.nextCursor!)).toThrow('NOT_FOUND');
  const id = ids[0]!;
  let sequence = 1;
  for (let i = 0; i < 50; i++) {
    sequence = store.command(binding, id, {
      action: 'post', requestId: `msg${i}`, text: `Requirement ${i}`, expectedSequence: sequence,
    }).sequence;
  }
  const page = store.read(binding, id);
  expect(page.posts).toHaveLength(50);
  expect(store.read(binding, id, page.nextCursor!)).toMatchObject({ posts: [{ text: 'Requirement 49' }], nextCursor: null });
});

it.each(['rename', 'archive'] as const)('keeps the original filtered cursor position after a boundary %s', action => {
  const db = openMigratedTestDb();
  onTestFinished(() => { db.close(); });
  let now = 1_000;
  const store = createBrainstormStore(db, () => ++now);
  const allowed = [{ ...binding, repoId: 'project' }];
  const ids = Array.from({ length: 52 }, (_, i) => store.start(binding, { ...input, requestId: `board-${i}` }).id);
  const first = store.library(allowed, { state: 'discussing' });
  const cursor = first.nextCursor!;
  const boundary = first.items.at(-1)!;
  const request = { requestId: 'update', expectedSequence: boundary.sequence };
  store.command(binding, boundary.id, action === 'rename' ? { ...request, action, name: 'Renamed' } : { ...request, action });
  const next = store.library(allowed, { state: 'discussing', cursor });
  expect(next.items.map(item => item.id)).toEqual([ids[1], ids[0]]);
  expect(next.nextCursor).toBeNull();
  expect(next.counts.discussing).toBe(action === 'archive' ? 51 : 52);
  expect(() => store.library(allowed, { state: 'archived', cursor })).toThrow('SNAPSHOT_CHANGED');
  expect(() => store.library(allowed, { state: 'discussing', repo: 'other', cursor })).toThrow('SNAPSHOT_CHANGED');
});

it('reopens an unused reservation but locks a dispatched create across restarts', () => {
  const { store, id, propose, read } = setup();
  const key = store.beginRound(binding, id, 'context')!;
  propose(key);
  for (const peer of [1, 2]) store.record(key, { ...vote, peer });
  store.record(key, { kind: 'candidate', peer: 1, draft, summary: 'First' });
  const approve = (requestId: string) => store.command(binding, id, {
    action: 'approve', requestId, version: 1, expectedSequence: read().sequence,
  });
  approve('initial');
  store.recoverInterrupted();
  expect(read().state).toBe('ready');
  approve('again');
  const dispatched = store.publication.begin(id);
  store.recoverInterrupted();
  expect(read().state).toBe('uncertain');
  expect(store.publication.pending(id)).toMatchObject({ effectId: dispatched.effectId, state: 'uncertain' });
  expect(() => approve('duplicate')).toThrow('BRAINSTORM_NO_CONSENSUS');
  expect(() => store.publication.begin(id)).toThrow('BRAINSTORM_CHANGED');
  expect(() => store.publication.reserve(id, 1)).toThrow('BRAINSTORM_CHANGED');
  store.publication.confirm(dispatched, { key: '5', url: 'https://github.com/org/app/issues/5', missingLabels: [], unverified: [] });
  expect(() => store.publication.uncertain(dispatched)).toThrow('BRAINSTORM_CHANGED');
  expect(read().state).toBe('published');
});
