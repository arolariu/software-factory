/** Canonical failure categories emitted by AI work-item and field drafting. */
export const DRAFT_FAILURE_CATEGORIES = [
  'invalid_response',
  'timeout',
  'network',
  'auth',
  'rate_limit',
  'quota',
  'cancelled',
  'invalid_input',
  'unknown',
] as const;

/** Whole-draft invocation modes (`generate` from prompt vs `enhance` existing draft). */
export const DRAFT_MODES = ['generate', 'enhance'] as const;

export const BRAINSTORM_SLOTS = 3;
export const BRAINSTORM_MIN_AGENTS = 2;
export const BRAINSTORM_MAX_AGENTS = 20;
export const BRAINSTORM_ROUNDS = 3;
export const BRAINSTORM_CORRECTIONS = 3;
export const BRAINSTORM_EXPLANATION_LIMIT = 1_000;
export const BRAINSTORM_CONTEXT_LIMIT = 32_000;
export const BRAINSTORM_PAGE_SIZE = 50;

/** Editable work-item field names eligible for single-field AI generation. */
export const DRAFT_FIELDS = ['title', 'description', 'labels', 'assignees'] as const;

/** Suffix appended to every user-facing AI drafting failure message. */
export const DRAFT_UNCHANGED_SUFFIX = 'Your draft was left unchanged.';

/** Normalized issue states returned in repository snapshot rows. */
export const ISSUE_STATES = ['open', 'closed'] as const;

/** Supported `state` query-string filter values on `GET /api/connections/:id/issues`. */
export const ISSUE_QUERY_STATES = ['open', 'closed', 'archived'] as const;

/** Normalized close reason values recorded on closed GitHub/Azure DevOps work items. */
export const ISSUE_CLOSE_REASONS = ['completed', 'not_planned', 'reopened'] as const;

/** Relationship of a work item to its active Software Factory run (`parent` or `piece` sub-issue). */
export const ISSUE_RUN_RELATIONS = ['parent', 'piece'] as const;

/** Supported body content formats returned on work-item descriptions and comments. */
export const ISSUE_BODY_FORMATS = ['text', 'markdown', 'html'] as const;

/** Field-level AI generation availability discriminators on editable work-item details. */
export const ISSUE_FIELD_GENERATIONS = ['available', 'unavailable'] as const;

/** Maximum character length for a work-item title (`256`). */
export const ISSUE_TITLE_MAX_LENGTH = 256;

/** Maximum character length for a published or updated work-item body (`65,536`). */
export const ISSUE_BODY_MAX_LENGTH = 65_536;

/** Maximum character length accepted or returned for AI-drafted work-item bodies (`20,000`). */
export const ISSUE_DRAFT_BODY_MAX_LENGTH = 20_000;

/** Maximum character length for an owner AI drafting prompt (`4,000`). */
export const ISSUE_DRAFT_PROMPT_MAX_LENGTH = 4_000;

/** Maximum character length for a single label name (`50`). */
export const ISSUE_LABEL_MAX_LENGTH = 50;

/** Maximum number of labels accepted when creating a new work item (`20`). */
export const ISSUE_CREATE_LABELS_MAX_ITEMS = 20;

/** Maximum number of labels accepted or returned in whole-draft AI requests (`10`). */
export const ISSUE_DRAFT_LABELS_MAX_ITEMS = 10;

/** Maximum number of labels accepted in sparse issue updates or field drafts (`100`). */
export const ISSUE_LABELS_MAX_ITEMS = 100;

/** Maximum number of label choice options returned in editable issue detail (`2,000`). */
export const ISSUE_LABEL_OPTIONS_MAX_ITEMS = 2_000;

/** Maximum number of assignees accepted in sparse issue updates or field drafts (`100`). */
export const ISSUE_ASSIGNEES_MAX_ITEMS = 100;

/** Maximum number of assignee choice options returned in editable issue detail (`2,000`). */
export const ISSUE_ASSIGNEE_OPTIONS_MAX_ITEMS = 2_000;

/** Validation regex pattern for 1-based `page` query strings on `GET /api/connections/:id/issue-create-options`. */
export const ISSUE_CREATE_OPTIONS_PAGE_PATTERN = '^[1-9][0-9]{0,5}$';

/** Maximum 1-based page number accepted for label choice pagination (`999,999`). */
export const ISSUE_CREATE_OPTIONS_MAX_PAGE = 999_999;
