import { existsSync, readdirSync } from 'node:fs';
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

/** Resolve an exact direct ref. A repository error must not be mistaken for an absent ref. */
export async function branchHead(repo: GitRoot, branch: string): Promise<string | null> {
  checkRepository(repo);
  const ref = branchRef(branch);
  const result = await gitText(repo.root, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)', ref]);
  const row = result.split('\n').find((line) => line.startsWith(`${ref}\0`));
  if (!row) return null;
  const [, sha, symbolic] = row.split('\0');
  if (symbolic || !sha || !objectId.test(sha)) throw new ApiFailure('LOCAL_GIT_UNSAFE');
  return sha;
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

export async function assertUnoccupied(repo: GitRoot, branches: readonly string[]): Promise<void> {
  checkRepository(repo);
  const refs = new Set(branches.map(branchRef));
  const records = await gitText(repo.root, ['worktree', 'list', '--porcelain', '-z']);
  const worktrees = join(repo.gitDir, 'worktrees');
  const dirs = [repo.gitDir, ...(existsSync(worktrees) ? readdirSync(worktrees).map((key) => join(worktrees, key)) : [])];
  if (!records.startsWith('worktree ') || records.split('\0').some((line) =>
    (line.startsWith('branch ') && refs.has(line.slice(7))) || line.startsWith('prunable')) ||
    dirs.some((dir) => ['rebase-apply', 'rebase-merge', 'BISECT_START', 'MERGE_HEAD', 'CHERRY_PICK_HEAD',
      'REVERT_HEAD', 'sequencer', 'index.lock', 'HEAD.lock'].some((name) => existsSync(join(dir, name))))) {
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
  await assertUnoccupied(repo, changes.filter((c) => c.next).map((c) => c.ref));
  await gitText(repo.root, ['update-ref', '--no-deref', '--stdin', '-z'], { input: commands.join('') });
}
