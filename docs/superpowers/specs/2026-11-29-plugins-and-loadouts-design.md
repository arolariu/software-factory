# Plugins and loadouts

**Status:** Proposed for review, 29 November 2026. Details [ADR 0016](../../adr/0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md) (proposed). Builds on [ADR 0010](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md), [ADR 0011](../../adr/0011-one-owner-per-factory-and-every-capability-on.md), the [skill and MCP server stores design](2026-11-28-skill-and-mcp-server-stores-design.md) (PR #21, built in PR #23), the [BYOC runner design](2026-11-29-byoc-runner-design.md) and the [factory MCP gateway design](2026-11-29-factory-mcp-gateway-design.md) ([ADR 0017](../../adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md)). Diagrams: [L5](../../architecture/diagrams/l5-plugin-install-to-session.md), [M5](../../architecture/diagrams/m5-customization-versions.md).

## Intent

The owner installs a plugin once, from an archive or a Git commit, reviews it, and sets the secrets its MCP servers need. From then on every BYOC run offers it, pre-selected, to each role that has it in its default loadout. At start the run pins what each role gets, down to version ids and hashes. Each session receives one generated loadout plugin that the runner assembles from content-addressed blobs and checks before the session starts; the plugin's MCP tools reach the session through the factory MCP gateway. Nothing changes under a running session, and nothing updates without the owner's review. How a tool call travels is in the gateway spec.

**Done when** a plugin installed from a Git commit, with two skills, a custom agent, a rules file and a remote MCP server, reaches a BYOC implementer session as one loadout plugin; the session uses a skill and calls the tool; an update waits for the owner's review and changes nothing in the running session; and a GitHub-managed or factory-managed run on the same repository receives nothing.

## Goals and non-goals

**Goals**

- Plugins next to skills and MCP servers in the portal: list, install, review, update, archive, restore, delete.
- Two sources (archive upload, Git URL pinned to a commit) and two formats (Agent Plugins 1.0, legacy `plugin.json`), normalized into one immutable, content-hashed version.
- Loadouts for every customization: per-role defaults, every enabled item pre-selected, deselection per run, pinning at start, conflicts refused.
- Delivery to each BYOC session as one read-only loadout plugin, checked by hash, from a runner cache keyed by hash.

**Non-goals**

- Hooks, language servers and commands in sessions: stored and shown as "Not used yet" (ADR 0016 rules 2 and 6).
- Marketplaces, registries and automatic updates.
- Editing a plugin's files in the portal: change it at its source and import again.
- Customizations on GitHub-managed or factory-managed runs, or in drafting (ADR 0010 rule 8).
- Per-repository loadouts (a non-goal of PR #21 that stays).

## Platform facts this design relies on

| Fact | Source |
|---|---|
| A Copilot SDK session can be given plugin directories per session | GitHub Docs, plugin directories in the Copilot SDK, checked 29 November 2026 |
| A plugin is a `plugin.json` (legacy) or the Agent Plugins 1.0 layout: `skills/`, `mcp.json`, and `com.github.copilot/` with `agents/`, `commands/`, `rules/`, `hooks/` and `lsp.json`. Plugins don't auto-update | Same |
| Git: shallow clones (`--depth 1`), `core.hooksPath`, HTTPS remotes | General |
| The runner has a loadout materializer and a loadout cache; containers mount `/loadout` read-only and `/copilot-home` read-write; the link has `loadout.get` and `blob.get`, with frames of at most 1 MiB; a parked session keeps its checkout and Copilot home | BYOC spec |
| Skills are Agent Skills (`SKILL.md` plus files; 256 KiB, 100 files and 5 MiB per version); names are unique ignoring case; versions are append-only; default loadouts are per role; tool definitions are hashed as canonical JSON | Stores design (PR #21), built in PR #23 |
| Assumption: Rust SDK 2.0.4 exposes per-session plugin directories, and the runtime loads a plugin from a read-only directory | Confirmed by spike P-1 |
| Assumption: the runtime knows a skill by the `name` in its `SKILL.md` (matching its directory) and a custom agent by its file name or a name field; an Agent Plugins 1.0 directory needs no manifest file | Confirmed by spike P-1 |
| Assumption: a legacy `plugin.json` names the same kinds of parts, inline or by path, and `mcp.json` uses the `mcpServers` shape PR #23 already imports | Confirmed by spike P-2 |
| Assumption: GitHub and common Git hosts serve one commit by its id to a shallow HTTPS fetch; the owner grant can read a connected repository over HTTPS; and git can be held to the network guard's rules, for example through a guard-checked proxy in the factory, since git does its own networking | Confirmed by spike P-3 |

## Design

### Words used here

- **Item**: one selectable unit of a loadout: a skill, a plugin or one MCP tool. Built-in tools are items too, locked on.
- **Offered**: an item whose current version can go into a new run. Its entry isn't archived and its preconditions hold; for an MCP tool, its server's secrets are set and confirmed for its target, an accepted listing holds the tool, and the gateway has found no change the owner hasn't reviewed.
- **Enabled for a role**: offered, and in that role's default loadout. A customization the owner adds joins every role's default loadout when it first becomes current, so everything the owner installs is on until the owner takes it out of a role (proposed).
- **Loadout manifest**: the pinned description of one role's loadout: the loadout plugin's files by hash, and each allowed tool's definition and schema hash.
- **Loadout plugin**: the one Agent Plugins 1.0 directory a session receives, generated from the manifest.
- **Blob**: file content stored once, named `sha256:<hex>` after its bytes.

Shared names: run states and the Needs you kinds `plugin_update` and `tool_changes` are proposed in ADR 0018; the event kind `tool.called` is proposed in ADR 0020. The stores, plugins and loadouts live in `src/server/customizations/`. PR #23 calls that module `src/server/capabilities/`; this spec proposes the rename, because *capabilities* means runtime capabilities in ADR 0010.

### Sources

| Source | The owner gives | The factory fetches |
|---|---|---|
| Archive | A `.zip` or `.tar.gz` upload and a name | The upload's bytes; the archive's SHA-256 is kept as provenance |
| Git | An HTTPS URL, a ref (branch, tag or commit), an optional path inside the repository, and a name | It resolves the ref to a commit once, then fetches that commit's tree: shallow, hooks off (`core.hooksPath` to an empty directory), no submodules, no LFS, held to PR #23's network guard rules (HTTPS, public connected address, no redirects). The commit id is the version's provenance; an update resolves the ref again |

Credentials (proposed): a GitHub repository covered by one of the owner's connections is read with the owner grant ([ADR 0022](../../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md), proposed), through the GitHub connector's `gitCredentials(purpose)` ([ADR 0015](../../adr/0015-one-connector-per-platform-and-azure-devops-writes.md)) with a read-only purpose, in memory, for one git command. Any other repository must be public and is read anonymously; ADR 0022 adds no other grant for it, so a private repository that no connection covers is refused (`NOT_PUBLIC`).

Limits (proposed, tunable, never zero): archive 10 MiB; unpacked 25 MiB; 500 files; 5 MiB per file; paths up to 200 bytes; each skill within PR #21's skill limits; a fetch or an upload is abandoned after 60 s.

### Import pipeline

Every import, first install or update, is one durable operation, as Sync is on `main`:

1. **Fetch** the bytes (archive) or the tree at the commit (Git).
2. **Unpack safely.** Refuse absolute paths, `..` segments, symbolic and hard links, device files, and two paths that differ only by case or Unicode normalization (Windows and macOS runners have case-insensitive file systems). Normalize paths to NFC with `/` separators. Enforce the limits.
3. **Detect the layout:** Agent Plugins 1.0 when the root (or the given path) holds `com.github.copilot/`, `skills/` or `mcp.json`; legacy when it holds `plugin.json`; otherwise `INVALID_PLUGIN` (`UNKNOWN_LAYOUT`).
4. **Normalize** into the 1.0 layout (next section). Bytes stay as fetched, except that a UTF-8 byte-order mark is removed from text parts.
5. **Take secrets out.** `mcp.json` is rewritten the way PR #23 imports MCP JSON: literal env and header values become secrets of the plugin's server, `${env:X}` and `${input:x}` become `${NAME}` references, and the stored file holds references only. No blob ever holds a secret value.
6. **Validate parts:** skills and MCP server definitions with PR #23's rules (`${NAME}` only in args, env values and header values); text parts as UTF-8, with bidirectional and zero-width characters flagged for the review.
7. **Hash** each file, then the tree. If the plugin already has a version with this tree hash, stop: no new version.
8. **Store** in one transaction: blobs, the version, its files and parts, and an MCP server version per server part, owned by the plugin version and not offered until that version is current. Then the literal values go to the vault as unconfirmed secrets of those servers; rejecting the version deletes them, and a literal value never replaces a secret the owner already set (the review shows it).
9. **Review.** A first install opens the install review. An update raises a `plugin_update` Needs you item. A plugin has at most one version in review; a newer import replaces the older one, recorded as replaced.

An interrupted import leaves nothing behind; the owner starts it again.

### Normalization and typed parts

| In Agent Plugins 1.0 | Part kind | Delivered to sessions |
|---|---|---|
| `skills/<name>/`, its `SKILL.md` and files | `skill` | Yes |
| each file under `com.github.copilot/rules/` | `instructions` | Yes |
| each file under `com.github.copilot/agents/` | `custom_agent` | Yes |
| each server entry in `mcp.json` | `mcp_server` | No: it becomes an MCP server in the store, served by the factory MCP gateway |
| each file under `com.github.copilot/hooks/` | `hook` | No: "Not used yet" |
| `com.github.copilot/lsp.json` | `language_server` | No: "Not used yet" |
| each file under `com.github.copilot/commands/` | `command` | No: "Not used yet" |

A legacy plugin's `plugin.json` entries map to the same kinds and its files move to the paths above, so both formats give the same normalized tree for the same parts. Other files stay in the version (they count toward its hash and show in the review) but no part delivers them. `plugin.json` itself is kept for provenance and never delivered.

### Plugin-owned MCP servers

Each `mcp_server` part becomes an MCP server in the store, owned by the plugin (proposed):

- **Name:** `<plugin>-<server>` by default. The install review lets the owner shorten it, because it becomes the first half of every tool name (`<server>__<tool>`, ADR 0017).
- **Changed only through the plugin.** Direct edits answer `409 PLUGIN_OWNED`. The owner sets secrets, lists tools and accepts listings as for any server.
- **Versions follow the plugin.** A plugin version that changes a server's definition carries a new server version. A changed target (URL origin, or command plus args) makes its secrets unconfirmed and clears its accepted listing, as PR #21 does.
- **Not offered** until its secrets are set and confirmed (`SECRET_UNSET`, `SECRET_UNCONFIRMED`) and a listing is accepted (`LISTING_NEEDED`). The plugin's skills, instructions and agents don't wait for its servers.
- **Local servers** run on the factory host. The install review names the command that will run there. The factory lists them and the gateway serves them, under ADR 0017 rules 10 and 11.
- **Lifecycle with the plugin.** Archiving, restoring or deleting the plugin does the same to its servers, under the same refusal rules. An update that drops a server leaves it serving the runs that pinned it; it is no longer offered, and it is deleted with its secrets once nothing references it.

### Versions, hashes and updates

**Tree hash** (proposed): `sha256:` and the hex SHA-256 of a listing with one line per file, sorted by the path's UTF-8 bytes, each line `<mode> <sha256 hex of the file> <path>` ending in a newline, where mode is `100755` for executable files and `100644` for the rest. The loadout plugin's tree uses the same function, in the factory and on the runner. A skill version keeps PR #23's content hash.

**Updates** are imports that end in review. They start when the owner uploads a new archive or clicks **Check for update**, or when the factory's check of each Git plugin's ref, every 24 hours (tunable, never zero), finds a new commit; the check only reads.

**The review diff** shows, against the current version: files added, removed and changed, hidden characters, parts added and removed, MCP servers added, removed or changed (with changed targets and the commands that will run on the factory host), secrets to set and, once the owner lists tools, tool changes. **Accept** makes the version current and supersedes the previous one, which runs that pinned it keep. **Reject** records the decision. Accept carries the version the owner reviewed against (`baseVersionId`); if another became current since, it answers `409 PLUGIN_CHANGED`.

### Default loadouts and Configure run

PR #23 keeps default loadouts per role (planner, implementer, reviewer) with skills and tools. This spec adds plugins:

- A customization the owner adds joins every role's default loadout when it first becomes current (proposed); the owner takes it out of a role in Settings. Built-ins keep the defaults the release seeds.
- A plugin in a role's defaults brings its delivered parts and all of its servers' accepted tools; the owner can take single tools out.
- Built-in tools are locked on (`REQUIRED_TOOL` if removed), as in PR #23. More than 25 tools in one role shows PR #21's warning.

**Configure run** lists, per role, every offered item; enabled items are pre-selected. The owner MAY select or deselect any item for this run. Items that aren't offered show their reason and fix (for example `SECRET_UNSET`: set the secret in Settings › MCP servers). **Start run** without Configure run uses the enabled items.

### Resolution at run start

The run engine resolves loadouts only when the run's runtime declares the customizations capability; it never branches on the runtime's name (ADR 0010 rule 4). In the transaction that creates the run, for each role:

1. Take the items the owner selected in Configure run, or the enabled items, and add the built-in tools the release gives that role.
2. Check that each selected item is still offered at the version the owner saw; otherwise answer `409 LOADOUT_CHANGED` with the items, and create nothing.
3. Skills: the current version's files.
4. Plugins: the current version's delivered parts, under prefixed names: `skills/<plugin>-<skill>/`, `com.github.copilot/rules/<plugin>-<file>`, `com.github.copilot/agents/<plugin>-<file>`. Where the runtime reads a name inside a file (spike P-1), the factory writes a derived blob with the prefixed name. The runner never edits content.
5. MCP tools: the accepted listing's definition and schema hash. The delivered name is `<server>__<tool>`, mapped as the [gateway spec](2026-11-29-factory-mcp-gateway-design.md) says (`TOOL_NAME_INVALID` when it can't be).
6. Check names, ignoring case: skill directories, rule files, agent names and tool names. A collision refuses the start with `422 LOADOUT_NAME_CONFLICT`, naming both items.
7. Write the manifest as canonical JSON (PR #23's canonical form for tool definitions), store it as a blob, and record `run_loadouts`, `run_loadout_items` and `run_loadout_files`.

From then on the run's loadouts never change. Sessions of the same role share one manifest.

### The loadout manifest

Illustrative:

```json
{
  "manifestVersion": 1,
  "runId": "run_01JDX3",
  "role": "implementer",
  "treeHash": "sha256:6e9b...",
  "files": [
    { "path": "skills/release-notes/SKILL.md", "blob": "sha256:9a02...", "size": 2210, "mode": "100644" },
    { "path": "skills/release-notes/scripts/collect.sh", "blob": "sha256:77d0...", "size": 812, "mode": "100755" },
    { "path": "skills/acme-tools-lint-fix/SKILL.md", "blob": "sha256:c4e8...", "size": 1630, "mode": "100644" },
    { "path": "com.github.copilot/rules/acme-tools-style.md", "blob": "sha256:0b5a...", "size": 940, "mode": "100644" },
    { "path": "com.github.copilot/agents/acme-tools-test-writer.md", "blob": "sha256:e19f...", "size": 1288, "mode": "100644" }
  ],
  "tools": [
    { "name": "get_run_context", "kind": "built_in", "schemaHash": "sha256:51aa...",
      "definition": { "name": "get_run_context", "description": "...", "inputSchema": { "type": "object" } } },
    { "name": "acme-tracker__create_ticket", "kind": "mcp", "schemaHash": "sha256:8c3d...",
      "definition": { "name": "create_ticket", "description": "...",
        "inputSchema": { "type": "object", "properties": { "title": { "type": "string" } }, "required": ["title"] } } }
  ],
  "sources": [
    { "kind": "skill", "name": "release-notes", "versionId": "skv_12", "hash": "sha256:41b0..." },
    { "kind": "plugin", "name": "acme-tools", "versionId": "plv_3", "hash": "sha256:d2c7..." },
    { "kind": "mcp_server", "name": "acme-tracker", "versionId": "msv_8", "listingId": "lst_5" }
  ]
}
```

The manifest holds only what the session sees: no secret, address, command or server definition. `definition` is the server's own definition, so the runner can check `schemaHash`; the session sees `name`, `definition.description` and `definition.inputSchema`. `sources` serves display (`factory-runner status`) and audit.

### The loadout plugin

What the runner writes for that manifest, mounted read-only at `/loadout`:

```text
/loadout/
  skills/
    release-notes/SKILL.md                skill from the store
    release-notes/scripts/collect.sh
    acme-tools-lint-fix/SKILL.md          plugin acme-tools, skill lint-fix
  com.github.copilot/
    rules/acme-tools-style.md             plugin acme-tools, rules file style.md
    agents/acme-tools-test-writer.md      plugin acme-tools, custom agent test-writer
```

There is no `mcp.json`, `hooks/`, `commands/` or `lsp.json`. The runner gives the session `/loadout` as its one plugin directory through the SDK (spike P-1); the fallback registers it in the Copilot home's configuration. Tools aren't files: the MCP shim registers them through the SDK ([gateway spec](2026-11-29-factory-mcp-gateway-design.md)).

### Runner: materializer and cache

For each lease, before the container starts:

1. `loadout.get` returns the manifest's blob reference; the runner fetches the manifest with `blob.get` and checks its hash.
2. Each file comes from the cache, or from `blob.get` in chunks of at most 512 KiB of bytes (so a reply fits one 1 MiB frame), checked against its SHA-256 before it is cached.
3. The runner writes the tree into a fresh directory (`<runner data>/sessions/<session id>/loadout/`), checks each path again (relative, no `..`, unique ignoring case) and the tree hash, and makes the files read-only.
4. It checks each tool's `schemaHash` against its `definition`, with the factory's canonical JSON.
5. It mounts the directory read-only at `/loadout`, next to `/workspace` and `/copilot-home` (BYOC spec), and creates the session with `/loadout` as its plugin directory.

The **cache** (proposed): content-addressed files under the runner's data directory, shared by every session and run on that runner, checked when stored and when used, capped at 2 GiB (tunable, never zero), evicting the least recently used blobs no live or parked session needs. A **parked session** keeps its loadout directory with its checkout and Copilot home; the tree hash is checked again before it resumes. Ending a session deletes its loadout directory; `factory-runner unpair` deletes the cache.

### What other runtimes get

Nothing. GitHub-managed runs get the repository's own customizations from GitHub; factory-managed runs and drafting get none (ADR 0010 rule 8). Their runtimes don't declare the customizations capability, so the portal shows no loadouts for them and the run engine resolves none.

## Records and invariants

Everything here is proposed. Migration: one timestamped migration under ADR 0021, `20261129120000-customizations-plugins-and-loadouts.sql`, which also retires PR #23's serial name `011-capability-stores.sql`.

### Tables

| Table | Columns | Notes |
|---|---|---|
| `plugins` | `id`, `user_id`, `name` (unique ignoring case), `source_kind` (`archive`, `git`), `source_url`, `source_ref`, `source_path`, `current_version_id`, `review_version_id`, `archived_at`, `last_checked_at` | The user key stays, as ADR 0011 allows |
| `plugin_versions` | `id`, `plugin_id`, `tree_hash` (unique per plugin), `format` (`agent_plugins_1`, `legacy`), `source_commit`, `archive_sha256`, `base_version_id`, `imported_at` | Triggers forbid UPDATE, as PR #23 does for versions |
| `plugin_version_decisions` | `version_id`, `decision` (`accepted`, `rejected`, `replaced`), `base_version_id`, `decided_at` | Append-only; with the two pointers on `plugins`, gives each version's state (M5) |
| `plugin_files` | `version_id`, `path`, `blob_hash`, `size`, `mode` | Key `(version_id, path)` |
| `plugin_parts` | `id`, `version_id`, `kind`, `name`, `path`, `delivered`, `mcp_server_version_id` | One row per typed part |
| `customization_blobs` | `hash` (key), `size`, `bytes`, `created_at` | Skill and plugin files, derived files, manifests |
| `default_loadout_plugins` | `user_id`, `role`, `plugin_id` | Next to PR #23's `default_loadout_*` tables |
| `run_loadouts` | `run_id`, `role`, `manifest_hash`, `resolved_at` | Key `(run_id, role)` |
| `run_loadout_items` | `run_id`, `role`, `kind` (`skill`, `plugin`, `mcp_tool`, `built_in_tool`), `source_id`, `version_id`, `delivered_name`, `hash`, `server_version_id`, `server_tool_name`, `definition_json` | The pinned allowlist the gateway reads; outlives a deleted source |
| `run_loadout_files` | `run_id`, `role`, `path`, `blob_hash`, `size`, `mode` | The loadout plugin's files |

### Changes to PR #23 before it merges

- The module becomes `src/server/customizations/` (proposed rename).
- `skill_files` keeps each path with a `blob_hash`; contents move to `customization_blobs`, so `blob.get` serves every file one way.
- `mcp_servers` gains `owner_plugin_id`, and `mcp_server_versions` gains `plugin_version_id`.
- Listings, declared tools and local servers change as the [gateway spec](2026-11-29-factory-mcp-gateway-design.md) says.

### Invariants

1. A blob's name is the SHA-256 of its bytes; versions and blobs never change.
2. A plugin has at most one current version and at most one version in review; only the owner's Accept makes a version current.
3. No secret value is stored in a blob, a version, a manifest or a run's records: only `${NAME}` references and vault references.
4. A run's loadouts are written in the transaction that creates the run, and never updated.
5. Names delivered to one role are unique, ignoring case.
6. Deleting a skill, plugin or MCP server is refused while a default loadout, or a run that isn't `completed`, `rejected`, `stopped` or `failed`, references one of its versions (`*_IN_USE`). Runs that ended keep names, versions and hashes in `run_loadout_items`.
7. A blob referenced by an existing version, or by a run that hasn't ended, is never collected.
8. `loadout.get` and `blob.get` answer only for a lease the runner holds at its current epoch, and `blob.get` only for blobs in that lease's manifest or that lease's held tool results (gateway spec).

## HTTP and protocol additions

All proposed. Owner-only, like PR #23's routes.

### Settings routes

| Route | Does |
|---|---|
| `GET /api/settings/plugins` | List: name, source, current version (short hash, date), parts summary, status (Ready, Needs secrets, Update in review, Archived) |
| `POST /api/settings/plugins/imports/archive` | Upload an archive (`application/zip` or `application/gzip`, with `?name=` for a new plugin or `?pluginId=` for an update); `202` with an operation id |
| `POST /api/settings/plugins/imports/git` | `{ name or pluginId, url, ref, path? }`; `202` with an operation id |
| `GET /api/settings/plugins/{id}` | Detail: versions, parts, owned MCP servers, decisions |
| `GET /api/settings/plugins/{id}/versions/{versionId}/review` | The review diff against the current version |
| `POST /api/settings/plugins/{id}/versions/{versionId}/accept` | `{ baseVersionId, serverNames?: { [server]: name } }`; the version becomes current |
| `POST /api/settings/plugins/{id}/versions/{versionId}/reject` | Records the decision; rejecting a first install removes the plugin |
| `POST /api/settings/plugins/{id}/check-update` | Git plugins: resolve the ref and import if the commit changed; `202` |
| `POST /api/settings/plugins/{id}/archive` and `.../restore`; `DELETE /api/settings/plugins/{id}` | As PR #23 does for skills |

The secrets of a plugin's servers use PR #23's routes (`PUT`, `DELETE` and confirm under `/api/settings/mcp-servers/{id}/secrets/{name}`), bound in the vault as `mcp-secret:<serverId>:<NAME>` (PR #21), and are never returned. `GET` and `PUT /api/copilot/default-loadouts` gain `plugins` per role, and `GET .../preview` resolves plugins and reports conflicts.

### Run options and start

PR #22's `GET /api/connections/{id}/run-options` gains loadouts for runtimes with the customizations capability:

```ts
// Illustrative.
type Role = "planner" | "implementer" | "reviewer";

interface LoadoutOption {
  kind: "skill" | "plugin" | "mcp_tool" | "built_in_tool";
  id: string;          // skill or plugin id, or the delivered tool name
  versionId: string;   // the version Start run would pin
  name: string;        // as the session would see it
  hash: string;        // tree or content hash (skill, plugin), schema hash (tool)
  selected: boolean;   // pre-selected: enabled for this role
  locked: boolean;     // built-in tools
  unavailable?: { code: string; fix: string };   // not offered, and why
}

interface RunLoadoutOptions {
  roles: Record<Role, LoadoutOption[]>;
  conflicts: { role: Role; name: string; items: string[] }[];
}
```

`POST /api/connections/{id}/runs` (StartRun) gains an optional `loadouts: Record<Role, { kind, id, versionId, hash }[]>`, exactly what Configure run showed as selected; without it, the factory uses the enabled items. `GET /api/runs/{id}` returns each role's pinned items with versions and short hashes.

### Runner-link messages

`loadout.get` and `blob.get` are the BYOC spec's names; their shapes are proposed here:

```ts
// Illustrative. JSON-RPC 2.0 over the runner link, from the runner to the factory.
interface LoadoutGetParams { leaseId: string; epoch: number }
interface LoadoutGetResult { runId: string; role: Role; manifest: { blob: string; size: number } }

interface BlobGetParams { leaseId: string; epoch: number; blob: string; offset: number }
interface BlobGetResult {
  blob: string;
  offset: number;
  size: number;   // of the whole blob
  data: string;   // base64 of at most 512 KiB of bytes, so a reply fits one 1 MiB frame
  done: boolean;
}
```

Errors carry a code in the JSON-RPC error's `data`: `LEASE_NOT_CURRENT` for a lease the runner no longer holds at the current epoch, with detail `LAPSED`, `REVOKED`, `MOVED` or `EPOCH_STALE`, as for every link message ([gateway spec](2026-11-29-factory-mcp-gateway-design.md)); `RUN_NOT_ACTIVE`; `BLOB_NOT_IN_LOADOUT`.

### Problem codes

| Code | Status | When |
|---|---|---|
| `PLUGIN_NAME_TAKEN` | 409 | The name exists, ignoring case |
| `PLUGIN_CHANGED` | 409 | Accept against a base version that is no longer current, or for a version a newer import replaced |
| `PLUGIN_IN_USE` | 409 | Delete while referenced (invariant 6); PR #23's `*_IN_USE` codes follow the same rule |
| `PLUGIN_OWNED` | 409 | A direct edit of a plugin-owned MCP server |
| `INVALID_PLUGIN` | 422 | With `details: [{ path, reason }]`; reasons `UNKNOWN_LAYOUT`, `UNSAFE_PATH`, `LINK_NOT_ALLOWED`, `NAME_COLLISION`, `TOO_LARGE`, `TOO_MANY_FILES`, `NOT_UTF8`, `INVALID_SKILL`, `INVALID_SERVER` |
| `PLUGIN_SOURCE_UNAVAILABLE` | 422 | The fetch failed: `PRIVATE_ADDRESS`, `REDIRECT_REFUSED`, `REF_NOT_FOUND`, `NOT_PUBLIC` (a private repository no connection covers), `TIMEOUT` |
| `LOADOUT_CHANGED` | 409 | Start run with an item no longer offered at the version the owner saw |
| `LOADOUT_NAME_CONFLICT` | 422 | Two items deliver the same name to one role |
| `REQUIRED_TOOL`, `INVALID_LOADOUT` | 422 | As in PR #23 |

Reasons an item isn't offered, shown in Configure run and the preview: PR #21's `SECRET_UNSET`, `SECRET_UNCONFIRMED`, `LISTING_NEEDED`, `TOOL_MISSING`, `SKILL_ARCHIVED` and `SERVER_ARCHIVED`, plus `PLUGIN_ARCHIVED`, `TOOL_CHANGED` (the gateway found a change the owner hasn't reviewed) and `TOOL_NAME_INVALID`.

## Failure handling and recovery

| Failure | What happens |
|---|---|
| A fetch, unpack or validation fails, or the factory restarts during an import | The operation fails with its reasons; nothing is stored; the owner starts it again |
| Two Accepts race | The second answers `409 PLUGIN_CHANGED` |
| An item changes between Configure run and Start run | `409 LOADOUT_CHANGED`; Configure run reloads |
| The link drops while the runner fetches blobs | The runner retries with the link's backoff; if it can't build the loadout, it declines or fails the lease with `LOADOUT_UNAVAILABLE`, and the run engine handles the lease (ADR 0019) |
| A blob's hash doesn't match | Discarded and fetched once more; a second mismatch fails the lease with `LOADOUT_HASH_MISMATCH`, logged as a defect |
| A cached blob, or a parked session's loadout directory, changed on disk | Found when used; rebuilt from the cache, or fetched again, before the session starts or resumes |

## Trust and permissions

- **Owner actions.** Install, accepting or rejecting an update, secrets, listings and deletes are explicit owner actions (ADR 0011 rule 7). The scheduled update check only reads.
- **Plugin text is untrusted.** Instructions, skills and agents can ask an agent to do anything its tools allow (a risk PR #21 names). The owner reviews every version, hidden characters are flagged, and commits and hashes are pinned, so a source can't change a plugin under the owner.
- **Safe fetching and unpacking:** path rules, no links, size limits, Git with hooks off and no submodules, HTTPS through the network guard, credentials only in memory.
- **No plugin code runs in the factory process.** Hooks, language servers and commands aren't used; a plugin's local MCP servers run only as gateway processes (ADR 0017 rules 10 and 11), and the review names their commands.
- **Read-only delivery.** `/loadout` is mounted read-only and every hash is checked, so a session can't change its loadout; the Copilot home stays writable (BYOC spec). Manifests, blobs and leases hold no MCP secret, address or command.
- **A repository can't widen the loadout:** its MCP servers, hooks and custom agents stay ignored (BYOC spec).

## Portal

Terms follow PR #20's control room (https://github.com/arolariu/software-factory/pull/20).

- **Settings › Plugins**, in the rail's Factory group between Skills and MCP servers: the list; **Install plugin** (Upload archive, or From a Git URL with a ref and an optional path); each plugin's page: source and commit, versions, parts marked "Delivered" or "Not used yet", owned MCP servers with secret and listing status, **Check for update**, Archive, Restore, Delete.
- **Install and update review**: the diff, hidden characters, the commands that will run on the factory host, secrets to set, server names, a **List tools** step per server once its secrets are set, then **Install** or **Accept update**, or **Reject**.
- **Needs you**: "The acme-tools update waits for review: 3 files changed, 1 new MCP server" (`plugin_update`), opening the review.
- **Settings › Default loadouts**: per role, Skills, Plugins, MCP tools and Built-in tools (locked); **Preview resolved loadouts** shows conflicts.
- **Configure run**, only for runtimes with the customizations capability: loadouts per role, pre-selected; unavailable items with reason and fix; PR #21's warning above 25 tools; conflicts block Start run until the owner deselects one side.
- **Run page**, side column: loadouts per role with versions and short hashes. PR #20's "declared, not verified" label goes: every tool is pinned by its hash.

## Proofs and spikes before building

| Spike | Shows | If it fails |
|---|---|---|
| P-1 Loadout plugin in a session | Through Rust SDK 2.0.4 in a session container, a session given `/loadout` (read-only) as its one plugin directory loads its skills under prefixed names, its rules and its custom agents; which name fields the runtime reads; whether a manifest file is needed | Register the directory through the Copilot home's configuration; if a name field can't be rewritten, prefix directories only and rely on the conflict check |
| P-2 Formats | At least three published plugins, in both formats, import, normalize to the expected parts and round-trip into a loadout plugin | Adjust the mapping table |
| P-3 Git sources | A pinned commit fetched from a public GitHub repository, a connected private one and a public repository on another host, with hooks off, no submodules, and the guard's address and redirect rules enforced on git's own connections | Archive upload only, for the hosts or rules that fail |
| P-4 Materialization on every runner host | Case-insensitive file systems, long paths, read-only bind mounts and the cache on Windows, macOS and Linux, together with BYOC Proof 6 | Shorter paths; copies instead of links |

The [BYOC proofs plan](../plans/2026-11-29-byoc-runner-proofs.md) gains P-1 and P-4 when it is next revised.

## Acceptance

1. Installing from an archive and from a Git URL at a commit each creates one version whose tree hash the runner recomputes; importing the same content again creates no version.
2. An Agent Plugins 1.0 plugin and a legacy plugin with the same parts normalize to the same parts and the same tree.
3. Unsafe archives (absolute path, `..`, link, case collision, over a limit) are refused with `INVALID_PLUGIN`, and nothing is stored.
4. A literal secret in a plugin's `mcp.json` ends up only in the vault: no blob, version, manifest or log holds it.
5. Hooks, language servers and commands are stored, shown as "Not used yet" and absent from every loadout plugin.
6. A plugin's MCP server without its secrets, or without an accepted listing, isn't offered, and Configure run shows the reason and the fix.
7. An update becomes current only after the owner's Accept; a `plugin_update` item appears; an Accept against a stale base answers `409 PLUGIN_CHANGED`.
8. Configure run pre-selects every enabled item per role; deselecting an item removes it from that role only; Start run pins version ids and hashes; changing a customization afterwards changes nothing in the run.
9. Two items that deliver the same name to one role refuse Start run with `LOADOUT_NAME_CONFLICT`, naming both.
10. A BYOC session's `/loadout` holds exactly the manifest's files, read-only; a tampered blob is refused; nothing MCP-related exists in the container.
11. A second session of the same role on the same runner fetches no blob it already has.
12. Deleting a customization pinned by an active run answers `409 *_IN_USE`; after the run ends, the delete succeeds and the Run page still shows the pinned names and hashes.
13. GitHub-managed and factory-managed runs, and drafting sessions, receive no manifest, files or tools.

## Left to the builder

- The archive library, and how uploads stream to disk before unpacking.
- Text diff rendering, and which file types count as text.
- How derived blobs for prefixed names are produced, within spike P-1's answer.
- When unreferenced blobs are collected, and the runner cache's file layout.
- Whether the runner copies or links files into a session's loadout directory, within spike P-4's answer.

## References

- [ADR 0016](../../adr/0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md) · [ADR 0017](../../adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md) · [ADR 0010](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md) · [ADR 0011](../../adr/0011-one-owner-per-factory-and-every-capability-on.md) · [ADR 0015](../../adr/0015-one-connector-per-platform-and-azure-devops-writes.md)
- [Factory MCP gateway design](2026-11-29-factory-mcp-gateway-design.md) · [Runtime contract design](2026-11-29-runtime-contract-design.md) · [Skill and MCP server stores design](2026-11-28-skill-and-mcp-server-stores-design.md) · [BYOC runner design](2026-11-29-byoc-runner-design.md) · [BYOC runner proofs](../plans/2026-11-29-byoc-runner-proofs.md)
- Diagrams: [L5 · Plugin install to session](../../architecture/diagrams/l5-plugin-install-to-session.md) · [M5 · Customization versions](../../architecture/diagrams/m5-customization-versions.md) · [S9 · MCP tool call](../../architecture/diagrams/s9-mcp-tool-call.md) · [C3b · Runner components](../../architecture/diagrams/c3b-runner-components.md)
- [Glossary](../../../GLOSSARY.md) · [Runtime capability matrix](../../architecture/runtime-capability-matrix.md) · PR #20: https://github.com/arolariu/software-factory/pull/20 · PR #23: https://github.com/arolariu/software-factory/pull/23
- GitHub Docs, checked 29 November 2026: [Plugin directories in the Copilot SDK](https://docs.github.com/en/copilot/how-tos/copilot-sdk/features/plugin-directories)
