import Type, { type Static } from 'typebox';
import { McpServerDetail } from '../../api/capability-schemas.js';
import { at, id, nullable, page, strictObject } from '../../core/schemas.js';
import { SkillListQuery } from '../skills/schemas.js';
import { SKILL_NAME_PATTERN } from '../skills/skill-name.js';
import {
  MAX_PLUGIN_DESCRIPTION_LENGTH,
  MAX_PLUGIN_NAME_LENGTH,
  MAX_PLUGIN_NOTE_LENGTH,
  PLUGIN_SHA256_PATTERN,
  PLUGIN_TEXT_NO_NUL_PATTERN,
} from './constants.js';

const count = Type.Integer({ minimum: 0 });
const version = Type.Integer({ minimum: 1 });
const sha256 = Type.String({ pattern: PLUGIN_SHA256_PATTERN });
const pluginName = Type.String({ pattern: SKILL_NAME_PATTERN, maxLength: MAX_PLUGIN_NAME_LENGTH });
const note = Type.String({ maxLength: MAX_PLUGIN_NOTE_LENGTH, pattern: PLUGIN_TEXT_NO_NUL_PATTERN });
const description = Type.String({ maxLength: MAX_PLUGIN_DESCRIPTION_LENGTH, pattern: PLUGIN_TEXT_NO_NUL_PATTERN });
const path = Type.String({ minLength: 1 });

/** Classification of a file's role inside an Agent Plugins 1.0 bundle. */
export const PluginPartKind = Type.Enum([
  'agent',
  'skill',
  'mcp_server',
  'instructions',
  'doc',
  'script',
  'manifest',
  'unsupported',
]);
export type PluginPartKind = Static<typeof PluginPartKind>;

/** POSIX regular/executable file mode preserved in plugin trees (`100644` or `100755`). */
export const PluginFileMode = Type.Enum(['100644', '100755']);
export type PluginFileMode = Static<typeof PluginFileMode>;

/** Provenance kind indicating whether a plugin version was authored in-portal or imported from `.zip`. */
export const PluginSourceKind = Type.Enum(['authored', 'archive']);
export type PluginSourceKind = Static<typeof PluginSourceKind>;

/** Single text or base64-encoded file entry inside a plugin write payload. */
export const PluginFile = Type.Union([
  strictObject({ path, text: Type.String(), mode: Type.Optional(PluginFileMode) }),
  strictObject({ path, base64: Type.String(), mode: Type.Optional(PluginFileMode) }),
]);
export type PluginFile = Static<typeof PluginFile>;

/** Counts of classified parts inside a plugin version. */
export const PluginPartsSummary = strictObject({
  agents: count,
  skills: count,
  mcpServers: count,
  docs: count,
  scripts: count,
  unsupported: count,
});
export type PluginPartsSummary = Static<typeof PluginPartsSummary>;

/** Summary row for a plugin in list/detail responses. */
export const PluginRow = strictObject({
  id,
  name: pluginName,
  description: Type.String(),
  sourceKind: PluginSourceKind,
  archived: Type.Boolean(),
  latestVersion: version,
  treeHash: sha256,
  parts: PluginPartsSummary,
  secrets: strictObject({ total: count, ready: count }),
  needsSecret: Type.Boolean(),
  hiddenCharacters: count,
  updatedAt: at,
});
export type PluginRow = Static<typeof PluginRow>;

/** Cursor-paginated plugin catalog response. */
export const PluginPage = page(PluginRow);
export type PluginPage = Static<typeof PluginPage>;

/** Query parameters for `GET /api/settings/plugins`. */
export const PluginListQuery = SkillListQuery;
export type PluginListQuery = Static<typeof PluginListQuery>;

/** Metadata summary of one file inside a plugin version. */
export const PluginVersionFileSummary = strictObject({
  path: Type.String(),
  mode: PluginFileMode,
  encoding: Type.Enum(['text', 'base64']),
  bytes: count,
  partKind: PluginPartKind,
});
export type PluginVersionFileSummary = Static<typeof PluginVersionFileSummary>;

/** Metadata summary of an immutable plugin version. */
export const PluginVersionSummary = strictObject({
  version,
  treeHash: sha256,
  sourceKind: PluginSourceKind,
  sourceArchiveSha256: nullable(sha256),
  description: Type.String(),
  author: Type.Literal('owner'),
  note: nullable(Type.String()),
  createdAt: at,
  hiddenCharacters: count,
  parts: PluginPartsSummary,
  files: Type.Array(PluginVersionFileSummary),
});
export type PluginVersionSummary = Static<typeof PluginVersionSummary>;

/** Preview of files and gateway tools delivered when a plugin is pinned in a BYOC loadout. */
export const PluginLoadoutPreview = strictObject({
  manifestVersion: Type.Literal(1),
  plugin: pluginName,
  version,
  treeHash: sha256,
  targets: Type.Array(Type.Enum(['byoc', 'factory-managed'])),
  deliveredFiles: Type.Array(
    strictObject({
      sourcePath: Type.String(),
      deliveredPath: Type.String(),
      partKind: PluginPartKind,
    }),
  ),
  excludedFiles: Type.Array(
    strictObject({
      sourcePath: Type.String(),
      reason: Type.String(),
    }),
  ),
  gatewayTools: Type.Array(Type.String()),
});
export type PluginLoadoutPreview = Static<typeof PluginLoadoutPreview>;

/** Full plugin detail envelope including versions, owned MCP servers, and loadout delivery preview. */
export const PluginDetail = strictObject({
  plugin: PluginRow,
  versions: Type.Array(PluginVersionSummary),
  mcpServers: Type.Array(McpServerDetail),
  loadoutPreview: PluginLoadoutPreview,
  references: strictObject({ defaultLoadouts: count }),
});
export type PluginDetail = Static<typeof PluginDetail>;

/** Full file contents for a single plugin version (`GET /api/settings/plugins/:id/versions/:version`). */
export const PluginVersionFiles = strictObject({
  version,
  treeHash: sha256,
  description: Type.String(),
  files: Type.Array(
    strictObject({
      path: Type.String(),
      mode: PluginFileMode,
      partKind: PluginPartKind,
      text: Type.Optional(Type.String()),
      base64: Type.Optional(Type.String()),
    }),
  ),
});
export type PluginVersionFiles = Static<typeof PluginVersionFiles>;

const files = Type.Array(PluginFile, { minItems: 1 });

/** Request payload for `POST /api/settings/plugins`. */
export const CreatePlugin = strictObject({
  name: Type.String(),
  description: Type.Optional(description),
  files,
  note: Type.Optional(note),
});
export type CreatePlugin = Static<typeof CreatePlugin>;

/** Request payload for `POST /api/settings/plugins/:id/versions`. */
export const AddPluginVersion = strictObject({
  baseVersion: version,
  description: Type.Optional(description),
  files,
  note: Type.Optional(note),
});
export type AddPluginVersion = Static<typeof AddPluginVersion>;

/** Request payload for `POST /api/settings/plugins/import-zip`. */
export const ImportPluginZip = strictObject({
  name: Type.Optional(Type.String()),
  pluginId: Type.Optional(id),
  description: Type.Optional(description),
  zipBase64: Type.String({ minLength: 1 }),
  dryRun: Type.Boolean(),
  note: Type.Optional(note),
});
export type ImportPluginZip = Static<typeof ImportPluginZip>;

const strippedSecrets = Type.Array(
  strictObject({
    server: Type.String(),
    kind: Type.Enum(['env', 'header']),
    key: Type.String(),
    secretName: Type.String(),
  }),
);

/** Dry-run preview payload returned by `POST /api/settings/plugins/import-zip` when `dryRun: true`. */
export const PluginZipPreview = strictObject({
  name: pluginName,
  description: Type.String(),
  isUpdate: Type.Boolean(),
  targetPluginId: nullable(id),
  nextVersion: version,
  treeHash: sha256,
  archiveSha256: sha256,
  hiddenCharacters: count,
  parts: PluginPartsSummary,
  files: Type.Array(PluginVersionFileSummary),
  strippedSecrets,
  conflict: Type.Boolean(),
});
export type PluginZipPreview = Static<typeof PluginZipPreview>;

/** Save receipt returned when creating, updating, or importing a plugin. */
export const PluginSaved = strictObject({
  detail: PluginDetail,
  version,
  created: Type.Boolean(),
  strippedSecrets,
});
export type PluginSaved = Static<typeof PluginSaved>;
