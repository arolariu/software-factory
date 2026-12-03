# Runtime capability matrix

What each runtime does, who does what, which limits apply, and how the portal chooses. The decision behind it is [ADR 0010](../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md); the words are defined in the [glossary](../../GLOSSARY.md).

**Status key** — **S**: settled by the owner on 29 November 2026 · **D**: a default the owner accepted, recorded in the ADR named · **O**: open, decided in the ADR named. Where a row has one key per runtime, they are in column order.

## 1. Scope

| | GitHub-managed | Factory-managed | BYOC | Status |
|---|---|---|---|---|
| Platforms | GitHub only | GitHub and Azure DevOps, basic tasks | GitHub and Azure DevOps; recommended for Azure DevOps | S |
| Agent | GitHub's Copilot cloud agent | A Copilot local session through the Node SDK | Copilot local sessions through the Rust SDK | S |
| Where the agent loop runs | GitHub-hosted compute | The factory host | The runner host, one container per session | S |
| How the factory drives it | GitHub REST, GraphQL or `gh`: assign the issue to Copilot or start an agent task; `@copilot` mentions on the PR; the Copilot code review API | SDK calls in the factory process | The runner link: leases, `session.send`, questions, tokens | S |
| Good for | GitHub issues that GitHub's agent can take end to end | Small, well-described changes; Azure DevOps without a runner | Larger or multi-part work; Azure DevOps; anything that needs the owner's skills, plugins or MCP tools | S |
| Also does | — | All work-item drafting, in offline sessions | — | S |

## 2. Phases and outputs

| | GitHub-managed | Factory-managed | BYOC | Status |
|---|---|---|---|---|
| Plan | Copilot opens a draft PR whose first commit holds the plan (specs, ADRs, diagrams); the owner approves in the portal or asks for changes | None: the task goes straight to implementation | A planner session proposes a plan revision of 1 to 6 pieces; the owner approves; up to 3 revisions | S · S · D, ADR 0019 |
| Implement | After approval, an `@copilot` mention on the same PR asks Copilot to implement the approved plan | One session edits files in the task workspace | Up to 3 implementer sessions at once, one per piece | S · D, ADR 0013 · D, ADR 0019 |
| Review | Copilot code review with the run's review topics, then one `@copilot` fix pass per round; up to 2 rounds | None: the owner reviews the PR | A reviewer session per PR head; up to 2 rounds | D, ADR 0012 · S · D, ADR 0019 |
| Pull requests | One per run; the plan files stay in the repository | One per run | One draft PR per piece; on GitHub each closes its piece's sub-issue | D, ADR 0012 · D, ADR 0013 · D, ADR 0019 |
| Who commits and pushes | Copilot | The factory | The runner, from its own bare repository, to the session branch only, never with force | S |
| Who opens the PR | Copilot | The factory, through the connector | The factory, through the connector | S |
| Builds and tests | Yes, in GitHub's agent environment (`copilot-setup-steps`) | No: file tools only, no shell | Yes, inside the session container | S · D, ADR 0013 · S |
| Merge | The owner or the team, on GitHub | The owner, on the platform | The owner, on the platform | S |

## 3. Customizations

| | GitHub-managed | Factory-managed | BYOC | Status |
|---|---|---|---|---|
| Skills from the factory | No | No | Yes, unpacked into the session's `.copilot/` from the pinned loadout | S |
| Plugins from the factory | No | No | Instructions, skills and custom agents unpacked into `.copilot/`; hooks and language servers not used in the PoC | S · S · D, ADR 0016 |
| MCP tools from the factory | No | No | Yes: the session calls a shim in the runner, which forwards over the runner link to the factory MCP gateway | S · S · D, ADR 0017 |
| Choosing the loadout | — | — | Every enabled item pre-selected; deselect per run; pinned at start | D, ADR 0016 |
| The repository's own customizations | GitHub applies them (instructions, `AGENTS.md`, repository settings) | To be decided | Instructions apply; the repository's MCP servers, hooks and custom agents are ignored, so a repository can't widen the loadout | S · O, ADR 0013 · S (BYOC spec) |

## 4. Talking to a running agent

| | GitHub-managed | Factory-managed | BYOC | Status |
|---|---|---|---|---|
| Steer | The factory posts the owner's message as an `@copilot` comment on the run's PR | A message sent into the session | `session.send` over the runner link | S · D, ADR 0013 · S |
| The agent asks the owner | The task waits (`waiting_for_user`); the owner answers in the portal and the factory relays the answer on GitHub | Session question, portal, answer | `ask_requester`, then `question.ask`, the portal, `question.answer` | O, ADR 0012 · O, ADR 0013 · S |
| Stop | Depends on what GitHub's API allows for stopping a cloud agent task | Abort the session and discard the workspace | Abort; the container stops; the checkout and Copilot home are deleted; nothing is pushed after a stop | O, ADR 0012 · D, ADR 0013 · S |

## 5. Limits and defaults

These are values the owner can tune, never switches ([ADR 0011](../adr/0011-one-owner-per-factory-and-every-capability-on.md)).

| | GitHub-managed | Factory-managed | BYOC |
|---|---|---|---|
| Sessions at once | One agent task per run | One task session per instance | Up to 3 per run and up to 3 across all runners; a runner's capacity is min(cores ÷ 2, (RAM − 4 GiB) ÷ 3 GiB, disk ÷ 10 GiB), at least 1 |
| Pieces per run | — | — | 1 to 6 |
| Plan revisions | The owner can ask for changes on the plan PR; the limit is set in ADR 0012 | — | Up to 3 |
| Review rounds per PR | Up to 2 | — | Up to 2 |
| Session container | — | — | 2 CPUs, 3 GiB |
| Active runs per work item | One (D, ADR 0018) | One (D, ADR 0018) | One (BYOC spec) |

## 6. Credentials

| | GitHub-managed | Factory-managed | BYOC |
|---|---|---|---|
| Copilot | The owner's license; GitHub runs and bills the cloud agent | The owner's Copilot grant, passed to the SDK over stdio | A BYOC grant per runner; tokens issued per lease, refreshed when less than 70 minutes remain, rotated when the work ends |
| Repository | The owner's user-to-server token (the agent tasks API rejects installation tokens) | The owner's connection grant; only the factory touches git | GitHub: per-lease tokens from the connection grant. Azure DevOps: short-lived per-lease credentials issued by the factory; the factory opens PRs and the runner only pushes (D, ADR 0009 amendment and ADR 0015) |
| MCP secrets | — | — | Stay in the vault; used by the gateway; never enter the container (D, ADR 0017) |

## 7. Availability probes

| Runtime | Available when | Typical reasons when not |
|---|---|---|
| GitHub-managed | The repository is on GitHub; the owner is signed in with the needed permissions; the repository's `suggestedActors` include Copilot | `PLATFORM_UNSUPPORTED` (Azure DevOps), `GRANT_MISSING`, `PERMISSION_MISSING`, `COPILOT_AGENT_UNAVAILABLE` (not enabled, or a repository owned by a managed user account) |
| Factory-managed | The Copilot grant is valid, the Copilot runtime starts and the connection grant is valid | `GRANT_MISSING`, `COPILOT_REAUTH_REQUIRED`, `RUNTIME_START_FAILED`; *busy* while another task session runs |
| BYOC | A paired runner is online, its container engine works and it has capacity; tokens can be issued for the platform | `NO_RUNNER`, `RUNNER_OFFLINE`, `ENGINE_UNAVAILABLE`, `GRANT_MISSING`; *busy* while capacity is full |

The reason codes are illustrative; the API spec fixes them.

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

Drafting a work item is not a run: it always uses factory-managed offline sessions (ADR 0014, planned).

## Sources

- ADRs 0007–0011. The BYOC runner spec (`docs/superpowers/specs/2026-11-29-byoc-runner-design.md`) for runner capacity, container size, token refresh, the push guard and the handling of repository customizations.
- GitHub Docs and changelog, checked 29 November 2026: [Copilot cloud agent through the API](https://docs.github.com/en/copilot/how-tos/use-copilot-agents/cloud-agent/use-cloud-agent-via-the-api) · [Copilot code review REST API](https://docs.github.com/en/rest/pulls/copilot-code-review) · [Ask Copilot to make changes to any pull request](https://github.blog/changelog/2026-03-24-ask-copilot-to-make-changes-to-any-pull-request/)
