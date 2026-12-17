import { validatePlanDocuments, type PlanDocumentProblem, type PlanV2 } from '../../instructions/plan-v2.js';
import type { ValidationDiagnostic } from '../../instructions/primitives.js';
import {
  validateReviewDocument,
  type ExpectedReview,
  type VerdictDocumentProblem,
  type VerdictV2,
} from '../../instructions/verdict-v2.js';
import type { PhaseContext } from '../../phase.js';
import type { PullFile, RoundRecord, RunRecord } from '../../types.js';

/** Copilot writes a run's plan documents, and later its reviews, in the run's pull request under the parent issue's directory. */
export function documentPaths(issueNumber: number): { directory: string; plan: string; adr: string } {
  const directory = `docs/plans/issue-${issueNumber}`;
  return { directory, plan: `${directory}/plan.md`, adr: `${directory}/adr.md` };
}

/** Returns the canonical repository path for piece `pieceId` review round `round`. */
export function reviewPath(issueNumber: number, pieceId: string, round: number): string {
  return `${documentPaths(issueNumber).directory}/reviews/piece-${pieceId}-round-${round}.md`;
}

/** Ignore failed or discarded rounds that cannot supply a prior review document. */
export function previousReviewPath(issueNumber: number, pieceId: string, rounds: readonly RoundRecord[]): string | null {
  const prior = rounds.findLast(({ state }) => state === 'posted' || state === 'followed_up' || state === 'concluded');
  return prior === undefined ? null : reviewPath(issueNumber, pieceId, prior.attempt);
}

/** Builds the GitHub blob URL for `path` at `headSha`. */
export function documentUrl(run: Pick<RunRecord, 'repoOwner' | 'repoName'>, headSha: string, path: string): string {
  const repository = `${encodeURIComponent(run.repoOwner)}/${encodeURIComponent(run.repoName)}`;
  const file = path.split('/').map(encodeURIComponent).join('/');
  return `https://github.com/${repository}/blob/${encodeURIComponent(headSha)}/${file}`;
}

/** Reads and validates v2 `plan.md` and `adr.md` documents from GitHub at `headSha`. */
export async function readPlan(ctx: PhaseContext, headSha: string):
  Promise<{ ok: true; plan: PlanV2 } | { ok: false; problem: PlanDocumentProblem; diagnostics: ValidationDiagnostic[] }> {
  const paths = documentPaths(ctx.run.parentIssueNumber);
  const [planText, adrText] = await Promise.all([
    ctx.ports.github.fileAt(paths.plan, headSha),
    ctx.ports.github.fileAt(paths.adr, headSha),
  ]);
  return validatePlanDocuments({
    planText,
    adrText,
    expectedIssueNumber: ctx.run.parentIssueNumber,
    planDirectory: paths.directory,
  });
}

/** Reads and validates a v2 review verdict document from GitHub at `headSha`. */
export async function readVerdict(ctx: PhaseContext, path: string, fileRef: string, expected: ExpectedReview):
  Promise<{ ok: true; verdict: VerdictV2 } | { ok: false; problem: VerdictDocumentProblem; diagnostics: ValidationDiagnostic[] }> {
  const text = await ctx.ports.github.fileAt(path, fileRef);
  return validateReviewDocument({ text, expected });
}

/**
 * The plan documents are everything in the issue's directory outside reviews/. A renamed file counts once in each category that
 * its new or previous path lies in, listed under the path that lies there: the new path when both do.
 */
export function classifyChanges(files: readonly PullFile[], issueNumber: number):
  { planDocuments: string[]; reviews: string[]; other: string[] } {
  const directory = `${documentPaths(issueNumber).directory}/`;
  const reviews = `${directory}reviews/`;
  const categoryOf = (path: string) =>
    path.startsWith(reviews) ? 'reviews' : path.startsWith(directory) ? 'planDocuments' : 'other';
  const sorted = { planDocuments: [] as string[], reviews: [] as string[], other: [] as string[] };
  for (const { path, previousPath } of files) {
    const category = categoryOf(path);
    sorted[category].push(path);
    if (previousPath !== null && categoryOf(previousPath) !== category) sorted[categoryOf(previousPath)].push(previousPath);
  }
  return sorted;
}
