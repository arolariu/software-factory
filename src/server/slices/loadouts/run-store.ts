import { createHash } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import type { Requester } from '../../../shared/core/types.js';
import type { LoadoutPreview } from '../../../shared/slices/loadouts/schemas.js';
import type { PluginFileMode, PluginPartKind } from '../../../shared/slices/plugins/schemas.js';
import { adaptSkillBody, InvalidSkillHeader, readSkillFrontmatter } from '../../../shared/slices/skills/frontmatter.js';
import { ApiFailure } from '../../core/http/problems.js';
import {
  builtInServer,
  canonicalJson,
  toToolDefinition,
  type Role,
  type ServerSnapshot,
} from '../mcp-servers/module.js';
import { mapPluginLoadoutFile } from '../plugins/module.js';
import {
  BYOC_BUILT_IN_PLANNER_SKILL_MD,
  BYOC_BUILT_IN_REVIEWER_SKILL_MD,
  GENERATED_LOADOUT_PLUGIN_VERSION,
  LOADOUT_ROLES,
  MAX_DELIVERED_PATH_LENGTH,
  MAX_DELIVERED_TOOL_NAME_LENGTH,
  MAX_LOADOUT_BLOB_CHUNK_BYTES,
} from './constants.js';

/** BYOC session role whose pinned loadout manifest and blobs are queried (`resolver` falls back to `implementer`). */
export type RunLoadoutRole = Role | 'resolver';

/** Content-addressed file entry inside a {@link PinnedLoadoutManifest}. */
export interface PinnedLoadoutFile {
  path: string;
  sha256: string;
  size: number;
  mode: PluginFileMode;
}

/** Namespaced remote HTTP MCP tool descriptor inside a {@link PinnedLoadoutManifest}. */
export interface PinnedLoadoutMcpTool {
  name: string;
  description: string;
  inputSchema: unknown;
  schemaHash: string;
}

/** Immutable role loadout manifest verified by a BYOC runner before starting a session. */
export interface PinnedLoadoutManifest {
  digest: string;
  files: PinnedLoadoutFile[];
  mcpTools: PinnedLoadoutMcpTool[];
  builtinTools: string[];
}

/** Pinned allowlist record used by the Factory MCP gateway to authorize and verify live tool calls. */
export interface PinnedMcpToolItem {
  deliveredName: string;
  serverId: string;
  serverVersion: number;
  serverToolName: string;
  schemaHash: string;
  description: string;
  inputSchema: unknown;
}

/** Base64-encoded slice of a content-addressed loadout or tool-result blob. */
export interface BlobChunk {
  dataBase64: string;
  totalSize: number;
  eof: boolean;
}

/** Narrow port reading standalone skill version files during per-run loadout pinning. */
export interface RunLoadoutSkillsPort {
  readVersion(
    requester: Requester,
    id: string,
    version: number,
  ): { files: readonly { path: string; text?: string; base64?: string }[] };
}

/** Narrow port reading plugin version files during per-run loadout pinning. */
export interface RunLoadoutPluginsPort {
  readVersion(
    requester: Requester,
    id: string,
    version: number,
  ): {
    files: readonly {
      path: string;
      mode: PluginFileMode;
      partKind: PluginPartKind;
      text?: string;
      base64?: string;
    }[];
  };
}

/** Narrow port reading MCP server snapshots during per-run loadout pinning. */
export interface RunLoadoutServersPort {
  snapshot(): readonly ServerSnapshot[];
}

/** Narrow port reading resolved default loadout previews during per-run loadout pinning. */
export interface RunLoadoutDefaultsPort {
  preview(requester: Requester): LoadoutPreview;
}

/** Dependencies injected into {@link createRunLoadoutStore}. */
export interface RunLoadoutDeps {
  readonly skills: RunLoadoutSkillsPort;
  readonly plugins: RunLoadoutPluginsPort;
  readonly servers: RunLoadoutServersPort;
  readonly loadouts: RunLoadoutDefaultsPort;
  readonly now?: (() => number) | undefined;
}

interface PendingFile {
  path: string;
  sha256: string;
  bytes: Buffer;
  mode: PluginFileMode;
  sourceId: string;
  sourceVersion: number | null;
}

interface PendingMcpTool {
  deliveredName: string;
  serverId: string;
  serverVersion: number;
  serverToolName: string;
  description: string;
  inputSchema: unknown;
  schemaHash: string;
}

interface LoadoutItemRow {
  item_kind: 'skill' | 'plugin' | 'mcp_tool' | 'built_in_tool' | 'file';
  delivered_name: string;
  source_id: string;
  source_version: number | null;
  server_tool_name: string | null;
  schema_hash: string | null;
  definition_json: string | null;
}

const compareUtf8 = (a: string, b: string) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
const sha256Hex = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const sanitizeToolSegment = (value: string) => value.replace(/[^A-Za-z0-9_-]/g, '_');
const isBuiltInFactory = (server: ServerSnapshot) =>
  server.origin === 'builtin' && server.name === builtInServer.name;
const fileBytes = (file: { text?: string; base64?: string }): Buffer =>
  file.text !== undefined ? Buffer.from(file.text, 'utf8') : Buffer.from(file.base64 ?? '', 'base64');

function assertSafeRelativePath(path: string): string {
  const normalized = path.isWellFormed() ? path.normalize('NFC') : '';
  const segments = normalized.split('/');
  if (
    normalized.length === 0 ||
    normalized.length > MAX_DELIVERED_PATH_LENGTH ||
    normalized.startsWith('/') ||
    normalized.includes('\\') ||
    /^[A-Za-z]:/.test(normalized) ||
    /[\u0000-\u001F\u007F]/.test(normalized) ||
    segments.some((segment) => segment === '' || segment === '.' || segment === '..')
  ) {
    throw new ApiFailure('CAPABILITY_UNAVAILABLE', undefined, [{ field: path || 'path', code: 'UNSAFE_PATH' }]);
  }
  return normalized;
}

function mapPluginFilePath(pluginName: string, filePath: string, partKind: PluginPartKind): string | null {
  const mapped = mapPluginLoadoutFile(pluginName, filePath, partKind);
  return mapped.delivered ? mapped.relativePath : null;
}

function adaptMarkdownForByoc(text: string): string {
  return text
    .replaceAll('ask_requester', 'ask_owner')
    .replace(/,\s*`?submit_plan`?/g, '')
    .replace(/,\s*`?submit_review`?/g, '')
    .replace(/^\s*-\s*`?submit_plan`?:.*\r?\n/gm, '')
    .replace(/^\s*-\s*`?submit_review`?:.*\r?\n/gm, '')
    .replace(
      /\bsubmit(?:ting)?\s+(?:the\s+)?plan\s+with\s+`?submit_plan`?/gi,
      'write `docs/plans/issue-<N>/plan.md` and `docs/plans/issue-<N>/adr.md` and end your turn',
    )
    .replace(
      /\bsubmit(?:ting)?\s+(?:the\s+)?(?:head-bound\s+)?verdict\s+(?:with|through)\s+`?submit_review`?/gi,
      'write the review document under `docs/plans/issue-<N>/reviews/` and end your turn',
    );
}

function repairRequired(field: string, code: 'SKILL_NEEDS_REPAIR' | 'PLUGIN_SKILL_NEEDS_REPAIR'): ApiFailure {
  return new ApiFailure('CAPABILITY_UNAVAILABLE', undefined, [{ field, code }]);
}

function skillDocument(text: string | undefined, field: string, standaloneName?: string): Buffer {
  const replacement = standaloneName === 'factory-planner' ? BYOC_BUILT_IN_PLANNER_SKILL_MD
    : standaloneName === 'factory-reviewer' ? BYOC_BUILT_IN_REVIEWER_SKILL_MD : undefined;
  if (text !== undefined) {
    if (replacement !== undefined) {
      if (readSkillFrontmatter(text).ok && readSkillFrontmatter(replacement).ok) return Buffer.from(replacement);
    } else {
      try {
        return Buffer.from(adaptSkillBody(text, adaptMarkdownForByoc));
      } catch (error) {
        if (!(error instanceof InvalidSkillHeader)) throw error;
      }
    }
  }
  throw repairRequired(field, standaloneName === undefined ? 'PLUGIN_SKILL_NEEDS_REPAIR' : 'SKILL_NEEDS_REPAIR');
}

function adaptCompanion(path: string, bytes: Buffer): Buffer {
  return path.toLowerCase().endsWith('.md') ? Buffer.from(adaptMarkdownForByoc(bytes.toString('utf8'))) : bytes;
}

function generatedPluginManifest(role: Role): Buffer {
  return Buffer.from(
    `${JSON.stringify(
      {
        name: `factory-loadout-${role}`,
        version: GENERATED_LOADOUT_PLUGIN_VERSION,
        description: `Pinned Software Factory loadout plugin for ${role}`,
        skills: './skills',
        agents: './agents',
        rules: './rules',
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
}

/**
 * Creates the immutable per-run `RunLoadoutStore` backing `run_loadouts`, `run_loadout_items`,
 * and content-addressed `run_loadout_blobs` for BYOC session delivery and gateway verification.
 */
export function createRunLoadoutStore(db: SQLite.Database, deps: RunLoadoutDeps) {
  const { skills, plugins, servers, loadouts, now = Date.now } = deps;

  const insertLoadout = db.prepare<[string, Role, string, number]>(
    'INSERT INTO run_loadouts (run_id, role, digest, created_at) VALUES (?, ?, ?, ?)',
  );
  const insertBlob = db.prepare<[string, number, Buffer, number]>(
    'INSERT OR IGNORE INTO run_loadout_blobs (sha256, size_bytes, content, created_at) VALUES (?, ?, ?, ?)',
  );
  const insertItem = db.prepare<
    [
      string,
      Role,
      LoadoutItemRow['item_kind'],
      string,
      string,
      number | null,
      string | null,
      string | null,
      string | null,
    ]
  >(`INSERT INTO run_loadout_items
    (run_id, role, item_kind, delivered_name, source_id, source_version, server_tool_name, schema_hash, definition_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);

  const selectLoadout = db.prepare<[string, RunLoadoutRole], { digest: string }>(
    'SELECT digest FROM run_loadouts WHERE run_id = ? AND role = ?',
  );
  const selectItems = db.prepare<[string, RunLoadoutRole], LoadoutItemRow>(`SELECT item_kind, delivered_name, source_id,
    source_version, server_tool_name, schema_hash, definition_json
    FROM run_loadout_items WHERE run_id = ? AND role = ? ORDER BY item_kind, delivered_name`);
  const hasPinnedBlob = db.prepare<[string, RunLoadoutRole, string], { found: number }>(
    "SELECT 1 AS found FROM run_loadout_items WHERE run_id = ? AND role = ? AND item_kind = 'file' AND schema_hash = ? LIMIT 1",
  );
  const selectBlob = db.prepare<[string], { size_bytes: number; content: Buffer }>(
    'SELECT size_bytes, content FROM run_loadout_blobs WHERE sha256 = ?',
  );
  const selectMcpTool = db.prepare<[string, RunLoadoutRole, string], LoadoutItemRow>(`SELECT item_kind, delivered_name, source_id,
    source_version, server_tool_name, schema_hash, definition_json
    FROM run_loadout_items WHERE run_id = ? AND role = ? AND item_kind = 'mcp_tool' AND delivered_name = ?`);

  function resolveStoredRole(runId: string, role: RunLoadoutRole): RunLoadoutRole {
    if (role === 'resolver' && selectLoadout.get(runId, 'resolver') === undefined) return 'implementer';
    return role;
  }

  return {
    pinForRun(requester: Requester, runId: string): Record<Role, { digest: string }> {
      return db
        .transaction(() => {
          const preview = loadouts.preview(requester);
          const blocking = LOADOUT_ROLES.flatMap((role) =>
            preview.roles[role].problems.map((problem) => ({
              field: `roles.${role}.${problem.subject}`,
              code: problem.code,
            })),
          );
          if (blocking.length > 0) {
            throw new ApiFailure('CAPABILITY_UNAVAILABLE', undefined, blocking);
          }

          const serverById = new Map(servers.snapshot().map((server) => [server.id, server]));
          const at = now();
          const result = {} as Record<Role, { digest: string }>;

          for (const role of LOADOUT_ROLES) {
            const rolePreview = preview.roles[role];
            const pendingFiles: PendingFile[] = [];
            const seenPaths = new Set<string>();
            const pushFile = (file: PendingFile) => {
              const safePath = assertSafeRelativePath(file.path);
              const key = safePath.toLowerCase();
              if (seenPaths.has(key)) {
                throw new ApiFailure('CAPABILITY_UNAVAILABLE', undefined, [
                  { field: safePath, code: 'LOADOUT_NAME_CONFLICT' },
                ]);
              }
              seenPaths.add(key);
              pendingFiles.push({ ...file, path: safePath });
            };

            for (const skill of rolePreview.skills) {
              const version = skill.version!;
              const skillName = assertSafeRelativePath(skill.name);
              const field = `roles.${role}.${skillName}`;
              let versionData: ReturnType<RunLoadoutSkillsPort['readVersion']>;
              try {
                versionData = skills.readVersion(requester, skill.skillId, version);
              } catch (error) {
                if (error instanceof ApiFailure && error.code === 'INVALID_SKILL') throw repairRequired(field, 'SKILL_NEEDS_REPAIR');
                throw error;
              }
              for (const file of versionData.files) {
                const rel = assertSafeRelativePath(file.path);
                const bytes = rel === 'SKILL.md'
                  ? skillDocument(file.text, field, skillName)
                  : adaptCompanion(rel, fileBytes(file));
                const mode: PluginFileMode = rel.endsWith('.sh') ? '100755' : '100644';
                pushFile({
                  path: `skills/${skillName}/${rel}`,
                  sha256: sha256Hex(bytes),
                  bytes,
                  mode,
                  sourceId: skill.skillId,
                  sourceVersion: version,
                });
              }
              if (!versionData.files.some((file) => file.path === 'SKILL.md')) throw repairRequired(field, 'SKILL_NEEDS_REPAIR');
            }

            for (const plugin of rolePreview.plugins ?? []) {
              const version = plugin.version!;
              const pluginName = assertSafeRelativePath(plugin.name);
              const versionData = plugins.readVersion(requester, plugin.pluginId, version);
              for (const file of versionData.files) {
                const safeSource = assertSafeRelativePath(file.path);
                const deliveredPath = mapPluginFilePath(pluginName, safeSource, file.partKind);
                if (deliveredPath === null) continue;
                const bytes = /^skills\/[^/]+\/SKILL\.md$/.test(safeSource)
                  ? skillDocument(file.text, `roles.${role}.${pluginName}`)
                  : adaptCompanion(deliveredPath, fileBytes(file));
                pushFile({
                  path: deliveredPath,
                  sha256: sha256Hex(bytes),
                  bytes,
                  mode: file.mode,
                  sourceId: plugin.pluginId,
                  sourceVersion: version,
                });
              }
            }

            const manifestBytes = generatedPluginManifest(role);
            pushFile({
              path: 'plugin/.claude-plugin/plugin.json',
              sha256: sha256Hex(manifestBytes),
              bytes: manifestBytes,
              mode: '100644',
              sourceId: 'factory-loadout',
              sourceVersion: null,
            });

            const builtinTools: { name: string; serverId: string; serverVersion: number }[] = [];
            const mcpTools: PendingMcpTool[] = [];
            const seenToolNames = new Set<string>();
            const claimToolName = (deliveredName: string) => {
              const key = deliveredName.toLowerCase();
              if (seenToolNames.has(key)) {
                throw new ApiFailure('CAPABILITY_UNAVAILABLE', undefined, [
                  { field: `roles.${role}.${deliveredName}`, code: 'LOADOUT_NAME_CONFLICT' },
                ]);
              }
              seenToolNames.add(key);
            };

            for (const tool of rolePreview.tools) {
              const server = serverById.get(tool.serverId)!;
              if (isBuiltInFactory(server)) {
                claimToolName(tool.name);
                builtinTools.push({
                  name: tool.name,
                  serverId: server.id,
                  serverVersion: server.latestVersion,
                });
                continue;
              }
              if (server.transport !== 'http') {
                throw new ApiFailure('CAPABILITY_UNAVAILABLE', undefined, [
                  { field: `roles.${role}.${server.name}`, code: 'LOCAL_MCP_UNSUPPORTED' },
                ]);
              }
              const deliveredName = `${sanitizeToolSegment(server.name)}__${sanitizeToolSegment(tool.name)}`;
              if (deliveredName.length > MAX_DELIVERED_TOOL_NAME_LENGTH) {
                throw new ApiFailure('CAPABILITY_UNAVAILABLE', undefined, [
                  { field: `roles.${role}.${server.name}.${tool.name}`, code: 'TOOL_NAME_TOO_LONG' },
                ]);
              }
              claimToolName(deliveredName);
              const listed = server.acceptedTools?.find((entry) => entry.name === tool.name);
              const declared = server.declaredTools.find((entry) => entry.name === tool.name);
              const resolved =
                listed ??
                toToolDefinition({
                  name: tool.name,
                  ...(declared?.description !== undefined && { description: declared.description }),
                });
              mcpTools.push({
                deliveredName,
                serverId: server.id,
                serverVersion: server.latestVersion,
                serverToolName: tool.name,
                description: resolved.description,
                inputSchema: resolved.inputSchema,
                schemaHash: resolved.definitionHash,
              });
            }

            pendingFiles.sort((a, b) => compareUtf8(a.path, b.path));
            mcpTools.sort((a, b) => compareUtf8(a.deliveredName, b.deliveredName));
            builtinTools.sort((a, b) => compareUtf8(a.name, b.name));

            const digest = sha256Hex(
              Buffer.from(
                canonicalJson({
                  version: 1,
                  role,
                  files: pendingFiles.map(({ path, sha256, bytes, mode }) => ({
                    path,
                    sha256,
                    size: bytes.length,
                    mode,
                  })),
                  mcpTools: mcpTools.map(({ deliveredName, schemaHash }) => ({
                    name: deliveredName,
                    schemaHash,
                  })),
                  builtinTools: builtinTools.map(({ name }) => name),
                }),
                'utf8',
              ),
            );

            insertLoadout.run(runId, role, digest, at);

            for (const skill of rolePreview.skills) {
              insertItem.run(
                runId,
                role,
                'skill',
                skill.name,
                skill.skillId,
                skill.version,
                null,
                skill.contentHash,
                null,
              );
            }
            for (const plugin of rolePreview.plugins ?? []) {
              insertItem.run(
                runId,
                role,
                'plugin',
                plugin.name,
                plugin.pluginId,
                plugin.version,
                null,
                plugin.treeHash,
                null,
              );
            }
            for (const file of pendingFiles) {
              insertBlob.run(file.sha256, file.bytes.length, file.bytes, at);
              insertItem.run(
                runId,
                role,
                'file',
                file.path,
                file.sourceId,
                file.sourceVersion,
                null,
                file.sha256,
                JSON.stringify({ size: file.bytes.length, mode: file.mode }),
              );
            }
            for (const tool of builtinTools) {
              insertItem.run(
                runId,
                role,
                'built_in_tool',
                tool.name,
                tool.serverId,
                tool.serverVersion,
                tool.name,
                null,
                null,
              );
            }
            for (const tool of mcpTools) {
              insertItem.run(
                runId,
                role,
                'mcp_tool',
                tool.deliveredName,
                tool.serverId,
                tool.serverVersion,
                tool.serverToolName,
                tool.schemaHash,
                JSON.stringify({ description: tool.description, inputSchema: tool.inputSchema }),
              );
            }

            result[role] = { digest };
          }

          return result;
        })
        .immediate();
    },

    getDigest(runId: string, role: RunLoadoutRole): string | null {
      const storedRole = resolveStoredRole(runId, role);
      return selectLoadout.get(runId, storedRole)?.digest ?? null;
    },

    getManifest(runId: string, role: RunLoadoutRole, digest: string): PinnedLoadoutManifest | null {
      const storedRole = resolveStoredRole(runId, role);
      const row = selectLoadout.get(runId, storedRole);
      if (!row || row.digest !== digest) return null;

      const items = selectItems.all(runId, storedRole);
      const files: PinnedLoadoutFile[] = [];
      const mcpTools: PinnedLoadoutMcpTool[] = [];
      const builtinTools: string[] = [];

      for (const item of items) {
        if (item.item_kind === 'file') {
          const meta = JSON.parse(item.definition_json!) as { size: number; mode: PluginFileMode };
          files.push({ path: item.delivered_name, sha256: item.schema_hash!, size: meta.size, mode: meta.mode });
        } else if (item.item_kind === 'mcp_tool') {
          const def = JSON.parse(item.definition_json!) as { description: string; inputSchema: unknown };
          mcpTools.push({
            name: item.delivered_name,
            description: def.description,
            inputSchema: def.inputSchema,
            schemaHash: sha256Hex(
              Buffer.from(
                canonicalJson({
                  name: item.delivered_name,
                  description: def.description,
                  inputSchema: def.inputSchema,
                }),
                'utf8',
              ),
            ),
          });
        } else if (item.item_kind === 'built_in_tool') {
          builtinTools.push(item.delivered_name);
        }
      }

      files.sort((a, b) => compareUtf8(a.path, b.path));
      mcpTools.sort((a, b) => compareUtf8(a.name, b.name));
      builtinTools.sort(compareUtf8);

      return { digest: row.digest, files, mcpTools, builtinTools };
    },

    readBlobChunk(
      runId: string,
      role: RunLoadoutRole,
      sha256: string,
      offset: number,
      length: number,
    ): BlobChunk | null {
      if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(length) || length <= 0) return null;
      const storedRole = resolveStoredRole(runId, role);
      if (hasPinnedBlob.get(runId, storedRole, sha256) === undefined) return null;
      const blob = selectBlob.get(sha256)!;
      if (offset > blob.size_bytes) return null;
      const capped = Math.min(length, MAX_LOADOUT_BLOB_CHUNK_BYTES);
      const end = Math.min(blob.size_bytes, offset + capped);
      const slice = blob.content.subarray(offset, end);
      return {
        dataBase64: slice.toString('base64'),
        totalSize: blob.size_bytes,
        eof: end >= blob.size_bytes,
      };
    },

    findPinnedMcpTool(runId: string, role: RunLoadoutRole, deliveredName: string): PinnedMcpToolItem | null {
      const storedRole = resolveStoredRole(runId, role);
      const item = selectMcpTool.get(runId, storedRole, deliveredName);
      if (!item) return null;
      const def = JSON.parse(item.definition_json!) as { description: string; inputSchema: unknown };
      return {
        deliveredName: item.delivered_name,
        serverId: item.source_id,
        serverVersion: item.source_version!,
        serverToolName: item.server_tool_name!,
        schemaHash: item.schema_hash!,
        description: def.description,
        inputSchema: def.inputSchema,
      };
    },
  };
}

/** Public store contract produced by {@link createRunLoadoutStore}. */
export type RunLoadoutStore = ReturnType<typeof createRunLoadoutStore>;
