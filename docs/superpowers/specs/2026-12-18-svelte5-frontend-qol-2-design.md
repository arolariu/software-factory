# Svelte 5 portal: protecting work and reviewing evidence

**Date:** 2026-12-18

**Status:** Approved by the owner for implementation planning on 2026-12-18; not shipped.

**Baseline:** `a126fd19`. This is the **second** set of 100 improvements. `Q001` through `Q100`
are the December 18 audit IDs, not the numbers in the [December 17 specification](2026-12-17-svelte5-frontend-qol-design.md)
or its [plan](../plans/2026-12-17-svelte5-frontend-qol.md). The requirements below stand alone.

## Intent

The owner often has several runs moving in different repositories, one draft open and
another one parked. They need to know which work an action affects, which evidence
they are looking at and what will survive an interruption. Make it safe to act quickly
without turning every interaction into a confirmation.

Build on [Production Proof](https://github.com/arolariu/software-factory/blob/e228187ca63431185861c5408e6a2648e1c68736/docs/superpowers/specs/2026-12-15-portal-production-proof-design.md), the
[product constraints](../../../PRODUCT.md), [design system](../../../DESIGN.md) and
[glossary](../../../GLOSSARY.md). The portal already has shared dialogs, toasts,
tooltips, keyboard shortcuts, draft recovery, scope, file previews and activity
streaming. The goal is better behavior at their edges, not another copy of each.

### Outcomes and non-goals

- A consequential choice identifies the target, what changes and what is left alone.
  Canceling, browsing, filtering, previewing and comparing perform no implied writes.
- A refresh does not quietly replace a selection, abandon a recoverable edit, move a
  target under the pointer or present incomplete evidence as complete.
- A keyboard user can get from a pending item to the relevant evidence and return.
  Improve dense views without changing the rail, page hierarchy or default density.
- No new framework, UI kit, dependencies, persisted private state, feature flags,
  background polling loop, database migration, API contract or runtime capability.
  This is not a redesign, a new role system, an automated reviewer or auto-merge.
- The audit was source-based. Its priorities estimate the cost of mistakes and friction,
  not incident frequency. The scenarios below require browser verification during
  implementation; they are not assertions that an end-to-end test already passed.

## Approaches

| Approach | Trade-off | Decision |
|---|---|---|
| Risk first, then related owner workflows | Reuses the existing shell immediately. Some screens get two passes, but the costliest mistakes are addressed before conveniences. | **Chosen by the owner.** One specification and one implementation plan covering all 100. |
| Complete each journey in order | Fewer repeat visits to a screen, but disconnect, secret removal and merge protections could wait until late in delivery. | Not selected. |
| Rebuild shared controls first | Useful when introducing a design system. Here it would delay isolated fixes and risk replacing already tested behavior. | Not selected. |

This is a full project. The proposed breakdown is eight reviewable waves, not eight
deployments. A contains every P1. B-G deliver all P2 items. H delivers all P3 items;
"exploratory" is a priority, not a switch or an exclusion. Within each table **S** means
a local control, copy or style change, **M** coordinated state or interactions and
**L** a multi-view workflow. The codes are stable even when delivered out of order.

| Wave | Outcome | Count | Priority |
|---|---|---:|---|
| A | Protect work, authority and decisions | 10 | P1 |
| B | Make shell feedback and navigation predictable | 15 | P2 |
| C | Triage work without losing context | 17 | P2 |
| D | Author, compare and attach safely | 10 | P2 |
| E | Launch, answer and inspect the right revision | 13 | P2 |
| F | Read activity and costs accurately | 8 | P2 |
| G | Operate jobs, connections and customization stores | 14 | P2 |
| H | Add focused discovery and comparison workflows | 13 | P3 |

## Shared behavior

### Existing boundaries

Follow accepted [ADR 0002](../../adr/0002-frontend-svelte-static-app-on-the-factory-origin.md),
[0010](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md),
[0011](../../adr/0011-one-owner-per-factory-and-every-capability-on.md) and
[0026](../../adr/0026-owner-initiated-in-portal-pull-request-merge.md). Use the
[architecture map](../../architecture/README.md), [runtime matrix](../../architecture/runtime-capability-matrix.md),
[run contracts](../../../src/shared/slices/runs/schemas.ts) and [current constants](../../../src/shared/slices/runs/constants.ts)
for actual availability. Relevant proposals include [0014](../../adr/0014-work-items-are-drafted-offline-and-published-through-the-connector.md),
[0016](../../adr/0016-plugins-reach-byoc-sessions-through-pinned-loadouts.md),
[0017](../../adr/0017-byoc-sessions-call-mcp-tools-through-the-factory-gateway.md),
[0018](../../adr/0018-runs-follow-one-state-machine-and-write-through-one-effect-ledger.md),
[0019](../../adr/0019-byoc-runs-dispatch-sessions-to-one-runner-within-an-account-limit.md),
[0020](../../adr/0020-the-factory-polls-platforms-and-pushes-events-to-the-portal.md),
[0023](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md),
[0029](../../adr/0029-scheduled-jobs-on-the-artifact-branch.md),
[0031](../../adr/0031-vendor-neutral-opentelemetry-with-unified-console-sink.md),
[0032](../../adr/0032-vertical-slice-architecture-across-shared-server-and-web.md) and
[0034](../../adr/0034-classic-git-local-repositories.md). No ADR status or accepted decision changes.

- Use the same-origin Svelte portal and existing typed operations. Shell infrastructure
  owns presentation, navigation and lifetimes. Slices own data, target identity, action
  eligibility and domain copy. Only [AppShell](../../../src/web/shell/AppShell.svelte)
  composes slice values into the shell. Do not import server code into the app.
- Render available capabilities and effective launch inputs, not a new switch on
  runtime names. Do not choose another runtime, enlarge access or infer permissions
  from a preview. Classic Git uses factory-managed issue runs on a trusted host.
  Owner loadouts apply only to BYOC; scheduled BYOC execution and local stdio MCP
  remain unavailable. Drafting does not acquire tools.
- Respect [trust boundaries](../../architecture/threat-model.md). Treat uploaded,
  platform and generated material as data. Keep the existing sanitizer, same-origin
  image allowlist, clipboard fallbacks and download protections. Never put new free
  text, file paths, preview content, private choices or secrets in URLs, browser
  history, durable browser storage, telemetry, logs, snapshots or test output.
  Use synthetic non-sensitive data. No tokens, authorization codes or secret values
  in feedback. Display and copy an active code only in its existing approval flow.

### Interaction contracts

1. **Confirm a specific action.** A slice captures stable identity and the applicable
   revision or ownership before opening the existing [confirmation](../../../src/web/shell/feedback/confirm.svelte.ts).
   Cancel is first and safe. Escape/backdrop cancel unless busy. A competing prompt
   never inherits an earlier answer. After awaiting, check lifetime, current access,
   subject, eligibility and revision again. On change, explain and require review,
   never retarget. Dispatch once through the owning operation. Return focus to the
   trigger or nearest surviving heading/action. Do not expose raw IDs as the only label.
2. **Protect work without blocking revocation.** Use [in-memory owner and connection stores](../../../src/web/shell/context.ts)
   and active [leave guards](../../../src/web/shell/routing/navigation.svelte.ts).
   Recoverable drafts and navigation bookmarks are separate. Parked drafts disappear
   on reload, confirmed sign-out, owner change or loss of the relevant connection.
   Drop corresponding local selections, notices, delayed callbacks and comparisons
   too. A transient read error is not sign-out. Never keep a stale permission alive
   to finish a dialog or preserve an edit.
3. **Reads and writes have different recovery.** Abort superseded reads, reject
   late responses and retain usable data with a stale label where permitted.
   Unknown write outcomes require the operation's existing same-request replay
   or reconciliation, never a second logical write. A rejected read, unavailable
   source, empty current result and partial list have distinct wording.
4. **Use the least intrusive feedback.** Put prerequisites or errors beside the
   relevant field; use a persistent banner for wider conditions, a toast for a
   transient result and local Undo, a tooltip for secondary text and a popover for
   interactive help. Do not hide the only recovery action on hover. Announce changes
   once, not on every timer tick. Reserve solid red for a destructive confirmation,
   amber for an owed decision, violet for selection. Keep focus independent of both.
5. **Preserve the workbench.** Keep ruled lists, stable rows, local scrolling,
   tabular numeric values, platform-aware key labels and reduced-motion behavior.
   Respect IME composition, nested dialogs, editable targets, shortcut policy and
   modified link clicks. Reuse existing subscriptions, Svelte runes and attachments;
   new observers, timers, object URLs and listeners have explicit cleanup.

## Acceptance requirements

### A. Protect work, authority and decisions

Land the five small safeguards before the five coordinated changes. Changes to
confirmation text are not permission changes.

| ID | Size | Behavior and acceptance |
|---|:---:|---|
| Q031 | S | **Minimize draft** hides the composer, cancels outstanding AI and retains the current editable draft. **Discard draft** confirms nonempty work including prompt-only, labels and uploads. Cancel preserves everything. Only confirmed discard drops that connection's draft and requests existing cleanup; report uncertain cleanup. Empty drafts close without a prompt. |
| Q059 | S | **Merge readiness** is evidence, not the existence of a SHA. In detail, distinguish closed/merged, conflicts or rules, failed/pending checks, unknown, draft and verified ready. Show draft promotion separately. A blocked, missing or indeterminate live result never claims readiness. Preserve the existing server-authorized action, local preconditions and explicit revision/method confirmation. |
| Q071 | S | **Raw log contrast.** Keep the intentionally dark raw surface. Provide local foreground and focus colors for loading, empty, error, trimmed and interactive states. The current muted/background and inset-focus/background pairs measure 2.75:1 and 2.59:1. Verify normal text at least 4.5:1 and meaningful focus boundaries at least 3:1, including hover and selection. |
| Q087 | S | **Disconnect repository** names the connection and warns that access and unsaved drafts may be lost, not that upstream data is deleted. Cancel performs no revoke. Confirm affects only the reviewed connection. Actual access loss is never delayed by the prompt. |
| Q097 | S | **Remove secret** and plugin **Clear** confirm using reference name, server/target and known affected setting names, not values or header contents. Distinguish unreferenced from unknown. Cancel sends no mutation. Verify both entry points, including an intervening target change. |
| Q014 | M | **Reload when ready** checks active edits and parked drafts, not queue positions. Review drafts lists affected work areas with safe return actions, not text previews. Staying keeps the build notice and drafts. Only an explicit reload choice discards work. A bookmark alone does not prompt. Preserve the native browser unload guard. |
| Q026 | M | **Review stop targets** lists every selected eligible run by repository, issue and distinguishing attempt, marking those outside current filters. Show visible and hidden counts and **Keep visible only**. With three selected and one visible, no unseen target is stopped without specific review. Revalidate against the latest data, not a paused display. |
| Q028 | M | **Resolve duplicate runs** uses the same target confirmation in Issues and run detail, including two mirrored runs. Identify the selected and untouched attempts with device labels where known; fall back to unambiguous attempt references. Cancel or a changed pair sends nothing. Keep local stop and authorized remote-stop operations distinct; never take over implicitly. |
| Q046 | M | **Undo AI edit** in the edit dialog tracks before/applied values for each actually replaced field. Restore only those fields. If a later manual edit would be lost, name it and ask first; cancel keeps it. Preserve unrelated assignees, label selections and subsequent changes. No save on Undo. |
| Q081 | M | **Run now** with unsaved contract, instructions, change note or a historical version on screen shows the latest saved version, repository, branch, runtime, output and external effect. Offer **Run saved job** or **Keep editing**. Do not save drafts or run the historical text. Invalidate a changed selection or observed saved revision. |

Examples of the information hierarchy, not additional screens:

```text
Stop 3 runs?  1 visible, 2 hidden by filters
  repository / issue / attempt                         visibility
  [Keep visible only]                [Cancel] [Stop 3 runs]

Run the saved job?  v4 / target branch / output
  The edits in this window are not included.
                               [Keep editing] [Run saved job]
```

For Q014, include live recoverable work not yet parked on teardown. Keep only a
work-area label and approved navigation target alongside the existing draft, not
a second copy. Review does not discard the active editor to get to another draft.
For Q059, distinguish the server's `merge_ready` request for an owner decision
from the live PR status. The [merge flow](../../../src/web/slices/runs/components/RunMergeDialog.svelte)
must still bind the head, and for local Git the reviewed base and ownership epoch.
For Q081, the [trigger contract](../../../src/shared/slices/jobs/schemas.ts) accepts a
request ID, **not** an expected job version. Describe the latest saved definition
as last observed; do not promise an atomic version lock. When saved state is
unavailable or known stale, refresh before reviewing it. Do not repeat an
unconfirmed manual run.

**Limits of confirmation.** Disconnect and secret removal are not versioned
deletes. For Q087 and Q097 check the last observed non-secret metadata again at
confirmation, including repository identity and account binding as available, or
server ID, target, reference name, version and change time as available. An observed
reconnect, remount, loss of access or change invalidates the prompt. Do not infer
that IDs cannot be reused. These checks protect against stale UI, not a concurrent
change invisible to the portal. No new request fields or atomicity guarantees.

### B. Shell feedback and navigation

| ID | Size | Behavior and acceptance |
|---|:---:|---|
| Q001 | S | **Palette scope.** Advertise actions and runs as well as pages and repositories. Leading `run:` includes Runs and Needs You, `repo:` repositories, `>` actions. Trim the prefix and apply the existing ranking within eligible groups. Empty suffix shows that group; ordinary queries are unchanged. |
| Q002 | M | **Stable palette selection.** Preserve the active command ID across polls, keep it in view and update the accessible active descendant. If it vanishes, clear activation and require a new choice; Enter cannot act on the replacement index. A deliberately edited query still starts at its first match. |
| Q004 | S | **On this page** leads the shortcut reference with applicable list, file and editor commands. Show actual modifiers and active policy, derive the full destination list from the key map and avoid advertising unavailable commands. Keep help usable while signed out. |
| Q005 | S | **Repository counts.** Name both quantities, e.g. "2 need you / 6 in flight", without relying on color. Suppress or qualify unverified numbers. A checked zero is not an unchecked repository. |
| Q007 | M | **Elsewhere** expands the cross-scope notice into links to still-authorized waiting runs without widening the current queue. Keep Show all. Back restores original scope, query, position and focus. Include Overview and Runs as well as shared notice consumers. |
| Q009 | M | **Check remaining repositories** operates on a bounded snapshot of unchecked eligible connections, one at a time, skipping in-flight checks. Show progress and individual outcomes. Revalidate each target; unresolved checks remain actionable. Do not reconnect or repeatedly check successful entries. |
| Q010 | S | **Classic Git onboarding.** Offer the existing host selection alternative alongside GitHub.com and include it in Information and runtime comparisons. Explain local review, the trusted host, separate clone, factory-managed only and no hosted checks. Do not imply a fourth runtime. |
| Q011 | M | **Pause toast lifetimes** while hidden, obscured by a modal, hovered or focused. Resume only when every reason clears. Keep the remaining duration and visible progress consistent. A second modal or repeated message cannot restart an already consumed action. |
| Q013 | S | **Banner order.** Keep unconfirmed-edit rescue and connectivity recovery ahead of build notices. Condense, do not discard, lower-priority messages. Test all three at once; do not replay announcements on unchanged polls. |
| Q015 | S | **Confirmation descriptions.** Associate the short consequence with the dialog's accessible description, separate from its title. Keep longer details navigable without reading them twice. Verify cancel-first focus, nested dismissal and focus return. |
| Q016 | M | **Anchored help.** Hide a tooltip when its trigger leaves the viewport or nearest clipping scroll region. An anchor partially in view still works. Do not break interactive popovers, Escape precedence or modal-local help. |
| Q017 | S | **Palette focus.** A distinct visible input focus ring remains with zero, one or many results, independently of the highlighted result. |
| Q018 | M | **Forced colors.** Keep current tab, keyboard focus, unsaved state and disabled controls distinguishable using system colors, borders, text or glyphs, not shadows or fills alone. Test horizontal and vertical tabs. |
| Q019 | S | **Splitter persistence.** Resize live in bounds, commit at most one changed preference per completed drag, cleanly finish lost capture, and cancel an interrupted gesture without a stale write. Preserve arrow, Home, End, Enter and double-click behavior. |
| Q020 | S | **Scrollbars.** Prefer native dimensions and system colors, or a visible high-contrast thumb. Keep independent panels reachable by keyboard, no page-wide overflow, and no forced thin track in contrast or coarse-pointer modes. |

Use the [shell pulse](../../../src/web/shell/shell-pulse.svelte.ts) for attention;
do not sum multiple requests into a misleading run count. For Q009 a resolved
promise alone is not evidence of success. Use the returned access state or report
that it could not be confirmed. The shell must keep the operation alive if an
access update remounts the current page, but never across a session change.

### C. Triage and work queues

| ID | Size | Behavior and acceptance |
|---|:---:|---|
| Q021 | S | **Incomplete coverage.** With one checked and two unchecked repositories, every empty Overview headline qualifies the result as "None in checked repositories" or unknown. With none checked, show no verified zero. Keep the all-clear only for complete coverage. |
| Q022 | S | **Time semantics.** Group in-flight work and requests under "Right now" and clearly associate the range with period metrics, not live occupancy. Retain first-decision visibility at laptop size. |
| Q023 | S | **Request counts.** Name requests and distinct runs separately. Three decisions across two runs display as such; a run-level stepper says "Run 1 of 2 with decisions" and goes to the other run. Actions do not inflate decision counts. |
| Q024 | M | **Additional requests.** Turn `+N more` into a keyboard-accessible disclosure with individual labels and existing destinations, including external and reconnect paths. Opening it performs no command. Preserve the first action. |
| Q025 | S | **Waiting on me longest.** Use the oldest pending item timestamp per run, not last update. Show wait age separately; keep grouping, put undated/no-request rows last within their group and provide a stable tie-break. |
| Q027 | M | **Bulk results.** Show processed/total and per-target accepted, refused, unconfirmed or not sent. Link to inspect the affected run. Never claim a stop completed on acceptance, nor automatically resend. Do not replace a partial result with a success toast. |
| Q029 | S | **Private filter copy.** When search or selection is active, explain that Copy view link includes safe facets, not search or selection. Round-trip the new sort as well; do not mutate the current address while typing. |
| Q030 | S | **Finished matches.** When only finished runs match a search, offer "Show N finished matches" without reopening a deliberately closed group or moving focus. |
| Q032 | S | **Reset filters** in Issues and PR filtered-empty states clears query and local facets only. Undo restores the exact previous set in that same live scope/view unless superseded. No refetch, state-tab change or navigation. |
| Q033 | M | **Why this matched.** If only the hidden issue author or PR branch matched, add a short labeled, highlighted excerpt. Use plain text. Do not add height to ordinary unfiltered rows. |
| Q034 | M | **Stable disclosures.** On a same-scope background refresh keep the authorized issue/PR, focused action and reading position anchored. Defer visual reordering during inspection, not access loss. An actually removed record yields a notice and adjacent focus; an incomplete page is not proof of removal. |
| Q035 | S | **Retry details** reloads only the failing expanded issue. A late result after switching records or losing access cannot replace the new detail. |
| Q036 | M | **Refresh discussion** after a Classic Git revision conflict reloads the current thread in place and preserves the unsent comment for review. Require a new explicit post against the new revision. If now closed, allow local rescue but not posting. |
| Q037 | M | **More comments.** Start with five. Reveal any already loaded overflow before following `commentCursor`. Preserve provider order, merge by comment ID, keep the reading anchor, show end/failed-page retry and never replace an in-progress comment. |
| Q038 | M | **Sync failed repositories only.** From the latest manual batch retry only definitely failed, still checked, in-scope, idle targets on owner request. Do not resubmit completed, pending, unknown or already syncing operations. Retain successes and report per-repository results. |
| Q039 | S | **Hidden PR filters.** Show how many extra filters are active when collapsed, expose removable conditions and explain contradictory Draft/status selections. Offer to clear the specific conflict; never silently drop an intentional filter. |
| Q040 | M | **Run lookup state.** Replace the disabled PR run placeholder with Loading, No run or Unavailable. When unavailable, provide one retry for the association read only. Preserve filters, expansion and the existing single-flight behavior. |

Reuse [queue navigation](../../../src/web/shell/context.ts), [pending destinations](../../../src/web/slices/runs/control-room-client.ts),
[snapshot buffering](../../../src/web/slices/runs/stable-snapshot.svelte.ts) and
[scoped sync outcomes](../../../src/web/slices/workbench/scope-sync.ts).
Keep a stable connection plus record key, not an array index. A view change, owner
change or confirmed loss of access invalidates pending navigation or undo. Treat a
transport error after dispatch as unconfirmed even when a wrapper says "not started".

### D. Authoring and attachments

| ID | Size | Behavior and acceptance |
|---|:---:|---|
| Q042 | S | **Honest AI progress.** Replace timer-generated percentages and invented stages with indeterminate progress and elapsed time. Announce start, a single slow-request message and completion/cancellation, not seconds. Cover create and edit. |
| Q043 | M | **Cancel generation** is reachable during whole-draft AI in both editors without leaving. Abort the underlying read and timers, restore the prior editable text and undo state, unlock controls and ignore late output. Cancellation says nothing about stopping remote execution. |
| Q044 | M | **Context limit.** At the 20,000-character AI boundary show included and excluded lengths, not a capped counter alone. For 21,000 ASCII characters name the 1,000 omitted. Never silently replace the omitted suffix; see below. |
| Q045 | M | **Selective application.** In the edit dialog opt into individual proposed title, description and labels or apply all eligible fields. Compare against current values, preserve untouched fields and extra labels, and keep Apply distinct from Save. Undo covers only applied fields. |
| Q047 | L | **Conflicting issue edits.** Compare original, mine and latest host values without discarding the draft. Carry forward non-conflicting changes, require an explicit choice per conflict, revalidate and save only after review against the latest editable revision. Never enter this flow to bypass an uncertain write. |
| Q048 | M | **Attachment status.** Give each file a stable, named state and applicable recovery controls. Distinguish duplicate filenames. In a three-file batch with one interruption, only the affected item needs recovery; successful uploads are not resent. |
| Q049 | M | **Preview before upload.** Pasted and dropped screenshots remain local until explicit confirmation naming destination and repository visibility. Cancel writes nothing, inserts no placeholders and restores the caret. Do not intercept ordinary text, link paste or IME. |
| Q050 | M | **Attachment references.** Label confirmed images "In description" or "Uploaded only" based on parsed Markdown. Reinsert a selected upload at the caret with editable safe alt text and the original URL. Removing Markdown never claims to delete the branch object. |
| Q067 | M | **Readable comparisons.** In the shared line comparison fold long unchanged runs, retain three context lines at each change and let readers expand omitted context. Emphasize changed words in simple replacement pairs. Preserve signs, original text and oversized-input fallback. |
| Q068 | S | **Natural breaks.** Prefer separator breaks then an emergency wrap for long URLs, paths and branches in comments and plan feedback. Preserve whitespace and clipboard text. Do not force wrapping of source code in an explicitly unwrapped viewer. |

**Draft limits and conflicts.** The [issue schemas](../../../src/shared/slices/issues/schemas.ts)
distinguish full descriptions from bounded drafting requests. Never send an oversized
request. For a long description, explain prefix-only context before generation.
For a suggested description, preview the result with the exact omitted suffix retained
by default, or let the owner keep the original; replacing the whole body requires
explicit review of the omission. Do not split a surrogate pair. For HTML where
concatenation would be unsafe, preserve the original and require an explicit, sanitized
whole replacement. Validate the final full-body limit. Never omit content silently.

For Q047 use the editable fields and format returned by the host. Compare title and
description as fields; compare labels and assignees as unordered sets, using IDs
for people. If mine equals original use latest; if latest equals original or mine,
keep mine. Otherwise ask for a field choice (or a manual edit). A changed format,
withdrawn field or invalid option is not silently converted or sent. A closed or
no-longer-editable record permits local review only while authorized. A failed
refresh retains the draft. A new conflict restarts comparison against the correct
baseline. An unconfirmed PATCH stays locked to its original request and payload
until the existing recovery path settles it.

**Images.** Keep the explicit file-picker action with its existing upload warning.
For paste/drop use one review dialog per batch. Say "Repository readers can see
these images before you publish the issue." The [connection response](../../../src/shared/slices/repositories/schemas.ts)
does not disclose public/private visibility; never guess or fetch it separately. Apply the existing
[preflight and limits](../../../src/shared/slices/artifacts/attachments.ts) before
preview, keep unconfirmed files in the current component only, and release preview
resources on every exit. If an image cannot be decoded, explain and allow removal;
do not upload it implicitly. Confirm rechecks connection, batch, limits and editor
state before using the [upload path](../../../src/web/slices/issues/components/AttachmentStrip.svelte).
Do not broaden allowed Markdown image URLs. Ignore stale asynchronous callbacks.
Keep automatic cleanup on explicit draft discard distinct from deleting a reference.

An approved but unresolved upload keeps its retry bytes and request identity only
in the original live composer, not in a parked draft. Minimizing inside Issues is
not abandoning it. Preserve the existing leave guard: offer to stay and recheck or
explicitly abandon local recovery before navigating away. Explain that leaving
cannot undo an upload that may already have reached the branch. On teardown
release the bytes; on a same-page scope change never retarget an in-flight upload
or show its details in another repository. A confirmed receipt may follow the
existing owner/connection draft lifecycle. Never persist the local file.

### E. Launch, decisions and revision-bound evidence

| ID | Size | Behavior and acceptance |
|---|:---:|---|
| Q051 | S | **Start run** shows effective runtime, planner and applicable runner beside the one-click action. Base the summary on the actual launch input, never an assumed preference. Preserve Configure and the unavailable reason. |
| Q052 | M | **Custom run** calls its selector Planner model and previews each other phase's effective choice, including inherited, substituted or provider-controlled choices. Update on changes before submission. Do not promise a GitHub-selected model or label the merger as merge authority. |
| Q053 | S | **Retry loading options** in place for both launchers. Distinguish a read failure from missing prerequisites and link to the relevant setting when known. Preserve draft and instructions. A retry never creates an issue or starts a run. |
| Q054 | M | **Runner answers.** Name immediate actions as Send. When an answer is already typed, selecting a suggestion offers insertion at the caret, replacement or cancel. None submit until Send. Enforce length, current question identity, open state and one submission. |
| Q055 | M | **Conflict guidance.** Include unsent conflict instructions in the run's scoped draft and leave guard. Restore only for the same eligible attempt. Keep an unconfirmed retry's original payload and identity locked; do not silently start a new attempt on return. |
| Q056 | M | **Superseded feedback.** If unsent feedback is retired by a new revision, name the old and new revision and offer the corresponding comparison. If actionability alone changed, explain why the form closed. Do not show retired text on another revision or after revocation. |
| Q057 | M | **Request versus revision.** Place the previous revision's requested changes beside the new diff. Pair only adjacent revisions for the same run. Show no invented feedback or "addressed" verdict. Stack on narrow displays. |
| Q058 | M | **Skip impact.** Name the skipped piece and show affected downstream titles, ordinals and links to evidence, distinguishing direct and transitive dependencies. Handle repeated or missing IDs. Dependency display never authorizes a skip. |
| Q060 | M | **Changed comparison.** Invalidate stale file content and merge consent immediately. Describe changed head, base or uncertain revision using only known short refs. Offer **Review updated files** after a fresh read. Never reopen confirmation automatically. |
| Q061 | M | **Finding to file.** Link a finding to the exact verified path and optional line on the compatible revision. If identity, file or line cannot be established, explain the limitation and offer inspection of the currently listed file where appropriate. Never request arbitrary paths. |
| Q062 | M | **Hunk navigation.** Previous/Next change uses parsed hunk coordinates and the section caption when present, traverses pages and stops at the bounds. Label partial provider patches. No navigation controls in plain source or a patch without hunks. |
| Q063 | M | **Find in file** searches the entire loaded source or patch, not only 500 rendered lines. Show match position and scope, step across pages in both directions, avoid regex interpretation and perform no extra reads. Distinguish no match from missing data. |
| Q065 | S | **File position.** Show the index within the filtered paths. When excluded, retain the selected preview with "Current file outside filter" and Reveal, which clears the filter without refetching that file. Distinguish a removed file from an excluded one. |

Reuse the [launch builders](../../../src/web/slices/runs/api.ts), [run workspace](../../../src/web/slices/runs/RunDetailPage.svelte)
and [patch parser](../../../src/web/slices/runs/diff-lines.ts). Q051 concerns
the existing-issue Start run action. Preserve [publication then launch](../../../src/web/slices/issues/IssuesPage.svelte):
plain Create never starts work. Default Create and start publishes first, then
resolves launch options. Say that the issue remains created if launch fails.
Custom Create and start still verifies options before its explicit combined
submission. Retry loading options is a read; Retry starting run uses the existing
issue and start request, never another publication.

The `review.findings`
array contains paths and optional lines, not an independent attestation of the
reviewed head. Only make a direct location claim where the associated piece PR
and active PR agree on identity and head and the exact path is listed. Otherwise
identify the current comparison as such. Never guess from a basename, a previous
name or an unverified line offset. Use the existing `headSha`, `baseSnapshot`,
`fileId` and `fileProof` request. If the preview is partial or absent, provide
an honest handoff; do not bypass the 256 KiB per-content limit.

### F. Activity and cost evidence

| ID | Size | Behavior and acceptance |
|---|:---:|---|
| Q072 | S | **Attention vocabulary.** Use neutral labeled warnings for log warnings, missing parents, reconnecting streams and skipped schedule notices. Preserve error red and actual decision amber. Audit rendered state mappings, not class names alone. |
| Q073 | M | **Freeze view** pins the currently loaded activity window, visible entry and expansion state, even at 2,000 events. Count new matching events without shifting rows or retaining a second backlog. Resume with a fresh current snapshot and the existing stream lifecycle. |
| Q074 | M | **Show surrounding events** reveals up to two adjacent loaded events on either side of a match, plus its loaded parent when available. Mark context, preserve active filters and query, and do not include context-only rows in counts or downloads. |
| Q075 | S | **Export N matching events** uses a safe UTC time stamp and the actual filtered loaded events in chronological order. Preserve the JSONL format. With 18 of 200 matches export 18 records. No private values in the filename; disable for zero. |
| Q076 | S | **Small amounts.** Show measured zero, positive amounts below display precision, incomplete lower bounds and unavailable amounts distinctly across run summaries, Sessions and Cost. Test 0, 0.004, 0.04 and missing values. Never round a lower bound up. |
| Q077 | M | **Chart keyboard navigation.** One Tab stop per sparkline; arrows, Home and End move across dates. Announce the active bucket. Enter/Space keeps the existing drill. Escape dismisses detail and tip placement respects viewport edges at high zoom. |
| Q078 | M | **Cost bands.** Label the visible dots as a subset when limited. Provide a normal-size, named action for every band to reach a selectable matching-runs list including paged results. Do not require targeting a 7.5 px dot or claim a sample is exhaustive. |
| Q079 | S | **Credit scopes.** Explain at the evidence headers that two selected credits may be part of five in range and eight over the whole run. These figures overlap, not a sum. Preserve missing-value and loaded-only wording. |

Freeze is different from ordinary scroll pause. Keep at most the existing bounded
window and scalar sequence/count information, not a growing list of skipped events.
Show connection and frozen state independently. A filter that changes the server
query intentionally starts a new view; local search operates on the frozen window.
Clear or qualify the new-match count if the query changes. Authentication loss
overrides freeze. [Activity](../../../src/web/slices/runs/components/RunActivityTab.svelte)
and [Insights](../../../src/web/slices/insights/InsightsPage.svelte) keep their
existing access, paging and refresh rules. A measured tiny amount can read
`< 0.01` when complete; a tiny incomplete amount must express a positive lower
bound, not imply the final total is below 0.01.

### G. Jobs, setup and customization

| ID | Size | Behavior and acceptance |
|---|:---:|---|
| Q082 | M | **Job compatibility.** New and edited jobs show which output a runtime can execute and suggest one valid alternative. Preserve the owner's choices, distinguish saving a definition from executing it, expose selected controls to assistive technology and never auto-switch. |
| Q084 | S | **Skipped schedules.** Explain a known reason with a next action and time. For unknown reasons use neutral wording plus a technical disclosure. Do not retry the occurrence or display untrusted raw error text. |
| Q086 | S | **Discard staged draft** names the title, repository and pinned execution. Cancel retains it; confirm only resolves that pending draft. A change to the latest run must never select a different target. Publishing stays separate. |
| Q088 | S | **Classic Git registration.** Show remaining time from the selection's own expiry, not from when the page opened. At expiry disable confirmation, invalidate preview and explain how to register or pick again. Require reinspection of refs. |
| Q089 | M | **Runner readiness.** Present connection, Copilot grant, engine and capacity together with the most useful next action. Separate offline, authorization needed, unknown, engine unavailable and busy. Report observed availability, not guaranteed admission. |
| Q090 | S | **Copy approval code** for the runner's active GitHub device flow, with local success/failure feedback. Clear it when the flow changes, is canceled or expires. Do not confuse owner and runner grants or retain the code in notification state. |
| Q091 | M | **Review staged defaults.** Before saving show changed roles only with old and new model names and any changed default runtime. Reset restores saved values. Model Save must not submit, reset or imply saving separate loadout edits. |
| Q092 | S | **Catalog search coverage.** Agents, Skills, Plugins and MCP explain filtering over loaded entries while a cursor exists. A zero-match page offers Show more without clearing filters. Only a final, successfully read page can establish no matches. |
| Q094 | M | **Hidden characters.** Let the owner move to flagged locations, inspect a safe visible representation, preview stripping and undo that change in Skills and Agents. Respect raw/structured modes and later typing; no edit until explicit action. |
| Q095 | M | **Skill upload collision.** Before adding a new owner-skill version show added, removed and modified paths with bounded diffs against the exact latest version. Report binary, line-ending-only and oversized differences. Built-ins remain read-only; changed bases require renewed review. |
| Q096 | M | **Undo Remove file** restores that plugin draft file, contents, mode and prior position without discarding sibling edits. Only in the same editing session and base version. A path collision, save, discard or replacement invalidates Undo with appropriate feedback. |
| Q098 | M | **MCP Changes only** filters the listing review, not acceptance. Link to added, changed and removed tools, using the accepted definition for a removal. Preserve the full review, safe schema text and explicit acceptance of the entire current listing. |
| Q099 | M | **Tool budget.** Break down required versus optional selections and largest contributing servers by role. Count unique selected server/tool pairs, keep locked tools locked, distinguish unresolved selections and saved versus draft state. The 25-tool warning is advisory, not a cap. |
| Q100 | S | **Information search.** If label/title do not match, show a bounded highlighted excerpt from the first matching summary, evidence or field. Match opens the correct published topic; never include search text in copied addresses or storage. |

Use [existing job policies](../../../src/web/slices/jobs/constants.ts): factory-managed
reports or staged issues; GitHub-managed draft PR through a tracking issue; BYOC
definitions only. Keep [job](../../../src/web/slices/jobs/JobsPage.svelte) and
execution identities scoped to the connection. Do not execute or list tools to
inspect a definition. Use [saved loadout preview](../../../src/web/slices/loadouts/DefaultLoadouts.svelte)
for resolution, not speculative availability inferred from edited settings.

### H. Discovery and comparisons

| ID | Size | Behavior and acceptance |
|---|:---:|---|
| Q003 | S | **G chord guide.** A quiet non-modal hint lists valid second keys while the existing chord is pending. Clear it on completion, Escape, timeout, focus change into an editor or mode change. No key capture in Off mode. |
| Q006 | S | **Only repositories needing me** intersects attention and name search in the picker. At 30 repositories, clearing either condition preserves the other. Toggling does not select a scope or hide that coverage is incomplete. |
| Q008 | M | **While you were away** compares the last trusted snapshot before hiding with the latest authorized snapshot on return. List newly pending runs and observed stage changes once. No claims about missing rows or missed intermediate events. No extra polling, durable history or data across accounts. |
| Q012 | M | **Notification bursts.** At most three ordinary toasts visible. Collapse overflow into a keyboard-accessible disclosure with a count. Keep actionable/error entries reachable and pause hidden action expiry. Do not move a focused entry or revive consumed actions. Clear on session retirement. |
| Q041 | M | **Similar open issues.** Offer at most three local title matches from loaded, open issues in the selected checked repository only. Explain limited coverage, preserve the draft on inspection, never block creation or send the query to a service. |
| Q064 | M | **Viewed this revision** is an explicit local mark, never inferred from opening a file. Show next unviewed among filtered files and label partial lists. Key by run, base, head and file identity; reset on changes or loss of access. No approval or merge semantics. |
| Q066 | M | **Preserve line position** between Source and Diff using the first visible data line and true new-side coordinates. Across pages find that exact line. A deletion, omitted hunk or missing side explains the fallback; do not fabricate a correspondence. |
| Q069 | M | **Document orientation.** Highlight the current rendered heading in the existing outline. Return by keyboard to the originating outline entry after jumping. Duplicate headings work; reset on document change and keep heading text out of the URL. |
| Q070 | L | **Compare screenshots.** Pick two different allowed images from one gallery, assign Before and After, swap them, synchronize Fit/100% and pan, and show both captions. Provide keyboard controls, a narrow single-image toggle, an error state and focus return. No new image sources or uploads. |
| Q080 | L | **Compare two runs.** Pin exactly two loaded rows in one Insights result and show selected stage/model mix, session coverage, range and whole-run credits. Preserve loaded-only semantics. When coverage differs or data is missing, show the two readings, not misleading deltas. |
| Q083 | M | **Dual-zone schedule.** Pair the next three occurrences in job and browser zones with actual UTC offsets. Use the same instants, including spring gaps and repeated autumn times. Label identical zones once; handle invalid or empty schedules without inventing times. |
| Q085 | M | **Compare pinned with latest** for one job: instruction version, available input, duration, usage and bounded output differences. Identify truncation and missing metrics. Hold the compared pair stable when another run finishes; offer to update without changing the pin. |
| Q093 | M | **Agent completions.** Suggest names for the current comma-separated skill/tool token from authorized catalog data. Support keyboard acceptance and Escape, retain manual entries and label unknowns unverified, not invalid. No tool invocation, implicit loadout assignment or new catalog polling. |

**Comparison semantics.** In [the lightbox](../../../src/web/shell/ui/ImageLightbox.svelte),
pan by normalized scroll progress on each axis; a non-scrollable axis stays fixed.
Use two panes when the viewer has at least 720 CSS px of content width, otherwise
one pane with a labeled switch. Keep single-image navigation unchanged outside
Compare. For [Insights](../../../src/shared/slices/insights/schemas.ts), use only
the same query, access scope, reporting range, attribution policy and page chain.
Keep pins across append, clear on a new query, snapshot invalidation, refresh or
access change. Only compute like-for-like differences with complete values.
Do not derive elapsed time from `updatedAt`. For jobs, reuse the shared
[cron evaluator](../../../src/shared/slices/jobs/cron.ts); do not parse its display
strings, duplicate its scheduler or change scheduling or slot-claim semantics.

## Delivery and verification

The owner selected risk-first coverage of all 100. The wave boundaries, wording,
bounded list sizes, explicit file-picker exception, comparison controls, conservative
handling of missing evidence and use of existing APIs are approved design defaults. The
builder owns private helper names, exact spacing within existing tokens, equivalent
accessible wording, test grouping and decomposition under the source-file ceiling.
No authority, data-retention or external-write decision is left to the builder.

- For each ID, exercise the observable result and its failure, cancel or stale case
  where applicable. Assert absence of unintended writes and correct target/receipt
  on confirmation. Use existing colocated Vitest tests in Chromium and Playwright
  journeys with isolated synthetic data, not real accounts or repositories.
- Verify 1080 x 720 and 1440 x 900; preserve the first actionable decision and at
  least 18 and 24 ordinary PR rows respectively. At 616, 390 and 320 CSS px and
  200% zoom avoid page-wide overflow and unreachable actions. Test keyboard-only
  use, pointer interruption, forced colors, reduced motion and focus after refresh.
  Prefer 24 CSS px minimum targets or a properly spaced/equivalent control.
- Check the actual signed-in shell, a signed-out transition, partial reads and
  connection loss during a comparison, draft, action and background update.
  Observe at most one active Activity subscription per view and no new polling
  source. Verify keyboard names, focus and announcements, not screenshots alone.
- Follow [contributor checks](../../../CONTRIBUTING.md) and the
  [architecture rules](../../../src/server/core/architecture-rules.ts). Keep separate
  95% coverage gates, allowlist new build/test files and update the architecture
  overview, decision index, diagrams and vocabulary when behavior ships. Do not
  describe this proposal as current behavior. A wave is done only with evidence
  for its IDs; the implementation plan must map every ID exactly once.
