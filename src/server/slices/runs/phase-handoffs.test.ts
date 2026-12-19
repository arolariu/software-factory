import type SQLite from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { openMigratedTestDb } from '../../core/persistence/test-db.test-helper.js';
import { createEffectsRunner } from './effects-runner.js';
import { defaultWorkMode } from './engine/reconcile.js';
import { createFakePorts, fakeBaseMainSha, seedRun } from './fake-ports.js';
import { canStartPiece, classifyFixCompletion, holdPieceDecision, holdScope, prepareScopeRecheck, recheckScope, verifyPlanHead } from './phase-handoffs.js';
import { readReviewEvidence } from './review-evidence.js';
import { actOnVerdict } from './review-tick.js';
import { reviewPath } from './instructions/document-contracts.js';
import type { VerdictV2 } from './instructions/verdict-v2.js';
import type { PhaseContext } from './phase.js';
import { createRunEffects } from './store/run-effects.js';
import { createRunStore } from './store/store.js';
import type { ScopeHold } from './types.js';

const databases: SQLite.Database[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

it('classifies only completed, consistent fix comparisons as changed or verified unchanged', () => {
  const startSha = '1'.repeat(40);
  const same = { completed: true, complete: true, startSha, resultSha: startSha, files: [] };
  const changed = { ...same, resultSha: '2'.repeat(40), files: [{ path: 'src/app.ts', previousPath: null }] };
  expect(classifyFixCompletion(same)).toBe('unchanged');
  expect(classifyFixCompletion(changed)).toBe('changed');
  for (const patch of [
    { resultSha: null }, { complete: false }, { completed: false }, { resultSha: changed.resultSha },
    { files: changed.files }, { resultSha: 'HEAD', startSha: 'HEAD' }, { ...changed, complete: false },
  ]) expect(classifyFixCompletion({ ...same, ...patch })).toBe('unverified');
});

function fixture() {
  const db = openMigratedTestDb();
  databases.push(db);
  const store = createRunStore(db);
  const ports = createFakePorts();
  const run = seedRun(db, store, { workMode: 'github_managed' });
  const effects = createRunEffects(db);
  const runner = createEffectsRunner({ store, effects, now: Date.now });
  const ctx = (): PhaseContext => ({
    run: store.run(run.id)!, ports, store, effects: runner, workMode: defaultWorkMode(),
    newId: () => 'held', signal: undefined, now: Date.now,
  });
  ports.state.files.set(fakeBaseMainSha, new Map());
  ports.copilot.openPull({ closes: 42, files: { 'docs/plans/issue-42/plan.md': 'initial' } });
  const pull = ports.state.pulls[0]!;
  pull.baseSha = fakeBaseMainSha;
  const start = pull.headSha;
  const id = run.id;
  store.setPull(id, { number: pull.number, url: pull.url, headSha: start });
  store.createPieces(id, { summary: 'Plan', pieces: [{
    id: 'a', title: 'Parser', scope: 'Parse rows', acceptanceChecks: ['Rows work'], dependsOn: [],
  }] });
  store.transition(id, ['planning'], 'working');
  store.updatePiece(id, 'a', { state: 'implementing' });
  const row = store.addSession({
    runId: id, role: 'implementer', pieceId: 'a', workMode: 'github_managed', sessionId: null,
    model: 'auto', reasoningEffort: null, headSha: start, pendingTurnId: 'mention:implement:a:1',
  });
  const hold: ScopeHold = {
    id: 'hold-1', pass: 'implement_piece', pieceId: 'a', attempt: null, sessionRowId: row.id,
    baseSha: fakeBaseMainSha, startSha: start, branchName: pull.headRef, pullNumber: pull.number,
    observedHeadSha: ports.copilot.commit(pull.number, { 'tests/extra.ts': 'caller' }),
    cause: 'PHASE_DIFF_INCOMPLETE', paths: [],
  };
  return { db, store, id, ctx, ports, pull, hold, start, effects };
}

async function decisionFixture() {
  const f = fixture();
  const { store, ports, id, hold, pull } = f;
  const code = hold.observedHeadSha;
  store.updateSession(hold.sessionRowId!, { active: false });
  store.updatePiece(id, 'a', { state: 'in_review', roundsUsed: 2 });
  const reviewer = store.addSession({
    runId: id, pieceId: 'a', role: 'reviewer', workMode: 'github_managed', sessionId: null,
    model: 'auto', reasoningEffort: null, headSha: code, pendingTurnId: 'mention:review:a:1',
  });
  store.addRound({ runId: id, pieceId: 'a', reviewerSession: reviewer.id, headSha: code });
  store.updateSession(reviewer.id, { active: false });
  const verdict: VerdictV2 = {
    schemaVersion: 2, pieceId: 'a', round: 1, headSha: code, verdict: 'changes_requested',
    criteriaChecks: [{ index: 1, status: 'fail', evidence: 'The first row is missing.' }],
    findings: [{ criterionIndex: 1, severity: 'high', summary: 'Skips first row', path: 'src/a.ts', suggestion: 'Start at zero.' }],
  };
  const head = ports.copilot.commit(pull.number, {
    [reviewPath(42, 'a', 1)]: `# Review\n\nChecked parser.\n\n\`\`\`json\n${JSON.stringify(verdict)}\n\`\`\``,
  });
  store.setPull(id, { number: pull.number, url: pull.url, headSha: head });
  store.updateRound(id, 'a', 1, { state: 'posted', verdict });
  ports.state.statuses.set(head, [{ context: 'private CI label', state: 'error', url: null }]);
  const phase = f.ctx();
  const piece = store.pieces(id)[0]!;
  const round = store.rounds(id, 'a')[0]!;
  const evidence = await readReviewEvidence(ports.github, phase.run, piece, round, null);
  if (evidence.kind !== 'current') throw new Error(evidence.reason);
  return { ...f, phase, piece, round, evidence, code, head };
}

it('commits a versioned piece decision, counts, and safe activity together, retaining the review and unknown start', async () => {
  const { db, id, store, phase, piece, round, evidence, code, head } = await decisionFixture();
  const published: string[] = [];
  store.setActivityBus({
    publish(event) {
      expect(db.inTransaction).toBe(false);
      expect(store.reviewControl(id, 'a')?.decision?.id).toBe('held');
      published.push(event.title);
    },
    notifyFinalized() {},
  });
  const apply = () => holdPieceDecision(phase, piece, round, evidence);
  expect(() => store.atomic(() => {
    apply();
    expect(store.run(id)?.attentionCode).toBe('PIECE_DECISION_REQUIRED');
    expect(published).toEqual([]);
    throw new Error('rollback');
  })).toThrow('rollback');
  expect(store.run(id)?.state).toBe('working');
  expect(store.reviewControl(id, 'a')).toBeNull();
  expect(store.pieces(id)[0]).toEqual(piece);
  expect(published).toEqual([]);

  apply();
  const restarted = createRunStore(db);
  const current = restarted.run(id)!;
  expect(current).toMatchObject({ state: 'needs_attention', attentionCode: 'PIECE_DECISION_REQUIRED', resumeState: 'working' });
  expect(restarted.reviewControl(id, 'a')).toEqual({
    version: 1, pieceStartSha: null, automaticClosed: true, ownerCycles: 0, lastUnchangedFixAttempt: null,
    decision: {
      id: 'held', disposition: 'pending', reason: 'fix_limit', ownershipEpoch: current.ownershipEpoch,
      reviewAttempt: 1, reviewedSha: code, branchHeadSha: head, evidenceDigest: evidence.digest,
      failingChecks: [{ name: 'private CI label', outcome: 'error', url: null }],
      nativeReview: null, guidance: null, claimedSessionId: null,
    },
  });
  expect(restarted.pieces(id)[0]).toMatchObject({
    state: 'in_review', blocker: null, openFindings: 2, roundsUsed: 2, checks: 'failed', checksTotal: 1, checksPassed: 0,
  });
  expect(restarted.rounds(id, 'a')[0]).toEqual(round);
  expect(restarted.pieceDecisions(id)).toEqual([]);
  expect(published.length).toBeGreaterThan(0);
  expect(JSON.stringify([published, current.attentionNote, restarted.activity(id, 10)]))
    .not.toMatch(/private CI label|Skips first row|Start at zero/);
  apply();
  expect(restarted.run(id)).toEqual(current);
});

it('cannot replace a newer review, phase hold, uncertain effect, stopped run or superseded ownership with a decision', async () => {
  const { store, id, phase, hold, piece, round, evidence, effects } = await decisionFixture();
  const apply = () => holdPieceDecision(phase, piece, round, evidence);
  holdPieceDecision({ ...phase, signal: AbortSignal.abort() }, piece, round, evidence);
  holdPieceDecision({ ...phase, run: { ...phase.run, ownershipEpoch: 2 } }, piece, round, evidence);
  holdPieceDecision(phase, piece, round, { ...evidence, reviewedSha: evidence.headSha });
  holdPieceDecision(phase, piece, round, { ...evidence, headSha: evidence.reviewedSha });
  holdPieceDecision(phase, piece, round, { ...evidence, checks: { ...evidence.checks, state: 'pending' } });
  expect(store.reviewControl(id, 'a')).toBeNull();
  const effect = effects.reserve({ runId: id, pieceId: 'a', kind: 'post_comment', subject: 'fix', generation: 1 });
  effects.begin(effect.id);
  apply();
  expect(store.reviewControl(id, 'a')).toBeNull();
  effects.confirm(effect.id, 'confirmed');
  store.setScopeHold(id, hold);
  apply();
  expect(store.reviewControl(id, 'a')).toBeNull();
  store.setScopeHold(id, null);
  store.updateRound(id, 'a', 1, { state: 'discarded' });
  apply();
  expect(store.reviewControl(id, 'a')).toBeNull();
  store.transition(id, ['working'], 'stopping');
  apply();
  expect(store.run(id)?.state).toBe('stopping');
});

it('rolls back the entire handoff when a competing writer wins the review-control update', async () => {
  const { id, store, phase, piece, round, evidence } = await decisionFixture();
  const before = store.activity(id, 10);
  vi.spyOn(store, 'saveReviewControl').mockReturnValueOnce(false);
  expect(() => store.atomic(() => {
    store.addActivity(id, 'note', 'Preparing decision', 'a');
    holdPieceDecision(phase, piece, round, evidence);
  })).toThrow('RUN_STATE_CHANGED');
  expect(store.activity(id, 10)).toEqual(before);
  expect(store.pieces(id)[0]).toEqual(piece);
  expect(store.run(id)?.state).toBe('working');
});

it.each(['blocked', 'clean'] as const)('only a new review can resolve a prior claimed cycle (%s)', async (outcome) => {
  const { store, id, phase, ctx, ports, pull, piece, round, evidence, head } = await decisionFixture();
  holdPieceDecision(phase, piece, round, evidence);
  const closed = store.reviewControl(id, 'a')!;
  const prior = closed.decision!;
  store.transition(id, ['needs_attention'], 'working', { attentionCode: null, attentionNote: null });
  const session = { runId: id, pieceId: 'a', workMode: 'github_managed' as const, sessionId: null,
    model: 'auto', reasoningEffort: null, pendingTurnId: null };
  const fix = store.addSession({ ...session, role: 'implementer', headSha: head });
  const claimed = {
    ...closed, version: 2, ownerCycles: 1,
    decision: { ...prior, disposition: 'claimed' as const, claimedSessionId: fix.id, guidance: 'Check all rows.' },
  };
  expect(store.saveReviewControl(id, 'a', 1, claimed)).toBe(true);
  const recorded = store.pieces(id)[0]!;
  holdPieceDecision(ctx(), recorded, round, evidence);
  await actOnVerdict(ctx(), recorded, round, pull);
  expect(store.reviewControl(id, 'a')).toEqual(claimed);
  store.updateSession(fix.id, { active: false });
  store.updateRound(id, 'a', 1, { state: 'followed_up' });
  const code = ports.copilot.commit(pull.number, { 'src/a.ts': 'fix' });
  const reviewer = store.addSession({ ...session, role: 'reviewer', headSha: code });
  store.addRound({ runId: id, pieceId: 'a', reviewerSession: reviewer.id, headSha: code });
  store.updateSession(reviewer.id, { active: false });
  const verdict: VerdictV2 = {
    schemaVersion: 2, pieceId: 'a', round: 2, headSha: code, verdict: 'approve', findings: [],
    criteriaChecks: [{ index: 1, status: 'pass', evidence: 'Verified the row count.' }],
  };
  const branch = ports.copilot.commit(pull.number, {
    [reviewPath(42, 'a', 2)]: `# Review\n\nChecked parser.\n\n\`\`\`json\n${JSON.stringify(verdict)}\n\`\`\``,
  });
  store.setPull(id, { number: pull.number, url: pull.url, headSha: branch });
  store.updateRound(id, 'a', 2, { state: 'posted', verdict });
  if (outcome === 'blocked') ports.state.statuses.set(branch, [{ context: 'ci', state: 'failure', url: null }]);
  if (outcome === 'clean') {
    vi.spyOn(store, 'saveReviewControl').mockReturnValueOnce(false);
    await expect(actOnVerdict(ctx(), recorded, store.rounds(id, 'a')[1]!, pull)).rejects.toMatchObject({ code: 'RUN_STATE_CHANGED' });
    expect(store.pieces(id)[0]?.state).toBe('in_review');
    expect(store.rounds(id, 'a')[1]?.state).toBe('posted');
  }
  await actOnVerdict({ ...ctx(), newId: () => 'fresh' }, recorded, store.rounds(id, 'a')[1]!, pull);
  const result = store.reviewControl(id, 'a')!;
  expect(result).toMatchObject({ version: 3, ownerCycles: 1, automaticClosed: true });
  if (outcome === 'clean') {
    expect(result.decision).toBeNull();
    expect(store.pieces(id)[0]).toMatchObject({ state: 'ready', openFindings: 0 });
  } else {
    expect(result.decision).toMatchObject({
      id: 'fresh', disposition: 'pending', reason: 'owner_cycle', guidance: null, claimedSessionId: null,
      reviewAttempt: 2, reviewedSha: code, branchHeadSha: branch, failingChecks: [{ name: 'ci' }],
    });
    expect(store.pieces(id)[0]).toMatchObject({ state: 'in_review', roundsUsed: 2, openFindings: 1 });
  }
});

it('requires a complete PR listing, the original base and the same repository and head after reads', async () => {
  const { ports, pull, ctx } = fixture();
  const verify = (base: string | null = fakeBaseMainSha) => verifyPlanHead(ports.github, { ...ctx().run, pull }, { ...pull }, base);
  pull.complete = false;
  expect(await verify()).toEqual({ kind: 'incomplete' });
  pull.complete = true;
  expect(await verify(null)).toEqual({ kind: 'incomplete' });
  expect(await verify()).toMatchObject({ kind: 'outside', paths: ['tests/extra.ts'] });
  pull.files = [{ path: 'docs/plans/issue-42/plan.md', previousPath: 'old-file.ts' }];
  expect(await verify()).toMatchObject({ kind: 'outside', paths: expect.arrayContaining(['old-file.ts']) });
  pull.headRepoId = 'other-repository';
  expect(await verify()).toEqual({ kind: 'incomplete' });
});

it('preserves the original hold and rejects missing anchors, moved heads, and a later hold created during inspection', async () => {
  const { store, id, ctx, hold, ports, pull } = fixture();
  holdScope(ctx(), hold);
  holdScope(ctx(), { ...hold, id: 'replacement', startSha: pull.headSha });
  expect(store.scopeHold(id)).toEqual(hold);
  const read = ports.github.compare;
  vi.spyOn(ports.github, 'compare').mockImplementationOnce(async (a, b) => {
    const result = await read(a, b);
    ports.copilot.commit(pull.number, { 'src/moved.ts': 'late change' });
    return result;
  });
  await recheckScope(ctx(), hold);
  expect(store.scopeHold(id)?.cause).toBe('PHASE_DIFF_INCOMPLETE');
  const missing = { ...hold, startSha: null };
  store.setScopeHold(id, missing);
  await recheckScope(ctx(), missing);
  expect(store.scopeHold(id)?.startSha).toBeNull();
  expect(store.run(id)?.state).toBe('needs_attention');
});

it('does not revive a branch already held for missing evidence when ownership or an effect is in question', async () => {
  const f = fixture();
  f.store.updateSession(f.hold.sessionRowId!, { active: false });
  holdScope(f.ctx(), f.hold);
  const phase = f.ctx();
  await recheckScope({ ...phase, run: { ...phase.run, ownershipEpoch: phase.run.ownershipEpoch + 1 } }, f.hold);
  f.store.updatePiece(f.id, 'a', { blocker: 'effect_uncertain' });
  await recheckScope(phase, f.hold);
  expect(f.ports.calls).toHaveLength(0);
  expect(f.store.scopeHold(f.id)).toEqual(f.hold);
});

it('atomically retires the offending session and refuses stale, interrupted or superseded rechecks', async () => {
  const { store, id, ctx, ports, hold, pull } = fixture();
  expect(() => store.atomic(() => {
    holdScope(ctx(), hold);
    throw new Error('rollback');
  })).toThrow('rollback');
  expect(store.scopeHold(id)).toBeNull();
  expect(store.activeSession(id, 'implementer', 'a')).toBeDefined();
  expect(store.run(id)?.state).toBe('working');
  holdScope(ctx(), hold);
  expect(store.activeSession(id, 'implementer', 'a')).toBeUndefined();
  const stale = ctx();
  await recheckScope(stale, { ...hold, id: 'stale' });
  expect(ports.calls).toHaveLength(0);
  const compare = ports.github.compare;
  vi.spyOn(ports.github, 'compare').mockImplementationOnce(async (base, head) => {
    store.transition(id, ['needs_attention'], 'stopping');
    return compare(base, head);
  });
  await recheckScope(stale, hold);
  expect(store.run(id)?.state).toBe('stopping');
  expect(store.scopeHold(id)).toEqual(hold);
  holdScope(stale, { ...hold, observedHeadSha: pull.headSha });
  expect(store.run(id)?.state).toBe('stopping');
});

it('discards a posted verdict in the same transaction as its scope hold even after the reviewer retired', () => {
  const { store, id, ctx, hold, start } = fixture();
  store.updateSession(hold.sessionRowId!, { active: false });
  store.updatePiece(id, 'a', { state: 'in_review', roundsUsed: 2 });
  const reviewer = store.addSession({
    runId: id, role: 'reviewer', pieceId: 'a', workMode: 'github_managed', sessionId: null,
    model: 'auto', reasoningEffort: null, headSha: start, pendingTurnId: 'mention:review:a:1',
  });
  const { attempt } = store.addRound({ runId: id, pieceId: 'a', reviewerSession: reviewer.id, headSha: start });
  store.updateSession(reviewer.id, { active: false });
  store.updateRound(id, 'a', attempt, { state: 'posted', verdict: { verdict: 'approve', findings: [] } });
  const retargeted = { ...hold, attempt, sessionRowId: null };
  expect(() => store.atomic(() => {
    holdScope(ctx(), retargeted);
    expect(store.rounds(id, 'a')[0]?.state).toBe('discarded');
    throw new Error('rollback');
  })).toThrow('rollback');
  expect(store.scopeHold(id)).toBeNull();
  expect(store.rounds(id, 'a')[0]?.state).toBe('posted');
  holdScope(ctx(), retargeted);
  expect(store.rounds(id, 'a')[0]).toMatchObject({ state: 'discarded', verdict: { verdict: 'approve' } });
  expect(store.pieces(id)[0]?.roundsUsed).toBe(2);
});

it('rechecks the saved start, not the passed-in replacement or the offending head; never reuses an implementation', async () => {
  const { store, id, ctx, ports, hold, pull } = fixture();
  holdScope(ctx(), hold);
  const moved = ports.copilot.commit(pull.number, { 'docs/plans/issue-42/adr.md': 'changed' });
  await recheckScope(ctx(), { ...hold, startSha: moved });
  expect(store.run(id)?.state).toBe('needs_attention');
  await recheckScope(ctx(), store.scopeHold(id)!);
  expect(store.scopeHold(id)).toMatchObject({ paths: ['docs/plans/issue-42/adr.md'], startSha: hold.startSha });
  const fixed = ports.copilot.commit(pull.number, { 'docs/plans/issue-42/adr.md': null });
  await recheckScope(ctx(), store.scopeHold(id)!);
  expect(store.scopeHold(id)).toBeNull();
  expect(store.run(id)).toMatchObject({ state: 'working', pull: { headSha: fixed } });
  expect(store.pieces(id)[0]).toMatchObject({ state: 'in_review', roundsUsed: 0 });
  expect(ports.state.comments).toHaveLength(0);
});

it('does not release an already restored review hold whose start would hide the offending edit', async () => {
  const { store, id, ctx, ports, hold, pull, round, code } = await decisionFixture();
  const offending = ports.copilot.commit(pull.number, { 'src/other.ts': 'outside review' });
  const restored: ScopeHold = {
    ...hold, pass: 'review_piece', sessionRowId: round.reviewerSession, attempt: round.attempt,
    startSha: offending, observedHeadSha: offending, cause: 'PHASE_SCOPE_INVALID',
  };
  holdScope(ctx(), restored);
  await recheckScope(ctx(), restored);
  expect(store.scopeHold(id)).not.toBeNull();
  expect(store.run(id)?.state).toBe('needs_attention');
  const corrected = { ...restored, startSha: code };
  store.setScopeHold(id, corrected);
  await recheckScope(ctx(), corrected);
  expect(store.scopeHold(id)?.paths).toEqual(['src/other.ts']);
  ports.copilot.commit(pull.number, { 'src/other.ts': null });
  await recheckScope(ctx(), store.scopeHold(id)!);
  expect(store.scopeHold(id)).toBeNull();
});

it('binds a failed review retry hold to the original code, not the failed document', async () => {
  const { store, id, ctx, ports, piece, pull, round, code } = await decisionFixture();
  store.updateRound(id, 'a', round.attempt, { state: 'failed', verdict: null });
  ports.copilot.commit(pull.number, { 'src/other.ts': 'outside review' });
  expect(await canStartPiece(ctx(), piece, pull)).toBe(false);
  expect(store.scopeHold(id)).toMatchObject({ pass: 'review_piece', startSha: code });
});

it('records a discarded review link only with a verified correction and an intact native origin', async () => {
  const { store, id, ctx, ports, hold, pull, head, round } = await decisionFixture();
  store.updateRound(id, 'a', 1, {
    state: 'concluded', apiReviewStatus: 'completed', apiReviewHeadSha: head, apiReviewProviderRef: 'original',
    apiReviewReason: `FEEDBACK_${'c'.repeat(64)}`, apiReviewFindingCount: 1,
  });
  store.saveReviewControl(id, 'a', null, {
    version: 1, pieceStartSha: null, automaticClosed: true, ownerCycles: 0, lastUnchangedFixAttempt: 1, decision: null,
  });
  const reviewer = store.addSession({
    runId: id, role: 'reviewer', pieceId: 'a', workMode: 'github_managed', sessionId: null,
    model: 'auto', reasoningEffort: null, headSha: head, pendingTurnId: 'mention:review:a:2',
  });
  const { attempt } = store.addRound({ runId: id, pieceId: 'a', reviewerSession: reviewer.id, headSha: head });
  const offending = ports.copilot.commit(pull.number, { 'src/other.ts': 'outside review' });
  holdScope(ctx(), { ...hold, pass: 'review_piece', attempt, startSha: head, sessionRowId: reviewer.id,
    observedHeadSha: offending, cause: 'PHASE_SCOPE_INVALID' });
  const recheck = () => recheckScope(ctx(), store.scopeHold(id)!);
  await recheck();
  expect(store.rounds(id, 'a')[1]).toMatchObject({ state: 'discarded', followUpRef: null });
  const corrected = ports.copilot.commit(pull.number, { 'src/other.ts': null });
  store.updateRound(id, 'a', 1, { apiReviewHeadSha: fakeBaseMainSha });
  await recheck();
  expect(store.run(id)?.state).toBe('needs_attention');
  expect(store.rounds(id, 'a')[1]?.followUpRef).toBeNull();
  store.updateRound(id, 'a', 1, { apiReviewHeadSha: head });
  const apply = await prepareScopeRecheck(ctx(), store.scopeHold(id)!);
  expect(() => store.atomic(() => {
    apply();
    throw new Error('rollback');
  })).toThrow('rollback');
  expect(store.run(id)?.pull?.headSha).toBe(head);
  expect(store.rounds(id, 'a')[1]?.followUpRef).toBeNull();
  await recheck();
  expect(store.run(id)).toMatchObject({ state: 'working', pull: { headSha: corrected } });
  expect(store.rounds(id, 'a')[0]).toMatchObject({ verdict: round.verdict, apiReviewProviderRef: 'original' });
  expect(store.rounds(id, 'a')[1]).toMatchObject({
    state: 'discarded', verdict: null, apiReviewStatus: null, followUpRef: `unchanged:${head}:${corrected}`,
  });
});

it.each(['empty', 'implementation'] as const)(
  'settles native evidence on a verified between-turn correction (%s)', async (change) => {
    const { store, id, ctx, ports, piece, pull, head } = await decisionFixture();
    store.updateRound(id, 'a', 1, {
      state: 'concluded', apiReviewStatus: 'completed', apiReviewHeadSha: head, apiReviewProviderRef: 'original',
      apiReviewReason: `FEEDBACK_${'c'.repeat(64)}`, apiReviewFindingCount: 1,
    });
    store.saveReviewControl(id, 'a', null, {
      version: 1, pieceStartSha: null, automaticClosed: true, ownerCycles: 0, lastUnchangedFixAttempt: 1, decision: null,
    });
    const protectedPath = 'docs/plans/issue-42/adr.md';
    const intermediate = ports.copilot.commit(pull.number, { 'src/a.ts': 'transient edit' });
    ports.copilot.commit(pull.number, { [protectedPath]: 'outside implementation' });
    expect(await canStartPiece(ctx(), piece, pull)).toBe(false);
    const corrected = ports.copilot.commit(pull.number, {
      [protectedPath]: null, 'src/a.ts': change === 'implementation' ? 'new implementation' : null,
    });
    const hold = store.scopeHold(id)!;
    store.setScopeHold(id, { ...hold, startSha: intermediate });
    await recheckScope(ctx(), store.scopeHold(id)!);
    expect(store.run(id)).toMatchObject({ state: 'needs_attention', pull: { headSha: head } });
    expect(store.reviewControl(id, 'a')?.lastUnchangedFixAttempt).toBe(1);
    store.setScopeHold(id, hold);
    await recheckScope(ctx(), hold);
    expect(store.run(id)).toMatchObject({ state: 'working', pull: { headSha: corrected } });
    expect(store.reviewControl(id, 'a')).toMatchObject({
      automaticClosed: true, lastUnchangedFixAttempt: change === 'empty' ? 1 : null,
    });
    expect(store.rounds(id, 'a')[0]).toMatchObject({
      apiReviewHeadSha: head, followUpRef: change === 'empty' ? `unchanged:${head}:${corrected}` : null,
    });
  },
);

it('does not spend a scope recheck on unsettled effects or let a delayed receipt supersede a hold', async () => {
  const { store, id, ctx, effects, hold, ports } = fixture();
  holdScope(ctx(), hold);
  const effect = effects.reserve({ runId: id, pieceId: 'a', kind: 'push_branch', subject: 'unresolved', generation: 1 });
  effects.begin(effect.id);
  await recheckScope(ctx(), hold);
  expect(store.scopeHold(id)).toEqual(hold);
  expect(ports.calls).toHaveLength(0);
  effects.uncertain(effect.id, 'PROVIDER_ERROR');
  await recheckScope(ctx(), hold);
  expect(store.scopeHold(id)).toEqual(hold);
  effects.confirm(effect.id, hold.observedHeadSha);
  const apply = await prepareScopeRecheck(ctx(), hold);
  store.setScopeHold(id, { ...hold, id: 'new' });
  expect(store.atomic(apply)).toBe(false);
  expect(store.scopeHold(id)?.id).toBe('new');
});

it('holds an empty implementation even after all offending changes are reverted', async () => {
  const { store, id, ctx, ports, hold, pull } = fixture();
  holdScope(ctx(), hold);
  ports.copilot.commit(pull.number, { 'tests/extra.ts': null });
  await recheckScope(ctx(), hold);
  expect(store.run(id)).toMatchObject({ state: 'needs_attention', attentionCode: 'PHASE_SCOPE_INVALID' });
  expect(store.pieces(id)[0]?.state).toBe('implementing');
});

it('requires the reviewed tree on final recheck when no remaining piece can review new code', async () => {
  const { store, id, ctx, ports, hold, pull } = fixture();
  store.updateSession(hold.sessionRowId!, { active: false });
  store.updatePiece(id, 'a', { state: 'ready' });
  const final: ScopeHold = { ...hold, pass: 'resolve_conflicts', pieceId: null, sessionRowId: null };
  holdScope(ctx(), final);
  await recheckScope(ctx(), final);
  expect(store.run(id)?.state).toBe('needs_attention');
  const restored = ports.copilot.commit(pull.number, { 'tests/extra.ts': null });
  await recheckScope(ctx(), store.scopeHold(id)!);
  expect(store.run(id)).toMatchObject({ state: 'working', pull: { headSha: restored } });
  expect(store.pieces(id)[0]?.state).toBe('ready');
});

it('filters unsafe path evidence and bounds the number of paths without skipping the actual comparison', async () => {
  const { store, id, ctx, hold, ports, pull } = fixture();
  const paths = Array.from({ length: 25 }, (_, i) => `docs/changed-${i}.md`);
  holdScope(ctx(), { ...hold, paths: ['../path', 'x'.repeat(301), '\n', ...paths] });
  expect(store.scopeHold(id)?.paths).toEqual(paths.slice(0, 20));
  ports.copilot.commit(pull.number, { '.github/workflows/test.yml': 'changed' });
  await recheckScope(ctx(), store.scopeHold(id)!);
  expect(store.scopeHold(id)?.paths).toEqual(['.github/workflows/test.yml']);
  expect(store.run(id)?.state).toBe('needs_attention');
});

it('rechecks an evidence-only branch without approving a workflow or launching any pass', async () => {
  for (const valid of [true, false]) {
    const { store, id, ctx, hold, ports, pull } = fixture();
    pull.labels = ['frontend'];
    pull.files.push({ path: 'src/web/App.svelte', previousPath: null });
    if (valid) pull.body = '## Before and after\n![Before: old](https://example.test/old.png)\n![After: new](https://example.test/new.png)';
    const visual: ScopeHold = { ...hold, pass: 'fix_visual_evidence', sessionRowId: null, pieceId: null };
    holdScope(ctx(), visual);
    await recheckScope(ctx(), visual);
    expect(store.run(id)?.state).toBe('needs_attention');
    ports.copilot.commit(pull.number, { 'tests/extra.ts': null });
    await recheckScope(ctx(), store.scopeHold(id)!);
    expect(store.scopeHold(id)).toBeNull();
    expect(store.run(id)?.state).toBe(valid ? 'working' : 'needs_attention');
    expect(store.run(id)?.attentionCode).toBe(valid ? null : 'VISUAL_EVIDENCE_INVALID');
    expect(ports.calls).not.toContain('github.approveWorkflowRun');
    expect(ports.state.comments).toHaveLength(0);
  }
});

it('leaves uncertain publication and missing, replaced or diverged branches unapproved', async () => {
  const { store, id, ctx, ports, hold, pull } = fixture();
  holdScope(ctx(), hold);
  const branch = pull.headRef;
  pull.headRef = 'other';
  await recheckScope(ctx(), hold);
  expect(store.scopeHold(id)).not.toBeNull();
  pull.headRef = branch;
  ports.state.ancestry.delete(pull.headSha);
  await recheckScope(ctx(), store.scopeHold(id)!);
  expect(store.scopeHold(id)).not.toBeNull();
  store.block(id, 'needs_recovery', 'EFFECT_UNCERTAIN');
  ports.state.ancestry.set(pull.headSha, new Set([hold.startSha!]));
  await recheckScope(ctx(), store.scopeHold(id)!);
  expect(store.run(id)).toMatchObject({ state: 'needs_recovery', attentionCode: 'EFFECT_UNCERTAIN' });
});
