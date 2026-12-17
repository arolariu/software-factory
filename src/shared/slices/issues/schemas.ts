import Type, { type Static } from 'typebox';
import {
  at,
  availability,
  cursorSchema,
  id,
  names,
  nullable,
  page,
  pagination,
  paginationLimitSchema,
  reasonCodeSchema,
  snapshot,
  strictObject,
  urlSchema,
} from '../../core/schemas.js';
import { ATTACHMENT_MAX_COUNT } from '../artifacts/constants.js';
import { IdentityPersonSchema } from '../identity/schemas.js';
import { localIssueLink, localReviewLink } from '../repo-connectors/local-git.js';
import {
  DRAFT_FIELDS,
  DRAFT_MODES,
  ISSUE_ASSIGNEE_OPTIONS_MAX_ITEMS,
  ISSUE_ASSIGNEES_MAX_ITEMS,
  ISSUE_BODY_FORMATS,
  ISSUE_BODY_MAX_LENGTH,
  ISSUE_CLOSE_REASONS,
  ISSUE_CREATE_LABELS_MAX_ITEMS,
  ISSUE_CREATE_OPTIONS_MAX_PAGE,
  ISSUE_CREATE_OPTIONS_PAGE_PATTERN,
  ISSUE_DRAFT_BODY_MAX_LENGTH,
  ISSUE_DRAFT_LABELS_MAX_ITEMS,
  ISSUE_DRAFT_PROMPT_MAX_LENGTH,
  ISSUE_FIELD_GENERATIONS,
  ISSUE_LABEL_MAX_LENGTH,
  ISSUE_LABEL_OPTIONS_MAX_ITEMS,
  ISSUE_LABELS_MAX_ITEMS,
  ISSUE_QUERY_STATES,
  ISSUE_RUN_RELATIONS,
  ISSUE_STATES,
  ISSUE_TITLE_MAX_LENGTH,
} from './constants.js';

const text = Type.String();
const nonempty = Type.String({ minLength: 1 });
const labelName = Type.String({ minLength: 1, maxLength: ISSUE_LABEL_MAX_LENGTH });

/** Query-string schema for `GET /api/connections/:id/issues`. */
export const IssueQuery = strictObject({
  state: names(...ISSUE_QUERY_STATES),
  ...pagination,
});

/** Query-string schema for `GET /api/connections/:id/issues/:key`. */
export const IssueDetailQuery = strictObject({
  commentCursor: Type.Optional(cursorSchema),
  limit: paginationLimitSchema,
});

/** Query-string schema for `GET /api/connections/:id/issue-create-options`. */
export const IssueCreateOptionsQuery = strictObject({
  page: Type.Optional(Type.String({ pattern: ISSUE_CREATE_OPTIONS_PAGE_PATTERN })),
});

/** Linked active run descriptor on an issue snapshot row. */
export const IssueRunSchema = strictObject({
  runId: id,
  relation: names(...ISSUE_RUN_RELATIONS),
});

/** Linked pull request descriptor on an issue snapshot row. */
export const IssueLinkedPrSchema = strictObject({
  key: id,
  url: Type.Union([urlSchema, localReviewLink]),
});

/** Wire schema for a single work item row in a synced repository snapshot. */
export const IssueRowSchema = strictObject({
  key: id,
  title: text,
  url: Type.Union([urlSchema, localIssueLink]),
  state: names(...ISSUE_STATES),
  closeReason: Type.Optional(nullable(names(...ISSUE_CLOSE_REASONS))),
  author: nullable(IdentityPersonSchema),
  createdAt: at,
  assignees: Type.Array(IdentityPersonSchema),
  revision: nullable(id),
  taskId: nullable(id),
  linkedPr: nullable(IssueLinkedPrSchema),
  launch: availability,
  run: Type.Optional(nullable(IssueRunSchema)),
  createdInFactory: Type.Optional(Type.Boolean()),
});

/** Formatted body text block used for issue descriptions and comments. */
export const IssueBodyTextSchema = strictObject({
  format: names(...ISSUE_BODY_FORMATS),
  content: text,
});

/** Capability-driven editable field union returned inside `IssueEditSchema`. */
export const IssueEditableFieldSchema = Type.Union([
  strictObject({
    name: Type.Literal('title'),
    required: Type.Boolean(),
    generation: names(...ISSUE_FIELD_GENERATIONS),
    value: Type.String({ maxLength: ISSUE_TITLE_MAX_LENGTH }),
  }),
  strictObject({
    name: Type.Literal('description'),
    required: Type.Boolean(),
    generation: names(...ISSUE_FIELD_GENERATIONS),
    value: IssueBodyTextSchema,
  }),
  strictObject({
    name: Type.Literal('labels'),
    required: Type.Boolean(),
    generation: names(...ISSUE_FIELD_GENERATIONS),
    value: Type.Array(labelName, { maxItems: ISSUE_LABELS_MAX_ITEMS }),
    options: Type.Array(labelName, { maxItems: ISSUE_LABEL_OPTIONS_MAX_ITEMS }),
  }),
  strictObject({
    name: Type.Literal('assignees'),
    required: Type.Boolean(),
    generation: names(...ISSUE_FIELD_GENERATIONS),
    value: Type.Array(IdentityPersonSchema, { maxItems: ISSUE_ASSIGNEES_MAX_ITEMS }),
    options: Type.Array(IdentityPersonSchema, { maxItems: ISSUE_ASSIGNEE_OPTIONS_MAX_ITEMS }),
  }),
]);

/** Capability envelope describing whether and how an issue can be edited in place. */
export const IssueEditSchema = Type.Union([
  strictObject({
    available: Type.Literal(true),
    revision: id,
    fields: Type.Array(IssueEditableFieldSchema, { minItems: 1, maxItems: 4 }),
  }),
  strictObject({
    available: Type.Literal(false),
    reasonCode: reasonCodeSchema,
  }),
]);

/** Single comment item returned in `IssueDetailResponse.comments`. */
export const IssueCommentSchema = strictObject({
  id,
  author: nullable(IdentityPersonSchema),
  createdAt: at,
  body: IssueBodyTextSchema,
});

/** Snapshot response schema for `GET /api/connections/:id/issues`. */
export const IssuesSnapshotResponse = snapshot(IssueRowSchema);

/** Detail response schema for `GET /api/connections/:id/issues/:key`. */
export const IssueDetailResponse = strictObject({
  issue: IssueRowSchema,
  description: IssueBodyTextSchema,
  edit: IssueEditSchema,
  fields: Type.Array(strictObject({ label: text, value: text })),
  related: Type.Array(strictObject({ label: text, url: urlSchema })),
  comments: page(IssueCommentSchema),
});

/** Request body schema for `POST /api/connections/:id/issues/:key/close`. */
export const CloseIssueRequest = strictObject({
  confirmed: Type.Literal(true),
  requestId: Type.Optional(id),
  expectedRevision: Type.Optional(id),
});

/** Request body schema for `POST /api/connections/:id/issues`. */
export const CreateIssueRequest = strictObject({
  requestId: Type.Optional(id),
  title: Type.String({ minLength: 1, maxLength: ISSUE_TITLE_MAX_LENGTH }),
  body: Type.Optional(Type.String({ maxLength: ISSUE_BODY_MAX_LENGTH })),
  labels: Type.Optional(Type.Array(nonempty, { maxItems: ISSUE_CREATE_LABELS_MAX_ITEMS })),
  attachmentBatchId: Type.Optional(id),
  attachmentReceiptIds: Type.Optional(Type.Array(id, { maxItems: ATTACHMENT_MAX_COUNT })),
});

export const IssueCommentRequest = strictObject({
  requestId: id,
  expectedRevision: id,
  body: Type.String({ minLength: 1, maxLength: ISSUE_BODY_MAX_LENGTH }),
});
export type IssueCommentDto = Static<typeof IssueCommentRequest>;

/** Response schema for `GET /api/connections/:id/issue-create-options`. */
export const IssueCreateOptionsResponse = strictObject({
  labels: Type.Array(labelName, { maxItems: ISSUE_LABELS_MAX_ITEMS }),
  hasMore: Type.Boolean(),
});

/** Request body schema for `PATCH /api/connections/:id/issues/:key`. */
export const UpdateIssueRequest = strictObject({
  requestId: id,
  expectedRevision: id,
  changes: Type.Object(
    {
      title: Type.Optional(Type.String({ minLength: 1, maxLength: ISSUE_TITLE_MAX_LENGTH })),
      body: Type.Optional(Type.String({ maxLength: ISSUE_BODY_MAX_LENGTH })),
      labels: Type.Optional(Type.Array(labelName, { maxItems: ISSUE_LABELS_MAX_ITEMS })),
      assignees: Type.Optional(Type.Array(id, { maxItems: ISSUE_ASSIGNEES_MAX_ITEMS })),
    },
    { additionalProperties: false, minProperties: 1 },
  ),
});

/** Request body schema for `POST /api/connections/:id/issues/draft`. */
export const DraftIssueRequest = strictObject({
  prompt: Type.Optional(Type.String({ maxLength: ISSUE_DRAFT_PROMPT_MAX_LENGTH })),
  title: Type.Optional(Type.String({ maxLength: ISSUE_TITLE_MAX_LENGTH })),
  body: Type.Optional(Type.String({ maxLength: ISSUE_DRAFT_BODY_MAX_LENGTH })),
  labels: Type.Optional(Type.Array(labelName, { maxItems: ISSUE_DRAFT_LABELS_MAX_ITEMS })),
  mode: Type.Optional(names(...DRAFT_MODES)),
});

/** Request body schema for `POST /api/connections/:id/issues/draft-field`. */
export const DraftIssueFieldRequest = strictObject({
  field: names(...DRAFT_FIELDS),
  issueKey: Type.Optional(id),
  labelPage: Type.Optional(Type.Integer({ minimum: 1, maximum: ISSUE_CREATE_OPTIONS_MAX_PAGE })),
  prompt: Type.Optional(Type.String({ maxLength: ISSUE_DRAFT_PROMPT_MAX_LENGTH })),
  title: Type.Optional(Type.String({ maxLength: ISSUE_TITLE_MAX_LENGTH })),
  body: Type.Optional(Type.String({ maxLength: ISSUE_DRAFT_BODY_MAX_LENGTH })),
  labels: Type.Optional(Type.Array(labelName, { maxItems: ISSUE_LABELS_MAX_ITEMS })),
  assignees: Type.Optional(Type.Array(id, { maxItems: ISSUE_ASSIGNEES_MAX_ITEMS })),
});

/** Response schema for `POST /api/connections/:id/issues/draft`. */
export const DraftedIssueResponse = strictObject({
  title: Type.String({ minLength: 1, maxLength: ISSUE_TITLE_MAX_LENGTH }),
  body: Type.String({ minLength: 1, maxLength: ISSUE_DRAFT_BODY_MAX_LENGTH }),
  labels: Type.Array(labelName, { maxItems: ISSUE_DRAFT_LABELS_MAX_ITEMS }),
});

/** Discriminated response schema for `POST /api/connections/:id/issues/draft-field`. */
export const DraftedIssueFieldResponse = Type.Union([
  strictObject({
    field: Type.Literal('title'),
    value: Type.String({ minLength: 1, maxLength: ISSUE_TITLE_MAX_LENGTH }),
  }),
  strictObject({
    field: Type.Literal('description'),
    value: Type.String({ minLength: 1, maxLength: ISSUE_DRAFT_BODY_MAX_LENGTH }),
  }),
  strictObject({
    field: Type.Literal('labels'),
    value: Type.Array(labelName, { maxItems: ISSUE_LABELS_MAX_ITEMS }),
  }),
  strictObject({
    field: Type.Literal('assignees'),
    value: Type.Array(id, { maxItems: ISSUE_ASSIGNEES_MAX_ITEMS }),
  }),
]);

/** `201 Created` response schema for `POST /api/connections/:id/issues`. */
export const IssueCreatedResponse = strictObject({
  issue: IssueRowSchema,
  description: IssueBodyTextSchema,
});

/** `200 OK` response schema for `PATCH /api/connections/:id/issues/:key`. */
export const IssueUpdatedResponse = strictObject({
  issue: IssueRowSchema,
});

/** `200 OK` response schema for `POST /api/connections/:id/issues/:key/close`. */
export const IssueClosedResponse = strictObject({
  issue: strictObject({ ...IssueRowSchema.properties, state: Type.Literal('closed') }),
});

/** Map of all `issues` slice TypeBox wire schemas. */
export const IssueSchemas = {
  issueQuery: IssueQuery,
  issueDetailQuery: IssueDetailQuery,
  issueCreateOptionsQuery: IssueCreateOptionsQuery,
  issues: IssuesSnapshotResponse,
  issue: IssueDetailResponse,
  closeIssue: CloseIssueRequest,
  createIssue: CreateIssueRequest,
  issueCreateOptions: IssueCreateOptionsResponse,
  updateIssue: UpdateIssueRequest,
  draftIssue: DraftIssueRequest,
  draftIssueField: DraftIssueFieldRequest,
  draftedIssue: DraftedIssueResponse,
  draftedIssueField: DraftedIssueFieldResponse,
  issueCreated: IssueCreatedResponse,
  issueUpdated: IssueUpdatedResponse,
  issueClosed: IssueClosedResponse,
} as const;

/** Static wire type for `GET /api/connections/:id/issues` query parameters. */
export type IssueQueryDto = Static<typeof IssueQuery>;

/** Static wire type for `GET /api/connections/:id/issues/:key` query parameters. */
export type IssueDetailQueryDto = Static<typeof IssueDetailQuery>;

/** Static wire type for `GET /api/connections/:id/issue-create-options` query parameters. */
export type IssueCreateOptionsQueryDto = Static<typeof IssueCreateOptionsQuery>;

/** Static wire type for a single synced issue snapshot row. */
export type IssueRowDto = Static<typeof IssueRowSchema>;

/** Static wire type for `GET /api/connections/:id/issues` snapshot responses. */
export type IssuesSnapshotDto = Static<typeof IssuesSnapshotResponse>;

/** Static wire type for `GET /api/connections/:id/issues/:key` detail responses. */
export type IssueDetailDto = Static<typeof IssueDetailResponse>;

/** Static wire type for `POST /api/connections/:id/issues/:key/close` request payloads. */
export type CloseIssueDto = Static<typeof CloseIssueRequest>;

/** Static wire type for `POST /api/connections/:id/issues` request payloads. */
export type CreateIssueDto = Static<typeof CreateIssueRequest>;

/** Static wire type for `GET /api/connections/:id/issue-create-options` responses. */
export type IssueCreateOptionsDto = Static<typeof IssueCreateOptionsResponse>;

/** Static wire type for `PATCH /api/connections/:id/issues/:key` request payloads. */
export type UpdateIssueDto = Static<typeof UpdateIssueRequest>;

/** Static wire type for `POST /api/connections/:id/issues/draft` request payloads. */
export type DraftIssueDto = Static<typeof DraftIssueRequest>;

/** Static wire type for `POST /api/connections/:id/issues/draft-field` request payloads. */
export type DraftIssueFieldDto = Static<typeof DraftIssueFieldRequest>;

/** Static wire type for `POST /api/connections/:id/issues/draft` responses. */
export type DraftedIssueDto = Static<typeof DraftedIssueResponse>;

/** Static wire type for `POST /api/connections/:id/issues/draft-field` responses. */
export type DraftedIssueFieldDto = Static<typeof DraftedIssueFieldResponse>;

/** Static wire type for `POST /api/connections/:id/issues` (`201`) responses. */
export type IssueCreatedDto = Static<typeof IssueCreatedResponse>;

/** Static wire type for `PATCH /api/connections/:id/issues/:key` responses. */
export type IssueUpdatedDto = Static<typeof IssueUpdatedResponse>;

/** Static wire type for `POST /api/connections/:id/issues/:key/close` responses. */
export type IssueClosedDto = Static<typeof IssueClosedResponse>;
