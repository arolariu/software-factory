import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, type OnTestFinishedHandler, vi } from 'vitest';
import { nullHooksPath, runGit, type GitAuth, type GitRunner } from '../git-exec.js';
import { assertValidRemoteUrl } from './git-ops.js';
import { createGitWorkspacePort, runBranchName, type GitWorkspacePort } from './workspace.js';

// Each test starts many Git processes, which is slow on Windows.
vi.setConfig({ testTimeout: 300_000 });

const testAuth: GitAuth = { username: 'x-access-token', token: 'ghs_test_token_unused_for_bare_remote' };
const authorEnv = {
  GIT_AUTHOR_NAME: 'Seed User',
  GIT_AUTHOR_EMAIL: 'seed@example.test',
  GIT_COMMITTER_NAME: 'Seed User',
  GIT_COMMITTER_EMAIL: 'seed@example.test',
};

type RegisterCleanup = (fn: OnTestFinishedHandler) => void;

function removeTempDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

function makeTempDir(prefix: string, registerCleanup: RegisterCleanup): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  registerCleanup(() => {
    removeTempDir(dir);
  });
  return dir;
}

interface RepoTemplate {
  root: string;
  bareRemote: string;
  seedDir: string;
  initialSha: string;
}

let repoTemplate: RepoTemplate | null = null;

beforeAll(async () => {
  const root = mkdtempSync(join(tmpdir(), 'factory-workspace-template-'));
  const bareRemote = join(root, 'remote.git');
  const seedDir = join(root, 'seed');

  mkdirSync(bareRemote, { recursive: true });
  mkdirSync(seedDir, { recursive: true });

  await runGit(['init', '--bare', '--initial-branch', 'main'], { cwd: bareRemote });
  await runGit(['init', '--initial-branch', 'main'], { cwd: seedDir });

  writeFileSync(join(seedDir, 'README.md'), '# Sample Repo\n\nLine 1\nLine 2\n', 'utf8');
  mkdirSync(join(seedDir, 'src'), { recursive: true });
  writeFileSync(join(seedDir, 'src', 'app.ts'), 'export const value = 1;\n', 'utf8');

  await runGit(['add', '-A'], { cwd: seedDir });
  await runGit(['commit', '-m', 'Initial commit'], { cwd: seedDir, env: authorEnv });
  await runGit(['push', bareRemote, 'HEAD:refs/heads/main'], { cwd: seedDir });
  const initialSha = (await runGit(['rev-parse', 'HEAD'], { cwd: seedDir })).stdout.trim();

  repoTemplate = { root, bareRemote, seedDir, initialSha };
});

afterAll(() => {
  if (repoTemplate !== null) {
    rmSync(repoTemplate.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    repoTemplate = null;
  }
});

interface TestFixture {
  root: string;
  bareRemote: string;
  workspacesRoot: string;
  seedDir: string;
  initialSha: string;
  port: GitWorkspacePort;
}

function buildRepoFixture(root: string): TestFixture {
  if (repoTemplate === null) {
    throw new Error('Repo template not initialized.');
  }
  const bareRemote = join(root, 'remote.git');
  const workspacesRoot = join(root, 'workspaces');
  const seedDir = join(root, 'seed');

  mkdirSync(workspacesRoot, { recursive: true });
  cpSync(repoTemplate.bareRemote, bareRemote, { recursive: true });
  cpSync(repoTemplate.seedDir, seedDir, { recursive: true });

  const port = createGitWorkspacePort({ workspacesRoot, allowLocalRemotes: true });
  return { root, bareRemote, workspacesRoot, seedDir, initialSha: repoTemplate.initialSha, port };
}

function createRepoFixture(registerCleanup: RegisterCleanup): TestFixture {
  const root = makeTempDir('factory-workspace-fixture-', registerCleanup);
  return buildRepoFixture(root);
}

export async function withRepoFixture<T>(fn: (fixture: TestFixture) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), 'factory-workspace-fixture-'));
  try {
    return await fn(buildRepoFixture(root));
  } finally {
    removeTempDir(root);
  }
}

async function pushRemoteCommit(
  fixture: TestFixture,
  branch: string,
  files: Record<string, string | null>,
  message: string,
): Promise<string> {
  const remoteBranchRef = join(fixture.bareRemote, 'refs', 'heads', ...branch.split('/'));
  const fetchBranch = existsSync(remoteBranchRef) ? branch : 'main';
  await runGit(['fetch', fixture.bareRemote, fetchBranch], {
    cwd: fixture.seedDir,
  });
  await runGit(['checkout', '-B', branch, 'FETCH_HEAD'], {
    cwd: fixture.seedDir,
  });
  for (const [relPath, content] of Object.entries(files)) {
    const abs = join(fixture.seedDir, relPath);
    if (content === null) {
      rmSync(abs, { force: true });
    } else {
      mkdirSync(join(abs, '..'), { recursive: true });
      writeFileSync(abs, content, 'utf8');
    }
  }
  await runGit(['add', '-A'], { cwd: fixture.seedDir });
  await runGit(['commit', '-m', message], { cwd: fixture.seedDir, env: authorEnv });
  await runGit(['push', fixture.bareRemote, `HEAD:refs/heads/${branch}`], {
    cwd: fixture.seedDir,
  });
  return readFileSync(remoteBranchRef, 'utf8').trim();
}

describe('runBranchName', () => {
  it('formats factory/issue-<N>-<8chars>', () => {
    expect(runBranchName(42, 'abcdef1234567890')).toBe('factory/issue-42-abcdef12');
    expect(runBranchName(7, 'run_9876543210')).toBe('factory/issue-7-run_9876');
  });
});

describe.concurrent('createGitWorkspacePort', () => {
  it('launches two independent runs from a moved non-main origin, even with a stale or unavailable cache', async ({ onTestFinished }) => {
    const fixture = createRepoFixture(onTestFinished);
    const { port, root, bareRemote, seedDir, initialSha } = fixture;
    await runGit(['push', bareRemote, 'HEAD:refs/heads/stable'], { cwd: seedDir });
    await runGit(['symbolic-ref', 'HEAD', 'refs/heads/stable'], { cwd: bareRemote });
    const cache = join(root, 'cache.git');
    await runGit(['clone', '--bare', '--no-local', bareRemote, cache], { cwd: root });
    const tip = await pushRemoteCommit(fixture, 'stable', { 'latest.txt': 'latest' }, 'Moved before planning');
    writeFileSync(join(seedDir, 'latest.txt'), 'unsaved owner edit');
    const source = { branch: 'stable', sha: initialSha, verifiedAt: 10 };
    const seed: NonNullable<GitAuth['seed']> = async (path, branch, remote, _signal, expected) => {
      expect(expected).toEqual(source);
      await runGit(['clone', '--no-local', '--branch', branch, '--no-checkout', cache, path], { cwd: root });
      await runGit(['remote', 'set-url', 'origin', remote], { cwd: path });
      return true;
    };
    const input = { remoteUrl: bareRemote, defaultBranch: 'stable', auth: { ...testAuth, seed } };
    const [first, second] = await Promise.all([
      port.ensureWorkspace({ ...input, runId: 'first_run', branchName: 'factory/first',
        launch: { kind: 'stale', source, reason: 'NETWORK' } }),
      port.ensureWorkspace({ ...input, runId: 'second_run', branchName: 'factory/second',
        launch: { kind: 'unavailable', reason: 'CACHE_FULL' } }),
    ]);
    for (const result of [first, second]) {
      expect(result.baseSha).toBe(tip);
      expect(result.headSha).toBe(tip);
      expect(result.staleReason).toBeUndefined();
      expect(readFileSync(join(result.workspacePath, 'latest.txt'), 'utf8')).toBe('latest');
    }
    expect(readFileSync(join(seedDir, 'latest.txt'), 'utf8')).toBe('unsaved owner edit');
    await pushRemoteCommit(fixture, 'stable', { 'newer.txt': 'changed again' }, 'Moved after launch');
    const resumed = await port.ensureWorkspace({ ...input, runId: 'first_run', branchName: 'factory/first', expectedHeadSha: tip });
    expect(resumed.headSha).toBe(tip);
    expect(existsSync(join(second.workspacePath, 'newer.txt'))).toBe(false);
  });

  it('uses the exact verified seed on transient fetch failure, never a partially moved tracking ref', async ({ onTestFinished }) => {
    const fixture = createRepoFixture(onTestFinished);
    const { workspacesRoot, bareRemote, root, initialSha } = fixture;
    const tip = await pushRemoteCommit(fixture, 'main', { 'newer.txt': 'unverified' }, 'Newer tip');
    const auth = { ...testAuth, seed: async (path: string) => {
      await runGit(['clone', '--no-local', '--no-checkout', bareRemote, path], { cwd: root });
      await runGit(['update-ref', 'refs/remotes/origin/main', initialSha], { cwd: path });
      return true;
    } };
    const port = createGitWorkspacePort({ workspacesRoot, allowLocalRemotes: true, exec: async (args, { cwd }) => {
      if (args.includes('fetch')) {
        await runGit(['update-ref', 'refs/remotes/origin/main', tip], { cwd: cwd! });
        throw Object.assign(new Error('fetch failed'), { code: 128,
          stderr: "fatal: unable to access 'https://github.com/org/repo.git/': Could not resolve host: github.com" });
      }
      return runGit(args, { cwd: cwd! });
    } });
    const result = await port.ensureWorkspace({
      runId: 'stale_launch', branchName: 'factory/stale', defaultBranch: 'main', remoteUrl: bareRemote, auth,
      launch: { kind: 'stale', source: { branch: 'main', sha: initialSha, verifiedAt: 1 }, reason: 'RATE_LIMITED' },
    });
    expect(result).toMatchObject({ baseSha: initialSha, headSha: initialSha, staleReason: 'NETWORK', diverged: false });
    expect(existsSync(join(result.workspacePath, 'newer.txt'))).toBe(false);
  });

  it.each(['unknown', 'denied', 'collision', 'lookup', 'mismatch', 'missing', 'cancelled'] as const)(
    'never treats a %s failure as permission to plan from cache', async failure => withRepoFixture(async fixture => {
      const { root, workspacesRoot, bareRemote, seedDir, initialSha } = fixture;
      const controller = new AbortController();
      const auth = { ...testAuth, seed: async (path: string) => {
        await runGit(['clone', '--no-local', '--no-checkout', bareRemote, path], { cwd: root });
        return true;
      } };
      if (failure === 'collision') await runGit(['push', bareRemote, 'HEAD:refs/heads/factory/new'], { cwd: seedDir });
      const port = createGitWorkspacePort({ workspacesRoot, allowLocalRemotes: true, exec: async (args, { cwd }) => {
        if (args.includes('fetch')) {
          if (failure === 'cancelled') controller.abort();
          if (failure === 'missing') rmSync(join(cwd!, '.git', 'objects', 'pack'), { recursive: true });
          const message = failure === 'denied' ? 'The requested URL returned error: 403'
            : failure === 'unknown' ? 'unknown diagnostic' : 'The requested URL returned error: 503';
          throw Object.assign(new Error('fetch failed'), { code: 128,
            stderr: `fatal: unable to access 'https://github.com/org/repo.git/': ${message}` });
        }
        if (failure === 'lookup' && args.includes('ls-remote')) throw new Error('Cannot confirm branch absence');
        return runGit(args, { cwd: cwd! });
      } });
      const sha = failure === 'mismatch' ? 'b'.repeat(40) : initialSha;
      await expect(port.ensureWorkspace({
        runId: 'hold_launch', branchName: 'factory/new', defaultBranch: 'main', remoteUrl: bareRemote, auth,
        signal: controller.signal, launch: { kind: 'fresh', source: { branch: 'main', sha, verifiedAt: 1 } },
      })).rejects.toThrow();
      expect(existsSync(join(workspacesRoot, 'hold_launch', '.git', 'refs', 'heads', 'factory', 'new'))).toBe(false);
    }));

  it('does not adopt a colliding remote branch or reset an existing local branch on launch', async ({ onTestFinished }) => {
    const fixture = createRepoFixture(onTestFinished);
    const { port, bareRemote, seedDir, initialSha } = fixture;
    const input = { runId: 'run_collision', defaultBranch: 'main', branchName: 'factory/existing', remoteUrl: bareRemote, auth: testAuth };
    const launch = { kind: 'unavailable', reason: 'FETCH_FAILED' } as const;
    const initial = await port.ensureWorkspace(input);
    await runGit(['commit', '--allow-empty', '-m', 'Unrecorded work'], { cwd: initial.workspacePath, env: authorEnv });
    const work = (await runGit(['rev-parse', 'HEAD'], { cwd: initial.workspacePath })).stdout.trim();
    await pushRemoteCommit(fixture, 'main', { 'new-base.txt': 'advanced' }, 'Advance');
    await expect(port.ensureWorkspace({ ...input, launch })).rejects.toThrow(/branch/i);
    expect((await runGit(['rev-parse', 'HEAD'], { cwd: initial.workspacePath })).stdout.trim()).toBe(work);
    expect(work).not.toBe(initialSha);
    await runGit(['push', bareRemote, 'HEAD:refs/heads/factory/existing'], { cwd: seedDir });
    await expect(port.ensureWorkspace({ ...input, runId: 'other_collision', launch })).rejects.toThrow(/branch/i);
  });

  it('moves a held launch branch with no work of its own to the newer default on retry', async ({ onTestFinished }) => {
    const fixture = createRepoFixture(onTestFinished);
    const input = { runId: 'run_held', defaultBranch: 'main', branchName: 'factory/held', remoteUrl: fixture.bareRemote, auth: testAuth };
    const launch = { kind: 'unavailable', reason: 'FETCH_FAILED' } as const;
    const held = await fixture.port.ensureWorkspace({ ...input, launch });
    expect(held.headSha).toBe(fixture.initialSha);
    const tip = await pushRemoteCommit(fixture, 'main', { 'new-base.txt': 'advanced' }, 'Advance');
    const retried = await fixture.port.ensureWorkspace({ ...input, launch });
    expect(retried).toMatchObject({ baseSha: tip, headSha: tip, diverged: false });
    expect(readFileSync(join(retried.workspacePath, 'new-base.txt'), 'utf8')).toBe('advanced');
    writeFileSync(join(retried.workspacePath, 'owner-note.txt'), 'kept');
    await pushRemoteCommit(fixture, 'main', { 'later.txt': 'later' }, 'Advance again');
    await expect(fixture.port.ensureWorkspace({ ...input, launch })).rejects.toThrow(/uncommitted/i);
    expect(readFileSync(join(retried.workspacePath, 'owner-note.txt'), 'utf8')).toBe('kept');
  });

  it('sees owner changes that local Git settings or index flags hide from status', async ({ onTestFinished }) => {
    const fixture = createRepoFixture(onTestFinished);
    const launch = { kind: 'unavailable', reason: 'FETCH_FAILED' } as const;
    for (const hide of ['untracked', 'assume-unchanged', 'skip-worktree'] as const) {
      const input = { runId: `run_${hide.replace('-', '_')}`, defaultBranch: 'main', branchName: `factory/${hide}`,
        remoteUrl: fixture.bareRemote, auth: testAuth, launch };
      const { workspacePath } = await fixture.port.ensureWorkspace(input);
      if (hide === 'untracked') {
        await runGit(['config', 'status.showUntrackedFiles', 'no'], { cwd: workspacePath });
        writeFileSync(join(workspacePath, 'owner.txt'), 'kept');
      } else {
        writeFileSync(join(workspacePath, 'README.md'), 'owner edit');
        await runGit(['update-index', `--${hide}`, 'README.md'], { cwd: workspacePath });
      }
      await expect(fixture.port.ensureWorkspace(input)).rejects.toThrow(/uncommitted/i);
    }
  });

  it('retries a seeded launch that failed before its first checkout', async ({ onTestFinished }) => {
    const fixture = createRepoFixture(onTestFinished);
    let lookups = 0;
    const port = createGitWorkspacePort({ workspacesRoot: fixture.workspacesRoot, allowLocalRemotes: true,
      exec: async (args, { cwd }) => {
        if (args.includes('ls-remote') && lookups++ === 0) throw new Error('Cannot confirm branch absence');
        return runGit(args, { cwd: cwd! });
      } });
    const auth = { ...testAuth, seed: async (path: string) => {
      await runGit(['clone', '--no-local', '--no-checkout', fixture.bareRemote, path], { cwd: fixture.root });
      return true;
    } };
    const source = { branch: 'main', sha: fixture.initialSha, verifiedAt: 1 };
    const input = { runId: 'run_seeded', defaultBranch: 'main', branchName: 'factory/seeded', remoteUrl: fixture.bareRemote,
      auth, launch: { kind: 'fresh', source } as const };
    await expect(port.ensureWorkspace(input)).rejects.toThrow();
    const workspace = join(fixture.workspacesRoot, 'run_seeded');
    expect(existsSync(join(workspace, '.git', 'index'))).toBe(false);
    writeFileSync(join(workspace, 'owner.txt'), 'kept');
    await expect(port.ensureWorkspace(input)).rejects.toThrow(/uncommitted/i);
    rmSync(join(workspace, 'owner.txt'));
    expect(await port.ensureWorkspace(input)).toMatchObject({ headSha: fixture.initialSha, diverged: false });
  });

  it('keeps owner files in a kept launch workspace that has no run branch yet', async ({ onTestFinished }) => {
    const fixture = createRepoFixture(onTestFinished);
    let lookups = 0;
    const port = createGitWorkspacePort({ workspacesRoot: fixture.workspacesRoot, allowLocalRemotes: true,
      exec: async (args, { cwd }) => {
        if (args.includes('ls-remote') && lookups++ === 0) throw new Error('Cannot confirm branch absence');
        return runGit(args, { cwd: cwd! });
      } });
    const input = { runId: 'run_kept', defaultBranch: 'main', branchName: 'factory/kept', remoteUrl: fixture.bareRemote,
      auth: testAuth, launch: { kind: 'unavailable', reason: 'FETCH_FAILED' } as const };
    await expect(port.ensureWorkspace(input)).rejects.toThrow();
    const workspace = join(fixture.workspacesRoot, 'run_kept');
    writeFileSync(join(workspace, 'README.md'), 'owner edit');
    await expect(port.ensureWorkspace(input)).rejects.toThrow(/uncommitted/i);
    expect(readFileSync(join(workspace, 'README.md'), 'utf8')).toBe('owner edit');
  });

  it('never overwrites an ignored owner file with a path the newer default adds', async ({ onTestFinished }) => {
    const fixture = createRepoFixture(onTestFinished);
    const input = { runId: 'run_ignored', defaultBranch: 'main', branchName: 'factory/ignored', remoteUrl: fixture.bareRemote,
      auth: testAuth, launch: { kind: 'unavailable', reason: 'FETCH_FAILED' } as const };
    const held = await fixture.port.ensureWorkspace(input);
    writeFileSync(join(held.workspacePath, '.git', 'info', 'exclude'), 'local.env\n');
    writeFileSync(join(held.workspacePath, 'local.env'), 'owner data');
    await pushRemoteCommit(fixture, 'main', { 'local.env': 'tracked' }, 'Track local.env');
    await expect(fixture.port.ensureWorkspace(input)).rejects.toThrow();
    expect(readFileSync(join(held.workspacePath, 'local.env'), 'utf8')).toBe('owner data');
  });

  it('does not reset unexpected work on an unpublished branch when restoring a planner', async ({ onTestFinished }) => {
    const { port, bareRemote } = createRepoFixture(onTestFinished);
    const input = { runId: 'run_unpublished', defaultBranch: 'main', branchName: 'factory/retry', remoteUrl: bareRemote, auth: testAuth };
    const { workspacePath, headSha } = await port.ensureWorkspace(input);
    await runGit(['commit', '--allow-empty', '-m', 'Unrecorded work'], { cwd: workspacePath, env: authorEnv });
    const head = async () => (await runGit(['rev-parse', 'HEAD'], { cwd: workspacePath })).stdout.trim();
    const unpublished = await head();
    expect(await port.ensureWorkspace({ ...input, expectedHeadSha: headSha })).toMatchObject({ diverged: true, headSha: unpublished });
    expect(await head()).toBe(unpublished);
  });

  it('refreshes a stale seed before checkout and rejects an interrupted clone with the wrong origin', async ({ onTestFinished }) => {
    const fixture = createRepoFixture(onTestFinished);
    const { port, bareRemote, root, seedDir } = fixture;
    const auth = { ...testAuth, seed: async (path: string) => {
      await runGit(['clone', '--no-checkout', bareRemote, path], { cwd: root });
      await pushRemoteCommit(fixture, 'main', { 'next.md': 'new' }, 'advance');
      return true;
    } };
    const runId = 'run_1234567890abcdef';
    const input = { runId, remoteUrl: bareRemote, defaultBranch: 'main', branchName: runBranchName(42, runId), auth };
    const { workspacePath, baseSha } = await port.ensureWorkspace(input);
    expect(baseSha).not.toBe(fixture.initialSha);
    expect(readFileSync(join(workspacePath, 'next.md'), 'utf8')).toBe('new');
    await runGit(['remote', 'set-url', 'origin', seedDir], { cwd: workspacePath });
    await expect(port.ensureWorkspace(input)).rejects.toThrow('origin');
  });

  it('does not bypass a connection refusal by cloning directly', async ({ onTestFinished }) => {
    const { port, bareRemote } = createRepoFixture(onTestFinished);
    const auth = { ...testAuth, seed: async () => { throw new Error('Access lost'); } };
    const runId = 'run_1234567890abcdef';
    await expect(port.ensureWorkspace({ runId, remoteUrl: bareRemote, defaultBranch: 'main',
      branchName: runBranchName(42, runId), auth })).rejects.toThrow('Access lost');
  });
  it('stops before checkout when local refs change during refresh or the workspace was replaced', async ({ onTestFinished }) => {
    const { initialSha, port, seedDir, workspacesRoot } = createRepoFixture(onTestFinished);
    const runId = 'local_12345678';
    const branchName = runBranchName(1, runId);
    const working = join(workspacesRoot, runId);
    const changed = 'f'.repeat(40);
    const auth = {
      head: async () => initialSha,
      refresh: async (_dir: string, ref: string) => ref === 'main' ? initialSha : changed,
      cloneInto: async () => { throw new Error('Unexpected clone'); },
      publishBranch: async () => { throw new Error('Unexpected publish'); },
    };
    const input = { runId, branchName, expectedHeadSha: initialSha, defaultBranch: 'main', auth, remoteUrl: null };
    await expect(port.ensureWorkspace({ ...input, auth: { username: 'owner', token: 'unused' } }))
      .rejects.toThrow('Missing remote URL');
    mkdirSync(working);
    writeFileSync(join(working, '.git'), 'not a private checkout');
    await expect(port.ensureWorkspace(input)).rejects.toThrow('WORKSPACE_ESCAPE');
    rmSync(join(working, '.git'));
    cpSync(seedDir, working, { recursive: true });
    await expect(port.ensureWorkspace(input)).rejects.toThrow('Run branch changed');
    await expect(port.ensureWorkspace({ ...input, auth: { ...auth, refresh: async () => changed } }))
      .rejects.toThrow('Target branch changed');
    expect((await runGit(['rev-parse', 'HEAD'], { cwd: working })).stdout.trim()).toBe(initialSha);
  });

  it('rejects non-HTTPS remotes in strict mode and unsafe runId values without cloning', async ({ onTestFinished }) => {
    const root = makeTempDir('factory-workspace-strict-inputs-', onTestFinished);
    const workspacesRoot = join(root, 'workspaces');
    const localPath = join(root, 'local.git');
    mkdirSync(workspacesRoot, { recursive: true });
    const runId = 'run_1234567890abcdef';
    const branchName = runBranchName(42, runId);

    const strictPort = createGitWorkspacePort({ workspacesRoot });
    for (const badRemote of [
      localPath,
      'http://github.com/owner/repo.git',
      'ssh://git@github.com/owner/repo.git',
      'git@github.com:owner/repo.git',
      'ext::sh -c id',
      'https://user:pass@github.com/owner/repo.git',
      '--upload-pack=evil',
    ]) {
      await expect(
        strictPort.ensureWorkspace({
          runId,
          remoteUrl: badRemote,
          defaultBranch: 'main',
          branchName,
          auth: testAuth,
        }),
      ).rejects.toThrow(/HTTPS|remote/i);
    }

    const localPort = createGitWorkspacePort({ workspacesRoot, allowLocalRemotes: true });
    for (const badRunId of ['../escape', 'short', 'run.with.dots', 'run/slash', 'run\\backslash']) {
      await expect(
        localPort.ensureWorkspace({
          runId: badRunId,
          remoteUrl: localPath,
          defaultBranch: 'main',
          branchName,
          auth: testAuth,
        }),
      ).rejects.toThrow(/runId/i);
    }
  });

  it('clones defaultBranch, creates run branch, and disables hooks & submodules', async ({ onTestFinished }) => {
    const fixture = createRepoFixture(onTestFinished);
    const runId = 'run_1234567890abcdef';
    const branchName = runBranchName(42, runId);

    const ensured = await fixture.port.ensureWorkspace({
      runId,
      remoteUrl: fixture.bareRemote,
      defaultBranch: 'main',
      branchName,
      auth: testAuth,
    });

    expect(ensured.relativePath).toBe(runId);
    expect(ensured.baseSha).toBe(fixture.initialSha);
    expect(ensured.headSha).toBe(fixture.initialSha);
    expect(ensured.diverged).toBe(false);
    expect(existsSync(join(fixture.workspacesRoot, '.empty-hooks'))).toBe(false);

    // Verify local git branch, disabled hooks, disabled submodules, and zero creds in .git/config
    const branchOut = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: ensured.workspacePath,
    });
    expect(branchOut.stdout.trim()).toBe(branchName);

    const hooksOut = await runGit(['config', '--local', '--get', 'core.hooksPath'], {
      cwd: ensured.workspacePath,
    });
    expect(hooksOut.stdout.trim()).toBe(nullHooksPath);

    const subOut = await runGit(['config', '--local', '--get', 'submodule.recurse'], {
      cwd: ensured.workspacePath,
    });
    expect(subOut.stdout.trim()).toBe('false');

    const gitConfig = readFileSync(join(ensured.workspacePath, '.git', 'config'), 'utf8');
    expect(gitConfig).not.toContain(testAuth.token);
  });

  it('clones files with paths longer than Windows takes by default', async ({ onTestFinished }) => {
    const fixture = createRepoFixture(onTestFinished);
    const deep = `${'folder-with-a-long-name/'.repeat(10)}file.txt`;
    await pushRemoteCommit(fixture, 'main', { [deep]: 'Far down\n' }, 'Add a deep file');
    const runId = 'run_long_path_123456';

    const { workspacePath } = await fixture.port.ensureWorkspace({
      runId,
      remoteUrl: fixture.bareRemote,
      defaultBranch: 'main',
      branchName: runBranchName(42, runId),
      auth: testAuth,
    });

    expect(readFileSync(join(workspacePath, deep), 'utf8')).toBe('Far down\n');
    // The agents run Git there too, without the server's options.
    const config = await runGit(['config', '--local', '--get', 'core.longpaths'], { cwd: workspacePath });
    expect(config.stdout.trim()).toBe('true');
  });

  it('Review Focus #1: rejects .github/workflows/**, .git/** tampering, and symlink/junction escapes in validateChanges and readFile', async ({ onTestFinished }) => {
    const fixture = createRepoFixture(onTestFinished);
    const runId = 'run_focus1_security_check';
    const branchName = runBranchName(42, runId);
    const { workspacePath, headSha } = await fixture.port.ensureWorkspace({
      runId,
      remoteUrl: fixture.bareRemote,
      defaultBranch: 'main',
      branchName,
      auth: testAuth,
    });

    // Outside secret file & directory
    const outsideDir = join(fixture.root, 'outside-secret');
    mkdirSync(outsideDir, { recursive: true });
    const outsideFile = join(outsideDir, 'credentials.txt');
    writeFileSync(outsideFile, 'super-secret-content\n', 'utf8');

    // 1. .github/workflows/ci.yml rejected with FORBIDDEN_PATH_MODIFIED
    mkdirSync(join(workspacePath, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(workspacePath, '.github', 'workflows', 'ci.yml'), 'name: evil\n', 'utf8');
    const workflowValidation = await fixture.port.validateChanges(workspacePath);
    expect(workflowValidation).toEqual({
      ok: false,
      code: 'FORBIDDEN_PATH_MODIFIED',
      paths: ['.github/workflows/ci.yml'],
    });
    await expect(
      fixture.port.commitAll({
        workspacePath,
        message: 'Should fail',
        authorName: 'Owner',
        authorEmail: 'owner@example.test',
        runId,
      }),
    ).rejects.toThrow(/FORBIDDEN_PATH_MODIFIED/);
    await fixture.port.resetToHead(workspacePath, headSha);

    // 2. .git/config tampering rejected with FORBIDDEN_PATH_MODIFIED
    const originalGitConfig = readFileSync(join(workspacePath, '.git', 'config'), 'utf8');
    appendFileSync(join(workspacePath, '.git', 'config'), '\n[alias]\n\tevil = !echo pwned\n', 'utf8');
    const gitConfigValidation = await fixture.port.validateChanges(workspacePath);
    expect(gitConfigValidation).toEqual({
      ok: false,
      code: 'FORBIDDEN_PATH_MODIFIED',
      paths: ['.git/config'],
    });
    // Restore original .git/config
    writeFileSync(join(workspacePath, '.git', 'config'), originalGitConfig, 'utf8');

    // 3. Embedded nested git repo (sub/.git) and .git/hooks planting rejected with FORBIDDEN_PATH_MODIFIED
    await runGit(['init', join(workspacePath, 'sub')], {
      cwd: workspacePath,
    });
    const nestedGitValidation = await fixture.port.validateChanges(workspacePath);
    expect(nestedGitValidation).toEqual({
      ok: false,
      code: 'FORBIDDEN_PATH_MODIFIED',
      paths: ['sub/.git'],
    });
    rmSync(join(workspacePath, 'sub'), { recursive: true, force: true });

    const hookPath = join(workspacePath, '.git', 'hooks', 'pre-commit');
    mkdirSync(join(workspacePath, '.git', 'hooks'), { recursive: true });
    writeFileSync(hookPath, '#!/bin/sh\nexit 0\n', 'utf8');
    const hookValidation = await fixture.port.validateChanges(workspacePath);
    expect(hookValidation).toEqual({
      ok: false,
      code: 'FORBIDDEN_PATH_MODIFIED',
      paths: ['.git/hooks/pre-commit'],
    });
    rmSync(hookPath, { force: true });

    // 4. Symlink / junction escape inside workspace pointing outside workspacesRoot
    const linkDirPath = join(workspacePath, 'escape-link');
    symlinkSync(outsideDir, linkDirPath, process.platform === 'win32' ? 'junction' : 'dir');

    const escapeValidation = await fixture.port.validateChanges(workspacePath);
    expect(escapeValidation.ok).toBe(false);
    if (!escapeValidation.ok) {
      expect(escapeValidation.code).toBe('WORKSPACE_ESCAPE');
      expect(escapeValidation.paths.length).toBeGreaterThan(0);
    }

    // readFile rejects symlink/junction escape and ../ traversal
    await expect(fixture.port.readFile(workspacePath, 'escape-link/credentials.txt')).rejects.toThrow(/WORKSPACE_ESCAPE/);
    await expect(fixture.port.readFile(workspacePath, '../outside-secret/credentials.txt')).rejects.toThrow(/WORKSPACE_ESCAPE/);
    await expect(fixture.port.readFile(workspacePath, '../../outside-secret/credentials.txt', headSha)).rejects.toThrow(/WORKSPACE_ESCAPE/);
    await expect(fixture.port.readFile(workspacePath, outsideFile)).rejects.toThrow(/WORKSPACE_ESCAPE/);

    // Clean link, test direct file symlink if supported on platform (POSIX or Windows Dev Mode)
    rmSync(linkDirPath, { recursive: true, force: true });
    const fileLinkPath = join(workspacePath, 'secret-file-link.txt');
    let fileSymlinkCreated = false;
    try {
      symlinkSync(outsideFile, fileLinkPath, 'file');
      fileSymlinkCreated = true;
    } catch {
      // Unprivileged Windows without Developer Mode cannot create file symlinks; junction above already exercised real FS symlink escape
    }
    if (fileSymlinkCreated) {
      const fileLinkValidation = await fixture.port.validateChanges(workspacePath);
      expect(fileLinkValidation).toEqual({
        ok: false,
        code: 'WORKSPACE_ESCAPE',
        paths: ['secret-file-link.txt'],
      });
      await expect(fixture.port.readFile(workspacePath, 'secret-file-link.txt')).rejects.toThrow(/WORKSPACE_ESCAPE/);
      rmSync(fileLinkPath, { force: true });
    }

    // Valid files inside workspace pass validateChanges and readFile
    writeFileSync(join(workspacePath, 'src', 'feature.ts'), 'export const ok = true;\n', 'utf8');
    const okValidation = await fixture.port.validateChanges(workspacePath);
    expect(okValidation).toEqual({
      ok: true,
      files: [{ path: 'src/feature.ts', previousPath: null }],
    });
    expect(await fixture.port.readFile(workspacePath, 'src/feature.ts')).toBe('export const ok = true;\n');
    expect(await fixture.port.readFile(workspacePath, 'src/missing.ts')).toBeNull();
    expect(await fixture.port.readFile(workspacePath, 'src/app.ts', headSha)).toBe('export const value = 1;\n');
    expect(await fixture.port.readFile(workspacePath, 'src/missing.ts', headSha)).toBeNull();
  });

  it('commits owner-authored changes with Software-Factory-Run trailer, diffs files including renames, and returns null when clean', async ({ onTestFinished }) => {
    const fixture = createRepoFixture(onTestFinished);
    const runId = 'run_commit_test_123456';
    const branchName = runBranchName(10, runId);
    const { workspacePath, baseSha } = await fixture.port.ensureWorkspace({
      runId,
      remoteUrl: fixture.bareRemote,
      defaultBranch: 'main',
      branchName,
      auth: testAuth,
    });

    // Clean tree returns null
    const emptyResult = await fixture.port.commitAll({
      workspacePath,
      message: 'Nothing to commit',
      authorName: 'Grace Hopper',
      authorEmail: 'grace@example.test',
      runId,
    });
    expect(emptyResult).toBeNull();

    // Edit + rename + add
    writeFileSync(join(workspacePath, 'src', 'renamed.ts'), 'export const value = 1;\n', 'utf8');
    rmSync(join(workspacePath, 'src', 'app.ts'));
    writeFileSync(join(workspacePath, 'src', 'added.ts'), 'export const added = 2;\n', 'utf8');

    const committed = await fixture.port.commitAll({
      workspacePath,
      message: 'Implement piece 1',
      authorName: 'Grace Hopper',
      authorEmail: 'grace@example.test',
      runId,
    });

    expect(committed).not.toBeNull();
    expect(committed!.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(committed!.files).toEqual(
      expect.arrayContaining([
        { path: 'src/added.ts', previousPath: null },
        { path: 'src/renamed.ts', previousPath: 'src/app.ts' },
      ]),
    );

    const logMeta = await runGit(['show', '-s', '--format=%an|%ae|%cn|%ce|%B', committed!.sha], {
      cwd: workspacePath,
    });
    expect(logMeta.stdout).toContain('Grace Hopper|grace@example.test|Grace Hopper|grace@example.test|');
    expect(logMeta.stdout).toContain('Implement piece 1');
    expect(logMeta.stdout).toContain(`Software-Factory-Run: ${runId}`);

    const diffed = await fixture.port.diffFiles(workspacePath, baseSha, committed!.sha);
    expect(diffed).toEqual(committed!.files);
  });

  it('Review Focus #3: fast-forwards linear remote commits, flags diverged commits without clobbering, and refuses non-fast-forward push', async ({ onTestFinished }) => {
    const fixture = createRepoFixture(onTestFinished);
    const runId = 'run_focus3_divergence_01';
    const branchName = runBranchName(42, runId);

    const initial = await fixture.port.ensureWorkspace({
      runId,
      remoteUrl: fixture.bareRemote,
      defaultBranch: 'main',
      branchName,
      auth: testAuth,
    });

    // Make commit A and push to branchName
    writeFileSync(join(initial.workspacePath, 'src', 'piece1.ts'), 'export const a = 1;\n', 'utf8');
    const commitA = await fixture.port.commitAll({
      workspacePath: initial.workspacePath,
      message: 'Commit A',
      authorName: 'Owner',
      authorEmail: 'owner@example.test',
      runId,
    });
    expect(commitA).not.toBeNull();

    const pushedA = await fixture.port.push({
      workspacePath: initial.workspacePath,
      branchName,
      expectedSha: commitA!.sha,
      auth: testAuth,
    });
    expect(pushedA).toEqual({ sha: commitA!.sha });

    // Another clone pushes commit B on top of A (linear fast-forward)
    const remoteShaB = await pushRemoteCommit(
      fixture,
      branchName,
      { 'src/owner-edit.ts': 'export const manual = true;\n' },
      'Owner manual commit B',
    );

    const syncedLinear = await fixture.port.ensureWorkspace({
      runId,
      remoteUrl: fixture.bareRemote,
      defaultBranch: 'main',
      branchName,
      expectedHeadSha: commitA!.sha,
      auth: testAuth,
    });
    expect(syncedLinear.diverged).toBe(false);
    expect(syncedLinear.headSha).toBe(remoteShaB);
    expect(await fixture.port.readFile(syncedLinear.workspacePath, 'src/owner-edit.ts')).toBe('export const manual = true;\n');

    // Now create divergence: local commits C on top of B (unpushed), while remote pushes D on top of B
    writeFileSync(join(syncedLinear.workspacePath, 'src', 'local-only.ts'), 'export const c = 3;\n', 'utf8');
    const commitC = await fixture.port.commitAll({
      workspacePath: syncedLinear.workspacePath,
      message: 'Local commit C',
      authorName: 'Owner',
      authorEmail: 'owner@example.test',
      runId,
    });
    expect(commitC).not.toBeNull();

    const remoteShaD = await pushRemoteCommit(
      fixture,
      branchName,
      { 'src/remote-diverged.ts': 'export const d = 4;\n' },
      'Remote commit D',
    );
    expect(remoteShaD).not.toBe(commitC!.sha);

    // ensureWorkspace MUST report diverged: true and NOT clobber local commit C
    const divergedCheck = await fixture.port.ensureWorkspace({
      runId,
      remoteUrl: fixture.bareRemote,
      defaultBranch: 'main',
      branchName,
      expectedHeadSha: commitC!.sha,
      auth: testAuth,
    });
    expect(divergedCheck.diverged).toBe(true);
    expect(divergedCheck.headSha).toBe(commitC!.sha);
    expect(await fixture.port.readFile(divergedCheck.workspacePath, 'src/local-only.ts')).toBe('export const c = 3;\n');

    // push MUST refuse non-fast-forward without force-pushing
    await expect(
      fixture.port.push({
        workspacePath: divergedCheck.workspacePath,
        branchName,
        expectedSha: commitC!.sha,
        auth: testAuth,
      }),
    ).rejects.toThrow();

    // Verify remote branch still points at remoteShaD (not overwritten!)
    const remoteHead = await runGit(['ls-remote', '--heads', fixture.bareRemote, `refs/heads/${branchName}`], {
      cwd: fixture.root,
    });
    expect(remoteHead.stdout).toContain(remoteShaD);
  });

  it('Review Focus #4: resetToHead aborts an active merge, restores tracked modifications, and cleans untracked files', async ({ onTestFinished }) => {
    const fixture = createRepoFixture(onTestFinished);
    const runId = 'run_focus4_dirty_reset';
    const branchName = runBranchName(42, runId);

    const { workspacePath, headSha } = await fixture.port.ensureWorkspace({
      runId,
      remoteUrl: fixture.bareRemote,
      defaultBranch: 'main',
      branchName,
      auth: testAuth,
    });

    // Make a conflicting commit on both main and branch so we can leave an active merge behind
    writeFileSync(join(workspacePath, 'src', 'app.ts'), 'export const value = 100;\n', 'utf8');
    const branchCommit = await fixture.port.commitAll({
      workspacePath,
      message: 'Branch edit',
      authorName: 'Owner',
      authorEmail: 'owner@example.test',
      runId,
    });
    expect(branchCommit).not.toBeNull();

    await pushRemoteCommit(fixture, 'main', { 'src/app.ts': 'export const value = 200;\n' }, 'Main conflicting edit');

    const started = await fixture.port.startConflictMerge({
      workspacePath,
      defaultBranch: 'main',
      auth: testAuth,
    });
    expect(started.conflictedFiles).toEqual(['src/app.ts']);
    expect(existsSync(join(workspacePath, '.git', 'MERGE_HEAD'))).toBe(true);

    // Also leave modified tracked file & untracked garbage from a failed turn
    writeFileSync(join(workspacePath, 'README.md'), 'CORRUPTED\n', 'utf8');
    writeFileSync(join(workspacePath, 'untracked-junk.tmp'), 'junk\n', 'utf8');
    mkdirSync(join(workspacePath, 'untracked-dir'), { recursive: true });
    writeFileSync(join(workspacePath, 'untracked-dir', 'partial.ts'), 'partial\n', 'utf8');

    await fixture.port.resetToHead(workspacePath, branchCommit!.sha);

    expect(existsSync(join(workspacePath, '.git', 'MERGE_HEAD'))).toBe(false);
    expect(existsSync(join(workspacePath, 'untracked-junk.tmp'))).toBe(false);
    expect(existsSync(join(workspacePath, 'untracked-dir'))).toBe(false);
    expect(await fixture.port.readFile(workspacePath, 'README.md')).toBe('# Sample Repo\n\nLine 1\nLine 2\n');
    expect(await fixture.port.readFile(workspacePath, 'src/app.ts')).toBe('export const value = 100;\n');
    expect(await fixture.port.validateChanges(workspacePath)).toEqual({ ok: true, files: [] });

    // Also reset back to initialSha works cleanly
    await fixture.port.resetToHead(workspacePath, headSha);
    expect(await fixture.port.readFile(workspacePath, 'src/app.ts')).toBe('export const value = 1;\n');
  });

  it('detects clean merges, real merge conflicts, conflict markers, and ancestry', async ({ onTestFinished }) => {
    const fixture = createRepoFixture(onTestFinished);
    const runId = 'run_merge_and_cleanup_1';
    const branchName = runBranchName(99, runId);

    const { workspacePath, baseSha } = await fixture.port.ensureWorkspace({
      runId,
      remoteUrl: fixture.bareRemote,
      defaultBranch: 'main',
      branchName,
      auth: testAuth,
    });

    // Branch edits src/app.ts
    writeFileSync(join(workspacePath, 'src', 'app.ts'), 'export const value = 2;\n', 'utf8');
    const branchCommit = await fixture.port.commitAll({
      workspacePath,
      message: 'Branch change',
      authorName: 'Owner',
      authorEmail: 'owner@example.test',
      runId,
    });
    expect(branchCommit).not.toBeNull();

    // 1. Clean non-conflicting main advance
    const mainCleanSha = await pushRemoteCommit(
      fixture,
      'main',
      { 'docs/notes.md': '# Notes\n' },
      'Non-conflicting main commit',
    );
    const cleanCheck = await fixture.port.syncBaseAndTestMerge({
      workspacePath,
      defaultBranch: 'main',
      branchName,
      auth: testAuth,
    });
    expect(cleanCheck).toEqual({
      baseSha: mainCleanSha,
      headSha: branchCommit!.sha,
      behindCount: 1,
      hasConflicts: false,
      conflictedFiles: [],
    });

    // 2. Conflicting main advance on src/app.ts
    const mainConflictSha = await pushRemoteCommit(
      fixture,
      'main',
      { 'src/app.ts': 'export const value = 999;\n' },
      'Conflicting main commit',
    );
    const conflictCheck = await fixture.port.syncBaseAndTestMerge({
      workspacePath,
      defaultBranch: 'main',
      branchName,
      auth: testAuth,
    });
    expect(conflictCheck).toEqual({
      baseSha: mainConflictSha,
      headSha: branchCommit!.sha,
      behindCount: 2,
      hasConflicts: true,
      conflictedFiles: ['src/app.ts'],
    });

    // 3. Start conflict merge -> markers present in working tree
    const mergeStart = await fixture.port.startConflictMerge({
      workspacePath,
      defaultBranch: 'main',
      auth: testAuth,
    });
    expect(mergeStart).toEqual({ baseSha: mainConflictSha, conflictedFiles: ['src/app.ts'] });
    expect(await fixture.port.readFile(workspacePath, 'src/app.ts')).toContain('<<<<<<<');

    // If committed with markers still present, scanConflictMarkers detects 'present'
    const badResolution = await fixture.port.commitAll({
      workspacePath,
      message: 'Broken merge with markers left behind',
      authorName: 'Owner',
      authorEmail: 'owner@example.test',
      runId,
    });
    expect(badResolution).not.toBeNull();
    expect(await fixture.port.scanConflictMarkers(workspacePath, baseSha, badResolution!.sha)).toBe('present');
    expect(await fixture.port.isAncestor(workspacePath, mainConflictSha, badResolution!.sha)).toBe(true);
    expect(await fixture.port.isAncestor(workspacePath, badResolution!.sha, mainConflictSha)).toBe(false);

    // Fix markers and commit cleanly -> scanConflictMarkers returns 'clean'
    writeFileSync(join(workspacePath, 'src', 'app.ts'), 'export const value = 1001;\n', 'utf8');
    const cleanResolution = await fixture.port.commitAll({
      workspacePath,
      message: 'Clean conflict resolution',
      authorName: 'Owner',
      authorEmail: 'owner@example.test',
      runId,
    });
    expect(cleanResolution).not.toBeNull();
    expect(await fixture.port.scanConflictMarkers(workspacePath, baseSha, cleanResolution!.sha)).toBe('clean');

    // abortMergeIfActive is a safe no-op when no merge is active
    await fixture.port.abortMergeIfActive(workspacePath);
  });

  it('safely cleans up direct workspace children and refuses paths outside workspacesRoot', async ({ onTestFinished }) => {
    const fixture = createRepoFixture(onTestFinished);
    const runId = 'run_cleanup_safety_01';
    const branchName = runBranchName(98, runId);

    const { workspacePath } = await fixture.port.ensureWorkspace({
      runId,
      remoteUrl: fixture.bareRemote,
      defaultBranch: 'main',
      branchName,
      auth: testAuth,
    });

    await expect(fixture.port.cleanup(fixture.workspacesRoot)).rejects.toThrow(/WORKSPACE_ESCAPE/);
    await expect(fixture.port.cleanup(fixture.root)).rejects.toThrow(/WORKSPACE_ESCAPE/);
    await expect(fixture.port.cleanup(join(workspacePath, 'src'))).rejects.toThrow(/WORKSPACE_ESCAPE/);

    await fixture.port.cleanup(workspacePath);
    expect(existsSync(workspacePath)).toBe(false);
    // Idempotent if called again on already-deleted direct child
    await fixture.port.cleanup(workspacePath);
  });

  it('freshly clones an existing remote run branch when workspace does not exist locally yet', async ({ onTestFinished }) => {
    const fixture = createRepoFixture(onTestFinished);
    const runId = 'run_fresh_remote_branch';
    const branchName = runBranchName(55, runId);

    const remoteBranchSha = await pushRemoteCommit(
      fixture,
      branchName,
      { 'docs/plans/issue-55/plan.md': '# Plan\n' },
      'Pre-existing remote plan',
    );

    const ensured = await fixture.port.ensureWorkspace({
      runId,
      remoteUrl: fixture.bareRemote,
      defaultBranch: 'main',
      branchName,
      expectedHeadSha: remoteBranchSha,
      auth: testAuth,
    });

    expect(ensured.diverged).toBe(false);
    expect(ensured.baseSha).toBe(fixture.initialSha);
    expect(ensured.headSha).toBe(remoteBranchSha);
    expect(await fixture.port.readFile(ensured.workspacePath, 'docs/plans/issue-55/plan.md')).toBe('# Plan\n');
  });

  it('validates remote URLs, ref names, commit SHAs, and missing-root cleanup targets strictly', async ({ onTestFinished }) => {
    const root = makeTempDir('factory-workspace-validation-', onTestFinished);
    const workspacesRoot = join(root, 'workspaces');
    const bareDir = join(root, 'fake-remote');
    mkdirSync(bareDir, { recursive: true });
    const port = createGitWorkspacePort({ workspacesRoot, allowLocalRemotes: true });
    const runId = 'run_validate_inputs_01';
    const branchName = runBranchName(77, runId);

    // Valid HTTPS URL passes; malformed HTTPS URL and scheme/SCP URLs with allowLocalRemotes fail
    expect(() => assertValidRemoteUrl('https://github.com/owner/repo.git', false)).not.toThrow();
    expect(() => assertValidRemoteUrl('https://[invalid-url', false)).toThrow(/HTTPS/i);
    expect(() => assertValidRemoteUrl('http://github.com/owner/repo.git', true)).toThrow(/HTTPS/i);
    expect(() => assertValidRemoteUrl('git@github.com:owner/repo.git', true)).toThrow(/HTTPS/i);

    // Invalid ref name & SHA (including force-push '+' prefix) are rejected
    await expect(
      port.ensureWorkspace({
        runId,
        remoteUrl: bareDir,
        defaultBranch: 'main',
        branchName: '--evil-branch',
        auth: testAuth,
      }),
    ).rejects.toThrow(/Invalid branchName/);
    await expect(
      port.ensureWorkspace({
        runId,
        remoteUrl: bareDir,
        defaultBranch: 'main',
        branchName,
        expectedHeadSha: '+deadbeef',
        auth: testAuth,
      }),
    ).rejects.toThrow(/Invalid expectedHeadSha/);

    // cleanup on a port whose workspacesRoot does not exist yet refuses invalid targets cleanly
    const missingRootPort = createGitWorkspacePort({ workspacesRoot: join(root, 'not-created-yet') });
    await expect(missingRootPort.cleanup(join(root, 'not-created-yet', 'run_missing'))).rejects.toThrow(
      /WORKSPACE_ESCAPE/,
    );
  });

  it('recovers partial non-git directories and re-syncs existing workspaces before remote branch exists', async ({ onTestFinished }) => {
    const fixture = createRepoFixture(onTestFinished);
    const runId = 'run_recover_partial_01';
    const branchName = runBranchName(77, runId);

    // Partial non-git directory at workspacePath is recovered cleanly on ensureWorkspace
    const staleDir = join(fixture.workspacesRoot, runId);
    mkdirSync(staleDir, { recursive: true });
    writeFileSync(join(staleDir, 'leftover.txt'), 'stale', 'utf8');

    const ensured = await fixture.port.ensureWorkspace({
      runId,
      remoteUrl: fixture.bareRemote,
      defaultBranch: 'main',
      branchName,
      auth: testAuth,
    });
    expect(existsSync(join(ensured.workspacePath, 'leftover.txt'))).toBe(false);

    // Existing workspace when remote branch does NOT exist yet cleans untracked files
    writeFileSync(join(ensured.workspacePath, 'untracked.txt'), 'dirty', 'utf8');
    const resyncNoRemote = await fixture.port.ensureWorkspace({
      runId,
      remoteUrl: fixture.bareRemote,
      defaultBranch: 'main',
      branchName,
      auth: testAuth,
    });
    expect(resyncNoRemote.diverged).toBe(false);
    expect(existsSync(join(ensured.workspacePath, 'untracked.txt'))).toBe(false);
  });

  it('detects cold-start .git/config tampering, unset security keys, and deleted .git/config as FORBIDDEN_PATH_MODIFIED', async ({ onTestFinished }) => {
    const fixture = createRepoFixture(onTestFinished);
    const runId = 'run_cold_config_check1';
    const branchName = runBranchName(78, runId);

    const ensured = await fixture.port.ensureWorkspace({
      runId,
      remoteUrl: fixture.bareRemote,
      defaultBranch: 'main',
      branchName,
      auth: testAuth,
    });

    const coldPort = createGitWorkspacePort({ workspacesRoot: fixture.workspacesRoot, allowLocalRemotes: true });
    expect(await coldPort.validateChanges(ensured.workspacePath)).toEqual({ ok: true, files: [] });

    // Tampered core.hooksPath value
    await runGit(['config', '--local', 'core.hooksPath', '.git/hooks'], {
      cwd: ensured.workspacePath,
    });
    expect(await coldPort.validateChanges(ensured.workspacePath)).toEqual({
      ok: false,
      code: 'FORBIDDEN_PATH_MODIFIED',
      paths: ['.git/config'],
    });

    // Unset core.hooksPath key (git config --local --get exits 1)
    await runGit(['config', '--local', '--unset', 'core.hooksPath'], {
      cwd: ensured.workspacePath,
    });
    expect(await coldPort.validateChanges(ensured.workspacePath)).toEqual({
      ok: false,
      code: 'FORBIDDEN_PATH_MODIFIED',
      paths: ['.git/config'],
    });

    // Restore safe config, then unset submodule.recurse key (git config --local --get exits 1)
    await fixture.port.ensureWorkspace({
      runId,
      remoteUrl: fixture.bareRemote,
      defaultBranch: 'main',
      branchName,
      expectedHeadSha: ensured.headSha,
      auth: testAuth,
    });
    await runGit(['config', '--local', '--unset', 'submodule.recurse'], {
      cwd: ensured.workspacePath,
    });
    expect(await coldPort.validateChanges(ensured.workspacePath)).toEqual({
      ok: false,
      code: 'FORBIDDEN_PATH_MODIFIED',
      paths: ['.git/config'],
    });

    // Pre-aborted signal on cold-start config read still rejects (does not swallow non-exit-1 errors)
    const aborted = new AbortController();
    aborted.abort();
    await expect(coldPort.validateChanges(ensured.workspacePath, aborted.signal)).rejects.toThrow();

    // Deleting .git/config returns FORBIDDEN_PATH_MODIFIED for both warm and cold ports instead of throwing ENOENT
    rmSync(join(ensured.workspacePath, '.git', 'config'));
    expect(await fixture.port.validateChanges(ensured.workspacePath)).toEqual({
      ok: false,
      code: 'FORBIDDEN_PATH_MODIFIED',
      paths: ['.git/config'],
    });
    expect(await coldPort.validateChanges(ensured.workspacePath)).toEqual({
      ok: false,
      code: 'FORBIDDEN_PATH_MODIFIED',
      paths: ['.git/config'],
    });
  });

  it('handles deleted tracked files, staged renames, intra-workspace links, and dangling escape symlinks', async ({ onTestFinished }) => {
    const fixture = createRepoFixture(onTestFinished);
    const runId = 'run_files_and_links_01';
    const branchName = runBranchName(79, runId);

    const ensured = await fixture.port.ensureWorkspace({
      runId,
      remoteUrl: fixture.bareRemote,
      defaultBranch: 'main',
      branchName,
      auth: testAuth,
    });

    // Deleted tracked file
    rmSync(join(ensured.workspacePath, 'README.md'));
    expect(await fixture.port.validateChanges(ensured.workspacePath)).toEqual({
      ok: true,
      files: [{ path: 'README.md', previousPath: null }],
    });
    await fixture.port.resetToHead(ensured.workspacePath, ensured.headSha);

    // Staged rename
    await runGit(['mv', 'src/app.ts', 'src/app-moved.ts'], {
      cwd: ensured.workspacePath,
    });
    expect(await fixture.port.validateChanges(ensured.workspacePath)).toEqual({
      ok: true,
      files: [{ path: 'src/app-moved.ts', previousPath: 'src/app.ts' }],
    });
    await fixture.port.resetToHead(ensured.workspacePath, ensured.headSha);

    // Intra-workspace junction/symlink pointing inside workspace is allowed
    const insideLink = join(ensured.workspacePath, 'src-link');
    symlinkSync(join(ensured.workspacePath, 'src'), insideLink, process.platform === 'win32' ? 'junction' : 'dir');
    expect(await fixture.port.readFile(ensured.workspacePath, 'src-link/app.ts')).toBe('export const value = 1;\n');
    rmSync(insideLink, { recursive: true, force: true });

    // Dangling symlink pointing outside workspace is caught (when platform permits creating it)
    const danglingLink = join(ensured.workspacePath, 'dangling-escape');
    let danglingCreated = false;
    try {
      symlinkSync(join(fixture.root, 'nonexistent-outside.txt'), danglingLink, 'file');
      danglingCreated = true;
    } catch {
      // Unprivileged Windows without Developer Mode
    }
    if (danglingCreated) {
      expect(await fixture.port.validateChanges(ensured.workspacePath)).toEqual({
        ok: false,
        code: 'WORKSPACE_ESCAPE',
        paths: ['dangling-escape'],
      });
      await expect(fixture.port.readFile(ensured.workspacePath, 'dangling-escape')).rejects.toThrow(/WORKSPACE_ESCAPE/);
      rmSync(danglingLink, { force: true });
    }
  });

  it('deduplicates commit trailers and preserves ahead local commits on ensureWorkspace', async ({ onTestFinished }) => {
    const fixture = createRepoFixture(onTestFinished);
    const runId = 'run_ahead_and_trailer1';
    const branchName = runBranchName(80, runId);

    const ensured = await fixture.port.ensureWorkspace({
      runId,
      remoteUrl: fixture.bareRemote,
      defaultBranch: 'main',
      branchName,
      auth: testAuth,
    });

    // commitAll does not duplicate Software-Factory-Run trailer when already present
    writeFileSync(join(ensured.workspacePath, 'src', 'trailer.ts'), 'export const t = 1;\n', 'utf8');
    const c1 = await fixture.port.commitAll({
      workspacePath: ensured.workspacePath,
      message: `Already has trailer\n\nSoftware-Factory-Run: ${runId}`,
      authorName: 'Owner',
      authorEmail: 'owner@example.test',
      runId,
    });
    expect(c1).not.toBeNull();
    const body = (
      await runGit(['show', '-s', '--format=%B', c1!.sha], {
        cwd: ensured.workspacePath,
      })
    ).stdout;
    expect(body.match(new RegExp(`Software-Factory-Run: ${runId}`, 'g'))?.length).toBe(1);

    // Push c1, then create local commit c2 (local cleanly ahead of remote)
    await fixture.port.push({
      workspacePath: ensured.workspacePath,
      branchName,
      expectedSha: c1!.sha,
      auth: testAuth,
    });

    writeFileSync(join(ensured.workspacePath, 'src', 'ahead.ts'), 'export const ahead = 1;\n', 'utf8');
    const c2 = await fixture.port.commitAll({
      workspacePath: ensured.workspacePath,
      message: 'Unpushed local commit',
      authorName: 'Owner',
      authorEmail: 'owner@example.test',
      runId,
    });
    expect(c2).not.toBeNull();

    // Local cleanly ahead of remote with expectedHeadSha === c2 AND with expectedHeadSha omitted -> preserves c2
    const aheadSync = await fixture.port.ensureWorkspace({
      runId,
      remoteUrl: fixture.bareRemote,
      defaultBranch: 'main',
      branchName,
      expectedHeadSha: c2!.sha,
      auth: testAuth,
    });
    expect(aheadSync.diverged).toBe(false);
    expect(aheadSync.headSha).toBe(c2!.sha);

    const aheadSyncOmitted = await fixture.port.ensureWorkspace({
      runId,
      remoteUrl: fixture.bareRemote,
      defaultBranch: 'main',
      branchName,
      auth: testAuth,
    });
    expect(aheadSyncOmitted.diverged).toBe(false);
    expect(aheadSyncOmitted.headSha).toBe(c2!.sha);
  });

  it('flags unexpected expectedHeadSha as diverged on ahead, linear, and fresh-clone ensureWorkspace', async ({ onTestFinished }) => {
    const fixture = createRepoFixture(onTestFinished);
    const runId = 'run_expected_sha_div01';
    const branchName = runBranchName(83, runId);
    const badExpectedSha = '0'.repeat(40);

    const remoteBranchSha = await pushRemoteCommit(
      fixture,
      branchName,
      { 'src/remote.ts': 'export const r = 1;\n' },
      'Remote branch commit',
    );

    // Fresh clone with unknown expectedHeadSha -> diverged: true
    const freshDiverged = await fixture.port.ensureWorkspace({
      runId,
      remoteUrl: fixture.bareRemote,
      defaultBranch: 'main',
      branchName,
      expectedHeadSha: badExpectedSha,
      auth: testAuth,
    });
    expect(freshDiverged.diverged).toBe(true);
    expect(freshDiverged.headSha).toBe(remoteBranchSha);

    // Local is ancestor of remote (equal), unknown expectedHeadSha -> diverged: true
    const linearButUnexpected = await fixture.port.ensureWorkspace({
      runId,
      remoteUrl: fixture.bareRemote,
      defaultBranch: 'main',
      branchName,
      expectedHeadSha: badExpectedSha,
      auth: testAuth,
    });
    expect(linearButUnexpected.diverged).toBe(true);

    // Local cleanly ahead of remote with unknown expectedHeadSha -> diverged: true
    writeFileSync(join(freshDiverged.workspacePath, 'src', 'local-ahead.ts'), 'export const a = 1;\n', 'utf8');
    await fixture.port.commitAll({
      workspacePath: freshDiverged.workspacePath,
      message: 'Unpushed local commit',
      authorName: 'Owner',
      authorEmail: 'owner@example.test',
      runId,
    });
    const aheadDiverged = await fixture.port.ensureWorkspace({
      runId,
      remoteUrl: fixture.bareRemote,
      defaultBranch: 'main',
      branchName,
      expectedHeadSha: badExpectedSha,
      auth: testAuth,
    });
    expect(aheadDiverged.diverged).toBe(true);
  });

  it('commits active conflict merges even when resolved identically to HEAD (ours)', async ({ onTestFinished }) => {
    const fixture = createRepoFixture(onTestFinished);
    const runId = 'run_ours_merge_commit1';
    const branchName = runBranchName(81, runId);

    const { workspacePath } = await fixture.port.ensureWorkspace({
      runId,
      remoteUrl: fixture.bareRemote,
      defaultBranch: 'main',
      branchName,
      auth: testAuth,
    });

    writeFileSync(join(workspacePath, 'src', 'app.ts'), 'export const value = 100;\n', 'utf8');
    const branchCommit = await fixture.port.commitAll({
      workspacePath,
      message: 'Branch edit',
      authorName: 'Owner',
      authorEmail: 'owner@example.test',
      runId,
    });
    expect(branchCommit).not.toBeNull();

    const mainConflictSha = await pushRemoteCommit(
      fixture,
      'main',
      { 'src/app.ts': 'export const value = 200;\n' },
      'Main conflicting edit',
    );

    const started = await fixture.port.startConflictMerge({
      workspacePath,
      defaultBranch: 'main',
      auth: testAuth,
    });
    expect(started).toEqual({ baseSha: mainConflictSha, conflictedFiles: ['src/app.ts'] });
    expect(existsSync(join(workspacePath, '.git', 'MERGE_HEAD'))).toBe(true);

    // Resolve the conflict identically to HEAD (ours) so staged diff against HEAD is empty
    writeFileSync(join(workspacePath, 'src', 'app.ts'), 'export const value = 100;\n', 'utf8');

    const mergeCommit = await fixture.port.commitAll({
      workspacePath,
      message: 'Resolve conflict keeping ours',
      authorName: 'Owner',
      authorEmail: 'owner@example.test',
      runId,
    });

    expect(mergeCommit).not.toBeNull();
    expect(mergeCommit!.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(mergeCommit!.sha).not.toBe(branchCommit!.sha);
    expect(mergeCommit!.files).toEqual([]);
    expect(existsSync(join(workspacePath, '.git', 'MERGE_HEAD'))).toBe(false);
    expect(await fixture.port.isAncestor(workspacePath, mainConflictSha, mergeCommit!.sha)).toBe(true);
    expect(await fixture.port.isAncestor(workspacePath, branchCommit!.sha, mergeCommit!.sha)).toBe(true);
    expect(await fixture.port.readFile(workspacePath, 'src/app.ts')).toBe('export const value = 100;\n');
    expect(await fixture.port.validateChanges(workspacePath)).toEqual({ ok: true, files: [] });
  });

  it('handles clean startConflictMerge, unknown isAncestor SHAs, and aborted signals', async ({ onTestFinished }) => {
    const fixture = createRepoFixture(onTestFinished);
    const runId = 'run_abort_and_clean_01';
    const branchName = runBranchName(82, runId);

    const ensured = await fixture.port.ensureWorkspace({
      runId,
      remoteUrl: fixture.bareRemote,
      defaultBranch: 'main',
      branchName,
      auth: testAuth,
    });

    // Clean startConflictMerge (when main advanced without conflicts) returns empty conflictedFiles
    await pushRemoteCommit(fixture, 'main', { 'docs/clean.md': 'ok\n' }, 'Clean main commit');
    const cleanMerge = await fixture.port.startConflictMerge({
      workspacePath: ensured.workspacePath,
      defaultBranch: 'main',
      auth: testAuth,
    });
    expect(cleanMerge.conflictedFiles).toEqual([]);
    await fixture.port.resetToHead(ensured.workspacePath, ensured.headSha);

    // isAncestor returns false for unknown SHA; pre-aborted signals reject across git operations
    const unknownSha = '0'.repeat(40);
    expect(await fixture.port.isAncestor(ensured.workspacePath, unknownSha, ensured.headSha)).toBe(false);

    const aborted = new AbortController();
    aborted.abort();
    await expect(
      fixture.port.isAncestor(ensured.workspacePath, ensured.baseSha, ensured.headSha, aborted.signal),
    ).rejects.toThrow();
    await expect(
      fixture.port.readFile(ensured.workspacePath, 'README.md', ensured.headSha, aborted.signal),
    ).rejects.toThrow();
    await expect(
      fixture.port.syncBaseAndTestMerge({
        workspacePath: ensured.workspacePath,
        defaultBranch: 'main',
        branchName,
        auth: testAuth,
        signal: aborted.signal,
      }),
    ).rejects.toThrow();
    await expect(
      fixture.port.startConflictMerge({
        workspacePath: ensured.workspacePath,
        defaultBranch: 'main',
        auth: testAuth,
        signal: aborted.signal,
      }),
    ).rejects.toThrow();
  });

  it('passes author and committer identity env vars to git merge in startConflictMerge so it succeeds without global/local git user config', async ({ onTestFinished }) => {
    const fixture = createRepoFixture(onTestFinished);
    const runId = 'run_merge_author_env_1';
    const branchName = runBranchName(84, runId);

    const { workspacePath } = await fixture.port.ensureWorkspace({
      runId,
      remoteUrl: fixture.bareRemote,
      defaultBranch: 'main',
      branchName,
      auth: testAuth,
    });

    // Verify local repo has no user.name or user.email configured
    await expect(runGit(['config', '--local', '--get', 'user.name'], { cwd: workspacePath })).rejects.toThrow();
    await expect(runGit(['config', '--local', '--get', 'user.email'], { cwd: workspacePath })).rejects.toThrow();

    writeFileSync(join(workspacePath, 'src', 'app.ts'), 'export const value = 10;\n', 'utf8');
    const branchCommit = await fixture.port.commitAll({
      workspacePath,
      message: 'Branch edit',
      authorName: 'Owner',
      authorEmail: 'owner@example.test',
      runId,
    });
    expect(branchCommit).not.toBeNull();

    await pushRemoteCommit(fixture, 'main', { 'src/app.ts': 'export const value = 20;\n' }, 'Main edit');

    const mergeEnvs: (NodeJS.ProcessEnv | undefined)[] = [];
    const spyExec: GitRunner = async (args, options) => {
      if (args.includes('merge') && args.includes('--no-commit')) {
        mergeEnvs.push(options.env);
        return { stdout: '', stderr: '' };
      }
      if (args.includes('rev-parse')) {
        return { stdout: `${fixture.initialSha}\n`, stderr: '' };
      }
      return { stdout: '', stderr: '' };
    };
    const spyPort = createGitWorkspacePort({
      workspacesRoot: fixture.workspacesRoot,
      allowLocalRemotes: true,
      exec: spyExec,
    });

    // 1. Default author when author is omitted
    await spyPort.startConflictMerge({
      workspacePath,
      defaultBranch: 'main',
      auth: testAuth,
    });
    expect(mergeEnvs[0]).toMatchObject({
      GIT_AUTHOR_NAME: 'Software Factory',
      GIT_AUTHOR_EMAIL: 'software-factory@users.noreply.github.com',
      GIT_COMMITTER_NAME: 'Software Factory',
      GIT_COMMITTER_EMAIL: 'software-factory@users.noreply.github.com',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: nullHooksPath,
    });

    // 2. Explicit author forwarded to all four identity env vars
    await spyPort.startConflictMerge({
      workspacePath,
      defaultBranch: 'main',
      auth: testAuth,
      author: { name: 'Ada Lovelace', email: 'ada@example.test' },
    });
    expect(mergeEnvs[1]).toMatchObject({
      GIT_AUTHOR_NAME: 'Ada Lovelace',
      GIT_AUTHOR_EMAIL: 'ada@example.test',
      GIT_COMMITTER_NAME: 'Ada Lovelace',
      GIT_COMMITTER_EMAIL: 'ada@example.test',
    });

    // 3. Real git merge --no-commit --no-ff succeeds with explicit author and zero local/global git user config
    const realStarted = await fixture.port.startConflictMerge({
      workspacePath,
      defaultBranch: 'main',
      auth: testAuth,
      author: { name: 'Ada Lovelace', email: 'ada@example.test' },
    });
    expect(realStarted.conflictedFiles).toEqual(['src/app.ts']);
  });

  it('allows unchanged inherited .github/workflows/** from MERGE_HEAD during conflict validation and commitAll', async ({ onTestFinished }) => {
    const fixture = createRepoFixture(onTestFinished);
    const runId = 'run_inherit_workflows1';
    const branchName = runBranchName(85, runId);

    // Seed initial workflows on main before creating the run branch
    await pushRemoteCommit(
      fixture,
      'main',
      {
        '.github/workflows/ci.yml': 'name: CI\non: push\n',
        '.github/workflows/legacy.yml': 'name: Legacy\n',
        '.github/workflows/rename-old.yml': 'name: Rename Me\njobs:\n  test:\n    runs-on: ubuntu-latest\n',
      },
      'Seed workflows on main',
    );

    const { workspacePath } = await fixture.port.ensureWorkspace({
      runId,
      remoteUrl: fixture.bareRemote,
      defaultBranch: 'main',
      branchName,
      auth: testAuth,
    });

    // Run branch edits src/app.ts only
    writeFileSync(join(workspacePath, 'src', 'app.ts'), 'export const value = 101;\n', 'utf8');
    const branchCommit = await fixture.port.commitAll({
      workspacePath,
      message: 'Branch source change',
      authorName: 'Owner',
      authorEmail: 'owner@example.test',
      runId,
    });
    expect(branchCommit).not.toBeNull();

    // Base branch modifies ci.yml, adds deploy.yml, deletes legacy.yml, renames rename-old.yml -> rename-new.yml, and conflicts on src/app.ts
    await pushRemoteCommit(
      fixture,
      'main',
      {
        '.github/workflows/ci.yml': 'name: CI v2\non: [push, pull_request]\n',
        '.github/workflows/deploy.yml': 'name: Deploy\n',
        '.github/workflows/legacy.yml': null,
        '.github/workflows/rename-old.yml': null,
        '.github/workflows/rename-new.yml': 'name: Rename Me\njobs:\n  test:\n    runs-on: ubuntu-latest\n',
        'src/app.ts': 'export const value = 202;\n',
      },
      'Main updates workflows and src/app.ts',
    );

    const started = await fixture.port.startConflictMerge({
      workspacePath,
      defaultBranch: 'main',
      auth: testAuth,
    });
    expect(started.conflictedFiles).toEqual(['src/app.ts']);

    // Resolver resolves ONLY src/app.ts
    writeFileSync(join(workspacePath, 'src', 'app.ts'), 'export const value = 303;\n', 'utf8');

    // Strict default validateChanges STILL rejects .github/workflows/**
    const strictResult = await fixture.port.validateChanges(workspacePath);
    expect(strictResult.ok).toBe(false);
    if (!strictResult.ok) {
      expect(strictResult.code).toBe('FORBIDDEN_PATH_MODIFIED');
      expect(strictResult.paths).toEqual(
        expect.arrayContaining(['.github/workflows/ci.yml', '.github/workflows/deploy.yml']),
      );
    }

    // Conflict validation and commitAll with allowInheritedFromMergeHead: true PASS when workflows match MERGE_HEAD unchanged
    const inheritedResult = await fixture.port.validateChanges(workspacePath, undefined, {
      allowInheritedFromMergeHead: true,
    });
    expect(inheritedResult.ok).toBe(true);

    const merged = await fixture.port.commitAll({
      workspacePath,
      message: 'Resolve src/app.ts keeping inherited workflows',
      authorName: 'Owner',
      authorEmail: 'owner@example.test',
      runId,
      allowInheritedFromMergeHead: true,
    });
    expect(merged).not.toBeNull();
    expect(await fixture.port.readFile(workspacePath, '.github/workflows/ci.yml')).toBe(
      'name: CI v2\non: [push, pull_request]\n',
    );
    expect(await fixture.port.readFile(workspacePath, '.github/workflows/legacy.yml')).toBeNull();

    // Outside an active merge (no MERGE_HEAD), allowInheritedFromMergeHead: true still rejects workflow edits
    writeFileSync(join(workspacePath, '.github', 'workflows', 'ci.yml'), 'name: Post-merge tamper\n', 'utf8');
    expect(
      await fixture.port.validateChanges(workspacePath, undefined, { allowInheritedFromMergeHead: true }),
    ).toEqual({
      ok: false,
      code: 'FORBIDDEN_PATH_MODIFIED',
      paths: ['.github/workflows/ci.yml'],
    });
  });

  it('rejects resolver edits to workflows, created workflows, and .git/** during conflict resolution even with allowInheritedFromMergeHead', async ({ onTestFinished }) => {
    const fixture = createRepoFixture(onTestFinished);
    const runId = 'run_reject_wf_tamper1';
    const branchName = runBranchName(87, runId);

    await pushRemoteCommit(fixture, 'main', { '.github/workflows/ci.yml': 'name: CI\n' }, 'Seed workflow');

    const { workspacePath } = await fixture.port.ensureWorkspace({
      runId,
      remoteUrl: fixture.bareRemote,
      defaultBranch: 'main',
      branchName,
      auth: testAuth,
    });

    writeFileSync(join(workspacePath, 'src', 'app.ts'), 'export const value = 101;\n', 'utf8');
    await fixture.port.commitAll({
      workspacePath,
      message: 'Branch source change',
      authorName: 'Owner',
      authorEmail: 'owner@example.test',
      runId,
    });

    await pushRemoteCommit(
      fixture,
      'main',
      { '.github/workflows/ci.yml': 'name: CI v2\n', 'src/app.ts': 'export const value = 202;\n' },
      'Main updates ci.yml and src/app.ts',
    );

    await fixture.port.startConflictMerge({
      workspacePath,
      defaultBranch: 'main',
      auth: testAuth,
    });
    writeFileSync(join(workspacePath, 'src', 'app.ts'), 'export const value = 303;\n', 'utf8');

    // 1. Resolver editing inherited ci.yml (unstaged) is REJECTED
    const originalInheritedCi = readFileSync(join(workspacePath, '.github', 'workflows', 'ci.yml'), 'utf8');
    writeFileSync(join(workspacePath, '.github', 'workflows', 'ci.yml'), 'name: Tampered\n', 'utf8');
    expect(
      await fixture.port.validateChanges(workspacePath, undefined, { allowInheritedFromMergeHead: true }),
    ).toEqual({
      ok: false,
      code: 'FORBIDDEN_PATH_MODIFIED',
      paths: ['.github/workflows/ci.yml'],
    });

    // 2. Resolver staging tampered ci.yml via git add is STILL REJECTED
    await runGit(['add', '.github/workflows/ci.yml'], { cwd: workspacePath });
    expect(
      await fixture.port.validateChanges(workspacePath, undefined, { allowInheritedFromMergeHead: true }),
    ).toEqual({
      ok: false,
      code: 'FORBIDDEN_PATH_MODIFIED',
      paths: ['.github/workflows/ci.yml'],
    });

    // Restore inherited ci.yml
    writeFileSync(join(workspacePath, '.github', 'workflows', 'ci.yml'), originalInheritedCi, 'utf8');
    await runGit(['add', '.github/workflows/ci.yml'], { cwd: workspacePath });

    // 3. Resolver creating a new workflow or symlink under .github/workflows is REJECTED
    writeFileSync(join(workspacePath, '.github', 'workflows', 'evil.yml'), 'name: Evil\n', 'utf8');
    expect(
      await fixture.port.validateChanges(workspacePath, undefined, { allowInheritedFromMergeHead: true }),
    ).toEqual({
      ok: false,
      code: 'FORBIDDEN_PATH_MODIFIED',
      paths: ['.github/workflows/evil.yml'],
    });
    rmSync(join(workspacePath, '.github', 'workflows', 'evil.yml'));

    const outsideDir = join(fixture.root, 'outside-wf');
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, 'evil.yml'), 'name: Escape\n', 'utf8');
    const wfLink = join(workspacePath, '.github', 'workflows', 'linked-dir');
    symlinkSync(outsideDir, wfLink, process.platform === 'win32' ? 'junction' : 'dir');
    const linkValidation = await fixture.port.validateChanges(workspacePath, undefined, {
      allowInheritedFromMergeHead: true,
    });
    expect(linkValidation.ok).toBe(false);
    if (!linkValidation.ok) {
      expect(linkValidation.code).toBe('FORBIDDEN_PATH_MODIFIED');
      expect(linkValidation.paths[0]).toMatch(/^\.github\/workflows\/linked-dir/);
    }
    rmSync(wfLink, { recursive: true, force: true });

    // 4. Nested git repo under .github/workflows/ and .git/hooks planting are ALWAYS rejected
    await runGit(['init', join(workspacePath, '.github', 'workflows', 'nested')], { cwd: workspacePath });
    expect(
      await fixture.port.validateChanges(workspacePath, undefined, { allowInheritedFromMergeHead: true }),
    ).toEqual({
      ok: false,
      code: 'FORBIDDEN_PATH_MODIFIED',
      paths: ['.github/workflows/nested/', '.github/workflows/nested/.git'],
    });
    rmSync(join(workspacePath, '.github', 'workflows', 'nested'), { recursive: true, force: true });

    const hookFile = join(workspacePath, '.git', 'hooks', 'pre-commit');
    mkdirSync(join(workspacePath, '.git', 'hooks'), { recursive: true });
    writeFileSync(hookFile, '#!/bin/sh\nexit 0\n', 'utf8');
    expect(
      await fixture.port.validateChanges(workspacePath, undefined, { allowInheritedFromMergeHead: true }),
    ).toEqual({
      ok: false,
      code: 'FORBIDDEN_PATH_MODIFIED',
      paths: ['.git/hooks/pre-commit'],
    });
    rmSync(hookFile);
  });

  it('rejects unmerged workflow conflicts even when allowInheritedFromMergeHead is true', async ({ onTestFinished }) => {
    const fixture = createRepoFixture(onTestFinished);
    const runId = 'run_unmerged_workflow1';
    const branchName = runBranchName(86, runId);

    await pushRemoteCommit(fixture, 'main', { '.github/workflows/ci.yml': 'name: Base\n' }, 'Seed workflow');
    // Push conflicting branch commit directly to remote branch so branch already has a workflow change
    await pushRemoteCommit(fixture, branchName, { '.github/workflows/ci.yml': 'name: Branch\n' }, 'Branch workflow');
    await pushRemoteCommit(fixture, 'main', { '.github/workflows/ci.yml': 'name: Main\n' }, 'Main workflow');

    const { workspacePath } = await fixture.port.ensureWorkspace({
      runId,
      remoteUrl: fixture.bareRemote,
      defaultBranch: 'main',
      branchName,
      auth: testAuth,
    });

    const started = await fixture.port.startConflictMerge({
      workspacePath,
      defaultBranch: 'main',
      auth: testAuth,
    });
    expect(started.conflictedFiles).toEqual(['.github/workflows/ci.yml']);

    // Unmerged workflow conflict MUST be rejected even with allowInheritedFromMergeHead: true
    expect(
      await fixture.port.validateChanges(workspacePath, undefined, { allowInheritedFromMergeHead: true }),
    ).toEqual({
      ok: false,
      code: 'FORBIDDEN_PATH_MODIFIED',
      paths: ['.github/workflows/ci.yml'],
    });
  });

  it('ensureDirectory creates nested workspace directories safely and refuses symlinks, traversal, and protected paths', async ({ onTestFinished }) => {
    const fixture = createRepoFixture(onTestFinished);
    const runId = 'run_ensure_dir_safe_01';
    const branchName = runBranchName(87, runId);

    const { workspacePath } = await fixture.port.ensureWorkspace({
      runId,
      remoteUrl: fixture.bareRemote,
      defaultBranch: 'main',
      branchName,
      auth: testAuth,
    });

    await fixture.port.ensureDirectory!(workspacePath, 'docs/plans/issue-87');
    expect(existsSync(join(workspacePath, 'docs', 'plans', 'issue-87'))).toBe(true);
    // Calling again on existing safe directory is idempotent
    await fixture.port.ensureDirectory!(workspacePath, 'docs/plans/issue-87');

    // Reject traversal, absolute, and protected paths
    await expect(fixture.port.ensureDirectory!(workspacePath, '../outside')).rejects.toThrow(/WORKSPACE_ESCAPE/);
    await expect(fixture.port.ensureDirectory!(workspacePath, '.git/hooks')).rejects.toThrow(/FORBIDDEN_PATH_MODIFIED/);
    await expect(fixture.port.ensureDirectory!(workspacePath, '.github/workflows/sub')).rejects.toThrow(/FORBIDDEN_PATH_MODIFIED/);
    await expect(fixture.port.ensureDirectory!(workspacePath, 'README.md/sub')).rejects.toThrow(/WORKSPACE_ESCAPE/);

    // Reject symlink pointing outside workspace (directory junction on Windows, symlink on POSIX)
    const outsideDir = join(fixture.root, 'outside-target');
    mkdirSync(outsideDir, { recursive: true });
    const symlinkDocs = join(workspacePath, 'linked-docs');
    symlinkSync(outsideDir, symlinkDocs, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(fixture.port.ensureDirectory!(workspacePath, 'linked-docs/plans/issue-87')).rejects.toThrow(/WORKSPACE_ESCAPE/);
    expect(existsSync(join(outsideDir, 'plans'))).toBe(false);
  });
});
