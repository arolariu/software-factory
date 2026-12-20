import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { openDatabase } from '../../../core/persistence/open.js';
import { openMigratedFileTestDb, openMigratedTestDb } from '../../../core/persistence/test-db.test-helper.js';
import { createBrainstormStore } from './store.js';

const binding = { ownerId: 'owner', connectionId: 'repo', generation: 1, provider: 'github', repositoryId: '123' } as const;
const input = {
  requestId: 'start', accountId: 'account', agents: 2, seed: { prompt: 'Export orders' },
  primary: { model: 'gpt-5' }, secondary: { model: 'claude' },
} as const;
const draft = { title: 'Export orders', body: 'All matches', labels: [] };
const vote = { kind: 'vote', peer: 1, version: 1, verdict: 'agree', explanation: 'Complete.' } as const;

function setup() {
  const db = openMigratedTestDb();
  onTestFinished(() => { db.close(); });
  const store = createBrainstormStore(db);
  const { id } = store.start(binding, input);
  return { store, id, read: () => store.read(binding, id) };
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
  const { store, id, read } = setup();
  const key = store.beginRound(binding, id)!;
  store.record(key, { kind: 'candidate', peer: 1, draft, summary: 'First version' });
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
  expect(store.beginRound(binding, id)).toMatchObject({ round: 2, guidanceSequence: result.sequence });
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

it('offers explicit review of a full legacy proposal set but never treats agreement in text as a verdict', () => {
  const { store, id, read } = setup();
  const key = store.beginRound(binding, id)!;
  for (const peer of [1, 2]) store.record(key, { kind: 'proposal', peer, text: 'Agree on v2' });
  store.record(key, { kind: 'pause', problem: 'DRAFT_TIMEOUT' });
  expect(read()).toMatchObject({ votes: [], current: null, recovery: 'review_saved' });
  const context = { digest: 'refreshed', verified: true };
  const preview = store.preview(binding, id, context);
  expect(preview).toMatchObject({ stage: 'verdict', context: 'unknown', normal: 3 });
  store.command(binding, id, { requestId: 'review', action: 'review_saved', expectedSequence: read().sequence,
    planId: preview.planId, attempt: 0 }, context);
  expect(read().progress).toMatchObject({ proposals: 2, verdicts: 0, stage: 'verdict' });
});

it('requires all peers on one version, including after a refinement', () => {
  const { store, id, read } = setup();
  const key = store.beginRound(binding, id)!;
  store.record(key, { kind: 'candidate', peer: 1, draft, summary: 'First' });
  store.record(key, vote);
  const approve = { action: 'approve', requestId: 'approval', expectedSequence: read().sequence, version: 1 } as const;
  expect(() => store.command(binding, id, approve)).toThrow('BRAINSTORM_NO_CONSENSUS');
  store.record(key, { ...vote, peer: 2 });
  expect(read().state).toBe('ready');
  expect(() => store.command(binding, id, approve)).toThrow('BRAINSTORM_CHANGED');
  store.command(binding, id, { action: 'refine', text: 'Specify ordering', expectedSequence: read().sequence, requestId: 'refine' });
  expect(read()).toMatchObject({ state: 'discussing', votes: [], remaining: 1 });
  const next = store.beginRound(binding, id)!;
  store.record(next, { kind: 'candidate', peer: 2, draft, summary: 'Revision' });
  expect(store.record(next, vote)).toBe(false);
  store.record(next, { ...vote, version: 2 });
  store.record(next, { ...vote, version: 2, peer: 2, verdict: 'object' });
  expect(read()).toMatchObject({ state: 'paused', previous: { version: 1 }, current: { version: 2 } });
});

it('keeps guidance submitted during review if the last vote commits first, without replaying a round', () => {
  const { store, id, read } = setup();
  const key = store.beginRound(binding, id)!;
  store.record(key, { kind: 'candidate', peer: 1, draft, summary: 'First' });
  store.record(key, vote);
  const inFlight = { requestId: 'guidance', action: 'post', text: 'Include the timezone', expectedSequence: read().sequence } as const;
  store.record(key, { ...vote, peer: 2 });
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

it('rejects stale guidance, non-members and invalid commands without consuming the last round or its receipt', () => {
  const { store, id, read } = setup();
  const key = store.beginRound(binding, id)!;
  const original = read().sequence;
  expect(store.record(key, { kind: 'proposal', peer: 3, text: 'Not assigned' })).toBe(false);
  const steer = { requestId: 'post', action: 'post', text: 'Include filters', expectedSequence: original } as const;
  expect(() => store.command(binding, id, { ...steer, text: ' ' })).toThrow('DRAFT_INVALID_INPUT');
  expect(() => store.command(binding, id, { ...steer, expectedSequence: original + 1 })).toThrow('BRAINSTORM_CHANGED');
  store.record(key, { kind: 'proposal', peer: 2, text: 'All rows' });
  store.command(binding, id, steer);
  expect(() => store.command(binding, id, { ...steer, requestId: 'old' })).toThrow('BRAINSTORM_CHANGED');
  store.beginRound(binding, id);
  store.beginRound(binding, id);
  store.command(binding, id, { ...steer, requestId: 'last', expectedSequence: read().sequence });
  expect(store.beginRound(binding, id)).toBeNull();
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
  expect(() => store.library([{ ...allowed[0]!, generation: 2 }], { cursor: library.nextCursor! })).toThrow('NOT_FOUND');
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

it('reopens an unused reservation but locks a dispatched create across restarts', () => {
  const { store, id, read } = setup();
  const key = store.beginRound(binding, id)!;
  store.record(key, { kind: 'candidate', peer: 1, draft, summary: 'First' });
  for (const peer of [1, 2]) store.record(key, { ...vote, peer });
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
