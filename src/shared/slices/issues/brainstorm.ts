import Type, { type Static } from 'typebox';
import { at, availability, cursorSchema, id, nullable, reasonCodeSchema, strictObject, urlSchema } from '../../core/schemas.js';
import { CopilotTokenPricing } from '../identity/schemas.js';
import { localIssueLink } from '../repo-connectors/local-git.js';
import {
  BRAINSTORM_CORRECTIONS, BRAINSTORM_EXPLANATION_LIMIT, BRAINSTORM_MAX_AGENTS, BRAINSTORM_MIN_AGENTS, BRAINSTORM_PAGE_SIZE, BRAINSTORM_ROUNDS,
  ISSUE_DRAFT_BODY_MAX_LENGTH, ISSUE_DRAFT_PROMPT_MAX_LENGTH, ISSUE_TITLE_MAX_LENGTH,
} from './constants.js';
import { DraftedIssueResponse, DraftIssueRequest } from './schemas.js';

const count = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const positive = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const peer = Type.Integer({ minimum: 1, maximum: BRAINSTORM_MAX_AGENTS });
const nonblank = (maxLength: number) => Type.String({ maxLength, pattern: '\\S' });
const text = nonblank(ISSUE_DRAFT_PROMPT_MAX_LENGTH);
const explanation = nonblank(BRAINSTORM_EXPLANATION_LIMIT);
const model = nonblank(128);
const effort = nonblank(32);
const recoveryAction = Type.Enum(['retry', 'review_saved']);
const stage = Type.Enum(['propose', 'verdict', 'draft']);
export type BrainstormStage = Static<typeof stage>;
export function brainstormTurns(agents: number) {
  const normal = 2 * agents + 1;
  return { normal, maximum: normal + BRAINSTORM_CORRECTIONS };
}
const choice = strictObject({ model, reasoningEffort: Type.Optional(effort) });
const { prompt, title, body, labels } = DraftIssueRequest.properties;
const seed = Type.Union([
  strictObject({ prompt: text, title, body, labels }),
  strictObject({ prompt, title: nonblank(ISSUE_TITLE_MAX_LENGTH), body, labels }),
  strictObject({ prompt, title, body: nonblank(ISSUE_DRAFT_BODY_MAX_LENGTH), labels }),
]);

export const BrainstormOptions = strictObject({
  availability, accountId: nullable(id), available: count, total: count,
  models: Type.Array(strictObject({
    id: model, name: Type.String(), family: nullable(model),
    reasoning: Type.Array(effort), defaultReasoning: nullable(effort),
    tokenPricing: Type.Optional(CopilotTokenPricing),
  })),
});
export type BrainstormOptionsDto = Static<typeof BrainstormOptions>;

export const StartBrainstorm = strictObject({
  requestId: id, accountId: id, seed,
  agents: Type.Integer({ minimum: BRAINSTORM_MIN_AGENTS, maximum: BRAINSTORM_MAX_AGENTS }),
  expectedGeneration: Type.Optional(positive),
  primary: choice, secondary: Type.Optional(choice),
});
export type StartBrainstormDto = Static<typeof StartBrainstorm>;

const expected = { requestId: id, expectedSequence: positive };
export const BrainstormCommand = Type.Union([
  strictObject({ ...expected, action: Type.Literal('rename'), name: nonblank(ISSUE_TITLE_MAX_LENGTH) }),
  strictObject({ ...expected, action: recoveryAction, attempt: count, planId: id }),
  strictObject({ ...expected, action: Type.Enum(['post', 'refine']), text }),
  strictObject({ ...expected, action: Type.Enum(['pause', 'continue', 'archive', 'resume', 'recheck']) }),
  strictObject({ ...expected, action: Type.Literal('approve'), version: positive }),
]);
export type BrainstormCommandDto = Static<typeof BrainstormCommand>;
export const BrainstormAccepted = strictObject({ id, sequence: positive });
export type BrainstormAcceptedDto = Static<typeof BrainstormAccepted>;
export const BrainstormNotice = strictObject({
  ...BrainstormAccepted.properties,
  state: Type.Enum(['discussing', 'paused', 'ready', 'archived', 'publishing', 'uncertain', 'published']),
});
export type BrainstormNoticeDto = Static<typeof BrainstormNotice>;
export const BrainstormSummary = strictObject({
  ...BrainstormNotice.properties, title: nonblank(ISSUE_TITLE_MAX_LENGTH), updatedAt: at,
  displayName: Type.Optional(nonblank(ISSUE_TITLE_MAX_LENGTH)),
});
export type BrainstormSummaryDto = Static<typeof BrainstormSummary>;
export const BrainstormList = strictObject({
  items: Type.Array(BrainstormSummary, { maxItems: BRAINSTORM_PAGE_SIZE }), nextCursor: nullable(id),
});
export type BrainstormListDto = Static<typeof BrainstormList>;

const candidate = strictObject({ ...DraftedIssueResponse.properties, version: positive, summary: explanation });
const post = strictObject({
  sequence: positive, round: count, peer: nullable(peer), version: nullable(positive),
  kind: Type.Enum(['idea', 'guidance', 'proposal', 'revision', 'agree', 'object']), text, at,
});
const vote = strictObject({ peer, verdict: Type.Enum(['agree', 'object']), explanation });
const basis = Type.Enum(['draft', 'idea']);
const progress = strictObject({
  stage: Type.Enum(['propose', 'verdict', 'draft', 'complete']),
  attempt: positive, writer: peer, corrections: count, proposals: count, verdicts: count,
  steps: Type.Array(strictObject({
    peer, status: Type.Enum(['queued', 'working', 'correcting', 'submitted', 'failed']),
    problem: nullable(reasonCodeSchema),
  }), { maxItems: BRAINSTORM_MAX_AGENTS }),
});
export type BrainstormProgress = Static<typeof progress>;
export const BrainstormRecovery = strictObject({
  action: recoveryAction, planId: id, attempt: count, stage, peers: Type.Array(peer, { maxItems: BRAINSTORM_MAX_AGENTS }),
  context: Type.Enum(['unchanged', 'changed', 'unknown']), normal: positive, maximum: positive,
});
export type BrainstormRecoveryDto = Static<typeof BrainstormRecovery>;
export const BrainstormRound = strictObject({
  round: positive, basis, current: candidate, guidanceSequence: positive,
  votes: Type.Array(vote, { maxItems: BRAINSTORM_MAX_AGENTS }),
});
export type BrainstormRoundDto = Static<typeof BrainstormRound>;
export const BrainstormHistory = strictObject({
  items: Type.Array(BrainstormRound, { maxItems: 10 }), nextCursor: nullable(positive),
});
export type BrainstormHistoryDto = Static<typeof BrainstormHistory>;
export const BrainstormLibrary = strictObject({
  items: Type.Array(strictObject({
    ...BrainstormSummary.properties, connectionId: id, repoId: id,
    round: count, agents: peer, stage: nullable(progress.properties.stage),
  }), { maxItems: BRAINSTORM_PAGE_SIZE }),
  nextCursor: nullable(cursorSchema),
  counts: strictObject({
    discussing: count, paused: count, ready: count, archived: count, publishing: count, uncertain: count, published: count,
  }),
});
export type BrainstormLibraryDto = Static<typeof BrainstormLibrary>;
const member = strictObject({
  peer, model, reasoningEffort: nullable(effort), credits: nullable(Type.Number({ minimum: 0 })),
  usageIncomplete: Type.Optional(Type.Boolean()),
});
const publication = strictObject({
  key: id, url: Type.Union([urlSchema, localIssueLink]),
  missingLabels: Type.Array(Type.String()), unverified: Type.Array(Type.Enum(['title', 'body', 'labels'])),
});
const contextSource = Type.Enum(['documentation', 'labels', 'recent_issues']);
export type DraftContextSource = Static<typeof contextSource>;
export const BrainstormDetail = strictObject({
  ...BrainstormSummary.properties,
  decisionBasis: Type.Optional(basis), progress: Type.Optional(progress), recovery: Type.Optional(recoveryAction),
  round: count, remaining: Type.Integer({ minimum: 0, maximum: BRAINSTORM_ROUNDS }),
  guidanceSequence: positive,
  roster: Type.Array(member, { minItems: BRAINSTORM_MIN_AGENTS, maxItems: BRAINSTORM_MAX_AGENTS }),
  missingContext: Type.Optional(Type.Array(contextSource, { maxItems: 3, uniqueItems: true })),
  current: nullable(candidate), previous: nullable(candidate),
  votes: Type.Array(vote, { maxItems: BRAINSTORM_MAX_AGENTS }),
  posts: Type.Array(post, { maxItems: BRAINSTORM_PAGE_SIZE }), nextCursor: nullable(positive),
  problem: nullable(reasonCodeSchema), publication: nullable(publication),
});
export type BrainstormDetailDto = Static<typeof BrainstormDetail>;
export const BrainstormWorkspace = strictObject({
  connectionId: id, repoId: id, generation: positive, startRequestId: nullable(id), board: BrainstormDetail,
});
export type BrainstormWorkspaceDto = Static<typeof BrainstormWorkspace>;
export type BrainstormMember = BrainstormDetailDto['roster'][number];
export type BrainstormCandidate = Static<typeof candidate>;
export type BrainstormPost = Static<typeof post>;
export type BrainstormVote = Static<typeof vote>;
export type BrainstormPublication = Static<typeof publication>;
