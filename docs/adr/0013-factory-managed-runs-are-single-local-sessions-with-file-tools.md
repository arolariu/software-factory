---
status: proposed
date: 2026-11-29
supersedes: []
superseded_by: ["0030"]
amends: ["0004"]
amended_by: []
---

# Factory-managed runs are single local sessions with file tools only

A factory-managed run is one local Copilot session, run by a thin wrapper around the Node SDK on the factory host, for small tasks on GitHub and Azure DevOps. The session can only view, create, edit and search files in a task workspace that the factory cloned: it has no shell, so it runs no builds or tests, and it gets no customizations. When the session ends its turn, the factory reviews the diff mechanically, commits as the owner, pushes and opens one draft pull request through the connector, each write through the effect ledger. One task session runs at a time per instance; other factory-managed runs wait as `queued`.

## Context

- [ADR 0010](0010-agent-work-runs-on-three-runtimes-behind-one-contract.md) (accepted) defines factory-managed: local sessions on the factory host through a thin Node SDK wrapper, small tasks only, not the recommended runtime for repository work, GitHub and Azure DevOps, no plan or review phase, no customizations (rule 8), and the factory pushes. It requires a spike before this record is accepted.
- `main` (d690a20) pins `@github/copilot-sdk` 1.0.34 and uses it only for the Copilot catalog and quota: a fresh `CopilotClient` per operation, the owner's grant for purpose `copilot` as `gitHubToken`, `useLoggedInUser: false`, a temporary directory and a minimal environment. It has no local sessions, workspaces or git writes.
- PR #22 found that the SDK refuses factory-created cloud sessions, while "tool-less model sessions inside Factory do work". Local sessions with tools are not yet proven inside the factory's container image.
- The factory host holds the vault, and in hosted mode the vault's key file sits in the data directory. The [storage and container design](../superpowers/specs/2026-11-26-storage-and-container-design.md) planned Azure DevOps work in worktrees on the host and noted that worktrees "do not isolate code execution".
- The [BYOC runner design](../superpowers/specs/2026-11-29-byoc-runner-design.md) ignores a repository's MCP servers, hooks and custom agents ("a repository must not widen what the loadout grants") and guards pushes: HTTPS only, hooks off, the session branch only, never a force-push.
- On 29 November 2026 the owner settled this runtime's scope and accepted defaults for its tools, its slot, steering and stopping.

## Decision

Tags: _[settled]_ decided by the owner on 29 November 2026 · _[default]_ a default the owner accepted on 29 November 2026 · _[proposed]_ new here, open for the owner's decision.

Run states, Needs you kinds and effect kinds are proposed in [ADR 0018](0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md); reason codes are proposed in the design. The [design](../superpowers/specs/2026-11-29-factory-managed-runtime-and-drafting-design.md) holds the detail.

### Scope

1. Factory-managed MUST do a run's work in a local session, through a thin wrapper around the Node Copilot SDK on the factory host. _[settled]_
2. It MUST serve GitHub and Azure DevOps repositories, for small tasks only, and the portal MUST NOT present it as the recommended runtime for repository work. _[settled]_
3. The factory MUST do all git for the run; the session never runs git. _[settled]_
4. The session MUST NOT receive skills, plugins or MCP servers from the factory (ADR 0010 rule 8). _[settled]_
5. A factory-managed run MUST NOT get a plan step or a review session: the owner reviews the draft pull request, and the platform's CI runs on it, as ADR 0010's capability table declares. _[settled]_

### The session

6. The session MUST have file tools only and no shell, so it runs no builds or tests. _[default]_
7. Its permission handler MUST allow only viewing, creating, editing and searching files inside the task workspace, and MUST deny everything else: shell, network, URLs, MCP tools and any path that resolves outside the workspace. It SHOULD also deny writes to `.github/workflows/**` and to any `.git` path, so the session learns early what the diff review refuses. _[proposed]_
8. Repository instructions (`.github/copilot-instructions.md`, `AGENTS.md`) MUST apply, and the repository's MCP servers, hooks and custom agents MUST be ignored, as on BYOC. _[proposed]_
9. One task session MUST run at a time per instance. A run that finds the slot busy waits as `queued`, with the busy reason `SESSION_SLOT_BUSY`. _[default]_
10. Queued runs MUST start oldest first, and a run MUST release the slot when its session ends, before the factory's git steps. _[proposed]_
11. A session MUST end after 30 minutes of active time, a tunable value that is never zero; time spent waiting for an answer doesn't count. _[proposed]_

### Talking to the session, and stopping

12. Steer MUST send the owner's message into the session. _[default]_
13. When the session asks for input, the factory MUST raise a `question` Needs you item and send the owner's answer back into the session. The question holds the slot; unanswered after 30 minutes, the session ends and the run goes to `needs_attention`, with its workspace kept 24 hours. _[proposed]_
14. Stop MUST abort the session and discard the workspace. _[default]_

### Workspace and git

15. The task workspace MUST be `<data>/workspaces/<run-id>/`, holding a shallow clone (`--depth 1`) of the base branch that the factory makes with the owner grant (the organization grant on Azure DevOps, [ADR 0022](0022-one-github-app-one-owner-grant-and-short-lived-tokens.md)): HTTPS only, hooks off (`core.hooksPath` pointing at an empty directory), no submodules. _[proposed]_
16. Credentials MUST reach git in memory, for one git command at a time, and MUST NOT be written to disk. _[proposed]_
17. The workspace MUST be removed when the run ends, and kept 24 hours when the run fails or needs attention, for diagnosis. _[proposed]_

### Result

18. When the session ends its turn, the factory MUST review the diff mechanically and refuse changes outside the workspace, to `.git/` or to `.github/workflows/**`. A refusal, the 30-minute cap or a session lost in a restart moves the run to `needs_attention` with the reason, and nothing is pushed. _[proposed]_
19. An accepted diff MUST become one commit on `factory/<run-id>-<slug>`, authored as the owner (the GitHub noreply address, or the Azure DevOps identity), with a `Software-Factory-Run: <run-id>` trailer. The factory pushes it through the connector, then opens one draft pull request through the connector, with `Fixes #n` on GitHub or a work-item link on Azure DevOps. _[proposed]_
20. The push and the pull request MUST go through the effect ledger as `push_branch` and `open_pull_request`: reserved before each write, confirmed by the platform's reference after it, never repeated blindly. _[proposed]_
21. This record MUST NOT be accepted before a spike shows an SDK 1.0.34 local session with file tools and this permission handler working inside the factory's container image and on the Windows desktop sidecar. _[proposed]_

## Considered options

- **A shell on the factory host, so the session can build and test.** It would run repository code on the host that holds the vault and every grant. Rejected: BYOC runs code in session containers.
- **A sandboxed shell on the host.** PR #17's spec recorded on 28 November 2026 that MXC's micro-VM backend is experimental, Windows-only and capped at one hour, and that bubblewrap doesn't run in a default Docker container. Rejected for now.
- **The session runs git itself.** It would need a shell and credentials inside the session. Rejected.
- **Worktrees of one shared clone.** Faster starts, but runs would share an object store and a git directory inside the session's reach. Not chosen: a fresh shallow clone per run is simpler to confine and to discard.
- **Several task sessions at once.** Not chosen: the factory host also serves the portal and holds the vault; BYOC is the runtime that scales.
- **A pull request marked ready.** Not chosen: no build or test has run, so it starts as a draft.
- **One local session with file tools, and the factory's own git.** Chosen.

## Consequences

- **Good:** GitHub and Azure DevOps repositories get a runtime that needs no runner and no Copilot cloud agent, and nothing from the repository executes on the factory host.
- **Good:** every external write is one of two ledger effects on a branch name unique to the run, so a restart never pushes or opens a pull request twice.
- **Cost:** no builds or tests. The checks on the draft pull request are the change's first test, and the owner reviews alone.
- **Cost:** one task session at a time per instance. The factory image (`node:24.22.3-bookworm-slim` on `main`) and the Windows desktop install need a pinned git, which neither is known to ship today.
- **Risk:** the Copilot runtime runs as the factory's own OS user on the host that holds the vault. File-tool confinement is the boundary until spike G-1 shows the runtime works in the process sandbox ([ADR 0023](0023-agents-and-platform-text-are-untrusted-at-every-boundary.md) rule 14 and AR7, proposed).
- **Risk (accepted, proposed):** the platform's CI runs the session's unreviewed change, with whatever secrets the repository's workflows give pull requests from its own branches, as soon as the factory pushes. Refusing `.github/workflows/**` closes only the most direct path.
- **Follow-ups:** the spike (Wave 2, before acceptance); the [runtime contract design](../superpowers/specs/2026-11-29-runtime-contract-design.md) adds factory-managed to its contract tests (Wave 2); [ADR 0015](0015-one-connector-per-platform-and-azure-devops-writes.md) supplies the connector operations, markers and Azure DevOps credentials (Wave 2); ADRs 0018 (run states, effects), 0021 (migration), 0023 (trust boundaries) and 0024 (SDK and runtime pins) in Wave 3; the adapter in `src/server/runtimes/factory-managed/` (proposed) after acceptance.

## Diagrams

- [S6 · Factory-managed run](../architecture/diagrams/s6-factory-managed-run.md) · [L2 · Issue to PR, factory-managed](../architecture/diagrams/l2-issue-to-pr-factory-managed.md)

## References

- [Factory-managed runtime and work-item drafting design](../superpowers/specs/2026-11-29-factory-managed-runtime-and-drafting-design.md) · [Runtime capability matrix](../architecture/runtime-capability-matrix.md) · [Glossary](../../GLOSSARY.md)
- [ADR 0007](0007-byoc-sessions-run-in-containers-on-a-rust-runner.md) · [ADR 0011](0011-one-owner-per-factory-and-every-capability-on.md) · [ADR 0014](0014-work-items-are-drafted-offline-and-published-through-the-connector.md) · [GitHub team runs design](../superpowers/specs/2026-11-28-github-team-runs-design.md)
- PR #22, the SDK findings and the effect ledger: https://github.com/arolariu/software-factory/pull/22
