import { describe, expect, it, vi } from 'vitest';
import { createFakePorts, fakeBaseMainSha } from '../../fake-ports.js';
import { bindScope } from '../../instructions/phase-contract.js';
import type { Plan } from '../../types.js';
import { clipNote, formatForbiddenPathsNote } from './context.js';
import {
  createConflictMarkerScanner,
  readPlanDocumentsFromGitHub,
  readReviewDocumentFromGitHub,
  scanConflictMarkersFromGitHub,
  validatePushedCompare,
  validatePushedPaths,
} from './github-validator.js';

const validPlan: Plan = {
  schemaVersion: 2,
  issueNumber: 42,
  summary: 'Encode cursor pagination and add docs.',
  goal: 'Encode pagination cursor.',
  nonGoals: ['No UI changes.'],
  constraints: ['Keep API backward compatible.'],
  risks: [{ risk: 'Invalid cursor.', mitigation: 'Validate cursor format.' }],
  pieces: [
    {
      id: 'p1',
      title: 'Cursor encoding',
      scope: 'Implement base64url cursor.',
      targetPaths: ['src/cursor.ts'],
      acceptanceChecks: ['Pages 10k rows'],
      verification: ['npm test'],
      dependsOn: [],
      visualEvidenceRequired: false,
    },
  ],
};

const validPlanMd = [
  '# Specification',
  '## Problem',
  'Large imports time out.',
  '## Goals',
  'Encode pagination cursor.',
  '## Non-goals',
  'No UI changes.',
  '## Approach',
  '```mermaid\nflowchart LR\n  A --> B\n```',
  '## Risks',
  'Validate cursor format.',
  '## Pieces',
  'See JSON.',
  `\`\`\`json\n${JSON.stringify(validPlan)}\n\`\`\``,
].join('\n\n');

const validAdrMd = [
  '# Decision',
  '## Context',
  'Large imports need stable cursors.',
  '## Decision',
  'Use base64url JSON cursors.',
  '## Alternatives',
  'Offset paging fails under concurrent writes.',
  '## Consequences',
  'Stable paging with low overhead.',
].join('\n\n');

const validReviewMd = [
  '# Review',
  '## Summary',
  'Looks good.',
  '## Verdict',
  `\`\`\`json\n${JSON.stringify({
    schemaVersion: 2,
    pieceId: 'p1',
    round: 1,
    headSha: 'a'.repeat(40),
    verdict: 'approve',
    criteriaChecks: [{ index: 1, status: 'pass', evidence: 'Tests cover 10k rows.' }],
    findings: [],
  })}\n\`\`\``,
].join('\n\n');

describe('BYOC GitHub pushed-path validator (Review Focus #1)', () => {
  it('checks both rename paths against the exact phase after the runner write-prefix gate', async () => {
    const { github } = createFakePorts();
    const review = 'docs/plans/issue-42/reviews/piece-p1-round-1.md';
    const sibling = 'docs/plans/issue-42/reviews/piece-p1-round-2.md';
    const scope = bindScope({ pass: 'review_piece', issueNumber: 42, pieceId: 'p1', round: 1 });
    const compare = vi.spyOn(github, 'compare');
    compare.mockResolvedValueOnce({ complete: true, files: [{ path: review, previousPath: sibling }] });
    const check = () => validatePushedCompare(github, fakeBaseMainSha, 'b'.repeat(40), ['docs/plans/issue-42/'], { scope });
    expect(await check()).toEqual({ ok: false, code: 'FORBIDDEN_PATH_MODIFIED', paths: [sibling] });
    compare.mockResolvedValueOnce({ complete: false, files: [{ path: review, previousPath: null }] });
    expect(await check()).toEqual({ ok: false, code: 'COMPARE_INCOMPLETE', paths: [] });
  });

  it('rejects a planner or reviewer push containing docs/plans/issue-42/plan.md AND src/secret.ts', () => {
    const result = validatePushedPaths(
      [
        { path: 'docs/plans/issue-42/plan.md', previousPath: null },
        { path: 'src/secret.ts', previousPath: null },
      ],
      ['docs/plans/issue-42/'],
    );
    expect(result).toEqual({
      ok: false,
      code: 'FORBIDDEN_PATH_MODIFIED',
      paths: ['src/secret.ts'],
    });
  });

  it('rejects .github/workflows and .git modifications regardless of case or allowedWritePrefixes', () => {
    const workflowResult = validatePushedPaths([
      { path: 'src/app.ts', previousPath: null },
      { path: '.github/workflows/ci.yml', previousPath: null },
      { path: '.GITHUB/WORKFLOWS/deploy.yml', previousPath: null },
    ]);
    expect(workflowResult).toEqual({
      ok: false,
      code: 'FORBIDDEN_PATH_MODIFIED',
      paths: ['.GITHUB/WORKFLOWS/deploy.yml', '.github/workflows/ci.yml'],
    });

    const gitResult = validatePushedPaths([
      { path: '.git/config', previousPath: null },
      { path: 'sub/.GIT/hooks/pre-commit', previousPath: null },
    ]);
    expect(gitResult).toEqual({
      ok: false,
      code: 'FORBIDDEN_PATH_MODIFIED',
      paths: ['.git/config', 'sub/.GIT/hooks/pre-commit'],
    });
  });

  it('enforces strict directory prefix boundaries and inspects rename previousPath', () => {
    const prefixBoundary = validatePushedPaths(
      [
        { path: 'docs/plans/issue-42/plan.md', previousPath: null },
        { path: 'docs/plans/issue-420/plan.md', previousPath: null },
      ],
      ['docs/plans/issue-42'],
    );
    expect(prefixBoundary).toEqual({
      ok: false,
      code: 'FORBIDDEN_PATH_MODIFIED',
      paths: ['docs/plans/issue-420/plan.md'],
    });

    const renamedOut = validatePushedPaths(
      [{ path: 'docs/plans/issue-42/plan.md', previousPath: 'src/moved.ts' }],
      ['docs/plans/issue-42/'],
    );
    expect(renamedOut).toEqual({
      ok: false,
      code: 'FORBIDDEN_PATH_MODIFIED',
      paths: ['src/moved.ts'],
    });

    const traversal = validatePushedPaths([
      { path: 'docs/plans/issue-42/../secret.ts', previousPath: null },
    ], ['docs/plans/issue-42/']);
    expect(traversal).toEqual({
      ok: false,
      code: 'FORBIDDEN_PATH_MODIFIED',
      paths: ['docs/plans/issue-42/../secret.ts'],
    });
  });

  it('accepts clean pushes strictly inside allowedWritePrefixes and normal implementer pushes', () => {
    const plannerOk = validatePushedPaths(
      [
        { path: 'docs/plans/issue-42/adr.md', previousPath: null },
        { path: 'docs/plans/issue-42/plan.md', previousPath: null },
      ],
      ['docs/plans/issue-42/'],
    );
    expect(plannerOk).toEqual({
      ok: true,
      files: [
        { path: 'docs/plans/issue-42/adr.md', previousPath: null },
        { path: 'docs/plans/issue-42/plan.md', previousPath: null },
      ],
    });

    const implOk = validatePushedPaths([
      { path: 'src/cursor.ts', previousPath: null },
      { path: '.github/CODEOWNERS', previousPath: null },
    ]);
    expect(implOk.ok).toBe(true);
  });

  it('validates pushed compare diff strictly through GitHub API without touching local disk', async () => {
    const ports = createFakePorts();
    const headSha = 'b'.repeat(40);
    ports.state.files.set(fakeBaseMainSha, new Map([['README.md', '# repo']]));
    ports.state.files.set(
      headSha,
      new Map([
        ['README.md', '# repo'],
        ['docs/plans/issue-42/plan.md', validPlanMd],
        ['src/secret.ts', 'export const x = 1;'],
      ]),
    );

    const rejected = await validatePushedCompare(
      ports.github,
      fakeBaseMainSha,
      headSha,
      ['docs/plans/issue-42/'],
    );
    expect(rejected).toEqual({
      ok: false,
      code: 'FORBIDDEN_PATH_MODIFIED',
      paths: ['src/secret.ts'],
    });

    const incomplete = await validatePushedCompare(
      { compare: vi.fn(async () => ({ files: [], complete: false })) },
      fakeBaseMainSha,
      headSha,
      ['docs/plans/issue-42/'],
    );
    expect(incomplete).toEqual({
      ok: false,
      code: 'COMPARE_INCOMPLETE',
      paths: [],
    });
  });

  it('reads and validates plan, review, and conflict markers exclusively via GitHub API', async () => {
    const ports = createFakePorts();
    const headSha = 'a'.repeat(40);
    ports.state.files.set(
      headSha,
      new Map([
        ['docs/plans/issue-42/plan.md', validPlanMd],
        ['docs/plans/issue-42/adr.md', validAdrMd],
        ['docs/plans/issue-42/reviews/piece-p1-round-1.md', validReviewMd],
        ['src/clean.ts', 'export const ok = true;\n'],
        ['src/conflicted.ts', '<<<<<<< HEAD\na\n=======\nb\n>>>>>>> main\n'],
      ]),
    );

    const planResult = await readPlanDocumentsFromGitHub(ports.github, 42, headSha);
    expect(planResult.ok).toBe(true);

    const reviewResult = await readReviewDocumentFromGitHub(ports.github, {
      issueNumber: 42,
      pieceId: 'p1',
      attempt: 1,
      headSha,
      expectedHeadSha: headSha,
      acceptanceCheckCount: 1,
    });
    expect(reviewResult.ok).toBe(true);

    expect(
      await scanConflictMarkersFromGitHub(
        ports.github,
        [{ path: 'src/clean.ts', previousPath: null }],
        headSha,
      ),
    ).toBe('clean');

    expect(
      await scanConflictMarkersFromGitHub(
        ports.github,
        [{ path: 'src/conflicted.ts', previousPath: null }],
        headSha,
      ),
    ).toBe('present');

    expect(
      await scanConflictMarkersFromGitHub(
        { fileForScan: vi.fn(async () => ({ status: 'unavailable' as const })) },
        [{ path: 'src/large.bin', previousPath: null }],
        headSha,
      ),
    ).toBe('incomplete');
  });

  it('covers formatForbiddenPathsNote extreme truncation and clipNote edge limits', () => {
    expect(clipNote('abcdef', 1)).toBe('a');
    expect(clipNote('abcdef', 4)).toBe('abc…');
    const manyLongPaths = Array.from({ length: 12 }, (_, i) => `dir-${i}/${'x'.repeat(180)}.ts`);
    const note = formatForbiddenPathsNote('FORBIDDEN_PATH_MODIFIED', manyLongPaths);
    expect(note.length).toBeLessThanOrEqual(1_500);
    expect(note).toContain('(+2 more)');
    const hugeCode = formatForbiddenPathsNote('X'.repeat(1_500), ['a.ts']);
    expect(hugeCode.length).toBeLessThanOrEqual(1_500);
    expect(validatePushedPaths([{ path: '', previousPath: null }])).toEqual({
      ok: false,
      code: 'FORBIDDEN_PATH_MODIFIED',
      paths: [''],
    });
  });

  it('rejects empty/dot segments and formats bounded forbidden path notes cleanly', () => {
    expect(
      validatePushedPaths([
        { path: '', previousPath: null },
        { path: 'a/./b.ts', previousPath: null },
        { path: 'a//b.ts', previousPath: null },
      ]),
    ).toEqual({
      ok: false,
      code: 'FORBIDDEN_PATH_MODIFIED',
      paths: ['', 'a/./b.ts', 'a//b.ts'],
    });

    expect(clipNote('abcdef', 4)).toBe('abc…');
    expect(clipNote('abcdef', 1)).toBe('a');

    const manyPaths = Array.from({ length: 12 }, (_, i) => `dir/${'x'.repeat(180)}-${i}.ts`);
    const note = formatForbiddenPathsNote('FORBIDDEN_PATH_MODIFIED', manyPaths);
    expect(note).toContain('FORBIDDEN_PATH_MODIFIED:');
    expect(note).toContain('(+2 more)');
    expect(Array.from(note).length).toBeLessThanOrEqual(1_500);
  });

  it('allows unchanged inherited .github/workflows files from verified merge base while rejecting resolver workflow edits', async () => {
    const oldHead = '1'.repeat(40);
    const mergeBase = '2'.repeat(40);
    const cleanResolved = '3'.repeat(40);
    const editedResolved = '4'.repeat(40);

    const compare = vi.fn(async (base: string, head: string) => {
      if (base === oldHead && head === cleanResolved) {
        return {
          complete: true,
          files: [
            { path: '.github/workflows/ci.yml', previousPath: null },
            { path: 'src/app.ts', previousPath: null },
          ],
        };
      }
      if (base === mergeBase && head === cleanResolved) {
        // Inherited workflow is identical to mergeBase -> absent from mergeBase..cleanResolved!
        return {
          complete: true,
          files: [{ path: 'src/app.ts', previousPath: null }],
        };
      }
      if (base === oldHead && head === editedResolved) {
        return {
          complete: true,
          files: [
            { path: '.github/workflows/ci.yml', previousPath: null },
            { path: 'src/app.ts', previousPath: null },
          ],
        };
      }
      if (base === mergeBase && head === editedResolved) {
        // Resolver edited the workflow file -> present in mergeBase..editedResolved!
        return {
          complete: true,
          files: [
            { path: '.github/workflows/ci.yml', previousPath: null },
            { path: 'src/app.ts', previousPath: null },
          ],
        };
      }
      return { complete: false, files: [] };
    });

    const allowed = await validatePushedCompare({ compare }, oldHead, cleanResolved, undefined, {
      inheritedBaseSha: mergeBase,
    });
    expect(allowed.ok).toBe(true);

    const rejected = await validatePushedCompare({ compare }, oldHead, editedResolved, undefined, {
      inheritedBaseSha: mergeBase,
    });
    expect(rejected).toEqual({
      ok: false,
      code: 'FORBIDDEN_PATH_MODIFIED',
      paths: ['.github/workflows/ci.yml'],
    });
  });

  it('scans conflict markers in bounded batches and caches clean results per (runId, headSha)', async () => {
    const scanner = createConflictMarkerScanner({ batchSize: 2, maxEntries: 4 });
    const files = [
      { path: 'src/a.ts', previousPath: null },
      { path: 'src/b.ts', previousPath: null },
      { path: 'src/c.ts', previousPath: null },
    ];
    const pullFiles = vi.fn(async () => ({ complete: true, files }));
    const fileForScan = vi.fn(async () => ({ status: 'text' as const, text: 'clean\n' }));
    let clock = 1_000;
    const now = () => clock;

    // Tick 1: scans first 2 files -> pending
    expect(await scanner.scanPull({ pullFiles, fileForScan }, {
      runId: 'run-1', pullNumber: 7, headSha: 'a'.repeat(40), deadlineAt: 10_000, now,
    })).toBe('pending');
    expect(pullFiles).toHaveBeenCalledTimes(1);
    expect(fileForScan).toHaveBeenCalledTimes(2);

    // Tick 2: scans remaining 1 file -> clean
    expect(await scanner.scanPull({ pullFiles, fileForScan }, {
      runId: 'run-1', pullNumber: 7, headSha: 'a'.repeat(40), deadlineAt: 10_000, now,
    })).toBe('clean');
    expect(pullFiles).toHaveBeenCalledTimes(1);
    expect(fileForScan).toHaveBeenCalledTimes(3);

    // Tick 3 (checks still pending): served straight from clean cache with 0 GitHub calls!
    expect(await scanner.scanPull({ pullFiles, fileForScan }, {
      runId: 'run-1', pullNumber: 7, headSha: 'a'.repeat(40), deadlineAt: 10_000, now,
    })).toBe('clean');
    expect(pullFiles).toHaveBeenCalledTimes(1);
    expect(fileForScan).toHaveBeenCalledTimes(3);

    // Deadline expiry stops scanning immediately
    clock = 10_000;
    expect(await scanner.scanPull({ pullFiles, fileForScan }, {
      runId: 'run-1', pullNumber: 7, headSha: 'b'.repeat(40), deadlineAt: 10_000, now,
    })).toBe('expired');
  });
});
