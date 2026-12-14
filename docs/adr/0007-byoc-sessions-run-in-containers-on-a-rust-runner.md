---
status: proposed
date: 2026-11-29
supersedes: []
superseded_by: []
amends: ["0006"]
amended_by: ["0015", "0016", "0017", "0027"]
---

# BYOC sessions run in containers, on a cross-platform Rust runner that owns them

> **Execution proposal.** The [runner](../../src-byoc/runner/) and [pairing](../architecture/diagrams/s7-pair-a-runner.md)
> exist. The factory does not yet dispatch issue runs to the runner. See
> [ADR 0027](0027-byoc-runner-embedded-ui-and-per-user-service.md) for distribution and the embedded UI.

The BYOC work mode ([ADR 0006](0006-skills-and-mcp-servers-reach-agents-through-byoc-runners.md)) needs a runner. It is:

- a program Software Factory ships, written in Rust for Windows, macOS and Linux, and versioned by semver;
- installed by a requester on their own computer, and paired with one instance;
- the owner of every session of that requester's BYOC runs. It creates each session with the official Rust Copilot SDK, supplies its tools and hooks, and supervises it;
- running each session in its own container, through the Docker-compatible engine already on the computer.

The factory still decides what runs: plans, approval, pieces, reviews, pull requests and evidence. The runner decides how.

A runner runs as many sessions at once as it reports room for, within a per-account limit that the factory sets. In BYOC runs, pieces start whenever there's room, instead of three at a time. A session takes room only while it runs: between turns it's **parked**, without a container, and a follow-up or an answer resumes it in a new one.

## Why

- **Runner-owned sessions keep the conversation local.** Hooks, tool calls and questions are handled next to the session, not across the network. The factory and the runner share one small protocol instead of the SDK's.
- **It decouples BYOC from the factory's SDK.** The [Rust SDK](../../src-byoc/Cargo.toml)
  and matching session image can move independently of the [Node SDK](../../package.json).
- **Containers are mature on every platform; microVMs aren't.**
  - Firecracker is mature, but runs only on Linux.
  - Windows microVMs, such as NVX and WSL containers, are new.
  - KVM nested in WSL2 is unsupported, and a Windows update in October 2026 reportedly removed it on some AMD hosts.

  A container per session works the same way on Windows, macOS and Linux, through engines that requesters already have.
- **Rust** gives one small binary per platform, versioned and tested as a unit. It's also the language of the official SDK, of iroh and of the desktop supervisor.
- **One versioned binary** can be developed, supported and pinned by the factory.

**This amends ADR 0006,** which runs each session in a microVM. BYOC sessions run in containers instead. A microVM back end can return later, behind the runner's container driver.

## Considered options

- **The factory owns each session** over the SDK's runtime server, relayed into containers by a thin runner.
  - For: the smallest runner.
  - Against: every hook and tool call crosses the network when the runner is remote, and the factory's frozen SDK would bind BYOC.
  - Rejected.
- **The runner owns sessions, and the factory follows them over AHP.**
  - For: a standard session protocol with replay.
  - Against: an experimental host API, two protocols, and AHP carried over the runner's link anyway.
  - Rejected.
- **A microVM per session.**
  - For: the strongest isolation.
  - Against: no single mature microVM on Windows and Linux, two back ends to build, and fragile nested virtualization in WSL2.
  - Rejected for now.
- **A Linux-only runner inside WSL on Windows.**
  - For: one Linux build.
  - Against: microVMs still need nested KVM there, and it gains nothing over containers.
  - Superseded.
- **Team runs' fixed parallelism.**
  - For: predictable load.
  - Against: it wastes the compute the requester provides.
  - Rejected for BYOC.

## Consequences

- **Requesters need a container engine:** Docker Desktop, Podman or Rancher Desktop on Windows and macOS. BYOC is unavailable without one, and `factory-runner doctor` says why.
- **Sessions share a kernel** with each other: the engine's VM on Windows and macOS, and the host's on Linux. Container hardening is the boundary.
- **The runner recovers what runs on its computer.** It finds its containers after a restart and resumes their sessions. The factory remains the source of truth for runs, leases and effects.
- **The factory's account limit** protects the requester's Copilot quota until a proof measures the real ceiling.
- **The session image** is built from GitHub's image on the requester's computer, so Software Factory never redistributes the runtime.
- **Team runs' limit of three implementers** doesn't apply to BYOC runs. One active run per issue still does.
- **Parking depends on a proof** that a session resumes from its Copilot home in a new container. Without it, a follow-up starts a new session, as in team runs.

```mermaid
flowchart LR
    F[Factory<br/>decides what runs] -->|runner link| R[Runner<br/>Rust: Windows, macOS, Linux]
    R -->|Docker Engine API| E[(Container engine)]
    E --> C1[Session container<br/>Copilot runtime, checkout, loadout]
    E --> C2[Session container]
    E --> C3[Session container]
    R -->|Rust SDK on 127.0.0.1| C1
```

See the [design](../superpowers/specs/2026-11-29-byoc-runner-design.md) and the [runner components](../architecture/diagrams/c3b-runner-components.md).

## Amendments

Proposed with Wave 2. They take effect when the ADRs they cite are accepted.

- 2026-11-29, proposed with [ADR 0015](0015-one-connector-per-platform-and-azure-devops-writes.md): BYOC serves Azure DevOps repositories too. The runner clones and pushes them with short-lived Microsoft Entra access tokens that the factory issues for a live lease, a fresh one before each clone and each push, and the factory opens their pull requests, as it does on GitHub.
- 2026-11-29, proposed with [ADR 0016](0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md): The `/loadout` mount holds one generated loadout plugin, which the runner builds from the run's pinned loadout and checks by hash, and which the session's Copilot home registers. Hooks and language servers are not delivered.
- 2026-11-29, proposed with [ADR 0017](0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md): MCP servers no longer start in or for the session container. The session's MCP tools reach it through the runner's MCP shim, which forwards each call over the runner link to the factory MCP gateway.
- 2026-11-29, correction: on Linux the container engine is Docker Engine or Podman, as the [BYOC runner design](../superpowers/specs/2026-11-29-byoc-runner-design.md) says; the Consequences above name only the engines for Windows and macOS.
- 2026-11-29, following [ADR 0011](0011-one-owner-per-factory-and-every-capability-on.md) (accepted): "requester" in this record means the owner. The per-account session limit is a value the owner can tune (default 3), not a switch.
