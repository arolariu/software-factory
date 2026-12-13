# Plugins Portal & Lifecycle Store Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver Plugins as a first-class primitive in Software Factory — SQLite persistence, pure-TS ZIP archive reader/writer, plugin normalizer & secret-stripping store, owner-only Fastify routes, and the Svelte 5 **Package Blueprint + Embedded IDE** portal tab.

**Architecture:** Build bottom-up across seven self-contained vertical tasks: (1) SQLite migration v37 + shared TypeBox schemas & problem codes, (2) zero-dependency `node:zlib` ZIP archive reader/writer, (3) plugin format validator, normalizer & `/loadout` preview generator, (4) `PluginStore` with immutable versioning, vault-safe plugin-owned MCP server sync, and `PLUGIN_OWNED` enforcement in `McpServerStore`, (5) Fastify HTTP routes & SPA navigation allowlist, (6) Portal shell wiring (`routes.ts`, `icons.ts`, `commands.ts`, `AppShell.svelte`) + `plugin-client.ts`, and (7) `PluginsPage.svelte` + `PluginIde.svelte` + `.containerignore` + full verification (`npm run check`, `npm run coverage`, Impeccable visual inspection & finish review).

**Tech Stack:** Node 24.22.3 (`node:zlib`, `node:crypto`), TypeScript 6, TypeBox 1.4, Fastify 5, `better-sqlite3`, Svelte 5, Vitest (server + browser Playwright), Impeccable CLI.

**Spec:** [2026-12-13-plugins-portal-and-store-design.md](../specs/2026-12-13-plugins-portal-and-store-design.md)

## Global Constraints

- Node `24.22.3` (`package.json` engines); zero new runtime npm dependencies.
- All wire DTOs use TypeBox `strictObject`; every store/route enforces owner-only access (`assertInstanceOwner`) and CSRF on writes (`CapabilityGuard.write`).
- No secret value ever enters `plugin_files`, `plugin_versions`, logs, events, or exported `.zip` archives; vault writes compensate on DB failure and delete old/removed vault refs only after DB commit.
- `plugin_versions` and `plugin_files` are immutable (`BEFORE UPDATE` abort triggers); saving unchanged normalized files returns `created: false`; stale `baseVersion` returns `409 PLUGIN_CHANGED`.
- Plugin-owned MCP servers reject direct `addVersion`/`archive`/`restore`/`remove` with `409 PLUGIN_OWNED` while allowing secret management and tool listing/acceptance.
- Every new file under `src/` is added to `.containerignore`.
- `npm run check` (`tsc` + `svelte-check`) and `npm run coverage` (95% lines/statements/branches/functions for both server and UI) must pass.

## Review Focus

1. **ZIP bomb / decompression overrun & zip-slip:** a tiny crafted `.zip` whose inflated size exceeds 25 MiB or contains `../evil`, absolute `/etc/passwd`, Windows `C:\a`, symlink mode `0o120000`, or case-colliding paths (`README.md` + `readme.md`) must be rejected with `INVALID_PLUGIN` before memory exhaustion or DB writes. *(Pinned in Task 2 & Task 3 tests.)*
2. **Literal secret leakage in `mcp.json` on create, edit, or `.zip` upload:** a literal API key in `mcp.json` headers/env must be stripped to `${NAME}` inside stored `plugin_files` AND exported `.zip`, while landing write-only in `CredentialVault` and never returning in any HTTP response. *(Pinned in Task 3, Task 4 & Task 5 tests.)*
3. **Vault compensation on DB failure & cleanup on plugin delete:** if saving a plugin version fails after writing a vault entry (or when deleting a plugin with owned MCP servers), no orphaned vault entry or broken DB state remains; deleting a plugin whose owned MCP server is in a default loadout fails cleanly with `409 PLUGIN_IN_USE` without deleting secrets. *(Pinned in Task 4 tests.)*
4. **Plugin-owned MCP server ownership lock & name collision:** direct edit/delete on `/api/settings/mcp-servers/:id` for a plugin-owned server must return `409 PLUGIN_OWNED`; uploading a plugin whose MCP server name collides with a standalone server must fail cleanly without partial writes. *(Pinned in Task 4 & Task 5 tests.)*
5. **Read-only historical version & dirty draft safety in the IDE:** switching from an edited draft to a historical version must keep historical versions read-only, disable Save/Remove, and cleanly preserve or restore state without silently overwriting a newer server version (`409 PLUGIN_CHANGED`). *(Pinned in Task 7 UI tests.)*

---

### Task 1: Migration v37, Problem Codes, Audit Actions, and TypeBox Wire Schemas

**Files:**
- Create: `src/server/persistence/20261213180000-capabilities-plugins.sql`
- Create: `src/shared/api/plugin-schemas.ts`
- Modify: `src/server/persistence/migrations.ts`
- Modify: `src/server/persistence/migrations.test.ts`
- Modify: `src/server/http/problems.ts`
- Modify: `src/server/capabilities/audit.ts`
- Test: `src/server/persistence/migrations.test.ts`

**Interfaces:**
- Produces:
  - Migration v37 (`plugins`, `plugin_versions`, `plugin_files`, `mcp_servers.owner_plugin_id`, indexes `plugins_unique_name`, `mcp_servers_by_owner_plugin`, immutability triggers).
  - Problem codes: `INVALID_PLUGIN` (422), `PLUGIN_NAME_TAKEN` (409), `PLUGIN_CHANGED` (409), `PLUGIN_IN_USE` (409), `PLUGIN_OWNED` (409).
  - Audit actions: `PLUGIN_CREATED`, `PLUGIN_VERSION_ADDED`, `PLUGIN_ARCHIVED`, `PLUGIN_RESTORED`, `PLUGIN_DELETED` with `objectType: 'plugin'`.
  - Wire schemas in `src/shared/api/plugin-schemas.ts`: `PluginPartKind`, `PluginFileMode`, `PluginFile`, `PluginPartsSummary`, `PluginRow`, `PluginPage`, `PluginListQuery`, `PluginVersionSummary`, `PluginLoadoutPreview`, `PluginDetail`, `PluginVersionFiles`, `CreatePlugin`, `AddPluginVersion`, `ImportPluginZip`, `PluginZipPreview`, `PluginSaved`.

- [ ] **Step 1: Write failing migration test in `src/server/persistence/migrations.test.ts`**
  - Update existing `schemaVersion` assertions from `36` to `37` and add `migration 37 creates plugin tables, immutability triggers, and mcp_servers.owner_plugin_id` verifying rollback to v36 → `migrate(db)` → v37, `hasCurrentSchema(db) === true`, unique case-insensitive `plugins.name`, `BEFORE UPDATE` abort on `plugin_versions` and `plugin_files`, and nullable `mcp_servers.owner_plugin_id`.

- [ ] **Step 2: Run migration test to confirm failure**
  - Run: `npx vitest run src/server/persistence/migrations.test.ts`
  - Expected: FAIL (`schemaVersion` / v37 missing).

- [ ] **Step 3: Create `20261213180000-capabilities-plugins.sql`, register in `migrations.ts`, add problem codes, audit actions, and `src/shared/api/plugin-schemas.ts`**
  - Register version 37 and add `'plugins'`, `'plugin_versions'`, `'plugin_files'` to `requiredTables` and `'plugins_unique_name'`, `'mcp_servers_by_owner_plugin'` to `requiredIndexes`.
  - Author all TypeBox `strictObject` schemas in `src/shared/api/plugin-schemas.ts` reusing `id`, `at`, `page`, `pagination`, `strictObject`, `skillNamePattern`, `McpServerDetail`, `McpServerRow`.

- [ ] **Step 4: Run migration tests to confirm pass**
  - Run: `npx vitest run src/server/persistence/migrations.test.ts src/server/http/problems.test.ts`
  - Expected: PASS.

- [ ] **Step 5: Commit**
  - Commit migration, problem codes, audit types, and plugin schemas.

---

### Task 2: Pure-TypeScript ZIP Archive Reader & Writer (`node:zlib`)

**Files:**
- Create: `src/server/capabilities/zip-archive.ts`
- Test: `src/server/capabilities/zip-archive.test.ts`

**Interfaces:**
- Produces in `src/server/capabilities/zip-archive.ts`:
  - `export interface ZipLimits { maxArchiveBytes: number; maxFiles: number; maxFileBytes: number; maxUnpackedBytes: number }`
  - `export interface ZipEntry { path: string; bytes: Uint8Array; mode: '100644' | '100755' }`
  - `export class ZipArchiveError extends Error { readonly code: string; readonly path?: string }`
  - `export function readZipArchive(archive: Uint8Array, limits?: Partial<ZipLimits>): ZipEntry[]`
  - `export function writeZipArchive(entries: readonly ZipEntry[]): Uint8Array`

- [ ] **Step 1: Write failing tests in `src/server/capabilities/zip-archive.test.ts`**
  - Round-trip `writeZipArchive` → `readZipArchive` preserving paths, contents, binary bytes, and `100755` executable mode.
  - Auto-strip single shared root wrapper folder (`my-plugin/plugin.json` + `my-plugin/skills/a/SKILL.md` → `plugin.json`, `skills/a/SKILL.md`), while preserving paths when root files exist at top level.
  - Reject corrupt/truncated archive (`ARCHIVE_INVALID`), encrypted entry (`ENCRYPTED_NOT_ALLOWED`), unsupported compression method (`COMPRESSION_UNSUPPORTED`), CRC-32 mismatch (`CRC_MISMATCH`), symlink external attribute `0o120000` (`LINK_NOT_ALLOWED`), zip-slip (`../escape`, `/abs`, `C:/win`, `UNSAFE_PATH`), case/NFC collisions (`NAME_COLLISION`), too many files (`TOO_MANY_FILES`), single file over limit / zip bomb inflation (`TOO_LARGE`), and total unpacked over limit (`TOO_LARGE`).

- [ ] **Step 2: Run test to verify it fails**
  - Run: `npx vitest run src/server/capabilities/zip-archive.test.ts`

- [ ] **Step 3: Implement `readZipArchive` and `writeZipArchive` in `src/server/capabilities/zip-archive.ts`**
  - Use `node:zlib` (`inflateRawSync`, `deflateRawSync`, `crc32`); bound every inflation with `{ maxOutputLength: remainingLimit }`; normalize paths to NFC with `/`; enforce all limits before full allocation.

- [ ] **Step 4: Run test to verify it passes**
  - Run: `npx vitest run src/server/capabilities/zip-archive.test.ts`
  - Expected: PASS.

- [ ] **Step 5: Commit**

---

### Task 3: Plugin Format Validator, Normalizer, Secret Stripper, and `/loadout` Preview

**Files:**
- Create: `src/server/capabilities/plugin-format.ts`
- Test: `src/server/capabilities/plugin-format.test.ts`

**Interfaces:**
- Consumes: `countHiddenCharacters` (`hidden-characters.ts`), `parseSkill` / `skillNamePattern` (`skill-format.ts`), `parseImport` / `ServerInvalid` / `ImportedServer` (`mcp-format.ts`), `PluginFile` / `PluginPartKind` / `PluginPartsSummary` / `PluginLoadoutPreview` (`../../shared/api/plugin-schemas.js`).
- Produces in `src/server/capabilities/plugin-format.ts`:
  - `export const pluginLimits = { archiveBytes: 10_485_760, unpackedBytes: 26_214_400, files: 500, fileBytes: 5_242_880, pathBytes: 200 } as const`
  - `export interface StoredPluginFile { path: string; mode: '100644' | '100755'; encoding: 'text' | 'base64'; bytes: Uint8Array; partKind: PluginPartKind }`
  - `export interface ParsedPlugin { name: string; description: string; files: StoredPluginFile[]; treeHash: string; hiddenCharacters: number; parts: PluginPartsSummary; importedServers: ImportedServer[]; strippedSecrets: { server: string; kind: 'env' | 'header'; key: string; secretName: string }[] }`
  - `export class PluginInvalid extends Error { readonly fields: { field: string; code: string }[] }`
  - `export function parsePlugin(input: { name: string; description?: string; files: readonly PluginFile[] }): ParsedPlugin`
  - `export function computePluginTreeHash(files: readonly { path: string; mode: '100644' | '100755'; bytes: Uint8Array }[]): string`
  - `export function buildLoadoutPreview(pluginName: string, version: number, treeHash: string, files: readonly { path: string; partKind: PluginPartKind }[], mcpServers: readonly { name: string; tools: readonly string[] }[]): PluginLoadoutPreview`

- [ ] **Step 1: Write failing tests in `src/server/capabilities/plugin-format.test.ts`**
  - Parses Agent Plugins 1.0 package with agents, skills, `mcp.json`, rules, docs, scripts, and unsupported hooks/commands; verifies deterministic `treeHash`, part counts, `100755` preservation for `.sh`, and hidden-character counting.
  - Strips literal env/header secrets from `mcp.json` into `${NAME}` references in the stored `mcp.json` bytes (verifying literal secret never appears in stored bytes!) while returning `importedServers` and `strippedSecrets`.
  - Normalizes legacy `plugin.json` (`description`, inline `mcpServers` if no `mcp.json`) cleanly.
  - Validates embedded `skills/<name>/SKILL.md` and reports invalid skill frontmatter or invalid `mcp.json` with structured `PluginInvalid` fields.
  - Refuses invalid plugin names, empty file lists, unsafe paths (`..`, leading `/`, >200 bytes), case/NFC collisions, and size/count overflows.
  - Builds `/loadout` preview with prefixed delivered paths (`skills/<plugin>-<skill>/...`, `com.github.copilot/agents/<plugin>-<agent>.md`), gateway tools (`<server>__<tool>`), and excluded files (`mcp.json`, `plugin.json`, hooks).

- [ ] **Step 2: Run test to verify failure**
  - Run: `npx vitest run src/server/capabilities/plugin-format.test.ts`

- [ ] **Step 3: Implement `src/server/capabilities/plugin-format.ts`**

- [ ] **Step 4: Run test to verify pass**
  - Run: `npx vitest run src/server/capabilities/plugin-format.test.ts`

- [ ] **Step 5: Commit**

---

### Task 4: `PluginStore` + Plugin-Owned MCP Server Lifecycle in `McpServerStore`

**Files:**
- Create: `src/server/capabilities/plugin-store.ts`
- Modify: `src/server/capabilities/mcp-store.ts`
- Modify: `src/server/capabilities/module.ts`
- Test: `src/server/capabilities/plugin-store.test.ts`
- Test: `src/server/capabilities/mcp-store.test.ts`

**Interfaces:**
- Consumes: `parsePlugin`, `buildLoadoutPreview` (`plugin-format.ts`), `readZipArchive`, `writeZipArchive` (`zip-archive.ts`), `McpServerStore` (`mcp-store.ts`), `CredentialVault` (`../identity/credentials.js`), `assertInstanceOwner`, `recordAudit`.
- Produces:
  - In `McpServerStore` (`mcp-store.ts`):
    - Reject direct `addVersion`, `archive`, `restore`, `remove` with `409 PLUGIN_OWNED` when `owner_plugin_id IS NOT NULL`.
    - Add internal owner-plugin sync helper methods used by `PluginStore`: `syncOwnedServers(pluginId, pluginName, importedServers, at)` (handles vault writes with compensation, updates/creates/prunes owned servers, rejects name collision with non-owned servers), `setOwnedServersArchived(pluginId, archivedAt)`, `listOwnedServerDetails(requester, pluginId)`, `countOwnedServerLoadoutRefs(pluginId)`, `deleteOwnedServers(pluginId)` (returns vault refs to delete post-commit).
  - In `PluginStore` (`plugin-store.ts`):
    - `list(requester, options?) => PluginPage`
    - `create(requester, input: CreatePlugin) => PluginSaved`
    - `importZip(requester, input: ImportPluginZip) => PluginZipPreview | PluginSaved`
    - `detail(requester, id) => PluginDetail`
    - `readVersion(requester, id, version) => PluginVersionFiles`
    - `addVersion(requester, id, input: AddPluginVersion) => PluginSaved`
    - `exportZip(requester, id, version?) => { filename: string; bytes: Uint8Array }`
    - `archive(requester, id) => PluginDetail`
    - `restore(requester, id) => PluginDetail`
    - `remove(requester, id) => void`
  - `CapabilityStores` in `module.ts` gains `plugins: PluginStore`.

- [ ] **Step 1: Write failing tests in `plugin-store.test.ts` and extend `mcp-store.test.ts`**
  - Test full lifecycle: `create` → `list` (active/archived + pagination) → `detail` (with live MCP server statuses & `/loadout` preview) → `readVersion` → `addVersion` (new version + idempotent no-op `created: false` + stale `baseVersion` `409 PLUGIN_CHANGED`) → `importZip` (`dryRun: true` preview, new plugin install, update existing plugin via `pluginId`, literal secret written to vault and absent from `plugin_files` & `exportZip`) → `exportZip` → `archive`/`restore` (cascades to owned MCP servers) → `remove` (refused `409 PLUGIN_IN_USE` when owned server is in default loadouts, succeeds otherwise and removes vault entries after commit).
  - Test `PLUGIN_OWNED` refusal when calling `servers.addVersion`, `servers.archive`, `servers.restore`, `servers.remove` directly on a plugin-owned MCP server, while `servers.setSecret` / `deleteSecret` / `confirmSecret` / `acceptListing` succeed.
  - Test vault compensation when a DB write fails during plugin create/import with literal secrets.
  - Test owner-only enforcement (`ACCESS_DENIED` for non-owner).

- [ ] **Step 2: Run tests to verify failure**
  - Run: `npx vitest run src/server/capabilities/plugin-store.test.ts src/server/capabilities/mcp-store.test.ts`

- [ ] **Step 3: Implement `mcp-store.ts` ownership hooks, `plugin-store.ts`, and wire into `module.ts`**

- [ ] **Step 4: Run tests to verify pass**
  - Run: `npx vitest run src/server/capabilities/`

- [ ] **Step 5: Commit**

---

### Task 5: HTTP Routes (`/api/settings/plugins*`) & SPA Navigation Allowlist

**Files:**
- Modify: `src/server/http/capability-routes.ts`
- Modify: `src/server/http/navigation.ts`
- Test: `src/server/http/capability-routes.test.ts`
- Test: `src/server/http/navigation.test.ts`

**Interfaces:**
- Consumes: `stores.plugins` (`PluginStore`), `src/shared/api/plugin-schemas.ts`, `CapabilityGuard`.
- Produces: All 10 `/api/settings/plugins*` endpoints with TypeBox validation, body limits (`16 MiB` for `.zip` base64 import, `8 MiB` for plugin files), `Cache-Control: no-store`, `Content-Disposition` for `.zip` export, and `/settings/plugins` allowed in `isPortalPath`.

- [ ] **Step 1: Write failing tests in `capability-routes.test.ts` and `navigation.test.ts`**
  - Verify `isPortalPath('/settings/plugins') === true`.
  - Exercise all 10 plugin HTTP routes through Fastify `inject`: list, create (201), import-zip dry-run (200) & install (201), detail (200), read version (200), add version (201 & 200 no-op), export (200 `application/zip` + valid ZIP bytes without secret values), archive/restore (200), delete (204), plus 403/409/422 problem responses (`PLUGIN_NAME_TAKEN`, `PLUGIN_CHANGED`, `PLUGIN_OWNED`, `INVALID_PLUGIN`).

- [ ] **Step 2: Run tests to verify failure**
  - Run: `npx vitest run src/server/http/capability-routes.test.ts src/server/http/navigation.test.ts`

- [ ] **Step 3: Register plugin routes in `capability-routes.ts` and add `plugins` to `portalPath` in `navigation.ts`**

- [ ] **Step 4: Run tests to verify pass**
  - Run: `npx vitest run src/server/http/capability-routes.test.ts src/server/http/navigation.test.ts`

- [ ] **Step 5: Commit**

---

### Task 6: Portal Shell Integration (`routes`, `icons`, `commands`, `AppShell`) & `plugin-client.ts`

**Files:**
- Modify: `src/web/shell/routes.ts`
- Modify: `src/web/shell/icons.ts`
- Modify: `src/web/shell/commands.ts`
- Modify: `src/web/AppShell.svelte`
- Create: `src/web/settings/plugin-client.ts`
- Test: `src/web/shell/routes.test.ts`, `src/web/shell/commands.test.ts`, `src/web/AppShell.test.ts`, `src/web/settings/plugin-client.test.ts`

**Interfaces:**
- Produces:
  - `PageId` & `RailId` include `'plugins'`; `railEntries` places `{ id: 'plugins', label: 'Plugins', icon: 'plugins', group: 'factory' }` between `jobs` and `skills`; `routeOf('/settings/plugins')` & `routeOf('/plugins')` resolve to `page: 'plugins', rail: 'plugins', title: 'Plugins'`; `railHref('plugins', ...)` returns `'/settings/plugins'`.
  - `AppShell.svelte` lazy-loads `PluginsPage.svelte`, fetches `/api/settings/plugins` summary for the rail badge (amber `! N` when `needsSecretCount > 0`, else muted count), and renders `PluginsPage` when `route.page === 'plugins'`.
  - `src/web/settings/plugin-client.ts`: typed fetch wrappers (`listPlugins`, `getPluginDetail`, `getPluginVersion`, `createPlugin`, `addPluginVersion`, `importPluginZip`, `archivePlugin`, `restorePlugin`, `deletePlugin`, `setPluginServerSecret`, `deletePluginServerSecret`, `confirmPluginServerSecret`, `listPluginServerTools`, `acceptPluginServerListing`, `exportPluginUrl`), `fileToBase64`, `starterPluginFiles`, `starterFileStub`, `pluginFieldMessage`, `pluginProblemMessage`.

- [ ] **Step 1: Write failing tests for routes, commands, and `plugin-client.ts`**
  - Update `src/web/shell/routes.test.ts` for `plugins` entry & routes; create `src/web/settings/plugin-client.test.ts` covering starters, base64 conversion, API helpers, and field error formatting.

- [ ] **Step 2: Run tests to verify failure**
  - Run: `npx vitest run --config vitest.ui.config.ts src/web/shell/routes.test.ts src/web/settings/plugin-client.test.ts`

- [ ] **Step 3: Implement shell wiring (`routes.ts`, `icons.ts`, `commands.ts`, `AppShell.svelte`) and `plugin-client.ts`**

- [ ] **Step 4: Run shell & client tests**
  - Run: `npx vitest run --config vitest.ui.config.ts src/web/shell/routes.test.ts src/web/shell/commands.test.ts src/web/settings/plugin-client.test.ts`

- [ ] **Step 5: Commit**

---

### Task 7: `PluginsPage.svelte` + `PluginIde.svelte` (Package Blueprint + Embedded IDE), `.containerignore`, and Final Verification

**Files:**
- Create: `src/web/settings/PluginIde.svelte`
- Create: `src/web/settings/PluginsPage.svelte`
- Create: `src/web/settings/PluginsPage.test.ts`
- Modify: `.containerignore`

**Interfaces:**
- Consumes: `plugin-client.ts`, `PageHeader.svelte`, `safeMarkdown` (`../markdown.js`), `lineDiff` (`./line-diff.js`), `PluginDetail`, `PluginRow`, `PluginVersionFiles`, `PluginZipPreview`.
- Produces: Complete Svelte 5 **Package Blueprint + Embedded IDE** surface matching `.impeccable/mocks/plugins-prototype.html` and Production Proof tokens in `src/web/portal.css`.

- [ ] **Step 1: Implement `PluginIde.svelte` and `PluginsPage.svelte`**
  - Strictly inherit CSS tokens from `src/web/portal.css` (`--canvas`, `--rail`, `--surface`, `--quiet`, `--ink`, `--muted`, `--line`, `--stroke`, `--action`, `--selection`, `--amber-fill`, `--amber-ink`, `--blue-fill`, `--blue-ink`, `--green-fill`, `--green-ink`, `--red-fill`, `--red-ink`, `--font-ui`, `--mono`, `--radius`).
  - Include: collapsible Plugin Register (search, `All` / `Needs secret` / `Archived` tabs), Plugin Header (version selector, tree hash, status chip, `Export .zip`, `Archive/Restore`, `Delete` with inline red confirmation), clickable 4-part Blueprint Strip + Runtime Injection target, categorized Package File Tree with `+ File` starter templates, live line-numbered Editor (`Edit`, `Preview`, `Diff`, `MCP`, `Loadout` tabs), amber unset-secret action banner, inline write-only vault secret entry/rotation & tool listing/acceptance, inline `Upload .zip…` dry-run intake sheet, and inline `+ New plugin` scaffolder sheet.
  - Ensure historical versions are strictly read-only and stale-save conflicts (`409 PLUGIN_CHANGED`) surface cleanly without losing the user's draft.

- [ ] **Step 2: Write comprehensive Vitest browser tests in `src/web/settings/PluginsPage.test.ts` and update `src/web/AppShell.test.ts`**
  - Test empty state, loading list, search & status filter tabs, Hide/Show list toggle, selecting a plugin, clicking Blueprint Strip segments to filter tree / jump to MCP, editing a file & saving `vN` (plus `409 PLUGIN_CHANGED` conflict handling and `Discard`), switching to historical version (read-only), adding/removing files, `Preview`, `Diff`, inline MCP secret save/rotate & tool listing, `Loadout` tab, `Upload .zip…` dry-run preview & install, `+ New plugin` scaffolder, `Archive`/`Restore`, and `Delete` confirmation & cancel.

- [ ] **Step 3: Update `.containerignore` with every new file under `src/`**

- [ ] **Step 4: Run full validation suite (`npm run check`, `npm run coverage`, `npm run build`)**
  - Verify `tsc`, `svelte-check`, server coverage (≥95% all 4 metrics), UI coverage (≥95% all 4 metrics), and production build succeed cleanly.

- [ ] **Step 5: Visual & Impeccable finish verification**
  - Run `impeccable detect --json` on the new Svelte files, capture live screenshots at `1440x900` and `1080x720` (or verify via Playwright/Impeccable shot), and run the `impeccable:impeccable-finish-reviewer` subagent against `.impeccable/surfaces/src-web-settings-pluginspage-svelte.md`.

- [ ] **Step 6: Commit**
