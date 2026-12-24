import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { PullFile } from '../../../types.js';

const RUN_ID_PATTERN = /^[a-zA-Z0-9_-]{8,128}$/;
const SAFE_SHA_PATTERN = /^[0-9a-f]{7,64}$/i;
const URL_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/** Regex matching unresolved Git conflict markers (`<<<<<<<`, `|||||||`, `>>>>>>>`). */
export const CONFLICT_MARKER_PATTERN = /^(?:<{7,}|\|{7,}|>{7,})(?:[ \t][^\r\n]*)?\r?$/m;

/** Regex matching Windows drive-rooted paths (`C:\...` or `C:/...`). */
export const WINDOWS_DRIVE_PATTERN = /^[a-zA-Z]:[\\/]/;

/** Default Git author identity used when staging automated conflict-merge previews. */
export const DEFAULT_MERGE_AUTHOR = {
  name: 'Software Factory',
  email: 'software-factory@users.noreply.github.com',
} as const;

/** Derives the canonical factory-managed branch name (`factory/issue-<N>-<runIdPrefix>`). */
export function runBranchName(parentIssueNumber: number, runId: string): string {
  return `factory/issue-${parentIssueNumber}-${runId.slice(0, 8)}`;
}

/** Normalizes an absolute filesystem path for case-sensitive/insensitive platform comparison. */
export function normalizeForCompare(pathValue: string): string {
  const resolved = resolve(pathValue);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** Returns `true` when `targetCanonical` is strictly inside `rootCanonical` (not equal or escaping). */
export function isPathInside(rootCanonical: string, targetCanonical: string): boolean {
  const rel = relative(normalizeForCompare(rootCanonical), normalizeForCompare(targetCanonical));
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Normalizes a Git path output token to POSIX slashes without a leading `./`. */
export function normalizeGitPath(rawPath: string): string {
  return rawPath.replaceAll('\\', '/').replace(/^\.\//, '');
}

/** Returns `true` when `rawPath` contains a `.git` path segment. */
export function isGitMetadataPath(rawPath: string): boolean {
  const normalized = normalizeGitPath(rawPath).replace(/\/+$/, '').toLowerCase();
  return normalized.split('/').includes('.git');
}

/** Returns `true` when `rawPath` targets `.github/workflows` or any file beneath it. */
export function isWorkflowPath(rawPath: string): boolean {
  const normalized = normalizeGitPath(rawPath).replace(/\/+$/, '').toLowerCase();
  return normalized === '.github/workflows' || normalized.startsWith('.github/workflows/');
}

/** Validates that `runId` is a safe single-segment workspace directory identifier. */
export function assertValidRunId(runId: string): void {
  if (!RUN_ID_PATTERN.test(runId)) {
    throw new Error(`Invalid runId "${runId}": must match ${RUN_ID_PATTERN.source}.`);
  }
}

/** Validates that `name` is a safe Git ref/branch name free of option injection or traversal. */
export function assertSafeRefName(name: string, label: string): void {
  if (
    name.length === 0 ||
    name.startsWith('-') ||
    name.startsWith('/') ||
    name.endsWith('/') ||
    name.includes('..') ||
    name.includes('@{') ||
    /[\s~^:?*[\]\\\0]/.test(name)
  ) {
    throw new Error(`Invalid ${label} ref name.`);
  }
}

/** Validates that `sha` is a 7-to-64-character hex commit OID. */
export function assertSafeSha(sha: string, label: string): void {
  if (!SAFE_SHA_PATTERN.test(sha)) {
    throw new Error(`Invalid ${label} commit SHA.`);
  }
}

/** Validates that `remoteUrl` is an HTTPS URL without embedded credentials (or an allowed local directory in offline proofs/tests). */
export function assertValidRemoteUrl(remoteUrl: string, allowLocalRemotes: boolean): void {
  if (
    remoteUrl.length === 0 ||
    remoteUrl.trim() !== remoteUrl ||
    remoteUrl.includes('\0') ||
    remoteUrl.startsWith('-')
  ) {
    throw new Error('Remote URL must use HTTPS without embedded credentials.');
  }

  if (remoteUrl.startsWith('https://')) {
    let parsed: URL;
    try {
      parsed = new URL(remoteUrl);
    } catch {
      throw new Error('Remote URL must be a valid HTTPS URL.');
    }
    if (parsed.hostname.length === 0 || parsed.username !== '' || parsed.password !== '') {
      throw new Error('Remote URL must use HTTPS without embedded credentials.');
    }
    return;
  }

  if (allowLocalRemotes) {
    const isWindowsDrivePath = WINDOWS_DRIVE_PATTERN.test(remoteUrl);
    const hasSchemeOrScp =
      !isWindowsDrivePath &&
      (URL_SCHEME_PATTERN.test(remoteUrl) || /^[^/\\]+@[^/\\]+:/.test(remoteUrl));
    if (
      !hasSchemeOrScp &&
      isAbsolute(remoteUrl) &&
      existsSync(remoteUrl) &&
      statSync(remoteUrl).isDirectory()
    ) {
      return;
    }
  }

  throw new Error('Remote URL must use HTTPS without embedded credentials.');
}

/** Parses NUL-delimited `git status --porcelain=v1 -z` output into {@link PullFile} entries. */
export function parseStatusPorcelainZ(stdout: string): PullFile[] {
  if (stdout.length === 0) return [];
  const tokens = stdout.split('\0');
  const files: PullFile[] = [];
  for (let i = 0; i < tokens.length; ) {
    const entry = tokens[i]!;
    i += 1;
    if (entry.length < 4) continue;
    const x = entry[0]!;
    const y = entry[1]!;
    const path = normalizeGitPath(entry.slice(3));
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const origPath = tokens[i]!;
      i += 1;
      files.push({ path, previousPath: normalizeGitPath(origPath) });
    } else {
      files.push({ path, previousPath: null });
    }
  }
  return files;
}

/** Parses NUL-delimited `git diff --name-status -z` output into {@link PullFile} entries. */
export function parseNameStatusZ(stdout: string): PullFile[] {
  if (stdout.length === 0) return [];
  const tokens = stdout.split('\0');
  const files: PullFile[] = [];
  for (let i = 0; i < tokens.length; ) {
    const status = tokens[i]!;
    i += 1;
    if (status.length === 0) continue;
    if (status.startsWith('R') || status.startsWith('C')) {
      const oldPath = tokens[i]!;
      const newPath = tokens[i + 1]!;
      i += 2;
      files.push({ path: normalizeGitPath(newPath), previousPath: normalizeGitPath(oldPath) });
    } else {
      const filePath = tokens[i]!;
      i += 1;
      files.push({ path: normalizeGitPath(filePath), previousPath: null });
    }
  }
  return files;
}

/** Parses NUL-delimited `git merge-tree --write-tree --name-only --no-messages -z` conflicted paths. */
export function parseMergeTreeConflictsZ(stdout: string): string[] {
  const tokens = stdout.split('\0');
  const conflicts: string[] = [];
  const seen = new Set<string>();
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.length === 0) break;
    const normalized = normalizeGitPath(token);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      conflicts.push(normalized);
    }
  }
  return conflicts;
}

/** Splits a safe relative path into non-empty segments, returning `null` if absolute or escaping. */
export function parseSafeRelativeSegments(relativePath: string): string[] | null {
  if (
    relativePath.length === 0 ||
    relativePath.includes('\0') ||
    isAbsolute(relativePath) ||
    WINDOWS_DRIVE_PATTERN.test(relativePath) ||
    relativePath.startsWith('/') ||
    relativePath.startsWith('\\')
  ) {
    return null;
  }
  const segments = relativePath.replaceAll('\\', '/').split('/').filter((s) => s.length > 0);
  if (segments.length === 0 || segments.some((s) => s === '..')) return null;
  return segments;
}

/** Walks `segments` inside `workspaceCanonical` verifying no symlink or junction escapes the workspace root. */
export function checkSegmentsEscape(
  workspaceCanonical: string,
  segments: readonly string[],
): { escaped: boolean; resolvedPath: string | null } {
  let current = workspaceCanonical;
  for (const segment of segments) {
    current = join(current, segment);
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { escaped: false, resolvedPath: null };
      }
      throw error;
    }

    if (stat.isSymbolicLink()) {
      try {
        const real = realpathSync(current);
        if (!isPathInside(workspaceCanonical, real)) return { escaped: true, resolvedPath: null };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          const linkTarget = readlinkSync(current);
          const resolvedTarget = resolve(realpathSync(dirname(current)), linkTarget);
          return {
            escaped: !isPathInside(workspaceCanonical, resolvedTarget),
            resolvedPath: null,
          };
        }
        throw error;
      }
    }
  }

  return { escaped: false, resolvedPath: realpathSync(current) };
}

/** Computes the SHA-256 hex digest of `filePath`. */
export function hashFile(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

/** Computes the SHA-256 hex digest of `filePath`, or `null` when the file does not exist. */
export function hashFileOrNull(filePath: string): string | null {
  try {
    return hashFile(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}
