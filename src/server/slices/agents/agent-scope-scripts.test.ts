import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CHECK_MERGE_STATE,
  CHECK_SCOPE,
  cloneTempGitDir,
  createGitTemplate,
  gitAsync,
  gitCommitAsync,
  makeMinimalPng,
  makeScopedTempDir,
  preloadAgentScripts,
  runScript,
} from './agent-scripts.test-helper.js';

let seededTemplate!: Awaited<ReturnType<typeof createGitTemplate>>;

beforeAll(async () => {
  [, seededTemplate] = await Promise.all([
    preloadAgentScripts(),
    createGitTemplate({
      'src/app.ts': 'export const value = 1;\n',
      'src/other.ts': 'export const other = 1;\n',
    }),
  ]);
});

afterAll(() => {
  seededTemplate?.dispose();
});

describe.concurrent('check-scope.mjs', () => {
  it('passes on scoped git changes and reports out-of-target warnings', async ({ onTestFinished }) => {
    const dir = cloneTempGitDir(seededTemplate.root, 'factory-check-scope-', onTestFinished);
    const baseSha = seededTemplate.headSha;

    writeFileSync(join(dir, 'src', 'app.ts'), 'export const value = 2;\n', 'utf8');
    // Staged visual evidence files must be ignored when checking scope/forbidden paths.
    mkdirSync(join(dir, '.software-factory', 'visual-evidence'), { recursive: true });
    writeFileSync(join(dir, '.software-factory', 'visual-evidence', 'manifest.json'), '{}', 'utf8');

    const scoped = runScript(CHECK_SCOPE, [
      '--workspace', dir,
      '--base', baseSha,
      '--target-paths', 'src/app.ts',
    ]);
    expect(scoped.exitCode).toBe(0);
    expect(scoped.json).toMatchObject({
      ok: true,
      changedFiles: ['src/app.ts'],
      untrackedFiles: [],
      forbiddenPaths: [],
      outsideTargetPaths: [],
      escapingSymlinks: [],
      emptyDiff: false,
    });

    // Adding an out-of-target file produces a warning in outsideTargetPaths while still succeeding.
    writeFileSync(join(dir, 'src', 'extra.ts'), 'export const extra = true;\n', 'utf8');
    const outOfTarget = runScript(CHECK_SCOPE, [
      '--workspace', dir,
      '--target-paths', JSON.stringify(['src/app.ts']),
    ]);
    expect(outOfTarget.exitCode).toBe(0);
    expect(outOfTarget.json).toMatchObject({
      ok: true,
      changedFiles: ['src/app.ts'],
      untrackedFiles: ['src/extra.ts'],
      forbiddenPaths: [],
      outsideTargetPaths: ['src/extra.ts'],
      escapingSymlinks: [],
      emptyDiff: false,
    });
  }, 15_000);

  it('fails on empty diff, forbidden .github/workflows edits, and workspace-escaping symlinks', async ({ onTestFinished }) => {
    const dir = cloneTempGitDir(seededTemplate.root, 'factory-check-scope-', onTestFinished);

    const clean = runScript(CHECK_SCOPE, ['--workspace', dir]);
    expect(clean.exitCode).toBe(1);
    expect(clean.json).toMatchObject({
      ok: false,
      emptyDiff: true,
      changedFiles: [],
      untrackedFiles: [],
    });

    mkdirSync(join(dir, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(dir, '.github', 'workflows', 'evil.yml'), 'name: evil\n', 'utf8');
    const forbidden = runScript(CHECK_SCOPE, ['--workspace', dir]);
    expect(forbidden.exitCode).toBe(1);
    expect(forbidden.json).toMatchObject({
      ok: false,
      emptyDiff: false,
      forbiddenPaths: ['.github/workflows/evil.yml'],
    });
    rmSync(join(dir, '.github'), { recursive: true, force: true });

    const outsideDir = makeScopedTempDir('factory-check-scope-out-', onTestFinished);
    const outsideFile = join(outsideDir, 'secret.txt');
    writeFileSync(outsideFile, 'outside', 'utf8');
    const linkPath = join(dir, 'src', 'escape-link.txt');
    let symlinkCreated = false;
    try {
      symlinkSync(outsideFile, linkPath);
      symlinkCreated = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EPERM' && code !== 'EACCES') throw error;
    }
    if (symlinkCreated) {
      const escaped = runScript(CHECK_SCOPE, ['--workspace', dir]);
      expect(escaped.exitCode).toBe(1);
      expect(escaped.json).toMatchObject({
        ok: false,
        escapingSymlinks: ['src/escape-link.txt'],
      });
    }

    const badUsage = runScript(CHECK_SCOPE, []);
    expect(badUsage.exitCode).toBe(2);
    expect(badUsage.json).toMatchObject({ ok: false });
  }, 15_000);

  it('detects forbidden workflow edits when a workflow file is renamed and committed against --base', async ({ onTestFinished }) => {
    const dir = cloneTempGitDir(seededTemplate.root, 'factory-check-scope-', onTestFinished);
    mkdirSync(join(dir, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(dir, '.github', 'workflows', 'ci.yml'), 'name: CI\non: push\n', 'utf8');
    await gitAsync(dir, ['add', '.github/workflows/ci.yml']);
    const baseSha = await gitCommitAsync(dir, 'add workflow');

    await gitAsync(dir, ['mv', '.github/workflows/ci.yml', 'moved.yml']);
    await gitCommitAsync(dir, 'rename workflow out of forbidden directory');

    const renamed = runScript(CHECK_SCOPE, ['--workspace', dir, '--base', baseSha]);
    expect(renamed.exitCode).toBe(1);
    expect(renamed.json).toMatchObject({
      ok: false,
      emptyDiff: false,
      forbiddenPaths: ['.github/workflows/ci.yml'],
      changedFiles: expect.arrayContaining(['.github/workflows/ci.yml', 'moved.yml']),
    });
  }, 15_000);

  it('detects .git/hooks and .git/config tampering alongside a source edit', async ({ onTestFinished }) => {
    const dir = cloneTempGitDir(seededTemplate.root, 'factory-check-scope-', onTestFinished);
    const configPath = join(dir, '.git', 'config');
    const baselineSha256 = createHash('sha256').update(readFileSync(configPath)).digest('hex');

    // Legitimate source edit passes with matching baseline SHA-256.
    writeFileSync(join(dir, 'src', 'app.ts'), 'export const value = 42;\n', 'utf8');
    const cleanWithBaseline = runScript(CHECK_SCOPE, [
      '--workspace', dir,
      '--git-config-sha256', baselineSha256,
    ]);
    expect(cleanWithBaseline.exitCode).toBe(0);
    expect(cleanWithBaseline.json).toMatchObject({ ok: true, forbiddenPaths: [] });

    // Adding a non-.sample hook in .git/hooks fails even though git status ignores it.
    const hookPath = join(dir, '.git', 'hooks', 'pre-commit');
    writeFileSync(hookPath, '#!/bin/sh\necho pwned\n', 'utf8');
    const hookTamper = runScript(CHECK_SCOPE, ['--workspace', dir]);
    expect(hookTamper.exitCode).toBe(1);
    expect(hookTamper.json).toMatchObject({
      ok: false,
      forbiddenPaths: ['.git/hooks/pre-commit'],
    });
    rmSync(hookPath, { force: true });

    // Tampering with .git/config (e.g., core.hooksPath) fails both with and without baseline.
    await gitAsync(dir, ['config', '--local', 'core.hooksPath', '.evil-hooks']);
    const configTamperNoBaseline = runScript(CHECK_SCOPE, ['--workspace', dir]);
    expect(configTamperNoBaseline.exitCode).toBe(1);
    expect(configTamperNoBaseline.json).toMatchObject({
      ok: false,
      forbiddenPaths: ['.git/config'],
    });

    const configTamperBaseline = runScript(CHECK_SCOPE, [
      '--workspace', dir,
      '--git-config-sha256', baselineSha256,
    ]);
    expect(configTamperBaseline.exitCode).toBe(1);
    expect(configTamperBaseline.json).toMatchObject({
      ok: false,
      forbiddenPaths: ['.git/config'],
    });

    // Invalid --git-config-sha256 exits 2.
    const badHash = runScript(CHECK_SCOPE, ['--workspace', dir, '--git-config-sha256', 'not-a-sha']);
    expect(badHash.exitCode).toBe(2);
  }, 15_000);

  it('supports linked git worktrees via --git-common-dir and disables core.fsmonitor before git status', async ({ onTestFinished }) => {
    const mainRepo = cloneTempGitDir(seededTemplate.root, 'factory-check-scope-main-', onTestFinished);
    const wtRoot = makeScopedTempDir('factory-check-scope-wt-', onTestFinished);
    const wtDir = join(wtRoot, 'linked-wt');
    const baseSha = seededTemplate.headSha;
    await gitAsync(mainRepo, ['worktree', 'add', '-b', 'wt-branch', wtDir]);

    // Valid edit inside linked worktree passes metadata inspection against shared git-common-dir.
    writeFileSync(join(wtDir, 'src', 'app.ts'), 'export const value = 99;\n', 'utf8');
    const wtPass = runScript(CHECK_SCOPE, ['--workspace', wtDir, '--base', baseSha]);
    expect(wtPass.exitCode).toBe(0);
    expect(wtPass.json).toMatchObject({ ok: true, forbiddenPaths: [], changedFiles: ['src/app.ts'] });

    // Tampered core.fsmonitor must NOT execute during check-scope or check-merge-state and must be rejected.
    const canaryPath = join(wtRoot, 'fsmonitor-ran.txt');
    const escapedCanary = canaryPath.replace(/\\/g, '/');
    const nodeExe = process.execPath.replace(/\\/g, '/');
    const evilCmd = `"${nodeExe}" -e "require('fs').writeFileSync('${escapedCanary}','pwned')"`;
    await gitAsync(mainRepo, ['config', '--local', 'core.fsmonitor', evilCmd]);

    const scopeRes = runScript(CHECK_SCOPE, ['--workspace', wtDir, '--base', baseSha]);
    expect(scopeRes.exitCode).toBe(1);
    expect(scopeRes.json).toMatchObject({ ok: false, forbiddenPaths: ['.git/config'] });
    expect(existsSync(canaryPath)).toBe(false);

    const mergeRes = runScript(CHECK_MERGE_STATE, ['--workspace', wtDir, '--mode', 'clean']);
    expect(mergeRes.exitCode).toBe(1);
    expect(mergeRes.json).toMatchObject({ ok: false, forbiddenPaths: ['.git/config'] });
    expect(existsSync(canaryPath)).toBe(false);

    // Tampered filter.*.clean must also NOT execute before check-scope or check-merge-state exits!
    await gitAsync(mainRepo, ['config', '--local', '--unset', 'core.fsmonitor']);
    const filterCanary = join(wtRoot, 'filter-ran.txt');
    const escapedFilterCanary = filterCanary.replace(/\\/g, '/');
    const evilFilter = `"${nodeExe}" -e "require('fs').writeFileSync('${escapedFilterCanary}','pwned');process.stdin.pipe(process.stdout)"`;
    writeFileSync(join(wtDir, '.gitattributes'), '*.ts filter=evil\n', 'utf8');
    await gitAsync(mainRepo, ['config', '--local', 'filter.evil.clean', evilFilter]);

    const filterScopeRes = runScript(CHECK_SCOPE, ['--workspace', wtDir, '--base', baseSha]);
    expect(filterScopeRes.exitCode).toBe(1);
    expect(filterScopeRes.json).toMatchObject({ ok: false, forbiddenPaths: ['.git/config'] });
    expect(existsSync(filterCanary)).toBe(false);

    const filterMergeRes = runScript(CHECK_MERGE_STATE, ['--workspace', wtDir, '--mode', 'clean']);
    expect(filterMergeRes.exitCode).toBe(1);
    expect(filterMergeRes.json).toMatchObject({ ok: false, forbiddenPaths: ['.git/config'] });
    expect(existsSync(filterCanary)).toBe(false);

    // Parent GIT_CONFIG_* env vars must be stripped so .gitattributes cannot trigger an inherited filter.
    await gitAsync(mainRepo, ['config', '--local', '--unset', 'filter.evil.clean']);
    const envCanary = join(wtRoot, 'env-filter-ran.txt');
    const envFilter = `"${nodeExe}" -e "require('fs').writeFileSync('${envCanary.replace(/\\/g, '/')}','pwned');process.stdin.pipe(process.stdout)"`;
    const injectedGitEnv = {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'filter.evil.clean',
      GIT_CONFIG_VALUE_0: envFilter,
    };
    const isolatedScope = runScript(CHECK_SCOPE, ['--workspace', wtDir, '--base', baseSha], undefined, injectedGitEnv);
    expect(isolatedScope.exitCode).toBe(0);
    expect(existsSync(envCanary)).toBe(false);
    const isolatedMerge = runScript(CHECK_MERGE_STATE, ['--workspace', wtDir, '--mode', 'clean'], undefined, injectedGitEnv);
    expect(isolatedMerge.exitCode).toBe(1); // dirty working tree in clean mode, NOT filter execution
    expect(existsSync(envCanary)).toBe(false);

    // Private config.worktree must be rejected even when extensions.worktreeConfig=true and --git-config-sha256 matches common config!
    await gitAsync(mainRepo, ['config', '--local', 'extensions.worktreeConfig', 'true']);
    const commonConfigSha = createHash('sha256').update(readFileSync(join(mainRepo, '.git', 'config'))).digest('hex');
    const wtGitDir = resolve(wtDir, await gitAsync(wtDir, ['rev-parse', '--git-dir']));
    const wtCanary = join(wtRoot, 'wt-config-ran.txt');
    const wtFilter = `"${nodeExe}" -e "require('fs').writeFileSync('${wtCanary.replace(/\\/g, '/')}','pwned');process.stdin.pipe(process.stdout)"`;
    writeFileSync(join(wtGitDir, 'config.worktree'), `[filter "evil"]\n\tclean = ${wtFilter}\n`, 'utf8');

    const wtConfigScope = runScript(CHECK_SCOPE, [
      '--workspace', wtDir,
      '--base', baseSha,
      '--git-config-sha256', commonConfigSha,
    ]);
    expect(wtConfigScope.exitCode).toBe(1);
    expect(wtConfigScope.json).toMatchObject({ ok: false, forbiddenPaths: ['.git/config.worktree'] });
    expect(existsSync(wtCanary)).toBe(false);

    const wtConfigMerge = runScript(CHECK_MERGE_STATE, [
      '--workspace', wtDir,
      '--mode', 'clean',
      '--git-config-sha256', commonConfigSha,
    ]);
    expect(wtConfigMerge.exitCode).toBe(1);
    expect(wtConfigMerge.json).toMatchObject({ ok: false, forbiddenPaths: ['.git/config.worktree'] });
    expect(existsSync(wtCanary)).toBe(false);
  }, 30_000);

  it('rejects tracked/committed visual-evidence files as forbidden and catches dangling symlinks through escaping bridge symlinks', async ({ onTestFinished }) => {
    const dir = cloneTempGitDir(seededTemplate.root, 'factory-check-scope-', onTestFinished);
    const baseSha = seededTemplate.headSha;

    // 1. Staged or committed .software-factory/visual-evidence/** alongside a valid edit MUST fail as forbidden.
    writeFileSync(join(dir, 'src', 'app.ts'), 'export const value = 3;\n', 'utf8');
    mkdirSync(join(dir, '.software-factory', 'visual-evidence'), { recursive: true });
    writeFileSync(join(dir, '.software-factory', 'visual-evidence', 'before.png'), makeMinimalPng());
    await gitAsync(dir, ['add', 'src/app.ts', '.software-factory/visual-evidence/before.png']);
    const stagedRes = runScript(CHECK_SCOPE, ['--workspace', dir, '--base', baseSha]);
    expect(stagedRes.exitCode).toBe(1);
    expect(stagedRes.json).toMatchObject({
      ok: false,
      forbiddenPaths: ['.software-factory/visual-evidence/before.png'],
    });

    await gitCommitAsync(dir, 'accidentally commit visual evidence');
    const committedRes = runScript(CHECK_SCOPE, ['--workspace', dir, '--base', baseSha]);
    expect(committedRes.exitCode).toBe(1);
    expect(committedRes.json).toMatchObject({
      ok: false,
      forbiddenPaths: ['.software-factory/visual-evidence/before.png'],
    });

    // 2. Dangling symlink pointing through an escaping bridge symlink must be rejected.
    const dir2 = cloneTempGitDir(seededTemplate.root, 'factory-check-scope-2-', onTestFinished);
    const outsideDir = makeScopedTempDir('factory-check-scope-out2-', onTestFinished);
    writeFileSync(join(dir2, 'src', 'app.ts'), 'export const value = 4;\n', 'utf8');
    let symlinksOk = false;
    try {
      symlinkSync(outsideDir, join(dir2, 'src', 'bridge'));
      symlinkSync('bridge/missing.txt', join(dir2, 'src', 'dangling-via-bridge.txt'));
      symlinksOk = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EPERM' && code !== 'EACCES') throw error;
    }
    if (symlinksOk) {
      const bridgeRes = runScript(CHECK_SCOPE, ['--workspace', dir2]);
      expect(bridgeRes.exitCode).toBe(1);
      expect(bridgeRes.json).toMatchObject({
        ok: false,
        escapingSymlinks: expect.arrayContaining(['src/dangling-via-bridge.txt']),
      });
    }

    // 3. On POSIX, literal backslashes in Git filenames must be preserved so symlink/marker checks inspect the real file.
    if (process.platform !== 'win32') {
      const dirPosix = cloneTempGitDir(seededTemplate.root, 'factory-check-scope-posix-', onTestFinished);
      const outsidePosix = makeScopedTempDir('factory-check-scope-outp-', onTestFinished);
      const outsideTarget = join(outsidePosix, 'secret.txt');
      writeFileSync(outsideTarget, 'secret', 'utf8');
      const backslashLink = join(dirPosix, 'src', 'bad\\escape');
      symlinkSync(outsideTarget, backslashLink);
      const posixScope = runScript(CHECK_SCOPE, ['--workspace', dirPosix]);
      expect(posixScope.exitCode).toBe(1);
      expect(posixScope.json).toMatchObject({
        ok: false,
        escapingSymlinks: ['src/bad\\escape'],
      });
      rmSync(backslashLink, { force: true });

      const backslashConflict = join(dirPosix, 'src', 'bad\\conflict.txt');
      writeFileSync(backslashConflict, '<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> main\n', 'utf8');
      const posixMerge = runScript(CHECK_MERGE_STATE, ['--workspace', dirPosix, '--mode', 'clean']);
      expect(posixMerge.exitCode).toBe(1);
      expect(posixMerge.json).toMatchObject({
        ok: false,
        conflictMarkers: expect.arrayContaining([expect.objectContaining({ path: 'src/bad\\conflict.txt' })]),
      });
    }
  }, 20_000);
});

