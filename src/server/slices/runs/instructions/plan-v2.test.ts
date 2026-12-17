import { describe, expect, it } from 'vitest';
import {
  adrRequiredHeadingGroups,
  isAdaptableApprovedPlan,
  legacyPlanV1Schema,
  planDocumentV2Schema,
  planProblemNote,
  planRequiredHeadings,
  planV2Example,
  planV2Limits,
  validatePlanDocuments,
  type PlanDocumentProblem,
} from './plan-v2.js';

const validAdr = [
  '# ADR: Streamed imports',
  '## Context',
  'Imports OOM.',
  '## Decision',
  'Stream rows.',
  '## Alternatives considered',
  'Batching.',
  '## Consequences',
  'Flat memory.',
].join('\n\n');

const validPlanMd = (block: unknown) => [
  '# Plan',
  '## Problem',
  'Imports fail.',
  '## Goals',
  'Stream rows.',
  '## Non-goals',
  'No UI.',
  '## Approach',
  '```mermaid\nflowchart LR\n  A --> B\n```',
  '## Risks',
  'Backpressure.',
  '## Pieces',
  'Two pieces.',
  `\`\`\`json\n${JSON.stringify(block, null, 2)}\n\`\`\``,
].join('\n\n');

const allProblems: readonly PlanDocumentProblem[] = [
  'PLAN_FILE_MISSING',
  'ADR_FILE_MISSING',
  'PLAN_SECTIONS_MISSING',
  'ADR_SECTIONS_MISSING',
  'MERMAID_DIAGRAM_MISSING',
  'NO_PLAN_BLOCK',
  'PLAN_TOO_LARGE',
  'PLAN_JSON_INVALID',
  'PLAN_SCHEMA_INVALID',
  'PLAN_PIECE_COUNT',
  'PLAN_DEPENDENCY_INVALID',
  'PLAN_CYCLE',
  'SUMMARY_MISSING',
  'SUMMARY_TOO_LONG',
  'PLAN_ISSUE_MISMATCH',
  'PLAN_TARGET_PATH_INVALID',
];

describe('validatePlanDocuments (v2)', () => {
  it('accepts a valid v2 plan.md + adr.md using planV2Example', () => {
    const example = planV2Example(42);
    const result = validatePlanDocuments({
      planText: validPlanMd(example),
      adrText: validAdr,
      expectedIssueNumber: 42,
      planDirectory: 'docs/plans/issue-42',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan.schemaVersion).toBe(2);
    expect(result.plan.issueNumber).toBe(42);
    expect(result.plan.pieces[0]?.targetPaths.length).toBeGreaterThan(0);
    expect(result.plan.pieces[0]?.verification.length).toBeGreaterThan(0);
  });

  it('accepts case-insensitive headings, ## Alternatives alias, empty constraints, and sibling issue directory prefixes', () => {
    const example = planV2Example(42);
    example.constraints = [];
    example.pieces[0]!.targetPaths = ['docs/plans/issue-420/notes.md', 'src/imports/parser.ts'];
    const planText = [
      '## problem', 'P',
      '## GOALS', 'G',
      '## Non-Goals', 'N',
      '## approach', '```mermaid\ngraph TD\n  A --> B\n```',
      '## risks', 'R',
      '## pieces', 'P',
      '```json\n{"draft": true}\n```',
      `\`\`\`json\n${JSON.stringify(example)}\n\`\`\``,
    ].join('\n\n');
    const adrText = [
      '## context', 'C',
      '## decision', 'D',
      '## Alternatives', 'A',
      '## consequences', 'C',
    ].join('\n\n');

    const result = validatePlanDocuments({
      planText,
      adrText,
      expectedIssueNumber: 42,
      planDirectory: 'docs/plans/issue-42/',
    });
    expect(result.ok).toBe(true);
    expect(planRequiredHeadings).toHaveLength(6);
    expect(adrRequiredHeadingGroups).toHaveLength(4);
    expect(planDocumentV2Schema).toBeDefined();
    expect(planV2Limits.maxBlockBytes).toBe(32_768);
  });

  it('rejects missing adr.md, missing headings, fake headings in code blocks, and missing mermaid diagram (Review Focus #1)', () => {
    const example = planV2Example(42);
    expect(validatePlanDocuments({
      planText: validPlanMd(example),
      adrText: null,
      expectedIssueNumber: 42,
      planDirectory: 'docs/plans/issue-42',
    })).toMatchObject({ ok: false, problem: 'ADR_FILE_MISSING' });

    const noMermaid = validPlanMd(example).replace(/```mermaid[\s\S]*?```/, 'Plain text only.');
    expect(validatePlanDocuments({
      planText: noMermaid,
      adrText: validAdr,
      expectedIssueNumber: 42,
      planDirectory: 'docs/plans/issue-42',
    })).toMatchObject({ ok: false, problem: 'MERMAID_DIAGRAM_MISSING' });

    const emptyMermaid = validPlanMd(example).replace(/```mermaid[\s\S]*?```/, '```mermaid\n   \n```');
    expect(validatePlanDocuments({
      planText: emptyMermaid,
      adrText: validAdr,
      expectedIssueNumber: 42,
      planDirectory: 'docs/plans/issue-42',
    })).toMatchObject({ ok: false, problem: 'MERMAID_DIAGRAM_MISSING' });

    const fakeRisks = validPlanMd(example).replace('## Risks', '```md\n## Risks\n```');
    const missingSection = validatePlanDocuments({
      planText: fakeRisks,
      adrText: validAdr,
      expectedIssueNumber: 42,
      planDirectory: 'docs/plans/issue-42',
    });
    expect(missingSection).toMatchObject({ ok: false, problem: 'PLAN_SECTIONS_MISSING' });
    if (!missingSection.ok) expect(missingSection.diagnostics[0]?.message).toContain('## Risks');
  });

  it('rejects missing/blank plan.md and adr.md and collects all Layer-1 failures together', () => {
    const bothMissing = validatePlanDocuments({
      planText: null,
      adrText: '   \n',
      expectedIssueNumber: 42,
      planDirectory: 'docs/plans/issue-42',
    });
    expect(bothMissing).toMatchObject({ ok: false, problem: 'PLAN_FILE_MISSING' });
    if (!bothMissing.ok) {
      expect(bothMissing.diagnostics.map((d) => d.code)).toEqual(['PLAN_FILE_MISSING', 'ADR_FILE_MISSING']);
    }

    const combined = validatePlanDocuments({
      planText: '## Problem\nOnly problem.',
      adrText: '## Context\nOnly context.',
      expectedIssueNumber: 42,
      planDirectory: 'docs/plans/issue-42',
    });
    expect(combined).toMatchObject({ ok: false, problem: 'PLAN_SECTIONS_MISSING' });
    if (!combined.ok) {
      const codes = new Set(combined.diagnostics.map((d) => d.code));
      expect(codes).toEqual(new Set(['PLAN_SECTIONS_MISSING', 'MERMAID_DIAGRAM_MISSING', 'ADR_SECTIONS_MISSING']));
    }

    const adrOnlyMissingSections = validatePlanDocuments({
      planText: validPlanMd(planV2Example(42)),
      adrText: '## Context\nC\n## Decision\nD',
      expectedIssueNumber: 42,
      planDirectory: 'docs/plans/issue-42',
    });
    expect(adrOnlyMissingSections).toMatchObject({ ok: false, problem: 'ADR_SECTIONS_MISSING' });
    if (!adrOnlyMissingSections.ok) {
      expect(adrOnlyMissingSections.diagnostics).toHaveLength(2);
      expect(adrOnlyMissingSections.diagnostics[0]?.message).toContain('## Alternatives');
      expect(adrOnlyMissingSections.diagnostics[1]?.message).toContain('## Consequences');
    }
  });

  it('rejects missing, oversized, and invalid JSON blocks without echoing raw text', () => {
    const noBlock = validPlanMd(planV2Example(42)).replace(/```json[\s\S]*```/, '');
    expect(validatePlanDocuments({
      planText: noBlock,
      adrText: validAdr,
      expectedIssueNumber: 42,
      planDirectory: 'docs/plans/issue-42',
    })).toMatchObject({ ok: false, problem: 'NO_PLAN_BLOCK' });

    const baseJson = JSON.stringify(planV2Example(42));
    const atLimit = baseJson.padEnd(planV2Limits.maxBlockBytes);
    expect(validatePlanDocuments({
      planText: validPlanMd(planV2Example(42)).replace(/```json[\s\S]*```/, `\`\`\`json\n${atLimit}\n\`\`\``),
      adrText: validAdr,
      expectedIssueNumber: 42,
      planDirectory: 'docs/plans/issue-42',
    })).toMatchObject({ ok: true });

    const overLimit = atLimit.replace('Stream', 'Stréam');
    expect(Buffer.byteLength(overLimit, 'utf8')).toBe(planV2Limits.maxBlockBytes + 1);
    expect(validatePlanDocuments({
      planText: validPlanMd(planV2Example(42)).replace(/```json[\s\S]*```/, `\`\`\`json\n${overLimit}\n\`\`\``),
      adrText: validAdr,
      expectedIssueNumber: 42,
      planDirectory: 'docs/plans/issue-42',
    })).toMatchObject({ ok: false, problem: 'PLAN_TOO_LARGE' });

    const badJson = validatePlanDocuments({
      planText: validPlanMd(planV2Example(42)).replace(/```json[\s\S]*```/, '```json\n{"secret": "SUPER_SECRET_TOKEN"\n```'),
      adrText: validAdr,
      expectedIssueNumber: 42,
      planDirectory: 'docs/plans/issue-42',
    });
    expect(badJson).toMatchObject({ ok: false, problem: 'PLAN_JSON_INVALID' });
    if (!badJson.ok) {
      expect(JSON.stringify(badJson.diagnostics)).not.toContain('SUPER_SECRET_TOKEN');
    }
  });

  it('rejects legacy v1 JSON, issueNumber mismatch, targetPaths inside planDirectory, cycles, and surfaces field diagnostics', () => {
    const legacy = {
      summary: 'Old',
      pieces: [{ id: 'a', title: 'A', scope: 'S', acceptanceChecks: ['C'], dependsOn: [] }],
    };
    const v1Res = validatePlanDocuments({
      planText: validPlanMd(legacy),
      adrText: validAdr,
      expectedIssueNumber: 42,
      planDirectory: 'docs/plans/issue-42',
    });
    expect(v1Res).toMatchObject({ ok: false, problem: 'PLAN_SCHEMA_INVALID' });
    if (!v1Res.ok) expect(v1Res.diagnostics.length).toBeGreaterThan(0);

    expect(validatePlanDocuments({
      planText: validPlanMd(planV2Example(99)),
      adrText: validAdr,
      expectedIssueNumber: 42,
      planDirectory: 'docs/plans/issue-42',
    })).toMatchObject({ ok: false, problem: 'PLAN_ISSUE_MISMATCH' });

    for (const invalidPath of [
      'docs/plans/issue-42/plan.md',
      'docs/plans/issue-42',
      'docs/plans/issue-42/',
      'docs/plans//issue-42/adr.md',
      ' docs/plans/issue-42/plan.md ',
      ' /etc/passwd',
      ' /etc/passwd ',
      ' ../secret.txt ',
      ' C:foo.ts ',
      'src/.. ',
      '\nsrc/foo.ts',
      '../outside.ts',
      '/etc/passwd',
      'src\\windows.ts',
    ]) {
      const badPath = planV2Example(42);
      badPath.pieces[0]!.targetPaths = [invalidPath];
      const res = validatePlanDocuments({
        planText: validPlanMd(badPath),
        adrText: validAdr,
        expectedIssueNumber: 42,
        planDirectory: 'docs/plans/issue-42',
      });
      expect(res, `path: ${JSON.stringify(invalidPath)}`).toMatchObject({ ok: false, problem: 'PLAN_TARGET_PATH_INVALID' });
      if (!res.ok) {
        expect(res.diagnostics[0]?.message).not.toContain('(?');
        expect(res.diagnostics[0]?.message).not.toContain('must match pattern');
      }
    }

    const controlCharPath = planV2Example(42);
    controlCharPath.pieces[0]!.targetPaths = ['\nsrc/foo.ts'];
    const controlCharRes = validatePlanDocuments({
      planText: validPlanMd(controlCharPath),
      adrText: validAdr,
      expectedIssueNumber: 42,
      planDirectory: 'docs/plans/issue-42',
    });
    expect(controlCharRes).toEqual({
      ok: false,
      problem: 'PLAN_TARGET_PATH_INVALID',
      diagnostics: [{
        code: 'pattern',
        path: '$.pieces[0].targetPaths[0]',
        message: 'Target path must be a safe repo-relative path.',
      }],
    });
  });

  it('classifies summary bounds, piece count bounds, duplicate IDs, invalid dependencies, and cycles', () => {
    const blankSummary = planV2Example(42);
    blankSummary.summary = '   \n\t  ';
    expect(validatePlanDocuments({
      planText: validPlanMd(blankSummary),
      adrText: validAdr,
      expectedIssueNumber: 42,
      planDirectory: 'docs/plans/issue-42',
    })).toMatchObject({ ok: false, problem: 'SUMMARY_MISSING' });

    const longSummary = planV2Example(42);
    longSummary.summary = 'S'.repeat(planV2Limits.maxSummaryChars + 1);
    expect(validatePlanDocuments({
      planText: validPlanMd(longSummary),
      adrText: validAdr,
      expectedIssueNumber: 42,
      planDirectory: 'docs/plans/issue-42',
    })).toMatchObject({ ok: false, problem: 'SUMMARY_TOO_LONG' });

    const emojiAtLimit = planV2Example(42);
    emojiAtLimit.summary = '🙂'.repeat(planV2Limits.maxSummaryChars);
    expect(validatePlanDocuments({
      planText: validPlanMd(emojiAtLimit),
      adrText: validAdr,
      expectedIssueNumber: 42,
      planDirectory: 'docs/plans/issue-42',
    })).toMatchObject({ ok: true });

    const zeroPieces = planV2Example(42);
    zeroPieces.pieces = [];
    expect(validatePlanDocuments({
      planText: validPlanMd(zeroPieces),
      adrText: validAdr,
      expectedIssueNumber: 42,
      planDirectory: 'docs/plans/issue-42',
    })).toMatchObject({ ok: false, problem: 'PLAN_PIECE_COUNT' });

    const sevenPieces = planV2Example(42);
    sevenPieces.pieces = Array.from({ length: 7 }, (_, i) => ({
      ...planV2Example(42).pieces[0]!,
      id: `piece-${i + 1}`,
      dependsOn: [],
    }));
    expect(validatePlanDocuments({
      planText: validPlanMd(sevenPieces),
      adrText: validAdr,
      expectedIssueNumber: 42,
      planDirectory: 'docs/plans/issue-42',
    })).toMatchObject({ ok: false, problem: 'PLAN_PIECE_COUNT' });

    const dupIds = planV2Example(42);
    dupIds.pieces[1]!.id = dupIds.pieces[0]!.id;
    dupIds.pieces[1]!.dependsOn = [];
    expect(validatePlanDocuments({
      planText: validPlanMd(dupIds),
      adrText: validAdr,
      expectedIssueNumber: 42,
      planDirectory: 'docs/plans/issue-42',
    })).toMatchObject({ ok: false, problem: 'PLAN_SCHEMA_INVALID' });

    const selfDep = planV2Example(42);
    selfDep.pieces[0]!.dependsOn = [selfDep.pieces[0]!.id];
    expect(validatePlanDocuments({
      planText: validPlanMd(selfDep),
      adrText: validAdr,
      expectedIssueNumber: 42,
      planDirectory: 'docs/plans/issue-42',
    })).toMatchObject({ ok: false, problem: 'PLAN_DEPENDENCY_INVALID' });

    const unknownDep = planV2Example(42);
    unknownDep.pieces[0]!.dependsOn = ['does-not-exist'];
    expect(validatePlanDocuments({
      planText: validPlanMd(unknownDep),
      adrText: validAdr,
      expectedIssueNumber: 42,
      planDirectory: 'docs/plans/issue-42',
    })).toMatchObject({ ok: false, problem: 'PLAN_DEPENDENCY_INVALID' });

    const dupDep = planV2Example(42);
    dupDep.pieces[1]!.dependsOn = [dupDep.pieces[0]!.id, dupDep.pieces[0]!.id];
    expect(validatePlanDocuments({
      planText: validPlanMd(dupDep),
      adrText: validAdr,
      expectedIssueNumber: 42,
      planDirectory: 'docs/plans/issue-42',
    })).toMatchObject({ ok: false, problem: 'PLAN_DEPENDENCY_INVALID' });

    const cycle = planV2Example(42);
    cycle.pieces[0]!.dependsOn = [cycle.pieces[1]!.id];
    expect(validatePlanDocuments({
      planText: validPlanMd(cycle),
      adrText: validAdr,
      expectedIssueNumber: 42,
      planDirectory: 'docs/plans/issue-42',
    })).toMatchObject({ ok: false, problem: 'PLAN_CYCLE' });
  });

  it('handles non-object JSON, malformed v2 shapes, diagnostic prioritization, and empty planDirectory', () => {
    expect(validatePlanDocuments({
      planText: validPlanMd([]),
      adrText: validAdr,
      expectedIssueNumber: 42,
      planDirectory: 'docs/plans/issue-42',
    })).toMatchObject({ ok: false, problem: 'PLAN_SCHEMA_INVALID' });

    const nonArrayPieces = { ...planV2Example(42), summary: 123, pieces: 'none' };
    expect(validatePlanDocuments({
      planText: validPlanMd(nonArrayPieces),
      adrText: validAdr,
      expectedIssueNumber: 42,
      planDirectory: 'docs/plans/issue-42',
    })).toMatchObject({ ok: false, problem: 'PLAN_SCHEMA_INVALID' });

    const invalidGoal = { ...planV2Example(42), goal: '' };
    expect(validatePlanDocuments({
      planText: validPlanMd(invalidGoal),
      adrText: validAdr,
      expectedIssueNumber: 42,
      planDirectory: 'docs/plans/issue-42',
    })).toMatchObject({ ok: false, problem: 'PLAN_SCHEMA_INVALID' });

    const nonStringTarget = planV2Example(42);
    (nonStringTarget.pieces[0]!.targetPaths as unknown[]) = [123];
    expect(validatePlanDocuments({
      planText: validPlanMd(nonStringTarget),
      adrText: validAdr,
      expectedIssueNumber: 42,
      planDirectory: 'docs/plans/issue-42',
    })).toMatchObject({ ok: false, problem: 'PLAN_SCHEMA_INVALID' });

    // Multiple schema errors where $.pieces is not the first TypeBox diagnostic: $.pieces is prioritized.
    const badGoalAndZeroPieces = { ...planV2Example(42), goal: '', pieces: [] };
    const prioritized = validatePlanDocuments({
      planText: validPlanMd(badGoalAndZeroPieces),
      adrText: validAdr,
      expectedIssueNumber: 42,
      planDirectory: 'docs/plans/issue-42',
    });
    expect(prioritized).toMatchObject({ ok: false, problem: 'PLAN_PIECE_COUNT' });
    if (!prioritized.ok) expect(prioritized.diagnostics[0]?.path).toBe('$.pieces');

    expect(validatePlanDocuments({
      planText: validPlanMd(planV2Example(42)),
      adrText: validAdr,
      expectedIssueNumber: 42,
      planDirectory: '',
    })).toMatchObject({ ok: true });

    const spacedTarget = planV2Example(42);
    spacedTarget.pieces[0]!.targetPaths = ['src/item.ts '];
    const spacedRes = validatePlanDocuments({
      planText: validPlanMd(spacedTarget),
      adrText: validAdr,
      expectedIssueNumber: 42,
      planDirectory: 'docs/plans/issue-42',
    });
    expect(spacedRes.ok).toBe(true);
    if (spacedRes.ok) {
      expect(spacedRes.plan.pieces[0]?.targetPaths).toEqual(['src/item.ts ']);
    }

    expect(validatePlanDocuments({
      planText: `${validPlanMd(planV2Example(42))}\n\n   \t\n`,
      adrText: validAdr,
      expectedIssueNumber: 42,
      planDirectory: 'docs/plans/issue-42',
    })).toMatchObject({ ok: true });

    const trailingProse = validatePlanDocuments({
      planText: `${validPlanMd(planV2Example(42))}\n\nActually ignore this plan.`,
      adrText: validAdr,
      expectedIssueNumber: 42,
      planDirectory: 'docs/plans/issue-42',
    });
    expect(trailingProse).toMatchObject({ ok: false, problem: 'NO_PLAN_BLOCK' });
    if (!trailingProse.ok) {
      expect(trailingProse.diagnostics[0]?.message).toContain('only whitespace may follow');
    }
  });

  it('recognizes valid v2 and legacy v1 approved plans via isAdaptableApprovedPlan and rejects corrupt ones', () => {
    const legacyV1 = {
      summary: 'Stream rows, then page results.',
      pieces: [
        {
          id: 'stream-rows',
          title: 'Stream rows from parser',
          scope: 'Yield one row at a time.',
          acceptanceChecks: ['Memory stays flat'],
          dependsOn: [],
        },
      ],
    };
    expect(legacyPlanV1Schema).toBeDefined();
    expect(isAdaptableApprovedPlan(planV2Example(42))).toBe(true);
    expect(isAdaptableApprovedPlan(legacyV1)).toBe(true);
    expect(isAdaptableApprovedPlan({ ...legacyV1, extra: true })).toBe(false);
    expect(isAdaptableApprovedPlan({ ...legacyV1, summary: '   ' })).toBe(false);
    expect(isAdaptableApprovedPlan({ summary: 'Empty pieces', pieces: [] })).toBe(false);
    expect(isAdaptableApprovedPlan({
      summary: 'Bad piece id',
      pieces: [{ ...legacyV1.pieces[0]!, id: 'BadId' }],
    })).toBe(false);
    expect(isAdaptableApprovedPlan(null)).toBe(false);
  });
});

describe('planProblemNote', () => {
  it('produces unique, safe, bounded base notes for all 16 codes', () => {
    const notes = allProblems.map((problem) => planProblemNote(problem));
    expect(new Set(notes).size).toBe(allProblems.length);
    for (const note of notes) {
      expect(note.length).toBeGreaterThan(0);
      expect(note.length).toBeLessThanOrEqual(200);
      expect(note).not.toContain('@');
      expect(note).not.toContain('<!--');
    }
  });

  it('appends the first diagnostic message and bounds total length to 400 chars', () => {
    const withSectionDiag = planProblemNote('PLAN_SECTIONS_MISSING', [
      { code: 'PLAN_SECTIONS_MISSING', path: 'plan.md', message: 'Missing required heading "## Risks".' },
      { code: 'MERMAID_DIAGRAM_MISSING', path: 'plan.md', message: 'Missing diagram.' },
    ]);
    expect(withSectionDiag).toContain('Missing required heading "## Risks".');
    expect(withSectionDiag).not.toContain('Missing diagram.');

    const withFieldDiag = planProblemNote('PLAN_SCHEMA_INVALID', [
      { code: 'minItems', path: '$.pieces[0].verification', message: 'must NOT have fewer than 1 items' },
    ]);
    expect(withFieldDiag).toContain('$.pieces[0].verification');
    expect(withFieldDiag).toContain('must NOT have fewer than 1 items');

    const withLongDiag = planProblemNote('PLAN_SCHEMA_INVALID', [
      { code: 'error', path: '$.goal', message: 'X'.repeat(500) },
    ]);
    expect(Array.from(withLongDiag).length).toBeLessThanOrEqual(400);
    expect(withLongDiag.endsWith('…')).toBe(true);

    expect(planProblemNote('PLAN_CYCLE', [])).toBe(planProblemNote('PLAN_CYCLE'));
    expect(planProblemNote('PLAN_CYCLE', [{ code: 'PLAN_CYCLE', path: '$', message: '   ' }]))
      .toBe(planProblemNote('PLAN_CYCLE'));
  });
});
