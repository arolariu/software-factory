import { createHash, randomUUID } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import type { Requester } from '../../../shared/core/types.js';
import type { McpServerDetail } from '../../../shared/slices/mcp-servers/schemas.js';
import type {
  AddPluginVersion,
  CreatePlugin,
  ImportPluginZip,
  PluginDetail,
  PluginFileMode,
  PluginPage,
  PluginPartKind,
  PluginPartsSummary,
  PluginRow,
  PluginSaved,
  PluginSourceKind,
  PluginVersionFiles,
  PluginVersionFileSummary,
  PluginVersionSummary,
  PluginZipPreview,
} from '../../../shared/slices/plugins/schemas.js';
import { ApiFailure } from '../../core/http/problems.js';
import { runCapabilityOp, type CustomizationAuditSink } from '../../core/security/customization-audit.js';
import { readZipArchive, writeZipArchive, ZipArchiveError } from '../../core/security/zip-archive.js';
import { createCustomizationAuditSink } from '../settings/module.js';
import { invalidSkillHeaders, type StoredSkillHeader } from '../skills/module.js';
import { DEFAULT_PLUGIN_PAGE_LIMIT, MAX_PLUGIN_PAGE_LIMIT } from './constants.js';
import {
  buildLoadoutPreview,
  parsePlugin,
  PluginInvalid,
  pluginLimits,
  type ImportedServer,
  type ParsedPlugin,
} from './format.js';

type Encoding = 'text' | 'base64';

interface PluginRecord {
  id: string;
  name: string;
  description: string;
  source_kind: PluginSourceKind;
  archived_at: number | null;
  version: number;
  tree_hash: string;
  version_source_kind: PluginSourceKind;
  version_description: string;
  hidden_characters: number;
  parts_json: string;
  updated_at: number;
}

interface VersionRecord {
  version: number;
  tree_hash: string;
  source_kind: PluginSourceKind;
  source_archive_sha256: string | null;
  description: string;
  hidden_characters: number;
  parts_json: string;
  author: 'owner';
  note: string | null;
  created_at: number;
}

interface FileRecord {
  path: string;
  mode: PluginFileMode;
  encoding: Encoding;
  content: Buffer;
  part_kind: PluginPartKind;
}

/** Snapshot of a plugin's latest version consumed by default/run loadout resolution. */
export interface LatestPluginVersion {
  id: string;
  name: string;
  archived: boolean;
  version: number;
  treeHash: string;
  hiddenCharacters: number;
}

/** Narrow structural credential vault port required by {@link createPluginStore}. */
export interface PluginVaultPort {
  put(key: string, value: unknown): string;
  delete(ref: string): void;
}

/** Narrow structural port over plugin-owned MCP server records required by {@link createPluginStore}. */
export interface PluginMcpServerPort {
  syncOwnedServersInTx(
    pluginId: string,
    pluginName: string,
    imported: readonly ImportedServer[],
    actor: string,
    at: number,
    put: (key: string, value: string) => string,
    pluginArchivedAt?: number | null,
  ): string[];
  setOwnedServersArchivedInTx(
    pluginId: string,
    archivedAt: number | null,
    actor: string,
    at: number,
    activeNames?: ReadonlySet<string>,
  ): void;
  listOwnedServerDetails(pluginId: string, activeNames?: ReadonlySet<string>): McpServerDetail[];
  ownedServerLoadoutCount(pluginId: string): number;
  collectOwnedServerVaultRefs(pluginId: string): string[];
}

/** Dependencies for {@link createPluginStore}. */
export interface PluginStoreDeps {
  /** Asserts that `requester` is the singleton instance owner, throwing `ApiFailure('ACCESS_DENIED')` otherwise. */
  readonly assertOwner: (requester: Requester) => void;
  /** Optional clock override (ms). */
  readonly clock?: (() => number) | undefined;
  /** Optional UUID generator override. */
  readonly newId?: (() => string) | undefined;
  /** Optional audit sink recording metadata-only rows into `management_audit`. */
  readonly audit?: CustomizationAuditSink | undefined;
}

const latestQuery = `SELECT p.id, p.name, p.description, p.source_kind, p.archived_at,
    v.version, v.tree_hash, v.source_kind AS version_source_kind, v.description AS version_description,
    v.hidden_characters, v.parts_json, v.created_at AS updated_at
  FROM plugins p JOIN plugin_versions v ON v.plugin_id = p.id
    AND v.version = (SELECT max(version) FROM plugin_versions WHERE plugin_id = p.id)`;

const iso = (ms: number) => new Date(ms).toISOString();

function parseValidated(input: Parameters<typeof parsePlugin>[0]): ParsedPlugin {
  try {
    return parsePlugin(input);
  } catch (error) {
    if (error instanceof PluginInvalid) throw new ApiFailure('INVALID_PLUGIN', undefined, error.fields);
    throw error;
  }
}

function decodeZipBase64(zipBase64: string): Uint8Array {
  const compact = zipBase64.replace(/\s+/g, '');
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(compact)) {
    throw new ApiFailure('INVALID_PLUGIN', undefined, [{ field: 'zipBase64', code: 'INVALID_BASE64' }]);
  }
  const raw = Buffer.from(compact, 'base64');
  if (raw.length === 0 || raw.length > pluginLimits.archiveBytes) {
    throw new ApiFailure('INVALID_PLUGIN', undefined, [{ field: 'zipBase64', code: 'TOO_LARGE' }]);
  }
  return Uint8Array.from(raw);
}

function summarizeSecrets(servers: readonly McpServerDetail[]): {
  total: number;
  ready: number;
  needsSecret: boolean;
} {
  let total = 0;
  let ready = 0;
  for (const s of servers) {
    total += s.server.secrets.total;
    ready += s.server.secrets.ready;
  }
  return { total, ready, needsSecret: ready < total };
}

function serverToolNames(detail: McpServerDetail): string[] {
  if (detail.acceptedListing) return detail.acceptedListing.tools.map((t) => t.name);
  const latest = detail.versions[0];
  return latest ? latest.declaredTools.map((t) => t.name) : [];
}

/**
 * Creates the SQLite-backed store managing Agent Plugins 1.0 bundles, `.zip` archive import/export,
 * and vault-compensated synchronization of plugin-owned MCP servers.
 */
export function createPluginStore(
  db: SQLite.Database,
  vault: PluginVaultPort,
  servers: PluginMcpServerPort,
  deps: PluginStoreDeps,
) {
  const { assertOwner, clock = Date.now, newId = randomUUID } = deps;
  const audit = deps.audit ?? createCustomizationAuditSink(db);

  const all = db.prepare<[], PluginRecord>(latestQuery);
  const byId = db.prepare<[string], PluginRecord>(`${latestQuery} WHERE p.id = ?`);
  const byName = db.prepare<[string], PluginRecord>(`${latestQuery} WHERE lower(p.name) = lower(?)`);
  const directLoadoutCount = db.prepare<[string], { count: number }>(
    'SELECT count(*) AS count FROM default_loadout_plugins WHERE plugin_id = ?',
  );
  const pageAfter = db.prepare<[number, string, number], PluginRecord>(
    `${latestQuery} WHERE (p.archived_at IS NOT NULL) = ? AND p.name > ? ORDER BY p.name LIMIT ?`,
  );
  const versionsOf = db.prepare<[string], VersionRecord>(
    `SELECT version, tree_hash, source_kind, source_archive_sha256, description, hidden_characters, parts_json,
      author, note, created_at FROM plugin_versions WHERE plugin_id = ? ORDER BY version DESC`,
  );
  const versionSummaryFiles = db.prepare<
    [string, number],
    {
      path: string;
      mode: PluginFileMode;
      encoding: Encoding;
      bytes: number;
      part_kind: PluginPartKind;
    }
  >(
    'SELECT path, mode, encoding, length(content) AS bytes, part_kind FROM plugin_files WHERE plugin_id = ? AND version = ? ORDER BY path',
  );
  const versionContents = db.prepare<[string, number], FileRecord>(
    'SELECT path, mode, encoding, content, part_kind FROM plugin_files WHERE plugin_id = ? AND version = ? ORDER BY path',
  );
  const selectedHeaders = db.prepare<[string], StoredSkillHeader>(
    `SELECT selected.key AS id, f.encoding, f.content FROM json_each(?) selected
     JOIN plugin_files f ON f.plugin_id = selected.key AND f.version = selected.value
     WHERE f.path GLOB 'skills/*/SKILL.md' AND f.path NOT GLOB 'skills/*/*/*'`,
  );
  const insertPlugin = db.prepare<[string, string, string, PluginSourceKind, number]>(
    'INSERT INTO plugins (id, name, description, source_kind, created_at) VALUES (?, ?, ?, ?, ?)',
  );
  const updatePluginDescription = db.prepare<[string, string]>(
    'UPDATE plugins SET description = ? WHERE id = ?',
  );
  const insertVersion = db.prepare<
    [string, number, string, PluginSourceKind, string | null, string, number, string, 'owner', string | null, number]
  >(
    `INSERT INTO plugin_versions (plugin_id, version, tree_hash, source_kind, source_archive_sha256, description,
      hidden_characters, parts_json, author, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertFile = db.prepare<
    [string, number, string, PluginFileMode, Encoding, Uint8Array, PluginPartKind]
  >(
    'INSERT INTO plugin_files (plugin_id, version, path, mode, encoding, content, part_kind) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  const setArchivedAt = db.prepare<[number | null, string]>('UPDATE plugins SET archived_at = ? WHERE id = ?');
  const deletePlugin = db.prepare<[string]>('DELETE FROM plugins WHERE id = ?');
  const mcpContent = db.prepare<[string, number], { content: Buffer }>(
    "SELECT content FROM plugin_files WHERE plugin_id = ? AND version = ? AND path = 'mcp.json'",
  );

  function find(id: string): PluginRecord {
    const row = byId.get(id);
    if (!row) throw new ApiFailure('NOT_FOUND');
    return row;
  }

  function withVault<T>(
    write: (put: (key: string, value: string) => string) => { result: T; deleteRefs: string[] },
  ): T {
    const created: string[] = [];
    let outcome: { result: T; deleteRefs: string[] };
    try {
      outcome = db
        .transaction(() =>
          write((key, value) => {
            const ref = vault.put(key, value);
            created.push(ref);
            return ref;
          }),
        )
        .immediate();
    } catch (error) {
      for (const ref of created) vault.delete(ref);
      throw error;
    }
    for (const ref of outcome.deleteRefs) vault.delete(ref);
    return outcome.result;
  }

  function toRow(record: PluginRecord, ownedServers: readonly McpServerDetail[]): PluginRow {
    const secrets = summarizeSecrets(ownedServers);
    return {
      id: record.id,
      name: record.name,
      description: record.version_description || record.description,
      sourceKind: record.source_kind,
      archived: record.archived_at !== null,
      latestVersion: record.version,
      treeHash: record.tree_hash,
      parts: JSON.parse(record.parts_json) as PluginPartsSummary,
      secrets: { total: secrets.total, ready: secrets.ready },
      needsSecret: secrets.needsSecret,
      hiddenCharacters: record.hidden_characters,
      updatedAt: iso(record.updated_at),
    };
  }

  function toVersionSummary(pluginId: string, v: VersionRecord): PluginVersionSummary {
    const files: PluginVersionFileSummary[] = versionSummaryFiles.all(pluginId, v.version).map((f) => ({
      path: f.path,
      mode: f.mode,
      encoding: f.encoding,
      bytes: f.bytes,
      partKind: f.part_kind,
    }));
    return {
      version: v.version,
      treeHash: v.tree_hash,
      sourceKind: v.source_kind,
      sourceArchiveSha256: v.source_archive_sha256,
      description: v.description,
      author: v.author,
      note: v.note,
      createdAt: iso(v.created_at),
      hiddenCharacters: v.hidden_characters,
      parts: JSON.parse(v.parts_json) as PluginPartsSummary,
      files,
    };
  }

  function activeOwnedServerNames(record: PluginRecord): Set<string> {
    const row = mcpContent.get(record.id, record.version);
    if (!row) return new Set();
    try {
      const parsed = JSON.parse(row.content.toString('utf8')) as { mcpServers?: Record<string, unknown> };
      const map = parsed.mcpServers ?? {};
      return new Set(
        Object.keys(map).map((raw) =>
          (raw.startsWith(`${record.name}-`) ? raw : `${record.name}-${raw}`).toLowerCase(),
        ),
      );
    } catch {
      return new Set();
    }
  }

  function detailOf(record: PluginRecord): PluginDetail {
    const ownedServers = servers.listOwnedServerDetails(record.id, activeOwnedServerNames(record));
    const versions = versionsOf.all(record.id).map((v) => toVersionSummary(record.id, v));
    const latestFiles = versions[0]?.files ?? [];
    const loadoutPreview = buildLoadoutPreview(
      record.name,
      record.version,
      record.tree_hash,
      latestFiles,
      ownedServers.map((s) => ({ name: s.server.name, tools: serverToolNames(s) })),
    );
    return {
      plugin: toRow(record, ownedServers),
      versions,
      mcpServers: ownedServers,
      loadoutPreview,
      references: {
        defaultLoadouts:
          servers.ownedServerLoadoutCount(record.id) + (directLoadoutCount.get(record.id)?.count ?? 0),
      },
    };
  }

  function writeVersionRows(
    pluginId: string,
    version: number,
    parsed: ParsedPlugin,
    sourceKind: PluginSourceKind,
    sourceArchiveSha256: string | null,
    note: string | null,
    at: number,
  ): void {
    insertVersion.run(
      pluginId,
      version,
      parsed.treeHash,
      sourceKind,
      sourceArchiveSha256,
      parsed.description,
      parsed.hiddenCharacters,
      JSON.stringify(parsed.parts),
      'owner',
      note,
      at,
    );
    for (const file of parsed.files) {
      insertFile.run(pluginId, version, file.path, file.mode, file.encoding, file.bytes, file.partKind);
    }
  }

  function parseZipEntries(zipBytes: Uint8Array, nameHint: string | undefined, description: string | undefined) {
    let entries;
    try {
      entries = readZipArchive(zipBytes, {
        maxArchiveBytes: pluginLimits.archiveBytes,
        maxFiles: pluginLimits.files,
        maxFileBytes: pluginLimits.fileBytes,
        maxUnpackedBytes: pluginLimits.unpackedBytes,
        maxPathBytes: pluginLimits.pathBytes,
      });
    } catch (error) {
      if (error instanceof ZipArchiveError) {
        throw new ApiFailure('INVALID_PLUGIN', undefined, [{ field: error.path ?? 'archive', code: error.code }]);
      }
      throw error;
    }

    let inferredName = nameHint?.trim() ?? '';
    if (!inferredName) {
      const manifest = entries.find((e) => e.path === 'plugin.json');
      if (manifest) {
        try {
          const obj = JSON.parse(new TextDecoder().decode(manifest.bytes)) as Record<string, unknown>;
          if (typeof obj['name'] === 'string') inferredName = obj['name'].trim();
        } catch {
          // Reported during parsePlugin
        }
      }
    }

    const parsed = parseValidated({
      name: inferredName,
      ...(description !== undefined && { description }),
      files: entries.map((e) => ({
        path: e.path,
        base64: Buffer.from(e.bytes).toString('base64'),
        mode: e.mode,
      })),
    });
    const archiveSha256 = createHash('sha256').update(zipBytes).digest('hex');
    return { parsed, archiveSha256 };
  }

  function setArchived(requester: Requester, id: string, archive: boolean): PluginDetail {
    return runCapabilityOp(
      'plugin',
      archive ? 'archive' : 'restore',
      () =>
        db
          .transaction(() => {
            assertOwner(requester);
            const plugin = find(id);
            if ((plugin.archived_at !== null) !== archive) {
              const at = clock();
              setArchivedAt.run(archive ? at : null, id);
              servers.setOwnedServersArchivedInTx(
                id,
                archive ? at : null,
                requester.id,
                at,
                archive ? undefined : activeOwnedServerNames(plugin),
              );
              audit(
                {
                  actor: requester.id,
                  action: archive ? 'PLUGIN_ARCHIVED' : 'PLUGIN_RESTORED',
                  objectType: 'plugin',
                  objectId: id,
                },
                at,
              );
            }
            return detailOf(find(id));
          })
          .immediate(),
      id,
    );
  }

  return {
    list(
      requester: Requester,
      query: { archived?: boolean; cursor?: string; limit?: number } = {},
    ): PluginPage {
      assertOwner(requester);
      const limit = Math.min(query.limit ?? DEFAULT_PLUGIN_PAGE_LIMIT, MAX_PLUGIN_PAGE_LIMIT);
      const after = query.cursor === undefined ? '' : Buffer.from(query.cursor, 'base64url').toString('utf8');
      const rows = pageAfter.all(query.archived ? 1 : 0, after, limit + 1);
      const items = rows
        .slice(0, limit)
        .map((record) =>
          toRow(record, servers.listOwnedServerDetails(record.id, activeOwnedServerNames(record))),
        );
      const last = items.at(-1);
      return {
        items,
        nextCursor: rows.length > limit && last ? Buffer.from(last.name).toString('base64url') : null,
      };
    },

    detail(requester: Requester, id: string): PluginDetail {
      assertOwner(requester);
      return detailOf(find(id));
    },

    readVersion(requester: Requester, id: string, version: number): PluginVersionFiles {
      assertOwner(requester);
      find(id);
      const ver = versionsOf.all(id).find((v) => v.version === version);
      if (!ver) throw new ApiFailure('NOT_FOUND');
      const files = versionContents.all(id, version).map((f) =>
        f.encoding === 'text'
          ? { path: f.path, mode: f.mode, partKind: f.part_kind, text: f.content.toString('utf8') }
          : { path: f.path, mode: f.mode, partKind: f.part_kind, base64: f.content.toString('base64') },
      );
      return { version: ver.version, treeHash: ver.tree_hash, description: ver.description, files };
    },

    create(requester: Requester, input: CreatePlugin): PluginSaved {
      return runCapabilityOp('plugin', 'create', () =>
        withVault((put) => {
          assertOwner(requester);
          const parsed = parseValidated(input);
          const holder = byName.get(parsed.name);
          if (holder) throw new ApiFailure('PLUGIN_NAME_TAKEN', undefined, undefined, holder.id);
          const id = newId();
          const at = clock();
          insertPlugin.run(id, parsed.name, parsed.description, 'authored', at);
          writeVersionRows(id, 1, parsed, 'authored', null, input.note ?? null, at);
          const deleteRefs = servers.syncOwnedServersInTx(
            id,
            parsed.name,
            parsed.importedServers,
            requester.id,
            at,
            put,
          );
          audit(
            { actor: requester.id, action: 'PLUGIN_CREATED', objectType: 'plugin', objectId: id, version: 1 },
            at,
          );
          return {
            result: {
              detail: detailOf(find(id)),
              version: 1,
              created: true,
              strippedSecrets: parsed.strippedSecrets,
            },
            deleteRefs,
          };
        }),
      );
    },

    addVersion(requester: Requester, id: string, input: AddPluginVersion): PluginSaved {
      return runCapabilityOp(
        'plugin',
        'add_version',
        () =>
          withVault<PluginSaved>((put) => {
            assertOwner(requester);
            const plugin = find(id);
            if (input.baseVersion !== plugin.version) throw new ApiFailure('PLUGIN_CHANGED');
            const parsed = parseValidated({
              name: plugin.name,
              description: input.description ?? plugin.version_description,
              files: input.files,
            });
            if (parsed.treeHash === plugin.tree_hash && parsed.description === plugin.version_description) {
              const deleteRefs =
                parsed.strippedSecrets.length > 0
                  ? servers.syncOwnedServersInTx(
                      id,
                      plugin.name,
                      parsed.importedServers,
                      requester.id,
                      clock(),
                      put,
                      plugin.archived_at,
                    )
                  : [];
              return {
                result: {
                  detail: detailOf(find(id)),
                  version: plugin.version,
                  created: false,
                  strippedSecrets: parsed.strippedSecrets,
                },
                deleteRefs,
              };
            }
            const nextVersion = plugin.version + 1;
            const at = clock();
            updatePluginDescription.run(parsed.description, id);
            writeVersionRows(id, nextVersion, parsed, 'authored', null, input.note ?? null, at);
            const deleteRefs = servers.syncOwnedServersInTx(
              id,
              plugin.name,
              parsed.importedServers,
              requester.id,
              at,
              put,
              plugin.archived_at,
            );
            audit(
              {
                actor: requester.id,
                action: 'PLUGIN_VERSION_ADDED',
                objectType: 'plugin',
                objectId: id,
                version: nextVersion,
              },
              at,
            );
            return {
              result: {
                detail: detailOf(find(id)),
                version: nextVersion,
                created: true,
                strippedSecrets: parsed.strippedSecrets,
              },
              deleteRefs,
            };
          }),
        id,
      );
    },

    importZip(requester: Requester, input: ImportPluginZip): PluginZipPreview | PluginSaved {
      assertOwner(requester);
      const zipBytes = decodeZipBase64(input.zipBase64);
      const explicitTarget = input.pluginId !== undefined ? find(input.pluginId) : undefined;
      const { parsed, archiveSha256 } = parseZipEntries(
        zipBytes,
        explicitTarget?.name ?? input.name,
        input.description,
      );
      const existing = explicitTarget ?? byName.get(parsed.name);

      if (input.dryRun) {
        const isUpdate = explicitTarget !== undefined;
        const conflict = !isUpdate && existing !== undefined;
        return {
          name: parsed.name,
          description: parsed.description,
          isUpdate,
          targetPluginId: existing?.id ?? null,
          nextVersion: existing ? existing.version + 1 : 1,
          treeHash: parsed.treeHash,
          archiveSha256,
          hiddenCharacters: parsed.hiddenCharacters,
          parts: parsed.parts,
          files: parsed.files.map((f) => ({
            path: f.path,
            mode: f.mode,
            encoding: f.encoding,
            bytes: f.bytes.length,
            partKind: f.partKind,
          })),
          strippedSecrets: parsed.strippedSecrets,
          conflict,
        };
      }

      return withVault<PluginSaved>((put) => {
        assertOwner(requester);
        const target = input.pluginId !== undefined ? find(input.pluginId) : undefined;
        const at = clock();
        if (target) {
          if (parsed.treeHash === target.tree_hash && parsed.description === target.version_description) {
            const deleteRefs =
              parsed.strippedSecrets.length > 0
                ? servers.syncOwnedServersInTx(
                    target.id,
                    target.name,
                    parsed.importedServers,
                    requester.id,
                    at,
                    put,
                    target.archived_at,
                  )
                : [];
            return {
              result: {
                detail: detailOf(find(target.id)),
                version: target.version,
                created: false,
                strippedSecrets: parsed.strippedSecrets,
              },
              deleteRefs,
            };
          }
          const nextVersion = target.version + 1;
          updatePluginDescription.run(parsed.description, target.id);
          writeVersionRows(target.id, nextVersion, parsed, 'archive', archiveSha256, input.note ?? null, at);
          const deleteRefs = servers.syncOwnedServersInTx(
            target.id,
            target.name,
            parsed.importedServers,
            requester.id,
            at,
            put,
            target.archived_at,
          );
          audit(
            {
              actor: requester.id,
              action: 'PLUGIN_VERSION_ADDED',
              objectType: 'plugin',
              objectId: target.id,
              version: nextVersion,
            },
            at,
          );
          return {
            result: {
              detail: detailOf(find(target.id)),
              version: nextVersion,
              created: true,
              strippedSecrets: parsed.strippedSecrets,
            },
            deleteRefs,
          };
        }

        const holder = byName.get(parsed.name);
        if (holder) throw new ApiFailure('PLUGIN_NAME_TAKEN', undefined, undefined, holder.id);
        const id = newId();
        insertPlugin.run(id, parsed.name, parsed.description, 'archive', at);
        writeVersionRows(id, 1, parsed, 'archive', archiveSha256, input.note ?? null, at);
        const deleteRefs = servers.syncOwnedServersInTx(
          id,
          parsed.name,
          parsed.importedServers,
          requester.id,
          at,
          put,
        );
        audit(
          { actor: requester.id, action: 'PLUGIN_CREATED', objectType: 'plugin', objectId: id, version: 1 },
          at,
        );
        return {
          result: {
            detail: detailOf(find(id)),
            version: 1,
            created: true,
            strippedSecrets: parsed.strippedSecrets,
          },
          deleteRefs,
        };
      });
    },

    exportZip(requester: Requester, id: string, version?: number): { filename: string; bytes: Uint8Array } {
      assertOwner(requester);
      const plugin = find(id);
      const targetVersion = version ?? plugin.version;
      const rows = versionContents.all(id, targetVersion);
      if (rows.length === 0) throw new ApiFailure('NOT_FOUND');
      const bytes = writeZipArchive(
        rows.map((r) => ({
          path: r.path,
          bytes: Uint8Array.from(r.content),
          mode: r.mode,
        })),
      );
      return { filename: `${plugin.name}-v${targetVersion}.zip`, bytes };
    },

    archive: (requester: Requester, id: string) => setArchived(requester, id, true),
    restore: (requester: Requester, id: string) => setArchived(requester, id, false),

    remove(requester: Requester, id: string): void {
      runCapabilityOp(
        'plugin',
        'remove',
        () => {
          const refs = db
            .transaction(() => {
              assertOwner(requester);
              find(id);
              const directRefs = directLoadoutCount.get(id)?.count ?? 0;
              if (servers.ownedServerLoadoutCount(id) > 0 || directRefs > 0) {
                throw new ApiFailure('PLUGIN_IN_USE');
              }
              const vaultRefs = servers.collectOwnedServerVaultRefs(id);
              deletePlugin.run(id);
              audit(
                { actor: requester.id, action: 'PLUGIN_DELETED', objectType: 'plugin', objectId: id },
                clock(),
              );
              return vaultRefs;
            })
            .immediate();
          for (const ref of refs) vault.delete(ref);
        },
        id,
      );
    },

    needsSkillRepair(selected: ReadonlyMap<string, number>) {
      return invalidSkillHeaders(selectedHeaders.iterate(JSON.stringify(Object.fromEntries(selected))));
    },

    latestVersions(): Map<string, LatestPluginVersion> {
      return new Map(
        all.all().map((plugin) => [
          plugin.id,
          {
            id: plugin.id,
            name: plugin.name,
            archived: plugin.archived_at !== null,
            version: plugin.version,
            treeHash: plugin.tree_hash,
            hiddenCharacters: plugin.hidden_characters,
          },
        ]),
      );
    },
  };
}

/** Store interface returned by {@link createPluginStore}. */
export type PluginStore = ReturnType<typeof createPluginStore>;
