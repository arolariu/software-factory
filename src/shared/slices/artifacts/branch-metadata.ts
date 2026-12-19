import Type, { type Static, type TSchema } from 'typebox';
import CompileType from 'typebox/compile';
import { Check as CheckSchema, Compile, Meta, type Validator } from 'typebox/schema';
import { HTTPS_URL_PATTERN, OPAQUE_ID_PATTERN } from '../../core/constants.js';
import {
  ARTIFACT_OWNER_ALIAS_PATTERN,
  ARTIFACT_PROVIDERS,
  BRANCH_METADATA_SCHEMA_PATHS,
  RUN_SNAPSHOT_MAX_ACTIVITY,
  RUN_SNAPSHOT_MAX_BYTES,
  WORK_ITEM_METADATA_MAX_BYTES,
} from './constants.js';
import {
  assertArtifactPath,
  branchMetadataSchemaPath,
  type ArtifactProvider,
} from './manifest.js';

export {
  RUN_SNAPSHOT_MAX_ACTIVITY,
  RUN_SNAPSHOT_MAX_BYTES,
  WORK_ITEM_METADATA_MAX_BYTES,
};

const utf8Encoder = new TextEncoder();
const utf8ByteLength = (text: string) => utf8Encoder.encode(text).byteLength;

const strictObject = <P extends Record<string, TSchema>>(properties: P) =>
  Type.Object(properties, { additionalProperties: false });
const nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);
const names = <const T extends readonly string[]>(...values: T) => Type.Enum(values);

const isoUtcTimestamp = Type.String({
  format: 'date-time',
  pattern: '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d(?:\\.\\d+)?Z$',
});
const httpsUrl = Type.String({
  format: 'uri',
  pattern: '^https://[^\\s/@\\\\?#]+(?:[/?#][^\\s\\\\]*)?$',
  maxLength: 4096,
});
const gitSha = Type.String({ pattern: '^[0-9a-f]{40,64}$' });
const shaRef = Type.String({ minLength: 1, maxLength: 200 });
const workItemKeySchema = Type.String({ pattern: '^[1-9][0-9]{0,15}$' });
const runIdSchema = Type.String({ pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$' });
const ownerAliasSchema = Type.String({ pattern: `^${ARTIFACT_OWNER_ALIAS_PATTERN}$` });
const providerSchema = Type.Enum(ARTIFACT_PROVIDERS);
const repositoryIdSchema = Type.String({ minLength: 1, maxLength: 256 });
const deviceIdSchema = Type.String({ minLength: 1, maxLength: 128 });
const deviceNameSchema = Type.String({ minLength: 1, maxLength: 64 });
const modelNameSchema = Type.String({ minLength: 1, maxLength: 128 });
const reasoningEffortSchema = Type.String({ minLength: 1, maxLength: 32 });
const reasonCodeSchema = Type.String({ minLength: 1, maxLength: 80 });
const pieceIdSchema = Type.String({ minLength: 1, maxLength: 32 });
const opaqueIdSchema = Type.String({ minLength: 1, maxLength: 128 });
const nonNegativeInt = Type.Integer({ minimum: 0 });
const positiveInt = Type.Integer({ minimum: 1 });
const nonNegativeNumber = Type.Number({ minimum: 0 });

const workModeSchema = names('github_managed', 'factory_managed', 'byoc');
const runStateSchema = names(
  'planning', 'awaiting_approval', 'filing', 'working', 'waiting_for_merge', 'resolving_conflicts',
  'ready_for_review', 'completed', 'needs_attention', 'needs_auth', 'needs_recovery', 'stopping',
  'rejected', 'stopped', 'failed',
);
const pieceStateSchema = names(
  'pending', 'filed', 'blocked', 'implementing', 'in_review', 'revising',
  'ready', 'merged', 'closed', 'failed', 'needs_recovery', 'skipped',
);
const pieceBlockerSchema = names(
  'implementer_failed', 'agent_waiting', 'reviewer_failed', 'effect_uncertain',
  'prerequisite_closed', 'workflow_approval', 'deployment_approval',
);
const checksStateSchema = names('awaiting_approval', 'none', 'pending', 'passed', 'failed');
const sessionRoleSchema = names('planner', 'implementer', 'reviewer', 'resolver');
const agentTaskStateSchema = names(
  'queued', 'in_progress', 'completed', 'failed', 'idle', 'waiting_for_user', 'timed_out', 'cancelled',
);
const costSourceSchema = names('tasks_api', 'sdk');
const costStageSchema = names('planning', 'implementation', 'review', 'merge_conflict_solving');
const effectKindSchema = names(
  'create_session', 'resume_session', 'create_issue', 'link_sub_issue', 'add_dependency',
  'post_comment', 'assign_copilot', 'unassign_copilot', 'approve_workflow_run',
  'request_copilot_review', 'mark_ready', 'merge_pull',
  'push_branch', 'create_pull', 'update_pull_body',
);
const effectStateSchema = names('reserved', 'in_flight', 'confirmed', 'uncertain', 'failed');
const activityKindSchema = names('state', 'effect', 'turn_started', 'turn_ended', 'tool', 'note');
const attachmentMimeSchema = names('image/png', 'image/jpeg', 'image/gif', 'image/webp');

const modelChoiceSchema = strictObject({
  model: modelNameSchema,
  reasoningEffort: nullable(reasoningEffortSchema),
});

const sessionUsageSchema = strictObject({
  aiCredits: nullable(nonNegativeNumber),
  premiumRequests: nullable(nonNegativeNumber),
});

/** Versioned `work-items/<workItemKey>.json` metadata document persisted on the artifact branch. */
export const WorkItemBranchMetadata = strictObject({
  schemaVersion: Type.Literal(1),
  kind: Type.Literal('software-factory-work-item'),
  provider: providerSchema,
  repositoryId: repositoryIdSchema,
  workItemKey: workItemKeySchema,
  issueUrl: httpsUrl,
  title: Type.String({ maxLength: 1024 }),
  createdInFactory: Type.Boolean(),
  origin: names('composer', 'run_piece', 'backfill'),
  createdAt: isoUtcTimestamp,
  updatedAt: isoUtcTimestamp,
  createdBy: strictObject({
    ownerAlias: ownerAliasSchema,
    deviceId: deviceIdSchema,
    deviceName: deviceNameSchema,
  }),
  draft: Type.Optional(nullable(strictObject({
    enhancedWithCopilot: Type.Boolean(),
    visualEvidenceIncluded: Type.Boolean(),
  }))),
  attachments: Type.Array(strictObject({
    repositoryPath: Type.String({ minLength: 13, maxLength: 256, pattern: '^attachments/[^\\u0000-\\u001f\\u007f\\\\]+$' }),
    commitSha: gitSha,
    mimeType: attachmentMimeSchema,
    displayName: Type.String({ minLength: 1, maxLength: 120 }),
  }), { maxItems: 50 }),
  runs: Type.Array(strictObject({
    runId: runIdSchema,
    relation: names('parent', 'piece'),
    state: runStateSchema,
    startedAt: isoUtcTimestamp,
  }), { maxItems: 200 }),
});
export type WorkItemBranchMetadata = Static<typeof WorkItemBranchMetadata>;

const branchPlanPieceSchema = strictObject({
  id: pieceIdSchema,
  title: Type.String({ maxLength: 256 }),
  scope: Type.String({ maxLength: 4_000 }),
  targetPaths: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 1024 }), { maxItems: 200 })),
  acceptanceChecks: Type.Array(Type.String({ maxLength: 2_000 }), { maxItems: 50 }),
  verification: Type.Optional(Type.Array(Type.String({ maxLength: 2_000 }), { maxItems: 50 })),
  dependsOn: Type.Array(pieceIdSchema, { maxItems: 50 }),
  visualEvidenceRequired: Type.Optional(Type.Boolean()),
});

export const branchPlanSchema = strictObject({
  schemaVersion: Type.Optional(Type.Literal(2)),
  issueNumber: Type.Optional(positiveInt),
  summary: Type.String({ maxLength: 40_000 }),
  goal: Type.Optional(Type.String({ maxLength: 40_000 })),
  nonGoals: Type.Optional(Type.Array(Type.String({ maxLength: 4_000 }), { maxItems: 50 })),
  constraints: Type.Optional(Type.Array(Type.String({ maxLength: 4_000 }), { maxItems: 50 })),
  risks: Type.Optional(Type.Array(strictObject({
    risk: Type.String({ maxLength: 4_000 }),
    mitigation: Type.String({ maxLength: 4_000 }),
  }), { maxItems: 50 })),
  pieces: Type.Array(branchPlanPieceSchema, { maxItems: 20 }),
});

export const branchVerdictSchema = strictObject({
  schemaVersion: Type.Optional(Type.Literal(2)),
  pieceId: Type.Optional(pieceIdSchema),
  round: Type.Optional(positiveInt),
  headSha: Type.Optional(shaRef),
  verdict: names('approve', 'changes_requested'),
  criteriaChecks: Type.Optional(Type.Array(strictObject({
    index: positiveInt,
    status: names('pass', 'fail'),
    evidence: Type.String({ maxLength: 2_000 }),
  }), { maxItems: 50 })),
  findings: Type.Array(strictObject({
    severity: names('high', 'medium', 'low'),
    criterionIndex: Type.Optional(positiveInt),
    path: Type.String({ maxLength: 1024 }),
    line: Type.Optional(positiveInt),
    summary: Type.String({ maxLength: 2_000 }),
    suggestion: Type.String({ maxLength: 2_000 }),
  }), { maxItems: 50 }),
});

const branchRevisionSchema = strictObject({
  revision: Type.Integer({ minimum: 1, maximum: 3 }),
  plan: branchPlanSchema,
  headSha: nullable(shaRef),
  outsideFiles: nullable(nonNegativeInt),
  decision: nullable(names('approve', 'request_changes', 'reject')),
  feedback: nullable(Type.String({ minLength: 1, maxLength: 4_000 })),
  decidedAt: nullable(isoUtcTimestamp),
  createdAt: isoUtcTimestamp,
});

const counter = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const handoffId = Type.String({ pattern: OPAQUE_ID_PATTERN });
const commit = Type.String({ pattern: '^[0-9a-f]{40}(?:[0-9a-f]{24})?$' });
const code = Type.String({ pattern: '^[a-zA-Z][a-zA-Z0-9_]{0,79}$' });
const providerRef = Type.String({ minLength: 1, maxLength: 200, pattern: '^\\S+$' });
const phaseHold = strictObject({
  id: handoffId,
  pass: Type.Enum(['planner_assignment', 'planner_initial', 'planner_revise', 'planner_fix', 'planner_replan',
    'implement_piece', 'review_piece', 'fix_piece', 'resolve_conflicts', 'fix_visual_evidence']),
  sessionRowId: nullable(handoffId),
  pieceId: nullable(pieceIdSchema),
  attempt: nullable(counter),
  baseSha: nullable(commit),
  startSha: nullable(commit),
  observedHeadSha: commit,
  branchName: nullable(Type.String({ minLength: 1, maxLength: 1024, pattern: '^[^\\u0000]+$' })),
  pullNumber: nullable(counter),
  cause: code,
  paths: Type.Array(Type.String({ minLength: 1, maxLength: 300 }), { maxItems: 20 }),
});
const decisionBinding = {
  id: handoffId,
  ownershipEpoch: counter,
  reviewAttempt: counter,
  reviewedSha: commit,
  branchHeadSha: commit,
  evidenceDigest: Type.String({ pattern: '^[0-9a-f]{64}$' }),
  reason: code,
};

/** Only the current installation retains the private instructions for an authorized fix. */
export const branchPieceDecision = strictObject({
  ...decisionBinding,
  disposition: Type.Enum(['pending', 'requested', 'claimed', 'accepted']),
  claimedSessionId: nullable(handoffId),
  failingChecks: Type.Array(strictObject({
    name: Type.String({ minLength: 1, maxLength: 300, pattern: '\\S' }),
    outcome: code,
    url: nullable(Type.String({ pattern: HTTPS_URL_PATTERN, maxLength: 2_000 })),
    unrelated: Type.Optional(strictObject({ beforeRef: providerRef, afterRef: providerRef })),
  }), { maxItems: 100 }),
  nativeReview: nullable(strictObject({ pullNumber: counter, headSha: commit, providerRef, findingCount: nonNegativeInt })),
});
const reviewControl = strictObject({
  version: counter,
  pieceStartSha: nullable(commit),
  automaticClosed: Type.Boolean(),
  ownerCycles: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  lastUnchangedFixAttempt: nullable(counter),
  decision: nullable(branchPieceDecision),
});
export const branchPieceDecisionRecord = strictObject({
  ...decisionBinding,
  runId: runIdSchema,
  pieceId: pieceIdSchema,
  version: counter,
  requestId: handoffId,
  action: Type.Enum(['request_fix', 'accept', 'recheck']),
  decidedAt: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
});

const branchPieceSchema = strictObject({
  pieceId: pieceIdSchema,
  ordinal: Type.Integer({ minimum: 1, maximum: 20 }),
  title: Type.String({ minLength: 1, maxLength: 120 }),
  scope: Type.String({ minLength: 1, maxLength: 2_000 }),
  acceptanceChecks: Type.Array(Type.String({ maxLength: 2_000 }), { maxItems: 50 }),
  dependsOn: Type.Array(pieceIdSchema, { maxItems: 20 }),
  state: pieceStateSchema,
  blocker: nullable(pieceBlockerSchema),
  issueNumber: nullable(positiveInt),
  issueId: nullable(Type.String({ minLength: 1, maxLength: 200 })),
  issueUrl: nullable(httpsUrl),
  prNumber: nullable(positiveInt),
  prUrl: nullable(httpsUrl),
  headSha: nullable(shaRef),
  headRef: nullable(Type.String({ minLength: 1, maxLength: 256 })),
  roundsUsed: nonNegativeInt,
  openFindings: nullable(nonNegativeInt),
  checks: nullable(checksStateSchema),
  checksPassed: nullable(nonNegativeInt),
  checksTotal: nullable(nonNegativeInt),
  checksWaitStartedAt: nullable(isoUtcTimestamp),
  assignedAt: nullable(isoUtcTimestamp),
  attempts: nonNegativeInt,
  retryGuidance: nullable(Type.String({ maxLength: 4_000 })),
  closedPrs: Type.Array(strictObject({ number: positiveInt, url: httpsUrl }), { maxItems: 50 }),
  updatedAt: isoUtcTimestamp,
});

const branchSessionSchema = strictObject({
  id: opaqueIdSchema,
  pieceId: nullable(pieceIdSchema),
  role: sessionRoleSchema,
  workMode: workModeSchema,
  model: modelNameSchema,
  modelSource: Type.Optional(nullable(names('configured', 'provider'))),
  reasoningEffort: nullable(reasoningEffortSchema),
  sessionId: nullable(Type.String({ minLength: 1, maxLength: 256 })),
  sessionUrl: nullable(httpsUrl),
  headSha: nullable(shaRef),
  pendingTurnId: nullable(Type.String({ minLength: 1, maxLength: 256 })),
  providerState: nullable(agentTaskStateSchema),
  observedAt: nullable(isoUtcTimestamp),
  readMarker: Type.Optional(nullable(nonNegativeInt)),
  turnEndedAt: Type.Optional(nullable(isoUtcTimestamp)),
  active: Type.Boolean(),
  usageSource: nullable(costSourceSchema),
  usage: nullable(sessionUsageSchema),
  createdAt: isoUtcTimestamp,
  updatedAt: isoUtcTimestamp,
});

const branchReviewRoundSchema = strictObject({
  pieceId: pieceIdSchema,
  attempt: positiveInt,
  headSha: shaRef,
  reviewerSession: opaqueIdSchema,
  state: names('reviewing', 'posted', 'followed_up', 'concluded', 'discarded', 'failed'),
  counted: Type.Boolean(),
  verdict: nullable(branchVerdictSchema),
  commentId: nullable(Type.String({ minLength: 1, maxLength: 200 })),
  followUpRef: nullable(Type.String({ minLength: 1, maxLength: 200 })),
  apiReviewStatus: nullable(names('pending', 'completed', 'skipped')),
  apiReviewHeadSha: nullable(shaRef),
  apiReviewProviderRef: nullable(Type.String({ minLength: 1, maxLength: 200 })),
  apiReviewRequestedAt: nullable(isoUtcTimestamp),
  apiReviewCompletedAt: nullable(isoUtcTimestamp),
  apiReviewReason: nullable(reasonCodeSchema),
  apiReviewFindingCount: nullable(nonNegativeInt),
  createdAt: isoUtcTimestamp,
  updatedAt: isoUtcTimestamp,
});

const branchCostCheckpointSchema = strictObject({
  stage: costStageSchema,
  runSessionId: opaqueIdSchema,
  source: costSourceSchema,
  sourceId: Type.String({ minLength: 1, maxLength: 200 }),
  usage: sessionUsageSchema,
  sourceCoverage: nullable(sessionUsageSchema),
  observationMarker: nonNegativeInt,
  createdAt: isoUtcTimestamp,
  updatedAt: isoUtcTimestamp,
});

const branchConflictStageSchema = strictObject({
  outcome: names('skipped', 'running', 'resolved', 'failed'),
  attempts: nonNegativeInt,
  maxAttempts: positiveInt,
  expectedBaseSha: nullable(shaRef),
  expectedHeadSha: shaRef,
  testMergeBaseSha: Type.Optional(nullable(shaRef)),
  testMergeSha: Type.Optional(nullable(shaRef)),
  startedAt: isoUtcTimestamp,
  deadlineAt: isoUtcTimestamp,
  problemCode: nullable(reasonCodeSchema),
  manualRecheck: Type.Optional(Type.Boolean()),
  updatedAt: isoUtcTimestamp,
});

const branchConflictAttemptSchema = strictObject({
  attempt: positiveInt,
  trigger: names('automatic', 'owner'),
  guidance: nullable(Type.String({ minLength: 1, maxLength: 4_000 })),
  mergerModel: modelNameSchema,
  observedModel: nullable(modelNameSchema),
  expectedBaseSha: nullable(shaRef),
  expectedHeadSha: shaRef,
  state: names('requested', 'running', 'completed'),
  outcome: nullable(names('resolved', 'failed')),
  problemCode: nullable(reasonCodeSchema),
  problemNote: nullable(Type.String({ maxLength: 4_000 })),
  createdAt: isoUtcTimestamp,
  updatedAt: isoUtcTimestamp,
});

const branchEffectSchema = strictObject({
  id: opaqueIdSchema,
  pieceId: nullable(pieceIdSchema),
  kind: effectKindSchema,
  subject: Type.String({ minLength: 1, maxLength: 200 }),
  state: effectStateSchema,
  providerRef: nullable(Type.String({ minLength: 1, maxLength: 200 })),
  problemCode: nullable(reasonCodeSchema),
  attempts: nonNegativeInt,
  reservedAt: isoUtcTimestamp,
  updatedAt: isoUtcTimestamp,
});

const branchActivitySchema = strictObject({
  pieceId: nullable(pieceIdSchema),
  kind: activityKindSchema,
  label: Type.String({ minLength: 1, maxLength: 200 }),
  occurredAt: isoUtcTimestamp,
});

// Existing branches may still publish this exact schema alongside their v1 records.
const originalRunSnapshot = strictObject({
  schemaVersion: Type.Literal(1),
  kind: Type.Literal('software-factory-run'),
  runId: runIdSchema,
  provider: providerSchema,
  repository: strictObject({
    repositoryId: repositoryIdSchema,
    owner: Type.String({ minLength: 1, maxLength: 256 }),
    name: Type.String({ minLength: 1, maxLength: 256 }),
    defaultBranch: Type.String({ minLength: 1, maxLength: 256 }),
  }),
  ownership: strictObject({
    deviceId: deviceIdSchema,
    deviceName: deviceNameSchema,
    epoch: positiveInt,
    claimedAt: isoUtcTimestamp,
    lastHeartbeatAt: isoUtcTimestamp,
  }),
  snapshotVersion: positiveInt,
  updatedAt: isoUtcTimestamp,
  createdAt: isoUtcTimestamp,
  requester: strictObject({
    login: Type.String({ minLength: 1, maxLength: 256 }),
    githubId: Type.String({ minLength: 1, maxLength: 128 }),
  }),
  workItem: strictObject({
    key: workItemKeySchema,
    parentIssueNumber: positiveInt,
    title: Type.String({ maxLength: 1024 }),
    issueUrl: httpsUrl,
  }),
  config: strictObject({
    workMode: workModeSchema,
    customInstructions: nullable(Type.String({ maxLength: 4_000 })),
    planner: modelChoiceSchema,
    implementer: modelChoiceSchema,
    reviewer: strictObject({
      model: modelNameSchema,
      reasoningEffort: nullable(reasoningEffortSchema),
      sameFamily: Type.Boolean(),
    }),
    merger: modelChoiceSchema,
    conflictLimits: strictObject({
      maxAttempts: positiveInt,
      timeoutMs: positiveInt,
    }),
  }),
  status: strictObject({
    state: runStateSchema,
    resumeState: nullable(runStateSchema),
    attentionCode: nullable(reasonCodeSchema),
    attentionNote: nullable(Type.String({ maxLength: 4_000 })),
    pendingFeedback: nullable(Type.String({ minLength: 1, maxLength: 4_000 })),
    planCorrectionUsed: Type.Boolean(),
    pull: nullable(strictObject({
      number: positiveInt,
      url: httpsUrl,
      headSha: shaRef,
      draft: Type.Optional(Type.Boolean()),
    })),
  }),
  revisions: Type.Array(branchRevisionSchema, { maxItems: 10 }),
  pieces: Type.Array(branchPieceSchema, { maxItems: 20 }),
  sessions: Type.Array(branchSessionSchema, { maxItems: 500 }),
  reviewRounds: Type.Array(branchReviewRoundSchema, { maxItems: 200 }),
  costCheckpoints: Type.Array(branchCostCheckpointSchema, { maxItems: 1000 }),
  conflictStage: nullable(branchConflictStageSchema),
  conflictAttempts: Type.Array(branchConflictAttemptSchema, { maxItems: 100 }),
  effects: Type.Array(branchEffectSchema, { maxItems: 1000 }),
  activity: Type.Array(branchActivitySchema, { maxItems: RUN_SNAPSHOT_MAX_ACTIVITY }),
});

/** Versioned `runs/<runId>.json` cross-device run snapshot persisted on the artifact branch. */
export const RunBranchSnapshot = strictObject({
  ...originalRunSnapshot.properties,
  pieces: Type.Array(strictObject({
    ...branchPieceSchema.properties, reviewControl: Type.Optional(reviewControl),
  }), { maxItems: 20 }),
  phaseHold: Type.Optional(phaseHold),
  pieceDecisions: Type.Optional(Type.Array(branchPieceDecisionRecord)),
});
export type RunBranchSnapshot = Static<typeof RunBranchSnapshot>;

/** Serialized JSON Schema artifact committed under `work-items/schema.json` or `runs/schema.json`. */
export type BranchMetadataSchemaArtifact = {
  repositoryPath: (typeof BRANCH_METADATA_SCHEMA_PATHS)[number];
  namespace: 'work-items' | 'runs';
  source: 'WorkItemBranchMetadata' | 'RunBranchSnapshot';
  kind: 'software-factory-work-item' | 'software-factory-run';
  schemaVersion: 1;
  maxBytes: number;
  bytes: Uint8Array;
};

type BranchMetadataSchemaDefinition = Omit<BranchMetadataSchemaArtifact, 'bytes'> & {
  readonly json: string;
  validator?: Validator<TSchema>;
};

const branchMetadataSchemaDefinitions: readonly BranchMetadataSchemaDefinition[] = [
  {
    repositoryPath: branchMetadataSchemaPath('work-items'),
    namespace: 'work-items',
    source: 'WorkItemBranchMetadata',
    kind: 'software-factory-work-item',
    schemaVersion: 1,
    maxBytes: WORK_ITEM_METADATA_MAX_BYTES,
    json: JSON.stringify(WorkItemBranchMetadata),
  },
  {
    repositoryPath: branchMetadataSchemaPath('runs'),
    namespace: 'runs',
    source: 'RunBranchSnapshot',
    kind: 'software-factory-run',
    schemaVersion: 1,
    maxBytes: RUN_SNAPSHOT_MAX_BYTES,
    json: JSON.stringify(RunBranchSnapshot),
  },
];

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
const jsonSchemaMeta = Meta['https://json-schema.org/draft/2020-12/schema'];
const supportedSchemaKeywords = new Set([
  '$comment', '$id', '$schema', 'additionalProperties', 'anyOf', 'const', 'default', 'deprecated',
  'description', 'enum', 'examples', 'format', 'items', 'maxItems', 'maxLength', 'maximum',
  'minLength', 'minimum', 'pattern', 'properties', 'readOnly', 'required', 'title', 'type', 'writeOnly',
]);

function assertSupportedJsonSchema(value: unknown, depth = 0): asserts value is TSchema {
  if (depth > 64 || value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Invalid branch metadata schema structure.');
  }
  const schema = value as Record<string, unknown>;
  const keys = Object.keys(schema);
  if (keys.length === 0 || keys.some((key) => !supportedSchemaKeywords.has(key))) {
    throw new TypeError('Unsupported branch metadata schema keyword.');
  }
  if (!keys.some((key) => key === 'type' || key === 'anyOf' || key === 'const' || key === 'enum')) {
    throw new TypeError('Branch metadata schema node has no type or value definition.');
  }
  if (depth === 0 && !CheckSchema(jsonSchemaMeta, schema)) {
    throw new TypeError('Schema does not match the JSON Schema draft 2020-12 meta-schema.');
  }

  const properties = schema['properties'];
  if (properties !== undefined) {
    if (properties === null || typeof properties !== 'object' || Array.isArray(properties)) {
      throw new TypeError('Schema properties must be an object.');
    }
    for (const child of Object.values(properties)) {
      assertSupportedJsonSchema(child, depth + 1);
    }
  }
  const items = schema['items'];
  if (items !== undefined) {
    assertSupportedJsonSchema(items, depth + 1);
  }
  const additionalProperties = schema['additionalProperties'];
  if (additionalProperties !== undefined && typeof additionalProperties === 'object') {
    assertSupportedJsonSchema(additionalProperties, depth + 1);
  }
  const anyOf = schema['anyOf'];
  if (anyOf !== undefined) {
    if (!Array.isArray(anyOf)) {
      throw new TypeError('Schema anyOf must be an array.');
    }
    for (const child of anyOf) {
      assertSupportedJsonSchema(child, depth + 1);
    }
  }
}

function definitionForPath(repositoryPath: string): BranchMetadataSchemaDefinition {
  const definition = branchMetadataSchemaDefinitions.find((candidate) => candidate.repositoryPath === repositoryPath);
  if (!definition) {
    throw new TypeError(`Unsupported branch metadata schema path: "${repositoryPath}".`);
  }
  return definition;
}

function jsonSchemaValuesEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== typeof right) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left)
      && Array.isArray(right)
      && left.length === right.length
      && left.every((value, index) => jsonSchemaValuesEqual(value, right[index]));
  }
  if (typeof left !== 'object' || typeof right !== 'object') return false;

  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord);
  const rightKeys = Object.keys(rightRecord);
  return leftKeys.length === rightKeys.length
    && leftKeys.every((key) => Object.hasOwn(rightRecord, key)
      && jsonSchemaValuesEqual(leftRecord[key], rightRecord[key]));
}

function verifyBranchMetadataSchema(
  repositoryPath: string,
  bytes: Uint8Array,
): { json: string; validator: Validator<TSchema> } {
  const definition = definitionForPath(repositoryPath);
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    throw new TypeError(`Branch metadata schema "${repositoryPath}" is empty or is not a byte array.`);
  }
  if (bytes.length > definition.maxBytes) {
    throw new TypeError(
      `Branch metadata schema "${repositoryPath}" exceeds ${definition.maxBytes} bytes.`,
    );
  }

  let json: string;
  let parsed: unknown;
  try {
    json = utf8Decoder.decode(bytes);
    // Only the two exact, previously verified documents can reuse a compiled validator.
    if (json === definition.json && definition.validator) return { json, validator: definition.validator };
    parsed = JSON.parse(json);
  } catch {
    throw new TypeError(`Branch metadata schema "${repositoryPath}" is not valid UTF-8 JSON.`);
  }
  let validator: Validator<TSchema>;
  try {
    assertSupportedJsonSchema(parsed);
    validator = Compile(parsed);
  } catch {
    throw new TypeError(`Branch metadata schema "${repositoryPath}" is not a valid JSON Schema.`);
  }
  if (json === definition.json) {
    definition.validator = validator;
  } else if (!jsonSchemaValuesEqual(parsed, JSON.parse(definition.json)) &&
      !(definition.source === 'RunBranchSnapshot' && jsonSchemaValuesEqual(parsed, originalRunSnapshot))) {
    throw new TypeError(`Branch metadata schema "${repositoryPath}" does not match ${definition.source}.`);
  }
  return { json, validator };
}

/** Parses a verified schema without exposing the object retained by the validator. */
export function parseBranchMetadataSchemaArtifact(repositoryPath: string, bytes: Uint8Array): TSchema {
  return JSON.parse(verifyBranchMetadataSchema(repositoryPath, bytes).json);
}

/** Compiles a verified branch metadata JSON Schema artifact into a fast boolean JSON text validator. */
export function compileBranchMetadataSchemaArtifact(
  repositoryPath: string,
  bytes: Uint8Array,
): (rawText: string) => boolean {
  const { validator } = verifyBranchMetadataSchema(repositoryPath, bytes);
  return (rawText) => {
    try {
      return validator.Check(JSON.parse(rawText));
    } catch {
      return false;
    }
  };
}

let cachedSchemaArtifacts: BranchMetadataSchemaArtifact[] | undefined;

/** Materializes deterministic UTF-8 JSON Schema byte artifacts for `work-items` and `runs` namespaces. */
export function getBranchMetadataSchemaArtifacts(): BranchMetadataSchemaArtifact[] {
  cachedSchemaArtifacts ??= branchMetadataSchemaDefinitions.map((definition) => {
    const bytes = utf8Encoder.encode(definition.json);
    verifyBranchMetadataSchema(definition.repositoryPath, bytes);
    return {
      repositoryPath: definition.repositoryPath,
      namespace: definition.namespace,
      source: definition.source,
      kind: definition.kind,
      schemaVersion: definition.schemaVersion,
      maxBytes: definition.maxBytes,
      bytes,
    };
  });
  return cachedSchemaArtifacts.map((entry) => ({
    ...entry,
    bytes: entry.bytes.slice(),
  }));
}

let compiledWorkItemValidator: ReturnType<typeof CompileType<typeof WorkItemBranchMetadata>> | undefined;
let compiledRunSnapshotValidator: ReturnType<typeof CompileType<typeof RunBranchSnapshot>> | undefined;

/** Parses and validates `rawText` as an expected `WorkItemBranchMetadata` document, returning `null` on mismatch. */
export function parseWorkItemBranchMetadata(
  rawText: string,
  expected: { provider: ArtifactProvider; repositoryId: string; workItemKey: string },
): WorkItemBranchMetadata | null {
  if (utf8ByteLength(rawText) > WORK_ITEM_METADATA_MAX_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!(compiledWorkItemValidator ??= CompileType(WorkItemBranchMetadata)).Check(parsed)) return null;
  if (
    parsed.provider !== expected.provider ||
    parsed.repositoryId !== expected.repositoryId ||
    parsed.workItemKey !== expected.workItemKey
  ) {
    return null;
  }
  for (const attachment of parsed.attachments) {
    try {
      assertArtifactPath('attachments', attachment.repositoryPath);
    } catch {
      return null;
    }
  }
  return parsed;
}

/** Parses and validates `rawText` as an expected `RunBranchSnapshot` document, returning `null` on mismatch. */
export function parseRunBranchSnapshot(
  rawText: string,
  expected: { provider: ArtifactProvider; repositoryId: string; runId: string },
): RunBranchSnapshot | null {
  if (utf8ByteLength(rawText) > RUN_SNAPSHOT_MAX_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!(compiledRunSnapshotValidator ??= CompileType(RunBranchSnapshot)).Check(parsed)) return null;
  if (
    parsed.provider !== expected.provider ||
    parsed.repository.repositoryId !== expected.repositoryId ||
    parsed.runId !== expected.runId
  ) {
    return null;
  }
  return parsed;
}
