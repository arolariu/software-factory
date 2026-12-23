import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  CHECK_MERGE_STATE,
  cloneTempGitDir,
  createGitTemplate,
  gitAsync,
  gitCommitAsync,
  preloadAgentScripts,
  repoRoot,
  runScript,
} from './agent-scripts.test-helper.js';

// Each test starts many Git processes, which is slow on Windows.
vi.setConfig({ testTimeout: 300_000 });

let emptyMainTemplate: Awaited<ReturnType<typeof createGitTemplate>>;

beforeAll(async () => {
  await preloadAgentScripts();
  emptyMainTemplate = await createGitTemplate();
  return emptyMainTemplate.dispose;
});

describe('check-merge-state.mjs', () => {
  it('clean mode passes on clean matching heads and fails on moved head, dirty files, or conflict markers', async ({ onTestFinished }) => {
    const dir = cloneTempGitDir(emptyMainTemplate.root, 'factory-check-merge-state-', onTestFinished);
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src', 'app.txt'), 'line 1\nbase\n', 'utf8');
    await gitAsync(dir, ['add', '.']);
    const baseSha = await gitCommitAsync(dir, 'initial base');

    await gitAsync(dir, ['checkout', '-b', 'feature']);
    writeFileSync(join(dir, 'src', 'app.txt'), 'line 1\nfeature\n', 'utf8');
    await gitAsync(dir, ['add', '.']);
    const headSha = await gitCommitAsync(dir, 'feature work');

    // Clean repo with matching expected head and base -> exit 0
    const cleanPass = runScript(CHECK_MERGE_STATE, [
      '--workspace', dir,
      '--mode', 'clean',
      '--base-ref', 'main',
      '--expected-head', headSha,
      '--expected-base', baseSha,
    ]);
    expect(cleanPass.exitCode).toBe(0);
    expect(cleanPass.json).toMatchObject({
      ok: true,
      mode: 'clean',
      headSha,
      baseSha,
      headMoved: false,
      baseMoved: false,
      mergeInProgress: false,
      unmergedFiles: [],
      conflictMarkers: [],
      forbiddenPaths: [],
      dirtyFiles: [],
    });

    // Moved head -> exit 1 with headMoved: true
    const movedHead = runScript(CHECK_MERGE_STATE, [
      '--workspace', dir,
      '--mode', 'clean',
      '--base-ref', 'main',
      '--expected-head', '0'.repeat(40),
      '--expected-base', baseSha,
    ]);
    expect(movedHead.exitCode).toBe(1);
    expect(movedHead.json).toMatchObject({
      ok: false,
      headMoved: true,
      baseMoved: false,
    });

    // Moved base -> exit 1 with baseMoved: true
    const movedBase = runScript(CHECK_MERGE_STATE, [
      '--workspace', dir,
      '--mode', 'clean',
      '--base-ref', 'main',
      '--expected-head', headSha,
      '--expected-base', '1'.repeat(40),
    ]);
    expect(movedBase.exitCode).toBe(1);
    expect(movedBase.json).toMatchObject({
      ok: false,
      headMoved: false,
      baseMoved: true,
    });

    // Dirty working tree without conflict markers -> exit 1
    writeFileSync(join(dir, 'src', 'app.txt'), 'line 1\nfeature edited\n', 'utf8');
    const dirty = runScript(CHECK_MERGE_STATE, [
      '--workspace', dir,
      '--base-ref', 'main',
      '--expected-head', headSha,
      '--expected-base', baseSha,
    ]);
    expect(dirty.exitCode).toBe(1);
    expect(dirty.json).toMatchObject({
      ok: false,
      mode: 'clean',
      dirtyFiles: ['src/app.txt'],
      conflictMarkers: [],
      forbiddenPaths: [],
    });

    // Conflict markers in working tree -> exit 1 with conflictMarkers populated
    writeFileSync(
      join(dir, 'src', 'app.txt'),
      '<<<<<<< HEAD\nfeature\n=======\nbase\n>>>>>>> main\n',
      'utf8',
    );
    const markers = runScript(CHECK_MERGE_STATE, [
      '--workspace', dir,
      '--mode', 'clean',
      '--base-ref', 'main',
      '--expected-head', headSha,
      '--expected-base', baseSha,
    ]);
    expect(markers.exitCode).toBe(1);
    expect(markers.json).toMatchObject({
      ok: false,
      conflictMarkers: [
        { path: 'src/app.txt', line: 1, marker: '<<<<<<<' },
        { path: 'src/app.txt', line: 3, marker: '=======' },
        { path: 'src/app.txt', line: 5, marker: '>>>>>>>' },
      ],
    });

    // Clean mode rejects dirty .github/workflows/** as forbiddenPaths
    mkdirSync(join(dir, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(dir, '.github', 'workflows', 'ci.yml'), 'name: CI\n', 'utf8');
    const dirtyWorkflow = runScript(CHECK_MERGE_STATE, ['--workspace', dir, '--mode', 'clean']);
    expect(dirtyWorkflow.exitCode).toBe(1);
    expect(dirtyWorkflow.json).toMatchObject({
      ok: false,
      forbiddenPaths: ['.github/workflows/ci.yml'],
    });
  });

  describe('active merge with an inherited workflow change', () => {
    let conflict: Awaited<ReturnType<typeof createGitTemplate>>;
    let headSha: string;
    let baseSha: string;

    beforeAll(async () => {
      conflict = await createGitTemplate({
        'src/app.txt': 'header\nshared\n',
        '.github/workflows/ci.yml': 'name: CI\non: push\n',
        'assets/blob.bin': Buffer.concat([
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]),
          Buffer.from('\n<<<<<<< HEAD\n=======\n>>>>>>> main\n'),
        ]),
      });
      const dir = conflict.root;
      await gitAsync(dir, ['checkout', '-b', 'feature']);
      writeFileSync(join(dir, 'src', 'app.txt'), 'header\nfeature side\n');
      await gitAsync(dir, ['add', '.']);
      headSha = await gitCommitAsync(dir, 'feature change');
      await gitAsync(dir, ['checkout', 'main']);
      writeFileSync(join(dir, 'src', 'app.txt'), 'header\nbase side\n');
      writeFileSync(join(dir, '.github', 'workflows', 'ci.yml'), 'name: CI\non: [push, pull_request]\n');
      await gitAsync(dir, ['add', '.']);
      baseSha = await gitCommitAsync(dir, 'base update with workflow change');
      await gitAsync(dir, ['checkout', 'feature']);
      await expect(gitAsync(dir, ['merge', '--no-commit', '--no-ff', 'main'])).rejects.toMatchObject({ code: 1 });
    });
    afterAll(() => conflict?.dispose());

    const check = (dir: string, mode = 'active-merge') => runScript(CHECK_MERGE_STATE, [
      '--workspace', dir, '--mode', mode, '--base-ref', 'main',
      '--expected-head', headSha, '--expected-base', baseSha,
    ]);

    it('reports unresolved markers only in the conflicting text file, not binary files', ({ onTestFinished }) => {
      const dir = cloneTempGitDir(conflict.root, 'factory-check-merge-state-', onTestFinished);
      const conflicted = check(dir);
      expect(conflicted.exitCode).toBe(1);
      expect(conflicted.json).toMatchObject({
        ok: false, mode: 'active-merge', headSha, baseSha, headMoved: false, baseMoved: false,
        mergeInProgress: true, unmergedFiles: ['src/app.txt'], forbiddenPaths: [],
      });
      const markers = (conflicted.json as { conflictMarkers: Array<{ path: string }> }).conflictMarkers;
      expect(markers.length).toBeGreaterThanOrEqual(3);
      expect(markers.every((m) => m.path === 'src/app.txt')).toBe(true);
      expect(markers.some((m) => m.path === 'assets/blob.bin')).toBe(false);
    });

    it('accepts working-tree and staged resolutions but still rejects clean mode', async ({ onTestFinished }) => {
      const dir = cloneTempGitDir(conflict.root, 'factory-check-merge-state-', onTestFinished);
      writeFileSync(join(dir, 'src', 'app.txt'), 'header\nbase side\nfeature side\n');
      const resolved = {
        ok: true, mode: 'active-merge', headSha, baseSha, headMoved: false, baseMoved: false,
        mergeInProgress: true, conflictMarkers: [], forbiddenPaths: [],
      };
      const unstaged = check(dir);
      expect(unstaged.exitCode).toBe(0);
      expect(unstaged.json).toMatchObject({ ...resolved, unmergedFiles: ['src/app.txt'] });
      await gitAsync(dir, ['add', 'src/app.txt']);
      const staged = check(dir);
      expect(staged.exitCode).toBe(0);
      expect(staged.json).toMatchObject({ ...resolved, unmergedFiles: [] });
      const clean = check(dir, 'clean');
      expect(clean.exitCode).toBe(1);
      expect(clean.json).toMatchObject({
        ok: false, mergeInProgress: true, forbiddenPaths: ['.github/workflows/ci.yml'],
      });
    });

    it('rejects local edits to the inherited workflow before and after staging', async ({ onTestFinished }) => {
      const dir = cloneTempGitDir(conflict.root, 'factory-check-merge-state-', onTestFinished);
      writeFileSync(join(dir, 'src', 'app.txt'), 'header\nbase side\nfeature side\n');
      await gitAsync(dir, ['add', 'src/app.txt']);
      writeFileSync(join(dir, '.github', 'workflows', 'ci.yml'), 'name: CI\non: [push, pull_request]\n# unauthorized local edit\n');
      const forbidden = { ok: false, forbiddenPaths: ['.github/workflows/ci.yml'] };
      const unstaged = check(dir);
      expect(unstaged.exitCode).toBe(1);
      expect(unstaged.json).toMatchObject(forbidden);
      await gitAsync(dir, ['add', '.github/workflows/ci.yml']);
      const staged = check(dir);
      expect(staged.exitCode).toBe(1);
      expect(staged.json).toMatchObject(forbidden);
    });
  });

  it('exits 2 on invalid --mode or missing --workspace', () => {
    const missingWorkspace = runScript(CHECK_MERGE_STATE, ['--mode', 'clean']);
    expect(missingWorkspace.exitCode).toBe(2);
    expect(missingWorkspace.json).toMatchObject({ ok: false });

    const invalidMode = runScript(CHECK_MERGE_STATE, ['--workspace', repoRoot, '--mode', 'rebase']);
    expect(invalidMode.exitCode).toBe(2);
    expect(invalidMode.json).toMatchObject({ ok: false });

    const unknownFlag = runScript(CHECK_MERGE_STATE, ['--workspace', repoRoot, '--bogus']);
    expect(unknownFlag.exitCode).toBe(2);
    expect(unknownFlag.json).toMatchObject({ ok: false });

    const invalidSha = runScript(CHECK_MERGE_STATE, ['--workspace', repoRoot, '--expected-head', 'not-a-sha']);
    expect(invalidSha.exitCode).toBe(2);
    expect(invalidSha.json).toMatchObject({ ok: false });

    const shortHeadSha = runScript(CHECK_MERGE_STATE, ['--workspace', repoRoot, '--expected-head', 'deadbee']);
    expect(shortHeadSha.exitCode).toBe(2);
    expect(shortHeadSha.json).toMatchObject({ ok: false });

    const shortBaseSha = runScript(CHECK_MERGE_STATE, ['--workspace', repoRoot, '--expected-base', 'a'.repeat(39)]);
    expect(shortBaseSha.exitCode).toBe(2);
    expect(shortBaseSha.json).toMatchObject({ ok: false });

    const invalidLengthSha = runScript(CHECK_MERGE_STATE, ['--workspace', repoRoot, '--expected-head', 'b'.repeat(41)]);
    expect(invalidLengthSha.exitCode).toBe(2);
    expect(invalidLengthSha.json).toMatchObject({ ok: false });
  });

  it('fails closed when git inspection commands fail (e.g., corrupt index)', async ({ onTestFinished }) => {
    const dir = cloneTempGitDir(emptyMainTemplate.root, 'factory-check-merge-state-', onTestFinished);
    writeFileSync(join(dir, 'file.txt'), 'clean\n', 'utf8');
    await gitAsync(dir, ['add', '.']);
    const headSha = await gitCommitAsync(dir, 'initial');

    // Corrupt .git/index so `git rev-parse HEAD` succeeds while diff/status/ls-files all fail.
    writeFileSync(join(dir, '.git', 'index'), 'CORRUPT_INDEX_DATA', 'utf8');

    const cleanResult = runScript(CHECK_MERGE_STATE, [
      '--workspace', dir,
      '--mode', 'clean',
      '--expected-head', headSha,
    ]);
    expect(cleanResult.exitCode).toBe(1);
    expect(cleanResult.json).toMatchObject({
      ok: false,
      headSha,
      headMoved: false,
    });
    expect(cleanResult.json?.['diagnostics']).toEqual(
      expect.arrayContaining([
        'Could not query unmerged index entries.',
        'Could not query git working tree status.',
      ]),
    );

    const activeMergeResult = runScript(CHECK_MERGE_STATE, [
      '--workspace', dir,
      '--mode', 'active-merge',
      '--expected-head', headSha,
    ]);
    expect(activeMergeResult.exitCode).toBe(1);
    expect(activeMergeResult.json).toMatchObject({
      ok: false,
      headSha,
      headMoved: false,
    });
  });

  it('ignores Setext ======= headings in clean Markdown files while catching diff3 ||||||| markers', async ({ onTestFinished }) => {
    const dir = cloneTempGitDir(emptyMainTemplate.root, 'factory-check-merge-state-', onTestFinished);
    writeFileSync(
      join(dir, 'README.md'),
      'Project\n=======\n\nOverview\n--------\n\nClean documentation.\n',
      'utf8',
    );
    await gitAsync(dir, ['add', 'README.md']);
    const headSha = await gitCommitAsync(dir, 'add readme with setext heading');

    const cleanSetext = runScript(CHECK_MERGE_STATE, [
      '--workspace', dir,
      '--mode', 'clean',
      '--expected-head', headSha,
    ]);
    expect(cleanSetext.exitCode).toBe(0);
    expect(cleanSetext.json).toMatchObject({
      ok: true,
      conflictMarkers: [],
      dirtyFiles: [],
    });

    writeFileSync(
      join(dir, 'conflict.txt'),
      '<<<<<<< HEAD\nours\n||||||| base\nancestor\n=======\ntheirs\n>>>>>>> main\n',
      'utf8',
    );
    const diff3Block = runScript(CHECK_MERGE_STATE, [
      '--workspace', dir,
      '--mode', 'clean',
      '--expected-head', headSha,
    ]);
    expect(diff3Block.exitCode).toBe(1);
    expect(diff3Block.json).toMatchObject({
      ok: false,
      conflictMarkers: [
        { path: 'conflict.txt', line: 1, marker: '<<<<<<<' },
        { path: 'conflict.txt', line: 3, marker: '|||||||' },
        { path: 'conflict.txt', line: 5, marker: '=======' },
        { path: 'conflict.txt', line: 7, marker: '>>>>>>>' },
      ],
    });

    writeFileSync(join(dir, 'conflict.txt'), 'before\n||||||| ancestor\nafter\n', 'utf8');
    const standaloneDiff3 = runScript(CHECK_MERGE_STATE, [
      '--workspace', dir,
      '--mode', 'clean',
      '--expected-head', headSha,
    ]);
    expect(standaloneDiff3.exitCode).toBe(1);
    expect(standaloneDiff3.json).toMatchObject({
      ok: false,
      conflictMarkers: [{ path: 'conflict.txt', line: 2, marker: '|||||||' }],
    });

    // Orphan ======= left behind in a source file after removing <<<<<<< and >>>>>>> MUST be caught.
    writeFileSync(join(dir, 'conflict.txt'), 'ours\n=======\ntheirs\n', 'utf8');
    const orphanSep = runScript(CHECK_MERGE_STATE, [
      '--workspace', dir,
      '--mode', 'clean',
      '--expected-head', headSha,
    ]);
    expect(orphanSep.exitCode).toBe(1);
    expect(orphanSep.json).toMatchObject({
      ok: false,
      conflictMarkers: [{ path: 'conflict.txt', line: 2, marker: '=======' }],
    });
  });
});
