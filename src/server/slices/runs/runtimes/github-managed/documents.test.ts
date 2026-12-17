import { expect, it } from 'vitest';
import type { PlanV2 } from '../../instructions/plan-v2.js';
import type { VerdictV2 } from '../../instructions/verdict-v2.js';
import { createFakePorts } from '../../fake-ports.js';
import type { PhaseContext } from '../../phase.js';
import type { PullFile } from '../../types.js';
import { classifyChanges, documentPaths, documentUrl, readPlan, readVerdict, reviewPath } from './documents.js';

const fence = '```';
const planDoc = (block: unknown) => [
  '# Specification',
  '## Problem',
  'Large imports time out.',
  '## Goals',
  'Stream rows incrementally.',
  '## Non-goals',
  'No UI changes.',
  '## Approach',
  `${fence}mermaid\nflowchart LR\n  A --> B\n${fence}`,
  '## Risks',
  'Backpressure.',
  '## Pieces',
  'One piece.',
  `${fence}json\n${JSON.stringify(block)}\n${fence}`,
].join('\n\n');
const adrDoc = [
  '# ADR',
  '## Context',
  'Imports buffer all rows.',
  '## Decision',
  'Stream rows one by one.',
  '## Alternatives considered',
  'Larger memory limit.',
  '## Consequences',
  'Flat memory usage.',
].join('\n\n');
const plan: PlanV2 = {
  schemaVersion: 2,
  issueNumber: 42,
  summary: 'Stream rows, then page them.',
  goal: 'Stream rows incrementally.',
  nonGoals: ['No UI changes.'],
  constraints: ['Keep existing API backward compatible.'],
  risks: [{ risk: 'Backpressure stalls.', mitigation: 'Cover slow consumers in tests.' }],
  pieces: [{
    id: 'p1',
    title: 'Stream rows',
    scope: 'Yield rows one at a time.',
    targetPaths: ['src/rows.ts', 'src/rows.test.ts'],
    acceptanceChecks: ['Memory stays flat'],
    verification: ['npx vitest run src/rows.test.ts'],
    dependsOn: [],
    visualEvidenceRequired: false,
  }],
};
const verdictFor = (headSha: string): VerdictV2 => ({
  schemaVersion: 2,
  pieceId: 'p1',
  round: 1,
  headSha,
  verdict: 'changes_requested',
  criteriaChecks: [{ index: 1, status: 'fail', evidence: 'Rows are still buffered in src/rows.ts.' }],
  findings: [{
    severity: 'high',
    criterionIndex: 1,
    path: 'src/rows.ts',
    line: 3,
    summary: 'Rows are buffered.',
    suggestion: 'Yield each row.',
  }],
});

// Copilot's pull request for issue #42, whose first commit holds a plan for another issue.
function fixture() {
  const ports = createFakePorts();
  const ctx = { run: { parentIssueNumber: 42 }, ports } as unknown as PhaseContext;
  const { pullNumber } = ports.copilot.openPull({ closes: 42, files: { 'docs/plans/issue-7/plan.md': planDoc(plan) } });
  const first = ports.state.pulls[0]!.headSha;
  const commit = (changes: Record<string, string | null>) => ports.copilot.commit(pullNumber, changes);
  return { ports, ctx, first, commit };
}

it("names an issue's plan documents", () => {
  expect(documentPaths(42)).toEqual({ directory: 'docs/plans/issue-42', plan: 'docs/plans/issue-42/plan.md',
    adr: 'docs/plans/issue-42/adr.md' });
  expect(reviewPath(42, 'p1', 2)).toBe('docs/plans/issue-42/reviews/piece-p1-round-2.md');
  expect(documentUrl({ repoOwner: 'org', repoName: 'repo' }, 'abc', 'docs/plans/issue-42/plan.md'))
    .toBe('https://github.com/org/repo/blob/abc/docs/plans/issue-42/plan.md');
});

it('reads both plan.md and adr.md at a commit and fails with ADR_FILE_MISSING when adr.md is absent', async () => {
  const { ports, ctx, first, commit } = fixture();
  const missingAdr = commit({ 'docs/plans/issue-42/plan.md': planDoc(plan) });
  const invalid = commit({
    'docs/plans/issue-42/adr.md': adrDoc,
    'docs/plans/issue-42/plan.md': planDoc({ ...plan, pieces: [] }),
  });
  const valid = commit({ 'docs/plans/issue-42/plan.md': planDoc(plan) });

  expect(await readPlan(ctx, first)).toMatchObject({
    ok: false,
    problem: 'PLAN_FILE_MISSING',
    diagnostics: expect.arrayContaining([
      expect.objectContaining({ code: 'PLAN_FILE_MISSING' }),
      expect.objectContaining({ code: 'ADR_FILE_MISSING' }),
    ]),
  });
  expect(await readPlan(ctx, missingAdr)).toMatchObject({
    ok: false,
    problem: 'ADR_FILE_MISSING',
    diagnostics: [expect.objectContaining({ code: 'ADR_FILE_MISSING', path: 'adr.md' })],
  });
  expect(await readPlan(ctx, invalid)).toMatchObject({
    ok: false,
    problem: 'PLAN_PIECE_COUNT',
    diagnostics: [expect.objectContaining({ path: '$.pieces' })],
  });
  expect(await readPlan(ctx, valid)).toEqual({ ok: true, plan });
  expect(ports.calls.filter((call) => call === 'github.fileAt')).toHaveLength(8);
});

it("reads a review's verdict at fileRef and validates provenance against round.headSha", async () => {
  const { ctx, first, commit } = fixture();
  const path = reviewPath(42, 'p1', 1);
  const expected = { pieceId: 'p1', round: 1, headSha: first, acceptanceCheckCount: 1 };
  const invalid = commit({ [path]: `Looks fine.\n\n${fence}json\n${JSON.stringify({ verdict: 'approve' })}\n${fence}\n` });
  const valid = commit({ [path]: `Rows are still buffered.\n\n${fence}json\n${JSON.stringify(verdictFor(first))}\n${fence}\n` });
  // Review Focus #4: if Copilot wrote pull.headSha (after committing) instead of round.headSha (the reviewed commit),
  // validation must fail with VERDICT_PROVENANCE_MISMATCH.
  const wrongSha = commit({ [path]: `Rows are still buffered.\n\n${fence}json\n${JSON.stringify(verdictFor(valid))}\n${fence}\n` });

  expect(await readVerdict(ctx, path, first, expected)).toMatchObject({ ok: false, problem: 'REVIEW_FILE_MISSING' });
  expect(await readVerdict(ctx, path, invalid, expected)).toMatchObject({ ok: false, problem: 'VERDICT_SCHEMA_INVALID' });
  expect(await readVerdict(ctx, path, valid, expected)).toEqual({ ok: true, verdict: verdictFor(first) });
  expect(await readVerdict(ctx, path, wrongSha, expected)).toMatchObject({
    ok: false,
    problem: 'VERDICT_PROVENANCE_MISMATCH',
    diagnostics: [expect.objectContaining({ code: 'VERDICT_PROVENANCE_MISMATCH', path: '$.headSha' })],
  });
  expect(await readVerdict(ctx, reviewPath(42, 'p1', 2), valid, { ...expected, round: 2 })).toMatchObject({
    ok: false,
    problem: 'REVIEW_FILE_MISSING',
  });
});

it('sorts changed files into plan documents, reviews and the rest', () => {
  const files: PullFile[] = [
    { path: 'docs/plans/issue-42/plan.md', previousPath: null },
    { path: 'src/imports/parser.ts', previousPath: null },
    { path: 'docs/plans/issue-42/reviews/piece-p1-round-1.md', previousPath: null },
    { path: 'docs/plans/issue-420/plan.md', previousPath: null },
  ];
  expect(classifyChanges(files, 42)).toEqual({
    planDocuments: ['docs/plans/issue-42/plan.md'],
    reviews: ['docs/plans/issue-42/reviews/piece-p1-round-1.md'],
    other: ['src/imports/parser.ts', 'docs/plans/issue-420/plan.md'],
  });
});

it('counts a renamed file under both of its paths', () => {
  const renamed = (previousPath: string, path: string) => classifyChanges([{ path, previousPath }], 42);
  expect(renamed('src/a.ts', 'src/b.ts')).toEqual({ planDocuments: [], reviews: [], other: ['src/b.ts'] });
  expect(renamed('docs/plans/issue-42/adr.md', 'docs/adr.md'))
    .toEqual({ planDocuments: ['docs/plans/issue-42/adr.md'], reviews: [], other: ['docs/adr.md'] });
  expect(renamed('src/decision.md', 'docs/plans/issue-42/adr.md'))
    .toEqual({ planDocuments: ['docs/plans/issue-42/adr.md'], reviews: [], other: ['src/decision.md'] });
  expect(renamed('src/x.ts', 'docs/plans/issue-42/reviews/piece-p1-round-1.md'))
    .toEqual({ planDocuments: [], reviews: ['docs/plans/issue-42/reviews/piece-p1-round-1.md'], other: ['src/x.ts'] });
});
