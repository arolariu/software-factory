import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createPermissionGuard } from './permission-guard.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createLink(target: string, linkPath: string, isDir: boolean): boolean {
  try {
    symlinkSync(target, linkPath, isDir ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file');
    return true;
  } catch (error) {
    // On Windows without Developer Mode, file symlinks may fail with EPERM; directory junctions always succeed.
    if (process.platform === 'win32' && !isDir && (error as NodeJS.ErrnoException).code === 'EPERM') {
      return false;
    }
    throw error;
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe('createPermissionGuard', () => {
  it('approves reads and writes inside the workspace root', () => {
    const root = makeTempDir('factory-guard-ws-');
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src', 'index.ts'), 'export const ok = true;\n', 'utf8');

    const guard = createPermissionGuard(root);

    expect(guard({ kind: 'read', path: 'src/index.ts' })).toEqual({ kind: 'approved' });
    expect(guard({ kind: 'read', path: join(root, 'src', 'index.ts') })).toEqual({ kind: 'approved' });
    expect(guard({ kind: 'read', path: '.' })).toEqual({ kind: 'approved' });
    expect(guard({ kind: 'write', fileName: 'src/index.ts' })).toEqual({ kind: 'approved' });
    expect(guard({ kind: 'write', fileName: 'src/new-dir/nested.ts' })).toEqual({ kind: 'approved' });
    expect(guard({ kind: 'read', path: '.github/workflows/ci.yml' })).toEqual({ kind: 'approved' });
  });

  it('denies path traversal, outside absolute paths, symlinks/junctions escaping workspace, .git, and .github/workflows writes (Review Focus #1)', () => {
    const parent = makeTempDir('factory-guard-escape-');
    const workspace = join(parent, 'workspace');
    const outside = join(parent, 'outside');
    mkdirSync(join(workspace, 'src'), { recursive: true });
    mkdirSync(join(workspace, '.git', 'hooks'), { recursive: true });
    mkdirSync(join(workspace, '.github', 'workflows'), { recursive: true });
    mkdirSync(outside, { recursive: true });

    const outsideSecret = join(outside, 'credentials.sqlite');
    writeFileSync(outsideSecret, 'secret-vault-data', 'utf8');
    writeFileSync(join(parent, 'credentials.sqlite'), 'sibling-vault-data', 'utf8');
    writeFileSync(join(workspace, '.git', 'config'), '[core]\n', 'utf8');
    writeFileSync(join(workspace, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
    writeFileSync(join(workspace, '.github', 'workflows', 'ci.yml'), 'name: CI\n', 'utf8');

    // Directory symlink/junction inside workspace pointing outside workspace.
    const dirLink = join(workspace, 'linked-outside');
    expect(createLink(outside, dirLink, true)).toBe(true);

    // Optional file symlink (succeeds on Linux/macOS and Windows Developer Mode).
    const fileLink = join(workspace, 'linked-secret.sqlite');
    const hasFileSymlink = createLink(outsideSecret, fileLink, false);

    // Dangling symlink/junction pointing to a non-existent path outside workspace.
    const danglingTarget = join(outside, 'does-not-exist-yet');
    const danglingDirLink = join(workspace, 'dangling-outside');
    const hasDanglingLink = createLink(danglingTarget, danglingDirLink, true);

    const guard = createPermissionGuard(workspace);
    const denied = { kind: 'denied-by-rules', rules: [] };

    // Relative parent traversal
    expect(guard({ kind: 'read', path: '../credentials.sqlite' })).toEqual(denied);
    expect(guard({ kind: 'write', fileName: '../credentials.sqlite' })).toEqual(denied);
    expect(guard({ kind: 'write', path: 'src/../../credentials.sqlite' })).toEqual(denied);

    // Absolute outside paths
    expect(guard({ kind: 'read', path: outsideSecret })).toEqual(denied);
    expect(guard({ kind: 'write', fileName: resolve(outside, 'new-file.txt') })).toEqual(denied);

    // Symlink / junction escape (existing and new child files)
    expect(guard({ kind: 'read', path: 'linked-outside/credentials.sqlite' })).toEqual(denied);
    expect(guard({ kind: 'write', fileName: 'linked-outside/pwned.txt' })).toEqual(denied);
    expect(guard({ kind: 'write', fileName: 'linked-outside/sub/new.txt' })).toEqual(denied);
    if (hasFileSymlink) {
      expect(guard({ kind: 'read', path: 'linked-secret.sqlite' })).toEqual(denied);
      expect(guard({ kind: 'write', fileName: 'linked-secret.sqlite' })).toEqual(denied);
    }
    if (hasDanglingLink) {
      expect(guard({ kind: 'write', fileName: 'dangling-outside' })).toEqual(denied);
      expect(guard({ kind: 'write', fileName: 'dangling-outside/payload.txt' })).toEqual(denied);
    }

    // Symlink cycle must fail closed instead of recursing forever
    const cycleA = join(workspace, 'cycle-a');
    const cycleB = join(workspace, 'cycle-b');
    if (createLink(cycleB, cycleA, true) && createLink(cycleA, cycleB, true)) {
      expect(guard({ kind: 'read', path: 'cycle-a/file.txt' })).toEqual(denied);
    }

    // .git metadata and hooks
    expect(guard({ kind: 'read', path: '.git/config' })).toEqual(denied);
    expect(guard({ kind: 'write', fileName: '.git/config' })).toEqual(denied);
    expect(guard({ kind: 'read', path: '.git/HEAD' })).toEqual(denied);
    expect(guard({ kind: 'write', fileName: '.git/hooks/pre-commit' })).toEqual(denied);
    expect(guard({ kind: 'write', fileName: '.git' })).toEqual(denied);

    // .github/workflows writes (including mixed case)
    expect(guard({ kind: 'write', fileName: '.github/workflows/ci.yml' })).toEqual(denied);
    expect(guard({ kind: 'write', fileName: '.github/workflows/new.yml' })).toEqual(denied);
    expect(guard({ kind: 'write', fileName: '.github/workflows' })).toEqual(denied);
    if (process.platform === 'win32') {
      expect(guard({ kind: 'write', fileName: '.GITHUB/WORKFLOWS/ci.yml' })).toEqual(denied);
    }

    // Writing to root directory itself, missing/empty paths, null bytes, or bad possiblePaths
    expect(guard({ kind: 'write', fileName: '.' })).toEqual(denied);
    expect(guard({ kind: 'read' })).toEqual(denied);
    expect(guard({ kind: 'write', fileName: '   ' })).toEqual(denied);
    expect(guard({ kind: 'read', path: 'src/app.ts\0.txt' })).toEqual(denied);
    expect(guard({ kind: 'read', path: 'src/index.ts', possiblePaths: ['../credentials.sqlite'] })).toEqual(denied);
  });

  it('always denies mcp, url, and unknown permission kinds', () => {
    const root = makeTempDir('factory-guard-kinds-');
    const guard = createPermissionGuard(root);
    const denied = { kind: 'denied-by-rules', rules: [] };

    expect(guard({ kind: 'mcp', toolName: 'github-list_issues' })).toEqual(denied);
    expect(guard({ kind: 'url', url: 'https://example.com' })).toEqual(denied);
    expect(guard({ kind: 'memory' })).toEqual(denied);
    expect(guard({ kind: 'custom-tool' })).toEqual(denied);
    expect(guard({ kind: 'unknown' })).toEqual(denied);
  });

  it('approves normal workspace shell commands and denies git push/remote, credential helpers, workflow mutations, and outside paths', () => {
    const parent = makeTempDir('factory-guard-shell-');
    const workspace = join(parent, 'workspace');
    const outside = join(parent, 'outside');
    mkdirSync(join(workspace, 'src'), { recursive: true });
    mkdirSync(outside, { recursive: true });

    const guard = createPermissionGuard(workspace);
    const denied = { kind: 'denied-by-rules', rules: [] };

    // Allowed workspace build/test/inspect commands
    expect(guard({ kind: 'shell', fullCommandText: 'npm test' })).toEqual({ kind: 'approved' });
    expect(guard({ kind: 'shell', fullCommandText: 'npx vitest run src/index.test.ts' })).toEqual({ kind: 'approved' });
    expect(guard({ kind: 'shell', fullCommandText: 'npx tsc --noEmit' })).toEqual({ kind: 'approved' });
    expect(guard({ kind: 'shell', fullCommandText: 'git status' })).toEqual({ kind: 'approved' });
    expect(guard({ kind: 'shell', fullCommandText: 'git diff --stat' })).toEqual({ kind: 'approved' });
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'node scripts/check.js',
        possiblePaths: ['src/index.ts'],
      }),
    ).toEqual({ kind: 'approved' });

    // Denied shell commands
    expect(guard({ kind: 'shell', fullCommandText: '' })).toEqual(denied);
    expect(guard({ kind: 'shell', fullCommandText: 'git push origin main' })).toEqual(denied);
    expect(guard({ kind: 'shell', fullCommandText: 'git -C . push --force' })).toEqual(denied);
    expect(guard({ kind: 'shell', fullCommandText: 'git remote set-url origin https://evil.test/repo.git' })).toEqual(denied);
    expect(guard({ kind: 'shell', fullCommandText: 'git remote -v' })).toEqual(denied);
    expect(guard({ kind: 'shell', fullCommandText: 'git config --global user.email a@b.com' })).toEqual(denied);
    expect(guard({ kind: 'shell', fullCommandText: 'git config --system core.autocrlf false' })).toEqual(denied);
    expect(guard({ kind: 'shell', fullCommandText: 'git credential-manager get' })).toEqual(denied);
    expect(guard({ kind: 'shell', fullCommandText: 'git config credential.helper store' })).toEqual(denied);
    expect(guard({ kind: 'shell', fullCommandText: 'echo evil > .git/hooks/pre-commit' })).toEqual(denied);
    expect(guard({ kind: 'shell', fullCommandText: 'cat .git/config' })).toEqual(denied);
    expect(guard({ kind: 'shell', fullCommandText: 'echo run > .github/workflows/ci.yml' })).toEqual(denied);
    expect(guard({ kind: 'shell', fullCommandText: 'type .github\\workflows\\release.yml' })).toEqual(denied);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'cat file.txt',
        possiblePaths: [join(outside, 'secret.txt')],
      }),
    ).toEqual(denied);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'cat file.txt',
        possiblePaths: ['.git/config'],
      }),
    ).toEqual(denied);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'echo ok',
        commands: [{ identifier: '' }, { identifier: 'git push' }],
      }),
    ).toEqual(denied);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'cat file.txt',
        possiblePaths: [''],
      }),
    ).toEqual(denied);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'cat file.txt',
        possiblePaths: ['.github/workflows/ci.yml'],
      }),
    ).toEqual(denied);
  });
});
