import { OPAQUE_ID_SEGMENT } from '../../../shared/core/constants.js';

/** Name of the `HttpOnly` cookie carrying the opaque portal session identifier. */
export const SESSION_COOKIE_NAME = 'factory_session';

/** Seconds (`400 days`) the desktop app's window keeps {@link SESSION_COOKIE_NAME}. No browser keeps a cookie longer. */
export const DESKTOP_SESSION_COOKIE_MAX_AGE = 34_560_000;

/** Lowercase HTTP request header name carrying the anti-CSRF token for state-changing requests. */
export const CSRF_HEADER_NAME = 'x-csrf-token';

/** Anchored regex validating syntactically legal opaque session cookie values (`1..256` URL-safe chars). */
export const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;

/** Regex extracting {@link SESSION_COOKIE_NAME} from a raw `Cookie` header when `@fastify/cookie` has not parsed `req.cookies`. */
export const RAW_SESSION_COOKIE_PATTERN = new RegExp(`(?:^|;\\s*)${SESSION_COOKIE_NAME}=([^;]*)`);

/** The largest body that someone who hasn't signed in may send, unless a route allows more. */
export const STRANGER_BODY_LIMIT = 16 * 1024;

/** The largest body that the owner may send, unless a route sets its own limit. */
export const OWNER_BODY_LIMIT = 1024 * 1024;

/** How long a request may take to arrive. The largest upload, a plugin of 36 MiB, then needs a line with 0.4 Mbit/s. */
export const REQUEST_ARRIVAL_LIMIT_MS = 900_000;

/** Standard `256 KiB` Fastify body limit for compact JSON mutation payloads. */
export const SMALL_JSON_BODY_LIMIT = 256 * 1024;

/** `Cache-Control` header directive applied to all dynamic API and problem responses. */
export const NO_STORE_CACHE_CONTROL = 'no-store';

/** UTF-8 JSON `Content-Type` header used when serializing explicit `null` payloads. */
export const JSON_CONTENT_TYPE = 'application/json; charset=utf-8';

/** RFC 9457 `Content-Type` header returned by {@link API_PROBLEMS} responses. */
export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

/** HTTP `202 Accepted` status code returned when asynchronous work or operation receipts are durably queued. */
export const ACCEPTED_HTTP_STATUS = 202;

/** Interval in milliseconds between `: keepalive` comment frames on open SSE streams. */
export const SSE_KEEPALIVE_INTERVAL_MS = 15_000;

/** Top-level URL segments reserved for non-SPA HTTP endpoints and static assets. */
export const PORTAL_RESERVED_SEGMENTS = ['api', 'auth', 'healthz', 'assets'] as const;

/** Top-level URL segments treated as JSON/OAuth API endpoints rather than static files on 404. */
export const API_PREFIX_SEGMENTS = ['api', 'auth'] as const;

/** Anchored regex matching all valid client-side SPA routes in the Software Factory portal. */
export const PORTAL_PATH_PATTERN = new RegExp(
  `^/(?:setup|overview|issues|pull-requests|insights|information|repositories|jobs|plugins|(?:runs|issues/brainstorming)(?:/${OPAQUE_ID_SEGMENT})?|settings(?:/(?:factory|copilot|repository|jobs|agents|plugins|skills|mcp-servers))?)?$`,
);

/** Canonical map from machine-readable problem code to `[httpStatus, humanTitle]`. */
export const API_PROBLEMS = {
  INVALID_REQUEST: [400, 'Invalid request'],
  AUTH_REQUIRED: [401, 'Sign-in required'],
  ACCESS_DENIED: [403, 'Access denied'],
  CSRF_INVALID: [403, 'Request verification failed'],
  NOT_FOUND: [404, 'Not found'],
  HOST_NOT_ALLOWED: [421, 'Open the factory at its public address, or set the proxy to keep the host name'],
  CAPABILITY_UNAVAILABLE: [409, 'Capability unavailable'],
  CONNECTION_ACCOUNT_CONFLICT: [409, 'Connection account conflict'],
  LOCAL_GIT_NOT_ROOT: [422, 'Choose the root folder of a Git repository'],
  LOCAL_GIT_EMPTY: [409, 'Create a commit on a local branch before connecting'],
  LOCAL_GIT_UNSAFE: [422, 'Choose an independent repository on the factory host outside factory storage'],
  LOCAL_GIT_CHANGED: [409, 'The local repository changed or moved. Inspect it again.'],
  LOCAL_GIT_DRIFT: [409, 'Local Git history changed. Review the repository before continuing.'],
  LOCAL_GIT_CHECKED_OUT: [409, 'Branch checked out. Merge in Git or switch away from the target branch, then recheck.'],
  LOCAL_GIT_UNAVAILABLE: [503, 'Check Git and repository permissions on the factory host'],
  COPILOT_REAUTH_REQUIRED: [409, 'Copilot reauthorization required'],
  GRANT_REAUTH_REQUIRED: [409, 'Repository or Copilot reauthorization required'],
  COPILOT_REPO_IDENTITY_MISMATCH: [409, 'Copilot and repository identities differ'],
  ISSUE_CHANGED: [409, 'Issue has changed'],
  ISSUE_NOT_CREATED: [409, 'The local tracker confirmed that the issue was not created'],
  ISSUE_UPDATE_PENDING: [409, 'The issue update is still pending'],
  ISSUE_UPDATE_UNCERTAIN: [409, 'The issue update outcome is unknown'],
  PULL_HEAD_CHANGED: [409, 'Pull request head commit has changed'],
  PULL_WRITE_UNCERTAIN: [409, 'The pull request write outcome is unknown'],
  PULL_NOT_SENT: [409, 'No pending or confirmed pull request write was recorded'],
  PULL_SOURCE_RETENTION_REQUIRED: [409, 'GitHub must retain the source branch after merging'],
  REQUEST_ID_REUSED: [409, 'Request ID was reused'],
  ATTACHMENT_UNCERTAIN: [409, 'Attachment outcome is uncertain'],
  ATTACHMENT_RETRYABLE: [409, 'Attachment can be retried'],
  ATTACHMENT_CONFLICT: [409, 'Attachment conflicts with repository contents'],
  ATTACHMENT_ABANDONED: [409, 'Attachment was cancelled'],
  ATTACHMENT_TOO_LARGE: [400, 'Attachment size is invalid'],
  ATTACHMENT_UNSUPPORTED_TYPE: [400, 'Attachment type is unsupported'],
  ATTACHMENT_TYPE_MISMATCH: [400, 'Attachment type does not match its contents'],
  ATTACHMENT_INVALID_IMAGE: [400, 'Attachment image is invalid'],
  ATTACHMENT_COUNT_EXCEEDED: [409, 'Attachment limit exceeded'],
  ARTIFACT_BRANCH_DRIFTED: [409, 'Artifact branch has drifted'],
  ARTIFACT_BRANCH_NEEDS_RECOVERY: [409, 'Artifact branch needs recovery'],
  JOB_NAME_TAKEN: [409, 'Job name is taken'],
  JOB_CHANGED: [409, 'Job has changed'],
  JOB_RUN_ALREADY_ACTIVE: [409, 'A job run is already active'],
  JOB_INVALID_YAML: [422, 'Job YAML is invalid'],
  JOB_DRAFT_ALREADY_RESOLVED: [409, 'Job draft is already resolved'],
  SNAPSHOT_CHANGED: [409, 'Snapshot has changed'],
  WORKSPACE_GONE: [409, 'The workspace is gone'],
  WORKSPACE_ELSEWHERE: [409, 'The workspace is on another computer'],
  WORKSPACE_NOT_READY: [409, 'The workspace is not ready yet'],
  TASK_OPERATION_PENDING: [409, 'A task operation is still pending'],
  RUN_ALREADY_ACTIVE: [409, 'A run is already active for this issue'],
  RUN_MIRRORED: [409, 'Run is active on another device'],
  RUN_STATE_CHANGED: [409, 'Run state has changed on the artifact branch'],
  TAKEOVER_UNAVAILABLE: [409, 'Run takeover is unavailable'],
  DRAFT_INVALID_RESPONSE: [502, 'The AI draft response was invalid'],
  DRAFT_TIMEOUT: [504, 'The AI draft request timed out'],
  DRAFT_NETWORK: [502, 'The AI draft provider is unavailable'],
  DRAFT_AUTH: [409, 'Copilot access is unavailable for drafting'],
  DRAFT_RATE_LIMIT: [429, 'AI draft requests are rate limited'],
  DRAFT_QUOTA: [429, 'Copilot quota is unavailable for drafting'],
  DRAFT_CANCELLED: [409, 'The AI draft request was cancelled'],
  DRAFT_INVALID_INPUT: [400, 'The AI draft input is invalid'],
  DRAFT_UNKNOWN: [502, 'The AI draft request failed'],
  BRAINSTORM_CHANGED: [409, 'The brainstorm changed. Review the latest version.'],
  BRAINSTORM_BUSY: [409, 'Not enough brainstorming workers are available'],
  BRAINSTORM_NO_CONSENSUS: [409, 'Approval requires unanimous agreement and the matching saved draft'],
  BRAINSTORM_CONTEXT_FULL: [409, 'The required discussion context is too long'],
  BRAINSTORM_ROUND_TIMEOUT: [504, 'The brainstorming round reached its time limit'],
  BRAINSTORM_REPLY_TOO_LONG: [502, 'An agent exceeded the brainstorming reply limit'],
  BRAINSTORM_REPLY_WITHHELD: [502, 'An agent reply was withheld because it may contain sensitive information'],
  PIECE_OF_ACTIVE_RUN: [409, 'This issue is a piece of an active run'],
  PLAN_REVISION_CHANGED: [409, 'The plan revision has changed'],
  PLAN_DECISION_CLOSED: [409, 'The plan decision is closed'],
  ACTION_UNAVAILABLE: [409, 'The action is not available'],
  PIECE_BUSY: [409, 'The piece is still busy'],
  RATE_LIMITED: [429, 'Too many requests'],
  SETUP_CODE_INVALID: [400, 'Setup could not be verified'],
  SETUP_ALREADY_CLAIMED: [409, 'Factory setup is already complete'],
  AUTH_FLOW_ACTIVE: [409, 'An authorization flow is already active'],
  AUTH_FLOW_NOT_READY: [409, 'Authorization cannot be completed'],
  SETTINGS_CHANGED: [409, 'Instance settings have changed'],
  INVALID_SKILL: [422, 'Skill is invalid'],
  INVALID_AGENT: [422, 'Agent definition is invalid'],
  INVALID_SERVER: [422, 'MCP server definition is invalid'],
  INVALID_PLUGIN: [422, 'Plugin is invalid'],
  VISUAL_EVIDENCE_INVALID: [422, 'Frontend visual evidence is invalid'],
  SKILL_NAME_TAKEN: [409, 'Skill name is taken'],
  AGENT_NAME_TAKEN: [409, 'Agent name is taken'],
  SERVER_NAME_TAKEN: [409, 'Server name is taken'],
  PLUGIN_NAME_TAKEN: [409, 'Plugin name is taken'],
  SKILL_CHANGED: [409, 'Skill has changed'],
  AGENT_CHANGED: [409, 'Agent has changed'],
  SERVER_CHANGED: [409, 'Server has changed'],
  PLUGIN_CHANGED: [409, 'Plugin has changed'],
  BUILT_IN_READ_ONLY: [409, 'Built-ins are read-only'],
  PLUGIN_OWNED: [409, 'Server is owned by a plugin'],
  LISTING_SUPERSEDED: [409, 'A newer tool listing exists'],
  SECRET_NOT_READY: [409, 'Secrets are not ready'],
  INTERNAL_ERROR: [500, 'Internal server error'],
  PROVIDER_ERROR: [502, 'Provider request failed'],
  ACCESS_UNVERIFIED: [503, 'Access could not be verified'],
  TEMPORARILY_UNAVAILABLE: [503, 'Temporarily unavailable'],
} as const;
