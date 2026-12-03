# AGENTS.md

Guide for coding agents working in this repository: the Copilot cloud agent, Copilot CLI, BYOC sessions and any other agent. People are welcome too.

## The system in one paragraph

Software Factory is a self-hosted portal for one owner. The owner signs in with GitHub, connects repositories on GitHub and Azure DevOps, triages work items and pull requests, drafts new work items with Copilot, and starts runs in which Copilot agents plan, implement and review a change on one of three runtimes: **GitHub-managed** (GitHub's Copilot cloud agent), **factory-managed** (local Copilot SDK sessions on the factory host, for small tasks and for drafting) or **BYOC** (a paired Rust runner on the owner's compute, the only runtime that receives skills, plugins and MCP tools).

## Read first

1. [GLOSSARY.md](GLOSSARY.md): use its words and avoid the ones it retires.
2. [docs/architecture/README.md](docs/architecture/README.md): the overview.
3. [docs/adr/README.md](docs/adr/README.md): the decisions; then every ADR your change touches.
4. [docs/architecture/runtime-capability-matrix.md](docs/architecture/runtime-capability-matrix.md), the [runtime contract spec](docs/superpowers/specs/2026-11-29-runtime-contract-design.md) and the [run engine spec](docs/superpowers/specs/2026-11-29-run-engine-design.md): before you touch runs or runtimes.
5. [docs/architecture/data-model.md](docs/architecture/data-model.md) before you add or change a table, and [docs/architecture/threat-model.md](docs/architecture/threat-model.md) before you touch tokens, agent text or anything that crosses a trust boundary.
6. The spec and plan your task comes from, in `docs/superpowers/specs/` and `docs/superpowers/plans/`.

## Rules already decided

| Rule | ADR |
|---|---|
| Exactly three runtimes behind one contract. Outside the adapters, branch on capabilities, never on runtime names. No automatic fallback between runtimes. | 0010 |
| One owner per instance. No users, roles, sharing or tenants. | 0011 |
| No feature flags, opt-in variables, preview modes or routes gated until a proof passes. Unfinished work stays unmerged. `CAPABILITY_UNAVAILABLE` only for a failed precondition. | 0011 |
| Every write outside the factory starts from an owner action: publish, start, approve, stop, pair, install. | 0011 |
| Skills, plugins and MCP tools reach BYOC sessions only. MCP calls go through the factory MCP gateway, and MCP secrets never leave the vault. | 0010; 0016 and 0017 (proposed) |
| Work-item drafting uses factory-managed offline sessions. Nothing reaches a platform until the owner publishes. | 0010; 0014 (proposed) |
| Stack: a Svelte 5 SPA, one Node 24 Fastify 5 process, better-sqlite3 with a separate vault, TypeBox wire types. No new framework, database or service without an ADR. | 0002–0004 |
| Runs move only through the run engine's state machine, in the transaction that records the event. Owner operations carry a request id and are applied once. | 0018 (proposed) |
| Persist first, then notify. External writes go through the effect ledger: reserve, perform, confirm. An uncertain result goes to `needs_recovery`, never to a blind retry; one that stops mattering is `abandoned`. | 0005; 0018 (proposed) |
| Events and logs carry no transcripts, prompts, tokens or secrets. Run events and change notices are written in the transaction of the change; the portal hears of them only through the event stream. | 0005; 0020 (proposed) |
| Every table has one owner module that alone writes it; others use its port. Migrations are timestamped (`YYYYMMDDHHMMSS-<module>-<slug>.sql`) and forward-only. | 0021 (proposed) |
| Tokens come from the token service for a named purpose, are short-lived and never logged; nothing stores a token outside the vault. | 0022 (proposed) |
| Every text the factory writes to a platform passes one neutralizer, and untrusted text reaches agents only fenced. | 0023 (proposed) |
| Versions two parts must agree on are exact pins (SDKs, Copilot runtime, Node, git, iroh, Rust toolchain, image digests), never ranges, and each moves in one tested PR. | 0024 (proposed) |
| Diagrams are Mermaid files in `docs/architecture/diagrams/`. Excalidraw is overview art only. | 0000 |

## Repository map

| Path | What lives there |
|---|---|
| `src/server/http` | Routes |
| `src/server/identity` | Sign-in, device flows, grants and the token service, portal sessions, the vault |
| `src/server/management` | Setup, owner claim, settings, desktop sidecar |
| `src/server/repositories` | GitHub and Azure DevOps reads and sync; becomes the read half of the connectors (ADR 0015, proposed) |
| `src/server/tasks` | Single-session tasks; replaced by runs |
| `src/server/persistence` | SQL migrations and stores |
| `src/shared/api` | TypeBox wire schemas shared by the server and the portal |
| `src/web` | The Svelte portal |
| `docs/adr` | Decisions |
| `docs/architecture` | Overview, capability matrix, diagrams |
| `docs/superpowers/{specs,plans,research}` | Dated designs, task plans and research |

The planned server modules (`runs`, `runtimes/*`, `connectors`, `drafts`, `customizations`, `mcp-gateway`, `byoc`, `events`) are listed in the [architecture overview, §6](docs/architecture/README.md#6-building-blocks). The runner gets its own Rust workspace (ADR 0007).

## How to work

- One concern per PR. Title in the imperative. The description says what changed, why, which ADRs it implements or touches, and the evidence: the commands you ran and their results.
- Tests come with the change: Vitest for server and shared code, Vitest browser mode for the portal, Playwright for end-to-end flows. The 95% coverage thresholds must hold, and `tsc` and `svelte-check` must be clean.
- Migrations are forward-only; never edit a merged one. New migrations are named `YYYYMMDDHHMMSS-<module>-<slug>.sql` after `001` to `010` (ADR 0021, proposed); the factory backs up both databases before applying them.
- Use the glossary's words in code, UI text and docs. A new term goes into GLOSSARY.md in the same PR.
- When behaviour or structure changes, update the ADR index, the overview and the affected diagram in the same PR.
- When documents disagree, an accepted ADR wins over everything else, and a later accepted ADR wins over an earlier one. If two accepted ADRs conflict, stop and open an issue labelled `adr-conflict`.
- When you need a decision nobody has made, add a `proposed` ADR to your PR and say so at the top of the description.
- Never put tokens, secrets or personal data in code, fixtures, snapshots, logs or test output.

## Commands

| Purpose | Command |
|---|---|
| Run locally, development only, on http://127.0.0.1:3000 | `npm start` |
| Tests, type checks, coverage, end-to-end | [Confirm the script names in `package.json`] |
| Container smoke test on Podman or Rancher Desktop | [Confirm the path of `container-smoke.sh`] |

## Definition of done

- [ ] Matches every ADR it touches and contradicts no accepted ADR.
- [ ] Tests added or updated; coverage thresholds hold; `tsc` and `svelte-check` are clean.
- [ ] No flags or switches added; unavailable states come only from preconditions.
- [ ] External writes go through the effect ledger and are idempotent.
- [ ] No tokens, secrets, prompts or transcripts in logs, events, fixtures or snapshots.
- [ ] Glossary words used, and new terms added.
- [ ] Docs and diagrams updated where behaviour or structure changed.
- [ ] The PR names its ADRs and shows its evidence.

## Coming in Wave 4

`.github/copilot-instructions.md`, path-specific instructions, repository skills for the swarm, a PR template, and CI with required checks (ADR 0025).
