import Type, { type Static } from 'typebox';
import Value from 'typebox/value';
import { strictObject } from '../../../../../shared/core/schemas.js';
import {
  renderInstruction,
  type RenderInstructionResult,
  type TransportProfile,
} from '../../instructions/blueprint.js';
import { bindPassFacts, guidance } from '../../instructions/pass-facts.js';
import { conditionalSections as copy, githubSections } from '../../instructions/pass-sections.generated.js';
import {
  planV2Limits,
  type PlanDocumentProblem,
} from '../../instructions/plan-v2.js';
import {
  findingSchema,
  formatTypeBoxDiagnostics,
  instructionTextSchemas,
  neutralizeGitHubText,
  nonBlankString,
  pieceIdSchema,
  repoRelativePathSchema,
  shaSchema,
  type ValidationDiagnostic,
} from '../../instructions/primitives.js';
import { verdictV2Limits } from '../../instructions/verdict-v2.js';
import { runLimits } from '../../types.js';

const bareMention = /@(?!\u200b)/;
const encodedMention = /&(?:#0*64|#x0*40|commat;)/i;
const safeAutolinkUrl = /^https?:\/\/[^\s\x00-\x1f\x7f`"'<>\\@]+$/;
const maxContextItemChars = 1_000;
const maxDiagnosticPathChars = 500;

const identity = (value: string) => value;
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();
const inertOneLine = (text: string) => neutralizeGitHubText(oneLine(text));
const code = (text: string) => {
  const ticks = '`'.repeat(Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length)) + 1);
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
  return `${ticks}${pad}${text}${pad}${ticks}`;
};
const safeCode = (text: string) => code(inertOneLine(text));
const canAutolink = (url: string | null): url is string =>
  url !== null && safeAutolinkUrl.test(url) && !encodedMention.test(url);

function fitPrefix(text: string, maxChars: number, format: (neutralized: string) => string): string {
  const normalized = oneLine(text);
  const full = format(neutralizeGitHubText(normalized));
  if (full.length <= maxChars) return full;
  const codePoints = Array.from(normalized);
  let lo = 0;
  let hi = codePoints.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (format(`${neutralizeGitHubText(codePoints.slice(0, mid).join(''))}…`).length <= maxChars) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return format(`${neutralizeGitHubText(codePoints.slice(0, lo).join(''))}…`);
}

function formatDiagnosticLine(diagnostic: ValidationDiagnostic): string {
  const pathCode = safeCode(diagnostic.path);
  const message = inertOneLine(diagnostic.message);
  const full = `${pathCode}: ${message}`;
  if (full.length <= maxContextItemChars) return full;
  const boundedPath = fitPrefix(diagnostic.path, maxDiagnosticPathChars, code);
  const boundedMessage = fitPrefix(diagnostic.message, maxContextItemChars - boundedPath.length - 2, identity);
  return `${boundedPath}: ${boundedMessage}`;
}

function assertSafeGitHubBody(body: string): void {
  if (bareMention.test(body)) {
    throw new Error('Rendered GitHub instruction contains an unneutralized "@" mention.');
  }
  if (encodedMention.test(body)) {
    throw new Error('Rendered GitHub instruction contains an unneutralized encoded "@" reference.');
  }
  if (body.includes('<!--')) {
    throw new Error('Rendered GitHub instruction contains a raw HTML comment marker "<!--".');
  }
}

/** Transport profile for `@copilot` GitHub pull-request comments (`64 KiB` budget). */
export const githubPrCommentProfile: TransportProfile = {
  id: 'github_pr_comment',
  prefix: '@copilot ',
  maxBytes: 65_536,
  reserveBytes: 256,
  neutralizeText: neutralizeGitHubText,
  assertPostRender(rendered: string) {
    if (!rendered.startsWith('@copilot ')) {
      throw new Error('GitHub PR comment instruction must start with "@copilot ".');
    }
    assertSafeGitHubBody(rendered.slice('@copilot '.length));
  },
};

/** Transport profile for GitHub issue Copilot assignment instructions (`32 KiB` budget). */
export const githubIssueAssignmentProfile: TransportProfile = {
  id: 'github_issue_assignment',
  maxBytes: 32_768,
  reserveBytes: 0,
  neutralizeText: neutralizeGitHubText,
  assertPostRender(rendered: string) {
    assertSafeGitHubBody(rendered);
  },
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
  targetPaths: Type.Optional(Type.Array(repoRelativePathSchema, {
    minItems: planV2Limits.minTargetPaths,
    maxItems: planV2Limits.maxTargetPaths,
  })),
  acceptanceChecks: Type.Array(nonBlankString(planV2Limits.maxAcceptanceCheckChars), {
    minItems: planV2Limits.minAcceptanceChecks,
    maxItems: planV2Limits.maxAcceptanceChecks,
  }),
  verification: Type.Optional(Type.Array(nonBlankString(planV2Limits.maxVerificationChars), {
    minItems: planV2Limits.minVerificationSteps,
    maxItems: planV2Limits.maxVerificationSteps,
  })),
  dependsOn: Type.Array(pieceIdSchema, {
    minItems: 0,
    maxItems: planV2Limits.maxDependsOn,
  }),
  visualEvidenceRequired: Type.Boolean(),
});

const planContextSpecSchema = strictObject({
  summary: nonBlankString(planV2Limits.maxSummaryChars),
  goal: Type.Optional(nonBlankString(planV2Limits.maxGoalChars)),
  nonGoals: Type.Optional(Type.Array(nonBlankString(planV2Limits.maxNonGoalChars), {
    minItems: 0,
    maxItems: planV2Limits.maxNonGoals,
  })),
  constraints: Type.Optional(Type.Array(nonBlankString(planV2Limits.maxConstraintChars), {
    minItems: 0,
    maxItems: planV2Limits.maxConstraints,
  })),
});

const piecePositionSchema = strictObject({
  index: Type.Integer({ minimum: 1 }),
  total: Type.Integer({ minimum: 1 }),
});

const pieceProgressItemSchema = strictObject({
  id: pieceIdSchema,
  title: nonBlankString(planV2Limits.maxPieceTitleChars),
  status: Type.Enum(['completed', 'current', 'upcoming', 'skipped']),
  dependsOn: Type.Array(pieceIdSchema, {
    minItems: 0,
    maxItems: planV2Limits.maxDependsOn,
  }),
});

const failingCheckSchema = strictObject({
  name: nonBlankString(300),
  url: Type.Union([Type.String({ maxLength: 2_000 }), Type.Null()]),
});

const reviewFeedbackItemSchema = strictObject({
  source: Type.Enum(['review_body', 'inline_comment', 'pull_comment']),
  body: Type.String(),
  path: Type.Optional(Type.String({ minLength: 1, maxLength: 300 })),
  line: Type.Optional(Type.Integer({ minimum: 1 })),
});

const previousFailureSchema = strictObject({
  code: nonBlankString(80),
  guidance: instructionTextSchemas.guidance,
});

const plannerAssignmentSpecSchema = strictObject({
  pass: Type.Literal('planner_assignment'),
  issueNumber: issueNumberSchema,
  baseBranch: branchNameSchema,
  visualEvidence: Type.Boolean(),
  customInstructions: optionalTextSchema,
});

const plannerReplanSpecSchema = strictObject({
  pass: Type.Literal('planner_replan'),
  issueNumber: issueNumberSchema,
  baseBranch: branchNameSchema,
  keepDraft: Type.Boolean(),
  visualEvidence: Type.Boolean(),
  customInstructions: optionalTextSchema,
});

const plannerFixSpecSchema = strictObject({
  pass: Type.Literal('planner_fix'),
  issueNumber: issueNumberSchema,
  baseBranch: branchNameSchema,
  keepDraft: Type.Boolean(),
  visualEvidence: Type.Boolean(),
  problem: planDocumentProblemSchema,
  diagnostics: Type.Array(diagnosticSchema, { maxItems: 12 }),
  customInstructions: optionalTextSchema,
});

const plannerReviseSpecSchema = strictObject({
  pass: Type.Literal('planner_revise'),
  issueNumber: issueNumberSchema,
  baseBranch: branchNameSchema,
  keepDraft: Type.Boolean(),
  visualEvidence: Type.Boolean(),
  feedback: Type.String({ minLength: 1, pattern: '\\S' }),
  customInstructions: optionalTextSchema,
});

const implementPieceSpecSchema = strictObject({
  pass: Type.Literal('implement_piece'),
  issueNumber: issueNumberSchema,
  baseBranch: branchNameSchema,
  keepDraft: Type.Boolean(),
  visualEvidence: Type.Boolean(),
  piece: planPieceSpecSchema,
  planContext: planContextSpecSchema,
  piecePosition: piecePositionSchema,
  pieceProgress: Type.Array(pieceProgressItemSchema, {
    minItems: 1,
    maxItems: runLimits.maxPieces,
  }),
  retryGuidance: optionalTextSchema,
  customInstructions: optionalTextSchema,
});

const reviewPieceSpecSchema = strictObject({
  pass: Type.Literal('review_piece'),
  issueNumber: issueNumberSchema,
  baseBranch: branchNameSchema,
  headSha: shaSchema,
  reviewPath: repoRelativePathSchema,
  previousReviewPath: Type.Optional(Type.Union([repoRelativePathSchema, Type.Null()])),
  round: Type.Integer({ minimum: 1 }),
  fixRoundsUsed: Type.Integer({ minimum: 0 }),
  maxFixRounds: Type.Integer({ minimum: 1 }),
  keepDraft: Type.Boolean(),
  visualEvidence: Type.Boolean(),
  piece: planPieceSpecSchema,
  planContext: planContextSpecSchema,
  piecePosition: piecePositionSchema,
  pieceProgress: Type.Array(pieceProgressItemSchema, {
    minItems: 1,
    maxItems: runLimits.maxPieces,
  }),
  customInstructions: optionalTextSchema,
});

const fixPieceSpecSchema = strictObject({
  pass: Type.Literal('fix_piece'),
  issueNumber: issueNumberSchema,
  baseBranch: branchNameSchema,
  keepDraft: Type.Boolean(),
  visualEvidence: Type.Boolean(),
  reviewPath: repoRelativePathSchema,
  round: Type.Integer({ minimum: 1 }),
  piece: planPieceSpecSchema,
  planContext: planContextSpecSchema,
  findings: Type.Array(findingSchema, { maxItems: verdictV2Limits.maxFindings }),
  failingChecks: Type.Array(failingCheckSchema),
  reviewFeedback: Type.Optional(Type.Array(reviewFeedbackItemSchema)),
  retryGuidance: optionalTextSchema,
  customInstructions: optionalTextSchema,
});

const resolveConflictsSpecSchema = strictObject({
  pass: Type.Literal('resolve_conflicts'),
  baseRef: branchNameSchema,
  baseSha: shaSchema,
  headSha: shaSchema,
  planDirectory: repoRelativePathSchema,
  keepDraft: Type.Boolean(),
  attempt: Type.Integer({ minimum: 1 }),
  maxAttempts: Type.Integer({ minimum: 1 }),
  approvedIntent: optionalTextSchema,
  previousFailure: Type.Optional(Type.Union([previousFailureSchema, Type.Null()])),
  guidance: optionalTextSchema,
  customInstructions: optionalTextSchema,
});

const fixVisualEvidenceSpecSchema = strictObject({
  pass: Type.Literal('fix_visual_evidence'),
  pullNumber: issueNumberSchema,
  baseBranch: branchNameSchema,
  planDirectory: repoRelativePathSchema,
  keepDraft: Type.Boolean(),
  problem: nonBlankString(1_000),
  customInstructions: optionalTextSchema,
});

const passSchemas = {
  planner_assignment: plannerAssignmentSpecSchema,
  planner_replan: plannerReplanSpecSchema,
  planner_fix: plannerFixSpecSchema,
  planner_revise: plannerReviseSpecSchema,
  implement_piece: implementPieceSpecSchema,
  review_piece: reviewPieceSpecSchema,
  fix_piece: fixPieceSpecSchema,
  resolve_conflicts: resolveConflictsSpecSchema,
  fix_visual_evidence: fixVisualEvidenceSpecSchema,
} as const;

/** Discriminated TypeBox union validating every GitHub-managed instruction spec. */
export const GitHubInstructionSpecSchema = Type.Union([
  plannerAssignmentSpecSchema,
  plannerReplanSpecSchema,
  plannerFixSpecSchema,
  plannerReviseSpecSchema,
  implementPieceSpecSchema,
  reviewPieceSpecSchema,
  fixPieceSpecSchema,
  resolveConflictsSpecSchema,
  fixVisualEvidenceSpecSchema,
]);

export type GitHubInstructionSpec = Static<typeof GitHubInstructionSpecSchema>;

/** Returns targeted remediation guidance for a prior conflict-stage failure `problemCode`. */
export function conflictFailureGuidance(problemCode: string | null): { code: string; guidance: string } | null {
  if (problemCode === null) return null;
  const key = `delivery/github/${problemCode.toLowerCase()}`;
  const sections: Readonly<Record<string, string>> = copy;
  const text = sections[key];
  return text && problemCode === problemCode.toUpperCase() ? { code: problemCode, guidance: text } : null;
}

/** Validates `spec` and renders a mention-safe instruction for GitHub-managed passes. */
export function renderGitHubInstruction(spec: GitHubInstructionSpec): RenderInstructionResult {
  if (!Value.Check(GitHubInstructionSpecSchema, spec)) {
    const raw: unknown = spec;
    const pass = typeof raw === 'object' && raw !== null && 'pass' in raw && typeof raw.pass === 'string'
      ? raw.pass
      : null;
    const schema = pass !== null && Object.hasOwn(passSchemas, pass)
      ? passSchemas[pass as keyof typeof passSchemas]
      : GitHubInstructionSpecSchema;
    const diagnostics = formatTypeBoxDiagnostics(schema, raw);
    const details = diagnostics.map((item) => `${item.path}: ${item.message}`).join('; ');
    throw new Error(`Invalid GitHub instruction spec: ${details}`);
  }
  const brief = bindPassFacts(spec, githubSections[spec.pass], {
    safeCode, oneLine: inertOneLine, formatDiagnosticLine, canAutolink,
    visual: { required: copy['delivery/pr-evidence'], unexpected: copy['delivery/pr-unexpected'] },
  });
  if (spec.pass === 'planner_assignment') {
    brief.context.push({ label: 'Closing reference', value: `Closes #${spec.issueNumber}` });
    return renderInstruction(brief, githubIssueAssignmentProfile);
  }
  if (spec.keepDraft) brief.opening.push(copy['delivery/keep-draft']);
  if (spec.pass === 'resolve_conflicts') {
    if (spec.previousFailure) {
      brief.context.push({
        label: 'Previous attempt failed',
        value: `${safeCode(spec.previousFailure.code)}: ${inertOneLine(spec.previousFailure.guidance)}`,
      });
    }
    if (spec.guidance?.trim()) {
      brief.untrusted.push(guidance('owner-guidance', copy['shared/retry'], spec.guidance.trim(), 2));
    }
  }
  return renderInstruction(brief, githubPrCommentProfile);
}
