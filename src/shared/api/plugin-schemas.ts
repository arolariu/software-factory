import Type, { type Static, type TSchema } from 'typebox';
import { McpServerDetail, SkillListQuery } from './capability-schemas.js';
import { at, id, page, strictObject } from './schemas.js';
import { skillNamePattern } from './skill-name.js';

const nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);
const count = Type.Integer({ minimum: 0 });
const version = Type.Integer({ minimum: 1 });
const sha256 = Type.String({ pattern: '^[0-9a-f]{64}$' });
const pluginName = Type.String({ pattern: skillNamePattern, maxLength: 64 });
const note = Type.String({ maxLength: 500, pattern: '^[^\\u0000]*$' });
const description = Type.String({ maxLength: 2_000, pattern: '^[^\\u0000]*$' });
const path = Type.String({ minLength: 1 });

export const PluginPartKind = Type.Enum([
  'agent', 'skill', 'mcp_server', 'instructions', 'doc', 'script', 'manifest', 'unsupported',
]);
export type PluginPartKind = Static<typeof PluginPartKind>;

export const PluginFileMode = Type.Enum(['100644', '100755']);
export type PluginFileMode = Static<typeof PluginFileMode>;

export const PluginSourceKind = Type.Enum(['authored', 'archive']);
export type PluginSourceKind = Static<typeof PluginSourceKind>;

export const PluginFile = Type.Union([
  strictObject({ path, text: Type.String(), mode: Type.Optional(PluginFileMode) }),
  strictObject({ path, base64: Type.String(), mode: Type.Optional(PluginFileMode) }),
]);
export type PluginFile = Static<typeof PluginFile>;

export const PluginPartsSummary = strictObject({
  agents: count,
  skills: count,
  mcpServers: count,
  docs: count,
  scripts: count,
  unsupported: count,
});
export type PluginPartsSummary = Static<typeof PluginPartsSummary>;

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

export const PluginPage = page(PluginRow);
export type PluginPage = Static<typeof PluginPage>;

export const PluginListQuery = SkillListQuery;
export type PluginListQuery = Static<typeof PluginListQuery>;

export const PluginVersionFileSummary = strictObject({
  path: Type.String(),
  mode: PluginFileMode,
  encoding: Type.Enum(['text', 'base64']),
  bytes: count,
  partKind: PluginPartKind,
});
export type PluginVersionFileSummary = Static<typeof PluginVersionFileSummary>;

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

export const PluginLoadoutPreview = strictObject({
  manifestVersion: Type.Literal(1),
  plugin: pluginName,
  version,
  treeHash: sha256,
  targets: Type.Array(Type.Enum(['byoc', 'factory-managed'])),
  deliveredFiles: Type.Array(strictObject({
    sourcePath: Type.String(),
    deliveredPath: Type.String(),
    partKind: PluginPartKind,
  })),
  excludedFiles: Type.Array(strictObject({
    sourcePath: Type.String(),
    reason: Type.String(),
  })),
  gatewayTools: Type.Array(Type.String()),
});
export type PluginLoadoutPreview = Static<typeof PluginLoadoutPreview>;

export const PluginDetail = strictObject({
  plugin: PluginRow,
  versions: Type.Array(PluginVersionSummary),
  mcpServers: Type.Array(McpServerDetail),
  loadoutPreview: PluginLoadoutPreview,
  references: strictObject({ defaultLoadouts: count }),
});
export type PluginDetail = Static<typeof PluginDetail>;

export const PluginVersionFiles = strictObject({
  version,
  treeHash: sha256,
  description: Type.String(),
  files: Type.Array(strictObject({
    path: Type.String(),
    mode: PluginFileMode,
    partKind: PluginPartKind,
    text: Type.Optional(Type.String()),
    base64: Type.Optional(Type.String()),
  })),
});
export type PluginVersionFiles = Static<typeof PluginVersionFiles>;

const files = Type.Array(PluginFile, { minItems: 1 });

export const CreatePlugin = strictObject({
  name: Type.String(),
  description: Type.Optional(description),
  files,
  note: Type.Optional(note),
});
export type CreatePlugin = Static<typeof CreatePlugin>;

export const AddPluginVersion = strictObject({
  baseVersion: version,
  description: Type.Optional(description),
  files,
  note: Type.Optional(note),
});
export type AddPluginVersion = Static<typeof AddPluginVersion>;

export const ImportPluginZip = strictObject({
  name: Type.Optional(Type.String()),
  pluginId: Type.Optional(id),
  description: Type.Optional(description),
  zipBase64: Type.String({ minLength: 1 }),
  dryRun: Type.Boolean(),
  note: Type.Optional(note),
});
export type ImportPluginZip = Static<typeof ImportPluginZip>;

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
  strippedSecrets: Type.Array(strictObject({
    server: Type.String(),
    kind: Type.Enum(['env', 'header']),
    key: Type.String(),
    secretName: Type.String(),
  })),
  conflict: Type.Boolean(),
});
export type PluginZipPreview = Static<typeof PluginZipPreview>;

export const PluginSaved = strictObject({
  detail: PluginDetail,
  version,
  created: Type.Boolean(),
  strippedSecrets: Type.Array(strictObject({
    server: Type.String(),
    kind: Type.Enum(['env', 'header']),
    key: Type.String(),
    secretName: Type.String(),
  })),
});
export type PluginSaved = Static<typeof PluginSaved>;
