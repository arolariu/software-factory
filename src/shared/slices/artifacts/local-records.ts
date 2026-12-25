import Type, { type Static } from 'typebox';
import { at, id, names, nullable, strictObject } from '../../core/schemas.js';
import { ISSUE_BODY_MAX_LENGTH, ISSUE_LABEL_MAX_LENGTH, ISSUE_LABELS_MAX_ITEMS, ISSUE_TITLE_MAX_LENGTH } from '../issues/constants.js';
import { ARTIFACT_OWNER_ALIAS_PATTERN } from './constants.js';
import { branchPlanSchema, branchVerdictSchema, RunBranchSnapshot } from './branch-metadata.js';

export const LocalManifest = strictObject({
  kind: Type.Literal('software-factory-classic-git'),
  schemaVersion: Type.Literal(1),
  provider: Type.Literal('local_git'),
  repositoryId: Type.String({ pattern: '^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$' }),
  ownerAlias: Type.String({ pattern: `^${ARTIFACT_OWNER_ALIAS_PATTERN}$` }),
  ownerMarker: Type.String({ pattern: '^[a-f0-9]{64}$' }),
});
export type LocalManifest = Static<typeof LocalManifest>;

const counter = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
export const LocalCounters = strictObject({ nextIssue: counter, nextPull: counter });
export type LocalCounters = Static<typeof LocalCounters>;
export interface LocalEntry { path: string; bytes: Uint8Array }

const key = Type.String({ pattern: '^[1-9][0-9]{0,15}$' });
const sha = Type.String({ pattern: '^[a-f0-9]{40}$' });
const body = Type.String({ maxLength: ISSUE_BODY_MAX_LENGTH });
const title = Type.String({ minLength: 1, maxLength: ISSUE_TITLE_MAX_LENGTH });
export const LocalBranch = strictObject({ ref: Type.String({ minLength: 1 }), head: sha, base: sha, epoch: counter });
export const LocalIssue = strictObject({
  schemaVersion: Type.Literal(1), key, title, body, revision: counter,
  labels: Type.Array(Type.String({ minLength: 1, maxLength: ISSUE_LABEL_MAX_LENGTH }), { maxItems: ISSUE_LABELS_MAX_ITEMS }),
  createdAt: at, updatedAt: at, closedAt: nullable(at), nextComment: counter,
});
export type LocalIssue = Static<typeof LocalIssue>;
export const LocalComment = strictObject({ schemaVersion: Type.Literal(1), key, issueKey: key, body, createdAt: at });
export const LocalPull = strictObject({
  schemaVersion: Type.Literal(1), key, issueKey: key, runId: id, title, body,
  headRef: Type.String({ minLength: 1 }), baseRef: Type.String({ minLength: 1 }),
  headSha: sha, baseSha: sha, draft: Type.Boolean(), state: names('open', 'merged', 'closed'),
  reviewedHead: nullable(sha), reviewedBase: nullable(sha), mergedSha: nullable(sha),
});
export type LocalPull = Static<typeof LocalPull>;
export const StandalonePull = strictObject({
  schemaVersion: Type.Literal(2), kind: Type.Literal('standalone'), key, revision: counter, title, body,
  headRef: Type.String({ minLength: 1 }), baseRef: Type.String({ minLength: 1 }),
  headSha: sha, baseSha: sha, draft: Type.Boolean(), state: names('open', 'merged', 'closed'),
  reviewedHead: nullable(sha), reviewedBase: nullable(sha), mergedSha: nullable(sha),
});
export type StandalonePull = Static<typeof StandalonePull>;
export const TrackerPull = Type.Union([LocalPull, StandalonePull]);

const snapshot = RunBranchSnapshot.properties;
const commonHistory = { schemaVersion: Type.Literal(1), runId: snapshot.runId, headSha: sha };
export const LocalHistory = Type.Union([
  strictObject({ ...commonHistory, kind: Type.Literal('plan'), revision: counter, plan: branchPlanSchema,
    outsideFiles: Type.Integer({ minimum: 0 }), createdAt: Type.Integer({ minimum: 0 }) }),
  strictObject({ ...commonHistory, kind: Type.Literal('decision'), revision: counter,
    decision: Type.Union([Type.Literal('approve'), Type.Literal('reject'), Type.Literal('request_changes')]),
    feedback: nullable(Type.String({ maxLength: 4_000 })),
    decidedAt: Type.Integer({ minimum: 0 }) }),
  strictObject({ ...commonHistory, kind: Type.Literal('review'), pieceId: id, attempt: counter,
    documentSha: sha, verdict: branchVerdictSchema }),
]);
export type LocalHistory = Static<typeof LocalHistory>;

const digest = Type.String({ pattern: '^[a-f0-9]{64}$' });
export const LocalCheckpoint = strictObject({
  schemaVersion: Type.Literal(1), kind: Type.Literal('software-factory-local-run'), provider: Type.Literal('local_git'),
  runId: snapshot.runId, repositoryId: LocalManifest.properties.repositoryId, snapshotVersion: counter,
  ownership: snapshot.ownership, createdAt: at, updatedAt: at,
  issueKey: key, issueRevision: counter, title, targetRef: Type.String({ minLength: 1 }), baseSha: sha,
  runRef: Type.String({ minLength: 1 }),
  config: strictObject({ ...snapshot.config.properties, workMode: Type.Literal('factory_managed') }),
  status: strictObject({ ...snapshot.status.properties,
    pull: nullable(strictObject({ number: counter, headSha: sha, draft: Type.Boolean() })) }),
  pieces: snapshot.pieces, sessions: snapshot.sessions, reviewRounds: snapshot.reviewRounds,
  costCheckpoints: snapshot.costCheckpoints, conflictStage: snapshot.conflictStage,
  conflictAttempts: snapshot.conflictAttempts, effects: snapshot.effects, activity: snapshot.activity,
  history: Type.Array(strictObject({ path: Type.String({ maxLength: 512 }), digest })), historyDigest: digest,
});
export type LocalCheckpoint = Static<typeof LocalCheckpoint>;

export interface LocalRunArchive {
  snapshot: LocalCheckpoint;
  blobSha: string;
  headSha: string;
  history: LocalEntry[];
  pull: LocalPull | null;
}

const recordPaths = [
  /^(?:manifest|local\/counters)\.json$/,
  /^local\/branches\/[a-zA-Z0-9_-]{1,128}\.json$/,
  /^(?:work-items|pull-requests)\/[1-9]\d{0,15}\.json$/,
  /^comments\/[1-9]\d{0,15}\/[1-9]\d{0,15}\.json$/,
  /^runs\/[a-zA-Z0-9_-]{1,128}\.json$/,
  /^history\/[a-zA-Z0-9_-]{1,128}\/(?:plans|decisions)\/[1-9]\d*\.json$/,
  /^history\/[a-zA-Z0-9_-]{1,128}\/reviews\/[a-zA-Z0-9_-]{1,128}\/[1-9]\d*(?:-[1-9]\d*)?\.json$/,
  /^(?:attachments|jobs\/[a-zA-Z0-9_-]{1,128}\/visual-evidence)\/[a-zA-Z0-9_-]{1,128}\.(?:png|jpg|jpeg|webp|gif)$/,
];

/** The local tracker has a distinct format; hosted metadata writers may not update it. */
export function assertLocalPath(path: string): string {
  if (!recordPaths.some((pattern) => pattern.test(path))) throw new TypeError('Invalid Classic Git record path.');
  return path;
}
