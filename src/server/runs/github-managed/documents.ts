import type { PhaseContext } from '../phase.js';
import { parsePlanDocument, type PlanDocumentProblem } from '../plan.js';
import type { Plan, PullFile, RunRecord, Verdict } from '../types.js';
import { parseVerdict, type VerdictProblem } from '../verdict.js';

// Copilot writes a run's plan documents, and later its reviews, in the run's pull request under the parent issue's directory.
export function documentPaths(issueNumber: number): { directory: string; plan: string; adr: string } {
  const directory = `docs/plans/issue-${issueNumber}`;
  return { directory, plan: `${directory}/plan.md`, adr: `${directory}/adr.md` };
}

export function reviewPath(issueNumber: number, pieceId: string, round: number): string {
  return `${documentPaths(issueNumber).directory}/reviews/piece-${pieceId}-round-${round}.md`;
}

export function documentUrl(run: Pick<RunRecord, 'repoOwner' | 'repoName'>, headSha: string, path: string): string {
  const repository = `${encodeURIComponent(run.repoOwner)}/${encodeURIComponent(run.repoName)}`;
  const file = path.split('/').map(encodeURIComponent).join('/');
  return `https://github.com/${repository}/blob/${encodeURIComponent(headSha)}/${file}`;
}

export async function readPlan(ctx: PhaseContext, headSha: string):
  Promise<{ ok: true; plan: Plan } | { ok: false; problem: PlanDocumentProblem }> {
  const text = await ctx.ports.github.fileAt(documentPaths(ctx.run.parentIssueNumber).plan, headSha);
  if (text === null) return { ok: false, problem: 'PLAN_FILE_MISSING' };
  const read = parsePlanDocument(text);
  return read.ok ? read : { ok: false, problem: read.reason };
}

export async function readVerdict(ctx: PhaseContext, path: string, headSha: string):
  Promise<{ ok: true; verdict: Verdict } | { ok: false; problem: VerdictProblem | 'REVIEW_FILE_MISSING' }> {
  const text = await ctx.ports.github.fileAt(path, headSha);
  if (text === null) return { ok: false, problem: 'REVIEW_FILE_MISSING' };
  const read = parseVerdict(text);
  return read.ok ? read : { ok: false, problem: read.reason };
}

// The plan documents are everything in the issue's directory outside reviews/. A renamed file counts once in each category that
// its new or previous path lies in, listed under the path that lies there: the new path when both do.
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
