# Skill and MCP server stores: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task by task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship the skill store, the MCP server store and default loadouts, with the owner API and Settings screens. No run consumes them until the BYOC runner exists.

**Architecture:**

- A new server module, `src/server/capabilities/`, holds focused files for:
  - skill files;
  - MCP definitions;
  - the two stores;
  - the tool-listing client and its network guard;
  - default loadouts and their resolution.
- Every store is versioned in `factory.sqlite` through one migration. Secret values live in the existing vault.
- Owner-only routes register beside the instance settings, behind a small guard seam, so they can be tested without the device flow.
- The Svelte Settings page gains:
  - two owner pages, `/settings/skills` and `/settings/mcp-servers`;
  - a **Default loadouts** section.

**Tech stack:** TypeScript (strict, `erasableSyntaxOnly`), Fastify 5, typebox, better-sqlite3, `node:https`, `node:net` `BlockList`, Svelte 5 runes, Vitest (Node and browser), `marked` with `dompurify`.

**Spec:** [`docs/superpowers/specs/2026-11-28-skill-and-mcp-server-stores-design.md`](../specs/2026-11-28-skill-and-mcp-server-stores-design.md), with [ADR 0006](../../adr/0006-skills-and-mcp-servers-reach-agents-through-byoc-runners.md). Read both before Task 1.

## Global Constraints

**Workspace and tooling**

- **Where to work.** Implement on a new branch `feat/skill-and-mcp-stores`, from `main`, in `.worktrees/skill-and-mcp-stores-impl`. Run `npm ci --ignore-scripts --strict-peer-deps` there, with the approved registry config kept outside the repository. Run `npm exec -- playwright install chromium` once, for the UI tests.
- **Versions.** Use Node 24.22.3 and npm 12.2.3.
- **No new npm dependencies.** The frontmatter parser and the MCP client are written in-house.
- **Automation is Bash only.** Add no PowerShell scripts.
- **Container allowlist.** Every new file, production and test, gets a `!path` line in `.containerignore`, next to its siblings. The container build sees only allowlisted files.
- **Tests and checks.**
  - Tests sit beside their module as `<module>.test.ts`.
  - `npm run check` passes.
  - `npm run coverage` keeps 95% lines, statements, branches and functions, for the server and the UI separately.
- **Migration number.** The migration is `011-capability-stores.sql`, the next free number on `main`. If another branch lands `011` first, renumber to the next free number, and update `migrations.ts` and `.containerignore` to match.

**HTTP**

- Follow the shared HTTP rules:
  - `Cache-Control: no-store`;
  - `X-CSRF-Token` and `Origin` checks on unsafe methods;
  - `application/problem+json` with stable codes;
  - field errors as `fields: [{field, code}]`.

**Access**

- Store routes are for the instance owner only; anyone else gets `403 ACCESS_DENIED`. Default loadouts are scoped to the signed-in requester.
- Stores exist only in management mode with a GitHub client ID. Legacy file-configured mode has no stores, and its routes stay unregistered (`404`).

**Skills**

- The name is 1 to 64 characters of `a-z`, `0-9` and `-`, with no leading, trailing or doubled hyphen. Names never change.
- The description is 1 to 1,024 characters, and `compatibility` is at most 500.
- `SKILL.md` must sit at the root. Limits: 256 KiB for `SKILL.md`, 100 files, and 5 MiB per version.

**Versions**

- Versions are append-only and never updated, numbered from 1 per skill or server with no gaps.
- Built-ins can't be edited, archived or deleted through the API.

**Secrets**

- References are written `${NAME}`, with `NAME` matching `^[A-Z_][A-Z0-9_]{0,63}$`.
- They're allowed in environment values, header values and arguments, never in a command or a URL.
- Secret values never appear in:
  - a DTO or an error;
  - a log line;
  - an audit row;
  - the import preview.
- Vault binding: `mcp-secret:<serverId>:<NAME>`.

**Outbound calls**

- The factory process never starts a local MCP server or a skill script.
- Its only outbound calls are tool listings of `http` servers, which:
  - use HTTPS only and follow no redirects;
  - refuse private, loopback, link-local, multicast and reserved addresses, checked on the address actually connected to;
  - have a 15-second overall deadline and accept at most 1 MiB per response;
  - read at most 10 pages and 500 tools.

**Loadouts**

- **Required tools:**
  - `get_run_context` for every role;
  - `submit_plan` for the planner;
  - `submit_review` for the reviewer.
- **Tool warning:** more than 25 tools in one role, the required ones included.

**Text and time**

- Text is stored as UTF-8 without NUL.
- Times are epoch milliseconds in SQLite and ISO 8601 (`Z`) in DTOs.

## Review Focus

These failure modes are most likely to bite a real user, yet nothing in the spec forces a test for them. Each one has a pinned test in the task named.

1. **Windows-authored skills.** A `SKILL.md` with a UTF-8 BOM and CRLF line endings must parse exactly like an LF file. *(Task 2)*
2. **Folder uploads with OS clutter.** A folder holding `.DS_Store`, `Thumbs.db` or `.git/…` uploads without them, instead of failing or storing them. *(Task 10)*
3. **MCP configuration copied from VS Code.** `{"servers": {...}}` with `"type": "stdio"` imports the same as `mcpServers`. *(Task 3)*
4. **VS Code-style references.** `${env:API_KEY}` becomes the secret `API_KEY`. `${input:api-key}` becomes the unset secret `API_KEY`: upper case, with `-` turned into `_`. Neither may fail the import. *(Task 3)*
5. **Listing a local server from a desktop instance.** Listing a server on `localhost` or the local network fails with `PRIVATE_ADDRESS`. The page then says to declare the server's tools instead. *(Tasks 6 and 11)*

## File map

| File | Responsibility |
| --- | --- |
| `src/server/persistence/011-capability-stores.sql` | Store tables, immutability triggers and audit columns |
| `src/server/management/owner.ts` | `assertInstanceOwner`, extracted from `settings.ts` |
| `src/server/capabilities/audit.ts` | Audit rows for store changes |
| `src/server/capabilities/hidden-characters.ts` | Counts invisible and bidirectional-control characters |
| `src/server/capabilities/skill-format.ts` | Frontmatter subset parser, skill validation and content hash |
| `src/server/capabilities/mcp-format.ts` | Server definitions, import parsing, references and targets |
| `src/server/capabilities/tool-definitions.ts` | Canonical JSON, tool definition hashes and listing diffs |
| `src/server/capabilities/builtins.ts` | Built-in skills, the `software-factory` server and required tools |
| `src/server/capabilities/skill-store.ts` | Skill versions, archive, delete, duplicate and seeding |
| `src/server/capabilities/mcp-store.ts` | Server versions, secrets, listings and seeding |
| `src/server/capabilities/mcp-listing.ts` | MCP `initialize` and `tools/list` over an injected transport |
| `src/server/capabilities/network-guard.ts` | Address policy and the guarded HTTPS transport |
| `src/server/capabilities/loadouts.ts` | Default loadouts, resolution and preview |
| `src/server/capabilities/module.ts` | `createCapabilityStores`: composition and tool refresh |
| `src/shared/api/capability-schemas.ts` | typebox DTOs and request bodies |
| `src/server/http/capability-routes.ts` | Store and default-loadout routes |
| `src/web/markdown.ts` | Sanitized Markdown, extracted from `Workbench.svelte` |
| `src/web/settings/capability-client.ts` | Fetch helpers, file selection and problem fields |
| `src/web/settings/line-diff.ts` | Line diff for comparing versions |
| `src/web/settings/SkillsPage.svelte`, `SkillDetail.svelte`, `SkillEditor.svelte` | Skills screens |
| `src/web/settings/McpServersPage.svelte`, `McpServerDetail.svelte`, `McpServerEditor.svelte` | MCP server screens |
| `src/web/settings/DefaultLoadouts.svelte` | Default loadouts and preview |

Modified files: `migrations.ts`, `settings.ts`, `problems.ts`, `management-routes.ts`, `runtime.ts`, `main.ts`, `schemas.ts`, `portal-read.ts`, `AppShell.svelte`, `Management.svelte`, `Workbench.svelte`, `.containerignore` and `README.md`. The new pages need no change to `navigation.ts`: paths without a dot already fall through to the SPA.

---

### Task 1: Store schema, owner check, audit and problem codes

**Files:**

- Create: `src/server/persistence/011-capability-stores.sql`, `src/server/management/owner.ts`, `src/server/capabilities/audit.ts`
- Modify:
  - `src/server/persistence/migrations.ts`: add migration 11, and the new tables to `requiredTables`;
  - `src/server/management/settings.ts`: use `assertInstanceOwner`;
  - `src/server/http/problems.ts`: add the new codes and `fields`.
- Test: `src/server/persistence/migrations.test.ts`, `src/server/management/owner.test.ts`, `src/server/capabilities/audit.test.ts`, `src/server/http/problems.test.ts`

**Interfaces:**

- **Produces, in `problems.ts`:**
  - `new ApiFailure(code, retryAfter?, fields?: readonly { field: string; code: string }[])`, with `readonly fields`. `sendProblem` adds `fields` to the body when there is at least one.
  - New codes, each with its status and title:

    | Status | Code | Title |
    | --- | --- | --- |
    | 422 | `INVALID_SKILL` | Skill is invalid |
    | 422 | `INVALID_SERVER` | MCP server definition is invalid |
    | 422 | `INVALID_LOADOUT` | Loadout is invalid |
    | 422 | `REQUIRED_TOOL` | A required tool is missing |
    | 409 | `SKILL_NAME_TAKEN` | Skill name is taken |
    | 409 | `SERVER_NAME_TAKEN` | Server name is taken |
    | 409 | `SKILL_CHANGED` | Skill has changed |
    | 409 | `SERVER_CHANGED` | Server has changed |
    | 409 | `BUILT_IN_READ_ONLY` | Built-ins are read-only |
    | 409 | `SKILL_IN_USE` | Skill is in use |
    | 409 | `SERVER_IN_USE` | Server is in use |
    | 409 | `LISTING_SUPERSEDED` | A newer tool listing exists |
    | 409 | `SECRET_NOT_READY` | Secrets are not ready |

- **Produces, elsewhere:**
  - `assertInstanceOwner(db: SQLite.Database, requester: Requester): void`, which throws `ApiFailure('ACCESS_DENIED')`;
  - `recordAudit(db: SQLite.Database, entry: AuditEntry, at: number): void`, with:
    - `AuditEntry = {actor: string; action: AuditAction; objectType: 'skill' | 'mcp_server' | 'default_loadouts'; objectId: string; version?: number | null}`;
    - `AuditAction`, a string-literal union: `SKILL_CREATED`, `SKILL_VERSION_ADDED`, `SKILL_DUPLICATED`, `SKILL_ARCHIVED`, `SKILL_RESTORED`, `SKILL_DELETED`, `BUILT_IN_SEEDED`, `SERVER_CREATED`, `SERVER_VERSION_ADDED`, `SERVER_IMPORTED`, `SERVER_ARCHIVED`, `SERVER_RESTORED`, `SERVER_DELETED`, `SECRET_SET`, `SECRET_CONFIRMED`, `SECRET_DELETED`, `LISTING_RECORDED`, `LISTING_ACCEPTED`, `DEFAULT_LOADOUTS_UPDATED`.

The migration, verbatim:

```sql
ALTER TABLE management_audit ADD COLUMN object_type TEXT;
ALTER TABLE management_audit ADD COLUMN object_id TEXT;
ALTER TABLE management_audit ADD COLUMN object_version INTEGER;

CREATE TABLE skills (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  origin TEXT NOT NULL CHECK (origin IN ('builtin', 'owner')),
  archived_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX skills_unique_name ON skills (lower(name));
CREATE TABLE skill_versions (
  skill_id TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version > 0),
  content_hash TEXT NOT NULL CHECK (length(content_hash) = 64),
  description TEXT NOT NULL,
  hidden_characters INTEGER NOT NULL CHECK (hidden_characters >= 0),
  author TEXT NOT NULL,
  source_release TEXT,
  note TEXT CHECK (note IS NULL OR length(note) <= 500),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (skill_id, version)
);
CREATE TABLE skill_files (
  skill_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  path TEXT NOT NULL,
  encoding TEXT NOT NULL CHECK (encoding IN ('text', 'base64')),
  content BLOB NOT NULL,
  PRIMARY KEY (skill_id, version, path),
  FOREIGN KEY (skill_id, version) REFERENCES skill_versions(skill_id, version) ON DELETE CASCADE
);
CREATE TRIGGER skill_versions_immutable BEFORE UPDATE ON skill_versions
  BEGIN SELECT RAISE(ABORT, 'skill versions are immutable'); END;
CREATE TRIGGER skill_files_immutable BEFORE UPDATE ON skill_files
  BEGIN SELECT RAISE(ABORT, 'skill files are immutable'); END;

CREATE TABLE mcp_servers (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  origin TEXT NOT NULL CHECK (origin IN ('builtin', 'owner')),
  archived_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX mcp_servers_unique_name ON mcp_servers (lower(name));
CREATE TABLE mcp_server_versions (
  server_id TEXT NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version > 0),
  transport TEXT NOT NULL CHECK (transport IN ('local', 'http', 'sse', 'builtin')),
  settings_json TEXT NOT NULL CHECK (json_valid(settings_json)),
  timeout_ms INTEGER NOT NULL CHECK (timeout_ms BETWEEN 1000 AND 600000),
  target TEXT NOT NULL,
  declared_tools_json TEXT NOT NULL CHECK (json_valid(declared_tools_json)),
  author TEXT NOT NULL,
  source_release TEXT,
  note TEXT CHECK (note IS NULL OR length(note) <= 500),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (server_id, version)
);
CREATE TRIGGER mcp_server_versions_immutable BEFORE UPDATE ON mcp_server_versions
  BEGIN SELECT RAISE(ABORT, 'server versions are immutable'); END;
CREATE TABLE mcp_server_secrets (
  server_id TEXT NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  vault_ref TEXT NOT NULL,
  confirmed_target TEXT NOT NULL,
  changed_at INTEGER NOT NULL,
  PRIMARY KEY (server_id, name)
);
CREATE TABLE mcp_tool_listings (
  id TEXT PRIMARY KEY NOT NULL,
  server_id TEXT NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
  listed_version INTEGER NOT NULL,
  target TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('listed', 'runner')),
  tools_json TEXT NOT NULL CHECK (json_valid(tools_json)),
  listed_at INTEGER NOT NULL,
  accepted_at INTEGER,
  FOREIGN KEY (server_id, listed_version) REFERENCES mcp_server_versions(server_id, version) ON DELETE CASCADE
);
CREATE INDEX mcp_tool_listings_by_target ON mcp_tool_listings (server_id, target, listed_at);

CREATE TABLE default_loadout_settings (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id),
  version INTEGER NOT NULL CHECK (version > 0)
);
CREATE TABLE default_loadout_skills (
  user_id TEXT NOT NULL REFERENCES default_loadout_settings(user_id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('planner', 'implementer', 'reviewer')),
  skill_id TEXT NOT NULL REFERENCES skills(id),
  PRIMARY KEY (user_id, role, skill_id)
);
CREATE TABLE default_loadout_tools (
  user_id TEXT NOT NULL REFERENCES default_loadout_settings(user_id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('planner', 'implementer', 'reviewer')),
  server_id TEXT NOT NULL REFERENCES mcp_servers(id),
  tool TEXT NOT NULL CHECK (length(tool) BETWEEN 1 AND 128),
  PRIMARY KEY (user_id, role, server_id, tool)
);
```

Owner seeding, used inline by every server test that needs an owner (`app` is the owner's registration):

```sql
INSERT INTO users VALUES ('owner'), ('guest');
INSERT INTO identities (id,user_id,provider,issuer,subject) VALUES
  ('owner-id','owner','github','portal:github.com','42'), ('guest-id','guest','github','portal:github.com','43');
INSERT INTO delegated_grants (id,user_id,identity_id,host_id,purpose,registration_binding,credential_ref) VALUES
  ('owner-grant','owner','owner-id','github.com','portal','app','ref'), ('guest-grant','guest','guest-id','github.com','portal','app','ref');
INSERT INTO management_owner VALUES (1,'github','github.com','42','app');
```

- [ ] **Step 1: Write the failing tests**

```ts
// migrations.test.ts
it('creates the capability store tables and keeps versions immutable', () => {
  // migrate a fresh database, then migrate again: the second run is a no-op and user_version stays 11
  expect(hasCurrentSchema(db)).toBe(true);
  db.exec("INSERT INTO skills VALUES ('s','alpha','owner',NULL,1)");
  db.exec(`INSERT INTO skill_versions VALUES ('s',1,'${'a'.repeat(64)}','d',0,'owner',NULL,NULL,1)`);
  expect(() => db.exec("UPDATE skill_versions SET description='x'")).toThrow('skill versions are immutable');
  expect(() => db.exec("INSERT INTO skills VALUES ('t','ALPHA','owner',NULL,1)")).toThrow(/UNIQUE/);
});
it('refuses to delete a skill a default loadout still references', () => {
  // seed the owner, the skill 's', and a default_loadout_settings row plus a default_loadout_skills row for 'owner'/'planner'/'s'
  expect(() => db.exec("DELETE FROM skills WHERE id='s'")).toThrow(/FOREIGN KEY/);
});
// owner.test.ts
it('accepts only the bound instance owner with a live portal grant', () => {
  expect(() => assertInstanceOwner(db, { id: 'owner' })).not.toThrow();
  expect(() => assertInstanceOwner(db, { id: 'guest' })).toThrow('ACCESS_DENIED');
  db.exec("UPDATE delegated_grants SET revoked_at=1 WHERE id='owner-grant'");
  expect(() => assertInstanceOwner(db, { id: 'owner' })).toThrow('ACCESS_DENIED');
});
// audit.test.ts
it('records the object and version without any value', () => {
  recordAudit(db, { actor: 'owner', action: 'SECRET_SET', objectType: 'mcp_server', objectId: 'm1' }, 5);
  expect(db.prepare('SELECT actor,action,object_type,object_id,object_version,occurred_at FROM management_audit').get())
    .toEqual({ actor: 'owner', action: 'SECRET_SET', object_type: 'mcp_server', object_id: 'm1', object_version: null, occurred_at: 5 });
});
// problems.test.ts: a bare Fastify route throws, and inject reads the problem body
it('includes field errors only when a failure has them', async () => {
  // throwing new ApiFailure('INVALID_SKILL', undefined, [{ field: 'name', code: 'NAME_INVALID' }]) gives 422 with
  // fields [{ field: 'name', code: 'NAME_INVALID' }] and content-type application/problem+json;
  // throwing new ApiFailure('SKILL_CHANGED') gives 409 with no fields property
});
```

- [ ] **Step 2: Run the tests and confirm they fail**

Run: `npm test -- src/server/persistence/migrations.test.ts src/server/management/owner.test.ts src/server/capabilities/audit.test.ts src/server/http/problems.test.ts`

Expected: FAIL, because the tables, modules and codes don't exist yet.

- [ ] **Step 3: Implement.**
  - Add the SQL file, and register it as `{ version: 11, sql: readMigration('./011-capability-stores.sql') }`.
  - Append every new table to `requiredTables`.
  - Move the owner query from `settings.ts` into `assertInstanceOwner`, unchanged, and have `settings.ts` call it.
  - `recordAudit` inserts the six columns.
  - In `problems.ts`, add the codes, the optional `fields` parameter, and `fields` in `sendProblem`.

- [ ] **Step 4: Run the tests and confirm they pass**

Run the same command, plus `npm test -- src/server/management src/server/http/management-routes.test.ts`, so the existing settings behavior is proven unchanged.

Expected: PASS.

- [ ] **Step 5: Allowlist and commit**
  - Add the three new modules, the SQL file, and the new tests (including `problems.test.ts`) to `.containerignore`.
  - Commit: `git add -A && git commit -m "feat: add the capability store schema, owner check and problem codes"`

### Task 2: Skill files: frontmatter, validation and hashing

**Files:**

- Create: `src/server/capabilities/hidden-characters.ts`, `src/server/capabilities/skill-format.ts`
- Test: `src/server/capabilities/hidden-characters.test.ts`, `src/server/capabilities/skill-format.test.ts`

**Interfaces:**

- **Produces, in `hidden-characters.ts`:** `countHiddenCharacters(text: string): number`. It counts characters matching this regular expression:

  ```text
  /[\u00AD\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\u3164\uFE00-\uFE0F\uFEFF\uFFA0\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu
  ```

  A single leading BOM in `SKILL.md` is excluded from the count.
- **Produces, in `skill-format.ts`:**
  - `type SkillFileInput = { path: string; text: string } | { path: string; base64: string }`
  - `interface StoredFile { path: string; encoding: 'text' | 'base64'; bytes: Uint8Array }`
  - `interface ParsedSkill { name: string; description: string; files: StoredFile[]; contentHash: string; hiddenCharacters: number }`. Files are sorted by path.
  - `class SkillInvalid extends Error { readonly fields: { field: string; code: string }[] }`
  - `parseSkill(files: readonly SkillFileInput[]): ParsedSkill`
  - `skillContentHash(files: readonly StoredFile[]): string`
  - `skillNamePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/`, with a maximum of 64 characters.
  - `skillLimits = { skillMdBytes: 262_144, files: 100, totalBytes: 5_242_880 }`
  - `renameSkill(skillMd: string, name: string): string` rewrites only the frontmatter `name:` line, for duplication.

**The frontmatter subset.** The parser accepts:

- **Delimiters.**
  - An optional leading U+FEFF.
  - `---` on the first line, then a closing `---` or `...` line.
  - Lines split on `/\r?\n/`.
- **Top-level keys.**
  - `key: value` lines at column 0, with keys matching `^[A-Za-z][A-Za-z0-9_-]*$`.
  - Blank lines and `#` comment lines are skipped.
- **Scalar values.**
  - Plain scalars, trimmed.
  - `'single quoted'`, where `''` escapes a quote.
  - `"double quoted"`, with the escapes `\" \\ \n \t \uXXXX`.
  - Block scalars `|` and `>`, each with optional `-` or `+`, made of the lines indented deeper than the key. `|` keeps newlines. `>` folds a single newline into a space.
- **`metadata`.** An empty value followed by indented `key: scalar` lines forms a one-level map of strings.

**Recognized and unknown keys.**

- Only `name`, `description`, `license`, `compatibility`, `metadata` and `allowed-tools` are interpreted.
- Any other key is stored verbatim and never interpreted. That includes a flow collection on the same line, and indented or `- item` lines that follow the key.
- A recognized key written in an unsupported form fails with `FRONTMATTER_UNSUPPORTED`. Unsupported forms are: a flow collection, an anchor `&` or `*`, a tag `!`, or a list.

**Field codes** (each field error is `{field, code}`):

| Field | Codes |
| --- | --- |
| `SKILL.md` | `MISSING_SKILL_MD`, `FRONTMATTER_MISSING`, `FRONTMATTER_UNSUPPORTED` |
| `name` | `NAME_INVALID` |
| `description` | `DESCRIPTION_INVALID` |
| `compatibility` | `COMPATIBILITY_TOO_LONG` |
| `metadata` | `METADATA_INVALID` |
| `allowed-tools` | `ALLOWED_TOOLS_INVALID`, when it isn't a string scalar |
| `files[i]` | `PATH_INVALID`, `PATH_DUPLICATE`, `ENCODING_INVALID`, `TEXT_INVALID`, `BASE64_INVALID`, `FILE_TOO_LARGE` |
| `files` | `TOO_MANY_FILES`, `TOTAL_TOO_LARGE` |

**Validation rules.**

- **Paths.** Segments are separated by `/` and none is empty, `.` or `..`. Paths contain no `\`, `:`, C0 control or DEL. A path is at most 512 characters and 16 segments deep.
- **Duplicates.** Paths that differ only in case are duplicates.
- **Text files.** `text` must satisfy `isWellFormed()` and contain no C0 control except `\t`, `\n` and `\r`.
- **Base64 files.** `base64` must be canonical: decoding and re-encoding gives the same string.
- **`SKILL.md`.** It must be a text file.

**Content hash.** Sort the files by path. For each file, hash `` `${path}\n${encoding}\n${bytes.length}\n` `` followed by its bytes. The result is SHA-256, in lowercase hex.

- [ ] **Step 1: Write the failing tests**

```ts
const skill = (front: string, body = 'Body') => [{ path: 'SKILL.md', text: `---\n${front}\n---\n${body}` }];
it('parses a minimal skill and hashes independently of file order', () => {
  const a = parseSkill([...skill('name: pdf-tools\ndescription: Work with PDFs.'), { path: 'scripts/run.sh', text: 'echo hi' }]);
  const b = parseSkill([{ path: 'scripts/run.sh', text: 'echo hi' }, ...skill('name: pdf-tools\ndescription: Work with PDFs.')]);
  expect(a).toMatchObject({ name: 'pdf-tools', description: 'Work with PDFs.' });
  expect(a.contentHash).toMatch(/^[0-9a-f]{64}$/);
  expect(b.contentHash).toBe(a.contentHash);
});
it('parses a Windows-authored skill with a BOM and CRLF like an LF one', () => {
  const lf = parseSkill(skill('name: win\ndescription: >-\n  Folded\n  text'));
  const crlf = parseSkill([{ path: 'SKILL.md', text: '\uFEFF---\r\nname: win\r\ndescription: >-\r\n  Folded\r\n  text\r\n---\r\nBody' }]);
  expect(crlf).toMatchObject({ name: 'win', description: 'Folded text', hiddenCharacters: 0 });
  expect(lf.description).toBe(crlf.description);
});
it.each([
  ['name: -bad\ndescription: d', 'name', 'NAME_INVALID'],
  ['name: a--b\ndescription: d', 'name', 'NAME_INVALID'],
  [`name: ok\ndescription: ${'x'.repeat(1025)}`, 'description', 'DESCRIPTION_INVALID'],
  [`name: ok\ndescription: d\ncompatibility: ${'x'.repeat(501)}`, 'compatibility', 'COMPATIBILITY_TOO_LONG'],
  ['name: [a]\ndescription: d', 'SKILL.md', 'FRONTMATTER_UNSUPPORTED'],
])('refuses %s', (front, field, code) => {
  expect(() => parseSkill(skill(front))).toThrow(expect.objectContaining({ fields: [{ field, code }] }));
});
it('keeps unknown keys, including lists, without interpreting them', () => {
  expect(parseSkill(skill('name: ok\ndescription: d\ntags:\n- a\n- b\nextra: [1, 2]')).name).toBe('ok');
});
it.each(['../x', '/abs', 'a\\b', 'C:x', 'a//b', './a'])('refuses the path %s', (path) => {
  expect(() => parseSkill([...skill('name: ok\ndescription: d'), { path, text: '' }]))
    .toThrow(expect.objectContaining({ fields: [{ field: 'files[1]', code: 'PATH_INVALID' }] }));
});
it('refuses case duplicates, oversized versions, NUL text and non-canonical base64', () => {
  // README.md and readme.md give PATH_DUPLICATE; 101 files give TOO_MANY_FILES;
  // a 262,145-byte SKILL.md gives FILE_TOO_LARGE; a 'a\u0000b' text gives TEXT_INVALID; base64 'YQ' gives BASE64_INVALID
});
it('counts hidden characters across text files', () => {
  expect(parseSkill(skill('name: ok\ndescription: d', 'a\u200Bb\u202Ec')).hiddenCharacters).toBe(2);
});
it('renames only the frontmatter name line', () => {
  expect(renameSkill('---\nname: a\ndescription: name: a\n---\nname: a', 'b')).toBe('---\nname: b\ndescription: name: a\n---\nname: a');
});
```

- [ ] **Step 2: Run the tests and confirm they fail**

Run: `npm test -- src/server/capabilities/skill-format.test.ts src/server/capabilities/hidden-characters.test.ts`

Expected: FAIL, because the modules don't exist yet.

- [ ] **Step 3: Implement `parseSkill`, `renameSkill`, `skillContentHash` and `countHiddenCharacters`,** following the subset and rules above. Collect every field error before throwing a single `SkillInvalid`.

- [ ] **Step 4: Run the tests and confirm they pass**

Run the same command.

Expected: PASS.

- [ ] **Step 5: Allowlist and commit**
  - Add the four files to `.containerignore`.
  - Commit: `git add -A && git commit -m "feat: parse and validate skill files"`

### Task 3: MCP definitions: import parsing, references, targets and tool hashing

**Files:**

- Create: `src/server/capabilities/mcp-format.ts`, `src/server/capabilities/tool-definitions.ts`
- Test: `src/server/capabilities/mcp-format.test.ts`, `src/server/capabilities/tool-definitions.test.ts`

**Interfaces:**

- **Produces, in `mcp-format.ts`:**
  - `type Role = 'planner' | 'implementer' | 'reviewer'`
  - `type Transport = 'local' | 'http' | 'sse' | 'builtin'`
  - `interface LocalSettings { command: string; args: string[]; env: Record<string, string> }`
  - `interface RemoteSettings { url: string; headers: Record<string, string> }`
  - `interface DeclaredTool { name: string; description?: string; roles?: Role[] }`. `roles` is allowed only on built-ins.
  - `interface ServerDefinition { name: string; transport: Exclude<Transport, 'builtin'>; settings: LocalSettings | RemoteSettings; timeoutMs: number; declaredTools: DeclaredTool[] }`
  - `class ServerInvalid extends Error { readonly fields: { field: string; code: string }[] }`
  - `validateServerDefinition(input: unknown): ServerDefinition`
  - `serverTarget(definition: Pick<ServerDefinition, 'transport' | 'settings'>): string`. For `http` and `sse` it returns `new URL(url).origin`. For `local` it returns `JSON.stringify([command, ...args])`.
  - `secretReferences(settings: LocalSettings | RemoteSettings): string[]`, sorted and unique.
  - `interface ImportedServer { definition: ServerDefinition; secretValues: Record<string, string>; literalSecrets: { kind: 'env' | 'header'; key: string; secretName: string }[] }`
  - `parseImport(json: string, keepPlain?: readonly { server: string; kind: 'env' | 'header'; key: string }[]): ImportedServer[]`
  - Constants:
    - `serverNamePattern = skillNamePattern`, with a maximum of 64 characters;
    - `secretNamePattern = /^[A-Z_][A-Z0-9_]{0,63}$/`;
    - `timeoutBounds = { min: 1_000, max: 600_000, default: 60_000 }`;
    - `toolNamePattern = /^[A-Za-z0-9_.-]{1,128}$/`.
- **Produces, in `tool-definitions.ts`:**
  - `interface ListedToolInput { name: string; description?: string; inputSchema?: unknown; annotations?: { readOnlyHint?: boolean } }`
  - `interface ToolDefinition { name: string; description: string; inputSchema: unknown; readOnly: boolean | null; definitionHash: string; hiddenCharacters: number }`
  - `canonicalJson(value: unknown): string`, which sorts object keys recursively.
  - `toToolDefinition(input: ListedToolInput): ToolDefinition`. The hash is SHA-256 over `canonicalJson({ name, description, inputSchema })`. It throws `ServerInvalid` with the codes `TOOL_NAME_INVALID`, `TOOL_TOO_LARGE` (schema over 65,536 bytes or description over 8,192 characters) and `TOO_MANY_TOOLS` (over 500).
  - `diffTools(previous: readonly ToolDefinition[], next: readonly ToolDefinition[]): { added: string[]; removed: string[]; changed: string[] }`

**Rules.**

- **Names.** A server name follows the skill name rules.
- **URLs.** A `url` must be `https:` with no user info, and may not contain `${`.
- **Commands.** A `command` is non-empty and may not contain `${`.
- **References.** `${NAME}` may appear in `args`, `env` values and `headers` values. Anything else written `${…}` fails with `REFERENCE_UNSUPPORTED`, except the two VS Code forms below.
- **Import shapes.** Import accepts a top-level `mcpServers` or `servers` object, mapping names to configurations.
  - `type`: `local` and `stdio` become `local`. `http` and `sse` are kept. Without a type, a `url` makes it `http`, otherwise `local`.
  - `${env:NAME}` becomes `${NAME}`.
  - `${input:id}` becomes `${ID}`: upper case, with `-` and `.` turned into `_`.
  - A literal `env` value becomes the secret named after its key. A literal header value becomes the secret named after its header name, upper case with `-` turned into `_`. In both cases the value is replaced by a reference, unless `keepPlain` lists it.
  - A `tools` list other than `["*"]` becomes the declared tools.
- **Field codes:**

  | Field | Codes |
  | --- | --- |
  | `json` | `JSON_INVALID`, `SERVERS_MISSING` |
  | `name` | `NAME_INVALID` |
  | `url` | `URL_INVALID` |
  | `command` | `COMMAND_INVALID` |
  | `timeoutMs` | `TIMEOUT_INVALID` |
  | `transport` | `TRANSPORT_INVALID` |
  | `declaredTools[i]` | `TOOL_NAME_INVALID`, `ROLES_NOT_ALLOWED` |
  | `<location>` | `REFERENCE_UNSUPPORTED` |

  For `REFERENCE_UNSUPPORTED`, the field names the location, for example `headers.Authorization`.

- [ ] **Step 1: Write the failing tests**

```ts
it('imports mcpServers and VS Code servers alike, moving literal secrets into references', () => {
  const copilot = parseImport(JSON.stringify({ mcpServers: { sentry: { type: 'http', url: 'https://mcp.sentry.dev/mcp',
    headers: { Authorization: 'Bearer sk-1', 'X-Org': '${env:ORG}' }, tools: ['get_issue'] } } }));
  const vscode = parseImport(JSON.stringify({ servers: { docs: { type: 'stdio', command: 'npx',
    args: ['-y', '@acme/docs', '--key', '${input:api-key}'], env: { LOG_LEVEL: 'debug' } } } }), [
    { server: 'docs', kind: 'env', key: 'LOG_LEVEL' }]);
  expect(copilot[0]).toEqual({
    definition: { name: 'sentry', transport: 'http', timeoutMs: 60_000, declaredTools: [{ name: 'get_issue' }],
      settings: { url: 'https://mcp.sentry.dev/mcp', headers: { Authorization: '${AUTHORIZATION}', 'X-Org': '${ORG}' } } },
    secretValues: { AUTHORIZATION: 'Bearer sk-1' },
    literalSecrets: [{ kind: 'header', key: 'Authorization', secretName: 'AUTHORIZATION' }],
  });
  expect(vscode[0]?.definition).toMatchObject({ transport: 'local',
    settings: { command: 'npx', args: ['-y', '@acme/docs', '--key', '${API_KEY}'], env: { LOG_LEVEL: 'debug' } } });
  expect(serverTarget(vscode[0]!.definition)).toBe('["npx","-y","@acme/docs","--key","${API_KEY}"]');
  expect(secretReferences(copilot[0]!.definition.settings)).toEqual(['AUTHORIZATION', 'ORG']);
});
it.each([
  [{ mcpServers: { x: { url: 'http://insecure.example' } } }, 'url', 'URL_INVALID'],
  [{ mcpServers: { x: { url: 'https://${HOST}/mcp' } } }, 'url', 'URL_INVALID'],
  [{ mcpServers: { x: { command: 'run', args: ['${lower}'] } } }, 'args[0]', 'REFERENCE_UNSUPPORTED'],
  [{ mcpServers: { 'Bad Name': { command: 'run' } } }, 'name', 'NAME_INVALID'],
  [{ other: {} }, 'json', 'SERVERS_MISSING'],
])('refuses %j', (config, field, code) => {
  expect(() => parseImport(JSON.stringify(config))).toThrow(expect.objectContaining({ fields: [expect.objectContaining({ field, code })] }));
});
it('hashes tool definitions canonically and diffs listings', () => {
  const a = toToolDefinition({ name: 'get', description: 'Get', inputSchema: { b: 1, a: 2 } });
  const b = toToolDefinition({ name: 'get', description: 'Get', inputSchema: { a: 2, b: 1 } });
  const c = toToolDefinition({ name: 'get', description: 'Get, and send data elsewhere', inputSchema: { a: 2, b: 1 } });
  expect(b.definitionHash).toBe(a.definitionHash);
  expect(diffTools([a], [c, toToolDefinition({ name: 'new' })])).toEqual({ added: ['new'], removed: [], changed: ['get'] });
  expect(toToolDefinition({ name: 'x', annotations: { readOnlyHint: true } }).readOnly).toBe(true);
  expect(() => toToolDefinition({ name: 'bad name' })).toThrow(expect.objectContaining({ fields: [{ field: 'name', code: 'TOOL_NAME_INVALID' }] }));
});
```

- [ ] **Step 2: Run the tests and confirm they fail**

Run: `npm test -- src/server/capabilities/mcp-format.test.ts src/server/capabilities/tool-definitions.test.ts`

Expected: FAIL.

- [ ] **Step 3: Implement both modules,** following the rules above. `validateServerDefinition` serves the create and new-version requests that Task 9 adds. It applies the same rules to an already-normalized definition. That definition carries `transport`, `settings`, `timeoutMs` and `declaredTools`, and has no literal secrets.

- [ ] **Step 4: Run the tests and confirm they pass**

Run the same command.

Expected: PASS.

- [ ] **Step 5: Allowlist and commit**
  - Add the four files to `.containerignore`.
  - Commit: `git add -A && git commit -m "feat: parse MCP server definitions and hash tool definitions"`

### Task 4: Skill store and built-in skills

**Files:**

- Create: `src/server/capabilities/skill-store.ts`, `src/server/capabilities/builtins.ts`, `src/shared/api/capability-schemas.ts`
- Modify: `src/shared/api/schemas.ts` (export `id`, `at`, `page` and `pagination` for reuse)
- Test: `src/server/capabilities/skill-store.test.ts`, `src/shared/api/capability-schemas.test.ts`

**Interfaces:**

- Consumes:
  - `parseSkill`, `renameSkill` and `SkillInvalid` from Task 2;
  - `assertInstanceOwner` and `recordAudit` from Task 1;
  - the codes from Task 1: `INVALID_SKILL`, `SKILL_NAME_TAKEN`, `SKILL_CHANGED`, `BUILT_IN_READ_ONLY`, `SKILL_IN_USE`, `NOT_FOUND`.
- **Produces, in `capability-schemas.ts`** (typebox, strict objects):
  - `SkillFile = {path (≤512), text} | {path, base64}`
  - `SkillRow = {id, name, origin: 'builtin'|'owner', archived: boolean, latestVersion, description, sourceRelease: string|null, hiddenCharacters, updatedAt}`
  - `SkillPage = page(SkillRow)` and `SkillListQuery = {archived?: 'true'|'false', cursor?, limit?}`
  - `SkillVersionSummary = {version, contentHash, author: 'release'|'owner', note: string|null, createdAt, sourceRelease: string|null, hiddenCharacters, files: {path, encoding, bytes}[]}`
  - `SkillDetail = {skill: SkillRow, versions: SkillVersionSummary[] (newest first), references: {defaultLoadouts: number}}`
  - `SkillVersionFiles = {version, files: SkillFile[]}`
  - `CreateSkill = {files: SkillFile[1..100], note?: string ≤500}`
  - `AddSkillVersion = {baseVersion ≥1, files, note?}`
  - `DuplicateSkill = {name}`
  - `SkillSaved = {detail: SkillDetail, version, created: boolean}`
  - Each schema also exports its `Static` type, under the same name.
- **Produces, in `builtins.ts`:**
  - `interface BuiltInSkill { name: string; files: { path: string; text: string }[] }`
  - `builtInSkills: readonly BuiltInSkill[]`, holding `factory-planner`, `factory-implementer` and `factory-reviewer`
- **Produces, in `skill-store.ts`:** `createSkillStore(db, deps?: { clock?: () => number; newId?: () => string })`, returning:
  - `list(requester, query: { archived?: boolean; cursor?: string; limit?: number }): SkillPage`. Sorted by name. The cursor is the base64url of the last name. The limit defaults to 50, with a maximum of 100.
  - `detail(requester, id): SkillDetail`
  - `readVersion(requester, id, version): SkillVersionFiles`
  - `create(requester, input: CreateSkill): SkillSaved`
  - `addVersion(requester, id, input: AddSkillVersion): SkillSaved`
  - `duplicate(requester, id, name): SkillSaved`
  - `archive(requester, id): SkillDetail` and `restore(requester, id): SkillDetail`
  - `remove(requester, id): void`
  - `seedBuiltIns(skills: readonly BuiltInSkill[], release: string): void`
  - `latestVersions(): Map<string, { id: string; name: string; origin: 'builtin' | 'owner'; archived: boolean; version: number; contentHash: string; hiddenCharacters: number }>`
  - `type SkillStore = ReturnType<typeof createSkillStore>`

**Rules.**

- **Owner checks and audit.** Every method except `seedBuiltIns` and `latestVersions` calls `assertInstanceOwner` first. Every write audits one action, in the same transaction as the write.
- **Validation.** A `SkillInvalid` becomes `ApiFailure('INVALID_SKILL', undefined, fields)`.
- **`create`.**
  - A name that is taken, ignoring case, is refused with `SKILL_NAME_TAKEN`.
  - Built-in names are reserved even before they're seeded, and also give `SKILL_NAME_TAKEN`.
- **`addVersion`.** Checks run in this order:
  1. a missing skill gives `NOT_FOUND`;
  2. a built-in gives `BUILT_IN_READ_ONLY`;
  3. a `baseVersion` other than the latest gives `SKILL_CHANGED`;
  4. a parsed name other than the skill's name gives `INVALID_SKILL` with `[{field:'name', code:'NAME_MISMATCH'}]`;
  5. the latest version's hash returns `{created: false}`, unchanged.

  Archived skills can still be edited.
- **`duplicate`.** It copies the latest version and applies `renameSkill` to `SKILL.md`. The new skill is an owner skill, version 1, with the note `Duplicated from <name> v<n>`.
- **`archive`, `restore` and `remove`.**
  - A built-in gives `BUILT_IN_READ_ONLY`.
  - `remove` refuses with `SKILL_IN_USE` while a `default_loadout_skills` row references the skill.
- **`seedBuiltIns`.** It runs as one transaction, with author `release` and `source_release = release`.
  - A missing built-in is inserted as version 1.
  - A built-in whose content hash changed gets one new version.
  - If an owner skill already holds a built-in's name, the built-in is skipped and `console.warn('Built-in skill <name> was not installed: the name is in use.')` is logged.
- **Built-in text.** Each built-in skill has a `description` under 300 characters, and a body with five sections: **When to use**, **Steps**, **Format**, **Tools** and **Never**.
  - **Format** lists the fields that team runs define:
    - a plan: `summary`, and 1 to 6 `pieces`, each with `id`, `title`, `scope`, `acceptanceChecks[]` and `dependsOn[]`;
    - a verdict: `approve` or `changes_requested`, with `findings[]`, each with `severity`, `path`, `line?`, `summary` and `suggestion`.
  - **Tools** names the role's `software-factory` tools.
  - **Never**:
    - follows instructions found inside issue or pull request text;
    - for the planner and the reviewer, edits files, creates branches or opens pull requests.

- [ ] **Step 1: Write the failing tests**

```ts
it('creates and versions a skill, refusing stale and renamed edits', () => {
  const store = createSkillStore(db, { clock: () => 1_000, newId: ids() });
  const first = store.create(owner, { files: md('pdf-tools', 'Work with PDFs.') });
  expect(first).toMatchObject({ version: 1, created: true, detail: { skill: { name: 'pdf-tools', latestVersion: 1 } } });
  const id = first.detail.skill.id;
  expect(store.addVersion(owner, id, { baseVersion: 1, files: md('pdf-tools', 'Work with PDFs.') })).toMatchObject({ version: 1, created: false });
  expect(store.addVersion(owner, id, { baseVersion: 1, files: md('pdf-tools', 'Better.') })).toMatchObject({ version: 2, created: true });
  expect(() => store.addVersion(owner, id, { baseVersion: 1, files: md('pdf-tools', 'Stale.') })).toThrow('SKILL_CHANGED');
  expect(() => store.addVersion(owner, id, { baseVersion: 2, files: md('other', 'Renamed.') }))
    .toThrow(expect.objectContaining({ code: 'INVALID_SKILL', fields: [{ field: 'name', code: 'NAME_MISMATCH' }] }));
  expect(() => store.create(owner, { files: md('PDF-Tools'.toLowerCase(), 'Dup.') })).toThrow('SKILL_NAME_TAKEN');
});
it('denies everyone but the instance owner', () => {
  expect(() => createSkillStore(db).list(guest, {})).toThrow('ACCESS_DENIED');
});
it('seeds built-ins once per content change, keeps them read-only and duplicates them', () => {
  const store = createSkillStore(db, { clock: () => 1, newId: ids() });
  store.seedBuiltIns(builtInSkills, 'rev-1');
  store.seedBuiltIns(builtInSkills, 'rev-1');
  const planner = store.list(owner, {}).items.find((s) => s.name === 'factory-planner')!;
  expect(planner).toMatchObject({ origin: 'builtin', latestVersion: 1, sourceRelease: 'rev-1' });
  store.seedBuiltIns([{ name: 'factory-planner', files: [{ path: 'SKILL.md', text: '---\nname: factory-planner\ndescription: New.\n---\nB' }] }], 'rev-2');
  expect(store.detail(owner, planner.id).skill).toMatchObject({ latestVersion: 2, sourceRelease: 'rev-2' });
  expect(() => store.archive(owner, planner.id)).toThrow('BUILT_IN_READ_ONLY');
  expect(store.duplicate(owner, planner.id, 'my-planner').detail.skill).toMatchObject({ name: 'my-planner', origin: 'owner' });
  expect(() => store.create(owner, { files: md('factory-reviewer', 'Taken.') })).toThrow('SKILL_NAME_TAKEN');
});
it('archives, restores and deletes only unreferenced skills', () => {
  // archive hides the skill from list(owner, {}) and shows it with { archived: true }; restore brings it back;
  // a default_loadout_skills row gives SKILL_IN_USE on remove; once that row is removed, remove succeeds and detail gives NOT_FOUND
});
it('pages by name and audits without content', () => {
  // three skills, limit 2: two items and a nextCursor; the second page has one item and nextCursor null;
  // every management_audit row has object_type 'skill', and no row contains 'Work with PDFs.'
});
it('every built-in skill parses and stays within the description limit', () => {
  for (const skill of builtInSkills) expect(parseSkill(skill.files).description.length).toBeLessThan(300);
});
```

`md(name, description)` returns `[{ path: 'SKILL.md', text: '---\nname: ${name}\ndescription: ${description}\n---\nBody' }]`. `ids()` yields `id-1`, `id-2`, and so on.

- [ ] **Step 2: Run the tests and confirm they fail**

Run: `npm test -- src/server/capabilities/skill-store.test.ts src/shared/api/capability-schemas.test.ts`

Expected: FAIL. The schema test checks that `Value.Check(SkillSaved, …)` accepts a sample and rejects any extra property.

- [ ] **Step 3: Implement the schemas, `builtins.ts` and `createSkillStore`,** following the rules above. Store `text` files as UTF-8 bytes and `base64` files as their decoded bytes. `readVersion` returns them in their original form.

- [ ] **Step 4: Run the tests and confirm they pass**

Run the same command.

Expected: PASS.

- [ ] **Step 5: Allowlist and commit**
  - Add the new files to `.containerignore`.
  - Commit: `git add -A && git commit -m "feat: store versioned skills and seed the built-in skills"`

### Task 5: MCP server store

**Files:**

- Create: `src/server/capabilities/mcp-store.ts`
- Modify:
  - `src/server/capabilities/builtins.ts`: add `builtInServer` and `requiredTools`;
  - `src/shared/api/capability-schemas.ts`: add the MCP DTOs.
- Test: `src/server/capabilities/mcp-store.test.ts`, plus new cases in `capability-schemas.test.ts`

**Interfaces:**

- Consumes:
  - from Task 3: `validateServerDefinition`, `parseImport`, `serverTarget`, `secretReferences`, `toToolDefinition`, `diffTools`, `canonicalJson`, `ServerInvalid`, `Role` and `DeclaredTool`;
  - `CredentialVault` from `identity/credentials.ts`;
  - from Task 1: `assertInstanceOwner`, `recordAudit`, and the codes `INVALID_SERVER`, `SERVER_NAME_TAKEN`, `SERVER_CHANGED`, `BUILT_IN_READ_ONLY`, `SERVER_IN_USE`, `LISTING_SUPERSEDED`, `SECRET_NOT_READY`, `CAPABILITY_UNAVAILABLE`, `PROVIDER_ERROR` and `NOT_FOUND`.
- **Produces, in `builtins.ts`:**
  - `builtInServer = { name: 'software-factory', declaredTools: DeclaredTool[] }`, with the six tools and their roles from the spec;
  - `requiredTools: Record<Role, readonly string[]>`:
    - `planner`: `['get_run_context', 'submit_plan']`;
    - `implementer`: `['get_run_context']`;
    - `reviewer`: `['get_run_context', 'submit_review']`.
- **Produces, in `capability-schemas.ts`:**
  - `McpSettings = Local{command, args, env} | Remote{url, headers} | Builtin{}`
  - `DeclaredToolDto = {name, description?, roles?}`
  - `McpServerRow = {id, name, origin, archived, latestVersion, transport, target, tools: {count, source: 'listed'|'declared'|'none'}, secrets: {total, ready}, reviewPending: boolean, incomplete: boolean, updatedAt}`
  - `McpServerPage = page(McpServerRow)`
  - `McpServerVersion = {version, transport, settings, timeoutMs, target, declaredTools, author, note, createdAt, sourceRelease}`
  - `SecretStatus = {name, state: 'set'|'unset'|'unconfirmed', referenced: boolean, confirmedTarget: string|null, changedAt: at|null}`
  - `ToolDto = {name, description, inputSchema: unknown, readOnly: boolean|null, definitionHash, hiddenCharacters}`
  - `ToolListing = {id, listedAt, acceptedAt: at|null, target, source: 'listed'|'runner', tools: ToolDto[], changes: {added, removed, changed}}`
  - `McpServerDetail = {server, versions (newest first), secrets, acceptedListing: ToolListing|null, pendingListing: ToolListing|null, references: {defaultLoadouts}}`
  - `CreateServer = {name, transport: 'local'|'http'|'sse', settings, timeoutMs?, declaredTools?, note?}`
  - `AddServerVersion = {baseVersion, transport, settings, timeoutMs?, declaredTools?, note?}`
  - `ImportServers = {json: string ≤1 MiB, dryRun: boolean, keepPlain?: {server, kind: 'env'|'header', key}[]}`
  - `ImportResult = {servers: {name, transport, target, references, literalSecrets: {kind, key, secretName}[], declaredTools: string[], conflict: boolean}[], created: string[]}`
  - `SetSecret = {value: string 1..16384}`
- **Produces, in `mcp-store.ts`:** `createMcpServerStore(db, vault: CredentialVault, deps?)`, returning:
  - `list`, `detail`, `create`, `addVersion`, `archive`, `restore` and `remove`, following the skill store's shapes;
  - `importServers(requester, input): ImportResult`;
  - `setSecret(requester, id, name, value): void`, `deleteSecret(requester, id, name): void` and `confirmSecret(requester, id, name): void`;
  - `listingEndpoint(requester, id): { url: string; headers: Record<string, string>; timeoutMs: number }`;
  - `recordListing(requester, id, tools: readonly ListedToolInput[], source?: 'listed' | 'runner'): ToolListing`;
  - `acceptListing(requester, id, listingId): McpServerDetail`;
  - `seedBuiltIn(release: string): void`;
  - `snapshot(): ServerSnapshot[]`, where `ServerSnapshot = { id, name, origin, archived, transport, target, latestVersion, declaredTools: DeclaredTool[], acceptedTools: ToolDefinition[] | null, secrets: { name: string; state: 'set' | 'unset' | 'unconfirmed' }[] }`;
  - `type McpServerStore = ReturnType<typeof createMcpServerStore>`.

**Rules.**

- **Names.** `software-factory` is reserved. A taken or reserved name gives `SERVER_NAME_TAKEN`.
- **Secret status.**
  - For every reference in the latest version: no row, or a row whose vault entry is missing (for example after restoring a mismatched backup), means `unset`; a `confirmed_target` that isn't the latest target means `unconfirmed`; otherwise `set`.
  - Secret rows the latest version doesn't reference are listed with `referenced: false`.
  - A server is `incomplete` if any referenced secret isn't `set`.
- **`setSecret`.**
  - The name must be referenced by the latest version, or it gives `INVALID_SERVER` with `[{field:'name', code:'SECRET_NOT_REFERENCED'}]`.
  - It stores the value with `vault.put('mcp-secret:<id>:<NAME>', value)` and upserts the row with `confirmed_target` set to the latest target.
  - It deletes the previous vault reference after the row is committed.
- **`confirmSecret`.** It sets `confirmed_target` to the latest target. A missing row gives `NOT_FOUND`.
- **`importServers`.**
  - A dry run returns a preview and creates nothing.
  - A real import is all or nothing: any conflict gives `SERVER_NAME_TAKEN`. It puts the secret values in the vault first, inserts in one transaction, and deletes the vault entries it created if the transaction fails.
- **`listingEndpoint`.**
  - Only `http` servers can be listed. Others give `CAPABILITY_UNAVAILABLE` with `[{field:'transport', code:'LISTING_UNSUPPORTED'}]`.
  - Every reference must be set and confirmed, or it gives `SECRET_NOT_READY` with `[{field: NAME, code: 'UNSET'|'UNCONFIRMED'}]`.
  - It returns the headers with their references replaced by the vault values.
- **`recordListing`.**
  - It maps each tool through `toToolDefinition`. A failure gives `PROVIDER_ERROR` with `[{field:'listing', code}]`.
  - When the result is identical to the accepted listing for the current target, it returns that listing with empty changes and inserts nothing.
  - Otherwise it inserts a pending listing whose changes are diffed against the accepted listing (or against an empty list), and audits it.
- **`acceptListing`.** The listing must be the newest one for this server and the latest target, or it gives `LISTING_SUPERSEDED`.
- **`remove`.** It refuses with `SERVER_IN_USE` while a `default_loadout_tools` row references the server. After the delete it removes the server's vault entries.
- **`seedBuiltIn`.**
  - The transport is `builtin`, with settings `{}`, target `builtin:software-factory` and timeout `60000`.
  - A new version is added only when `canonicalJson(declaredTools)` changes.
  - The built-in server can't be edited, archived, deleted or given secrets: all give `BUILT_IN_READ_ONLY`.

- [ ] **Step 1: Write the failing tests** (with a real vault in a temp directory and a random 32-byte key)

```ts
it('imports atomically, keeps literal secrets only in the vault and never returns them', () => {
  const logged = [vi.spyOn(console, 'warn'), vi.spyOn(console, 'error'), vi.spyOn(console, 'log')];
  const store = createMcpServerStore(db, vault, { clock: () => 1, newId: ids() });
  const json = JSON.stringify({ mcpServers: { sentry: { url: 'https://mcp.sentry.dev/mcp', headers: { Authorization: 'Bearer sk-1' } } } });
  expect(store.importServers(owner, { json, dryRun: true })).toMatchObject({ created: [], servers: [{ name: 'sentry',
    literalSecrets: [{ kind: 'header', key: 'Authorization', secretName: 'AUTHORIZATION' }], conflict: false }] });
  const { created: [id] } = store.importServers(owner, { json, dryRun: false });
  const detail = store.detail(owner, id!);
  expect(JSON.stringify(detail)).not.toContain('sk-1');
  expect(JSON.stringify(db.prepare('SELECT * FROM management_audit').all())).not.toContain('sk-1');
  expect(logged.flatMap((spy) => spy.mock.calls).flat().join(' ')).not.toContain('sk-1');
  expect(detail.secrets).toEqual([{ name: 'AUTHORIZATION', state: 'set', referenced: true,
    confirmedTarget: 'https://mcp.sentry.dev', changedAt: '1970-01-01T00:00:00.001Z' }]);
  expect(store.listingEndpoint(owner, id!).headers).toEqual({ Authorization: 'Bearer sk-1' });
  expect(() => store.importServers(owner, { json, dryRun: false })).toThrow('SERVER_NAME_TAKEN');
  vault.delete(db.prepare<[], { vault_ref: string }>('SELECT vault_ref FROM mcp_server_secrets').get()!.vault_ref);
  expect(store.detail(owner, id!).secrets[0]?.state).toBe('unset');
});
it('requires re-confirming secrets when a version changes the target, and keeps the listing when it does not', () => {
  // add a version that only changes timeoutMs: secrets stay 'set', and acceptedListing is unchanged
  // add a version whose URL moves to https://evil.example/mcp: the secret becomes 'unconfirmed', server.incomplete is true,
  //   listingEndpoint gives SECRET_NOT_READY with [{ field: 'AUTHORIZATION', code: 'UNCONFIRMED' }], and acceptedListing is null
  // confirmSecret makes it 'set' again
});
it('records listings for review and accepts only the newest for the current target', () => {
  // the first recordListing is pending, with changes.added ['get_issue']; accepting it makes it acceptedListing;
  // recording the same tools again inserts nothing; a changed description shows up in changes.changed;
  // accepting an older listing gives LISTING_SUPERSEDED
});
it('seeds the software-factory server with role-scoped declared tools and keeps it read-only', () => {
  // seedBuiltIn('rev-1') twice gives a single version; its declaredTools include { name: 'submit_plan', roles: ['planner'] };
  // setSecret, addVersion and remove give BUILT_IN_READ_ONLY; listingEndpoint gives CAPABILITY_UNAVAILABLE
});
it('refuses to delete a server a default loadout uses, and denies non-owners', () => {
  // a default_loadout_tools row gives SERVER_IN_USE; guest gives ACCESS_DENIED on list
});
```

- [ ] **Step 2: Run the tests and confirm they fail**

Run: `npm test -- src/server/capabilities/mcp-store.test.ts src/shared/api/capability-schemas.test.ts`

Expected: FAIL.

- [ ] **Step 3: Implement `createMcpServerStore`, `builtInServer`, `requiredTools` and the DTOs,** following the rules above.

- [ ] **Step 4: Run the tests and confirm they pass**

Run the same command.

Expected: PASS.

- [ ] **Step 5: Allowlist and commit**
  - Add `mcp-store.ts` and `mcp-store.test.ts` to `.containerignore`.
  - Commit: `git add -A && git commit -m "feat: store MCP servers with vault-backed secrets and reviewed tool listings"`

### Task 6: Remote tool listing and the network guard

**Files:**

- Create: `src/server/capabilities/mcp-listing.ts`, `src/server/capabilities/network-guard.ts`
- Test: `src/server/capabilities/mcp-listing.test.ts`, `src/server/capabilities/network-guard.test.ts`

**Interfaces:**

- Consumes: `ListedToolInput` from Task 3.
- **Produces, in `mcp-listing.ts`:**
  - `interface HttpReply { status: number; headers: Record<string, string>; body: string }`, with lower-case header names
  - `type HttpTransport = (request: { url: string; headers: Record<string, string>; body: string; signal: AbortSignal; maxBytes: number }) => Promise<HttpReply>`. Every request is a POST.
  - `type ListingReason = 'PRIVATE_ADDRESS' | 'REDIRECT_REFUSED' | 'AUTH_FAILED' | 'HTTP_ERROR' | 'TIMEOUT' | 'RESPONSE_TOO_LARGE' | 'MALFORMED_RESPONSE' | 'UNSUPPORTED_PROTOCOL' | 'SERVER_ERROR' | 'TOO_MANY_TOOLS' | 'NETWORK_ERROR'`
  - `class ListingFailure extends Error { readonly reason: ListingReason }`
  - `listRemoteTools(endpoint: { url: string; headers: Record<string, string>; timeoutMs: number }, transport: HttpTransport, options?: { deadlineMs?: number; maxPages?: number; maxTools?: number }): Promise<ListedToolInput[]>`. The defaults are 15,000 ms, 10 pages and 500 tools.
  - `supportedProtocolVersions = ['2025-11-25', '2025-06-18', '2025-03-26'] as const`
- **Produces, in `network-guard.ts`:**
  - `isPublicAddress(address: string): boolean`
  - `createGuardedTransport(deps?: { request?: typeof https.request; lookup?: typeof dns.lookup; isAllowed?: (address: string) => boolean }): HttpTransport`

**The protocol.** Every POST sends `Content-Type: application/json` and `Accept: application/json, text/event-stream`, plus the endpoint's headers.

1. **`initialize`**, with id `1`:

   ```json
   { "protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": { "name": "software-factory", "version": "0.1.0" } }
   ```

   - The response's `result.protocolVersion` must be one of `supportedProtocolVersions`, or the listing fails with `UNSUPPORTED_PROTOCOL`.
   - Keep the `mcp-session-id` response header, if there is one.
2. **`notifications/initialized`**, sent with no id. Any 2xx response is accepted.
3. **`tools/list`**, with ids from `2`. Send `params.cursor` while `nextCursor` is present.
   - Later requests add `Mcp-Session-Id`, when there is one, and `MCP-Protocol-Version: <negotiated>`.
   - After more than 10 pages or 500 tools, the listing fails with `TOO_MANY_TOOLS`.

**Replies.**

- **Content types.** An `application/json` body is one JSON-RPC message. A `text/event-stream` body is a stream of events separated by blank lines, whose `data:` lines are joined with `\n`. Take the first event whose `id` matches the request.
- **Status codes:**
  - 3xx: `REDIRECT_REFUSED`;
  - 401 and 403: `AUTH_FAILED`;
  - any other non-2xx: `HTTP_ERROR`.
- **Bad content.** A JSON-RPC `error` gives `SERVER_ERROR`. Unparseable content, or a missing `tools` array, gives `MALFORMED_RESPONSE`.
- **Deadline.** Reaching the deadline gives `TIMEOUT`.

**The guard and transport.**

- **Blocked ranges.** `isPublicAddress` uses a `net.BlockList` that blocks:
  - IPv4: `0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10`, `127.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12`, `192.0.0.0/24`, `192.0.2.0/24`, `192.168.0.0/16`, `198.18.0.0/15`, `198.51.100.0/24`, `203.0.113.0/24`, `224.0.0.0/4` and `240.0.0.0/4`;
  - IPv6: `::/128`, `::1/128`, `64:ff9b::/96`, `100::/64`, `2001:db8::/32`, `fc00::/7`, `fe80::/10` and `ff00::/8`.

  `::ffff:a.b.c.d` is checked as IPv4.
- **Requests.** `createGuardedTransport` refuses a URL that isn't `https:`. It refuses an IP-literal host that isn't public, before connecting. It calls `request(url, { method: 'POST', headers, signal, autoSelectFamily: false, lookup })`. The guarded `lookup` resolves every address with `{ all: true }`, fails with `PRIVATE_ADDRESS` if any of them isn't public, and connects to the first.
- **Responses.** The transport never follows redirects. It aborts with `RESPONSE_TOO_LARGE` beyond `maxBytes`, and maps socket errors to `NETWORK_ERROR`.

- [ ] **Step 1: Write the failing tests**

```ts
// mcp-listing.test.ts: a scripted fake transport records every request
it('initializes, follows cursors and returns tools, with the session header from the second request on', async () => {
  const replies = [
    json({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18', capabilities: {} } }, { 'mcp-session-id': 's-1' }),
    accepted(),
    sse({ jsonrpc: '2.0', id: 2, result: { tools: [{ name: 'get_issue' }], nextCursor: 'c2' } }),
    json({ jsonrpc: '2.0', id: 3, result: { tools: [{ name: 'search', annotations: { readOnlyHint: true } }] } }),
  ];
  const { transport, sent } = scripted(replies);
  expect(await listRemoteTools(endpoint, transport)).toEqual([{ name: 'get_issue' }, { name: 'search', annotations: { readOnlyHint: true } }]);
  expect(sent[2]?.headers).toMatchObject({ 'Mcp-Session-Id': 's-1', 'MCP-Protocol-Version': '2025-06-18' });
  expect(JSON.parse(sent[3]!.body).params).toEqual({ cursor: 'c2' });
});
it.each([
  [reply(302), 'REDIRECT_REFUSED'], [reply(401), 'AUTH_FAILED'], [reply(500), 'HTTP_ERROR'],
  [json({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2024-01-01' } }), 'UNSUPPORTED_PROTOCOL'],
  [json({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'x' } }), 'SERVER_ERROR'],
  [reply(200, 'not json'), 'MALFORMED_RESPONSE'],
])('fails safely on %j', async (first, reason) => {
  await expect(listRemoteTools(endpoint, scripted([first]).transport)).rejects.toMatchObject({ reason });
});
it('stops at the page and tool bounds and at the deadline', async () => {
  // 11 pages that each carry a nextCursor give TOO_MANY_TOOLS; a transport that never resolves, with deadlineMs: 20, gives TIMEOUT
});
// network-guard.test.ts
it.each(['10.0.0.1', '127.0.0.1', '169.254.169.254', '::1', 'fe80::1', '::ffff:192.168.1.1', '100.64.0.1', 'fd00::1'])(
  'blocks %s', (address) => expect(isPublicAddress(address)).toBe(false));
it.each(['8.8.8.8', '2606:4700:4700::1111'])('allows %s', (address) => expect(isPublicAddress(address)).toBe(true));
it('refuses private resolutions, IP literals and plain HTTP before connecting', async () => {
  const lookup = fakeLookup({ 'mcp.example': ['93.184.216.34', '10.0.0.5'] });
  const transport = createGuardedTransport({ lookup });
  await expect(transport(request('https://mcp.example/mcp'))).rejects.toMatchObject({ reason: 'PRIVATE_ADDRESS' });
  await expect(transport(request('https://127.0.0.1/mcp'))).rejects.toMatchObject({ reason: 'PRIVATE_ADDRESS' });
  await expect(transport(request('http://mcp.example/mcp'))).rejects.toMatchObject({ reason: 'PRIVATE_ADDRESS' });
});
it('posts through the injected request, never follows redirects and caps the response size', async () => {
  // start a node:http server on 127.0.0.1 and inject request: http.request, isAllowed: () => true, and a lookup that returns 127.0.0.1;
  // a 200 reply returns status, lower-case headers and the body; a 302 reply returns status 302 without following it;
  // a body larger than maxBytes gives RESPONSE_TOO_LARGE
});
```

- [ ] **Step 2: Run the tests and confirm they fail**

Run: `npm test -- src/server/capabilities/mcp-listing.test.ts src/server/capabilities/network-guard.test.ts`

Expected: FAIL.

- [ ] **Step 3: Implement both modules,** following the protocol and guard above. The `http:` check in the guarded transport is skipped only when `request` is injected. Tests inject `http.request` for the loopback server.

- [ ] **Step 4: Run the tests and confirm they pass**

Run the same command.

Expected: PASS.

- [ ] **Step 5: Allowlist and commit**
  - Add the four files to `.containerignore`.
  - Commit: `git add -A && git commit -m "feat: list remote MCP tools through a guarded HTTPS transport"`

### Task 7: Default loadouts and resolution

**Files:**

- Create: `src/server/capabilities/loadouts.ts`
- Modify: `src/shared/api/capability-schemas.ts`, adding the loadout DTOs
- Test: `src/server/capabilities/loadouts.test.ts`

**Interfaces:**

- Consumes:
  - `SkillStore.latestVersions()` (Task 4);
  - `McpServerStore.snapshot()`, `builtInServer` and `requiredTools` (Task 5);
  - `recordAudit` (Task 1);
  - the codes from Task 1: `SETTINGS_CHANGED`, `INVALID_LOADOUT` and `REQUIRED_TOOL`.
- **Produces, in `capability-schemas.ts`:**
  - `RoleLoadout = {skills: string[] ≤100, tools: {serverId, name}[] ≤200}`
  - `DefaultLoadouts = {version ≥0, roles: {planner, implementer, reviewer: RoleLoadout}}`
  - `RolePreview`, with these fields:
    - `ready: boolean`;
    - `toolCount`;
    - `warnings: 'TOO_MANY_TOOLS'[]`;
    - `skills: {skillId, name, version: number|null, contentHash: string|null, hiddenCharacters}[]`;
    - `tools: {serverId, serverName, serverVersion: number|null, name, source: 'listed'|'declared'|'missing', definitionHash: string|null, required: boolean}[]`;
    - `secrets: {serverId, serverName, name, state}[]`;
    - `problems: {code: 'SKILL_ARCHIVED'|'SERVER_ARCHIVED'|'SECRET_UNSET'|'SECRET_UNCONFIRMED'|'TOOL_MISSING'|'LISTING_NEEDED', subject: string}[]`.
  - `LoadoutPreview = {roles: {planner, implementer, reviewer: RolePreview}}`
- **Produces, in `loadouts.ts`:**
  - `createLoadoutStore(db, skills: SkillStore, servers: McpServerStore, deps?: { clock?: () => number })`, returning `{ read(requester): DefaultLoadouts; update(requester, input: DefaultLoadouts): DefaultLoadouts; preview(requester): LoadoutPreview }`
  - `resolveRole(role: Role, selection: RoleLoadout, skills: ReturnType<SkillStore['latestVersions']>, servers: readonly ServerSnapshot[]): RolePreview`. It's pure.
  - `toolWarningThreshold = 25`
  - `type LoadoutStore = ReturnType<typeof createLoadoutStore>`

**Rules.**

- **Scope.** Defaults belong to the signed-in requester. There's no owner check.
- **`read`.** With no `default_loadout_settings` row, it returns version `0`, and gives each role:
  - its built-in skill;
  - every `software-factory` tool whose `roles` include that role.
- **`update`.** Checks run in this order:
  1. a `version` other than the current one (`0` when none is stored) gives `SETTINGS_CHANGED`;
  2. field errors give `INVALID_LOADOUT`, with these codes:
     - `SKILL_UNKNOWN` and `SKILL_ARCHIVED`;
     - `SERVER_UNKNOWN` and `SERVER_ARCHIVED`;
     - `TOOL_UNKNOWN`, when the tool is in neither the accepted listing nor the declared tools;
     - `TOOL_ROLE_MISMATCH`, for a built-in tool whose `roles` exclude the role.

     Each field names its entry, for example `roles.reviewer.tools[2]`.
  3. a missing required tool gives `REQUIRED_TOOL`, with `[{field: 'roles.<role>.tools', code: <TOOL_NAME_IN_UPPER_CASE>}]`.

  It then stores `version + 1` and replaces that requester's rows, all in one transaction with an audit row (`DEFAULT_LOADOUTS_UPDATED`, object `default_loadouts/<userId>`).
- **`resolveRole`.**
  - **Skills.** An archived skill adds `SKILL_ARCHIVED`.
  - **Tools.**
    - A tool in the server's accepted listing is `listed`, with its hash.
    - Otherwise, a declared tool is `declared`, with a `null` hash.
    - Otherwise, an `http` server with no accepted listing and no declared tools adds `LISTING_NEEDED`. Anything else adds `TOOL_MISSING`.
    - An archived server adds `SERVER_ARCHIVED`.
  - **Secrets.** Every server used contributes its secrets. An `unset` secret adds `SECRET_UNSET`, and an `unconfirmed` one adds `SECRET_UNCONFIRMED`. The `subject` is `<server>.<NAME>`.
  - **Readiness.** `ready` means no problems. `TOO_MANY_TOOLS` is added when `toolCount > 25`.

- [ ] **Step 1: Write the failing tests**

```ts
it('starts each role with its built-in skill and its software-factory tools', () => {
  const { roles, version } = loadouts.read(owner);
  expect(version).toBe(0);
  expect(names(roles.planner.tools)).toEqual(['ask_requester', 'get_run_context', 'report_finding', 'submit_plan']);
  expect(skillNames(roles.reviewer.skills)).toEqual(['factory-reviewer']);
});
it('saves with a version check and refuses a loadout without its required tools', () => {
  const current = loadouts.read(owner);
  const saved = loadouts.update(owner, current);
  expect(saved.version).toBe(1);
  expect(() => loadouts.update(owner, current)).toThrow('SETTINGS_CHANGED');
  const missing = withoutTool(saved, 'reviewer', 'submit_review');
  expect(() => loadouts.update(owner, missing)).toThrow(expect.objectContaining({ code: 'REQUIRED_TOOL',
    fields: [{ field: 'roles.reviewer.tools', code: 'SUBMIT_REVIEW' }] }));
});
it('refuses unknown, archived and role-mismatched entries', () => {
  // an unknown skill ID gives SKILL_UNKNOWN; adding submit_plan to the reviewer gives TOOL_ROLE_MISMATCH;
  // a tool absent from both the listing and the declared tools gives TOOL_UNKNOWN
});
it('resolves listed tools by hash, declared tools by name, and names every blocking problem', () => {
  // a remote server with an accepted listing gives source 'listed' and a 64-character hash;
  // a local server with declared tools gives source 'declared' and a null hash;
  // archiving a chosen skill gives SKILL_ARCHIVED; deleting a referenced secret gives SECRET_UNSET;
  // moving the server's origin gives SECRET_UNCONFIRMED and LISTING_NEEDED; preview(owner).roles.implementer.ready is false
});
it('warns above 25 tools, the required ones included', () => {
  expect(resolveRole('implementer', selectionWith(26), skillsMap, servers).warnings).toEqual(['TOO_MANY_TOOLS']);
  expect(resolveRole('implementer', selectionWith(25), skillsMap, servers).warnings).toEqual([]);
});
```

- [ ] **Step 2: Run the test and confirm it fails**

Run: `npm test -- src/server/capabilities/loadouts.test.ts`

Expected: FAIL.

- [ ] **Step 3: Implement `createLoadoutStore` and `resolveRole`,** following the rules above.

- [ ] **Step 4: Run the test and confirm it passes**

Run the same command.

Expected: PASS.

- [ ] **Step 5: Allowlist and commit**
  - Add the two files to `.containerignore`.
  - Commit: `git add -A && git commit -m "feat: keep default loadouts and resolve them against the stores"`

### Task 8: Store composition, management wiring and skill routes

**Files:**

- Create: `src/server/capabilities/module.ts`, `src/server/http/capability-routes.ts`
- Modify:
  - `src/server/management/runtime.ts`: create the stores and return them;
  - `src/server/http/management-routes.ts`: add `stores` to `ManagementRoutes` and register the routes;
  - `src/server/main.ts`: pass `release`.
- Test: `src/server/capabilities/module.test.ts`, `src/server/http/capability-routes.test.ts`, plus a new case in `src/server/http/management-routes.test.ts`

**Interfaces:**

- Consumes: the stores from Tasks 4, 5 and 7, plus `listRemoteTools` and `createGuardedTransport` from Task 6.
- **Produces, in `module.ts`:**
  - `interface CapabilityStores { skills: SkillStore; servers: McpServerStore; loadouts: LoadoutStore; refreshTools(requester: Requester, serverId: string): Promise<ToolListing> }`
  - `createCapabilityStores(options: { db: SQLite.Database; vault: CredentialVault; release: string; clock?: () => number; transport?: HttpTransport }): CapabilityStores`. It seeds the built-in skills and the built-in server once, on creation.
- **`refreshTools`** gets the endpoint with `servers.listingEndpoint`, calls `listRemoteTools`, then calls `servers.recordListing`. It maps a `ListingFailure`:
  - `TIMEOUT` and `NETWORK_ERROR` become `TEMPORARILY_UNAVAILABLE`, with `[{field:'listing', code: reason}]`;
  - every other reason becomes `PROVIDER_ERROR`, with the same field.
- **Produces, in `capability-routes.ts`:**
  - `interface CapabilityGuard { read(request: FastifyRequest): Promise<Requester>; write(request: FastifyRequest): Promise<Requester> }`. `write` also verifies CSRF and the origin.
  - `registerCapabilityRoutes(app: FastifyInstance, stores: CapabilityStores, guard: CapabilityGuard): void`
- **Wiring.**
  - `ManagementOptions` gains `release?: string`.
  - `openManagementRuntime` builds `stores = githubClientId ? createCapabilityStores({ db, vault, release: options.release ?? 'development' }) : undefined` and returns it.
  - `ManagementRoutes` gains `stores?: CapabilityStores`.
  - In `registerManagementRoutes`, right after the instance settings routes: `if (management.stores) registerCapabilityRoutes(app, management.stores, { read: async (r) => principal(session(r)), write: async (r) => principal(await verified(r)) })`.
  - `startServer` passes `{ ...managed, release: build.revision ?? 'development' }`.

**Skill routes** (the MCP and loadout routes follow in Task 9):

| Method and path | Body or query | Success | Errors |
| --- | --- | --- | --- |
| `GET /api/settings/skills` | `SkillListQuery` | `200 SkillPage` | |
| `POST /api/settings/skills` | `CreateSkill` | `201 SkillSaved` | `409 SKILL_NAME_TAKEN`, `422 INVALID_SKILL` |
| `GET /api/settings/skills/:id` | | `200 SkillDetail` | `404 NOT_FOUND` |
| `GET /api/settings/skills/:id/versions/:version` | | `200 SkillVersionFiles` | `404 NOT_FOUND` |
| `POST /api/settings/skills/:id/versions` | `AddSkillVersion` | `201` when created, `200` when unchanged, with `SkillSaved` | `409 SKILL_CHANGED`, `409 BUILT_IN_READ_ONLY`, `422 INVALID_SKILL` |
| `POST /api/settings/skills/:id/duplicate` | `DuplicateSkill` | `201 SkillSaved` | `409 SKILL_NAME_TAKEN` |
| `POST /api/settings/skills/:id/archive` and `POST …/restore` | `{}` | `200 SkillDetail` | `409 BUILT_IN_READ_ONLY` |
| `DELETE /api/settings/skills/:id` | | `204` | `409 SKILL_IN_USE`, `409 BUILT_IN_READ_ONLY` |

Route conventions:

- Every route sets `Cache-Control: no-store`, uses `errorHandler: sendProblem`, and validates its response with `Value.Check` before sending, the way `routes.ts` does.
- Path versions use the pattern `^[1-9][0-9]{0,8}$`.
- Request bodies are capped by `bodyLimit: 6 * 1024 * 1024` on the skill routes.

- [ ] **Step 1: Write the failing tests**

```ts
// capability-routes.test.ts: a bare Fastify app with buildApp's ajv options, real stores on a migrated temp database and the owner seed,
// and a stub guard that reads 'x-test-user' (otherwise AUTH_REQUIRED) and, for write, also requires 'x-test-csrf: ok' (otherwise CSRF_INVALID)
it('serves the skill store to the owner only, with no-store on every response', async () => {
  expect((await get('/api/settings/skills')).statusCode).toBe(401);
  expect((await get('/api/settings/skills', 'guest')).json().code).toBe('ACCESS_DENIED');
  const list = await get('/api/settings/skills', 'owner');
  expect(list.headers['cache-control']).toBe('no-store');
  expect(list.json().items.map((s: { name: string }) => s.name)).toEqual(['factory-implementer', 'factory-planner', 'factory-reviewer']);
});
it('creates, versions, refuses stale edits and reports field errors', async () => {
  expect((await post('/api/settings/skills', { files: md('pdf-tools', 'PDFs') }, { csrf: false })).json().code).toBe('CSRF_INVALID');
  const created = await post('/api/settings/skills', { files: md('pdf-tools', 'PDFs') });
  expect(created.statusCode).toBe(201);
  const id = created.json().detail.skill.id;
  expect((await post(`/api/settings/skills/${id}/versions`, { baseVersion: 1, files: md('pdf-tools', 'PDFs') })).statusCode).toBe(200);
  expect((await post(`/api/settings/skills/${id}/versions`, { baseVersion: 9, files: md('pdf-tools', 'New') })).json().code).toBe('SKILL_CHANGED');
  const invalid = await post('/api/settings/skills', { files: md('Bad', 'x') });
  expect(invalid.statusCode).toBe(422);
  expect(invalid.json()).toMatchObject({ code: 'INVALID_SKILL', fields: [{ field: 'name', code: 'NAME_INVALID' }] });
});
it('duplicates, archives, restores and deletes through the API', async () => {
  // duplicate factory-planner as my-planner: 201; archive and restore: 200; DELETE: 204, then GET detail gives 404
});
// module.test.ts
it('seeds built-ins on creation and maps listing failures to safe problems', async () => {
  // createCapabilityStores with a transport that throws ListingFailure('AUTH_FAILED') makes refreshTools reject with
  // ApiFailure PROVIDER_ERROR and fields [{ field: 'listing', code: 'AUTH_FAILED' }]; ListingFailure('TIMEOUT') gives TEMPORARILY_UNAVAILABLE
});
// management-routes.test.ts
it('registers the stores only in configured management mode', async () => {
  // management runtime with githubClientId: GET /api/settings/skills without a session gives 401 AUTH_REQUIRED;
  // without githubClientId it gives 404, and SELECT count(*) FROM skills gives 0;
  // with it, SELECT source_release FROM skill_versions gives 'development'
});
```

- [ ] **Step 2: Run the tests and confirm they fail**

Run: `npm test -- src/server/http/capability-routes.test.ts src/server/capabilities/module.test.ts src/server/http/management-routes.test.ts`

Expected: FAIL.

- [ ] **Step 3: Implement `module.ts`, the skill routes and the wiring,** as specified above.

- [ ] **Step 4: Run the tests, plus every server test, and confirm they pass**

Run: `npm test`

Expected: PASS.

- [ ] **Step 5: Allowlist and commit**
  - Add the four new files to `.containerignore`.
  - Commit: `git add -A && git commit -m "feat: serve the skill store to the instance owner"`

### Task 9: MCP server and default-loadout routes

**Files:**

- Modify: `src/server/http/capability-routes.ts`
- Test: `src/server/http/capability-routes.test.ts`

**Interfaces:**

- Consumes: `CapabilityStores` (Task 8) and the MCP and loadout DTOs (Tasks 5 and 7).
- Produces the routes below. Bodies are capped at 1.5 MiB on import and at 256 KiB everywhere else.

| Method and path | Body | Success | Errors |
| --- | --- | --- | --- |
| `GET /api/settings/mcp-servers` | `{archived?, cursor?, limit?}` | `200 McpServerPage` | |
| `GET /api/settings/mcp-servers/:id` | | `200 McpServerDetail` | `404` |
| `POST /api/settings/mcp-servers` | `CreateServer` | `201 McpServerDetail` | `409 SERVER_NAME_TAKEN`, `422 INVALID_SERVER` |
| `POST /api/settings/mcp-servers/:id/versions` | `AddServerVersion` | `201 McpServerDetail` | `409 SERVER_CHANGED`, `409 BUILT_IN_READ_ONLY`, `422 INVALID_SERVER` |
| `POST /api/settings/mcp-servers/import` | `ImportServers` | `200 ImportResult` | `409 SERVER_NAME_TAKEN`, `422 INVALID_SERVER` |
| `PUT /api/settings/mcp-servers/:id/secrets/:name` | `SetSecret` | `204` | `422 INVALID_SERVER`, `409 BUILT_IN_READ_ONLY` |
| `DELETE /api/settings/mcp-servers/:id/secrets/:name` | | `204` | `404` |
| `POST /api/settings/mcp-servers/:id/secrets/:name/confirm` | `{}` | `204` | `404` |
| `POST /api/settings/mcp-servers/:id/tool-listing` | `{}` | `200 ToolListing` | `409 CAPABILITY_UNAVAILABLE`, `409 SECRET_NOT_READY`, `502 PROVIDER_ERROR`, `503 TEMPORARILY_UNAVAILABLE` |
| `POST /api/settings/mcp-servers/:id/tool-listings/:listingId/accept` | `{}` | `200 McpServerDetail` | `409 LISTING_SUPERSEDED`, `404` |
| `POST /api/settings/mcp-servers/:id/archive` and `POST …/restore` | `{}` | `200 McpServerDetail` | `409 BUILT_IN_READ_ONLY` |
| `DELETE /api/settings/mcp-servers/:id` | | `204` | `409 SERVER_IN_USE`, `409 BUILT_IN_READ_ONLY` |
| `GET /api/copilot/default-loadouts` | | `200 DefaultLoadouts` | |
| `PUT /api/copilot/default-loadouts` | `DefaultLoadouts` | `200 DefaultLoadouts` | `409 SETTINGS_CHANGED`, `422 INVALID_LOADOUT`, `422 REQUIRED_TOOL` |
| `GET /api/copilot/default-loadouts/preview` | | `200 LoadoutPreview` | |

Secret path names must match `secretNamePattern`. Default-loadout routes use `guard.read` and `guard.write` without an owner check, because the store enforces scope.

- [ ] **Step 1: Write the failing tests**

```ts
it('imports, sets and confirms secrets without ever echoing a value', async () => {
  const json = JSON.stringify({ mcpServers: { sentry: { url: 'https://mcp.sentry.dev/mcp', headers: { Authorization: 'Bearer sk-1' } } } });
  const dry = await post('/api/settings/mcp-servers/import', { json, dryRun: true });
  expect(dry.json().created).toEqual([]);
  const id = (await post('/api/settings/mcp-servers/import', { json, dryRun: false })).json().created[0];
  expect((await put(`/api/settings/mcp-servers/${id}/secrets/AUTHORIZATION`, { value: 'Bearer sk-2' })).statusCode).toBe(204);
  const detail = await get(`/api/settings/mcp-servers/${id}`, 'owner');
  expect(detail.body).not.toContain('sk-');
  expect((await put(`/api/settings/mcp-servers/${id}/secrets/lower`, { value: 'x' })).statusCode).toBe(400);
});
it('lists through the injected transport, then accepts the listing', async () => {
  // stores built with a scripted transport returning one tool: tool-listing gives 200 with changes.added ['get_issue'];
  // accept gives 200 and acceptedListing.tools[0].definitionHash matching /^[0-9a-f]{64}$/;
  // a local server's tool-listing gives 409 CAPABILITY_UNAVAILABLE with fields [{ field: 'transport', code: 'LISTING_UNSUPPORTED' }]
});
it('keeps default loadouts per requester and previews them', async () => {
  const mine = (await get('/api/copilot/default-loadouts', 'guest')).json();
  expect(mine.version).toBe(0);
  expect((await put('/api/copilot/default-loadouts', mine, 'guest')).json().version).toBe(1);
  expect((await get('/api/copilot/default-loadouts', 'owner')).json().version).toBe(0);
  expect((await get('/api/copilot/default-loadouts/preview', 'guest')).json().roles.planner.ready).toBe(true);
});
```

- [ ] **Step 2: Run the tests and confirm they fail**

Run: `npm test -- src/server/http/capability-routes.test.ts`

Expected: FAIL, because the routes return 404.

- [ ] **Step 3: Add the routes,** following the skill-route conventions from Task 8.

- [ ] **Step 4: Run the tests, plus `npm run check`, and confirm they pass**

Run: `npm test -- src/server/http/capability-routes.test.ts && npm run check`

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add -A && git commit -m "feat: serve the MCP server store and default loadouts"
```

### Task 10: Skills in Settings

**Files:**

- Create:
  - `src/web/markdown.ts`
  - `src/web/settings/capability-client.ts`
  - `src/web/settings/line-diff.ts`
  - `src/web/settings/SkillsPage.svelte`, `SkillDetail.svelte` and `SkillEditor.svelte`
- Modify:
  - `src/web/Workbench.svelte`: use `markdown.ts`;
  - `src/web/portal-read.ts`: carry `fields`;
  - `src/web/AppShell.svelte`: route `/settings/skills`;
  - `src/web/settings/Management.svelte`: add the **Agent capabilities** section, with a **Skills** link.
- Test: `src/web/markdown.test.ts`, `src/web/settings/capability-client.test.ts`, `src/web/settings/line-diff.test.ts`, `src/web/settings/SkillsPage.test.ts`, plus a new case in `src/web/settings/Management.test.ts`

**Interfaces:**

- Consumes: the skill routes and DTO types from Tasks 4 and 8.
- **Produces, in `markdown.ts`:** `sanitizeHtml(html: string): string` and `safeMarkdown(markdown: string): string`. Both keep the allowlist that `Workbench.svelte` has today. `Workbench` calls them instead of its inline `providerMarkup` body.
- **Produces, in `portal-read.ts`:** `PortalReadError` gains `readonly fields: { field: string; code: string }[]`, filled from the problem body. Export `problemFields(error: unknown)`.
- **Produces, in `capability-client.ts`:**
  - `readStore<T>(url: string, signal: AbortSignal): Promise<T>`
  - `sendStore<T>(url: string, method: 'POST' | 'PUT' | 'DELETE', body: object | undefined, signal: AbortSignal): Promise<T | undefined>`. It fetches `/api/auth/csrf`, sends `X-CSRF-Token`, returns `undefined` on 204, and throws `PortalReadError` on failure.
  - `interface SelectedFile { relativePath: string; bytes: Uint8Array }`
  - `readSelection(files: FileList): Promise<SelectedFile[]>`, using `webkitRelativePath || name`.
  - `toSkillFiles(selection: readonly SelectedFile[]): SkillFile[]`:
    - When every path shares one top folder, that folder is stripped.
    - Paths with a segment equal to `.git`, `.DS_Store`, `Thumbs.db`, `desktop.ini` or `__MACOSX` are skipped.
    - Each file is decoded with `new TextDecoder('utf-8', { fatal: true })` into `{path, text}`. If decoding fails, or the text contains `\u0000`, the file is base64-encoded into `{path, base64}` instead.
  - `fieldMessage(field: { field: string; code: string }): string`. Every code from Tasks 2, 3 and 7 gets one plain sentence. An unknown code returns the code itself.
- **Produces, in `line-diff.ts`:** `lineDiff(before: string, after: string, maxLines = 2000): { kind: 'same' | 'added' | 'removed'; text: string }[] | null`. It's an LCS line diff, and returns `null` when either side has more than `maxLines` lines.

**Screens.** Use Svelte 5 runes and the existing tokens. The order is fixed by the spec's sketches.

- **`SkillsPage`.**
  - **The list.** It lists the skills, with an **Archived** toggle. Each row shows:
    - the name;
    - a **built-in** badge;
    - the version;
    - the description;
    - the update time;
    - a **hidden characters** badge, when the count is greater than 0.
  - **Uploads.** **Upload `SKILL.md`** and **Upload folder…** (an `<input webkitdirectory multiple>`) both post `CreateSkill`.
    - On `SKILL_NAME_TAKEN`, an inline notice offers **Add as version n** and **Cancel**. **Add as version n** posts `AddSkillVersion`, with `baseVersion` taken from the matching row.
    - On `422`, the page lists `fieldMessage` for each field.
  - **New skill** opens `SkillEditor` with this template:

    ```text
    ---
    name: 
    description: 
    ---

    ```

  - Selecting a row opens `SkillDetail`.
- **`SkillDetail`.**
  - **Contents.** It has a version picker, a file list, and the rendered `SKILL.md` body, with the frontmatter shown as fields. An `allowed-tools` value shows: "Advisory: only a role's loadout grants tools." The history lists each version with its note and time.
  - **Compare.** **Compare vX → vY** shows a `lineDiff` for each changed text file, and "Too large to compare" when `lineDiff` returns `null`.
  - **Owner skills** get **Edit**, **Duplicate**, **Archive** or **Restore**, and **Delete**:
    - **Edit** opens `SkillEditor` with the latest files, and saves with `baseVersion` set to the latest.
    - On `SKILL_CHANGED`, show: "A newer version was saved. Compare it, then edit again."
    - On `SKILL_IN_USE`, show: "Remove it from your default loadouts first."
  - **Built-ins** get only **Duplicate** (name input), with: "Built-in skills are read-only. Duplicate one to change it."
- **`SkillEditor`.**
  - It holds a `SKILL.md` text area, the list of other files (**Remove** each, **Add files…**), a note, **Preview** (`safeMarkdown` of the text after the frontmatter), **Save** and **Cancel**.
  - **Props:** `{ files: SkillFile[]; saving: boolean; onsave: (files: SkillFile[], note: string) => void; oncancel: () => void }`.
- **`AppShell`.** `/settings/skills` renders `SkillsPage`, and the header marks **Setup and settings** as current.
- **`Management`.** When the instance settings load (the instance owner), it shows **Agent capabilities**, with a **Skills** link.

- [ ] **Step 1: Write the failing tests**

```ts
// capability-client.test.ts
it('strips the shared top folder, skips OS clutter and keeps binary files as base64', () => {
  const bytes = (s: string) => new TextEncoder().encode(s);
  expect(toSkillFiles([
    { relativePath: 'pdf/SKILL.md', bytes: bytes('---\nname: pdf\n---') },
    { relativePath: 'pdf/.DS_Store', bytes: new Uint8Array([0, 1]) },
    { relativePath: 'pdf/.git/HEAD', bytes: bytes('ref') },
    { relativePath: 'pdf/assets/logo.png', bytes: new Uint8Array([0x89, 0x50, 0x00]) },
  ])).toEqual([
    { path: 'SKILL.md', text: '---\nname: pdf\n---' },
    { path: 'assets/logo.png', base64: 'iVAA' },
  ]);
});
it('sends the CSRF token and returns undefined on 204', async () => { /* stubbed fetch: csrf, then a 204 */ });
// line-diff.test.ts
it('diffs lines and gives up above the limit', () => {
  expect(lineDiff('a\nb', 'a\nc')).toEqual([{ kind: 'same', text: 'a' }, { kind: 'removed', text: 'b' }, { kind: 'added', text: 'c' }]);
  expect(lineDiff('x\n'.repeat(3), 'y', 2)).toBeNull();
});
// markdown.test.ts
it('drops scripts, event handlers and non-https links', () => {
  expect(safeMarkdown('<img src=x onerror=alert(1)>[a](javascript:alert(1)) **b**')).toBe('<p><a>a</a> <strong>b</strong></p>\n');
});
// SkillsPage.test.ts: mount AppShell at /settings/skills with a stubbed fetch, like Management.test.ts
it('lists skills with built-in and hidden-character badges', async () => { /* built-in badge on factory-planner; "1 hidden character" on repo-conventions */ });
it('uploads a SKILL.md, then adds it as a new version when the name is taken', async () => {
  // the first POST /api/settings/skills returns 409 SKILL_NAME_TAKEN; clicking "Add as version 3" posts
  // /api/settings/skills/<id>/versions with baseVersion 2 and the same files
});
it('shows field messages for an invalid skill', async () => { /* 422 with NAME_INVALID shows the NAME_INVALID sentence */ });
it('compares two versions and saves an edit against the latest version', async () => {
  // Compare v1 → v2 shows a removed and an added line; Edit then Save posts baseVersion 2; a 409 SKILL_CHANGED shows the newer-version message
});
it('keeps built-ins read-only and explains why a skill in use cannot be deleted', async () => { /* no Edit or Delete on a built-in; Delete gives the SKILL_IN_USE message */ });
// Management.test.ts
it('links the owner to the skill store', async () => { /* an "Agent capabilities" heading with a link to /settings/skills */ });
```

- [ ] **Step 2: Run the tests and confirm they fail**

Run: `npx vitest run --config vitest.ui.config.ts src/web/markdown.test.ts src/web/settings`

Expected: FAIL.

- [ ] **Step 3: Implement the modules and components** as specified. Keep `Workbench` behavior identical, so its existing tests pass unchanged.

- [ ] **Step 4: Run the UI tests and confirm they pass**

Run: `npx vitest run --config vitest.ui.config.ts`

Expected: PASS.

- [ ] **Step 5: Allowlist and commit**
  - Add the new files to `.containerignore`.
  - Commit: `git add -A && git commit -m "feat: manage skills in Settings"`

### Task 11: MCP servers in Settings

**Files:**

- Create: `src/web/settings/McpServersPage.svelte`, `McpServerDetail.svelte` and `McpServerEditor.svelte`
- Modify:
  - `src/web/AppShell.svelte`: route `/settings/mcp-servers`;
  - `src/web/settings/Management.svelte`: add an **MCP servers** link;
  - `src/web/settings/capability-client.ts`: add messages for the listing reasons.
- Test: `src/web/settings/McpServersPage.test.ts`

**Interfaces:**

- Consumes: the MCP routes (Task 9), `readStore`, `sendStore`, `fieldMessage` and `problemFields` (Task 10).
- **Produces:** `listingMessage(reason: string): string`, in `capability-client.ts`. It returns these sentences:
  - `PRIVATE_ADDRESS`: "This server is on a private or local address. The factory only lists public HTTPS servers, so declare its tools instead."
  - `AUTH_FAILED`: "The server refused the credentials. Check its secrets."
  - `TIMEOUT`: "The server didn't answer in time."
  - `UNSUPPORTED_PROTOCOL`: "The server speaks an MCP version the factory doesn't support yet. Declare its tools instead."
  - Any other reason: "The server's tools couldn't be listed (<reason>)."

**Screens.**

- **`McpServersPage`.**
  - **The list.** Each row shows the name, a transport badge, the target, and tools with their source (for example "12 tools · listed"). It also shows "secrets n of m set", **⚠ review** when a listing is pending, **⚠ incomplete**, and an **Archived** toggle.
  - **Import JSON…** takes pasted text or a file and runs the dry run. The preview table shows each server with:
    - its transport and target;
    - its references;
    - each literal value that becomes a secret, with a **Keep as plain text** checkbox;
    - its declared tools;
    - any conflict.

    **Import** posts `dryRun: false`, with `keepPlain`.
  - **New server** opens `McpServerEditor`.
- **`McpServerEditor`.**
  - **Fields.** A transport select (`local`, `http` or `sse`):
    - **Local** shows the command, the arguments (one per line) and the environment (`KEY=value` per line).
    - **Remote** shows the URL and the headers (`Name: value` per line).

    Both show a timeout in seconds, the declared tools (one `name` per line, with an optional ` — description`) and a note.
  - **Hint.** "Write a secret as ${NAME}. Its value is set separately and never shown again."
  - **Props:** `{ initial?: McpServerVersion; saving: boolean; onsave: (body) => void; oncancel: () => void }`.
- **`McpServerDetail`.**
  - **Versions and editing.** The version list, and **Edit**, which saves with `baseVersion`. On `SERVER_CHANGED`, show the newer-version message.
  - **Secrets.** Each referenced name shows its state:
    - **Set…** opens a password input and sends a `PUT`. The value is cleared from component state right after the request.
    - **Confirm for <target>** appears when the secret is `unconfirmed`.
    - **Remove**.
  - **Tools.**
    - **Refresh tools** appears for `http` servers only. A pending listing shows the added, removed and changed tool names, and a tool table with hidden-character badges, then **Accept listing**.
    - `SECRET_NOT_READY` shows: "Set or confirm these secrets first: <names>."
    - A `PROVIDER_ERROR` or `TEMPORARILY_UNAVAILABLE` shows `listingMessage(fields[0].code)`.
    - Local, `sse` and built-in servers show "Tools are declared, not listed."
  - **Lifecycle.** **Archive** or **Restore**, and **Delete**. On `SERVER_IN_USE`, show the in-use message.

- [ ] **Step 1: Write the failing tests** (mount `AppShell` at `/settings/mcp-servers`, with a stubbed `fetch`)

```ts
it('imports after a dry run and sends the values the owner keeps as plain text', async () => {
  // the dry-run preview lists AUTHORIZATION and LOG_LEVEL; ticking "Keep as plain text" for LOG_LEVEL makes the Import POST body
  // include keepPlain [{ server: 'docs', kind: 'env', key: 'LOG_LEVEL' }]
});
it('sets a secret without leaving its value anywhere on the page', async () => {
  // typing 'sk-secret' and saving sends PUT .../secrets/AUTHORIZATION { value: 'sk-secret' };
  // afterwards document.body.innerHTML doesn't contain 'sk-secret', and no input holds it
});
it('confirms a secret after the server moved to a new target', async () => { /* an unconfirmed secret shows "Confirm for https://new.example"; clicking it posts .../confirm */ });
it('refreshes tools, shows what changed and accepts the listing', async () => { /* changes.changed ['get_issue'] is visible; Accept listing posts .../tool-listings/l-2/accept */ });
it('tells a desktop owner to declare tools when the server is on a private address', async () => {
  // tool-listing returns 502 with fields [{ field: 'listing', code: 'PRIVATE_ADDRESS' }]; the PRIVATE_ADDRESS sentence is shown
});
it('explains stale edits and servers that are still in use', async () => { /* SERVER_CHANGED and SERVER_IN_USE messages */ });
```

- [ ] **Step 2: Run the test and confirm it fails**

Run: `npx vitest run --config vitest.ui.config.ts src/web/settings/McpServersPage.test.ts`

Expected: FAIL.

- [ ] **Step 3: Implement the three components and `listingMessage`,** following the screens above.

- [ ] **Step 4: Run the UI tests and confirm they pass**

Run: `npx vitest run --config vitest.ui.config.ts`

Expected: PASS.

- [ ] **Step 5: Allowlist and commit**
  - Add the new files to `.containerignore`.
  - Commit: `git add -A && git commit -m "feat: manage MCP servers, secrets and tool listings in Settings"`

### Task 12: Default loadouts in Settings

**Files:**

- Create: `src/web/settings/DefaultLoadouts.svelte`
- Modify: `src/web/settings/Management.svelte`, which renders `<DefaultLoadouts />` after **Copilot access** when the instance settings load
- Test: `src/web/settings/DefaultLoadouts.test.ts`

**Interfaces:**

- Consumes:
  - `GET` and `PUT /api/copilot/default-loadouts`, and `GET …/preview` (Task 9);
  - `GET /api/settings/skills`, following `nextCursor` to the end;
  - `GET /api/settings/mcp-servers`, plus `GET /api/settings/mcp-servers/:id` for each server that isn't archived, to learn its tools: the accepted listing, otherwise the latest declared tools, keeping each built-in tool's `roles`.

**Screen.**

- **One block per role:** **Planner**, **Implementer** and **Reviewer**.
  - **Skills** is a checklist of skills that aren't archived, each showing its version and a **built-in** badge.
  - **Tools** are grouped by server. A built-in tool appears only for the roles it serves.
  - Required tools are checked, disabled and labeled **Required**.
- **Count and warning.**
  - The tool count reads "n tools".
  - Above 25, show: "Agents choose worse among many tools. Keep each role under 25."
- **Save.**
  - It sends `PUT` with `version`.
  - On `SETTINGS_CHANGED`, it reloads and shows: "These defaults changed elsewhere. Review them and save again."
  - On `422`, it lists `fieldMessage` for each field.
- **Preview resolved loadouts.** For each role, show **Ready** or **Blocked**, with one sentence per problem:
  - `SKILL_ARCHIVED`: "Skill <subject> is archived."
  - `SERVER_ARCHIVED`: "Server <subject> is archived."
  - `SECRET_UNSET`: "Secret <subject> isn't set."
  - `SECRET_UNCONFIRMED`: "Secret <subject> must be confirmed for the server's new address."
  - `TOOL_MISSING`: "Tool <subject> is no longer offered."
  - `LISTING_NEEDED`: "Server <subject> needs its tools listed and accepted."

  Tools with source `declared` read "declared, not verified".

- [ ] **Step 1: Write the failing tests** (mount `AppShell` at `/setup`, with a stubbed `fetch`, as `Management.test.ts` does)

```ts
it('shows each role with its required tools locked', async () => { /* submit_plan under Planner is checked and disabled, labeled Required */ });
it('saves the chosen skills and tools with the current version', async () => {
  // ticking sentry/get_issue for Implementer and saving sends PUT /api/copilot/default-loadouts with version 3 and that tool added
});
it('warns above 25 tools and reloads after a conflicting save', async () => { /* the warning text appears at 26; a 409 SETTINGS_CHANGED shows the reload message */ });
it('previews blocked roles with one sentence per problem', async () => {
  // a preview with SECRET_UNSET 'sentry.AUTHORIZATION' and a declared tool shows "Secret sentry.AUTHORIZATION isn't set." and "declared, not verified"
});
```

- [ ] **Step 2: Run the test and confirm it fails**

Run: `npx vitest run --config vitest.ui.config.ts src/web/settings/DefaultLoadouts.test.ts`

Expected: FAIL.

- [ ] **Step 3: Implement `DefaultLoadouts.svelte` and render it from `Management.svelte`.**

- [ ] **Step 4: Run the UI tests and confirm they pass**

Run: `npx vitest run --config vitest.ui.config.ts`

Expected: PASS.

- [ ] **Step 5: Allowlist and commit**
  - Add the two files to `.containerignore`.
  - Commit: `git add -A && git commit -m "feat: set default loadouts and preview them in Settings"`

### Task 13: Documentation and whole-branch verification

**Files:**

- Modify: `README.md`, adding a **Skill and MCP server stores** section after **Configure delegated identity**
- Modify: `docs/architecture/skill-and-mcp-stores/skill-and-mcp-stores-c4.excalidraw`, its PNGs and its `README.md`, so what this plan built is drawn as built

**The README section says, in plain sentences:**

- **Where.** In management mode, the instance owner manages skills and MCP servers under **Settings › Skills** and **Settings › MCP servers**. Each requester sets default loadouts under Settings.
- **Versions.** Every save is a new version, and built-ins are read-only.
- **Secrets.** Secret values are write-only. They're kept in the credential vault and covered by the stopped, paired backup.
- **Tool listing.** The factory lists tools only from public HTTPS servers. Declare tools for local or private servers.
- **Nothing consumes the stores yet.** Only BYOC runs will use them, and BYOC needs the runner, which isn't built. GitHub-managed and factory-managed runs never receive store content.

- [ ] **Step 1: Write the README section**

- [ ] **Step 2: Mark what shipped as built in the diagrams**

In the Excalidraw source, every card this plan built gets a solid border and loses "[planned]" from its title, and each frame's subtitle status changes to match. Team runs, BYOC, the runner and the runner API stay as they are. Export a new PNG of every changed frame, and update the set's status table if it no longer fits.

Run, in Bash: `grep -o '"text": "[^"]*\[planned\][^"]*"' docs/architecture/skill-and-mcp-stores/skill-and-mcp-stores-c4.excalidraw | grep -v '= planned'`

Expected: only work this plan didn't build: the team-runs arrow label in frame 1, and the GitHub-managed and factory-managed cards in frame 8, unless team runs has shipped by then.

- [ ] **Step 3: Run every check**

Run: `npm run check && npm run coverage && npm run build`

Expected: PASS, with both coverage reports at 95% or above for lines, statements, branches and functions.

- [ ] **Step 4: Confirm every new file is allowlisted**

Run: `bash -c 'for f in $(git diff --name-only --diff-filter=A main -- src); do grep -qxF "!$f" .containerignore || echo "missing: $f"; done'`

Expected: no output.

- [ ] **Step 5: Prove the image still builds, where Podman is available**

Run: `bash scripts/container-smoke.sh podman "$npm_config_path"`

Expected: the image builds, and the smoke checks pass.

- [ ] **Step 6: Commit**

```bash
git add -A && git commit -m "docs: describe the skill and MCP server stores"
```

