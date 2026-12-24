---
status: proposed
date: 2026-11-29
supersedes: []
superseded_by: []
amends: []
amended_by: []
---

# The factory pins exact SDK, Copilot runtime and protocol versions, and moves each pin in one tested pull request

The factory pins the Node SDK and the Copilot runtime it starts, the language toolchains and supported protocols. Move each pin in a tested pull request. The portal and HTTP API ship together.

## Context

- [ADR 0003](0003-backend-one-node-process-fastify-modular-monolith.md) places the Node SDK and its child runtime on the factory host. An upgrade must not silently select a different runtime installed on that host.
- The [MCP listing client](../../src/server/slices/mcp-servers/listing.ts) negotiates a revision for discovery. New protocol behavior needs explicit interoperability tests.
- Plugins come as Agent Plugins 1.0 or a legacy `plugin.json` and don't auto-update (GitHub Docs, checked 29 November 2026).

## Decision

Tags: _[settled]_ decided by the owner on 29 November 2026 · _[default]_ a default the owner accepted on 29 November 2026 · _[proposed]_ new here, open for the owner's decision.

### Pins

1. The Node Copilot SDK MUST be the factory server's only LLM API. _[settled]_
2. Ship exact versions with committed lockfiles and image digests. The [manifests](../../package.json) hold the values. Check host Git against its minimum rather than claiming a pin on a tool supplied by the owner. _[proposed]_
3. The factory MUST start only the Copilot runtime its build pins, never one found on the host, and keep it from updating itself. At boot and before each session the factory MUST check the runtime's version and refuse a mismatch: `RUNTIME_START_FAILED`, detail `RUNTIME_VERSION_MISMATCH` with both versions, fix "reinstall the release's image or desktop bundle". Assumption: the runtime reports its version and can run without updating itself. Confirmed by spike F1. _[proposed]_

| Pin | Recorded in | An upgrade re-runs |
|---|---|---|
| Node SDK and the Copilot runtime it starts | `package.json`, lock file; image and desktop bundle | Factory-managed tests and [live proof](../../scripts/prove-factory-managed.sh) |
| Node and Git on the factory host (ADR 0030) | `engines`, image and desktop bundle | Every suite and the container smoke test |
| Desktop Rust toolchain and crates | [Desktop CI](../../.github/workflows/desktop-ci.yml), [workspace](../../src-tauri/Cargo.toml) and lockfile | Desktop Rust suites and sidecar smoke |
| MCP revisions; plugin layouts; Azure DevOps REST 7.1 | Listing client, plugin importer, connector | Discovery, import and connector tests |

### MCP and plugins

8. Discovery MUST negotiate one of the [supported revisions](../../src/server/slices/mcp-servers/constants.ts) in `initialize` and fail explicitly on an unsupported response. _[proposed]_
9. Import MUST validate the package layout before saving a version. A version is a library entry, not permission to install or execute it. _[proposed]_

### The factory's own surfaces

10. The portal and the server ship in one build (ADR 0002; [ADR 0005](0005-how-the-parts-connect.md) point 9), so [HTTP routes](../../src/server/core/http/) MUST NOT carry a version. Problem and reason codes MUST stay stable: never renamed, given a new meaning or reused. _[proposed]_
11. An open portal tab MUST reload when `GET /api/build` (`main`) reports another build; it checks whenever its event stream reconnects (ADR 0020) and on each fallback poll. _[proposed]_
12. The factory MUST refuse a database newer than its build ([ADR 0004](0004-storage-embedded-sqlite-and-a-separate-vault.md)). _[settled]_
13. What "newer" means, and migration names, MUST follow [ADR 0021](0021-each-module-owns-its-tables-and-migrations-are-timestamped.md) (`MIGRATION_UNKNOWN`). _[proposed]_

### Releases and upgrades

14. Factory releases MUST be `v<semver>` tags. Release notes should list pin changes, supported discovery revisions, migrations and operator steps. _[proposed]_
15. A pin MUST move only in a pull request that changes it and the code it forces, runs both sides' contract tests, re-runs what the table names and quotes the receipts; a failed proof blocks the merge (ADR 0011 rule 5). This Decision never changes for an upgrade. If F1 finds no runtime that works under SDK 1.0.34, the Node SDK moves first. _[proposed]_
16. Model ids MUST NOT be pins: the owner picks them per role from the Copilot catalog, and each run stores its own. _[proposed]_

## Considered options

- **Ranges with a lock file only.** Rejected: a routine refresh could move the SDK or its runtime without testing their protocol together.
- **A versioned public HTTP API.** Rejected: the portal ships with the server. An outside client needs its own ADR.
- **Exact pins, one pull request per pin.** Chosen.

## Consequences

- **Good:** every version change has its own review and verification evidence.
- **Cost:** an SDK upgrade requires runtime checks on each supported desktop and container target.

## Diagrams

- [C3a · Factory server components](../architecture/diagrams/c3a-factory-server-components.md)

## References

- [ADR 0013](0013-factory-managed-runs-are-single-local-sessions-with-file-tools.md) · [Glossary](../../GLOSSARY.md)
- Checked 29 November 2026: [MCP 2026-07-28 changelog](https://modelcontextprotocol.io/specification/2026-07-28/changelog) · [Copilot SDK plugin directories](https://docs.github.com/en/copilot/how-tos/copilot-sdk/features/plugin-directories)
