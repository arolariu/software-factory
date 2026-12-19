import { expect, it } from 'vitest';
import { documentPaths, reviewPath } from '../runtimes/github-managed/documents.js';
import { planContract, reviewContract } from './document-contracts.js';
import { validatePlanDocuments } from './plan-v2.js';
import { validateReviewDocument } from './verdict-v2.js';

const exampleBlock = (json: unknown) => `\`\`\`json\n${JSON.stringify(json, null, 2)}\n\`\`\``;

it('binds the plan example to the assigned issue and document directory', () => {
  const paths = documentPaths(42);
  const contract = planContract(42, paths);
  const input = {
    planDirectory: paths.directory,
    expectedIssueNumber: 42,
    planText: [
      '## Problem', 'P', '## Goals', 'G', '## Non-goals', 'N', '## Approach', 'A',
      '```mermaid\ngraph LR\n  A-->B\n```', '## Risks', 'R', '## Pieces', 'P', exampleBlock(contract.exampleJson),
    ].join('\n\n'),
    adrText: '## Context\nC\n## Decision\nD\n## Alternatives\nA\n## Consequences\nC',
  };
  expect(validatePlanDocuments(input).ok).toBe(true);
  expect(validatePlanDocuments({ ...input, expectedIssueNumber: 43 })).toMatchObject({
    ok: false, problem: 'PLAN_ISSUE_MISMATCH',
  });
});

it.each([1, 8])('binds the example to the reviewed head and %i criteria', (acceptanceCheckCount) => {
  const expected = { pieceId: 'stream-rows', round: 2, headSha: 'a'.repeat(40), acceptanceCheckCount };
  const contract = reviewContract(expected, `\`${reviewPath(42, expected.pieceId, expected.round)}\``);
  const text = `## Review\n\nVerified evidence.\n\n${exampleBlock(contract.exampleJson)}`;
  expect(validateReviewDocument({ text, expected }).ok).toBe(true);
  expect(validateReviewDocument({ text, expected: { ...expected, headSha: 'b'.repeat(40) } })).toMatchObject({
    ok: false, problem: 'VERDICT_PROVENANCE_MISMATCH',
  });
});
