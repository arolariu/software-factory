import Type, { type Static } from 'typebox';
import { id, nullable, strictObject } from '../../core/schemas.js';

const label = Type.String({ minLength: 1, maxLength: 255 });
const branch = Type.String({ minLength: 1, maxLength: 1024 });
const sha = Type.String({ pattern: '^[0-9a-f]{40}$' });

export const LocalSelections = strictObject({
  native: Type.Boolean(),
  items: Type.Array(strictObject({ id, label, expiresAt: Type.Integer() })),
});
export const InspectLocal = strictObject({ selectionId: id, targetBranch: Type.Optional(branch) });
export const LocalInspection = strictObject({
  label,
  bare: Type.Boolean(),
  branches: Type.Array(branch),
  suggestedBranch: nullable(branch),
  targetSha: nullable(sha),
  artifactBranch: nullable(branch),
  artifactHead: nullable(sha),
});
export type LocalSelectionsDto = Static<typeof LocalSelections>;
export type InspectLocalDto = Static<typeof InspectLocal>;
export type LocalInspectionDto = Static<typeof LocalInspection>;
export const LocalConnect = strictObject({
  requestId: id,
  selectionId: id,
  connectionId: Type.Optional(id),
  targetBranch: branch,
  expectedTargetSha: sha,
  expectedArtifactHead: nullable(sha),
  confirmed: Type.Literal(true),
});
export const LocalConnectionResult = strictObject({ connectionId: id });
export type LocalConnectDto = Static<typeof LocalConnect>;

/** Internal record links are generated at read time, never imported from Git. */
export const localIssueLink = Type.String({ pattern: '^/issues\\?repo=[a-zA-Z0-9_-]{1,128}&issue=[1-9][0-9]{0,15}$' });
export const localReviewLink = Type.String({ pattern: '^/runs/[a-zA-Z0-9_-]{1,128}$' });
