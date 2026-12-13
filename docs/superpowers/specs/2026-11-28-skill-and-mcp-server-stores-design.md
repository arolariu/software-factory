# Skill and MCP server stores, and BYOC runs

**Status:** Proposed for review. Extends [GitHub team runs](2026-11-28-github-team-runs-design.md), the [backend system design](2026-11-26-backend-system-design.md), the [internal API](2026-11-26-internal-api-design.md) and the [desktop management plane](2026-11-27-desktop-management-plane-design.md). The decision is recorded in [ADR 0006](../../adr/0006-skills-and-mcp-servers-reach-agents-through-byoc-runners.md), the C4 views and flows are in [the diagrams](../../architecture/skill-and-mcp-stores/README.md), and the words are defined in the [glossary](../../../GLOSSARY.md).

## Intent

Software Factory keeps the skills and MCP servers its agents work with:

- The instance owner can add any skill to the instance's **skill store**, by uploading it or writing it in Settings.
- The instance owner can add any MCP server to the **MCP server store**, together with the tools it exposes.
- Every edit becomes a new version, kept in the factory's data layer.

When a requester starts a run in the new **BYOC** (bring your own compute) work mode, they choose skills and tools for each role. That choice is the role's **loadout**. A **runner**, defined by the factory and installed on compute the requester provides, injects exactly those versions into the microVM where each session's model works.

**Why the factory keeps them.** Agents should get the same capabilities wherever they run:

- without committing files to every target repository;
- edited once by the instance owner, and used by the next run.

GitHub-hosted Copilot can't take them today (see [Platform facts](#platform-facts-this-design-relies-on)). So the stores ship now, and their only consumer, the runner, follows in its own design. BYOC needs nothing but a git remote, so it works for any repository the factory can connect. It replaces the [deferred Azure DevOps runner](2026-11-28-github-team-runs-design.md#deferred-azure-devops-runner) of team runs.

**This work is done when**, on a hosted or a desktop instance, the instance owner can:

- upload a skill folder and an `mcpServers` JSON file;
- edit both and see every version;
- list a remote server's tools;
- set secrets that are never shown again;
- set a default loadout for each role;
- preview exactly which versions a BYOC run would receive.

No run uses the stores until the runner exists.

## Goals, non-goals and anti-goals

**Goals**

- **A skill store.** Any skill in the [Agent Skills](https://agentskills.io/specification) format, uploaded or written in Settings, versioned, plus built-in skills that ship with each release.
- **An MCP server store.** Local and remote server definitions, imported as `mcpServers` JSON or written in Settings. They're versioned, keep their secrets in the vault and record the tools each server exposes. A built-in `software-factory` server ships with each release.
- **Loadouts.** Default loadouts per role, and the rule that turns them into a run's loadouts, pinned to exact versions.
- **The BYOC architecture,** in enough detail for the runner to be designed against it.

**Non-goals**

- **The runner,** its contract with the factory, and its code. They get their own design.
- **Starting BYOC runs.** The work mode stays unavailable until a runner exists.
- **Store content in GitHub-managed or factory-managed runs.** They keep the role instructions of team runs and get nothing from the stores. *(The requester's decision.)*
- **Importing from git repositories, marketplaces or Agent Plugins packages,** and exporting.
- **OAuth sign-in to MCP servers.** Only static secrets are supported.
- **Other customizations in the stores:** custom agents, hooks, rules, commands and language servers.
- **Per-repository stores or defaults,** and permissions for a team.
- **Starting a local MCP server on the factory's host,** even to list its tools.

**Anti-goals.** Any of these makes the work a failure, even if it runs:

- **Mutation.** Changing a version after it's saved, or a run's loadouts after they're resolved.
- **Secret exposure.** A secret value appearing in any of these:
  - the portal or a DTO;
  - a log line or an audit record;
  - an error;
  - an export.
- **Running untrusted code.** Starting an MCP server command or a skill's script in the factory process.
- **Tool grants from a skill.** A skill's `allowed-tools` granting a tool that the loadout didn't select.
- **Leaking store content.** Sending it to a GitHub-hosted session, or committing it to a target repository.
- **Unsourced tools.** Offering a tool without saying where its definition came from.

## Platform facts this design relies on

These were checked on 2026-11-28 against `@github/copilot-sdk` 1.0.34, its bundled runtime 1.0.112 and GitHub's documentation.

| Fact | Consequence |
| --- | --- |
| **Callbacks are rejected.** Creating a cloud session fails before any network call (`Unhandled method session.create`) with any of these: client tools, a permission handler, or the SDK's default for sub-agent streaming. A fixed `sessionId` is rejected with "Cannot specify sessionId when creating a remote session in the cloud". This was reproduced locally against the bundled runtime, with a fake token and an unreachable task service. | The factory can't serve tools to a GitHub-hosted session over its SDK connection. The current `cloud-launch.ts` passes both a session ID and a permission handler. The session ID that team runs reserve in advance needs revisiting in that design. |
| **Static settings are unproven remotely.** MCP servers, custom agents, skill and plugin directories and system messages pass local validation for cloud sessions. Nothing documents whether the remote sandbox honors them. Skill and plugin directories are paths on the SDK's host, and skill providers are rejected for cloud sessions. | Even static injection into factory-managed sessions is unproven. |
| **GitHub-managed sessions take text and named profiles.** Issue assignment and `@copilot` follow-ups run on GitHub Actions. They take `custom_instructions` text and the name of a custom agent profile from the repository or from the organization's `.github` or `.github-private` repository. Repository skills, plugins and hooks need committed files. | GitHub-managed runs can't receive store content without commits, which team runs forbid. |
| **Cloud agents have narrow MCP support.** They support MCP tools only, and authenticate to remote servers with static header secrets only. A repository's MCP configuration has no documented write API. | Third-party secrets would have to live in GitHub's settings. |
| **Local sessions accept everything.** Local SDK sessions accept skill directories, plugin directories, MCP servers with a `tools` allowlist each, custom agents, tool filters, and client tools with handlers. | A runner that runs local sessions can inject everything. That's why BYOC is the consumer. |
| **Agent Skills defines the skill format.** A skill is a directory with a `SKILL.md` file and optional files. The frontmatter has: <ul><li>`name`: 1 to 64 characters of `a-z`, `0-9` and `-`, with no leading, trailing or doubled hyphen, matching the directory;</li><li>`description`: 1 to 1,024 characters;</li><li>optional `license`, `compatibility`, `metadata` and an experimental `allowed-tools`.</li></ul>[Agent Plugins](https://agent-plugins.org/) packages skills and MCP servers together. | The skill store keeps skills in this format. A runner can mount them, or a generated plugin, unchanged. |

## Approaches

| Approach | Trade-offs | Outcome |
| --- | --- | --- |
| **Versioned records in SQLite.** Each save adds an immutable version. Secrets go into the existing vault. Built-ins come from files in each release. | It reuses what the factory already has: migrations, owner-only and audited Settings, the vault, and the paired backup. The history and comparison views are ours to build. | **Chosen by the requester.** |
| **A git-backed store** on the data volume, optionally pushed to GitHub. | It gives real history, diffs, review by pull request, and sharing between instances. It also adds a second store and git on the factory host, makes the backup a three-part set, and secrets still need the vault. | Rejected. Sharing can come later as export. |
| **Whole Agent Plugins packages as the unit.** | Existing plugins would import as they are. It's coarser than the per-skill and per-tool choice the requester wants, and every package's secrets would have to be pulled out. | Rejected. Importing packages can come later. |

**The requester's earlier decisions in the same conversation:**

- The factory loads any skill file and any MCP server configuration with the tools it exposes. Both can be uploaded and edited on the fly in Settings, and are kept in the data layer for the runner.
- Skills and tools are chosen when a run is scheduled, and injected into the runner's microVM.
- BYOC is a third work mode and works for any git repository. The runner's contract and code aren't part of this work.
- GitHub-hosted runs get nothing from the stores until BYOC exists.

**The designer's calls,** confirmed by the requester:

- **Pinning.** A run pins the versions it was given, so an edit affects only later runs.
- **Ownership.** Only the instance owner edits the stores.
- **Servers.** A server is local or remote, and its secrets live in the vault.
- **Tool listing.** The factory lists the tools of remote servers only.
- **Selection.** Each role is chosen separately, starting from defaults.
- **Fetching.** The runner fetches through an API instead of reading SQLite.
- **Built-ins.** The stores ship with built-in skills and a built-in `software-factory` server.

Other designer's calls are marked where they appear.

## Skills

A **skill** has a stable ID, a unique name and an ordered list of versions.

**Names.** The name follows the Agent Skills rules and never changes. Renaming means creating a new skill. *(Designer's call: names are what agents and the frontmatter refer to.)*

**Versions.** A version is immutable. It holds:

- `SKILL.md`: frontmatter whose `name` equals the skill's name and whose `description` is valid, followed by the body.
- Optional files, as relative paths with text or binary content. These paths are refused:
  - absolute paths;
  - `.` or `..` segments;
  - backslashes or control characters;
  - two paths that differ only in case.
- A SHA-256 hash over the sorted paths and contents.
- The author, the time and an optional note.

**Limits.** Each version is bounded. The builder sets the limits, within these maxima:

- 256 KiB for `SKILL.md`;
- 100 files;
- 5 MiB in total.

**Saving.**

- A save names the version it started from. If another save happened since, it returns `409 SKILL_CHANGED`, and the editor offers to compare the two. *(Designer's call.)*
- Saving unchanged content returns the existing version and creates none.

**Uploading.**

- Upload accepts a single `SKILL.md`, or a folder picked in the browser and sent as files with their relative paths. *(Designer's call: no archive parser on the server.)*
- If the uploaded skill's name already exists, the upload adds a version to that skill after the instance owner confirms.

**Editing.**

- New skills can be authored manually or from an AI-assisted `SKILL.md` proposal. The server validates the proposal with the skill parser before returning it to the editor; the owner can review and edit it. Generation does not persist the proposal or create a skill or version: only the existing Save action does so.
- The editor shows the frontmatter fields, the body with a rendered preview, and the file list.
- The preview renders Markdown through the portal's existing sanitizer. Skill text is never trusted as HTML.

**`allowed-tools`.** Frontmatter is stored as written. `allowed-tools` is shown as advisory, because only a loadout grants tools, and the runner contract must enforce that. *(Designer's call.)*

**Archive and delete.**

- **Archive** hides a skill from new choices. Its versions stay, because runs may pin them.
- **Delete** is offered only for a skill that no default loadout references and no run has pinned. *(Designer's call.)*

## MCP servers

An **MCP server** has a stable ID, a unique name and an ordered list of versions. The name uses `a-z`, `0-9` and `-`, and is the key an agent sees. Each version is immutable and holds the server's transport:

- **Local:** a command, its arguments, its environment variables and a timeout. It only ever starts inside a runner's microVM.
- **Remote:** an HTTPS URL, its headers and a timeout, over Streamable HTTP. An SSE server is accepted on import for compatibility. *(Designer's call.)*

A version's **target** is the URL's origin for a remote server, or the command and its arguments for a local server.

### Secrets

- **References, not values.** A version's settings are plain text. Environment values, header values and arguments may contain references written `${NAME}`, for example `"Authorization": "Bearer ${SENTRY_TOKEN}"`. Commands and URLs may not. Each `NAME` is a secret of that server, and its value lives in the vault.
- **Write-only.** Settings shows only whether each referenced secret is set, which target it's confirmed for, and when it changed.
- **Where a value goes.** A secret leaves the vault only for:
  - the factory's own tool listing of that server;
  - a BYOC session that chose that server.
- **Tied to the target.** A secret is confirmed for the target of the version it was set under. When a new version changes the target, each secret needs the instance owner to confirm it again, or to replace it, before it's sent anywhere. This keeps an edited URL or command from carrying existing credentials to a new place.
- **Independent of versions.** Changing a secret's value doesn't create a version. A run receives the value current when its runner fetches the loadout.
- **Incomplete servers.** A server whose latest version references a secret that is unset or unconfirmed is shown as incomplete, and can't be chosen.

*(Designer's call.)*

### Import

- **Format.** Import accepts JSON in the `mcpServers` shape that the Copilot CLI and SDK use: `type` (`local`, `stdio`, `http` or `sse`), `command`, `args`, `env`, `url`, `headers`, `tools` and `timeout`.
- **References stay references.** A value written as `${API_KEY}` keeps its reference, and becomes an unset secret named `API_KEY`.
- **Literal values become secrets.** A literal value in `env` or `headers` is moved into a secret named after its key, and the version keeps a reference in its place. Header names become upper-case with `-` turned into `_`. The instance owner can keep a value as plain text instead.
- **Preview first.** Before anything is saved, the import shows:
  - each parsed server;
  - which values will become secrets;
  - any name conflicts.
- **Tool names.** A `tools` list other than `*` becomes the server's declared tools.

*(Designer's call.)*

### Tools

Each server version has a tool list. Every tool records:

- its name and description;
- its input schema;
- its read-only hint, when the server provides one;
- its **source**, which is one of:
  - **listed:** the factory called the remote server's `tools/list` with the version's secrets;
  - **declared:** the instance owner entered it, as a name with an optional description. This applies to local servers and to remote servers the factory can't reach.
  - **listed by a runner:** added once runners exist.

**List tools** is an action the instance owner starts. The factory's listing call:

- is bounded in time and size;
- uses HTTPS only and follows no redirects;
- refuses private, loopback and link-local addresses, checked on the address actually connected to.

The tool descriptions and schemas it returns are untrusted text.

**Accepting a listing.**

- **Definition hashes.** Each listed tool's definition (its name, description and input schema) is hashed.
- **Review before use.** A new listing shows which tools were added, removed or changed since the accepted listing. New or changed tools become available to loadouts only after the instance owner accepts the listing. This keeps a server from quietly rewriting a tool's description after it was chosen.
- **Runner checks.** Loadouts pin each chosen listed tool's definition hash. Before starting a session, a runner refuses a tool whose definition is missing or different, and fails closed.

**Declared tools.**

- Declared tools have no definition to hash, so loadouts pin them by name. The preview marks them "declared, not verified".
- Once runners exist, a runner's listing of a local server, accepted by the instance owner, replaces its declared names with hashed definitions.

**New versions.**

- A new version whose target is unchanged keeps the previous version's accepted listing, so a change such as a new timeout doesn't disturb any loadout.
- A version that changes the target starts with no accepted listing. Default loadouts that use it show the server as needing review.

*(Designer's call: the address check means a desktop instance can't list a server on its own network. Declaring that server's tools covers it.)*

**Archive and delete** work as they do for skills.

## Built-ins

Each release ships built-in skills and one built-in MCP server.

- They're read-only, can be chosen like any other entry, and a skill can be duplicated into an editable one.
- Each built-in records the release it came from.
- A release that changes a built-in adds a version, and earlier versions stay for runs that pinned them.

*(Designer's call.)*

**The skills: `factory-planner`, `factory-implementer`, `factory-reviewer` and `factory-merger`.** The role skills teach their roles how to work inside a run:

- the plan and verdict fields that team runs define: a plan's pieces with their scope, acceptance checks and dependencies, and a verdict's findings with their severity, path, summary and suggestion;
- staying within a piece's scope;
- using the `software-factory` tools.

`factory-merger` is optional and can be selected in an implementer loadout. It is suitable for a future BYOC resolver; BYOC runs and resolver loadout delivery are not yet implemented. It does not add a persisted loadout role or authorize an automatic merge; the owner controls the final merge. Factory skills reach BYOC sessions only.

**The `software-factory` server: the factory's own tools for agents.**

- **Served by the runner.** A runner will serve it inside the microVM and forward each call to the factory over the runner's own connection. No factory endpoint is exposed to the internet, and no credential reaches the agent.
- **No run or repository arguments.** The runner binds each call to the session's run and role.

| Tool | Roles | Purpose |
| --- | --- | --- |
| `get_run_context` | all | Returns the parent issue and the approved plan summary. For implementers and reviewers, it also returns the piece's scope and acceptance checks. Everything comes back as data marked off from instructions. |
| `submit_plan` | planner | Submits a plan revision, validated against the plan rules of team runs. Ends the turn. |
| `submit_review` | reviewer | Submits a verdict and findings for the head commit that was reviewed, validated against the review rules of team runs. Ends the turn. |
| `report_progress` | implementer | Adds a short status line to the run view. |
| `ask_requester` | all | Asks the requester a question. The session waits for the answer. |
| `report_finding` | all | Notes a problem outside the piece's scope as a suggestion for the requester. Capped per run. |

Each release declares these tools and the roles they serve. Their schemas and transport belong to the runner design. Until that design defines them, they're declared tools: pinned by name, and given definition hashes once their schemas ship. A tool can't be chosen for a role it doesn't serve.

**Required tools.** Every loadout includes the `software-factory` tools its role can't work without, and Settings shows them locked:

- `get_run_context` for every role;
- `submit_plan` for the planner;
- `submit_review` for the reviewer.

The built-in skills are optional, so a requester can replace them with their own. *(Designer's call.)*

In BYOC runs, plans and verdicts arrive through `submit_plan` and `submit_review`, not as a fenced JSON block at the end of the turn. The validation and revision rules of team runs apply unchanged. *(Designer's call.)*

## Loadouts

A **loadout** is the skills and tools that one role receives in one run.

### Default loadouts

- **Where they live.** Each requester has a default loadout for each role: planner, implementer and reviewer. They live in the requester's Copilot settings, beside the default work mode and models from the [UI/UX vision](../../ux/ui-ux-vision.md).
- **Stored separately.** This work stores default loadouts itself, so it doesn't wait for team runs to add the other defaults.
- **What they reference.** Defaults point to skills and servers, not versions, and choose tools by name.
- **The initial defaults.** A requester starts with each role's built-in skill and that role's `software-factory` tools; `factory-merger` is selectable, not a separate default role.

*(Designer's call.)*

### Resolution

When a BYOC run starts, each role's loadout is resolved:

- every skill to its latest version;
- every server to its latest version;
- every chosen listed tool to its definition hash in that server's accepted listing, and every declared tool to its name;
- every referenced secret checked as set and confirmed for the version's target.

The resolved loadouts are stored with the run and never change, so an edit made while a run works affects only later runs.

Resolution fails, naming the reason, if:

- a chosen skill or server is archived;
- a secret is unset or unconfirmed;
- a chosen tool is gone from the accepted listing or the declared tools;
- the server's target changed and it has no accepted listing yet.

*(Designer's call.)*

**Tool count.** Settings warns when a role's loadout has more than 25 tools, the required ones included, because agents choose worse among many tools. *(Designer's call.)*

### Choosing loadouts for a run

For a BYOC run:

- **Configure run** shows each role's loadout, pre-filled from the defaults, and lets the requester change it for that run only.
- **Start run** uses the defaults unchanged.

GitHub-managed and factory-managed runs don't show loadouts. *(The requester's decision.)*

### Preview

Until a runner exists, Settings offers a **preview** of the loadouts a BYOC run would resolve to now. It shows, for each role:

- every skill version;
- every server version and tool;
- the status of every secret.

It exercises resolution without a run. *(Designer's call.)*

## BYOC: the architecture

This section fixes the shape that the runner design will detail.

- **The work mode.** BYOC is chosen per run, like the other two work modes. Every session of a BYOC run runs on a runner: the planner, the implementers and the reviewer. *(Designer's call: the whole run uses one kind of compute.)*
- **The runner.**
  - A program defined by the factory, installed on compute the requester provides: a workstation, a virtual machine or a server.
  - It is connected to the instance and runs each session in its own microVM.
  - Inside the microVM it starts a local Copilot SDK session under the requester's Copilot grant, and injects the session's loadout:
    - its skills, as a directory outside the repository checkout;
    - its MCP servers, each with only the chosen tools;
    - the `software-factory` server, bridged to the factory.
- **Any git repository.** The runner only needs a git remote. The factory still reads issues and opens pull requests through its provider adapters, so a BYOC run can start wherever the factory has an adapter: GitHub and Azure DevOps.
- **The flow of data.**
  - The factory owns the stores and the resolved loadouts.
  - A runner never reads SQLite, which is host-local by design. It fetches a session's loadout through an authenticated runner API.
  - It receives secrets for that session only, and discards them with the microVM.
- **Isolation.** The microVM technology is the runner design's choice. The findings on Microsoft Execution Containers in [team runs](2026-11-28-github-team-runs-design.md#deferred-azure-devops-runner) are its starting point.

```text
Instance owner ──edits──▶ Skill store ┐
                          MCP server store ┼──▶ Default loadouts ──Start BYOC run──▶ Resolved loadouts (pinned)
Vault (secret values) ────────────────┘                                                     │
                                                         runner API, one session at a time  ▼
Requester's compute: Runner ──▶ microVM per session: Copilot SDK session
                                  ├─ skills directory (outside the checkout)
                                  ├─ MCP servers, only the chosen tools
                                  └─ software-factory tools ──bridged──▶ factory
```

**For the runner design** (not decided here):

1. **Connection.** How a runner registers, authenticates and stays connected, and how it reaches a desktop instance that listens only on loopback.
2. **Credentials.** How the runner gets the requester's Copilot and repository credentials without storing them, and who authors commits and pull requests.
3. **Secret custody.** Whether MCP secrets enter the microVM at all. Secrets passed as environment variables are readable by the agent. A proxy outside the microVM that adds remote servers' headers keeps them out of its reach.
4. **Delivery.** The loadout's format as delivered, likely a generated Agent Plugins directory with a versioned format. It's mounted read-only, outside anything the agent can write.
5. **Enforcement.** How tool allowlists and definition hashes are enforced inside the session and verified at start, failing closed on any difference.
6. **Egress.** The network policy for each chosen MCP server.
7. **Local tools.** How a runner lists a local server's tools and reports them back for acceptance.
8. **Sessions.** Observation, usage, stop and recovery.
9. **The bridge.** How the `software-factory` tools are bridged, and their schemas.

## Trust and secrets

- **Who edits.** Only the instance owner reads and edits the stores. In the PoC, the instance owner is the only requester.
- **Audit.** Every change is audited with:
  - the actor and the action;
  - the object and its version;
  - the time.

  Audit records never hold values. *(Designer's call.)*
- **Secrets in the vault.**
  - Secret values live in the existing vault, bound to their server and name, so a ciphertext can't be moved to another server.
  - They're covered by the stopped, paired backup of the two databases.
  - A secret missing from a restored vault shows as unset.
- **Running nothing.** The factory process never starts a local server or a skill's script, and never fetches skill content from a URL. Its only outbound calls for the stores are tool listings of remote servers.
- **Untrusted text.** The portal treats skill text, tool descriptions and schemas as untrusted.
  - It renders them as sanitized Markdown or plain text.
  - It flags invisible and bidirectional-control Unicode characters, which can hide instructions from a human reviewer. *(Designer's call.)*
- **Stated risk.** Skills are instructions the instance owner chose to trust. A skill can ask an agent to do anything its tools allow. The microVM and the loadout's tools bound what the agent can actually do.

## Portal

**Settings gains three areas.** The visual design follows the [UI/UX vision](../../ux/ui-ux-vision.md). The sketches only fix content and order.

- **Skills** and **MCP servers** join the instance settings, which only the instance owner can see.
- **Default loadouts** join the requester's Copilot settings, after the default work mode and models.

```text
Settings › Skills                                        [Upload…] [New skill]
  factory-reviewer   built-in · v2 · release 0.3.0   Review one piece's pull request   [Duplicate]
  repo-conventions   v4 · edited 2 h ago             Coding conventions for acme services
  release-notes      archived · v1                                                     [Restore]

Settings › Skills › repo-conventions                        v4 ▾   [Edit] [Archive]
  Files     SKILL.md · examples/handler.ts
  History   v4 2 h ago "tighten error rules" · v3 · v2 · v1          [Compare v3 → v4]

Settings › MCP servers                                   [Import JSON…] [New server]
  software-factory  built-in · served by the runner      6 tools · declared by release
  sentry            remote · https://mcp.sentry.dev      12 tools · 1 changed, review ⚠ · secrets 1 of 1 set
  docs              local · npx -y @acme/docs-mcp         4 tools · declared · secrets 0 of 1 set ⚠

Settings › Copilot › Default loadouts (BYOC)
  Planner      skills  factory-planner
               tools   software-factory: get_run_context 🔒, submit_plan 🔒, ask_requester
  Implementer  skills  factory-implementer, repo-conventions
               tools   software-factory: get_run_context 🔒, report_progress · sentry: get_issue, search_events
  Reviewer     skills  factory-reviewer
               tools   software-factory: get_run_context 🔒, submit_review 🔒 · sentry: get_issue
  [Preview resolved loadouts]
```

**Once BYOC exists,** Configure run gains the third work mode and the loadouts:

```text
Configure run · #42 Fix pagination on large imports
  Work mode    ( ) GitHub-managed   ( ) Factory-managed   (•) BYOC · runner build-box-1
  Implementer  skills [x] factory-implementer v2  [x] repo-conventions v4  [ ] release-notes
               tools  sentry: [x] get_issue  [x] search_events  [ ] resolve_issue
  Reviewer     skills [x] factory-reviewer v2
               tools  sentry: [x] get_issue
                                                           [Cancel] [Start run]
```

## HTTP contract additions

Every route follows the [shared HTTP rules](2026-11-26-internal-api-design.md#shared-http-rules):

- owner-only, so anyone else gets `403 ACCESS_DENIED`;
- `no-store` responses;
- CSRF and origin checks on unsafe requests;
- stable problem codes;
- bounded request bodies.

Default loadouts sit with the other Copilot routes and are requester-scoped instead.

| Method and path | Contract |
| --- | --- |
| `GET /api/settings/skills` | `Page<SkillRow>`. Optional `archived`. |
| `POST /api/settings/skills` | `{files: {path, text \| base64}[], note?}` creates a skill from its `SKILL.md`. Returns `201 SkillDetail`. Errors: `409 SKILL_NAME_TAKEN` with the existing ID; `422 INVALID_SKILL` with field codes. |
| `GET /api/settings/skills/{id}` | `SkillDetail`: metadata, versions and where the skill is referenced. |
| `GET /api/settings/skills/{id}/versions/{n}` | The version's files. |
| `POST /api/settings/skills/{id}/versions` | `{baseVersion, files, note?}`. Returns `201` for a new version, or `200` with the existing one when nothing changed. Errors: `409 SKILL_CHANGED`, `409 BUILT_IN_READ_ONLY`, `422 INVALID_SKILL`. |
| `POST /api/settings/skills/{id}/duplicate` | `{name}` copies the latest version into a new skill. |
| `POST /api/settings/skills/{id}/archive`, `POST …/restore`, `DELETE /api/settings/skills/{id}` | Archive and restore always succeed. Delete returns `409 SKILL_IN_USE` while a default loadout references the skill or a run has pinned it. |
| `GET /api/settings/mcp-servers`, `GET /api/settings/mcp-servers/{id}` | Rows, and detail with versions, secret status (never values) and tool lists. |
| `POST /api/settings/mcp-servers/import` | `{json, dryRun}`. A dry run returns what would be created. A real run creates the servers and stores the secret values. |
| `POST /api/settings/mcp-servers`, `POST /api/settings/mcp-servers/{id}/versions` | Creates a server, or adds a version with `baseVersion`. Error: `409 SERVER_CHANGED`. Declared tools belong to the version. |
| `PUT /api/settings/mcp-servers/{id}/secrets/{name}`, `DELETE …` | Write-only `{value}`, confirmed for the current target. Returns `204`. |
| `POST /api/settings/mcp-servers/{id}/secrets/{name}/confirm` | Confirms an existing value for the current target after a target change. Returns `204`. |
| `POST /api/settings/mcp-servers/{id}/tool-listing` | Lists a remote server's tools now. Returns `200 ToolListing`, with the tools added, removed or changed since the accepted listing. Errors: `409 CAPABILITY_UNAVAILABLE` for local and built-in servers; `502 PROVIDER_ERROR` or `503 TEMPORARILY_UNAVAILABLE` with a safe reason. |
| `POST /api/settings/mcp-servers/{id}/tool-listings/{listingId}/accept` | Makes that listing the one loadouts use. Error: `409 LISTING_SUPERSEDED` if a newer listing exists. |
| `GET /api/copilot/default-loadouts`, `PUT …` | The requester's default loadouts, with `version`. Error: `409 SETTINGS_CHANGED`. Removing a required tool returns `422 REQUIRED_TOOL`. |
| `GET /api/copilot/default-loadouts/preview` | The loadouts a BYOC run would resolve to now, or the reasons it can't. |

## Records and invariants

The builder designs the tables and migrations. These must hold:

- **Unique names.** Skill names and server names are unique, ignoring case, among entries that aren't deleted.
- **Versions.**
  - Versions only append, and never change.
  - They're numbered per skill or server, with no gaps.
- **Secrets.**
  - A version never contains a secret value, only `${NAME}` references in environment values, header values and arguments.
  - A secret record holds only the server, the name, the vault reference, the target it's confirmed for, and when it changed.
- **Built-ins.** The API can't edit or delete a built-in. A release only appends its versions.
- **Tool lists.**
  - A tool listing belongs to one server version and records its source and time.
  - Each listed tool carries its definition hash.
  - Only an accepted listing feeds loadouts. A new version with an unchanged target keeps it.
- **Defaults and resolution.**
  - Default loadouts reference skills, servers and tool names. Resolution produces references to versions only.
  - Every loadout includes its role's required tools.
- **Resolved loadouts.** A resolved loadout never changes. The versions it references can never be deleted.
- **Audit.** An audit record holds the actor, the action, the object's type and ID, the version and the time.
- **Validation.** Every write is checked against the limits on the server. Text is stored as UTF-8 and never contains NUL characters.

## Delivery slices

1. **Skill store foundation:**
   - schema and validation;
   - versions;
   - audit;
   - seeding built-ins from release files;
   - the owner API.
2. **Skills in Settings:**
   - the list;
   - the detail view with its history and comparison;
   - the editor with a sanitized preview;
   - uploading a file or a folder;
   - duplicate, archive and restore.
3. **MCP server store:**
   - schema and secrets in the vault;
   - import;
   - the owner API;
   - remote tool listing with its network guard;
   - declared tools;
   - the built-in `software-factory` entry;
   - its Settings screens.
4. **Default loadouts:** per-role defaults with their required tools, resolution and its preview.

None of these slices depends on team runs being built. They can land before, alongside or after it.

These follow in the runner design: the runner, the runner API, BYOC in the run engine, and choosing loadouts in **Configure run**.

## Acceptance

**Skills.**

- Upload a real skill folder that includes a script, edit it twice, and compare the versions. Exactly three versions exist, each with its hash.
- An edit based on an older version gets `409 SKILL_CHANGED`.

**MCP servers.**

- Import an `mcpServers` file with one local and one remote server. Literal header and environment values become write-only secrets, and the versions keep `${NAME}` references in their place.
- **List tools** on a reachable remote server lists its tools. When a new listing changes a tool's description, that tool can't be chosen until the instance owner accepts the listing.
- A new version that moves a remote server to another origin leaves its secrets unconfirmed. The server is incomplete until the instance owner confirms or replaces each one.
- A URL that resolves to a private address is refused.

**Loadouts.**

- Set the default loadouts and preview them. A required tool can't be removed.
- Each of these makes the preview name the problem:
  - archiving a chosen skill;
  - deleting a referenced secret;
  - removing a chosen tool from a declared list.

**Fault tests,** run without network effects:

- invalid frontmatter, and a name that doesn't match;
- invisible or bidirectional-control characters in a skill or a tool description, which must be flagged;
- path traversal, oversized files and duplicate names;
- stale base versions;
- secrets absent from every response, log line and audit record;
- redirects, and slow or oversized listing responses;
- edits to a built-in refused;
- migrations safe to rerun at restart;
- a release that changes a built-in appending exactly one version.

**Checks.** Strict checks and both 95% coverage gates pass.

## Left to the builder

- **Storage:** the tables and migrations, within the invariants.
- **Limits:** the exact size limits, within the maxima.
- **Editing:** the comparison view and the editor components.
- **Listing:**
  - the MCP client used for listing, which must be pinned and approved;
  - which protocol revisions it speaks;
  - whether listing runs inline or through the operation loop, within a bounded time.
- **Built-ins:** the text of the built-in skills, and how releases package them.

## References

- [Agent Skills specification](https://agentskills.io/specification)
- [Agent Plugins](https://agent-plugins.org/)
- [Copilot SDK cloud sessions](https://github.com/microsoft/copilot-sdk/blob/main/docs/features/cloud-sessions.md)
- [Configure MCP servers for a repository](https://docs.github.com/en/copilot/how-tos/copilot-on-github/customize-copilot/configure-mcp-servers)
- [Custom agents configuration](https://docs.github.com/en/copilot/reference/custom-agents-configuration)
- [Copilot SDK issue: cloud sessions failing with `-32601`](https://github.com/microsoft/copilot-sdk/issues/2888)
