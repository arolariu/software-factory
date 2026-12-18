import type { InstructionBlueprint } from './blueprint.js';
import { adrRequiredHeadingGroups, planRequiredHeadings, planV2Example, planV2Limits } from './plan-v2.js';
import { maxRepoRelativePathChars, pieceIdPattern } from './primitives.js';
import { verdictV2Example, verdictV2Limits, type ExpectedReview } from './verdict-v2.js';

type OutputContract = NonNullable<InstructionBlueprint['outputContract']>;
const heading = (name: string) => `\`## ${name.charAt(0).toUpperCase()}${name.slice(1)}\``;
const count = (value: number) => value.toLocaleString('en-US');

/** Workspace-only staging area, never part of a published branch diff. */
export const visualEvidenceStagingDir = '.software-factory/visual-evidence';

export function documentPaths(issueNumber: number): { directory: string; plan: string; adr: string } {
  const directory = `docs/plans/issue-${issueNumber}`;
  return { directory, plan: `${directory}/plan.md`, adr: `${directory}/adr.md` };
}

/** Returns the canonical repository path for piece `pieceId` review round `round`. */
export function reviewPath(issueNumber: number, pieceId: string, round: number): string {
  return `${documentPaths(issueNumber).directory}/reviews/piece-${pieceId}-round-${round}.md`;
}

export function planContract(
  issueNumber: number,
  paths: { plan: string; adr: string; directory: string },
): OutputContract {
  const p = planV2Limits;
  return {
    rules: [
      `\`${paths.plan}\` level-2 headings outside code fences: ${planRequiredHeadings.map(heading).join(', ')}.`,
      `\`${paths.adr}\` level-2 headings outside code fences: ${adrRequiredHeadingGroups.map((group) => group.map(heading).join(' or ')).join(', ')}.`,
      `Final plan JSON: at most ${count(p.maxBlockBytes)} UTF-8 bytes, no extra keys.`,
      `Top-level keys: \`schemaVersion\` (literal \`2\`), \`issueNumber\` (literal \`${issueNumber}\`), ` +
        `\`summary\` (1..${count(p.maxSummaryChars)} chars), \`goal\` (1..${count(p.maxGoalChars)} chars), ` +
        `\`nonGoals\` (${p.minNonGoals}..${p.maxNonGoals} items, each 1..${p.maxNonGoalChars} chars), ` +
        `\`constraints\` (0..${p.maxConstraints} items, each 1..${p.maxConstraintChars} chars), ` +
        `\`risks\` (${p.minRisks}..${p.maxRisks} objects: \`risk\` 1..${p.maxRiskChars} chars, \`mitigation\` 1..${p.maxMitigationChars} chars), ` +
        `\`pieces\` (${p.minPieces}..${p.maxPieces} items).`,
      `Piece keys: \`id\` (\`${pieceIdPattern}\`, unique), \`title\` (1..${p.maxPieceTitleChars} chars), ` +
        `\`scope\` (1..${count(p.maxPieceScopeChars)} chars), ` +
        `\`targetPaths\` (${p.minTargetPaths}..${p.maxTargetPaths} safe repo-relative paths outside \`${paths.directory}/\`, each 1..${maxRepoRelativePathChars} chars), ` +
        `\`acceptanceChecks\` (${p.minAcceptanceChecks}..${p.maxAcceptanceChecks} items, each 1..${p.maxAcceptanceCheckChars} chars), ` +
        `\`verification\` (${p.minVerificationSteps}..${p.maxVerificationSteps} concrete test/check steps, each 1..${p.maxVerificationChars} chars), ` +
        `\`dependsOn\` (0..${p.maxDependsOn} unique sibling IDs, no cycles), \`visualEvidenceRequired\` (boolean).`,
    ],
    exampleLabel: `Example trailing JSON block for \`${paths.plan}\`:`,
    exampleJson: planV2Example(issueNumber),
  };
}

export function reviewContract(expected: ExpectedReview, formattedReviewPath: string): OutputContract {
  const v = verdictV2Limits;
  const { pieceId, round, headSha, acceptanceCheckCount } = expected;
  return {
    rules: [
      `Final verdict JSON in ${formattedReviewPath}: at most ${count(v.maxBlockBytes)} UTF-8 bytes, no extra keys.`,
      `Required top-level keys: \`schemaVersion\` (literal \`2\`), \`pieceId\` (literal \`"${pieceId}"\`), ` +
        `\`round\` (literal \`${round}\`), \`headSha\` (literal \`"${headSha}"\`), \`verdict\` (\`"approve"\` or \`"changes_requested"\`), ` +
        `\`criteriaChecks\` (exact 1:1 coverage of indices \`1..${acceptanceCheckCount}\`, each \`{ index, status: "pass" | "fail", evidence }\` ` +
        `with \`evidence\` 1..${v.maxEvidenceChars} chars), and \`findings\` (0..${v.maxFindings} objects).`,
      `Finding keys: \`severity\` (\`"high"\`, \`"medium"\`, or \`"low"\`), optional \`criterionIndex\` (\`1..${acceptanceCheckCount}\`), ` +
        `\`path\` (safe repo-relative path, 1..${v.maxPathChars} chars), optional \`line\` (integer >= 1), ` +
        `\`summary\` (1..${count(v.maxSummaryChars)} chars), and \`suggestion\` (1..${count(v.maxSuggestionChars)} chars).`,
    ],
    exampleLabel: `Example trailing JSON block for ${formattedReviewPath}:`,
    exampleJson: verdictV2Example(expected),
  };
}
