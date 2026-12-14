import type { FastifyReply, FastifyRequest } from 'fastify';
import type { ApiProblem } from '../../shared/api/schemas.js';
import { recordSafeFailure } from '../telemetry/errors.js';
import { isTelemetryExcludedPath } from '../telemetry/fastify.js';
import { logEvent } from '../telemetry/logger.js';

const problems = {
  INVALID_REQUEST: [400, 'Invalid request'],
  AUTH_REQUIRED: [401, 'Sign-in required'],
  ACCESS_DENIED: [403, 'Access denied'],
  CSRF_INVALID: [403, 'Request verification failed'],
  NOT_FOUND: [404, 'Not found'],
  CAPABILITY_UNAVAILABLE: [409, 'Capability unavailable'],
  CONNECTION_ACCOUNT_CONFLICT: [409, 'Connection account conflict'],
  COPILOT_REAUTH_REQUIRED: [409, 'Copilot reauthorization required'],
  GRANT_REAUTH_REQUIRED: [409, 'Repository or Copilot reauthorization required'],
  COPILOT_REPO_IDENTITY_MISMATCH: [409, 'Copilot and repository identities differ'],
  ISSUE_CHANGED: [409, 'Issue has changed'],
  ISSUE_UPDATE_PENDING: [409, 'The issue update is still pending'],
  ISSUE_UPDATE_UNCERTAIN: [409, 'The issue update outcome is unknown'],
  PULL_HEAD_CHANGED: [409, 'Pull request head commit has changed'],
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
  STALE_QUESTION: [409, 'Question is no longer pending'],
  TASK_ALREADY_ACTIVE: [409, 'Task already active'],
  TASK_OPERATION_PENDING: [409, 'A task operation is still pending'],
  TASK_OUTCOME_UNVERIFIED: [409, 'The terminal task outcome could not be verified'],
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
  INVALID_LOADOUT: [422, 'Loadout is invalid'],
  VISUAL_EVIDENCE_INVALID: [422, 'Frontend visual evidence is invalid'],
  REQUIRED_TOOL: [422, 'A required tool is missing'],
  SKILL_NAME_TAKEN: [409, 'Skill name is taken'],
  AGENT_NAME_TAKEN: [409, 'Agent name is taken'],
  SERVER_NAME_TAKEN: [409, 'Server name is taken'],
  PLUGIN_NAME_TAKEN: [409, 'Plugin name is taken'],
  SKILL_CHANGED: [409, 'Skill has changed'],
  AGENT_CHANGED: [409, 'Agent has changed'],
  SERVER_CHANGED: [409, 'Server has changed'],
  PLUGIN_CHANGED: [409, 'Plugin has changed'],
  BUILT_IN_READ_ONLY: [409, 'Built-ins are read-only'],
  SKILL_IN_USE: [409, 'Skill is in use'],
  SERVER_IN_USE: [409, 'Server is in use'],
  PLUGIN_IN_USE: [409, 'Plugin is in use'],
  PLUGIN_OWNED: [409, 'Server is owned by a plugin'],
  LISTING_SUPERSEDED: [409, 'A newer tool listing exists'],
  SECRET_NOT_READY: [409, 'Secrets are not ready'],
  INTERNAL_ERROR: [500, 'Internal server error'],
  PROVIDER_ERROR: [502, 'Provider request failed'],
  ACCESS_UNVERIFIED: [503, 'Access could not be verified'],
  TEMPORARILY_UNAVAILABLE: [503, 'Temporarily unavailable'],
} as const;

interface FieldError { field: string; code: string }

export class ApiFailure extends Error {
  readonly code: keyof typeof problems;
  readonly retryAfter: number | undefined;
  readonly fields: readonly FieldError[] | undefined;
  readonly existingId: string | undefined;
  effectFailed = false;

  constructor(code: keyof typeof problems, retryAfter?: number, fields?: readonly FieldError[], existingId?: string) {
    super(code);
    this.code = code;
    this.retryAfter = retryAfter;
    this.fields = fields;
    this.existingId = existingId;
  }
}

export function sendProblem(error: unknown, request: FastifyRequest, reply: FastifyReply) {
  const failure = error instanceof ApiFailure ? error : undefined;
  const inputError = typeof error === 'object' && error !== null && 'statusCode' in error &&
    typeof error.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 500;
  const code = failure?.code ?? (inputError ? 'INVALID_REQUEST' : 'INTERNAL_ERROR');
  const [status, title] = problems[code];
  if (!isTelemetryExcludedPath(request.url)) {
    if (status >= 500) {
      recordSafeFailure(failure ?? error, 'error', {
        'http.response.status_code': status,
        'error.code': code,
      });
    } else {
      logEvent('warn', 'HTTP_CLIENT_PROBLEM', {
        'http.response.status_code': status,
        'error.code': code,
        'reason.code': code,
      }, failure);
    }
  }
  if (failure?.code === 'RATE_LIMITED' && failure.retryAfter !== undefined &&
    Number.isSafeInteger(failure.retryAfter) && failure.retryAfter >= 0) {
    reply.header('Retry-After', failure.retryAfter);
  }
  if (failure?.effectFailed) reply.header('X-Effect-State', 'failed');
  const body: ApiProblem = { type: 'about:blank', title, status, code, requestId: request.id };
  if (failure?.fields?.length) body.fields = [...failure.fields];
  if (failure?.existingId !== undefined) body.existingId = failure.existingId;
  return reply.header('Cache-Control', 'no-store').code(status).type('application/problem+json').send(body);
}
