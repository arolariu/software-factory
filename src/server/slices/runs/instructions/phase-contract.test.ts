import { expect, it } from 'vitest';
import type { PullFile } from '../types.js';
import { bindScope, checkPhaseDiff, type PhaseScope } from './phase-contract.js';

const directory = 'docs/plans/issue-42';
const planMd = `${directory}/plan.md`;
const adrMd = `${directory}/adr.md`;
const reviewMd = `${directory}/reviews/piece-dialog-round-2.md`;

function check(scope: PhaseScope, changes: readonly (string | PullFile)[], complete = true) {
  const files = changes.map((change) => typeof change === 'string' ? { path: change, previousPath: null } : change);
  return checkPhaseDiff(scope, { complete, files });
}

it('planning and review own exact files', () => {
  const plan = bindScope({ pass: 'planner_assignment', issueNumber: 42 });
  const review = bindScope({ pass: 'review_piece', issueNumber: 42, pieceId: 'dialog', round: 2 });
  expect(check(plan, [planMd, adrMd]).kind).toBe('ok');
  expect(check(plan, [planMd]).kind).toBe('ok');
  expect(check(plan, [planMd, `${directory}/notes.md`]).kind).toBe('outside');
  expect(check(plan, [`${directory}/Plan.md`]).kind).toBe('outside');
  expect(check(plan, [{ path: planMd, previousPath: 'src/dialog.ts' }]))
    .toEqual({ kind: 'outside', paths: ['src/dialog.ts'] });
  expect(check(review, [reviewMd]).kind).toBe('ok');
  expect(check(review, [`${directory}/reviews/piece-dialog-round-1.md`]).kind).toBe('outside');
  expect(check(review, [reviewMd, planMd]).kind).toBe('outside');
  expect(check(plan, [planMd, adrMd], false).kind).toBe('incomplete');
  expect(check(review, [], false).kind).toBe('incomplete');
});

it('a supporting caller is not a new goal', () => {
  const piece = bindScope({ pass: 'implement_piece', issueNumber: 42, targetPaths: ['src/dialog.ts'] });
  expect(check(piece, ['src/caller.ts']).kind).toBe('ok');
  expect(check(piece, [{ path: 'src/caller.ts', previousPath: 'src/Caller.ts' }]).kind).toBe('ok');
  expect(check(piece, ['docs/plans/issue-420/plan.md']).kind).toBe('ok');
  expect(check(piece, [{ path: reviewMd, previousPath: 'src/dialog.ts' }]).kind).toBe('outside');
  expect(check(piece, [{ path: 'src/dialog.ts', previousPath: adrMd }]).kind).toBe('outside');
  expect(check(piece, [{ path: planMd, previousPath: reviewMd }, directory]))
    .toEqual({ kind: 'outside', paths: [planMd, reviewMd, directory] });
  expect(check(piece, []).kind).toBe('empty');
});

it('a fix on a legacy piece without predicted paths still protects the plan and reviews', () => {
  const fix = bindScope({ pass: 'fix_piece', issueNumber: 42 });
  expect(check(fix, ['src/dialog.test.ts']).kind).toBe('ok');
  expect(check(fix, [planMd, reviewMd])).toEqual({ kind: 'outside', paths: [planMd, reviewMd] });
  expect(check(fix, []).kind).toBe('empty');
});

it('resolver edits need a known conflict and cannot change protected documents', () => {
  const merge = bindScope({
    pass: 'resolve_conflicts', planDirectory: `${directory}/`, conflictedFiles: ['src/dialog.ts', planMd],
  });
  expect(check(merge, ['src/dialog.ts']).kind).toBe('ok');
  expect(check(merge, [planMd]).kind).toBe('outside');
  expect(check(merge, [{ path: 'src/dialog.ts', previousPath: 'src/caller.ts' }]))
    .toEqual({ kind: 'outside', paths: ['src/caller.ts'] });
  const unknown = bindScope({ pass: 'resolve_conflicts', planDirectory: directory });
  expect(check(unknown, ['src/dialog.ts']).kind).toBe('outside');
});

it('only an explicit workspace evidence request allows staged evidence files', () => {
  const evidence = { pass: 'fix_visual_evidence', planDirectory: directory } as const;
  const staged = bindScope({ ...evidence, evidenceChannel: 'workspace' });
  const manifest = '.software-factory/visual-evidence/manifest.json';
  const before = '.software-factory/visual-evidence/before.png';
  expect(check(bindScope(evidence), [manifest]).kind).toBe('outside');
  expect(check(staged, [manifest, before]).kind).toBe('ok');
  expect(check(staged, ['.software-factory/visual-evidence-old/before.png']).kind).toBe('outside');
  expect(check(staged, [{ path: before, previousPath: 'src/dialog.ts' }]).kind).toBe('outside');
});
