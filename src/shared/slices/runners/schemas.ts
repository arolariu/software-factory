import Type, { type Static } from 'typebox';
import { FlowStart, FlowStatus } from '../settings/schemas.js';
import {
  GATEWAY_STATES,
  HTTPS_RELAY_URL_PATTERN,
  LINK_PATHS,
  MAX_ACCOUNT_SESSION_LIMIT,
  MAX_PAIRING_TICKET_LENGTH,
  MAX_RELAY_URL_LENGTH,
  MAX_RUNNER_NAME_LENGTH,
  MAX_RUNNER_VERSION_LENGTH,
  MIN_ACCOUNT_SESSION_LIMIT,
  PAIRING_STATES,
  RELAY_MODES,
  RUNNER_ARCHES,
  RUNNER_COPILOT_GRANT_STATES,
  RUNNER_PLATFORMS,
  RUNNER_STATES,
  RUNNER_UUID_PATTERN,
  VISIBLE_RUNNER_STATES,
} from './constants.js';

export { FlowStart, FlowStatus };

const uuid = Type.String({ pattern: RUNNER_UUID_PATTERN });
const nonNegativeInt = Type.Integer({ minimum: 0 });
const safeVersion = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const sessionLimit = Type.Integer({
  minimum: MIN_ACCOUNT_SESSION_LIMIT,
  maximum: MAX_ACCOUNT_SESSION_LIMIT,
});

/** Operating system identifier reported by a BYOC runner. */
export const RunnerPlatform = Type.Enum(RUNNER_PLATFORMS);
export type RunnerPlatform = Static<typeof RunnerPlatform>;

/** CPU architecture identifier reported by a BYOC runner. */
export const RunnerArch = Type.Enum(RUNNER_ARCHES);
export type RunnerArch = Static<typeof RunnerArch>;

/** Active QUIC link transport path (`direct` socket or `iroh-relay`). */
export const LinkPath = Type.Enum(LINK_PATHS);
export type LinkPath = Static<typeof LinkPath>;

/** Instance relay mode governing `factory-gateway` connectivity. */
export const RelayMode = Type.Enum(RELAY_MODES);
export type RelayMode = Static<typeof RelayMode>;

/** Lifecycle state of a BYOC runner record. */
export const RunnerState = Type.Enum(RUNNER_STATES);
export type RunnerState = Static<typeof RunnerState>;

/** Lifecycle state of a runner pairing ticket. */
export const PairingState = Type.Enum(PAIRING_STATES);
export type PairingState = Static<typeof PairingState>;

/** Lifecycle state of a runner's dedicated GitHub Copilot OAuth grant. */
export const RunnerCopilotGrantState = Type.Enum(RUNNER_COPILOT_GRANT_STATES);
export type RunnerCopilotGrantState = Static<typeof RunnerCopilotGrantState>;

/** Operational readiness state of the supervised `factory-gateway` sidecar. */
export const GatewayState = Type.Enum(GATEWAY_STATES);
export type GatewayState = Static<typeof GatewayState>;

/** Wire DTO describing the current `factory-gateway` supervisor status and addresses. */
export const GatewayStatusDto = Type.Object({
  state: GatewayState,
  reason: Type.Union([Type.String(), Type.Null()]),
  endpointId: Type.Union([Type.String(), Type.Null()]),
  directAddresses: Type.Array(Type.String()),
  relayUrl: Type.Union([Type.String(), Type.Null()]),
}, { additionalProperties: false });
export type GatewayStatusDto = Static<typeof GatewayStatusDto>;

/** Wire DTO describing persisted singleton BYOC relay and concurrency settings. */
export const ByocSettingsDto = Type.Object({
  version: safeVersion,
  relayMode: RelayMode,
  relayUrl: Type.Union([Type.String(), Type.Null()]),
  accountSessionLimit: sessionLimit,
}, { additionalProperties: false });
export type ByocSettingsDto = Static<typeof ByocSettingsDto>;

/** Request body schema for `PATCH /api/settings/byoc`. */
export const UpdateByocSettingsBody = Type.Object({
  version: safeVersion,
  relayMode: RelayMode,
  relayUrl: Type.Optional(
    Type.Union([
      Type.String({ pattern: HTTPS_RELAY_URL_PATTERN, maxLength: MAX_RELAY_URL_LENGTH }),
      Type.Null(),
    ]),
  ),
  accountSessionLimit: Type.Optional(sessionLimit),
}, { additionalProperties: false });
export type UpdateByocSettingsBody = Static<typeof UpdateByocSettingsBody>;

/** Wire summary DTO for a paired or pending-Copilot BYOC runner. */
export const RunnerSummaryDto = Type.Object({
  id: uuid,
  name: Type.String({ minLength: 1, maxLength: MAX_RUNNER_NAME_LENGTH }),
  publicKey: Type.String({ minLength: 1 }),
  platform: RunnerPlatform,
  arch: RunnerArch,
  version: Type.String({ minLength: 1, maxLength: MAX_RUNNER_VERSION_LENGTH }),
  state: Type.Enum(VISIBLE_RUNNER_STATES),
  isDefault: Type.Boolean(),
  online: Type.Boolean(),
  linkPath: Type.Union([LinkPath, Type.Null()]),
  capacity: nonNegativeInt,
  runningSessions: nonNegativeInt,
  parkedSessions: nonNegativeInt,
  engineAvailable: Type.Optional(Type.Boolean()),
  copilotGrantState: Type.Union([RunnerCopilotGrantState, Type.Null()]),
  activeCopilotFlow: Type.Union([FlowStart, Type.Null()]),
  lastHeartbeatAt: Type.Union([nonNegativeInt, Type.Null()]),
  createdAt: nonNegativeInt,
}, { additionalProperties: false });
export type RunnerSummaryDto = Static<typeof RunnerSummaryDto>;

/** Response payload for `GET /api/runners`. */
export const RunnersResponseDto = Type.Object({
  gateway: GatewayStatusDto,
  settings: ByocSettingsDto,
  runners: Type.Array(RunnerSummaryDto),
}, { additionalProperties: false });
export type RunnersResponseDto = Static<typeof RunnersResponseDto>;

/** Response payload (`201 Created`) for `POST /api/runners/pairings`. */
export const PairingCreatedDto = Type.Object({
  pairingId: uuid,
  ticket: Type.String({ minLength: 1, maxLength: MAX_PAIRING_TICKET_LENGTH }),
  expiresAt: nonNegativeInt,
}, { additionalProperties: false });
export type PairingCreatedDto = Static<typeof PairingCreatedDto>;

/** Response payload for `GET /api/runners/pairings/:id`. */
export const PairingStatusDto = Type.Object({
  pairingId: uuid,
  state: PairingState,
  expiresAt: nonNegativeInt,
  runnerId: Type.Union([uuid, Type.Null()]),
}, { additionalProperties: false });
export type PairingStatusDto = Static<typeof PairingStatusDto>;

/** Request body schema for `PATCH /api/runners/:id`. */
export const UpdateRunnerBody = Type.Object({
  name: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_RUNNER_NAME_LENGTH })),
  isDefault: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });
export type UpdateRunnerBody = Static<typeof UpdateRunnerBody>;

/** Response payload for `DELETE /api/runners/:id`. */
export const RunnerUnpairedDto = Type.Object({
  runnerId: uuid,
  state: Type.Literal('unpaired'),
}, { additionalProperties: false });
export type RunnerUnpairedDto = Static<typeof RunnerUnpairedDto>;

/** Route parameter schema for `/api/runners/:id*`. */
export const RunnerIdParam = Type.Object({ id: uuid }, { additionalProperties: false });
export type RunnerIdParam = Static<typeof RunnerIdParam>;

/** Route parameter schema for `/api/runners/pairings/:id`. */
export const PairingIdParam = Type.Object({ id: uuid }, { additionalProperties: false });
export type PairingIdParam = Static<typeof PairingIdParam>;

/** Route parameter schema for `/api/runners/:id/copilot-grant/:flowId*`. */
export const RunnerFlowParam = Type.Object({ id: uuid, flowId: uuid }, { additionalProperties: false });
export type RunnerFlowParam = Static<typeof RunnerFlowParam>;

/** Optional closed empty JSON object body schema for trigger POST endpoints. */
export const EmptyBody = Type.Optional(Type.Object({}, { additionalProperties: false }));
export type EmptyBody = Static<typeof EmptyBody>;
