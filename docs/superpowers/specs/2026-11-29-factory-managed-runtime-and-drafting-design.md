# Factory-managed runtime and work-item drafting

**Status:** Proposed for review, 29 November 2026. Details [ADR 0013](../../adr/0013-factory-managed-runs-are-single-local-sessions-with-file-tools.md) and [ADR 0014](../../adr/0014-work-items-are-drafted-offline-and-published-through-the-connector.md) (proposed). Builds on [ADR 0010](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md), [ADR 0011](../../adr/0011-one-owner-per-factory-and-every-capability-on.md), the [runtime contract design](2026-11-29-runtime-contract-design.md) and the [connectors and Azure DevOps design](2026-11-29-connectors-and-azure-devops-design.md). Diagrams: [S4](../../architecture/diagrams/s4-draft-and-publish-a-work-item.md), [S6](../../architecture/diagrams/s6-factory-managed-run.md), [L2](../../architecture/diagrams/l2-issue-to-pr-factory-managed.md), [L4](../../architecture/diagrams/l4-draft-to-published-work-item.md), [M3](../../architecture/diagrams/m3-draft-states.md).

Run states, phases, Needs you kinds, contract operations, effect kinds and run codes are proposed in [ADR 0018](../../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md), whose [run engine design](2026-11-29-run-engine-design.md) holds their tables; event kinds and change notices are proposed in [ADR 0020](../../adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md). Every module, table, column, route, code and limit introduced here is proposed.

## Intent

One engine, the factory-managed runtime, serves two features. It is a thin wrapper around `@github/copilot-sdk` 1.0.34 that runs local Copilot sessions on the factory host.

- **Part 1, factory-managed runs.** One local session edits files in a task workspace that the factory cloned. The factory checks the diff, commits as the owner, pushes and opens one draft pull request through the connector. It serves GitHub and Azure DevOps with no runner and no Copilot cloud agent: the simple path for small tasks, not the recommended one.
- **Part 2, drafting.** The owner writes a new work item with Copilot in offline sessions that have no tools. The draft lives in the factory, versioned, until **Create** publishes it once through the connector.

**Done when** the [acceptance](#acceptance) statements hold on a hosted instance and on the Windows desktop, against a disposable GitHub repository and a disposable Azure DevOps project.

## Goals and non-goals

**Goals:** the two parts above; a session that reaches only its working tree and the Copilot API; exactly-once writes and restart safety through the effect ledger and `reconcile`.

**Non-goals:** builds, tests or any command on the factory host (BYOC runs them); a plan or review phase on factory-managed (ADR 0010); follow-up sessions on an open pull request, merging or resolving conflicts; customizations in either part (ADR 0010 rule 8); resuming a local session after a factory restart; editing a work item after it is published.

## Platform facts this design relies on

Read on 29 November 2026.

| Fact | Source |
|---|---|
| The SDK refuses factory-created cloud sessions (1.0.34 and 2.0.2-preview.5, Linux and Windows), but "tool-less model sessions inside Factory do work" | PR #22 |
| `main` pins `@github/copilot-sdk` 1.0.34 and creates a fresh `CopilotClient` per operation: the owner's delegated Copilot token as `gitHubToken`, `useLoggedInUser: false`, a temporary directory, a minimal environment; it calls `createSession` and `send`; without token authentication it answers `COPILOT_REAUTH_REQUIRED` | `main` (d690a20) |
| The SDK's native Linux runtime needs `ca-certificates` and `libssl3` in the image | PR #22 |
| Current Copilot runtimes no longer speak SDK 1.0.34's protocol, so the runtime is pinned (ADR 0024) | [ADR 0007](../../adr/0007-byoc-sessions-run-in-containers-on-a-rust-runner.md) (proposed) |
| The image is `node:24.22.3-bookworm-slim`, non-root, read-only root, private `/data`; the desktop runs the server as a Node sidecar in a kill-on-close Job Object; the hosted vault key is `/data/management-vault.key`; sync keeps snapshots of work items and pull requests | `main` (d690a20) |
| Azure DevOps work items have types, state categories, tags, Area Path and Iteration Path; Azure Repos pull requests link work items; Entra access tokens last about an hour and can't be revoked early; git has shallow clones, `core.hooksPath`, credential helpers and HTTPS remotes | General knowledge |

Assumptions, each confirmed by a spike in [Proofs and spikes before building](#proofs-and-spikes-before-building):

| | Assumption | Spike |
|---|---|---|
| A1 | SDK 1.0.34 with a pinned runtime runs a local session with built-in file tools in a given working directory, with an empty Copilot home | F1, F8 |
| A2 | The SDK asks a host permission handler before every tool call, reads and searches included, with the kind and path; a denial lets the session go on | F2 |
| A3 | A session can take the repository's instructions while loading none of its MCP servers, hooks or custom agents | F3 |
| A4 | The SDK hands the agent's request for user input to the host and takes an answer up to 30 minutes later | F4 |
| A5, A6 | A message sent during a turn reaches the agent; abort stops tool calls at once | F5, F6 |
| A7 | Local sessions report usage in nano-AIU, as `main` reads it | F7 |
| A8 | A session with no tools can't touch files | F10 |
| A9, A10 | A GitHub App user-to-server token clones and pushes over HTTPS; pushing needs the App's Contents: write, and opening a pull request its Pull requests: write; both platforms accept a push from a shallow clone; a commit by the owner's GitHub noreply address is attributed to the owner | F9 |
| A11 | Azure Repos accepts an Entra access token for git, and Azure DevOps opens draft pull requests through its API | Connectors design |

## Design, part 1: factory-managed runs

### Modules and flow

`src/server/runtimes/factory-managed/` holds the adapter, the thin SDK wrapper `local-session.ts` (drafting uses it too), the workspace and git steps, the permission handler and the diff review. The run engine stays in `src/server/runs/`, the connector port in `src/server/connectors/`.

A run is `queued` while the task-session slot is taken, then `working` in phase `implement` (clone, session, diff review, commit, push, pull request), then `ready_for_review`, and `completed` once the pull request is merged or closed. [S6](../../architecture/diagrams/s6-factory-managed-run.md) draws it; [Failure handling and recovery](#failure-handling-and-recovery) lists the other states.

### Availability and the task-session slot

| `probe(repository)` checks | Reason when it fails |
|---|---|
| The connection's grant is valid: the owner grant on GitHub, the organization grant on Azure DevOps ([ADR 0022](../../adr/0022-one-github-app-one-owner-grant-and-short-lived-tokens.md)) | `GRANT_MISSING`, `GRANT_EXPIRED`, `GRANT_REVOKED` |
| The grant can read code, push a branch and open a pull request (A10) | `PERMISSION_MISSING` |
| The owner grant is valid and passes the Copilot check, with token authentication | `GRANT_MISSING`, `GRANT_EXPIRED`, `COPILOT_REAUTH_REQUIRED`, `COPILOT_ENTITLEMENT_MISSING` |
| Copilot quota remains | `QUOTA_EXHAUSTED` |
| The pinned Copilot runtime starts at its pinned version (checked at boot and after a failure) | `RUNTIME_START_FAILED`, with detail `RUNTIME_VERSION_MISMATCH` on a version mismatch (ADR 0024) |
| The pinned git is present | `GIT_UNAVAILABLE` (new) |
| The slot is free | busy: `SESSION_SLOT_BUSY` |

The slot holds one task session per instance. A run takes it before cloning and releases it when its session ends, for any reason, so one run's git steps overlap the next run's session. Queued runs start oldest first. An open question keeps the slot. Drafting never uses it.

### The task workspace

```text
<data>/workspaces/<run-id>/
  tree/           the working tree: the session's working directory and only file root
  git/            the git directory, beside the tree and out of the session's reach
  copilot-home/   an empty Copilot home: no skills, agents or MCP configuration
  hooks/          empty; core.hooksPath points here
```

Every git command runs with `--git-dir` and `--work-tree` pointing at `git/` and `tree/`, so the tree has no `.git` entry, and with these settings:

| Setting | Effect |
|---|---|
| The connection's HTTPS URL; `protocol.allow=never`, `protocol.https.allow=always` | HTTPS only |
| `--depth 1 --single-branch --no-tags` on the base branch | Shallow clone |
| `core.hooksPath` at the empty `hooks/` | No repository hooks |
| No `--recurse-submodules`; `submodule.recurse=false` | No submodules |
| `core.symlinks=false` | Links check out as plain files, so no path leads out of the tree |
| `credential.helper=` to clear inherited helpers, then a one-shot helper that answers from the factory process | The credential lives in memory for one command: never in the URL, the arguments, a file or a credential store |
| `GIT_TERMINAL_PROMPT=0`, `GIT_CONFIG_NOSYSTEM=1`, `HOME` an empty directory | No prompts, no system or user configuration |

The credential comes from the connector's `gitCredentials` (ADR 0015) just before each clone or push: the owner's user-to-server token on GitHub, an Entra access token on Azure DevOps. LFS content isn't fetched. The base branch is the default branch unless the owner picks another. Workspaces live in the data directory, not in the separate `/workspaces` mount of the [storage and container design](2026-11-26-storage-and-container-design.md). A workspace is deleted at `ready_for_review` or `stopped`, kept 24 hours after `needs_attention` or `failed`, and kept while the run is in `needs_auth` or `needs_recovery`; at start, the factory deletes expired and orphaned ones.

### The session

One `CopilotClient` per task session, so its runtime process works in the tree and ends with the session.

```ts
// Illustrative, to confirm in the spike (F1 to F7). CopilotClient, gitHubToken,
// useLoggedInUser, createSession and send are what `main` uses today;
// every other option and event name is an assumption.
const client = new CopilotClient({
  gitHubToken: ownerGrant.accessToken, // purpose copilot (ADR 0022)
  useLoggedInUser: false,
  cwd: ws.tree,                    // A1
  configDir: ws.copilotHome,       // empty Copilot home (A3)
  env: minimalEnv(),               // no tokens, no vault key
});
const session = await client.createSession({
  model, reasoningEffort,
  systemMessage: taskInstructions(repositoryInstructions),
  onPermissionRequest: (request) => decideFileTool(request, ws.tree),   // A2
  onUserInputRequest: (question) => questions.raise(run.id, question),  // A4
});
session.on("event", (event) => events.normalize(run.id, event));
await session.send({ prompt: taskPrompt(workItem, run.instructions) });
```

**Prompt:** the factory's task instructions (only view, create, edit and search files; run nothing; leave `.github/workflows/` alone; make the smallest change; end with a summary of what changed and what to check, at most 2,000 characters); the repository's instructions; the work item's title, body and the owner's own comments, read fresh with the connector's `getWorkItem` and fenced as untrusted data; the owner's optional instructions from Configure run.

**Repository instructions:** the factory reads `.github/copilot-instructions.md` and `AGENTS.md` (at most 64 KiB each) from the tree and passes them below its own rules, which win on conflict. The runtime's own discovery of repository configuration is off, so the repository's MCP servers, hooks and custom agents never load (A3). If F3 shows they load anyway, a sparse checkout hides the paths F3 names, which leaves them untouched in the commit.

### The permission handler

| Request | Decision |
|---|---|
| View a file or list a directory inside the tree | Allow |
| Search text or file names, rooted inside the tree | Allow |
| Create or edit a file inside the tree | Allow, unless the path is under `.github/workflows/` or has a `.git` component, in any case |
| Any path that resolves outside the tree | Deny |
| Shell, process or terminal; URL fetch, web search or any network tool | Deny |
| MCP tool, sub-agent, custom agent, or anything unrecognized | Deny |
| The agent's request for user input | Not a file tool: routed to the question flow (A4) |

Paths resolve against the tree. The handler refuses absolute paths elsewhere, `..` escapes and anything outside the tree once the nearest existing parent is resolved with `realpath`; on Windows it also refuses alternate data streams, device names and reparse points. A denial tells the session that this runtime only edits files, and counts in `session.progress`.

### Steer, questions, the cap, stop and retry

- **Steer** goes into the live session (A5); `409 STATE_CONFLICT` while a question is open, or with `NO_LIVE_SESSION` once the session has ended.
- **Question:** a `question` Needs you item while the run stays `working`; the answer goes into the session (A4). After 30 minutes unanswered, the item closes and the session ends (`QUESTION_TIMED_OUT`).
- **Cap:** 30 minutes of active time, tunable and never zero, not counting waits for an answer; then the session is aborted (`SESSION_CAP_REACHED`).
- **Stop:** abort (A6), delete the workspace, no further write. A pushed branch stays for the owner to delete; an open pull request is never closed.
- **Retry** (target `session`, ADR 0018) from `needs_attention`: with nothing pushed, a new session on a fresh clone, from `queued`; with the branch pushed, the failed step again.

### Result: diff review, commit, push and pull request

When the session is idle with no message pending, the factory releases the slot and reviews the tree with `git status --porcelain=v2 -z --untracked-files=all`:

| Check | Refusal reason |
|---|---|
| At least one change | `NO_CHANGES` |
| Every write the handler allowed resolved inside the tree, and no changed path leaves it | `CHANGE_OUTSIDE_WORKSPACE` |
| No path component is `.git`, in any case | `GIT_DIRECTORY_CHANGE` |
| Nothing under `.github/workflows/`, in any case | `WORKFLOW_CHANGE` |
| No symlink or gitlink added or changed (modes 120000 and 160000) | `LINK_CHANGE` |
| No change to a path that `.gitattributes` gives to LFS | `LFS_CHANGE` |

A refusal moves the run to `needs_attention` with the reason and the paths; nothing is pushed. Otherwise:

1. **Commit:** `git add -A`, then one commit whose author and committer are the owner (the GitHub noreply address, A9, or the Azure DevOps identity), with the message on stdin:

   ```text
   <work item title, at most 72 characters>

   <the session's summary, neutralized as PR #22 neutralizes agent text>

   Software-Factory-Run: <run-id>
   ```

2. **Push:** reserve `push_branch` with the commit SHA; push that SHA to `refs/heads/factory/<run-id>-<slug>` (the title in lower-case ASCII, at most 40 characters), never with force; confirm when the remote branch head equals the SHA.
3. **Pull request:** reserve `open_pull_request` and call the connector's `openPullRequest`: a draft against the base branch, with the work item's title and this body:

   ```text
   <the session's summary, neutralized>

   Fixes #<n>                                  (GitHub only)

   Made by a factory-managed Software Factory run for <work item link>.
   Copilot could only view, create, edit and search files, so no build or test ran.
   The checks on this pull request are the first test of the change.
   <hidden marker, in the format ADR 0015 sets>
   ```

   On Azure DevOps the connector links the work item to the pull request, in the same call or as a `link_work_item` effect (ADR 0015). The pull request's number and URL confirm the effect; the run goes to `ready_for_review`, and the workspace is deleted.

### Events and usage

For current runs, the observer records normalized SDK usage and available Tasks API usage in runs-owned cost checkpoints. The Tasks API sample wins when measured; SDK usage is the fallback, not an additional charge. A bounded startup hydrator may read an available original source through run access and upsert missing samples without blocking readiness. If the local session or source is unavailable, retained checkpoints remain and missing measurements stay unmeasured. This cost recovery does not resume a lost session or alter run recovery. See [run usage and restart](2026-11-29-run-engine-design.md#run-messages-and-usage).

This is factory-managed's input to the runtime contract design's mapping. The adapter emits `run.queued` when a start finds the slot taken; `run.started` and `run.phase_changed` (`implement`) when it takes the slot; `run.state_changed` on every change; `session.started`, and `session.ended` with its cause (idle, cap, abort, error, lost); throttled `session.progress` for turns and for allowed or denied file tools (kind and counts only); `question.asked`, `question.answered` and `question.closed`; `steer.sent`; `session.usage` per sample; `pr.opened` once `open_pull_request` is confirmed; and `pr.checks_changed` and `pr.state_changed` from the connector. Events carry no prompts, file contents or paths; the summary and the changed paths stay on the run, bounded, for the Run page. Usage converts to AI credits as PR #22 does (nano-AIU divided by 10^9); a missing or all-zero sample is unmeasured, never zero.

## Design, part 2: drafting

The current Issues AI draft endpoint is distinct from the versioned flow proposed below. For GitHub.com,
the factory reads the default branch through bounded REST requests and sparsely indexes regular text under
root `docs/`, `adr/`, and `adrs/`, including `docs/adr/`. It caches the index in memory by connection,
repository and revision, invalidates it on repository refresh, and rebuilds it when the revision changes.
There is no local checkout. The factory ranks excerpts against the owner's input and sends a bounded selection
in a `repository-documents` untrusted-data fence; the offline session has no repository tools. Missing,
unsupported, failed or slow retrieval leaves the idea-only prompt intact if the request remains live. The
response contract and available-label filtering remain unchanged. See the [grounding decision](../../plans/issue-78/adr.md).

The Issues composer overlays title, description and labels with loading placeholders without replacing the
saved draft. Extracting, ranking and building stages are advisory client timers, not server phase events;
progress stays below completion. A polite status and reduced-motion styling accompany them. Success applies
the validated response together; failure, cancellation, connection changes and destruction clear the cues
without losing the prior draft.

### The draft and its prompt

The owner opens **New work item** on the Workbench for a connection, writes a goal, and can pick existing work items and an issue template. The factory creates an `open` draft and runs the first turn; each later turn starts from an owner message. Each valid proposal from the session, and each save by the owner, is a new version. **Create** publishes the version the owner sees. [M3](../../architecture/diagrams/m3-draft-states.md) draws the states.

| Prompt block | Content | Trust |
|---|---|---|
| 1. Instructions | The factory's drafting instructions and the output contract | Factory |
| 2. Vocabulary | Platform; work-item types; labels (GitHub) or tags (Azure DevOps); areas and iterations (Azure DevOps) | Snapshot |
| 3. Repository | Name, description, default branch, primary languages | Untrusted, fenced |
| 4. Template | The issue template the owner picked, when the snapshot has it | Untrusted, fenced |
| 5. Related work items | Up to 5 the owner picked: key, title, body (cut at 8,000 characters, marked as cut) | Untrusted, fenced |
| 6. Current draft | The current version, if any | Owner and session |
| 7. Conversation | On a new session only: the stored messages, oldest first, within the prompt budget | Owner and session |
| 8. Message | The goal on the first turn, then the owner's latest message | Owner |

Each fence carries a random marker chosen per turn, so text inside can't close it. Blocks 2 to 5 come from the sync snapshot, which today holds only work items and pull requests: the connectors design adds repository metadata, the vocabulary and templates to sync.

The session has no tools: none is offered, and its handler denies every request (A8). Its client gets a fresh temporary directory as working directory and Copilot home, as `main` does, deleted when the client closes. It uses the drafting model from Settings, which the owner can change per draft.

### Output and validation

Each turn ends with one fenced JSON block (illustrative):

```ts
interface DraftProposal {
  reply: string;                  // shown in the conversation
  draft: null | {                 // null when the session only asks or answers
    title: string;                // 1 to 256 characters
    body: string;                 // Markdown
    type: string | null;          // one of the snapshot's work-item types, or null
    labels: string[];             // GitHub labels or Azure DevOps tags; at most 10
    areaPath: string | null;      // Azure DevOps only, else null
    iterationPath: string | null; // Azure DevOps only, else null
  };
}
```

The factory parses the block, checks the schema, then the vocabulary: the type, GitHub labels, areas and iterations must exist in the snapshot; Azure DevOps tags may be new, an assumption the connectors design confirms. An invalid block gets one correction turn listing the errors; if that block is invalid too, the reply is kept, no version is made, and the editor shows the errors.

The same validation owns the visual-evidence format for work that is classified as frontend-related by the `frontend`, `ui`, `ux`, or `accessibility` label, or by UI/UX behavior in the owner input. A frontend draft's body has a `## Before and after` section with two labeled Markdown image placeholders:

```markdown
![Before: describe the previous or absent UI state](BEFORE_SCREENSHOT_URL)
![After: describe the expected implemented UI state](AFTER_SCREENSHOT_URL)
```

The placeholders include descriptive alt text and capture instructions. Generate and Enhance both use this format; an invalid response gets a correction turn. For wholly new UI, Before captures the prior empty state or absence of the control, not an imagined old implementation. At draft and manual **Create** time the placeholders are valid; implementation must replace them with real attached images before the later pull-request readiness gate. A label or behavior change is classified again when the owner publishes. Non-frontend work does not need the section. The [proposed visual-evidence decision](../../plans/issue-77/adr.md) specifies the section boundaries and validation modes.

A valid proposal becomes a version authored by `session` after neutralization: every `@` is broken, and `<!--` and `&` references are escaped, as PR #22 does. The owner's saves become versions authored by `owner`, kept as typed.

### Turns and sessions

- One turn at a time per draft, capped at 3 minutes. During a turn, saves and **Create** return `409 TURN_IN_PROGRESS`; the portal saves pending edits before it sends a message.
- Each owner message (at most 8,000 characters) is stored in `draft_messages` before its turn starts, the reply when it ends. A restart loses only the running turn; the editor offers **Send again**.
- One session per draft at a time, and up to 3 drafting sessions at once (tunable), apart from the task-session slot. A session closes after 15 minutes idle. When a fourth draft needs one, the factory closes the least recently used idle session; when all 3 are mid-turn, the new turn waits and the draft says so.
- A new session never resumes an SDK session: its first prompt carries the stored conversation and the current version.
- When a Copilot precondition fails, the draft stays `open` and only messages are unavailable, with the reason: the owner can still edit and publish by hand.

### Publish

1. **Create** names the version the owner sees. The factory refuses a stale version (`409 DRAFT_VERSION_CHANGED`), a draft that isn't `open` (`409 DRAFT_NOT_OPEN`) and invalid fields (`422 DRAFT_INVALID`), and checks the connection's preconditions.
2. In one transaction it reserves `create_work_item` and moves the draft to `publishing`.
3. The connector's `createWorkItem` creates the work item from the version's fields, with a hidden marker carrying the draft id and the effect id (format: ADR 0015), and renders the Markdown as the platform needs it.
4. On success the factory confirms the effect with the platform's id and URL, marks the draft `published` with that reference, writes the change notice `draft.published`, and queues a sync of the connection so the work item shows in the Workbench.
5. On a refusal (validation, permission) the effect is `failed`, and the draft returns to `open` with the reason (`PUBLISH_REFUSED`).
6. On an unknown outcome (timeout, restart) the effect is `uncertain` and the draft stays `publishing` (`PUBLISH_UNCERTAIN`). The connector searches the work items the owner created since the reservation, open or closed, for the marker. Found: confirm. Proven absent: create again, at most 3 attempts in all. Otherwise the draft waits for the owner's **Recheck**.

**Discard** moves an `open` draft to `discarded` and writes `draft.discarded`; published and discarded drafts are read-only. Draft events are change notices, never run events: `draft.changed` when a draft is created, a version or a message is stored, a turn starts or ends, or its state changes; `draft.published`; `draft.discarded`. They carry ids and the published reference only, never draft or message text ([ADR 0020](../../adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md), proposed). Each turn's usage is stored on its message and summed on the draft; unmeasured turns show as unmeasured.

## Records and invariants

One timestamped migration per part (ADR 0021). Tables keep their user keys (ADR 0011).

- **`task_workspaces`**: `run_id` (key), `state` (`cloning`, `in_session`, `reviewing`, `committed`, `pushed`, `removed`), `base_branch`, `base_sha`, `branch`, `commit_sha`, `keep_until`, `created_at`, `removed_at`.
- **`factory_managed_runs`**: `run_id` (key), `instructions`, `result_summary` and `changed_paths`, each bounded; the base branch is `task_workspaces.base_branch`, and the reason is `runs.state_reason` (ADR 0018). PR #22's `run_sessions`, `run_effects` and `run_requests` keep their roles; the session's role is `implementer`.
- **`drafts`**: `id`, `user_id`, `connection_id`, `platform`, `state`, `reason`, `current_version`, `context` (picked work-item keys and template), `model`, `reasoning_effort`, `publish_effect_id`, `published_ref` (platform id, key, URL), measured AI credits, premium requests, unmeasured turns, `created_at`, `updated_at`, `published_at`, `discarded_at`.
- **`draft_versions`**: `draft_id` and `version` (key, from 1, gapless), `author` (`owner` or `session`), `title`, `body`, `type`, `labels`, `area_path`, `iteration_path`, `message_seq`, `created_at`.
- **`draft_messages`**: `draft_id` and `seq` (key, gapless), `role` (`owner`, `session` or `factory`), `text`, `version`, `usage`, `created_at`.

Invariants:

- At most one `task_workspaces` row is `cloning` or `in_session`, enforced by a partial unique index: that row is the slot.
- `commit_sha` is set before `push_branch` is reserved; the factory pushes no other SHA to the run's branch and never forces. A run has at most one `push_branch` and one `open_pull_request` that aren't `failed`.
- `draft_versions` and `draft_messages` are append-only; triggers refuse updates, and deletes while the draft is `open` or `publishing`, so only the 30-day purge deletes ([data model](../../architecture/data-model.md)).
- A draft is `publishing` exactly while its `create_work_item` effect is reserved, in flight or uncertain, and `published` only with a confirmed effect and a reference. No draft has two `create_work_item` effects that aren't `failed`.
- Conversations, versions, prompts and summaries are protected application state: bounded, never logged, never in events. No credential appears in a table, a workspace, an argument list, a log or an event.

## HTTP and protocol additions

Every route follows the internal API's shared rules: Origin and CSRF checks on unsafe calls, `requestId` replay, problem details.

**Factory-managed runs** add no route. They use the runtime contract design's run routes with `runtime: "factory-managed"`, and Configure run adds `baseBranch?`, `model`, `reasoningEffort?` and `instructions?` to the shared start fields. `start` is idempotent on the run id plus a request id and either queues the run or takes the slot; `steer` and `answer` act as described above, `answer` returning `409 QUESTION_CLOSED` after a timeout or a first answer; `cancel` is Stop, through `stopping` to `stopped`; `reconcile` follows [Failure handling and recovery](#failure-handling-and-recovery); `retry` acts from `needs_attention`; `decidePlan` isn't offered, as there is no plan phase.

**Drafting:**

| Method and path | Contract |
|---|---|
| `GET /api/connections/{id}/draft-options` | `200 {drafting, publishing, types, labels, areas, iterations, templates, models}`; `drafting` and `publishing` are `Availability` |
| `POST /api/connections/{id}/drafts` | `{requestId, goal, contextItems?, template?, model?}` → `201 {draftId, state: "open"}` with `Location: /api/drafts/{id}`; runs the first turn when drafting is available |
| `GET /api/connections/{id}/drafts` | `state`, cursor, limit → `Page<DraftRow>` |
| `GET /api/drafts/{id}` | `DraftDetail`: state, reason, versions, latest messages, turn status, usage, the actions available now |
| `POST /api/drafts/{id}/messages` | `{requestId, text}` → `202 {seq}` |
| `PATCH /api/drafts/{id}` | `{requestId, baseVersion, title?, body?, type?, labels?, areaPath?, iterationPath?}` → `200 {version}` |
| `POST /api/drafts/{id}/publish` | `{requestId, version}` → `202 {state: "publishing"}` |
| `POST /api/drafts/{id}/discard` | `{requestId}` → `200 {state: "discarded"}` |
| `POST /api/drafts/{id}/recheck` | `{requestId}` → `202`, only while `PUBLISH_UNCERTAIN` |

| Problem code | Status | When |
|---|---|---|
| `DRAFT_NOT_OPEN` | 409 | A message, save, **Create** or discard on a draft that isn't `open` |
| `TURN_IN_PROGRESS` | 409 | A message, save or **Create** during a turn |
| `DRAFT_VERSION_CHANGED` | 409 | `baseVersion` or `version` isn't the current version |
| `DRAFT_INVALID` | 422 | Fields fail the schema or the vocabulary; each field is listed |
| `REQUEST_ID_REUSED`, `RUN_TERMINAL`, `STATE_CONFLICT`, `ACTION_UNAVAILABLE`, `QUESTION_CLOSED` | 409 | As the [run engine design](2026-11-29-run-engine-design.md#http-and-protocol-additions) defines them |
| `CAPABILITY_UNAVAILABLE` | 409 | A precondition fails, with one of the probe reasons above |

## Failure handling and recovery

| What happens to a run | It goes to | Workspace | The owner can |
|---|---|---|---|
| The slot is taken | `queued` | none yet | wait, Stop |
| The clone fails | `needs_attention` (`CLONE_FAILED`) | deleted | Retry, Stop |
| The owner grant or the organization grant needs renewal or was revoked | `needs_auth`, with a `grant_renewal` item | kept | Sign in to GitHub again, or Sign in to Microsoft again for {organization}; the run resumes |
| The session errors | `needs_attention` (`SESSION_FAILED`) | 24 hours | Retry, Stop |
| Cap, unanswered question, no change, refused diff | `needs_attention`, with the reason | 24 hours | Retry, Stop |
| A factory restart during the clone or the session | `needs_attention` (`SESSION_LOST`) | 24 hours | Retry, Stop |
| The platform refuses the push or the pull request | `needs_attention` (`PUSH_REFUSED`, `PULL_REQUEST_REFUSED`, with its message) | 24 hours | Retry, Stop |
| The push's or the pull request's outcome is unknown | `needs_recovery` (`EFFECT_UNCERTAIN`), with a `recovery` item | kept | Recheck |
| The work item or the repository is gone | `failed` | 24 hours | nothing |

A run in `needs_attention` raises an `attention` Needs you item (ADR 0018), which names the reason and offers Retry and Stop.

**Reconcile after a restart.** Queued runs wait for the slot again. A run whose clone or session was live goes to `needs_attention` (`SESSION_LOST`): the Copilot runtime ended with the factory process, and local sessions are not resumed. A run in its git steps continues from `task_workspaces`: with no commit yet, the factory reviews and commits again; with `push_branch` reserved or in flight, it reads the remote branch (the same SHA confirms, no branch means push again, another SHA is `needs_recovery`); with `open_pull_request` reserved or in flight, the connector looks for a pull request from the run's branch that carries the marker (found confirms, none means open again, anything unclear is `needs_recovery`).

Drafts recover as [Turns and sessions](#turns-and-sessions) and [Publish](#publish) describe: a lost turn is sent again, a refused **Create** returns the draft to `open`, and an unknown outcome is reconciled by the marker.

## Trust and permissions

- **Reach.** A task session reaches its tree, through file tools, and the Copilot API; its runtime gets the owner grant's access token over stdio (purpose `copilot`, ADR 0022), as on `main`, and no other credential. A drafting session reaches the Copilot API only. Refresh tokens stay in the factory.
- **GitHub App permissions** for factory-managed: Contents: write to push, Pull requests: write for the draft pull request, Issues: read, Metadata: read (A10); publishing a draft needs Issues: write. PR #22 asked for Contents: write for GitHub-managed work only; factory-managed needs it because the factory pushes. Azure DevOps uses the organization grant that ADR 0015 defines.
- **Injection.** Work items, repository text and templates are fenced as untrusted data, with only the owner's own comments. Session text is neutralized before it reaches a platform (pull request body, commit message, draft versions). The diff review is mechanical; refused tool calls are counted, never obeyed.
- **Risks.** The Copilot runtime runs as the factory's OS user on the vault's host, so the permission handler, the git directory outside the tree and `core.symlinks=false` are the boundary until spike G-1 shows the runtime works in the process sandbox ([ADR 0023](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md) rule 14 and AR7, proposed). The platform's CI runs the change with whatever secrets its workflows give pull requests from the repository's own branches (accepted risk, proposed, ADR 0013).

## Portal

In PR #20's control-room terms.

**Workbench: New work item.** A dialog takes the goal, optional related work items (searched in the connection's list), an optional template and the model. When drafting is unavailable, it says why and still creates an empty draft for hand editing. The Workbench lists each connection's open drafts, with a Closed filter for published and discarded ones.

**Draft editor** at `/drafts/{id}`: the conversation with a message box on the left; on the right the work item (title; type; labels or tags; area and iteration on Azure DevOps; the Markdown body with a sanitized preview) and its versions, with who made each and a compare; below, the draft's usage, the drafting model, **Discard** and **Create on GitHub** or **Create in Azure DevOps**. **Create** is the owner's click (ADR 0011 rule 7): it reads "Creating…" while `publishing`, and a `published` draft links its work item and turns read-only. The preview shows the published form, every field as the connector will neutralize it at **Create**, so the owner's own mentions show inert ([ADR 0014](../../adr/0014-work-items-are-drafted-offline-and-published-through-the-connector.md) rule 9). Every unavailable control says why and how to fix it.

**Configure run** for factory-managed:

```text
Configure run · issue 42 Fix pagination on large imports
  Runtime       ( ) GitHub-managed   (•) Factory-managed   ( ) BYOC
                Small tasks. Copilot edits files only: no builds or tests.
                Waits for the task-session slot: run 17 is using it.
  Model         [model ▾]  [effort ▾]       Base branch  [main ▾]
  Instructions  [optional guidance for this run                       ]
                                                     [Cancel]  [Start run]
```

On Azure DevOps it adds that BYOC is the recommended runtime (ADR 0010 rule 7). No loadout, plan or review settings appear, because the runtime declares none.

**Run page.** The stations show the implement phase and the pull request. Steer is a message box while the session is live. A `question` item has a reply box ("Answering resumes the session and uses credits", as in PR #20). An `attention` item names the reason and the refused paths, with Retry and Stop. Activity shows normalized events only; Cost shows the session's usage.

## Proofs and spikes before building

Each spike runs from a development build against disposable repositories on both platforms, in the container image and on the Windows desktop sidecar, and keeps a receipt. A failed spike blocks merging what depends on it (ADR 0011 rule 5). Drafting can merge once F8 and F10 pass; part 1 needs F1 to F9.

| | Spike | Blocks |
|---|---|---|
| F1 | SDK 1.0.34 with a pinned runtime (recorded for ADR 0024) runs a local session in the image (non-root, read-only root, writable `/data`) in the tree with an empty Copilot home; edits land in the tree; the image gains `ca-certificates`, `libssl3` and git | Part 1 |
| F2 | The handler is asked before every tool call, reads and searches included; shell, URL, MCP and outside paths (absolute, `..`, symlink, Windows reparse point) are denied, and the session carries on | Part 1 |
| F3 | Repository instructions apply; a hostile repository's MCP configuration, hooks and custom agents start no process and load nothing, or the sparse-checkout fallback hides them | Part 1 |
| F4 | An input request reaches the host, and an answer 30 minutes later resumes the turn | Questions |
| F5, F6 | A steer during a turn reaches the agent; abort stops tool calls at once | Steer, Stop |
| F7 | Local sessions report usage that converts to AI credits | Usage |
| F8 | On the desktop sidecar, the runtime child ends with the supervisor's Job Object and with a stop | Both parts on desktop |
| F9 | Shallow clone, commit as the owner and push from the shallow clone, with a user-to-server token (GitHub) and an Entra token (Azure DevOps) through the one-shot helper; no credential on disk; the permissions in A10 suffice | Part 1 |
| F10 | A session with no tools, in the image and on the desktop, returns a valid `DraftProposal` and makes no tool call | Part 2 |

## Acceptance

1. With the slot free, a factory-managed run on a GitHub issue ends in one draft pull request from `factory/<run-id>-<slug>` whose body has `Fixes #n`, whose only commit is the owner's and carries `Software-Factory-Run: <run-id>`, and whose workspace is gone. On an Azure DevOps work item, the draft pull request links the work item.
2. A run started while another holds the slot is `queued` with `SESSION_SLOT_BUSY`, and queued runs start by themselves, oldest first.
3. Shell, URL, MCP and outside-the-tree requests are denied and the session continues; the tree never holds a `.git` entry.
4. A change under `.github/workflows/`, to a `.git` path, a symlink or an LFS path, or no change at all, moves the run to `needs_attention` with that reason, and nothing is pushed.
5. A question raises a `question` item and the answer reaches the session; unanswered for 30 minutes, the run goes to `needs_attention` with its workspace kept 24 hours. The 30-minute cap counts active time only.
6. Steer reaches a live session; Stop aborts it, deletes the workspace and writes nothing more.
7. A restart during a session gives `SESSION_LOST`; a restart during the push or the pull request never pushes or opens twice.
8. No credential appears in the workspace, the git directory, process arguments, logs or events.
9. A drafting turn yields a validated version authored by `session`; an invalid proposal gets exactly one correction turn; a drafting session makes no tool call and gets no customizations.
10. A stale `baseVersion` or `version` returns `409 DRAFT_VERSION_CHANGED`; a save or **Create** during a turn returns `409 TURN_IN_PROGRESS`.
11. **Create** publishes exactly once through duplicate requests, a timeout and a restart during `publishing`; a refusal returns the draft to `open` with the reason.
12. A draft's changes reach the portal only as the change notices `draft.changed`, `draft.published` and `draft.discarded`, with ids only; the conversation lives only in `draft_messages`.
13. Three drafting sessions and one task session run together; an idle drafting session closes after 15 minutes, and the next message resumes from the stored conversation.
14. When the owner grant fails the Copilot check, the owner edits and publishes a draft by hand, and messages are unavailable with the reason.
15. Usage shows per run and per draft, and unmeasured usage shows as unmeasured.
16. The factory-managed adapter passes the runtime contract tests.

## Left to the builder

- The prompts' wording and the JSON schema's text, within the structures above; the exact git commands, within the settings table.
- The default drafting model, the `session.progress` throttle and the prompt budget for a replayed conversation.
- Field size limits beyond those above, from the connectors design.

## References

- [ADR 0007](../../adr/0007-byoc-sessions-run-in-containers-on-a-rust-runner.md) · [ADR 0015](../../adr/0015-one-connector-per-platform-and-azure-devops-writes.md) · [GitHub team runs design](2026-11-28-github-team-runs-design.md) (plan validation, untrusted data, effects) · [BYOC runner design](2026-11-29-byoc-runner-design.md) (repository customizations, push guard) · [Storage and container design](2026-11-26-storage-and-container-design.md)
- [Runtime capability matrix](../../architecture/runtime-capability-matrix.md) · [Glossary](../../../GLOSSARY.md)
- PR #20, the portal control room: https://github.com/arolariu/software-factory/pull/20 · PR #22, the SDK findings, the effect ledger and neutralization: https://github.com/arolariu/software-factory/pull/22
