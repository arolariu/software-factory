import type SQLite from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { openMigratedTestDb } from '../../core/persistence/test-db.test-helper.js';
import { createEffectsRunner } from './effects-runner.js';
import { defaultWorkMode } from './engine/reconcile.js';
import { createFakePorts, fakeBaseMainSha, seedRun } from './fake-ports.js';
import { holdScope, prepareScopeRecheck, recheckScope, verifyPlanHead } from './phase-handoffs.js';
import type { PhaseContext } from './phase.js';
import { createRunEffects } from './store/run-effects.js';
import { createRunStore } from './store/store.js';
import type { ScopeHold } from './types.js';

const databases: SQLite.Database[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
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

it('requires a complete PR listing, the original base and the same repository and head after reads', async () => {
  const { ports, pull, ctx } = fixture();
  const verify = () => verifyPlanHead(ports.github, { ...ctx().run, pull }, { ...pull });
  pull.complete = false;
  expect(await verify()).toEqual({ kind: 'incomplete' });
  pull.complete = true;
  delete pull.baseSha;
  expect(await verify()).toEqual({ kind: 'incomplete' });
  pull.baseSha = fakeBaseMainSha;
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
