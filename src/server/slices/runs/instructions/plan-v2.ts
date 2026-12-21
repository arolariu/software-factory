import Type, { type Static } from 'typebox';
import Value from 'typebox/value';
import { strictObject } from '../../../../shared/core/schemas.js';
import { MAX_JSON_BLOCK_BYTES } from '../constants.js';
import { runLimits, type Plan, type PlanPiece, type PlanRisk } from '../types.js';
import {
  extractMarkdownHeadings,
  formatTypeBoxDiagnostics,
  hasNonEmptyFencedBlock,
  isSafeRepoRelativePath,
  nonBlankString,
  pieceIdSchema,
  repoRelativePathSchema,
  trailingJsonBlock,
  type ValidationDiagnostic,
} from './primitives.js';

export type PlanDocumentProblem =
  | 'PLAN_FILE_MISSING'
  | 'ADR_FILE_MISSING'
  | 'PLAN_SECTIONS_MISSING'
  | 'ADR_SECTIONS_MISSING'
  | 'MERMAID_DIAGRAM_MISSING'
  | 'NO_PLAN_BLOCK'
  | 'PLAN_TOO_LARGE'
  | 'PLAN_JSON_INVALID'
  | 'PLAN_SCHEMA_INVALID'
  | 'PLAN_PIECE_COUNT'
  | 'PLAN_DEPENDENCY_INVALID'
  | 'PLAN_CYCLE'
  | 'SUMMARY_MISSING'
  | 'SUMMARY_TOO_LONG'
  | 'PLAN_ISSUE_MISMATCH'
  | 'PLAN_TARGET_PATH_INVALID';

export interface PlanPieceV2 extends PlanPiece {
  targetPaths: string[];
  verification: string[];
  visualEvidenceRequired: boolean;
}

export interface PlanV2 extends Plan {
  schemaVersion: 2;
  issueNumber: number;
  goal: string;
  nonGoals: string[];
  constraints: string[];
  risks: PlanRisk[];
  pieces: PlanPieceV2[];
}

/** Structural character, count, and byte bounds enforced on v2 plan documents. */
export const planV2Limits = {
  maxBlockBytes: MAX_JSON_BLOCK_BYTES,
  maxSummaryChars: 4_000,
  maxGoalChars: 1_000,
  minNonGoals: 1,
  maxNonGoals: 10,
  maxNonGoalChars: 300,
  maxConstraints: 12,
  maxConstraintChars: 300,
  minRisks: 1,
  maxRisks: 10,
  maxRiskChars: 300,
  maxMitigationChars: 500,
  minPieces: 1,
  maxPieces: runLimits.maxPieces,
  maxPieceTitleChars: 120,
  maxPieceScopeChars: 2_000,
  minTargetPaths: 1,
  maxTargetPaths: 20,
  minAcceptanceChecks: 1,
  maxAcceptanceChecks: 8,
  maxAcceptanceCheckChars: 300,
  minVerificationSteps: 1,
  maxVerificationSteps: 6,
  maxVerificationChars: 300,
  maxDependsOn: runLimits.maxPieces - 1,
} as const;

/** Required level-2 Markdown section headings for `plan.md`. */
export const planRequiredHeadings = [
  'problem',
  'goals',
  'non-goals',
  'approach',
  'risks',
  'pieces',
] as const;

/** Required level-2 Markdown heading groups for `adr.md`. */
export const adrRequiredHeadingGroups = [
  ['context'],
  ['decision'],
  ['alternatives', 'alternatives considered'],
  ['consequences'],
] as const;

const planHeadingLabels: Record<(typeof planRequiredHeadings)[number], string> = {
  problem: '## Problem',
  goals: '## Goals',
  'non-goals': '## Non-goals',
  approach: '## Approach',
  risks: '## Risks',
  pieces: '## Pieces',
};

const adrGroupLabels = [
  '"## Context"',
  '"## Decision"',
  '"## Alternatives" (or "## Alternatives considered")',
  '"## Consequences"',
] as const;

const planPieceV2Schema = strictObject({
  id: pieceIdSchema,
  title: nonBlankString(planV2Limits.maxPieceTitleChars),
  scope: nonBlankString(planV2Limits.maxPieceScopeChars),
  targetPaths: Type.Array(repoRelativePathSchema, {
    minItems: planV2Limits.minTargetPaths,
    maxItems: planV2Limits.maxTargetPaths,
  }),
  acceptanceChecks: Type.Array(nonBlankString(planV2Limits.maxAcceptanceCheckChars), {
    minItems: planV2Limits.minAcceptanceChecks,
    maxItems: planV2Limits.maxAcceptanceChecks,
  }),
  verification: Type.Array(nonBlankString(planV2Limits.maxVerificationChars), {
    minItems: planV2Limits.minVerificationSteps,
    maxItems: planV2Limits.maxVerificationSteps,
  }),
  dependsOn: Type.Array(pieceIdSchema, {
    minItems: 0,
    maxItems: planV2Limits.maxDependsOn,
  }),
  visualEvidenceRequired: Type.Boolean(),
});

/** Strict TypeBox schema for machine-checked v2 plan JSON blocks. */
export const planDocumentV2Schema = strictObject({
  schemaVersion: Type.Literal(2),
  issueNumber: Type.Integer({ minimum: 1 }),
  summary: nonBlankString(planV2Limits.maxSummaryChars),
  goal: nonBlankString(planV2Limits.maxGoalChars),
  nonGoals: Type.Array(nonBlankString(planV2Limits.maxNonGoalChars), {
    minItems: planV2Limits.minNonGoals,
    maxItems: planV2Limits.maxNonGoals,
  }),
  constraints: Type.Array(nonBlankString(planV2Limits.maxConstraintChars), {
    minItems: 0,
    maxItems: planV2Limits.maxConstraints,
  }),
  risks: Type.Array(
    strictObject({
      risk: nonBlankString(planV2Limits.maxRiskChars),
      mitigation: nonBlankString(planV2Limits.maxMitigationChars),
    }),
    { minItems: planV2Limits.minRisks, maxItems: planV2Limits.maxRisks },
  ),
  pieces: Type.Array(planPieceV2Schema, {
    minItems: planV2Limits.minPieces,
    maxItems: planV2Limits.maxPieces,
  }),
});

/** TypeBox schema matching legacy v1 approved plan records. */
export const legacyPlanV1Schema = strictObject({
  summary: nonBlankString(planV2Limits.maxSummaryChars),
  pieces: Type.Array(
    strictObject({
      id: pieceIdSchema,
      title: nonBlankString(planV2Limits.maxPieceTitleChars),
      scope: nonBlankString(planV2Limits.maxPieceScopeChars),
      acceptanceChecks: Type.Array(nonBlankString(planV2Limits.maxAcceptanceCheckChars), {
        minItems: planV2Limits.minAcceptanceChecks,
        maxItems: planV2Limits.maxAcceptanceChecks,
      }),
      dependsOn: Type.Array(pieceIdSchema, {
        minItems: 0,
        maxItems: planV2Limits.maxDependsOn,
      }),
    }),
    { minItems: planV2Limits.minPieces, maxItems: planV2Limits.maxPieces },
  ),
});

/** Returns `true` when an approved plan conforms to either v2 or adaptable legacy v1. */
export function isAdaptableApprovedPlan(plan: unknown): boolean {
  return Value.Check(planDocumentV2Schema, plan) || Value.Check(legacyPlanV1Schema, plan);
}

const maxProblemNoteChars = 400;
const maxDiagnostics = 12;

const planProblemNotes: Record<PlanDocumentProblem, string> = {
  PLAN_FILE_MISSING: 'The pull request has no plan.md.',
  ADR_FILE_MISSING: 'The pull request has no adr.md.',
  PLAN_SECTIONS_MISSING: 'plan.md is missing one or more required sections.',
  ADR_SECTIONS_MISSING: 'adr.md is missing one or more required sections.',
  MERMAID_DIAGRAM_MISSING: 'plan.md has no non-empty mermaid diagram block.',
  NO_PLAN_BLOCK: 'The plan has no closed json block.',
  PLAN_TOO_LARGE: "The plan's json block is over 32,768 bytes.",
  PLAN_JSON_INVALID: "The plan's json block isn't valid JSON.",
  PLAN_SCHEMA_INVALID: "The plan's json block has a missing or extra key, a value outside its limits, or a repeated piece id.",
  PLAN_PIECE_COUNT: 'The plan needs 1 to 6 pieces.',
  PLAN_DEPENDENCY_INVALID: "A piece's dependsOn names a piece that isn't in the plan, the piece itself, or the same piece twice.",
  PLAN_CYCLE: "The plan's pieces depend on each other in a cycle.",
  SUMMARY_MISSING: 'The plan has no summary.',
  SUMMARY_TOO_LONG: "The plan's summary is over 4,000 characters.",
  PLAN_ISSUE_MISMATCH: "The plan's issueNumber does not match this run's issue.",
  PLAN_TARGET_PATH_INVALID: "A piece's targetPaths entry is invalid or points inside the plan directory.",
};

/** Builds a valid v2 plan JSON example bound to `issueNumber`. */
export function planV2Example(issueNumber: number): Static<typeof planDocumentV2Schema> {
  return {
    schemaVersion: 2,
    issueNumber,
    summary:
      'Large imports time out because every row is loaded before paging. Stream the rows first, then page the results.',
    goal: 'Stream CSV import rows incrementally and expose cursor-based result pagination.',
    nonGoals: [
      'No portal UI changes or new import file formats.',
    ],
    constraints: [
      'Keep existing import API routes backward-compatible.',
      'Maintain >= 95% test coverage and clean typecheck.',
    ],
    risks: [
      {
        risk: 'Backpressure stalls when downstream consumers pause.',
        mitigation: 'Use async iteration and cover slow-consumer backpressure in parser tests.',
      },
    ],
    pieces: [
      {
        id: 'stream-rows',
        title: 'Stream rows from the import parser',
        scope: 'Make the import parser yield one row at a time instead of building an array. Leave the API unchanged.',
        targetPaths: ['src/imports/parser.ts', 'src/imports/parser.test.ts'],
        acceptanceChecks: [
          'Importing a 100,000-row file keeps memory flat',
          'The parser tests cover an empty file',
        ],
        verification: ['npx vitest run src/imports/parser.test.ts'],
        dependsOn: [],
        visualEvidenceRequired: false,
      },
      {
        id: 'page-results',
        title: 'Page import results in the API',
        scope: 'Return import results in pages of at most 100 rows, with a cursor for the next page.',
        targetPaths: ['src/imports/routes.ts', 'src/imports/routes.test.ts'],
        acceptanceChecks: [
          'GET /imports/{id}/rows returns at most 100 rows and a next cursor',
        ],
        verification: ['npx vitest run src/imports/routes.test.ts'],
        dependsOn: ['stream-rows'],
        visualEvidenceRequired: false,
      },
    ],
  };
}

/** Formats a concise owner-facing summary for a `PlanDocumentProblem` and its diagnostics. */
export function planProblemNote(
  problem: PlanDocumentProblem,
  diagnostics?: readonly ValidationDiagnostic[],
): string {
  const base = planProblemNotes[problem];
  const first = diagnostics?.[0];
  if (!first) return base;
  const message = first.message.replace(/\s+/g, ' ').trim();
  if (message.length === 0) return base;
  const detail = first.path.startsWith('$.') ? `${first.path}: ${message}` : message;
  const combined = `${base} ${detail}`;
  const chars = Array.from(combined);
  return chars.length <= maxProblemNoteChars
    ? combined
    : `${chars.slice(0, maxProblemNoteChars - 1).join('')}…`;
}

function normalizeHeading(heading: string): string {
  return heading.replace(/\s+/g, ' ').trim().toLowerCase();
}

function normalizePath(path: string): string {
  return path.trim().replace(/\/+/g, '/').replace(/^\/|\/$/g, '');
}

function isInsidePlanDirectory(targetPath: string, planDirectory: string): boolean {
  const dir = normalizePath(planDirectory);
  if (dir.length === 0) return false;
  const target = normalizePath(targetPath);
  return target === dir || target.startsWith(`${dir}/`);
}

function prioritizePath(diagnostics: ValidationDiagnostic[], targetPath: string): ValidationDiagnostic[] {
  const index = diagnostics.findIndex((item) => item.path === targetPath);
  if (index <= 0) return diagnostics;
  return [diagnostics[index]!, ...diagnostics.slice(0, index), ...diagnostics.slice(index + 1)];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const targetPathDiagnosticPattern = /^\$\.pieces\[(\d+)\]\.targetPaths\[(\d+)\]$/;

function sanitizeTargetPathDiagnostics(diagnostics: ValidationDiagnostic[]): ValidationDiagnostic[] {
  return diagnostics.map((item) =>
    item.code === 'pattern' && targetPathDiagnosticPattern.test(item.path)
      ? { ...item, message: 'Target path must be a safe repo-relative path.' }
      : item,
  );
}

function isUnsafeTargetPathOnly(parsed: Record<string, unknown>, diagnostics: ValidationDiagnostic[]): boolean {
  const rawPieces = parsed['pieces'];
  if (!Array.isArray(rawPieces)) return false;
  const pieces = rawPieces as Array<{ targetPaths: unknown[] }>;
  return diagnostics.length > 0 && diagnostics.every((item) => {
    const match = targetPathDiagnosticPattern.exec(item.path);
    if (!match) return false;
    const entry = pieces[Number(match[1])]!.targetPaths[Number(match[2])];
    return typeof entry === 'string' && !isSafeRepoRelativePath(entry);
  });
}

function classifySchemaFailure(
  parsed: unknown,
  rawDiagnostics: ValidationDiagnostic[],
): { problem: PlanDocumentProblem; diagnostics: ValidationDiagnostic[] } {
  const diagnostics = sanitizeTargetPathDiagnostics(rawDiagnostics);
  if (isRecord(parsed) && parsed['schemaVersion'] === 2) {
    const summary = parsed['summary'];
    if (typeof summary === 'string') {
      if (summary.trim().length === 0) {
        return { problem: 'SUMMARY_MISSING', diagnostics: prioritizePath(diagnostics, '$.summary') };
      }
      if (Array.from(summary).length > planV2Limits.maxSummaryChars) {
        return { problem: 'SUMMARY_TOO_LONG', diagnostics: prioritizePath(diagnostics, '$.summary') };
      }
    }
    const pieces = parsed['pieces'];
    if (
      Array.isArray(pieces) &&
      (pieces.length < planV2Limits.minPieces || pieces.length > planV2Limits.maxPieces)
    ) {
      return { problem: 'PLAN_PIECE_COUNT', diagnostics: prioritizePath(diagnostics, '$.pieces') };
    }
    if (isUnsafeTargetPathOnly(parsed, diagnostics)) {
      return { problem: 'PLAN_TARGET_PATH_INVALID', diagnostics };
    }
  }
  return { problem: 'PLAN_SCHEMA_INVALID', diagnostics };
}

/** Validates `plan.md` and `adr.md` headings, Mermaid diagram, DAG, and v2 JSON schema. */
export function validatePlanDocuments(input: {
  planText: string | null;
  adrText: string | null;
  expectedIssueNumber: number;
  planDirectory: string;
}): { ok: true; plan: PlanV2 } | { ok: false; problem: PlanDocumentProblem; diagnostics: ValidationDiagnostic[] } {
  const { planText, adrText, expectedIssueNumber, planDirectory } = input;

  // Layer 1: required files and Markdown structure outside fenced code blocks.
  const missingPlanFile = planText === null || planText.trim().length === 0;
  const missingAdrFile = adrText === null || adrText.trim().length === 0;
  const layer1: ValidationDiagnostic[] = [];

  if (missingPlanFile) {
    layer1.push({ code: 'PLAN_FILE_MISSING', path: 'plan.md', message: 'plan.md is missing or empty.' });
  }
  if (missingAdrFile) {
    layer1.push({ code: 'ADR_FILE_MISSING', path: 'adr.md', message: 'adr.md is missing or empty.' });
  }
  if (!missingPlanFile) {
    const planHeadings = new Set(extractMarkdownHeadings(planText, 2).map(normalizeHeading));
    for (const heading of planRequiredHeadings) {
      if (!planHeadings.has(heading)) {
        layer1.push({
          code: 'PLAN_SECTIONS_MISSING',
          path: 'plan.md',
          message: `Missing required heading "${planHeadingLabels[heading]}".`,
        });
      }
    }
    if (!hasNonEmptyFencedBlock(planText, 'mermaid')) {
      layer1.push({
        code: 'MERMAID_DIAGRAM_MISSING',
        path: 'plan.md',
        message: 'Missing non-empty ```mermaid diagram block.',
      });
    }
  }
  if (!missingAdrFile) {
    const adrHeadings = new Set(extractMarkdownHeadings(adrText, 2).map(normalizeHeading));
    for (const [index, group] of adrRequiredHeadingGroups.entries()) {
      if (!group.some((heading) => adrHeadings.has(heading))) {
        layer1.push({
          code: 'ADR_SECTIONS_MISSING',
          path: 'adr.md',
          message: `Missing required heading ${adrGroupLabels[index]!}.`,
        });
      }
    }
  }
  if (layer1.length > 0) {
    return { ok: false, problem: layer1[0]!.code as PlanDocumentProblem, diagnostics: layer1.slice(0, maxDiagnostics) };
  }

  // Layer 2: trailing closed JSON block, size budget, JSON syntax, strict v2 schema.
  const block = trailingJsonBlock(planText!);
  if (!block) {
    return {
      ok: false,
      problem: 'NO_PLAN_BLOCK',
      diagnostics: [{ code: 'NO_PLAN_BLOCK', path: 'plan.md', message: 'No closed ```json block found in plan.md.' }],
    };
  }
  if (block.after.trim().length > 0) {
    return {
      ok: false,
      problem: 'NO_PLAN_BLOCK',
      diagnostics: [{
        code: 'NO_PLAN_BLOCK',
        path: 'plan.md',
        message: 'The ```json block must be the last content in plan.md (only whitespace may follow).',
      }],
    };
  }
  if (Buffer.byteLength(block.json, 'utf8') > planV2Limits.maxBlockBytes) {
    return {
      ok: false,
      problem: 'PLAN_TOO_LARGE',
      diagnostics: [{ code: 'PLAN_TOO_LARGE', path: '$', message: 'JSON block exceeds 32,768 UTF-8 bytes.' }],
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(block.json);
  } catch {
    return {
      ok: false,
      problem: 'PLAN_JSON_INVALID',
      diagnostics: [{ code: 'PLAN_JSON_INVALID', path: '$', message: 'Trailing ```json block is not valid JSON.' }],
    };
  }

  if (!Value.Check(planDocumentV2Schema, parsed)) {
    const diagnostics = formatTypeBoxDiagnostics(planDocumentV2Schema, parsed, maxDiagnostics);
    return { ok: false, ...classifySchemaFailure(parsed, diagnostics) };
  }

  // Layer 3: semantic and cross-reference invariants.
  if (parsed.issueNumber !== expectedIssueNumber) {
    return {
      ok: false,
      problem: 'PLAN_ISSUE_MISMATCH',
      diagnostics: [{
        code: 'PLAN_ISSUE_MISMATCH',
        path: '$.issueNumber',
        message: `Expected issueNumber ${expectedIssueNumber}, got ${parsed.issueNumber}.`,
      }],
    };
  }

  const seenIds = new Set<string>();
  const duplicateIds: ValidationDiagnostic[] = [];
  for (const [index, piece] of parsed.pieces.entries()) {
    if (seenIds.has(piece.id)) {
      duplicateIds.push({ code: 'PLAN_SCHEMA_INVALID', path: `$.pieces[${index}].id`, message: 'Duplicate piece id.' });
    }
    seenIds.add(piece.id);
  }
  if (duplicateIds.length > 0) {
    return { ok: false, problem: 'PLAN_SCHEMA_INVALID', diagnostics: duplicateIds.slice(0, maxDiagnostics) };
  }

  const dependencyErrors: ValidationDiagnostic[] = [];
  for (const [index, piece] of parsed.pieces.entries()) {
    const pieceDeps = new Set<string>();
    for (const [depIndex, dep] of piece.dependsOn.entries()) {
      if (dep === piece.id) {
        dependencyErrors.push({
          code: 'PLAN_DEPENDENCY_INVALID',
          path: `$.pieces[${index}].dependsOn[${depIndex}]`,
          message: 'Piece cannot depend on itself.',
        });
      } else if (!seenIds.has(dep)) {
        dependencyErrors.push({
          code: 'PLAN_DEPENDENCY_INVALID',
          path: `$.pieces[${index}].dependsOn[${depIndex}]`,
          message: 'Dependency references an unknown piece id.',
        });
      } else if (pieceDeps.has(dep)) {
        dependencyErrors.push({
          code: 'PLAN_DEPENDENCY_INVALID',
          path: `$.pieces[${index}].dependsOn[${depIndex}]`,
          message: 'Duplicate dependency in dependsOn.',
        });
      }
      pieceDeps.add(dep);
    }
  }
  if (dependencyErrors.length > 0) {
    return { ok: false, problem: 'PLAN_DEPENDENCY_INVALID', diagnostics: dependencyErrors.slice(0, maxDiagnostics) };
  }

  const settled = new Set<string>();
  for (let pass = 0; pass < parsed.pieces.length; pass += 1) {
    for (const piece of parsed.pieces) {
      if (piece.dependsOn.every((id) => settled.has(id))) settled.add(piece.id);
    }
  }
  if (settled.size < parsed.pieces.length) {
    const cycleErrors = parsed.pieces
      .map((piece, index) => ({ piece, index }))
      .filter(({ piece }) => !settled.has(piece.id))
      .map(({ index }) => ({
        code: 'PLAN_CYCLE',
        path: `$.pieces[${index}].dependsOn`,
        message: 'Piece participates in or depends on a dependency cycle.',
      }));
    return { ok: false, problem: 'PLAN_CYCLE', diagnostics: cycleErrors.slice(0, maxDiagnostics) };
  }

  const targetPathErrors: ValidationDiagnostic[] = [];
  for (const [index, piece] of parsed.pieces.entries()) {
    for (const [pathIndex, targetPath] of piece.targetPaths.entries()) {
      if (isInsidePlanDirectory(targetPath.trim(), planDirectory)) {
        targetPathErrors.push({
          code: 'PLAN_TARGET_PATH_INVALID',
          path: `$.pieces[${index}].targetPaths[${pathIndex}]`,
          message: 'Target path must not point inside the plan directory.',
        });
      }
    }
  }
  if (targetPathErrors.length > 0) {
    return { ok: false, problem: 'PLAN_TARGET_PATH_INVALID', diagnostics: targetPathErrors.slice(0, maxDiagnostics) };
  }

  const plan: PlanV2 = {
    schemaVersion: 2,
    issueNumber: parsed.issueNumber,
    summary: parsed.summary.trim(),
    goal: parsed.goal.trim(),
    nonGoals: parsed.nonGoals.map((item) => item.trim()),
    constraints: parsed.constraints.map((item) => item.trim()),
    risks: parsed.risks.map(({ risk, mitigation }) => ({
      risk: risk.trim(),
      mitigation: mitigation.trim(),
    })),
    pieces: parsed.pieces.map((piece) => ({
      id: piece.id,
      title: piece.title.trim(),
      scope: piece.scope.trim(),
      targetPaths: [...piece.targetPaths],
      acceptanceChecks: piece.acceptanceChecks.map((check) => check.trim()),
      verification: piece.verification.map((step) => step.trim()),
      dependsOn: [...piece.dependsOn],
      visualEvidenceRequired: piece.visualEvidenceRequired,
    })),
  };

  return { ok: true, plan };
}
