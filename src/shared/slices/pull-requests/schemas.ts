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
export const PullRequestSessionSchema = Type.Union([
  strictObject({ kind: Type.Literal('github_cloud'), url: urlSchema }),
  strictObject({ kind: Type.Literal('ado_worktree'), id }),
]);

/** Wire schema for a single pull request item in a synced repository snapshot. */
export const PullRequestRowSchema = strictObject({
  key: id,
  title: text,
  url: Type.Union([urlSchema, localReviewLink]),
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

/** Map of all `pull-requests` slice TypeBox wire schemas. */
export const PullRequestSchemas = {
  prQuery: PullRequestsQuery,
  pullRequests: PullRequestsResponse,
} as const;

/** Static wire type for `GET /api/connections/:id/pull-requests` query parameters. */
export type PullRequestsQueryDto = Static<typeof PullRequestsQuery>;

/** Static wire type for a linked pull request session reference. */
export type PullRequestSessionDto = Static<typeof PullRequestSessionSchema>;

/** Static wire type for a single pull request snapshot row. */
export type PullRequestRowDto = Static<typeof PullRequestRowSchema>;

/** Static wire type for `GET /api/connections/:id/pull-requests` snapshot responses. */
export type PullRequestsResponseDto = Static<typeof PullRequestsResponse>;
