import { lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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

    expect(guard({ kind: 'read', path: 'src/index.ts' })).toEqual({ kind: 'approve-once' });
    expect(guard({ kind: 'read', path: join(root, 'src', 'index.ts') })).toEqual({ kind: 'approve-once' });
    expect(guard({ kind: 'read', path: '.' })).toEqual({ kind: 'approve-once' });
    expect(guard({ kind: 'write', fileName: 'src/index.ts' })).toEqual({ kind: 'approve-once' });
    expect(guard({ kind: 'write', fileName: 'src/new-dir/nested.ts' })).toEqual({ kind: 'approve-once' });
    expect(guard({ kind: 'read', path: '.github/workflows/ci.yml' })).toEqual({ kind: 'approve-once' });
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
    const denied = { kind: 'reject', feedback: expect.any(String) };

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
    const denied = { kind: 'reject', feedback: expect.any(String) };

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
    const denied = { kind: 'reject', feedback: expect.any(String) };

    // Allowed workspace build/test/inspect commands
    expect(guard({ kind: 'shell', fullCommandText: 'npm test' })).toEqual({ kind: 'approve-once' });
    expect(guard({ kind: 'shell', fullCommandText: 'npx vitest run src/index.test.ts' })).toEqual({ kind: 'approve-once' });
    expect(guard({ kind: 'shell', fullCommandText: 'npx tsc --noEmit' })).toEqual({ kind: 'approve-once' });
    expect(guard({ kind: 'shell', fullCommandText: 'git status' })).toEqual({ kind: 'approve-once' });
    expect(guard({ kind: 'shell', fullCommandText: 'git diff --stat' })).toEqual({ kind: 'approve-once' });
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'node scripts/check.js',
        possiblePaths: ['src/index.ts'],
      }),
    ).toEqual({ kind: 'approve-once' });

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

  it('closes SDK 1.0.34 permission bypass gaps: git.exe/quoted args, fileEdits, resolved paths/cwd, sandbox bypass, and non-string inputs', () => {
    const parent = makeTempDir('factory-guard-sdk1034-');
    const workspace = join(parent, 'workspace');
    const outside = join(parent, 'outside');
    mkdirSync(join(workspace, 'src'), { recursive: true });
    mkdirSync(join(workspace, 'a b'), { recursive: true });
    mkdirSync(outside, { recursive: true });

    const guard = createPermissionGuard(workspace);
    const approved = { kind: 'approve-once' };
    const denied = { kind: 'reject', feedback: expect.any(String) };

    // 1. git.exe and quoted flag arguments containing spaces
    expect(guard({ kind: 'shell', fullCommandText: 'git.exe push origin main' })).toEqual(denied);
    expect(guard({ kind: 'shell', fullCommandText: '"C:\\Program Files\\Git\\bin\\git.exe" push' })).toEqual(denied);
    expect(guard({ kind: 'shell', fullCommandText: 'git -C "a b" push' })).toEqual(denied);
    expect(guard({ kind: 'shell', fullCommandText: 'git.exe -C "a b" push --force' })).toEqual(denied);
    expect(guard({ kind: 'shell', fullCommandText: "git --work-tree 'a b' remote -v" })).toEqual(denied);
    expect(guard({ kind: 'shell', fullCommandText: 'git.exe -C "a b" config --global user.name x' })).toEqual(denied);
    expect(guard({ kind: 'shell', fullCommandText: 'git --no-pager remote' })).toEqual(denied);
    expect(guard({ kind: 'shell', fullCommandText: 'bash -c "git.exe -C \\"a b\\" push"' })).toEqual(denied);
    expect(guard({ kind: 'shell', fullCommandText: 'bash -c "git -c a=\\" \\" push"' })).toEqual(denied);
    expect(guard({ kind: 'shell', fullCommandText: 'bash -c "git -c a=\\" foo\\" push"' })).toEqual(denied);
    expect(guard({ kind: 'shell', fullCommandText: 'echo ".\\a\\" " ; git push # "' })).toEqual(denied);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'bash -c "C:\\Program Files\\Git\\bin\\git.exe -c a.b=c\\" \\\\ \\" push"',
      }),
    ).toEqual(denied);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'bash -c "C:\\Program Files\\Git\\bin\\git.exe -c a.b=c\\" \\" push"',
      }),
    ).toEqual(denied);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'bash -c "C:\\Program Files\\Git\\bin\\git.exe -c a=\\" \\" push"',
      }),
    ).toEqual(denied);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'echo ok',
        commandSegments: [{ fullCommandText: 'git -C "a b" push', identifier: 'git' }],
      }),
    ).toEqual(denied);
    // Benign git commands with spaces / commit message mentioning push remain approved
    expect(guard({ kind: 'shell', fullCommandText: 'git -C "a b" status' })).toEqual(approved);
    expect(guard({ kind: 'shell', fullCommandText: 'bash -c "git -c a=\\" \\" status"' })).toEqual(approved);
    expect(guard({ kind: 'shell', fullCommandText: 'git.exe diff --stat' })).toEqual(approved);
    expect(guard({ kind: 'shell', fullCommandText: 'git commit -m "do not push"' })).toEqual(approved);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'npm test',
        commandSegments: [{ fullCommandText: 'npm test', identifier: 'npm' }],
      }),
    ).toEqual(approved);

    // 2. fileEdits (before?.path / after?.path) and resolvedPath in read/write
    expect(
      guard({
        kind: 'write',
        fileName: 'src/a.ts',
        resolvedPath: join(workspace, 'src', 'a.ts'),
        fileEdits: [
          { before: { path: join(workspace, 'src', 'a.ts') }, after: { path: join(workspace, 'src', 'b.ts') } },
        ],
      }),
    ).toEqual(approved);
    expect(
      guard({
        kind: 'write',
        fileName: 'src/a.ts',
        fileEdits: [{ before: { path: 'src/a.ts' }, after: { path: '../outside/pwn.ts' } }],
      }),
    ).toEqual(denied);
    expect(
      guard({
        kind: 'write',
        fileName: 'src/a.ts',
        fileEdits: [{ before: { path: '../outside/secret.ts' }, after: { path: 'src/a.ts' } }],
      }),
    ).toEqual(denied);
    expect(
      guard({
        kind: 'write',
        fileName: 'src/a.ts',
        fileEdits: [{ after: { path: '.git/config' } }],
      }),
    ).toEqual(denied);
    expect(
      guard({
        kind: 'write',
        fileName: 'src/a.ts',
        fileEdits: [{ after: { path: '.github/workflows/ci.yml' } }],
      }),
    ).toEqual(denied);
    expect(
      guard({
        kind: 'read',
        path: 'src/a.ts',
        resolvedPath: join(outside, 'secret.txt'),
      }),
    ).toEqual(denied);
    expect(
      guard({
        kind: 'write',
        fileName: 'src/a.ts',
        resolvedPath: join(workspace, '.github', 'workflows', 'ci.yml'),
      }),
    ).toEqual(denied);

    // 3. resolvedWorkingDirectory, resolvedPaths, and requestSandboxBypass
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'npm test',
        resolvedWorkingDirectory: workspace,
        resolvedPaths: {
          'src/index.ts': join(workspace, 'src', 'index.ts'),
          'src/other.ts': undefined,
        },
      }),
    ).toEqual(approved);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'npm test',
        resolvedWorkingDirectory: join(workspace, 'src'),
        possiblePaths: ['./index.ts', '../a b/notes.txt'],
      }),
    ).toEqual(approved);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'cat file.txt',
        resolvedWorkingDirectory: join(workspace, 'src'),
        possiblePaths: ['../.git/config'],
      }),
    ).toEqual(denied);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'cat file.txt',
        resolvedWorkingDirectory: join(workspace, 'src'),
        possiblePaths: ['../.github/workflows/ci.yml'],
      }),
    ).toEqual(denied);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'cat file.txt',
        resolvedWorkingDirectory: join(workspace, 'src'),
        possiblePaths: ['../../outside/secret.txt'],
      }),
    ).toEqual(denied);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'npm test',
        resolvedWorkingDirectory: outside,
      }),
    ).toEqual(denied);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'npm test',
        resolvedWorkingDirectory: join(workspace, '.git'),
      }),
    ).toEqual(denied);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'npm test',
        resolvedPaths: { 'src/index.ts': join(outside, 'secret.txt') },
      }),
    ).toEqual(denied);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'npm test',
        resolvedPaths: { '../outside/secret.txt': undefined },
      }),
    ).toEqual(denied);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'npm test',
        resolvedPaths: [join(outside, 'secret.txt')] as unknown as Record<string, string>,
      }),
    ).toEqual(denied);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'npm test',
        resolvedPaths: [join(workspace, 'src', 'index.ts')] as unknown as Record<string, string>,
      }),
    ).toEqual(approved);
    expect(guard({ kind: 'shell', fullCommandText: 'npm test', requestSandboxBypass: true })).toEqual(denied);
    expect(guard({ kind: 'read', path: 'src/index.ts', requestSandboxBypass: true })).toEqual(denied);
    expect(guard({ kind: 'write', fileName: 'src/index.ts', requestSandboxBypass: true })).toEqual(denied);

    // 4. Non-string / malformed runtime path inputs fail closed
    expect(guard({ kind: 'read', path: 123 as unknown as string })).toEqual(denied);
    expect(guard({ kind: 'write', fileName: null as unknown as string })).toEqual(denied);
    expect(guard({ kind: 'read', path: 'src/a.ts', resolvedPath: {} as unknown as string })).toEqual(denied);
    expect(guard({ kind: 'read', path: 'src/a.ts', possiblePaths: 'src/a.ts' as unknown as string[] })).toEqual(denied);
    expect(guard({ kind: 'read', path: 'src/a.ts', possiblePaths: [42 as unknown as string] })).toEqual(denied);
    expect(guard({ kind: 'write', fileName: 'src/a.ts', fileEdits: 'bad' as unknown as [] })).toEqual(denied);
    expect(guard({ kind: 'write', fileName: 'src/a.ts', fileEdits: [null as unknown as Record<string, never>] })).toEqual(denied);
    expect(guard({ kind: 'write', fileName: 'src/a.ts', fileEdits: [{}] })).toEqual(denied);
    expect(guard({ kind: 'write', fileName: 'src/a.ts', fileEdits: [{ before: null as unknown as { path: string } }] })).toEqual(denied);
    expect(guard({ kind: 'write', fileName: 'src/a.ts', fileEdits: [{ after: null as unknown as { path: string } }] })).toEqual(denied);
    expect(guard({ kind: 'write', fileName: 'src/a.ts', fileEdits: [{ after: { path: 99 as unknown as string } }] })).toEqual(denied);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'npm test',
        resolvedWorkingDirectory: 123 as unknown as string,
      }),
    ).toEqual(denied);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'npm test',
        possiblePaths: 'src/a.ts' as unknown as string[],
      }),
    ).toEqual(denied);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'npm test',
        resolvedPaths: null as unknown as Record<string, string>,
      }),
    ).toEqual(denied);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'npm test',
        resolvedPaths: { a: 42 as unknown as string },
      }),
    ).toEqual(denied);
  });

  it('does not trim trailing spaces on paths and blocks trailing-space/dot protected segments', () => {
    const parent = makeTempDir('factory-guard-trailing-');
    const workspace = join(parent, 'workspace');
    const outside = join(parent, 'outside');
    mkdirSync(join(workspace, 'src'), { recursive: true });
    mkdirSync(join(workspace, '.git'), { recursive: true });
    mkdirSync(join(workspace, '.github', 'workflows'), { recursive: true });
    mkdirSync(outside, { recursive: true });

    const outsideSecret = join(outside, 'secret.txt');
    writeFileSync(outsideSecret, 'top-secret', 'utf8');
    writeFileSync(join(workspace, 'safe'), 'benign', 'utf8');

    const guard = createPermissionGuard(workspace);
    const approved = { kind: 'approve-once' };
    const denied = { kind: 'reject', feedback: expect.any(String) };

    // On POSIX (where NTFS trailing-space stripping does not apply), a distinct trailing-space
    // symlink 'safe ' pointing outside workspace must be resolved as 'safe ' and denied even though 'safe' is benign.
    if (process.platform !== 'win32') {
      const trailingLink = join(workspace, 'safe ');
      if (createLink(outsideSecret, trailingLink, false) && lstatSync(trailingLink).isSymbolicLink()) {
        expect(guard({ kind: 'read', path: 'safe' })).toEqual(approved);
        expect(guard({ kind: 'read', path: 'safe ' })).toEqual(denied);
        expect(guard({ kind: 'write', fileName: 'safe ' })).toEqual(denied);
      }
      const trailingDirLink = join(workspace, 'dir ');
      if (createLink(outside, trailingDirLink, true) && lstatSync(trailingDirLink).isSymbolicLink()) {
        expect(guard({ kind: 'read', path: 'dir /secret.txt' })).toEqual(denied);
        expect(guard({ kind: 'write', fileName: 'dir /pwned.txt' })).toEqual(denied);
      }
    }

    // Trailing spaces on parent traversal and Windows trailing space/dot protected path variants must always be denied
    expect(guard({ kind: 'read', path: '../outside/secret.txt ' })).toEqual(denied);
    expect(guard({ kind: 'write', fileName: '../outside/secret.txt ' })).toEqual(denied);
    expect(guard({ kind: 'read', path: '.git /config' })).toEqual(denied);
    expect(guard({ kind: 'write', fileName: '.git /config' })).toEqual(denied);
    expect(guard({ kind: 'write', fileName: '.git./config' })).toEqual(denied);
    expect(guard({ kind: 'write', fileName: '.git ' })).toEqual(denied);
    expect(guard({ kind: 'write', fileName: '.github /workflows/ci.yml' })).toEqual(denied);
    expect(guard({ kind: 'write', fileName: '.github/workflows /ci.yml' })).toEqual(denied);
    expect(guard({ kind: 'write', fileName: '.github/workflows./ci.yml' })).toEqual(denied);
    expect(guard({ kind: 'write', fileName: '.github./workflows./ci.yml' })).toEqual(denied);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'cat file.txt',
        possiblePaths: ['.git /config'],
      }),
    ).toEqual(denied);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'cat file.txt',
        possiblePaths: ['.github/workflows /ci.yml'],
      }),
    ).toEqual(denied);
  });

  it('returns no-result when managedApprovalRequired is set and notifies onDecision callback', () => {
    const root = makeTempDir('factory-guard-decision-');
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src', 'app.ts'), 'export const x = 1;\n', 'utf8');
    const decisions: unknown[] = [];
    const guard = createPermissionGuard(root, { onDecision: (entry) => decisions.push(entry) });

    expect(guard({ kind: 'read', path: 'src/app.ts', managedApprovalRequired: true })).toEqual({ kind: 'no-result' });
    // Policy denials ALWAYS win even when managedApprovalRequired is true (Thread 4)
    expect(guard({ kind: 'read', path: '../outside.txt', managedApprovalRequired: true })).toMatchObject({ kind: 'reject' });
    expect(guard({ kind: 'write', path: '.git/config', managedApprovalRequired: true })).toMatchObject({ kind: 'reject' });
    expect(guard({ kind: 'shell', fullCommandText: 'git push origin main', managedApprovalRequired: true })).toMatchObject({ kind: 'reject' });
    expect(guard({ kind: 'mcp', managedApprovalRequired: true })).toMatchObject({ kind: 'reject' });
    expect(guard({ kind: 'url', managedApprovalRequired: true })).toMatchObject({ kind: 'reject' });
    expect(guard({ kind: 'read', path: 'src/app.ts', requestSandboxBypass: true, managedApprovalRequired: true })).toMatchObject({ kind: 'reject' });

    // Full target (>200 chars, e.g. PEM key) is preserved intact for downstream redaction (Thread 3)
    const longPemCmd = `echo "-----BEGIN PRIVATE KEY-----\n${'A'.repeat(240)}\n-----END PRIVATE KEY-----"`;
    expect(guard({ kind: 'shell', fullCommandText: longPemCmd, toolCallId: 'tc-pem' })).toEqual({ kind: 'approve-once' });
    expect(decisions.at(-1)).toMatchObject({ toolCallId: 'tc-pem', target: longPemCmd });

    expect(guard({ kind: 'write', fileName: 'src/app.ts', toolCallId: 'tc-1' })).toEqual({ kind: 'approve-once' });
    expect(guard({ kind: 'shell', fullCommandText: 'git push origin main', toolCallId: 'tc-2' })).toEqual({
      kind: 'reject',
      feedback: expect.stringContaining('Software Factory'),
    });

    expect(decisions).toContainEqual(expect.objectContaining({ kind: 'read', decision: 'no-result' }));
    expect(decisions).toContainEqual(expect.objectContaining({ kind: 'write', decision: 'approve-once', toolCallId: 'tc-1', target: 'src/app.ts' }));
    expect(decisions).toContainEqual(expect.objectContaining({ kind: 'shell', decision: 'reject', toolCallId: 'tc-2', reason: expect.any(String) }));
  });

  it('allows read-only access and script execution for allowedReadRoots while blocking writes, cwd, escapes, .git, and shell mutations', () => {
    const parent = makeTempDir('factory-guard-read-roots-');
    const workspace = join(parent, 'workspace');
    const pluginDir = join(parent, 'plugin');
    const outside = join(parent, 'outside');
    const skillDir = join(pluginDir, 'skills', 'factory-planner');
    const scriptsDir = join(skillDir, 'scripts');

    mkdirSync(join(workspace, 'src'), { recursive: true });
    mkdirSync(scriptsDir, { recursive: true });
    mkdirSync(join(pluginDir, 'rules'), { recursive: true });
    mkdirSync(join(pluginDir, '.git'), { recursive: true });
    mkdirSync(outside, { recursive: true });

    const skillPath = join(skillDir, 'SKILL.md');
    const rulePath = join(pluginDir, 'rules', 'planning.md');
    const scriptPath = join(scriptsDir, 'validate-plan.mjs');
    const pluginGitConfig = join(pluginDir, '.git', 'config');
    const outsideSecret = join(outside, 'secret.txt');

    writeFileSync(skillPath, '# Planner Skill\n', 'utf8');
    writeFileSync(rulePath, '# Planning Rules\n', 'utf8');
    writeFileSync(scriptPath, 'console.log("ok");\n', 'utf8');
    writeFileSync(pluginGitConfig, '[core]\n', 'utf8');
    writeFileSync(outsideSecret, 'top-secret', 'utf8');

    const escapingLink = join(pluginDir, 'escaped-dir');
    expect(createLink(outside, escapingLink, true)).toBe(true);
    const danglingLink = join(pluginDir, 'dangling-outside');
    const hasDanglingLink = createLink(join(outside, 'nonexistent'), danglingLink, true);
    const workspaceToPluginLink = join(workspace, 'linked-plugin');
    expect(createLink(pluginDir, workspaceToPluginLink, true)).toBe(true);

    const guard = createPermissionGuard(workspace, {
      allowedReadRoots: [
        pluginDir,
        pluginDir, // duplicate should be deduplicated
        workspace, // workspace itself must not become read-only
        '',
        join(parent, 'does-not-exist'),
      ],
    });
    const approved = { kind: 'approve-once' };
    const denied = { kind: 'reject', feedback: expect.any(String) };

    // 1. Reads inside allowedReadRoot are approved; .git, traversal, and symlink escapes are rejected
    expect(guard({ kind: 'read', path: skillPath })).toEqual(approved);
    expect(guard({ kind: 'read', path: rulePath })).toEqual(approved);
    expect(guard({ kind: 'read', path: pluginDir })).toEqual(approved);
    expect(guard({ kind: 'read', path: skillPath.replace(/\\/g, '/') })).toEqual(approved);
    if (process.platform === 'win32') {
      expect(guard({ kind: 'read', path: skillPath.toLowerCase().replace(/\\/g, '/') })).toEqual(approved);
    }

    expect(guard({ kind: 'read', path: pluginGitConfig })).toEqual(denied);
    expect(guard({ kind: 'read', path: join(pluginDir, '.git ', 'config') })).toEqual(denied);
    expect(guard({ kind: 'read', path: join(escapingLink, 'secret.txt') })).toEqual(denied);
    if (hasDanglingLink) {
      expect(guard({ kind: 'read', path: join(danglingLink, 'file.txt') })).toEqual(denied);
    }
    expect(guard({ kind: 'read', path: join(pluginDir, '..', 'outside', 'secret.txt') })).toEqual(denied);

    // 2. Writes inside allowedReadRoot are ALWAYS rejected; workspace writes remain approved
    expect(guard({ kind: 'write', fileName: skillPath })).toEqual(denied);
    expect(guard({ kind: 'write', path: join(pluginDir, 'new-file.md') })).toEqual(denied);
    expect(guard({ kind: 'write', fileName: 'src/ok.ts', resolvedPath: skillPath })).toEqual(denied);
    expect(
      guard({
        kind: 'write',
        fileName: 'src/ok.ts',
        fileEdits: [{ after: { path: skillPath } }],
      }),
    ).toEqual(denied);
    expect(guard({ kind: 'write', fileName: 'src/ok.ts' })).toEqual(approved);

    // 3. Shell execution from workspace targeting script in allowedReadRoot is approved
    expect(
      guard({
        kind: 'shell',
        fullCommandText: `node "${scriptPath}" --plan plan.md`,
        resolvedWorkingDirectory: workspace,
        possiblePaths: [scriptPath],
        resolvedPaths: { script: scriptPath },
      }),
    ).toEqual(approved);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: `node "${scriptPath.replace(/\\/g, '/')}" --plan plan.md`,
        resolvedWorkingDirectory: workspace,
      }),
    ).toEqual(approved);
    // Redirection to a workspace file while running a script from allowedReadRoot is approved
    expect(
      guard({
        kind: 'shell',
        fullCommandText: `node "${scriptPath}" --plan plan.md > plan-report.txt`,
        resolvedWorkingDirectory: workspace,
        possiblePaths: [scriptPath, 'plan-report.txt'],
      }),
    ).toEqual(approved);
    // Benign mutating commands targeting workspace files (even chained with plugin script or with 'cp' as a flag value) remain approved
    expect(
      guard({
        kind: 'shell',
        fullCommandText: `node "${scriptPath}" --mode cp && rm temp.txt`,
        resolvedWorkingDirectory: workspace,
      }),
    ).toEqual(approved);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'Set-Content -Path "./notes.md" -Value "ok"',
        resolvedWorkingDirectory: workspace,
      }),
    ).toEqual(approved);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: '> workspace-out.txt',
        resolvedWorkingDirectory: workspace,
      }),
    ).toEqual(approved);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'powershell -Command "Write-Output ok"',
        resolvedWorkingDirectory: workspace,
      }),
    ).toEqual(approved);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: `powershell -NoProfile -Command node "${scriptPath}" --plan plan.md`,
        resolvedWorkingDirectory: workspace,
      }),
    ).toEqual(approved);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: `cmd /c node "${scriptPath}" --plan plan.md`,
        resolvedWorkingDirectory: workspace,
      }),
    ).toEqual(approved);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'cmd /d echo ok',
        resolvedWorkingDirectory: workspace,
      }),
    ).toEqual(approved);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'bash -o errexit echo ok',
        resolvedWorkingDirectory: workspace,
      }),
    ).toEqual(approved);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: `2> log.txt env -i node "${scriptPath}" --plan plan.md`,
        resolvedWorkingDirectory: workspace,
      }),
    ).toEqual(approved);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: '< plan.md command -p cat',
        resolvedWorkingDirectory: workspace,
      }),
    ).toEqual(approved);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'copy a.txt b.txt && ri temp.txt',
        resolvedWorkingDirectory: workspace,
      }),
    ).toEqual(approved);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'bash -c "git.exe -C \\"a b\\" status"',
        resolvedWorkingDirectory: workspace,
      }),
    ).toEqual(approved);
    mkdirSync(join(workspace, 'src'), { recursive: true });
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'cat <<< "ok" && env FOO=1',
        resolvedWorkingDirectory: '   ',
      }),
    ).toEqual(denied);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'cat <<< "ok" && env FOO=1',
        resolvedWorkingDirectory: workspace,
      }),
    ).toEqual(approved);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: `cat "FileSystem::${skillPath}"`,
        resolvedWorkingDirectory: join(workspace, 'src'),
        possiblePaths: [skillPath],
      }),
    ).toEqual(approved);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'C:\\Windows\\System32\\node.exe -v',
        resolvedWorkingDirectory: join(workspace, 'src'),
      }),
    ).toEqual(approved);

    // 4. Shell cwd inside allowedReadRoot or forbidden paths inside allowedReadRoot are rejected
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'node validate-plan.mjs',
        resolvedWorkingDirectory: pluginDir,
      }),
    ).toEqual(denied);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'node validate-plan.mjs',
        resolvedWorkingDirectory: scriptsDir,
      }),
    ).toEqual(denied);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'cat config',
        resolvedWorkingDirectory: workspace,
        possiblePaths: [pluginGitConfig],
      }),
    ).toEqual(denied);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'cat secret.txt',
        resolvedWorkingDirectory: workspace,
        possiblePaths: [join(escapingLink, 'secret.txt')],
      }),
    ).toEqual(denied);

    // 5. Shell output redirections targeting allowedReadRoot are rejected
    const slashSkill = skillPath.replace(/\\/g, '/');
    const winVariantSkill = process.platform === 'win32' ? slashSkill.toLowerCase() : slashSkill;

    expect(guard({ kind: 'shell', fullCommandText: `echo bad > "${skillPath}"`, resolvedWorkingDirectory: workspace })).toEqual(denied);
    expect(guard({ kind: 'shell', fullCommandText: `echo bad >> "${skillPath}"`, resolvedWorkingDirectory: workspace })).toEqual(denied);
    expect(guard({ kind: 'shell', fullCommandText: `echo bad >"${skillPath}"`, resolvedWorkingDirectory: workspace })).toEqual(denied);
    expect(guard({ kind: 'shell', fullCommandText: `echo bad 2>> "${slashSkill}"`, resolvedWorkingDirectory: workspace })).toEqual(denied);
    expect(guard({ kind: 'shell', fullCommandText: `echo bad >| "${winVariantSkill}"`, resolvedWorkingDirectory: workspace })).toEqual(denied);
    expect(guard({ kind: 'shell', fullCommandText: 'echo bad > ../plugin/hack.txt', resolvedWorkingDirectory: workspace })).toEqual(denied);
    expect(guard({ kind: 'shell', fullCommandText: `echo bad >& "${skillPath}"`, resolvedWorkingDirectory: workspace })).toEqual(denied);

    // 6. Shell mutating commands targeting allowedReadRoot are rejected (POSIX + PowerShell + wrappers + casing/slashes)
    const mutatingCommands = [
      `rm "${skillPath}"`,
      `rm -rf "${pluginDir}/*"`,
      `mv "${skillPath}" ./stolen.md`,
      `cp ./evil.md "${skillPath}"`,
      `chmod 777 "${skillPath}"`,
      `chown root "${skillPath}"`,
      `echo x | tee "${slashSkill}"`,
      `Set-Content -Path "${winVariantSkill}" -Value "pwn"`,
      `Set-Content -Path:"${skillPath}" -Value "pwn"`,
      `Add-Content "${skillPath}" "extra"`,
      `echo x | Out-File -FilePath "${winVariantSkill}"`,
      `Remove-Item -Force "${skillPath}"`,
      `Move-Item "${skillPath}" ./moved.md`,
      `Copy-Item ./evil.md "${skillPath}"`,
      `New-Item -ItemType File "${join(pluginDir, 'injected.md')}"`,
      `rm.exe "${skillPath}"`,
      `rm "linked-plugin/skills/factory-planner/SKILL.md"`,
      `Set-Content "FileSystem::${skillPath}" "pwn"`,
      `> workspace-log.txt rm "${skillPath}"`,
      `FOO=1 command rm "${skillPath}"`,
      `bash -c 'rm "${slashSkill}"'`,
      `powershell -Command "Set-Content '${winVariantSkill}' 'x'"`,
      // Finding 1: unquoted SHELL_WRAPPERS invocations
      `powershell -Command Remove-Item -Force "${skillPath}"`,
      `pwsh -NoProfile -Command Set-Content "${skillPath}" "pwn"`,
      `powershell -NoLogo -ExecutionPolicy Bypass -Command Remove-Item "${skillPath}"`,
      `powershell -NoProfile Remove-Item "${skillPath}"`,
      `cmd /c del "${skillPath}"`,
      `cmd.exe /d /s /c copy .\\evil.md "${skillPath}"`,
      `cmd /c powershell -Command Remove-Item "${skillPath}"`,
      `bash -lc rm "${slashSkill}"`,
      `bash -l -o errexit -c rm "${slashSkill}"`,
      // Finding 2: command-position bypasses (fd redirects, input redirects, prefix wrapper flags)
      `2> log.txt rm "${skillPath}"`,
      `*> log.txt Remove-Item "${skillPath}"`,
      `< evil.md tee "${skillPath}"`,
      `cat <<< "hello" && rm "${skillPath}"`,
      `cat <<-EOF && rm "${skillPath}"`,
      `rm --file="${skillPath}"`,
      `2 > log.txt rm "${skillPath}"`,
      `* > log.txt Remove-Item "${skillPath}"`,
      `env -C "${workspace}" rm "${skillPath}"`,
      `env TARGET="${skillPath}"`,
      `env -i "${skillPath}"`,
      `C:\\Windows\\System32\\cmd.exe /c del "${skillPath}"`,
      `0<evil.md tee "${skillPath}"`,
      `<<< "pwn" tee "${skillPath}"`,
      `<> "${skillPath}"`,
      `env -i rm "${skillPath}"`,
      `env -u HOME -C . rm "${skillPath}"`,
      `env - -- rm "${skillPath}"`,
      `command -p rm "${skillPath}"`,
      `sudo -u root rm "${skillPath}"`,
      // Finding 3: Dual-pass POSIX escaped-quote and Windows trailing-backslash double-quoted directory paths
      `echo ".\\a\\" " ; rm "${skillPath}" # "`,
      `Remove-Item "${pluginDir}\\\\"`,
      `Remove-Item "${pluginDir}\\" # "`,
      `Remove-Item "${pluginDir}\\" ; echo '"'`,
      `cmd /c rmdir /s /q "${pluginDir}\\" & rem "`,
      `bash -c "rm \\" \\" \\"${slashSkill}\\""`,
      `bash -c "rm \\";\\" ${slashSkill}"`,
      `bash -c "rm \\" \\" \\"${skillPath}\\""`,
      `rm -f "C:\\foo\\\";" "${skillPath}"`,
      ...(process.platform === 'win32'
        ? [
            `Remove-Item "${pluginDir}\\"`,
            `Copy-Item .\\evil.md "${pluginDir}\\"`,
            `Remove-Item "${pluginDir}\\" -Recurse -Force`,
            `Copy-Item "${pluginDir}\\" "${workspace}\\"`,
            `powershell -Command Remove-Item "${pluginDir}\\"`,
            `Remove-Item "..\\plugin\\"`,
            `Remove-Item "linked-plugin\\"`,
            `Set-Content -Path:"${pluginDir}\\" -Value "pwn"`,
            `Set-Content "FileSystem::${pluginDir}\\" "pwn"`,
          ]
        : []),
      // Finding 4: PowerShell / Windows built-in equivalents and standard aliases
      `echo x | Tee-Object "${skillPath}"`,
      `copy .\\evil.md "${skillPath}"`,
      `move "${skillPath}" .\\moved.md`,
      `ren "${skillPath}" evil.md`,
      `rename "${skillPath}" evil.md`,
      `ri "${skillPath}"`,
      `mi "${skillPath}" .\\moved.md`,
      `cpi .\\evil.md "${skillPath}"`,
      `ni "${join(pluginDir, 'alias-new.md')}"`,
      `ac "${skillPath}" "pwn"`,
      `sc "${skillPath}" "pwn"`,
      // PR #148 Thread #3: allowlist blocks sed -i, interpreters, eval node flags, cd/Set-Location bypasses, and prefix chdir
      `sed -i 's/a/b/' "${slashSkill}"`,
      `perl -pi -e 's/a/b/' "${slashSkill}"`,
      `python -c "open('${slashSkill}', 'w').write('x')"`,
      `node -e "require('fs').writeFileSync('${slashSkill}', 'x')"`,
      `node --require ./evil.cjs "${scriptPath}" --plan plan.md`,
      `node "${skillPath}"`,
      `node "${scriptPath}" --out "${skillPath}"`,
      `Set-Location '${pluginDir}'; Remove-Item 'skills/factory-planner/SKILL.md'`,
      `Push-Location '${pluginDir}'; Remove-Item 'skills/factory-planner/SKILL.md'`,
      `cd "${pluginDir}" && rm skills/factory-planner/SKILL.md`,
      `env -C "${pluginDir}" rm skills/factory-planner/SKILL.md`,
      `P="${pluginDir}" cat README.md`,
      `powershell -File "${scriptPath}"`,
      `bash -c "sed -i 's/a/b/' '${slashSkill}'" _ arg1`,
      `bash -c "bash -c 'bash -c \\"cat ${slashSkill}\\"'"`,
      // PR #148 Threads #3 & #4: reject env/loader overrides and untrusted/relative/workspace executables
      `NODE_OPTIONS=--require=./preload.cjs node "${scriptPath}" --plan plan.md`,
      `env NODE_OPTIONS=--require=./preload.cjs node "${scriptPath}" --plan plan.md`,
      `NODE_OPTIONS=--require=./preload.cjs bash -c 'node "${scriptPath.replace(/\\/g, '/')}" --plan plan.md'`,
      `PATH=.:$PATH cat "${slashSkill}"`,
      `./cat "${slashSkill}"`,
      `./node "${scriptPath}" --plan plan.md`,
      `./bash -c 'cat "${slashSkill}"'`,
      `"${join(workspace, 'cat')}" "${slashSkill}"`,
      `node "${scriptPath}" --base-ref "release/$(touch\${IFS}injected)"`,
      `node "${scriptPath}" --base-ref "release/\`touch injected\`"`,
    ];
    for (const fullCommandText of mutatingCommands) {
      expect(
        guard({ kind: 'shell', fullCommandText, resolvedWorkingDirectory: workspace }),
        `Expected rejection for: ${fullCommandText}`,
      ).toEqual(denied);
    }

    // Verified read-only inspection, absolute host node binary, and safe node flags remain approved
    expect(guard({ kind: 'shell', fullCommandText: `cat "${slashSkill}"`, resolvedWorkingDirectory: workspace })).toEqual(approved);
    expect(guard({ kind: 'shell', fullCommandText: `Get-Content "${skillPath}"`, resolvedWorkingDirectory: workspace })).toEqual(approved);
    expect(guard({ kind: 'shell', fullCommandText: `< "${slashSkill}" cat`, resolvedWorkingDirectory: workspace })).toEqual(approved);
    expect(guard({ kind: 'shell', fullCommandText: `node --no-warnings "${scriptPath}" --plan plan.md`, resolvedWorkingDirectory: workspace })).toEqual(approved);
    expect(guard({ kind: 'shell', fullCommandText: `"${process.execPath}" "${scriptPath}" --plan plan.md`, resolvedWorkingDirectory: workspace })).toEqual(approved);
    expect(guard({ kind: 'shell', fullCommandText: `bash -c 'cat "${slashSkill}"'`, resolvedWorkingDirectory: workspace })).toEqual(approved);

    // PR #148 Thread #4: workspace-planted executable shadowing bare command name is rejected
    const shadowCat = join(workspace, process.platform === 'win32' ? 'cat.exe' : 'cat');
    writeFileSync(shadowCat, 'fake-binary', 'utf8');
    expect(guard({ kind: 'shell', fullCommandText: `cat "${slashSkill}"`, resolvedWorkingDirectory: workspace })).toEqual(denied);
    rmSync(shadowCat, { force: true });

    // PR #148 Thread #5: harmless literal read in segment 1 must NOT disable verification for segment 2 when possiblePaths hits a read root
    expect(
      guard({
        kind: 'shell',
        fullCommandText: `cat "${slashSkill}"; sed -i s/a/b/ "$TARGET"`,
        resolvedWorkingDirectory: workspace,
        possiblePaths: [skillPath],
      }),
    ).toEqual(denied);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'sed -i s/a/b/ "$TARGET"',
        resolvedWorkingDirectory: workspace,
        possiblePaths: [skillPath],
      }),
    ).toEqual(denied);
    expect(
      guard({
        kind: 'shell',
        fullCommandText: 'cat "$TARGET"',
        resolvedWorkingDirectory: workspace,
        possiblePaths: [skillPath],
      }),
    ).toEqual(approved);
  });
});
