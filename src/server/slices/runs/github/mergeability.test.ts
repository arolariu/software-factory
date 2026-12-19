import { expect, it } from 'vitest';
import type { GitHubPort } from '../types.js';
import { classifyMergeability, resolutionPlanProblem } from './mergeability.js';

it.each([
  [{ mergeable: true, mergeableState: 'clean' }, 'clean'],
  [{ mergeable: true, mergeableState: 'blocked' }, 'clean'],
  [{ mergeable: true, mergeableState: 'unstable' }, 'clean'],
  [{ mergeable: false, mergeableState: 'dirty' }, 'conflicted'],
  [{ mergeable: null, mergeableState: 'dirty' }, 'conflicted'],
  [{ mergeable: false, mergeableState: 'unknown' }, 'conflicted'],
  [{ mergeable: null, mergeableState: 'unknown' }, 'indeterminate'],
  [{}, 'indeterminate'],
] as const)('classifies GitHub mergeability %o as %s', (pull, expected) => {
  expect(classifyMergeability(pull)).toBe(expected);
});

const plan = { path: 'docs/plans/issue-42/plan.md', previousPath: null };
const review = { path: 'docs/plans/issue-42/reviews/piece-a-round-1.md', previousPath: null };
it.each([
  { change: 'edited the same file', pr: [plan, review], complete: true, allowed: false },
  { change: 'renamed the same file', pr: [{ path: review.path, previousPath: plan.path }], complete: true, allowed: false },
  { change: 'could not be fully compared', pr: [review], complete: false, allowed: false },
  { change: 'changed an unrelated review', pr: [review], complete: true, allowed: true },
])('checks protected upstream inheritance when the PR $change', async ({ pr, complete, allowed }) => {
  const run = { parentIssueNumber: 42, pull: { number: 43, url: 'https://example.test/pull/43', headSha: 'reviewed' } };
  const github: Pick<GitHubPort, 'compare' | 'compareAncestry'> = {
    async compareAncestry(_base, head) { return head === 'reviewed' ? 'diverged' : 'ahead'; },
    async compare(base, head) {
      // A GitHub comparison lists changes on its right side since the common ancestor.
      if (base === 'base' && head === 'reviewed') return { files: pr, complete };
      if (base === 'base' && head === 'merged') return { files: [review], complete: true };
      if (base === 'reviewed' && (head === 'base' || head === 'merged')) return { files: [plan], complete: true };
      throw new Error('Unexpected comparison');
    },
  };
  const problem = await resolutionPlanProblem(github, run, 'base', 'merged');
  expect(problem === null).toBe(allowed);
});
