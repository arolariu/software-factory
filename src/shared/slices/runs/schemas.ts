import Type, { type Static } from 'typebox';
import { ANALYTICS_TIME_WINDOW_IDS } from '../insights/constants.js';
import { localIssueLink, localReviewLink } from '../repo-connectors/local-git.js';
import {
  at,
  availability,
  id,
  names,
  nullable,
  page,
  pagination,
  reasonCodeSchema as reasonCode,
  strictObject,
  urlSchema as url,
} from '../../core/schemas.js';
import { WithheldRepositorySchema } from '../tasks/schemas.js';
import {
  ACTIVITY_LIMIT_PATTERN,
  ACTIVITY_SEQ_PATTERN,
  BYOC_QUESTION_CHOICES_MAX_ITEMS,
  GIT_SHA_PATTERN,
  LOCAL_FAILURE_CATEGORIES,
  LOCAL_PASS_KINDS,
  LOCAL_STATUS_HISTORY_MAX_ITEMS,
  LOCAL_TURN_STATUSES,
  PIECE_BLOCKERS,
  PIECE_STATES,
  PULL_FILE_DIGEST_PATTERN,
  RUN_ACTIVITY_CATEGORIES,
  RUN_ACTIVITY_EVENTS_MAX_ITEMS,
  RUN_ACTIVITY_LEVELS,
  RUN_ACTIVITY_RUNTIME_SOURCES,
  RUN_ACTIVITY_STATUSES,
  RUN_AGENT_STATES,
  RUN_CHECK_STATES,
  RUN_CONFLICT_ATTEMPTS_MAX_ITEMS,
  RUN_DEVICE_ID_MAX_LENGTH,
  RUN_DEVICE_NAME_MAX_LENGTH,
  RUN_FINDINGS_MAX_ITEMS,
  RUN_GUIDANCE_MAX_LENGTH,
  RUN_LIMITS,
  RUN_MERGE_METHODS,
  RUN_MODEL_NAME_MAX_LENGTH,
  RUN_PULL_FILE_TEXT_MAX_LENGTH,
  RUN_PULL_STATES,
  RUN_REASONING_EFFORT_MAX_LENGTH,
  RUN_SESSION_ROLES,
  RUN_STAGES,
  RUN_STATES,
  RUN_SYNC_MODES,
  RUN_WORK_MODES,
  UUID_PATTERN,
} from './constants.js';

const object = strictObject;
const text = Type.String();
const nonempty = Type.String({ minLength: 1 });
const count = Type.Integer({ minimum: 0 });
const credits = Type.Number({ minimum: 0 });
const provider = names('github', 'azure_devops', 'local_git');
const issueLocation = Type.Union([url, localIssueLink]);
const reviewLocation = Type.Union([url, localReviewLink]);
const workMode = names(...RUN_WORK_MODES);
const uuid = Type.String({ pattern: UUID_PATTERN });
const runState = names(...RUN_STATES);
const pieceState = names(...PIECE_STATES);
const pieceBlocker = names(...PIECE_BLOCKERS);
const agentState = names(...RUN_AGENT_STATES);
const sessionRole = names(...RUN_SESSION_ROLES);
const runStage = names(...RUN_STAGES);
const checkState = names(...RUN_CHECK_STATES);
const pullState = names(...RUN_PULL_STATES);
const modelName = Type.String({ minLength: 1, maxLength: RUN_MODEL_NAME_MAX_LENGTH });
const modelChoice = object({
  model: modelName,
  reasoningEffort: Type.Optional(Type.String({ minLength: 1, maxLength: RUN_REASONING_EFFORT_MAX_LENGTH })),
});
const revisionNumber = Type.Integer({ minimum: 1, maximum: RUN_LIMITS.maxPlanRevisions });
const insightsTimeRange = names(...ANALYTICS_TIME_WINDOW_IDS);
const gitSha = Type.String({ pattern: GIT_SHA_PATTERN });
const pullFileDigest = Type.String({ pattern: PULL_FILE_DIGEST_PATTERN });
const localFailureCategory = names(...LOCAL_FAILURE_CATEGORIES);
const localPassKind = names(...LOCAL_PASS_KINDS);
const localTurnStatus = names(...LOCAL_TURN_STATUSES);

const byocRunnerOption = object({
  id: uuid,
  name: Type.String({ minLength: 1, maxLength: RUN_DEVICE_NAME_MAX_LENGTH }),
  online: Type.Boolean(),
  linkPath: nullable(names('direct', 'relay')),
  capacity: count,
  runningSessions: count,
  engineAvailable: Type.Boolean(),
  isDefault: Type.Boolean(),
});

/** Wire schema for an interactive question raised by a BYOC runner session. */
export const ByocQuestionSchema = object({
  id,
  leaseId: id,
  sessionRowId: id,
  question: nonempty,
  choices: nullable(Type.Array(nonempty, { maxItems: BYOC_QUESTION_CHOICES_MAX_ITEMS })),
  state: names('open', 'answered', 'expired', 'cancelled'),
  answer: nullable(text),
  createdAt: at,
  answeredAt: nullable(at),
});
export type ByocQuestionDto = Static<typeof ByocQuestionSchema>;

/** Route parameter schema for `/api/runs/:id/questions/:questionId`. */
export const ByRunQuestionParams = object({ id, questionId: id });
export type ByRunQuestionParamsDto = Static<typeof ByRunQuestionParams>;

const planRevision = object({
  revision: revisionNumber,
  summary: text,
  pieces: Type.Array(
    object({
      id,
      title: text,
      scope: text,
      acceptanceChecks: Type.Array(text),
      dependsOn: Type.Array(id),
    }),
  ),
  decision: nullable(names('approve', 'request_changes', 'reject')),
  feedback: nullable(text),
  documents: nullable(object({ headSha: nonempty, plan: url, adr: url })),
  outsideFiles: nullable(count),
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
    'plan_approval',
    'piece_decision',
    'phase_hold',
    'merge_ready',
    'question',
    'checks_approval',
    'deployment_approval',
    'retry_planning',
    'retry_piece',
    'retry_review',
    'recheck',
    'reconnect',
    'runs_disabled',
    'pull_closed',
    'plan_incompatible',
  ),
  label: nonempty,
  detail: text,
  pieceId: nullable(id),
  pieceOrdinal: nullable(count),
  decisionId: Type.Optional(id),
  holdId: Type.Optional(id),
  since: at,
  actionLabel: nonempty,
  externalUrl: nullable(Type.Union([url, localIssueLink, localReviewLink])),
});

const phaseHold = object({
  holdId: id, pieceId: nullable(id), pass: names('planner_assignment', ...LOCAL_PASS_KINDS),
  reasonCode, paths: Type.Array(Type.String({ minLength: 1, maxLength: 300 }), { maxItems: 20 }),
});

const reviewProgress = {
  round: count, // Compatibility alias for reviewAttempt, not the automatic budget.
  reviewAttempt: count,
  automaticFixesUsed: Type.Integer({ minimum: 0, maximum: RUN_LIMITS.maxReviewRounds }),
  ownerCycles: count,
  decisionId: nullable(id),
  acceptedRisk: Type.Boolean(),
  holdId: Type.Optional(id),
  openFindings: nullable(count),
  failedChecks: nullable(count),
};

const conflictStage = object({
  outcome: names('skipped', 'running', 'resolved', 'failed'),
  attempts: count,
  maxAttempts: count,
  expectedBaseSha: nullable(nonempty),
  expectedHeadSha: nonempty,
  startedAt: at,
  deadlineAt: at,
  problemCode: nullable(reasonCode),
});

const conflictAttempt = object({
  attempt: Type.Integer({ minimum: 1 }),
  trigger: names('automatic', 'owner'),
  guidance: nullable(Type.String({ maxLength: RUN_GUIDANCE_MAX_LENGTH })),
  mergerModel: modelName,
  observedModel: nullable(modelName),
  expectedBaseSha: nullable(nonempty),
  expectedHeadSha: nonempty,
  state: names('requested', 'running', 'completed'),
  outcome: nullable(names('resolved', 'failed')),
  problemCode: nullable(reasonCode),
  problemNote: nullable(Type.String({ maxLength: RUN_GUIDANCE_MAX_LENGTH })),
  createdAt: at,
  updatedAt: at,
});

const runUsage = object({
  aiCredits: nullable(credits),
  premiumRequests: nullable(credits),
  unmeasuredSessions: count,
});

const pieceCounts = Type.Partial(
  Type.Object(
    Object.fromEntries(PIECE_STATES.map((state) => [state, count])) as Record<
      (typeof PIECE_STATES)[number],
      typeof count
    >,
  ),
  { additionalProperties: false },
);

/** Cross-device run ownership metadata schema (`owned` vs `mirrored`). */
export const RunOwnershipSchema = object({
  syncMode: names(...RUN_SYNC_MODES),
  deviceId: nullable(Type.String({ minLength: 1, maxLength: RUN_DEVICE_ID_MAX_LENGTH })),
  deviceName: nullable(Type.String({ minLength: 1, maxLength: RUN_DEVICE_NAME_MAX_LENGTH })),
  epoch: Type.Integer({ minimum: 1 }),
});
export type RunOwnershipDto = Static<typeof RunOwnershipSchema>;

/** Summary row schema for `GET /api/connections/:id/runs`. */
export const RunRowSchema = object({
  runId: id,
  workItemKey: id,
  title: text,
  issueUrl: issueLocation,
  state: runState,
  workMode,
  pieceCounts,
  liveSessions: count,
  usage: object({ measured: nullable(credits), unmeasuredSessions: count }),
  updatedAt: at,
  ownership: Type.Optional(RunOwnershipSchema),
});
export type RunRowDto = Static<typeof RunRowSchema>;

/** Enriched run card schema returned inside `GET /api/runs/overview`. */
export const ControlRoomRunSchema = object({
  runId: id,
  connectionId: id,
  repoId: id,
  repoName: nonempty,
  workItemKey: id,
  title: text,
  issueUrl: issueLocation,
  state: runState,
  workMode,
  stage: runStage,
  conflictStage: Type.Optional(nullable(conflictStage)),
  attention: nullable(object({ code: reasonCode, note: nullable(text) })),
  phaseHold: Type.Optional(phaseHold),
  pendingItems: Type.Array(pendingItem),
  pull: nullable(object({ number: count, url: reviewLocation, status: pullState })),
  pieces: Type.Array(
    object({
      id,
      ordinal: count,
      title: text,
      state: pieceState,
      blocker: nullable(pieceBlocker),
      checks: nullable(checkState),
      checkCounts: nullable(object({ passed: count, total: count })),
      ...reviewProgress,
    }),
  ),
  liveSessions: count,
  plannerModel: modelName,
  usage: object({
    measured: nullable(credits),
    unmeasuredSessions: count,
    premiumRequests: nullable(credits),
  }),
  hasFailedChecks: Type.Boolean(),
  usedAllReviewRounds: Type.Boolean(),
  planRevisions: count,
  createdAt: at,
  updatedAt: at,
  ownership: Type.Optional(RunOwnershipSchema),
});
export type ControlRoomRunDto = Static<typeof ControlRoomRunSchema>;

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
  statusHistory: Type.Array(localTurnStatusTransition, { maxItems: LOCAL_STATUS_HISTORY_MAX_ITEMS }),
});

const pullFileContent = Type.Union([
  object({ state: Type.Literal('text'), text: Type.String({ maxLength: RUN_PULL_FILE_TEXT_MAX_LENGTH }) }),
  object({
    state: Type.Union([
      Type.Literal('unavailable'),
      Type.Literal('too_large'),
      Type.Literal('binary'),
      Type.Literal('removed'),
    ]),
  }),
]);

/** Query-string schema for `GET /api/connections/:id/run-options`. */
export const RunOptionsQuery = object({ copilotAccountId: Type.Optional(id) });
export type RunOptionsQueryDto = Static<typeof RunOptionsQuery>;

/** Response schema for `GET /api/connections/:id/run-options`. */
export const RunOptionsResponse = object({
  copilotAccountId: nullable(id),
  start: availability,
  workModes: object({
    github_managed: availability,
    factory_managed: availability,
    byoc: Type.Optional(availability),
  }),
  byocRunners: Type.Optional(Type.Array(byocRunnerOption)),
  models: object({
    availability,
    items: Type.Array(
      object({
        id: modelName,
        name: text,
        family: nonempty,
        supportedEfforts: Type.Array(nonempty),
        workModes: Type.Array(workMode),
      }),
    ),
  }),
  defaults: nullable(
    object({
      workMode,
      planner: modelChoice,
      implementer: modelChoice,
      reviewer: modelChoice,
      merger: Type.Optional(modelChoice),
    }),
  ),
  limits: object({
    maxPieces: count,
    maxParallel: count,
    maxPlanRevisions: count,
    maxReviewRounds: count,
    maxConflictAttempts: count,
    conflictStageMs: count,
  }),
});
export type RunOptionsDto = Static<typeof RunOptionsResponse>;

/** Request body schema for `POST /api/connections/:id/runs`. */
export const StartRunRequest = object({
  startRequestId: id,
  workItemKey: id,
  copilotAccountId: id,
  workMode,
  runnerId: Type.Optional(uuid),
  planner: Type.Optional(modelChoice),
  implementer: Type.Optional(modelChoice),
  reviewer: Type.Optional(modelChoice),
  merger: Type.Optional(modelChoice),
  customInstructions: Type.Optional(
    Type.String({ maxLength: RUN_GUIDANCE_MAX_LENGTH, pattern: '^[^\\u0000]*$' }),
  ),
});
export type StartRunDto = Static<typeof StartRunRequest>;

/** `202 Accepted` response schema for `POST /api/connections/:id/runs`. */
export const RunAcceptedResponse = object({
  runId: id,
  state: Type.Literal('planning'),
});
export type RunAcceptedDto = Static<typeof RunAcceptedResponse>;

/** Query-string schema for `GET /api/connections/:id/runs`. */
export const RunQuery = object({ state: Type.Literal('active'), ...pagination });
export type RunQueryDto = Static<typeof RunQuery>;

/** Paginated response schema for `GET /api/connections/:id/runs`. */
export const RunsResponse = page(RunRowSchema);
export type RunsDto = Static<typeof RunsResponse>;

/** Query-string schema for `GET /api/runs/overview`. */
export const RunsOverviewQuery = object({
  days: Type.Optional(names('7', '30')),
  range: Type.Optional(insightsTimeRange),
  repoId: Type.Optional(id),
});
export type RunsOverviewQueryDto = Static<typeof RunsOverviewQuery>;

/** Response schema for `GET /api/runs/overview`. */
export const RunsOverviewResponse = object({
  days: count,
  range: Type.Optional(insightsTimeRange),
  repositories: Type.Array(object({ id, connectionId: id, name: nonempty, provider })),
  unchecked: Type.Array(WithheldRepositorySchema),
  runs: Type.Array(ControlRoomRunSchema),
  summary: object({
    runsInFlight: count,
    activeSessions: count,
    needsYouRuns: count,
    needsYouHasDecision: Type.Boolean(),
    oldestWaitAt: nullable(at),
    prsOpened: count,
    prsMerged: count,
    prsClosedUnmerged: count,
    credits: object({
      measured: nullable(credits),
      unmeasuredSessions: count,
      premiumRequests: nullable(credits),
    }),
    medianCreditsPerMergedPr: object({ value: nullable(credits), sampleSize: count }),
    dailyCredits: Type.Array(
      object({
        date: nonempty,
        credits: nullable(credits),
        unmeasuredSessions: count,
        partial: Type.Boolean(),
      }),
    ),
    dailyRunsInFlight: Type.Array(object({ date: Type.String({ format: 'date' }), count })),
    models: Type.Array(
      object({
        model: modelName,
        role: sessionRole,
        source: names('chosen', 'provider', 'configured', 'unknown'),
        credits: nullable(credits),
        sessions: count,
        unmeasuredSessions: count,
      }),
    ),
    friction: object({
      usedAllReviewRounds: count,
      failedChecks: count,
      agentQuestions: count,
      planRevisionsRequested: count,
      strayChanges: count,
      retries: count,
    }),
  }),
});
export type RunsOverviewDto = Static<typeof RunsOverviewResponse>;

/** Full run detail response schema for `GET /api/runs/:id`. */
export const RunDetailResponse = object({
  run: RunRowSchema,
  localGit: Type.Optional(object({ targetRef: nonempty, checkpointPending: Type.Boolean() })),
  conflictStage: Type.Optional(nullable(conflictStage)),
  runnerId: Type.Optional(nullable(uuid)),
  byocQuestions: Type.Optional(Type.Array(ByocQuestionSchema)),
  ownership: Type.Optional(RunOwnershipSchema),
  duplicateCollisionRunId: Type.Optional(nullable(id)),
  duplicateCollisionSyncMode: Type.Optional(nullable(names(...RUN_SYNC_MODES))),
  conflictAttempts: Type.Optional(Type.Array(conflictAttempt, { maxItems: RUN_CONFLICT_ATTEMPTS_MAX_ITEMS })),
  pull: nullable(object({ number: count, url: reviewLocation, draft: Type.Optional(Type.Boolean()) })),
  meta: Type.Optional(
    object({ connectionId: id, repoId: id, repoName: nonempty, startedBy: nonempty, createdAt: at }),
  ),
  planner: object({ model: modelName, reasoningEffort: nullable(nonempty) }),
  implementer: object({ model: modelName, reasoningEffort: nullable(nonempty) }),
  reviewer: object({ model: modelName, reasoningEffort: nullable(nonempty), sameFamily: Type.Boolean() }),
  merger: Type.Optional(object({ model: modelName, reasoningEffort: nullable(nonempty) })),
  attention: nullable(object({ code: reasonCode, note: nullable(text) })),
  phaseHold: Type.Optional(phaseHold),
  pendingItems: Type.Optional(Type.Array(pendingItem)),
  plan: nullable(planRevision),
  previousPlan: nullable(planRevision),
  revisions: Type.Optional(Type.Array(planRevisionDetail)),
  revisionsLeft: count,
  pieces: Type.Array(
    object({
      id,
      ordinal: count,
      title: text,
      state: pieceState,
      blocker: nullable(pieceBlocker),
      dependsOn: Type.Array(id),
      label: nullable(text),
      issue: nullable(object({ number: count, url: issueLocation })),
      pr: nullable(object({ number: count, url: reviewLocation, headSha: nonempty })),
      checks: nullable(checkState),
      checkCounts: nullable(object({ passed: count, total: count })),
      ...reviewProgress,
      review: nullable(
        object({
          verdict: names('approve', 'changes_requested'),
          truncated: Type.Optional(Type.Boolean()),
          findings: Type.Array(
            object({
              severity: names('high', 'medium', 'low'),
              path: text,
              line: Type.Optional(Type.Integer({ minimum: 1 })),
              summary: text,
            }),
            { maxItems: RUN_FINDINGS_MAX_ITEMS },
          ),
        }),
      ),
      blockerNote: nullable(text),
      note: nullable(text),
      previousPrs: Type.Array(object({ number: count, url: reviewLocation })),
      actions: object({
        retryPiece: availability,
        retryReview: availability,
        skipPiece: Type.Optional(availability),
      }),
    }),
  ),
  sessions: Type.Array(
    object({
      id,
      sessionId: Type.Optional(nullable(nonempty)),
      role: sessionRole,
      pieceId: nullable(id),
      model: modelName,
      state: nullable(agentState),
      observedAt: nullable(at),
      url: nullable(url),
      usage: nullable(
        object({
          source: names('tasks_api', 'sdk'),
          aiCredits: nullable(credits),
          premiumRequests: nullable(credits),
        }),
      ),
      local: Type.Optional(localSessionDetail),
    }),
  ),
  costs: Type.Optional(
    Type.Array(
      object({
        sessionId: id,
        role: sessionRole,
        pieceId: nullable(id),
        aiCredits: nullable(credits),
        premiumRequests: nullable(credits),
        source: Type.Optional(nullable(names('tasks_api', 'sdk'))),
      }),
    ),
  ),
  costTotals: Type.Optional(runUsage),
  actions: object({
    approve: availability,
    requestChanges: availability,
    reject: availability,
    retryPlanning: availability,
    retryConflicts: Type.Optional(availability),
    retryVisualEvidence: Type.Optional(availability),
    recheck: availability,
    recheckScope: Type.Optional(availability),
    merge: Type.Optional(availability),
    stop: availability,
  }),
  activity: Type.Array(object({ at, kind: id, label: text, pieceId: nullable(id) })),
  observedAt: nullable(at),
});
export type RunDetailDto = Static<typeof RunDetailResponse>;

/** Request body schema for `POST /api/runs/:id/plan-decisions`. */
export const PlanDecisionRequest = Type.Union([
  object({ requestId: id, revision: revisionNumber, decision: Type.Literal('approve') }),
  object({
    requestId: id,
    revision: revisionNumber,
    decision: Type.Literal('request_changes'),
    feedback: Type.String({ minLength: 1, maxLength: RUN_GUIDANCE_MAX_LENGTH, pattern: '\\S' }),
  }),
  object({ requestId: id, revision: revisionNumber, decision: Type.Literal('reject') }),
]);
export type PlanDecisionDto = Static<typeof PlanDecisionRequest>;

const pieceDecision = {
  requestId: id, pieceId: id, decisionId: id,
  expectedHeadSha: Type.String({ pattern: '^[0-9a-f]{40}(?:[0-9a-f]{24})?$' }),
  reviewAttempt: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
};

export const ByPieceDecisionParams = object({ id, decisionId: id });

const bounded = (maxLength: number) => Type.String({ minLength: 1, maxLength, pattern: '\\S' });
const location = { path: bounded(300), line: Type.Optional(Type.Integer({ minimum: 1 })) };
const criterionIndex = Type.Integer({ minimum: 1, maximum: 8 });

/** A disclosure names the stored revision even when a live check has gone stale or is unavailable. */
export const PieceDecisionEvidenceResponse = object({
  runId: id, pieceId: id, decisionId: id, ownershipEpoch: Type.Integer({ minimum: 1 }),
  reviewAttempt: pieceDecision.reviewAttempt,
  reviewedSha: pieceDecision.expectedHeadSha, branchHeadSha: pieceDecision.expectedHeadSha,
  automaticFixesUsed: reviewProgress.automaticFixesUsed, ownerCycles: count, acceptedRisk: Type.Boolean(),
  reason: bounded(80), status: Type.Enum(['current', 'accepted', 'stale', 'unavailable']), reasonCode: nullable(reasonCode),
  criteriaChecks: nullable(Type.Array(object({
    index: criterionIndex, criterion: bounded(300), status: names('pass', 'fail'), evidence: bounded(400),
  }), { minItems: 1, maxItems: 8 })),
  findings: nullable(Type.Array(object({
    ...location, source: Type.Literal('review'), severity: names('high', 'medium', 'low'),
    criterionIndex: Type.Optional(criterionIndex), criterion: nullable(bounded(300)), evidence: nullable(bounded(400)),
    summary: bounded(500), suggestion: bounded(1_000),
  }), { maxItems: RUN_FINDINGS_MAX_ITEMS })),
  nativeHeadSha: nullable(pieceDecision.expectedHeadSha),
  nativeFindingCount: nullable(count),
  nativeFeedback: nullable(Type.Array(object({
    source: names('review_body', 'inline_comment', 'pull_comment'), body: bounded(4_000),
    path: Type.Optional(location.path), line: location.line,
  }), { maxItems: 21 })),
  failedChecks: Type.Array(object({
    source: Type.Literal('check'), name: bounded(300), outcome: bounded(80), url: nullable(url),
    attribution: Type.Enum(['unknown', 'unrelated']),
    unrelated: Type.Optional(object({ beforeRef: bounded(200), afterRef: bounded(200) })),
  }), { maxItems: 100 }),
  actions: object({ requestFixReview: availability, acceptPieceRisk: availability, recheckPiece: availability }),
});
export type PieceDecisionEvidenceDto = Static<typeof PieceDecisionEvidenceResponse>;

/** Request body schema for `POST /api/runs/:id/actions`. */
export const RunActionRequest = Type.Union([
  object({
    ...pieceDecision, action: Type.Literal('request_fix_review'),
    guidance: Type.Optional(Type.String({ minLength: 1, maxLength: RUN_GUIDANCE_MAX_LENGTH, pattern: '^[^\\u0000]+$' })),
  }),
  object({ ...pieceDecision, action: Type.Literal('accept_piece_risk') }),
  object({ ...pieceDecision, action: Type.Literal('recheck_piece') }),
  object({ requestId: id, action: Type.Literal('recheck_scope'), holdId: id }),
  object({ requestId: id, action: Type.Literal('recheck') }),
  object({
    requestId: id,
    action: names('retry_planning', 'retry_visual_evidence', 'retry_conflicts'),
    guidance: Type.Optional(Type.String({ minLength: 1, maxLength: RUN_GUIDANCE_MAX_LENGTH })),
  }),
  object({
    requestId: id,
    action: names('retry_review', 'retry_piece'),
    pieceId: id,
    guidance: Type.Optional(Type.String({ minLength: 1, maxLength: RUN_GUIDANCE_MAX_LENGTH })),
  }),
  object({ requestId: id, action: Type.Literal('skip_piece'), pieceId: id }),
]);
export type RunActionDto = Static<typeof RunActionRequest>;

/** Request body schema for `POST /api/runs/:id/merge`. */
export const MergeRunRequest = object({
  requestId: id,
  method: Type.Enum([...RUN_MERGE_METHODS]),
  expectedHeadSha: nonempty,
  expectedBaseSha: Type.Optional(Type.String({ pattern: '^[a-f0-9]{40}$' })),
  expectedEpoch: Type.Optional(Type.Integer({ minimum: 1 })),
});
export type MergeRunDto = Static<typeof MergeRunRequest>;

/** Request body schema for `POST /api/runs/:id/questions/:questionId`. */
export const AnswerRunQuestionRequest = object({
  answer: Type.String({ minLength: 1, maxLength: RUN_GUIDANCE_MAX_LENGTH, pattern: '\\S' }),
});
export type AnswerRunQuestionDto = Static<typeof AnswerRunQuestionRequest>;

/** Activity verbosity level enum schema. */
export const RunActivityLevelSchema = Type.Enum([...RUN_ACTIVITY_LEVELS]);
export type RunActivityLevelDto = Static<typeof RunActivityLevelSchema>;

/** Activity event category enum schema. */
export const RunActivityCategorySchema = Type.Enum([...RUN_ACTIVITY_CATEGORIES]);
export type RunActivityCategoryDto = Static<typeof RunActivityCategorySchema>;

/** Activity event status enum schema. */
export const RunActivityStatusSchema = Type.Enum([...RUN_ACTIVITY_STATUSES]);
export type RunActivityStatusDto = Static<typeof RunActivityStatusSchema>;

const runActivityRuntimeSource = Type.Enum([...RUN_ACTIVITY_RUNTIME_SOURCES]);
const activityCategoryAtom = RUN_ACTIVITY_CATEGORIES.join('|');

/** Query-string schema for `GET /api/runs/:id/activity`. */
export const RunActivityQuery = object({
  minLevel: Type.Optional(RunActivityLevelSchema),
  categories: Type.Optional(
    Type.String({
      pattern: `^(?:${activityCategoryAtom})(?:,(?:${activityCategoryAtom}))*$`,
      maxLength: 256,
    }),
  ),
  sessionId: Type.Optional(id),
  pieceId: Type.Optional(id),
  afterSeq: Type.Optional(Type.String({ pattern: ACTIVITY_SEQ_PATTERN })),
  beforeSeq: Type.Optional(Type.String({ pattern: ACTIVITY_SEQ_PATTERN })),
  tail: Type.Optional(names('1', 'true')),
  limit: Type.Optional(Type.String({ pattern: ACTIVITY_LIMIT_PATTERN })),
});
export type RunActivityQueryDto = Static<typeof RunActivityQuery>;

/** Single unified activity event schema returned on `GET /api/runs/:id/activity`. */
export const RunActivityEventSchema = object({
  seq: count,
  eventId: nonempty,
  parentEventId: nullable(nonempty),
  pieceId: nullable(id),
  sessionRowId: nullable(id),
  runtimeSource: runActivityRuntimeSource,
  sdkType: nonempty,
  category: RunActivityCategorySchema,
  level: RunActivityLevelSchema,
  status: RunActivityStatusSchema,
  title: text,
  occurredAt: at,
  payload: Type.Record(Type.String(), Type.Unknown()),
});
export type RunActivityEventDto = Static<typeof RunActivityEventSchema>;

/** Paginated response schema for `GET /api/runs/:id/activity`. */
export const RunActivityResponse = object({
  runId: id,
  workMode,
  live: Type.Boolean(),
  finalized: Type.Boolean(),
  mirrored: Type.Boolean(),
  sessions: Type.Array(
    object({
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
    }),
  ),
  levelCounts: object({
    error: count,
    warn: count,
    info: count,
    debug: count,
    trace: count,
  }),
  events: Type.Array(RunActivityEventSchema, { maxItems: RUN_ACTIVITY_EVENTS_MAX_ITEMS }),
  firstSeq: nullable(count),
  nextSeq: nullable(count),
  hasEarlier: Type.Boolean(),
  hasMore: Type.Boolean(),
});
export type RunActivityDto = Static<typeof RunActivityResponse>;

/** Query-string schema for `GET /api/runs/:id/pull-file`. */
export const RunPullFileQuery = object({
  headSha: gitSha,
  baseSnapshot: pullFileDigest,
  fileId: pullFileDigest,
  fileProof: pullFileDigest,
});
export type RunPullFileQueryDto = Static<typeof RunPullFileQuery>;

/** Response schema for `GET /api/runs/:id/pull-file`. */
export const RunPullFileResponse = object({
  headSha: gitSha,
  fileId: pullFileDigest,
  source: pullFileContent,
  diff: pullFileContent,
});
export type RunPullFileDto = Static<typeof RunPullFileResponse>;

/** Response schema for `GET /api/runs/:id/pull`. */
export const RunPullResponse = object({
  pull: nullable(
    object({
      number: count,
      url: reviewLocation,
      title: text,
      state: names('open', 'closed'),
      draft: Type.Boolean(),
      merged: Type.Boolean(),
      mergeable: nullable(Type.Boolean()),
      mergeableState: nullable(text),
      headRef: nonempty,
      baseRef: nonempty,
      baseSha: Type.Optional(gitSha),
      baseSnapshot: Type.Optional(pullFileDigest),
      headSha: nonempty,
      additions: nullable(count),
      deletions: nullable(count),
      changedFiles: nullable(count),
      files: Type.Array(
        object({
          path: nonempty,
          previousPath: nullable(nonempty),
          fileId: Type.Optional(pullFileDigest),
          fileProof: Type.Optional(pullFileDigest),
        }),
      ),
      filesComplete: Type.Boolean(),
      checks: object({
        passed: count,
        failed: count,
        pending: count,
        total: count,
        items: Type.Array(
          object({ name: text, status: nonempty, conclusion: nullable(text), url: nullable(url) }),
        ),
      }),
      documents: object({
        plan: nullable(Type.String()),
        adr: nullable(Type.String()),
        planTruncated: Type.Optional(Type.Boolean()),
        adrTruncated: Type.Optional(Type.Boolean()),
      }),
    }),
  ),
});
export type RunPullDto = Static<typeof RunPullResponse>;

/** Response schema for `GET /api/runs/:id/takeover-preview`. */
export const TakeoverPreviewResponse = object({
  runId: id,
  local: Type.Optional(object({
    artifactHead: gitSha, issueKey: id, targetRef: nonempty, targetSha: gitSha,
    runRef: nonempty, runSha: nullable(gitSha), planRevision: nullable(revisionNumber),
    pendingEffects: count,
  })),
  state: runState,
  workMode,
  ownerDeviceName: nullable(Type.String({ minLength: 1, maxLength: RUN_DEVICE_NAME_MAX_LENGTH })),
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
  customInstructions: nullable(Type.String({ maxLength: RUN_GUIDANCE_MAX_LENGTH })),
  pendingFeedback: nullable(Type.String({ maxLength: RUN_GUIDANCE_MAX_LENGTH })),
  pieceRetryGuidance: Type.Array(
    object({
      pieceId: id,
      title: text,
      guidance: Type.String({ minLength: 1, maxLength: RUN_GUIDANCE_MAX_LENGTH }),
    }),
    { maxItems: RUN_FINDINGS_MAX_ITEMS },
  ),
  conflictGuidance: nullable(Type.String({ maxLength: RUN_GUIDANCE_MAX_LENGTH })),
});
export type TakeoverPreviewDto = Static<typeof TakeoverPreviewResponse>;

const localClaim = object({
  confirmed: Type.Literal(true), artifactHead: gitSha, targetSha: gitSha, runSha: nullable(gitSha),
});
const takeoverFields = {
  requestId: id,
  expectedEpoch: Type.Integer({ minimum: 1 }),
  clearGuidance: Type.Optional(Type.Boolean()),
};
/** Only retiring an explicitly confirmed local mirror needs no inference account. */
export const TakeoverRunRequest = Type.Union([
  object({ ...takeoverFields, expectedBlobSha: Type.Optional(gitSha), copilotAccountId: id,
    intent: Type.Optional(names('resume', 'stop')), local: Type.Optional(localClaim) }),
  object({ ...takeoverFields, expectedBlobSha: gitSha, local: localClaim, intent: Type.Literal('stop'),
    copilotAccountId: Type.Optional(id) }),
]);
export type TakeoverRunDto = Static<typeof TakeoverRunRequest>;

/** Request and response schema for `PUT /api/run-defaults`. */
export const RunDefaultsBody = object({
  workMode: nullable(workMode),
  plannerModel: nullable(modelName),
  implementerModel: nullable(modelName),
  reviewerModel: nullable(modelName),
  mergerModel: Type.Optional(nullable(modelName)),
});
export type RunDefaultsDto = Static<typeof RunDefaultsBody>;

/** Grouped TypeBox schema registry for the `runs` vertical slice. */
export const RunSchemas = {
  byRunQuestion: ByRunQuestionParams,
  byPieceDecision: ByPieceDecisionParams,
  pieceDecisionEvidence: PieceDecisionEvidenceResponse,
  runOptionsQuery: RunOptionsQuery,
  runOptions: RunOptionsResponse,
  startRun: StartRunRequest,
  runAccepted: RunAcceptedResponse,
  runQuery: RunQuery,
  runsOverviewQuery: RunsOverviewQuery,
  runs: RunsResponse,
  runsOverview: RunsOverviewResponse,
  runDetail: RunDetailResponse,
  planDecision: PlanDecisionRequest,
  runAction: RunActionRequest,
  mergeRun: MergeRunRequest,
  answerRunQuestion: AnswerRunQuestionRequest,
  byocQuestion: ByocQuestionSchema,
  runActivityLevel: RunActivityLevelSchema,
  runActivityCategory: RunActivityCategorySchema,
  runActivityStatus: RunActivityStatusSchema,
  runActivityQuery: RunActivityQuery,
  runActivityEvent: RunActivityEventSchema,
  runActivity: RunActivityResponse,
  runPullFileQuery: RunPullFileQuery,
  runPullFile: RunPullFileResponse,
  runPull: RunPullResponse,
  runOwnership: RunOwnershipSchema,
  takeoverPreview: TakeoverPreviewResponse,
  takeoverRun: TakeoverRunRequest,
  runDefaults: RunDefaultsBody,
} as const;
