# Runtime capability matrix

What each runtime does, who does what, which limits apply, and how the portal chooses. The decision behind it is [ADR 0010](../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md); the shared shapes are in the [runtime contract spec](../superpowers/specs/2026-11-29-runtime-contract-design.md); the words are defined in the [glossary](../../GLOSSARY.md).

**Status key** — **S**: settled by the owner on 29 November 2026 · **D**: a default the owner accepted, recorded in the ADR named · **P**: proposed in the ADR named (Waves 2 and 3), open for the owner's decision · **O**: open, decided in the ADR named. Where a row has one key per runtime, they are in column order.

## 1. Scope

| | GitHub-managed | Factory-managed | BYOC | Status |
|---|---|---|---|---|
| Platforms | GitHub only | GitHub (Phase 1) behind platform-neutral `GitWorkspacePort` / `PullRequestHostPort` seams; Azure DevOps, local Git and GitLab follow | GitHub and Azure DevOps; recommended for Azure DevOps | S · P, ADR 0030 · S |
| Agent | GitHub's Copilot cloud agent | Local Copilot SDK sessions (`@github/copilot-sdk`) orchestrated by the factory, with distinct per-role models | Copilot local sessions through the Rust SDK | S · P, ADR 0030 · S |
| Where the agent loop runs | GitHub-hosted compute | The factory host, in `<data>/workspaces/<run-id>/` | The runner host, one container per session | S · P, ADR 0030 · S |
| How the factory drives it | GitHub REST, GraphQL or `gh`: assign the issue to Copilot or start an agent task; `@copilot` mentions on the PR; the Copilot code review API | Async `LocalSessionSupervisor` SDK calls in the factory process; zero `@copilot` mentions, zero Copilot assignments, zero Agent Tasks or Copilot Code Review API calls | The runner link: leases, `session.send`, questions, tokens | S · P, ADR 0030 · S |
| How the factory observes it | Polls the agent task and the PR, every 30 s while active, else 60 s (P, ADR 0012) | Live SDK events streamed into `run_activity` (category labels only) and `run_cost_checkpoints` (`sdk` usage); PR checks/watch polled every 60 s once open (P, ADR 0030) | Runner-link messages, stored before `events.ack`; each piece's PR every 30 s while `working`, else 60 s (P, ADR 0019) | P, ADR 0012 · P, ADR 0030 · P, ADR 0019 |
| Good for | GitHub issues that GitHub's agent can take end to end | Full end-to-end multi-phase runs without GitHub cloud agent dependency (including repos where Copilot cloud agent is unavailable); future non-GitHub Git hosts | Larger or multi-part work; Azure DevOps; untrusted repositories needing container isolation; anything that needs the owner's skills, plugins or MCP tools | S · P, ADR 0030 · S |
| Also does | — | All work-item drafting, in offline sessions | — | S |

## 2. Phases and outputs

| | GitHub-managed | Factory-managed | BYOC | Status |
|---|---|---|---|---|
| Plan | Copilot opens a draft PR whose first commit holds the plan (specs, ADRs, diagrams); the owner approves in the portal or asks for changes; up to 3 revisions, each a plan commit (P, ADR 0012) | Local planner SDK session writes `docs/plans/issue-<N>/{plan.md, adr.md}` validated locally against `plan-v2` (up to 3 revisions + 1 auto-correction pass); factory commits, pushes `factory/issue-<N>-<8-char-runId>` via `push_branch`, and opens one draft PR via `create_pull` for owner approval (P, ADR 0030) | Remote planner container writes `docs/plans/issue-<N>/{plan.md, adr.md}` under scoped write prefixes, pushes `factory/issue-<N>-<8-char-runId>`, and factory validates via GitHub compare/contents API before opening one draft PR for owner approval; up to 3 revisions (v1 amendment, ADR 0019) | S · P, ADR 0030 · P, ADR 0019 |
| Implement | After approval, an `@copilot` mention on the same PR asks Copilot to implement the approved plan | Sequential pieces in dependency order on the run branch; local implementer SDK session edits, builds and tests in `<data>/workspaces/<run-id>/`; factory validates diff, commits as owner and pushes via `push_branch` (P, ADR 0030) | v1: sequential pieces in dependency order on the run branch; each pass gets a lease when the bound runner has room within the account limit (3 running sessions across runs). Multi-PR parallel swarm deferred to follow-up slice (v1 amendment, ADR 0019) | S · P, ADR 0030 · P, ADR 0019 |
| Review | A clean `@copilot` mention verdict requests native Copilot code review once per head. The bounded, complete evidence includes the review body, inline and reviewer-authored PR comments; no actionable feedback skips remediation. Findings use the existing review-scoped `@copilot` fix pass on the same PR branch and return to mention review; retries reconcile its ledger effect rather than duplicate it. Both sources share up to 2 fix rounds. The optional initial review read warns and fails open on error or after 30 minutes; failure to reread established actionable feedback, or remediation failure, blocks for review retry (P, ADR 0012) | Local reviewer SDK session (using the owner's reviewer model) writes `docs/plans/issue-<N>/reviews/piece-<id>-round-<r>.md` validated against `verdict-v2` (rejects code modifications); factory evaluates verdict + CI checks and runs up to 2 local implementer fix rounds per piece. Zero GitHub Copilot Code Review API calls (P, ADR 0030) | Remote reviewer container writes `docs/plans/issue-<N>/reviews/piece-<id>-round-<r>.md` under scoped write prefixes; factory verifies modified paths via GitHub compare API, validates `verdict-v2` + PR checks, and runs up to 2 fix rounds per piece (v1 amendment, ADR 0019) | D, ADR 0012 · P, ADR 0030 · P, ADR 0019 |
| Pull requests | One per run; the plan files stay in the repository | One draft PR per run on `factory/issue-<N>-<8-char-runId>`; plan and review files stay in the repository (P, ADR 0030) | v1: one draft PR per run on `factory/issue-<N>-<8-char-runId>` (parity with factory-managed); per-piece PRs and sub-issue filing follow in the multi-PR swarm slice (v1 amendment, ADR 0019) | D, ADR 0012 · P, ADR 0030 · P, ADR 0019 |
| Who commits and pushes | Copilot | The factory, via `GitWorkspacePort` and `push_branch` (never force-pushed) | The runner, from its own bare repository, to the session branch only, never with force | S |
| Who opens the PR | Copilot | The factory, through `PullRequestHostPort` (`create_pull` ledger effect) | The factory, through the connector | S |
| Builds and tests | Yes, in GitHub's agent environment (`copilot-setup-steps`) | Yes, via workspace shell tools inside `<data>/workspaces/<run-id>/` (P, ADR 0030) | Yes, inside the session container | S · P, ADR 0030 · S |
| Isolation | GitHub's agent environment | Hard workspace path containment on file tools, `mcp`/`url` denial, stripped child env, best-effort shell command filtering, and authoritative post-turn diff validation; explicit accepted single-owner host trust boundary (AR7, ADR 0030) — BYOC containers remain the isolation tier for untrusted repos | A container per session on the runner host | S · P, ADR 0030 · S |
| Visual evidence | Checks PR body/comments for before/after screenshots; `@copilot` visual-evidence remediation pass | Local session stages images + `manifest.json` under `.software-factory/visual-evidence/`; factory validates with `sharp`, uploads to `software-factory-artifacts-<owner-alias>`, deletes staging dir before commit, and patches `pull.body` via `update_pull_body` (P, ADR 0030) | — | P, issue #77 · P, ADR 0030 · — |
| Workflow runs held on Copilot's pushes | The factory approves them within the run, except when the PR changes workflows or `copilot-setup-steps`: then a `workflow_approval` Needs you item | — (factory pushes as the owner; `.github/workflows/**` writes are refused) | — | P, ADR 0012 |
| Pre-merge conflict resolution | A bounded resolver pass on the run's PR, attributed initially to the pinned merger (fallback: implementer); GitHub selects the mention model. Failed conflict stages can be re-launched by the owner with optional guidance; attempts are recorded on the same run | Local conflict resolver SDK pass (honoring the owner's merger model) after `git merge-tree --write-tree` + working-tree merge; scans conflict markers, verifies ancestry and required checks; up to 3 automatic attempts + owner-guided re-launch (P, ADR 0030) | Remote `resolve_conflicts` lease on the bound runner merges `defaultBranch` into the run branch inside the container, verifies zero conflict markers and pushes; factory re-checks PR mergeability via GitHub API (v1 amendment, ADR 0019) | P, issues #64 and #76 · P, ADR 0030 · P, ADR 0019 |
| Merge | The owner explicitly merges in the portal or on GitHub after the PR is validated; the factory never merges automatically | The owner explicitly merges in the portal (`mark_ready` + `merge_pull`) or on the platform; the factory never merges automatically (ADR 0026, ADR 0030) | The owner explicitly merges in the portal (`mark_ready` + `merge_pull`) or on the platform; the factory never merges automatically (ADR 0026; v1 amendment, ADR 0019) | S, ADR 0026 |

## 3. Customizations

| | GitHub-managed | Factory-managed | BYOC | Status |
|---|---|---|---|---|
| Factory-bundled core phase Open Plugins | No | Yes: each turn loads its single phase package (`factory-planner`, `factory-implementer`, `factory-reviewer`, `factory-merger` from `dist/agents/`) read-only via `buildPhaseSessionAgentConfig` (`pluginDirectories` + `agent` + `customAgents` + `skillDirectories` + `enableSkills: true` + `enableConfigDiscovery: false`) with `allowedReadRoots` read-only guard and 6 role-scoped `software-factory` client tools; uniform workspace + shell access across all 4 roles (P, ADR 0030) | Yes: role-matched package under `/loadout/plugins/factory-<role>` with `/loadout` containment, `with_plugins` + `with_agents` + `with_skills`, 6 role-scoped `software-factory` client tools, and uniform workspace + shell access across all 4 roles (`planner`, `implementer`, `reviewer`, `merger`) | S · P, ADR 0030 · P, ADR 0010/0030 |
| Owner skills from the factory | No | No (owner-uploaded skills remain BYOC-only; ADR 0010 rule 8) | Yes, unpacked into the session's `.copilot/` from the pinned loadout | S |
| Owner plugins from the factory | No | No (owner-uploaded plugins remain BYOC-only; ADR 0010 rule 8) | Instructions, skills and custom agents, delivered as one generated loadout plugin that the session's Copilot home registers (P, ADR 0016); hooks and language servers not used in the PoC | S · S · D, ADR 0016 |
| Owner MCP tools from the factory | No | No (MCP servers remain BYOC-only; ADR 0010 rule 8) | Yes: the runner's MCP shim registers the run's pinned tools through the SDK, named `<server>__<tool>`, and forwards each call over the runner link to the factory MCP gateway (P, ADR 0017) | S · S · D, ADR 0017 |
| Choosing the loadout | — | — | Every enabled item pre-selected; deselect per run; pinned at start | D, ADR 0016 |
| Plugin sources and updates | — | — | An uploaded archive, or a Git URL pinned to a commit; immutable, content-hashed versions; every update reviewed by the owner as a diff, never applied automatically | P, ADR 0016 |
| Local (stdio) MCP servers | — | — | Refused with `SANDBOX_UNAVAILABLE` at gateway runtime and rejected during BYOC loadout preview (`BYOC_LOCAL_MCP_UNSUPPORTED`) until the ADR 0023 OS-level process-sandbox proof passes (ADR 0017 rule 11) | D and P, ADR 0017; P, ADR 0023 |
| The repository's own customizations | GitHub applies them (instructions, `AGENTS.md`, repository settings) | Instructions apply (`.github/copilot-instructions.md`, `AGENTS.md`); the repository's MCP servers, hooks and custom agents are ignored | Instructions apply; the repository's MCP servers, hooks and custom agents are ignored, so a repository can't widen the loadout | S · P, ADR 0030 · S (BYOC spec) |

## 4. Talking to a running agent

| | GitHub-managed | Factory-managed | BYOC | Status |
|---|---|---|---|---|
| Steer | The factory posts the owner's message as an `@copilot` comment on the run's PR | Autonomous per-pass SDK sessions; owner steers via plan `request_changes` feedback, piece `retry_piece` guidance and conflict `retry_conflicts` guidance (P, ADR 0030) | `session.send` over the runner link | S · P, ADR 0030 · S |
| The agent asks the owner | The task waits (`waiting_for_user`); a `question` Needs you item links to it; the owner's answer is posted as an `@copilot` PR comment; reading the question's text is a spike | Escalating `ask_requester` client tool across all 4 roles: records `AGENT_QUESTION` and ends the turn cleanly without retry, transitioning the run or piece into `needs_attention` with the question and choices surfaced for owner retry guidance (`onUserInputRequest` remains omitted; no mid-turn parking; P, ADR 0030) | `ask_owner` (renamed from `ask_requester` in ADR 0017), then `question.ask`, the portal, `question.answer` | P, ADR 0012 · P, ADR 0030 · S |
| Stop | The factory stops new effects; an active remediation is tracked to a terminal task or cleanly detached without claiming cancellation or launching replacement work (P, ADR 0012) | Abort the active SDK session immediately (`supervisor.abortForRun`), mark active turn `aborted`, and clean `<data>/workspaces/<run-id>/` immediately (P, ADR 0030) | Abort; the container stops; the checkout and Copilot home are deleted; nothing is pushed after a stop | P, ADR 0012 · P, ADR 0030 · S |
| Retry targets | `plan`, `session`, `review`, `conflicts`, `visual_evidence`, `recheck` | `plan`, `piece`, `review`, `conflicts`, `visual_evidence`, `recheck` (P, ADR 0030) | `plan`, `piece`, `review`, `session` (on the same runner, or another: a move), `recheck` | P, ADR 0018 · P, ADR 0030 |

## 5. Limits and defaults

These are values the owner can tune, never switches ([ADR 0011](../adr/0011-one-owner-per-factory-and-every-capability-on.md)).

| | GitHub-managed | Factory-managed | BYOC |
|---|---|---|---|
| Sessions at once | One agent task per run | Up to 2 concurrent local SDK sessions per instance (at most 1 per run); additional turns queue FIFO (P, ADR 0030) | One runner per run; its sessions start as that runner has room, within the account limit of 3 running sessions (parked sessions don't count); a runner's capacity is min(cores ÷ 2, (RAM − 4 GiB) ÷ 3 GiB, disk ÷ 10 GiB), at least 1 (D, ADR 0019) |
| Pieces per run | — (sequential on one PR) | Sequential pieces in dependency order on one PR (P, ADR 0030) | 1 to 6 |
| Plan revisions | Up to 3 (P, ADR 0012) | Up to 3, plus 1 automatic format-correction pass (P, ADR 0030) | Up to 3 |
| Session time | — | 30 minutes per pass (`1_800_000` ms; P, ADR 0030) | — |
| Drafting sessions at once | — | Up to 3, outside the local-run concurrency cap; each closes after 15 minutes idle (P, ADR 0014) | — |
| MCP tool calls | — | — | 60 s per call, 1 MiB per result, 4 at once per session, 60 per minute per run (P, ADR 0017) |
| Fix rounds per PR | Up to 2, followed by a final review when a fix was made | Up to 2 per piece, each followed by a local review pass (P, ADR 0030) | Up to 2 |
| Conflict resolution attempts | Up to 3 automatic + owner-guided re-launch | Up to 3 automatic + owner-guided re-launch (P, ADR 0030) | — |
| Workspace retention | — | Cleaned immediately on `completed`, `rejected`, `stopped`; retained 24 hours on `failed` or `needs_attention` (P, ADR 0030) | — |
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
| Factory-managed | The repository grants push access (`canPush`) and `contents: write`, `pull_requests: write`, `issues: read`, `actions: read`, `checks: read`, `statuses: read` (does **not** require `copilotAssignable()`, `issues: write`, or `actions: write`), the owner's Copilot account is authorized and entitled, and local `git` >= 2.38 is available (ADR 0030). When both concurrency slots are busy, additional local turns queue FIFO rather than refusing start | `APP_NOT_INSTALLED`, `WRITE_ACCESS_REQUIRED`, `PERMISSIONS_MISSING`, `GRANT_MISSING`, `GRANT_EXPIRED`, `GRANT_REVOKED`, `COPILOT_REAUTH_REQUIRED`, `COPILOT_ENTITLEMENT_MISSING`, `GIT_UNAVAILABLE`, `ACCESS_LOST` |
| BYOC | A paired runner with an active Copilot grant is online, `engineAvailable === true`, repository push/PR permissions hold, and default loadouts pass `preview()` without blocking problems (including no local stdio MCP tools) | `BYOC_NO_RUNNER`, `BYOC_RUNNER_OFFLINE`, `BYOC_RUNNER_NEEDS_COPILOT`, `BYOC_ENGINE_UNAVAILABLE`, `BYOC_LOADOUT_INVALID`, `BYOC_LOCAL_MCP_UNSUPPORTED`, `RUNNER_UPDATE_REQUIRED`, `FACTORY_UPDATE_REQUIRED`, `GRANT_MISSING`, `GRANT_EXPIRED`, `GRANT_REVOKED`, `ACCESS_LOST`; *busy* (`RUNNER_CAPACITY_FULL`, `ACCOUNT_LIMIT_REACHED`, `RATE_LIMITED`) |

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

## Sources

- ADRs 0007–0011; ADRs 0012–0017 (proposed): [0012](../adr/0012-github-managed-runs-use-one-draft-pr-from-plan-to-review.md) · [0013](../adr/0013-factory-managed-runs-are-single-local-sessions-with-file-tools.md) (superseded by 0027, proposed) · [0014](../adr/0014-work-items-are-drafted-offline-and-published-through-the-connector.md) · [0015](../adr/0015-one-connector-per-platform-and-azure-devops-writes.md) · [0016](../adr/0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md) · [0017](../adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md); ADRs 0018–0027 (proposed, except 0026 accepted): [0018](../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md) · [0019](../adr/0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md) · [0020](../adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md) · [0022](../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md) · [0023](../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md) · [0024](../adr/0024-the-factory-pins-sdk-runtime-and-protocol-versions.md) · [0026](../adr/0026-owner-initiated-in-portal-pull-request-merge.md) · [0027](../adr/0030-factory-managed-local-sdk-orchestrator.md).
- Specs: [runtime contract](../superpowers/specs/2026-11-29-runtime-contract-design.md) · [GitHub-managed runtime](../superpowers/specs/2026-11-29-github-managed-runtime-design.md) · [factory-managed runtime parity](../superpowers/specs/2026-12-10-factory-managed-runtime-parity-design.md) · [factory default agent runtime wiring](../superpowers/specs/2026-12-13-factory-default-agent-runtime-wiring-design.md) · [factory-managed runtime and drafting](../superpowers/specs/2026-11-29-factory-managed-runtime-and-drafting-design.md) · [connectors and Azure DevOps](../superpowers/specs/2026-11-29-connectors-and-azure-devops-design.md) · [plugins and loadouts](../superpowers/specs/2026-11-29-plugins-and-loadouts-design.md) · [factory MCP gateway](../superpowers/specs/2026-11-29-factory-mcp-gateway-design.md) · [run engine](../superpowers/specs/2026-11-29-run-engine-design.md) · [BYOC runs and dispatch](../superpowers/specs/2026-11-29-byoc-runs-and-dispatch-design.md) · [events and live updates](../superpowers/specs/2026-11-29-events-and-live-updates-design.md) · [identity and tokens](../superpowers/specs/2026-11-29-identity-and-tokens-design.md).
- The BYOC runner spec (`docs/superpowers/specs/2026-11-29-byoc-runner-design.md`) for runner capacity, container size, token refresh, the push guard and the handling of repository customizations.
- GitHub Docs and changelog, checked 29 November 2026: [Copilot cloud agent through the API](https://docs.github.com/en/copilot/how-tos/use-copilot-agents/cloud-agent/use-cloud-agent-via-the-api) · [Copilot code review REST API](https://docs.github.com/en/rest/pulls/copilot-code-review) · [Ask Copilot to make changes to any pull request](https://github.blog/changelog/2026-03-24-ask-copilot-to-make-changes-to-any-pull-request/)
