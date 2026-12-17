---
status: proposed
date: 2026-11-29
supersedes: ["0006"]
superseded_by: []
amends: ["0007", "0008"]
amended_by: []
---

# Plugins reach BYOC sessions through pinned loadouts

> **Implementation scope.** [L5](../architecture/diagrams/l5-plugin-install-to-session.md)
> shows versioned files and saved role defaults. Git URL installation, a pending
> update review queue and per-run deselection are proposals.

Plugins are installed on the factory and managed next to skills and MCP servers. When a BYOC run starts, the factory pins each role's loadout: the exact versions and hashes of every customization the owner left selected. For each session, the runner turns that loadout into one generated **loadout plugin**, checked by hash, which the session's Copilot home loads: instructions, skills and custom agents. A plugin's MCP servers join the MCP server store and are served through the factory MCP gateway ([ADR 0017](0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md)); its hooks, language servers and commands are stored but not used yet. No other runtime receives plugins.

## Context

- [ADR 0006](0006-skills-and-mcp-servers-reach-agents-through-byoc-runners.md) (proposed, PR #21) sends skills and MCP servers to agents only through BYOC runners. It rejected whole Agent Plugins packages as the unit ("coarser than choosing skills and tools one by one") and left importing them, custom agents, hooks, rules, commands and language servers as non-goals. A "generated Agent Plugins directory" appears only as the runner's likely delivery format.
- PR #23 builds PR #21's skill and MCP server stores (in `src/server/capabilities/`), with default loadouts per role. That design has no plugin store.
- [ADR 0010](0010-agent-work-runs-on-three-runtimes-behind-one-contract.md) (accepted): customizations reach only BYOC sessions (rule 8), and the runner pulls plugins and skills into each session's Copilot home (rule 3).
- On 29 November 2026 the owner settled that plugins are first-class customizations installed on the factory, and accepted three defaults: hooks and language servers are not used in the proof of concept; a plugin's MCP servers move to the factory MCP gateway; every enabled customization is pre-selected for a run, can be deselected, and is pinned at start.
- The Copilot SDK lets a session take plugin directories per session. A plugin is a `plugin.json` (legacy) or the Agent Plugins 1.0 layout: `skills/`, `mcp.json`, and `com.github.copilot/` with `agents/`, `commands/`, `rules/`, `hooks/` and `lsp.json`. Plugins don't auto-update (GitHub Docs, checked 29 November 2026).
- The BYOC design ([ADR 0007](0007-byoc-sessions-run-in-containers-on-a-rust-runner.md), [BYOC spec](../superpowers/specs/2026-11-29-byoc-runner-design.md)) gives the runner a loadout materializer and a loadout cache, mounts `/loadout` read-only into each session container, and has the link messages `loadout.get` and `blob.get`. It ignores the repository's MCP servers, hooks and custom agents, so a repository can't widen the loadout.

## Decision

Tags: _[settled]_ decided by the owner on 29 November 2026 · _[default]_ a default the owner accepted on 29 November 2026 · _[proposed]_ new here, open for the owner's decision.

### Plugins

1. Plugins MUST be installed on the factory and managed as customizations next to skills and MCP servers. On BYOC, the runner MUST unpack their instructions, skills and custom agents into the session's Copilot home. No other runtime receives them. _[settled]_
2. Hooks and language servers MUST NOT reach a session in the proof of concept. _[default]_
3. A plugin's MCP servers MUST be served through the factory MCP gateway (ADR 0017). _[default]_
4. A plugin MUST come from an uploaded archive or from a Git URL over HTTPS pinned to a commit: a GitHub repository the owner's grant can read, or a public repository. Marketplaces MAY follow in a later ADR. _[proposed]_
5. Import MUST accept Agent Plugins 1.0 and the legacy `plugin.json`, and normalize both into one plugin version with typed parts: instructions (rules), skills, custom agents, MCP server definitions, hooks, language servers and commands. _[proposed]_
6. Sessions receive only instructions, skills and custom agents. Hooks, language servers and commands MUST be stored and shown as "Not used yet". _[proposed]_
7. Each MCP server definition in a plugin MUST become an MCP server in the factory's store, owned by its plugin version and changed only by plugin updates. The owner sets its secrets at install; a server whose secrets are unset MUST NOT be offered (`SECRET_UNSET`). _[proposed]_

### Versions and updates

8. A plugin version MUST be immutable and content-addressed: SHA-256 over its normalized file tree. _[proposed]_
9. An update MUST be a new import that the owner reviews as a diff (files, parts, new MCP servers or tools, new secrets) before it becomes current; a `plugin_update` Needs you item (a kind proposed in ADR 0018) announces it. The factory MUST NOT apply an update by itself. _[proposed]_

### Loadouts

10. Every enabled customization MUST be pre-selected for a run's loadouts; the owner MAY deselect any of it for that run; the run MUST pin its loadouts when it starts. _[default]_
11. Defaults are per role (planner, implementer, reviewer), as in PR #23. Configure run MUST show every enabled item pre-selected. At start the run MUST pin exact version ids and hashes, and MUST NOT change them afterwards. Built-in tools are locked on. _[proposed]_
12. Names delivered to one role MUST be unique, ignoring case; a collision MUST refuse the start with `LOADOUT_NAME_CONFLICT`. A plugin's skills and custom agents keep the plugin's name as a prefix. _[proposed]_

### Delivery

13. For each session the runner MUST fetch the loadout manifest (`loadout.get`), fetch missing blobs by hash (`blob.get`), verify every hash, cache blobs by hash, and write one generated loadout plugin in the Agent Plugins 1.0 layout into the read-only `/loadout` mount. The session's Copilot home MUST register that one plugin directory: this is how rule 1's unpacking into the Copilot home is carried out, without letting the agent edit its loadout. _[proposed]_
14. The runner MUST NOT write anything MCP-related into the container: no `mcp.json`, server definition, address or secret. _[proposed]_

## Considered options

- **Deliver each plugin's own directory.** One plugin directory per installed plugin, as the SDK allows. Rejected: harder to pin and verify, it would carry each plugin's `mcp.json` and hooks into the container, and names can't be checked across plugins.
- **Copy the files into the read-write Copilot home.** Rejected: the agent could change its own loadout during the session, and a parked session's home would drift from its pins.
- **Commit plugins to the repository.** Rejected: it changes the owner's repository, and BYOC ignores repository customizations on purpose.
- **Plugins on GitHub-managed through repository settings.** Not chosen: ADR 0010 rule 8. GitHub applies the repository's own customizations there.
- **No plugin unit: skills and tools one by one (ADR 0006).** Rejected by the owner's decision of 29 November 2026: a plugin's parts belong together and update together. Configure run still lets the owner drop single items.
- **Follow the source automatically.** Rejected: an update can add tools, secrets or a process on the factory host, so the owner reviews each one.
- **One generated loadout plugin per session, read-only, pinned by hash.** Chosen.

## Consequences

- **Good:** a session gets exactly the pinned bytes. The runner checks every file by hash, and two sessions with the same pins get the same files.
- **Good:** one directory per session, one name check per role, and one runner cache keyed by hash, shared across runs.
- **Good:** a plugin's MCP servers inherit the gateway's custody of secrets: nothing of them reaches a runner or a container.
- **Cost:** an import pipeline, a normalizer, a review diff, a blob store and the runner's materializer. PR #23's tables gain plugin columns.
- **Cost:** prefixed names. A plugin whose instructions mention its skills by their bare names may need an update.
- **Risk:** a plugin's local MCP server is third-party code on the factory host. ADR 0017 runs it as a separate low-privilege process, and local servers don't merge until a proof shows that isolation (ADR 0017 rule 11); ADR 0023 picks the mechanism.
- **Risk:** that the Rust SDK hands a session a read-only plugin directory, and that the runtime loads it, is an assumption. Spike P-1 in the [spec](../superpowers/specs/2026-11-29-plugins-and-loadouts-design.md) confirms it; the fallback registers the directory through the Copilot home's own configuration.
- **ADR 0006** is superseded by this ADR and ADR 0017. Its BYOC-only rule stands in ADR 0010 rule 8.
- **Follow-ups:**
  - Wave 2: the [plugins and loadouts spec](../superpowers/specs/2026-11-29-plugins-and-loadouts-design.md); diagrams L5 and M5; amendment entries in ADRs 0007 (the `/loadout` mount holds one loadout plugin) and 0008 (plugin content travels as `loadout.get` and `blob.get`); glossary terms plugin version and loadout plugin.
  - PR #23, before it merges: plugin tables, a shared blob store, plugin-owned MCP servers, and the module name `src/server/customizations/` (proposed, because *capabilities* means runtime capabilities in ADR 0010).
  - PR #20's portal: a Plugins page next to Skills and MCP servers; loadouts in Configure run.
  - Wave 3: ADR 0021 (timestamped migration), ADR 0023 (isolation of local MCP servers).

## Diagrams

- [L5 · Plugin install to session](../architecture/diagrams/l5-plugin-install-to-session.md): from install to a session that calls a plugin's MCP tool.
- [M5 · Customization versions](../architecture/diagrams/m5-customization-versions.md): imported, in review, current, superseded, archived.
- [S9 · MCP tool call](../architecture/diagrams/s9-mcp-tool-call.md) and [C3b · Runner components](../architecture/diagrams/c3b-runner-components.md): the gateway path and the runner's loadout materializer.

## References

- [Plugins and loadouts spec](../superpowers/specs/2026-11-29-plugins-and-loadouts-design.md) · [Factory MCP gateway spec](../superpowers/specs/2026-11-29-factory-mcp-gateway-design.md) · [plugin](../../src/server/slices/plugins/) and [loadout](../../src/server/slices/loadouts/) slices · [BYOC runner design](../superpowers/specs/2026-11-29-byoc-runner-design.md)
- [ADR 0006](0006-skills-and-mcp-servers-reach-agents-through-byoc-runners.md) · [ADR 0007](0007-byoc-sessions-run-in-containers-on-a-rust-runner.md) · [ADR 0008](0008-runners-reach-the-factory-over-one-iroh-link.md) · [ADR 0010](0010-agent-work-runs-on-three-runtimes-behind-one-contract.md) · [ADR 0011](0011-one-owner-per-factory-and-every-capability-on.md) · [Runtime capability matrix](../architecture/runtime-capability-matrix.md) · [Glossary](../../GLOSSARY.md)
- GitHub Docs, checked 29 November 2026: [Plugin directories in the Copilot SDK](https://docs.github.com/en/copilot/how-tos/copilot-sdk/features/plugin-directories)
