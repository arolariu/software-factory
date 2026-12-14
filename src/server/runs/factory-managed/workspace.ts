import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { PullFile } from '../types.js';
import { GitExecError, nullHooksPath, runGit, type GitAuth, type GitRunner } from './git-exec.js';

const RUN_ID_PATTERN = /^[a-zA-Z0-9_-]{8,128}$/;
const SAFE_SHA_PATTERN = /^[0-9a-f]{7,64}$/i;
const CONFLICT_MARKER_PATTERN = /^(?:<{7,}|\|{7,}|>{7,})(?:[ \t][^\r\n]*)?\r?$/m;
const WINDOWS_DRIVE_PATTERN = /^[a-zA-Z]:[\\/]/;
const URL_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const DEFAULT_MERGE_AUTHOR = {
  name: 'Software Factory',
  email: 'software-factory@users.noreply.github.com',
} as const;

export function runBranchName(parentIssueNumber: number, runId: string): string {
  return `factory/issue-${parentIssueNumber}-${runId.slice(0, 8)}`;
}

export type WorkspaceValidation =
  | { ok: true; files: PullFile[] }
  | { ok: false; code: 'FORBIDDEN_PATH_MODIFIED' | 'WORKSPACE_ESCAPE'; paths: string[] };

export interface MergeCheckResult {
  baseSha: string;
  headSha: string;
  behindCount: number;
  hasConflicts: boolean;
  conflictedFiles: string[];
}

export interface GitWorkspacePort {
  ensureWorkspace(input: {
    runId: string;
    remoteUrl: string;
    defaultBranch: string;
    branchName: string;
    expectedHeadSha?: string | null;
    auth: GitAuth;
    signal?: AbortSignal;
  }): Promise<{
    workspacePath: string;
    relativePath: string;
    baseSha: string;
    headSha: string;
    diverged: boolean;
  }>;
  resetToHead(workspacePath: string, expectedSha: string, signal?: AbortSignal): Promise<void>;
  ensureDirectory?(workspacePath: string, relativeDir: string): Promise<void>;
  validateChanges(
    workspacePath: string,
    signal?: AbortSignal,
    options?: { allowInheritedFromMergeHead?: boolean },
  ): Promise<WorkspaceValidation>;
  diffFiles(workspacePath: string, baseSha: string, headSha: string, signal?: AbortSignal): Promise<PullFile[]>;
  readFile(workspacePath: string, relativePath: string, ref?: string, signal?: AbortSignal): Promise<string | null>;
  commitAll(input: {
    workspacePath: string;
    message: string;
    authorName: string;
    authorEmail: string;
    runId: string;
    allowInheritedFromMergeHead?: boolean;
    signal?: AbortSignal;
  }): Promise<{ sha: string; files: PullFile[] } | null>;
  push(input: {
    workspacePath: string;
    branchName: string;
    expectedSha: string;
    auth: GitAuth;
    signal?: AbortSignal;
  }): Promise<{ sha: string }>;
  syncBaseAndTestMerge(input: {
    workspacePath: string;
    defaultBranch: string;
    branchName: string;
    auth: GitAuth;
    signal?: AbortSignal;
  }): Promise<MergeCheckResult>;
  startConflictMerge(input: {
    workspacePath: string;
    defaultBranch: string;
    auth: GitAuth;
    author?: { name: string; email: string };
    signal?: AbortSignal;
  }): Promise<{ baseSha: string; conflictedFiles: string[] }>;
  abortMergeIfActive(workspacePath: string, signal?: AbortSignal): Promise<void>;
  scanConflictMarkers(
    workspacePath: string,
    baseSha: string,
    headSha: string,
    signal?: AbortSignal,
  ): Promise<'clean' | 'present'>;
  isAncestor(
    workspacePath: string,
    ancestorSha: string,
    descendantSha: string,
    signal?: AbortSignal,
  ): Promise<boolean>;
  cleanup(workspacePath: string): Promise<void>;
}

function normalizeForCompare(pathValue: string): string {
  const resolved = resolve(pathValue);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isPathInside(rootCanonical: string, targetCanonical: string): boolean {
  const rel = relative(normalizeForCompare(rootCanonical), normalizeForCompare(targetCanonical));
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function normalizeGitPath(rawPath: string): string {
  return rawPath.replaceAll('\\', '/').replace(/^\.\//, '');
}

function isGitMetadataPath(rawPath: string): boolean {
  const normalized = normalizeGitPath(rawPath).replace(/\/+$/, '').toLowerCase();
  return normalized.split('/').includes('.git');
}

function isWorkflowPath(rawPath: string): boolean {
  const normalized = normalizeGitPath(rawPath).replace(/\/+$/, '').toLowerCase();
  return normalized === '.github/workflows' || normalized.startsWith('.github/workflows/');
}

function assertValidRunId(runId: string): void {
  if (!RUN_ID_PATTERN.test(runId)) {
    throw new Error(`Invalid runId "${runId}": must match ${RUN_ID_PATTERN.source}.`);
  }
}

function assertSafeRefName(name: string, label: string): void {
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

function assertSafeSha(sha: string, label: string): void {
  if (!SAFE_SHA_PATTERN.test(sha)) {
    throw new Error(`Invalid ${label} commit SHA.`);
  }
}

export function assertValidRemoteUrl(remoteUrl: string, allowLocalRemotes: boolean): void {
  if (remoteUrl.length === 0 || remoteUrl.trim() !== remoteUrl || remoteUrl.includes('\0') || remoteUrl.startsWith('-')) {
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
      !isWindowsDrivePath && (URL_SCHEME_PATTERN.test(remoteUrl) || /^[^/\\]+@[^/\\]+:/.test(remoteUrl));
    if (!hasSchemeOrScp && isAbsolute(remoteUrl) && existsSync(remoteUrl) && statSync(remoteUrl).isDirectory()) {
      return;
    }
  }

  throw new Error('Remote URL must use HTTPS without embedded credentials.');
}

function parseStatusPorcelainZ(stdout: string): PullFile[] {
  if (stdout.length === 0) {
    return [];
  }
  const tokens = stdout.split('\0');
  const files: PullFile[] = [];
  for (let i = 0; i < tokens.length; ) {
    const entry = tokens[i]!;
    i += 1;
    if (entry.length < 4) {
      continue;
    }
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

function parseNameStatusZ(stdout: string): PullFile[] {
  if (stdout.length === 0) {
    return [];
  }
  const tokens = stdout.split('\0');
  const files: PullFile[] = [];
  for (let i = 0; i < tokens.length; ) {
    const status = tokens[i]!;
    i += 1;
    if (status.length === 0) {
      continue;
    }
    if (status.startsWith('R') || status.startsWith('C')) {
      const oldPath = tokens[i]!;
      const newPath = tokens[i + 1]!;
      i += 2;
      files.push({
        path: normalizeGitPath(newPath),
        previousPath: normalizeGitPath(oldPath),
      });
    } else {
      const filePath = tokens[i]!;
      i += 1;
      files.push({ path: normalizeGitPath(filePath), previousPath: null });
    }
  }
  return files;
}

function parseMergeTreeConflictsZ(stdout: string): string[] {
  const tokens = stdout.split('\0');
  const conflicts: string[] = [];
  const seen = new Set<string>();
  // Token 0 is the merged tree OID; tokens 1..N up to the first empty token are conflicted paths.
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.length === 0) {
      break;
    }
    const normalized = normalizeGitPath(token);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      conflicts.push(normalized);
    }
  }
  return conflicts;
}

function parseSafeRelativeSegments(relativePath: string): string[] | null {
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
  if (segments.length === 0 || segments.some((s) => s === '..')) {
    return null;
  }
  return segments;
}

function checkSegmentsEscape(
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
        if (!isPathInside(workspaceCanonical, real)) {
          return { escaped: true, resolvedPath: null };
        }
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

function hashFile(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function hashFileOrNull(filePath: string): string | null {
  try {
    return hashFile(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

export function createGitWorkspacePort(options: {
  workspacesRoot: string;
  allowLocalRemotes?: boolean;
  exec?: GitRunner;
}): GitWorkspacePort {
  const allowLocalRemotes = options.allowLocalRemotes ?? false;
  const gitConfigHashes = new Map<string, string>();

  function ensureRootDir(): string {
    mkdirSync(options.workspacesRoot, { recursive: true });
    return realpathSync(options.workspacesRoot);
  }

  function git(
    cwd: string,
    args: readonly string[],
    opts: {
      auth?: GitAuth;
      env?: Record<string, string>;
      signal?: AbortSignal | undefined;
      expectedExitCodes?: readonly number[];
    } = {},
  ): Promise<{ stdout: string; stderr: string }> {
    const runOpts: Parameters<typeof runGit>[1] = { cwd };
    if (opts.auth !== undefined) runOpts.auth = opts.auth;
    if (opts.env !== undefined) runOpts.env = opts.env;
    if (opts.signal !== undefined) runOpts.signal = opts.signal;
    if (opts.expectedExitCodes !== undefined) runOpts.expectedExitCodes = opts.expectedExitCodes;
    if (options.exec !== undefined) runOpts.exec = options.exec;
    return runGit(args, runOpts);
  }

  function snapshotGitConfig(workspacePath: string): void {
    const wsCanonical = realpathSync(workspacePath);
    const configPath = join(wsCanonical, '.git', 'config');
    gitConfigHashes.set(normalizeForCompare(wsCanonical), hashFile(configPath));
  }

  async function configureWorkspaceGit(workspacePath: string, signal?: AbortSignal): Promise<void> {
    await git(workspacePath, ['config', '--local', 'core.hooksPath', nullHooksPath], { signal });
    await git(workspacePath, ['config', '--local', 'submodule.recurse', 'false'], { signal });
    snapshotGitConfig(workspacePath);
  }

  async function lookupRemoteBranchSha(
    cwd: string,
    branchName: string,
    auth: GitAuth,
    signal?: AbortSignal,
  ): Promise<string | null> {
    const { stdout } = await git(cwd, ['ls-remote', '--heads', '--', 'origin', `refs/heads/${branchName}`], {
      auth,
      signal,
    });
    const trimmed = stdout.trim();
    if (trimmed.length === 0) {
      return null;
    }
    return trimmed.split(/\s+/)[0]!;
  }

  async function isAncestor(
    workspacePath: string,
    ancestorSha: string,
    descendantSha: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    try {
      await git(workspacePath, ['merge-base', '--is-ancestor', ancestorSha, descendantSha], {
        signal,
        expectedExitCodes: [1],
      });
      return true;
    } catch (error) {
      if (error instanceof GitExecError && (error.code === 1 || error.code === 128)) {
        return false;
      }
      throw error;
    }
  }

  async function abortMergeIfActive(workspacePath: string, signal?: AbortSignal): Promise<void> {
    if (existsSync(join(workspacePath, '.git', 'MERGE_HEAD'))) {
      await git(workspacePath, ['merge', '--abort'], { signal });
    }
  }

  async function resetToHead(workspacePath: string, expectedSha: string, signal?: AbortSignal): Promise<void> {
    assertSafeSha(expectedSha, 'expectedSha');
    await abortMergeIfActive(workspacePath, signal);
    await git(workspacePath, ['reset', '--hard', expectedSha], { signal });
    await git(workspacePath, ['clean', '-fd'], { signal });
  }

  async function checkoutClean(
    workspacePath: string,
    branchName: string,
    targetRef: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await abortMergeIfActive(workspacePath, signal);
    await git(workspacePath, ['checkout', '--no-track', '-B', branchName, targetRef], { signal });
    await git(workspacePath, ['reset', '--hard', targetRef], { signal });
    await git(workspacePath, ['clean', '-fd'], { signal });
    snapshotGitConfig(workspacePath);
  }

  async function ensureWorkspace(input: {
    runId: string;
    remoteUrl: string;
    defaultBranch: string;
    branchName: string;
    expectedHeadSha?: string | null;
    auth: GitAuth;
    signal?: AbortSignal;
  }): Promise<{
    workspacePath: string;
    relativePath: string;
    baseSha: string;
    headSha: string;
    diverged: boolean;
  }> {
    assertValidRunId(input.runId);
    assertValidRemoteUrl(input.remoteUrl, allowLocalRemotes);
    assertSafeRefName(input.defaultBranch, 'defaultBranch');
    assertSafeRefName(input.branchName, 'branchName');
    const expectedHeadSha = input.expectedHeadSha ?? null;
    if (expectedHeadSha !== null) {
      assertSafeSha(expectedHeadSha, 'expectedHeadSha');
    }

    const rootCanonical = ensureRootDir();
    const relativePath = input.runId;
    const workspacePath = join(rootCanonical, relativePath);
    const hasGitDir = existsSync(join(workspacePath, '.git'));

    if (!hasGitDir) {
      if (existsSync(workspacePath)) {
        await rm(workspacePath, { recursive: true, force: true });
      }
      await git(
        rootCanonical,
        ['clone', '--branch', input.defaultBranch, '--single-branch', '--no-tags', '--', input.remoteUrl, workspacePath],
        { auth: input.auth, signal: input.signal },
      );
      await configureWorkspaceGit(workspacePath, input.signal);

      const baseSha = (
        await git(workspacePath, ['rev-parse', `refs/remotes/origin/${input.defaultBranch}`], { signal: input.signal })
      ).stdout.trim();

      const remoteBranchSha = await lookupRemoteBranchSha(workspacePath, input.branchName, input.auth, input.signal);
      let diverged = false;

      if (remoteBranchSha !== null) {
        await git(
          workspacePath,
          ['fetch', '--no-tags', 'origin', `+refs/heads/${input.branchName}:refs/remotes/origin/${input.branchName}`],
          { auth: input.auth, signal: input.signal },
        );
        await git(
          workspacePath,
          ['checkout', '--no-track', '-B', input.branchName, `refs/remotes/origin/${input.branchName}`],
          { signal: input.signal },
        );
        if (expectedHeadSha !== null && expectedHeadSha !== remoteBranchSha) {
          diverged = !(await isAncestor(workspacePath, expectedHeadSha, remoteBranchSha, input.signal));
        }
      } else {
        await git(
          workspacePath,
          ['checkout', '--no-track', '-B', input.branchName, `refs/remotes/origin/${input.defaultBranch}`],
          { signal: input.signal },
        );
      }

      snapshotGitConfig(workspacePath);
      const headSha = (await git(workspacePath, ['rev-parse', 'HEAD'], { signal: input.signal })).stdout.trim();
      return { workspacePath, relativePath, baseSha, headSha, diverged };
    }

    // Existing workspace: refresh configuration and fetch remote state without clobbering diverged commits.
    await configureWorkspaceGit(workspacePath, input.signal);
    await git(
      workspacePath,
      ['fetch', '--no-tags', 'origin', `+refs/heads/${input.defaultBranch}:refs/remotes/origin/${input.defaultBranch}`],
      { auth: input.auth, signal: input.signal },
    );

    const baseSha = (
      await git(workspacePath, ['rev-parse', `refs/remotes/origin/${input.defaultBranch}`], { signal: input.signal })
    ).stdout.trim();

    const localHeadSha = (await git(workspacePath, ['rev-parse', 'HEAD'], { signal: input.signal })).stdout.trim();
    const remoteBranchSha = await lookupRemoteBranchSha(workspacePath, input.branchName, input.auth, input.signal);

    if (remoteBranchSha !== null) {
      await git(
        workspacePath,
        ['fetch', '--no-tags', 'origin', `+refs/heads/${input.branchName}:refs/remotes/origin/${input.branchName}`],
        { auth: input.auth, signal: input.signal },
      );

      if (await isAncestor(workspacePath, localHeadSha, remoteBranchSha, input.signal)) {
        if (expectedHeadSha !== null && !(await isAncestor(workspacePath, expectedHeadSha, remoteBranchSha, input.signal))) {
          return { workspacePath, relativePath, baseSha, headSha: localHeadSha, diverged: true };
        }
        await checkoutClean(workspacePath, input.branchName, remoteBranchSha, input.signal);
        return { workspacePath, relativePath, baseSha, headSha: remoteBranchSha, diverged: false };
      }

      if (!(await isAncestor(workspacePath, remoteBranchSha, localHeadSha, input.signal))) {
        return { workspacePath, relativePath, baseSha, headSha: localHeadSha, diverged: true };
      }

      const targetSha = expectedHeadSha ?? localHeadSha;
      if (!(await isAncestor(workspacePath, targetSha, localHeadSha, input.signal))) {
        return { workspacePath, relativePath, baseSha, headSha: localHeadSha, diverged: true };
      }
      await checkoutClean(workspacePath, input.branchName, targetSha, input.signal);
      return { workspacePath, relativePath, baseSha, headSha: targetSha, diverged: false };
    }

    const fallbackRef = expectedHeadSha ?? localHeadSha;
    await checkoutClean(workspacePath, input.branchName, fallbackRef, input.signal);
    const headSha = (await git(workspacePath, ['rev-parse', 'HEAD'], { signal: input.signal })).stdout.trim();
    return { workspacePath, relativePath, baseSha, headSha, diverged: false };
  }

  async function readLocalGitConfigValue(
    workspacePath: string,
    key: string,
    signal?: AbortSignal,
  ): Promise<string | null> {
    try {
      const { stdout } = await git(workspacePath, ['config', '--local', '--get', key], {
        signal,
        expectedExitCodes: [1],
      });
      return stdout.trim();
    } catch (error) {
      if (error instanceof GitExecError && error.code === 1) {
        return null;
      }
      throw error;
    }
  }

  async function readGitObjectOid(
    workspacePath: string,
    spec: string,
    signal?: AbortSignal,
  ): Promise<string | null> {
    try {
      const { stdout } = await git(workspacePath, ['rev-parse', '--verify', '--quiet', spec], {
        signal,
        expectedExitCodes: [1],
      });
      return stdout.trim();
    } catch (error) {
      if (error instanceof GitExecError && (error.code === 1 || error.code === 128)) {
        return null;
      }
      throw error;
    }
  }

  async function readWorktreeBlobOid(
    wsCanonical: string,
    workspacePath: string,
    gitPath: string,
    signal?: AbortSignal,
  ): Promise<{ ok: true; oid: string | null } | { ok: false }> {
    const segments = parseSafeRelativeSegments(gitPath);
    if (segments === null || checkSegmentsEscape(wsCanonical, segments).escaped) {
      return { ok: false };
    }
    const targetPath = join(wsCanonical, ...segments);
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(targetPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { ok: true, oid: null };
      }
      throw error;
    }
    if (!stat.isFile()) {
      return { ok: false };
    }
    const { stdout } = await git(workspacePath, ['hash-object', '--', gitPath], { signal });
    return { ok: true, oid: stdout.trim() };
  }

  async function isInheritedFromMerge(
    wsCanonical: string,
    workspacePath: string,
    gitPath: string,
    unmergedPaths: ReadonlySet<string>,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (unmergedPaths.has(gitPath)) {
      return false;
    }
    const worktree = await readWorktreeBlobOid(wsCanonical, workspacePath, gitPath, signal);
    if (!worktree.ok) {
      return false;
    }
    const indexOid = await readGitObjectOid(workspacePath, `:0:${gitPath}`, signal);
    if (indexOid !== worktree.oid) {
      return false;
    }
    const mergeHeadOid = await readGitObjectOid(workspacePath, `MERGE_HEAD:${gitPath}`, signal);
    if (indexOid === mergeHeadOid) {
      return true;
    }
    const headOid = await readGitObjectOid(workspacePath, `HEAD:${gitPath}`, signal);
    return indexOid === headOid;
  }

  async function validateChanges(
    workspacePath: string,
    signal?: AbortSignal,
    validateOptions?: { allowInheritedFromMergeHead?: boolean },
  ): Promise<WorkspaceValidation> {
    const wsCanonical = realpathSync(workspacePath);
    const forbiddenPaths: string[] = [];
    const escapePaths: string[] = [];

    // Detect direct tampering with .git/config or .git/hooks that `git status` does not report.
    const configPath = join(wsCanonical, '.git', 'config');
    const baselineHash = gitConfigHashes.get(normalizeForCompare(wsCanonical));
    const currentConfigHash = hashFileOrNull(configPath);
    if (currentConfigHash === null) {
      forbiddenPaths.push('.git/config');
    } else if (baselineHash !== undefined) {
      if (currentConfigHash !== baselineHash) {
        forbiddenPaths.push('.git/config');
      }
    } else {
      const hooksPath = await readLocalGitConfigValue(workspacePath, 'core.hooksPath', signal);
      const subRecurse = await readLocalGitConfigValue(workspacePath, 'submodule.recurse', signal);
      if (hooksPath !== nullHooksPath || subRecurse !== 'false') {
        forbiddenPaths.push('.git/config');
      }
    }

    const hooksDir = join(wsCanonical, '.git', 'hooks');
    if (existsSync(hooksDir)) {
      for (const entry of readdirSync(hooksDir)) {
        if (!entry.endsWith('.sample')) {
          forbiddenPaths.push(`.git/hooks/${entry}`);
        }
      }
    }

    const { stdout } = await git(workspacePath, ['status', '--porcelain=v1', '-z', '-uall'], { signal });
    const files = parseStatusPorcelainZ(stdout);

    const allowInherited =
      validateOptions?.allowInheritedFromMergeHead === true && existsSync(join(wsCanonical, '.git', 'MERGE_HEAD'));
    let unmergedPaths: Set<string> | null = null;
    async function getUnmergedPaths(): Promise<Set<string>> {
      if (unmergedPaths === null) {
        const { stdout: unmergedStdout } = await git(workspacePath, ['diff', '--name-only', '--diff-filter=U', '-z'], {
          signal,
        });
        unmergedPaths = new Set(
          unmergedStdout
            .split('\0')
            .filter((entry) => entry.length > 0)
            .map(normalizeGitPath),
        );
      }
      return unmergedPaths;
    }

    async function checkProtectedPath(rawPath: string): Promise<void> {
      if (isGitMetadataPath(rawPath)) {
        forbiddenPaths.push(rawPath);
      } else if (isWorkflowPath(rawPath)) {
        if (
          !allowInherited ||
          !(await isInheritedFromMerge(wsCanonical, workspacePath, rawPath, await getUnmergedPaths(), signal))
        ) {
          forbiddenPaths.push(rawPath);
        }
      }
    }

    for (const file of files) {
      await checkProtectedPath(file.path);
      if (file.path.endsWith('/') && existsSync(join(wsCanonical, file.path, '.git'))) {
        forbiddenPaths.push(`${file.path}.git`);
      }
      if (file.previousPath !== null) {
        await checkProtectedPath(file.previousPath);
      }
    }

    if (forbiddenPaths.length > 0) {
      return { ok: false, code: 'FORBIDDEN_PATH_MODIFIED', paths: [...new Set(forbiddenPaths)] };
    }

    for (const file of files) {
      const segments = parseSafeRelativeSegments(file.path);
      if (segments === null || checkSegmentsEscape(wsCanonical, segments).escaped) {
        escapePaths.push(file.path);
      }
    }

    if (escapePaths.length > 0) {
      return { ok: false, code: 'WORKSPACE_ESCAPE', paths: [...new Set(escapePaths)] };
    }

    return { ok: true, files };
  }

  async function diffFiles(
    workspacePath: string,
    baseSha: string,
    headSha: string,
    signal?: AbortSignal,
  ): Promise<PullFile[]> {
    assertSafeSha(baseSha, 'baseSha');
    assertSafeSha(headSha, 'headSha');
    const { stdout } = await git(workspacePath, ['diff', '--name-status', '-M', '-z', `${baseSha}..${headSha}`], {
      signal,
    });
    return parseNameStatusZ(stdout);
  }

  async function readFile(
    workspacePath: string,
    relativePath: string,
    ref?: string,
    signal?: AbortSignal,
  ): Promise<string | null> {
    const segments = parseSafeRelativeSegments(relativePath);
    if (segments === null) {
      throw new Error(`WORKSPACE_ESCAPE: Path "${relativePath}" escapes workspace root.`);
    }
    const normalized = segments.join('/');

    if (ref !== undefined) {
      assertSafeRefName(ref, 'ref');
      try {
        const { stdout } = await git(workspacePath, ['show', `${ref}:${normalized}`], { signal });
        return stdout;
      } catch (error) {
        if (error instanceof GitExecError && error.code === 128) {
          return null;
        }
        throw error;
      }
    }

    const wsCanonical = realpathSync(workspacePath);
    const check = checkSegmentsEscape(wsCanonical, segments);
    if (check.escaped) {
      throw new Error(`WORKSPACE_ESCAPE: Path "${relativePath}" escapes workspace root.`);
    }
    if (check.resolvedPath === null) {
      return null;
    }

    return readFileSync(check.resolvedPath, 'utf8');
  }

  async function commitAll(input: {
    workspacePath: string;
    message: string;
    authorName: string;
    authorEmail: string;
    runId: string;
    allowInheritedFromMergeHead?: boolean;
    signal?: AbortSignal;
  }): Promise<{ sha: string; files: PullFile[] } | null> {
    const validation = await validateChanges(
      input.workspacePath,
      input.signal,
      input.allowInheritedFromMergeHead ? { allowInheritedFromMergeHead: true } : undefined,
    );
    if (!validation.ok) {
      throw new Error(`${validation.code}: ${validation.paths.join(', ')}`);
    }

    await git(input.workspacePath, ['add', '-A'], { signal: input.signal });
    const { stdout: stagedStdout } = await git(
      input.workspacePath,
      ['diff', '--cached', '--name-status', '-M', '-z'],
      { signal: input.signal },
    );
    const files = parseNameStatusZ(stagedStdout);
    const mergeInProgress = existsSync(join(input.workspacePath, '.git', 'MERGE_HEAD'));
    if (files.length === 0 && !mergeInProgress) {
      return null;
    }

    const trailer = `Software-Factory-Run: ${input.runId}`;
    const trimmedMessage = input.message.trimEnd();
    const commitMessage = trimmedMessage.includes(trailer) ? trimmedMessage : `${trimmedMessage}\n\n${trailer}`;

    await git(input.workspacePath, ['commit', '-m', commitMessage], {
      env: {
        GIT_AUTHOR_NAME: input.authorName,
        GIT_AUTHOR_EMAIL: input.authorEmail,
        GIT_COMMITTER_NAME: input.authorName,
        GIT_COMMITTER_EMAIL: input.authorEmail,
      },
      signal: input.signal,
    });

    const sha = (await git(input.workspacePath, ['rev-parse', 'HEAD'], { signal: input.signal })).stdout.trim();
    return { sha, files };
  }

  async function push(input: {
    workspacePath: string;
    branchName: string;
    expectedSha: string;
    auth: GitAuth;
    signal?: AbortSignal;
  }): Promise<{ sha: string }> {
    assertSafeRefName(input.branchName, 'branchName');
    assertSafeSha(input.expectedSha, 'expectedSha');
    await git(input.workspacePath, ['push', '--', 'origin', `${input.expectedSha}:refs/heads/${input.branchName}`], {
      auth: input.auth,
      signal: input.signal,
    });
    return { sha: input.expectedSha };
  }

  async function syncBaseAndTestMerge(input: {
    workspacePath: string;
    defaultBranch: string;
    branchName: string;
    auth: GitAuth;
    signal?: AbortSignal;
  }): Promise<MergeCheckResult> {
    assertSafeRefName(input.defaultBranch, 'defaultBranch');
    assertSafeRefName(input.branchName, 'branchName');

    await git(
      input.workspacePath,
      ['fetch', '--no-tags', 'origin', `+refs/heads/${input.defaultBranch}:refs/remotes/origin/${input.defaultBranch}`],
      { auth: input.auth, signal: input.signal },
    );

    const baseRef = `refs/remotes/origin/${input.defaultBranch}`;
    const baseSha = (await git(input.workspacePath, ['rev-parse', baseRef], { signal: input.signal })).stdout.trim();
    const headSha = (await git(input.workspacePath, ['rev-parse', 'HEAD'], { signal: input.signal })).stdout.trim();
    const behindRaw = (
      await git(input.workspacePath, ['rev-list', '--count', `HEAD..${baseRef}`], { signal: input.signal })
    ).stdout.trim();
    const behindCount = Number.parseInt(behindRaw, 10);

    try {
      await git(
        input.workspacePath,
        ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', 'HEAD', baseRef],
        { signal: input.signal, expectedExitCodes: [1] },
      );
      return { baseSha, headSha, behindCount, hasConflicts: false, conflictedFiles: [] };
    } catch (error) {
      if (error instanceof GitExecError && error.code === 1) {
        return { baseSha, headSha, behindCount, hasConflicts: true, conflictedFiles: parseMergeTreeConflictsZ(error.stdout) };
      }
      throw error;
    }
  }

  async function startConflictMerge(input: {
    workspacePath: string;
    defaultBranch: string;
    auth: GitAuth;
    author?: { name: string; email: string };
    signal?: AbortSignal;
  }): Promise<{ baseSha: string; conflictedFiles: string[] }> {
    assertSafeRefName(input.defaultBranch, 'defaultBranch');

    await git(
      input.workspacePath,
      ['fetch', '--no-tags', 'origin', `+refs/heads/${input.defaultBranch}:refs/remotes/origin/${input.defaultBranch}`],
      { auth: input.auth, signal: input.signal },
    );

    const baseRef = `refs/remotes/origin/${input.defaultBranch}`;
    const baseSha = (await git(input.workspacePath, ['rev-parse', baseRef], { signal: input.signal })).stdout.trim();
    const author = input.author ?? DEFAULT_MERGE_AUTHOR;

    try {
      await git(input.workspacePath, ['merge', '--no-commit', '--no-ff', baseRef], {
        env: {
          GIT_AUTHOR_NAME: author.name,
          GIT_AUTHOR_EMAIL: author.email,
          GIT_COMMITTER_NAME: author.name,
          GIT_COMMITTER_EMAIL: author.email,
        },
        signal: input.signal,
        expectedExitCodes: [1],
      });
    } catch (error) {
      if (!(error instanceof GitExecError && error.code === 1)) {
        throw error;
      }
    }

    const { stdout } = await git(input.workspacePath, ['diff', '--name-only', '--diff-filter=U', '-z'], {
      signal: input.signal,
    });
    const conflictedFiles = stdout
      .split('\0')
      .filter((entry) => entry.length > 0)
      .map(normalizeGitPath);

    return { baseSha, conflictedFiles };
  }

  async function scanConflictMarkers(
    workspacePath: string,
    baseSha: string,
    headSha: string,
    signal?: AbortSignal,
  ): Promise<'clean' | 'present'> {
    const files = await diffFiles(workspacePath, baseSha, headSha, signal);
    for (const file of files) {
      const content = await readFile(workspacePath, file.path, headSha, signal);
      if (content !== null && CONFLICT_MARKER_PATTERN.test(content)) {
        return 'present';
      }
    }
    return 'clean';
  }

  async function cleanup(workspacePath: string): Promise<void> {
    const rootCanonical = existsSync(options.workspacesRoot)
      ? realpathSync(options.workspacesRoot)
      : resolve(options.workspacesRoot);
    const resolvedTarget = resolve(workspacePath);
    const parentDir = dirname(resolvedTarget);
    const childName = basename(resolvedTarget);

    if (childName.length === 0 || !existsSync(parentDir)) {
      throw new Error(`WORKSPACE_ESCAPE: Refusing to clean path "${workspacePath}" outside workspaces root.`);
    }

    const parentCanonical = realpathSync(parentDir);
    if (normalizeForCompare(parentCanonical) !== normalizeForCompare(rootCanonical)) {
      throw new Error(`WORKSPACE_ESCAPE: Refusing to clean path "${workspacePath}" outside workspaces root.`);
    }

    const safeTarget = join(rootCanonical, childName);
    gitConfigHashes.delete(normalizeForCompare(safeTarget));
    await rm(safeTarget, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  }

  async function ensureDirectory(workspacePath: string, relativeDir: string): Promise<void> {
    const rootCanonical = existsSync(options.workspacesRoot)
      ? realpathSync(options.workspacesRoot)
      : resolve(options.workspacesRoot);
    const resolvedWorkspace = resolve(workspacePath);
    if (!existsSync(resolvedWorkspace)) {
      throw new Error(`WORKSPACE_ESCAPE: Workspace "${workspacePath}" does not exist.`);
    }
    const workspaceCanonical = realpathSync(resolvedWorkspace);
    if (!isPathInside(rootCanonical, workspaceCanonical)) {
      throw new Error(`WORKSPACE_ESCAPE: Workspace "${workspacePath}" is outside workspaces root.`);
    }

    const normalized = normalizeGitPath(relativeDir).replace(/\/+$/, '');
    if (
      normalized.length === 0 ||
      normalized.startsWith('/') ||
      normalized.includes('\0') ||
      WINDOWS_DRIVE_PATTERN.test(normalized)
    ) {
      throw new Error(`WORKSPACE_ESCAPE: Invalid relative directory "${relativeDir}".`);
    }

    const segments = normalized.split('/');
    if (segments.some((seg) => seg.length === 0 || seg === '.' || seg === '..')) {
      throw new Error(`WORKSPACE_ESCAPE: Unsafe path traversal in "${relativeDir}".`);
    }

    let current = workspaceCanonical;
    let builtRel = '';
    for (const seg of segments) {
      builtRel = builtRel.length === 0 ? seg : `${builtRel}/${seg}`;
      if (isGitMetadataPath(builtRel) || isWorkflowPath(builtRel)) {
        throw new Error(`FORBIDDEN_PATH_MODIFIED: Refusing to create protected directory "${builtRel}".`);
      }
      current = join(current, seg);
      let stat: ReturnType<typeof lstatSync> | null = null;
      try {
        stat = lstatSync(current);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      if (stat !== null) {
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
          throw new Error(`WORKSPACE_ESCAPE: Refusing to traverse non-directory or symlink "${builtRel}".`);
        }
        const canonical = realpathSync(current);
        if (!isPathInside(workspaceCanonical, canonical)) {
          throw new Error(`WORKSPACE_ESCAPE: Directory "${builtRel}" resolves outside workspace.`);
        }
      } else {
        mkdirSync(current);
        const canonical = realpathSync(current);
        if (!isPathInside(workspaceCanonical, canonical)) {
          throw new Error(`WORKSPACE_ESCAPE: Created directory "${builtRel}" resolves outside workspace.`);
        }
      }
    }
  }

  return {
    ensureWorkspace,
    resetToHead,
    ensureDirectory,
    validateChanges,
    diffFiles,
    readFile,
    commitAll,
    push,
    syncBaseAndTestMerge,
    startConflictMerge,
    abortMergeIfActive,
    scanConflictMarkers,
    isAncestor,
    cleanup,
  };
}
