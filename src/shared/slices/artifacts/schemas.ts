import Type, { type Static } from 'typebox';
import { at, id, names, nullable, strictObject, urlSchema } from '../../core/schemas.js';
import {
  ARTIFACT_BRANCH_PREFIX,
  ARTIFACT_BRANCH_REASONS,
  ARTIFACT_BRANCH_STATES,
  ARTIFACT_OWNER_ALIAS_PATTERN,
  MAX_DRIFT_DIFF_FILES,
  MAX_DRIFT_PATCH_CHARS,
  MAX_DRIFT_PATH_LENGTH,
  MAX_DRIFT_VALIDATION_ERROR_LENGTH,
} from './constants.js';

const count = Type.Integer({ minimum: 0 });
const gitSha = Type.String({ pattern: '^[0-9a-f]{40,64}$' });

/** Wire DTO describing a repository connection's artifact-branch lifecycle status. */
export const ArtifactBranchStatus = Type.Union([
  strictObject({
    connectionId: id,
    branchName: Type.String({ pattern: `^${ARTIFACT_BRANCH_PREFIX}${ARTIFACT_OWNER_ALIAS_PATTERN}$` }),
    ownerAlias: Type.String({ pattern: `^${ARTIFACT_OWNER_ALIAS_PATTERN}$` }),
    state: names(...ARTIFACT_BRANCH_STATES),
    reasonCode: nullable(names(...ARTIFACT_BRANCH_REASONS)),
    rootCommitSha: nullable(gitSha),
    lastFactoryCommitSha: nullable(gitSha),
    observedHeadSha: nullable(gitSha),
    lastVerifiedAt: nullable(at),
    pendingMetadataCount: Type.Optional(count),
  }),
  strictObject({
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
export type ArtifactBranchStatus = Static<typeof ArtifactBranchStatus>;

/** Nullable wrapper around {@link ArtifactBranchStatus} returned by `GET /api/connections/:id/artifacts/branch`. */
export const NullableArtifactBranchStatus = nullable(ArtifactBranchStatus);
export type NullableArtifactBranchStatus = Static<typeof NullableArtifactBranchStatus>;

/** Query-string parameters accepted by `GET /api/connections/:id/artifacts/branch/drift`. */
export const ArtifactBranchDriftQuery = strictObject({
  offset: Type.Optional(Type.String({ pattern: '^(?:0|[1-9][0-9]{0,5})$' })),
  limit: Type.Optional(Type.String({ pattern: `^(?:[1-9]|[1-4][0-9]|${MAX_DRIFT_DIFF_FILES})$` })),
});
export type ArtifactBranchDriftQuery = Static<typeof ArtifactBranchDriftQuery>;

/** Single drifted `jobs/` file diff and schema-validation entry inside {@link ArtifactBranchDriftResponse}. */
export const ArtifactBranchDriftFileDto = strictObject({
  path: Type.String({ minLength: 1, maxLength: MAX_DRIFT_PATH_LENGTH }),
  status: names('added', 'modified', 'removed', 'renamed'),
  patch: nullable(Type.String({ maxLength: MAX_DRIFT_PATCH_CHARS })),
  valid: Type.Boolean(),
  validationError: nullable(Type.String({ maxLength: MAX_DRIFT_VALIDATION_ERROR_LENGTH })),
});
export type ArtifactBranchDriftFileDto = Static<typeof ArtifactBranchDriftFileDto>;

/** Paginated response returned by `GET /api/connections/:id/artifacts/branch/drift`. */
export const ArtifactBranchDriftResponse = strictObject({
  baseSha: nullable(gitSha),
  headSha: nullable(gitSha),
  reviewUrl: Type.Optional(urlSchema),
  /** A provider fallback, distinct from normal pagination of a complete comparison. */
  headOnly: Type.Optional(Type.Literal(true)),
  files: Type.Array(ArtifactBranchDriftFileDto, { maxItems: MAX_DRIFT_DIFF_FILES }),
  valid: Type.Boolean(),
  totalFiles: count,
  offset: count,
  limit: Type.Integer({ minimum: 1, maximum: MAX_DRIFT_DIFF_FILES }),
  hasMore: Type.Boolean(),
  truncated: Type.Boolean(),
  omittedCount: count,
});
export type ArtifactBranchDriftResponse = Static<typeof ArtifactBranchDriftResponse>;
