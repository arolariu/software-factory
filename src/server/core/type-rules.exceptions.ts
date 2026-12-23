import type { TypeRuleException } from './type-rules.js';

/** Violations of the type rules that are accepted for a stated reason. */
export const TYPE_RULE_EXCEPTIONS: readonly TypeRuleException[] = [
  {
    rule: 'duplicate-shape',
    subject: 'CreatePublishedDraftIssueInput = DraftedIssueDto',
    files: ['src/server/slices/jobs/draft-publisher.ts', 'src/shared/slices/issues/schemas.ts'],
    reason: 'One is a request to create an issue; the other is a generated draft.',
  },
];
