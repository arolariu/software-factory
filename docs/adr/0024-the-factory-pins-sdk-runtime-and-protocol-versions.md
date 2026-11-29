---
status: proposed
date: 2026-11-29
supersedes: []
superseded_by: []
amends: []
amended_by: []
---

# The factory pins exact SDK, Copilot runtime and protocol versions, and moves each pin in one tested pull request

Software Factory pins every version two of its parts must agree on: the Node SDK and its Copilot runtime, the Rust SDK and the runner's session image, Node, git, iroh and the Rust toolchain. A pin is an exact value, never a range, and moves only in a pull request that runs the tests and proofs named for it. The runner link carries its major in the ALPN and its minor in `hello`, and the factory accepts the current and the previous major. The factory MCP gateway speaks the current and the previous MCP revision; the HTTP API ships with the portal in one build and has no version.

## Context

- [ADR 0010](0010-agent-work-runs-on-three-runtimes-behind-one-contract.md) (accepted) rule 9 puts the Node SDK in the factory and the Rust SDK in the runner, and leaves versions here; in [ADR 0003](0003-backend-one-node-process-fastify-modular-monolith.md) (accepted) the SDK starts the Copilot runtime, the Copilot CLI, as a child over stdio.
- `main` (d690a20) uses `@github/copilot-sdk` 1.0.34 and Node 24.22.3 from a digest-pinned image. [ADR 0007](0007-byoc-sessions-run-in-containers-on-a-rust-runner.md) (proposed): current runtimes no longer speak SDK 1.0.34's protocol, and the runner uses Rust SDK 2.0.4 (protocol 4); the [BYOC runner design](../superpowers/specs/2026-11-29-byoc-runner-design.md) builds its session image from `ghcr.io/github/copilot-cli` by digest, and runners don't update themselves. Spike F1 ([factory-managed design](../superpowers/specs/2026-11-29-factory-managed-runtime-and-drafting-design.md)) finds the runtime to pin.
- [ADR 0008](0008-runners-reach-the-factory-over-one-iroh-link.md) (proposed) negotiates link versions in `hello`, and the [proofs plan](../superpowers/plans/2026-11-29-byoc-runner-proofs.md) uses the ALPN `software-factory/runner-link/1`; nothing says what happens when the ends differ. The plan names both Rust 1.99 and `rust-version = "1.95"`.
- MCP, checked 29 November 2026: the current revision is `2026-07-28`; each request carries the protocol version (in `_meta`, and in an `MCP-Protocol-Version` header on Streamable HTTP); a mismatch is an `UnsupportedProtocolVersionError`; servers implement `server/discover`; `initialize` negotiates only revisions up to `2025-11-25`; Streamable HTTP's SSE resumability is gone. Wave 2's [gateway spec](../superpowers/specs/2026-11-29-factory-mcp-gateway-design.md) and [S9](../architecture/diagrams/s9-mcp-tool-call.md) assumed `initialize` for every server.
- Plugins come as Agent Plugins 1.0 or a legacy `plugin.json` and don't auto-update (GitHub Docs, checked 29 November 2026).

## Decision

Tags: _[settled]_ decided by the owner on 29 November 2026 · _[default]_ a default the owner accepted on 29 November 2026 · _[proposed]_ new here, open for the owner's decision.

### Pins

1. The Copilot SDK MUST be the factory's only LLM API: the Node SDK in the factory server, the Rust SDK in the runner (ADR 0010 rule 9). _[settled]_
2. Each pin below MUST be an exact value where the table records it (`1.0.34` in `package.json`, `=2.0.4` in `Cargo.toml`, an image by digest), never a range, with lock files committed; the manifests, not this table, hold the values. What the product doesn't ship to a runner's computer (git, the container engine) is a minimum that `factory-runner doctor` checks, not a pin. _[proposed]_
3. The factory MUST start only the Copilot runtime its build pins, never one found on the host, and keep it from updating itself; the runner does the same with its image. At boot and before each session the factory MUST check the runtime's version and refuse a mismatch: `RUNTIME_START_FAILED`, detail `RUNTIME_VERSION_MISMATCH` with both versions, fix "reinstall the release's image or desktop bundle". Assumption: the runtime reports its version and can run without updating itself. Confirmed by spike F1. _[proposed]_

| Pin | Recorded in | An upgrade re-runs |
|---|---|---|
| Node SDK (1.0.34 today) and the Copilot runtime it starts | `package.json`, lock file; image and desktop bundle | Factory-managed contract tests; spikes F1 to F8, F10 |
| Rust SDK `copilot-sdk` (2.0.4 today) and the session image digest | The runner's `Cargo.toml`, `Cargo.lock`, image definition | BYOC Proofs 1, 2, 4, 9, 10; spike P-1 |
| Node (24.22.3 today; the major is ADR 0003's); git on the factory host (ADR 0013) | `engines`, the image's base digest, the desktop bundle | Every suite; the container smoke test; F9 |
| iroh, one version in the runner and the gateway | Both lock files, checked equal | Proof 5; link contract tests |
| The Rust toolchain | `rust-toolchain.toml` | Every Rust suite |
| MCP revisions; plugin layouts; Azure DevOps REST 7.1 | One constant each: gateway, plugin importer, connector | Spikes G-2, P-2; connector tests |

### Two SDKs, one link

4. The factory MUST NOT call the Rust SDK, and the runner MUST NOT call the Node SDK: only the runner link joins them, so each SDK moves on its own schedule. _[proposed]_
5. The link's messages MUST have one definition, as JSON Schema (TypeBox produces it), and the runner's Rust types MUST be tested against it. Link contract tests MUST replay one set of recorded conversations against the factory's runner endpoint and the runner's link client, for every major either side speaks. _[proposed]_
6. The ALPN MUST be `software-factory/runner-link/<major>`: a runner offers its current and previous majors, and the gateway picks the newest it accepts. `hello` MUST carry the runner's version, the link's major and minor and the optional link features its build implements; `welcome` answers with the minor and features both use. A minor MUST only add optional fields and messages; any other change, to the loadout manifest too, is a new major. _[proposed]_
7. The factory MUST accept the current and the previous major, and refuse an older runner with `RUNNER_UPDATE_REQUIRED` and a runner whose majors are all newer with `FACTORY_UPDATE_REQUIRED` (proposed). `hello` and the refusal MUST keep one shape in every major. A new major MUST come at least 90 days after the previous one. _[proposed]_

### MCP and plugins

8. The factory MCP gateway MUST speak the current and the previous MCP revision, today `2026-07-28` and `2025-11-25`, and record with each listing the newest one the server shares. On `2026-07-28` it sends the revision with every request and uses `server/discover`, not `initialize`; on `2025-11-25` it negotiates in `initialize`. Assumption: an older server answers `server/discover` with a JSON-RPC error. Confirmed by spike G-2. A server offering neither is refused at listing (`MCP_REVISION_UNSUPPORTED`, proposed); one that later refuses its revision counts as changed (ADR 0017 rule 8). _[proposed]_
9. Import MUST normalize Agent Plugins 1.0 and legacy `plugin.json` plugins into the 1.0 layout (ADR 0016, proposed); runners get only that layout, so a new layout never changes the link. _[proposed]_

### The factory's own surfaces

10. The portal and the server ship in one build (ADR 0002; [ADR 0005](0005-how-the-parts-connect.md) point 9), so HTTP routes MUST NOT carry a version, as the [internal API design](../superpowers/specs/2026-11-26-internal-api-design.md) says. Problem and reason codes MUST stay stable: never renamed, given a new meaning or reused. _[proposed]_
11. An open portal tab MUST reload when `GET /api/build` (`main`) reports another build; it checks whenever its event stream reconnects (ADR 0020) and on each fallback poll. _[proposed]_
12. The factory MUST refuse a database newer than its build ([ADR 0004](0004-storage-embedded-sqlite-and-a-separate-vault.md)). _[settled]_
13. What "newer" means, and migration names, MUST follow [ADR 0021](0021-each-module-owns-its-tables-and-migrations-are-timestamped.md) (`MIGRATION_UNKNOWN`). _[proposed]_

### Releases and upgrades

14. Factory releases MUST be `v<semver>` tags and runner releases `runner-v<semver>` tags (BYOC design); the gateway and the desktop supervisor ship in the factory's release. A major drops a link major or needs an operator step beyond replacing the image or bundle; a minor adds migrations, link minors or behaviour. Release notes list the pins, the link majors and MCP revisions accepted, and the migrations. _[proposed]_
15. A pin MUST move only in a pull request that changes it and the code it forces, runs both sides' contract tests, re-runs what the table names and quotes the receipts; a failed proof blocks the merge (ADR 0011 rule 5). This Decision never changes for an upgrade. If F1 finds no runtime that works under SDK 1.0.34, the Node SDK moves first. _[proposed]_
16. Model ids MUST NOT be pins: the owner picks them per role from the Copilot catalog, and each run stores its own. _[proposed]_

## Considered options

- **Ranges with a lock file only.** A routine lock refresh could move the SDK or the Copilot runtime without the spikes, and their protocol has broken once (ADR 0007). Rejected.
- **Runners that update themselves.** A non-goal of the BYOC design: code would change on the owner's computer without a click (ADR 0011 rule 7), and one bad release would stop every runner. Rejected.
- **One SDK on both sides.** Node in the runner breaks the one small binary and ties BYOC to 1.0.34's protocol; Rust in the factory adds a native addon or a second process to the monolith (ADR 0003). Rejected.
- **A versioned public HTTP API.** No client outside the build calls it: runners use the link. Rejected; an outside client needs its own ADR.
- **A new ALPN for every change, no minors.** Every added field would force every runner to update. Rejected.
- **Exact pins, a versioned link with a window, one pull request per pin.** Chosen.

## Consequences

- **Good:** every version move is a reviewed diff with evidence; a skewed Copilot runtime stops a session before it starts, with a fix; the factory and runners update in either order within a major.
- **Good:** the gateway serves servers on both sides of MCP's July 2026 change and needs no SSE resumability: a dropped call fails with `SERVER_FAILED` and is never retried (gateway spec).
- **Cost:** SDK 1.0.34 and an older runtime stay until one pull request moves both; two SDKs, two contract suites, two link majors and two MCP revisions to keep alive.
- **Risk:** F1 may find no working runtime: the SDK moves first and ADR 0013 waits. Servers older than `2025-11-25` are refused; G-2 counts common ones. iroh's compatibility across releases is an assumption, confirmed by a cross-release test added to BYOC Proof 5.
- **Follow-ups:** Wave 3: the gateway spec, S9 and PR #23's listing take rule 8; the runtime contract spec adds `FACTORY_UPDATE_REQUIRED` and the mismatch detail; glossary terms. Before runner code: the BYOC design and proofs plan take the ALPN list, the fixed `hello` and refusal, one Rust toolchain. Wave 4: ADR 0025 (planned) runs both contract suites and refuses ranges.

## Diagrams

- [C3a · Factory server components](../architecture/diagrams/c3a-factory-server-components.md)

## References

- [ADR 0013](0013-factory-managed-runs-are-single-local-sessions-with-file-tools.md) · [ADR 0017](0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md) · [Glossary](../../GLOSSARY.md)
- Checked 29 November 2026: [MCP 2026-07-28 changelog](https://modelcontextprotocol.io/specification/2026-07-28/changelog) · [Copilot SDK plugin directories](https://docs.github.com/en/copilot/how-tos/copilot-sdk/features/plugin-directories)
