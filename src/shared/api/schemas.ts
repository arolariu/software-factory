import Type, { type Static, type TSchema } from 'typebox';
import {
  analyticsTimeWindowIds, costBucketIds, costBuckets, insightsStages, modelProviders,
} from '../analytics.js';
import {
  ARTIFACT_BRANCH_PREFIX, ARTIFACT_OWNER_ALIAS_PATTERN, artifactBranchReasons, artifactBranchStates,
} from '../artifacts.js';
import { ATTACHMENT_MAX_COUNT } from '../attachment-limits.js';
import {
  ArtifactBranchDriftQuery,
  ArtifactBranchDriftResponse,
  CreateJobRequest,
  DeleteJobRequest,
  DeleteJobResponse,
  JobDto,
  JobExecutionDto,
  JobRepositoryStatusDto,
  JobsListResponse,
  JobsSyncRequest,
  JobsSyncResponse,
  ResolveJobDraftRequest,
  SaveJobVersionRequest,
  SetJobStatusRequest,
  TriggerJobRunRequest,
  UpdateJobContractRequest,
} from './job-schemas.js';
import { opaqueIdSegment } from './opaque-id.js';

export { opaqueIdSegment } from './opaque-id.js';
export * from './job-schemas.js';
export * from './telemetry-schemas.js';

export const strictObject = <P extends Record<string, TSchema>>(properties: P) =>
  Type.Object(properties, { additionalProperties: false });
const object = strictObject;
const names = <const T extends readonly string[]>(...values: T) => Type.Enum(values);
const nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);
export const id = Type.String({ pattern: `^${opaqueIdSegment}$` });
const text = Type.String();
const nonempty = Type.String({ minLength: 1 });
const url = Type.String({ format: 'uri', pattern: '^https://[^\\s/@\\\\?#]+(?:[/?#][^\\s\\\\]*)?$', maxLength: 4096 });
export const at = Type.String({
  format: 'date-time',
  pattern: '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d(?:\\.\\d+)?Z$',
});
const count = Type.Integer({ minimum: 0 });
const credits = Type.Number({ minimum: 0 });
const reasonCode = Type.String({ pattern: '^[A-Z][A-Z0-9_]*$', maxLength: 80 });
const cursor = Type.String({ minLength: 1, maxLength: 2048 });
const limit = Type.Optional(Type.String({ pattern: '^(?:[1-9][0-9]?|100)$' }));
export const pagination = { cursor: Type.Optional(cursor), limit };
export const page = <T extends TSchema>(item: T) => object({ items: Type.Array(item), nextCursor: nullable(cursor) });
const list = <T extends TSchema>(item: T) => object({ items: Type.Array(item) });
const snapshot = <T extends TSchema>(item: T) => Type.Union([
  object({ freshness: names('not_synced', 'unavailable', 'syncing'), items: Type.Null(), nextCursor: Type.Null(), fetchedAt: Type.Null() }),
  object({ freshness: names('current', 'stale'), items: Type.Array(item), nextCursor: nullable(cursor), fetchedAt: at }),
]);

const available = object({ available: Type.Literal(true) });
const unavailable = object({ available: Type.Literal(false), reasonCode });
const availability = Type.Union([available, unavailable]);
const availablePage = <T extends TSchema>(item: T) => Type.Union([
  object({ availability: available, items: Type.Array(item), nextCursor: nullable(cursor) }),
  object({ availability: unavailable, items: Type.Null(), nextCursor: Type.Null() }),
]);
const provider = names('github', 'azure_devops');
const runtime = names('github_cloud', 'ado_worktree');
const runningStates = ['queued', 'starting', 'running', 'waiting_input', 'publishing', 'stopping', 'needs_auth', 'needs_recovery'] as const;
const sessionState = names(...runningStates, 'unverified');
const taskState = names(...runningStates, 'completed', 'stopped', 'failed');
const account = object({
  id, host: nonempty, accountLabel: nonempty,
  state: names('connected', 'needs_auth'), entitlement: names('verified', 'unavailable', 'unverified'),
});
const person = object({ id, displayName: text });
// The nonterminal run an issue belongs to, as its parent issue or as one of its pieces' sub-issues.
const issueRun = object({ runId: id, relation: names('parent', 'piece') });
const issueRow = object({
  key: id, title: text, url, state: names('open', 'closed'),
  closeReason: Type.Optional(nullable(names('completed', 'not_planned', 'reopened'))),
  author: nullable(person), createdAt: at,
  assignees: Type.Array(person), revision: nullable(id), taskId: nullable(id),
  linkedPr: nullable(object({ key: id, url })), launch: availability, run: Type.Optional(nullable(issueRun)),
  createdInFactory: Type.Optional(Type.Boolean()),
});
const bodyText = object({ format: names('text', 'markdown', 'html'), content: text });
const editableField = Type.Union([
  object({
    name: Type.Literal('title'), required: Type.Boolean(), generation: names('available', 'unavailable'),
    value: Type.String({ maxLength: 256 }),
  }),
  object({
    name: Type.Literal('description'), required: Type.Boolean(), generation: names('available', 'unavailable'),
    value: bodyText,
  }),
  object({
    name: Type.Literal('labels'), required: Type.Boolean(), generation: names('available', 'unavailable'),
    value: Type.Array(Type.String({ minLength: 1, maxLength: 50 }), { maxItems: 100 }),
    options: Type.Array(Type.String({ minLength: 1, maxLength: 50 }), { maxItems: 2000 }),
  }),
  object({
    name: Type.Literal('assignees'), required: Type.Boolean(), generation: names('available', 'unavailable'),
    value: Type.Array(person, { maxItems: 100 }), options: Type.Array(person, { maxItems: 2000 }),
  }),
]);
const issueEdit = Type.Union([
  object({ available: Type.Literal(true), revision: id, fields: Type.Array(editableField, { minItems: 1, maxItems: 4 }) }),
  object({ available: Type.Literal(false), reasonCode }),
]);
const taskFields = { taskId: id, repoId: id, workItemKey: id, title: nullable(text), issueUrl: nullable(url) };
const task = object({ ...taskFields, state: taskState });
const usage = object({ measured: nullable(credits), unmeasuredTasks: count });
const outcomes = { activeTasks: count, completed: count, stopped: count, failed: count, draftPrs: count, credits: usage };
const terminalTaskState = names('completed', 'stopped', 'failed');
const workMode = names('github_managed', 'factory_managed', 'byoc');
const uuid = Type.String({ pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' });
const byocRunnerOption = object({
  id: uuid,
  name: Type.String({ minLength: 1, maxLength: 64 }),
  online: Type.Boolean(),
  linkPath: nullable(names('direct', 'relay')),
  capacity: count,
  runningSessions: count,
  engineAvailable: Type.Boolean(),
  isDefault: Type.Boolean(),
});
const byocQuestion = object({
  id,
  leaseId: id,
  sessionRowId: id,
  question: nonempty,
  choices: nullable(Type.Array(nonempty, { maxItems: 64 })),
  state: names('open', 'answered', 'expired', 'cancelled'),
  answer: nullable(text),
  createdAt: at,
  answeredAt: nullable(at),
});
const runState = names('planning', 'awaiting_approval', 'filing', 'working', 'waiting_for_merge', 'resolving_conflicts',
  'ready_for_review',
  'completed', 'needs_attention', 'needs_auth', 'needs_recovery', 'stopping', 'rejected', 'stopped', 'failed');
const pieceStates = ['pending', 'filed', 'blocked', 'implementing', 'in_review', 'revising', 'ready', 'merged', 'closed', 'failed',
  'needs_recovery', 'skipped'] as const;
const pieceState = names(...pieceStates);
const pieceBlocker = names('implementer_failed', 'agent_waiting', 'reviewer_failed', 'effect_uncertain',
  'prerequisite_closed', 'workflow_approval', 'deployment_approval');
const agentState = names('queued', 'in_progress', 'completed', 'failed', 'idle', 'waiting_for_user', 'timed_out', 'cancelled');
const modelName = Type.String({ minLength: 1, maxLength: 128 });
const modelChoice = object({ model: modelName, reasoningEffort: Type.Optional(Type.String({ minLength: 1, maxLength: 32 })) });
const revisionNumber = Type.Integer({ minimum: 1, maximum: 3 });
const planRevision = object({
  revision: revisionNumber, summary: text,
  pieces: Type.Array(object({ id, title: text, scope: text, acceptanceChecks: Type.Array(text), dependsOn: Type.Array(id) })),
  decision: nullable(names('approve', 'request_changes', 'reject')), feedback: nullable(text),
  documents: nullable(object({ headSha: nonempty, plan: url, adr: url })), outsideFiles: nullable(count),
});
const planRevisionDetail = object({
  ...planRevision.properties,
  decidedAt: nullable(at),
  createdAt: at,
});
const pendingItem = object({
  id: nonempty,
  kind: names('decision', 'action'),
  type: names(
    'plan_approval', 'merge_ready', 'question', 'checks_approval', 'deployment_approval',
    'retry_planning', 'retry_piece', 'retry_review', 'recheck', 'reconnect', 'runs_disabled', 'pull_closed', 'plan_incompatible',
  ),
  label: nonempty,
  detail: text,
  pieceId: nullable(id),
  pieceOrdinal: nullable(count),
  since: at,
  actionLabel: nonempty,
  externalUrl: nullable(url),
});
const runStage = names('plan', 'approve', 'build', 'review', 'resolve_conflicts', 'merge', 'held', 'done');
const conflictStage = object({
  outcome: names('skipped', 'running', 'resolved', 'failed'),
  attempts: count, maxAttempts: count, expectedBaseSha: nullable(nonempty), expectedHeadSha: nonempty,
  startedAt: at, deadlineAt: at, problemCode: nullable(reasonCode),
});
const conflictAttempt = object({
  attempt: Type.Integer({ minimum: 1 }), trigger: names('automatic', 'owner'),
  guidance: nullable(Type.String({ maxLength: 4_000 })),
  mergerModel: modelName, observedModel: nullable(modelName), expectedBaseSha: nullable(nonempty), expectedHeadSha: nonempty,
  state: names('requested', 'running', 'completed'), outcome: nullable(names('resolved', 'failed')),
  problemCode: nullable(reasonCode), problemNote: nullable(Type.String({ maxLength: 4_000 })), createdAt: at, updatedAt: at,
});
const checkState = names('awaiting_approval', 'none', 'pending', 'passed', 'failed');
const pullState = names('draft', 'ready', 'merged', 'closed');
const runUsage = object({ aiCredits: nullable(credits), premiumRequests: nullable(credits), unmeasuredSessions: count });
// A run's pieces counted by state; a state no piece is in may be left out.
const pieceCounts = Type.Partial(
  Type.Object(Object.fromEntries(pieceStates.map((state) => [state, count])) as Record<(typeof pieceStates)[number], typeof count>),
  { additionalProperties: false },
);
const runOwnership = object({
  syncMode: names('owned', 'mirrored'),
  deviceId: nullable(Type.String({ minLength: 1, maxLength: 128 })),
  deviceName: nullable(Type.String({ minLength: 1, maxLength: 64 })),
  epoch: Type.Integer({ minimum: 1 }),
});
const runRow = object({
  runId: id, workItemKey: id, title: text, issueUrl: url, state: runState, workMode, pieceCounts, liveSessions: count,
  usage: object({ measured: nullable(credits), unmeasuredSessions: count }), updatedAt: at,
  ownership: Type.Optional(runOwnership),
});
const controlRoomRun = object({
  runId: id, connectionId: id, repoId: id, repoName: nonempty, workItemKey: id, title: text, issueUrl: url,
  state: runState, workMode, stage: runStage, conflictStage: Type.Optional(nullable(conflictStage)),
  attention: nullable(object({ code: reasonCode, note: nullable(text) })),
  pendingItems: Type.Array(pendingItem),
  pull: nullable(object({ number: count, url, status: pullState })),
  pieces: Type.Array(object({
    id, ordinal: count, title: text, state: pieceState, blocker: nullable(pieceBlocker),
    checks: nullable(checkState), checkCounts: nullable(object({ passed: count, total: count })),
    round: count, openFindings: nullable(count),
  })),
  liveSessions: count,
  plannerModel: modelName,
  usage: object({ measured: nullable(credits), unmeasuredSessions: count, premiumRequests: nullable(credits) }),
  hasFailedChecks: Type.Boolean(),
  usedAllReviewRounds: Type.Boolean(),
  planRevisions: count,
  createdAt: at,
  updatedAt: at,
  ownership: Type.Optional(runOwnership),
});
const sessionRole = names('planner', 'implementer', 'reviewer', 'resolver');
const sessionOwner = Type.Union([
  object({ kind: Type.Literal('task'), taskId: id }),
  object({ kind: Type.Literal('run'), runId: id, pieceId: nullable(id), role: sessionRole }),
]);
const runDefaultsBody = object({
  workMode: nullable(workMode), plannerModel: nullable(modelName), implementerModel: nullable(modelName), reviewerModel: nullable(modelName),
  mergerModel: Type.Optional(nullable(modelName)),
});
const insightsTimeRange = names(...analyticsTimeWindowIds);
const insightsStage = names(...insightsStages);
const insightsCostBucket = names(...costBucketIds);
const insightsAggregate = object({
  runs: count,
  measuredRuns: count,
  sessions: count,
  credits: nullable(credits),
  averageCreditsPerRun: nullable(credits),
  premiumRequests: nullable(credits),
  unmeasuredRuns: count,
  unmeasuredSessions: count,
});
const insightsStageAggregate = object({ stage: insightsStage, ...insightsAggregate.properties });
const insightsCostBucketShapes = Type.Tuple([
  object({
    id: Type.Literal(costBuckets[0].id),
    label: Type.Literal(costBuckets[0].label),
    minimumCredits: Type.Literal(costBuckets[0].minimumCredits),
    maximumCreditsExclusive: Type.Literal(costBuckets[0].maximumCreditsExclusive),
    runs: count,
    credits,
  }),
  object({
    id: Type.Literal(costBuckets[1].id),
    label: Type.Literal(costBuckets[1].label),
    minimumCredits: Type.Literal(costBuckets[1].minimumCredits),
    maximumCreditsExclusive: Type.Literal(costBuckets[1].maximumCreditsExclusive),
    runs: count,
    credits,
  }),
  object({
    id: Type.Literal(costBuckets[2].id),
    label: Type.Literal(costBuckets[2].label),
    minimumCredits: Type.Literal(costBuckets[2].minimumCredits),
    maximumCreditsExclusive: Type.Literal(costBuckets[2].maximumCreditsExclusive),
    runs: count,
    credits,
  }),
  object({
    id: Type.Literal(costBuckets[3].id),
    label: Type.Literal(costBuckets[3].label),
    minimumCredits: Type.Literal(costBuckets[3].minimumCredits),
    maximumCreditsExclusive: Type.Null(),
    runs: count,
    credits,
  }),
]);
const insightsStageCredit = object({
  stage: insightsStage,
  credits: nullable(credits),
  sessions: count,
  unmeasuredSessions: count,
});
const insightsTimelineBucket = object({
  id: nonempty,
  label: nonempty,
  shortLabel: nonempty,
  startAt: at,
  endAt: at,
  partial: Type.Boolean(),
  runs: count,
  measuredRuns: count,
  sessions: count,
  credits: nullable(credits),
  unmeasuredSessions: count,
  byStage: Type.Array(object({
    stage: insightsStage, credits: nullable(credits), sessions: count, runs: count, unmeasuredSessions: count,
  })),
  byModel: Type.Array(object({
    model: nonempty, credits: nullable(credits), sessions: count, runs: count, unmeasuredSessions: count,
  })),
  byRuntime: Type.Array(object({
    workMode, credits: nullable(credits), sessions: count, runs: count, unmeasuredSessions: count,
  })),
});
const insightsRunPoint = object({
  runId: id,
  workItemKey: id,
  title: text,
  repoId: id,
  repoName: nonempty,
  state: runState,
  workMode,
  credits,
  sessions: count,
  unmeasuredSessions: count,
  bucketId: insightsCostBucket,
  updatedAt: at,
});
const insightsTopRun = object({
  runId: id,
  repoId: id,
  repoName: nonempty,
  workItemKey: id,
  title: text,
  issueUrl: url,
  state: runState,
  workMode,
  credits: nullable(credits),
  sessions: count,
  unmeasuredSessions: count,
  updatedAt: at,
  stageCredits: Type.Array(insightsStageCredit),
});
const contribution = { credits: nullable(credits), sessions: count, unmeasuredSessions: count };
const insightsRun = object({
  selection: object({
    ...contribution,
    byModelStage: Type.Array(object({ model: nonempty, stage: insightsStage, ...contribution })),
  }),
  wholeRun: object(contribution),
  runId: id, repoId: id, repoName: nonempty, workItemKey: id, title: text, issueUrl: url,
  state: runState, credits: nullable(credits), premiumRequests: nullable(credits),
  unmeasuredSessions: count, models: Type.Array(nonempty), stages: Type.Array(insightsStage),
  updatedAt: at,
  workMode: Type.Optional(workMode),
  sessions: Type.Optional(count),
  stageCredits: Type.Optional(Type.Array(insightsStageCredit)),
});
// A repository a cross-repository read leaves out because its access is unchecked.
const withheld = object({ id, connectionId: id, name: nonempty, provider });
const gitSha = Type.String({ pattern: '^[0-9a-f]{40,64}$' });
const pullFileDigest = Type.String({ pattern: '^[0-9a-f]{64}$' });
const pullFileContent = Type.Union([
  object({ state: Type.Literal('text'), text: Type.String({ maxLength: 262144 }) }),
  object({ state: Type.Union([Type.Literal('unavailable'), Type.Literal('too_large'), Type.Literal('binary'), Type.Literal('removed')]) }),
]);
const artifactBranchStatus = Type.Union([
  object({
    connectionId: id,
    branchName: Type.String({ pattern: `^${ARTIFACT_BRANCH_PREFIX}${ARTIFACT_OWNER_ALIAS_PATTERN}$` }),
    ownerAlias: Type.String({ pattern: `^${ARTIFACT_OWNER_ALIAS_PATTERN}$` }),
    state: names(...artifactBranchStates),
    reasonCode: nullable(names(...artifactBranchReasons)),
    rootCommitSha: nullable(gitSha),
    lastFactoryCommitSha: nullable(gitSha),
    observedHeadSha: nullable(gitSha),
    lastVerifiedAt: nullable(at),
    pendingMetadataCount: Type.Optional(count),
  }),
  object({
    connectionId: id,
    branchName: Type.Null(),
    ownerAlias: Type.Null(),
    state: Type.Literal('needs_recovery'),
    reasonCode: Type.Literal('OWNER_ALIAS_UNAVAILABLE'),
    rootCommitSha: Type.Null(),
    lastFactoryCommitSha: Type.Null(),
    observedHeadSha: Type.Null(),
    lastVerifiedAt: nullable(at),
    pendingMetadataCount: Type.Optional(count),
  }),
]);

const localFailureCategory = names(
  'auth', 'startup', 'permission_denied', 'tool_error', 'stalled',
  'timeout', 'process_exit', 'validation', 'interrupted', 'unknown',
);
const localPassKind = names(
  'planner_initial', 'planner_revise', 'planner_fix', 'planner_replan',
  'implement_piece', 'review_piece', 'fix_piece', 'resolve_conflicts', 'fix_visual_evidence',
);
const localTurnStatus = names('queued', 'running', 'completed', 'failed', 'timed_out', 'aborted');
const localTurnStatusTransition = object({
  status: nonempty,
  at,
  note: Type.Optional(text),
});
const localSessionDetail = object({
  passKind: localPassKind,
  status: localTurnStatus,
  startedAt: nullable(at),
  endedAt: nullable(at),
  durationMs: nullable(count),
  failureCategory: nullable(localFailureCategory),
  errorCode: nullable(nonempty),
  errorNote: nullable(text),
  errorDetail: nullable(text),
  exitCode: nullable(Type.Integer()),
  exitSignal: nullable(nonempty),
  retryCount: count,
  toolCallCount: count,
  failedToolCount: count,
  promptSummary: nullable(text),
  lastOutputExcerpt: nullable(text),
  agentPackage: nullable(nonempty),
  agentName: nullable(nonempty),
  agentSkills: Type.Array(nonempty),
  agentScripts: Type.Array(nonempty),
  statusHistory: Type.Array(localTurnStatusTransition, { maxItems: 64 }),
});
const activityLimit = Type.Optional(Type.String({ pattern: '^(?:[1-9][0-9]?|[1-4][0-9]{2}|500)$' }));
const activitySeq = Type.Optional(Type.String({ pattern: '^(?:0|[1-9][0-9]{0,14})$' }));
const runActivityLevel = Type.Enum(['error', 'warn', 'info', 'debug', 'trace']);
const runActivityCategory = Type.Enum([
  'lifecycle', 'tool', 'subagent', 'skill', 'message', 'reasoning',
  'permission', 'hook', 'mcp', 'context', 'usage', 'error', 'other',
]);
const runActivityStatus = Type.Enum(['running', 'succeeded', 'failed', 'denied', 'cancelled', 'info']);
const runActivityRuntimeSource = Type.Enum(['factory_managed', 'byoc', 'github_managed', 'engine']);
const activityCategoryAtom = 'lifecycle|tool|subagent|skill|message|reasoning|permission|hook|mcp|context|usage|error|other';
const runActivityQuery = object({
  minLevel: Type.Optional(runActivityLevel),
  categories: Type.Optional(Type.String({
    pattern: `^(?:${activityCategoryAtom})(?:,(?:${activityCategoryAtom}))*$`,
    maxLength: 256,
  })),
  sessionId: Type.Optional(id),
  pieceId: Type.Optional(id),
  afterSeq: activitySeq,
  beforeSeq: activitySeq,
  tail: Type.Optional(names('1', 'true')),
  limit: activityLimit,
});
const runActivityEvent = object({
  seq: count,
  eventId: nonempty,
  parentEventId: nullable(nonempty),
  pieceId: nullable(id),
  sessionRowId: nullable(id),
  runtimeSource: runActivityRuntimeSource,
  sdkType: nonempty,
  category: runActivityCategory,
  level: runActivityLevel,
  status: runActivityStatus,
  title: text,
  occurredAt: at,
  payload: Type.Record(Type.String(), Type.Unknown()),
});
const runActivity = object({
  runId: id,
  workMode,
  live: Type.Boolean(),
  finalized: Type.Boolean(),
  mirrored: Type.Boolean(),
  sessions: Type.Array(object({
    id,
    sessionId: nullable(nonempty),
    role: sessionRole,
    pieceId: nullable(id),
    model: modelName,
    passKind: nullable(localPassKind),
    agentName: nullable(nonempty),
    state: nullable(agentState),
    failureCategory: nullable(localFailureCategory),
    startedAt: nullable(at),
    endedAt: nullable(at),
  })),
  levelCounts: object({
    error: count,
    warn: count,
    info: count,
    debug: count,
    trace: count,
  }),
  events: Type.Array(runActivityEvent, { maxItems: 500 }),
  firstSeq: nullable(count),
  nextSeq: nullable(count),
  hasEarlier: Type.Boolean(),
  hasMore: Type.Boolean(),
});

export const ApiSchemas = {
  empty: object({}),
  syncRequest: object({ trigger: Type.Optional(names('manual', 'automatic')) }),
  problem: object({
    type: Type.Literal('about:blank'), title: nonempty, status: Type.Integer({ minimum: 400, maximum: 599 }),
    code: reasonCode, requestId: nonempty,
    fields: Type.Optional(Type.Array(object({ field: nonempty, code: reasonCode }))),
    existingId: Type.Optional(id),
  }),
  byId: object({ id }),
  byKey: object({ id, key: id }),
  byRunQuestion: object({ id, questionId: id }),
  providerPath: object({ provider: names('github', 'azure-devops') }),
  paging: object(pagination),
  issueQuery: object({ state: names('open', 'closed', 'archived'), ...pagination }),
  issueDetailQuery: object({ commentCursor: Type.Optional(cursor), limit }),
  issueCreateOptionsQuery: object({ page: Type.Optional(Type.String({ pattern: '^[1-9][0-9]{0,5}$' })) }),
  prQuery: object({ state: names('active', 'closed'), ...pagination }),
  taskQuery: object({ state: Type.Literal('active'), ...pagination }),
  optionsQuery: object({ copilotAccountId: Type.Optional(id), includeModels: Type.Optional(Type.Literal('1')) }),
  callbackQuery: Type.Union([
    Type.Object({ state: cursor, code: nonempty, error: Type.Optional(Type.Never()) }),
    Type.Object({ state: cursor, error: nonempty, code: Type.Optional(Type.Never()) }),
  ]),
  health: object({ status: names('ok', 'unavailable') }),
  build: object({ revision: nullable(Type.String({ pattern: '^[a-f0-9]{40}$' })), builtAt: nullable(at), runUrl: nullable(url) }),
  csrf: object({ csrfToken: nonempty }),
  me: object({
    user: object({ ...person.properties, avatarUrl: nullable(url) }),
    accounts: Type.Array(object({ id, provider, host: nonempty, accountLabel: nonempty, avatarUrl: nullable(url) })),
  }),
  hosts: list(object({ id, label: nonempty, hostname: nonempty })),
  authorizationIntent: Type.Union([
    object({ intent: Type.Literal('sign_in'), hostId: id }),
    object({ intent: Type.Literal('connect'), repositoryUrl: url }),
    object({ intent: Type.Literal('reconnect'), connectionId: id }),
    object({ intent: Type.Literal('link_copilot'), hostId: id }),
    object({ intent: Type.Literal('reconnect_copilot'), copilotAccountId: id }),
  ]),
  authorizationStarted: object({ authorizationUrl: url }),
  copilotAccounts: object({ items: Type.Array(account), defaultAccountId: nullable(id) }),
  copilotCatalog: object({
    models: nullable(Type.Array(object({
      id: nonempty, name: nonempty, policy: names('enabled', 'disabled', 'unconfigured', 'unknown'),
      reasoning: Type.Array(nonempty), defaultReasoning: nullable(nonempty),
      tokenPricing: Type.Optional(object({
        unit: names('ai_credits', 'nano_aiu'), batchSize: Type.Integer({ minimum: 1 }),
        inputPrice: nullable(credits), outputPrice: nullable(credits),
      })),
    }))),
    quota: nullable(Type.Array(object({
      kind: names('chat', 'completions', 'premium_interactions'), unit: Type.Literal('requests'),
      used: credits, limit: nullable(credits), unlimited: Type.Boolean(), resetsAt: nullable(at),
    }))),
    credits: nullable(Type.Union([
      object({
        unit: Type.Literal('ai_credits'), used: credits, limit: nullable(credits),
        unlimited: Type.Literal(false), resetsAt: nullable(at),
      }),
      object({
        unit: Type.Literal('ai_credits'), used: credits, limit: Type.Null(),
        unlimited: Type.Literal(true), resetsAt: nullable(at),
      }),
    ])),
  }),
  copilotDefault: object({ accountId: nullable(id) }),
  artifactBranchStatus,
  connections: list(object({
    id, repoId: id, name: nonempty, provider, host: nonempty, repositoryUrl: url, accountLabel: nonempty,
    state: names('connected', 'needs_auth', 'removing'), access: names('checked', 'unchecked', 'denied'),
    artifactBranch: Type.Optional(nullable(artifactBranchStatus)),
  })),
  accessCheck: object({ connectionId: Type.Optional(id) }),
  issues: snapshot(issueRow),
  issue: object({
    issue: issueRow, description: bodyText, edit: issueEdit, fields: Type.Array(object({ label: text, value: text })),
    related: Type.Array(object({ label: text, url })),
    comments: page(object({ id, author: nullable(person), createdAt: at, body: bodyText })),
  }),
  pullRequests: snapshot(object({
    key: id, title: text, url, sourceBranch: nonempty, targetBranch: nonempty, state: names('active', 'merged', 'closed'),
    draft: Type.Boolean(), author: nullable(person), origin: names('mine', 'other', 'factory', 'unknown'),
    session: nullable(Type.Union([
      object({ kind: Type.Literal('github_cloud'), url }),
      object({ kind: Type.Literal('ado_worktree'), id }),
    ])),
  })),
  operation: object({
    id, kind: names('sync_connection', 'remove_connection', 'task_input', 'archive_task', 'plan_decision', 'run_action', 'stop_run'),
    state: names('queued', 'running', 'completed', 'partial', 'failed', 'needs_recovery'),
    problemCode: nullable(reasonCode),
    sources: Type.Optional(Type.Array(object({
      name: names('work_items', 'pull_requests', 'sessions'),
      state: names('pending', 'updated', 'unchanged', 'failed', 'unavailable'),
    }))),
  }),
  tasks: page(task),
  activeSessions: object({
    repositories: Type.Array(object({ id, name: nonempty, provider })),
    unchecked: Type.Array(withheld),
    // A run session names its piece's sub-issue, or the parent issue for the planner. A run's row also names its connection,
    // where the portal shows the run.
    sessions: Type.Array(object({
      sessionId: id, owner: sessionOwner, repoId: id, workItemKey: id, title: nullable(text), issueUrl: nullable(url), state: sessionState,
      blocker: nullable(names('repo_auth', 'copilot_auth', 'recovery', 'plan_approval', 'checks_approval', 'deployment_approval',
        'agent_waiting')),
      connectionId: Type.Optional(id),
    })),
  }),
  unlinkedSessions: availablePage(object({ id, runtimeKind: runtime, title: nullable(text), url: nullable(url) })),
  task: object({
    task, sessionState: nullable(sessionState), observedAt: nullable(at),
    sessionUrl: Type.Optional(url),
    cloudStatusAvailable: Type.Optional(Type.Literal(true)),
    sdkUsage: Type.Optional(object({ observedAt: at, nanoAiu: nullable(count), premiumRequests: nullable(credits) })),
    pendingQuestion: nullable(object({ id, text })),
    actions: object({ context: availability, answer: availability, archive: availability }),
    draftPrUrl: nullable(url),
  }),
  cloudTaskStatus: object({
    state: nullable(names('queued', 'in_progress', 'completed', 'failed', 'idle', 'waiting_for_user', 'timed_out', 'cancelled')),
    usage: Type.Optional(object({ unit: names('ai_credits', 'premium_requests'), amount: credits })),
    recordableOutcome: Type.Optional(terminalTaskState),
  }),
  recordCloudOutcome: object({ expectedState: terminalTaskState }),
  recordedCloudOutcome: object({ state: terminalTaskState }),
  activity: availablePage(object({ id, at, kind: id, summary: text })),
  taskOptions: object({
    copilotAccountId: nullable(id), launch: availability, featureBranch: availability,
    modelPicker: Type.Optional(Type.Literal(true)),
    models: object({
      availability, items: Type.Array(object({ id, name: text, supportedEfforts: Type.Array(nonempty) })),
    }),
  }),
  statistics: object({
    ...outcomes, repositories: Type.Array(object({ repoId: id, name: nonempty, ...outcomes })), unchecked: Type.Array(withheld),
    weekly: Type.Array(object({
      weekStart: Type.String({ format: 'date' }), completed: nullable(count), credits: nullable(credits),
    })),
    runs: Type.Optional(object({ active: count, completed: count, deliveredPrs: count, usage: runUsage })),
  }),
  startTask: object({
    startRequestId: id, workItemKey: id, copilotAccountId: id,
    overrides: Type.Optional(object({
      model: Type.Optional(nonempty), reasoningEffort: Type.Optional(nonempty),
      featureBranch: Type.Optional(nonempty), extraInstructions: Type.Optional(text),
    })),
  }),
  taskInput: Type.Union([
    object({ requestId: id, kind: Type.Literal('context'), text: nonempty }),
    object({ requestId: id, kind: Type.Literal('answer'), questionId: id, text: nonempty }),
  ]),
  confirmed: object({ confirmed: Type.Literal(true) }),
  closeIssue: object({ confirmed: Type.Literal(true), expectedRevision: Type.Optional(id) }),
  createIssue: object({
    title: Type.String({ minLength: 1, maxLength: 256 }),
    body: Type.Optional(Type.String({ maxLength: 65536 })),
    labels: Type.Optional(Type.Array(nonempty, { maxItems: 20 })),
    attachmentBatchId: Type.Optional(id),
    attachmentReceiptIds: Type.Optional(Type.Array(id, { maxItems: ATTACHMENT_MAX_COUNT })),
  }),
  issueCreateOptions: object({
    labels: Type.Array(Type.String({ minLength: 1, maxLength: 50 }), { maxItems: 100 }),
    hasMore: Type.Boolean(),
  }),
  updateIssue: object({
    requestId: id,
    expectedRevision: id,
    changes: Type.Object({
      title: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
      body: Type.Optional(Type.String({ maxLength: 65536 })),
      labels: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 50 }), { maxItems: 100 })),
      assignees: Type.Optional(Type.Array(id, { maxItems: 100 })),
    }, { additionalProperties: false, minProperties: 1 }),
  }),
  draftIssue: object({
    prompt: Type.Optional(Type.String({ maxLength: 4000 })),
    title: Type.Optional(Type.String({ maxLength: 256 })),
    body: Type.Optional(Type.String({ maxLength: 20_000 })),
    labels: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 50 }), { maxItems: 10 })),
    mode: Type.Optional(names('generate', 'enhance')),
  }),
  draftIssueField: object({
    field: names('title', 'description', 'labels', 'assignees'),
    issueKey: Type.Optional(id),
    labelPage: Type.Optional(Type.Integer({ minimum: 1, maximum: 999999 })),
    prompt: Type.Optional(Type.String({ maxLength: 4000 })),
    title: Type.Optional(Type.String({ maxLength: 256 })),
    body: Type.Optional(Type.String({ maxLength: 20_000 })),
    labels: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 50 }), { maxItems: 100 })),
    assignees: Type.Optional(Type.Array(id, { maxItems: 100 })),
  }),
  draftedIssue: object({
    title: Type.String({ minLength: 1, maxLength: 256 }),
    body: Type.String({ minLength: 1, maxLength: 20_000 }),
    labels: Type.Array(Type.String({ minLength: 1, maxLength: 50 }), { maxItems: 10 }),
  }),
  draftedIssueField: Type.Union([
    object({ field: Type.Literal('title'), value: Type.String({ minLength: 1, maxLength: 256 }) }),
    object({ field: Type.Literal('description'), value: Type.String({ minLength: 1, maxLength: 20_000 }) }),
    object({
      field: Type.Literal('labels'),
      value: Type.Array(Type.String({ minLength: 1, maxLength: 50 }), { maxItems: 100 }),
    }),
    object({ field: Type.Literal('assignees'), value: Type.Array(id, { maxItems: 100 }) }),
  ]),
  issueCreated: object({ issue: issueRow, description: bodyText }),
  issueUpdated: object({ issue: issueRow }),
  taskAccepted: object({ taskId: id, state: Type.Literal('queued') }),
  operationAccepted: object({ operationId: id }),
  issueClosed: object({ issue: object({ ...issueRow.properties, state: Type.Literal('closed') }) }),
  runOptionsQuery: object({ copilotAccountId: Type.Optional(id) }),
  runOptions: object({
    copilotAccountId: nullable(id), start: availability,
    workModes: object({ github_managed: availability, factory_managed: availability, byoc: Type.Optional(availability) }),
    byocRunners: Type.Optional(Type.Array(byocRunnerOption)),
    models: object({ availability, items: Type.Array(object({
      id: modelName, name: text, family: nonempty, supportedEfforts: Type.Array(nonempty), workModes: Type.Array(workMode),
    })) }),
    defaults: nullable(object({
      workMode, planner: modelChoice, implementer: modelChoice, reviewer: modelChoice, merger: Type.Optional(modelChoice),
    })),
    limits: object({
      maxPieces: count, maxParallel: count, maxPlanRevisions: count, maxReviewRounds: count,
      maxConflictAttempts: count, conflictStageMs: count,
    }),
  }),
  startRun: object({ startRequestId: id, workItemKey: id, copilotAccountId: id, workMode,
    runnerId: Type.Optional(uuid),
    planner: Type.Optional(modelChoice), implementer: Type.Optional(modelChoice), reviewer: Type.Optional(modelChoice),
    merger: Type.Optional(modelChoice),
    customInstructions: Type.Optional(Type.String({ maxLength: 4_000, pattern: '^[^\\u0000]*$' })) }),
  runAccepted: object({ runId: id, state: Type.Literal('planning') }),
  runQuery: object({ state: Type.Literal('active'), ...pagination }),
  runsOverviewQuery: object({
    days: Type.Optional(names('7', '30')),
    range: Type.Optional(insightsTimeRange),
    repoId: Type.Optional(id),
  }),
  runs: page(runRow),
  runsOverview: object({
    days: count,
    range: Type.Optional(insightsTimeRange),
    repositories: Type.Array(object({ id, connectionId: id, name: nonempty, provider })),
    unchecked: Type.Array(withheld),
    runs: Type.Array(controlRoomRun),
    summary: object({
      runsInFlight: count,
      activeSessions: count,
      needsYouRuns: count,
      needsYouHasDecision: Type.Boolean(),
      oldestWaitAt: nullable(at),
      prsOpened: count,
      prsMerged: count,
      prsClosedUnmerged: count,
      credits: object({ measured: nullable(credits), unmeasuredSessions: count, premiumRequests: nullable(credits) }),
      medianCreditsPerMergedPr: object({ value: nullable(credits), sampleSize: count }),
      dailyCredits: Type.Array(object({
        date: nonempty, credits: nullable(credits), unmeasuredSessions: count, partial: Type.Boolean(),
      })),
      dailyRunsInFlight: Type.Array(object({ date: Type.String({ format: 'date' }), count })),
      models: Type.Array(object({
        model: modelName, role: sessionRole, source: names('chosen', 'provider', 'configured', 'unknown'),
        credits: nullable(credits), sessions: count, unmeasuredSessions: count,
      })),
      friction: object({
        usedAllReviewRounds: count, failedChecks: count, agentQuestions: count,
        planRevisionsRequested: count, strayChanges: count, retries: count,
      }),
    }),
  }),
  insightsQuery: object({ range: insightsTimeRange, repoId: Type.Optional(id) }),
  insights: object({
    range: insightsTimeRange,
    repositories: Type.Array(object({ id, connectionId: id, name: nonempty, provider })),
    unchecked: Type.Array(withheld),
    totals: insightsAggregate,
    models: Type.Array(object({ model: nonempty, ...insightsAggregate.properties })),
    stages: Type.Array(insightsStageAggregate),
    attributedStages: Type.Optional(Type.Array(insightsStageAggregate)),
    modelStages: Type.Array(object({
      model: nonempty, stage: insightsStage, ...insightsAggregate.properties,
    })),
    costBuckets: insightsCostBucketShapes,
    timeline: Type.Optional(Type.Array(insightsTimelineBucket)),
    priorTotals: Type.Optional(object({
      ...insightsAggregate.properties,
      timelineCredits: Type.Array(nullable(credits)),
    })),
    distribution: Type.Optional(object({
      medianCredits: nullable(credits),
      p90Credits: nullable(credits),
      runPoints: Type.Array(insightsRunPoint),
    })),
    topRuns: Type.Optional(Type.Array(insightsTopRun)),
    repoBreakdown: Type.Optional(Type.Array(object({
      repoId: id, repoName: nonempty, runs: count, measuredRuns: count, sessions: count,
      credits: nullable(credits), unmeasuredSessions: count,
    }))),
    runtimes: Type.Optional(Type.Array(object({
      workMode, runs: count, measuredRuns: count, sessions: count,
      credits: nullable(credits), unmeasuredSessions: count,
    }))),
    outcomes: Type.Optional(Type.Array(object({
      state: runState, runs: count, credits: nullable(credits), unmeasuredSessions: count,
    }))),
  }),
  insightsRunsQuery: object({
    range: insightsTimeRange,
    provider: Type.Optional(names(...modelProviders)),
    repoId: Type.Optional(id),
    model: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    stage: Type.Optional(insightsStage),
    bucket: Type.Optional(insightsCostBucket),
    from: Type.Optional(at),
    to: Type.Optional(at),
    workMode: Type.Optional(workMode),
    state: Type.Optional(runState),
    excludeUnknown: Type.Optional(Type.Literal('1')),
    ...pagination,
  }),
  insightsRuns: page(insightsRun),
  runDetail: object({
    run: runRow, conflictStage: Type.Optional(nullable(conflictStage)),
    runnerId: Type.Optional(nullable(uuid)),
    byocQuestions: Type.Optional(Type.Array(byocQuestion)),
    ownership: Type.Optional(runOwnership),
    duplicateCollisionRunId: Type.Optional(nullable(id)),
    duplicateCollisionSyncMode: Type.Optional(nullable(names('owned', 'mirrored'))),
    conflictAttempts: Type.Optional(Type.Array(conflictAttempt, { maxItems: 100 })),
    pull: nullable(object({ number: count, url, draft: Type.Optional(Type.Boolean()) })),
    meta: Type.Optional(object({ connectionId: id, repoId: id, repoName: nonempty, startedBy: nonempty, createdAt: at })),
    planner: object({ model: modelName, reasoningEffort: nullable(nonempty) }),
    implementer: object({ model: modelName, reasoningEffort: nullable(nonempty) }),
    reviewer: object({ model: modelName, reasoningEffort: nullable(nonempty), sameFamily: Type.Boolean() }),
    merger: Type.Optional(object({ model: modelName, reasoningEffort: nullable(nonempty) })),
    attention: nullable(object({ code: reasonCode, note: nullable(text) })),
    pendingItems: Type.Optional(Type.Array(pendingItem)),
    plan: nullable(planRevision), previousPlan: nullable(planRevision),
    revisions: Type.Optional(Type.Array(planRevisionDetail)),
    revisionsLeft: count,
    pieces: Type.Array(object({
      id, ordinal: count, title: text, state: pieceState, blocker: nullable(pieceBlocker), dependsOn: Type.Array(id),
      label: nullable(text), issue: nullable(object({ number: count, url })),
      pr: nullable(object({ number: count, url, headSha: nonempty })),
      checks: nullable(names('awaiting_approval', 'none', 'pending', 'passed', 'failed')),
      checkCounts: nullable(object({ passed: count, total: count })),
      round: count, openFindings: nullable(count),
      // The latest round's verdict, and what it found.
      review: nullable(object({
        verdict: names('approve', 'changes_requested'),
        findings: Type.Array(object({
          severity: names('high', 'medium', 'low'), path: text, line: Type.Optional(Type.Integer({ minimum: 1 })), summary: text,
        }), { maxItems: 20 }),
      })),
      // What the factory noted about why the implementer or the reviewer failed, such as the error GitHub reported.
      blockerNote: nullable(text),
      // An informational note on the piece, such as plan documents changed after approval or a review that changed code.
      note: nullable(text),
      // The piece's pull requests that were closed without merging, oldest first; a replacement closes the same sub-issue.
      previousPrs: Type.Array(object({ number: count, url })),
      actions: object({ retryPiece: availability, retryReview: availability, skipPiece: Type.Optional(availability) }),
    })),
    sessions: Type.Array(object({
      id, sessionId: Type.Optional(nullable(nonempty)), role: sessionRole, pieceId: nullable(id), model: modelName,
      state: nullable(agentState), observedAt: nullable(at), url: nullable(url),
      usage: nullable(object({ source: names('tasks_api', 'sdk'), aiCredits: nullable(credits), premiumRequests: nullable(credits) })),
      local: Type.Optional(localSessionDetail),
    })),
    costs: Type.Optional(Type.Array(object({
      sessionId: id, role: sessionRole, pieceId: nullable(id), aiCredits: nullable(credits), premiumRequests: nullable(credits),
      source: Type.Optional(nullable(names('tasks_api', 'sdk'))),
    }))),
    costTotals: Type.Optional(runUsage),
    actions: object({ approve: availability, requestChanges: availability, reject: availability,
      retryPlanning: availability, retryConflicts: Type.Optional(availability),
      retryVisualEvidence: Type.Optional(availability), recheck: availability,
      merge: Type.Optional(availability), stop: availability }),
    activity: Type.Array(object({ at, kind: id, label: text, pieceId: nullable(id) })),
    observedAt: nullable(at),
  }),
  planDecision: Type.Union([
    object({ requestId: id, revision: revisionNumber, decision: Type.Literal('approve') }),
    object({ requestId: id, revision: revisionNumber, decision: Type.Literal('request_changes'),
      feedback: Type.String({ minLength: 1, maxLength: 4000, pattern: '\\S' }) }),
    object({ requestId: id, revision: revisionNumber, decision: Type.Literal('reject') }),
  ]),
  runAction: Type.Union([
    object({ requestId: id, action: Type.Literal('recheck') }),
    object({
      requestId: id, action: names('retry_planning', 'retry_visual_evidence', 'retry_conflicts'),
      guidance: Type.Optional(Type.String({ minLength: 1, maxLength: 4000 })),
    }),
    object({
      requestId: id, action: names('retry_review', 'retry_piece'), pieceId: id,
      guidance: Type.Optional(Type.String({ minLength: 1, maxLength: 4000 })),
    }),
    object({ requestId: id, action: Type.Literal('skip_piece'), pieceId: id }),
  ]),
  mergeRun: object({ requestId: id, method: Type.Enum(['squash', 'merge', 'rebase']), expectedHeadSha: nonempty }),
  answerRunQuestion: object({ answer: Type.String({ minLength: 1, maxLength: 4000, pattern: '\\S' }) }),
  byocQuestion,
  runActivityLevel,
  runActivityCategory,
  runActivityStatus,
  runActivityQuery,
  runActivityEvent,
  runActivity,
  runPullFileQuery: object({ headSha: gitSha, baseSnapshot: pullFileDigest, fileId: pullFileDigest, fileProof: pullFileDigest }),
  runPullFile: object({ headSha: gitSha, fileId: pullFileDigest, source: pullFileContent, diff: pullFileContent }),
  runPull: object({
    pull: nullable(object({
      number: count,
      url,
      title: text,
      state: names('open', 'closed'),
      draft: Type.Boolean(),
      merged: Type.Boolean(),
      mergeable: nullable(Type.Boolean()),
      mergeableState: nullable(text),
      headRef: nonempty,
      baseRef: nonempty,
      baseSnapshot: Type.Optional(pullFileDigest),
      headSha: nonempty,
      additions: nullable(count),
      deletions: nullable(count),
      changedFiles: nullable(count),
      files: Type.Array(object({
        path: nonempty, previousPath: nullable(nonempty), fileId: Type.Optional(pullFileDigest), fileProof: Type.Optional(pullFileDigest),
      })),
      filesComplete: Type.Boolean(),
      checks: object({
        passed: count,
        failed: count,
        pending: count,
        total: count,
        items: Type.Array(object({ name: text, status: nonempty, conclusion: nullable(text), url: nullable(url) })),
      }),
      documents: object({
        plan: nullable(Type.String()),
        adr: nullable(Type.String()),
        planTruncated: Type.Optional(Type.Boolean()),
        adrTruncated: Type.Optional(Type.Boolean()),
      }),
    })),
  }),
  runOwnership,
  takeoverPreview: object({
    runId: id,
    state: runState,
    workMode,
    ownerDeviceName: nullable(Type.String({ minLength: 1, maxLength: 64 })),
    epoch: Type.Integer({ minimum: 1 }),
    snapshotBlobSha: gitSha,
    lastSnapshotAt: at,
    liveDeviceWarning: Type.Boolean(),
    provenanceVerified: Type.Boolean(),
    provenanceReason: nullable(reasonCode),
    models: object({
      planner: modelName,
      implementer: modelName,
      reviewer: modelName,
      merger: modelName,
    }),
    customInstructions: nullable(Type.String({ maxLength: 4_000 })),
    pendingFeedback: nullable(Type.String({ maxLength: 4_000 })),
    pieceRetryGuidance: Type.Array(object({
      pieceId: id,
      title: text,
      guidance: Type.String({ minLength: 1, maxLength: 4_000 }),
    }), { maxItems: 20 }),
    conflictGuidance: nullable(Type.String({ maxLength: 4_000 })),
  }),
  takeoverRun: object({
    requestId: id,
    expectedEpoch: Type.Integer({ minimum: 1 }),
    expectedBlobSha: Type.Optional(gitSha),
    copilotAccountId: id,
    intent: Type.Optional(names('resume', 'stop')),
    clearGuidance: Type.Optional(Type.Boolean()),
  }),
  runDefaults: runDefaultsBody,
  job: JobDto,
  jobExecution: JobExecutionDto,
  jobRepositoryStatus: JobRepositoryStatusDto,
  jobsList: JobsListResponse,
  jobsSyncRequest: JobsSyncRequest,
  jobsSyncResponse: JobsSyncResponse,
  createJob: CreateJobRequest,
  updateJobContract: UpdateJobContractRequest,
  saveJobVersion: SaveJobVersionRequest,
  setJobStatus: SetJobStatusRequest,
  deleteJob: DeleteJobRequest,
  deleteJobResponse: DeleteJobResponse,
  triggerJobRun: TriggerJobRunRequest,
  resolveJobDraft: ResolveJobDraftRequest,
  artifactBranchDriftQuery: ArtifactBranchDriftQuery,
  artifactBranchDrift: ArtifactBranchDriftResponse,
} as const;

export type ApiDto<K extends keyof typeof ApiSchemas> = Static<(typeof ApiSchemas)[K]>;
export type ApiProblem = ApiDto<'problem'>;
export type ActiveSessionSummary = ApiDto<'activeSessions'>;
export type StartTask = ApiDto<'startTask'>;
export type OperationView = ApiDto<'operation'>;
export type AuthorizationIntent = ApiDto<'authorizationIntent'>;
export type ArtifactBranchStatus = ApiDto<'artifactBranchStatus'>;
