import { validatePlanDocuments } from '../../instructions/plan-v2.js';
import { validateReviewDocument } from '../../instructions/verdict-v2.js';
import { checkPhaseDiff, type PhaseScope } from '../../instructions/phase-contract.js';
import { documentPaths, reviewPath } from '../github-managed/documents.js';
import type { GitHubPort, PullFile } from '../../types.js';

export type PlanDocumentValidation = ReturnType<typeof validatePlanDocuments>;
export type ReviewDocumentValidation = ReturnType<typeof validateReviewDocument>;

const CONFLICT_MARKER_PATTERN = /^(?:<{7,}|\|{7,}|>{7,})(?:[ \t][^\r\n]*)?\r?$/m;

export type PushedPathValidation =
  | { ok: true; files: PullFile[] }
  | { ok: false; code: 'FORBIDDEN_PATH_MODIFIED'; paths: string[] };

export type PushedCompareResult =
  | { ok: true; files: PullFile[] }
  | { ok: false; code: 'FORBIDDEN_PATH_MODIFIED' | 'COMPARE_INCOMPLETE'; paths: string[] };

/** Options controlling GitHub compare validation for BYOC-pushed commits. */
export interface ValidatePushedCompareOptions {
  scope?: PhaseScope;
  /**
   * Verified merge-base commit SHA (`defaultBranch` head merged by the resolver). When provided,
   * `.github/workflows/**` files that are unchanged between `inheritedBaseSha` and `headSha`
   * (i.e. inherited verbatim from the default branch during conflict resolution) are permitted,
   * while any resolver modification to `.github/workflows/**` or any `.git` path is still rejected.
   */
  inheritedBaseSha?: string | null;
}

export type BoundedMarkerScanResult = 'clean' | 'present' | 'incomplete' | 'pending' | 'expired';

export interface MarkerScanProgress {
  files: PullFile[];
  next: number;
  clean: boolean;
}

/** Default concurrency batch size (`20`) when scanning pushed files for conflict markers. */
export const DEFAULT_MARKER_SCAN_BATCH = 20;
/** Maximum cached `(sha, path)` entries (`64`) retained by a conflict-marker scanner. */
export const DEFAULT_MARKER_SCAN_CACHE_LIMIT = 64;

function normalizeRepoPath(rawPath: string): string {
  return rawPath.replaceAll('\\', '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

function normalizeAllowedPrefix(rawPrefix: string): string {
  const cleaned = normalizeRepoPath(rawPrefix).replace(/\/+$/, '');
  return cleaned.length > 0 ? `${cleaned}/` : '';
}

function isWorkflowPath(normalizedTrimmed: string): boolean {
  const lower = normalizedTrimmed.toLowerCase();
  return lower === '.github/workflows' || lower.startsWith('.github/workflows/');
}

function isForbiddenPath(
  rawPath: string,
  normalizedPrefixes: readonly string[],
  ignoredWorkflowPaths?: ReadonlySet<string>,
): boolean {
  const normalized = normalizeRepoPath(rawPath);
  if (normalized.length === 0) return true;
  const trimmed = normalized.replace(/\/+$/, '');
  const segments = trimmed.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return true;
  }
  if (segments.some((segment) => segment.toLowerCase() === '.git')) {
    return true;
  }
  if (isWorkflowPath(trimmed)) {
    if (ignoredWorkflowPaths?.has(trimmed.toLowerCase())) {
      return false;
    }
    return true;
  }
  if (normalizedPrefixes.length > 0) {
    return !normalizedPrefixes.some((prefix) => normalized.startsWith(prefix));
  }
  return false;
}

/** Validates pushed `PullFile` paths against `.git`, `.github/workflows`, and traversal rules. */
export function validatePushedPaths(
  files: readonly PullFile[],
  allowedWritePrefixes?: readonly string[],
  ignoredWorkflowPaths?: ReadonlySet<string>,
): PushedPathValidation {
  const normalizedPrefixes = (allowedWritePrefixes ?? [])
    .map(normalizeAllowedPrefix)
    .filter((prefix) => prefix.length > 0);
  const offending = new Set<string>();

  for (const file of files) {
    if (isForbiddenPath(file.path, normalizedPrefixes, ignoredWorkflowPaths)) {
      offending.add(file.path);
    }
    if (
      file.previousPath !== null
      && isForbiddenPath(file.previousPath, normalizedPrefixes, ignoredWorkflowPaths)
    ) {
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

/** Compares `baseSha..headSha` on GitHub and validates all changed paths. */
export async function validatePushedCompare(
  github: Pick<GitHubPort, 'compare'>,
  baseSha: string,
  headSha: string,
  allowedWritePrefixes?: readonly string[],
  options?: ValidatePushedCompareOptions,
): Promise<PushedCompareResult> {
  const compared = await github.compare(baseSha, headSha);
  if (!compared.complete) {
    return { ok: false, code: 'COMPARE_INCOMPLETE', paths: [] };
  }
  const initial = validatePushedPaths(compared.files, allowedWritePrefixes);
  if (initial.ok && options?.scope) {
    const exact = checkPhaseDiff(options.scope, compared);
    if (exact.kind === 'outside') return { ok: false, code: 'FORBIDDEN_PATH_MODIFIED', paths: exact.paths };
  }
  const inheritedBaseSha = options?.inheritedBaseSha ?? null;
  if (initial.ok || !inheritedBaseSha) {
    return initial;
  }
  const hasOnlyWorkflowOffenders = initial.paths.every((path) => {
    const trimmed = normalizeRepoPath(path).replace(/\/+$/, '');
    const segments = trimmed.split('/');
    return (
      !segments.some((segment) => segment === '' || segment === '.' || segment === '..')
      && !segments.some((segment) => segment.toLowerCase() === '.git')
      && isWorkflowPath(trimmed)
    );
  });
  if (!hasOnlyWorkflowOffenders) {
    return initial;
  }

  const fromMergeBase = await github.compare(inheritedBaseSha, headSha);
  if (!fromMergeBase.complete) {
    return { ok: false, code: 'COMPARE_INCOMPLETE', paths: [] };
  }
  const changedSinceMergeBase = new Set<string>();
  for (const file of fromMergeBase.files) {
    changedSinceMergeBase.add(normalizeRepoPath(file.path).replace(/\/+$/, '').toLowerCase());
    if (file.previousPath !== null) {
      changedSinceMergeBase.add(normalizeRepoPath(file.previousPath).replace(/\/+$/, '').toLowerCase());
    }
  }
  const unchangedInheritedWorkflows = new Set<string>();
  for (const path of initial.paths) {
    const key = normalizeRepoPath(path).replace(/\/+$/, '').toLowerCase();
    if (!changedSinceMergeBase.has(key)) {
      unchangedInheritedWorkflows.add(key);
    }
  }
  if (unchangedInheritedWorkflows.size === 0) {
    return initial;
  }
  return validatePushedPaths(compared.files, allowedWritePrefixes, unchangedInheritedWorkflows);
}

/** Reads `plan.md` and `adr.md` at `headSha` from GitHub. */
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

/** Reads a piece review verdict Markdown file at `headSha` from GitHub. */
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

/** Scans changed files between `baseSha` and `headSha` on GitHub for conflict markers. */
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

export interface ConflictMarkerScanner {
  scanPull(
    github: Pick<GitHubPort, 'pullFiles' | 'fileForScan'>,
    input: {
      runId: string;
      pullNumber: number;
      headSha: string;
      deadlineAt: number;
      now: () => number;
    },
  ): Promise<BoundedMarkerScanResult>;
  forget(runId: string, headSha: string): void;
}

/** Creates a memoized GitHub conflict-marker scanner. */
export function createConflictMarkerScanner(options?: {
  batchSize?: number;
  maxEntries?: number;
}): ConflictMarkerScanner {
  const batchSize = Math.max(1, options?.batchSize ?? DEFAULT_MARKER_SCAN_BATCH);
  const maxEntries = Math.max(1, options?.maxEntries ?? DEFAULT_MARKER_SCAN_CACHE_LIMIT);
  const cache = new Map<string, MarkerScanProgress>();

  const keyFor = (runId: string, headSha: string) => `${runId}:${headSha}`;

  return {
    async scanPull(github, input): Promise<BoundedMarkerScanResult> {
      const key = keyFor(input.runId, input.headSha);
      let progress = cache.get(key);
      if (progress?.clean === true) return 'clean';
      if (progress === undefined) {
        if (cache.size >= maxEntries) {
          cache.delete(cache.keys().next().value as string);
        }
        const listing = await github.pullFiles(input.pullNumber);
        if (input.now() >= input.deadlineAt) return 'expired';
        if (!listing.complete) return 'incomplete';
        progress = { files: [...listing.files], next: 0, clean: false };
        cache.set(key, progress);
      }
      const end = Math.min(progress.next + batchSize, progress.files.length);
      for (; progress.next < end; progress.next += 1) {
        if (input.now() >= input.deadlineAt) return 'expired';
        const file = progress.files[progress.next]!;
        const scan = await github.fileForScan(file.path, input.headSha);
        if (input.now() >= input.deadlineAt) return 'expired';
        if (scan.status === 'unavailable') {
          cache.delete(key);
          return 'incomplete';
        }
        if (scan.status === 'text' && CONFLICT_MARKER_PATTERN.test(scan.text)) {
          cache.delete(key);
          return 'present';
        }
      }
      if (progress.next < progress.files.length) return 'pending';
      progress.clean = true;
      progress.files = [];
      return 'clean';
    },

    forget(runId: string, headSha: string): void {
      cache.delete(keyFor(runId, headSha));
    },
  };
}
