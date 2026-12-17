import { randomUUID } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import type { Requester } from '../../../shared/core/types.js';
import { MAX_MCP_SERVER_NAME_LENGTH } from '../../../shared/slices/mcp-servers/constants.js';
import type {
  AddServerVersion, CreateServer, ImportResult, ImportServers, McpServerDetail, McpServerPage, McpServerRow,
  McpServerSaved, McpServerVersion, SecretStatus, ToolListing,
} from '../../../shared/slices/mcp-servers/schemas.js';
import { ApiFailure } from '../../core/http/problems.js';
import { runCapabilityOp, type CustomizationAuditSink } from '../../core/security/customization-audit.js';
import { logEvent } from '../../core/telemetry/logger.js';
import { createCustomizationAuditSink } from '../settings/module.js';
import { builtInServer } from './builtins.js';
import {
  DEFAULT_MCP_SERVER_PAGE_LIMIT, MAX_LISTED_TOOLS, MAX_MCP_SERVER_PAGE_LIMIT,
  SECRET_CONTROL_CHARACTER_PATTERN, SECRET_REFERENCE_PATTERN,
} from './constants.js';
import {
  headerValuePattern, isStorableText, parseImport, secretReferences, ServerInvalid, serverTarget, timeoutBounds,
  validateServerDefinition, type DeclaredTool, type ImportedServer, type LocalSettings, type RemoteSettings,
  type ServerDefinition, type Transport,
} from './format.js';
import {
  canonicalJson, diffTools, toToolDefinition, type ListedToolInput, type ToolDefinition,
} from './tool-definitions.js';

type Origin = 'builtin' | 'owner';
type Author = 'release' | 'owner';
type ListingSource = 'listed' | 'runner';
type SecretState = 'set' | 'unset' | 'unconfirmed';

interface ServerRecord {
  id: string; name: string; origin: Origin; owner_plugin_id: string | null; archived_at: number | null;
  version: number; transport: Transport; settings_json: string; timeout_ms: number; target: string;
  declared_tools_json: string; updated_at: number; run_start: number; loadouts: number;
}
interface VersionRecord {
  version: number; transport: Transport; settings_json: string; timeout_ms: number; target: string;
  declared_tools_json: string; author: Author; note: string | null; created_at: number; source_release: string | null;
}
interface SecretRecord { name: string; vault_ref: string; confirmed_target: string; changed_at: number }
interface ListingRecord {
  id: string; listed_version: number; target: string; source: ListingSource;
  tools_json: string; listed_at: number; accepted_at: number | null;
}
interface Listings { accepted: ListingRecord | undefined; pending: ListingRecord | undefined }
interface VersionContent {
  transport: Transport; settings: LocalSettings | RemoteSettings | Record<string, never>;
  timeoutMs: number; target: string; declaredTools: readonly DeclaredTool[];
}
interface Provenance { author: Author; sourceRelease: string | null; note: string | null; at: number }
type Secret = { state: 'unset' } | { state: 'unconfirmed'; row: SecretRecord } | { state: 'set'; row: SecretRecord; value: string };

/** Narrow encrypted credential vault port consumed by {@link createMcpServerStore}. */
export interface McpVaultPort {
  get<T>(id: string, binding: string): T | null;
  put(binding: string, value: unknown): string;
  delete(id: string): void;
}

/** Dependencies injected into {@link createMcpServerStore}. */
export interface McpServerStoreDeps {
  /** Owner authorization check invoked before reads and writes. */
  readonly assertOwner: (requester: Requester) => void;
  /** Optional clock override returning epoch milliseconds. */
  readonly clock?: (() => number) | undefined;
  /** Optional UUID generator override. */
  readonly newId?: (() => string) | undefined;
  /** Optional audit sink recording metadata-only rows into `management_audit`. */
  readonly audit?: CustomizationAuditSink | undefined;
}

/** Resolved `(serverId, version)` endpoint, header map, and vault secret readiness for the Factory MCP gateway. */
export interface GatewayServerVersion {
  serverId: string; serverName: string; version: number; transport: Transport; target: string; timeoutMs: number;
  url?: string; headers?: Record<string, string>; secretValues: string[];
  secretProblem: null | { code: 'SECRET_UNSET' | 'SECRET_UNCONFIRMED'; secretName: string };
}

/** Pending tool listing and diff recorded when the Factory MCP gateway detects live tool schema drift. */
export interface GatewayListingResult {
  listing: ToolListing;
  diff: { added: string[]; removed: string[]; changed: string[] };
}

/** Read-only point-in-time snapshot of an MCP server consumed by loadout resolution and pinning. */
export interface ServerSnapshot {
  id: string; name: string; origin: Origin; archived: boolean; transport: Transport; target: string;
  latestVersion: number; declaredTools: DeclaredTool[]; acceptedTools: ToolDefinition[] | null;
  secrets: { name: string; state: SecretState }[]; incomplete: boolean; listingNeeded: boolean;
  toolsUnderReview: string[];
}

const latest = `SELECT s.id, s.name, s.origin, s.owner_plugin_id, s.archived_at, v.version, v.transport, v.settings_json, v.timeout_ms, v.target,
    v.declared_tools_json, v.created_at AS updated_at,
    (SELECT coalesce(max(o.version), 0) + 1 FROM mcp_server_versions o WHERE o.server_id = s.id AND o.target <> v.target) AS run_start,
    (SELECT count(*) FROM (SELECT DISTINCT d.user_id, d.role FROM default_loadout_tools d WHERE d.server_id = s.id)) AS loadouts
  FROM mcp_servers s JOIN mcp_server_versions v ON v.server_id = s.id
    AND v.version = (SELECT max(version) FROM mcp_server_versions WHERE server_id = s.id)`;
const selectListing = 'SELECT id, listed_version, target, source, tools_json, listed_at, accepted_at FROM mcp_tool_listings';
const newestFirst = 'ORDER BY rowid DESC LIMIT 1';
const selectSecret = 'SELECT name, vault_ref, confirmed_target, changed_at FROM mcp_server_secrets';

const builtInContent: VersionContent = {
  transport: 'builtin', settings: {}, timeoutMs: timeoutBounds.default, target: `builtin:${builtInServer.name}`,
  declaredTools: builtInServer.declaredTools,
};

const iso = (ms: number) => new Date(ms).toISOString();
const binding = (serverId: string, name: string) => `mcp-secret:${serverId}:${name}`;
const byToolName = (a: ToolDefinition, b: ToolDefinition) => Number(a.name > b.name) - Number(a.name < b.name);
const toolsOf = (listing: ListingRecord): ToolDefinition[] => JSON.parse(listing.tools_json);
const referencesOf = (server: ServerRecord): string[] =>
  server.transport === 'builtin' ? [] : secretReferences(JSON.parse(server.settings_json));

function headerReferencesOf(server: ServerRecord): string[] {
  const settings: LocalSettings | RemoteSettings = JSON.parse(server.settings_json);
  return 'url' in settings ? secretReferences(settings) : [];
}

const listingFailure = (code: string) => new ApiFailure('PROVIDER_ERROR', undefined, [{ field: 'listing', code }]);

const contentOf = (definition: ServerDefinition): VersionContent => ({
  transport: definition.transport, settings: definition.settings, timeoutMs: definition.timeoutMs,
  target: serverTarget(definition), declaredTools: definition.declaredTools,
});

const sameContent = (server: ServerRecord, content: VersionContent) =>
  canonicalJson([server.transport, JSON.parse(server.settings_json), server.timeout_ms, JSON.parse(server.declared_tools_json)]) ===
  canonicalJson([content.transport, content.settings, content.timeoutMs, content.declaredTools]);

const toVersion = (version: VersionRecord): McpServerVersion => ({
  version: version.version, transport: version.transport, settings: JSON.parse(version.settings_json),
  timeoutMs: version.timeout_ms, target: version.target, declaredTools: JSON.parse(version.declared_tools_json),
  author: version.author, note: version.note, createdAt: iso(version.created_at), sourceRelease: version.source_release,
});

function toListing(listing: ListingRecord, accepted: ListingRecord | undefined): ToolListing {
  const tools = toolsOf(listing);
  return {
    id: listing.id, listedAt: iso(listing.listed_at), acceptedAt: listing.accepted_at === null ? null : iso(listing.accepted_at),
    target: listing.target, source: listing.source, tools,
    changes: diffTools(accepted === undefined ? [] : toolsOf(accepted), tools),
  };
}

function toolSummary(accepted: ListingRecord | undefined, declared: readonly DeclaredTool[]): McpServerRow['tools'] {
  if (accepted !== undefined) return { count: toolsOf(accepted).length, source: 'listed' };
  return declared.length > 0 ? { count: declared.length, source: 'declared' } : { count: 0, source: 'none' };
}

function underReview({ accepted, pending }: Listings): string[] {
  if (pending === undefined) return [];
  const { changed, removed } = toListing(pending, accepted).changes;
  return [...changed, ...removed].sort();
}

function validated<T>(read: () => T): T {
  try { return read(); }
  catch (error) {
    if (error instanceof ServerInvalid) throw new ApiFailure('INVALID_SERVER', undefined, error.fields);
    throw error;
  }
}

function listedTools(tools: readonly ListedToolInput[]): ToolDefinition[] {
  if (tools.length > MAX_LISTED_TOOLS) throw listingFailure('TOO_MANY_TOOLS');
  let definitions: ToolDefinition[];
  try {
    definitions = tools.map((tool) => toToolDefinition(tool));
  } catch (error) {
    if (error instanceof ServerInvalid) {
      throw new ApiFailure('PROVIDER_ERROR', undefined, error.fields.slice(0, 1).map(({ code }) => ({ field: 'listing', code })));
    }
    throw error;
  }
  if (new Set(definitions.map(({ name }) => name)).size < definitions.length) throw listingFailure('TOOL_NAME_DUPLICATE');
  return definitions.sort(byToolName);
}

/**
 * Creates the SQLite + vault-backed `McpServerStore`, enforcing owner access, write-only secret storage
 * with rollback compensation, target-bound secret confirmation, and tool-listing review history.
 */
export function createMcpServerStore(db: SQLite.Database, vault: McpVaultPort, deps: McpServerStoreDeps) {
  const { assertOwner, clock = Date.now, newId = randomUUID } = deps;
  const audit = deps.audit ?? createCustomizationAuditSink(db);
  const all = db.prepare<[], ServerRecord>(`${latest} ORDER BY s.name`);
  const byId = db.prepare<[string], ServerRecord>(`${latest} WHERE s.id = ?`);
  const byName = db.prepare<[string], ServerRecord>(`${latest} WHERE lower(s.name) = lower(?)`);
  const pageAfter = db.prepare<[number, string, number], ServerRecord>(
    `${latest} WHERE (s.archived_at IS NOT NULL) = ? AND s.name > ? ORDER BY s.name LIMIT ?`);
  const versionsOf = db.prepare<[string], VersionRecord>(`SELECT version, transport, settings_json, timeout_ms, target,
    declared_tools_json, author, note, created_at, source_release FROM mcp_server_versions WHERE server_id = ? ORDER BY version DESC`);
  const versionOf = db.prepare<[string, number], {
    id: string; name: string; origin: Origin; version: number; transport: Transport; settings_json: string; timeout_ms: number; target: string;
  }>(`SELECT s.id, s.name, s.origin, v.version, v.transport, v.settings_json, v.timeout_ms, v.target
    FROM mcp_servers s JOIN mcp_server_versions v ON v.server_id = s.id WHERE s.id = ? AND v.version = ?`);
  const byOwnerPlugin = db.prepare<[string], ServerRecord>(`${latest} WHERE s.owner_plugin_id = ? ORDER BY s.name`);
  const insertServer = db.prepare<[string, string, Origin, number]>(
    'INSERT INTO mcp_servers (id, name, origin, created_at) VALUES (?, ?, ?, ?)');
  const insertOwnedServer = db.prepare<[string, string, Origin, number, string]>(
    'INSERT INTO mcp_servers (id, name, origin, created_at, owner_plugin_id) VALUES (?, ?, ?, ?, ?)');
  const insertVersion = db.prepare<[string, number, Transport, string, number, string, string, Author, string | null, string | null, number]>(
    `INSERT INTO mcp_server_versions (server_id, version, transport, settings_json, timeout_ms, target, declared_tools_json,
      author, source_release, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const setArchivedAt = db.prepare<[number | null, string]>('UPDATE mcp_servers SET archived_at = ? WHERE id = ?');
  const deleteServer = db.prepare<[string]>('DELETE FROM mcp_servers WHERE id = ?');
  const secretsOfServer = db.prepare<[string], SecretRecord>(`${selectSecret} WHERE server_id = ?`);
  const secretNamed = db.prepare<[string, string], SecretRecord>(`${selectSecret} WHERE server_id = ? AND name = ?`);
  const upsertSecret = db.prepare<[string, string, string, string, number]>(`INSERT INTO mcp_server_secrets (server_id, name,
    vault_ref, confirmed_target, changed_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (server_id, name) DO UPDATE SET
    vault_ref = excluded.vault_ref, confirmed_target = excluded.confirmed_target, changed_at = excluded.changed_at`);
  const confirmTarget = db.prepare<[string, string, string]>(
    'UPDATE mcp_server_secrets SET confirmed_target = ? WHERE server_id = ? AND name = ?');
  const deleteSecretRow = db.prepare<[string, string]>('DELETE FROM mcp_server_secrets WHERE server_id = ? AND name = ?');
  const newestIn = db.prepare<[string, number], ListingRecord>(`${selectListing} WHERE server_id = ? AND listed_version >= ? ${newestFirst}`);
  const acceptedIn = db.prepare<[string, number], ListingRecord>(
    `${selectListing} WHERE server_id = ? AND listed_version >= ? AND accepted_at IS NOT NULL ${newestFirst}`);
  const acceptedBefore = db.prepare<[string, number], { found: number }>(
    'SELECT 1 AS found FROM mcp_tool_listings WHERE server_id = ? AND listed_version < ? AND accepted_at IS NOT NULL LIMIT 1');
  const listingOf = db.prepare<[string, string], ListingRecord>(`${selectListing} WHERE id = ? AND server_id = ?`);
  const insertListing = db.prepare<[string, string, number, string, ListingSource, string, number, number | null]>(`INSERT INTO
    mcp_tool_listings (id, server_id, listed_version, target, source, tools_json, listed_at, accepted_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  const markAccepted = db.prepare<[number, string]>('UPDATE mcp_tool_listings SET accepted_at = ? WHERE id = ?');

  function find(id: string): ServerRecord {
    const server = byId.get(id);
    if (!server) throw new ApiFailure('NOT_FOUND');
    return server;
  }
  function editable(id: string): ServerRecord {
    const server = find(id);
    if (server.origin === 'builtin') throw new ApiFailure('BUILT_IN_READ_ONLY');
    return server;
  }
  function directlyEditable(id: string): ServerRecord {
    const server = editable(id);
    if (server.owner_plugin_id !== null) throw new ApiFailure('PLUGIN_OWNED');
    return server;
  }

  const isNameTaken = (name: string) => byName.get(name) !== undefined || name === builtInServer.name;
  function assertNameFree(name: string): void {
    const holder = byName.get(name);
    if (holder) throw new ApiFailure('SERVER_NAME_TAKEN', undefined, undefined, holder.id);
    if (name === builtInServer.name) throw new ApiFailure('SERVER_NAME_TAKEN');
  }

  function appendVersion(id: string, version: number, content: VersionContent, { author, sourceRelease, note, at }: Provenance) {
    insertVersion.run(id, version, content.transport, JSON.stringify(content.settings), content.timeoutMs, content.target,
      JSON.stringify(content.declaredTools), author, sourceRelease, note, at);
  }

  function withVault<T>(write: (put: (key: string, value: string) => string) => T): T {
    const created: string[] = [];
    try {
      return db.transaction(() => write((key, value) => {
        const ref = vault.put(key, value);
        created.push(ref);
        return ref;
      })).immediate();
    } catch (error) {
      for (const ref of created) vault.delete(ref);
      throw error;
    }
  }

  function readSecret(server: { id: string; target: string }, row: SecretRecord | undefined): Secret {
    if (row === undefined) return { state: 'unset' };
    let value: string | null;
    try { value = vault.get<string>(row.vault_ref, binding(server.id, row.name)); }
    catch { return { state: 'unset' }; }
    if (value === null) return { state: 'unset' };
    return row.confirmed_target === server.target ? { state: 'set', row, value } : { state: 'unconfirmed', row };
  }

  const secretRows = (id: string) => new Map(secretsOfServer.all(id).map((row) => [row.name, row]));

  function secretsOf(server: ServerRecord): SecretStatus[] {
    const references = referencesOf(server);
    const rows = secretRows(server.id);
    return [...new Set([...references, ...rows.keys()])].sort().map((name): SecretStatus => {
      const secret = readSecret(server, rows.get(name));
      const referenced = references.includes(name);
      if (secret.state === 'unset') return { name, state: 'unset', referenced, confirmedTarget: null, changedAt: null };
      return {
        name, state: secret.state, referenced, confirmedTarget: secret.row.confirmed_target, changedAt: iso(secret.row.changed_at),
      };
    });
  }

  function listingsOf(server: ServerRecord): Listings {
    const newest = newestIn.get(server.id, server.run_start);
    return { accepted: acceptedIn.get(server.id, server.run_start), pending: newest?.accepted_at === null ? newest : undefined };
  }

  function needsListing(server: ServerRecord, listings: Listings): boolean {
    return server.transport === 'http' && listings.accepted === undefined &&
      acceptedBefore.get(server.id, server.run_start) !== undefined;
  }

  function rowOf(server: ServerRecord, listings: Listings, secrets: readonly SecretStatus[]): McpServerRow {
    const referenced = secrets.filter((secret) => secret.referenced);
    return {
      id: server.id, name: server.name, origin: server.origin, archived: server.archived_at !== null, latestVersion: server.version,
      transport: server.transport, target: server.target, tools: toolSummary(listings.accepted, JSON.parse(server.declared_tools_json)),
      secrets: { total: referenced.length, ready: referenced.filter((secret) => secret.state === 'set').length },
      reviewPending: listings.pending !== undefined, incomplete: referenced.some((secret) => secret.state !== 'set'),
      listingNeeded: needsListing(server, listings), updatedAt: iso(server.updated_at),
    };
  }

  function detailOf(server: ServerRecord): McpServerDetail {
    const listings = listingsOf(server);
    const secrets = secretsOf(server);
    const { accepted, pending } = listings;
    return {
      server: rowOf(server, listings, secrets), versions: versionsOf.all(server.id).map(toVersion), secrets,
      acceptedListing: accepted === undefined ? null : toListing(accepted, accepted),
      pendingListing: pending === undefined ? null : toListing(pending, accepted),
      references: { defaultLoadouts: server.loadouts },
    };
  }

  const previewOf = ({ definition, literalSecrets }: ImportedServer): ImportResult['servers'][number] => ({
    name: definition.name, transport: definition.transport, target: serverTarget(definition),
    references: secretReferences(definition.settings), literalSecrets,
    declaredTools: definition.declaredTools.map((tool) => tool.name), conflict: isNameTaken(definition.name),
  });

  function setArchived(requester: Requester, id: string, action: 'SERVER_ARCHIVED' | 'SERVER_RESTORED'): McpServerDetail {
    return runCapabilityOp('mcp', action === 'SERVER_ARCHIVED' ? 'archive' : 'restore', () => db.transaction(() => {
      assertOwner(requester);
      const server = directlyEditable(id);
      const archive = action === 'SERVER_ARCHIVED';
      if ((server.archived_at !== null) !== archive) {
        const at = clock();
        setArchivedAt.run(archive ? at : null, id);
        audit({ actor: requester.id, action, objectType: 'mcp_server', objectId: id }, at);
      }
      return detailOf(find(id));
    }).immediate(), id);
  }

  return {
    list(requester: Requester, query: { archived?: boolean; cursor?: string; limit?: number }): McpServerPage {
      assertOwner(requester);
      const limit = Math.min(query.limit ?? DEFAULT_MCP_SERVER_PAGE_LIMIT, MAX_MCP_SERVER_PAGE_LIMIT);
      const after = query.cursor === undefined ? '' : Buffer.from(query.cursor, 'base64url').toString('utf8');
      const rows = pageAfter.all(query.archived ? 1 : 0, after, limit + 1);
      const items = rows.slice(0, limit).map((server) => rowOf(server, listingsOf(server), secretsOf(server)));
      const last = items.at(-1);
      return { items, nextCursor: rows.length > limit && last ? Buffer.from(last.name).toString('base64url') : null };
    },

    detail(requester: Requester, id: string): McpServerDetail {
      assertOwner(requester);
      return detailOf(find(id));
    },

    create(requester: Requester, input: CreateServer): McpServerSaved {
      return runCapabilityOp('mcp', 'create', () => db.transaction(() => {
        assertOwner(requester);
        const definition = validated(() => validateServerDefinition(input));
        assertNameFree(definition.name);
        const id = newId();
        const at = clock();
        insertServer.run(id, definition.name, 'owner', at);
        appendVersion(id, 1, contentOf(definition), { author: 'owner', sourceRelease: null, note: input.note ?? null, at });
        audit({ actor: requester.id, action: 'SERVER_CREATED', objectType: 'mcp_server', objectId: id, version: 1 }, at);
        return { detail: detailOf(find(id)), version: 1, created: true };
      }).immediate());
    },

    addVersion(requester: Requester, id: string, input: AddServerVersion): McpServerSaved {
      return runCapabilityOp('mcp', 'add_version', () => db.transaction(() => {
        assertOwner(requester);
        const server = directlyEditable(id);
        if (input.baseVersion !== server.version) throw new ApiFailure('SERVER_CHANGED');
        const content = contentOf(validated(() => validateServerDefinition({ ...input, name: server.name })));
        if (sameContent(server, content)) return { detail: detailOf(server), version: server.version, created: false };
        const version = server.version + 1;
        const at = clock();
        appendVersion(id, version, content, { author: 'owner', sourceRelease: null, note: input.note ?? null, at });
        audit({ actor: requester.id, action: 'SERVER_VERSION_ADDED', objectType: 'mcp_server', objectId: id, version }, at);
        return { detail: detailOf(find(id)), version, created: true };
      }).immediate(), id);
    },

    archive: (requester: Requester, id: string) => setArchived(requester, id, 'SERVER_ARCHIVED'),
    restore: (requester: Requester, id: string) => setArchived(requester, id, 'SERVER_RESTORED'),

    remove(requester: Requester, id: string): void {
      runCapabilityOp('mcp', 'remove', () => {
        const refs = db.transaction(() => {
          assertOwner(requester);
          const server = directlyEditable(id);
          if (server.loadouts > 0) throw new ApiFailure('SERVER_IN_USE');
          const stored = secretsOfServer.all(id).map((secret) => secret.vault_ref);
          deleteServer.run(id);
          audit({ actor: requester.id, action: 'SERVER_DELETED', objectType: 'mcp_server', objectId: id }, clock());
          return stored;
        }).immediate();
        for (const ref of refs) vault.delete(ref);
      }, id);
    },

    importServers(requester: Requester, input: ImportServers): ImportResult {
      if (input.dryRun) {
        assertOwner(requester);
        return { servers: validated(() => parseImport(input.json, input.keepPlain)).map(previewOf), created: [] };
      }
      return withVault((put) => {
        assertOwner(requester);
        const imported = validated(() => parseImport(input.json, input.keepPlain));
        for (const { definition } of imported) assertNameFree(definition.name);
        const servers = imported.map(previewOf);
        const at = clock();
        const created = imported.map(({ definition, secretValues }) => {
          const id = newId();
          const content = contentOf(definition);
          insertServer.run(id, definition.name, 'owner', at);
          appendVersion(id, 1, content, { author: 'owner', sourceRelease: null, note: null, at });
          for (const [name, value] of Object.entries(secretValues)) {
            upsertSecret.run(id, name, put(binding(id, name), value), content.target, at);
          }
          audit({ actor: requester.id, action: 'SERVER_IMPORTED', objectType: 'mcp_server', objectId: id, version: 1 }, at);
          return id;
        });
        return { servers, created };
      });
    },

    setSecret(requester: Requester, id: string, name: string, value: string): void {
      const replaced = withVault((put) => {
        assertOwner(requester);
        const server = editable(id);
        if (!referencesOf(server).includes(name)) {
          throw new ApiFailure('INVALID_SERVER', undefined, [{ field: 'name', code: 'SECRET_NOT_REFERENCED' }]);
        }
        if (!isStorableText(value) || SECRET_CONTROL_CHARACTER_PATTERN.test(value)) {
          throw new ApiFailure('INVALID_SERVER', undefined, [{ field: 'value', code: 'TEXT_INVALID' }]);
        }
        if (headerReferencesOf(server).includes(name) && !headerValuePattern.test(value)) {
          throw new ApiFailure('INVALID_SERVER', undefined, [{ field: 'value', code: 'HEADER_INVALID' }]);
        }
        const previous = secretNamed.get(id, name);
        const at = clock();
        upsertSecret.run(id, name, put(binding(id, name), value), server.target, at);
        audit({ actor: requester.id, action: 'SECRET_SET', objectType: 'mcp_server', objectId: id, version: server.version }, at);
        return previous?.vault_ref;
      });
      if (replaced !== undefined) vault.delete(replaced);
    },

    deleteSecret(requester: Requester, id: string, name: string): void {
      const ref = db.transaction(() => {
        assertOwner(requester);
        editable(id);
        const secret = secretNamed.get(id, name);
        if (!secret) throw new ApiFailure('NOT_FOUND');
        deleteSecretRow.run(id, name);
        audit({ actor: requester.id, action: 'SECRET_DELETED', objectType: 'mcp_server', objectId: id }, clock());
        return secret.vault_ref;
      }).immediate();
      vault.delete(ref);
    },

    confirmSecret(requester: Requester, id: string, name: string): void {
      db.transaction(() => {
        assertOwner(requester);
        const server = editable(id);
        const secret = secretNamed.get(id, name);
        if (!secret) throw new ApiFailure('NOT_FOUND');
        if (secret.confirmed_target === server.target) return;
        confirmTarget.run(server.target, id, name);
        audit({
          actor: requester.id, action: 'SECRET_CONFIRMED', objectType: 'mcp_server', objectId: id, version: server.version,
        }, clock());
      }).immediate();
    },

    listingEndpoint(requester: Requester, id: string): {
      url: string; headers: Record<string, string>; timeoutMs: number; version: number;
    } {
      assertOwner(requester);
      const server = find(id);
      if (server.transport !== 'http') {
        throw new ApiFailure('CAPABILITY_UNAVAILABLE', undefined, [{ field: 'transport', code: 'LISTING_UNSUPPORTED' }]);
      }
      const { url, headers }: RemoteSettings = JSON.parse(server.settings_json);
      const rows = secretRows(id);
      const notReady = new Map<string, string>();
      const resolved = Object.entries(headers).map(([key, text]) => [key, text.replace(SECRET_REFERENCE_PATTERN, (_, name: string) => {
        const secret = readSecret(server, rows.get(name));
        if (secret.state === 'set') return secret.value;
        notReady.set(name, secret.state.toUpperCase());
        return '';
      })] as const);
      if (notReady.size > 0) {
        throw new ApiFailure('SECRET_NOT_READY', undefined, [...notReady].map(([field, code]) => ({ field, code })));
      }
      const invalid = resolved.filter(([, value]) => !headerValuePattern.test(value));
      if (invalid.length > 0) {
        throw new ApiFailure('INVALID_SERVER', undefined, invalid.map(([key]) => ({ field: `headers.${key}`, code: 'HEADER_INVALID' })));
      }
      return { url, headers: Object.fromEntries(resolved), timeoutMs: server.timeout_ms, version: server.version };
    },

    recordListing(requester: Requester, id: string, tools: readonly ListedToolInput[], source: ListingSource = 'listed',
      listedVersion?: number): ToolListing {
      return db.transaction(() => {
        assertOwner(requester);
        const server = editable(id);
        if (listedVersion !== undefined && listedVersion < server.run_start) throw new ApiFailure('SERVER_CHANGED');
        const listed = listedTools(tools);
        const { accepted, pending } = listingsOf(server);
        const unchanged = accepted !== undefined && canonicalJson(toolsOf(accepted)) === canonicalJson(listed);
        if (unchanged && pending === undefined) return toListing(accepted, accepted);
        const at = clock();
        const listing: ListingRecord = {
          id: newId(), listed_version: server.version, target: server.target, source, tools_json: JSON.stringify(listed),
          listed_at: at, accepted_at: unchanged ? at : null,
        };
        insertListing.run(listing.id, id, listing.listed_version, listing.target, source, listing.tools_json, at, listing.accepted_at);
        audit({
          actor: requester.id, action: 'LISTING_RECORDED', objectType: 'mcp_server', objectId: id, version: server.version,
        }, at);
        return toListing(listing, unchanged ? listing : accepted);
      }).immediate();
    },

    acceptListing(requester: Requester, id: string, listingId: string): McpServerDetail {
      return db.transaction(() => {
        assertOwner(requester);
        const server = editable(id);
        const listing = listingOf.get(listingId, id);
        if (!listing) throw new ApiFailure('NOT_FOUND');
        if (newestIn.get(id, server.run_start)?.id !== listing.id) throw new ApiFailure('LISTING_SUPERSEDED');
        if (listing.accepted_at === null) {
          const at = clock();
          markAccepted.run(at, listing.id);
          audit({
            actor: requester.id, action: 'LISTING_ACCEPTED', objectType: 'mcp_server', objectId: id, version: listing.listed_version,
          }, at);
        }
        return detailOf(find(id));
      }).immediate();
    },

    seedBuiltIn(release: string): void {
      db.transaction(() => {
        const existing = byName.get(builtInServer.name);
        if (existing?.origin === 'owner') {
          logEvent('warn', 'BUILT_IN_SERVER_NAME_IN_USE');
          return;
        }
        if (existing && sameContent(existing, builtInContent)) return;
        const at = clock();
        const id = existing?.id ?? newId();
        const version = (existing?.version ?? 0) + 1;
        if (!existing) insertServer.run(id, builtInServer.name, 'builtin', at);
        appendVersion(id, version, builtInContent, { author: 'release', sourceRelease: release, note: null, at });
        audit({ actor: 'release', action: 'BUILT_IN_SEEDED', objectType: 'mcp_server', objectId: id, version }, at);
      }).immediate();
    },

    syncOwnedServersInTx(
      pluginId: string, pluginName: string, imported: readonly ImportedServer[], actor: string, at: number,
      put: (key: string, value: string) => string, pluginArchivedAt: number | null = null,
    ): string[] {
      const owned = byOwnerPlugin.all(pluginId);
      const ownedByLower = new Map(owned.map((s) => [s.name.toLowerCase(), s]));
      const keepIds = new Set<string>();
      const staleVaultRefs: string[] = [];

      for (const { definition, secretValues } of imported) {
        const prefixedName = definition.name.startsWith(`${pluginName}-`) ? definition.name : `${pluginName}-${definition.name}`;
        if (prefixedName.length > MAX_MCP_SERVER_NAME_LENGTH) {
          throw new ApiFailure('INVALID_PLUGIN', undefined, [{ field: `mcp.json:${definition.name}`, code: 'NAME_INVALID' }]);
        }
        const existingOwned = ownedByLower.get(prefixedName.toLowerCase());
        const content = contentOf({ ...definition, name: prefixedName });
        if (existingOwned) {
          keepIds.add(existingOwned.id);
          if (pluginArchivedAt === null && existingOwned.archived_at !== null) setArchivedAt.run(null, existingOwned.id);
          if (pluginArchivedAt !== null && existingOwned.archived_at === null) setArchivedAt.run(pluginArchivedAt, existingOwned.id);
          if (!sameContent(existingOwned, content)) {
            const nextVer = existingOwned.version + 1;
            appendVersion(existingOwned.id, nextVer, content, { author: 'owner', sourceRelease: null, note: null, at });
            audit({
              actor, action: 'SERVER_VERSION_ADDED', objectType: 'mcp_server', objectId: existingOwned.id, version: nextVer,
            }, at);
          }
          const currentSecrets = secretRows(existingOwned.id);
          for (const [secName, secVal] of Object.entries(secretValues)) {
            if (!currentSecrets.has(secName)) {
              upsertSecret.run(existingOwned.id, secName, put(binding(existingOwned.id, secName), secVal), content.target, at);
            }
          }
        } else {
          assertNameFree(prefixedName);
          const id = newId();
          keepIds.add(id);
          insertOwnedServer.run(id, prefixedName, 'owner', at, pluginId);
          if (pluginArchivedAt !== null) setArchivedAt.run(pluginArchivedAt, id);
          appendVersion(id, 1, content, { author: 'owner', sourceRelease: null, note: null, at });
          for (const [secName, secVal] of Object.entries(secretValues)) {
            upsertSecret.run(id, secName, put(binding(id, secName), secVal), content.target, at);
          }
          audit({ actor, action: 'SERVER_IMPORTED', objectType: 'mcp_server', objectId: id, version: 1 }, at);
        }
      }

      for (const prev of owned) {
        if (keepIds.has(prev.id)) continue;
        if (prev.loadouts > 0) {
          if (prev.archived_at === null) setArchivedAt.run(at, prev.id);
        } else {
          for (const secret of secretsOfServer.all(prev.id)) staleVaultRefs.push(secret.vault_ref);
          deleteServer.run(prev.id);
          audit({ actor, action: 'SERVER_DELETED', objectType: 'mcp_server', objectId: prev.id }, at);
        }
      }
      return staleVaultRefs;
    },

    setOwnedServersArchivedInTx(
      pluginId: string, archivedAt: number | null, actor: string, at: number, activeNames?: ReadonlySet<string>,
    ): void {
      const action = archivedAt === null ? 'SERVER_RESTORED' : 'SERVER_ARCHIVED';
      for (const server of byOwnerPlugin.all(pluginId)) {
        if (archivedAt === null && activeNames && !activeNames.has(server.name.toLowerCase())) continue;
        if ((server.archived_at !== null) !== (archivedAt !== null)) {
          setArchivedAt.run(archivedAt, server.id);
          audit({ actor, action, objectType: 'mcp_server', objectId: server.id }, at);
        }
      }
    },

    listOwnedServerDetails(pluginId: string, activeNames?: ReadonlySet<string>): McpServerDetail[] {
      return byOwnerPlugin.all(pluginId)
        .filter((server) => !activeNames || activeNames.has(server.name.toLowerCase()))
        .map((server) => detailOf(server));
    },

    ownedServerLoadoutCount(pluginId: string): number {
      return byOwnerPlugin.all(pluginId).reduce((sum, server) => sum + server.loadouts, 0);
    },

    collectOwnedServerVaultRefs(pluginId: string): string[] {
      return byOwnerPlugin.all(pluginId).flatMap((server) => secretsOfServer.all(server.id).map((s) => s.vault_ref));
    },

    snapshot(): ServerSnapshot[] {
      return all.all().map((server): ServerSnapshot => {
        const listings = listingsOf(server);
        const secrets = secretsOf(server).filter((secret) => secret.referenced).map(({ name, state }) => ({ name, state }));
        return {
          id: server.id, name: server.name, origin: server.origin, archived: server.archived_at !== null, transport: server.transport,
          target: server.target, latestVersion: server.version, declaredTools: JSON.parse(server.declared_tools_json),
          acceptedTools: listings.accepted === undefined ? null : toolsOf(listings.accepted), secrets,
          incomplete: secrets.some((secret) => secret.state !== 'set'),
          listingNeeded: needsListing(server, listings),
          toolsUnderReview: underReview(listings),
        };
      });
    },

    gatewayServerVersion(serverId: string, version: number): GatewayServerVersion | null {
      const row = versionOf.get(serverId, version);
      if (!row) return null;
      const base: GatewayServerVersion = {
        serverId: row.id, serverName: row.name, version: row.version, transport: row.transport,
        target: row.target, timeoutMs: row.timeout_ms, secretValues: [], secretProblem: null,
      };
      if (row.transport !== 'http') return base;

      const settings = JSON.parse(row.settings_json) as RemoteSettings;
      const rows = secretRows(row.id);
      const refs = secretReferences(settings);
      let firstUnconfirmed: string | null = null;
      const resolvedByName = new Map<string, string>();

      for (const name of refs) {
        const secret = readSecret({ id: row.id, target: row.target }, rows.get(name));
        if (secret.state === 'unset') {
          return { ...base, url: settings.url, secretProblem: { code: 'SECRET_UNSET', secretName: name } };
        }
        if (secret.state === 'unconfirmed') firstUnconfirmed ??= name;
        else resolvedByName.set(name, secret.value);
      }

      if (firstUnconfirmed !== null) {
        return { ...base, url: settings.url, secretProblem: { code: 'SECRET_UNCONFIRMED', secretName: firstUnconfirmed } };
      }

      const resolved = Object.entries(settings.headers).map(([key, text]) => [
        key, text.replace(SECRET_REFERENCE_PATTERN, (_, name: string) => resolvedByName.get(name)!),
      ] as const);
      const invalid = resolved.filter(([, value]) => !headerValuePattern.test(value));
      if (invalid.length > 0) {
        throw new ApiFailure('INVALID_SERVER', undefined, invalid.map(([key]) => ({ field: `headers.${key}`, code: 'HEADER_INVALID' })));
      }
      const headers = Object.fromEntries(resolved);
      const secretValues = [...new Set([...resolvedByName.values()].filter((v) => v.length > 0))];
      return { ...base, url: settings.url, headers, secretValues, secretProblem: null };
    },

    recordGatewayListing(serverId: string, version: number, tools: readonly ListedToolInput[]): GatewayListingResult | null {
      return db.transaction(() => {
        const row = versionOf.get(serverId, version);
        if (!row || row.origin === 'builtin') return null;
        const server = byId.get(serverId)!;
        const listed = listedTools(tools);
        const { accepted, pending } = listingsOf(server);
        const baseline = version >= server.run_start ? accepted : undefined;
        const diff = diffTools(baseline === undefined ? [] : toolsOf(baseline), listed);
        const unchanged = baseline !== undefined && canonicalJson(toolsOf(baseline)) === canonicalJson(listed);
        if (unchanged && pending === undefined) return { listing: toListing(baseline, baseline), diff };
        const at = clock();
        const listing: ListingRecord = {
          id: newId(), listed_version: version, target: row.target, source: 'listed',
          tools_json: JSON.stringify(listed), listed_at: at, accepted_at: unchanged ? at : null,
        };
        insertListing.run(listing.id, serverId, listing.listed_version, listing.target, listing.source, listing.tools_json, at,
          listing.accepted_at);
        audit({ actor: 'gateway', action: 'LISTING_RECORDED', objectType: 'mcp_server', objectId: serverId, version }, at);
        return { listing: toListing(listing, unchanged ? listing : baseline), diff };
      }).immediate();
    },
  };
}

/** Public store contract produced by {@link createMcpServerStore}. */
export type McpServerStore = ReturnType<typeof createMcpServerStore>;
