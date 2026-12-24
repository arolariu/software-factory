import type SQLite from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Value from 'typebox/value';
import { openMigratedTestDb } from '../../core/persistence/test-db.test-helper.js';
import * as logger from '../../core/telemetry/logger.js';
import { MAX_STORED_DOCUMENT_CHARS } from './constants.js';
import { seedRun } from './fake-ports.test-helper.js';
import { planDocumentV2Schema, planV2Example } from './instructions/plan-v2.js';
import {
  fillPlan, upgradePlan, upgradeStoredRuns, upgradeVerdict, type LegacyPlan, type LegacyVerdict,
  type PublishedPlan,
} from './legacy-upgrade.js';
import { pieceInstructionContext } from './piece-context.js';
import { sanitizePlan } from './snapshot-codec.js';
import { createRunStore, type NewRun } from './store/store.js';
import type { Plan, RunAttentionCode, Verdict } from './types.js';

const headSha = 'a'.repeat(40);
const v1Plan: LegacyPlan = {
  summary: 'Stream rows, then page results.',
  pieces: [
    {
      id: 'stream-rows', title: 'Stream rows from the parser', scope: 'Yield one row at a time.',
      acceptanceChecks: Array.from({ length: 8 }, (_, i) => `Check ${i + 1}`), dependsOn: [],
    },
    {
      id: 'show-banner', title: 'Show a toast banner in the UI', scope: 'Add a notification button to the Settings panel.',
      acceptanceChecks: ['The toast appears'], dependsOn: ['stream-rows'],
    },
  ],
};
// Every text at the longest v1 allowed. JSON stores each quote as two characters, so quotes make it larger still.
const largestV1Plan = ({ summary = '', check = '' } = {}): LegacyPlan => ({
  summary: summary.padEnd(4_000, 's'),
  pieces: Array.from({ length: 6 }, (_, i) => ({
    id: i === 0 ? 'stream-rows' : `piece-${i}`.padEnd(32, 'x'), title: 't'.repeat(120), scope: 'o'.repeat(2_000),
    acceptanceChecks: Array.from({ length: 8 }, (_check, j) => `${j}${check}`.padEnd(300, 'c')),
    dependsOn: i === 0 ? [] : ['stream-rows'],
  })),
});
const largeV1Plans = [
  { size: 'the largest plain v1 plan', v1: largestV1Plan(), goalChars: 1_000 },
  { size: 'a v1 plan that needs a shorter goal too', v1: largestV1Plan({ summary: '"'.repeat(4_000) }), goalChars: 200 },
];
const tooLargeV1Plan = largestV1Plan({ summary: '"'.repeat(4_000), check: '"'.repeat(70) });
const v1Verdict: LegacyVerdict = {
  verdict: 'changes_requested',
  findings: [{ severity: 'high', path: 'src/rows.ts', line: 4, summary: 'Rows are buffered.', suggestion: 'Yield them.' }],
};

describe('upgradePlan', () => {
  it('turns an approved v1 plan into a strict v2 plan without adding restrictions', () => {
    const plan = upgradePlan(v1Plan, 42)!;
    expect(Value.Check(planDocumentV2Schema, plan)).toBe(true);
    expect(plan).toMatchObject({
      schemaVersion: 2, issueNumber: 42, summary: v1Plan.summary, goal: v1Plan.summary, constraints: [],
      nonGoals: ['Anything outside the approved pieces.'],
      risks: [{ risk: 'The original plan did not record risks.', mitigation: 'Check each piece against its acceptance checks.' }],
    });
    expect(plan.pieces[0]).toEqual({
      ...v1Plan.pieces[0], targetPaths: ['**'], verification: v1Plan.pieces[0]!.acceptanceChecks.slice(0, 6),
      visualEvidenceRequired: false,
    });
    expect(plan.pieces[1]!.visualEvidenceRequired).toBe(true);
    expect(upgradePlan(plan, 42)).toEqual(plan);
  });

  it('uses the first 1,000 characters of a long summary as the goal', () => {
    const summary = 'Stream. '.repeat(400);
    expect(upgradePlan({ ...v1Plan, summary }, 42)?.goal).toBe(summary.slice(0, 1_000));
  });

  it.each(largeV1Plans)('shortens only the copied text to fit $size', ({ v1, goalChars }) => {
    const plan = upgradePlan(v1, 42)!;
    expect(plan).toMatchObject({ ...v1, goal: v1.summary.slice(0, goalChars) });
    expect(plan.pieces.map(({ verification }) => verification)).toEqual(v1.pieces.map((piece) => [piece.acceptanceChecks[0]]));
    expect(Value.Check(planDocumentV2Schema, plan)).toBe(true);
    expect(JSON.stringify(plan).length).toBeLessThanOrEqual(MAX_STORED_DOCUMENT_CHARS);
    expect(fillPlan(v1, 42)).toEqual(plan);
  });

  it('repeats only checks that stay within their limit after another installation neutralizes them', () => {
    const tooLong = `@${'c'.repeat(299)}`;
    const emoji = '\u{1F680}'.repeat(300);
    const pieces = [[tooLong, 'Short @one', emoji], [tooLong]].map((acceptanceChecks, i) => ({ ...v1Plan.pieces[i]!, acceptanceChecks }));
    const plan = upgradePlan({ ...v1Plan, pieces }, 42)!;
    expect(plan).toMatchObject({ pieces });
    expect(plan.pieces.map(({ verification }) => verification)).toEqual([['Short @one', emoji], [`@\u200b${'c'.repeat(298)}`]]);
  });

  it('chooses a form that still fits after another installation neutralizes it, unless even the v1 plan does not', () => {
    const crowded = { ...largestV1Plan({ check: '"'.repeat(60) }), summary: '@"'.repeat(1_333) };
    const plan = upgradePlan(crowded, 42)!;
    expect(plan).toMatchObject({ ...crowded, goal: '@\u200b"'.repeat(66) + '@\u200b' });
    expect(JSON.stringify(sanitizePlan(plan)).length).toBeLessThanOrEqual(MAX_STORED_DOCUMENT_CHARS);
    expect(Value.Check(planDocumentV2Schema, sanitizePlan(plan))).toBe(true);

    // The other installation can read this v1 plan, but none of its upgraded forms.
    expect(upgradePlan(largestV1Plan({ summary: '@'.repeat(4_000), check: '"'.repeat(40) }), 42)).toBeNull();
    // It cannot read this one in any format, so the run may at least continue here.
    const unreadable = largestV1Plan({ summary: '@'.repeat(4_000), check: '@'.repeat(100) });
    expect(JSON.stringify(sanitizePlan(unreadable)).length).toBeGreaterThan(MAX_STORED_DOCUMENT_CHARS);
    expect(upgradePlan(unreadable, 42)).toMatchObject({ ...unreadable, goal: '@\u200b'.repeat(500) });
  });

  it.each([
    { problem: 'a missing piece list', plan: { summary: 'broken' } },
    { problem: 'an unknown key', plan: { ...v1Plan, extra: true } },
    { problem: 'a blank summary', plan: { ...v1Plan, summary: '   ' } },
    { problem: 'a missing v2 field', plan: { ...planV2Example(42), goal: undefined } },
    { problem: 'nothing at all', plan: null },
  ])('does not guess at a plan with $problem', ({ plan }) => {
    expect(upgradePlan(plan, 42)).toBeNull();
  });
});

describe('fillPlan', () => {
  it('fills only what a shortened v2 plan omits, and never makes it executable', () => {
    const { goal: _goal, risks: _risks, ...rest } = planV2Example(7);
    const { targetPaths: _paths, ...piece } = rest.pieces[0]!;
    const filled = fillPlan({ ...rest, summary: '', pieces: [{ ...piece, acceptanceChecks: [] }] }, 42);
    expect(filled).toEqual({
      ...rest, issueNumber: 42, summary: '', goal: '',
      risks: [{ risk: 'The original plan did not record risks.', mitigation: 'Check each piece against its acceptance checks.' }],
      pieces: [{ ...piece, acceptanceChecks: [], targetPaths: [] }],
    });
    expect(fillPlan(filled, 42)).toEqual(filled);
    expect(upgradePlan(filled, 42)).toBeNull();

    // Even if every acceptance check was kept.
    const { targetPaths: _targets, verification: _steps, ...kept } = rest.pieces[0]!;
    const withChecks = fillPlan({ ...rest, pieces: [kept] }, 42);
    expect(withChecks.pieces[0]).toMatchObject({ targetPaths: [], verification: kept.acceptanceChecks });
    expect(upgradePlan(withChecks, 42)).toBeNull();
  });

  type Fields = Record<string, unknown>;
  const without = (key: string, { [key]: _omitted, ...rest }: Fields) => rest;
  const complete = planV2Example(42);
  const lastPieceWithout = (key: string) =>
    ({ ...complete, pieces: [complete.pieces[0]!, without(key, { ...complete.pieces[1]! })] });

  it.each([
    ...['schemaVersion', 'goal', 'nonGoals', 'constraints', 'risks'].map((missing) => ({ missing, plan: without(missing, { ...complete }) })),
    ...['targetPaths', 'verification', 'visualEvidenceRequired'].map((missing) =>
      ({ missing: `${missing} of one piece`, plan: lastPieceWithout(missing) })),
  ])('never makes a v2 plan executable that lacks only $missing', ({ plan }) => {
    const filled = fillPlan(plan as PublishedPlan, 42);
    expect(filled).toMatchObject({
      ...plan, pieces: (plan['pieces'] as Fields[]).map((piece) => ({ ...piece, targetPaths: [] })),
    });
    expect(Value.Check(planDocumentV2Schema, filled)).toBe(false);

    const { store, oldRun } = fixture();
    const id = oldRun({}, filled);
    expect(pieceInstructionContext({ run: store.run(id)!, store }, store.pieces(id)[0]!)).toBeNull();
  });

  it('returns a complete v2 plan unchanged', () => {
    expect(fillPlan(complete, 7)).toBe(complete);
  });

  it('keeps every field of a complete v2 plan that breaks a limit', () => {
    const tooLong = { ...complete, goal: 'g'.repeat(1_001) };
    expect(fillPlan(tooLong, 42)).toEqual(tooLong);
  });

  it('keeps a shortened v1 plan executable only while it has acceptance checks', () => {
    const clipped = { ...v1Plan, pieces: v1Plan.pieces.map((piece) => ({ ...piece, scope: piece.scope.slice(0, 10) })) };
    expect(fillPlan(clipped, 42)).toEqual(upgradePlan(clipped, 42));
    const unchecked = { ...v1Plan, pieces: v1Plan.pieces.map((piece) => ({ ...piece, acceptanceChecks: [] })) };
    expect(upgradePlan(fillPlan(unchecked, 42), 42)).toBeNull();
  });

  it('keeps a plan as it is when the filled version would be too large to store', () => {
    const plan = { summary: 's'.repeat(39_500), pieces: [] };
    expect(fillPlan(plan, 42)).toBe(plan);
  });
});

describe('upgradeVerdict', () => {
  it('does not invent review results', () => {
    expect(upgradeVerdict({ verdict: 'approve', findings: [] }, { pieceId: 'one', round: 2, headSha }))
      .toEqual({ schemaVersion: 2, pieceId: 'one', round: 2, headSha, verdict: 'approve', criteriaChecks: [], findings: [] });
  });

  it('keeps everything a current verdict already records', () => {
    const verdict: Verdict = {
      schemaVersion: 2, pieceId: 'one', round: 1, headSha, verdict: 'approve', findings: [],
      criteriaChecks: [{ index: 1, status: 'pass', evidence: 'The tests pass.' }],
    };
    expect(upgradeVerdict(verdict, { pieceId: 'two', round: 9, headSha: 'b'.repeat(40) })).toEqual(verdict);
  });
});

const databases: SQLite.Database[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const db of databases.splice(0)) db.close();
});

function fixture() {
  const db = openMigratedTestDb();
  databases.push(db);
  const clock = { now: 1_000_000 };
  const store = createRunStore(db, () => clock.now);
  let issue = 100;

  // A working run with one approved plan and one posted verdict, stored exactly as an older version left them.
  function oldRun(patch: Partial<NewRun> = {}, plan: unknown = v1Plan, verdict: unknown = v1Verdict): string {
    issue += 1;
    const { id } = seedRun(db, store, { parentIssueNumber: issue, workMode: 'github_managed', ...patch });
    const current = planV2Example(issue);
    current.pieces = current.pieces.slice(0, 1);
    store.appendRevision(id, current, { headSha, outsideFiles: 0 });
    store.decideRevision(id, 1, 'request_changes', 'Split this up.');
    store.appendRevision(id, current, { headSha, outsideFiles: 0 });
    store.decideRevision(id, 2, 'approve', null);
    store.createPieces(id, current);
    store.transition(id, ['planning'], 'working');
    const reviewer = store.addSession({
      runId: id, pieceId: 'stream-rows', role: 'reviewer', workMode: patch.workMode ?? 'github_managed', model: 'auto',
      reasoningEffort: null, sessionId: `task-${issue}`, headSha, pendingTurnId: null,
    });
    store.addRound({ runId: id, pieceId: 'stream-rows', headSha, reviewerSession: reviewer.id });
    store.updateRound(id, 'stream-rows', 1, { state: 'posted' });
    db.prepare('UPDATE run_plan_revisions SET plan_json=? WHERE run_id=?').run(JSON.stringify(plan), id);
    db.prepare('UPDATE run_review_rounds SET verdict_json=? WHERE run_id=?').run(JSON.stringify(verdict), id);
    store.markSnapshotSynced(id, 'f'.repeat(40));
    store.schedule(id, 5_000_000);
    return id;
  }
  const hold = (id: string, attentionCode: RunAttentionCode) =>
    store.transition(id, ['working'], 'needs_attention', { attentionCode, attentionNote: 'Parked.' });
  // Every stored column except the two documents, what is computed from them and the snapshot version.
  const rest = (id: string) => ({
    run: { ...db.prepare('SELECT * FROM runs WHERE id=?').get(id) as object, snapshot_version: null },
    revisions: db.prepare('SELECT * FROM run_plan_revisions WHERE run_id=? ORDER BY revision').all(id)
      .map((row) => ({ ...row as object, plan_json: null, schema_version: null })),
    rounds: db.prepare('SELECT * FROM run_review_rounds WHERE run_id=?').all(id)
      .map((row) => ({ ...row as object, verdict_json: null, schema_version: null, has_criteria_checks: null })),
    activity: db.prepare('SELECT * FROM run_activity WHERE run_id=?').all(id),
    events: db.prepare('SELECT * FROM run_activity_events WHERE run_id=?').all(id),
    history: db.prepare('SELECT * FROM run_local_history WHERE run_id=?').all(id),
  });
  return { db, clock, store, oldRun, hold, rest, upgrade: () => upgradeStoredRuns(store, () => clock.now) };
}

describe('upgradeStoredRuns', () => {
  it('rewrites only the documents, raises an owned snapshot version once, and does nothing the second time', () => {
    const { db, clock, store, oldRun, hold, rest, upgrade } = fixture();
    const working = oldRun();
    const parked = oldRun();
    hold(parked, 'PIECES_BLOCKED');
    const mirrored = oldRun();
    db.prepare("UPDATE runs SET sync_mode='mirrored' WHERE id=?").run(mirrored);
    const ids = [working, parked, mirrored];
    const before = ids.map(rest);
    const versions = ids.map((id) => store.run(id)!.snapshotVersion);
    const log = vi.spyOn(logger, 'logEvent');

    clock.now += 60_000;
    expect(upgrade()).toEqual({ plans: 6, verdicts: 3, resumed: 0 });
    expect(ids.map(rest)).toEqual(before);
    expect(ids.map((id) => store.run(id)!.snapshotVersion)).toEqual([versions[0]! + 1, versions[1]! + 1, versions[2]]);
    for (const id of ids) {
      const { parentIssueNumber } = store.run(id)!;
      expect(store.revisions(id).map(({ plan }) => plan)).toEqual(Array(2).fill(upgradePlan(v1Plan, parentIssueNumber)));
      expect(store.rounds(id, 'stream-rows')[0]!.verdict).toEqual({
        schemaVersion: 2, pieceId: 'stream-rows', round: 1, headSha, criteriaChecks: [], ...v1Verdict,
      });
    }
    expect(log.mock.calls).toEqual([
      ['info', 'RUN_PLANS_UPGRADED', { count: 6 }], ['info', 'RUN_VERDICTS_UPGRADED', { count: 3 }],
    ]);

    const after = ids.map((id) => store.run(id));
    expect(upgrade()).toEqual({ plans: 0, verdicts: 0, resumed: 0 });
    expect(ids.map((id) => store.run(id))).toEqual(after);
    expect(log).toHaveBeenCalledTimes(2);
  });

  it('resumes only owned GitHub-managed runs held on PLAN_INCOMPATIBLE whose pieces the plan covers', () => {
    const { db, clock, store, oldRun, hold, upgrade } = fixture();
    const [resumable, missingPiece, noPieces, mirrored] = [oldRun(), oldRun(), oldRun(), oldRun()];
    const factory = oldRun({ workMode: 'factory_managed' });
    const unreadable = oldRun({}, { summary: '', pieces: [], extra: true });
    for (const id of [resumable, missingPiece, noPieces, mirrored, factory, unreadable]) hold(id, 'PLAN_INCOMPATIBLE');
    db.prepare(`INSERT INTO run_pieces (run_id,piece_id,ordinal,title,scope,state,updated_at)
      VALUES (?,'extra',2,'Extra','Outside the plan','pending',1)`).run(missingPiece);
    db.prepare('DELETE FROM run_review_rounds WHERE run_id=?').run(noPieces);
    db.prepare('DELETE FROM run_sessions WHERE run_id=?').run(noPieces);
    db.prepare('DELETE FROM run_pieces WHERE run_id=?').run(noPieces);
    db.prepare("UPDATE runs SET sync_mode='mirrored' WHERE id=?").run(mirrored);
    const held = [missingPiece, noPieces, mirrored, factory, unreadable];
    const before = held.map((id) => ({ ...store.run(id)!, snapshotVersion: null }));

    clock.now += 60_000;
    const onResumed = vi.fn();
    expect(upgradeStoredRuns(store, () => clock.now, onResumed)).toEqual({ plans: 10, verdicts: 5, resumed: 1 });
    expect(onResumed.mock.calls).toEqual([[resumable]]);
    expect(store.run(resumable)).toMatchObject({
      state: 'working', resumeState: null, attentionCode: null, attentionNote: null, nextPollAt: clock.now,
    });
    expect(store.activity(resumable, 10).map(({ label }) => label)).toContain('Resumed legacy plan run');
    expect(held.map((id) => ({ ...store.run(id)!, snapshotVersion: null }))).toEqual(before);
    expect(store.revisions(unreadable)[1]!.plan).toEqual({ summary: '', pieces: [], extra: true });
    expect(upgrade()).toEqual({ plans: 0, verdicts: 0, resumed: 0 });
  });

  it.each(largeV1Plans)('resumes a run held for $size, and can instruct its piece', ({ v1 }) => {
    const { store, oldRun, hold, upgrade } = fixture();
    const id = oldRun({}, v1);
    hold(id, 'PLAN_INCOMPATIBLE');
    expect(upgrade()).toEqual({ plans: 2, verdicts: 1, resumed: 1 });
    expect(store.run(id)).toMatchObject({ state: 'working', attentionCode: null });
    const { acceptanceChecks, scope } = v1.pieces[0]!;
    expect(pieceInstructionContext({ run: store.run(id)!, store }, store.pieces(id)[0]!)).toMatchObject({
      piece: { scope, acceptanceChecks, verification: [acceptanceChecks[0]], targetPaths: ['**'] },
      planContext: { summary: v1.summary },
    });
    expect(upgrade()).toEqual({ plans: 0, verdicts: 0, resumed: 0 });
  });

  it('warns once, with only the run ID, about a v1 plan that is too large even when shortened', () => {
    const { store, oldRun, hold, upgrade } = fixture();
    const id = oldRun({}, tooLargeV1Plan);
    hold(id, 'PLAN_INCOMPATIBLE');
    oldRun();
    const log = vi.spyOn(logger, 'logEvent');
    expect(upgrade()).toEqual({ plans: 2, verdicts: 2, resumed: 0 });
    expect(log.mock.calls.filter(([level]) => level === 'warn')).toEqual([['warn', 'RUN_PLAN_NOT_UPGRADED', { 'run.id': id }]]);
    expect(store.revisions(id).map(({ plan }) => plan)).toEqual([tooLargeV1Plan, tooLargeV1Plan]);
    expect(store.run(id)).toMatchObject({ state: 'needs_attention', attentionCode: 'PLAN_INCOMPATIBLE' });
  });

  it('keeps the upgrade and reports only the lost announcement when a resumed run cannot be announced', () => {
    const { clock, store, oldRun, hold } = fixture();
    const ids = [oldRun(), oldRun()];
    for (const id of ids) hold(id, 'PLAN_INCOMPATIBLE');
    const log = vi.spyOn(logger, 'logEvent');
    const onResumed = vi.fn<(id: string) => void>().mockImplementationOnce(() => {
      throw new Error('announcement failed');
    });

    expect(upgradeStoredRuns(store, () => clock.now, onResumed)).toEqual({ plans: 4, verdicts: 2, resumed: 2 });
    const announced = onResumed.mock.calls.map(([id]) => id);
    expect(announced.toSorted()).toEqual(ids.toSorted());
    for (const id of ids) expect(store.run(id)!.state).toBe('working');
    expect(log.mock.calls.filter(([level]) => level === 'warn').map(([, , attrs]) => attrs)).toEqual([
      expect.objectContaining({ 'error.code': 'RUN_RESUME_NOTIFY_FAILED', 'run.id': announced[0] }),
    ]);
  });

  it('upgrades the other runs when one cannot be changed, and leaves that run as it was', () => {
    const { db, store, oldRun, rest, upgrade } = fixture();
    const [first, broken, last] = [oldRun(), oldRun(), oldRun()];
    db.exec(`CREATE TRIGGER refuse BEFORE UPDATE OF verdict_json ON run_review_rounds WHEN OLD.run_id='${broken}'
      BEGIN SELECT RAISE(ABORT, 'refused'); END`);
    const before = { ...rest(broken), record: store.run(broken), plans: store.revisions(broken) };

    expect(upgrade()).toEqual({ plans: 4, verdicts: 2, resumed: 0 });
    expect({ ...rest(broken), record: store.run(broken), plans: store.revisions(broken) }).toEqual(before);
    for (const id of [first, last]) expect(store.revisions(id)[1]!.plan.schemaVersion).toBe(2);

    db.exec('DROP TRIGGER refuse');
    expect(upgrade()).toEqual({ plans: 2, verdicts: 1, resumed: 0 });
  });

  it('leaves a shortened mirror plan as it is, since its missing parts are unknown', () => {
    const { goal: _goal, ...shortened } = planV2Example(42);
    const { store, oldRun, upgrade } = fixture();
    const id = oldRun({}, shortened);
    expect(upgrade()).toEqual({ plans: 0, verdicts: 1, resumed: 0 });
    expect(store.revisions(id)[1]!.plan as Partial<Plan>).toEqual(shortened);
  });
});
