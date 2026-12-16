import { randomUUID } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import type {
  AddServerVersion, CreateServer, ImportResult, ImportServers, McpServerDetail, McpServerPage, McpServerRow, McpServerSaved,
  McpServerVersion, SecretStatus, ToolListing,
} from '../../shared/api/capability-schemas.js';
import type { Requester } from '../http/portal-modules.js';
import { ApiFailure } from '../http/problems.js';
import type { CredentialVault } from '../slices/identity/credentials.js';
import { assertInstanceOwner } from '../slices/settings/owner.js';
import { recordAudit, runCapabilityOp } from './audit.js';
import { builtInServer } from './builtins.js';
import {
  headerValuePattern, isStorableText, parseImport, secretReferences, ServerInvalid, serverTarget, timeoutBounds,
  validateServerDefinition, type DeclaredTool, type ImportedServer, type LocalSettings, type RemoteSettings, type ServerDefinition,
  type Transport,
} from './mcp-format.js';
import { canonicalJson, diffTools, toToolDefinition, type ListedToolInput, type ToolDefinition } from './tool-definitions.js';
import { logEvent } from '../telemetry/logger.js';

type Origin = 'builtin' | 'owner';
type Author = 'release' | 'owner';
type ListingSource = 'listed' | 'runner';
type SecretState = 'set' | 'unset' | 'unconfirmed';
interface ServerRecord {
  id: string;
  name: string;
  origin: Origin;
  owner_plugin_id: string | null;
  archived_at: number | null;
  version: number;
  transport: Transport;
  settings_json: string;
  timeout_ms: number;
  target: string;
  declared_tools_json: string;
  updated_at: number;
  run_start: number;
  loadouts: number;
}
interface VersionRecord {
  version: number;
  transport: Transport;
  settings_json: string;
  timeout_ms: number;
  target: string;
  declared_tools_json: string;
  author: Author;
  note: string | null;
  created_at: number;
  source_release: string | null;
}
interface SecretRecord { name: string; vault_ref: string; confirmed_target: string; changed_at: number }
interface ListingRecord {
  id: string;
  listed_version: number;
  target: string;
  source: ListingSource;
  tools_json: string;
  listed_at: number;
  accepted_at: number | null;
}
interface Listings { accepted: ListingRecord | undefined; pending: ListingRecord | undefined }
interface VersionContent {
  transport: Transport;
  settings: LocalSettings | RemoteSettings | Record<string, never>;
  timeoutMs: number;
  target: string;
  declaredTools: readonly DeclaredTool[];
}
interface Provenance { author: Author; sourceRelease: string | null; note: string | null; at: number }
type Secret = { state: 'unset' } | { state: 'unconfirmed'; row: SecretRecord } | { state: 'set'; row: SecretRecord; value: string };

export interface GatewayServerVersion {
  serverId: string;
  serverName: string;
  version: number;
  transport: Transport;
  target: string;
  timeoutMs: number;
  url?: string;
  headers?: Record<string, string>;
  secretValues: string[];
  secretProblem: null | { code: 'SECRET_UNSET' | 'SECRET_UNCONFIRMED'; secretName: string };
}

export interface GatewayListingResult {
  listing: ToolListing;
  diff: { added: string[]; removed: string[]; changed: string[] };
}

export interface ServerSnapshot {
  id: string;
  name: string;
  origin: Origin;
  archived: boolean;
  transport: Transport;
  target: string;
  latestVersion: number;
  declaredTools: DeclaredTool[];
  acceptedTools: ToolDefinition[] | null;
  secrets: { name: string; state: SecretState }[];
  // A secret the latest version references isn't set.
  incomplete: boolean;
  // An http server whose latest run has no accepted listing, although an earlier version had one: its target changed.
  listingNeeded: boolean;
  // The tools the pending listing changes or removes.
  toolsUnderReview: string[];
}

// Each server joined to its latest version, with the number of default loadouts (requester and role) that use it, and the first
// version of its run: the latest consecutive versions that share the latest version's target. Listings count only within the run,
// so a version that changes the target starts with none, even when it returns to an earlier target.
const latest = `SELECT s.id, s.name, s.origin, s.owner_plugin_id, s.archived_at, v.version, v.transport, v.settings_json, v.timeout_ms, v.target,
    v.declared_tools_json, v.created_at AS updated_at,
    (SELECT coalesce(max(o.version), 0) + 1 FROM mcp_server_versions o WHERE o.server_id = s.id AND o.target <> v.target) AS run_start,
    (SELECT count(*) FROM (SELECT DISTINCT d.user_id, d.role FROM default_loadout_tools d WHERE d.server_id = s.id)) AS loadouts
  FROM mcp_servers s JOIN mcp_server_versions v ON v.server_id = s.id
    AND v.version = (SELECT max(version) FROM mcp_server_versions WHERE server_id = s.id)`;
const selectListing = 'SELECT id, listed_version, target, source, tools_json, listed_at, accepted_at FROM mcp_tool_listings';
// Listings are ordered by insertion. `listed_at` is wall-clock time, which can step backwards, so it's only shown.
const newestFirst = 'ORDER BY rowid DESC LIMIT 1';
const selectSecret = 'SELECT name, vault_ref, confirmed_target, changed_at FROM mcp_server_secrets';

const builtInContent: VersionContent = {
  transport: 'builtin', settings: {}, timeoutMs: timeoutBounds.default, target: `builtin:${builtInServer.name}`,
  declaredTools: builtInServer.declaredTools,
};
const maxListedTools = 500;
// A secret value can't hold a C0 control other than tab, LF and CR, or DEL. Line breaks are allowed, so a PEM key fits.
const controlCharacter = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const reference = /\$\{([A-Z_][A-Z0-9_]*)\}/g;

const iso = (ms: number) => new Date(ms).toISOString();
const binding = (serverId: string, name: string) => `mcp-secret:${serverId}:${name}`;
const byToolName = (a: ToolDefinition, b: ToolDefinition) => Number(a.name > b.name) - Number(a.name < b.name);
const toolsOf = (listing: ListingRecord): ToolDefinition[] => JSON.parse(listing.tools_json);
// The built-in's settings are `{}`, which `secretReferences` can't read.
const referencesOf = (server: ServerRecord): string[] =>
  server.transport === 'builtin' ? [] : secretReferences(JSON.parse(server.settings_json));
// Only a remote server has headers, and it references secrets nowhere else.
function headerReferencesOf(server: ServerRecord): string[] {
  const settings: LocalSettings | RemoteSettings = JSON.parse(server.settings_json);
  return 'url' in settings ? secretReferences(settings) : [];
}
const listingFailure = (code: string) => new ApiFailure('PROVIDER_ERROR', undefined, [{ field: 'listing', code }]);

const contentOf = (definition: ServerDefinition): VersionContent => ({
  transport: definition.transport, settings: definition.settings, timeoutMs: definition.timeoutMs, target: serverTarget(definition),
  declaredTools: definition.declaredTools,
});

// Compares canonical JSON, so writing the same definition with its keys in another order adds no version.
const sameContent = (server: ServerRecord, content: VersionContent) =>
  canonicalJson([server.transport, JSON.parse(server.settings_json), server.timeout_ms, JSON.parse(server.declared_tools_json)]) ===
  canonicalJson([content.transport, content.settings, content.timeoutMs, content.declaredTools]);

const toVersion = (version: VersionRecord): McpServerVersion => ({
  version: version.version, transport: version.transport, settings: JSON.parse(version.settings_json), timeoutMs: version.timeout_ms,
  target: version.target, declaredTools: JSON.parse(version.declared_tools_json), author: version.author, note: version.note,
  createdAt: iso(version.created_at), sourceRelease: version.source_release,
});

// A listing's changes compare it with the accepted listing, so the accepted listing itself has none.
function toListing(listing: ListingRecord, accepted: ListingRecord | undefined): ToolListing {
  const tools = toolsOf(listing);
  return {
    id: listing.id, listedAt: iso(listing.listed_at), acceptedAt: listing.accepted_at === null ? null : iso(listing.accepted_at),
    target: listing.target, source: listing.source, tools, changes: diffTools(accepted === undefined ? [] : toolsOf(accepted), tools),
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
  try {
    return read();
  } catch (error) {
    if (error instanceof ServerInvalid) throw new ApiFailure('INVALID_SERVER', undefined, error.fields);
    throw error;
  }
}

// A listing is untrusted and reviewed whole, so one invalid tool, or two tools with one name, refuses all of it. The tools are
// kept in name order, so the same tools listed in another order are the same listing.
function listedTools(tools: readonly ListedToolInput[]): ToolDefinition[] {
  if (tools.length > maxListedTools) throw listingFailure('TOO_MANY_TOOLS');
  let definitions: ToolDefinition[];
  try {
    definitions = tools.map((tool) => toToolDefinition(tool));
  } catch (error) {
    // The listing as a whole is the field, and the tool's first problem is the code.
    if (error instanceof ServerInvalid) {
      throw new ApiFailure('PROVIDER_ERROR', undefined, error.fields.slice(0, 1).map(({ code }) => ({ field: 'listing', code })));
    }
    throw error;
  }
  if (new Set(definitions.map(({ name }) => name)).size < definitions.length) throw listingFailure('TOOL_NAME_DUPLICATE');
  return definitions.sort(byToolName);
}

export function createMcpServerStore(db: SQLite.Database, vault: CredentialVault,
  deps: { clock?: () => number; newId?: () => string } = {}) {
  const { clock = Date.now, newId = randomUUID } = deps;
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
  const insertVersion = db.prepare<[string, number, Transport, string, number, string, string, Author, string | null, string | null,
    number]>(`INSERT INTO mcp_server_versions (server_id, version, transport, settings_json, timeout_ms, target, declared_tools_json,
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

  // The built-in's name is reserved even before it's seeded, so a release can always install it.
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

  // Runs `write` in one transaction. The vault is another database, so the entries `write` puts there are deleted again if the
  // transaction fails.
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

  // A secret is set only when its vault entry exists and it's confirmed for the latest target. An entry missing from the vault,
  // for example after restoring a mismatched backup, leaves it unset, and so does one the vault can't decrypt: a read fails closed,
  // and every other secret still reads.
  function readSecret(server: { id: string; target: string }, row: SecretRecord | undefined): Secret {
    if (row === undefined) return { state: 'unset' };
    let value: string | null;
    try {
      value = vault.get<string>(row.vault_ref, binding(server.id, row.name));
    } catch {
      return { state: 'unset' };
    }
    if (value === null) return { state: 'unset' };
    return row.confirmed_target === server.target ? { state: 'set', row, value } : { state: 'unconfirmed', row };
  }

  const secretRows = (id: string) => new Map(secretsOfServer.all(id).map((row) => [row.name, row]));

  // Every secret the latest version references, and every stored secret it no longer references, by name.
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

  // The pending listing is the run's newest listing while it isn't accepted, which makes it newer than the run's accepted one.
  function listingsOf(server: ServerRecord): Listings {
    const newest = newestIn.get(server.id, server.run_start);
    return { accepted: acceptedIn.get(server.id, server.run_start), pending: newest?.accepted_at === null ? newest : undefined };
  }

  // An http server whose latest run has no accepted listing, although an earlier run had one, moved to a new target: its tools need
  // listing and accepting again. A server that was never listed, such as one whose tools are declared, needs none.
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
      server: rowOf(server, listings, secrets),
      versions: versionsOf.all(server.id).map(toVersion),
      secrets,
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
      assertInstanceOwner(db, requester);
      const server = directlyEditable(id);
      const archive = action === 'SERVER_ARCHIVED';
      if ((server.archived_at !== null) !== archive) {
        const at = clock();
        setArchivedAt.run(archive ? at : null, id);
        recordAudit(db, { actor: requester.id, action, objectType: 'mcp_server', objectId: id }, at);
      }
      return detailOf(find(id));
    }).immediate(), id);
  }

  return {
    list(requester: Requester, query: { archived?: boolean; cursor?: string; limit?: number }): McpServerPage {
      assertInstanceOwner(db, requester);
      const limit = Math.min(query.limit ?? 50, 100);
      const after = query.cursor === undefined ? '' : Buffer.from(query.cursor, 'base64url').toString('utf8');
      const rows = pageAfter.all(query.archived ? 1 : 0, after, limit + 1);
      const items = rows.slice(0, limit).map((server) => rowOf(server, listingsOf(server), secretsOf(server)));
      const last = items.at(-1);
      return { items, nextCursor: rows.length > limit && last ? Buffer.from(last.name).toString('base64url') : null };
    },

    detail(requester: Requester, id: string): McpServerDetail {
      assertInstanceOwner(db, requester);
      return detailOf(find(id));
    },

    create(requester: Requester, input: CreateServer): McpServerSaved {
      return runCapabilityOp('mcp', 'create', () => db.transaction(() => {
        assertInstanceOwner(db, requester);
        const definition = validated(() => validateServerDefinition(input));
        assertNameFree(definition.name);
        const id = newId();
        const at = clock();
        insertServer.run(id, definition.name, 'owner', at);
        appendVersion(id, 1, contentOf(definition), { author: 'owner', sourceRelease: null, note: input.note ?? null, at });
        recordAudit(db, { actor: requester.id, action: 'SERVER_CREATED', objectType: 'mcp_server', objectId: id, version: 1 }, at);
        return { detail: detailOf(find(id)), version: 1, created: true };
      }).immediate());
    },

    addVersion(requester: Requester, id: string, input: AddServerVersion): McpServerSaved {
      return runCapabilityOp('mcp', 'add_version', () => db.transaction(() => {
        assertInstanceOwner(db, requester);
        const server = directlyEditable(id);
        if (input.baseVersion !== server.version) throw new ApiFailure('SERVER_CHANGED');
        const content = contentOf(validated(() => validateServerDefinition({ ...input, name: server.name })));
        if (sameContent(server, content)) return { detail: detailOf(server), version: server.version, created: false };
        const version = server.version + 1;
        const at = clock();
        appendVersion(id, version, content, { author: 'owner', sourceRelease: null, note: input.note ?? null, at });
        recordAudit(db, { actor: requester.id, action: 'SERVER_VERSION_ADDED', objectType: 'mcp_server', objectId: id, version }, at);
        return { detail: detailOf(find(id)), version, created: true };
      }).immediate(), id);
    },

    archive: (requester: Requester, id: string) => setArchived(requester, id, 'SERVER_ARCHIVED'),
    restore: (requester: Requester, id: string) => setArchived(requester, id, 'SERVER_RESTORED'),

    remove(requester: Requester, id: string): void {
      runCapabilityOp('mcp', 'remove', () => {
        const refs = db.transaction(() => {
          assertInstanceOwner(db, requester);
          const server = directlyEditable(id);
          if (server.loadouts > 0) throw new ApiFailure('SERVER_IN_USE');
          const stored = secretsOfServer.all(id).map((secret) => secret.vault_ref);
          deleteServer.run(id);
          recordAudit(db, { actor: requester.id, action: 'SERVER_DELETED', objectType: 'mcp_server', objectId: id }, clock());
          return stored;
        }).immediate();
        for (const ref of refs) vault.delete(ref);
      }, id);
    },

    // A dry run only previews. A real import creates every server or none, and gives no server a secret it didn't hold.
    importServers(requester: Requester, input: ImportServers): ImportResult {
      if (input.dryRun) {
        assertInstanceOwner(db, requester);
        return { servers: validated(() => parseImport(input.json, input.keepPlain)).map(previewOf), created: [] };
      }
      return withVault((put) => {
        assertInstanceOwner(db, requester);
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
          recordAudit(db, { actor: requester.id, action: 'SERVER_IMPORTED', objectType: 'mcp_server', objectId: id, version: 1 }, at);
          return id;
        });
        return { servers, created };
      });
    },

    setSecret(requester: Requester, id: string, name: string, value: string): void {
      const replaced = withVault((put) => {
        assertInstanceOwner(db, requester);
        const server = editable(id);
        if (!referencesOf(server).includes(name)) {
          throw new ApiFailure('INVALID_SERVER', undefined, [{ field: 'name', code: 'SECRET_NOT_REFERENCED' }]);
        }
        if (!isStorableText(value) || controlCharacter.test(value)) {
          throw new ApiFailure('INVALID_SERVER', undefined, [{ field: 'value', code: 'TEXT_INVALID' }]);
        }
        // A secret the latest version sends in a header must fit in one: a single line of Latin-1.
        if (headerReferencesOf(server).includes(name) && !headerValuePattern.test(value)) {
          throw new ApiFailure('INVALID_SERVER', undefined, [{ field: 'value', code: 'HEADER_INVALID' }]);
        }
        const previous = secretNamed.get(id, name);
        const at = clock();
        upsertSecret.run(id, name, put(binding(id, name), value), server.target, at);
        recordAudit(db, { actor: requester.id, action: 'SECRET_SET', objectType: 'mcp_server', objectId: id, version: server.version }, at);
        return previous?.vault_ref;
      });
      // The old value leaves the vault only once the new one is committed.
      if (replaced !== undefined) vault.delete(replaced);
    },

    deleteSecret(requester: Requester, id: string, name: string): void {
      const ref = db.transaction(() => {
        assertInstanceOwner(db, requester);
        editable(id);
        const secret = secretNamed.get(id, name);
        if (!secret) throw new ApiFailure('NOT_FOUND');
        deleteSecretRow.run(id, name);
        recordAudit(db, { actor: requester.id, action: 'SECRET_DELETED', objectType: 'mcp_server', objectId: id }, clock());
        return secret.vault_ref;
      }).immediate();
      vault.delete(ref);
    },

    confirmSecret(requester: Requester, id: string, name: string): void {
      db.transaction(() => {
        assertInstanceOwner(db, requester);
        const server = editable(id);
        const secret = secretNamed.get(id, name);
        if (!secret) throw new ApiFailure('NOT_FOUND');
        if (secret.confirmed_target === server.target) return;
        confirmTarget.run(server.target, id, name);
        recordAudit(db, {
          actor: requester.id, action: 'SECRET_CONFIRMED', objectType: 'mcp_server', objectId: id, version: server.version,
        }, clock());
      }).immediate();
    },

    // The only place a secret value leaves the vault inside the factory: the headers of its own tool listing. `version` is the latest
    // version, which the endpoint is read from.
    listingEndpoint(requester: Requester, id: string): {
      url: string; headers: Record<string, string>; timeoutMs: number; version: number;
    } {
      assertInstanceOwner(db, requester);
      const server = find(id);
      if (server.transport !== 'http') {
        throw new ApiFailure('CAPABILITY_UNAVAILABLE', undefined, [{ field: 'transport', code: 'LISTING_UNSUPPORTED' }]);
      }
      const { url, headers }: RemoteSettings = JSON.parse(server.settings_json);
      const rows = secretRows(id);
      const notReady = new Map<string, string>();
      const resolved = Object.entries(headers).map(([key, text]) => [key, text.replace(reference, (_, name: string) => {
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

    // `listedVersion` is the version the tools were listed from. A version before the latest target's run listed another target, so
    // its listing is refused, and nothing is recorded.
    recordListing(requester: Requester, id: string, tools: readonly ListedToolInput[], source: ListingSource = 'listed',
      listedVersion?: number): ToolListing {
      return db.transaction(() => {
        assertInstanceOwner(db, requester);
        const server = editable(id);
        if (listedVersion !== undefined && listedVersion < server.run_start) throw new ApiFailure('SERVER_CHANGED');
        const listed = listedTools(tools);
        const { accepted, pending } = listingsOf(server);
        const unchanged = accepted !== undefined && canonicalJson(toolsOf(accepted)) === canonicalJson(listed);
        if (unchanged && pending === undefined) return toListing(accepted, accepted);
        // A server back on its accepted tools grants no new trust, so that listing is accepted at once, which supersedes the stale
        // pending one.
        const at = clock();
        const listing: ListingRecord = {
          id: newId(), listed_version: server.version, target: server.target, source, tools_json: JSON.stringify(listed), listed_at: at,
          accepted_at: unchanged ? at : null,
        };
        insertListing.run(listing.id, id, listing.listed_version, listing.target, source, listing.tools_json, at, listing.accepted_at);
        recordAudit(db, {
          actor: requester.id, action: 'LISTING_RECORDED', objectType: 'mcp_server', objectId: id, version: server.version,
        }, at);
        return toListing(listing, unchanged ? listing : accepted);
      }).immediate();
    },

    acceptListing(requester: Requester, id: string, listingId: string): McpServerDetail {
      return db.transaction(() => {
        assertInstanceOwner(db, requester);
        const server = editable(id);
        const listing = listingOf.get(listingId, id);
        if (!listing) throw new ApiFailure('NOT_FOUND');
        if (newestIn.get(id, server.run_start)?.id !== listing.id) throw new ApiFailure('LISTING_SUPERSEDED');
        if (listing.accepted_at === null) {
          const at = clock();
          markAccepted.run(at, listing.id);
          recordAudit(db, {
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
        recordAudit(db, { actor: 'release', action: 'BUILT_IN_SEEDED', objectType: 'mcp_server', objectId: id, version }, at);
      }).immediate();
    },

    // Internal helpers for PluginStore to manage plugin-owned MCP servers inside the plugin's own transaction.
    syncOwnedServersInTx(
      pluginId: string,
      pluginName: string,
      imported: readonly ImportedServer[],
      actor: string,
      at: number,
      put: (key: string, value: string) => string,
      pluginArchivedAt: number | null = null,
    ): string[] {
      const owned = byOwnerPlugin.all(pluginId);
      const ownedByLower = new Map(owned.map((s) => [s.name.toLowerCase(), s]));
      const keepIds = new Set<string>();
      const staleVaultRefs: string[] = [];

      for (const { definition, secretValues } of imported) {
        const prefixedName = definition.name.startsWith(`${pluginName}-`)
          ? definition.name
          : `${pluginName}-${definition.name}`;
        if (prefixedName.length > 64) {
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
            recordAudit(db, {
              actor, action: 'SERVER_VERSION_ADDED', objectType: 'mcp_server', objectId: existingOwned.id, version: nextVer,
            }, at);
          }
          // Only populate literal secrets that aren't already set by the owner.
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
          recordAudit(db, { actor, action: 'SERVER_IMPORTED', objectType: 'mcp_server', objectId: id, version: 1 }, at);
        }
      }

      // Prune owned servers dropped in the new version (archive if still in default loadouts, otherwise delete).
      for (const prev of owned) {
        if (keepIds.has(prev.id)) continue;
        if (prev.loadouts > 0) {
          if (prev.archived_at === null) setArchivedAt.run(at, prev.id);
        } else {
          for (const secret of secretsOfServer.all(prev.id)) staleVaultRefs.push(secret.vault_ref);
          deleteServer.run(prev.id);
          recordAudit(db, { actor, action: 'SERVER_DELETED', objectType: 'mcp_server', objectId: prev.id }, at);
        }
      }
      return staleVaultRefs;
    },

    setOwnedServersArchivedInTx(
      pluginId: string,
      archivedAt: number | null,
      actor: string,
      at: number,
      activeNames?: ReadonlySet<string>,
    ): void {
      const action = archivedAt === null ? 'SERVER_RESTORED' : 'SERVER_ARCHIVED';
      for (const server of byOwnerPlugin.all(pluginId)) {
        if (archivedAt === null && activeNames && !activeNames.has(server.name.toLowerCase())) continue;
        if ((server.archived_at !== null) !== (archivedAt !== null)) {
          setArchivedAt.run(archivedAt, server.id);
          recordAudit(db, { actor, action, objectType: 'mcp_server', objectId: server.id }, at);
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

    // What loadouts need to resolve and choose each server's tools, archived servers included.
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

    // Internal helper for the Factory MCP gateway to resolve a pinned (serverId, version)'s transport, URL, headers,
    // and vault secret readiness without bypassing McpServerStore ownership (ADR 0021).
    gatewayServerVersion(serverId: string, version: number): GatewayServerVersion | null {
      const row = versionOf.get(serverId, version);
      if (!row) return null;
      const base: GatewayServerVersion = {
        serverId: row.id,
        serverName: row.name,
        version: row.version,
        transport: row.transport,
        target: row.target,
        timeoutMs: row.timeout_ms,
        secretValues: [],
        secretProblem: null,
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
        if (secret.state === 'unconfirmed') {
          firstUnconfirmed ??= name;
        } else {
          resolvedByName.set(name, secret.value);
        }
      }

      if (firstUnconfirmed !== null) {
        return { ...base, url: settings.url, secretProblem: { code: 'SECRET_UNCONFIRMED', secretName: firstUnconfirmed } };
      }

      const resolved = Object.entries(settings.headers).map(([key, text]) => [
        key,
        text.replace(reference, (_, name: string) => resolvedByName.get(name)!),
      ] as const);
      const invalid = resolved.filter(([, value]) => !headerValuePattern.test(value));
      if (invalid.length > 0) {
        throw new ApiFailure('INVALID_SERVER', undefined, invalid.map(([key]) => ({ field: `headers.${key}`, code: 'HEADER_INVALID' })));
      }
      const headers = Object.fromEntries(resolved);
      const secretValues = [...new Set([...resolvedByName.values()].filter((v) => v.length > 0))];
      return { ...base, url: settings.url, headers, secretValues, secretProblem: null };
    },

    // Internal helper for the Factory MCP gateway to record a pending listing when live tools diverge from a pinned run.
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
        if (unchanged && pending === undefined) {
          return { listing: toListing(baseline, baseline), diff };
        }
        const at = clock();
        const listing: ListingRecord = {
          id: newId(),
          listed_version: version,
          target: row.target,
          source: 'listed',
          tools_json: JSON.stringify(listed),
          listed_at: at,
          accepted_at: unchanged ? at : null,
        };
        insertListing.run(listing.id, serverId, listing.listed_version, listing.target, listing.source, listing.tools_json, at,
          listing.accepted_at);
        recordAudit(db, {
          actor: 'gateway', action: 'LISTING_RECORDED', objectType: 'mcp_server', objectId: serverId, version,
        }, at);
        return { listing: toListing(listing, unchanged ? listing : baseline), diff };
      }).immediate();
    },
  };
}

export type McpServerStore = ReturnType<typeof createMcpServerStore>;
