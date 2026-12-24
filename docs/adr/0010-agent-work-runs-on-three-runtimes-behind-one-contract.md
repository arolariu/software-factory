---
status: superseded
date: 2026-12-21
supersedes: ["0001"]
superseded_by: ["0037"]
amends: ["0005 point 4", "0005 point 5"]
amended_by: ["0018", "0030", "0034"]
---

# Agent work runs on one of three runtimes behind one run contract

Software Factory runs agent work on exactly three runtimes. **GitHub-managed**: GitHub's Copilot cloud agent does the work, driven through GitHub's APIs, for repositories hosted on GitHub. **Factory-managed**: a thin Copilot SDK wrapper runs local sessions on the factory host, for small tasks and for drafting work items. **BYOC**: a Rust runner that the owner installs and pairs runs swarms of local Copilot sessions on its own computer. All three sit behind one runtime contract, so a run looks the same to the portal, the API, the data model and the event stream whichever runtime does the work. Only BYOC sessions receive the owner's skills, plugins and MCP tools.

## Context

- ADR 0001 (proposed, PR #17) offered two "work modes" for GitHub and always ran the planner and the reviewer as Copilot cloud sessions that the factory creates through the SDK. PR #22 built it and found that the SDK refuses those sessions ("Cannot specify sessionId when creating a remote session in the cloud", reproduced on SDK 1.0.34 and 2.0.2-preview.5), so every run fails at its first step.
- The BYOC design (ADRs 0007–0009, proposed) added a third mode, kept factory-managed as cloud sessions and made Azure DevOps a non-goal, while the glossary said BYOC "works for any git repository".
- ADR 0005 (proposed) says the factory coordinates and GitHub executes (point 4) and keeps Azure DevOps out (point 5). ADR 0006 (proposed) sends skills and MCP servers to agents only through BYOC runners.
- `main` (d690a20) has a task `runtime` enum of `github_cloud | ado_worktree`, a development-only trial launch, and no way to execute work for Azure DevOps.
- On 29 November 2026 the owner settled the model: three runtimes; factory-managed means local sessions on the factory host, a simple path for small tasks; Azure DevOps works on factory-managed for basic tasks and on BYOC as the recommended path; skills, plugins and MCP are BYOC-only; drafting runs on factory-managed.

## Decision

### The three runtimes

1. **GitHub-managed** (`github-managed`). The agent is GitHub's Copilot cloud agent on GitHub-hosted compute. The factory starts and steers it with GitHub's REST API, GraphQL API or the `gh` CLI (assigning issues to Copilot, agent tasks, `@copilot` mentions on the run's pull request, Copilot code review) and mirrors task and pull-request state into its SQLite store. It is available only for repositories hosted on GitHub.
   - Plan: Copilot opens a draft pull request whose first commit holds the plan (specs, ADRs, diagrams). The owner approves the plan or asks for changes.
   - Implement: after approval, `@copilot` continues on the same pull request.
   - Review: the factory asks Copilot to review the pull request with the run's review topics.
   - The factory injects no skills, plugins or MCP servers. GitHub applies what the repository itself configures.

   ADR 0012 (planned) records the details.
2. **Factory-managed** (`factory-managed`). A thin wrapper around the Node Copilot SDK runs **local sessions** on the factory host: the agent loop runs in a Copilot runtime process that the factory starts, and model calls go to GitHub's Copilot API under the owner's Copilot grant. It serves GitHub and Azure DevOps repositories, for small tasks only, and it is not the recommended way to do repository work (ADR 0013, planned). It is also the only engine for drafting work items, where sessions are offline: they read from and write to no repository (ADR 0014, planned). *(Proposed amendment — [ADR 0030](0030-factory-managed-local-sdk-orchestrator.md): expands Factory-managed to a full multi-phase local SDK orchestrator—planning, approval, sequential piece implementation, local review and fix rounds, visual evidence, and conflict resolution—with workspace shell tools on one branch and one draft PR, while keeping BYOC-only customizations and factory-owned git pushes.)*
3. **BYOC** (`byoc`). A runner is a separate Rust product (ADR 0007) that the owner installs on a computer and pairs with the factory (ADR 0008). It takes leases from the factory and runs local Copilot sessions on that computer, one container per session and several sessions per run: a swarm of planner, implementers and reviewer. It serves GitHub and Azure DevOps repositories and is the recommended runtime for Azure DevOps. It is the only runtime that receives the owner's customizations: the runner pulls plugins and skills from the factory into each session's Copilot home (`.copilot/`), and sessions call MCP tools through the factory's MCP gateway, which calls the configured server on their behalf (ADRs 0016 and 0017, planned).

### One contract

4. Every runtime is an adapter behind one runtime contract. The run engine, the portal, the API, the event log and the data model MUST NOT branch on a runtime's name; they MAY branch only on its declared capabilities.
5. The contract has four parts:
   - **Capabilities**: a static declaration of what the runtime can do (table below). The portal shows or hides controls from capabilities.
   - **Availability**: `probe(repository)` answers `available`, `busy` (it can start later and the run waits) or `unavailable` with a reason code and a fix. Probes test real preconditions only (signed in, grants and permissions, the repository's platform, a paired runner online, quota), never a switch (ADR 0011).
   - **Lifecycle**: start, steer, answer, cancel and reconcile. Each MUST be idempotent on the run's id, so the factory can replay it after a restart (ADR 0018, planned).
   - **Events**: each adapter turns what it observes (SDK session events, runner-link messages, GitHub agent-task and pull-request state) into the factory's normalized run events, written to the event log before anyone is notified (ADR 0020, planned).
6. A run is bound to one runtime when it starts and never moves. If its runtime fails, the run fails or waits with a reason, and the owner can start a new run on another runtime. The factory MUST NOT fall back to another runtime by itself.
7. The owner picks the runtime when starting a run. The portal pre-selects one:
   - on a GitHub repository: GitHub-managed if available, else BYOC if available, else factory-managed;
   - on an Azure DevOps repository: BYOC if available, else factory-managed, with a note that BYOC is the recommended runtime for Azure DevOps.
8. Skills, plugins and MCP servers reach only BYOC sessions. Factory-managed sessions, including drafting, and GitHub-managed work get none of them from the factory.
9. The Copilot SDK is the factory's LLM API: the Node SDK for factory-managed sessions on the factory host, and the Rust SDK inside the runner (versions: ADR 0024, planned). The GitHub-managed runtime doesn't call the SDK; it drives GitHub's own agent through GitHub's APIs.
10. Vocabulary: *runtime* replaces *work mode*; a *run* is one attempt to resolve one work item on one runtime; a *swarm* is the set of sessions a BYOC run uses. The `workMode` field in PR #22's API and schema becomes `runtime` when the run model is re-cut (ADR 0018).

### Capabilities at a glance

| Capability | GitHub-managed | Factory-managed | BYOC |
|---|---|---|---|
| Platforms | GitHub | GitHub (Phase 1); Azure DevOps / other Git hosts via platform-neutral ports ([ADR 0030](0030-factory-managed-local-sdk-orchestrator.md), proposed) | GitHub, Azure DevOps |
| Where the agent loop runs | GitHub-hosted compute | Factory host | Runner host, one container per session |
| Plan phase | Draft PR holding the plan | Local planner session writing `plan.md` & `adr.md` on one draft PR ([ADR 0030](0030-factory-managed-local-sdk-orchestrator.md), proposed; was No in ADR 0013) | Planner session and plan revisions |
| Review phase | Copilot code review | Local reviewer session per piece + up to 2 fix rounds ([ADR 0030](0030-factory-managed-local-sdk-orchestrator.md), proposed; was No in ADR 0013) | Reviewer sessions |
| Sessions per run | One Copilot task at a time | One active local SDK session per run (up to 2 concurrent per instance; [ADR 0030](0030-factory-managed-local-sdk-orchestrator.md), proposed) | Several (default: up to 3 at once) |
| Owner skills, plugins, MCP from the factory | No | No (owner-uploaded customizations remain BYOC-only; each run turn loads only its factory-bundled core phase Open Plugin read-only, [ADR 0030](0030-factory-managed-local-sdk-orchestrator.md)) | Yes (plus factory-bundled core phase Open Plugins under `/loadout/plugins/`) |
| Builds and tests | Yes, in GitHub's agent environment | Yes, via workspace shell tools on the factory host ([ADR 0030](0030-factory-managed-local-sdk-orchestrator.md), proposed; accepted risk AR7) | Yes, in the session container |
| Pushes | Copilot | The factory (preserved by ADR 0030) | The runner, to the session branch only |
| Pull requests per run | One | One | One per piece |
| Drafts work items | No | Yes, the only one | No |

The full matrix, with limits, credentials, probes and the selection flow, is in the [runtime capability matrix](../architecture/runtime-capability-matrix.md).

### Contract sketch

Illustrative only. The runtime contract spec (Wave 2) fixes names and shapes; this ADR fixes the parts.

```ts
type RuntimeKind = "github-managed" | "factory-managed" | "byoc";
type Platform = "github" | "azure-devops";

interface RuntimeCapabilities {
  kind: RuntimeKind;
  platforms: readonly Platform[];
  phases: { plan: boolean; implement: true; review: boolean };
  sessionsPerRun: { default: number; max: number };
  customizations: boolean;            // skills, plugins and MCP from the factory
  runsBuildsAndTests: boolean;
  talksToAgent: boolean;              // steer, and answer the agent's questions
  pushedBy: "copilot" | "factory" | "runner";
  pullRequestsPerRun: "one" | "one-per-piece";
}

type Availability =
  | { state: "available" }
  | { state: "busy"; reason: string }
  | { state: "unavailable"; reason: string; fix: string };

interface RuntimeAdapter {
  capabilities(): RuntimeCapabilities;
  probe(repository: RepositoryRef): Promise<Availability>;
  start(run: RunStart): Promise<void>;                        // idempotent on run.id
  steer(run: RunId, message: string): Promise<void>;
  answer(run: RunId, question: QuestionId, text: string): Promise<void>;
  cancel(run: RunId): Promise<void>;
  reconcile(run: RunId): Promise<void>;                       // re-read upstream truth after a restart
}
```

## Considered options

- **Two runtimes, GitHub-managed and BYOC.** Rejected: drafting needs an engine on the factory host, and small tasks and Azure DevOps without a runner need a path.
- **Factory-managed as Copilot cloud sessions created through the SDK (ADR 0001).** Rejected: the SDK refuses factory-created cloud sessions (PR #22), and the result would duplicate GitHub-managed.
- **BYOC only.** Rejected: GitHub-hosted repositories already have GitHub's agent, and requiring a runner install raises the cost of the first run.
- **A run model per runtime.** Rejected: the portal (#20), the API, the event log and the data model would fork three ways.
- **Automatic fallback between runtimes.** Rejected: another runtime changes cost, permissions, customizations and where code runs, so the owner chooses.
- **Customizations on every runtime.** Not chosen. GitHub-managed work already takes the repository's own customizations from GitHub, and factory-managed sessions run on the host that holds the vault, so they keep a small, fixed tool set (ADR 0013). GitHub's cloud agent can be given plugins through repository settings, so this is a product choice, not a platform limit.

## Consequences

- **Good:** one run page, one API and one event stream for all three runtimes. A new runtime is a new adapter plus the shared contract tests.
- **Good:** Azure DevOps gets a way to execute work: factory-managed for basic tasks, BYOC as the recommended path.
- **Good:** the SDK blocker from PR #22 leaves the critical path. GitHub-managed uses GitHub's APIs, and the SDK is used only for local sessions. A spike MUST still show that local sessions work with SDK 1.0.34 inside the factory's container image before ADR 0013 is accepted.
- **Cost:** three adapters to build and test against the same contract tests, and capability declarations that have to stay honest.
- **Cost:** GitHub-managed planning and review are only as good as Copilot's draft pull request and Copilot code review. The factory steers them only through the prompt, the pull-request conversation and the instructions the pull request carries.
- **Cost:** drafting gets no skills, plugins or MCP tools (rule 8).
- **ADR 0001** is superseded. Its limits (1 to 6 pieces, up to 3 at once, up to 2 review rounds, up to 3 plan revisions) carry over as BYOC defaults (ADR 0019). Its rule that the factory approves held workflow runs as the requester does not carry over automatically; ADR 0012 decides it for GitHub-managed.
- **ADR 0005** points 4 and 5 are overridden now, and its amendment (Wave 3) rewrites them. Its "never falling back between work modes" survives as rule 6.
- **ADR 0006**'s rule that customizations reach agents only through BYOC runners stands. ADRs 0016 and 0017 replace its delivery details: plugins, and MCP servers that run outside the session container.
- **Follow-ups:** ADRs 0012–0019 and 0024; the runtime contract spec; diagrams S4–S9 and L1–L5.

## Amendments

- 2026-12-21: [ADR 0037](0037-two-execution-runtimes.md) supersedes this record.

Proposed with Wave 3; each takes effect when the ADR it cites is accepted.

- 2026-11-29, proposed with [ADR 0018](0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md): Rule 5's lifecycle gains two owner operations: `decidePlan`, which approves, requests changes to or rejects a plan revision on runtimes with a plan phase, and `retry`, which names its target (`plan`, `piece`, `review`, `session` or `recheck`); `cancel` stays the adapter's name for the owner's Stop. `advance`, the run engine's internal tick, at most one in flight per run, joins the contract on the engine's side and is never an owner operation.
- 2026-11-29, proposed with [ADR 0018](0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md): Rule 5's "idempotent on the run's id" becomes idempotent on the run's id and the owner's request id: `(run_id, request_id)` is unique, a repeat returns the stored receipt, and the same id with another body answers `409 REQUEST_ID_REUSED`. `reconcile` and `advance`, which the engine calls on its own, carry no request id: they read and settle, so repeating them is safe.
- 2026-12-10, proposed with [ADR 0030](0030-factory-managed-local-sdk-orchestrator.md): Rule 2 and the capability table expand Factory-managed from single file-tool-only sessions (ADR 0013) to a full multi-phase local Copilot SDK orchestrator (`planning`, `awaiting_approval`, sequential piece `working` with local review and up to 2 fix rounds, visual evidence, `resolving_conflicts`, `ready_for_review`) with workspace shell tools on the factory host, while preserving the three-runtime contract, no automatic fallback, BYOC-only customizations (rule 8), and factory-owned git pushes.
- 2026-12-13, proposed with [ADR 0030](0030-factory-managed-local-sdk-orchestrator.md) (Phase 2): Clarifies rule 8 by distinguishing **factory-bundled core phase Open Plugin packages** (`factory-planner`, `factory-implementer`, `factory-reviewer`, `factory-merger`, shipping in `dist/agents/`) from **owner-uploaded/custom skills, plugins, and MCP tools**. The four bundled phase packages are part of the core run contract and load read-only on both `factory-managed` (one phase package per turn) and `BYOC` (`/loadout/plugins/factory-<role>` with `/loadout` containment and uniform workspace + shell access across all four roles `planner`, `implementer`, `reviewer`, `merger`). Owner-uploaded skills, plugins, and MCP servers remain strictly `BYOC`-only; drafting sessions and GitHub-managed runs receive neither.

## References

- [Runtime capability matrix](../architecture/runtime-capability-matrix.md) · [C1 System context](../architecture/diagrams/c1-system-context.md) · [C2 Containers](../architecture/diagrams/c2-containers.md)
- [ADR 0001](0001-github-runs-github-managed-or-factory-managed.md) · [ADR 0005](0005-how-the-parts-connect.md) · [ADR 0006](0006-skills-and-mcp-servers-reach-agents-through-byoc-runners.md) · [ADR 0007](0007-byoc-sessions-run-in-containers-on-a-rust-runner.md) · [ADR 0008](0008-runners-reach-the-factory-over-one-iroh-link.md) · [ADR 0011](0011-one-owner-per-factory-and-every-capability-on.md)
- GitHub Docs, checked 29 November 2026: [Copilot cloud agent through the API](https://docs.github.com/en/copilot/how-tos/use-copilot-agents/cloud-agent/use-cloud-agent-via-the-api) · [Copilot code review REST API](https://docs.github.com/en/rest/pulls/copilot-code-review) · [Plugin directories in the Copilot SDK](https://docs.github.com/en/copilot/how-tos/copilot-sdk/features/plugin-directories)
