import { expect, it } from 'vitest';
import { documentPaths, planContract, reviewContract, reviewPath } from './document-contracts.js';
import { planDocumentV2Schema, planV2Example, validatePlanDocuments } from './plan-v2.js';
import { reviewVerdictV2Schema, validateReviewDocument, verdictV2Example } from './verdict-v2.js';

const exampleBlock = (json: unknown) => `\`\`\`json\n${JSON.stringify(json, null, 2)}\n\`\`\``;

it('describes the complete plan schema and required headings without supplying a plan', () => {
  const paths = documentPaths(42);
  const contract = planContract(42, paths);
  const guide = contract.rules.join('\n');
  const { pieces, risks } = planDocumentV2Schema.properties;
  for (const schema of [planDocumentV2Schema, pieces.items, risks.items]) {
    for (const key of Object.keys(schema.properties)) expect(guide.includes(`\`${key}\``), key).toBe(true);
  }
  for (const heading of [
    'Problem', 'Goals', 'Non-goals', 'Approach', 'Risks', 'Pieces',
    'Context', 'Decision', 'Alternatives', 'Alternatives considered', 'Consequences',
  ]) expect(guide.includes(`## ${heading}\``), heading).toBe(true);
  expect(guide.includes('`issueNumber` (literal `42`)')).toBe(true);
  expect(guide.includes('32,768 UTF-8 bytes') && guide.includes(paths.directory)).toBe(true);
  expect('exampleJson' in contract).toBe(false);
});

it('validates the offline plan fixture only for its assigned issue', () => {
  const input = {
    planDirectory: documentPaths(42).directory,
    expectedIssueNumber: 42,
    planText: [
      '## Problem', 'P', '## Goals', 'G', '## Non-goals', 'N', '## Approach', 'A',
      '```mermaid\ngraph LR\n  A-->B\n```', '## Risks', 'R', '## Pieces', 'P', exampleBlock(planV2Example(42)),
    ].join('\n\n'),
    adrText: '## Context\nC\n## Decision\nD\n## Alternatives\nA\n## Consequences\nC',
  };
  expect(validatePlanDocuments(input).ok).toBe(true);
  expect(validatePlanDocuments({ ...input, expectedIssueNumber: 43 })).toMatchObject({
    ok: false, problem: 'PLAN_ISSUE_MISMATCH',
  });
});

it.each([1, 8])('binds the verdict guide to the reviewed head and %i criteria without a verdict', (acceptanceCheckCount) => {
  const expected = { pieceId: 'stream-rows', round: 2, headSha: 'a'.repeat(40), acceptanceCheckCount };
  const path = reviewPath(42, expected.pieceId, expected.round);
  const contract = reviewContract(expected, `\`${path}\``);
  const guide = contract.rules.join('\n');
  const { criteriaChecks, findings } = reviewVerdictV2Schema.properties;
  for (const schema of [reviewVerdictV2Schema, criteriaChecks.items, findings.items]) {
    for (const key of Object.keys(schema.properties)) expect(new RegExp(`\\b${key}\\b`).test(guide), key).toBe(true);
  }
  expect(guide.includes('`pieceId` (literal `"stream-rows"`)') && guide.includes('`round` (literal `2`)')).toBe(true);
  expect(guide.includes(`\`headSha\` (literal \`"${expected.headSha}"\`)`)).toBe(true);
  expect(guide.includes(`1..${acceptanceCheckCount}\``) && guide.includes(path)).toBe(true);
  expect(guide.includes('32,768 UTF-8 bytes') && guide.includes('no extra keys')).toBe(true);
  expect('exampleJson' in contract).toBe(false);
});

it.each([1, 8])('validates the offline verdict for %i checks and rejects a different head', (acceptanceCheckCount) => {
  const expected = { pieceId: 'stream-rows', round: 2, headSha: 'a'.repeat(40), acceptanceCheckCount };
  const text = `## Review\n\nVerified evidence.\n\n${exampleBlock(verdictV2Example(expected))}`;
  expect(validateReviewDocument({ text, expected }).ok).toBe(true);
  expect(validateReviewDocument({ text, expected: { ...expected, headSha: 'b'.repeat(40) } })).toMatchObject({
    ok: false, problem: 'VERDICT_PROVENANCE_MISMATCH',
  });
});
