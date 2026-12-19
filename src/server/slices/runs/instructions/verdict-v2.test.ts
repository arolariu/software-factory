import { describe, expect, it } from 'vitest';
import type { Finding, Verdict } from '../types.js';
import {
  reviewVerdictV2Schema,
  validateReviewDocument,
  verdictProblemNote,
  verdictV2Example,
  verdictV2Limits,
  type CriterionCheckV2,
  type ExpectedReview,
  type FindingV2,
  type VerdictDocumentProblem,
  type VerdictV2,
} from './verdict-v2.js';

const expected: ExpectedReview = {
  pieceId: 'stream-rows',
  round: 1,
  headSha: 'a'.repeat(40),
  acceptanceCheckCount: 2,
};

const reviewDoc = (block: unknown, prose = '# Review\n\nChecked all criteria.') =>
  `${prose}\n\n\`\`\`json\n${JSON.stringify(block, null, 2)}\n\`\`\``;

const allProblems: readonly VerdictDocumentProblem[] = [
  'REVIEW_FILE_MISSING',
  'NO_VERDICT_BLOCK',
  'VERDICT_TOO_LARGE',
  'VERDICT_JSON_INVALID',
  'VERDICT_SCHEMA_INVALID',
  'REVIEW_PROSE_MISSING',
  'VERDICT_PROVENANCE_MISMATCH',
  'VERDICT_CRITERIA_MISMATCH',
  'VERDICT_CONSISTENCY_INVALID',
];

describe('validateReviewDocument (v2)', () => {
  it('accepts valid changes_requested and clean approve verdicts', () => {
    const changes = validateReviewDocument({ text: reviewDoc(verdictV2Example(expected)), expected });
    expect(changes.ok).toBe(true);
    if (changes.ok) {
      const verdictV2: VerdictV2 = changes.verdict;
      const verdictBase: Verdict = verdictV2;
      const firstCheck: CriterionCheckV2 | undefined = verdictV2.criteriaChecks[0];
      const firstFinding: FindingV2 | undefined = verdictV2.findings[0];
      const findingBase: Finding | undefined = firstFinding;
      expect(verdictBase.schemaVersion).toBe(2);
      expect(verdictBase.pieceId).toBe(expected.pieceId);
      expect(verdictBase.round).toBe(expected.round);
      expect(verdictBase.headSha).toBe(expected.headSha);
      expect(firstCheck?.index).toBe(1);
      expect(findingBase?.severity).toBe('high');
    }

    const approve = validateReviewDocument({
      text: reviewDoc({
        schemaVersion: 2,
        pieceId: expected.pieceId,
        round: expected.round,
        headSha: expected.headSha,
        verdict: 'approve',
        criteriaChecks: [
          { index: 1, status: 'pass', evidence: 'Verified streaming in parser.test.ts.' },
          { index: 2, status: 'pass', evidence: 'Empty file test passes.' },
        ],
        findings: [],
      }),
      expected,
    });
    expect(approve.ok).toBe(true);
    if (approve.ok) {
      expect(approve.verdict.verdict).toBe('approve');
      expect(approve.verdict.findings).toEqual([]);
    }
  });

  it('accepts out-of-order criteriaChecks permutations, uppercase expected.headSha, trimmed fields, and earlier json examples', () => {
    const doc = [
      '# Review',
      'Earlier code snippet:',
      '```json\n{"example": true}\n```',
      'Final verdict:',
      '```json',
      JSON.stringify({
        schemaVersion: 2,
        pieceId: expected.pieceId,
        round: 4,
        headSha: 'abcdef0123456789abcdef0123456789abcdef01',
        verdict: 'changes_requested',
        criteriaChecks: [
          { index: 2, status: 'pass', evidence: '  Empty file test passes.  ' },
          { index: 1, status: 'pass', evidence: '  Streaming verified.  ' },
        ],
        findings: [
          {
            severity: 'medium',
            path: ' src/imports/parser.ts ',
            summary: '  Missing error handling on malformed UTF-8.  ',
            suggestion: '  Handle decoder errors explicitly.  ',
          },
        ],
      }),
      '```',
    ].join('\n\n');

    const result = validateReviewDocument({
      text: doc,
      expected: {
        pieceId: expected.pieceId,
        round: 4,
        headSha: 'ABCDEF0123456789ABCDEF0123456789ABCDEF01',
        acceptanceCheckCount: 2,
      },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.verdict.criteriaChecks[0]?.evidence).toBe('Empty file test passes.');
    expect(result.verdict.findings[0]).toEqual({
      severity: 'medium',
      path: ' src/imports/parser.ts ',
      summary: 'Missing error handling on malformed UTF-8.',
      suggestion: 'Handle decoder errors explicitly.',
    });
    expect(reviewVerdictV2Schema).toBeDefined();
    expect(verdictV2Limits.maxBlockBytes).toBe(32_768);
  });

  it('rejects missing prose, wrong headSha/pieceId/round (Review Focus #4), and criteria mismatch', () => {
    expect(validateReviewDocument({ text: null, expected })).toMatchObject({ ok: false, problem: 'REVIEW_FILE_MISSING' });
    expect(validateReviewDocument({
      text: `\`\`\`json\n${JSON.stringify(verdictV2Example(expected))}\n\`\`\``,
      expected,
    })).toMatchObject({ ok: false, problem: 'REVIEW_PROSE_MISSING' });
    expect(validateReviewDocument({
      text: `   \n\t\n\`\`\`json\n${JSON.stringify(verdictV2Example(expected))}\n\`\`\``,
      expected,
    })).toMatchObject({ ok: false, problem: 'REVIEW_PROSE_MISSING' });
    expect(validateReviewDocument({
      text: `<!-- comment-only prefix -->\n\n\`\`\`json\n${JSON.stringify(verdictV2Example(expected))}\n\`\`\``,
      expected,
    })).toMatchObject({ ok: false, problem: 'REVIEW_PROSE_MISSING' });
    expect(validateReviewDocument({
      text: `<div>\nhidden html block\n</div>\n\n\`\`\`json\n${JSON.stringify(verdictV2Example(expected))}\n\`\`\``,
      expected,
    })).toMatchObject({ ok: false, problem: 'REVIEW_PROSE_MISSING' });
    expect(validateReviewDocument({
      text: `\`\`\`json\n{"example": true}\n\`\`\`\n\n\`\`\`json\n${JSON.stringify(verdictV2Example(expected))}\n\`\`\``,
      expected,
    })).toMatchObject({ ok: false, problem: 'REVIEW_PROSE_MISSING' });
    const trailingAfterApprove = validateReviewDocument({
      text: `${reviewDoc({
        schemaVersion: 2,
        pieceId: expected.pieceId,
        round: expected.round,
        headSha: expected.headSha,
        verdict: 'approve',
        criteriaChecks: [
          { index: 1, status: 'pass', evidence: 'ok' },
          { index: 2, status: 'pass', evidence: 'ok' },
        ],
        findings: [],
      })}\n\nActually tests failed after pushing.`,
      expected,
    });
    expect(trailingAfterApprove).toMatchObject({ ok: false, problem: 'NO_VERDICT_BLOCK' });
    if (!trailingAfterApprove.ok) {
      expect(trailingAfterApprove.diagnostics[0]?.message).toContain('only whitespace may follow');
    }

    const wrongSha = { ...verdictV2Example(expected), headSha: 'b'.repeat(40) };
    expect(validateReviewDocument({ text: reviewDoc(wrongSha), expected }))
      .toMatchObject({ ok: false, problem: 'VERDICT_PROVENANCE_MISMATCH' });

    const wrongPiece = { ...verdictV2Example(expected), pieceId: 'other-piece' };
    expect(validateReviewDocument({ text: reviewDoc(wrongPiece), expected }))
      .toMatchObject({ ok: false, problem: 'VERDICT_PROVENANCE_MISMATCH' });

    const wrongRound = { ...verdictV2Example(expected), round: 2 };
    expect(validateReviewDocument({ text: reviewDoc(wrongRound), expected }))
      .toMatchObject({ ok: false, problem: 'VERDICT_PROVENANCE_MISMATCH' });

    const missingCriterion = { ...verdictV2Example(expected), criteriaChecks: [verdictV2Example(expected).criteriaChecks[0]!] };
    expect(validateReviewDocument({ text: reviewDoc(missingCriterion), expected }))
      .toMatchObject({ ok: false, problem: 'VERDICT_CRITERIA_MISMATCH' });
  });

  it('enforces ADR 0012 consistency: approve forbids findings/failures; changes_requested requires >=1 finding', () => {
    const approveWithFinding = {
      ...verdictV2Example(expected),
      verdict: 'approve',
      criteriaChecks: [
        { index: 1, status: 'pass', evidence: 'ok' },
        { index: 2, status: 'pass', evidence: 'ok' },
      ],
    };
    expect(validateReviewDocument({ text: reviewDoc(approveWithFinding), expected }))
      .toMatchObject({ ok: false, problem: 'VERDICT_CONSISTENCY_INVALID' });

    const approveWithFailure = {
      ...verdictV2Example(expected),
      verdict: 'approve',
      criteriaChecks: [
        { index: 1, status: 'fail', evidence: 'failed check' },
        { index: 2, status: 'pass', evidence: 'ok' },
      ],
      findings: [],
    };
    expect(validateReviewDocument({ text: reviewDoc(approveWithFailure), expected }))
      .toMatchObject({ ok: false, problem: 'VERDICT_CONSISTENCY_INVALID' });

    const changesWithZeroFindings = {
      ...verdictV2Example(expected),
      verdict: 'changes_requested',
      findings: [],
    };
    expect(validateReviewDocument({ text: reviewDoc(changesWithZeroFindings), expected }))
      .toMatchObject({ ok: false, problem: 'VERDICT_CONSISTENCY_INVALID' });
  });

  it('each failed criterion identifies a concrete finding by index, not by position or count', () => {
    const verdict = verdictV2Example(expected);
    verdict.criteriaChecks = [
      { index: 2, status: 'fail', evidence: 'An empty file emits an extra row.' },
      { index: 1, status: 'fail', evidence: 'The parser buffers all rows.' },
    ];
    const emptyFile = {
      severity: 'medium' as const, path: 'src/imports/parser.ts',
      summary: 'Empty files produce a spurious row.', suggestion: 'Test for EOF before yielding.',
    };
    verdict.findings.push({ ...emptyFile, criterionIndex: 1 });
    const result = validateReviewDocument({ text: reviewDoc(verdict), expected });
    expect(result).toMatchObject({ ok: false, problem: 'VERDICT_CONSISTENCY_INVALID' });
    if (!result.ok) expect(result.diagnostics[0]?.message).toContain('criterionIndex 2');

    verdict.findings[1] = { ...emptyFile, criterionIndex: 2 };
    expect(validateReviewDocument({ text: reviewDoc(verdict), expected }).ok).toBe(true);
  });

  it('rejects missing, oversized (UTF-8 bytes), and invalid JSON blocks without echoing untrusted text', () => {
    expect(validateReviewDocument({ text: '# Review\n\nLooks good, forgot JSON.', expected }))
      .toMatchObject({ ok: false, problem: 'NO_VERDICT_BLOCK' });

    const baseJson = JSON.stringify(verdictV2Example(expected));
    const atLimit = baseJson.padEnd(verdictV2Limits.maxBlockBytes);
    expect(validateReviewDocument({
      text: `# Review\n\nChecked.\n\n\`\`\`json\n${atLimit}\n\`\`\``,
      expected,
    })).toMatchObject({ ok: true });

    const overLimit = atLimit.replace('parser', 'pärser');
    expect(Buffer.byteLength(overLimit, 'utf8')).toBe(verdictV2Limits.maxBlockBytes + 1);
    expect(validateReviewDocument({
      text: `# Review\n\nChecked.\n\n\`\`\`json\n${overLimit}\n\`\`\``,
      expected,
    })).toMatchObject({ ok: false, problem: 'VERDICT_TOO_LARGE' });

    const badJson = validateReviewDocument({
      text: '# Review\n\nChecked.\n\n```json\n{"secret": "SUPER_SECRET_TOKEN"\n```',
      expected,
    });
    expect(badJson).toMatchObject({ ok: false, problem: 'VERDICT_JSON_INVALID' });
    if (!badJson.ok) {
      expect(JSON.stringify(badJson.diagnostics)).not.toContain('SUPER_SECRET_TOKEN');
    }
  });

  it('rejects legacy v1 JSON, extra keys, bad finding paths (including leading whitespace), and out-of-range criteria', () => {
    const legacy = { verdict: 'approve', findings: [] };
    const v1Res = validateReviewDocument({ text: reviewDoc(legacy), expected });
    expect(v1Res).toMatchObject({ ok: false, problem: 'VERDICT_SCHEMA_INVALID' });
    if (!v1Res.ok) expect(v1Res.diagnostics.length).toBeGreaterThan(0);

    const extraKey = { ...verdictV2Example(expected), unexpected: '@copilot SECRET_VALUE' };
    const extraRes = validateReviewDocument({ text: reviewDoc(extraKey), expected });
    expect(extraRes).toMatchObject({ ok: false, problem: 'VERDICT_SCHEMA_INVALID' });
    if (!extraRes.ok) {
      expect(JSON.stringify(extraRes.diagnostics)).not.toContain('SECRET_VALUE');
      expect(JSON.stringify(extraRes.diagnostics)).not.toContain('@copilot');
    }

    for (const unsafePath of [
      '/etc/SECRET_PASSWD',
      ' /etc/SECRET_PASSWD',
      '../SECRET_OUTSIDE.ts',
      ' ../SECRET_OUTSIDE.ts',
      'src/../../SECRET_OUTSIDE.ts',
      'C:/Windows/SECRET_INI',
      ' C:/Windows/SECRET_INI',
      'src\\SECRET_WINDOWS.ts',
      ' .',
      ' ..',
      '   ',
    ]) {
      const badPath = verdictV2Example(expected);
      badPath.findings[0]!.path = unsafePath;
      const res = validateReviewDocument({ text: reviewDoc(badPath), expected });
      expect(res, `path: ${JSON.stringify(unsafePath)}`).toMatchObject({ ok: false, problem: 'VERDICT_SCHEMA_INVALID' });
      if (!res.ok) {
        expect(JSON.stringify(res.diagnostics)).not.toContain('SECRET_');
        expect(res.diagnostics[0]?.message).toBe('Finding path must be a safe repo-relative path.');
      }
    }

    const dupCriterion = {
      ...verdictV2Example(expected),
      criteriaChecks: [
        { index: 1, status: 'fail', evidence: 'check 1' },
        { index: 1, status: 'pass', evidence: 'dup 1' },
      ],
    };
    expect(validateReviewDocument({ text: reviewDoc(dupCriterion), expected }))
      .toMatchObject({ ok: false, problem: 'VERDICT_CRITERIA_MISMATCH' });

    const outOfRangeCriterion = {
      ...verdictV2Example(expected),
      criteriaChecks: [
        { index: 1, status: 'fail', evidence: 'check 1' },
        { index: 3, status: 'pass', evidence: 'check 3' },
      ],
    };
    expect(validateReviewDocument({ text: reviewDoc(outOfRangeCriterion), expected }))
      .toMatchObject({ ok: false, problem: 'VERDICT_CRITERIA_MISMATCH' });

    const outOfRangeFindingCriterion = verdictV2Example(expected);
    outOfRangeFindingCriterion.findings[0]!.criterionIndex = 3;
    expect(validateReviewDocument({ text: reviewDoc(outOfRangeFindingCriterion), expected }))
      .toMatchObject({ ok: false, problem: 'VERDICT_CRITERIA_MISMATCH' });
  });

  it('produces valid examples for default and custom acceptanceCheckCount values', () => {
    const defaultExample = verdictV2Example();
    expect(validateReviewDocument({
      text: reviewDoc(defaultExample),
      expected: {
        pieceId: defaultExample.pieceId,
        round: defaultExample.round,
        headSha: defaultExample.headSha,
        acceptanceCheckCount: defaultExample.criteriaChecks.length,
      },
    })).toMatchObject({ ok: true });

    for (const count of [1, 2, 4, 8]) {
      const customExpected: ExpectedReview = {
        pieceId: 'page-results',
        round: 3,
        headSha: 'F'.repeat(40),
        acceptanceCheckCount: count,
      };
      const example = verdictV2Example(customExpected);
      expect(example.criteriaChecks).toHaveLength(count);
      expect(validateReviewDocument({ text: reviewDoc(example), expected: customExpected }))
        .toMatchObject({ ok: true });
    }
  });

  it('formats distinct, safe, bounded verdictProblemNote strings for all 9 problem codes', () => {
    const reviewPath = 'docs/plans/issue-42/reviews/piece-stream-rows-round-1.md';
    const notes = allProblems.map((problem) => verdictProblemNote(problem, reviewPath));
    expect(new Set(notes).size).toBe(allProblems.length);
    for (const note of notes) {
      expect(note).toContain(reviewPath);
      expect(note.length).toBeLessThanOrEqual(200);
      expect(note).not.toContain('@');
    }

    const withFieldDiag = verdictProblemNote('VERDICT_SCHEMA_INVALID', reviewPath, [
      { code: 'required', path: '$.criteriaChecks', message: 'Expected required property' },
    ]);
    expect(withFieldDiag).toContain('$.criteriaChecks: Expected required property');

    const withReviewDiag = verdictProblemNote('REVIEW_PROSE_MISSING', reviewPath, [
      { code: 'REVIEW_PROSE_MISSING', path: 'review', message: 'Review prose is required.' },
    ]);
    expect(withReviewDiag).toContain('Review prose is required.');
    expect(withReviewDiag).not.toContain('review:');

    const withBlankDiag = verdictProblemNote('VERDICT_JSON_INVALID', reviewPath, [
      { code: 'VERDICT_JSON_INVALID', path: '$', message: '   ' },
    ]);
    expect(withBlankDiag).toBe(verdictProblemNote('VERDICT_JSON_INVALID', reviewPath));

    const longDiag = verdictProblemNote('VERDICT_SCHEMA_INVALID', reviewPath, [
      { code: 'pattern', path: '$.findings[0].path', message: 'x'.repeat(500) },
    ]);
    expect(Array.from(longDiag).length).toBeLessThanOrEqual(400);
    expect(longDiag.endsWith('…')).toBe(true);
  });
});
