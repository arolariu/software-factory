# BYOC runner: diagrams

These diagrams show the BYOC runner: the program on the requester's computer that runs each session of a BYOC run in its own container, and its one runner link to the factory. Every element carries its status:

| Status | Meaning | How it's drawn |
| --- | --- | --- |
| **Built** | Exists on `main`. | Solid border. |
| **Planned** | Designed in the [BYOC runner design](../../superpowers/specs/2026-11-29-byoc-runner-design.md), not built yet. | Dashed border; the title ends in "[planned]". |
| **Deferred** | Waits for a later design. | Gray, with a dashed border; the title ends in "[deferred]". |

The decisions behind the diagrams are recorded in [ADR 0007](../../adr/0007-byoc-sessions-run-in-containers-on-a-rust-runner.md), [ADR 0008](../../adr/0008-runners-reach-the-factory-over-one-iroh-link.md) and [ADR 0009](../../adr/0009-byoc-credentials-are-issued-on-demand-and-rotated.md). The [skill and MCP server stores](../skill-and-mcp-stores/README.md) show what a runner injects, and [GitHub team runs](../github-team-runs/README.md) shows the run that BYOC executes. The design's [Flows](../../superpowers/specs/2026-11-29-byoc-runner-design.md#flows) section has the same flows as message-level sequence diagrams.

The editable source is [`byoc-runner-c4.excalidraw`](byoc-runner-c4.excalidraw), which the Excalidraw extension for VS Code opens directly. Each PNG renders one frame of that file, so update the PNGs whenever you change the source.

## 1. System context

- **The people:** the requester, who pairs runners, starts BYOC runs and answers questions; and the operator, who runs the instance and the relay.
- **Software Factory,** which decides what runs.
- **The runner** on the requester's computer, which runs it.
- **The relay,** used only when no direct path exists.
- **GitHub, GitHub Copilot and remote MCP servers.**

![System context](01-system-context.png)

## 2. Containers

- **The instance:**
  - the portal and the factory server, which gain the BYOC screens and module;
  - the gateway (planned), the instance's end of the runner link;
  - the two SQLite files.
- **The requester's computer:**
  - the runner;
  - the container engine;
  - one session container per session.
- **External:** the relay, GitHub and git remotes, and the Copilot API and MCP servers.

![Containers](02-containers.png)

## 3. Runner components

Inside `factory-runner`:

1. the command line, leases and capacity, and the session supervisor;
2. activity and usage, tools and questions, and the loadout materializer;
3. the link client, the Copilot adapter, the container driver, and the workspace and git;
4. local state and the loadout cache.

![Runner components](03-runner-components.png)

## 4. Factory components

- **The gateway,** between runners and the factory server.
- **The BYOC module:**
  - the runner endpoint;
  - pairing and the registry;
  - scheduling and leases;
  - the token broker;
  - tools and questions;
  - activity ingest.
- **The run engine,** with BYOC as a third work mode.

![Factory components](04-factory-components.png)

## 5. Link paths

The same runner link in three network shapes:

- one computer, in phase 1;
- the same LAN;
- the internet, in phase 2, hole-punched or through the relay.

![Link paths](05-link-paths.png)

## 6. Pairing

A swimlane from **Add runner** to a paired runner with its own Copilot grant.

![Pairing](06-pairing.png)

## 7. Session to pull request

A swimlane from the lease offer, through the checkout, container and session, to the push and the draft pull request.

![Session to pull request](07-session-to-pull-request.png)

## 8. Questions and tokens

An agent's question reaching the requester and coming back, and a token requested for a current lease.

![Questions and tokens](08-questions-and-tokens.png)

## 9. Leases and recovery

- **Session states,** from queued to ended, with sessions parked between turns.
- **Recovery:** lapsed leases, re-adoption with a new epoch, and stopped replacements.
- **The rules** for heartbeats, epochs and restarts.

![Leases and recovery](09-leases-and-recovery.png)

## 10. Trust and credentials

- **What each zone holds,** and what it never holds: the factory, the gateway, the relay, the runner and a session container.
- **The accepted risks,** rotation, and what never happens.

![Trust and credentials](10-trust-and-credentials.png)
