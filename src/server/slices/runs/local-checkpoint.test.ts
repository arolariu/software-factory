import SQLite from 'better-sqlite3';
import { expect, it, onTestFinished } from 'vitest';
import { migrate } from '../../core/persistence/migrations.js';
import { seedRun } from './fake-ports.js';
import { buildLocalCheckpoint, restoreLocalHistory } from './local-checkpoint.js';
import { hydrateLocalRun } from './snapshot-hydrator.js';
import { createRunStore } from './store/store.js';
import type { Plan, Verdict } from './types.js';

function fixture() {
  const db = new SQLite(':memory:');
  onTestFinished(() => { db.close(); });
  migrate(db);
  const store = createRunStore(db);
  const run = seedRun(db, store, { providerRepoId: '30595cad-8d2e-4511-99ea-688cdf2c052a',
    issueUrl: '/issues?repo=repo&issue=42', ownerDeviceId: 'origin' });
  db.exec("UPDATE repositories SET provider='local_git' WHERE id='repo'");
  const plan: Plan = { summary: 'Document the result', pieces: [{ id: 'guide', title: 'Guide',
    scope: 'Document', acceptanceChecks: ['Examples'], dependsOn: [] }] };
  const headSha = 'a'.repeat(40);
  const input = () => ({
    run: store.run(run.id)!, revisions: store.revisions(run.id), pieces: store.pieces(run.id),
    rounds: store.rounds(run.id, 'guide'), sessions: store.sessions(run.id),
    costCheckpoints: [], effects: [], activity: [], conflictStage: null, conflictAttempts: [],
    instance: { instanceId: 'origin', deviceLabel: 'private-device', createdAt: 1, updatedAt: 1 },
    now: Date.now(), history: createRunStore(db).localHistory(run.id),
    source: { baseSha: 'b'.repeat(40), issueRevision: 1 },
  });
  return { db, store, plan, headSha, runId: run.id, input };
}

it('retains every decision and superseded verdict across coalescing and a writer restart', () => {
  const { store, plan, headSha, runId, input } = fixture();
  store.appendRevision(runId, plan, { headSha, outsideFiles: 0 });
  store.decideRevision(runId, 1, 'request_changes', 'Explain the error case.');
  store.appendRevision(runId, { ...plan, summary: 'Revised' }, { headSha, outsideFiles: 0 });
  store.decideRevision(runId, 2, 'approve', null);
  store.createPieces(runId, plan);
  const verdicts: Verdict[] = [];
  for (let i = 1; i <= 18; i++) {
    const reviewer = store.addSession({ runId, pieceId: 'guide', role: 'reviewer', workMode: 'factory_managed',
      model: 'model', reasoningEffort: null, sessionId: `private-session-${i}`, headSha, pendingTurnId: null });
    const round = store.addRound({ runId, pieceId: 'guide', headSha, reviewerSession: reviewer.id });
    const verdict: Verdict = { verdict: 'changes_requested', round: i, pieceId: 'guide', headSha,
      findings: Array.from({ length: 9 }, () => ({ severity: 'medium', path: 'README.md',
        summary: `Missing ${i}: ${'a'.repeat(1800)}`, suggestion: 'b'.repeat(1800) })) };
    const documentSha = i.toString(16).padStart(40, '0');
    store.setPull(runId, { number: 1, url: `/runs/${runId}`, headSha: documentSha });
    store.updateRound(runId, 'guide', round.attempt, { verdict, state: 'posted' });
    store.updateRound(runId, 'guide', round.attempt, { state: 'discarded' });
    store.updateSession(reviewer.id, { active: false });
    verdicts.push(verdict);
  }
  const { summary, history } = buildLocalCheckpoint(input());
  expect(history.reduce((size, item) => size + item.bytes.length, 0)).toBeGreaterThan(512 * 1024);
  const bytes = Buffer.from(JSON.stringify(summary));
  expect(bytes.length).toBeLessThanOrEqual(512 * 1024);
  expect(bytes.toString()).not.toMatch(/private-session-|private-device|github\.com|copilotAccountId/);
  const restored = restoreLocalHistory(summary, history);
  expect(restored.revisions).toEqual(store.revisions(runId));
  expect(restored.reviews.map(({ verdict }) => verdict)).toEqual(verdicts);
  expect(restored.reviews[0]?.documentSha).toBe('1'.padStart(40, '0'));
  const fresh = fixture();
  const connection = { id: 'conn', repoId: 'repo', generation: 1, grantId: null, provider: 'local_git',
    identityId: 'identity', repositoryId: summary.repositoryId, scope: 'project', subject: '14',
    target: { host: 'local', scope: 'org', project: null, name: 'repo' }, targetBranch: 'main',
    runModes: ['factory_managed'] } as const;
  const archive = { snapshot: summary, history, blobSha: 'c'.repeat(40), headSha: 'd'.repeat(40), pull: null };
  hydrateLocalRun(archive, connection, 'alice', 'new', fresh.store);
  expect(fresh.store.revisions(runId)).toEqual(store.revisions(runId));
  expect(fresh.store.rounds(runId, 'guide').map((round) => round.verdict)).toEqual(verdicts);
  expect(fresh.store.localHistory(runId)).toEqual(history);
  expect(fresh.store.run(runId)?.syncMode).toBe('mirrored');
  const unsafe = { ...summary, sessions: [{ ...summary.sessions[0]!, sessionId: 'untrusted' }] };
  expect(() => hydrateLocalRun({ ...archive, snapshot: unsafe }, connection, 'alice', 'new', fresh.store))
    .toThrow('LOCAL_GIT_DRIFT');
  expect(() => restoreLocalHistory(summary, history.slice(1))).toThrow('LOCAL_GIT_DRIFT');
  expect(() => restoreLocalHistory(summary, [{ ...history[0]!, bytes: Buffer.from('{}') }, ...history.slice(1)]))
    .toThrow('LOCAL_GIT_DRIFT');
});

it('queues only committed history and never mutates an earlier plan while a decision is pending', () => {
  const { store, plan, headSha, runId, input } = fixture();
  expect(() => store.atomic(() => {
    store.appendRevision(runId, plan, { headSha, outsideFiles: 0 });
    throw new Error('rollback');
  })).toThrow('rollback');
  expect(input().history).toEqual([]);
  store.appendRevision(runId, plan, { headSha, outsideFiles: 0 });
  const pending = buildLocalCheckpoint(input());
  expect(pending.history.map(({ path }) => path)).toEqual([`history/${runId}/plans/1.json`]);
  store.decideRevision(runId, 1, 'reject', null);
  const decided = buildLocalCheckpoint(input());
  expect(decided.history).toContainEqual(pending.history[0]);
  expect(restoreLocalHistory(decided.summary, decided.history).revisions[0]?.decision).toBe('reject');
  expect(() => store.queueLocalHistory(runId, { ...pending.history[0]!, bytes: Buffer.from('{}') })).toThrow('LOCAL_GIT_DRIFT');
});
