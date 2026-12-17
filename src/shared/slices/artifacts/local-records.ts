import Type, { type Static } from 'typebox';
import { at, id, names, nullable, strictObject } from '../../core/schemas.js';
import { ISSUE_BODY_MAX_LENGTH, ISSUE_LABEL_MAX_LENGTH, ISSUE_LABELS_MAX_ITEMS, ISSUE_TITLE_MAX_LENGTH } from '../issues/constants.js';
import { ARTIFACT_OWNER_ALIAS_PATTERN } from './constants.js';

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
