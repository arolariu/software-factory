import Type, { type Static } from 'typebox';
import Value from 'typebox/value';
import { strictObject } from '../../../../shared/core/schemas.js';
import type { CriterionCheck, Finding, Verdict } from '../types.js';
import {
  findingSchema,
  formatTypeBoxDiagnostics,
  hasVisibleMarkdownProse,
  nonBlankString,
  pieceIdSchema,
  shaSchema,
  trailingJsonBlock,
  type ValidationDiagnostic,
} from './primitives.js';

export type VerdictDocumentProblem =
  | 'REVIEW_FILE_MISSING'
  | 'NO_VERDICT_BLOCK'
  | 'VERDICT_TOO_LARGE'
  | 'VERDICT_JSON_INVALID'
  | 'VERDICT_SCHEMA_INVALID'
  | 'REVIEW_PROSE_MISSING'
  | 'VERDICT_PROVENANCE_MISMATCH'
  | 'VERDICT_CRITERIA_MISMATCH'
  | 'VERDICT_CONSISTENCY_INVALID';

export interface CriterionCheckV2 extends CriterionCheck {
  index: number;
  status: 'pass' | 'fail';
  evidence: string;
}

export interface FindingV2 extends Finding {
  severity: 'high' | 'medium' | 'low';
  criterionIndex?: number;
  path: string;
  line?: number;
  summary: string;
  suggestion: string;
}

export interface VerdictV2 extends Verdict {
  schemaVersion: 2;
  pieceId: string;
  round: number;
  headSha: string;
  verdict: 'approve' | 'changes_requested';
  criteriaChecks: CriterionCheckV2[];
  findings: FindingV2[];
}

export interface ExpectedReview {
  pieceId: string;
  round: number;
  headSha: string;
  acceptanceCheckCount: number;
}

/** Structural character, count, and byte bounds enforced on v2 review verdict documents. */
export const verdictV2Limits = {
  maxBlockBytes: 32_768,
  minCriteriaChecks: 1,
  maxCriteriaChecks: 8,
  maxEvidenceChars: 400,
  maxFindings: 20,
  maxPathChars: 300,
  maxSummaryChars: 500,
  maxSuggestionChars: 1_000,
} as const;

const criterionCheckV2Schema = strictObject({
  index: Type.Integer({
    minimum: verdictV2Limits.minCriteriaChecks,
    maximum: verdictV2Limits.maxCriteriaChecks,
  }),
  status: Type.Enum(['pass', 'fail']),
  evidence: nonBlankString(verdictV2Limits.maxEvidenceChars),
});

/** Strict TypeBox schema for machine-checked v2 review verdict JSON blocks. */
export const reviewVerdictV2Schema = strictObject({
  schemaVersion: Type.Literal(2),
  pieceId: pieceIdSchema,
  round: Type.Integer({ minimum: 1 }),
  headSha: shaSchema,
  verdict: Type.Enum(['approve', 'changes_requested']),
  criteriaChecks: Type.Array(criterionCheckV2Schema, {
    minItems: verdictV2Limits.minCriteriaChecks,
    maxItems: verdictV2Limits.maxCriteriaChecks,
  }),
  findings: Type.Array(findingSchema, {
    minItems: 0,
    maxItems: verdictV2Limits.maxFindings,
  }),
});

const maxProblemNoteChars = 400;
const maxDiagnostics = 12;
const findingPathDiagnosticPattern = /^\$\.findings\[\d+\]\.path$/;

const verdictProblemNotes: Record<VerdictDocumentProblem, (path: string) => string> = {
  REVIEW_FILE_MISSING: (path) => `Copilot's review didn't write ${path}.`,
  NO_VERDICT_BLOCK: (path) => `The review in ${path} has no closed json block.`,
  VERDICT_TOO_LARGE: (path) => `The review in ${path} has a json block over 32,768 bytes.`,
  VERDICT_JSON_INVALID: (path) => `The review in ${path} has a json block that isn't valid JSON.`,
  VERDICT_SCHEMA_INVALID: (path) => `The review in ${path} has a verdict with a missing or extra key, or a value outside its limits.`,
  REVIEW_PROSE_MISSING: (path) => `The review in ${path} has no review prose before its json block.`,
  VERDICT_PROVENANCE_MISMATCH: (path) => `The review in ${path} doesn't match the expected piece, round, or commit.`,
  VERDICT_CRITERIA_MISMATCH: (path) => `The review in ${path} doesn't cover the piece's acceptance checks 1:1.`,
  VERDICT_CONSISTENCY_INVALID: (path) => `The review in ${path} has an inconsistent verdict, criteria status, or findings list.`,
};

/** Builds a valid v2 review verdict JSON example matching `expected` provenance. */
export function verdictV2Example(expected?: Partial<ExpectedReview>): Static<typeof reviewVerdictV2Schema> {
  const pieceId = expected?.pieceId ?? 'stream-rows';
  const round = expected?.round ?? 1;
  const headSha = (expected?.headSha ?? 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678').toLowerCase();
  const count = Math.min(
    verdictV2Limits.maxCriteriaChecks,
    Math.max(verdictV2Limits.minCriteriaChecks, expected?.acceptanceCheckCount ?? 2),
  );
  const criteriaChecks = Array.from({ length: count }, (_, idx) => {
    const index = idx + 1;
    return index === 1
      ? {
          index,
          status: 'fail' as const,
          evidence: 'Verified src/imports/parser.ts still buffers all rows before yielding.',
        }
      : {
          index,
          status: 'pass' as const,
          evidence: `Verified acceptance criterion ${index} passes in tests.`,
        };
  });
  return {
    schemaVersion: 2,
    pieceId,
    round,
    headSha,
    verdict: 'changes_requested',
    criteriaChecks,
    findings: [
      {
        severity: 'high',
        criterionIndex: 1,
        path: 'src/imports/parser.ts',
        line: 42,
        summary: 'parseRows accumulates every row into an array before returning.',
        suggestion: 'Yield each parsed row lazily from an async generator instead of buffering.',
      },
    ],
  };
}

function clipNote(text: string): string {
  const chars = Array.from(text);
  return chars.length <= maxProblemNoteChars
    ? text
    : `${chars.slice(0, maxProblemNoteChars - 1).join('')}…`;
}

/** Formats a concise owner-facing note for a `VerdictDocumentProblem`. */
export function verdictProblemNote(
  problem: VerdictDocumentProblem,
  path: string,
  diagnostics?: readonly ValidationDiagnostic[],
): string {
  const base = verdictProblemNotes[problem](path);
  const first = diagnostics?.[0];
  if (!first) return clipNote(base);
  const message = first.message.replace(/\s+/g, ' ').trim();
  if (message.length === 0) return clipNote(base);
  const detail = first.path.startsWith('$.') ? `${first.path}: ${message}` : message;
  return clipNote(`${base} ${detail}`);
}

/** Recorded reviews may predate mandatory finding links; keep all other v2 checks on recovery. */
export function validateReviewDocument(input: {
  text: string | null;
  expected: ExpectedReview;
}, source: 'submission' | 'history' = 'submission'):
  { ok: true; verdict: VerdictV2 } | { ok: false; problem: VerdictDocumentProblem; diagnostics: ValidationDiagnostic[] } {
  const { text, expected } = input;

  // Layer 1: file presence, trailing closed JSON block, and non-empty prose above it.
  if (text === null) {
    return {
      ok: false,
      problem: 'REVIEW_FILE_MISSING',
      diagnostics: [{ code: 'REVIEW_FILE_MISSING', path: 'review', message: 'Review file is missing.' }],
    };
  }
  const block = trailingJsonBlock(text);
  if (!block) {
    return {
      ok: false,
      problem: 'NO_VERDICT_BLOCK',
      diagnostics: [{ code: 'NO_VERDICT_BLOCK', path: 'review', message: 'No closed ```json block found in review.' }],
    };
  }
  if (block.after.trim().length > 0) {
    return {
      ok: false,
      problem: 'NO_VERDICT_BLOCK',
      diagnostics: [{
        code: 'NO_VERDICT_BLOCK',
        path: 'review',
        message: 'The ```json block must be the last content in the review (only whitespace may follow).',
      }],
    };
  }
  if (!hasVisibleMarkdownProse(block.before)) {
    return {
      ok: false,
      problem: 'REVIEW_PROSE_MISSING',
      diagnostics: [
        { code: 'REVIEW_PROSE_MISSING', path: 'review', message: 'Review prose is required before the ```json block.' },
      ],
    };
  }

  // Layer 2: size budget, JSON syntax, strict v2 schema, and safe repo-relative finding paths.
  if (Buffer.byteLength(block.json, 'utf8') > verdictV2Limits.maxBlockBytes) {
    return {
      ok: false,
      problem: 'VERDICT_TOO_LARGE',
      diagnostics: [{ code: 'VERDICT_TOO_LARGE', path: '$', message: 'JSON block exceeds 32,768 UTF-8 bytes.' }],
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(block.json);
  } catch {
    return {
      ok: false,
      problem: 'VERDICT_JSON_INVALID',
      diagnostics: [{ code: 'VERDICT_JSON_INVALID', path: '$', message: 'Trailing ```json block is not valid JSON.' }],
    };
  }

  return validateReviewVerdict(parsed, expected, source);
}

/** Apply the same schema, provenance and consistency rules to an already decoded review. */
export function validateReviewVerdict(
  parsed: unknown, expected: ExpectedReview, source: 'submission' | 'history' = 'submission',
): ReturnType<typeof validateReviewDocument> {
  if (!Value.Check(reviewVerdictV2Schema, parsed)) {
    const diagnostics = formatTypeBoxDiagnostics(reviewVerdictV2Schema, parsed, maxDiagnostics).map((item) =>
      item.code === 'pattern' && findingPathDiagnosticPattern.test(item.path)
        ? { ...item, message: 'Finding path must be a safe repo-relative path.' }
        : item,
    );
    return {
      ok: false,
      problem: 'VERDICT_SCHEMA_INVALID',
      diagnostics,
    };
  }

  // Layer 3: provenance against expected review target, 1:1 criteria coverage, and ADR 0012 consistency.
  const expectedHeadSha = expected.headSha.toLowerCase();
  const provenanceErrors: ValidationDiagnostic[] = [];
  if (parsed.pieceId !== expected.pieceId) {
    provenanceErrors.push({
      code: 'VERDICT_PROVENANCE_MISMATCH',
      path: '$.pieceId',
      message: `Expected pieceId "${expected.pieceId}".`,
    });
  }
  if (parsed.round !== expected.round) {
    provenanceErrors.push({
      code: 'VERDICT_PROVENANCE_MISMATCH',
      path: '$.round',
      message: `Expected round ${expected.round}, got ${parsed.round}.`,
    });
  }
  if (parsed.headSha !== expectedHeadSha) {
    provenanceErrors.push({
      code: 'VERDICT_PROVENANCE_MISMATCH',
      path: '$.headSha',
      message: `Expected headSha ${expectedHeadSha}.`,
    });
  }
  if (provenanceErrors.length > 0) {
    return {
      ok: false,
      problem: 'VERDICT_PROVENANCE_MISMATCH',
      diagnostics: provenanceErrors.slice(0, maxDiagnostics),
    };
  }

  const expectedCount = expected.acceptanceCheckCount;
  const criteriaErrors: ValidationDiagnostic[] = [];
  const seenCriteria = new Set<number>();
  for (const [index, check] of parsed.criteriaChecks.entries()) {
    if (check.index < 1 || check.index > expectedCount) {
      criteriaErrors.push({
        code: 'VERDICT_CRITERIA_MISMATCH',
        path: `$.criteriaChecks[${index}].index`,
        message: `Criterion index ${check.index} is outside 1..${expectedCount}.`,
      });
    } else if (seenCriteria.has(check.index)) {
      criteriaErrors.push({
        code: 'VERDICT_CRITERIA_MISMATCH',
        path: `$.criteriaChecks[${index}].index`,
        message: `Duplicate criterion index ${check.index}.`,
      });
    } else {
      seenCriteria.add(check.index);
    }
  }
  for (let criterion = 1; criterion <= expectedCount; criterion += 1) {
    if (!seenCriteria.has(criterion)) {
      criteriaErrors.push({
        code: 'VERDICT_CRITERIA_MISMATCH',
        path: '$.criteriaChecks',
        message: `Missing criterion check for index ${criterion}.`,
      });
    }
  }
  for (const [index, finding] of parsed.findings.entries()) {
    if (finding.criterionIndex !== undefined && (finding.criterionIndex < 1 || finding.criterionIndex > expectedCount)) {
      criteriaErrors.push({
        code: 'VERDICT_CRITERIA_MISMATCH',
        path: `$.findings[${index}].criterionIndex`,
        message: `Finding criterionIndex ${finding.criterionIndex} is outside 1..${expectedCount}.`,
      });
    }
  }
  if (criteriaErrors.length > 0) {
    return {
      ok: false,
      problem: 'VERDICT_CRITERIA_MISMATCH',
      diagnostics: criteriaErrors.slice(0, maxDiagnostics),
    };
  }

  const consistencyErrors: ValidationDiagnostic[] = [];
  const hasFailedCriterion = parsed.criteriaChecks.some((check) => check.status === 'fail');
  if (parsed.verdict === 'approve') {
    if (hasFailedCriterion) {
      consistencyErrors.push({
        code: 'VERDICT_CONSISTENCY_INVALID',
        path: '$.verdict',
        message: 'Cannot approve when one or more criteria checks failed.',
      });
    }
    if (parsed.findings.length > 0) {
      consistencyErrors.push({
        code: 'VERDICT_CONSISTENCY_INVALID',
        path: '$.findings',
        message: 'Cannot approve with findings; move non-blocking notes to review prose.',
      });
    }
  } else if (parsed.findings.length === 0) {
    consistencyErrors.push({
      code: 'VERDICT_CONSISTENCY_INVALID',
      path: '$.findings',
      message: 'changes_requested requires at least one finding.',
    });
  } else if (source !== 'history') {
    for (const check of parsed.criteriaChecks) {
      if (check.status === 'fail' && !parsed.findings.some((finding) => finding.criterionIndex === check.index)) {
        consistencyErrors.push({
          code: 'VERDICT_CONSISTENCY_INVALID',
          path: '$.findings',
          message: `Failed criterion ${check.index} requires a finding with criterionIndex ${check.index}.`,
        });
      }
    }
  }
  if (consistencyErrors.length > 0) {
    return {
      ok: false,
      problem: 'VERDICT_CONSISTENCY_INVALID',
      diagnostics: consistencyErrors.slice(0, maxDiagnostics),
    };
  }

  const verdict: VerdictV2 = {
    schemaVersion: 2,
    pieceId: parsed.pieceId,
    round: parsed.round,
    headSha: parsed.headSha,
    verdict: parsed.verdict,
    criteriaChecks: parsed.criteriaChecks.map((check) => ({
      index: check.index,
      status: check.status,
      evidence: check.evidence.trim(),
    })),
    findings: parsed.findings.map((finding) => ({
      severity: finding.severity,
      ...(finding.criterionIndex === undefined ? {} : { criterionIndex: finding.criterionIndex }),
      path: finding.path,
      ...(finding.line === undefined ? {} : { line: finding.line }),
      summary: finding.summary.trim(),
      suggestion: finding.suggestion.trim(),
    })),
  };

  return { ok: true, verdict };
}
