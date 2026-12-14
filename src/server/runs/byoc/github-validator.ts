import { validatePlanDocuments } from '../../instructions/plan-v2.js';
import { validateReviewDocument } from '../../instructions/verdict-v2.js';
import { documentPaths, reviewPath } from '../github-managed/documents.js';
import type { GitHubPort, PullFile } from '../types.js';

export type PlanDocumentValidation = ReturnType<typeof validatePlanDocuments>;
export type ReviewDocumentValidation = ReturnType<typeof validateReviewDocument>;

const CONFLICT_MARKER_PATTERN = /^(?:<{7,}|\|{7,}|>{7,})(?:[ \t][^\r\n]*)?\r?$/m;

export type PushedPathValidation =
  | { ok: true; files: PullFile[] }
  | { ok: false; code: 'FORBIDDEN_PATH_MODIFIED'; paths: string[] };

export type PushedCompareResult =
  | { ok: true; files: PullFile[] }
  | { ok: false; code: 'FORBIDDEN_PATH_MODIFIED' | 'COMPARE_INCOMPLETE'; paths: string[] };

function normalizeRepoPath(rawPath: string): string {
  return rawPath.replaceAll('\\', '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

function normalizeAllowedPrefix(rawPrefix: string): string {
  const cleaned = normalizeRepoPath(rawPrefix).replace(/\/+$/, '');
  return cleaned.length > 0 ? `${cleaned}/` : '';
}

function isForbiddenPath(rawPath: string, normalizedPrefixes: readonly string[]): boolean {
  const normalized = normalizeRepoPath(rawPath);
  if (normalized.length === 0) return true;
  const trimmed = normalized.replace(/\/+$/, '');
  const segments = trimmed.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return true;
  }
  const lower = trimmed.toLowerCase();
  if (segments.some((segment) => segment.toLowerCase() === '.git')) {
    return true;
  }
  if (lower === '.github/workflows' || lower.startsWith('.github/workflows/')) {
    return true;
  }
  if (normalizedPrefixes.length > 0) {
    return !normalizedPrefixes.some((prefix) => normalized.startsWith(prefix));
  }
  return false;
}

export function validatePushedPaths(
  files: readonly PullFile[],
  allowedWritePrefixes?: readonly string[],
): PushedPathValidation {
  const normalizedPrefixes = (allowedWritePrefixes ?? [])
    .map(normalizeAllowedPrefix)
    .filter((prefix) => prefix.length > 0);
  const offending = new Set<string>();

  for (const file of files) {
    if (isForbiddenPath(file.path, normalizedPrefixes)) {
      offending.add(file.path);
    }
    if (file.previousPath !== null && isForbiddenPath(file.previousPath, normalizedPrefixes)) {
      offending.add(file.previousPath);
    }
  }

  if (offending.size > 0) {
    return {
      ok: false,
      code: 'FORBIDDEN_PATH_MODIFIED',
      paths: [...offending].sort(),
    };
  }
  return { ok: true, files: [...files] };
}

export async function validatePushedCompare(
  github: Pick<GitHubPort, 'compare'>,
  baseSha: string,
  headSha: string,
  allowedWritePrefixes?: readonly string[],
): Promise<PushedCompareResult> {
  const compared = await github.compare(baseSha, headSha);
  if (!compared.complete) {
    return { ok: false, code: 'COMPARE_INCOMPLETE', paths: [] };
  }
  return validatePushedPaths(compared.files, allowedWritePrefixes);
}

export async function readPlanDocumentsFromGitHub(
  github: Pick<GitHubPort, 'fileAt'>,
  issueNumber: number,
  headSha: string,
): Promise<PlanDocumentValidation> {
  const paths = documentPaths(issueNumber);
  const [planText, adrText] = await Promise.all([
    github.fileAt(paths.plan, headSha),
    github.fileAt(paths.adr, headSha),
  ]);
  return validatePlanDocuments({
    planText,
    adrText,
    expectedIssueNumber: issueNumber,
    planDirectory: paths.directory,
  });
}

export async function readReviewDocumentFromGitHub(
  github: Pick<GitHubPort, 'fileAt'>,
  input: {
    issueNumber: number;
    pieceId: string;
    attempt: number;
    headSha: string;
    expectedHeadSha: string;
    acceptanceCheckCount: number;
  },
): Promise<ReviewDocumentValidation> {
  const path = reviewPath(input.issueNumber, input.pieceId, input.attempt);
  const text = await github.fileAt(path, input.headSha);
  return validateReviewDocument({
    text,
    expected: {
      pieceId: input.pieceId,
      round: input.attempt,
      headSha: input.expectedHeadSha,
      acceptanceCheckCount: input.acceptanceCheckCount,
    },
  });
}

export async function scanConflictMarkersFromGitHub(
  github: Pick<GitHubPort, 'fileForScan'>,
  files: readonly PullFile[],
  headSha: string,
): Promise<'clean' | 'present' | 'incomplete'> {
  for (const file of files) {
    const scan = await github.fileForScan(file.path, headSha);
    if (scan.status === 'unavailable') return 'incomplete';
    if (scan.status === 'text' && CONFLICT_MARKER_PATTERN.test(scan.text)) {
      return 'present';
    }
  }
  return 'clean';
}
