import Type, { type Static, type TSchema } from 'typebox';
import { SkillListQuery } from '../slices/skills/schemas.js';
import { SKILL_NAME_PATTERN } from '../slices/skills/skill-name.js';
import { at, id, page, strictObject } from './schemas.js';

export * from '../slices/agents/schemas.js';
export * from '../slices/skills/schemas.js';

const nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);
const count = Type.Integer({ minimum: 0 });
const version = Type.Integer({ minimum: 1 });
const sha256 = Type.String({ pattern: '^[0-9a-f]{64}$' });
const serverName = Type.String({ pattern: SKILL_NAME_PATTERN, maxLength: 64 });
const note = Type.String({ maxLength: 500, pattern: '^[^\\u0000]*$' });

const transport = Type.Enum(['local', 'http', 'sse', 'builtin']);
const ownTransport = Type.Enum(['local', 'http', 'sse']);
const role = Type.Enum(['planner', 'implementer', 'reviewer']);
const secretName = Type.String({ pattern: '^[A-Z_][A-Z0-9_]{0,63}$' });
const secretKind = Type.Enum(['env', 'header']);
const strings = Type.Record(Type.String(), Type.String());
const toolNames = Type.Array(Type.String());
const timeoutMs = Type.Optional(Type.Integer());

// Local, remote (http and sse) or built-in settings.
export const McpSettings = Type.Union([
  strictObject({ command: Type.String(), args: Type.Array(Type.String()), env: strings }),
  strictObject({ url: Type.String(), headers: strings }),
  strictObject({}),
]);
export type McpSettings = Static<typeof McpSettings>;

export const DeclaredToolDto = strictObject({
  name: Type.String(), description: Type.Optional(Type.String()), roles: Type.Optional(Type.Array(role)),
});
export type DeclaredToolDto = Static<typeof DeclaredToolDto>;

// `listingNeeded`: an http server moved to a new target after a listing was accepted, so its tools need listing and accepting again.
export const McpServerRow = strictObject({
  id, name: serverName, origin: Type.Enum(['builtin', 'owner']), archived: Type.Boolean(), latestVersion: version, transport,
  target: Type.String(), tools: strictObject({ count, source: Type.Enum(['listed', 'declared', 'none']) }),
  secrets: strictObject({ total: count, ready: count }), reviewPending: Type.Boolean(), incomplete: Type.Boolean(),
  listingNeeded: Type.Boolean(), updatedAt: at,
});
export type McpServerRow = Static<typeof McpServerRow>;

export const McpServerPage = page(McpServerRow);
export type McpServerPage = Static<typeof McpServerPage>;

export const McpServerListQuery = SkillListQuery;
export type McpServerListQuery = Static<typeof McpServerListQuery>;

export const McpServerVersion = strictObject({
  version, transport, settings: McpSettings, timeoutMs: Type.Integer({ minimum: 1_000, maximum: 600_000 }), target: Type.String(),
  declaredTools: Type.Array(DeclaredToolDto), author: Type.Enum(['release', 'owner']), note: nullable(Type.String()), createdAt: at,
  sourceRelease: nullable(Type.String()),
});
export type McpServerVersion = Static<typeof McpServerVersion>;

export const SecretStatus = strictObject({
  name: secretName, state: Type.Enum(['set', 'unset', 'unconfirmed']), referenced: Type.Boolean(),
  confirmedTarget: nullable(Type.String()), changedAt: nullable(at),
});
export type SecretStatus = Static<typeof SecretStatus>;

export const ToolDto = strictObject({
  name: Type.String(), description: Type.String(), inputSchema: Type.Unknown(), readOnly: nullable(Type.Boolean()),
  definitionHash: sha256, hiddenCharacters: count,
});
export type ToolDto = Static<typeof ToolDto>;

export const ToolListing = strictObject({
  id, listedAt: at, acceptedAt: nullable(at), target: Type.String(), source: Type.Enum(['listed', 'runner']), tools: Type.Array(ToolDto),
  changes: strictObject({ added: toolNames, removed: toolNames, changed: toolNames }),
});
export type ToolListing = Static<typeof ToolListing>;

export const McpServerDetail = strictObject({
  server: McpServerRow, versions: Type.Array(McpServerVersion), secrets: Type.Array(SecretStatus),
  acceptedListing: nullable(ToolListing), pendingListing: nullable(ToolListing), references: strictObject({ defaultLoadouts: count }),
});
export type McpServerDetail = Static<typeof McpServerDetail>;

export const McpServerSaved = strictObject({ detail: McpServerDetail, version, created: Type.Boolean() });
export type McpServerSaved = Static<typeof McpServerSaved>;

// Server writes are checked only for shape here. The definition validator reports bad names, settings, timeouts and tools as
// field codes.
export const CreateServer = strictObject({
  name: Type.String(), transport: ownTransport, settings: McpSettings, timeoutMs, declaredTools: Type.Optional(Type.Array(DeclaredToolDto)),
  note: Type.Optional(note),
});
export type CreateServer = Static<typeof CreateServer>;

export const AddServerVersion = strictObject({
  baseVersion: version, transport: ownTransport, settings: McpSettings, timeoutMs,
  declaredTools: Type.Optional(Type.Array(DeclaredToolDto)), note: Type.Optional(note),
});
export type AddServerVersion = Static<typeof AddServerVersion>;

export const ImportServers = strictObject({
  json: Type.String({ maxLength: 1_048_576 }), dryRun: Type.Boolean(),
  keepPlain: Type.Optional(Type.Array(strictObject({ server: Type.String(), kind: secretKind, key: Type.String() }))),
});
export type ImportServers = Static<typeof ImportServers>;

export const ImportResult = strictObject({
  servers: Type.Array(strictObject({
    name: serverName, transport: ownTransport, target: Type.String(), references: Type.Array(secretName),
    literalSecrets: Type.Array(strictObject({ kind: secretKind, key: Type.String(), secretName })), declaredTools: toolNames,
    conflict: Type.Boolean(),
  })),
  created: Type.Array(id),
});
export type ImportResult = Static<typeof ImportResult>;

export const SetSecret = strictObject({ value: Type.String({ minLength: 1, maxLength: 16_384 }) });
export type SetSecret = Static<typeof SetSecret>;

const perRole = <T extends TSchema>(schema: T) => strictObject({ planner: schema, implementer: schema, reviewer: schema });

// A role's skills, plugins, and tools. Each is stored once per role, so a repeated entry is refused here.
export const RoleLoadout = strictObject({
  skills: Type.Array(id, { maxItems: 100, uniqueItems: true }),
  plugins: Type.Optional(Type.Array(id, { maxItems: 50, uniqueItems: true })),
  tools: Type.Array(strictObject({ serverId: id, name: Type.String() }), { maxItems: 200, uniqueItems: true }),
});
export type RoleLoadout = Static<typeof RoleLoadout>;

export const DefaultLoadouts = strictObject({ version: Type.Integer({ minimum: 0 }), roles: perRole(RoleLoadout) });
export type DefaultLoadouts = Static<typeof DefaultLoadouts>;

export const RolePreview = strictObject({
  ready: Type.Boolean(),
  toolCount: count,
  warnings: Type.Array(Type.Literal('TOO_MANY_TOOLS')),
  skills: Type.Array(strictObject({
    skillId: id, name: Type.String(), version: nullable(version), contentHash: nullable(sha256), hiddenCharacters: count,
  })),
  plugins: Type.Optional(Type.Array(strictObject({
    pluginId: id, name: Type.String(), version: nullable(version), treeHash: nullable(sha256), hiddenCharacters: count,
  }))),
  tools: Type.Array(strictObject({
    serverId: id, serverName: Type.String(), serverVersion: nullable(version), name: Type.String(),
    source: Type.Enum(['listed', 'declared', 'missing']), definitionHash: nullable(sha256), required: Type.Boolean(),
  })),
  secrets: Type.Array(strictObject({
    serverId: id, serverName: Type.String(), name: secretName, state: Type.Enum(['set', 'unset', 'unconfirmed']),
  })),
  problems: Type.Array(strictObject({
    code: Type.Enum([
      'SKILL_ARCHIVED', 'SKILL_MISSING', 'PLUGIN_ARCHIVED', 'PLUGIN_MISSING', 'SERVER_ARCHIVED',
      'SECRET_UNSET', 'SECRET_UNCONFIRMED', 'TOOL_MISSING', 'LISTING_NEEDED', 'LOCAL_MCP_UNSUPPORTED',
    ]),
    subject: Type.String(),
  })),
});
export type RolePreview = Static<typeof RolePreview>;

export const LoadoutPreview = strictObject({ roles: perRole(RolePreview) });
export type LoadoutPreview = Static<typeof LoadoutPreview>;
