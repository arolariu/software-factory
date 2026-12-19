import Type, { type Static } from 'typebox';
import { strictObject } from '../../../../../../shared/core/schemas.js';
import type { TransportProfile } from '../../../instructions/blueprint.js';
import {
  planV2Limits,
  type PlanDocumentProblem,
} from '../../../instructions/plan-v2.js';
import {
  findingSchema,
  nonBlankString,
  pieceIdSchema,
  repoRelativePathSchema,
  shaSchema,
  type ValidationDiagnostic,
} from '../../../instructions/primitives.js';
import { verdictV2Limits } from '../../../instructions/verdict-v2.js';
import { runLimits, type Finding } from '../../../types.js';

const SAFE_AUTOLINK_URL = /^https?:\/\/[^\s\x00-\x1f\x7f`"'<>\\]+$/;
/** Maximum requester comments included in initial planner context (`20`). */
export const MAX_REQUESTER_COMMENTS = 20;

/** Collapses whitespace in `text` into a single trimmed line. */
export const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();
/** Wraps `text` in a Markdown inline code span using a collision-safe backtick fence. */
export const code = (text: string): string => {
  const ticks = '`'.repeat(Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length)) + 1);
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
  return `${ticks}${pad}${text}${pad}${ticks}`;
};
/** Formats `text` as a single-line collision-safe Markdown inline code span. */
export const safeCode = (text: string): string => code(oneLine(text));
/** Returns `true` when `url` is safe to embed as a Markdown autolink. */
export const canAutolink = (url: string | null): url is string =>
  url !== null && SAFE_AUTOLINK_URL.test(url);

/** Formats a `ValidationDiagnostic` as a single-line Markdown bullet item. */
export function formatDiagnosticLine(diagnostic: ValidationDiagnostic): string {
  return `${safeCode(diagnostic.path)}: ${oneLine(diagnostic.message)}`;
}

/** Transport profile for direct local Copilot SDK prompts (`256 KiB` budget, `1 KiB` reserve). */
export const localSdkProfile: TransportProfile = {
  id: 'factory_local_sdk',
  prefix: '',
  maxBytes: 262_144,
  reserveBytes: 1_024,
  neutralizeText: (value) => value,
};

const optionalTextSchema = Type.Optional(Type.Union([Type.String(), Type.Null()]));
const issueNumberSchema = Type.Integer({ minimum: 1 });
const branchNameSchema = nonBlankString(256);

const planDocumentProblems: Record<PlanDocumentProblem, true> = {
  PLAN_FILE_MISSING: true,
  ADR_FILE_MISSING: true,
  PLAN_SECTIONS_MISSING: true,
  ADR_SECTIONS_MISSING: true,
  MERMAID_DIAGRAM_MISSING: true,
  NO_PLAN_BLOCK: true,
  PLAN_TOO_LARGE: true,
  PLAN_JSON_INVALID: true,
  PLAN_SCHEMA_INVALID: true,
  PLAN_PIECE_COUNT: true,
  PLAN_DEPENDENCY_INVALID: true,
  PLAN_CYCLE: true,
  SUMMARY_MISSING: true,
  SUMMARY_TOO_LONG: true,
  PLAN_ISSUE_MISMATCH: true,
  PLAN_TARGET_PATH_INVALID: true,
};

const planDocumentProblemSchema = Type.Enum(Object.keys(planDocumentProblems) as PlanDocumentProblem[]);
const diagnosticSchema = strictObject({
  code: nonBlankString(80),
  path: nonBlankString(300),
  message: nonBlankString(240),
});
const planPieceSpecSchema = strictObject({
  id: pieceIdSchema,
  title: nonBlankString(planV2Limits.maxPieceTitleChars),
  scope: nonBlankString(planV2Limits.maxPieceScopeChars),
  targetPaths: Type.Optional(
    Type.Array(repoRelativePathSchema, {
      minItems: planV2Limits.minTargetPaths,
      maxItems: planV2Limits.maxTargetPaths,
    }),
  ),
  acceptanceChecks: Type.Array(nonBlankString(planV2Limits.maxAcceptanceCheckChars), {
    minItems: planV2Limits.minAcceptanceChecks,
    maxItems: planV2Limits.maxAcceptanceChecks,
  }),
  verification: Type.Optional(
    Type.Array(nonBlankString(planV2Limits.maxVerificationChars), {
      minItems: planV2Limits.minVerificationSteps,
      maxItems: planV2Limits.maxVerificationSteps,
    }),
  ),
  dependsOn: Type.Array(pieceIdSchema, { minItems: 0, maxItems: planV2Limits.maxDependsOn }),
  visualEvidenceRequired: Type.Boolean(),
});
const planContextSpecSchema = strictObject({
  summary: nonBlankString(planV2Limits.maxSummaryChars),
  goal: Type.Optional(nonBlankString(planV2Limits.maxGoalChars)),
  nonGoals: Type.Optional(
    Type.Array(nonBlankString(planV2Limits.maxNonGoalChars), {
      minItems: 0,
      maxItems: planV2Limits.maxNonGoals,
    }),
  ),
  constraints: Type.Optional(
    Type.Array(nonBlankString(planV2Limits.maxConstraintChars), {
      minItems: 0,
      maxItems: planV2Limits.maxConstraints,
    }),
  ),
});
const piecePositionSchema = strictObject({
  index: Type.Integer({ minimum: 1 }),
  total: Type.Integer({ minimum: 1 }),
});
const pieceProgressItemSchema = strictObject({
  id: pieceIdSchema,
  title: nonBlankString(planV2Limits.maxPieceTitleChars),
  status: Type.Enum(['completed', 'current', 'upcoming', 'skipped']),
  dependsOn: Type.Array(pieceIdSchema, { minItems: 0, maxItems: planV2Limits.maxDependsOn }),
});
const failingCheckSchema = strictObject({
  name: nonBlankString(300),
  url: Type.Union([Type.String({ maxLength: 2_000 }), Type.Null()]),
});
const optionalWorkspacePathSchema = Type.Optional(Type.Union([nonBlankString(1_000), Type.Null()]));
const bundledScriptSchema = strictObject({
  name: nonBlankString(120),
  path: nonBlankString(800),
});
const optionalBundledScriptsSchema = Type.Optional(Type.Array(bundledScriptSchema, { maxItems: 16 }));

const plannerInitialSpecSchema = strictObject({
  pass: Type.Literal('planner_initial'),
  issueNumber: issueNumberSchema,
  baseBranch: branchNameSchema,
  repository: nonBlankString(256),
  workspacePath: optionalWorkspacePathSchema,
  bundledScripts: optionalBundledScriptsSchema,
  issue: strictObject({
    title: nonBlankString(1_000),
    body: Type.String(),
    labels: Type.Optional(Type.Array(Type.String())),
  }),
  requesterComments: Type.Array(Type.String()),
  visualEvidence: Type.Boolean(),
  retryGuidance: optionalTextSchema,
  customInstructions: optionalTextSchema,
});
const plannerReviseSpecSchema = strictObject({
  pass: Type.Literal('planner_revise'),
  issueNumber: issueNumberSchema,
  baseBranch: branchNameSchema,
  workspacePath: optionalWorkspacePathSchema,
  bundledScripts: optionalBundledScriptsSchema,
  feedback: Type.String({ minLength: 1, pattern: '\\S' }),
  visualEvidence: Type.Boolean(),
  customInstructions: optionalTextSchema,
});
const plannerFixSpecSchema = strictObject({
  pass: Type.Literal('planner_fix'),
  issueNumber: issueNumberSchema,
  baseBranch: branchNameSchema,
  workspacePath: optionalWorkspacePathSchema,
  bundledScripts: optionalBundledScriptsSchema,
  problem: planDocumentProblemSchema,
  diagnostics: Type.Array(diagnosticSchema, { maxItems: 12 }),
  visualEvidence: Type.Boolean(),
  customInstructions: optionalTextSchema,
});
const plannerReplanSpecSchema = strictObject({
  pass: Type.Literal('planner_replan'),
  issueNumber: issueNumberSchema,
  baseBranch: branchNameSchema,
  workspacePath: optionalWorkspacePathSchema,
  bundledScripts: optionalBundledScriptsSchema,
  visualEvidence: Type.Boolean(),
  customInstructions: optionalTextSchema,
});
const implementPieceSpecSchema = strictObject({
  pass: Type.Literal('implement_piece'),
  issueNumber: issueNumberSchema,
  baseBranch: branchNameSchema,
  startSha: Type.Optional(shaSchema),
  workspacePath: optionalWorkspacePathSchema,
  bundledScripts: optionalBundledScriptsSchema,
  visualEvidence: Type.Boolean(),
  piece: planPieceSpecSchema,
  planContext: planContextSpecSchema,
  piecePosition: piecePositionSchema,
  pieceProgress: Type.Array(pieceProgressItemSchema, { minItems: 1, maxItems: runLimits.maxPieces }),
  retryGuidance: optionalTextSchema,
  customInstructions: optionalTextSchema,
});
const reviewPieceSpecSchema = strictObject({
  pass: Type.Literal('review_piece'),
  issueNumber: issueNumberSchema,
  baseBranch: branchNameSchema,
  workspacePath: optionalWorkspacePathSchema,
  bundledScripts: optionalBundledScriptsSchema,
  headSha: shaSchema,
  reviewPath: repoRelativePathSchema,
  previousReviewPath: Type.Optional(Type.Union([repoRelativePathSchema, Type.Null()])),
  round: Type.Integer({ minimum: 1 }),
  fixRoundsUsed: Type.Integer({ minimum: 0 }),
  maxFixRounds: Type.Integer({ minimum: 1 }),
  visualEvidence: Type.Boolean(),
  piece: planPieceSpecSchema,
  planContext: planContextSpecSchema,
  piecePosition: piecePositionSchema,
  pieceProgress: Type.Array(pieceProgressItemSchema, { minItems: 1, maxItems: runLimits.maxPieces }),
  retryGuidance: optionalTextSchema,
  customInstructions: optionalTextSchema,
});
const fixPieceSpecSchema = strictObject({
  pass: Type.Literal('fix_piece'),
  issueNumber: issueNumberSchema,
  baseBranch: branchNameSchema,
  startSha: Type.Optional(shaSchema),
  workspacePath: optionalWorkspacePathSchema,
  bundledScripts: optionalBundledScriptsSchema,
  reviewPath: repoRelativePathSchema,
  round: Type.Integer({ minimum: 1 }),
  visualEvidence: Type.Boolean(),
  piece: planPieceSpecSchema,
  planContext: planContextSpecSchema,
  findings: Type.Array(findingSchema, { maxItems: verdictV2Limits.maxFindings }),
  failingChecks: Type.Array(failingCheckSchema),
  retryGuidance: optionalTextSchema,
  customInstructions: optionalTextSchema,
});
const resolveConflictsSpecSchema = strictObject({
  pass: Type.Literal('resolve_conflicts'),
  pullNumber: issueNumberSchema,
  baseBranch: branchNameSchema,
  workspacePath: optionalWorkspacePathSchema,
  bundledScripts: optionalBundledScriptsSchema,
  planDirectory: repoRelativePathSchema,
  baseSha: shaSchema,
  headSha: shaSchema,
  conflictedFiles: Type.Array(repoRelativePathSchema),
  attempt: Type.Integer({ minimum: 1 }),
  maxAttempts: Type.Integer({ minimum: 1 }),
  approvedIntent: optionalTextSchema,
  failureGuidance: optionalTextSchema,
  ownerGuidance: optionalTextSchema,
  customInstructions: optionalTextSchema,
});
const fixVisualEvidenceSpecSchema = strictObject({
  pass: Type.Literal('fix_visual_evidence'),
  pullNumber: issueNumberSchema,
  baseBranch: branchNameSchema,
  workspacePath: optionalWorkspacePathSchema,
  bundledScripts: optionalBundledScriptsSchema,
  planDirectory: repoRelativePathSchema,
  problem: nonBlankString(1_000),
  retryGuidance: optionalTextSchema,
  customInstructions: optionalTextSchema,
});

/** Per-pass TypeBox schemas used to produce targeted validation diagnostics. */
export const passSchemas = {
  planner_initial: plannerInitialSpecSchema,
  planner_revise: plannerReviseSpecSchema,
  planner_fix: plannerFixSpecSchema,
  planner_replan: plannerReplanSpecSchema,
  implement_piece: implementPieceSpecSchema,
  review_piece: reviewPieceSpecSchema,
  fix_piece: fixPieceSpecSchema,
  resolve_conflicts: resolveConflictsSpecSchema,
  fix_visual_evidence: fixVisualEvidenceSpecSchema,
} as const;

/** Discriminated TypeBox union validating every factory-managed/BYOC local instruction spec. */
export const LocalInstructionSpecSchema = Type.Union([
  plannerInitialSpecSchema,
  plannerReviseSpecSchema,
  plannerFixSpecSchema,
  plannerReplanSpecSchema,
  implementPieceSpecSchema,
  reviewPieceSpecSchema,
  fixPieceSpecSchema,
  resolveConflictsSpecSchema,
  fixVisualEvidenceSpecSchema,
]);

export interface LocalPlanPieceSpec {
  id: string;
  title: string;
  scope: string;
  targetPaths?: readonly string[] | undefined;
  acceptanceChecks: readonly string[];
  verification?: readonly string[] | undefined;
  dependsOn: readonly string[];
  visualEvidenceRequired: boolean;
}
export interface LocalPlanContextSpec {
  summary: string;
  goal?: string | undefined;
  nonGoals?: readonly string[] | undefined;
  constraints?: readonly string[] | undefined;
}
export interface LocalPiecePosition {
  index: number;
  total: number;
}
export interface LocalPieceProgressItem {
  id: string;
  title: string;
  status: 'completed' | 'current' | 'upcoming' | 'skipped';
  dependsOn: readonly string[];
}
export interface LocalFailingCheck {
  name: string;
  url: string | null;
}

export type LocalInstructionSpec = (
  | {
      pass: 'planner_initial'; issueNumber: number; baseBranch: string; repository: string;
      issue: { title: string; body: string; labels?: readonly string[] | undefined };
      requesterComments: readonly string[]; visualEvidence: boolean;
      retryGuidance?: string | null | undefined; customInstructions?: string | null | undefined;
    }
  | {
      pass: 'planner_revise'; issueNumber: number; baseBranch: string; feedback: string;
      visualEvidence: boolean; customInstructions?: string | null | undefined;
    }
  | {
      pass: 'planner_fix'; issueNumber: number; baseBranch: string; problem: PlanDocumentProblem;
      diagnostics: readonly ValidationDiagnostic[]; visualEvidence: boolean;
      customInstructions?: string | null | undefined;
    }
  | {
      pass: 'planner_replan'; issueNumber: number; baseBranch: string; visualEvidence: boolean;
      customInstructions?: string | null | undefined;
    }
  | {
      pass: 'implement_piece'; issueNumber: number; baseBranch: string; startSha?: string; visualEvidence: boolean;
      piece: LocalPlanPieceSpec; planContext: LocalPlanContextSpec; piecePosition: LocalPiecePosition;
      pieceProgress: readonly LocalPieceProgressItem[];
      retryGuidance?: string | null | undefined; customInstructions?: string | null | undefined;
    }
  | {
      pass: 'review_piece'; issueNumber: number; baseBranch: string; headSha: string;
      reviewPath: string; previousReviewPath?: string | null | undefined; round: number;
      fixRoundsUsed: number; maxFixRounds: number; visualEvidence: boolean;
      piece: LocalPlanPieceSpec; planContext: LocalPlanContextSpec; piecePosition: LocalPiecePosition;
      pieceProgress: readonly LocalPieceProgressItem[];
      retryGuidance?: string | null | undefined; customInstructions?: string | null | undefined;
    }
  | {
      pass: 'fix_piece'; issueNumber: number; baseBranch: string; startSha?: string; reviewPath: string; round: number;
      visualEvidence: boolean; piece: LocalPlanPieceSpec; planContext: LocalPlanContextSpec;
      findings: readonly Finding[]; failingChecks: readonly LocalFailingCheck[];
      retryGuidance?: string | null | undefined; customInstructions?: string | null | undefined;
    }
  | {
      pass: 'resolve_conflicts'; pullNumber: number; baseBranch: string; planDirectory: string;
      baseSha: string; headSha: string; conflictedFiles: readonly string[]; attempt: number; maxAttempts: number;
      approvedIntent?: string | null | undefined;
      failureGuidance?: string | null | undefined; ownerGuidance?: string | null | undefined;
      customInstructions?: string | null | undefined;
    }
  | {
      pass: 'fix_visual_evidence'; pullNumber: number; baseBranch: string; planDirectory: string;
      problem: string; retryGuidance?: string | null | undefined; customInstructions?: string | null | undefined;
    }
) & {
  workspacePath?: string | null | undefined;
  bundledScripts?: readonly { name: string; path: string }[] | undefined;
};

type _AssertSchemaMatchesSpec = Static<typeof LocalInstructionSpecSchema> extends LocalInstructionSpec
  ? true
  : never;
const _assertSchemaMatchesSpec: _AssertSchemaMatchesSpec = true;
void _assertSchemaMatchesSpec;
