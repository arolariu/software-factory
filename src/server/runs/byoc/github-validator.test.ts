import { describe, expect, it, vi } from 'vitest';
import { createFakePorts, fakeBaseMainSha } from '../fake-ports.js';
import type { Plan } from '../types.js';
import { clipNote, formatForbiddenPathsNote } from './context.js';
import {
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
});
