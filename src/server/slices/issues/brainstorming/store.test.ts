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

it('recovers an interrupted discussion, leaves archives private and resumes only to paused', () => {
  const root = mkdtempSync(join(tmpdir(), 'brainstorm-'));
  const file = join(root, 'factory.sqlite');
  const db = openMigratedFileTestDb(file);
  const store = createBrainstormStore(db);
  const { id } = store.start(binding, input);
  const archived = store.start(binding, { ...input, requestId: 'another' });
  store.command(binding, archived.id, { action: 'archive', requestId: 'save', expectedSequence: 1 });
  db.close();
  const reopened = openDatabase(file);
  onTestFinished(() => { reopened.close(); rmSync(root, { recursive: true }); });
  const recovered = createBrainstormStore(reopened);
  recovered.recoverInterrupted();
  expect(recovered.prunePublished(Date.now() + 1)).toBe(0);
  expect(recovered.read(binding, id).state).toBe('paused');
  expect(recovered.read(binding, archived.id).state).toBe('archived');
  recovered.command(binding, archived.id, { action: 'resume', requestId: 'open', expectedSequence: 2 });
  expect(recovered.read(binding, archived.id)).toMatchObject({ state: 'paused', posts: [{ kind: 'idea' }] });
});
