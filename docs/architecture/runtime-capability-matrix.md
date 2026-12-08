# Runtime capability matrix

What each runtime does, who does what, which limits apply, and how the portal chooses. The decision behind it is [ADR 0010](../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md); the shared shapes are in the [runtime contract spec](../superpowers/specs/2026-11-29-runtime-contract-design.md); the words are defined in the [glossary](../../GLOSSARY.md).

**Status key** — **S**: settled by the owner on 29 November 2026 · **D**: a default the owner accepted, recorded in the ADR named · **P**: proposed in the ADR named (Waves 2 and 3), open for the owner's decision · **O**: open, decided in the ADR named. Where a row has one key per runtime, they are in column order.

## 1. Scope

| | GitHub-managed | Factory-managed | BYOC | Status |
|---|---|---|---|---|
| Platforms | GitHub only | GitHub and Azure DevOps, basic tasks | GitHub and Azure DevOps; recommended for Azure DevOps | S |
| Agent | GitHub's Copilot cloud agent | A Copilot local session through the Node SDK | Copilot local sessions through the Rust SDK | S |
| Where the agent loop runs | GitHub-hosted compute | The factory host | The runner host, one container per session | S |
| How the factory drives it | GitHub REST, GraphQL or `gh`: assign the issue to Copilot or start an agent task; `@copilot` mentions on the PR; the Copilot code review API | SDK calls in the factory process | The runner link: leases, `session.send`, questions, tokens | S |
| How the factory observes it | Polls the agent task and the PR, every 30 s while active, else 60 s (P, ADR 0012) | SDK events in process; its PR every 60 s once open (P, ADR 0020) | Runner-link messages, stored before `events.ack`; each piece's PR every 30 s while `working`, else 60 s (P, ADR 0019) | P, ADR 0012 · P, ADR 0020 · P, ADR 0019 |
| Good for | GitHub issues that GitHub's agent can take end to end | Small, well-described changes; Azure DevOps without a runner | Larger or multi-part work; Azure DevOps; anything that needs the owner's skills, plugins or MCP tools | S |
| Also does | — | All work-item drafting, in offline sessions | — | S |

## 2. Phases and outputs

| | GitHub-managed | Factory-managed | BYOC | Status |
|---|---|---|---|---|
| Plan | Copilot opens a draft PR whose first commit holds the plan (specs, ADRs, diagrams); the owner approves in the portal or asks for changes; up to 3 revisions, each a plan commit (P, ADR 0012) | None: the task goes straight to implementation | A planner session proposes a plan revision of 1 to 6 pieces; the owner approves; up to 3 revisions | S · S · D, ADR 0019 |
| Implement | After approval, an `@copilot` mention on the same PR asks Copilot to implement the approved plan | One session edits files in the task workspace | One implementer per piece; sessions start as the run's runner has room, within the account limit (3 running sessions, all roles and runs) | S · D, ADR 0013 · D, ADR 0019 |
| Review | A clean `@copilot` mention verdict requests native Copilot code review once per head. The bounded, complete evidence includes the review body, inline and reviewer-authored PR comments; no actionable feedback skips remediation. Findings use the existing review-scoped `@copilot` fix pass on the same PR branch and return to mention review; retries reconcile its ledger effect rather than duplicate it. Both sources share up to 2 fix rounds. The optional initial review read warns and fails open on error or after 30 minutes; failure to reread established actionable feedback, or remediation failure, blocks for review retry (P, ADR 0012) | None: the owner reviews the PR | A reviewer session per PR head; up to 2 rounds | D, ADR 0012 · S · D, ADR 0019 |
| Pull requests | One per run; the plan files stay in the repository | One per run | One draft PR per piece; on GitHub each closes its piece's sub-issue; on Azure DevOps each links its piece's child work item (P, ADR 0015) | D, ADR 0012 · D, ADR 0013 · D, ADR 0019 |
| Who commits and pushes | Copilot | The factory | The runner, from its own bare repository, to the session branch only, never with force | S |
| Who opens the PR | Copilot | The factory, through the connector | The factory, through the connector | S |
| Builds and tests | Yes, in GitHub's agent environment (`copilot-setup-steps`) | No: file tools only, no shell | Yes, inside the session container | S · D, ADR 0013 · S |
| Isolation | GitHub's agent environment | File tools and the permission handler; a process sandbox once spike G-1 passes (P, ADR 0023) | A container per session on the runner host | S · P, ADR 0023 · S |
| Workflow runs held on Copilot's pushes | The factory approves them within the run, except when the PR changes workflows or `copilot-setup-steps`: then a `workflow_approval` Needs you item | — | — | P, ADR 0012 |
| Pre-merge conflict resolution | A bounded resolver pass on the run's PR, attributed initially to the pinned merger (fallback: implementer); GitHub selects the mention model. Failed conflict stages can be re-launched by the owner with optional guidance; attempts are recorded on the same run | Not available | Capability-dependent; guided re-launch is currently GitHub-managed | P, issues #64 and #76 |
| Additional pass at merge | Capability-supported: one owner-requested, head-bound pass at a time on the same PR, dispatched by a ledger-backed mention; changed heads re-enter validation | Not currently supported | Not currently supported | P, [issue #96 decision](../plans/issue-96/adr.md) |
| Merge | The owner explicitly merges in the portal or on GitHub after the PR is validated; the factory never merges automatically | The owner, on the platform | The owner, on the platform; while later pieces wait on a pull request, a `merge_needed` Needs you item (P, ADR 0018) | S, ADR 0026 |

## 3. Customizations

| | GitHub-managed | Factory-managed | BYOC | Status |
|---|---|---|---|---|
| Skills from the factory | No | No | Yes, unpacked into the session's `.copilot/` from the pinned loadout | S |
| Plugins from the factory | No | No | Instructions, skills and custom agents, delivered as one generated loadout plugin that the session's Copilot home registers (P, ADR 0016); hooks and language servers not used in the PoC | S · S · D, ADR 0016 |
| MCP tools from the factory | No | No | Yes: the runner's MCP shim registers the run's pinned tools through the SDK, named `<server>__<tool>`, and forwards each call over the runner link to the factory MCP gateway (P, ADR 0017) | S · S · D, ADR 0017 |
| Choosing the loadout | — | — | Every enabled item pre-selected; deselect per run; pinned at start | D, ADR 0016 |
| Plugin sources and updates | — | — | An uploaded archive, or a Git URL pinned to a commit; immutable, content-hashed versions; every update reviewed by the owner as a diff, never applied automatically | P, ADR 0016 |
| Local (stdio) MCP servers | — | — | Run on the factory host as separate low-privilege processes in a process sandbox (P, ADR 0023), each with only its own secrets (D); they merge only after a proof of that isolation (P) | D and P, ADR 0017; P, ADR 0023 |
| The repository's own customizations | GitHub applies them (instructions, `AGENTS.md`, repository settings) | Instructions apply (`.github/copilot-instructions.md`, `AGENTS.md`); the repository's MCP servers, hooks and custom agents are ignored | Instructions apply; the repository's MCP servers, hooks and custom agents are ignored, so a repository can't widen the loadout | S · P, ADR 0013 · S (BYOC spec) |

## 4. Talking to a running agent

| | GitHub-managed | Factory-managed | BYOC | Status |
|---|---|---|---|---|
| Steer | The factory posts the owner's message as an `@copilot` comment on the run's PR | A message sent into the session | `session.send` over the runner link | S · D, ADR 0013 · S |
| The agent asks the owner | The task waits (`waiting_for_user`); a `question` Needs you item links to it; the owner's answer is posted as an `@copilot` PR comment; reading the question's text is a spike | The session's request for input becomes a `question` Needs you item and the answer goes back into the session; unanswered after 30 minutes, the run needs attention | `ask_owner` (renamed from `ask_requester` in ADR 0017), then `question.ask`, the portal, `question.answer` | P, ADR 0012 · P, ADR 0013 · S |
| Stop | The factory stops new effects; an active remediation is tracked to a terminal task or cleanly detached without claiming cancellation or launching replacement work (P, ADR 0012) | Abort the session and discard the workspace | Abort; the container stops; the checkout and Copilot home are deleted; nothing is pushed after a stop | P, ADR 0012 · D, ADR 0013 · S |
| Retry targets | `plan`, `session`, `review`, `recheck` | `session`, `recheck` | `plan`, `piece`, `review`, `session` (on the same runner, or another: a move), `recheck` | P, ADR 0018 |

## 5. Limits and defaults

These are values the owner can tune, never switches ([ADR 0011](../adr/0011-one-owner-per-factory-and-every-capability-on.md)).

| | GitHub-managed | Factory-managed | BYOC |
|---|---|---|---|
| Sessions at once | One agent task per run | One task session per instance | One runner per run; its sessions start as that runner has room, within the account limit of 3 running sessions (parked sessions don't count); a runner's capacity is min(cores ÷ 2, (RAM − 4 GiB) ÷ 3 GiB, disk ÷ 10 GiB), at least 1 (D, ADR 0019) |
| Pieces per run | — | — | 1 to 6 |
| Plan revisions | Up to 3 (P, ADR 0012) | — | Up to 3 |
| Session time | — | 30 minutes of active time; waiting for an answer doesn't count (P, ADR 0013) | — |
| Drafting sessions at once | — | Up to 3, outside the task-session slot; each closes after 15 minutes idle (P, ADR 0014) | — |
| MCP tool calls | — | — | 60 s per call, 1 MiB per result, 4 at once per session, 60 per minute per run (P, ADR 0017) |
| Fix rounds per PR | Up to 2, followed by a final review when a fix was made | — | Up to 2 |
| Session container | — | — | 2 CPUs, 3 GiB |
| Active runs per work item | One (D, ADR 0018) | One (D, ADR 0018) | One (D, ADR 0018) |
| Lapse window | — | — | 30 minutes; then the runner is lost and the run waits in `needs_recovery` for a retry or a move (P, ADR 0019) |

## 6. Credentials

| | GitHub-managed | Factory-managed | BYOC |
|---|---|---|---|
| Copilot | The owner's license; GitHub runs and bills the cloud agent | The owner grant, passed to the SDK over stdio (P, ADR 0022) | A BYOC grant per runner; tokens issued per lease, refreshed when less than 70 minutes remain, rotated when the work ends |
| Repository | The owner grant's user-to-server token (the agent tasks API rejects installation tokens) | The owner grant on GitHub, or the owner's Entra grant for the organization on Azure DevOps (P, ADR 0015), given to one git command at a time in memory; only the factory touches git | GitHub: per-lease tokens from the runner's BYOC grant (P, ADR 0022). Azure DevOps: a fresh Entra access token before each clone and each push, for a live lease, used only on the runner host; it can't be revoked early, an accepted risk (P, ADR 0015). The factory opens PRs and the runner only pushes (D, ADR 0015 and the ADR 0009 amendment) |
| MCP secrets | — | — | Stay in the vault; used by the gateway; never enter the container (D, ADR 0017) |

One GitHub App serves all three runtimes, so it asks for the union of their permissions, including Contents: write because the factory and runners push ([connectors spec](../superpowers/specs/2026-11-29-connectors-and-azure-devops-design.md)). [ADR 0022](../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md) (proposed) settles grants: one owner grant from sign-in, a BYOC grant per runner, an organization grant per Azure DevOps organization.

## 7. Availability probes

| Runtime | Available when | Typical reasons when not |
|---|---|---|
| GitHub-managed | The repository is on GitHub, not a fork, and not owned by a managed user account; the owner is signed in with the needed permissions; the repository's `suggestedActors` include Copilot. Never *busy*: GitHub queues its own tasks | `PLATFORM_UNSUPPORTED` (Azure DevOps), `GRANT_MISSING`, `GRANT_EXPIRED`, `GRANT_REVOKED`, `PERMISSION_MISSING`, `COPILOT_AGENT_UNAVAILABLE`, `MANAGED_USER_REPOSITORY`, `REPOSITORY_IS_FORK`, `QUOTA_EXHAUSTED`, `ACCESS_LOST` |
| Factory-managed | The owner grant is valid and passes the Copilot check, the pinned Copilot runtime starts at its pinned version, the pinned git is present and the connection's grant (the owner grant on GitHub, the organization grant on Azure DevOps) is valid | `GRANT_MISSING`, `GRANT_EXPIRED`, `GRANT_REVOKED`, `COPILOT_REAUTH_REQUIRED`, `COPILOT_ENTITLEMENT_MISSING`, `RUNTIME_START_FAILED` (also `RUNTIME_VERSION_MISMATCH`), `GIT_UNAVAILABLE`, `ENTRA_CLIENT_MISSING` (Azure DevOps), `ACCESS_LOST`; *busy* (`SESSION_SLOT_BUSY`) while another task session runs, or `RATE_LIMITED` |
| BYOC | A paired runner is online, its container engine works and it has capacity; tokens can be issued for the platform | `NO_RUNNER`, `RUNNER_OFFLINE`, `ENGINE_UNAVAILABLE`, `RUNNER_UPDATE_REQUIRED`, `FACTORY_UPDATE_REQUIRED`, `GRANT_MISSING`, `GRANT_EXPIRED`, `GRANT_REVOKED`, `ENTRA_CLIENT_MISSING` and `PIECE_TYPE_MISSING` (Azure DevOps), `ACCESS_LOST`; *busy* (`RUNNER_CAPACITY_FULL`, `ACCOUNT_LIMIT_REACHED`, `RATE_LIMITED`) |

The [runtime contract spec](../superpowers/specs/2026-11-29-runtime-contract-design.md#availability) lists every code with its fix; the API spec fixes the wording.

## 8. How the portal pre-selects a runtime

```mermaid
flowchart TD
  begin(["Owner starts a run on a work item"]) --> platform{"Platform?"}
  platform -->|"GitHub"| ghAvail{"GitHub-managed available?"}
  ghAvail -->|"yes"| pickGH["Pre-select GitHub-managed"]
  ghAvail -->|"no"| byocGH{"BYOC runner available?"}
  byocGH -->|"yes"| pickB["Pre-select BYOC"]
  byocGH -->|"no"| pickF["Pre-select factory-managed"]
  platform -->|"Azure DevOps"| byocADO{"BYOC runner available?"}
  byocADO -->|"yes"| pickB
  byocADO -->|"no"| pickFA["Pre-select factory-managed<br/>and say BYOC is recommended"]
  pickGH --> confirm["Owner confirms, or picks<br/>another available runtime"]
  pickB --> confirm
  pickF --> confirm
  pickFA --> confirm
  confirm --> bound(["The run is bound to that runtime for its whole life"])
```

Drafting a work item is not a run: it always uses factory-managed offline sessions with no tools ([ADR 0014](../adr/0014-work-items-are-drafted-offline-and-published-through-the-connector.md), proposed).
Optional additional-pass prompt enhancement likewise uses a transient tool-less local session; it does not dispatch a pass or merge. Admission is derived from the runtime capability, run readiness, an open PR, the expected head and the absence of an active pass or merge write.

## Sources

- ADRs 0007–0011; ADRs 0012–0017 (proposed): [0012](../adr/0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md) · [0013](../adr/0013-factory-managed-runs-are-single-local-sessions-with-file-tools.md) · [0014](../adr/0014-work-items-are-drafted-offline-and-published-through-the-connector.md) · [0015](../adr/0015-one-connector-per-platform-and-azure-devops-writes.md) · [0016](../adr/0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md) · [0017](../adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md); ADRs 0018–0024 (proposed): [0018](../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md) · [0019](../adr/0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md) · [0020](../adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md) · [0022](../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md) · [0023](../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md) · [0024](../adr/0024-the-factory-pins-sdk-runtime-and-protocol-versions.md).
- Specs: [runtime contract](../superpowers/specs/2026-11-29-runtime-contract-design.md) · [GitHub-managed runtime](../superpowers/specs/2026-11-29-github-managed-runtime-design.md) · [factory-managed runtime and drafting](../superpowers/specs/2026-11-29-factory-managed-runtime-and-drafting-design.md) · [connectors and Azure DevOps](../superpowers/specs/2026-11-29-connectors-and-azure-devops-design.md) · [plugins and loadouts](../superpowers/specs/2026-11-29-plugins-and-loadouts-design.md) · [factory MCP gateway](../superpowers/specs/2026-11-29-factory-mcp-gateway-design.md) · [run engine](../superpowers/specs/2026-11-29-run-engine-design.md) · [BYOC runs and dispatch](../superpowers/specs/2026-11-29-byoc-runs-and-dispatch-design.md) · [events and live updates](../superpowers/specs/2026-11-29-events-and-live-updates-design.md) · [identity and tokens](../superpowers/specs/2026-11-29-identity-and-tokens-design.md).
- The BYOC runner spec (`docs/superpowers/specs/2026-11-29-byoc-runner-design.md`) for runner capacity, container size, token refresh, the push guard and the handling of repository customizations.
- GitHub Docs and changelog, checked 29 November 2026: [Copilot cloud agent through the API](https://docs.github.com/en/copilot/how-tos/use-copilot-agents/cloud-agent/use-cloud-agent-via-the-api) · [Copilot code review REST API](https://docs.github.com/en/rest/pulls/copilot-code-review) · [Ask Copilot to make changes to any pull request](https://github.blog/changelog/2026-03-24-ask-copilot-to-make-changes-to-any-pull-request/)
