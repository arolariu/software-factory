import Type, { type Static } from 'typebox';
import {
  at,
  id,
  names,
  nullable,
  page,
  pagination,
  strictObject,
  urlSchema as url,
} from '../../core/schemas.js';
import { RUN_STATES, RUN_WORK_MODES } from '../runs/constants.js';
import { localIssueLink } from '../repo-connectors/local-git.js';
import { WithheldRepositorySchema } from '../repositories/schemas.js';
import {
  ANALYTICS_TIME_WINDOW_IDS,
  COST_BUCKET_IDS,
  COST_BUCKETS,
  INSIGHTS_MODEL_NAME_MAX_LENGTH,
  INSIGHTS_STAGES,
  MODEL_PROVIDERS,
} from './constants.js';

const object = strictObject;
const text = Type.String();
const nonempty = Type.String({ minLength: 1 });
const count = Type.Integer({ minimum: 0 });
const credits = Type.Number({ minimum: 0 });
const provider = names('github', 'azure_devops', 'local_git');
const workMode = names(...RUN_WORK_MODES);
const runState = names(...RUN_STATES);
const insightsTimeRange = names(...ANALYTICS_TIME_WINDOW_IDS);
const insightsStage = names(...INSIGHTS_STAGES);
const insightsCostBucket = names(...COST_BUCKET_IDS);

/** Aggregate cost and session metrics rollup schema shared across Insights dimensions. */
export const InsightsAggregateSchema = object({
  runs: count,
  measuredRuns: count,
  sessions: count,
  credits: nullable(credits),
  averageCreditsPerRun: nullable(credits),
  premiumRequests: nullable(credits),
  unmeasuredRuns: count,
  unmeasuredSessions: count,
});
export type InsightsAggregateDto = Static<typeof InsightsAggregateSchema>;

const insightsStageAggregate = object({
  stage: insightsStage,
  ...InsightsAggregateSchema.properties,
});

const insightsCostBucketShapes = Type.Tuple([
  object({
    id: Type.Literal(COST_BUCKETS[0].id),
    label: Type.Literal(COST_BUCKETS[0].label),
    minimumCredits: Type.Literal(COST_BUCKETS[0].minimumCredits),
    maximumCreditsExclusive: Type.Literal(COST_BUCKETS[0].maximumCreditsExclusive),
    runs: count,
    credits,
  }),
  object({
    id: Type.Literal(COST_BUCKETS[1].id),
    label: Type.Literal(COST_BUCKETS[1].label),
    minimumCredits: Type.Literal(COST_BUCKETS[1].minimumCredits),
    maximumCreditsExclusive: Type.Literal(COST_BUCKETS[1].maximumCreditsExclusive),
    runs: count,
    credits,
  }),
  object({
    id: Type.Literal(COST_BUCKETS[2].id),
    label: Type.Literal(COST_BUCKETS[2].label),
    minimumCredits: Type.Literal(COST_BUCKETS[2].minimumCredits),
    maximumCreditsExclusive: Type.Literal(COST_BUCKETS[2].maximumCreditsExclusive),
    runs: count,
    credits,
  }),
  object({
    id: Type.Literal(COST_BUCKETS[3].id),
    label: Type.Literal(COST_BUCKETS[3].label),
    minimumCredits: Type.Literal(COST_BUCKETS[3].minimumCredits),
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
  byStage: Type.Array(
    object({
      stage: insightsStage,
      credits: nullable(credits),
      sessions: count,
      runs: count,
      unmeasuredSessions: count,
    }),
  ),
  byModel: Type.Array(
    object({
      model: nonempty,
      credits: nullable(credits),
      sessions: count,
      runs: count,
      unmeasuredSessions: count,
    }),
  ),
  byRuntime: Type.Array(
    object({
      workMode,
      credits: nullable(credits),
      sessions: count,
      runs: count,
      unmeasuredSessions: count,
    }),
  ),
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
  issueUrl: Type.Union([url, localIssueLink]),
  state: runState,
  workMode,
  credits: nullable(credits),
  sessions: count,
  unmeasuredSessions: count,
  updatedAt: at,
  stageCredits: Type.Array(insightsStageCredit),
});

const contribution = {
  credits: nullable(credits),
  sessions: count,
  unmeasuredSessions: count,
};

/** Single run row schema returned inside `GET /api/insights/runs`. */
export const InsightsRunSchema = object({
  selection: object({
    ...contribution,
    byModelStage: Type.Array(
      object({ model: nonempty, stage: insightsStage, ...contribution }),
    ),
  }),
  wholeRun: object(contribution),
  runId: id,
  repoId: id,
  repoName: nonempty,
  workItemKey: id,
  title: text,
  issueUrl: Type.Union([url, localIssueLink]),
  state: runState,
  credits: nullable(credits),
  premiumRequests: nullable(credits),
  unmeasuredSessions: count,
  models: Type.Array(nonempty),
  stages: Type.Array(insightsStage),
  updatedAt: at,
  workMode: Type.Optional(workMode),
  sessions: Type.Optional(count),
  stageCredits: Type.Optional(Type.Array(insightsStageCredit)),
});
export type InsightsRunItemDto = Static<typeof InsightsRunSchema>;

/** Query-string schema for `GET /api/insights`. */
export const InsightsQuery = object({
  range: insightsTimeRange,
  repoId: Type.Optional(id),
});
export type InsightsQueryDto = Static<typeof InsightsQuery>;

/** Response schema for `GET /api/insights`. */
export const InsightsResponse = object({
  range: insightsTimeRange,
  repositories: Type.Array(object({ id, connectionId: id, name: nonempty, provider })),
  unchecked: Type.Array(WithheldRepositorySchema),
  totals: InsightsAggregateSchema,
  models: Type.Array(object({ model: nonempty, ...InsightsAggregateSchema.properties })),
  stages: Type.Array(insightsStageAggregate),
  attributedStages: Type.Optional(Type.Array(insightsStageAggregate)),
  modelStages: Type.Array(
    object({
      model: nonempty,
      stage: insightsStage,
      ...InsightsAggregateSchema.properties,
    }),
  ),
  costBuckets: insightsCostBucketShapes,
  timeline: Type.Optional(Type.Array(insightsTimelineBucket)),
  priorTotals: Type.Optional(
    object({
      ...InsightsAggregateSchema.properties,
      timelineCredits: Type.Array(nullable(credits)),
    }),
  ),
  distribution: Type.Optional(
    object({
      medianCredits: nullable(credits),
      p90Credits: nullable(credits),
      runPoints: Type.Array(insightsRunPoint),
    }),
  ),
  topRuns: Type.Optional(Type.Array(insightsTopRun)),
  repoBreakdown: Type.Optional(
    Type.Array(
      object({
        repoId: id,
        repoName: nonempty,
        runs: count,
        measuredRuns: count,
        sessions: count,
        credits: nullable(credits),
        unmeasuredSessions: count,
      }),
    ),
  ),
  runtimes: Type.Optional(
    Type.Array(
      object({
        workMode,
        runs: count,
        measuredRuns: count,
        sessions: count,
        credits: nullable(credits),
        unmeasuredSessions: count,
      }),
    ),
  ),
  outcomes: Type.Optional(
    Type.Array(
      object({
        state: runState,
        runs: count,
        credits: nullable(credits),
        unmeasuredSessions: count,
      }),
    ),
  ),
});
export type InsightsDto = Static<typeof InsightsResponse>;

/** Query-string schema for `GET /api/insights/runs`. */
export const InsightsRunsQuery = object({
  range: insightsTimeRange,
  provider: Type.Optional(names(...MODEL_PROVIDERS)),
  repoId: Type.Optional(id),
  model: Type.Optional(Type.String({ minLength: 1, maxLength: INSIGHTS_MODEL_NAME_MAX_LENGTH })),
  stage: Type.Optional(insightsStage),
  bucket: Type.Optional(insightsCostBucket),
  from: Type.Optional(at),
  to: Type.Optional(at),
  workMode: Type.Optional(workMode),
  state: Type.Optional(runState),
  excludeUnknown: Type.Optional(Type.Literal('1')),
  ...pagination,
});
export type InsightsRunsQueryDto = Static<typeof InsightsRunsQuery>;

/** Paginated response schema for `GET /api/insights/runs`. */
export const InsightsRunsResponse = page(InsightsRunSchema);
export type InsightsRunsDto = Static<typeof InsightsRunsResponse>;

/** Grouped TypeBox schema registry for the `insights` vertical slice. */
export const InsightsSchemas = {
  insightsQuery: InsightsQuery,
  insights: InsightsResponse,
  insightsRunsQuery: InsightsRunsQuery,
  insightsRuns: InsightsRunsResponse,
} as const;
