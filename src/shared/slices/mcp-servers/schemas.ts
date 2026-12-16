import Type, { type Static } from 'typebox';
import { at, id, nullable, page, strictObject } from '../../core/schemas.js';
import { SkillListQuery } from '../skills/schemas.js';
import { SKILL_NAME_PATTERN } from '../skills/skill-name.js';
import {
  MAX_IMPORT_SERVERS_JSON_CHARS,
  MAX_MCP_SECRET_VALUE_LENGTH,
  MAX_MCP_SERVER_NAME_LENGTH,
  MAX_MCP_SERVER_NOTE_LENGTH,
  MAX_MCP_TIMEOUT_MS,
  MCP_OWN_TRANSPORTS,
  MCP_ROLES,
  MCP_SECRET_NAME_PATTERN,
  MCP_SERVER_NOTE_PATTERN,
  MCP_SERVER_SHA256_PATTERN,
  MCP_TRANSPORTS,
  MIN_MCP_SECRET_VALUE_LENGTH,
  MIN_MCP_TIMEOUT_MS,
} from './constants.js';

const count = Type.Integer({ minimum: 0 });
const version = Type.Integer({ minimum: 1 });
const sha256 = Type.String({ pattern: MCP_SERVER_SHA256_PATTERN });
const serverName = Type.String({ pattern: SKILL_NAME_PATTERN, maxLength: MAX_MCP_SERVER_NAME_LENGTH });
const note = Type.String({ maxLength: MAX_MCP_SERVER_NOTE_LENGTH, pattern: MCP_SERVER_NOTE_PATTERN });
const transport = Type.Enum(MCP_TRANSPORTS);
const ownTransport = Type.Enum(MCP_OWN_TRANSPORTS);
const role = Type.Enum(MCP_ROLES);
const secretName = Type.String({ pattern: MCP_SECRET_NAME_PATTERN });
const secretKind = Type.Enum(['env', 'header']);
const strings = Type.Record(Type.String(), Type.String());
const toolNames = Type.Array(Type.String());
const timeoutMs = Type.Optional(Type.Integer());

/** Transport-specific MCP server settings (`local` stdio, remote `http`/`sse`, or `{}` for `builtin`). */
export const McpSettings = Type.Union([
  strictObject({ command: Type.String(), args: Type.Array(Type.String()), env: strings }),
  strictObject({ url: Type.String(), headers: strings }),
  strictObject({}),
]);
export type McpSettings = Static<typeof McpSettings>;

/** Unverified tool entry declared statically on an MCP server version (`roles` allowed on built-ins only). */
export const DeclaredToolDto = strictObject({
  name: Type.String(),
  description: Type.Optional(Type.String()),
  roles: Type.Optional(Type.Array(role)),
});
export type DeclaredToolDto = Static<typeof DeclaredToolDto>;

/** Summary row for a single MCP server in catalog listings (`listingNeeded` flags target moves awaiting re-listing). */
export const McpServerRow = strictObject({
  id,
  name: serverName,
  origin: Type.Enum(['builtin', 'owner']),
  archived: Type.Boolean(),
  latestVersion: version,
  transport,
  target: Type.String(),
  tools: strictObject({ count, source: Type.Enum(['listed', 'declared', 'none']) }),
  secrets: strictObject({ total: count, ready: count }),
  reviewPending: Type.Boolean(),
  incomplete: Type.Boolean(),
  listingNeeded: Type.Boolean(),
  updatedAt: at,
});
export type McpServerRow = Static<typeof McpServerRow>;

/** Cursor-paginated page of {@link McpServerRow} entries. */
export const McpServerPage = page(McpServerRow);
export type McpServerPage = Static<typeof McpServerPage>;

/** Query parameters accepted by `GET /api/settings/mcp-servers`. */
export const McpServerListQuery = SkillListQuery;
export type McpServerListQuery = Static<typeof McpServerListQuery>;

/** Immutable version record for an MCP server's transport, settings, timeout, target, and declared tools. */
export const McpServerVersion = strictObject({
  version,
  transport,
  settings: McpSettings,
  timeoutMs: Type.Integer({ minimum: MIN_MCP_TIMEOUT_MS, maximum: MAX_MCP_TIMEOUT_MS }),
  target: Type.String(),
  declaredTools: Type.Array(DeclaredToolDto),
  author: Type.Enum(['release', 'owner']),
  note: nullable(Type.String()),
  createdAt: at,
  sourceRelease: nullable(Type.String()),
});
export type McpServerVersion = Static<typeof McpServerVersion>;

/** Metadata-only vault secret readiness state (values are write-only and never returned). */
export const SecretStatus = strictObject({
  name: secretName,
  state: Type.Enum(['set', 'unset', 'unconfirmed']),
  referenced: Type.Boolean(),
  confirmedTarget: nullable(Type.String()),
  changedAt: nullable(at),
});
export type SecretStatus = Static<typeof SecretStatus>;

/** Verified MCP tool schema and SHA-256 definition hash recorded from a tool listing. */
export const ToolDto = strictObject({
  name: Type.String(),
  description: Type.String(),
  inputSchema: Type.Unknown(),
  readOnly: nullable(Type.Boolean()),
  definitionHash: sha256,
  hiddenCharacters: count,
});
export type ToolDto = Static<typeof ToolDto>;

/** Accepted or pending remote MCP tool listing with diff summary against the accepted baseline. */
export const ToolListing = strictObject({
  id,
  listedAt: at,
  acceptedAt: nullable(at),
  target: Type.String(),
  source: Type.Enum(['listed', 'runner']),
  tools: Type.Array(ToolDto),
  changes: strictObject({ added: toolNames, removed: toolNames, changed: toolNames }),
});
export type ToolListing = Static<typeof ToolListing>;

/** Full inspector payload returned by `GET /api/settings/mcp-servers/:id` and archive/accept actions. */
export const McpServerDetail = strictObject({
  server: McpServerRow,
  versions: Type.Array(McpServerVersion),
  secrets: Type.Array(SecretStatus),
  acceptedListing: nullable(ToolListing),
  pendingListing: nullable(ToolListing),
  references: strictObject({ defaultLoadouts: count }),
});
export type McpServerDetail = Static<typeof McpServerDetail>;

/** Write envelope returned when creating or appending a version to an MCP server. */
export const McpServerSaved = strictObject({
  detail: McpServerDetail,
  version,
  created: Type.Boolean(),
});
export type McpServerSaved = Static<typeof McpServerSaved>;

/** Request body for `POST /api/settings/mcp-servers` (semantic validation reports field codes). */
export const CreateServer = strictObject({
  name: Type.String(),
  transport: ownTransport,
  settings: McpSettings,
  timeoutMs,
  declaredTools: Type.Optional(Type.Array(DeclaredToolDto)),
  note: Type.Optional(note),
});
export type CreateServer = Static<typeof CreateServer>;

/** Request body for `POST /api/settings/mcp-servers/:id/versions`. */
export const AddServerVersion = strictObject({
  baseVersion: version,
  transport: ownTransport,
  settings: McpSettings,
  timeoutMs,
  declaredTools: Type.Optional(Type.Array(DeclaredToolDto)),
  note: Type.Optional(note),
});
export type AddServerVersion = Static<typeof AddServerVersion>;

/** Request body for `POST /api/settings/mcp-servers/import` (`dryRun` previews secret extraction). */
export const ImportServers = strictObject({
  json: Type.String({ maxLength: MAX_IMPORT_SERVERS_JSON_CHARS }),
  dryRun: Type.Boolean(),
  keepPlain: Type.Optional(
    Type.Array(strictObject({ server: Type.String(), kind: secretKind, key: Type.String() })),
  ),
});
export type ImportServers = Static<typeof ImportServers>;

/** Preview and creation outcome returned by `POST /api/settings/mcp-servers/import`. */
export const ImportResult = strictObject({
  servers: Type.Array(
    strictObject({
      name: serverName,
      transport: ownTransport,
      target: Type.String(),
      references: Type.Array(secretName),
      literalSecrets: Type.Array(strictObject({ kind: secretKind, key: Type.String(), secretName })),
      declaredTools: toolNames,
      conflict: Type.Boolean(),
    }),
  ),
  created: Type.Array(id),
});
export type ImportResult = Static<typeof ImportResult>;

/** Write-only request body for `PUT /api/settings/mcp-servers/:id/secrets/:name`. */
export const SetSecret = strictObject({
  value: Type.String({ minLength: MIN_MCP_SECRET_VALUE_LENGTH, maxLength: MAX_MCP_SECRET_VALUE_LENGTH }),
});
export type SetSecret = Static<typeof SetSecret>;
