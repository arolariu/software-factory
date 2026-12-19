# Software Factory architecture

One owner uses a Svelte portal to manage GitHub.com and Classic Git repositories and supervise Copilot work.
One Fastify process serves the portal and API, owns the local databases, and advances work
even when the browser is closed. It does not need a public webhook receiver, message broker
or separate database server.

This is a map of the **implementation**. The [decision records](../adr/README.md) explain
the intended architecture. A proposal, a diagram of a future interaction, or a type in a
shared schema does not by itself make a capability available.

[System context](diagrams/c1-system-context.md) · [Processes](diagrams/c2-containers.md) ·
[Runtime comparison](runtime-capability-matrix.md) · [Data model](data-model.md) ·
[Trust boundaries](threat-model.md) · [Diagram index](diagrams/README.md) · [Glossary](../../GLOSSARY.md)

## From the browser to the server

- [AppShell](../../src/web/shell/AppShell.svelte) selects a [route](../../src/web/shell/routing/routes.ts)
  from the URL. Overview, Runs, Issues, Pull requests and Insights can narrow to a repository.
  Run detail addresses a specific run. Jobs, the customization stores, Runners and Settings
  have their own pages. The old `/statistics` URL opens Insights. The separate
  `/api/statistics` endpoint still serves task and run summaries.
- The [shell](../../src/web/shell/context.ts) keeps recoverable edits and queue
  selections in memory. History records scope and an opaque return key, not
  filters, file contents or drafts. Cancelling Back or Forward returns to the
  original entry without changing the stack. Back re-reads the queue and focuses
  its originating link if still available. A confirmed owner change or sign-out
  retires all buffers; a failed or malformed account read does not.
  Losing repository access retires that connection's drafts and shared
  queue snapshots without remounting unrelated settings editors.
  See the [portal map](diagrams/x1-portal-sitemap.md).
- The shell owns [confirmation and notifications](../../src/web/shell/feedback/),
  [tooltips, copy controls and view recovery](../../src/web/shell/ui/).
  Copy failures inside a modal are announced in that dialog, not behind it.
  A screenshot viewer handles arrow keys only in its own dialog.
  [Display preferences](../../src/web/shell/ui/preferences.svelte.ts) persist locally.
  Search terms, draft text, scroll positions and selected file paths do not.
  Run links can name a tab by fragment. Information links use a published
  `record` identifier and optional `short=1`, not the text used to find it.
  While online with a connected repository, the shell keeps its existing
  30-second run summary poll active in a background tab for decision badges.
- [Vite](../../vite.config.ts) builds `src/web` into `dist/web`. [Fastify](../../src/server/core/app.ts)
  serves fingerprinted assets and returns the SPA entry point for HTML navigations. API
  errors do not fall through to the SPA. `/healthz` checks schema readiness and drain state;
  `/api/build` identifies the artifact.
- [Composition routes](../../src/server/core/composition/portal-routes.ts) and per-slice
  `routes.ts` registrars bind request and response schemas from
  [src/shared/slices](../../src/shared/slices/) to slice module operations. The browser does not need a
  GitHub token. Authentication, authorization and provider calls happen on the server.
- [Server startup](../../src/server/main.ts) locks the data directory, backs up an existing
  older database before migrating it, checks the schema, opens the managed portal and
  starts workers after binding the listener. On shutdown it drains requests and workers
  before closing the stores and releasing the lock.

## How work moves

### Claim, connect and sync

The [management runtime](../../src/server/core/composition/management-runtime.ts) registers GitHub.com
with one device-flow GitHub App. The owner claims the instance with an operator code and
GitHub approval. Sign-in, repository access and Copilot linking have **separate grants**.
The desktop supervisor supplies the native setup and vault-key channel. The normal CLI
rejects legacy file-configured identity.

The shared [repository URL inspector](../../src/shared/slices/repo-connectors/url-parser.ts)
recognizes GitHub.com, single-label GHE cloud hosts and complete Azure DevOps Services
repository URLs, including supported legacy aliases. It validates raw input before
normalization and returns possible connector kinds, never a selected authorization profile.
The [profile input schema](../../src/shared/slices/repo-connectors/schemas.ts) accepts only
public registration metadata. [Profile storage](../../src/server/slices/repo-connectors/profiles-store.ts)
keeps generation-checked profile versions and immutable connection authorization.
[Identity grant bindings](../../src/server/slices/identity/grant-bindings.ts) pin the
registration and principal, with automatic backfill limited to proven public-device
GitHub.com grants. Legacy Azure grants lack validated Entra object mapping and do not
become connector bindings. Identity's [linked-device operations](../../src/server/slices/identity/linked-authorization.ts)
authorize a selected GitHub profile without changing the portal owner, pin device
requests and refresh to its host/App, and verify the immutable principal. Durable
intents fence cancellation, expiry, logout and profile changes; device codes and
tokens stay in the vault. Composition supplies current public profile descriptors.
These operations are not yet exposed through connector routes or the portal;
Entra authorization and required live proofs remain outstanding. Managed bootstrap
still registers GitHub.com only. See
[ADR 0033](../adr/0033-enterprise-repository-connectors.md).

Connecting a GitHub repository can start both a read-only [Sync](../../src/server/slices/repositories/sync.ts)
and a **write**: initialization of the owner-scoped artifact branch on a writable repository.
Sync publishes a source snapshot only after the fetch succeeds. An unavailable source can
schedule recovery through the same queue without delaying the read. The queue admits one
pending or running Sync per connection generation. A fresh pull-request snapshot does
not renew access to a different source.

[Classic Git](../operations.md#classic-git) uses a [host selection](../../src/server/slices/repo-connectors/local-git/selection.ts),
not the URL inspector. The desktop picker or operator registers an exact repository
root for ten minutes. The owner confirms the target and artifact refs. The
[connector](../../src/server/slices/repo-connectors/local-git/connector.ts) creates
or adopts an orphan tracker, binds the repository UUID and filesystem identity
to the connection generation, and schedules Sync without a repository grant.
Sync can record a proven manual merge before refreshing the local issue and PR lists.

### Draft and publish

The [Issues composer](../../src/web/slices/issues/IssuesPage.svelte) can generate or enhance an
issue before the owner publishes it. The server selects bounded excerpts from `docs/`,
`adr/` and `adrs/` via [GitHub REST](../../src/server/slices/repositories/documentation/github-documentation.ts)
or from the [committed local target](../../src/server/slices/repo-connectors/local-git/source.ts).
It fences these as untrusted input. No checkout is needed.

The [drafting session](../../src/server/slices/issues/drafting/drafter.ts) has no repository
tools; it still calls Copilot over the network. The portal checks the result before
replacing fields. The [composer comparison](diagrams/s4-draft-and-publish-a-work-item.md)
shows the applied suggestion separately from later manual edits.
Editing an existing issue can request a suggestion for one field.
Creating an issue and starting a run are separate operations: a start failure does not
undo the issue. Uploading screenshots can write artifacts **before** issue publication.

### Plan, implement, review and merge

1. [Admission](../../src/server/slices/runs/capabilities.ts) rechecks the open issue,
   connection, permissions, Copilot account and selected runtime. GitHub.com
   supports `github_managed`, `factory_managed` and `byoc`. Classic Git offers
   only `factory_managed`. For BYOC it also checks Team runs `all`, an online
   paired runner with an active Copilot grant and working container engine, and valid
   default loadouts without local stdio MCP tools. The
   [run store](../../src/server/slices/runs/store/store.ts) records the selection (and
   bound `runner_id` for BYOC) and starts the run in `planning`.
2. All three launchable runtimes use one draft pull request in v1. The planner writes
   `plan.md` and `adr.md` under `docs/plans/issue-<number>/` in the **target repository**.
   The owner approves a revision, asks for changes or rejects it. [Instruction validators](../../src/server/slices/runs/instructions/)
   check the plan and per-piece review documents. The
   [phase handoff checks](../../src/server/slices/runs/phase-handoffs.ts) compare
   the entire planning proposal from its recorded starting commit. If that
   commit is missing, the factory holds the proposal as incomplete. Neither
   the live PR base nor a later planner can replace it. Only the two assigned
   documents may change. A different PR head withdraws the pending revision.
   For a new revision, the factory compares `plan.md` at the two commits.
   A merge-base file list cannot prove the text changed. The original base,
   not the previous revision, determines whether an owner correction removed
   all unrelated edits. [Approval](../../src/server/slices/runs/commands/decisions-and-actions.ts)
   repeats the live scope check, validates both documents and matches the
   published plan to the undecided revision before creating any pieces.
3. The [engine](../../src/server/slices/runs/engine/engine.ts) advances due runs through the
   [GitHub-managed](../../src/server/slices/runs/runtimes/github-managed/),
   [factory-managed](../../src/server/slices/runs/runtimes/factory-managed/) or
   [BYOC](../../src/server/slices/runs/runtimes/byoc/) phases. On BYOC, the factory schedules leases to
   the bound Rust `factory-runner` over an end-to-end encrypted `iroh 1.5.0` QUIC link
   (direct, hole-punched or `n0`/self-hosted `iroh-relay` fallback) up to runner
   capacity and `account_session_limit`. The runner executes hardened session containers
   (`ghcr.io/github/copilot-cli:1.0.117`, `bollard`, `copilot-sdk 2.0.4`), mounts pinned
   owner skills and [ADR 0016](../adr/0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md)
   plugins read-only at `/loadout/plugin` (hooks/LSPs stripped), routes remote HTTPS MCP
   calls through the [Factory MCP Gateway](../../src/server/slices/mcp-gateway/) while vault
   secrets stay on the factory, enforces scoped planner/reviewer writes (`WriteScope`)
   and pushes from an isolated host `push.git` after `push_branch` effect reservation.
   The factory re-verifies pushed paths via the GitHub compare API with zero local `git`
   or repository code on the factory host. Implementations and fixes protect the
   issue's plan directory. A review may change only its assigned review file; the
   verdict covers the code at the start of the review, not the document commit.
   A reviewer edit outside that file never consumes a fix. Checks,
   visual evidence (on GitHub-managed and factory-managed), `ask_owner` questions
   (`POST /api/runs/:id/questions/:questionId/answer`), and conflict resolution can hold
   a run for owner action.
4. `ready_for_review` is a run state, not proof that GitHub has marked the PR ready.
   The owner may merge on GitHub or explicitly confirm **Merge pull request** in the
   portal. The server checks the expected head and marks a draft ready when necessary
   ([ADR 0026](../adr/0026-owner-initiated-in-portal-pull-request-merge.md)).
   For a [local pull request](../../src/server/slices/repo-connectors/local-git/pulls.ts),
   the factory publishes from a private clone, never to a configured upstream.
   A [portal merge](../../src/server/slices/repo-connectors/local-git/merge.ts)
   checks the reviewed base, final head, ownership epoch and worktree occupancy.
   A manual merge requires the exact reviewed commit in the target's ancestry.

[Run actions](../../src/server/slices/runs/states.ts) depend on live state, blockers and
ownership. Request receipts deduplicate owner commands. The [effect ledger](../../src/server/slices/runs/store/run-effects.ts)
reserves a write before dispatch. A restart moves interrupted writes to `uncertain`;
the engine looks for evidence instead of assuming failure and repeating the write.
Stopping a run revokes active BYOC leases and rotates the runner's Copilot token, but
is not a promise that a remote cloud agent stopped or that its PR was deleted.

An out-of-phase change (`PHASE_SCOPE_INVALID`) or unverifiable comparison
(`PHASE_DIFF_INCOMPLETE`) puts the run in `needs_attention`. The store keeps
the original pass, comparison endpoints and bounded path evidence. The factory
can reset its own unpublished workspace, never somebody else's branch. Published
corrections are checked from the saved base or turn start, including a run branch
without a PR. BYOC checks that branch even if a planner fails, loses its lease
or reports no push, and checks again before a replacement lease.
Retargeting a PR discards a posted verdict. Restoring the target cannot apply
that verdict to new code. Once all pieces are ready or skipped, the factory
checks the final head before conflict handling. No resolver edits are authorized
yet, so a correction at this boundary must restore the reviewed tree.
The check does not launch an agent, approve workflows or merge.
Only the normal engine tick may publish a verified pre-PR correction through
the existing effect ledger. The owner cannot skip a scope hold or accept it
as a review finding.

All three runtimes use [one review policy](../../src/server/slices/runs/review-policy.ts).
Structured findings, native GitHub feedback and failing checks share **two
automatic fixes per piece**. The [review tick](../../src/server/slices/runs/review-tick.ts)
excludes proven unrelated failures from automatic fixes, not from disclosure.
If only those failures remain, the factory pauses without spending a fix.
It also pauses on blockers at the limit, after an unchanged-fix reassessment
or once automatic spending has closed. A clean review advances normally.

The run waits in `needs_attention` with `PIECE_DECISION_REQUIRED`. The piece
stays `in_review`, its verdict stays `posted`, and the factory records the
open count and [versioned decision](data-model.md#runs) together. Polls, restart,
restored access and generic retry or skip cannot release it. Stop still works.
The [owner action API](../../src/shared/slices/runs/schemas.ts) accepts
`recheck_scope` with the hold ID. The [piece commands](../../src/server/slices/runs/commands/piece-decisions.ts)
name the piece, decision, review attempt and expected PR head:

- `request_fix_review` records one pending authorization with optional guidance.
  It does not start a session or replenish the automatic budget.
- `accept_piece_risk` concludes only this review, retaining the unresolved
  count, evidence and acceptance. It grants no merge authority.
- `recheck_piece` reads current evidence without approving workflows. A clear
  result advances; remaining blockers get a new decision ID. Green checks
  do not erase a finding.

The engine serializes these checks and approval with normal advances. It
rechecks local access and the receipt after waiting, before contacting the
repository. Before committing a new choice it checks the owner session,
connection, ownership epoch and saved versions again. A changed head invalidates
the old decision; the next tick checks the intervening diff before review.
If native feedback changed, the factory withdraws the decision and offers
**Retry review**. It keeps the earlier evidence and the automatic budget closed.

On the next advance, the [review tick](../../src/server/slices/runs/review-tick.ts)
rechecks the authorization against the actual review, checks and native
feedback, including after asynchronous preparation. It claims the decision
with the implementer session in one transaction. Only that `fix_piece`
gets the optional fenced guidance. A deferred GitHub mention keeps its row
and decision-specific marker. An uncertain write must be reconciled first.
The fix never restarts the piece or refunds automatic fixes. Failure on the
verified original head returns unresolved work to a fresh decision. If a
change was published, verify it and recover only review. See
[S10](diagrams/s10-needs-you.md) and [S11](diagrams/s11-stop-and-recovery.md).

A completed fix with an unchanged head and a verified empty diff gets one
independent `review_piece` with the next attempt number and the prior
review path. No empty commit or push is needed. The initial implementation,
an idle task, a missing result or an incomplete comparison cannot qualify.
The factory checks the private workspace and actual Git HEAD, or verifies
the completed task or lease against the live branch. A BYOC fix needs a
result SHA in the terminal report itself and no unanswered owner question.
A verified review-only commit reuses completed native feedback on its
original head without a new native request, even if a malformed verdict
requires **Retry review**. After an out-of-scope review, a successful
recheck links the corrected head to the same feedback, not to the discarded
verdict. An empty commit between reviews keeps that link. Only a complete,
nonempty implementation diff ends it, even if the next reviewer publishes
nothing. A retry with no output must still trace back to the native head.
Missing proof blocks recovery. None of these paths reopens automatic spending.
Remaining blockers require the owner even after just one automatic fix.
A clean result advances without another click.

### Observe and recover

The Runs stage map shows current positions, not proof of completed checks. The
[run workspace](../../src/web/slices/runs/RunDetailPage.svelte) separates Overview,
Pieces, Plan, Files, Sessions, Activity and Cost. The detailed plan comparison
includes piece dependencies. Only [plan feedback](diagrams/s10-needs-you.md)
is tied to the plan revision; unanswered questions and retries keep their own drafts.
Live and newly recorded
[check counts](../../src/server/slices/runs/checks.ts) count only successes as passed.
Skipped and neutral checks are non-blocking and remain in the total. Older
piece counts can include both as passes; the stored totals lack the individual
conclusions needed to recalculate them.

[Run detail and overview](../../src/server/slices/runs/reads.ts) report the
latest review attempt, automatic fixes used and owner requests separately.
The budget statistic still measures automatic fixes only. A `piece_decision`
is one decision with separate finding and failed-check counts; `phase_hold`
is a recovery action tied to the hold ID. Neither summary polls for review
bodies or starts work.

The [decision panel](../../src/web/slices/runs/components/PieceDecision.svelte)
stays above the run tabs. **Pieces** links back to that panel for pending
work and opens accepted evidence read-only. Changing the decision retires
its guidance and confirmation. Polling does not retry a failed evidence
read or submit a choice. After a lost response, the portal offers only
the same request ID and payload for replay. See the
[owner controls](../operations.md#when-a-run-needs-a-decision) and
[decision sequence](diagrams/s10-needs-you.md).

`GET /api/runs/:id/piece-decisions/:decisionId` reads the
[named disclosure](../../src/server/slices/runs/piece-decision-reads.ts) on
demand. It returns the reviewed code and branch commits, criterion evidence,
suggestions, native feedback and failed checks with their attribution.
Only a current, complete match can offer a fix or acceptance. A changed
or unavailable observation leaves the original disclosure in place and
reports whether the owner can recheck. **Reading does not recheck the run**:
only the explicit command can replace a decision or resume work. Accepted
risk stays attached to the stored review, not a later piece's PR head.
Missing native feedback is unavailable, not an empty review.

The [review evidence reader](../../src/server/slices/runs/review-evidence.ts)
keeps the verdict's code commit separate from the PR head that contains the
review document. Without a completed native review pinning that head, including
when the native review came from an unchanged fix, it
verifies the review-only diff from the code commit and matches the published
verdict to the stored one. It checks the PR before and after collection and
requires complete check, status and workflow listings. Each combined status
page must identify the requested commit. Workflow and deployment approval gates
wait separately. An otherwise clean review waits up to 30 minutes for pending
checks and keeps their pending status at timeout. The timeout cannot offer
acceptance of unresolved blockers while more check results are due.

The reader retrieves completed native feedback by PR, head and provider
reference and preserves the provider's rate-limit delay. The factory records
each matching completion, even with zero findings, before confirming an
uncertain request or rereading the PR. It never stores the body. During a
normal tick, missing, changed or oversized feedback after completion requires
**Retry review**, even after the fallback deadline. When checking a pending
choice, an unavailable read refuses the command but does not prove that the
feedback changed. A provider failure before the first
evidence can still skip the fallback. The reader neither requests a review
nor approves a workflow. Only the normal engine tick can approve eligible
workflows.

For a failed GitHub check, the reader can compare bounded failure annotations
on the piece's recorded start commit and the current head. It requires the
same app, unique job name, diagnostic digests and locations, a complete
ancestry-based comparison, no workflow changes and unchanged readable files
at every reported location. Each diagnostic must also be reproducible from
the file itself: currently trailing whitespace or a missing final newline.
An unchanged wrapper or assertion cannot prove its inputs stayed the same.
The reader retains the two check references, not logs or annotation text.
A commit status, matching name alone, ambiguous job or missing proof leaves
the failure unclassified. This comparison does not waive a check.

**Files** calls `GET /api/runs/:id/pull/file` with the reviewed head, an opaque
snapshot of the base branch and commit, and a signed file identifier.
The [run module](../../src/server/slices/runs/module.ts) rechecks access and revision
around the [GitHub read](../../src/server/slices/runs/github/github-port.ts) or
[local object read](../../src/server/slices/repo-connectors/local-git/source.ts), even if
the selected path disappears from the listing. An unchanged revision returns
`NOT_FOUND` for a missing path. A changed revision returns `SNAPSHOT_CHANGED`
and invalidates the cached live PR. The portal clears both the
preview and any open merge confirmation when the revision changes. See the
[evidence boundary](threat-model.md#boundaries).

The browser refreshes views with HTTP reads. The Activity tab (`RunActivityTab`) also reads
`GET /api/runs/:id/activity` and subscribes to `GET /api/runs/:id/activity/stream`
using server-sent events across all three runtimes, including full 158-event Copilot
SDK forwarding from BYOC runners (`runtime_source = 'byoc'`). The
[activity client](../../src/web/slices/runs/activity-client.ts) can resume by sequence. This
is separate from the owner telemetry stream (which also emits BYOC OpenTelemetry domain
operations `byoc.lease`, `byoc.token`, `byoc.mcp_call`, and `mcp.outcome`); there is no
factory-wide `/api/events` route.

[Cost checkpoints](../../src/server/slices/runs/costs.ts) preserve measured usage. A bounded
[startup pass](../../src/server/slices/runs/hydrate-costs.ts) can fill gaps without blocking
readiness. [Insights](../../src/server/slices/insights/reads.ts) projects this history into
summaries and paged drill-downs. [Attribution](../../src/server/slices/insights/attribution.ts)
intersects time, provider, model and stage on the same usage allocation. A
drill-down returns the selected contribution, range usage and whole-run usage
separately. Provider flows sum credits, not overlapping counts of runs or
sessions. For **Exclude Unknown**, the summary groups known allocations
by stage within each run before counting runs or calculating averages.
The evidence grid totals only loaded rows. Missing usage is not zero. Run Cost
counts a session with both reported and missing credit checkpoints once, as
partly measured.
The [portal](../../src/web/slices/insights/InsightsPage.svelte) defers background
refresh during inspection. **Apply refresh** retains the filters and reloads
the first page. CSV and JSON downloads contain either the summary attribution
tables or the loaded run rows; a nonfinal page is marked `loaded_rows_only`.

### Share state across the owner's installations

Each installation keeps its own SQLite files. The [artifact store](../../src/server/slices/artifacts/github/service.ts)
uses a separate Git branch, not a shared data directory. [Metadata sync](../../src/server/slices/artifacts/metadata-sync/service.ts)
coalesces writes, checks remote changes and hydrates run snapshots. A mirrored run is
read-only. **Take over** verifies ownership and advances the ownership epoch with a
conditional write; the prior instance checks ownership before further writes.
The [snapshot](data-model.md#artifact-branch) retains scope holds, the
original planner and piece baselines, current reviews and decision history.
Sync rejects lost attempts, lower fix counts and reopened finished pieces.
A verified higher epoch still stops the previous writer. If the new record
cannot restore known progress, the previous installation keeps its evidence
read-only until it receives a corrected snapshot.

Taking over rotates a hold's ID, not the commits to compare. A review
hold must match its round and reviewer. For an unpublished local turn,
Recheck verifies the original checkout commit before the next normal tick
rebuilds a missing private clone. A prior installation's fix request is
**not** a new authorization. The engine checks the original decision's
effect subject and follows a confirmed mention even if the session lost its marker.
For an unspent request it checks the live head and evidence before offering
a fresh decision. Hosted resume checks an accepted verdict against its
published document, not the latest PR head or just the number of findings.
See [run takeover](diagrams/s14-run-takeover.md).

Classic Git keeps full issues and discussion in Git. Its [checkpoints](../../src/server/slices/runs/local-checkpoint.ts)
reference immutable plan, plan decision, piece decision and verdict records.
When a stale command
withdraws or refreshes a decision, the factory flushes the committed change
before returning the error. It records no success receipt for that command.
[Recovery](../../src/server/slices/runs/local-recovery.ts)
verifies commits and prior writes before an explicit claim or retirement. Separate
copies cannot coordinate writers. Stop the earlier instance first.

### Schedule a job

[Jobs](../../src/server/slices/jobs/) are recurring or manual Copilot work, not issue runs.
The scheduler checks the job's runtime and output policy, then claims scheduled slots
on the artifact branch so multiple installations do not all run the same occurrence.
Factory-managed jobs save reports or issue drafts on that branch. Publishing a
staged issue is a separate owner action. A [GitHub-managed job](../../src/server/slices/jobs/runtimes/github-managed.ts)
instead opens a tracking issue with the job instructions and assigns it to Copilot
to request a draft PR. It does not wait for a separate **Publish** action.
BYOC is a valid contract value, not an available scheduled-job executor yet.

In the [job workspace](../../src/web/slices/jobs/JobsPage.svelte), **Last Run** follows
the newest execution. **Last job runs** can pin an older result while the job
continues to update. Output search and copy include both the execution summary
and its report. Search and auto-follow belong to one connection, job and
execution. Draft publication targets that execution, not whichever
one happened to finish most recently. Reopening a job restores the newest
instruction version with unsaved edits or a change note. The editor identifies
that version as historical if another version has since been saved. The editor
compares edits with the selected version and restores it on **Discard edits**.
Saving from a historical version creates a new version.

### How a pass gets its instructions

The [build tool](../../scripts/generate-run-prompts.mjs) renders reviewed
[POML sections](../../prompts/runs/) into native [role packages](../../agents/),
typed run instructions and BYOC skill variants. The generated files are
committed so tests and source launches do not need a build. Generation
checks required and optional sections against the same text limits as
dispatch. Neither the server nor the runner interprets POML. See
[ADR 0035](../adr/0035-author-run-instructions-in-poml.md).

At dispatch the adapter selects the assignment and handoff. The
[fact binder](../../src/server/slices/runs/instructions/pass-facts.ts)
adds the current paths, heads, evidence and feedback. The [renderer](../../src/server/slices/runs/instructions/blueprint.ts)
checks the blueprint, fences untrusted inputs and measures the complete
Markdown instruction, including BYOC tool and scope guidance. Only eligible
narrative text may be shortened. Plan and verdict validators, write guards
and owner decisions still determine whether the run can proceed.

The [run store](data-model.md#runs) records each piece's starting commit with
its first implementation session. A retry does not replace that baseline.
The local scope command compares a piece with its prepared commit. Only a
fix command permits an empty diff; this helper does not authorize publication.
For new reviews the [verdict validator](../../src/server/slices/runs/instructions/verdict-v2.ts)
requires a finding linked by `criterionIndex` for every failed acceptance check.
An independent blocking regression need not reference a criterion. The fixer
gets the review path for the full evidence, plus fenced findings, check failures,
native feedback and guidance when available. Classic Git recovery still verifies
older verdicts against the recorded documents without requiring new links.

The [resolver handoff](runtime-capability-matrix.md#instruction-handoff)
binds both commits, the approved plan summary when available, the previous
failure and owner guidance. The resolver must ask before choosing between
incompatible behaviors. Only GitHub-managed work can repair an already
integrated base. Local and BYOC work requires a prepared merge.

The [local workspace](../../src/server/slices/runs/runtimes/factory-managed/workspace/workspace.ts)
reconstructs Git's untouched merge tree from the two commits. It checks the
resolver's edits against the actual conflicts before committing and checks the
commit and its parents before publishing, including after restart. This excludes
unchanged inherited files. The [remote check](../../src/server/slices/runs/github/mergeability.ts)
protects the plan and reviews without treating a PR file list as a conflict
list. A protected change counts as inherited only if the base alone changed
that path since the common ancestor and the result retains the base version.
Both rename paths count. GitHub does not expose the runner's or cloud
agent's unmerged index.
Ancestry, file checks and passing tests cannot establish semantic intent.

## Building blocks

Code across `src/shared/`, `src/server/` and `src/web/` is organized into vertical slices
around a thin acyclic kernel ([ADR 0032](../adr/0032-vertical-slice-architecture-across-shared-server-and-web.md),
enforced by [architecture-rules.ts](../../src/server/core/architecture-rules.ts)).

| Code | Responsibility |
|---|---|
| [server/core/composition](../../src/server/core/composition/) | Managed runtime, portal slice wiring, HTTP route registration and background worker lifecycle |
| [settings](../../src/server/slices/settings/) | Setup, owner binding, instance settings, device authorization, desktop sidecar and instance identity |
| [identity](../../src/server/slices/identity/) | Sessions, grants (`runner_copilot_grants` included), credential vault and Copilot catalog |
| [repo-connectors](../../src/server/slices/repo-connectors/) | Hosted profile metadata, Classic Git host selection, local bindings, tracker and conditional Git writes |
| [repositories](../../src/server/slices/repositories/), [issues](../../src/server/slices/issues/), [pull-requests](../../src/server/slices/pull-requests/) and [artifacts](../../src/server/slices/artifacts/) | Provider reads, Sync, issue drafting/editing, documentation selection, attachments and artifact-branch metadata sync |
| [runs](../../src/server/slices/runs/) and [insights](../../src/server/slices/insights/) | Engine, `github-managed`/`factory-managed`/`byoc` phase handlers (`src/server/slices/runs/runtimes/byoc/`), unified activity, costs, Insights projections, prompt construction and document validation |
| [tasks](../../src/server/slices/tasks/) | Earlier single-session task records and explicit development trials, not normal issue-run dispatch |
| [agents](../../src/server/slices/agents/), [skills](../../src/server/slices/skills/), [plugins](../../src/server/slices/plugins/), [mcp-servers](../../src/server/slices/mcp-servers/) and [loadouts](../../src/server/slices/loadouts/) | Versioned customization stores, tool listing, default loadouts (`default_loadout_plugins`) and pinned per-run loadouts ([run-store.ts](../../src/server/slices/loadouts/run-store.ts)) |
| [mcp-gateway](../../src/server/slices/mcp-gateway/) | Factory MCP Gateway for BYOC remote HTTPS MCP servers: 7-step authz, live schema-hash checks (`TOOL_CHANGED`), vault secret injection, metadata-only `byoc_tool_audit`; refuses local stdio with `SANDBOX_UNAVAILABLE` |
| [runners](../../src/server/slices/runners/) and [src-byoc](../../src-byoc/) | Pairing, runner registry, Copilot grants, worker metadata, durable `byoc_leases`, oldest-ready-first scheduler, token broker, built-in tools & `byoc_questions`, Rust `factory-gateway`, and `factory-runner` ([session_manager.rs](../../src-byoc/runner/src/session_manager.rs), SDK MCP shim, `gitoxide` + `push.git`) |
| [server/core/persistence](../../src/server/core/persistence/) | Application migrations (`v51`), instance lock and SQLite database lifecycle |
| [server/core/telemetry](../../src/server/core/telemetry/) and [web/shell/telemetry](../../src/web/shell/telemetry/) | OpenTelemetry (including `byoc.lease`, `byoc.token`, `byoc.mcp_call`, `mcp.outcome`), sanitization, NDJSON output and optional OTLP export |

[Server bootstrap](../../src/server/core/bootstrap.ts) checks `OTEL_SDK_DISABLED`
before loading the Node SDK, exporters and HTTP instrumentations. When enabled,
registration still finishes before Fastify loads ([T2](diagrams/t2-telemetry-flow.md)).
The [branch metadata validators](../../src/shared/slices/artifacts/branch-metadata.ts)
reuse compiled schemas for exact matches without sharing mutable schema bytes
between callers ([S13](diagrams/s13-artifact-sync.md)).

## Deployment

| Entry point | Process and storage |
|---|---|
| `npm start` | Compiled Node server on loopback. Development only. Defaults to `data/` beside `dist/`. |
| [Containerfile](../../Containerfile) | Non-root Linux image behind HTTPS ingress. Private `/data` mount, HTTP port 3000 by default, bundled Rust gateway. |
| [Desktop](../../src-tauri/) | Tauri shell and native proxy. The supervisor starts a Node sidecar on an ephemeral loopback port and supplies the channel token and native vault key. |

`factory-gateway` runs as a child process exchanging NDJSON with Node on private
standard input/output pipes and reaching `factory-runner` over `iroh 1.5.0` QUIC
(direct, hole-punched, or relay fallback). This **runner link** carries leases,
loadouts, tokens, events, questions and `tool.call` frames; the separate
[Factory MCP Gateway](../../src/server/slices/mcp-gateway/) inside Node authorizes and
executes remote HTTPS MCP calls with vault secrets.

## Where the design goes further

- [ADR 0010](../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md)
  defines three runtimes (`github_managed`, `factory_managed`, `byoc`); all three can
  now start GitHub.com issue runs. BYOC v1 ships single-branch / single-PR parity
  ([ADR 0019](../adr/0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md)
  2026-12-13 amendment); multi-PR per-piece swarm filing, cross-restart session parking
  (`parkedSessions: 0`), visual evidence screenshots for BYOC runs, BYOC scheduled jobs,
  and Azure DevOps BYOC execution remain deferred.
- Remote HTTPS MCP servers run through [src/server/slices/mcp-gateway/](../../src/server/slices/mcp-gateway/)
  ([ADR 0017](../adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md)).
  Local stdio MCP servers return `SANDBOX_UNAVAILABLE` (`LOCAL_MCP_UNSUPPORTED` in
  loadout previews) until the [ADR 0023](../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md)
  OS-level process-sandbox proof passes.
- [ADR 0030](../adr/0030-factory-managed-local-sdk-orchestrator.md) describes the
  multi-phase local implementation, including shell tools and bundled role packages.
  It is a proposed amendment, not a change to the acceptance status of ADR 0010.
- The stored Team runs policy and automatic Sync settings exist even though
  [ADR 0011](../adr/0011-one-owner-per-factory-and-every-capability-on.md) directs new
  work away from switches. The single owner grant, persistent drafting conversations,
  unified factory-wide event hub and migration ledger are proposals, not operational
  dependencies.
