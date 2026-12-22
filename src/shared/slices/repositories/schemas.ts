import Type, { type Static } from 'typebox';
import {
  id,
  listOf,
  names,
  nullable,
  reasonCodeSchema,
  strictObject,
  urlSchema,
} from '../../core/schemas.js';
import { ArtifactBranchStatus } from '../artifacts/schemas.js';
import { IDENTITY_PROVIDERS } from '../identity/constants.js';
import {
  CONNECTION_ACCESS_STATES,
  CONNECTION_STATES,
  OPERATION_KINDS,
  OPERATION_STATES,
  REPOSITORY_SYNC_SOURCE_NAMES,
  REPOSITORY_SYNC_SOURCE_STATES,
  SYNC_TRIGGERS,
} from './constants.js';

const nonempty = Type.String({ minLength: 1 });
const provider = names(...IDENTITY_PROVIDERS);

/** Request body schema for `POST /api/connections/:id/sync`. */
export const SyncRequestSchema = strictObject({
  trigger: Type.Optional(names(...SYNC_TRIGGERS)),
});

/** Schema for a repository withheld from cross-repository reads because its access is unverified. */
export const WithheldRepositorySchema = strictObject({
  id,
  connectionId: id,
  name: nonempty,
  provider,
});
export type WithheldRepositoryDto = Static<typeof WithheldRepositorySchema>;

const connectionFields = {
  id,
  repoId: id,
  generation: Type.Optional(Type.Integer({ minimum: 1 })),
  name: nonempty,
  accountLabel: nonempty,
  state: names(...CONNECTION_STATES),
  access: names(...CONNECTION_ACCESS_STATES),
  artifactBranch: Type.Optional(nullable(ArtifactBranchStatus)),
};

/** Local connections link to the portal's repository scope, never a host path. */
export const ConnectionItemSchema = Type.Union([
  strictObject({ ...connectionFields, provider, host: nonempty, repositoryUrl: urlSchema }),
  strictObject({
    ...connectionFields, provider: Type.Literal('local_git'), host: Type.Literal('local'),
    repositoryId: Type.Optional(id),
    repositoryUrl: Type.String({ pattern: '^/issues\\?repo=[a-zA-Z0-9_-]{1,128}$' }),
    targetBranch: Type.Optional(nonempty),
  }),
]);

/** Response schema for `GET /api/connections` and `POST /api/access-checks`. */
export const ConnectionsResponse = listOf(ConnectionItemSchema);

/** Request body schema for `POST /api/access-checks`. */
export const AccessCheckRequest = strictObject({
  connectionId: Type.Optional(id),
});

/** Explicit owner confirmation body schema for destructive commands such as `POST /api/connections/:id/remove`. */
export const ConfirmedRequest = strictObject({
  confirmed: Type.Literal(true),
});

/** `202 Accepted` receipt schema for asynchronous operations (`{ operationId }`). */
export const OperationAcceptedResponse = strictObject({
  operationId: id,
});

/** Wire schema for a single repository sync source outcome inside an `OperationResponse`. */
export const OperationSourceSchema = strictObject({
  name: names(...REPOSITORY_SYNC_SOURCE_NAMES),
  state: names(...REPOSITORY_SYNC_SOURCE_STATES),
});

/** Response schema for `GET /api/operations/:id`. */
export const OperationResponse = strictObject({
  id,
  kind: names(...OPERATION_KINDS),
  state: names(...OPERATION_STATES),
  problemCode: nullable(reasonCodeSchema),
  sources: Type.Optional(Type.Array(OperationSourceSchema)),
});

/** Map of all `repositories` slice TypeBox wire schemas. */
export const RepositorySchemas = {
  syncRequest: SyncRequestSchema,
  connections: ConnectionsResponse,
  accessCheck: AccessCheckRequest,
  confirmed: ConfirmedRequest,
  operationAccepted: OperationAcceptedResponse,
  operation: OperationResponse,
} as const;

/** Static wire type for `POST /api/connections/:id/sync` request payloads. */
export type SyncRequestDto = Static<typeof SyncRequestSchema>;

/** Static wire type for a single connected repository summary item. */
export type ConnectionItemDto = Static<typeof ConnectionItemSchema>;

/** Static wire type for `GET /api/connections` and `POST /api/access-checks` responses. */
export type ConnectionsDto = Static<typeof ConnectionsResponse>;

/** Static wire type for `POST /api/access-checks` request payloads. */
export type AccessCheckRequestDto = Static<typeof AccessCheckRequest>;

/** Static wire type for `{ confirmed: true }` command payloads. */
export type ConfirmedRequestDto = Static<typeof ConfirmedRequest>;

/** Static wire type for `202 Accepted` operation receipts. */
export type OperationAcceptedDto = Static<typeof OperationAcceptedResponse>;

/** Static wire type for `GET /api/operations/:id` responses. */
export type OperationDto = Static<typeof OperationResponse>;

/** Alias preserving legacy `OperationView` naming across callers. */
export type OperationView = OperationDto;
