# BYOC runner

**Status:** Proposed for review. Answers the nine runner questions left by [Skill and MCP server stores, and BYOC runs](2026-11-28-skill-and-mcp-server-stores-design.md#byoc-the-architecture), and extends [GitHub team runs](2026-11-28-github-team-runs-design.md), the [backend system design](2026-11-26-backend-system-design.md), the [internal API](2026-11-26-internal-api-design.md) and the [desktop management plane](2026-11-27-desktop-management-plane-design.md). The decisions are recorded in [ADR 0007](../../adr/0007-byoc-sessions-run-in-containers-on-a-rust-runner.md), [ADR 0008](../../adr/0008-runners-reach-the-factory-over-one-iroh-link.md) and [ADR 0009](../../adr/0009-byoc-credentials-are-issued-on-demand-and-rotated.md). The C4 views and flows are in [the diagrams](../../architecture/byoc-runner/README.md), and the words are defined in the [glossary](../../../GLOSSARY.md).

## Intent

A **runner** is a program that Software Factory ships and a requester installs on their own computer: a Windows, macOS or Linux workstation, a server, or a virtual machine. Once it's paired with an instance, it runs every session of the requester's BYOC runs:

- each session in its own container, with the session's loadout and a checkout of the repository;
- as many sessions at once, across as many runs and issues, as the computer and the requester's Copilot account can hold;
- under the requester's own Copilot license and delegated GitHub identity.

**The factory still decides what runs.** It plans, holds the approval gate, files pieces, schedules sessions, reviews, opens pull requests and records evidence, as in [team runs](2026-11-28-github-team-runs-design.md). **The runner decides how.** It prepares checkouts, starts containers, drives each Copilot session and reports back.

The two talk over one **runner link**. The runner dials the instance by its key:

- directly, when both share a computer or a network;
- across the internet, when the routers allow a direct path;
- through a **relay** only when nothing else works.

Neither side opens a port, and the relay sees only encrypted traffic.

**Why.**

- Skills and MCP servers reach agents only through BYOC ([ADR 0006](../../adr/0006-skills-and-mcp-servers-reach-agents-through-byoc-runners.md)). The runner is their consumer.
- A runner needs only a git remote, so BYOC can later follow the factory to other providers. This delivery covers GitHub.
- Requesters can put their own compute to work on many issues at once.
- A Rust program is one small, versioned binary per platform, which the factory can pin, test and support.

**This work is done when**, on a Windows desktop instance with Podman and a disposable GitHub repository:

1. the requester pairs a runner on the same computer and starts a BYOC run;
2. a planner, at least two implementers in parallel and a reviewer each run in their own container, with a chosen skill and MCP tool in their loadouts;
3. an agent's question is answered from the portal, and its session continues;
4. the factory opens the draft pull requests from the runner's pushes;
5. restarting the runner, and separately the factory, mid-run neither loses nor duplicates a session, push or pull request;
6. a second runner, on a Mac on another network, runs a session through the self-hosted relay, with direct paths turned off for the test.

## Goals, non-goals and anti-goals

**Goals**

- **A cross-platform runner.** One Rust binary each for Windows x64, macOS arm64, and Linux x64 and arm64, with a small command line: pair, run, status, doctor, unpair.
- **One container per session**, through the Docker-compatible engine already on the computer: Docker Desktop, Podman or Rancher Desktop on Windows and macOS, and Docker or Podman on Linux.
- **Sessions the runner owns.** The official Rust Copilot SDK drives a Copilot runtime inside each container. The runner pins its SDK and runtime together, independently of the factory's own SDK.
- **One runner link** for everything between a runner and its instance: pairing, heartbeats, leases, loadouts and secrets, tokens, activity, questions, the `software-factory` tools, usage, pushes and stops.
- **Every network shape:** the same computer, the same LAN and the internet, without port forwarding, VPNs or inbound firewall rules.
- **Capacity-driven scheduling.** Each runner runs as many sessions as it reports room for, within a per-account limit that the factory sets.
- **Credentials on demand.** Tokens are issued only while a session has work. Refresh tokens never leave the factory, and grants rotate when the work ends.
- **Answers to the stores design's nine runner questions** (see [Answers to the runner questions](#answers-to-the-runner-questions)).

**Non-goals**

- **microVMs.** Containers are the isolation boundary for now. A microVM back end can come later behind the runner's container driver. *(The requester's decision.)*
- **Egress filtering,** and proxies that swap placeholder credentials for real ones.
- **A live view through AHP**, such as attaching VS Code to a session. The runtime supports it, but it waits for its own design.
- **Runner auto-update,** installation as an OS service, and a runner GUI.
- **Runners shared** between requesters or between instances.
- **More than one active run per issue,** and starting runs without the requester (labels, schedules, webhooks).
- **Changes to the GitHub-managed and factory-managed work modes.**
- **Azure DevOps runs.** Team runs, which BYOC executes, are GitHub-only, and [ADR 0005](../../adr/0005-how-the-parts-connect.md) keeps Azure DevOps out of the proof of concept. The runner's git code works with any HTTPS remote, so Azure DevOps can follow once team runs support it. It will need a credential rule of its own, since refreshing an Entra token doesn't revoke the old one.
- **Windows containers, GPUs and per-repository custom images.**

**Anti-goals.** Any of these makes the work a failure, even if it runs:

- **Secrets at rest.** A runner writing a token, a refresh token or a secret value to disk, a log, the activity feed or a crash report, or a token reaching a session's Copilot home. What an agent writes itself is a [stated risk](#trust-and-secrets) instead.
- **Refresh tokens outside the factory.**
- **Runaway sessions.** A session that keeps running after its lease ends, its run stops or its runner is unpaired.
- **Duplicates.** A second session, push or pull request after an ambiguous outcome.
- **Host code execution.** The runner obeying configuration, hooks or filters that the agent wrote into a checkout.
- **Leaky containers.** A session container with the engine's socket, the host's network, privileged mode, extra capabilities, or any host path except its own checkout, loadout and Copilot home.
- **An exposed factory.** The factory's HTTP API reachable from a runner, a network interface or the relay.
- **A readable relay.** A relay that can read or alter runner-link traffic.
- **Unmeasured usage shown as zero.**
- **Repository code in the factory.** The factory process running repository code, MCP server commands or skill scripts. This is unchanged.

## Platform facts this design relies on

These were checked on 2026-11-29.

| Fact | Consequence |
| --- | --- |
| **The Copilot SDK has a stable Rust SDK.** `copilot-sdk` 2.0.4 is generated from the same schema as the Node SDK and speaks protocol 4. The v1 line, which includes the factory's pinned `@github/copilot-sdk` 1.0.34, speaks only protocol 3 and is frozen. GitHub says to upgrade the SDK and the runtime together. | The runner pins `copilot-sdk` 2.0.4 and a protocol-4 runtime, separately from the factory. BYOC doesn't wait for the factory's own SDK upgrade. |
| **The runtime serves an SDK client over TCP.** `copilot --headless --port N` accepts a client that presents `COPILOT_CONNECTION_TOKEN`, and refuses to bind beyond loopback without one. The traffic is plain JSON-RPC, not TLS. GitHub publishes the runtime as a container image, `ghcr.io/github/copilot-cli`, which runs as a non-root user. | Each container runs the runtime as its main process, with a fresh token. Its port is published only on the host's `127.0.0.1`. |
| **The features this design uses are generally available:** client tools with handlers, permission and question callbacks, hooks before tool and MCP calls, skill directories, MCP servers with per-server `tools` lists, a per-session token provider, and resuming a session with its pending work. `requestHandler`, network callbacks, the sandbox settings, usage metrics, AHP hosting and `session.gitHubAuth.setCredentials` are experimental. | Nothing experimental is on the critical path. The one experimental call the design uses, `setCredentials`, has a fallback. |
| **The token provider** is called when a session starts or resumes (`initial`), and when its token approaches expiry (`refresh`). There's no call for a rejected token. Its answer must say how long the token lives, and more than an hour must remain after the runtime checks it. `session.gitHubAuth.setCredentials` installs a new token in a running session at once. | The factory hands out tokens with more than 70 minutes left. A refresh ends the old token in every session that holds it, so the runner gives running sessions the new one (see [Tokens and rotation](#tokens-and-rotation)). |
| **GitHub App user tokens** always live 8 hours, and their refresh tokens 6 months. Using a refresh token invalidates both the old access token and the old refresh token. Tokens from the device flow refresh without a client secret. | The factory can't shorten a token's life, but it can end every copy of it at once by refreshing. |
| **The Copilot CLI falls back to stored logins,** such as the OS credential store or `gh`, when the token it was given fails. | Session containers carry no host credentials, and start with an empty Copilot home. |
| **The Copilot CLI license** allows redistributing unmodified copies only as part of a larger application, together with the license text. | The runner pulls GitHub's image on the requester's computer instead of shipping the runtime itself. |
| **iroh** 1.x connects two endpoints by their Ed25519 keys over QUIC, encrypted end to end. It uses direct paths when it can, hole-punches through most routers, and otherwise falls back to a relay over HTTPS on port 443. Relays forward only encrypted packets. `iroh-relay` can be self-hosted and limited to known keys. n0's public relays are for development and have no SLA. The Node binding trails the Rust crate. | The runner link uses iroh. The factory's end of it is a small Rust program, not Node. |
| **Docker-compatible engines** expose the Docker Engine API on every platform: Docker Desktop, Rancher Desktop with moby, and Podman's compatible API, including its machine on Windows and macOS. The Rust client is `bollard`. This project's own tooling uses Podman and Rancher Desktop, without the Docker CLI. | One container driver covers every platform. Proofs and acceptance use Podman and Rancher Desktop, and Docker Desktop where it's licensed. |
| **gitoxide** clones and fetches over HTTPS without running hooks or filters, but it can't push yet: its crate status lists push as unsupported. | The runner clones with gitoxide, and pushes with the host's git from a repository of its own (see [Workspaces and git](#workspaces-and-git)). |
| **One Copilot account in parallel:** team runs plan to prove 3 parallel sessions, and the real ceiling is unknown. | The factory sets a per-account limit of 3 by default, until [Proof 7](#proofs-before-building-the-rest) measures more. |

## Approaches

| Question | Approach | Trade-offs | Outcome |
| --- | --- | --- | --- |
| Who owns a session | **The factory**, through the SDK's runtime server, relayed into each container by the runner. | The smallest runner. But every hook, tool call and question crosses the network when the runner is remote, credentials split between two places, and BYOC would be tied to the factory's frozen SDK. | Rejected. |
| | **The runner**, with the factory following the conversation over AHP, plus a smaller runner link. | A standard session protocol with replay. But its host API is experimental, the factory speaks two protocols, and AHP must still travel over the runner link to reach remote runners. | Rejected. |
| | **The runner**, with one runner link of the factory's own for everything. AHP stays available for a later live view. | One protocol to secure and version, and nothing experimental on the critical path. The session vocabulary is ours to keep small. | **Chosen by the requester.** |
| Isolation | **A microVM per session:** Firecracker on Linux; NVX or WSL containers on Windows; KVM nested in WSL2. | The strongest boundary. But no microVM is mature on both Windows and Linux, nested KVM in WSL2 is unsupported and reportedly broke on some AMD hosts in October 2026, and it means two back ends. | Rejected for now. |
| | **A container per session**, through the Docker-compatible engine already installed, from one cross-platform runner. | Mature on every platform, with one back end. Sessions share the engine's kernel, which is a VM on Windows and macOS. | **Chosen by the requester.** |
| Credentials | **A swapping proxy:** containers hold placeholders, and a proxy on the host adds the real tokens. | Keeps every token out of containers. But it needs TLS interception and a proof for every client. | Rejected as too complex for now. |
| | **A second GitHub App** only for Copilot, without repository permissions. | Limits what a leaked token can do. But it's another App, another approval and another identity path. | Rejected by the requester. |
| | **One App, tokens on demand, rotation when the work ends.** | Simple, and a leaked token is useful only until the work ends. Until then, a Copilot token inside a container carries the App's repository permissions. | **Chosen by the requester.** |
| Link | **A WebSocket from the runner** to the factory's address, with a LAN listener on desktops, and the requester's own VPN or tunnel across the internet. | One transport. But a desktop behind NAT needs a VPN or tunnel for every remote runner. | Rejected by the requester. |
| | **iroh:** dial by key, direct when possible, hole punching, relay as the fallback. | No ports or VPNs, and encryption end to end. But it's a young dependency, it needs Rust on the factory's side, and a relay to run for the internet. | **Chosen by the requester.** |
| Relay | **Azure Web PubSub or SignalR.** | Managed. But everything is relayed, Azure can read it unless we encrypt it again, the factory must hold an Azure key, and the free tier's 20,000 messages of 2 KB a day is spent by one busy runner. Standard costs about $49 a month. | Rejected. |
| | **Azure Table Storage as a mailbox.** | Cheap. But polling is slow and chatty for live progress and questions. | Rejected. |
| | **A self-hosted `iroh-relay`** on the smallest Azure Linux VM, with n0's public relays while building, and no relay on one computer. | A small machine to run. It relays only what can't go direct, and only ciphertext. | **Chosen by the requester.** |

**The requester's decisions** in the conversation that produced this design:

- The runner is a versioned, cross-platform Rust program that spawns and manages many sessions locally, each in a container.
- The factory supplies the Copilot access tokens. The runner never stores them.
- One GitHub App. Tokens are short-lived in practice, through issue on demand and rotation.
- One runner link carries everything. AHP isn't used now.
- The link uses iroh, with a relay hosted in Azure.
- Runners run as many sessions as the compute can hold. One run per issue remains.

**The designer's calls** are marked where they appear.

## The shape

```text
Requester's browser ──HTTPS──▶ Factory: portal + server ──loopback──▶ Gateway (Rust)
                                                                         ▲
                                                 runner link: QUIC, both keys verified
                                  direct (same computer, LAN) · hole-punched · relay (ciphertext only)
                                                                         ▼
Requester's computer:  Runner (Rust) ──Docker Engine API──▶ engine ──▶ one container per session
                        ├─ Copilot Rust SDK ──TCP 127.0.0.1, token──▶ Copilot runtime in the container
                        ├─ git on the host: clone with gitoxide, push with git ──HTTPS──▶ GitHub or any git remote
                        └─ local state: key, leases, outbox, loadout cache, checkouts
Session container ──HTTPS──▶ Copilot API, remote MCP servers, package registries
```

## The runner

### What ships

- **Binaries:** `factory-runner` for Windows x64, macOS arm64, and Linux x64 and arm64. *(Designer's call: other platforms follow when asked.)*
- **Versions** follow semver. Each release pins:
  - the runner link protocol version it speaks;
  - the Copilot Rust SDK version;
  - the session image recipe: GitHub's Copilot image by digest, plus the tools listed in [Session containers](#session-containers).
- **Commands:**

  | Command | What it does |
  | --- | --- |
  | `factory-runner pair <ticket>` | Pairs with an instance (see [Pairing](#pairing)). |
  | `factory-runner run` | Connects and runs sessions until it's stopped. The requester keeps it running, or adds it to the OS's startup items. |
  | `factory-runner status` | Shows the instance, the link's path (direct or relayed), the capacity, and each session. |
  | `factory-runner doctor` | Checks the engine and its API version, CPU, memory and disk, pulling the image, and reaching the instance. It prints the capacity the runner would report. |
  | `factory-runner unpair` | Stops the runner's sessions, then forgets the instance and the key. |

- **Local data,** in the OS's per-user application data directory:
  - the runner's key, protected by the OS: DPAPI on Windows, the Keychain on macOS, and the Secret Service or a `0600` file on Linux;
  - a small SQLite file with leases, containers, the event outbox and pending questions;
  - the loadout cache, by content hash;
  - one checkout and one Copilot home per active session.
- **Requirements on the computer:** a running Docker-compatible engine, git 2.31 or later for pushes, and outbound TCP 443. Outbound UDP is recommended, for direct connections.
- **Where it lives.** In this repository, beside the desktop app's Rust code. The runner and the gateway share one crate for the runner link's messages. *(Designer's call: the protocol changes in one place.)*
- **Releases** follow the desktop app's rule that unsigned development artifacts aren't public releases ([desktop management plane](2026-11-27-desktop-management-plane-design.md)). CI builds every platform, and a trusted `runner-v<version>` tag promotes the exact bytes it tested to a draft GitHub Release:
  - Windows binaries, signed with the desktop app's protected signing credentials;
  - Linux binaries, with SHA-256 checksums *(designer's call)*;
  - macOS binaries as development builds only, until the project has an Apple Developer ID for signing and notarization *(the requester's decision)*.

  Settings › Runners links to the release that matches the instance's link protocol.

### Capacity and scheduling

- **Capacity.** Each runner reports how many sessions it can run at once. By default, that's the smallest of:
  - half the CPU cores;
  - the memory beyond 4 GiB, divided by 3 GiB;
  - the free disk, divided by 10 GiB.

  It's at least 1, and the requester can change it in the runner's settings. It's worked out again for each heartbeat, so parked sessions' checkouts count through the free disk. *(Designer's call.)*
- **The account limit.** The factory limits how many sessions of one Copilot account are running at once, across all its runners. It's 3 by default, as an operator setting, until [Proof 7](#proofs-before-building-the-rest) measures the real ceiling.
- **Running and parked.** Only running sessions count against the capacity and the account limit. *(Designer's call: otherwise idle sessions would hold every slot until an approval or a merge, and a run with more pieces than slots couldn't start its reviews.)*
  - A session is **running** while it has a container: during a turn, and for up to 10 minutes while it waits for an answer.
  - When its turn ends, or after those 10 minutes, it's **parked.** The runner removes its container, and keeps its checkout and Copilot home. Its lease stays, renewed by heartbeats.
  - A follow-up, a revision request or an answer **resumes** a parked session in a new container, when there's room ([Proof 4](#proofs-before-building-the-rest)).
  - If Proof 4 fails, sessions end instead of parking, as team runs do when a session can't be resumed. A follow-up starts a new session from the pull request's head, with the findings. A revision starts a new planner session, with the last revision and the feedback. A session waiting for an answer keeps its container.
- **When a session ends,** its checkout and Copilot home are deleted, and its lease is released:
  - a planner's, when the plan is approved or rejected;
  - an implementer's, when its piece is ready, merged or closed;
  - a reviewer's, when its verdict is accepted;
  - any session's, when its run stops or its lease is revoked.
- **One runner per run.** Configure run picks the runner, and Start run uses the requester's default runner. Every session of the run goes to that runner. *(Designer's call: checkouts and caches stay on one computer.)*
- **No fixed limit on parallel pieces.** In BYOC, pieces that are ready start whenever the runner has room, instead of team runs' 3 implementers at once. One active run per issue still holds. *(The requester's decision.)*
- **Order.** When sessions wait for room, the oldest run goes first. Within a run, resumed sessions go first, then reviewers, then implementers in plan order. *(Designer's call: finishing work in progress unblocks a merge sooner than starting a new piece does.)*
- **Sub-agents.** A session can lead its own sub-agents, through Copilot's custom agents and workflows, inside its container. The factory sees them in the activity feed and doesn't schedule them.

### Session containers

- **The image.** The runner builds it on the requester's computer from a recipe in the release: GitHub's `ghcr.io/github/copilot-cli` image pinned by digest, plus git, CA certificates, a C toolchain, Node.js LTS and Python 3. It's built once per runner version and reused. *(Designer's call: this covers most repositories' tests. Custom images come later.)*
- **The runtime** is the container's main process. It's the Copilot runtime in headless server mode, running as the image's non-root user, with a random connection token set when the container is created.
- **Mounts,** with nothing else from the host:
  - `/workspace` is the session's checkout, read-write;
  - `/loadout` is the session's loadout, read-only;
  - `/copilot-home` is the session's own Copilot home, read-write. It outlives the container, so that a parked or crashed session can resume in a new one.
- **Hardening.** No engine socket, no host network and no privileged mode. Every capability is dropped, with `no-new-privileges`, a process limit, and CPU and memory limits. The defaults are 2 CPUs and 3 GiB per session, which the requester can change. *(Designer's call.)*
- **Network.** A bridge network of the runner's own. Outbound traffic is allowed, since egress filtering is a non-goal. The runtime's port is published only on the host's `127.0.0.1`.
- **Labels:** the runner's ID, the lease ID and its epoch. The runner finds its containers by them after a restart, and removes orphans.
- **Commit identity.** Commits are authored as the requester, with the name and GitHub no-reply address from the lease, and carry a `Co-authored-by` trailer for Copilot. *(Designer's call: every write is the requester's.)*

### Driving a session

The runner connects to the container's runtime with the Rust SDK, over TCP on `127.0.0.1` with the container's token. Then it creates the session:

| Setting | Value |
| --- | --- |
| Session ID | The factory's session ID, so the factory can reserve it before the session exists. Local sessions accept a chosen ID. |
| Client mode | `empty`: no ambient settings, logins or config discovery. |
| Repository configuration | The repository's instructions, such as `AGENTS.md`, are allowed. Its MCP servers, hooks and agents are ignored. *(Designer's call: a repository must not widen what the loadout grants.)* |
| Skills | `/loadout/skills`. Built-in skills only when the loadout names them. |
| MCP servers | The loadout's servers, each with only its chosen tools, and their secrets filled in from memory. |
| Tools | The role's built-in tools, the loadout's MCP tools and the role's `software-factory` tools. Planners get read-only file tools. Reviewers get read-only file tools and a shell, to run tests. Planners' and reviewers' checkouts are never pushed. |
| Hooks | Before every tool and MCP call, the call must be in the loadout, and an MCP tool's definition must still match its pinned hash. A failing hook blocks the call ([Proof 3](#proofs-before-building-the-rest)). |
| Permission requests | Answered by the runner from the role's policy, never by a person. Shell commands, file writes in `/workspace` and the loadout's tools are allowed. Everything else is denied. |
| Questions | Both the built-in `ask_user` tool and the `ask_requester` tool become a [question](#questions). |
| GitHub token | The token provider, which asks the factory over the link, and `setCredentials` after a refresh (see [Tokens and rotation](#tokens-and-rotation)). |
| Model and effort | From the run. |
| System message | The role's instructions from the lease, appended. |

Then the runner sends the role's first prompt from the lease. Text from the issue and the repository reaches the agent as data, through `get_run_context`, marked off from instructions as in team runs.

### Workspaces and git

- **Clone on the host.** The runner clones the repository into the session's checkout with **gitoxide**, using the requester's repository token. It asks for the token over the link just before each clone or push, and once more if a rotation ends it mid-operation. The token never enters a container. *(Designer's call: gitoxide never runs hooks or filters.)*
- **A push repository of the runner's own.** Right after the clone, the runner seeds a bare repository outside the checkout with the clone's objects. The agent never sees it.
- **Branches.** An implementer works on `factory/<run>/<piece>` from the default branch, or from the pull request's head for a follow-up. From the second attempt on, the branch gains `-<attempt>`. A reviewer checks out the pull request's head. *(Designer's call.)*
- **Commits.** The agent commits inside the container, with the image's git.
- **Push.** When an implementer's turn ends with new commits, the runner:
  1. refuses a checkout whose `.git` is a file or a link, or that has alternates;
  2. copies the session branch's new commits and their objects into its push repository with gitoxide, which reads objects without obeying anything the agent may have written into the checkout's configuration;
  3. pushes from the push repository with the host's git, over HTTPS only, with the system and global configuration, hooks, credential helpers and redirects turned off, and the token in the child's environment, never its arguments;
  4. pushes only to the session's branch: never another ref, and never a force-push.

  Then it reports `git.pushed` with the branch and the head commit. *(Designer's call: gitoxide can't push yet, and git never reads the agent's configuration this way.)*
- **The pull request** is opened or updated by the factory, through its provider adapter, as the requester. That's a reserved effect, as in team runs. Its description closes the piece's sub-issue.
- **Any git remote, later.** The runner's git code needs only an HTTPS remote and a token. This delivery runs GitHub repositories only (see [Non-goals](#goals-non-goals-and-anti-goals)).
- **Cleanup.** A checkout is deleted when its session ends. Anything worth keeping has been pushed.

### Loadouts

- **Pinned and addressed by content.** A BYOC run's loadouts are resolved and pinned when the run starts (see the [stores design](2026-11-28-skill-and-mcp-server-stores-design.md#resolution)). A lease names its role's loadout by digest.
- **Fetched on demand.** Once it holds the lease, the runner asks for the manifest and the session's secrets, then for any file it doesn't have yet, by hash. It checks every hash before use.
- **Materialized read-only** at `/loadout`, with each skill under `skills/<name>/` exactly as stored.
- **Secrets** travel for that session only. They stay in the runner's memory, go into the MCP configuration passed to the runtime, and are forgotten when the session is parked or ends. A resumed session fetches them again. They do enter the container, inside the processes of the runtime and the MCP servers. *(The requester's decision, see [ADR 0009](../../adr/0009-byoc-credentials-are-issued-on-demand-and-rotated.md).)*
- **Local MCP servers** run inside the session's container, so their command must exist in the image.
- **Remote MCP servers** are reached from inside the container, over HTTPS with their headers.
- **Listing a local server's tools.** The instance owner can ask one of their own runners to list a local server's tools. The runner starts the server in a throwaway container, with the server's secrets for that listing only, calls `tools/list`, and returns the definitions. The factory records them as **listed by a runner**, waiting for the owner's acceptance like any other listing. *(Designer's call: many local servers can't start without their secrets. This adds a runner's listing to the places a secret may go in the [stores design](2026-11-28-skill-and-mcp-server-stores-design.md#secrets).)*

### The `software-factory` tools

The runner defines these as client tools in each session. It forwards every call to the factory over the link, bound to the session's run and role.

| Tool | Roles | Input | Result |
| --- | --- | --- | --- |
| `get_run_context` | all | None. | The parent issue and the approved plan summary. For implementers and reviewers, also the piece's scope and acceptance checks. All marked as data. |
| `submit_plan` | planner | A plan revision, in team runs' schema. | Accepted, or the validation errors. Once accepted, the turn ends. |
| `submit_review` | reviewer | The verdict, the findings, and the head commit that was reviewed. | Accepted, or the validation errors. Once accepted, the turn ends. |
| `report_progress` | implementer | One status line, at most 200 characters. | Accepted. At most one per minute. |
| `ask_requester` | all | A question of at most 1,000 characters, and up to 6 choices. | The requester's answer, as data. |
| `report_finding` | all | A problem outside the piece's scope, with a path and a suggestion. | Accepted, up to 10 per run. |

Their JSON schemas ship with each release and are pinned by hash in loadouts, as the stores design expects. *(Designer's call: the limits.)*

### Questions

- **One flow for both kinds.** A call to `ask_requester` or to the built-in `ask_user` becomes a question, whose ID is the tool call's ID.
- **Durable.** The factory stores it, and shows it in the run view and in Active Sessions' attention group.
- **Answered once.** The requester's answer travels back over the link and becomes the tool's result.
- **Kept across restarts.** The pending call survives a runner restart, because the runner resumes the session with its pending work. After a reconnect, the factory resends answers that weren't acknowledged, and the runner ignores duplicates.
- **Waiting.** The session keeps its container for up to 10 minutes. Then it's parked, and the answer resumes it in a new container (see [Capacity and scheduling](#capacity-and-scheduling)). *(Designer's call: a quick answer doesn't pay for a restart, and a requester who's away doesn't hold the runner's room.)*

### Tokens and rotation

- **A BYOC grant per runner.** Pairing a runner adds a Copilot grant of the instance's GitHub App that only that runner uses. It costs one device approval. *(Designer's call: rotating it never disturbs the factory's GitHub-hosted runs.)*
- **Two kinds of token, on demand,** for a session whose lease the runner holds:
  - a **Copilot** token, from the runner's BYOC grant, handed to the runtime through the SDK's token provider;
  - a **repository** token, from the requester's connection grant, used only by the runner's git client.
- **The factory's checks.** Before it issues either, the runner must be paired and connected, hold the session's current lease, and the run must be active. Otherwise the factory refuses, and the runner stops the session.
- **Lifetimes.** The factory returns the current access token and how long it has left. It refreshes the token first when fewer than 70 minutes remain.
- **Running sessions get the new token.** A refresh ends the old token in every session that holds it, and a runtime asks again only when its own token nears expiry. So after every refresh, the factory sends `token.rotated`. If the runner has running sessions, it fetches the new token and installs it in each one with `session.gitHubAuth.setCredentials` ([Proof 2](#proofs-before-building-the-rest)). Parked sessions get it from their token provider when they resume. *(Designer's call.)*
- **Rotation.** The factory refreshes a runner's BYOC grant, which invalidates every copy it handed out, when:
  - none of the runner's sessions is running any more, and the token was handed out since the last rotation;
  - a run on that runner stops, while the runner's other sessions keep running;
  - the runner is unpaired.

  It rotates the connection grant in the same way, when that grant's token was lent to the runner since the last rotation.
- **Without `setCredentials`.** If Proof 2 shows that it doesn't work, the factory refreshes only while none of the runner's sessions is running. When fewer than 70 minutes remain, the runner starts no new turns until the running ones end. A stopped run's rotation waits for that moment too.
- **Memory only.** The runner keeps tokens in memory, and a parked session holds none. They never go into its SQLite file, a log or the activity feed.
- **Later.** Rotating about every hour during long runs waits for [Proof 2](#proofs-before-building-the-rest).
- **Accepted risk.** A Copilot token inside a container is a user token of the factory's GitHub App. Until it's rotated, it carries the App's repository permissions for the requester. *(The requester's decision.)*

### Activity, usage and stops

- **Activity.** The runner maps the session's events to the factory's normalized activity: turn starts and ends, tool categories, sub-agents, states and errors. There are no transcripts, prompts or tokens in it ([ADR 0005](../../adr/0005-how-the-parts-connect.md)).
  - Each session's events carry a gapless sequence number.
  - The factory writes them to SQLite before it acknowledges them, then pushes them to the portal.
  - Until they're acknowledged, they wait in the runner's outbox.
- **States** that the runner reports: `starting`, `working`, `waiting_for_requester`, `parked`, `stopping`, `ended`, and `failed` with a reason.
- **Usage.** The runner records each `assistant.usage` event and the durable `session.usage_checkpoint`, and reports usage per session with its source. The factory sums the measured sessions as in team runs, and never shows unmeasured usage as zero.
- **Stop.** When a run stops, or a session's lease is revoked, the runner:
  1. aborts the session;
  2. stops the container, killing it after 30 seconds;
  3. deletes its checkout and Copilot home;
  4. reports `ended`.

  Nothing is pushed after a stop.

## Leases and recovery

- **A lease** gives one session to one runner. It has an ID and an **epoch**, which grows each time the session's lease is granted again. Every message the runner sends about a session carries its lease and epoch, and the factory ignores stale ones.
- **Granting** is a reserved effect: the factory records the lease, offers it, and confirms it only when the runner accepts.
- **Heartbeats** every 30 seconds renew all of a runner's leases. A runner that's silent for 3 minutes loses them, and their sessions show `needs_recovery`.
- **Runner restart.** Containers keep running. The runner finds its containers by their labels, reconnects to each runtime, resumes each session by ID with its pending work, and registers its tools and hooks again. Parked sessions stay parked. Its `hello` then lists the sessions it holds.
- **Reconnect.** If the leases are still current, both sides resume. The runner replays its unacknowledged events from the outbox, and the factory resends its unacknowledged commands and answers.
- **Lapsed leases.** If they lapsed, the factory grants a new lease, with a new epoch, for each session the runner still runs that nothing else has replaced. It tells the runner to stop the rest. *(Designer's call: re-adopting work beats restarting it.)*
- **A crashed container.** The runner starts a new one on the same checkout and Copilot home, and resumes the session ([Proof 4](#proofs-before-building-the-rest)). If that fails, the session fails with its reason, and the piece offers **Retry piece**, as in team runs.
- **Factory restart.** The link drops, and sessions keep working. Their tool calls, questions and token requests wait until the runner reconnects.
- **A lost runner.** A runner that never comes back leaves `needs_recovery` sessions. The requester stops the run or retries its pieces, as in team runs.

## Pairing

1. **Add runner.** In **Settings › Runners**, the requester selects **Add runner**. The factory creates a single-use pairing that expires in 10 minutes, and shows a **pairing ticket** with:
   - the gateway's key;
   - the instance's direct addresses, and the relay's address when one is set;
   - a one-time secret.
2. **Pair.** On the runner's computer, the requester runs `factory-runner pair <ticket>`. The runner:
   - creates its key, and stores it under the OS's protection;
   - dials the gateway by the key in the ticket, so it can't be tricked into pairing with another instance;
   - presents the secret, and its name, platform and version.
3. **Bind.** The factory binds the runner's key to the requester and the instance.
4. **Link Copilot.** The portal asks the requester to approve the runner's BYOC grant through the device flow.
5. **Ready.** The runner shows "Paired with `<instance>` as `<name>`", and appears in Settings with its capacity.

**Unpair,** from Settings or from the runner. The factory rejects the key from then on, revokes the runner's leases, and rotates and deletes its grant. A runner whose key may have leaked is unpaired.

## The runner link

### Transport

- **iroh,** from the runner to the gateway: one QUIC connection per runner, with both ends verified by key and encrypted end to end.
- **Paths.** Direct on the same computer and the same LAN. Hole-punched across the internet when routers allow it. Otherwise through the relay, which sees only ciphertext.
- **No exposure.** Neither side needs port forwarding, a VPN or an inbound firewall rule. The gateway answers only paired keys, and new keys that present a live pairing's secret.
- **Reconnects** back off from 1 second to 30 seconds.
- **Addresses** come only from the ticket and the relay, never from public DNS discovery. The gateway keeps the same UDP port across restarts, so tickets stay valid. On a LAN without a relay, a changed address needs a new pairing. *(Designer's call.)*

### The gateway

- **`factory-gateway`** is a small Rust program that ships with the factory, in the desktop runtime stage and in the container image.
- **The factory process starts and stops it.** It passes the instance's link key and a per-launch token over the gateway's standard input. The key lives in the vault. *(Designer's call: the same pattern as the desktop supervisor's channel token.)*
- **It forwards each runner's link** to the factory's **runner endpoint**: a WebSocket that listens only on loopback and only for the gateway. It checks each runner's key against the factory first.
- **On one computer** (phase 1), it binds only to loopback. *(Designer's call.)*

### Protocol

- **Messages** are JSON-RPC 2.0, one message per frame, at most 1 MiB each. File contents travel in chunks of 256 KiB. *(Designer's call.)*
- **Hello.** The runner opens with `hello`: its ID, versions, capabilities and capacity, the sessions it holds, and the last sequence number the factory acknowledged for each. The factory answers with the protocol version and the capabilities it accepts, or tells the runner to update.
- **Versioning.** The factory accepts the protocol's current major version with any minor version, and gates features on capabilities.
- **Delivery.** Commands carry an ID and are idempotent. Events carry each session's sequence number, and are acknowledged after they're stored.

| Direction | Message | Purpose |
| --- | --- | --- |
| Runner to factory | `hello` | Identify the runner, and report versions, capacity and held sessions. |
| | `heartbeat` | Every 30 seconds: renew leases, and report load and capacity. |
| | `lease.accept`, `lease.decline` | Answer a lease offer. |
| | `loadout.get`, `blob.get` | Fetch a manifest and the session's secrets, then files by hash. |
| | `token.get` | Get a Copilot or repository token for a session. |
| | `session.events` | Send a batch of normalized activity, from a sequence number. |
| | `session.state` | Report a session's state and its reason. |
| | `tool.call` | Forward a `software-factory` tool call. |
| | `question.ask` | Raise a question for the requester. |
| | `usage.report` | Report usage samples for a session. |
| | `git.pushed` | Report the session's branch and its new head commit. |
| | `tools.listed` | Return a local MCP server's tools, when the owner asked for them. |
| Factory to runner | `welcome` | The accepted versions and capabilities, and the account limit. |
| | `lease.offer`, `lease.revoke` | Give a session, with its role, repository, branch, model, instructions and loadout digest; or take it back. |
| | `session.send` | A follow-up message to a session, such as a reviewer's findings. |
| | `question.answer` | The requester's answer. |
| | `token.rotated` | The runner's Copilot token changed. The runner fetches it for its running sessions. |
| | `events.ack` | The last sequence number stored for a session. |
| | `tools.list` | Ask the runner to list a local MCP server's tools. |
| | `runner.unpaired` | The runner was unpaired: stop everything and forget the instance. |

### The relay

- **Phase 1:** none, because the runner and the instance share one computer.
- **While building phase 2:** n0's public relays.
- **Phase 2:** a self-hosted `iroh-relay`, run by the operator on the smallest Linux VM in Azure:
  - a public IP and a DNS name, with a certificate from Let's Encrypt;
  - TCP 443, and UDP 7842 so peers can find direct paths;
  - open to any key, with a per-client rate limit. The gateway decides who gets in, and the relay sees only ciphertext. *(Designer's call: an allowlist would need the operator to edit the VM after every pairing, and a remote runner couldn't pair through it, since its key doesn't exist until it pairs.)*
- **Later: an access check** that admits only paired keys, answered by a small function from a list the factory keeps current. It needs a one-time pairing key in each ticket, so that a new runner can reach the gateway before its own key is known.
- **An operator setting** names the relay, and pairing tickets carry it.

## Flows

### Pairing

```mermaid
sequenceDiagram
    autonumber
    actor Req as Requester
    participant Fac as Factory
    participant Gw as Gateway
    participant Run as Runner
    Req->>Fac: Settings › Runners › Add runner
    Fac-->>Req: Pairing ticket: gateway key, addresses, relay, one-time secret
    Req->>Run: factory-runner pair <ticket>
    Run->>Run: Create the runner key, protected by the OS
    Run->>Gw: Dial the gateway's key over iroh
    Gw->>Fac: A link from runner key K
    Run->>Fac: pair: secret, name, platform, version
    Fac->>Fac: Check the secret once, bind K to the requester
    Fac-->>Run: Paired
    Fac-->>Req: Link this runner's Copilot grant
    Req->>Fac: Approve the device flow
    Fac->>Fac: Store the BYOC grant in the vault
```

### A session, from lease to pull request

```mermaid
sequenceDiagram
    autonumber
    participant Fac as Factory
    participant Run as Runner
    participant Ctr as Session container
    participant GH as GitHub
    Fac->>Fac: Reserve session S, lease L at epoch 1
    Fac->>Run: lease.offer: role, repository, branch, loadout digest
    Run-->>Fac: lease.accept
    Run->>Fac: loadout.get, blob.get for missing files
    Fac-->>Run: Manifest, secrets for S, files
    Run->>Fac: token.get: repository
    Fac-->>Run: Repository token
    Run->>GH: Clone with gitoxide
    Run->>Ctr: Create and start: mounts, limits, labels
    Run->>Ctr: Connect the SDK on 127.0.0.1 with the container's token
    Run->>Ctr: createSession S: skills, MCP servers, tools, hooks
    Ctr->>Run: Token provider: initial
    Run->>Fac: token.get: Copilot
    Fac-->>Run: Copilot token
    Run-->>Ctr: Token
    Run->>Ctr: First prompt
    loop While the turn runs
        Ctr-->>Run: Session events
        Run->>Fac: session.events from sequence n
        Fac-->>Run: events.ack n
    end
    Ctr-->>Run: Turn ended with new commits
    Run->>GH: Push the session's branch from the push repository
    Run->>Fac: git.pushed: branch, head commit
    Fac->>GH: Open the draft pull request as the requester
```

### A question

```mermaid
sequenceDiagram
    autonumber
    participant Ctr as Session container
    participant Run as Runner
    participant Fac as Factory
    actor Req as Requester
    Ctr->>Run: ask_requester: question, choices
    Run->>Run: Keep the pending call in local state
    Run->>Fac: question.ask: session, question ID, text, choices
    Fac->>Fac: Store the question
    Fac-->>Req: Attention: a question in this run
    Req->>Fac: Answer
    Fac->>Run: question.answer: question ID, answer
    Run-->>Ctr: Tool result: the answer, as data
```

### Tokens and rotation

```mermaid
sequenceDiagram
    autonumber
    participant Rt as Copilot runtime
    participant Run as Runner
    participant Fac as Factory
    participant GH as GitHub
    Rt->>Run: Token provider: refresh
    Run->>Fac: token.get: Copilot, session, lease, epoch
    Fac->>Fac: Is the lease current and the run active?
    alt Fewer than 70 minutes left
        Fac->>GH: Refresh the runner's BYOC grant
        GH-->>Fac: New token, and the old one stops working
    end
    Fac-->>Run: Token and its remaining life
    Run-->>Rt: Token
    Note over Fac,Run: After every refresh, including a rotation
    Fac->>Run: token.rotated
    opt The runner has running sessions
        Run->>Fac: token.get
        Fac-->>Run: The new token
        Run->>Rt: setCredentials, in each running session
    end
```

### Reconnecting

```mermaid
sequenceDiagram
    autonumber
    participant Run as Runner
    participant Gw as Gateway
    participant Fac as Factory
    Note over Run,Fac: The link drops, and sessions keep working
    Run->>Gw: Reconnect, backing off from 1 to 30 seconds
    Run->>Fac: hello: held sessions, last acknowledged sequence numbers
    alt Leases still current
        Fac-->>Run: welcome
        Run->>Fac: Replay unacknowledged events
        Fac->>Run: Resend unacknowledged commands and answers
    else Leases lapsed after 3 minutes
        Fac-->>Run: welcome, with new leases for sessions nothing replaced
        Fac->>Run: lease.revoke for the others
    end
```

## Answers to the runner questions

The [stores design](2026-11-28-skill-and-mcp-server-stores-design.md#byoc-the-architecture) left nine questions for this design:

| Question | Answer |
| --- | --- |
| 1. Connection | Pairing with a one-time ticket, then the runner dials the gateway over iroh by key. A desktop instance needs no open port, and a relay covers the internet. |
| 2. Credentials | Copilot and repository tokens are issued on demand per session by the factory, and refresh tokens never leave it. The requester authors commits, and the factory opens pull requests. |
| 3. Secret custody | MCP secrets travel for a session only and enter its container. The runner keeps them in memory, and forgets them with the session. A proxy that keeps them out is a non-goal for now. |
| 4. Delivery | Content-addressed manifests and files, materialized read-only at `/loadout`. |
| 5. Enforcement | Per-server `tools` lists, the session's tool list, and hooks that check every call and every MCP tool's pinned hash, failing closed. |
| 6. Egress | Open, from the container's own network. Egress filtering is a non-goal for now. |
| 7. Local tools | When the owner asks, one of their runners lists a local server's tools in a throwaway container, with the server's secrets for that listing only, and the owner accepts the listing. |
| 8. Sessions | Normalized activity, measured usage, parking between turns, stops, and recovery through leases. |
| 9. The bridge | The `software-factory` tools as SDK client tools in the runner, forwarded over the link, with the inputs and limits above. |

## Trust and secrets

| Zone | Holds | Never holds |
| --- | --- | --- |
| Factory process | The vault: refresh tokens, BYOC grants, MCP secrets and the instance's link key. | Repository code, MCP server commands or skill scripts. |
| Gateway | The instance's link key, in memory. | Tokens, secrets, or access to the factory's HTTP API. |
| Relay | Encrypted packets in transit. | Anything it can read. |
| Runner | Its own key. Tokens and secrets in memory, for its running sessions. | A refresh token, or a token or secret on disk or in a log. |
| Session container | One session's checkout, loadout, Copilot token and MCP secrets. | Repository tokens, the engine's socket, or the host's network or files. |

**Stated risks.**

- An agent can read its own Copilot token and MCP secrets, and use them until the work ends and the grant rotates. With one GitHub App, the Copilot token carries the App's repository permissions.
- A session's checkout and Copilot home can hold whatever its agent saw, secrets included. They stay on the runner's disk while the session is parked, and are deleted when it ends.
- Sessions share the engine's kernel: the VM of Docker Desktop, Podman or Rancher Desktop on Windows and macOS, and the host's own kernel on Linux.
- Outbound traffic from containers is unrestricted.

## Portal

The visual design follows the [UI/UX vision](../../ux/ui-ux-vision.md). The sketches only fix content and order.

- **Settings › Runners,** for each requester:

  ```text
  Settings › Runners                                                       [Add runner]
    build-box-1   Windows x64 · 0.1.0 · online, direct · 3 of 6 running, 2 parked   [Unpair]
    laptop        macOS arm64 · 0.1.0 · offline for 2 h                    [Unpair]
  ```

- **Configure run** gains BYOC, with the runner and the loadouts:

  ```text
  Configure run · #42 Fix pagination on large imports
    Work mode   ( ) GitHub-managed   ( ) Factory-managed   (•) BYOC · runner [build-box-1 ▾]
  ```

- **The run view** shows a BYOC session's live activity, its runner and container state, and open questions with an answer box.
- **Active Sessions** lists open questions in the attention group.

## HTTP contract additions

Every route follows the [shared HTTP rules](2026-11-26-internal-api-design.md#shared-http-rules). Runner routes are requester-scoped.

| Method and path | Contract |
| --- | --- |
| `GET /api/runners` | The requester's runners: name, platform, version, state, link path, capacity and sessions. |
| `POST /api/runners/pairings` | Creates a pairing. Returns `201 {pairingId, ticket, expiresAt}`. The ticket is shown once. |
| `GET /api/runners/pairings/{id}` | The pairing's state: `waiting`, `paired`, `needs_copilot` or `expired`. |
| `POST /api/runners/{id}/copilot-grant` | Starts the device flow for the runner's BYOC grant. |
| `PATCH /api/runners/{id}` | `{name?, default?}`. |
| `DELETE /api/runners/{id}` | Unpairs. Returns `202 {operationId}`. |
| `POST /api/runs/{id}/questions/{questionId}/answer` | `{requestId, answer}`. Returns `202`, or `409 QUESTION_CLOSED`. |
| `POST /api/settings/mcp-servers/{id}/runner-listing` | `{runnerId}`: asks a runner to list a local server's tools. Instance owner only. |

`StartRun` gains `workMode: "byoc"` and `runnerId`. The run options report BYOC's availability and the requester's runners.

## Records and invariants

The builder designs the tables and migrations. These must hold:

- **Runners.** A runner belongs to one requester on one instance, and its key is unique. An unpaired runner's key is never accepted again.
- **Pairings** are single-use and expire in 10 minutes. The secret is stored only as a hash.
- **Leases.** A session has at most one lease holder. Epochs only grow, and a message with a stale epoch changes nothing.
- **Events.** Each session's sequence is gapless and append-only in the factory. An acknowledgement follows the write.
- **Tokens** are issued only for a session whose lease is current. They never appear in a log, an audit row, a DTO, the activity feed or an error.
- **Questions.** One per session and tool call ID, answered at most once.
- **Pushes** are recorded with the branch and the head commit. Opening a pull request is reserved before it's made, and confirmed by the provider's reference.

## Proofs before building the rest

As with team runs, each proof runs from a development build against a disposable repository and records a receipt. A failed proof disables only what depends on it.

1. **The Rust SDK in a container.** `copilot-sdk` 2.0.4 creates a session with a chosen ID on a runtime in GitHub's image, over the published loopback port. Client tools, hooks, questions and usage events all work, and the token never appears in the Copilot home.
2. **Token refresh.** The runtime asks the token provider again before the declared expiry. After the factory refreshes the grant, `session.gitHubAuth.setCredentials` keeps two running sessions working, one of them mid-turn, and a parked session resumes with the new token.
3. **Hooks fail closed.** A hook that throws, or times out, blocks the tool call.
4. **Resuming in a new container.** A session resumes from its Copilot home in a fresh container, and a pending `ask_requester` call is answered after the resume. Parking depends on this.
5. **iroh paths.** A runner reaches the gateway on one computer, on a LAN, and across the internet: hole-punched, and with direct paths turned off, through n0's relays and through a self-hosted relay. Then it reconnects and resumes. Record latency, throughput and Windows firewall prompts.
6. **Engines.** The container driver works with Podman and Rancher Desktop on Windows and macOS, Docker Engine and Podman on Linux, and Docker Desktop where it's licensed: mounts, limits, loopback publishing, labels, and finding containers after a runner restart. Measure checkout I/O through a bind mount on Windows and macOS. If it's too slow, checkouts move into an engine volume that the runner reaches through a helper container running its own git code.
7. **One account in parallel.** Measure how many sessions one Copilot account runs at once before it's throttled, to set the account limit.
8. **Safe git.** gitoxide clones, and copies an agent-written checkout's new objects into the push repository, and git pushes them, without running or obeying anything planted in the checkout: hooks, `core.fsmonitor`, filters, `include.path`, `url.*.insteadOf`, a `.git` file or alternates.
9. **Pinned MCP tools.** At session start, read each MCP tool's definition as the runtime sees it, and compare it with the pinned hash.
10. **A runner's Copilot grant.** A second device-flow grant of the same App drives the runtime, and refreshing it leaves the factory's other grants working.

## Delivery slices

1. Proofs 1 to 10, as development scripts with receipts.
2. **The runner's core:** the commands, local state, the container driver, the session image, sessions through the Rust SDK, parking, activity and the outbox.
3. **The link:** the gateway, the runner endpoint, the protocol, pairing, and Settings › Runners.
4. **BYOC runs:** leases and scheduling, the `software-factory` tools, questions, tokens and rotation, and BYOC in Configure run.
5. **Git:** clones, pushes, and pull requests through the provider adapters.
6. **Recovery:** restarts, reconnects, re-adoption and crashed containers, with their fault tests.
7. **Remote runners:** the relay setting, and a setup guide for the Azure relay with its rate limit.
8. **Releases:** CI builds for every platform, and the `runner-v<version>` release workflow.

## Acceptance

The definition in [Intent](#intent) must hold. These fault tests must also pass:

- a duplicate lease offer, acceptance and push;
- a stale epoch after a lease was granted again;
- a run with more ready pieces than the account limit, whose reviews still run;
- a follow-up and an answer that each resume a parked session;
- the grant refreshed while two sessions run, one of them mid-turn;
- the runner killed mid-turn, mid-push and mid-question;
- the factory restarted with events, tool calls and questions in flight;
- the link dropping for 10 seconds, and for 5 minutes;
- a container killed by the engine;
- a token request for a stopped run;
- a pairing ticket used twice, used late, and used against another instance;
- an unpaired runner reconnecting;
- a checkout with a planted git hook, `core.fsmonitor` setting and filter;
- an MCP tool whose definition changed after it was pinned;
- a secret value searched for in the runner's and the factory's logs and database files, the activity feed and crash reports, and not found, and the Copilot token not found in any Copilot home;
- unmeasured usage.

**Checks.** The runner's tests run on Windows, macOS and Linux. The factory's strict checks and both 95% coverage gates pass.

## Left to the builder

- The runner's crate layout, its async runtime, and the gateway's.
- The tables and migrations, within the invariants.
- The exact JSON schemas of the link messages and the `software-factory` tools, within the limits above.
- The exact contents and versions of the image recipe.
- The constants of the capacity formula, within the defaults above.
- How the runner finds the engine on each platform.
- The relay VM's size, its rate limit, and its setup automation.

## References

- [Copilot SDK](https://github.com/microsoft/copilot-sdk): the Rust SDK, the runtime server, token providers, hooks and resume.
- [Copilot CLI](https://github.com/github/copilot-cli): its container image and its license.
- [Refreshing GitHub App user access tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens)
- [iroh-relay](https://github.com/n0-computer/iroh/blob/main/iroh-relay/README.md), and [configuring networks for iroh](https://docs.iroh.computer/configuring-networks)
- [Docker Engine API](https://docs.docker.com/reference/api/engine/) and [bollard](https://docs.rs/bollard)
- [gitoxide](https://github.com/GitoxideLabs/gitoxide)
- [Azure Web PubSub billing](https://learn.microsoft.com/en-us/azure/azure-web-pubsub/concept-billing-model)
