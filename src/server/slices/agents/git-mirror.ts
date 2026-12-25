import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { AGENT_GIT_BRANCH } from '../../../shared/slices/agents/constants.js';
import {
  AGENT_GIT_EXEC_TIMEOUT_MS,
  AGENT_GIT_NULL_HOOKS_PATH,
  ALLOWED_AGENT_GIT_ENV_KEYS,
  MAX_AGENT_GIT_COMMIT_MESSAGE_LENGTH,
  SAFE_AGENT_GIT_RELATIVE_PATH_REGEX,
} from './constants.js';

/** Provenance receipt for a single `.agent.md` commit in the local Git mirror. */
interface AgentGitCommit {
  branch: string;
  path: string;
  commitSha: string;
}

/** Local Git repository mirror tracking `.agent.md` definitions on {@link AGENT_GIT_BRANCH}. */
export interface AgentGitMirror {
  readonly branch: string;
  writeFile(relativePath: string, content: string, message: string): AgentGitCommit;
  writeBatch(files: readonly { path: string; content: string }[], message: string): string;
  deleteFile(relativePath: string, message: string): string | null;
}

/** Thrown if Git can't run at all. The factory keeps its agents in a repository, so it can't start without. */
export class GitUnavailableError extends Error {}

function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: AGENT_GIT_NULL_HOOKS_PATH,
    GIT_AUTHOR_NAME: 'Software Factory',
    GIT_AUTHOR_EMAIL: 'factory@local',
    GIT_COMMITTER_NAME: 'Software Factory',
    GIT_COMMITTER_EMAIL: 'factory@local',
  };
  for (const key of ALLOWED_AGENT_GIT_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function runGit(cwd: string, args: readonly string[]): string {
  const options = { env: gitEnv(), timeout: AGENT_GIT_EXEC_TIMEOUT_MS };
  try {
    return execFileSync('git', ['-c', `core.hooksPath=${AGENT_GIT_NULL_HOOKS_PATH}`, ...args], {
      ...options,
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (error) {
    // Without its developer tools, macOS has a `git` that only offers to install them.
    if (spawnSync('git', ['--version'], { ...options, stdio: 'ignore' }).status === 0) throw error;
    throw new GitUnavailableError('Git is not available on the factory host.', { cause: error });
  }
}

function assertSafePath(relativePath: string): void {
  if (!SAFE_AGENT_GIT_RELATIVE_PATH_REGEX.test(relativePath)) {
    throw new TypeError(`Invalid agent git path: ${relativePath}`);
  }
}

/** Creates a local hook-isolated Git mirror in `repoDir` tracking `.agent.md` revisions on `branch`. */
export function createAgentGitMirror(repoDir: string, branch = AGENT_GIT_BRANCH): AgentGitMirror {
  const root = resolve(repoDir);
  let initialized = false;

  /** Also mends what a server left behind that was cut off. Otherwise the factory could never start again. */
  function ensureRepo(): void {
    if (initialized) return;
    mkdirSync(root, { recursive: true });
    const gitDir = join(root, '.git');
    // Only one server at a time works with this data folder, so nobody holds these.
    for (const lock of ['index', 'HEAD', 'config', `refs/heads/${branch}`]) rmSync(join(gitDir, `${lock}.lock`), { force: true });
    // Git makes this folder last. Another `init` finishes what's there.
    if (!existsSync(join(gitDir, 'objects', 'info'))) runGit(root, ['init', '-b', branch]);
    const current = runGit(root, ['symbolic-ref', '--short', 'HEAD']);
    if (current !== branch) runGit(root, ['checkout', '-B', branch]);
    initialized = true;
  }

  /** Writes a file, unless it's like that already. */
  function put(relativePath: string, content: string): void {
    const target = join(root, ...relativePath.split('/'));
    if (existsSync(target) && readFileSync(target, 'utf8') === content) return;
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, 'utf8');
  }

  function headSha(): string {
    return runGit(root, ['rev-parse', 'HEAD']);
  }

  function sanitizeCommitMessage(message: string): string {
    return message.replace(/[\r\n]+/g, ' ').slice(0, MAX_AGENT_GIT_COMMIT_MESSAGE_LENGTH);
  }

  /** Commits what isn't committed yet, which can be a file that was written before. */
  function commitPaths(paths: readonly string[], message: string): string {
    runGit(root, ['add', '--', ...paths]);
    const staged = runGit(root, ['diff', '--cached', '--name-only', '--', ...paths]);
    if (staged) {
      runGit(root, ['commit', '--no-gpg-sign', '-m', sanitizeCommitMessage(message)]);
    }
    return headSha();
  }

  return {
    branch,
    writeFile(relativePath: string, content: string, message: string): AgentGitCommit {
      assertSafePath(relativePath);
      ensureRepo();
      put(relativePath, content);
      return { branch, path: relativePath, commitSha: commitPaths([relativePath], message) };
    },
    writeBatch(files: readonly { path: string; content: string }[], message: string): string {
      for (const { path } of files) assertSafePath(path);
      ensureRepo();
      for (const { path, content } of files) put(path, content);
      return commitPaths(files.map(({ path }) => path), message);
    },
    deleteFile(relativePath: string, message: string): string | null {
      assertSafePath(relativePath);
      ensureRepo();
      const target = join(root, ...relativePath.split('/'));
      if (!existsSync(target)) return null;
      rmSync(target, { force: true });
      runGit(root, ['add', '-A', '--', relativePath]);
      const staged = runGit(root, ['diff', '--cached', '--name-only', '--', relativePath]);
      if (!staged) return null;
      runGit(root, ['commit', '--no-gpg-sign', '-m', sanitizeCommitMessage(message)]);
      return headSha();
    },
  };
}
