# Plugins Portal & Lifecycle Store

**Status:** Approved UX concept (Package Blueprint + Embedded IDE), 13 December 2026. Extends [ADR 0016](../../adr/0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md) and the [plugins and loadouts design](2026-11-29-plugins-and-loadouts-design.md) with full in-portal plugin authoring, `.zip` upload/export, immutable SHA-256 versioning, inline plugin-owned MCP server secret management, and a dedicated **Plugins** navigation tab in the Svelte portal.

## Intent

Make **Plugins** a first-class primitive in Software Factory alongside Skills and MCP servers. The owner creates a plugin from scratch or uploads a `.zip` package containing custom AI agent definitions, skill definitions, MCP server configurations, reference documents, and scripts. Every save or `.zip` import produces an immutable, content-addressed **plugin version** (`SHA-256` tree hash), extracts any literal MCP credentials into the factory's write-only `CredentialVault` so secrets never enter blobs or files, and keeps plugin-owned MCP servers synchronized with the existing MCP server store.

In future revisions, BYOC and factory-managed runtimes will pin plugin versions at run start and inject their normalized `/loadout` tree and gateway-proxied MCP tools directly into Copilot SDK coding sessions. This revision delivers the complete portal UX, TypeBox wire contract, SQLite persistence, ZIP archive pipeline, and MCP store integration.

**Done when:**
1. The left rail's **Factory** group includes **Plugins** (`/settings/plugins`) between **Jobs** and **Skills**, with live badge status (amber `! N` when any active plugin has unset MCP secrets, otherwise muted active count).
2. The owner can create a plugin from scratch, upload a `.zip` archive (previewing normalized layout and stripped secrets before installing, or updating an existing plugin), edit/add/remove files inside the embedded IDE, diff versions line by line, inspect the `/loadout` injection preview, export a `.zip`, manage plugin-owned MCP secrets inline in the vault, archive/restore, and permanently delete plugins.
3. All unit, HTTP route, migration, and Svelte browser tests pass with ≥95% coverage, and `npm run check` (`tsc` + `svelte-check`) is clean.

## Scope & Non-Goals

**In scope:**
- Dedicated **Plugins** navigation tab, route (`/settings/plugins`), command palette entry, and server navigation allowlist (`isPortalPath`).
- Pure-TypeScript ZIP archive reader & writer using Node 24 built-ins (`node:zlib` `inflateRawSync`, `deflateRawSync`, `crc32`) — zero new npm dependencies.
- Agent Plugins 1.0 and legacy `plugin.json` normalization, path/symlink/size/bomb guards, hidden-character detection, skill frontmatter validation, and `mcp.json` secret stripping.
- Forward-only SQLite migration `20261213180000-capabilities-plugins.sql` (version 37) adding `plugins`, `plugin_versions`, `plugin_files`, and `mcp_servers.owner_plugin_id`.
- Full owner-only REST API under `/api/settings/plugins/*` plus `PLUGIN_OWNED` protection on direct edits to plugin-owned MCP servers.
- Svelte 5 **Package Blueprint + Embedded IDE** UI (`PluginsPage.svelte`, `PluginIde.svelte`, `plugin-client.ts`).

**Explicitly deferred (future revisions):**
- Injecting pinned plugins into live BYOC / factory-managed Copilot SDK sessions and runner `loadout.get` / `blob.get` RPCs.
- Git URL remote fetching and scheduled 24-hour update polling.
- Per-run Configure Run plugin selectors.

## Global Constraints

- **Node & stack:** Node `24.22.3`, Svelte 5, Fastify 5, `better-sqlite3` + separate `CredentialVault`, TypeBox wire schemas (`strictObject`, no extra properties). No new runtime npm dependencies.
- **One owner:** Every `/api/settings/plugins*` read and write enforces `assertInstanceOwner`; unsafe methods require CSRF + origin checks via `CapabilityGuard.write`.
- **Vault custody:** No literal secret value is ever stored in `plugin_files`, `plugin_versions`, logs, events, or exported `.zip` archives. Vault writes use compensation on DB failure and delete replaced/removed vault entries only after application DB commit.
- **Immutability:** `plugin_versions` and `plugin_files` carry `BEFORE UPDATE` abort triggers. Saving identical content is a no-op (`created: false`). Optimistic concurrency uses `baseVersion` (`409 PLUGIN_CHANGED`).
- **Glossary:** Use *plugin*, *plugin version*, *loadout*, *loadout manifest*, *loadout plugin*. Never use "plugin bundle".
- **Production Proof visual grammar:** Light only; flat ruled sheets (`#ffffff`, `#d4d7e8`), violet selection (`#e9e7fb`), action indigo (`#413a9d`), question-only amber (`#fff0d7` / `#81410e`) strictly for unset MCP secrets or pending owner actions, solid red strictly on delete confirmation, tabular figures, Consolas for paths/hashes/code only.
- **Container & build hygiene:** Every new file under `src/` is allowlisted in `.containerignore`. Forward-only migration registered in `src/server/persistence/migrations.ts` and verified in `migrations.test.ts`.

## Data Model (Migration 37)

Migration file: `src/server/persistence/20261213180000-capabilities-plugins.sql`

- `plugins` (`STRICT`): `id TEXT PRIMARY KEY`, `name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64)`, `description TEXT NOT NULL`, `source_kind TEXT NOT NULL CHECK (source_kind IN ('authored', 'archive'))`, `archived_at INTEGER`, `created_at INTEGER NOT NULL`. Unique index `plugins_unique_name ON plugins (lower(name))`.
- `plugin_versions` (`STRICT`): `plugin_id`, `version (> 0)`, `tree_hash (length = 64)`, `source_kind`, `source_archive_sha256 (NULL or length = 64)`, `description`, `hidden_characters (>= 0)`, `parts_json (json_valid)`, `author ('owner')`, `note (NULL or <= 500)`, `created_at`. Primary key `(plugin_id, version)`. Trigger `plugin_versions_immutable`.
- `plugin_files` (`STRICT`): `plugin_id`, `version`, `path`, `mode ('100644' | '100755')`, `encoding ('text' | 'base64')`, `content BLOB`, `part_kind ('agent' | 'skill' | 'mcp_server' | 'instructions' | 'doc' | 'script' | 'manifest' | 'unsupported')`. Primary key `(plugin_id, version, path)`. Trigger `plugin_files_immutable`.
- `ALTER TABLE mcp_servers ADD COLUMN owner_plugin_id TEXT REFERENCES plugins(id) ON DELETE CASCADE;` + index `mcp_servers_by_owner_plugin ON mcp_servers (owner_plugin_id) WHERE owner_plugin_id IS NOT NULL`.

## Archive & Format Rules

- **Limits:** archive ≤ 10 MiB (`10_485_760`), unpacked total ≤ 25 MiB (`26_214_400`), files ≤ 500, per-file ≤ 5 MiB (`5_242_880`), path length ≤ 200 UTF-8 bytes, ≤ 16 segments.
- **Safety:** Refuse encrypted ZIP entries, unsupported compression methods (allow Stored `0` and Deflate `8`), symlinks (Unix mode `0o120000`), absolute paths, Windows drive prefixes, `..` or `.` segments, backslashes, NUL/control characters, CRC-32 mismatches, decompression overruns (`maxOutputLength`), and duplicate paths ignoring case or Unicode NFC normalization. Automatically strip a single shared root wrapper folder when all entries share one top-level directory.
- **Part classification (Agent Plugins 1.0):**
  - `com.github.copilot/agents/*.md` → `agent` (delivered)
  - `skills/<name>/**` → `skill` (delivered; each skill directory containing `SKILL.md` is validated with `parseSkill` rules)
  - `mcp.json` → `mcp_server` (normalized with literal secrets stripped to `${NAME}` references; synced to plugin-owned rows in `mcp_servers` named `<plugin>-<server>` unless already prefixed)
  - `com.github.copilot/rules/**` → `instructions` (delivered)
  - `scripts/**` or mode `100755` → `script` (delivered)
  - `plugin.json` → `manifest` (provenance only)
  - `com.github.copilot/hooks/**`, `com.github.copilot/commands/**`, `com.github.copilot/lsp.json` → `unsupported` ("Not used yet")
  - Any other file (e.g. `docs/**`, `README.md`) → `doc` (delivered)
- **Tree hash:** SHA-256 hex of sorted lines `<mode> <file-sha256-hex> <path>\n` ordered by path UTF-8 byte order.

## API Contract (`/api/settings/plugins`)

| Method & Path | Purpose | Status |
|---|---|---|
| `GET /api/settings/plugins` | List active or archived plugins (`?archived=&cursor=&limit=`) | `200 PluginPage` |
| `POST /api/settings/plugins` | Create plugin from scratch (`{ name, description?, files, note? }`) | `201 PluginSaved` |
| `POST /api/settings/plugins/import-zip` | Preview (`dryRun: true`) or install/update from base64 `.zip` (`{ name?, pluginId?, zipBase64, dryRun, note? }`) | `200 PluginZipPreview` or `201/200 PluginSaved` |
| `GET /api/settings/plugins/:id` | Plugin detail: versions, owned MCP servers + live secret/tool states, `/loadout` preview | `200 PluginDetail` |
| `GET /api/settings/plugins/:id/versions/:version` | Read all files of a specific version | `200 PluginVersionFiles` |
| `POST /api/settings/plugins/:id/versions` | Save new immutable version (`{ baseVersion, description?, files, note? }`) | `201/200 PluginSaved` |
| `GET /api/settings/plugins/:id/export` | Download deterministic `.zip` of latest or `?version=N` (secrets never present) | `200 application/zip` |
| `POST /api/settings/plugins/:id/archive` | Archive plugin & owned MCP servers | `200 PluginDetail` |
| `POST /api/settings/plugins/:id/restore` | Restore plugin & owned MCP servers | `200 PluginDetail` |
| `DELETE /api/settings/plugins/:id` | Delete plugin, versions, owned MCP servers, and vault secrets (refused `409 PLUGIN_IN_USE` if owned server is in a default loadout) | `204` |

New problem codes in `src/server/http/problems.ts`: `INVALID_PLUGIN` (422), `PLUGIN_NAME_TAKEN` (409), `PLUGIN_CHANGED` (409), `PLUGIN_IN_USE` (409), `PLUGIN_OWNED` (409).

## Portal UX (`PluginsPage.svelte` + `PluginIde.svelte`)

Matches the approved **Package Blueprint + Embedded IDE** prototype (`.impeccable/mocks/plugins-prototype.html`):
- Left **Plugin Register** (`272px`, collapsible via `Hide list` / `Show list` for full-width editing on laptops) with live search across name/description/parts/MCP servers and filter tabs (`All`, `Needs secret`, `Archived`).
- Right unified sheet:
  - **Plugin Header:** mono plugin name, version selector (`vN (current)` + historical read-only versions), tree hash + note, semantic status chip, `Export .zip`, `Archive/Restore`, and `Delete` (expanding an inline red confirmation bar with solid-red `Delete permanently`).
  - **4-Part Package Blueprint Strip + Runtime Injection Target:** clickable segments (`Agents`, `Skills`, `MCP Servers`, `Docs & Scripts`) that filter the file tree (and open `MCP` when clicking `MCP Servers`), plus `Runtime Injection` (`BYOC` + `Factory-managed`, `Inspect →` jumping to `/loadout` preview).
  - **Embedded IDE:** categorized file tree (`AGENTS`, `SKILLS`, `MCP CONFIG`, `DOCS & SCRIPTS`, `UNSUPPORTED`, `MANIFEST`) with inline `+ File` templates (`+ Agent`, `+ Skill`, `+ Doc`, `+ Script`); tabbed editor pane (`Edit`, `Preview`, `Diff`, `MCP`, `Loadout`); amber unset-secret action banner; editor footer with normalized `/loadout` path, change note input, `Remove file`, `Discard`, and `Save as vN`.
- **Inline intake sheets (no modals):** `Upload .zip…` (file picker → server dry-run preview table with part kinds, delivery status, and stripped secret warnings → Install/Update) and `+ New plugin` (name, description, starter checkboxes → scaffold & open in IDE).
