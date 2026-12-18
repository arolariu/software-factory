# Classic Git: run Software Factory against a local repository

**Date:** 2026-12-17

**Status:** Approved by the owner, 2026-12-17. This is the design, not a claim of shipped behavior.

**Scope:** Local repositories on the factory host, `factory_managed` only.

## 1. Intent

An owner should be able to connect an ordinary Git project with no hosting
service, create an issue, supervise a run, review the change and merge it.
The repository itself must retain the issues and run history. Losing the
original factory installation must not mean losing the project's tracker.

**Acceptance example:** Connect a repository with a committed `main` and no
remote. Create an issue, approve a plan and review the resulting branch.
Complete one change in the portal and another using Git. Connect a copy
containing the relevant refs to a fresh factory. After explicit adoption,
find the issue bodies, discussion, decisions, reviews, run outcomes and merge
evidence without the old application database or a hosted issue tracker.
Recover a third, interrupted run from its last verified checkpoint, without
repeating an earlier write or pretending its old Copilot session is still alive.

### Owner decisions

- This is a repository connector, not a new runtime. Local Git runs use
  **factory-managed only for now**. No BYOC transfer or GitHub-managed work.
- Classic Git **always** means a local Git repository on the same machine as
  the factory. Confirm the selected directory with Git, not its name or the
  presence of a `.git` entry. A particular file-picker technology is not required.
- Extend the factory's existing owner-scoped artifact branch to persist
  issues, runs and related records.
- Use an **isolated clone per run**, not the owner's checkout or a linked worktree.
- Support both **explicit portal merge** and **recognition of manual Git merges**.
  The portal may merge only into a target **not checked out in any worktree**,
  even if the checkout is clean.
- Keep generated plans, decision notes and review documents on the run branch
  with the code. They land in the project when the change is merged.
- Preserve **every structured plan revision, owner decision and review verdict**
  on the artifact branch, even if the run summary must be compacted.
- After losing the original installation, allow explicit recovery from the
  last verified checkpoint or retirement of the interrupted attempt. Never
  automatically restart an imported run.

The remaining choices below are engineering proposals, not additional owner decisions.

### Limits

Local describes where Git lives, not offline inference. Keep the single GitHub
portal owner, a separately authorized Copilot account for model calls, and
the factory-managed runtime's existing trust model. No repository OAuth grant,
GitHub App installation, Git server or network remote is necessary.

Do not add SSH or generic network remotes, a browser directory upload, a second
issue server, unattended local jobs, simultaneous execution across copies or
automatic pushes to an upstream. Never run the agent in the owner's checkout,
import uncommitted edits, silently change runtime, or merge automatically.

## 2. Approaches

| Per-run workspace | Consequences | Decision |
|---|---|---|
| Independent clone of the selected history | More disk and initial transfer. A private index, refs, objects and configuration let the factory validate before publishing and remove only its own workspace. Reuses the current workspace lifecycle. | **Selected by owner** |
| Linked worktree on the original repository | Cheaper for long histories, but shares objects, refs and configuration. Commits can move the original refs before validation, and interruptions leave worktree registrations. | Not selected |

Both would still need an issue store and review records. A working folder
alone is not a replacement for a repository host. Writing tracker files to
the project branch would mix issue edits and run checkpoints into product diffs.

## 3. Fit with the other connectors

Build on the **planned** connection-bound module in the parallel 2026-12-17
design *Unified repository connectors: GitHub, GitHub Enterprise and Azure DevOps*.
Do not fork its registry, introduce another run engine or make the enterprise
work depend on Classic Git. Coordinate these extensions when that seam lands:

| Current assumption | Change for Classic Git |
|---|---|
| [Repository access](../../../src/server/slices/repositories/types.ts) requires a grant; [identity](../../../src/server/slices/identity/module.ts) resolves a hosted URL from it. | Add a local repository binding, not an identity provider or a dummy grant. |
| [Admission](../../../src/server/slices/runs/capabilities.ts) asks GitHub for an open issue, installation and viewer. | Read the native issue at the pinned artifact head. Check owner, binding, repository, runtime and Git read/write access independently of Copilot entitlement. |
| [Local access](../../../src/server/slices/runs/access.ts) builds a GitHub HTTPS remote and Git credentials. | Pass a server-only local Git target to the controlled workspace executor. No Basic/Bearer credentials or agent-task client. |
| [Planning](../../../src/server/slices/runs/runtimes/factory-managed/planning.ts) publishes a branch, then opens a draft PR. [Watch](../../../src/server/slices/runs/runtimes/factory-managed/watch.ts) observes a PR until completion. | A real local pull-request record represents a source/target comparison. Git supplies the commits and merge evidence. No invented hosted URL. |
| [Work-item metadata](../../../src/shared/slices/artifacts/branch-metadata.ts) describes a hosted issue, not its full contents. [Hydration](../../../src/server/slices/artifacts/metadata-sync/hydrator.ts) assumes GitHub. | Version the local records, validate their identity and rebuild projections through the owning modules. |

Proposed adapter: `src/server/slices/repo-connectors/local-git/`, kind
`local_git`. Extend shared and web connector types in the matching slices.
The bound connector supplies the same reads, writes, source, pull, artifact
and Git operations as appropriate. Callers consume capabilities, not host
strings or runtime-name exceptions. An unsupported request is refused on
the server before any effect or lease, with an actionable reason.

Make the planned `BoundRepoConnector.binding` a choice between a hosted
grant binding and a host-approved local binding. Both carry the owner,
repository ID and connection generation. Only hosted bindings can enter
credential issuance. A local work-item key is scoped by repository UUID;
the matching PR key and run ID need no public web address. Keep the existing
HTTPS inspection path separate from inspection of a local selection.

- **Identity** authenticates the owner and supplies Copilot access. It does
  not turn a filesystem path into a delegated grant.
- **Repo connectors** bind the approved local directory, resolve refs and
  implement local Git operations. Share controlled Git execution primitives
  with the workspace implementation, not a sibling slice's internals.
- **Artifacts** owns formats, validation, publication, hydration and drift
  policy. **Issues, repositories and pull requests** own their commands and
  read models. **Runs** owns state transitions, workspaces, decisions,
  effect receipts and activity. No adapter writes another module's tables.

## 4. Connecting a repository

Keep the unified Connections list. Add **Local Git** beside the HTTPS action,
not an exception to the URL parser. The owner selects an approved repository,
confirms a local target branch and sees which artifact branch will be created
or adopted. Show the repository label and target, not an account sign-in prompt.

1. **Select on the host.** Reuse the desktop shell's existing `rfd` library
   and private proxy for a native folder selection. For a server or container,
   use the existing interactive operator-command pattern to register an exact
   directory on that host; the portal selects the approved entry. A container
   needs a separate writable mount of that host's local repository, not the
   factory data directory. No browser filesystem access, upload or arbitrary
   server directory browsing.
2. **Inspect without writes.** Use an expiring, single-use selection bound to
   the instance and owner. Resolve the actual repository root and common Git
   directory, not a parent discovered from an arbitrary subfolder. Accept a
   normal main checkout or bare repository with a committed local branch.
   Use [Git's repository discovery](https://git-scm.com/docs/git-rev-parse)
   to compare the canonical top level (bare: absolute Git directory) to the
   selected folder and verify the selected ref resolves to a commit.
   `git status` alone can succeed inside a parent repository.
   Suggest the symbolic HEAD branch; require an explicit choice if ambiguous.
   An empty repository needs its first commit. Selecting a linked worktree
   alone is not authorization for a different common directory.
3. **Check identity and access.** Reject paths outside the approved location,
   ambiguous links or junctions, network paths, factory data/workspace overlap,
   and repositories requiring outside object stores or an implicit network
   fetch. Refuse unsupported formats or incomplete history with a reason.
   Require a trusted repository: build/test commands run as the host user,
   not inside a sandbox. A separate clone protects Git state, not the OS.
4. **Confirm connection.** Show that connecting writes a separate branch and
   that anyone receiving that branch can read its history. Bind the owner,
   connection generation, repository UUID, approved filesystem identity,
   target ref and artifact ref. A new repository UUID is generated once in
   the initial manifest; names, paths, owner aliases and first commits are
   not unique identifiers. Refuse a second binding to the same repository.
5. **Recheck before use.** Revalidate the binding, directory identity,
   manifest and expected refs at dispatch. Missing, replaced or relocated
   storage pauses writes. An explicit reconnect verifies the same repository
   and advances the binding generation; a different repository starts a new
   connection. Disconnect stops new dispatch, reconciles outstanding effects
   and retains history. It never deletes the owner's repository or branches.

Only the connector's installation-local binding stores a path. Portal requests
after selection use opaque IDs. No `file:` URL, credentials, path, filesystem
identity or registration ticket belongs in a link, prompt, log, branch record
or synced snapshot.

## 5. What lives in Git

Use the existing `software-factory-artifacts-<owner-alias>` orphan branch in
the **original local repository**, never in the disposable clone alone.
The local manifest declares the record versions and supported namespaces.
The root has no source parent. Read and write Git objects without switching
the user's branch, touching their index or checking out the artifact branch.

| Proposed path on the artifact branch | Durable content |
|---|---|
| `manifest.json` | Local format, stable repository UUID, owner alias and repository-scoped owner marker, creation time and namespaces. No machine location. |
| `local/counters.json` | Next positive issue and local PR numbers. Advance with the new record in one commit. Never recycle numbers. |
| `work-items/<number>.json` | Full issue: number, title, Markdown body, open/closed state and reason, labels, revision, timestamps, attachment references and creation provenance. |
| `comments/<issue>/<number>.json` | Bounded discussion entries, ordered per issue. Advance the issue revision and comment counter in the same commit. |
| `pull-requests/<number>.json` | One per run: linked issue and run, title/body, target and run refs, base and head IDs, draft/open/closed/merged state, last reviewed tips and verified merge evidence. |
| `runs/<run-id>.json` | Latest checkpoint: issue and PR keys, version, ownership epoch, phase, pinned Git tips, progress and retry budgets, history references, measured cost, bounded activity and non-secret effect evidence. |
| `history/<run-id>/plans/<revision>.json` | Immutable validated plan and revision, with the plan commit ID. |
| `history/<run-id>/decisions/<revision>.json` | Immutable owner decision, reviewed revision and commit, time and publishable feedback. No decision file while approval is pending. |
| `history/<run-id>/reviews/<piece>/<round>.json` | Full structured verdict, findings, criteria, reviewed code ID and review-document commit. Preserve superseded verdicts too. |
| `attachments/` and existing evidence paths | Validated, immutable images referenced by commit and artifact path. Serve through authorized portal reads, not local filesystem links. |

Use one writer per record. In particular, the hosted provenance-only serializer
must **never** overwrite a complete local issue. Derive run lists from linked
records rather than growing an unbounded array on the issue. Keep the current
hosted manifest and snapshot readers compatible; unsupported versions fail
closed. The artifact module validates paths, sizes, schema, repository and
cross-record references before publishing or importing. Never truncate issue
text silently to meet a snapshot limit.

The current [snapshot compactor](../../../src/server/slices/runs/snapshot-codec.ts)
may discard older revisions and findings at 512 KiB. Do not use that lossy
representation as the local archive. Before compaction, durably enqueue each
history entry by its stable key alongside the engine change. A new attempt
may not overwrite an earlier verdict: include the attempt in the key if a
round number can recur. An identical re-publication is a no-op; different
bytes at the same immutable key are drift. Bound each file independently.
The checkpoint references the exact history set and its digest. Publish new
entries and their references in the same artifact commit. Coalescing may skip
intermediate summaries, never history entries. Only display-only detail
such as old activity can be trimmed; split required recovery evidence into
bounded referenced records rather than dropping it.

Keep drafts private until **Create**. Support creation, revision-checked edits,
discussion and closing. A local pull request is a factory review record, not a
claim that Git itself provides issues, PRs, reviewers or CI. Resolve internal
links from the current connection and typed entity keys. Read source, project
documentation and file previews at immutable commits, never from unsaved files.
Preserve existing byte limits, stale-preview checks and prompt fencing.

The run branch remains `factory/issue-<number>-<short-run-id>`. Its commits
include `docs/plans/issue-<number>/plan.md`, `adr.md`, review files and the
requested changes. Never overwrite an unrelated branch or pre-existing plan
directory. The orphan branch does not contain a second project tree.

## 6. Durability, trust and recovery

**Git is the tracker; SQLite drives execution.** A local issue or PR write is
successful only after the artifact ref advances and the result is confirmed.
SQLite keeps live run state, request receipts, effects, pending publication,
workspace state and indexed views. Run milestones use the existing durable
outbox. Show unsynced changes explicitly; a copied repository can recover
only what reached Git. A branch is not a backup of the factory or vault.

1. Reserve owner intent and the exact binding, entity revision, expected
   head and operation ID in SQLite. A repeated request returns its receipt;
   the same ID with a different command is a conflict.
2. Serialize writes per repository. Prepare a bounded tree and commit with
   the expected parent, record the intended object ID, then conditionally
   advance the exact ref using [Git ref transactions](https://git-scm.com/docs/git-update-ref).
   Creation requires an absent ref. Never force an update or write through a
   symbolic ref. A checked-out artifact or run branch blocks its update.
3. Confirm from Git, then commit the resulting projection, outcome and
   lifecycle events through their owning modules before notifying. Git and
   SQLite are not one transaction. Keep the prepared identity and durable
   receipt until the outcome is known.
4. After an interruption, compare the intended commit, parent, operation and
   actual lineage. Confirm a proven write once. Retry only after proving
   absence and rechecking the original revision. Missing or incomplete
   evidence means recovery, not a second create, push or merge.

Unlike a remote tracker, losing this branch prevents safe local edits. Retain
the last verified view marked stale, stop new writes and run advancement at
the next safe point, and surface recovery. Do not replace a missing branch
with an empty tracker. Reconcile completed work and flush pending milestones
before resuming; never replay a model turn just because publication stalled.

### Drift, account changes and adoption

- Pin the original alias as a locator. Match a repository-scoped marker
  derived from the repository UUID and the portal owner's immutable issuer
  and subject, not the current login spelling. A rename keeps the old branch;
  a different account cannot inherit the tracker. Store no raw account IDs
  in this marker. It detects mismatches, **not** authorship or tampering.
- Trust only locally confirmed or reconciled writes automatically. For an
  unrecorded fast-forward, pause publication. Require complete lineage,
  review of all changes, valid schemas and references, monotonic counters,
  preserved immutable entries and reconciliation of pending effects before
  the owner may adopt that exact head as data. Never accept rewrites, missing
  history, changes to authority or destructive edits through drift approval.
  Require restoration of the last confirmed lineage instead. Never force-reset.
- A fresh installation has no prior trusted tip. Validate the orphan lineage,
  matching owner marker, repository identity and record set. Warn that local
  history is unsigned and may have been edited. Explicit adoption pins that
  head for this installation; it does not verify the author or authorize
  execution. Do not weaken any hosted provenance or signature checks.

Copy the artifact ref **and** the target and unmerged run refs to carry
unfinished work. JSON object IDs do not keep unrelated Git objects alive.
Missing source commits make a diff unavailable, not empty. Separate copies
do not coordinate active runs. Never synchronize paths, secrets, tokens,
raw prompts, transcripts, private session output or credential references.

### Recovering an unfinished run

Use the [existing takeover intent and epoch mechanism](../../../src/server/slices/runs/commands/merge-and-takeover.ts)
for an explicit, same-owner recovery, not a second scheduler. A verified
checkpoint here means consistent records and independently checked Git
evidence plus fresh owner authorization, not a claim of a signed history.

1. **Checkpoint at safe points.** Persist the start, plan, decision, each
   completed piece/review/fix, conflict result, merge readiness and terminal
   outcome. Before advancing past a decision or publishing another dependent
   effect, confirm its prerequisite checkpoint. Persist operation IDs and
   expected pre/post refs needed for recovery. For local code ref changes,
   verify the current ownership/artifact tip and record the corresponding
   effect evidence in the same Git ref transaction where possible. A missing
   receipt is never proof an action did not happen.
2. **Import as a mirror.** Rebuild issues and complete history; imported
   nonterminal runs remain read-only and block a duplicate start. Offer
   **Recover run** and **Retire attempt** on the mirror, not ordinary Stop
   or Recheck, which [require ownership](../../../src/server/slices/runs/states.ts).
   Reconnecting the original database uses normal restart reconciliation.
3. **Preview and verify.** Require the owner to confirm the former instance
   is no longer driving this repository. Show the issue, plan, last safe
   phase, tips, pending instructions and uncertain effects. Verify the
   current binding, checkpoint version, history digest, validated documents,
   completed prerequisites, run/PR linkage and actual Git ancestry. Resolve
   writes against refs and durable evidence; a proven merge needs no second
   merge. Missing objects, conflicting records or unknown outcomes block
   resumption. Do not roll back newer work to an older convenient snapshot.
4. **Claim once.** Require an explicit decision on the exact artifact head,
   checkpoint blob, epoch, target and run tips. For resume, reauthorize
   Copilot and review the plan and guidance, with an option to clear
   guidance. Do not promote imported authorship claims to trusted owner
   comments. Persist the intent, conditionally advance the epoch and
   checkpoint, then record ownership and the receipt locally. A stale
   confirmation or live competing owner refuses. Reconcile a lost response
   by intent and resulting blob, not a second epoch bump. Recheck the epoch
   before further writes; a prior writer with stale evidence must stop.
5. **Resume or retire.** Recreate a private clone at the verified commit,
   deactivate old sessions and use the existing `needs_attention` transfer
   path. Restore pending approval as a decision, not an approval. Continue
   from the next unfinished step on explicit retry or recheck, preserving
   original limits. Never reuse a former process, run an imported command,
   replay a confirmed turn or carry over merge authorization. If the owner
   retires instead, record the stopped outcome via the engine and preserve
   history and code. A new start is a separate command after unresolved
   effects are accounted for. Retiring a copy cannot stop another copy.

## 7. Execution and review

1. Admit only an open local issue with no active run for that repository and
   item. Verify the target, a writable healthy artifact branch, supported Git,
   workspace capacity and usable Copilot access. Pin the issue revision and
   selected branch, not whatever the owner checks out later.
2. Extend the [workspace interface](../../../src/server/slices/runs/runtimes/factory-managed/workspace/workspace.ts)
   with a typed local source. Do not expose the test-only local-remote option
   to requests or relax HTTPS validation. Use an independent
   [clone](https://git-scm.com/docs/git-clone) (`--no-local`, single branch,
   no tags, no shared objects, alternates or hard links). Verify the expected
   commit. Never copy staged, unstaged, untracked or ignored files.
3. The factory alone chooses the approved source and publish destination.
   Do not let agent-editable remote configuration choose either. Keep host
   paths out of the agent-facing checkout configuration. Disable hooks,
   recursive submodules, implicit fetches, helpers and external filters for
   connector operations. Never fetch from or push to the project's upstream.
4. Reuse planning, revision-bound approval, implementation, local review/fix
   rounds, conflict handling and evidence checks. Keep workspace and protected
   path validation before each commit and publication. Publish only a
   validated fast-forward of the run ref from its expected tip. Record the
   branch effect and create/update the local PR through existing ledgers.
   If these writes are interrupted between steps, reconcile the branch before
   finding or creating the PR by its stable run ID.
5. Show the local PR in Pull requests and run detail. Git supplies changed
   files, ancestry and mergeability; test evidence is distinct from hosted
   checks. No CI means **no hosted checks**, not a green CI result. Incomplete
   comparisons cannot authorize review or merge. Keep customizations BYOC-only.
6. Stop, failure and cleanup affect only the factory-owned clone. Preserve
   published branches and records. The existing engine remains the only
   writer of run transitions. No new runtime states are needed.

## 8. Landing a change

The [review verdict](../../../src/server/slices/runs/runtimes/factory-managed/pieces/pieces.ts)
names the code it reviewed, before the review document itself is committed.
Preserve that ID separately. At `ready_for_review`, after validating the
review-only changes, conflict result and required evidence, pin the final
published tip **including review documents**, target ref and observed base.
That is the integration candidate. No extra click is needed to observe a
manual merge. A preview never authorizes a write. Moving either tip invalidates
portal confirmation and requires a fresh comparison and conflict check.

**Portal merge.** Offer an ancestry-preserving merge, not squash or rebase,
for the first local version. At `ready_for_review`, show the target, reviewed
head and checkout impact. On explicit confirmation, recheck ownership,
binding, both tips, evidence and conflicts under the existing run lock.
Reserve the merge effect and prepare the result in isolation. It must contain
both reviewed commits. Do not create a merge conflict in the owner's files.

- Check the main and all [linked worktrees](https://git-scm.com/docs/git-worktree),
  even for a bare repository with linked checkouts. If the target is checked
  out **anywhere**, even clean, refuse: *Merge in Git or switch away from the
  target branch, then recheck.* Unknown occupancy and operations in progress
  also block the merge. Never auto-stash, reset, clean or switch a checkout.
- Recheck occupancy immediately before publishing. A ref transaction alone
  does not check worktrees; guard against a concurrent checkout and refuse
  if safe publication cannot be established. For an unoccupied target,
  verify the run and artifact tips and update the target from the exact
  reviewed base in one transaction. Bind the request fingerprint and effect
  to both tips and the ownership epoch. Never retry against a new base.

**Manual merge.** On Sync, Recheck and normal watch ticks, inspect the pinned
target, not the current checkout. A normal merge or fast-forward is proven
when the exact final reviewed tip is [an ancestor](https://git-scm.com/docs/git-merge-base)
of that target. This works even after the owner deletes the run branch.
Do not infer a merge from deletion, a matching title, a partial plan commit
or similar file contents. A squash, rebase or cherry-pick without ancestry
is inconclusive: explain why and leave the result for the owner to resolve.

Both paths record the observed integration once, update the local PR and
finish the run through the engine. Never repeat a merge after a timeout;
reconcile Git first. A confirmed merge and a pending metadata write are
different outcomes. Preserve stopped runs. Keep issue closure explicit in
the local workflow rather than parsing a GitHub closing keyword.

## 9. Compatibility and proof before shipping

- Split repository platform from identity provider. The existing
  [foundation](../../../src/server/core/persistence/migrations/001-foundation.sql)
  constrains both; [connection access](../../../src/server/core/persistence/migrations/002-identity.sql)
  requires a repository grant. Extend repository storage and join the local
  binding to the existing owner/connection without manufacturing a grant.
  Keep hosted grant checks unchanged. Update connection lists, access checks,
  run records, branch codecs, work-item metadata, links and Insights together.
  Use typed local references rather than fake HTTPS links or global relaxations
  of hosted URL schemas.
- Append timestamped migrations at the next available versions after the
  connector work. Preserve existing identities, connections, run uniqueness,
  receipts and foreign keys. Do not modify merged migrations. Follow the
  [data model](../../architecture/data-model.md) and vertical slice rules.
- Before implementing the new filesystem authority, record a proposed decision
  under [ADR 0000](../../adr/0000-record-decisions-as-adrs-and-diagrams-as-code.md)
  covering the local platform, trust and merge semantics. Preserve the
  [runtime contract](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md),
  [single owner](../../adr/0011-one-owner-per-factory-and-every-capability-on.md)
  and [explicit merge](../../adr/0026-owner-initiated-in-portal-pull-request-merge.md).
  Update the glossary, ADR index, overview, threat model, runtime matrix,
  data model, affected diagrams and build allowlist with implementation.

Use real disposable local repositories and a deterministic session substitute
for automated tests. No real owner repository, hosted Git grant or live model
is needed for these proofs.

| Proof | Required observation |
|---|---|
| Host authorization | Owner selection works on desktop and mounted server; arbitrary paths, stale tickets, duplicate roots and replaced directories cannot authorize operations. |
| Local-only execution | A repo with no remote completes a run. A configured upstream is never contacted. Other runtimes refuse before dispatch. Owner files, index and current branch remain unchanged throughout the run. |
| Artifact durability | Concurrent creates allocate distinct IDs; conflicting edits do not overwrite. Crash after each ref advance and before SQLite confirmation does not duplicate issues, local PRs, pushes or merges. |
| Review and merge | Plans and reviews land with code. An unoccupied target can merge; clean, dirty and linked checked-out targets cannot. Cover checkout and ref races, conflicts, manual fast-forwards, manual merges after branch removal and ambiguous rewritten history. |
| Complete history | Force a summary over 512 KiB. After coalescing and a fresh import, compare every structured plan, decision and verdict with the original records, including superseded rounds. |
| Recovery | Fresh database plus preserved refs restores issues and history. An interrupted run stays inert until explicit claim, resumes from the verified checkpoint or is retired. Test lost claim responses, stale epochs, missing objects, uncertain effects and a competing writer. |
| Trust | Rename preserves owner eligibility; mismatch, spoofed authorship, malformed history, drift and unknown provenance cannot automatically transfer authority. No host paths or sensitive material in portable records or diagnostics. |
| Compatibility | Existing hosted connections, grant checks, signed artifact rules, active runs and recovery still work. Verify upgrades, shared connector contracts, portal flows and existing coverage gates. |

If a safety proof fails, revise the affected design before shipping; do not
substitute a feature switch or a weaker success condition. The builder chooses
exact DTO names, DDL, Git plumbing within these invariants, file decomposition
and test fixtures. This document does not implement the connector.
