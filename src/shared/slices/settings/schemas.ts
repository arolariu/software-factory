import Type, { type Static } from 'typebox';
import { DESKTOP_FOLDERS } from '../../core/desktop-constants.js';
import { DesktopSettings } from '../../core/desktop.js';
import { id, nullable, strictObject } from '../../core/schemas.js';
import {
  DEVICE_USER_CODE_PATTERN,
  FLOW_ID_PATTERN,
  FLOW_STATES,
  GITHUB_DEVICE_VERIFICATION_URL,
  MAX_DEVICE_LABEL_LENGTH,
  MAX_FACTORY_MANAGED_CONCURRENT,
  MAX_INSTANCE_ID_LENGTH,
  MIN_DEVICE_LABEL_LENGTH,
  MIN_FACTORY_MANAGED_CONCURRENT,
  MIN_INSTANCE_ID_LENGTH,
  SETUP_PAIR_CODE_PATTERN,
  SETUP_STATES,
  TEAM_RUNS_MODES,
} from './constants.js';

/** Response schema for `GET /api/setup/status`. */
export const SetupStatus = strictObject({
  state: Type.Enum(SETUP_STATES),
  pairingAvailable: Type.Boolean(),
  paired: Type.Boolean(),
  signInAvailable: Type.Boolean(),
});
/** Static wire DTO for `GET /api/setup/status`. */
export type SetupStatus = Static<typeof SetupStatus>;

/** Request body schema for `POST /api/setup/pair`. */
export const SetupPair = strictObject({
  code: Type.String({ pattern: SETUP_PAIR_CODE_PATTERN }),
});
/** Static wire DTO for `POST /api/setup/pair`. */
export type SetupPair = Static<typeof SetupPair>;

const flowId = Type.String({ pattern: FLOW_ID_PATTERN });

/** Route parameter schema for `/api/authorization/flows/:id` endpoints. */
export const FlowPath = strictObject({ id: flowId });
/** Static wire DTO for `/api/authorization/flows/:id` path parameters. */
export type FlowPath = Static<typeof FlowPath>;

const flow = { flowId, expiresAt: Type.Integer({ minimum: 0 }) };
const repository = { purpose: Type.Literal('repository'), repository: Type.String({ minLength: 1 }) };
const connection = strictObject({ id, generation: Type.Integer({ minimum: 1 }) });
const browserInstructions = strictObject({
  url: Type.Literal(GITHUB_DEVICE_VERIFICATION_URL),
  userCode: Type.String({ pattern: DEVICE_USER_CODE_PATTERN }),
});

/** Only a superseded repository binding can be returned without a code, for cancellation. */
export const FlowStart = Type.Union([
  strictObject({
    ...flow,
    target: Type.Union([
      strictObject({ purpose: Type.Literal('portal') }),
      strictObject({ purpose: Type.Literal('copilot'), accountId: Type.Optional(id) }),
      strictObject(repository),
    ]),
    browserInstructions,
  }),
  strictObject({
    ...flow,
    target: Type.Union([strictObject({ ...repository, reconnect: connection }), strictObject({ ...repository, existing: connection })]),
    browserInstructions: nullable(browserInstructions),
  }),
]);
/** Static wire DTO for started/active GitHub device authorization instructions. */
export type FlowStart = Static<typeof FlowStart>;

/** Response schema for `GET /api/authorization/flows`. */
export const ActiveFlow = strictObject({ flow: nullable(FlowStart) });
/** Static wire DTO for `GET /api/authorization/flows`. */
export type ActiveFlow = Static<typeof ActiveFlow>;

/** Response schema for `GET /api/authorization/flows/:id`. */
export const FlowStatus = strictObject({
  state: Type.Enum(FLOW_STATES),
});
/** Static wire DTO for `GET /api/authorization/flows/:id`. */
export type FlowStatus = Static<typeof FlowStatus>;

/** Confirmed repository binding returned by a completed repository device flow. */
export const RepositoryFlowResult = strictObject({ connectionId: id });
export type RepositoryFlowResult = Static<typeof RepositoryFlowResult>;

const version = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const teamRunsMode = Type.Enum(TEAM_RUNS_MODES);
const factoryManagedMaxConcurrent = Type.Integer({
  minimum: MIN_FACTORY_MANAGED_CONCURRENT,
  maximum: MAX_FACTORY_MANAGED_CONCURRENT,
});
const instanceId = Type.String({
  minLength: MIN_INSTANCE_ID_LENGTH,
  maxLength: MAX_INSTANCE_ID_LENGTH,
});
const deviceLabel = Type.String({
  minLength: MIN_DEVICE_LABEL_LENGTH,
  maxLength: MAX_DEVICE_LABEL_LENGTH,
});

/** Response schema for `GET /api/settings/instance` and `PUT /api/settings/instance`. */
export const InstanceSettings = strictObject({
  version,
  repositoryEnabled: Type.Boolean(),
  githubClientId: Type.String(),
  copilotEnabled: Type.Optional(Type.Literal(true)),
  teamRuns: teamRunsMode,
  visualEvidenceEnabled: Type.Boolean(),
  factoryManagedMaxConcurrent: Type.Optional(factoryManagedMaxConcurrent),
  instanceId,
  deviceLabel,
});
/** Static wire DTO for instance-level management settings. */
export type InstanceSettings = Static<typeof InstanceSettings>;

/** Request body schema for `PUT /api/settings/instance`. */
export const UpdateInstanceSettings = strictObject({
  version,
  repositoryEnabled: Type.Boolean(),
  teamRuns: Type.Optional(teamRunsMode),
  visualEvidenceEnabled: Type.Optional(Type.Boolean()),
  factoryManagedMaxConcurrent: Type.Optional(factoryManagedMaxConcurrent),
  deviceLabel: Type.Optional(deviceLabel),
});
/** Static wire DTO for updating instance-level management settings. */
export type UpdateInstanceSettings = Static<typeof UpdateInstanceSettings>;

/** Union of valid team-runs policy mode literals. */
export type TeamRunsMode = (typeof TEAM_RUNS_MODES)[number];

/** Schema for a change of the desktop app's settings. The others stay as they are. */
export const UpdateDesktopSettings = Type.Partial(DesktopSettings, { additionalProperties: false, minProperties: 1 });

/** Schema for what the page asks to see in the file manager. It names a run or a saved file by its ID, never by a path. */
export const DesktopRevealRequest = Type.Union([
  strictObject({ target: Type.Literal('workspace'), runId: id }),
  strictObject({ target: Type.Literal('saved'), id: Type.String({ minLength: 1, maxLength: 64 }) }),
  strictObject({ target: Type.Enum(DESKTOP_FOLDERS) }),
]);
/** Static wire DTO for `POST /api/desktop/reveal`. */
export type DesktopRevealRequest = Static<typeof DesktopRevealRequest>;

/** Schema for what the page asks to install. It names the version it was shown, and the server decides whether that is the offered one. */
export const DesktopUpdateStart = strictObject({ version: Type.String({ minLength: 1, maxLength: 64 }) });
/** Static wire DTO for `POST /api/desktop/update`. */
export type DesktopUpdateStart = Static<typeof DesktopUpdateStart>;
