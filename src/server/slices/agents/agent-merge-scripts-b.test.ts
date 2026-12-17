import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { CHECK_MERGE_STATE, git, gitCommit, preloadAgentScripts, runScript } from './agent-scripts.test-helper.js';

beforeAll(async () => {
  await preloadAgentScripts();
});

describe('check-merge-state.mjs', () => {
  const tempDirs: string[] = [];

  function makeDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'factory-check-merge-state-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('detects .git/hooks and .git/config tampering in check-merge-state.mjs', { timeout: 30_000 }, () => {
    const dir = makeDir();
    git(dir, ['init']);
    git(dir, ['checkout', '-B', 'main']);
    writeFileSync(join(dir, 'file.txt'), 'clean\n', 'utf8');
    git(dir, ['add', '.']);
    const headSha = gitCommit(dir, 'initial');
    const baselineSha256 = createHash('sha256').update(readFileSync(join(dir, '.git', 'config'))).digest('hex');

    const okBaseline = runScript(CHECK_MERGE_STATE, [
      '--workspace', dir,
      '--mode', 'clean',
      '--expected-head', headSha,
      '--git-config-sha256', baselineSha256,
    ]);
    expect(okBaseline.exitCode).toBe(0);

    const hookPath = join(dir, '.git', 'hooks', 'post-merge');
    writeFileSync(hookPath, '#!/bin/sh\necho tampered\n', 'utf8');
    const hookFail = runScript(CHECK_MERGE_STATE, [
      '--workspace', dir,
      '--mode', 'clean',
      '--expected-head', headSha,
    ]);
    expect(hookFail.exitCode).toBe(1);
    expect(hookFail.json).toMatchObject({
      ok: false,
      forbiddenPaths: ['.git/hooks/post-merge'],
    });
    rmSync(hookPath, { force: true });

    git(dir, ['config', '--local', 'submodule.recurse', 'true']);
    const configFail = runScript(CHECK_MERGE_STATE, [
      '--workspace', dir,
      '--mode', 'clean',
      '--expected-head', headSha,
    ]);
    expect(configFail.exitCode).toBe(1);
    expect(configFail.json).toMatchObject({
      ok: false,
      forbiddenPaths: ['.git/config'],
    });

    const configBaselineFail = runScript(CHECK_MERGE_STATE, [
      '--workspace', dir,
      '--mode', 'clean',
      '--expected-head', headSha,
      '--git-config-sha256', baselineSha256,
    ]);
    expect(configBaselineFail.exitCode).toBe(1);
    expect(configBaselineFail.json).toMatchObject({
      ok: false,
      forbiddenPaths: ['.git/config'],
    });
  });

  it('requires MERGE_HEAD and rejects rebase state in active-merge mode', { timeout: 30_000 }, () => {
    const dir = makeDir();
    git(dir, ['init']);
    git(dir, ['checkout', '-B', 'main']);
    writeFileSync(join(dir, 'file.txt'), 'base\n', 'utf8');
    git(dir, ['add', '.']);
    const headSha = gitCommit(dir, 'initial');

    // Dirty checkout with no MERGE_HEAD must fail active-merge mode.
    writeFileSync(join(dir, 'file.txt'), 'dirty\n', 'utf8');
    const noMergeHead = runScript(CHECK_MERGE_STATE, [
      '--workspace', dir,
      '--mode', 'active-merge',
      '--expected-head', headSha,
    ]);
    expect(noMergeHead.exitCode).toBe(1);
    expect(noMergeHead.json).toMatchObject({ ok: false, mergeInProgress: false });

    // Paused rebase state (even if MERGE_HEAD also exists) must fail active-merge mode.
    mkdirSync(join(dir, '.git', 'rebase-merge'), { recursive: true });
    writeFileSync(join(dir, '.git', 'MERGE_HEAD'), `${headSha}\n`, 'utf8');
    const rebaseActive = runScript(CHECK_MERGE_STATE, [
      '--workspace', dir,
      '--mode', 'active-merge',
      '--expected-head', headSha,
    ]);
    expect(rebaseActive.exitCode).toBe(1);
    expect(rebaseActive.json).toMatchObject({ ok: false, mergeInProgress: true });
    expect(rebaseActive.json?.['diagnostics']).toEqual(
      expect.arrayContaining(['Rebase is in progress in active-merge mode.']),
    );
  });

  it('scopes conflict-marker scans to relevant files and fails closed on unreadable candidates while allowing deletions', { timeout: 30_000 }, () => {
    const dir = makeDir();
    git(dir, ['init']);
    git(dir, ['checkout', '-B', 'main']);
    mkdirSync(join(dir, 'fixtures'), { recursive: true });
    // Pre-existing fixture file with example conflict markers.
    writeFileSync(
      join(dir, 'fixtures', 'conflict-example.txt'),
      '<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> main\n',
      'utf8',
    );
    writeFileSync(join(dir, 'app.txt'), 'v1\n', 'utf8');
    writeFileSync(join(dir, 'removed.txt'), 'gone soon\n', 'utf8');
    git(dir, ['add', '.']);
    const baseSha = gitCommit(dir, 'initial with conflict fixture');

    git(dir, ['checkout', '-b', 'feature']);
    writeFileSync(join(dir, 'app.txt'), 'v2\n', 'utf8');
    git(dir, ['add', 'app.txt']);
    const headSha = gitCommit(dir, 'clean feature edit');

    // Untouched fixture with conflict markers must NOT fail clean mode.
    const cleanWithFixture = runScript(CHECK_MERGE_STATE, [
      '--workspace', dir,
      '--mode', 'clean',
      '--base-ref', 'main',
      '--expected-head', headSha,
      '--expected-base', baseSha,
    ]);
    expect(cleanWithFixture.exitCode).toBe(0);
    expect(cleanWithFixture.json).toMatchObject({ ok: true, conflictMarkers: [] });

    // Intentionally deleted candidate file during active merge is allowed (ENOENT).
    writeFileSync(join(dir, '.git', 'MERGE_HEAD'), `${baseSha}\n`, 'utf8');
    rmSync(join(dir, 'removed.txt'), { force: true });
    const deletedAllowed = runScript(CHECK_MERGE_STATE, [
      '--workspace', dir,
      '--mode', 'active-merge',
      '--base-ref', 'main',
      '--expected-head', headSha,
      '--expected-base', baseSha,
    ]);
    expect(deletedAllowed.exitCode).toBe(0);
    expect(deletedAllowed.json).toMatchObject({ ok: true, conflictMarkers: [] });

    // Unreadable candidate file (broken symlink or chmod 000 on POSIX) must fail inspection.
    const danglingPath = join(dir, 'dangling-candidate.txt');
    let testedUnreadable = false;
    try {
      symlinkSync(join(dir, 'does-not-exist-target.txt'), danglingPath);
      const danglingRes = runScript(CHECK_MERGE_STATE, [
        '--workspace', dir,
        '--mode', 'active-merge',
        '--base-ref', 'main',
        '--expected-head', headSha,
        '--expected-base', baseSha,
      ]);
      expect(danglingRes.exitCode).toBe(1);
      expect(danglingRes.json).toMatchObject({ ok: false });
      testedUnreadable = true;
      rmSync(danglingPath, { force: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EPERM' && code !== 'EACCES') throw error;
    }

    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      const unreadablePath = join(dir, 'unreadable.txt');
      writeFileSync(unreadablePath, 'secret\n', 'utf8');
      chmodSync(unreadablePath, 0o000);
      try {
        const unreadableRes = runScript(CHECK_MERGE_STATE, [
          '--workspace', dir,
          '--mode', 'active-merge',
          '--base-ref', 'main',
          '--expected-head', headSha,
          '--expected-base', baseSha,
        ]);
        expect(unreadableRes.exitCode).toBe(1);
        expect(unreadableRes.json).toMatchObject({ ok: false });
        testedUnreadable = true;
      } finally {
        chmodSync(unreadablePath, 0o644);
        rmSync(unreadablePath, { force: true });
      }
    }
    expect(testedUnreadable || process.platform === 'win32').toBe(true);
  });

  it('verifies MERGE_HEAD independently against --expected-base and excludes unchanged MERGE_HEAD-inherited fixtures in active-merge mode', { timeout: 30_000 }, () => {
    const dir = makeDir();
    git(dir, ['init']);
    git(dir, ['checkout', '-B', 'main']);
    writeFileSync(join(dir, 'app.txt'), 'base v1\n', 'utf8');
    git(dir, ['add', '.']);
    const baseV1 = gitCommit(dir, 'base v1');

    git(dir, ['checkout', '-b', 'feature']);
    writeFileSync(join(dir, 'app.txt'), 'feature v1\n', 'utf8');
    git(dir, ['add', '.']);
    const headSha = gitCommit(dir, 'feature v1');

    // Advance main twice: baseV2 adds a conflict-marker fixture; baseV3 adds another commit.
    git(dir, ['checkout', 'main']);
    mkdirSync(join(dir, 'fixtures'), { recursive: true });
    writeFileSync(
      join(dir, 'fixtures', 'base-example.txt'),
      '<<<<<<< HEAD\nexample ours\n=======\nexample theirs\n>>>>>>> main\n',
      'utf8',
    );
    writeFileSync(join(dir, 'app.txt'), 'base v2\n', 'utf8');
    git(dir, ['add', '.']);
    const baseV2 = gitCommit(dir, 'base v2 with fixture');

    writeFileSync(join(dir, 'notes.txt'), 'extra base commit\n', 'utf8');
    git(dir, ['add', '.']);
    const baseV3 = gitCommit(dir, 'base v3');

    // Merge the OLDER baseV2 into feature while --base-ref main points to baseV3!
    git(dir, ['checkout', 'feature']);
    try {
      git(dir, ['merge', '--no-commit', '--no-ff', baseV2]);
    } catch {
      // expected conflict on app.txt
    }
    writeFileSync(join(dir, 'app.txt'), 'base v2\nfeature v1\n', 'utf8');

    // 1. Even though --base-ref main === baseV3, MERGE_HEAD is baseV2 -> MUST fail with baseMoved: true!
    const wrongMergeParent = runScript(CHECK_MERGE_STATE, [
      '--workspace', dir,
      '--mode', 'active-merge',
      '--base-ref', 'main',
      '--expected-head', headSha,
      '--expected-base', baseV3,
    ]);
    expect(wrongMergeParent.exitCode).toBe(1);
    expect(wrongMergeParent.json).toMatchObject({
      ok: false,
      baseMoved: true,
    });
    expect(wrongMergeParent.json?.['diagnostics']).toEqual(
      expect.arrayContaining([expect.stringContaining('MERGE_HEAD mismatch')]),
    );

    // 2. When merging the actual expected baseV3, the cleanly inherited base-branch fixture with conflict markers
    //    must NOT block active-merge validation once the real conflict in app.txt is resolved!
    git(dir, ['merge', '--abort']);
    try {
      git(dir, ['merge', '--no-commit', '--no-ff', baseV3]);
    } catch {
      // expected conflict on app.txt
    }
    writeFileSync(join(dir, 'app.txt'), 'base v2\nfeature v1\n', 'utf8');
    const inheritedFixtureClean = runScript(CHECK_MERGE_STATE, [
      '--workspace', dir,
      '--mode', 'active-merge',
      '--base-ref', 'main',
      '--expected-head', headSha,
      '--expected-base', baseV3,
    ]);
    expect(inheritedFixtureClean.exitCode).toBe(0);
    expect(inheritedFixtureClean.json).toMatchObject({
      ok: true,
      baseMoved: false,
      conflictMarkers: [],
    });
    expect(baseV1).toBeTruthy();
  });

  it('clean mode allows committed inherited base workflows while rejecting agent-authored committed workflow edits', { timeout: 30_000 }, () => {
    const dir = makeDir();
    git(dir, ['init']);
    git(dir, ['checkout', '-B', 'main']);
    mkdirSync(join(dir, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(dir, 'app.txt'), 'v1\n', 'utf8');
    writeFileSync(join(dir, '.github', 'workflows', 'ci.yml'), 'name: CI\non: push\n', 'utf8');
    git(dir, ['add', '.']);
    gitCommit(dir, 'initial');

    git(dir, ['checkout', '-b', 'feature']);
    writeFileSync(join(dir, 'app.txt'), 'v1-feature\n', 'utf8');
    git(dir, ['add', '.']);
    const preSyncHead = gitCommit(dir, 'feature change');

    git(dir, ['checkout', 'main']);
    mkdirSync(join(dir, 'fixtures'), { recursive: true });
    writeFileSync(
      join(dir, 'fixtures', 'base-example.txt'),
      '<<<<<<< HEAD\nbase example ours\n=======\nbase example theirs\n>>>>>>> main\n',
      'utf8',
    );
    writeFileSync(join(dir, '.github', 'workflows', 'ci.yml'), 'name: CI\non: [push, pull_request]\n', 'utf8');
    git(dir, ['add', '.']);
    const baseSha = gitCommit(dir, 'base workflow and conflict-example fixture update');

    // 1. Clean committed merge inheriting base workflow AND base conflict-marker fixture unchanged -> passes clean mode!
    git(dir, ['checkout', 'feature']);
    git(dir, ['merge', '--no-ff', 'main', '-m', 'merge main']);
    const cleanMergeHead = git(dir, ['rev-parse', 'HEAD']);
    const inheritedOk = runScript(CHECK_MERGE_STATE, [
      '--workspace', dir,
      '--mode', 'clean',
      '--base-ref', 'main',
      '--expected-head', cleanMergeHead,
      '--expected-base', baseSha,
      '--pre-sync-head', preSyncHead,
    ]);
    expect(inheritedOk.exitCode).toBe(0);
    expect(inheritedOk.json).toMatchObject({ ok: true, forbiddenPaths: [], conflictMarkers: [] });

    // 2. Agent commits an unauthorized workflow edit BEFORE merging main (so it matches HEAD^1, differing from both
    //    preSyncHead and baseSha) -> clean mode MUST reject it rather than trusting HEAD^1!
    git(dir, ['reset', '--hard', preSyncHead]);
    writeFileSync(join(dir, '.github', 'workflows', 'evil.yml'), 'name: Evil\non: push\n', 'utf8');
    git(dir, ['add', '.github/workflows/evil.yml']);
    gitCommit(dir, 'sneaky workflow edit before merge');
    git(dir, ['merge', '--no-ff', 'main', '-m', 'merge main after sneaky edit']);
    const sneakyMergeHead = git(dir, ['rev-parse', 'HEAD']);
    const preMergeTamper = runScript(CHECK_MERGE_STATE, [
      '--workspace', dir,
      '--mode', 'clean',
      '--base-ref', 'main',
      '--expected-head', sneakyMergeHead,
      '--expected-base', baseSha,
      '--pre-sync-head', preSyncHead,
    ]);
    expect(preMergeTamper.exitCode).toBe(1);
    expect(preMergeTamper.json).toMatchObject({
      ok: false,
      forbiddenPaths: ['.github/workflows/evil.yml'],
    });

    // 3. Agent commits an unauthorized workflow edit after sync -> clean mode MUST reject it in forbiddenPaths!
    git(dir, ['reset', '--hard', cleanMergeHead]);
    writeFileSync(join(dir, '.github', 'workflows', 'ci.yml'), 'name: CI\n# agent tamper\n', 'utf8');
    git(dir, ['add', '.github/workflows/ci.yml']);
    const tamperedHead = gitCommit(dir, 'tamper workflow');
    const tamperedFail = runScript(CHECK_MERGE_STATE, [
      '--workspace', dir,
      '--mode', 'clean',
      '--base-ref', 'main',
      '--expected-head', tamperedHead,
      '--expected-base', baseSha,
      '--pre-sync-head', preSyncHead,
    ]);
    expect(tamperedFail.exitCode).toBe(1);
    expect(tamperedFail.json).toMatchObject({
      ok: false,
      forbiddenPaths: ['.github/workflows/ci.yml'],
    });
  });

  it('rejects untouched binary and modify/delete conflicts in active-merge mode until explicitly staged', { timeout: 30_000 }, () => {
    const dir = makeDir();
    git(dir, ['init']);
    git(dir, ['checkout', '-B', 'main']);
    writeFileSync(join(dir, 'icon.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    writeFileSync(join(dir, 'legacy.txt'), 'original\n', 'utf8');
    git(dir, ['add', '.']);
    gitCommit(dir, 'initial');

    // Feature edits icon.bin and deletes legacy.txt
    git(dir, ['checkout', '-b', 'feature']);
    writeFileSync(join(dir, 'icon.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x02]));
    git(dir, ['rm', 'legacy.txt']);
    git(dir, ['add', 'icon.bin']);
    const headSha = gitCommit(dir, 'feature binary edit + delete');

    // Base edits both icon.bin and legacy.txt
    git(dir, ['checkout', 'main']);
    writeFileSync(join(dir, 'icon.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x03]));
    writeFileSync(join(dir, 'legacy.txt'), 'modified on main\n', 'utf8');
    git(dir, ['add', '.']);
    const baseSha = gitCommit(dir, 'base binary edit + modify');

    git(dir, ['checkout', 'feature']);
    try {
      git(dir, ['merge', '--no-commit', '--no-ff', 'main']);
    } catch {
      // expected binary + modify/delete conflicts
    }

    // Untouched binary & modify/delete conflicts have zero conflictMarkers but MUST fail active-merge!
    const unresolved = runScript(CHECK_MERGE_STATE, [
      '--workspace', dir,
      '--mode', 'active-merge',
      '--base-ref', 'main',
      '--expected-head', headSha,
      '--expected-base', baseSha,
    ]);
    expect(unresolved.exitCode).toBe(1);
    expect(unresolved.json).toMatchObject({
      ok: false,
      conflictMarkers: [],
      unmergedFiles: ['icon.bin', 'legacy.txt'],
    });
    expect(unresolved.json?.['diagnostics']).toEqual(
      expect.arrayContaining([expect.stringContaining('Markerless conflict(s) require explicit staging')]),
    );

    // Explicitly stage both resolutions -> active-merge passes!
    git(dir, ['add', 'icon.bin', 'legacy.txt']);
    const resolved = runScript(CHECK_MERGE_STATE, [
      '--workspace', dir,
      '--mode', 'active-merge',
      '--base-ref', 'main',
      '--expected-head', headSha,
      '--expected-base', baseSha,
    ]);
    expect(resolved.exitCode).toBe(0);
    expect(resolved.json).toMatchObject({ ok: true, unmergedFiles: [] });
  });
});
