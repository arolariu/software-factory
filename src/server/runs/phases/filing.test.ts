import SQLite from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { migrate } from '../../persistence/migrations.js';
import { createRunEffects } from '../../persistence/run-effects.js';
import { createRunStore } from '../../persistence/run-store.js';
import { createEffectsRunner, reconcileDelayMs } from '../effects-runner.js';
import { createFakePorts, seedRun } from '../fake-ports.js';
import { marker, pieceIssueBody, planComment } from '../instructions.js';
import type { WorkModeStrategy } from '../phase.js';
import type { Plan } from '../types.js';
import { filing } from './filing.js';

const databases: SQLite.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

const plan: Plan = {
  summary: 'Encode the cursor, document it, then announce it.',
  pieces: [
    { id: 'p1', title: 'Page cursor encoding', scope: 'Encode the import cursor.', acceptanceChecks: ['Pages 10k rows'], dependsOn: [] },
    { id: 'p2', title: 'Docs for large imports', scope: 'Document the cursor.', acceptanceChecks: ['Docs name it'], dependsOn: ['p1'] },
    { id: 'p3', title: 'Changelog entry', scope: 'Announce the cursor.', acceptanceChecks: ['The changelog names it'],
      dependsOn: ['p1', 'p2'] },
  ],
};
const titles = ['Fix pagination on large imports', ...plan.pieces.map(({ title }) => title)];
const unused = () => Promise.reject(new Error('Filing never uses the work mode.'));
const workMode: WorkModeStrategy = { start: unused, observe: unused, followUp: unused, retry: unused };

function fixture(onPieceIssueFiled?: (input: {
  workItemKey: string; issueUrl: string; title: string; pieceId: string; createdAt: number;
}) => void) {
  const db = new SQLite(':memory:');
  databases.push(db);
  db.pragma('foreign_keys=ON');
  migrate(db);
  const clock = { now: 1_000_000 };
  const now = () => clock.now;
  const store = createRunStore(db, now);
  const effects = createRunEffects(db, now);
  const ports = createFakePorts();
  ports.state.now = now;
  const run = seedRun(db, store);
  store.appendRevision(run.id, plan);
  store.decideRevision(run.id, 1, 'approve', null);
  store.createPieces(run.id, plan);
  store.transition(run.id, ['planning'], 'filing');
  const runner = createEffectsRunner({ effects, store, now });
  const ctx = () => ({
    run: store.run(run.id)!, ports, store, effects: runner, workMode, now, newId: () => 'unused', signal: undefined,
    ...(onPieceIssueFiled && { onPieceIssueFiled }),
  });
  const tick = () => filing(ctx());
  async function settleLater() {
    clock.now += reconcileDelayMs;
    await expect(runner.settle(ctx())).resolves.toEqual([]);
  }
  return { clock, effects, ports, run, store, tick, settleLater };
}

it('files pieces, links sub-issues and dependencies, then comments the plan', async () => {
  const { tick, ports, store, effects, run } = fixture();
  await tick();
  expect(ports.calls).toEqual([
    'github.createIssue', 'github.createIssue', 'github.createIssue',
    'github.addSubIssue', 'github.addSubIssue', 'github.addSubIssue',
    'github.addBlockedBy', 'github.addBlockedBy', 'github.addBlockedBy',
    'github.createComment',
  ]);
  const [parent, ...filed] = ports.state.issues;
  expect(filed.map(({ number, title, body, authorLogin }) => ({ number, title, body, authorLogin }))).toEqual(
    plan.pieces.map((piece, index) => ({
      number: 43 + index, title: piece.title, authorLogin: 'alice',
      body: pieceIssueBody({ piece, parentNumber: 42, marker: marker(run.id, `issue:${piece.id}`) }),
    })));
  expect(parent?.subIssueIds).toEqual(['100043', '100044', '100045']);
  expect(filed.map(({ blockedByIds }) => blockedByIds)).toEqual([[], ['100043'], ['100043', '100044']]);
  const issues = [{ pieceId: 'p1', number: 43 }, { pieceId: 'p2', number: 44 }, { pieceId: 'p3', number: 45 }];
  expect(ports.state.comments).toEqual([{
    id: '9001', issueNumber: 42, authorLogin: 'alice',
    body: planComment({ revision: 1, plan, issues, marker: marker(run.id, 'comment:plan') }),
  }]);
  expect(store.pieces(run.id).map(({ pieceId, issueNumber, issueId, issueUrl }) => ({ pieceId, issueNumber, issueId, issueUrl })))
    .toEqual(issues.map(({ pieceId, number }) => ({
      pieceId, issueNumber: number, issueId: String(100_000 + number), issueUrl: `https://github.com/org/repo/issues/${number}`,
    })));
  expect(effects.unsettled(run.id)).toEqual([]);
  expect(store.run(run.id)?.state).toBe('working');

  await tick();
  expect(ports.calls).toHaveLength(10);
});

it('does not create an issue twice after an ambiguous creation', async () => {
  const { tick, settleLater, ports, store, run } = fixture();
  ports.fault('github.createIssue', 'lose');
  await tick();
  await tick();
  expect(ports.calls).toEqual(['github.createIssue']);
  expect(store.run(run.id)?.state).toBe('filing');

  await settleLater();
  await tick();
  expect(ports.state.issues.map(({ title }) => title)).toEqual(titles);
  expect(store.pieces(run.id)[0]).toMatchObject({
    issueNumber: 43, issueId: '100043', issueUrl: 'https://github.com/org/repo/issues/43',
  });
  expect(store.run(run.id)?.state).toBe('working');
});

it('retries an issue proven absent', async () => {
  const { tick, settleLater, ports, store, run } = fixture();
  ports.fault('github.createIssue', 'refuse', 'PROVIDER_ERROR');
  await tick();
  expect(ports.state.issues).toHaveLength(1);

  await settleLater();
  await tick();
  expect(ports.calls.filter((call) => call === 'github.createIssue')).toHaveLength(4);
  expect(ports.state.issues.map(({ title }) => title)).toEqual(titles);
  expect(store.run(run.id)?.state).toBe('working');
});

it('blocks needs_recovery when filing is refused', async () => {
  const { tick, ports, store, run } = fixture();
  ports.fault('github.addSubIssue', 'refuse');
  await tick();
  expect(store.run(run.id)).toMatchObject({
    state: 'needs_recovery', resumeState: 'filing', attentionCode: 'EFFECT_FAILED',
    attentionNote: 'Refused: link sub-issue for piece p1 (ACCESS_DENIED)',
  });
  expect(ports.calls.slice(3)).toEqual(['github.addSubIssue']);
  expect(store.pieces(run.id).map(({ state }) => state)).toEqual(['pending', 'pending', 'pending']);
});

it('marks dependent pieces blocked and the rest filed', async () => {
  const { tick, store, run } = fixture();
  await tick();
  expect(store.pieces(run.id).map(({ pieceId, state, blocker }) => [pieceId, state, blocker])).toEqual([
    ['p1', 'filed', null], ['p2', 'blocked', null], ['p3', 'blocked', null],
  ]);
  expect(store.activity(run.id, 1)).toMatchObject([{ kind: 'state', label: 'Working', pieceId: null }]);
});

it('waits out a rate limit and resumes filing where it stopped', async () => {
  const { tick, ports, store, run, clock } = fixture();
  ports.fault('github.addBlockedBy', 'rate_limit');
  await tick();
  expect(store.run(run.id)).toMatchObject({ state: 'filing', nextPollAt: clock.now + 5_000 });
  ports.fault('github.createComment', 'rate_limit');
  await tick();
  expect(ports.state.issues.find(({ number }) => number === 45)?.blockedByIds).toEqual(['100043', '100044']);
  expect(ports.state.comments).toEqual([]);
  await tick();
  expect(ports.state.comments).toHaveLength(1);
  expect(ports.calls.filter((call) => call === 'github.createIssue')).toHaveLength(3);
  expect(store.run(run.id)?.state).toBe('working');
});

it('invokes onPieceIssueFiled with provenance metadata for each filed sub-issue', async () => {
  const filed: Array<{ workItemKey: string; issueUrl: string; title: string; pieceId: string; createdAt: number }> = [];
  const { tick, clock } = fixture((entry) => filed.push(entry));
  await tick();
  expect(filed).toEqual([
    {
      workItemKey: '43',
      issueUrl: 'https://github.com/org/repo/issues/43',
      title: 'Page cursor encoding',
      pieceId: 'p1',
      createdAt: clock.now,
    },
    {
      workItemKey: '44',
      issueUrl: 'https://github.com/org/repo/issues/44',
      title: 'Docs for large imports',
      pieceId: 'p2',
      createdAt: clock.now,
    },
    {
      workItemKey: '45',
      issueUrl: 'https://github.com/org/repo/issues/45',
      title: 'Changelog entry',
      pieceId: 'p3',
      createdAt: clock.now,
    },
  ]);
  // Re-running after pieces are already filed does not emit duplicates.
  await tick();
  expect(filed).toHaveLength(3);
});
