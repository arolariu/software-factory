import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import type { VerifiedSourceDto } from '../../../../../../shared/slices/repo-connectors/schemas.js';
import type { PullFile, RefreshOutcome, WorkspaceAccess } from '../../../types.js';
import { GitExecError, nullHooksPath, runGit, type GitAuth, type GitRunner } from '../git-exec.js';
import {
  assertSafeRefName,
  assertSafeSha,
  assertValidRemoteUrl,
  assertValidRunId,
  checkSegmentsEscape,
  CONFLICT_MARKER_PATTERN,
  DEFAULT_MERGE_AUTHOR,
  hashFile,
  hashFileOrNull,
  isGitMetadataPath,
  isPathInside,
  isWorkflowPath,
  normalizeForCompare,
  normalizeGitPath,
  parseMergeTreeConflictsZ,
  parseNameStatusZ,
  parseSafeRelativeSegments,
  parseStatusPorcelainZ,
  runBranchName,
  WINDOWS_DRIVE_PATTERN,
} from './git-ops.js';

export { runBranchName };

export class PlanningSourceError extends Error {}

/** Where a run's local clone is and which commits it was prepared from. */
export interface WorkspaceSnapshot {
  branchName: string;
  relativePath: string;
  baseSha: string;
  headSha: string;
}

/** Result of validating working-tree edits against protected paths and symlink escapes. */
export type WorkspaceValidation =
  | { ok: true; files: PullFile[] }
  | { ok: false; code: 'FORBIDDEN_PATH_MODIFIED' | 'WORKSPACE_ESCAPE'; paths: string[] };

/** Result of `git merge-tree --write-tree` conflict inspection against the default branch. */
export interface MergeCheckResult {
  baseSha: string;
  headSha: string;
  behindCount: number;
  hasConflicts: boolean;
  conflictedFiles: string[];
}

interface WorkspaceRequest {
  runId: string;
  remoteUrl: string | null;
  defaultBranch: string;
  branchName: string;
  expectedHeadSha?: string | null;
  auth: WorkspaceAccess;
  launch?: RefreshOutcome;
  signal?: AbortSignal;
}

/** Port managing isolated local Git clones, protected-path validation, commits, and pushes. */
export interface GitWorkspacePort {
  ensureWorkspace(input: WorkspaceRequest): Promise<{
    workspacePath: string;
    relativePath: string;
    baseSha: string;
    headSha: string;
    diverged: boolean;
    staleReason?: NonNullable<GitExecError['transient']>;
  }>;
  resetToHead(workspacePath: string, expectedSha: string, signal?: AbortSignal): Promise<void>;
  ensureDirectory?(workspacePath: string, relativeDir: string): Promise<void>;
  validateChanges(
    workspacePath: string,
    signal?: AbortSignal,
    options?: { allowInheritedFromMergeHead?: boolean },
  ): Promise<WorkspaceValidation>;
  diffFiles(
    workspacePath: string,
    baseSha: string,
    headSha: string,
    signal?: AbortSignal,
  ): Promise<PullFile[]>;
  readFile(
    workspacePath: string,
    relativePath: string,
    ref?: string,
    signal?: AbortSignal,
  ): Promise<string | null>;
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
    auth: WorkspaceAccess;
    signal?: AbortSignal;
  }): Promise<{ sha: string }>;
  syncBaseAndTestMerge(input: {
    workspacePath: string;
    defaultBranch: string;
    branchName: string;
    auth: WorkspaceAccess;
    signal?: AbortSignal;
  }): Promise<MergeCheckResult>;
  startConflictMerge(input: {
    workspacePath: string;
    defaultBranch: string;
    auth: WorkspaceAccess;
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

/** Creates a {@link GitWorkspacePort} rooted at `options.workspacesRoot`. */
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
    await git(workspacePath, ['config', '--local', 'core.longpaths', 'true'], { signal });
    snapshotGitConfig(workspacePath);
  }

  async function checkOrigin(path: string, remote: string, signal?: AbortSignal) {
    for (const flags of [[], ['--push']]) {
      const { stdout } = await git(path, ['remote', 'get-url', ...flags, '--all', 'origin'], { signal });
      const url = stdout.trimEnd();
      if (url !== remote && !(allowLocalRemotes && normalizeForCompare(url) === normalizeForCompare(remote))) {
        throw new PlanningSourceError('The workspace Git origin no longer matches the connection. Stop the run and start a new one.');
      }
    }
  }

  async function refreshBase(path: string, remote: string, branch: string, auth: GitAuth, signal?: AbortSignal) {
    if (auth.seed) await checkOrigin(path, remote, signal);
    await fetchBase(path, branch, auth, signal);
  }

  async function lookupRemoteBranchSha(
    cwd: string,
    branchName: string,
    auth: GitAuth,
    signal?: AbortSignal,
  ): Promise<string | null> {
    const { stdout } = await git(
      cwd,
      ['ls-remote', '--heads', '--', 'origin', `refs/heads/${branchName}`],
      { auth, signal },
    );
    const trimmed = stdout.trim();
    return trimmed.length === 0 ? null : trimmed.split(/\s+/)[0]!;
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
      if (error instanceof GitExecError && (error.code === 1 || error.code === 128)) return false;
      throw error;
    }
  }

  async function abortMergeIfActive(workspacePath: string, signal?: AbortSignal): Promise<void> {
    if (existsSync(join(workspacePath, '.git', 'MERGE_HEAD'))) {
      await git(workspacePath, ['merge', '--abort'], { signal });
    }
  }

  async function resetToHead(
    workspacePath: string,
    expectedSha: string,
    signal?: AbortSignal,
  ): Promise<void> {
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

  async function launchBase(path: string, branch: string, auth: GitAuth, cloned: boolean,
    seed: VerifiedSourceDto | undefined, signal?: AbortSignal) {
    const tracking = `refs/remotes/origin/${branch}^{commit}`;
    const tip = async () => (await git(path, ['rev-parse', '--verify', tracking], { signal })).stdout.trim();
    if (seed && (seed.branch !== branch || seed.sha !== await tip())) {
      throw new PlanningSourceError('The workspace did not match the verified source. Retry planning.');
    }
    if (!cloned) {
      try {
        await fetchBase(path, branch, auth, signal);
      } catch (error) {
        signal?.throwIfAborted();
        if (!seed || !(error instanceof GitExecError) || !error.transient) throw error;
        // A failed fetch can already have moved the tracking ref. Only the retained commit is eligible; seeding
        // hashed every copied object, so prove that commit's history is complete without rehashing it.
        await git(path, ['fsck', '--connectivity-only', '--no-dangling', '--no-progress', seed.sha], { signal });
        return { baseSha: seed.sha, staleReason: error.transient } as const;
      }
    }
    return { baseSha: await tip() };
  }

  async function hasOwnerChanges(path: string, signal?: AbortSignal) {
    // Without an index the seed was never fully checked out, so only untracked files count. An interrupted first
    // checkout can leave factory files here too; those still hold the launch for the owner to inspect.
    const indexed = existsSync(join(path, '.git', 'index'));
    const { stdout } = await git(path, ['status', '--porcelain', '--untracked-files=normal'], { signal });
    if (stdout.split('\n').some(line => line && (indexed || line.startsWith('??')))) return true;
    // Assume-unchanged (lowercase tag) and skip-worktree (S) entries hide edits from status.
    const flags = (await git(path, ['ls-files', '-v'], { signal })).stdout;
    return flags.split('\n').some(line => /^(?:[a-z]|S) /u.test(line));
  }

  async function checkoutLaunch(input: WorkspaceRequest, workspacePath: string, remote: string, auth: GitAuth,
    cloned: boolean, seed?: VerifiedSourceDto) {
    const { defaultBranch, branchName, signal } = input;
    await checkOrigin(workspacePath, remote, signal);
    const selected = await launchBase(workspacePath, defaultBranch, auth, cloned, seed, signal);
    const { baseSha } = selected;
    if (await lookupRemoteBranchSha(workspacePath, branchName, auth, signal) !== null) {
      throw new PlanningSourceError('The remote run branch already exists. Check the branch or stop and start a new run.');
    }
    const local = await readGitObjectOid(workspacePath, `refs/heads/${branchName}`, signal);
    // A held launch leaves its branch at the older base; that branch has no work of its own to keep.
    if (local && local !== baseSha && !(await isAncestor(workspacePath, local, baseSha, signal))) {
      throw new PlanningSourceError('The local run branch already has work on it. Stop and start a new run.');
    }
    const args = local === baseSha ? ['checkout', '--no-overwrite-ignore', branchName]
      : ['checkout', '--no-overwrite-ignore', '--no-track', '-B', branchName, baseSha];
    await git(workspacePath, args, { signal });
    const headSha = (await git(workspacePath, ['rev-parse', '--verify', 'HEAD'], { signal })).stdout.trim();
    if (headSha !== baseSha) throw new PlanningSourceError('The planning checkout changed. Retry planning.');
    snapshotGitConfig(workspacePath);
    return { workspacePath, relativePath: input.runId, ...selected, headSha, diverged: false };
  }

  async function checkoutUnpublished(input: WorkspaceRequest, workspacePath: string, baseSha: string, localHead = baseSha) {
    const { branchName, signal } = input;
    const target = input.expectedHeadSha ?? localHead;
    const snapshot = { workspacePath, relativePath: input.runId, baseSha };
    const branch = await readGitObjectOid(workspacePath, `refs/heads/${branchName}`, signal);
    if (branch && branch !== target) return { ...snapshot, headSha: branch, diverged: true };
    // An expired workspace may be cloned again after the default moved or its history was rewritten.
    if (target !== localHead && await readGitObjectOid(workspacePath, `${target}^{commit}`, signal) !== target) {
      return { ...snapshot, headSha: localHead, diverged: true };
    }
    await checkoutClean(workspacePath, branchName, target, signal);
    const headSha = (await git(workspacePath, ['rev-parse', 'HEAD'], { signal })).stdout.trim();
    return { ...snapshot, headSha, diverged: headSha !== target };
  }

  async function ensureWorkspace(input: WorkspaceRequest) {
    assertValidRunId(input.runId);
    assertSafeRefName(input.defaultBranch, 'defaultBranch');
    assertSafeRefName(input.branchName, 'branchName');
    const expectedHeadSha = input.expectedHeadSha ?? null;
    if (expectedHeadSha !== null) assertSafeSha(expectedHeadSha, 'expectedHeadSha');

    const rootCanonical = ensureRootDir();
    const relativePath = input.runId;
    const workspacePath = join(rootCanonical, relativePath);
    const hasGitDir = existsSync(join(workspacePath, '.git'));

    if ('cloneInto' in input.auth) {
      if (input.remoteUrl !== null) throw new Error('Local Git does not accept a remote URL.');
      const transport = input.auth;
      const baseSha = await transport.head(input.defaultBranch);
      if (!baseSha) throw new Error('Target branch is missing.');
      const remote = await transport.head(input.branchName);
      if (remote !== expectedHeadSha) {
        return { workspacePath, relativePath, baseSha, headSha: remote ?? baseSha, diverged: true };
      }
      if (!hasGitDir) {
        await transport.cloneInto(workspacePath, input.defaultBranch, baseSha);
        await configureWorkspaceGit(workspacePath, input.signal);
      } else {
        if (realpathSync(workspacePath) !== workspacePath || !lstatSync(join(workspacePath, '.git')).isDirectory()) {
          throw new Error('WORKSPACE_ESCAPE: Invalid workspace directory.');
        }
        if (await transport.refresh(workspacePath, input.defaultBranch) !== baseSha) throw new Error('Target branch changed.');
      }
      if (remote && await transport.refresh(workspacePath, input.branchName) !== remote) throw new Error('Run branch changed.');
      const headSha = remote ?? baseSha;
      await checkoutClean(workspacePath, input.branchName, headSha, input.signal);
      return { workspacePath, relativePath, baseSha, headSha, diverged: false };
    }
    if (input.remoteUrl === null) throw new Error('Missing remote URL.');
    assertValidRemoteUrl(input.remoteUrl, allowLocalRemotes);
    if (hasGitDir && (realpathSync(workspacePath) !== workspacePath || !lstatSync(join(workspacePath, '.git')).isDirectory())) {
      throw new Error('WORKSPACE_ESCAPE: Invalid workspace directory.');
    }
    if (!hasGitDir) {
      if (existsSync(workspacePath)) await rm(workspacePath, { recursive: true, force: true });
      const source = input.launch?.kind === 'unavailable' ? undefined : input.launch?.source;
      const seeded = input.launch?.kind !== 'unavailable' &&
        await input.auth.seed?.(workspacePath, input.defaultBranch, input.remoteUrl, input.signal, source);
      if (!seeded) await git(
        rootCanonical,
        ['clone', '--no-local', '--branch', input.defaultBranch, '--single-branch', '--no-tags', '--', input.remoteUrl, workspacePath],
        { auth: input.auth, signal: input.signal },
      );
      await configureWorkspaceGit(workspacePath, input.signal);
      if (input.launch) return checkoutLaunch(input, workspacePath, input.remoteUrl, input.auth, !seeded, seeded ? source : undefined);
      if (seeded) await refreshBase(workspacePath, input.remoteUrl, input.defaultBranch, input.auth, input.signal);

      const baseSha = (
        await git(workspacePath, ['rev-parse', `refs/remotes/origin/${input.defaultBranch}`], { signal: input.signal })
      ).stdout.trim();
      const remoteBranchSha = await lookupRemoteBranchSha(workspacePath, input.branchName, input.auth, input.signal);
      if (remoteBranchSha === null) return checkoutUnpublished(input, workspacePath, baseSha);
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
      const diverged = expectedHeadSha !== null && expectedHeadSha !== remoteBranchSha &&
        !(await isAncestor(workspacePath, expectedHeadSha, remoteBranchSha, input.signal));
      snapshotGitConfig(workspacePath);
      const headSha = (await git(workspacePath, ['rev-parse', 'HEAD'], { signal: input.signal })).stdout.trim();
      return { workspacePath, relativePath, baseSha, headSha, diverged };
    }

    await configureWorkspaceGit(workspacePath, input.signal);
    if (input.launch) {
      // Planning resets the checkout, so never reuse a kept workspace that holds files nobody committed.
      if (await hasOwnerChanges(workspacePath, input.signal)) {
        throw new PlanningSourceError('The run workspace has uncommitted changes. Save them elsewhere, then stop and start a new run.');
      }
      return checkoutLaunch(input, workspacePath, input.remoteUrl, input.auth, false);
    }
    await refreshBase(workspacePath, input.remoteUrl, input.defaultBranch, input.auth, input.signal);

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

    return checkoutUnpublished(input, workspacePath, baseSha, localHeadSha);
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
      if (error instanceof GitExecError && error.code === 1) return null;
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
      if (error instanceof GitExecError && (error.code === 1 || error.code === 128)) return null;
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
    if (segments === null || checkSegmentsEscape(wsCanonical, segments).escaped) return { ok: false };
    const targetPath = join(wsCanonical, ...segments);
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(targetPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ok: true, oid: null };
      throw error;
    }
    if (!stat.isFile()) return { ok: false };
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
    if (unmergedPaths.has(gitPath)) return false;
    const worktree = await readWorktreeBlobOid(wsCanonical, workspacePath, gitPath, signal);
    if (!worktree.ok) return false;
    const indexOid = await readGitObjectOid(workspacePath, `:0:${gitPath}`, signal);
    if (indexOid !== worktree.oid) return false;
    const mergeHeadOid = await readGitObjectOid(workspacePath, `MERGE_HEAD:${gitPath}`, signal);
    if (indexOid === mergeHeadOid) return true;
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

    const configPath = join(wsCanonical, '.git', 'config');
    const baselineHash = gitConfigHashes.get(normalizeForCompare(wsCanonical));
    const currentConfigHash = hashFileOrNull(configPath);
    if (currentConfigHash === null) {
      forbiddenPaths.push('.git/config');
    } else if (baselineHash !== undefined) {
      if (currentConfigHash !== baselineHash) forbiddenPaths.push('.git/config');
    } else {
      const hooksPath = await readLocalGitConfigValue(workspacePath, 'core.hooksPath', signal);
      const subRecurse = await readLocalGitConfigValue(workspacePath, 'submodule.recurse', signal);
      if (hooksPath !== nullHooksPath || subRecurse !== 'false') forbiddenPaths.push('.git/config');
    }

    const hooksDir = join(wsCanonical, '.git', 'hooks');
    if (existsSync(hooksDir)) {
      for (const entry of readdirSync(hooksDir)) {
        if (!entry.endsWith('.sample')) forbiddenPaths.push(`.git/hooks/${entry}`);
      }
    }

    const { stdout } = await git(workspacePath, ['status', '--porcelain=v1', '-z', '-uall'], { signal });
    const files = parseStatusPorcelainZ(stdout);

    const allowInherited =
      validateOptions?.allowInheritedFromMergeHead === true &&
      existsSync(join(wsCanonical, '.git', 'MERGE_HEAD'));
    let unmergedPaths: Set<string> | null = null;
    async function getUnmergedPaths(): Promise<Set<string>> {
      if (unmergedPaths === null) {
        const { stdout: unmergedStdout } = await git(
          workspacePath,
          ['diff', '--name-only', '--diff-filter=U', '-z'],
          { signal },
        );
        unmergedPaths = new Set(
          unmergedStdout.split('\0').filter((entry) => entry.length > 0).map(normalizeGitPath),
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
      if (file.previousPath !== null) await checkProtectedPath(file.previousPath);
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
    const { stdout } = await git(
      workspacePath,
      ['diff', '--name-status', '-M', '-z', `${baseSha}..${headSha}`],
      { signal },
    );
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
        if (error instanceof GitExecError && error.code === 128) return null;
        throw error;
      }
    }

    const wsCanonical = realpathSync(workspacePath);
    const check = checkSegmentsEscape(wsCanonical, segments);
    if (check.escaped) {
      throw new Error(`WORKSPACE_ESCAPE: Path "${relativePath}" escapes workspace root.`);
    }
    if (check.resolvedPath === null) return null;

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
    if (files.length === 0 && !mergeInProgress) return null;

    const trailer = `Software-Factory-Run: ${input.runId}`;
    const trimmedMessage = input.message.trimEnd();
    const commitMessage = trimmedMessage.includes(trailer)
      ? trimmedMessage
      : `${trimmedMessage}\n\n${trailer}`;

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
    auth: WorkspaceAccess;
    signal?: AbortSignal;
  }): Promise<{ sha: string }> {
    assertSafeRefName(input.branchName, 'branchName');
    assertSafeSha(input.expectedSha, 'expectedSha');
    if ('publishBranch' in input.auth) {
      await input.auth.publishBranch(input.workspacePath, input.branchName, input.expectedSha);
      return { sha: input.expectedSha };
    }
    await git(
      input.workspacePath,
      ['push', '--', 'origin', `${input.expectedSha}:refs/heads/${input.branchName}`],
      { auth: input.auth, signal: input.signal },
    );
    return { sha: input.expectedSha };
  }

  async function fetchBase(workspacePath: string, branch: string, auth: WorkspaceAccess, signal?: AbortSignal) {
    if ('refresh' in auth) return auth.refresh(workspacePath, branch);
    return git(workspacePath, ['fetch', '--no-tags', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`],
      { auth, signal });
  }

  async function syncBaseAndTestMerge(input: {
    workspacePath: string;
    defaultBranch: string;
    branchName: string;
    auth: WorkspaceAccess;
    signal?: AbortSignal;
  }): Promise<MergeCheckResult> {
    assertSafeRefName(input.defaultBranch, 'defaultBranch');
    assertSafeRefName(input.branchName, 'branchName');

    await fetchBase(input.workspacePath, input.defaultBranch, input.auth, input.signal);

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
        return {
          baseSha,
          headSha,
          behindCount,
          hasConflicts: true,
          conflictedFiles: parseMergeTreeConflictsZ(error.stdout),
        };
      }
      throw error;
    }
  }

  async function startConflictMerge(input: {
    workspacePath: string;
    defaultBranch: string;
    auth: WorkspaceAccess;
    author?: { name: string; email: string };
    signal?: AbortSignal;
  }): Promise<{ baseSha: string; conflictedFiles: string[] }> {
    assertSafeRefName(input.defaultBranch, 'defaultBranch');

    await fetchBase(input.workspacePath, input.defaultBranch, input.auth, input.signal);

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
      if (!(error instanceof GitExecError && error.code === 1)) throw error;
    }

    const { stdout } = await git(
      input.workspacePath,
      ['diff', '--name-only', '--diff-filter=U', '-z'],
      { signal: input.signal },
    );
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
      if (content !== null && CONFLICT_MARKER_PATTERN.test(content)) return 'present';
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
