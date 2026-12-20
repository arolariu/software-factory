import { ATTACHMENT_MAX_BYTES } from '../../../shared/slices/artifacts/constants.js';
import type { DraftFailureCategory } from '../../../shared/slices/issues/draft.js';
import type { ApiFailure } from '../../core/http/problems.js';

/** Route path for listing (`GET`) and creating (`POST`) repository work items. */
export const ISSUES_ROUTE_PATH = '/api/connections/:id/issues';

/** Route path for reading (`GET`) and updating (`PATCH`) a single repository work item. */
export const ISSUE_DETAIL_ROUTE_PATH = '/api/connections/:id/issues/:key';

/** Route path for closing a repository work item (`POST`). */
export const ISSUE_CLOSE_ROUTE_PATH = '/api/connections/:id/issues/:key/close';

/** Route path for reading paginated repository label choices (`GET`). */
export const ISSUE_CREATE_OPTIONS_ROUTE_PATH = '/api/connections/:id/issue-create-options';

/** Route path for generating or enhancing a full work-item draft with Copilot (`POST`). */
export const ISSUE_DRAFT_ROUTE_PATH = '/api/connections/:id/issues/draft';

/** Route path for generating a single work-item field with Copilot (`POST`). */
export const ISSUE_DRAFT_FIELD_ROUTE_PATH = '/api/connections/:id/issues/draft-field';

/** Route path for uploading a screenshot attachment (`POST`). */
export const ATTACHMENTS_ROUTE_PATH = '/api/connections/:id/attachments';

/** Route path for rechecking an unsettled screenshot attachment (`POST`). */
export const ATTACHMENT_RECHECK_ROUTE_PATH = '/api/connections/:id/attachments/:key/recheck';

/** Route path for cancelling an unsettled screenshot attachment (`POST`). */
export const ATTACHMENT_CANCEL_ROUTE_PATH = '/api/connections/:id/attachments/:key/cancel';

/** Route path for abandoning an unpublished composer attachment batch (`POST`). */
export const ATTACHMENT_BATCH_ABANDON_ROUTE_PATH =
  '/api/connections/:id/attachments/batches/:key/abandon';

/** Route path for serving authenticated same-origin raster attachment previews (`GET`). */
export const ATTACHMENT_PREVIEW_ROUTE_PATH = '/api/connections/:id/attachments/:key/preview';

/** Fastify JSON payload byte ceiling for base64-encoded screenshot uploads (`ceil(maxBytes / 3) * 4 + 8192`). */
export const ATTACHMENT_UPLOAD_BODY_LIMIT = Math.ceil(ATTACHMENT_MAX_BYTES / 3) * 4 + 8_192;

/** Maps classified {@link DraftFailureCategory} values to RFC 9457 `ApiFailure` problem codes. */
export const DRAFT_PROBLEM_CODES: Record<DraftFailureCategory, ApiFailure['code']> = {
  invalid_response: 'DRAFT_INVALID_RESPONSE',
  timeout: 'DRAFT_TIMEOUT',
  network: 'DRAFT_NETWORK',
  auth: 'DRAFT_AUTH',
  rate_limit: 'DRAFT_RATE_LIMIT',
  quota: 'DRAFT_QUOTA',
  cancelled: 'DRAFT_CANCELLED',
  invalid_input: 'DRAFT_INVALID_INPUT',
  unknown: 'DRAFT_UNKNOWN',
};

/** Bounded diagnostic phase labels allowed in `WORK_ITEM_DRAFT_FAILED` log attributes. */
export const DRAFT_LOG_PHASES = ['auth', 'start', 'send', 'validate'] as const;

/** Markdown code-fence delimiter embedded in AI drafting prompts. */
export const MARKDOWN_CODE_FENCE = '```';

/** Maximum concurrent Copilot drafting sessions permitted per drafter instance. */
export const MAX_CONCURRENT_DRAFTS = 3;

export const BRAINSTORM_PRUNE_BATCH_SIZE = 50;
export const BRAINSTORM_WRITER_TIMEOUT_MS = 90_000;

/** Retry-After seconds returned on `429 RATE_LIMITED` when concurrent draft slots are saturated. */
export const DRAFT_RATE_LIMIT_RETRY_AFTER_SECONDS = 5;

/** Preferred timeout in milliseconds for the initial whole-draft model turn (`40s`). */
export const FIRST_TURN_TIMEOUT_MS = 40_000;

/** Preferred timeout in milliseconds for a schema-correction model turn (`20s`). */
export const CORRECTION_TIMEOUT_MS = 20_000;

/** Overall wall-clock budget in milliseconds for a whole-draft SDK invocation (`85s`). */
export const DRAFT_TIMEOUT_MS = 85_000;

/** Overall wall-clock budget in milliseconds for a single-field SDK invocation (`30s`). */
export const FIELD_DRAFT_TIMEOUT_MS = 30_000;

/** Timeout in milliseconds for `getAuthStatus()` during whole-draft execution (`20s`). */
export const DRAFT_AUTH_TIMEOUT_MS = 20_000;

/** Timeout in milliseconds for `createSession()` / runtime startup during whole-draft execution (`20s`). */
export const DRAFT_SESSION_START_TIMEOUT_MS = 20_000;

/** Timeout in milliseconds for `getAuthStatus()` during single-field drafting (`10s`). */
export const FIELD_AUTH_TIMEOUT_MS = 10_000;

/** Timeout in milliseconds for `createSession()` / runtime startup during single-field drafting (`10s`). */
export const FIELD_SESSION_START_TIMEOUT_MS = 10_000;

/** Preferred timeout in milliseconds for `sendAndWait()` during single-field drafting (`12s`). */
export const FIELD_SEND_TIMEOUT_MS = 12_000;

/** Maximum raw character length accepted from the model for a single-field draft reply (`100,000`). */
export const MAX_FIELD_REPLY_LENGTH = 100_000;

/** Maximum total `sendAndWait` attempts permitted within one whole-draft session (`3`). */
export const MAX_DRAFT_ATTEMPTS = 3;

/** Maximum transient network retries permitted within one whole-draft session (`1`). */
export const MAX_TRANSIENT_RETRIES = 1;

/** Backoff delay in milliseconds before retrying a transient network failure (`250ms`). */
export const RETRY_BACKOFF_MS = 250;

/** Maximum milliseconds reserved at the end of a whole-draft budget for SDK cleanup (`5s`). */
export const DRAFT_CLEANUP_RESERVE_MAX_MS = 5_000;

/** Maximum milliseconds reserved at the end of a field-draft budget for SDK cleanup (`2s`). */
export const FIELD_DRAFT_CLEANUP_RESERVE_MAX_MS = 2_000;

/** Maximum recent open issue titles included in whole-draft repository context (`8`). */
export const RECENT_ISSUES_CONTEXT_LIMIT = 8;

/** Page size requested from GitHub's `/repos/:owner/:repo/labels` endpoint (`100`). */
export const GITHUB_LABELS_PER_PAGE = 100;

/** Number of newest issues inspected when reconciling an uncertain attachment-batch publication (`20`). */
export const RECONCILE_RECENT_ISSUES_PER_PAGE = 20;

/** Definitive `ApiFailure` codes proving `POST /repos/:owner/:repo/issues` did not create an issue. */
export const DEFINITIVE_ISSUE_PUBLISH_ERROR_CODES = [
  'INVALID_REQUEST',
  'AUTH_REQUIRED',
  'ACCESS_DENIED',
  'ACCESS_UNVERIFIED',
  'NOT_FOUND',
  'RATE_LIMITED',
] as const;
