import { expect, it } from 'vitest';
import { createFakePorts } from '../fake-ports.js';
import type { PhaseContext } from '../phase.js';
import type { Plan, PullFile, Verdict } from '../types.js';
import { classifyChanges, documentPaths, documentUrl, readPlan, readVerdict, reviewPath } from './documents.js';

const fence = '```';
const document = (block: unknown) => `# Specification\n\nThe approach.\n\n${fence}json\n${JSON.stringify(block)}\n${fence}\n`;
const plan: Plan = {
  summary: 'Stream rows, then page them.',
  pieces: [{ id: 'p1', title: 'Stream rows', scope: 'Yield rows one at a time.', acceptanceChecks: ['Memory stays flat'], dependsOn: [] }],
};
const verdict: Verdict = {
  verdict: 'changes_requested',
  findings: [{ severity: 'high', path: 'src/rows.ts', line: 3, summary: 'Rows are buffered.', suggestion: 'Yield each row.' }],
};

// Copilot's pull request for issue #42, whose first commit holds a plan for another issue.
function fixture() {
  const ports = createFakePorts();
  const ctx = { run: { parentIssueNumber: 42 }, ports } as unknown as PhaseContext;
  const { pullNumber } = ports.copilot.openPull({ closes: 42, files: { 'docs/plans/issue-7/plan.md': document(plan) } });
  const first = ports.state.pulls[0]!.headSha;
  const commit = (path: string, text: string) => ports.copilot.commit(pullNumber, { [path]: text });
  return { ports, ctx, first, commit };
}

it("names an issue's plan documents", () => {
  expect(documentPaths(42)).toEqual({ directory: 'docs/plans/issue-42', plan: 'docs/plans/issue-42/plan.md',
    adr: 'docs/plans/issue-42/adr.md' });
  expect(reviewPath(42, 'p1', 2)).toBe('docs/plans/issue-42/reviews/piece-p1-round-2.md');
  expect(documentUrl({ repoOwner: 'org', repoName: 'repo' }, 'abc', 'docs/plans/issue-42/plan.md'))
    .toBe('https://github.com/org/repo/blob/abc/docs/plans/issue-42/plan.md');
});

it('reads the plan at a commit', async () => {
  const { ports, ctx, first, commit } = fixture();
  const invalid = commit('docs/plans/issue-42/plan.md', document({ summary: plan.summary, pieces: [] }));
  const valid = commit('docs/plans/issue-42/plan.md', document(plan));
  expect(await readPlan(ctx, first)).toEqual({ ok: false, problem: 'PLAN_FILE_MISSING' });
  expect(await readPlan(ctx, invalid)).toEqual({ ok: false, problem: 'PLAN_PIECE_COUNT' });
  expect(await readPlan(ctx, valid)).toEqual({ ok: true, plan });
  expect(ports.calls).toEqual(['github.fileAt', 'github.fileAt', 'github.fileAt']);
});

it("reads a review's verdict at a commit", async () => {
  const { ctx, first, commit } = fixture();
  const path = reviewPath(42, 'p1', 1);
  const invalid = commit(path, `Looks fine.\n\n${fence}json\n${JSON.stringify({ verdict: 'approve' })}\n${fence}\n`);
  const valid = commit(path, `Rows are still buffered.\n\n${fence}json\n${JSON.stringify(verdict)}\n${fence}\n`);
  expect(await readVerdict(ctx, path, first)).toEqual({ ok: false, problem: 'REVIEW_FILE_MISSING' });
  expect(await readVerdict(ctx, path, invalid)).toEqual({ ok: false, problem: 'VERDICT_SCHEMA_INVALID' });
  expect(await readVerdict(ctx, path, valid)).toEqual({
    ok: true, verdict: { ...verdict, findings: verdict.findings.map((finding) => ({ ...finding, status: 'unknown' })) },
  });
  expect(await readVerdict(ctx, reviewPath(42, 'p1', 2), valid)).toEqual({ ok: false, problem: 'REVIEW_FILE_MISSING' });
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
