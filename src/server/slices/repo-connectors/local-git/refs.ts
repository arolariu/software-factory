import { closeSync, existsSync, lstatSync, openSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { ApiFailure } from '../../../core/http/problems.js';
import { gitText, LocalGitFailure } from './git.js';
import { checkRepository, type LocalRepository } from './repository.js';

export type GitRoot = Pick<LocalRepository, 'root' | 'gitDir' | 'identity'>;
export interface RefChange { ref: string; expected: string | null; next?: string }
const zero = '0'.repeat(40);
export const objectId = /^[a-f0-9]{40}$/;

export function branchRef(branch: string): string {
  if (!branch || /[\s\0\\~^:?*[\x7f]/u.test(branch) || branch.includes('..') ||
    branch.includes('@{') || branch.startsWith('-') || branch.endsWith('.') ||
    branch.split('/').some((part) => !part || part.startsWith('.') || part.endsWith('.lock'))) {
    throw new ApiFailure('INVALID_REQUEST');
  }
  return `refs/heads/${branch}`;
}

/** One observation only. Validate in caller order so a bad second ref cannot mask drift in the first. */
export async function observeHeads(repo: GitRoot, names: readonly [string] | readonly [string, string]) {
  checkRepository(repo);
  const refs = new Set(names.map(branchRef));
  const result = await gitText(repo.root, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)', ...refs]);
  const rows = result.split('\n');
  return (branch: string): string | null => {
    const ref = branchRef(branch);
    if (!refs.has(ref)) throw new ApiFailure('INVALID_REQUEST');
    const row = rows.find((line) => line.startsWith(`${ref}\0`));
    if (!row) return null;
    const [, sha, symbolic] = row.split('\0');
    if (symbolic || !sha || !objectId.test(sha)) throw new ApiFailure('LOCAL_GIT_UNSAFE');
    return sha;
  };
}

export async function branchHead(repo: GitRoot, branch: string): Promise<string | null> {
  const read = await observeHeads(repo, [branch]);
  return read(branch);
}

export async function isAncestor(repo: GitRoot, ancestor: string, tip: string): Promise<boolean> {
  if (!objectId.test(ancestor) || !objectId.test(tip)) throw new ApiFailure('INVALID_REQUEST');
  try {
    await gitText(repo.root, ['merge-base', '--is-ancestor', ancestor, tip]);
    return true;
  } catch (error) {
    if (error instanceof LocalGitFailure && error.exitCode === 1) return false;
    throw error;
  }
}

function worktreeDirs(repo: GitRoot) {
  const linked = join(repo.gitDir, 'worktrees');
  const dirs = [repo.gitDir];
  if (existsSync(linked)) {
    if (!lstatSync(linked).isDirectory()) throw new ApiFailure('LOCAL_GIT_UNSAFE');
    for (const entry of readdirSync(linked, { withFileTypes: true })) {
      if (!entry.isDirectory()) throw new ApiFailure('LOCAL_GIT_UNSAFE');
      dirs.push(join(linked, entry.name));
    }
  }
  return dirs;
}

export async function assertUnoccupied(repo: GitRoot, branches: readonly string[], locked?: readonly string[]): Promise<void> {
  checkRepository(repo);
  const refs = new Set(branches.map(branchRef));
  const records = await gitText(repo.root, ['worktree', 'list', '--porcelain', '-z']);
  const dirs = worktreeDirs(repo);
  const entries = records.split('\0\0').filter(Boolean);
  if (entries.length !== dirs.length || (locked && dirs.some((dir, i) => dir !== locked[i])) ||
    entries.some((entry) => {
      const fields = entry.split('\0');
      return !entry.startsWith('worktree ') || fields.some((line) => line.startsWith('prunable')) ||
        !fields.some((line) => line === 'bare' || line === 'detached' ||
          (line.startsWith('branch refs/heads/') && !refs.has(line.slice(7))));
    }) ||
    dirs.some((dir) => ['rebase-apply', 'rebase-merge', 'BISECT_START', 'MERGE_HEAD', 'CHERRY_PICK_HEAD',
      'REVERT_HEAD', 'sequencer', 'HEAD.lock', ...(locked ? [] : ['index.lock'])].some((name) => existsSync(join(dir, name))))) {
    throw new ApiFailure('LOCAL_GIT_CHECKED_OUT');
  }
}

/** Compare all old values before publishing any update. Only direct, fast-forward branch writes are allowed. */
export async function commitRefs(repo: GitRoot, changes: readonly RefChange[]): Promise<void> {
  checkRepository(repo);
  const commands: string[] = [];
  for (const { ref, expected, next } of changes) {
    const name = branchRef(ref);
    if ((expected !== null && !objectId.test(expected)) || (next !== undefined && !objectId.test(next))) {
      throw new ApiFailure('INVALID_REQUEST');
    }
    if (await branchHead(repo, ref) !== expected) throw new ApiFailure('LOCAL_GIT_DRIFT');
    if (next && expected && !(await isAncestor(repo, expected, next))) throw new ApiFailure('LOCAL_GIT_DRIFT');
    commands.push(next ? `update ${name}\0${next}\0${expected ?? zero}\0` : `verify ${name}\0${expected ?? zero}\0`);
  }
  // Git checkout takes index.lock before switching branches. Hold it in each real checkout
  // across the final occupancy read and ref transaction, never opening the owner's index.
  const dirs = worktreeDirs(repo);
  const locks: string[] = [];
  try {
    for (const dir of dirs) {
      if (dir === repo.root) continue;
      const lock = join(dir, 'index.lock');
      try {
        closeSync(openSync(lock, 'wx', 0o600));
        locks.push(lock);
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
          throw new ApiFailure('LOCAL_GIT_CHECKED_OUT');
        }
        throw new ApiFailure('LOCAL_GIT_UNAVAILABLE');
      }
    }
    await assertUnoccupied(repo, changes.filter((c) => c.next).map((c) => c.ref), dirs);
    await gitText(repo.root, ['update-ref', '--no-deref', '--stdin', '-z'], {
      input: `start\0${commands.join('')}prepare\0`,
      // A new worktree has no reservation in our index list. Check again while Git
      // holds the target ref locks, before allowing the transaction to commit.
      verifyPrepared() {
        checkRepository(repo);
        const current = worktreeDirs(repo);
        if (current.length !== dirs.length || current.some((dir, i) => dirs[i] !== dir) ||
          locks.some((lock) => !existsSync(lock))) throw new ApiFailure('LOCAL_GIT_CHECKED_OUT');
      },
    });
  } finally {
    for (const path of locks) unlinkSync(path);
  }
}
