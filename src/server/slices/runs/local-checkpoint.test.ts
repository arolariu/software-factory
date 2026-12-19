import SQLite from 'better-sqlite3';
import { expect, it, onTestFinished } from 'vitest';
import { migrate } from '../../core/persistence/migrations.js';
import { sha256Hex } from '../../core/security/digest.js';
import { seedRun } from './fake-ports.js';
import { buildLocalCheckpoint, encodeCheckpoint, historyEntry, restoreLocalHistory } from './local-checkpoint.js';
import { verifyLocalRecovery } from './local-recovery.js';
import { planV2Example } from './instructions/plan-v2.js';
import { marker } from './instructions/shared-instructions.js';
import { hydrateLocalRun } from './snapshot-hydrator.js';
import { createRunStore } from './store/store.js';
import type { LocalRunArchive } from '../../../shared/slices/artifacts/local-records.js';
import type { PieceDecisionRecord, Plan, ReviewControl, Verdict } from './types.js';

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
  store.decideRevision(runId, 1, 'request_changes', 'Explain the @scope/cli error case.');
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
  expect(() => hydrateLocalRun(archive, { ...connection, repositoryId: 'another' }, 'alice', 'new', fresh.store))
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
  expect(() => store.queueLocalHistory(runId, historyEntry({
    schemaVersion: 1, kind: 'plan', runId, revision: 1, plan, outsideFiles: 0, headSha, createdAt: 0,
  }))).toThrow('LOCAL_GIT_DRIFT');
  expect(store.localHistory(runId)).toEqual(decided.history);
});

it('rolls back plan, decision and review writes without their corresponding published commits', () => {
  const { db, store, runId, plan, headSha } = fixture();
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
  expect(() => store.updateRound(runId, 'guide', 1, { verdict: { verdict: 'approve', findings: [] }, state: 'posted' }))
    .toThrow('LOCAL_GIT_CHANGED');
  expect(store.rounds(runId, 'guide')[0]).toMatchObject({ verdict: null, state: 'reviewing' });
  expect(store.localHistory(runId)).toHaveLength(1);
});

it('keeps measured costs without exporting SDK handles or silently trimming recovery records', () => {
  const { store, input, headSha, runId } = fixture();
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

it('archives every review independently of the display window and retains cost references and the latest attempt', () => {
  const { store, input, runId, plan, headSha } = fixture();
  store.appendRevision(runId, plan, { headSha, outsideFiles: 0 });
  store.decideRevision(runId, 1, 'approve', null);
  store.createPieces(runId, plan);
  const session = { runId, workMode: 'factory_managed' as const, model: 'model', reasoningEffort: null,
    sessionId: null, pendingTurnId: null, headSha, pieceId: 'guide' };
  const first = store.addSession({ ...session, role: 'implementer', startsPiece: true });
  store.updateSession(first.id, { active: false });
  store.atomic(() => {
    for (let i = 1; i <= 520; ++i) {
      const row = store.addSession({ ...session, role: i <= 220 ? 'reviewer' : 'implementer' });
      if (i <= 220) {
        store.addRound({ runId, pieceId: 'guide', reviewerSession: row.id, headSha });
        store.setPull(runId, { number: 1, url: `/runs/${runId}`, headSha: i.toString(16).padStart(40, '0') });
        store.updateRound(runId, 'guide', i, { state: 'posted', verdict: {
          verdict: 'approve', pieceId: 'guide', headSha, round: i, findings: [],
        } });
        store.updateRound(runId, 'guide', i, { state: i === 220 ? 'concluded' : 'discarded' });
      }
      store.updateSession(row.id, { active: false });
    }
  });
  const cost = { runId, stage: 'implementation' as const, runSessionId: first.id, source: 'sdk' as const,
    sourceId: 'private-sdk', usage: { aiCredits: 3.5, premiumRequests: null }, sourceCoverage: null,
    observationMarker: 1, createdAt: 1, updatedAt: 2 };
  const { summary, history } = buildLocalCheckpoint({ ...input(), costCheckpoints: [cost],
    pieces: store.pieces(runId).map((p) => ({ ...p, reviewControl: store.reviewControl(runId, p.pieceId) })) });
  expect(encodeCheckpoint(summary).length).toBeLessThanOrEqual(512 * 1024);
  expect(summary.costCheckpoints).toMatchObject([{ runSessionId: first.id, sourceId: first.id, usage: cost.usage }]);
  expect(summary.sessions.some((s) => s.id === first.id)).toBe(true);
  expect(summary.reviewRounds.at(-1)?.attempt).toBe(220);
  expect(summary.reviewRounds.length).toBeLessThanOrEqual(200);
  expect(restoreLocalHistory(summary, history).reviews).toHaveLength(220);
  const omitted = history.find((entry) => entry.path.endsWith('/guide/1.json'))!;
  expect(() => restoreLocalHistory(summary, history.filter((h) => h !== omitted))).toThrow('LOCAL_GIT_DRIFT');
  const fresh = fixture();
  hydrateLocalRun({ snapshot: summary, history, pull: null, headSha: 'd'.repeat(40), blobSha: 'c'.repeat(40) }, {
    id: 'conn', repoId: 'repo', generation: 1, grantId: null, provider: 'local_git',
    identityId: 'identity', repositoryId: summary.repositoryId, scope: 'project', subject: '14',
    target: { host: 'local', scope: 'org', project: null, name: 'repo' }, targetBranch: 'main', runModes: ['factory_managed'],
  }, 'alice', 'second', fresh.store);
  const rebuilt = buildLocalCheckpoint({ ...input(), run: fresh.store.run(runId)!, sessions: fresh.store.sessions(runId),
    rounds: fresh.store.rounds(runId, 'guide'), history: fresh.store.localHistory(runId),
    costCheckpoints: fresh.store.costCheckpoints(runId) });
  expect(rebuilt.summary.historyDigest).toBe(summary.historyDigest);
  expect(fresh.store.addRound({ runId, pieceId: 'guide', reviewerSession: summary.reviewRounds.at(-1)!.reviewerSession,
    headSha }).attempt).toBe(221);
});

it('can recover a pre-plan checkpoint only before a run branch exists and never as approved work', async () => {
  const { input } = fixture();
  const { summary: snapshot, history } = buildLocalCheckpoint(input());
  const archive = { snapshot, history, pull: null, blobSha: 'd'.repeat(40), headSha: 'e'.repeat(40) };
  const { host } = reviewFixture();
  const original = { ...host, branch: async (ref: string) => ref === 'main' ? { sha: snapshot.baseSha } : null };
  expect(await verifyLocalRecovery(original, archive)).toMatchObject({ runSha: null, planRevision: null });
  await expect(verifyLocalRecovery(host, archive)).rejects.toThrow('TAKEOVER_UNAVAILABLE');
  await expect(verifyLocalRecovery({ ...host, branch: async () => null }, archive)).rejects.toThrow('TAKEOVER_UNAVAILABLE');
  snapshot.status.state = 'working';
  await expect(verifyLocalRecovery(original, archive)).rejects.toThrow('TAKEOVER_UNAVAILABLE');
});

it('keeps the original planner and scope hold through a verified reconnect without accepting a changed epoch or binding', async () => {
  const { runId, store, input, headSha } = fixture();
  const planner = store.addSession({ runId, role: 'planner', pieceId: null, workMode: 'factory_managed',
    model: 'auto', reasoningEffort: null, headSha, pendingTurnId: null, sessionId: null });
  store.updateSession(planner.id, { active: false });
  const runRef = buildLocalCheckpoint(input()).summary.runRef;
  const phaseHold = { id: 'held', pass: 'planner_initial' as const, attempt: null, pieceId: null, sessionRowId: planner.id,
    baseSha: headSha, startSha: headSha, observedHeadSha: '9'.repeat(40), branchName: runRef, pullNumber: null,
    cause: 'UNPUBLISHED', paths: ['src/extra.ts'] };
  store.setScopeHold(runId, phaseHold);
  store.block(runId, 'needs_attention', 'PHASE_SCOPE_INVALID');
  const { summary: snapshot, history } = buildLocalCheckpoint({ ...input(), phaseHold });
  const archive = { snapshot, history, pull: null, blobSha: 'c'.repeat(40), headSha: 'd'.repeat(40) };
  const original = reviewFixture().host;
  const host = { ...original, branch: async (ref: string) => ref === 'main' ? { sha: snapshot.baseSha } : null };
  expect((await verifyLocalRecovery(host, archive)).runSha).toBeNull();
  await expect(verifyLocalRecovery({ ...host, hasCommit: async (sha) => sha !== headSha }, archive))
    .rejects.toThrow('TAKEOVER_UNAVAILABLE');
  for (const patch of [{ branchName: 'different' }, { baseSha: '0'.repeat(40) }, { startSha: '0'.repeat(40) }]) {
    await expect(verifyLocalRecovery({ ...host, hasCommit: async (sha) => sha !== '0'.repeat(40) }, {
      ...archive, snapshot: { ...snapshot, phaseHold: { ...phaseHold, ...patch } },
    })).rejects.toThrow('TAKEOVER_UNAVAILABLE');
  }
  const connection = {
    id: 'conn', repoId: 'repo', generation: 2, grantId: null, provider: 'local_git',
    identityId: 'identity', repositoryId: snapshot.repositoryId, scope: 'project', subject: '14',
    target: { host: 'local', scope: 'org', project: null, name: 'repo' }, targetBranch: 'main', runModes: ['factory_managed'],
  } as const;
  store.markSnapshotSynced(runId, archive.blobSha, snapshot.snapshotVersion);
  for (const patch of [{ id: 'other' }, { identityId: 'other' }]) {
    expect(() => hydrateLocalRun(archive, { ...connection, ...patch }, 'alice', 'origin', store)).toThrow('LOCAL_GIT_DRIFT');
  }
  expect(() => hydrateLocalRun({ ...archive, blobSha: 'e'.repeat(40) }, connection, 'alice', 'origin', store)).toThrow('LOCAL_GIT_DRIFT');
  const ownership = { ...snapshot.ownership, epoch: 2 };
  expect(() => hydrateLocalRun({ ...archive, snapshot: { ...snapshot, ownership } }, connection, 'alice', 'origin', store))
    .toThrow('LOCAL_GIT_DRIFT');
  hydrateLocalRun(archive, connection, 'alice', 'origin', store);
  expect(store.run(runId)).toMatchObject({ syncMode: 'owned', ownershipEpoch: 1, connectionGeneration: 2 });
  expect(store.scopeHold(runId)).toEqual(phaseHold);
});

it('refuses missing or contradictory history even when Git can store the bytes', () => {
  const { input, runId, plan, store, headSha } = fixture();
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
  expect(() => buildLocalCheckpoint({ ...input(), run: { ...input().run, workMode: 'byoc' } }))
    .toThrow('CAPABILITY_UNAVAILABLE');
  expect(store.localHistory(runId)).toHaveLength(0);
});

function reviewFixture(review?: Pick<Verdict, 'verdict' | 'criteriaChecks' | 'findings'>) {
  const { input, store, headSha, runId } = fixture();
  const plan = planV2Example(42);
  plan.summary = 'Migrate @scope/stream.';
  const piece = plan.pieces[0]!;
  piece.title = 'Update @scope/stream';
  const documentSha = 'c'.repeat(40);
  store.appendRevision(runId, plan, { headSha, outsideFiles: 0 });
  store.decideRevision(runId, 1, 'approve', null);
  store.createPieces(runId, plan);
  const reviewer = store.addSession({ runId, pieceId: piece.id, role: 'reviewer', workMode: 'factory_managed',
    model: 'model', reasoningEffort: null, sessionId: null, headSha, pendingTurnId: null });
  store.setPull(runId, { number: 1, url: `/runs/${runId}`, headSha: documentSha });
  store.addRound({ runId, pieceId: piece.id, headSha, reviewerSession: reviewer.id });
  const verdict: Verdict = { schemaVersion: 2, pieceId: piece.id, headSha, round: 1, verdict: 'approve',
    criteriaChecks: [{ index: 1, status: 'pass', evidence: '@scope/stream memory stayed flat.' },
      { index: 2, status: 'pass', evidence: 'Empty file passed.' }], findings: [], ...review };
  store.updateRound(runId, piece.id, 1, { state: 'posted', verdict });
  store.updateSession(reviewer.id, { active: false });
  store.transition(runId, ['planning'], 'working');
  const { summary, history } = buildLocalCheckpoint({ ...input(), rounds: store.rounds(runId, piece.id) });
  const archive: LocalRunArchive = { snapshot: summary, history, headSha: 'd'.repeat(40), blobSha: 'e'.repeat(40),
    pull: { schemaVersion: 1, key: '1', issueKey: '42', runId, title: 'Update', body: '',
      baseRef: 'main', baseSha: summary.baseSha, headRef: summary.runRef, headSha: documentSha,
      state: 'open', draft: true, reviewedBase: null, reviewedHead: null, mergedSha: null } };
  const docs = 'docs/plans/issue-42';
  const reviewPath = `${docs}/reviews/piece-stream-rows-round-1.md`;
  const files = new Map([
    [`${docs}/plan.md`, ['# Specification', '## Problem\nTimeout.', '## Goals\nSpeed.', '## Non-goals\nOther changes.',
      '## Approach\n```mermaid\nflowchart LR\n  A --> B\n```', '## Risks\nLoad.', '## Pieces\nTwo.',
      `\`\`\`json\n${JSON.stringify(plan)}\n\`\`\``].join('\n\n')],
    [`${docs}/adr.md`, '# Decision\n## Context\nLoad.\n## Decision\nStream.\n## Alternatives\nBatch.\n## Consequences\nLower memory.'],
    [reviewPath, `# Piece review\n\nChecked both criteria.\n\`\`\`json\n${JSON.stringify(verdict)}\n\`\`\``],
  ]);
  const host = {
    async branch(ref: string) { return { sha: ref === 'main' ? summary.baseSha : documentSha }; },
    async hasCommit() { return true; },
    async compareAncestry(from: string, to: string) { return from === to ? 'identical' as const : 'ahead' as const; },
    async fileAt(path: string) { return files.get(path) ?? null; },
    async compare() { return { complete: true, files: [{ path: reviewPath, previousPath: null }] }; },
  };
  return { archive, host, runId, files, reviewPath, headSha, documentSha, store, input };
}

it('checksums the original choice in its transaction, verifies its review, and never imports it as approval', async () => {
  const { archive, host, runId, store, input, headSha, documentSha } = reviewFixture({
    verdict: 'changes_requested',
    criteriaChecks: [{ index: 1, status: 'fail', evidence: 'Memory grows.' }, { index: 2, status: 'pass', evidence: 'Empty.' }],
    findings: [{ severity: 'high', path: 'src/parser.ts', criterionIndex: 1, summary: 'Buffers rows.', suggestion: 'Stream.' }],
  });
  const pieceId = 'stream-rows';
  const binding = { id: 'risk-1', ownershipEpoch: 1, reviewAttempt: 1, reviewedSha: headSha,
    branchHeadSha: documentSha, evidenceDigest: 'd'.repeat(64), reason: 'fix_limit' };
  const choice: PieceDecisionRecord = { ...binding, runId, pieceId, action: 'accept', version: 2, decidedAt: 10, requestId: 'ack' };
  const control: ReviewControl = { version: 3, pieceStartSha: '1'.repeat(40), automaticClosed: true, ownerCycles: 0,
    lastUnchangedFixAttempt: null, decision: { ...binding, disposition: 'accepted', claimedSessionId: null, guidance: null,
      nativeReview: null, failingChecks: [] } };
  const path = `history/${runId}/piece-decisions/${pieceId}/${binding.id}.json`;
  expect(() => store.atomic(() => {
    store.recordPieceDecision(choice);
    throw new Error('rollback');
  })).toThrow('rollback');
  expect(store.localHistory(runId).some((entry) => entry.path === path)).toBe(false);
  store.updateRound(runId, pieceId, 1, { state: 'concluded' });
  store.updatePiece(runId, pieceId, { state: 'ready', openFindings: 1, roundsUsed: 2 });
  store.saveReviewControl(runId, pieceId, null, control);
  store.recordPieceDecision(choice);
  const entry = store.localHistory(runId).find((item) => item.path === path);
  expect(entry).toBeDefined();
  expect(JSON.parse(Buffer.from(entry!.bytes).toString())).toEqual({ schemaVersion: 1, kind: 'piece_decision', ...choice });
  const source = { ...input(), rounds: store.rounds(runId, pieceId), pieceDecisions: store.pieceDecisions(runId),
    pieces: store.pieces(runId).map((p) => ({ ...p, reviewControl: store.reviewControl(runId, p.pieceId) })) };
  const { summary: snapshot, history } = buildLocalCheckpoint(source);
  const imported = { ...archive, snapshot, history };
  expect((await verifyLocalRecovery(host, imported)).runSha).toBe(documentSha);
  await expect(verifyLocalRecovery({ ...host, hasCommit: async (sha) => sha !== control.pieceStartSha }, imported))
    .rejects.toThrow('TAKEOVER_UNAVAILABLE');
  const fresh = fixture();
  hydrateLocalRun(imported, {
    id: 'conn', repoId: 'repo', generation: 1, grantId: null, provider: 'local_git',
    identityId: 'identity', repositoryId: snapshot.repositoryId, scope: 'project', subject: '14',
    target: { host: 'local', scope: 'org', project: null, name: 'repo' }, targetBranch: 'main', runModes: ['factory_managed'],
  }, 'alice', 'other', fresh.store);
  expect(fresh.store.reviewControl(runId, pieceId)).toEqual(control);
  expect(fresh.store.pieceDecisions(runId)).toEqual([choice]);
  expect(fresh.store.rounds(runId, pieceId)[0]?.verdict?.verdict).toBe('changes_requested');
  expect(() => restoreLocalHistory(snapshot, history.filter((h) => h.path !== path))).toThrow('LOCAL_GIT_DRIFT');
  expect(() => buildLocalCheckpoint({ ...source, history: history.filter((h) => h.path !== path) })).toThrow('LOCAL_GIT_DRIFT');
  const wrong = { ...choice, branchHeadSha: 'e'.repeat(40) };
  const changed = history.map((h) => h.path === path ? historyEntry({ schemaVersion: 1, kind: 'piece_decision', ...wrong }) : h);
  expect(() => buildLocalCheckpoint({ ...source, history: changed, pieceDecisions: [wrong] })).toThrow('LOCAL_GIT_DRIFT');
});

it('recovers a matching historical v2 review recorded before failed checks required linked findings', async () => {
  const { archive, host, documentSha } = reviewFixture({
    verdict: 'changes_requested',
    criteriaChecks: [
      { index: 1, status: 'fail', evidence: 'The parser still buffers all rows.' },
      { index: 2, status: 'pass', evidence: 'No rows for an empty file.' },
    ],
    findings: [{ severity: 'high', path: 'src/parser.ts', summary: 'All rows retained.', suggestion: 'Yield each row.' }],
  });
  expect((await verifyLocalRecovery(host, archive)).runSha).toBe(documentSha);
});

it('can checkpoint an imported plan and verdict without rewriting package names as GitHub mentions', () => {
  const { archive, runId } = reviewFixture();
  const { store, input } = fixture();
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
  const { archive } = reviewFixture();
  const { snapshot } = archive;
  const history = archive.history.filter((item) => !item.path.includes('/reviews/'));
  const refs = snapshot.history.filter((item) => !item.path.includes('/reviews/'));
  const changed = { ...snapshot, history: refs, historyDigest: sha256Hex(JSON.stringify(refs)) };
  expect(() => restoreLocalHistory(changed, history)).toThrow('LOCAL_GIT_DRIFT');
  changed.reviewRounds[0]!.state = 'reviewing';
  expect(restoreLocalHistory(changed, history).reviews).toEqual([]);
});

it('does not transfer a merge receipt pointing at an ancestor that never included the reviewed result', async () => {
  const { archive, host, documentSha } = reviewFixture();
  const { snapshot, pull } = archive;
  const target = 'f'.repeat(40);
  const mergedSha = 'e'.repeat(40);
  Object.assign(pull!, { state: 'merged', reviewedHead: documentSha, reviewedBase: snapshot.baseSha, mergedSha });
  const branch = async (ref: string) => ref === 'main' ? { sha: target } : null;
  const compareAncestry = async (from: string, to: string) =>
    from === documentSha && to === mergedSha ? 'diverged' as const : host.compareAncestry(from, to);
  await expect(verifyLocalRecovery({ ...host, branch, compareAncestry }, archive)).rejects.toThrow('TAKEOVER_UNAVAILABLE');
  expect((await verifyLocalRecovery({ ...host, branch }, archive)).runSha).toBeNull();
});

it('requires completed pieces and a successful conflict check for the exact pair of tips before restoring readiness', async () => {
  const { archive, host, documentSha } = reviewFixture();
  const { snapshot, pull } = archive;
  snapshot.status.state = 'ready_for_review';
  Object.assign(pull!, { reviewedBase: snapshot.baseSha, reviewedHead: documentSha });
  const stage = { outcome: 'skipped' as const, attempts: 0, maxAttempts: 3, expectedBaseSha: snapshot.baseSha,
    expectedHeadSha: documentSha, startedAt: snapshot.createdAt, deadlineAt: snapshot.updatedAt,
    updatedAt: snapshot.updatedAt, problemCode: null };
  snapshot.conflictStage = stage;
  await expect(verifyLocalRecovery(host, archive)).rejects.toThrow('TAKEOVER_UNAVAILABLE');
  snapshot.pieces[0]!.state = 'ready';
  snapshot.pieces[1]!.state = 'skipped';
  snapshot.reviewRounds[0]!.state = 'concluded';
  expect((await verifyLocalRecovery(host, archive)).runSha).toBe(documentSha);
  for (const change of [{ outcome: 'failed' as const }, { expectedHeadSha: 'f'.repeat(40) },
    { expectedBaseSha: 'e'.repeat(40) }, { maxAttempts: 50 }]) {
    snapshot.conflictStage = { ...stage, ...change };
    await expect(verifyLocalRecovery(host, archive)).rejects.toThrow('TAKEOVER_UNAVAILABLE');
  }
});

it('revalidates imported work, budgets and every plan and review against committed files before transfer', async () => {
  const { archive, host, files, reviewPath, headSha } = reviewFixture();
  const { snapshot } = archive;
  expect(await verifyLocalRecovery(host, archive)).toMatchObject({ planRevision: 1, pendingEffects: 0 });
  const altered = [
    { ...snapshot, pieces: [] },
    { ...snapshot, pieces: snapshot.pieces.toReversed() },
    { ...snapshot, pieces: snapshot.pieces.map((p) => ({ ...p, dependsOn: [] })) },
    { ...snapshot, status: { ...snapshot.status, state: 'awaiting_approval' } },
    { ...snapshot, status: { ...snapshot.status, state: 'ready_for_review' } },
    { ...snapshot, status: { ...snapshot.status, pull: null } },
    { ...snapshot, config: { ...snapshot.config, conflictLimits: { timeoutMs: 100, maxAttempts: 20 } } },
  ];
  for (const changed of altered) {
    await expect(verifyLocalRecovery(host, { ...archive, snapshot: changed })).rejects.toThrow('TAKEOVER_UNAVAILABLE');
  }
  await expect(verifyLocalRecovery(host, { ...archive, pull: null })).rejects.toThrow('TAKEOVER_UNAVAILABLE');
  await expect(verifyLocalRecovery({ ...host, compareAncestry: async () => 'diverged' }, archive)).rejects.toThrow('TAKEOVER_UNAVAILABLE');
  await expect(verifyLocalRecovery({ ...host, compareAncestry: async (from, to) =>
    from === headSha ? 'diverged' : host.compareAncestry(from, to) }, archive)).rejects.toThrow('TAKEOVER_UNAVAILABLE');
  await expect(verifyLocalRecovery({ ...host, hasCommit: async (sha) => sha !== headSha }, archive)).rejects.toThrow('TAKEOVER_UNAVAILABLE');
  await expect(verifyLocalRecovery({ ...host, fileAt: async () => null }, archive)).rejects.toThrow('TAKEOVER_UNAVAILABLE');
  await expect(verifyLocalRecovery({ ...host, compare: async () => ({ complete: false, files: [] }) }, archive))
    .rejects.toThrow('TAKEOVER_UNAVAILABLE');
  for (const files of [[], [{ path: 'wrong.md', previousPath: null }], [{ path: reviewPath, previousPath: 'code.ts' }]]) {
    await expect(verifyLocalRecovery({ ...host, compare: async () => ({ complete: true, files }) }, archive))
      .rejects.toThrow('TAKEOVER_UNAVAILABLE');
  }
  files.set(reviewPath, '# No structured verdict');
  await expect(verifyLocalRecovery(host, archive)).rejects.toThrow('TAKEOVER_UNAVAILABLE');
});

it('requires proof of each interrupted external effect, never a generic claim of success', async () => {
  const { archive, host, runId, documentSha } = reviewFixture();
  const { snapshot } = archive;
  const pull = archive.pull!;
  const effect = { id: 'write', kind: 'merge_pull', state: 'in_flight', subject: `merge:1:${documentSha}:${snapshot.baseSha}:1`,
    pieceId: null, providerRef: null, problemCode: null, attempts: 1, reservedAt: snapshot.createdAt, updatedAt: snapshot.updatedAt };
  snapshot.effects = [effect];
  await expect(verifyLocalRecovery(host, archive)).rejects.toThrow('TAKEOVER_UNAVAILABLE');
  pull.reviewedHead = documentSha;
  pull.reviewedBase = snapshot.baseSha;
  pull.mergedSha = '5'.repeat(40);
  pull.state = 'merged';
  expect((await verifyLocalRecovery(host, archive)).pendingEffects).toBe(1);
  expect(snapshot.effects[0]).toMatchObject({ state: 'confirmed', providerRef: pull.mergedSha });
  snapshot.effects = [{ ...effect, state: 'confirmed', providerRef: 'wrong' }];
  await expect(verifyLocalRecovery(host, archive)).rejects.toThrow('TAKEOVER_UNAVAILABLE');
  const subject = `pull-body:1:${'f'.repeat(32)}`;
  snapshot.effects = [{ ...effect, subject, state: 'uncertain', providerRef: null, kind: 'update_pull_body' }];
  await expect(verifyLocalRecovery(host, archive)).rejects.toThrow('TAKEOVER_UNAVAILABLE');
  pull.body = marker(runId, subject);
  expect((await verifyLocalRecovery(host, archive)).pendingEffects).toBe(1);
  snapshot.effects = [{ ...effect, state: 'failed' }, { ...effect, state: 'uncertain', kind: 'create_session' }];
  await expect(verifyLocalRecovery(host, archive)).rejects.toThrow('TAKEOVER_UNAVAILABLE');
});
