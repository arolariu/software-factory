import Type, { type Static, type TSchema } from 'typebox';
import { id, nullable, strictObject } from '../../core/schemas.js';
import {
  LOADOUT_PROBLEM_CODES,
  LOADOUT_SECRET_NAME_PATTERN,
  LOADOUT_SHA256_PATTERN,
  MAX_ROLE_PLUGINS,
  MAX_ROLE_SKILLS,
  MAX_ROLE_TOOLS,
} from './constants.js';

const count = Type.Integer({ minimum: 0 });
const version = Type.Integer({ minimum: 1 });
const sha256 = Type.String({ pattern: LOADOUT_SHA256_PATTERN });
const secretName = Type.String({ pattern: LOADOUT_SECRET_NAME_PATTERN });

const perRole = <T extends TSchema>(schema: T) =>
  strictObject({ planner: schema, implementer: schema, reviewer: schema });

/** One BYOC role's selected skill IDs, optional plugin IDs, and `(serverId, name)` tool pairs. */
export const RoleLoadout = strictObject({
  skills: Type.Array(id, { maxItems: MAX_ROLE_SKILLS, uniqueItems: true }),
  plugins: Type.Optional(Type.Array(id, { maxItems: MAX_ROLE_PLUGINS, uniqueItems: true })),
  tools: Type.Array(strictObject({ serverId: id, name: Type.String() }), {
    maxItems: MAX_ROLE_TOOLS,
    uniqueItems: true,
  }),
});
export type RoleLoadout = Static<typeof RoleLoadout>;

/** Versioned per-requester default loadouts across `planner`, `implementer`, and `reviewer`. */
export const DefaultLoadouts = strictObject({
  version: Type.Integer({ minimum: 0 }),
  roles: perRole(RoleLoadout),
});
export type DefaultLoadouts = Static<typeof DefaultLoadouts>;

/** Resolved readiness, pinned versions, hashes, secret states, and blocking problems for one BYOC role. */
export const RolePreview = strictObject({
  ready: Type.Boolean(),
  toolCount: count,
  warnings: Type.Array(Type.Literal('TOO_MANY_TOOLS')),
  skills: Type.Array(
    strictObject({
      skillId: id,
      name: Type.String(),
      version: nullable(version),
      contentHash: nullable(sha256),
      hiddenCharacters: count,
    }),
  ),
  plugins: Type.Optional(
    Type.Array(
      strictObject({
        pluginId: id,
        name: Type.String(),
        version: nullable(version),
        treeHash: nullable(sha256),
        hiddenCharacters: count,
      }),
    ),
  ),
  tools: Type.Array(
    strictObject({
      serverId: id,
      serverName: Type.String(),
      serverVersion: nullable(version),
      name: Type.String(),
      source: Type.Enum(['listed', 'declared', 'missing']),
      definitionHash: nullable(sha256),
      required: Type.Boolean(),
    }),
  ),
  secrets: Type.Array(
    strictObject({
      serverId: id,
      serverName: Type.String(),
      name: secretName,
      state: Type.Enum(['set', 'unset', 'unconfirmed']),
    }),
  ),
  problems: Type.Array(
    strictObject({
      code: Type.Enum(LOADOUT_PROBLEM_CODES),
      subject: Type.String(),
    }),
  ),
});
export type RolePreview = Static<typeof RolePreview>;

/** Full resolved loadout preview returned by `GET /api/copilot/default-loadouts/preview`. */
export const LoadoutPreview = strictObject({ roles: perRole(RolePreview) });
export type LoadoutPreview = Static<typeof LoadoutPreview>;
