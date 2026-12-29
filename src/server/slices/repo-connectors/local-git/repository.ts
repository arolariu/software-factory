import { existsSync, lstatSync, realpathSync, statfsSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { ARTIFACT_BRANCH_PREFIX } from '../../../../shared/slices/artifacts/manifest.js';
import { ApiFailure } from '../../../core/http/problems.js';
import { gitText, LocalGitFailure } from './git.js';

export interface LocalRepository {
  root: string;
  gitDir: string;
  identity: string;
  bare: boolean;
  branches: string[];
  suggestedBranch: string | null;
}

const remotePath = /^[/\\]{2}/;
const networkFilesystems = new Set([0x6969, 0xff534d42, 0xfe534d42, 0x517b]);

export function contains(parent: string, child: string): boolean {
  const part = relative(parent, child);
  return !isAbsolute(part) && part !== '..' && !part.startsWith(`..${sep}`);
}

function directoryIdentity(dir: string): string {
  const stat = lstatSync(dir, { bigint: true, throwIfNoEntry: false });
  if (!stat) throw new ApiFailure('LOCAL_GIT_CHANGED');
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new ApiFailure('LOCAL_GIT_UNSAFE');
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

function repositoryIdentity(root: string, gitDir: string): string {
  return `${directoryIdentity(root)}:${directoryIdentity(gitDir)}:${directoryIdentity(join(gitDir, 'objects'))}`;
}

/** Fail closed if a host-approved directory or its object store was redirected or replaced. */
export function checkRepository(repo: Pick<LocalRepository, 'root' | 'gitDir' | 'identity'>): void {
  if (repositoryIdentity(repo.root, repo.gitDir) !== repo.identity ||
    realpathSync.native(repo.root) !== repo.root || realpathSync.native(repo.gitDir) !== repo.gitDir) {
    throw new ApiFailure('LOCAL_GIT_CHANGED');
  }
  if (['objects/info/alternates', 'objects/info/http-alternates', 'shallow', 'info/grafts', 'commondir']
    .some((file) => existsSync(join(repo.gitDir, file)))) throw new ApiFailure('LOCAL_GIT_UNSAFE');
}

export async function checkLocalConfig(root: string, scope: 'source' | 'clone') {
  const keys = await gitText(root, ['config', '--local', '--no-includes', '--name-only', '--null', '--list']);
  const disallowed = /^(?:remote\..+\.(?:promisor|partialclonefilter)|extensions\.partialclone|include(?:if)?\.|core\.worktree|filter\.|url\.|merge\..+\.driver)/i;
  if (keys.split('\0').some((key) => disallowed.test(key) ||
    (scope === 'clone' && /^remote\..+\.(?:url|pushurl)$/i.test(key)))) throw new ApiFailure('LOCAL_GIT_UNSAFE');
}

/** Proves a repository is rooted exactly at the selected host folder; never discover a parent. */
export async function inspectLocalRepository(directory: string, dataDir: string): Promise<LocalRepository> {
  if (!isAbsolute(directory) || remotePath.test(directory) || /[\0\r\n]/.test(directory)) {
    throw new ApiFailure('LOCAL_GIT_UNSAFE');
  }
  directoryIdentity(directory);
  const root = realpathSync.native(directory);
  const data = realpathSync.native(dataDir);
  if (remotePath.test(root) || contains(root, data) || contains(data, root) ||
    networkFilesystems.has(statfsSync(root).type >>> 0)) throw new ApiFailure('LOCAL_GIT_UNSAFE');
  const dotGit = join(root, '.git');
  const bare = !existsSync(dotGit);
  const gitDir = bare ? root : dotGit;
  directoryIdentity(gitDir);
  if (!existsSync(join(gitDir, 'HEAD')) || !existsSync(join(gitDir, 'objects'))) {
    throw new ApiFailure('LOCAL_GIT_NOT_ROOT');
  }
  const identity = repositoryIdentity(root, gitDir);
  checkRepository({ root, gitDir, identity });
  let details: string[];
  try {
    await checkLocalConfig(root, 'source');
    details = (await gitText(root, [
      'rev-parse', '--is-bare-repository', '--absolute-git-dir', '--path-format=absolute', '--git-common-dir',
      '--show-object-format', ...(!bare ? ['--show-toplevel'] : []),
    ])).split(/\r?\n/);
  } catch (error) {
    if (error instanceof LocalGitFailure && error.exitCode === 128) throw new ApiFailure('LOCAL_GIT_NOT_ROOT');
    throw error;
  }
  const [isBare, actual, common, format, top] = details;
  if (isBare !== String(bare) || !actual || !common || realpathSync.native(actual) !== gitDir ||
    realpathSync.native(common) !== gitDir || (!bare && (!top || realpathSync.native(top) !== root))) {
    throw new ApiFailure('LOCAL_GIT_NOT_ROOT');
  }
  if (format !== 'sha1') throw new ApiFailure('LOCAL_GIT_UNSAFE');
  const refs = await gitText(root, ['for-each-ref', '--format=%(HEAD)%(refname:strip=2)', 'refs/heads/']);
  const lines = refs.split('\n').filter((line) => line && !line.slice(1).startsWith(ARTIFACT_BRANCH_PREFIX));
  if (!lines.length) throw new ApiFailure('LOCAL_GIT_EMPTY');
  return {
    root, gitDir, identity, bare, branches: lines.map((line) => line.slice(1)),
    suggestedBranch: lines.find((line) => line[0] === '*')?.slice(1) ?? null,
  };
}

/** Resolve only a previously inspected local branch, not a revision expression or remote ref. */
export async function verifyTarget(repo: LocalRepository, branch: string): Promise<string> {
  checkRepository(repo);
  if (!repo.branches.includes(branch)) throw new ApiFailure('INVALID_REQUEST');
  return gitText(repo.root, ['rev-parse', '--verify', '--end-of-options', `refs/heads/${branch}^{commit}`]);
}
