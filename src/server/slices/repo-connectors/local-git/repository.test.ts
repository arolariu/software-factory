import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { inspectLocalRepository, verifyTarget } from './repository.js';

// Each test starts many Git processes, which is slow on Windows.
vi.setConfig({ testTimeout: 300_000 });

const root = mkdtempSync(join(tmpdir(), 'factory-local-root-'));
const project = join(root, 'project with spaces');
const data = join(root, 'factory');
const bare = join(root, 'store.git');
const empty = join(root, 'empty');
const child = join(project, 'child');
const nullFile = process.platform === 'win32' ? 'NUL' : '/dev/null';
const git = (...args: string[]) => execFileSync('git', ['-c', `core.hooksPath=${nullFile}`, ...args], {
  cwd: root, encoding: 'utf8', windowsHide: true,
  env: { PATH: process.env['PATH'], SystemRoot: process.env['SystemRoot'], GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: nullFile },
}).trim();
let initial: string;

beforeAll(() => {
  mkdirSync(data);
  git('init', '-q', '-b', 'main', project);
  mkdirSync(child);
  writeFileSync(join(project, 'sample.txt'), 'published\n');
  git('-C', project, 'add', 'sample.txt');
  git('-C', project, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'seed');
  initial = git('-C', project, 'rev-parse', 'HEAD');
  git('clone', '-q', '--bare', '--no-local', project, bare);
  git('init', '-q', '-b', 'main', empty);
  git('-C', project, 'remote', 'add', 'origin', 'https://upstream.invalid/project');
}, 30_000);

afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));

describe('inspecting a host-approved local Git directory', () => {
  it('reads the committed branch without refreshing or replacing dirty files or the index', async () => {
    const index = join(project, '.git', 'index');
    writeFileSync(join(project, 'sample.txt'), 'private edit');
    const before = readFileSync(index);
    const repo = await inspectLocalRepository(project, data);
    expect(repo).toMatchObject({ bare: false, branches: ['main'], suggestedBranch: 'main' });
    expect(await verifyTarget(repo, 'main')).toBe(initial);
    expect(git('-C', project, 'rev-parse', 'HEAD')).toBe(initial);
    expect(readFileSync(index)).toEqual(before);
    expect(readFileSync(join(project, 'sample.txt'), 'utf8')).toBe('private edit');
    await expect(verifyTarget(repo, 'main~0')).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('accepts the exact bare repository, not paths nested in other repositories', async () => {
    const repo = await inspectLocalRepository(bare, data);
    expect(repo.bare).toBe(true);
    expect(await verifyTarget(repo, 'main')).toBe(initial);
    const ordinary = join(root, 'ordinary');
    mkdirSync(ordinary);
    for (const path of [child, join(project, '.git'), ordinary]) {
      await expect(inspectLocalRepository(path, data)).rejects.toMatchObject({ code: 'LOCAL_GIT_NOT_ROOT' });
    }
    await expect(inspectLocalRepository(empty, data)).rejects.toMatchObject({ code: 'LOCAL_GIT_EMPTY' });
  });

  it('requires a local independent store outside the factory data directory', async () => {
    for (const path of ['relative', '\\\\unc.invalid\\share', '//unc.invalid/store', 'file:///tmp/sample']) {
      await expect(inspectLocalRepository(path, data)).rejects.toMatchObject({ code: 'LOCAL_GIT_UNSAFE' });
    }
    await expect(inspectLocalRepository(project, child)).rejects.toMatchObject({ code: 'LOCAL_GIT_UNSAFE' });
    await expect(inspectLocalRepository(root, data)).rejects.toMatchObject({ code: 'LOCAL_GIT_UNSAFE' });
    const linked = join(root, 'linked');
    git('-C', project, 'worktree', 'add', '-q', '-b', 'other', linked);
    await expect(inspectLocalRepository(linked, data)).rejects.toMatchObject({ code: 'LOCAL_GIT_UNSAFE' });
    const indirect = join(root, 'indirect');
    git('clone', '--shared', '-q', project, indirect);
    await expect(inspectLocalRepository(indirect, data)).rejects.toMatchObject({ code: 'LOCAL_GIT_UNSAFE' });
  });

  it('does not accept a replacement folder with the same branch and commit', async () => {
    const path = join(root, 'moved');
    git('clone', '-q', project, path);
    const repo = await inspectLocalRepository(path, data);
    renameSync(path, join(root, 'previous'));
    git('clone', '-q', project, path);
    await expect(verifyTarget(repo, 'main')).rejects.toMatchObject({ code: 'LOCAL_GIT_CHANGED' });
  });

  it('refuses a promisor remote rather than obtaining missing objects from the network', async () => {
    const partial = join(root, 'partial');
    git('clone', '-q', project, partial);
    git('-C', partial, 'config', 'remote.origin.promisor', 'true');
    await expect(inspectLocalRepository(partial, data)).rejects.toMatchObject({ code: 'LOCAL_GIT_UNSAFE' });
  });

  it('distinguishes a removed root, invalid Git directory, unsupported object format and detached checkout', async () => {
    await expect(inspectLocalRepository(join(root, 'absent'), data)).rejects.toMatchObject({ code: 'LOCAL_GIT_CHANGED' });
    const malformed = join(root, 'invalid');
    mkdirSync(join(malformed, 'objects'), { recursive: true });
    writeFileSync(join(malformed, 'HEAD'), 'invalid');
    await expect(inspectLocalRepository(malformed, data)).rejects.toMatchObject({ code: 'LOCAL_GIT_NOT_ROOT' });
    const sha256 = join(root, 'sha256');
    git('init', '-q', '--object-format=sha256', sha256);
    await expect(inspectLocalRepository(sha256, data)).rejects.toMatchObject({ code: 'LOCAL_GIT_UNSAFE' });
    const detached = join(root, 'detached');
    git('clone', '-q', '--no-local', project, detached);
    git('-C', detached, 'checkout', '--detach', '-q');
    const info = await inspectLocalRepository(detached, data);
    expect(info.suggestedBranch).toBeNull();
    expect(await verifyTarget(info, 'main')).toBe(initial);
  });
});
