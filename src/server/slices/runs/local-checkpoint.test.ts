import { expect, it } from 'vitest';
import { sha256Hex } from '../../core/security/digest.js';
import { verdictOf } from './fake-ports.test-helper.js';
import { buildLocalCheckpoint, encodeCheckpoint, historyEntry, restoreLocalHistory } from './local-checkpoint.js';
import { localReviewFixture, localRunFixture } from './local-checkpoint.test-helper.js';
import { hydrateLocalRun } from './snapshot-hydrator.js';
import type { Verdict } from './types.js';

it('retains every decision and superseded verdict across coalescing and a writer restart', () => {
  const { store, plan, headSha, runId, input } = localRunFixture();
  store.appendRevision(runId, plan, { headSha, outsideFiles: 0 });
  store.decideRevision(runId, 1, 'request_changes', 'Explain the @scope/cli error case.');
  store.appendRevision(runId, { ...plan, summary: 'Revised' }, { headSha, outsideFiles: 0 });
  store.decideRevision(runId, 2, 'approve', null);
  store.createPieces(runId, plan);
  const verdicts: Verdict[] = [];
  for (let i = 1; i <= 18; i++) {
    const reviewer = store.addSession({ runId, pieceId: 'guide', role: 'reviewer', workMode: 'factory_managed',
      model: 'model', reasoningEffort: null, sessionId: `private-session-${i}`, headSha, pendingTurnId: null });
    const round = store.addRound({ runId, pieceId: 'guide', headSha, reviewerSession: reviewer.id });
    const verdict: Verdict = verdictOf({ verdict: 'changes_requested', round: i, pieceId: 'guide', headSha,
      findings: Array.from({ length: 9 }, () => ({ severity: 'medium', path: 'README.md',
        summary: `Missing ${i}: ${'a'.repeat(1800)}`, suggestion: 'b'.repeat(1800) })) });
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
  const fresh = localRunFixture();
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
  expect(() => hydrateLocalRun(archive, { ...connection, repositoryId: 'another' }, 'alice', 'new', fresh.store))
    .toThrow('LOCAL_GIT_DRIFT');
  expect(() => restoreLocalHistory(summary, history.slice(1))).toThrow('LOCAL_GIT_DRIFT');
  expect(() => restoreLocalHistory(summary, [{ ...history[0]!, bytes: Buffer.from('{}') }, ...history.slice(1)]))
    .toThrow('LOCAL_GIT_DRIFT');
});

it('queues only committed history and never mutates an earlier plan while a decision is pending', () => {
  const { store, plan, headSha, runId, input } = localRunFixture();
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
  expect(() => store.queueLocalHistory(runId, historyEntry({
    schemaVersion: 1, kind: 'plan', runId, revision: 1, plan, outsideFiles: 0, headSha, createdAt: 0,
  }))).toThrow('LOCAL_GIT_DRIFT');
  expect(store.localHistory(runId)).toEqual(decided.history);
});

it('rolls back plan, decision and review writes without their corresponding published commits', () => {
  const { db, store, runId, plan, headSha } = localRunFixture();
  expect(() => store.appendRevision(runId, plan)).toThrow('LOCAL_GIT_CHANGED');
  expect(store.revisions(runId)).toEqual([]);
  store.appendRevision(runId, plan, { headSha, outsideFiles: 0 });
  db.prepare('UPDATE run_plan_revisions SET head_sha=NULL,outside_files=NULL WHERE run_id=?').run(runId);
  expect(() => store.decideRevision(runId, 1, 'approve', null)).toThrow('LOCAL_GIT_CHANGED');
  expect(store.revisions(runId)[0]?.decision).toBeNull();
  store.createPieces(runId, plan);
  const reviewer = store.addSession({ runId, pieceId: 'guide', role: 'reviewer', workMode: 'factory_managed',
    model: 'model', reasoningEffort: null, sessionId: null, headSha, pendingTurnId: null });
  store.addRound({ runId, pieceId: 'guide', headSha, reviewerSession: reviewer.id });
  expect(() => store.updateRound(runId, 'guide', 1, { verdict: verdictOf({ verdict: 'approve', findings: [] }), state: 'posted' }))
    .toThrow('LOCAL_GIT_CHANGED');
  expect(store.rounds(runId, 'guide')[0]).toMatchObject({ verdict: null, state: 'reviewing' });
  expect(store.localHistory(runId)).toHaveLength(1);
});

it('keeps measured costs without exporting SDK handles or silently trimming recovery records', () => {
  const { store, input, headSha, runId } = localRunFixture();
  const session = store.addSession({ runId, pieceId: null, role: 'planner', workMode: 'factory_managed',
    model: 'model', reasoningEffort: null, sessionId: 'original-session', headSha, pendingTurnId: 'pending-plan' });
  const usage = { aiCredits: 2.5, premiumRequests: null };
  const cost = { runId, stage: 'planning' as const, runSessionId: session.id, source: 'sdk' as const,
    sourceId: 'original-session', usage, sourceCoverage: null, observationMarker: 1, createdAt: 1, updatedAt: 2 };
  const { summary } = buildLocalCheckpoint({ ...input(), costCheckpoints: [cost] });
  expect(summary.costCheckpoints).toMatchObject([{ sourceId: session.id, usage }]);
  expect(JSON.stringify(summary)).not.toMatch(/original-session|pending-plan/);
  const costs = Array.from({ length: 1001 }, (_, i) => ({ ...cost, observationMarker: i }));
  expect(() => buildLocalCheckpoint({ ...input(), costCheckpoints: costs })).toThrow('ARTIFACT_BRANCH_NEEDS_RECOVERY');
});

it('refuses missing or contradictory history even when Git can store the bytes', () => {
  const { input, runId, plan, store, headSha } = localRunFixture();
  const one = { schemaVersion: 1, kind: 'plan', runId, revision: 1, plan, headSha, outsideFiles: 0, createdAt: 1 } as const;
  const entry = historyEntry(one);
  const decision = { schemaVersion: 1, kind: 'decision', runId, revision: 1, headSha, decision: 'approve',
    feedback: null, decidedAt: 2 } as const;
  const review = historyEntry({ schemaVersion: 1, kind: 'review', runId, pieceId: 'guide', attempt: 1, headSha,
    documentSha: 'f'.repeat(40), verdict: { verdict: 'approve', findings: [] } });
  const wrongRun = historyEntry({ ...one, runId: 'different' });
  for (const item of [wrongRun, { ...entry, bytes: Buffer.from('[') }, { ...entry, bytes: Buffer.alloc(524_289) }]) {
    expect(() => store.queueLocalHistory(runId, item)).toThrow('LOCAL_GIT_DRIFT');
  }
  for (const history of [
    [entry, entry], [entry, historyEntry({ ...decision, headSha: 'f'.repeat(40) })],
    [historyEntry({ ...one, revision: 2 })], [entry, historyEntry(decision), historyEntry({ ...one, revision: 2 })],
    [historyEntry({ ...one, plan: { ...plan, issueNumber: 999 } })], [entry], [review],
  ]) expect(() => buildLocalCheckpoint({ ...input(), history })).toThrow('LOCAL_GIT_DRIFT');
  expect(() => historyEntry({ ...one, revision: 0 })).toThrow('LOCAL_GIT_DRIFT');
  const { summary } = buildLocalCheckpoint(input());
  expect(() => encodeCheckpoint({ ...summary, baseSha: 'main' })).toThrow('LOCAL_GIT_DRIFT');
  expect(() => encodeCheckpoint({ ...summary, history: Array.from({ length: 4500 }, (_, i) => ({
    path: `history/${runId}/reviews/guide/${i + 1}.json`, digest: 'f'.repeat(64),
  })) })).toThrow('ARTIFACT_BRANCH_NEEDS_RECOVERY');
  expect(() => buildLocalCheckpoint({ ...input(), run: { ...input().run, workMode: 'github_managed' } }))
    .toThrow('CAPABILITY_UNAVAILABLE');
  expect(store.localHistory(runId)).toHaveLength(0);
});

it('can checkpoint an imported plan and verdict without rewriting package names as GitHub mentions', () => {
  const { archive, runId } = localReviewFixture();
  const { store, input } = localRunFixture();
  const { snapshot } = archive;
  hydrateLocalRun(archive, {
    id: 'conn', repoId: 'repo', generation: 1, grantId: null, provider: 'local_git',
    identityId: 'identity', repositoryId: snapshot.repositoryId, scope: 'project', subject: '14',
    target: { host: 'local', scope: 'org', project: null, name: 'repo' }, targetBranch: 'main', runModes: ['factory_managed'],
  }, 'alice', 'second', store);
  const rebuilt = buildLocalCheckpoint({ ...input(), run: store.run(runId)!, revisions: store.revisions(runId),
    sessions: store.sessions(runId), pieces: store.pieces(runId), rounds: store.rounds(runId, 'stream-rows'),
    history: store.localHistory(runId) });
  expect(rebuilt.summary.historyDigest).toBe(snapshot.historyDigest);
  expect(rebuilt.summary.pieces[0]?.title).toBe('Update @scope/stream');
  expect(rebuilt.history).toEqual(archive.history);
});

it('rejects a posted review with no verdict even when the remaining archive was checksummed again', () => {
  const { archive } = localReviewFixture();
  const { snapshot } = archive;
  const history = archive.history.filter((item) => !item.path.includes('/reviews/'));
  const refs = snapshot.history.filter((item) => !item.path.includes('/reviews/'));
  const changed = { ...snapshot, history: refs, historyDigest: sha256Hex(JSON.stringify(refs)) };
  expect(() => restoreLocalHistory(changed, history)).toThrow('LOCAL_GIT_DRIFT');
  changed.reviewRounds[0]!.state = 'reviewing';
  expect(restoreLocalHistory(changed, history).reviews).toEqual([]);
});
