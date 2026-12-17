import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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

let emptyMainTemplate!: Awaited<ReturnType<typeof createGitTemplate>>;

beforeAll(async () => {
  [, emptyMainTemplate] = await Promise.all([
    preloadAgentScripts(),
    createGitTemplate(),
  ]);
});

afterAll(() => {
  emptyMainTemplate?.dispose();
});

describe.concurrent('check-merge-state.mjs', () => {
  it('clean mode passes on clean matching heads and fails on moved head, dirty files, or conflict markers', { timeout: 30_000 }, async ({ onTestFinished }) => {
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

  it('active-merge mode allows resolved MERGE_HEAD and inherited .github/workflows changes while rejecting locally modified workflows and skipping binary files', { timeout: 30_000 }, async ({ onTestFinished }) => {
    const dir = cloneTempGitDir(emptyMainTemplate.root, 'factory-check-merge-state-', onTestFinished);
    mkdirSync(join(dir, 'src'), { recursive: true });
    mkdirSync(join(dir, '.github', 'workflows'), { recursive: true });
    mkdirSync(join(dir, 'assets'), { recursive: true });

    writeFileSync(join(dir, 'src', 'app.txt'), 'header\nshared\n', 'utf8');
    writeFileSync(join(dir, '.github', 'workflows', 'ci.yml'), 'name: CI\non: push\n', 'utf8');
    // Binary file containing NUL byte in first 8 KiB plus conflict-marker-like bytes.
    writeFileSync(
      join(dir, 'assets', 'blob.bin'),
      Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]),
        Buffer.from('\n<<<<<<< HEAD\n=======\n>>>>>>> main\n', 'utf8'),
      ]),
    );
    await gitAsync(dir, ['add', '.']);
    await gitCommitAsync(dir, 'initial commit');

    // Feature branch edits src/app.txt
    await gitAsync(dir, ['checkout', '-b', 'feature']);
    writeFileSync(join(dir, 'src', 'app.txt'), 'header\nfeature side\n', 'utf8');
    await gitAsync(dir, ['add', '.']);
    const headSha = await gitCommitAsync(dir, 'feature change');

    // Base branch edits both src/app.txt (conflicting) and .github/workflows/ci.yml (inherited cleanly)
    await gitAsync(dir, ['checkout', 'main']);
    writeFileSync(join(dir, 'src', 'app.txt'), 'header\nbase side\n', 'utf8');
    writeFileSync(join(dir, '.github', 'workflows', 'ci.yml'), 'name: CI\non: [push, pull_request]\n', 'utf8');
    await gitAsync(dir, ['add', '.']);
    const baseSha = await gitCommitAsync(dir, 'base update with workflow change');

    // Switch back to feature and start a real conflicting merge
    await gitAsync(dir, ['checkout', 'feature']);
    let mergeFailed = false;
    try {
      await gitAsync(dir, ['merge', '--no-commit', '--no-ff', 'main']);
    } catch {
      mergeFailed = true;
    }
    expect(mergeFailed).toBe(true);

    // While conflicted: exit 1 with unmergedFiles and conflictMarkers populated, binary file skipped
    const conflicted = runScript(CHECK_MERGE_STATE, [
      '--workspace', dir,
      '--mode', 'active-merge',
      '--base-ref', 'main',
      '--expected-head', headSha,
      '--expected-base', baseSha,
    ]);
    expect(conflicted.exitCode).toBe(1);
    expect(conflicted.json).toMatchObject({
      ok: false,
      mode: 'active-merge',
      headSha,
      baseSha,
      headMoved: false,
      baseMoved: false,
      mergeInProgress: true,
      unmergedFiles: ['src/app.txt'],
      forbiddenPaths: [],
    });
    const markers = (conflicted.json as { conflictMarkers: Array<{ path: string; line: number; marker: string }> }).conflictMarkers;
    expect(markers.length).toBeGreaterThanOrEqual(3);
    expect(markers.every((m) => m.path === 'src/app.txt')).toBe(true);
    expect(markers.some((m) => m.path === 'assets/blob.bin')).toBe(false);

    // Resolve src/app.txt in the working tree WITHOUT staging (factory-managed working-tree resolution flow) -> exit 0
    writeFileSync(join(dir, 'src', 'app.txt'), 'header\nbase side\nfeature side\n', 'utf8');
    const resolvedUnstaged = runScript(CHECK_MERGE_STATE, [
      '--workspace', dir,
      '--mode', 'active-merge',
      '--base-ref', 'main',
      '--expected-head', headSha,
      '--expected-base', baseSha,
    ]);
    expect(resolvedUnstaged.exitCode).toBe(0);
    expect(resolvedUnstaged.json).toMatchObject({
      ok: true,
      mode: 'active-merge',
      headSha,
      baseSha,
      headMoved: false,
      baseMoved: false,
      mergeInProgress: true,
      unmergedFiles: ['src/app.txt'],
      conflictMarkers: [],
      forbiddenPaths: [],
    });

    // Staging src/app.txt while keeping MERGE_HEAD active also passes -> exit 0
    await gitAsync(dir, ['add', 'src/app.txt']);
    const resolved = runScript(CHECK_MERGE_STATE, [
      '--workspace', dir,
      '--mode', 'active-merge',
      '--base-ref', 'main',
      '--expected-head', headSha,
      '--expected-base', baseSha,
    ]);
    expect(resolved.exitCode).toBe(0);
    expect(resolved.json).toMatchObject({
      ok: true,
      mode: 'active-merge',
      headSha,
      baseSha,
      headMoved: false,
      baseMoved: false,
      mergeInProgress: true,
      unmergedFiles: [],
      conflictMarkers: [],
      forbiddenPaths: [],
    });

    // Clean mode must still reject an active merge
    const cleanDuringMerge = runScript(CHECK_MERGE_STATE, [
      '--workspace', dir,
      '--mode', 'clean',
      '--base-ref', 'main',
      '--expected-head', headSha,
      '--expected-base', baseSha,
    ]);
    expect(cleanDuringMerge.exitCode).toBe(1);
    expect(cleanDuringMerge.json).toMatchObject({
      ok: false,
      mergeInProgress: true,
      forbiddenPaths: ['.github/workflows/ci.yml'],
    });

    // Locally edit .github/workflows/ci.yml -> exit 1 with forbiddenPaths containing .github/workflows/ci.yml
    writeFileSync(
      join(dir, '.github', 'workflows', 'ci.yml'),
      'name: CI\non: [push, pull_request]\n# unauthorized local edit\n',
      'utf8',
    );
    const localWorkflowEdit = runScript(CHECK_MERGE_STATE, [
      '--workspace', dir,
      '--mode', 'active-merge',
      '--base-ref', 'main',
      '--expected-head', headSha,
      '--expected-base', baseSha,
    ]);
    expect(localWorkflowEdit.exitCode).toBe(1);
    expect(localWorkflowEdit.json).toMatchObject({
      ok: false,
      forbiddenPaths: ['.github/workflows/ci.yml'],
    });

    // Even if staged, locally modified workflow must still be rejected
    await gitAsync(dir, ['add', '.github/workflows/ci.yml']);
    const stagedWorkflowEdit = runScript(CHECK_MERGE_STATE, [
      '--workspace', dir,
      '--mode', 'active-merge',
      '--base-ref', 'main',
      '--expected-head', headSha,
      '--expected-base', baseSha,
    ]);
    expect(stagedWorkflowEdit.exitCode).toBe(1);
    expect(stagedWorkflowEdit.json).toMatchObject({
      ok: false,
      forbiddenPaths: ['.github/workflows/ci.yml'],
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

  it('fails closed when git inspection commands fail (e.g., corrupt index)', { timeout: 30_000 }, async ({ onTestFinished }) => {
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

  it('ignores Setext ======= headings in clean Markdown files while catching diff3 ||||||| markers', { timeout: 30_000 }, async ({ onTestFinished }) => {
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
