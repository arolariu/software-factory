import Type, { type Static } from 'typebox';
import { FlowStart, FlowStatus } from '../slices/settings/schemas.js';

export { FlowStart, FlowStatus };

const uuid = Type.String({ pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' });
const nonNegativeInt = Type.Integer({ minimum: 0 });
const safeVersion = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const sessionLimit = Type.Integer({ minimum: 1, maximum: 64 });

export const RunnerPlatform = Type.Enum(['windows', 'macos', 'linux']);
export type RunnerPlatform = Static<typeof RunnerPlatform>;

export const RunnerArch = Type.Enum(['x64', 'arm64']);
export type RunnerArch = Static<typeof RunnerArch>;

export const LinkPath = Type.Enum(['direct', 'relay']);
export type LinkPath = Static<typeof LinkPath>;

export const RelayMode = Type.Enum(['none', 'n0', 'url']);
export type RelayMode = Static<typeof RelayMode>;

export const RunnerState = Type.Enum(['needs_copilot', 'paired', 'unpaired']);
export type RunnerState = Static<typeof RunnerState>;

export const PairingState = Type.Enum(['waiting', 'needs_copilot', 'paired', 'expired']);
export type PairingState = Static<typeof PairingState>;

export const RunnerCopilotGrantState = Type.Enum(['active', 'needs_reauth', 'revoked']);
export type RunnerCopilotGrantState = Static<typeof RunnerCopilotGrantState>;

export const GatewayState = Type.Enum(['ready', 'starting', 'unavailable']);
export type GatewayState = Static<typeof GatewayState>;

export const GatewayStatusDto = Type.Object({
  state: GatewayState,
  reason: Type.Union([Type.String(), Type.Null()]),
  endpointId: Type.Union([Type.String(), Type.Null()]),
  directAddresses: Type.Array(Type.String()),
  relayUrl: Type.Union([Type.String(), Type.Null()]),
}, { additionalProperties: false });
export type GatewayStatusDto = Static<typeof GatewayStatusDto>;

export const ByocSettingsDto = Type.Object({
  version: safeVersion,
  relayMode: RelayMode,
  relayUrl: Type.Union([Type.String(), Type.Null()]),
  accountSessionLimit: sessionLimit,
}, { additionalProperties: false });
export type ByocSettingsDto = Static<typeof ByocSettingsDto>;

export const UpdateByocSettingsBody = Type.Object({
  version: safeVersion,
  relayMode: RelayMode,
  relayUrl: Type.Optional(Type.Union([Type.String({ pattern: '^https://[^\\s]+$', maxLength: 512 }), Type.Null()])),
  accountSessionLimit: Type.Optional(sessionLimit),
}, { additionalProperties: false });
export type UpdateByocSettingsBody = Static<typeof UpdateByocSettingsBody>;

export const RunnerSummaryDto = Type.Object({
  id: uuid,
  name: Type.String({ minLength: 1, maxLength: 64 }),
  publicKey: Type.String({ minLength: 1 }),
  platform: RunnerPlatform,
  arch: RunnerArch,
  version: Type.String({ minLength: 1, maxLength: 64 }),
  state: Type.Enum(['needs_copilot', 'paired']),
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

export const RunnersResponseDto = Type.Object({
  gateway: GatewayStatusDto,
  settings: ByocSettingsDto,
  runners: Type.Array(RunnerSummaryDto),
}, { additionalProperties: false });
export type RunnersResponseDto = Static<typeof RunnersResponseDto>;

export const PairingCreatedDto = Type.Object({
  pairingId: uuid,
  ticket: Type.String({ minLength: 1, maxLength: 4096 }),
  expiresAt: nonNegativeInt,
}, { additionalProperties: false });
export type PairingCreatedDto = Static<typeof PairingCreatedDto>;

export const PairingStatusDto = Type.Object({
  pairingId: uuid,
  state: PairingState,
  expiresAt: nonNegativeInt,
  runnerId: Type.Union([uuid, Type.Null()]),
}, { additionalProperties: false });
export type PairingStatusDto = Static<typeof PairingStatusDto>;

export const UpdateRunnerBody = Type.Object({
  name: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  isDefault: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });
export type UpdateRunnerBody = Static<typeof UpdateRunnerBody>;

export const RunnerUnpairedDto = Type.Object({
  runnerId: uuid,
  state: Type.Literal('unpaired'),
}, { additionalProperties: false });
export type RunnerUnpairedDto = Static<typeof RunnerUnpairedDto>;

export const RunnerIdParam = Type.Object({ id: uuid }, { additionalProperties: false });
export type RunnerIdParam = Static<typeof RunnerIdParam>;

export const PairingIdParam = Type.Object({ id: uuid }, { additionalProperties: false });
export type PairingIdParam = Static<typeof PairingIdParam>;

export const RunnerFlowParam = Type.Object({ id: uuid, flowId: uuid }, { additionalProperties: false });
export type RunnerFlowParam = Static<typeof RunnerFlowParam>;

export const EmptyBody = Type.Optional(Type.Object({}, { additionalProperties: false }));
export type EmptyBody = Static<typeof EmptyBody>;
