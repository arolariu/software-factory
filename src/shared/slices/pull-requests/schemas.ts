import Type, { type Static } from 'typebox';
import {
  id,
  names,
  nullable,
  pagination,
  snapshot,
  strictObject,
  urlSchema,
} from '../../core/schemas.js';
import { IdentityPersonSchema } from '../identity/schemas.js';
import { localReviewLink } from '../repo-connectors/local-git.js';
import {
  PULL_REQUEST_ORIGINS,
  PULL_REQUEST_STATES,
  PULL_REQUEST_QUERY_STATES,
} from './constants.js';

const text = Type.String();
const nonempty = Type.String({ minLength: 1 });

/** Query-string schema for `GET /api/connections/:id/pull-requests`. */
export const PullRequestsQuery = strictObject({
  state: names(...PULL_REQUEST_QUERY_STATES),
  ...pagination,
});

/** Linked session descriptor on a synced pull request snapshot row. */
const PullRequestSessionSchema = Type.Union([
  strictObject({ kind: Type.Literal('github_cloud'), url: urlSchema }),
  strictObject({ kind: Type.Literal('ado_worktree'), id }),
]);

/** Wire schema for a single pull request item in a synced repository snapshot. */
const PullRequestRowSchema = strictObject({
  key: id,
  title: text,
  url: Type.Union([urlSchema, localReviewLink, Type.String({ pattern: '^/pull-requests\\?repo=[a-zA-Z0-9_-]+&pull=[1-9][0-9]*$' })]),
  sourceBranch: nonempty,
  targetBranch: nonempty,
  state: names(...PULL_REQUEST_STATES),
  draft: Type.Boolean(),
  author: nullable(IdentityPersonSchema),
  origin: names(...PULL_REQUEST_ORIGINS),
  session: nullable(PullRequestSessionSchema),
});

/** Snapshot response schema for `GET /api/connections/:id/pull-requests`. */
export const PullRequestsResponse = snapshot(PullRequestRowSchema);

/** Static wire type for `GET /api/connections/:id/pull-requests` query parameters. */
export type PullRequestsQueryDto = Static<typeof PullRequestsQuery>;

/** Static wire type for a single pull request snapshot row. */
export type PullRequestRowDto = Static<typeof PullRequestRowSchema>;

/** Static wire type for `GET /api/connections/:id/pull-requests` snapshot responses. */
export type PullRequestsResponseDto = Static<typeof PullRequestsResponse>;

const branch = Type.String({ minLength: 1, maxLength: 1024, pattern: '^[^\\s\\u0000-\\u001f:]+$' });
const number = Type.String({ pattern: '^[1-9][0-9]{0,15}$' });
const sha = Type.String({ pattern: '^[a-f0-9]{40}$' });
const generation = Type.Integer({ minimum: 1 });
const content = { title: Type.String({ minLength: 1, maxLength: 256, pattern: '\\S' }), body: Type.String({ maxLength: 65536 }) };
const write = { generation, requestId: id };
export const PullRecheck = strictObject(write);
export type PullRecheckDto = Static<typeof PullRecheck>;
const pins = { key: number, revision: id, head: sha, base: sha };

export const PullBranches = strictObject({ generation, target: branch, sources: Type.Array(branch), complete: Type.Boolean() });
export const PullReview = strictObject({
  ...pins, generation, source: branch, target: branch, title: text, body: text, draft: Type.Boolean(),
  state: names('open', 'closed', 'merged'), diff: text, complete: Type.Boolean(),
});
export const PullCommand = Type.Union([
  strictObject({ ...write, action: Type.Literal('create'), source: branch, target: branch, ...content, draft: Type.Boolean() }),
  strictObject({ ...write, ...pins, action: Type.Literal('edit'), ...content }),
  strictObject({ ...write, ...pins, action: names('ready', 'close', 'reopen', 'merge'), confirmed: Type.Literal(true) }),
]);
export const PullWritten = strictObject({ key: number });
export type PullCommandDto = Static<typeof PullCommand>;
export type PullReviewDto = Static<typeof PullReview>;
export type PullBranchesDto = Static<typeof PullBranches>;
