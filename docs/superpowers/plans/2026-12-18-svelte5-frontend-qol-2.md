# Svelte 5 Portal QoL: Second 100 Improvements Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver all 100 December 18 portal improvements, starting with the ten safeguards against lost work, unintended actions and misleading evidence.

**Architecture:** Extend the existing Svelte shell for presentation, scoped navigation and lifetimes. Leave policy, immutable action targets and data transformations in the owning slice, using existing same-origin reads and commands. Work in the eight approved waves below; the final wave is in scope, not feature-gated.

**Tech Stack:** Node `24.22.3`, npm `12.2.3`, Svelte `5.58.0`, strict TypeScript, Vite, TypeBox DTOs, marked/DOMPurify, Vitest in Chromium, Playwright. Use the [pinned manifest](../../../package.json).

**Spec:** [Approved second QoL design](../specs/2026-12-18-svelte5-frontend-qol-2-design.md) at `f3308d55`. Read the shared behavior and the owning rows before each task. The earlier December 17 work is the baseline, not this backlog.

**Handoff:** Approved on 2026-12-18 for later subagent-driven execution. Use a fresh implementer and independent review per task, then review the integrated branch. Implementation has not started.

## Global Constraints

- One owner. No new dependencies, public API or wire changes, migrations, additional polling loops, runtime substitution, preview gates or private browser persistence.
- Follow [ADR 0002](../../adr/0002-frontend-svelte-static-app-on-the-factory-origin.md), [0010](../../adr/0010-agent-work-runs-on-three-runtimes-behind-one-contract.md), [0011](../../adr/0011-one-owner-per-factory-and-every-capability-on.md), [0026](../../adr/0026-owner-initiated-in-portal-pull-request-merge.md) and the [runtime matrix](../../architecture/runtime-capability-matrix.md). Use actual capabilities, not new runtime-name branches.
- A surface can describe a decision, not authorize it. Keep explicit consent, request identities, owner/session boundaries, draft promotion, reviewed heads, local base/epoch checks and read-only mirrors. No speculative writes, retries or guarantees beyond the API.
- Keep search, drafts, paths, files, comparisons and scroll positions in scoped memory. No secrets, prompts, transcripts, codes or personal data in instrumentation, fixtures or output. Treat provider content as untrusted. Preserve [the existing boundaries](../../architecture/threat-model.md).
- Reuse the shell. Keep `src/web/shell` free of slice imports except at `AppShell` composition; shared slice DTOs are type-only in shell. No server imports in production browser code, `index.ts` barrels or untyped DTO copies.
- Use [Production Proof](../../../DESIGN.md): ruled lists, tabular figures, violet selection, amber only for an owed decision, solid red only for destructive confirmation, visible keyboard focus, platform-aware keys and reduced motion.
- Require 4.5:1 normal text, 3:1 meaningful focus boundaries, 24 CSS px targets or equivalent/spaced alternatives. Check 1080 x 720 and 1440 x 900 (18/24 ordinary PR rows), 616, 390 and 320 CSS px and 200% zoom. No horizontal page scroll.
- Keep implementation files at most 1,000 lines, with stricter [architecture test](../../../src/server/core/architecture-rules.test.ts) ceilings below. Add every new source and test to [the container allowlist](../../../.containerignore) in its introducing task. Preserve separate 95% statement, branch, function and line gates.

## Review Focus

1. **RF1 / Task 06:** Reload requested with an active editor and another parked draft. Reviewing or canceling must not trigger early discard or a second leave dialog.
2. **RF2 / Task 07:** A selected run becomes mirrored while the list is paused. Even an unchanged selection count must not transfer consent to a different target.
3. **RF3 / Task 29:** A supplementary Unicode character crosses the drafting limit. Neither part of the description may contain a split surrogate or lose the owner's suffix.
4. **RF4 / Task 41:** An earlier-page response arrives after Freeze, followed by a live burst. Neither can evict the inspected event; resume leaves just one subscription.
5. **RF5 / Task 47:** The same job ID and execution number exist in two repositories. A delayed discard answer can never resolve the other repository's draft.

---

## File map and execution order

Paths in **Files** are relative to [src/web](../../../src/web) unless explicitly rooted at `src/shared` or `docs`. Braces list exact sibling files, not globs. Files without **Create** exist. The Red command identifies the test files to modify; keep behavior cases in these suites. Additions live in existing directories. Use `.js` import specifiers as in adjacent modules.

| Wave | Tasks | Ownership and new units |
|---|---|---|
| A | 01-10 | Issues: `composer-drafts.svelte.ts`, `edit-values.ts`; Runs: `reviewed-pull.svelte.ts`, `stop-review.ts`; MCP: `secret-removal.ts`; shell: `feedback/ReloadReview.svelte`; Jobs: `job-confirmations.ts`. Keep mutations in existing owners. |
| B | 11-19 | Shell routing, layout, feedback and UI primitives. Overview and Information explain the two repository paths. |
| C | 20-27 | Overview/Runs projections and work queues; `workbench/queue-inspection.svelte.ts` stabilizes displayed rows, `issues/discussion.svelte.ts` owns cancellable detail reads. |
| D | 28-33 | Issue editors and upload state; `issues/components/IssueConflict.svelte` and `issues/components/ScreenshotReview.svelte` own review, never publication. Shared comparisons stay in shell UI. |
| E | 34-39 | Launch, owner input and evidence. `runs/run-inputs.svelte.ts` owns draft state; `runs/file-position.ts` maps verified coordinates. |
| F | 40-45 | `runs/activity-window.svelte.ts` owns the bounded view; existing Activity client owns transport. Insights owns chart focus and evidence. |
| G | 46-57 | Jobs, Settings, Classic Git, Runners and stores. `jobs/contract-guidance.ts` and `runners/model.ts` are presentation only. Reuse the existing preview and listing APIs. |
| H | 58-68 | Add focused controls and comparisons at their existing entry points. `shell/ui/ImageComparison.svelte`, `insights/components/RunComparison.svelte`, `jobs/components/JobComparison.svelte` and `agents/NameCompletion.svelte` isolate the larger controls. |

Finish A before B-G; finish B-G before H. Numbers are a safe serial order, not a reason to parallelize edits to the same page. Within A do 01-05 before 06-10. The actual cross-task interfaces are named below. No cross-wave partially enabled features.

### Test and commit protocol

Use Git Bash at the repository root. `ui` below is session shorthand, not a new repository script:

```bash
ui() { npm exec -- vitest run --config vitest.ui.config.ts "$@"; }
arch() { npm test -- src/server/core/architecture-rules.test.ts; }
```

- Baseline: check `node -v` and `npm -v`; run `arch`. Use `npm ci --ignore-scripts --strict-peer-deps` only if dependencies are missing; use `npm exec -- playwright install chromium` if Chromium is missing. A tooling failure is not a red behavior test.
- At `a126fd19`, the test's newline split gives IssuesPage 515 and RunDetailPage 512 against `<500`. Extract the touched code in 01 and 02, then require `arch` green. Do not relax thresholds. JobsPage is 490 and SettingsPage 455 against `<500`, RunActivityTab 541 against `<550`, SkillDetail `<600`, McpServerDetail `<650`. Check growth before adding markup.
- Each **Test** step names a new `it` case and the decisive assertion(s) as excerpts. Use the containing suite's mount, synthetic fixtures and cleanup. `btn(name)` means `page.getByRole('button', { name, exact: true })`; `text(value)` means `page.getByText(value, { exact: true })`; `root` is the mounted host. When named, `ask` is a `vi.fn` injected as `shellContext({ confirm: ask })`, and `writes` is an initially empty `string[]` capturing only mutation **method and path** in the existing fetch stub, excluding CSRF reads. Never assert against logged request bodies. Use a deferred response for races.
- **Red**: run the exact command after writing the test; require a failure for the stated behavior. **Green**: rerun that identical command, require all selected tests passing, then `npm run check` with zero errors. For every new file add its exact `!src/...` entry and run `arch` (baseline exception above). Update existing assertions for intentionally changed interactions; do not weaken unrelated coverage. The existing Chromium tests use `expect.element`, not Playwright assertions.
- **Commit**: stage only the listed files, their tests and relevant allowlist/docs changes with `git add --` and explicit paths. Run `git diff --cached --check`, then `git commit -m "<listed subject>" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"`. Do not stage other work, push or merge. Each task is independently reviewable.
- For real modal behavior also use the mounted shell. Never default missing confirmation to acceptance. Exercise Cancel, Escape, competing prompts, changed identity, access loss, single confirmed dispatch and focus return wherever a confirmation is introduced.

## A. Protect work, authority and decisions

### Task 01: Separate minimization from discard (Q031)

**Files:** `slices/issues/{IssuesPage.svelte,components/IssueComposerPanel.svelte}`. **Create:** `slices/issues/composer-drafts.svelte.ts`.

**Interfaces:** Consume `ComposerDraftState`, `IssueDraft`, `composerSlotKey` and `ShellPorts`. Produce `hasDraftWork(c: ComposerDraftState): boolean` and `createComposerDrafts(shell: ShellPorts, state: ComposerDraftState, reset: () => void, unsafe: () => boolean)` returning `{ save(): void; switchTo(connection: Connection): void; discard(signal: AbortSignal): Promise<void>; readonly editingKey: string | null; clear(): void }`.

- [ ] **Test** `minimize retains a draft; discard requires consent`: type a title, minimize and reopen; `await expect.element(page.getByLabelText('Title', { exact: true })).toHaveValue('Kept')`. Reject discard on prompt-only, label-only and upload-only drafts; `expect(writes).toEqual([])`. Confirm once with a receipt and check one cleanup. Empty draft: `expect(ask).not.toHaveBeenCalled()`.
- [ ] **Red** `ui slices/issues/{IssuesComposer,IssuesQueue,IssuesSyncAndLaunch}.test.ts shell/AppShell.test.ts` fails on ambiguous controls.
- [ ] Move snapshot, retarget, restore and discard from IssuesPage into the new unit. Use the existing per-connection store, transient reset callback and unsafe predicate. Keep atomic snapshot-before-abort, no parking inflight uploads or recovery bytes. `clear()` drops the active slot on publication or retirement. Keep the component below 500 lines.
- [ ] Label the page toggle **Minimize draft** when open and **New work item** when closed. Form action **Discard draft** awaits `shell.confirm` with **Keep editing** first. Recheck editor key, batch, current work and lifetime; only then invoke the existing cleanup. Disable discard during pending operations, preserve a cleanup error. Replace old Close/Cancel expectations only for this composer.
- [ ] **Green** repeat Red; check unmount, AI abort, scope return and confirmed cleanup cases.
- [ ] **Commit** `fix(web): distinguish minimizing and discarding an issue draft`

### Task 02: Show live merge evidence, not just a SHA (Q059)

**Files:** `slices/runs/{RunDetailPage.svelte,model.ts,components/RunHeader.svelte,components/RunMergeDialog.svelte}`. **Create:** `slices/runs/reviewed-pull.svelte.ts`.

**Interfaces:** `liveMergeLabel(pull: LivePull | null): string` in `model.ts`; `createReviewedPull(runId: string, changed: (before: LivePull | null, after: LivePull | null, detail: RunDetail) => void)` returns `{ readonly pull: LivePull | null; readonly error: string; read(d: RunDetail, signal: AbortSignal): Promise<void>; invalidate(): void }`.

- [ ] **Test** `a known head does not certify readiness`: use the existing model test's `samplePull`. `expect(liveMergeLabel({...samplePull, mergeableState:'blocked'})).toBe('Blocked by repo rules')`. Assert pending, unknown, failed, missing, closed and draft are not Ready; clean stays Ready. Confirm a draft still submits the reviewed head and chosen method.
- [ ] **Red** `ui slices/runs/{model,RunDetailPage}.test.ts` fails for the new label and contradictory detail headline.
- [ ] Extract the versioned pull read and invalidation from RunDetailPage. Keep one owner for live data; pass both snapshots before replacement. Clear stale confirmation and `localConfirmation` on invalidation. Retain the existing head/base/epoch checks and keep the page below 500 lines.
- [ ] Use the same evidence label for header, station, summary and merge card. Order: merged/closed, conflict/rules, failed, pending, unknown, draft, explicitly mergeable. Keep `mergeHeadSha` and `actions.merge` as existing command prerequisites; explain draft promotion separately. A missing local verified head still says Review required.
- [ ] **Green** repeat Red and `arch`. Verify stop, takeover and local merge tests were not affected.
- [ ] **Commit** `fix(web): distinguish live merge evidence from a loaded head`

### Task 03: Make raw Activity readable (Q071)

**Files:** `portal.css`, `slices/runs/components/{RunActivityTab,ActivityEventTree,ActivityPayloadInspector}.svelte`.

**Interfaces:** Root tokens `--log-bg`, `--log-muted`, `--log-focus`; use only inside the existing raw view.

- [ ] **Test** `raw status and keyboard focus remain legible`: reuse `contrast` and `token` in the theme suite. `expect(contrast(token('--log-muted'),token('--log-bg'))).toBeGreaterThanOrEqual(4.5)` and `expect(contrast(token('--log-focus'),token('--log-bg'))).toBeGreaterThanOrEqual(3)`. Check computed colors on real raw empty/trimmed rows and focused log, not just variables.
- [ ] **Red** `ui theme.test.ts slices/runs/components/RunActivityTab.test.ts` fails for missing tokens and low contrast.
- [ ] Keep `#10141b`; use `#b7c3d5` for secondary text and `#8ac7ff` for the inset ring. Scope overrides to the raw background, not light buttons. Check loading, stream failure, expanded details, selection and hover. Keep the tab below 550 lines by moving raw row styles to their actual owner.
- [ ] **Green** repeat Red; verify timeline colors do not change.
- [ ] **Commit** `fix(web): make raw activity status and focus readable`

### Task 04: Confirm a repository disconnect (Q087)

**Files:** `slices/settings/{SettingsPage.svelte,components/ConnectionsSettingsTab.svelte}`.

**Interfaces:** Keep `onDisconnectConnection(id: string): void`. In Settings use `async function reviewDisconnect(id: string): Promise<void>` before `disconnectRepositoryAction`.

- [ ] **Test** `disconnect checks the reviewed binding`: cancel, then change the connection behind a deferred Yes. `expect(writes).toEqual([])`. With a current connection `expect(writes).toEqual(['DELETE /api/connections/c1/authorization'])`. Exercise both local and hosted fixtures, including the existing relay-edit cases.
- [ ] **Red** `ui slices/settings/SettingsPage.test.ts` fails on the immediate DELETE.
- [ ] Name the repository and draft-loss consequence, show **Keep connected** first and **Disconnect** second. Compare owner/lifetime, ID, repo ID, provider, account binding, access and available local identity with current metadata. On observed change explain and stop. Keep the existing post-revoke refresh. No new generation field or prompt for actual access loss.
- [ ] **Green** repeat Red with explicit confirmation stubs in affected direct mounts.
- [ ] **Commit** `fix(web): confirm which repository loses authorization`

### Task 05: Give both secret removal paths the same protection (Q097)

**Files:** `slices/mcp-servers/McpServerDetail.svelte`, `slices/plugins/{PluginsPage,PluginIde}.svelte`. **Create:** `slices/mcp-servers/secret-removal.ts`.

**Interfaces:** `confirmSecretRemoval(shell: ShellPorts, current: () => McpServerDetail | undefined, name: string, signal: AbortSignal): Promise<'cancel' | 'changed' | 'confirmed'>` uses the shared DTO, not the component type.

- [ ] **Test** `remove and clear confirm only reference metadata`: use the existing server and plugin secret fixtures. `expect(ask.mock.calls[0]?.[0]).toMatchObject({tone:'danger',confirmLabel:'Remove secret'})`. Check affected setting **keys** only. Cancel and changed target: `expect(writes).toHaveLength(0)`. Yes: exactly one DELETE to the selected reference.
- [ ] **Red** `ui slices/mcp-servers/McpServersPage.test.ts slices/plugins/PluginsPage.test.ts` fails on direct removal.
- [ ] Derive safe setting names while traversing the latest settings, never reuse the value-bearing strings from `referencingLines` as prompt content. Name server, safe target and reference; distinguish unused and references unavailable. Compare current ID/target/version, secret state and change time again after consent.
- [ ] Check a getter for the currently selected server or plugin-owned server in its live parent. On change report "Review the updated server first." Keep existing calls, reload and vault behavior; no values in prompt, logs or tests.
- [ ] **Green** repeat Red; verify both direct and plugin flows.
- [ ] **Commit** `fix(web): confirm removal of a named server secret`

### Task 06: Review parked work before a build reload (Q014)

**Files:** `shell/{AppShell.svelte,context.ts,routing/navigation.svelte.ts,layout/ShellBanners.svelte}`, `slices/{issues/IssuesPage,jobs/JobsPage,agents/AgentDetail,skills/SkillDetail,plugins/PluginsPage,runs/RunDetailPage}.svelte`, `slices/{issues/composer-drafts.svelte,jobs/model}.ts`. **Create:** `shell/feedback/ReloadReview.svelte`.

**Interfaces:** Add `DraftArea = 'Issues' | 'Jobs' | 'Agents' | 'Skills' | 'Plugins' | 'Runs'` in context, `put(key: string, value: unknown, area?: DraftArea): void`, `drafts.areas(): readonly DraftArea[]` and `drafts.watch(area: DraftArea, dirty: () => boolean): () => void`. Navigation exposes `pendingReasons(): readonly string[]` without discarding. Dialog props `{ areas: readonly DraftArea[]; reasons: readonly string[]; onStay(): void; onReload(): void }`.

- [ ] **Test RF1** `reviewing a build reload preserves active and parked work`: park an issue, edit a job, present a new revision, select Review drafts then Stay. `expect(drafts.areas()).toEqual(expect.arrayContaining(['Issues','Jobs']))`, `expect(reload).not.toHaveBeenCalled()` using a local `vi.fn` dialog callback. Remove the connection, then add only a queue bookmark; `expect(drafts.areas()).toEqual([])`.
- [ ] **Red** `ui shell/{AppShell,shell-pulse,routing/navigation}.test.ts slices/{issues/IssuesComposer,jobs/JobsPage}.test.ts` fails because reload sees only active guards.
- [ ] Associate tags with real draft slots, not queues. Pass the optional area through `JobDraftStore.put`. Remove tags on drop/retire; unregister live readers on unmount. Deduplicate by area, keep generic guarded reasons, never enumerate draft values. Use the Task 01 predicate for a live composer. Keep `hasAny()` semantics.
- [ ] Use the build banner's reload callback to open **Review drafts** with **Stay**, authorized area links from existing shell routes, and explicit **Reload and lose drafts**. Disable cross-page review when it would abandon an active edit; keep the active page reachable. Recompute before dispatch. Only bypass a repeated unload challenge for this accepted reload; ordinary Back/unload and access retirement remain protected.
- [ ] **Green** repeat Red; exercise no work, parked only, both, cancel, and owner change while open.
- [ ] **Commit** `fix(web): review recoverable drafts before a build reload`

### Task 07: Review the exact bulk-stop set (Q026)

**Files:** `slices/runs/RunsPage.svelte`. **Create:** `slices/runs/stop-review.ts`.

**Interfaces:** `StopTarget = Pick<ControlRoomRun,'runId' | 'connectionId' | 'repoId' | 'workItemKey' | 'repoName' | 'ownership'>`; `stopTargets(data: RunsOverview, scope: string | null, selected: ReadonlySet<string>): StopTarget[]`; `sameTargets(a: readonly StopTarget[], b: readonly StopTarget[]): boolean`.

- [ ] **Test RF2** `hidden selections are named and mirrored targets invalidate consent`: select three and filter to one. `await expect.element(text('1 visible, 2 hidden by filters')).toBeVisible()`. Replace one with a mirror mid-confirmation; `expect(writes).toEqual([])`. Keep visible only, review and confirm; `expect(writes).toHaveLength(1)`.
- [ ] **Red** `ui slices/runs/RunsPage.test.ts` fails on count-only confirmation.
- [ ] Use the current scoped data and existing eligibility rules, excluding terminal, stopping and mirrored runs. Freeze target identity including device and epoch where present, not just count. Show a bounded, keyboard-readable list with a distinguishing attempt and visibility. **Keep visible only** returns to selection with the intersection and resets the range anchor.
- [ ] Compare with latest loader data, including when rendering is held. Cancel stale consent on target-set, ownership, permission or scope change. Recheck each outstanding subject before dispatch; never replace a target, preserve Cancel focus and stop the loop on retirement.
- [ ] **Green** repeat Red including X, range selection and Escape.
- [ ] **Commit** `fix(web): review filtered and visible bulk stop targets`

### Task 08: Confirm duplicate-run resolution (Q028)

**Files:** `slices/runs/{stop-review.ts,components/RunHeader.svelte}`, `slices/issues/{IssuesPage.svelte,components/IssuesQueueList.svelte}`.

**Interfaces:** In Task 07's unit add `CollisionChoice = { repo: string; issue: string; stopId: string; keepId: string; remote: boolean; stopDevice?: string; keepDevice?: string }` and `collisionPrompt(c: CollisionChoice): ConfirmRequest`. Keep the existing local/remote callbacks.

- [ ] **Test** `stop only the reviewed duplicate`: on both entry points test Stop local and Stop remote. For two mirrored attempts cancel the first prompt, change the pair during a second and accept a fresh third. `expect(writes).toHaveLength(1)`; `expect(writes[0]).toContain('run-remote-1')` for that selected fixture. No ordinary local stop for a mirrored run.
- [ ] **Red** `ui slices/issues/IssuesSyncAndLaunch.test.ts slices/runs/RunDetailPage.test.ts` fails on immediate dispatch.
- [ ] Capture both IDs, ownership and the intended operation before `shell.confirm`. Use known device labels or distinguish attempts by short unique references. Compare the current pair, access and lifetime afterward. Cancel safely if lost or ambiguous, then and only then invoke the existing collision handler. Never infer a device name or claim the other attempt is guaranteed to finish.
- [ ] **Green** repeat Red, including signed-out and stale-pair cases.
- [ ] **Commit** `fix(web): confirm the intended duplicate run before stopping`

### Task 09: Protect manual work on AI undo (Q046)

**Files:** `slices/issues/IssueEditDialog.svelte`. **Create:** `slices/issues/edit-values.ts`.

**Interfaces:** Move the existing `Field` and `Values` types there. `EditChange = { before: Values; applied: Values; fields: readonly Field[] }`; `changedFields(a: Values, b: Values): Field[]`; `undoConflicts(edit: EditChange, current: Values): Field[]`. Keep array copies independent and compare labels/assignees as sets.

- [ ] **Test** `undo protects a manual title and leaves unrelated changes`: apply a suggestion, type `Kept`, change an untouched assignee and cancel Undo. `await expect.element(page.getByLabelText('Title',{exact:true})).toHaveValue('Kept')`. Confirm a second Undo; check only applied fields reverted, `expect(writes.filter(x=>x.startsWith('PATCH'))).toEqual([])`.
- [ ] **Red** `ui slices/issues/{IssueEditDialog,IssuesComposer}.test.ts` fails on unconditional restore.
- [ ] Snapshot before and actually applied fields for whole and per-field replacements. Compare current values with both snapshots. Confirm only conflicting fields using the composer pattern; recheck values and record after awaiting. Preserve independent edits and the existing sparse PATCH semantics. Clear obsolete undo on reload or successful save.
- [ ] **Green** repeat Red; independently verify per-field undo, a second suggestion and reordered sets.
- [ ] **Commit** `fix(web): preserve later edits when undoing issue suggestions`

### Task 10: Explain which saved job will run (Q081)

**Files:** `slices/jobs/{JobsPage.svelte,components/JobContractPane.svelte}`. **Create:** `slices/jobs/job-confirmations.ts`.

**Interfaces:** `savedJobPrompt(job: ScheduledJob): ConfirmRequest`; `async function reviewJobRun(shell: ShellPorts, current: () => ScheduledJob | null, job: ScheduledJob, needsReview: boolean, signal: AbortSignal): Promise<'confirmed' | 'cancel' | 'changed'>`. Consume `jobRevisionKey`, `outputPolicyHints`, `runtimeLabels` and `runTriggerJobAction(job)`.

- [ ] **Test** `run now never submits a draft or historical version`: change only the local branch, then only a version note, then inspect history. `expect(ask).toHaveBeenCalledWith(expect.objectContaining({confirmLabel:'Run saved job',cancelLabel:'Keep editing'}))`. Cancel and intervening Sync: `expect(writes).toEqual([])`. Accept current: one run POST, no save.
- [ ] **Red** `ui slices/jobs/JobsPage.test.ts` fails on immediate dispatch.
- [ ] Put the review helper and copy in the new unit; keep JobsPage below 500 lines. Prompt on dirty instructions, change note, dirty contract or non-current inspection. Describe **last observed** saved repo/branch/version/runtime and the tracking issue when applicable. On known stale state ask for Sync and a new review.
- [ ] Hoist the existing mount controller into page scope for its teardown signal. Revalidate selected composite key, revision, readiness and busy state. Use the existing request-ID-only trigger exactly once. Retain parked and active edits. Keep clean-current one-click behavior and surface unknown outcomes without automatically running again.
- [ ] **Green** repeat Red and `arch`; verify polling during the prompt and subsequent execution.
- [ ] **Commit** `fix(web): identify saved job inputs before manual execution`

## B. Shell feedback and navigation

### Task 11: Stable, scoped command search (Q001, Q002, Q017)

**Files:** `shell/{AppShell.svelte,feedback/CommandPalette.svelte,routing/commands.ts}`.

**Interfaces:** Keep `matchCommands(commands: readonly Command[], query: string): Command[]`. Use `activeId: string | null` inside the palette; derive the index for scrolling and ARIA.

- [ ] **Test** `prefixes restrict groups before ranking`: `expect(matchCommands(commands,'>').map(c=>c.id)).toEqual(['connect'])` with the palette fixture. Add identically named run/repo entries. `it('keeps the chosen ID through poll insertions')`: reorder, press Enter and assert `expect(onRun).toHaveBeenCalledWith(chosen)` for the original command; remove it and verify no activation. Test focus with no results.
- [ ] **Red** `ui shell/{routing/commands,feedback/CommandPalette,AppShell}.test.ts` fails on prefix, focus and stale position.
- [ ] Parse only leading `run:`, `repo:` or `>` after trim; include Needs You in runs. Advertise actions and prefixes in prompt/help without breaking the accessible search trigger. Reset to first only on deliberate query changes/open, not a poll. On missing active ID clear `aria-activedescendant` until a new choice. Restore a visible input ring.
- [ ] **Green** repeat Red, including Home/End, IME and focus return.
- [ ] **Commit** `feat(web): scope command search and preserve the selected command`

### Task 12: Show shortcuts by context (Q004)

**Files:** `shell/{AppShell.svelte,feedback/ShortcutsDialog.svelte,ui/keys.ts}`.

**Interfaces:** Add `route?: Route` and `hash?: string` to ShortcutsDialog. Use `goTargets`, `singleKeyLabel`, `submitKeyLabel` and the current `ShortcutMode`.

- [ ] **Test** `shortcuts describe the active page`: on Files `expect(root.querySelector('h3')?.textContent).toBe('On this page')`; under Require Alt show modified brackets; Off hides them. Check editor Save, all G destinations and signed-out help.
- [ ] **Red** `ui shell/{feedback/ShortcutsDialog,ui/keys,AppShell}.test.ts` fails on global-only hints.
- [ ] Pass current route/hash at the lazy dialog mount. Build the leading group from applicable queue, file and studio actions, mark editor-only commands as such. Remove the incomplete hand-coded G example. Do not change key handling or advertise unauthenticated actions.
- [ ] **Green** repeat Red under On, Require Alt and Off.
- [ ] **Commit** `feat(web): put relevant shortcuts first`

### Task 13: Explain attention without changing scope (Q005, Q007)

**Files:** `shell/{layout/ScopePicker.svelte,ui/CrossScopeNotice.svelte,shell-pulse.svelte.ts}`, `slices/{overview/OverviewPage,runs/RunsPage,issues/IssuesPage,pull-requests/PullRequestsPage,insights/InsightsPage}.svelte`. Test also `shell/AppShell.e2e.test.ts`.

**Interfaces:** Keep `RepoPulseCount`. Add `items?: readonly PulseRunItem[]` and `remember?: (link: HTMLAnchorElement, control?: string) => {destroy(): void}` to CrossScopeNotice. Consume each page's `defineQueue` return action.

- [ ] **Test** `counts name both workloads`: `await expect.element(text('2 need you / 6 in flight')).toBeVisible()`. `test('opening work elsewhere preserves my queue')`: open one outside request, Back; `await expect(page.getByRole('searchbox').first()).toHaveValue('catalog')` on the original filtered queue and check the return focus and scope.
- [ ] **Red** `ui shell/{layout/ScopePicker,ui/primitives,AppShell}.test.ts slices/{overview/OverviewPage,runs/RunsPage,insights/InsightsPage}.test.ts` fails on missing peek.
- [ ] Show both values and a distinct unchecked state. Derive outside items from authorized pulse entries, excluding the current repository. Keep existing scoped totals and Show all; with incomplete details qualify the list. Replace the two ad hoc notices while preserving their wording and behavior.
- [ ] Use a disclosure with real run anchors, keyed by run ID, and `remember` on those anchors. Restore the disclosure for a returning queue via its in-memory state, not the URL. Restore focus only if the target survives and the owner has not moved on.
- [ ] **Green** repeat Red; run `npm run build && npm run test:browser -- AppShell.e2e.test.ts -g 'opening work elsewhere'` and require one passing journey.
- [ ] **Commit** `feat(web): inspect other repositories without widening the queue`

### Task 14: Bound access recovery (Q009)

**Files:** `shell/{context.ts,AppShell.svelte,ui/Coverage.svelte,routing/access.ts}`.

**Interfaces:** Add `checkRemaining?(ids: readonly string[]): Promise<void>` and `readonly accessProgress?: readonly { id: string; state: 'waiting' | 'checking' | 'checked' | 'unconfirmed' }[]` to `ShellPorts`. Keep `checkAccess(id): Promise<void>`.

- [ ] **Test** `check remaining survives a queue remount`: use two unchecked connections plus a duplicate and a busy one; hold the first response. `expect(peakConcurrent).toBe(1)` using the mock's in-flight counter. After success and rejection expect one remaining unconfirmed row, no reconnect, and no old results on sign-out.
- [ ] **Red** `ui shell/{ui/Coverage,routing/access,AppShell}.test.ts` fails on missing batch action.
- [ ] Own the session-scoped list in AppShell. Deduplicate and recheck current eligibility before each request using `requestAccessCheck`. Reuse the existing in-flight guard for manual checks. Mark checked only from confirmed returned access; stop on auth loss. Announce progress and remaining per-repository fixes without extra timers or overlapping batch starts.
- [ ] **Green** repeat Red; ensure existing single access checks still work without batch ports.
- [ ] **Commit** `feat(web): check unchecked repositories in a bounded batch`

### Task 15: Surface the host repository route (Q010)

**Files:** `slices/overview/OnboardingChecklist.svelte`, `slices/information/{InformationPage.svelte,InformationReport.svelte,information-content.ts,runtime-information.ts}`.

**Interfaces:** Keep `runtimeIds` and `RuntimeInformation.repositorySupport`; reuse Settings Connections and the existing Classic Git picker.

- [ ] **Test** `Classic Git is a repository choice not a fourth runtime`: `expect(root.textContent).toContain('Classic Git')`, `expect(runtimeIds).toHaveLength(3)`. Assert the local option states separate clone, trusted host and no hosted checks in the relevant views.
- [ ] **Red** `ui slices/overview/OverviewPage.test.ts slices/information/{information-content,InformationPage,InformationReport}.test.ts` fails on GitHub-only copy.
- [ ] Add the host alternative in setup, thesis, issue record and Factory comparison. Keep the three GitHub.com lanes, factory-managed-only local work, local PR review and distinct Copilot authorization. No new connector controls.
- [ ] **Green** repeat Red, including short descriptions and direct links.
- [ ] **Commit** `docs(web): explain Classic Git in setup and runtime comparisons`

### Task 16: Keep rescue and transient feedback reachable (Q011, Q013)

**Files:** `shell/{feedback/toasts.svelte.ts,feedback/ToastHost.svelte,layout/ShellBanners.svelte}`.

**Interfaces:** Extend `ToastQueue` with `hold(reason: 'hidden' | 'modal', active: boolean): void`. Keep `pause(id)` and `resume(id)` local to pointer/focus.

- [ ] **Test** `an Undo survives nested pauses`: after 1 s of a 5 s toast hide for 10 s, open two modal dialogs, show the tab, close one. `expect(toasts.entries[0]?.remaining).toBe(4000)`. Close the last, resume and expire exactly once. With rescue, outage and upgrade active, `expect(root.textContent!.indexOf('Copy unsaved text')).toBeLessThan(root.textContent!.indexOf('Reload when ready'))`.
- [ ] **Red** `ui shell/{feedback/ToastHost,shell-pulse,AppShell}.test.ts` fails on elapsed hidden time and banner order.
- [ ] Track independent holds including newly pushed and coalesced entries. Pause the timer and CSS animation together, subtract elapsed time only at the first hold. In the host observe `visibilitychange` and `dialog:modal` presence including native palette/analytics dialogs via scoped `MutationObserver`; release observers on destroy. Preserve reduced motion.
- [ ] Render write rescue first, then connection health, then a compact build notice. Keep stable live regions and all controls; no repeated notification on unchanged polls.
- [ ] **Green** repeat Red, including focus plus hover and disposal.
- [ ] **Commit** `fix(web): keep recovery messages and toast actions reachable`

### Task 17: Describe prompts and dismiss detached help (Q015, Q016)

**Files:** `shell/{feedback/DialogShell.svelte,feedback/ConfirmDialog.svelte,ui/tooltip.svelte.ts,ui/TooltipHost.svelte}`.

**Interfaces:** `DialogShell` accepts `describedBy?: string` for a short body ID. Use an `IntersectionObserver` on the active tooltip's anchor only, not a new popover lifecycle.

- [ ] **Test** `confirm exposes one consequence`: resolve the dialog's `aria-describedby` via `document.getElementById` and `expect(description?.textContent).toBe(request.message)`. `it('help closes only when its anchor is clipped out')`: scroll a nested panel past the trigger; `expect(root.querySelector('[role=tooltip]')).toBeNull()`. Keep partial visibility and Escape behavior.
- [ ] **Red** `ui shell/{feedback/ConfirmDialog,ui/TooltipHost}.test.ts` fails on unattached description and lingering help.
- [ ] Use `$props.id()` for the consequence, not the lengthy details. Disconnect on replacement/unmount and check anchor identity before hiding on zero visible area. Preserve dialog-local tooltip placement and interactive popovers.
- [ ] **Green** repeat Red and check cancel-first focus.
- [ ] **Commit** `fix(web): describe confirmations and dismiss clipped tooltips`

### Task 18: Respect system contrast and scrolling (Q018, Q020)

**Files:** `portal.css`, `shell/ui/OpenFileTabs.svelte`. Test also `shell/AppShell.e2e.test.ts`.

**Interfaces:** Style existing `.proof-tabs`, `.dirty`, `:focus-visible` and disabled states using `@media (forced-colors: active)`. No new preference.

- [ ] **Test** `contrast themes distinguish focus and the active tab`: use Playwright `await page.emulateMedia({forcedColors:'active'})`. Check selected border and separate focus outline, dirty glyph and disabled text. On a wide code sample `expect(getComputedStyle(scroller).scrollbarWidth).toBe('auto')` where `scroller` is the overflow region.
- [ ] **Red** `ui theme.test.ts shell/ui/primitives.test.ts` fails on forced thin scrolling. Also build and run `npm run test:browser -- AppShell.e2e.test.ts -g 'contrast themes'`.
- [ ] Remove the universal thin, low-contrast scrollbar override. Use native scrolling; provide shape differences with system colors for horizontal and vertical tabs and unsaved markers without changing row height. Keep controls reachable and wide code local.
- [ ] **Green** repeat both Red checks on a new build, including the 320 px case.
- [ ] **Commit** `fix(web): retain visible workbench state in contrast themes`

### Task 19: Commit one splitter preference (Q019)

**Files:** `shell/layout/PaneDivider.svelte`.

**Interfaces:** Keep `resize(px: number, save = true)`. Add `finishDrag(event: PointerEvent, cancel: boolean): void`; use the existing `preferences.setPaneSize`.

- [ ] **Test** `drag writes once and cancellation writes nothing`: in the `divider` harness spy on `setPaneSize`. After multiple moves `expect(save).not.toHaveBeenCalled()`; pointerup then lost capture `expect(save).toHaveBeenCalledOnce()`. Cancel a second drag and verify no stale second write.
- [ ] **Red** `ui shell/{layout/PaneDivider,ui/preferences}.test.ts` fails on each movement.
- [ ] Store the bounded live value on the active pointer. Move with `save=false`; commit once on normal finish, handle lost capture idempotently, revert canceled gesture without storing. Keep automatic clamps transient, keyboard steps at 8 px and resets unchanged.
- [ ] **Green** repeat Red for both axes and the end pane.
- [ ] **Commit** `perf(web): persist pane sizes once per completed drag`

## C. Triage and work queues

### Task 20: Distinguish current work, coverage and unique runs (Q021, Q022, Q023)

**Files:** `slices/overview/{OverviewPage,TriageStepperBar}.svelte`, `slices/runs/components/RunHeader.svelte`, `shell/shell-pulse.svelte.ts`.

**Interfaces:** Preserve the stepper's run-ID deduplication. Add `decisionCount?: number` per `PulseRunItem`, computed from pending items, so detail can count requests and distinct runs separately.

- [ ] **Test** `three decisions on two runs`: `expect(root.textContent).toContain('Run 1 of 2 with decisions')`, `expect(root.textContent).toContain('3 decisions')`. For one checked of three, assert no global all-clear. For none checked, assert no verified zero. Change the date selector without changing live labels.
- [ ] **Red** `ui slices/overview/OverviewPage.test.ts slices/runs/RunDetailPage.test.ts shell/shell-pulse.test.ts` fails on request/run ambiguity.
- [ ] Label the first two metrics **Right now** and the rest by reporting period. Qualify both empty headings and secondary count copy with coverage. Count individual decisions before deduplication, never actions; skip the entire current run for Next. Preserve existing queue order and fold budget.
- [ ] **Green** repeat Red at both laptop sizes.
- [ ] **Commit** `fix(web): clarify current work and decision counts`

### Task 21: Reach every pending request and finished match (Q024, Q025, Q029, Q030)

**Files:** `slices/runs/{RunsPage.svelte,control-room-client.ts}`.

**Interfaces:** Extend `SortKey` with `'waiting'`; `oldestPendingAt(run: ControlRoomRun): string | null`. Use `runPendingHref`, `use:remember`, `When` and `viewLink`.

- [ ] **Test** `oldest owner wait wins over a fresh update`: `await expect.element(page.getByLabelText('Sort')).toHaveValue('waiting')` after safe link round-trip; assert first row's issue key and each disclosed target. With selected rows and private search `expect(url.searchParams.has('q')).toBe(false)`. Finished-only matches expose **Show 1 finished match**.
- [ ] **Red** `ui slices/runs/{RunsPage,control-room-client}.test.ts` fails for missing sort, disclosure and link note.
- [ ] Sort within existing groups on earliest valid pending timestamp ascending, nulls last, run ID tie-break. Display wait separately. Make `+N more` a disclosure for the remaining items retaining external attributes, keyboard close and focus return.
- [ ] Whitelist `sort=waiting` in both directions. Explain omitted searches/selections near Copy without copying them. Offer the finished-match action only on finished-only searches; never auto-expand on subsequent polls.
- [ ] **Green** repeat Red; check the original safe filters and finished toggle.
- [ ] **Commit** `feat(web): navigate outstanding requests and finished matches`

### Task 22: Report per-target stop outcomes (Q027)

**Files:** `slices/runs/{RunsPage.svelte,stop-review.ts}`.

**Interfaces:** Consume Task 07 targets. `StopResult = { target: StopTarget; state: 'accepted' | 'refused' | 'unconfirmed' | 'not_sent' }`; `stopFailure(error: unknown): 'refused' | 'unconfirmed'` using `PortalReadError`.

- [ ] **Test** `bulk stop reports acceptance, refusal, uncertainty and skipped work`: mock acceptance, definitive refusal, a lost reply, then a now-ineligible target. `expect(writes).toHaveLength(3)`; `expect(root.textContent).toContain('4 of 4')`. Check all four labeled outcomes, inspect links and no retry on refresh.
- [ ] **Red** `ui slices/runs/RunsPage.test.ts` fails on aggregate-only results.
- [ ] Keep serialized `stopRun` and telemetry context. Show processed/total; a known refusal is not a transport failure, timeout or ambiguous server response. Remove confirmed IDs, prevent immediate resubmission of unknown ones until rechecked, clear private results on access change. Never assert completed from a receipt.
- [ ] **Green** repeat Red with a deliberately stalled second request.
- [ ] **Commit** `feat(web): show progress and individual stop outcomes`

### Task 23: Explain and undo queue filters (Q032, Q033, Q039)

**Files:** `slices/issues/{IssuesPage.svelte,components/IssuesQueueList.svelte}`, `slices/pull-requests/PullRequestsPage.svelte`.

**Interfaces:** Add `onClearFilters: () => void` to IssuesQueueList. Both parents own `clearFilters(): void` using `shell.pushToast` with local Undo; reuse `HighlightText`.

- [ ] **Test** `reset and undo only filters in this view`: `await btn('Clear filters').click()` then activate captured Undo; verify the query, facets and state tab. Change scope and invoke an old Undo; `expect(page.getByRole('searchbox').first().element()).toHaveValue('')`. Test author-only and target-branch-only matches plus Draft and Open together.
- [ ] **Red** `ui slices/issues/IssuesQueue.test.ts slices/pull-requests/PullRequestsQueue.test.ts` fails on unhelpful empty states.
- [ ] Capture only search/facets. Invalidate Undo after intervening edits, access, scope, state or lifetime changes. Give empty states their own reset. Count hidden facets, list removable values and offer to clear the contradictory condition. Display at most one short matching hidden field only when no visible field matches.
- [ ] **Green** repeat Red, including existing 18/24-row geometry.
- [ ] **Commit** `feat(web): explain queue matches and recover cleared filters`

### Task 24: Keep inspected rows anchored during background reads (Q034)

**Files:** `slices/{runs/page-loader.svelte.ts,runs/stable-snapshot.svelte.ts,issues/IssuesPage.svelte,issues/components/IssuesQueueList.svelte,pull-requests/PullRequestsPage.svelte}`. **Create:** `slices/workbench/queue-inspection.svelte.ts`.

**Interfaces:** `onBeforeLoad?: (cause: 'poll' | 'access' | 'scope' | 'explicit') => void` in `PageLoaderOptions`, preserving `load(clearData?: boolean)`. Extract the existing hover/focus tracker for use by both snapshot helpers. `createQueueInspection<T>(rows: () => readonly T[], key: (row: T) => string, scopeKey: () => string)` returns `{ readonly rows: readonly T[]; track(node: HTMLElement): () => void; release(): void }`.

- [ ] **Test** `a poll keeps the inspected record and reading position`: reorder rows during focus in both queues. `expect(document.activeElement).toBe(action)` and `expect(action.getBoundingClientRect().top).toBeCloseTo(top,0)` for the captured action and initial top. Access loss removes it immediately. Test missing records with complete versus truncated results.
- [ ] **Red** `ui slices/{issues/IssuesQueue,pull-requests/PullRequestsQueue,runs/RunsPage}.test.ts` fails when polls close disclosures.
- [ ] Pass the load cause internally. For eligible polls retain details and hold visual order using connection plus record key. Include asynchronous PR associations. Preserve the selected DOM anchor on flush. Explicit filters, sorting, new scope and changed permission set override holds; ignore stale reads.
- [ ] Use adjacent focus plus a status on proven removal. When only a partial page is known, explain that the item is not loaded and retain a route to load more. Never keep denied rows. Preserve the existing same-scope local discussion exemption.
- [ ] **Green** repeat Red; verify pointer exit, keyboard group changes and same-number issues across repositories.
- [ ] **Commit** `fix(web): preserve inspected queue rows across polling`

### Task 25: Read, retry and extend a discussion (Q035, Q036, Q037)

**Files:** `slices/issues/{IssuesPage.svelte,components/IssuesQueueList.svelte,components/IssueDetailPane.svelte}`. **Create:** `slices/issues/discussion.svelte.ts`.

**Interfaces:** Move detail request/version control into `createDiscussion(signal: AbortSignal)` returning `{ readonly detail: IssueDetailDto | null; readonly loading: boolean; readonly error: string; read(entry: ScopedIssue, cursor?: string): Promise<void>; replace(detail: IssueDetailDto): void; clear(): void }`. Use `fetchIssueDetail(connectionId, issueKey, signal, querySuffix)`. Pass `onRead: (cursor?: string) => Promise<void>` through list to pane for its current entry.

- [ ] **Test** `retry extends the current thread only`: first read fails, retry returns seven comments and a cursor. `expect(root.querySelectorAll('.comments-list li')).toHaveLength(5)` then reveal two before requesting another page with an overlapping ID. Assert no duplicates or late row replacement. On `ISSUE_CHANGED`, `await expect.element(page.getByLabelText('Add a comment')).toHaveValue('Kept')` after Refresh discussion, no second POST.
- [ ] **Red** `ui slices/issues/{IssuesQueue,IssuesComposer}.test.ts` fails on missing retry and pagination.
- [ ] Replace page-local detail controller/state with the new unit. Keep created-row overlays and local update replacement. Bind responses to connection, issue, view, access and request. Pass `commentCursor` via `URLSearchParams`; append only unseen IDs, preserve loaded content on failed next page and guard repeated cursors.
- [ ] Show Retry details, earlier comments, end and retry page states. Keep local draft in the keyed pane on same-issue reload. Quote the refreshed revision only on a fresh post; on closed state allow text rescue, on denied access clear everything. Preserve scroll during append.
- [ ] **Green** repeat Red; verify local conflict, close, Back and 401.
- [ ] **Commit** `feat(web): refresh and page issue discussions in place`

### Task 26: Retry only known failed syncs (Q038)

**Files:** `slices/workbench/scope-sync.ts`, `slices/issues/{IssuesPage.svelte,types.ts}`, `slices/pull-requests/PullRequestsPage.svelte`.

**Interfaces:** `failedSyncTargets(result: SyncConnectionsResult, eligible: readonly Connection[]): Connection[]`. Extend local outcomes with `retryable?: boolean` to distinguish definitive pre-dispatch refusal from ambiguous send errors. `syncScope(onlyFailed = false): Promise<void>` in each owner.

- [ ] **Test** `manual retry sends only failed idle targets`: two successes, one terminal failure, one pending and one transport timeout. Reset the mock mutation list, click retry; `expect(writes).toEqual(['POST /api/connections/c3/sync'])`. A new episode hides the old retry.
- [ ] **Red** `ui slices/issues/IssuesSyncAndLaunch.test.ts slices/pull-requests/PullRequestsQueue.test.ts` fails on missing retry selection.
- [ ] Keep only the latest manual batch per scope/view. Intersect terminal failures and confirmed refusals with still-checked idle connections. Exclude timeouts, missing receipts and uncertain sends. Reuse detailed sync and progress callbacks. Merge retried outcomes by connection without losing prior successes, reviving stale notices or restarting automatic recovery.
- [ ] **Green** repeat Red with overlapping manual and automatic syncs.
- [ ] **Commit** `feat(web): retry failed repository syncs selectively`

### Task 27: Isolate PR association recovery (Q040)

**Files:** `slices/pull-requests/PullRequestsPage.svelte`.

**Interfaces:** Reuse `loadRuns(signal: AbortSignal)` and its single-flight promise. Keep `runRead: 'Loading' | 'Unavailable' | 'No run'` separate from PR snapshot availability.

- [ ] **Test** `retry run lookup leaves the PR disclosure open`: fail the associated read, double-click Retry run lookup, resolve. `expect(prReads).toBe(1)` and `expect(runReads).toBe(2)` using the fetch stub's endpoint counters. Verify the original expanded button, filters and link.
- [ ] **Red** `ui slices/pull-requests/PullRequestsQueue.test.ts` fails on disabled placeholders.
- [ ] Render readable status instead of a disabled action. Put one retry outside the filtered list so it survives zero matches. Recheck request lifetime and session; never run Sync for this read. Replace obsolete disabled-button tests with semantic state assertions.
- [ ] **Green** repeat Red with failed and successful re-reads.
- [ ] **Commit** `fix(web): retry pull request run associations independently`

## D. Issue authoring and attachments

### Task 28: Cancel whole-draft AI and show elapsed time (Q042, Q043)

**Files:** `slices/issues/{AiAssistance.svelte,IssueEditDialog.svelte,components/IssueComposerPanel.svelte,constants.ts}`.

**Interfaces:** Remove the `stage` prop and staged percentage/delay constants. Pass the existing `onGenerate` signal through `enhanceWithAi(requestSignal?: AbortSignal): Promise<WholeDraftAppliedResult | undefined>` and `generateWhole(requestSignal?: AbortSignal)`. Keep `clearAiRequest(): void` for minimization.

- [ ] **Test** `slow whole generation can be canceled without closing`: advance to 40 s, `expect(root.querySelector('progress')?.hasAttribute('value')).toBe(false)`, `expect(root.textContent).toContain('40s')`. Cancel then resolve the delayed read; `expect(requestSignal.aborted).toBe(true)` on the captured request, with prior text and Undo intact in both editors.
- [ ] **Red** `ui slices/issues/{AiAssistance,IssuesComposer,IssueEditDialog}.test.ts` fails on determinate progress and no Cancel.
- [ ] Drive elapsed time from the shared clock while busy and one start time. Announce one slow message after 10 s, not every tick. Keep the reduced-motion fallback. Replace old timer/percentage assertions, retaining cancellation and stale-result coverage.
- [ ] Enable **Cancel generation** while the containing form is busy. Combine the request, view and composer signals; invalidate the generation ticket synchronously on cancel. Prevent an older finally block from unlocking a newer request. No remote-cancellation claim and no automatic form close.
- [ ] **Green** repeat Red including cancellation followed immediately by a second generation.
- [ ] **Commit** `feat(web): let owners cancel slow issue drafting in place`

### Task 29: Bound AI context and apply selected fields (Q044, Q045)

**Files:** `slices/issues/{edit-values.ts,api.ts,IssueEditDialog.svelte,components/IssueComposerPanel.svelte,components/MarkdownField.svelte}`.

**Interfaces:** Task 09 values and undo records. `draftParts(body: string): { included: string; omitted: string }`; `applyCandidate(selected: ReadonlySet<Field>): void`. Reuse `COMPOSER_DRAFT_BODY_MAX_LENGTH`, `COMPOSER_BODY_MAX_LENGTH`, `COMPOSER_WHOLE_DRAFT_MAX_LABELS` and `safeMarkdown`.

- [ ] **Test RF3** `the 20000 boundary keeps a whole character`: `expect(draftParts('x'.repeat(19999)+'\u{1F642}z').omitted).toBe('\u{1F642}z')`. For 21,000 ASCII characters `expect(draftParts(body).omitted).toHaveLength(1000)`. Verify both request paths send only the prefix. Select only Title; `await expect.element(page.getByLabelText('Description (markdown)')).toHaveValue(body)` and no PATCH.
- [ ] **Red** `ui slices/issues/{IssueEditDialog,IssuesComposer,model}.test.ts` fails on unbounded create payload and all-or-nothing application.
- [ ] Cut at most 20,000 UTF-16 units, backing up one when splitting a pair. Use the same split for whole and field requests, counters and preview. Show omitted length before submission. Keep the original body locally, not in telemetry.
- [ ] Show a review step when replacing a long description. Default to preserving its exact suffix for text/Markdown; never splice partial HTML. Require explicit consent for a whole replacement; reject oversized final content rather than clipping. Keep original if review is canceled.
- [ ] In the edit dialog restrict toggles to offered title, description and labels. Apply against current values; preserve labels outside the first ten and untouched assignees. Invalidate stale suggestions and record only applied fields for Task 09. Keep ordinary short composer behavior.
- [ ] **Green** repeat Red with HTML, long fields, manual edits, unchecked fields and over-limit combined text.
- [ ] **Commit** `feat(web): protect long issue text and apply suggestions selectively`

### Task 30: Make comparison text easier to scan (Q067, Q068)

**Files:** `shell/ui/LineChanges.svelte`, `slices/{issues/components/IssueDetailPane,runs/components/RunPlanTab}.svelte`.

**Interfaces:** Retain `LineChanges` props `{before: string; after: string; label: string}` and shared `lineDiff`. In the component use `wordRange(before: string, after: string): { prefix: number; oldEnd: number; newEnd: number }` for isolated removed/added pairs.

- [ ] **Test** `folds unchanged lines and highlights revised words`: compare two 100-line strings differing by one word in line 50. Assert three neighboring lines per side; `expect(root.querySelector('mark')?.textContent).toBe('old')`. Expand all and verify the last line. At width 320 `expect(panel.scrollWidth).toBeLessThanOrEqual(panel.clientWidth)` for a long comment/feedback panel with unchanged text content.
- [ ] **Red** `ui shell/ui/primitives.test.ts slices/issues/IssuesQueue.test.ts slices/runs/RunDetailPage.test.ts` fails on unfurled comparisons.
- [ ] Collapse only long same-line spans, keep three context lines adjacent to changes, and use accessible reveal controls. Find the common word prefix/suffix in linear time; render escaped text and marks, never HTML. Keep the `null` fallback for oversized diffs. Allow ordinary punctuation breaks then `overflow-wrap:anywhere` in prose only; do not insert characters.
- [ ] **Green** repeat Red including unchanged, multiple replacements, very long lines and CRLF.
- [ ] **Commit** `feat(web): focus comparisons and wrap technical prose`

### Task 31: Reconcile conflicting work items (Q047)

**Files:** `slices/issues/{IssueEditDialog.svelte,edit-values.ts}`. **Create:** `slices/issues/components/IssueConflict.svelte`.

**Interfaces:** `reconcileEdit(original: Values, mine: Values, latest: Values, editable: readonly Field[]): { proposed: Values; conflicts: Field[]; unavailable: Field[] }`. Review props `{ original: Values; mine: Values; latest: Values; editable: readonly Field[]; onApply(next: Values): void; onCancel(): void }`. Consume Tasks 09 and 30.

- [ ] **Test** `compare without discarding my edit`: return `ISSUE_CHANGED` then an editable `r2` with a remote label and local title. `expect(reconciled.proposed).toMatchObject({title:'Mine',labels:['feature']})` for that helper result. For both titles edited `expect(reconciled.conflicts).toEqual(['title'])`. Resolve and Save; assert one new request ID and `expectedRevision === 'r2'`. No second write on mere compare.
- [ ] **Red** `ui slices/issues/{IssueEditDialog,IssuesQueue}.test.ts` fails on discard-only reload.
- [ ] Read the latest detail separately using `fetchIssueDetail` and the current lifetime. Do not call the resetting `load()` on Compare. Keep the existing discard option. Limit this path to definitive conflicts; an uncertain write retains its precise payload and request ID.
- [ ] Map current editable fields by name. For each: unchanged locally takes host; unchanged remotely or identical takes mine; otherwise require Mine, Latest or explicit editing. Compare sets unordered. Keep withdrawn fields/format changes separate with rescue while authorized; never submit unsupported changes. Preserve input on read failure.
- [ ] Resolve into the new baseline and working values, revalidate latest options/length/required fields and clear obsolete AI undo. Only explicit Save creates a sparse patch. Test repeated conflicts, closed record, failed fetch, revoked access and an out-of-order response.
- [ ] **Green** repeat Red, including the existing uncertain-save replay cases.
- [ ] **Commit** `feat(web): reconcile issue edits against the latest revision`

### Task 32: Track each uploaded image and its references (Q048, Q050)

**Files:** `slices/issues/{types.ts,model.ts,IssuesPage.svelte,components/AttachmentStrip.svelte,components/IssueComposerPanel.svelte}`.

**Interfaces:** `UploadView = { id: string; name: string; state: 'uploading' | 'uploaded' | 'failed' | 'uncertain'; receiptId?: string }`; `imageMarkdown(alt: string, url: string): string`. Keep `uploadFiles(files: FileList | File[], range?: {start: number; end: number}): void` and `extractReferencedReceipts`.

- [ ] **Test** `two identical filenames recover independently`: submit three files, interrupt one, identify its ordinal by the named row. `expect(root.querySelectorAll('[data-upload-state=uncertain]')).toHaveLength(1)`. Delete a confirmed reference and reinsert with alt text; `expect(uploadCount).toBe(beforeReinsert)` using stub counts. Assert one receipt ID on publication.
- [ ] **Red** `ui slices/issues/{IssuesComposer,model}.test.ts` fails on a single shared status.
- [ ] Keep progress keyed by connection, batch and original request ID; join confirmed receipts by ID, not name or return order. Store view metadata separately from live-only recovery bytes. Recheck or cancel only the named item using existing IDs and safeguards; never replay a success.
- [ ] Derive **In description** and **Uploaded only** from parsed destinations. Insert at the live caret, escape alt-text Markdown and enforce body length. Preserve concurrent edits, ignore stale batches and keep upload recovery on minimize. Explain loss of unresolved recovery before owner-approved navigation; never park the bytes.
- [ ] **Green** repeat Red including altered placeholders, pending work, receipt scope and cleanup failure.
- [ ] **Commit** `feat(web): track screenshot recovery and reuse uploaded images`

### Task 33: Review pasted and dropped screenshots locally (Q049)

**Files:** `slices/issues/{components/MarkdownField,components/IssueComposerPanel,components/AttachmentStrip}.svelte`. **Create:** `slices/issues/components/ScreenshotReview.svelte`.

**Interfaces:** Add `reviewFiles(files: FileList): void` to AttachmentStrip. Dialog props `{ files: readonly File[]; repository: string; onUpload(files: File[]): void; onCancel(): void }`. Confirm uses Task 32 `uploadFiles` with the captured selection.

- [ ] **Test** `pasting and dropping do not write before review`: reuse valid image bytes and DataTransfer fixtures. `expect(writes).toEqual([])` before and after Cancel; assert unchanged body, original selection and focus. Confirm two valid images once and verify two uploads, then switch scope during decode and verify no new send.
- [ ] **Red** `ui slices/issues/{IssuesComposer,IssuesQueue,IssuesSyncAndLaunch,markdown-shortcuts}.test.ts` fails on immediate upload.
- [ ] Route only file paste/drop into local review. Keep ordinary paste, IME, URL wrapping and the labeled file picker unchanged. Check existing count, byte and MIME limits first. Use temporary object URLs only for selected, preflighted local images in this dialog, never in Markdown; revoke on remove, cancel, commit, retarget and teardown. Reject unreadable items visibly.
- [ ] Show the exact repository-reader warning from the spec. Accept only the same connection/batch/description, recheck limits, restore caret and run the normal uploader once. Update existing valid paste/drop tests to explicitly confirm; invalid batches still fail without an upload.
- [ ] **Green** repeat Red including concurrent edits and scope retirement; check the picker still performs the explicit action.
- [ ] **Commit** `feat(web): preview pasted screenshots before repository upload`

## E. Launch, decisions and revision-bound evidence

### Task 34: Preview effective run configuration and retry reads (Q051, Q052, Q053)

**Files:** `slices/runs/{api.ts,labels.ts,components/RunLaunch.svelte,components/CustomRunDialog.svelte}`, `slices/issues/components/IssueComposerPanel.svelte`.

**Interfaces:** Beside `defaultRunLaunch` and `customRunLaunch` in `api.ts` expose `launchFacts(input: RunLaunch, options: RunOptionsDto): readonly {label: string; value: string}[]`. In `labels.ts` add `prerequisiteHref(code: string): string | null` for existing Settings and Runners routes.

- [ ] **Test** `preview reflects the submitted launch`: use `launch(runOptions())`; `expect(root.textContent).toContain('gpt-5-mini')` before Configure. Verify the selected planner, effective fallback roles, runner, and GitHub-controlled work against the captured input. Fail option reads, retry; `expect(writes).toEqual([])`. Cover default publication success followed by start failure.
- [ ] **Red** `ui slices/runs/{api,components/RunLaunch,components/CustomRunDialog}.test.ts slices/issues/IssuesSyncAndLaunch.test.ts` fails on generic Model and reopen-only recovery.
- [ ] Project from the exact built input and available choices; show runtime/planner and selected runner on the short path, **Planner model** and inherited/provider-managed roles in custom mode. Keep role overrides, eligibility, effort and GitHub model semantics intact.
- [ ] Reset only the failed read with cancellation/serial fencing. Present known fixes by reason and generic fallback otherwise. Say that default Create and start publishes first and retains the issue on launch failure. Preserve plain Create, custom preflight and same-request start replay.
- [ ] **Green** repeat Red for all three issue runtimes and the Classic Git restriction.
- [ ] **Commit** `feat(web): preview launch choices and retry option reads`

### Task 35: Protect a typed runner answer (Q054)

**Files:** `slices/runs/{components/RunPendingStack.svelte,detail-actions.ts}`.

**Interfaces:** Keep `onSubmitQuestionAnswer(questionId: string, rawAnswer: string): void`; add local `chooseReply(id: string, option: string): void` and `applyReply(mode: 'insert' | 'replace'): void`.

- [ ] **Test** `choosing a suggestion never posts over an answer`: for an open question with a typed value, exercise Cancel, insert at the caret and Replace. `expect(writes).toEqual([])` until Send; `expect(writes).toHaveLength(1)` after Send. Expire the question before applying and verify no dispatch.
- [ ] **Red** `ui slices/runs/RunDetailPage.test.ts` fails on immediate quick replies.
- [ ] Explicitly label empty-draft choices **Send**. With existing input, capture choice by question ID and selection; offer Insert, Replace and Cancel. Reject expansion over 4,000 characters without clipping. Check busy, live open question and ownership before sending. Keep feedback shortcuts scoped and ignore composition.
- [ ] **Green** repeat Red including mirrored and simultaneously open questions.
- [ ] **Commit** `fix(web): preserve typed answers when choosing runner replies`

### Task 36: Keep conflict guidance with the right attempt (Q055)

**Files:** `slices/runs/{RunDetailPage.svelte,model.ts,detail-actions.ts,components/ConflictRecovery.svelte}`. **Create:** `slices/runs/run-inputs.svelte.ts`.

**Interfaces:** Extend `RunDraft['fields']` by `conflict?: { key: string; guidance: string; pending: ConflictRetryPending | null }`. Add bindable `guidance?: string` to ConflictRecovery. `createRunInputs(shell: ShellPorts, runId: string, current: () => RunDetail | null)` returns `{ fields: RunDraft['fields']; readonly dirty: boolean; readonly unsentText: string; clear(): void }`. Reuse `ConflictRetryPending` from detail-actions.

- [ ] **Test** `conflict retry retains its original text and request`: remount the same eligible attempt with a shared connection store and a lost reply; `expect(second.requestId).toBe(first.requestId)` and `expect(second.guidance).toBe(first.guidance)` for the two synthetic request objects. A different attempt or owner must not restore it.
- [ ] **Red** `ui slices/runs/{RunDetailPage,model,components/ConflictRecovery}.test.ts` fails because guidance is component-local.
- [ ] Move the page's restore, retirement, store and guard effects into the new unit. Bind existing fields without losing question/piece scoping. Use run, connection, ownership, conflict attempt number and available expected refs for the attempt key. Include pending even with empty guidance. Register the active work with Task 06.
- [ ] Preserve `getConflictPending` and `setConflictPending`. Keep uncertain inputs locked, restore only on a matching attempt, use the same request on explicit replay, and clear on terminal resolution, revocation or explicit discard of unsent work. Don't erase an unresolved command as if it were just text. Never persist a full run snapshot.
- [ ] **Green** repeat Red for successful retry, definitive refusal, stale data and canceled leave.
- [ ] **Commit** `fix(web): bind conflict guidance to its recovery attempt`

### Task 37: Compare a revision and explain dependent work (Q056, Q057, Q058)

**Files:** `slices/runs/{model.ts,run-inputs.svelte.ts,RunDetailPage.svelte,components/RunPendingStack.svelte,components/RunPlanTab.svelte,components/PlanRevisionDiff.svelte}`.

**Interfaces:** Task 36 exposes `readonly retiredFeedback: {from: number; to: number | null} | null`. `skipImpact(pieces: readonly Piece[], id: string): { direct: Piece[]; indirect: Piece[] }`; `onReviewRevision(revision: number): void` and `onSelectPiece(id: string): void` from run detail.

- [ ] **Test** `replacement explains retired feedback and links its diff`: with dirty v1 then v2 `expect(root.textContent).toContain('v1')`, open comparison and verify `sampleDetail.revisions![0]!.feedback` beside v2. No stale submit. `it('skip names all affected dependents')`: a diamond dependency yields two direct and exactly one indirect entry even with duplicate edges.
- [ ] **Red** `ui slices/runs/{RunDetailPage,model}.test.ts` fails without the explanation or dependency list.
- [ ] Distinguish server replacement from a successful local send. Clear only superseded feedback, retain no retired draft text and show the new revision or changed-availability reason. Link to the adjacent revision comparison and show the recorded previous request only when present. Do not manufacture a diff for a missing revision.
- [ ] Walk reverse dependencies with a visited set initialized to the skipped ID. Sort by ordinal, distinguish direct/transitive and tolerate unknown IDs. Use internal piece selection links and keep the same skip guard and confirmation for both pending and Pieces actions.
- [ ] **Green** repeat Red with empty feedback, disconnected access and a cyclic fixture.
- [ ] **Commit** `feat(web): explain revised plans and the impact of skipping work`

### Task 38: Connect review findings to verified files (Q060, Q061)

**Files:** `slices/runs/{reviewed-pull.svelte.ts,RunDetailPage.svelte,components/RunHeader.svelte,components/RunPiecesTab.svelte,components/RunFiles.svelte}`. **Create:** `slices/runs/file-position.ts`.

**Interfaces:** `Finding = NonNullable<Piece['review']>['findings'][number]`; `FileJump = { path: string; head: string; base: string; fileId: string; line?: number }`. `findingJump(piece: Piece, finding: Finding, pull: LivePull): FileJump | null` and `pageFor(index: number): number` in file-position. Use Task 02's change callback and a transient `jump?: FileJump` prop.

- [ ] **Test** `a moved base revokes both file focus and consent`: open merge review and invalidate the base with unchanged head. `expect(btn('Confirm merge').query()).toBeNull()`; re-read and open updated files. With a matching piece PR and finding on line 801 `expect(pageFor(800)).toBe(1)`. Test same basename, renamed-only, absent proof and delayed old content.
- [ ] **Red** `ui slices/runs/{RunDetailPage,api,diff-lines}.test.ts` fails on plain-text findings and missing review action.
- [ ] Compare prior and latest known base ref, snapshot, base SHA and head; clear obsolete content/confirmation immediately on invalidation including failed reads. Show only known short refs and a fresh-read route to **Review updated files**. Never display a digest as a commit.
- [ ] Require matching PR number, identity and head plus exact current path, file ID, proof and base snapshot. Otherwise state why a finding cannot be located and only offer an explicitly labeled current-file handoff when listed. Retain the signed read shape; no path, line or text in navigation or requests.
- [ ] Navigate via existing `selectTab('files')`. Resolve only a matching loaded preview; use `RUN_FILES_LINES_PER_PAGE` for zero-based paging. Prefer the exact new-side line; when missing from a partial patch try the loaded source transiently. Focus after `tick()` and explain missing coordinates. Never change saved display preferences for a jump.
- [ ] **Green** repeat Red and verify no old content after an out-of-order response.
- [ ] **Commit** `feat(web): open review evidence at a verified revision`

### Task 39: Navigate hunks and search across preview pages (Q062, Q063, Q065)

**Files:** `slices/runs/{file-position.ts,components/RunFiles.svelte}`.

**Interfaces:** Task 38 `pageFor`; `hunks(lines: readonly ParsedDiffLine[]): number[]` and `matchesInFile(lines: readonly ParsedDiffLine[], query: string): {index: number; offset: number}[]`. In RunFiles `revealLine(index: number): Promise<void>`.

- [ ] **Test** `literal search and hunk jumps cross 500-line pages`: put the second hunk and literal `[x]` on rendered line 801. `expect(matchesInFile(lines,'[x]')[0]?.index).toBe(800)`. Assert navigation in both directions, disabled bounds, one file read, context caption and no Source hunk controls. Filter away the open file, reveal it and check no new request.
- [ ] **Red** `ui slices/runs/{diff-lines,RunDetailPage}.test.ts` fails on absent local search and hunk controls.
- [ ] Search loaded text with literal non-overlapping matches, expose position/total and distinguish a partial patch. Use parsed `kind === 'hunk'` and `hunkContext`; share page, scroll and focus handling with Task 38. Keep only 500 rendered lines, preserve clipboard contents and reset match positions on evidence changes.
- [ ] Show File N of M, **Current file outside filter** plus Reveal, no results or file removed distinctly. Do not switch selection or refetch on query change. Keep bracket keys out of editable controls.
- [ ] **Green** repeat Red for empty, oversized, binary, removed and partial data.
- [ ] **Commit** `feat(web): navigate hunks and search all loaded file lines`

## F. Activity and cost evidence

### Task 40: Reserve amber for actual decisions (Q072)

**Files:** `slices/runs/components/{ActivityEventTree,ActivityFilterBar,RunHeader}.svelte`, `slices/jobs/components/JobContractPane.svelte`.

**Interfaces:** Preserve badge/status data. Map non-decision warning selectors to existing slate, neutral and Task 03 log colors.

- [ ] **Test** `warnings are not owner questions`: for warning, orphan, reconnect and schedule elements, `expect(getComputedStyle(warning).backgroundColor).not.toBe('rgb(255, 240, 215)')`. Compare a real approval card against amber. Check labels without color.
- [ ] **Red** `ui slices/runs/{RunDetailPage,components/RunActivityTab}.test.ts slices/jobs/JobsPage.test.ts` fails on warning amber.
- [ ] Adjust light and raw warning marks, orphan badges, connection states, skipped slots and non-decision PR notices. Retain error red and genuine decision prompts. Check both log modes and activity label text.
- [ ] **Green** repeat Red and recheck raw contrast.
- [ ] **Commit** `fix(web): distinguish operational warnings from owner decisions`

### Task 41: Freeze live activity without a second backlog (Q073)

**Files:** `slices/runs/components/{RunActivityTab,ActivityFilterBar}.svelte`. **Create:** `slices/runs/activity-window.svelte.ts`.

**Interfaces:** `createActivityWindow(limit: number)` owns `readonly events: RunActivityEventDto[]`, `frozen`, `unread`, `trimmed`, `reset(events: RunActivityEventDto[]): void`, `freeze(): void`, `append(event: RunActivityEventDto, matches: boolean, following: boolean): void`, `prepend(earlier: readonly RunActivityEventDto[]): void`. Keep `readRunActivity` and `openRunActivityStream` unchanged.

- [ ] **Test RF4** `freeze wins against late history and 2001 live events`: use `makeEvent`, `makeActivityResponse` and a deferred earlier page. Expand a row, freeze, emit 2,001 unique matching frames and a duplicate, then resolve the page. `expect(root.textContent).toContain('2001 new')`; verify the same expanded row remains. Resume: `expect(FakeEventSource.instances.filter(s=>!s.closed)).toHaveLength(1)`.
- [ ] **Red** `ui slices/runs/{activity-client,components/RunActivityTab}.test.ts` fails on missing Freeze.
- [ ] Extract the existing bounded window, keeping normal scroll pause and browsing history separate. Freeze aborts/invalidates pending history. Skip appending while frozen; count unique matching later sequences using high-water marks, not an ever-growing set. Keep level counts independent and respect authoritative snapshot watermarks.
- [ ] Display frozen and connection states separately. A new local query restarts the unread count; a server filter resets the view. Resume via the existing reload nonce and one fresh tail, closing the old subscription first. Authentication loss purges the frozen data. Keep the component below 550 lines.
- [ ] **Green** repeat Red, including history trimming, mirrored polling, terminal completion, 401 and unmount.
- [ ] **Commit** `feat(web): freeze a bounded activity window during live updates`

### Task 42: Reveal context without exporting it (Q074, Q075)

**Files:** `slices/runs/{activity-model.ts,components/RunActivityTab.svelte,components/ActivityEventTree.svelte,components/ActivitySearch.svelte}`.

**Interfaces:** `surroundingEvents(events: readonly RunActivityEventDto[], seq: number): RunActivityEventDto[]` in activity-model. Task 41 supplies the loaded window. Tree props add `onContext(seq: number): void` and `contextSeq: number | null`.

- [ ] **Test** `18 matches export exactly 18 rows despite context`: use 200 loaded events, reveal a middle hit with a nonadjacent parent. `expect(surroundingEvents(events,10).map(e=>e.seq)).toEqual([2,8,9,10,11,12])` with parent 2. `expect((await blob.text()).trim().split('\n')).toHaveLength(18)` for the captured Blob. Check safe filename and disabled zero.
- [ ] **Red** `ui slices/runs/{activity-model,components/RunActivityTab}.test.ts` fails on missing context and export count.
- [ ] In loaded chronological order reveal two neighbors on each side and the loaded parent, deduplicated. Render a separate labeled context block for raw and folded rows without changing `filtered`, connection filters or query. Clear selection on query/window change.
- [ ] Export the existing chronological match list only. Name the button **Export N matching events** with singular handling, and the file `run-activity-YYYYMMDDTHHMMSSZ.jsonl` in UTC. Update the old generic export assertion.
- [ ] **Green** repeat Red with first/last matches, unloaded parent and repeated sequences.
- [ ] **Commit** `feat(web): inspect activity context and label filtered exports`

### Task 43: Retain small measured costs (Q076)

**Files:** `shell/ui/units.ts`, `slices/runs/{control-room-client.ts,components/RunCostTab.svelte,components/RunSessionsTab.svelte,components/RunOverview.svelte}`, `slices/overview/OverviewPage.svelte`.

**Interfaces:** `creditText(value: number | null, missing: number): string` in units, consumed by `formatCreditsCompact` and numeric credit cells only. Keep estimated USD, counts and raw export precision distinct.

- [ ] **Test** `small positive amounts and lower bounds never look like zero`: `expect([0,0.004,0.04,null].map(n=>creditText(n,0))).toEqual(['0','< 0.01','0.04','—'])`, `expect(creditText(0.004,1)).toBe('> 0')`, `expect(creditText(1.239,1)).toBe('≥ 1.23')`. Assert the rendered Cost and Sessions rows too.
- [ ] **Red** `ui shell/ui/units.test.ts slices/runs/{control-room-client,RunDetailPage}.test.ts slices/overview/OverviewPage.test.ts` fails on the rounded zeros.
- [ ] Use the existing threshold and floor formatter. Preserve explicit Not measured/Unmeasured copy where already shown. Apply the positive lower-bound treatment to tiny incomplete totals, not the complete-value less-than convention. Keep the unit conversion and measured bars unchanged.
- [ ] **Green** repeat Red, including exact zero plus missing checkpoints.
- [ ] **Commit** `fix(web): keep small positive run costs distinguishable`

### Task 44: Traverse a sparkline with one Tab stop (Q077)

**Files:** `slices/insights/components/InsightsSummaryCards.svelte`. Reuse the existing positioner from `shell/ui/tooltip.svelte.ts` unchanged.

**Interfaces:** Inside the summary use `onSparkKey(event: KeyboardEvent, kind: SparkKind, index: number): void` and one active bucket per series. Use `pinPanel(panel, anchor, 'top')` for the rich tip.

- [ ] **Test** `arrows traverse dates without trapping Tab`: `expect(spark.querySelectorAll('[tabindex="0"]')).toHaveLength(1)` for each interactive SVG. Navigate End, Home, right and Enter; assert one drill for the focused bucket. Escape hides the tip. At 540 x 360 `expect(tip.getBoundingClientRect().bottom).toBeLessThanOrEqual(innerHeight)`.
- [ ] **Red** `ui slices/insights/components/InsightsAnalytics.test.ts` fails on one Tab stop per bucket.
- [ ] Rove focus on left/right, Home/End, clamp on data changes, keep active bucket and values accessible. Reuse existing collision-aware positioning and Escape handling with cleanup. Preserve pointer inspection, Space/Enter and no activation on arrows.
- [ ] **Green** repeat Red with one, many and zero points and a replaced range.
- [ ] **Commit** `feat(web): make sparkline navigation keyboard efficient`

### Task 45: Make cost bands and credit scopes legible (Q078, Q079)

**Files:** `slices/insights/{InsightsPage.svelte,components/InsightsDistribution.svelte,components/InsightsRunsDrawer.svelte}`.

**Interfaces:** Reuse `onSelect({bucket: bucket.id})`, `applyFilter` and the grid's `onLoadMore`. No additional report query or second result list.

- [ ] **Test** `a dense band has an equivalent full-size list`: with 60 runs assert `expect(root.textContent).toContain('24 of 60')`, expanded `48 of 60` when those counts are loaded and visible. Activate the named band by keyboard; verify bucket parameter and paged rows. `expect(root.textContent).toContain('2 selected, 5 in range, 8 whole run')`.
- [ ] **Red** `ui slices/insights/{InsightsPage,components/InsightsAnalytics}.test.ts` fails on missing subset and scope help.
- [ ] Promote the existing band action to a clearly named list route, at least 24 px, keeping all other drill filters. Report actual visible or sampled coverage, not a fabricated total; use a subset label where clipping prevents an exact visible count. Keep exact tables and selection. Put a short disclosure by the three headers explaining overlap, not addition.
- [ ] **Green** repeat Red including repeat selection, partial usage, narrow grid and end of paging.
- [ ] **Commit** `feat(web): explain cost bands and contribution scopes`

## G. Operations and customization

### Task 46: Explain unsupported job choices and skipped runs (Q082, Q084)

**Files:** `slices/jobs/components/JobContractPane.svelte`, `slices/jobs/constants.ts`. **Create:** `slices/jobs/contract-guidance.ts`.

**Interfaces:** `jobGuidance(runtime: JobRuntime, policy: OutputPolicy): string | null`; `scheduleProblem(code: string): { message: string; detail?: string }`. Consume Jobs' runtime/output label and problem maps.

- [ ] **Test** `an unsupported pairing is explained without changing it`: `expect(jobGuidance('github_managed','report_only')).toContain('Draft PR')`, `expect(jobGuidance('factory_managed','draft_issues')).toBeNull()`. Assert BYOC definition-only wording, selected button `aria-pressed`, and a neutral fallback for an unmapped schedule reason.
- [ ] **Red** `ui slices/jobs/{JobsPage,model}.test.ts` fails on absent pairing feedback and raw schedule codes.
- [ ] Represent permitted outputs as data in the existing job presentation catalog, not dispatch branches. Show compatibility for new and saved forms: factory reports/staged issues, GitHub tracking issue for draft PR, BYOC definition only. Preserve server behavior. Render a concise known reason and next step or generic guidance with a validated code under Details, plus the occurrence time. Never trigger a rerun.
- [ ] **Green** repeat Red for all nine combinations and a stale scheduled occurrence.
- [ ] **Commit** `feat(web): explain job compatibility and skipped schedules`

### Task 47: Confirm the exact staged draft (Q086)

**Files:** `slices/jobs/{job-confirmations.ts,JobsPage.svelte,components/JobOutputDrawer.svelte}`.

**Interfaces:** Task 10 helper module adds `discardJobPrompt(job: ScheduledJob, run: JobExecution, draft: StagedDraft): ConfirmRequest`. Keep `onResolveDraft(run, draftId, resolution)` and `runResolveDraftAction` unchanged.

- [ ] **Test RF5** `a delayed discard cannot cross repositories`: use identical job IDs and execution numbers. Change connection during an unresolved prompt and `expect(writes).toEqual([])`. With an older run pinned append a newer run on that job; confirm the original pending draft. `expect(writes[0]).toContain('/runs/manual-28/drafts/draft-1/discard')`.
- [ ] **Red** `ui slices/jobs/JobsPage.test.ts` fails on direct discard.
- [ ] Confirm via the existing shell, naming title, repository and execution. Resolve only the reviewed connection/job key, run key and draft ID in pending state. Ignore changed selection, version or draft contents, but allow an unrelated newer execution when the pin is preserved. Keep publishing independent and update the original direct-discard test.
- [ ] **Green** repeat Red including canceled, already publishing and followed-latest cases.
- [ ] **Commit** `fix(web): confirm the exact staged job draft before discard`

### Task 48: Show actual Classic Git registration expiry (Q088)

**Files:** `slices/repo-connectors/LocalGitConnect.svelte`.

**Interfaces:** Use `LocalSelectionsDto['items'][number].expiresAt` in epoch milliseconds and `clock.now`. `selectionValid(id: string, now: number): boolean` is local to this component.

- [ ] **Test** `the selection expires while the target review is open`: use the existing Settings host-selection fixture with 600,000 ms lifetime. Advance to expiry, `expect(btn('Connect Classic Git').query()).toBeNull()` and verify no connect request. Resolve a delayed inspection, then re-register; require new inspection and confirm.
- [ ] **Red** `ui slices/settings/SettingsPage.test.ts` fails on a still-actionable expired preview.
- [ ] Show remaining time per selection and next to review; check the real time again on submit, remove expired preview and provide registration or native picker guidance. Distinguish expiry from an in-flight connect response. Never send paths or automatically adopt refreshed refs.
- [ ] **Green** repeat Red plus `npm run build && npm run test:browser -- LocalGit.e2e.test.ts`; require the isolated local journey to pass.
- [ ] **Commit** `feat(web): show when Classic Git registration needs renewal`

### Task 49: Explain runner readiness and copy the right approval code (Q089, Q090)

**Files:** `slices/runners/RunnersPage.svelte`, `slices/settings/components/RuntimesSettingsTab.svelte`. **Create:** `slices/runners/model.ts`.

**Interfaces:** `runnerReadiness(runner: RunnerSummaryDto): {label: string; next: string}` in the runners slice. Use `CopyButton` keyed by `flow.flowId`. No additional polls.

- [ ] **Test** `online is not a launch guarantee`: `expect(runnerReadiness(makeRunner({online:true,engineAvailable:false})).label).toBe('Engine unavailable')`. Cover missing grant/engine, reauth, full and offline. `it('replacing the approval flow clears copy state')`: `expect(copy).toHaveBeenCalledOnce()` for the clipboard spy; no code in status, telemetry or retained callbacks.
- [ ] **Red** `ui slices/runners/RunnersPage.test.ts slices/settings/SettingsPage.test.ts` fails for missing assessment and Copy.
- [ ] Evaluate known device, grant, link, engine and capacity facts. Distinguish unknown from false and busy from blocked; show the existing approval or recovery action. Use the same projection on the Settings summary where fields exist. Keep account limits and actual run admission authoritative elsewhere.
- [ ] Show Copy only on the current nonexpired runner flow. Make failure local and select manually if necessary. Remove stale code and feedback on flow change, expiry, cancel or unmount, including a late clipboard resolution. Do not reuse the owner grant code.
- [ ] **Green** repeat Red for concurrent runner flows, visibility changes and expired approvals.
- [ ] **Commit** `feat(web): distinguish runner readiness and simplify approval`

### Task 50: Review effective default changes (Q091)

**Files:** `slices/settings/{SettingsPage.svelte,components/AgenticSettingsTab.svelte}`.

**Interfaces:** Pass `savedRunDefaults: RunDefaults | null` into the tab. Derive `readonly { label: string; before: string; after: string }[]` from that baseline, the four bound model IDs and `runWorkMode`.

- [ ] **Test** `staging all phases shows only changed defaults`: two phases already match the selected catalog model. `expect(root.querySelectorAll('[data-default-change]')).toHaveLength(2)`. Reset, change runtime only, Save; verify one defaults PUT and no loadout PUT.
- [ ] **Red** `ui slices/settings/SettingsPage.test.ts slices/loadouts/DefaultLoadouts.test.ts` fails on a generic dirty notice.
- [ ] Reuse `modelNameFor`, handle absent defaults explicitly and show a compact before/after list adjacent to Save defaults. The header form and sticky bar share the same pending view. Reset, successful save and failed save preserve the independent loadout state.
- [ ] **Green** repeat Red with unavailable models and simultaneous unsaved loadouts.
- [ ] **Commit** `feat(web): review staged runtime and phase defaults`

### Task 51: Report loaded catalog coverage (Q092)

**Files:** `slices/{agents/AgentsPage,skills/SkillsPage,plugins/PluginsPage,mcp-servers/McpServersPage}.svelte`.

**Interfaces:** Use each catalog's existing `nextCursor`, search, loaded and filter state, with its own `load`/`loadList`. No generic catalog store.

- [ ] **Test** `a catalog hit on page two is discoverable` in each suite: first page no match plus cursor. `expect(root.textContent).toContain('in loaded items')`. Load more, `await expect.element(text('second-match')).toBeVisible()` using a synthetic name and verify query/origin are unchanged. Failed reads never establish a final zero.
- [ ] **Red** `ui slices/{agents/AgentsPage,skills/SkillsCatalogAndCreate,plugins/PluginsPage,mcp-servers/McpServersPage}.test.ts` fails on definitive first-page empties.
- [ ] Keep the existing next-page control reachable even if every loaded row is filtered out. Qualify interim results and counts, keep archived and owner filters separate, and show an exhaustive empty state only after a successful final read. No automatic fetching of the whole catalog.
- [ ] **Green** repeat Red; check the MCP page remains within budget.
- [ ] **Commit** `fix(web): qualify catalog searches until the last page`

### Task 52: Navigate, preview and undo invisible edits (Q094)

**Files:** `slices/skills/{FrontmatterNotice,SkillEditor}.svelte`, `slices/agents/AgentEditor.svelte`.

**Interfaces:** Pass `jump(offset: number): void` to FrontmatterNotice, keeping its `strip(pattern: RegExp): void` callback. Add `undoStrip(): void` and `canUndoStrip: boolean` supplied by the editor that owns the value.

- [ ] **Test** `inspect before stripping and undo without changing siblings`: with an invisible character on line two, `expect(field.selectionStart).toBe(original.indexOf('\u200B'))` for the active textarea. Preview leaves it intact. Confirm then Undo; `expect(field.value).toBe(original)`. After manual typing, Undo cannot overwrite it.
- [ ] **Red** `ui slices/skills/{SkillsCatalogAndCreate,SkillsVersionsAndBundle}.test.ts slices/agents/AgentsPage.test.ts` fails on immediate stripping.
- [ ] Use the existing hidden-character regex, stable character offsets and safe code-point labels. In structured mode target the corresponding input; keep raw and structured snapshots independent. Preview changed lines without rendering source as HTML. Store one local pre/post edit pair, invalidate after further editing or a record/version switch. Preserve original line endings on undo.
- [ ] **Green** repeat Red with multiple hits on one line, raw/structured agents and companion drafts.
- [ ] **Commit** `feat(web): inspect invisible characters before editing definitions`

### Task 53: Compare uploaded skills to the current owner version (Q095)

**Files:** `slices/skills/{SkillsPage.svelte,components/SkillVersionDiff.svelte}`.

**Interfaces:** Extend local `Conflict` with `base?: SkillVersionFiles`. Consume `readStore<SkillVersionFiles>` and the existing `SkillVersionDiff` changes mode `{ before: SkillFile[]; after: SkillFile[] }`.

- [ ] **Test** `review a replacement bundle before adding its version`: use existing `serveConflict`/skill fixtures. Show an added, removed and changed file, `expect(root.textContent).toContain('Line endings changed')` for the endings case. Assert no version POST on compare/cancel; change the base before save and require renewed review.
- [ ] **Red** `ui slices/skills/{SkillsCatalogAndCreate,SkillsVersionsAndBundle}.test.ts` fails on the offer without a comparison.
- [ ] On owner-name collision read only the recorded latest version using the existing detail GET pattern. Keep upload identity and version through the response. Label change kind by path membership; retain binary, oversized and identical-content handling. Enable Add only after current review; a stale base requires a new comparison. No built-in replacement or automatic version POST.
- [ ] **Green** repeat Red with failed reads, stale base and no-op upload.
- [ ] **Commit** `feat(web): compare colliding skill uploads before versioning`

### Task 54: Undo removing a plugin file (Q096)

**Files:** `slices/plugins/{PluginIde,PluginsPage}.svelte`.

**Interfaces:** Keep `onUpdateDraft(files: PluginFile[]): void`. Local `undoRemoval(): void` consumes one immutable `{file: PluginFile; index: number; base: PluginRevision; pluginId: string}` and a live editor identity.

- [ ] **Test** `undo a removed modified file independently`: edit two files, remove one then restore. `expect(paths).toEqual(originalOrder)` for rendered path labels and `expect(editor.value).toBe(editedText)` for the restored textarea. Check sibling content, executable mode, binary bytes and no writes. Repeat with a case-insensitive replacement at the path.
- [ ] **Red** `ui slices/plugins/PluginsPage.test.ts` fails without Undo.
- [ ] Offer one inline Undo with the removed path, not a cached server version. Reinsert into the current list at the bounded original index and reopen it. On changed base, save, discard, replacement, read-only mode, collision or unmount, clear recovery and explain a rejected restore. Preserve the manifest and last-file guards.
- [ ] **Green** repeat Red across closed tabs, version changes and a second removal.
- [ ] **Commit** `feat(web): undo a plugin draft file removal`

### Task 55: Inspect just the MCP changes (Q098)

**Files:** `slices/mcp-servers/components/McpToolCatalogPanel.svelte`.

**Interfaces:** `reviewRows(pending: ToolListing, accepted: ToolListing | null): { name: string; kind: 'added' | 'changed' | 'removed'; tool?: ToolDto }[]`. Keep `onaccept(listingId: string): void`.

- [ ] **Test** `filtering a listing does not narrow acceptance`: add, remove and change one tool while another is unchanged. Toggle **Changes only**; `expect(review.querySelectorAll('[data-change]')).toHaveLength(3)`. Jump to the removed tool and verify the accepted schema. Accept exactly the pending listing ID.
- [ ] **Red** `ui slices/mcp-servers/McpServersPage.test.ts` fails without the filtered review.
- [ ] Index accepted and proposed descriptions by name. Resolve removals only from the accepted side and label missing definitions. Use locally generated DOM IDs, readable change labels and focusable anchors; preserve escaped text and bounded schema diffs. Reset on pending ID change and label the action **Accept entire listing** while filtered.
- [ ] **Green** repeat Red including a superseded listing and a hidden-character marker.
- [ ] **Commit** `feat(web): inspect MCP listing changes without partial acceptance`

### Task 56: Explain the advisory tool budget (Q099)

**Files:** `slices/loadouts/{DefaultLoadouts,LoadoutBudgetBar}.svelte`.

**Interfaces:** Derive `ToolBudget = { required: number; optional: number; unresolved: number; servers: {name: string; count: number}[] }` in the budget component's module script. Pass `budget: ToolBudget` and `unsaved: boolean` alongside the existing total.

- [ ] **Test** `the budget distinguishes removable tools`: for 26 unique selections including three required, one unresolved and a duplicate, `expect(roleGroup('Planner').element().textContent).toContain('3 required')`; verify 22 optional, 1 unresolved and total 26. `await expect.element(btn('Save default loadouts')).toBeEnabled()` when otherwise valid.
- [ ] **Red** `ui slices/loadouts/DefaultLoadouts.test.ts` fails on a total-only meter.
- [ ] Join selected tools to the current role choices using `toolKey`, not name alone. Count mutually exclusive categories, order the top three contributing servers by count then name and label draft vs saved. Preserve real required locks and the `TOOL_WARNING_THRESHOLD` of 25. Do not convert warnings into refusals.
- [ ] **Green** repeat Red at 25, above 25, stale preview and duplicated tool names on different servers.
- [ ] **Commit** `feat(web): explain required and optional BYOC tool counts`

### Task 57: Explain Information matches in their own words (Q100)

**Files:** `slices/information/{InformationPage.svelte,information-model.ts}`.

**Interfaces:** `matchingExcerpt(record: InformationRecord, query: string): string | null` in information-model. Consume existing `HighlightText`, `informationHref` and `focusRecord`.

- [ ] **Test** `a body-only match explains itself`: search `loadout/plugin`, `expect(results.element().querySelector('mark')?.textContent).toBe('loadout/plugin')` for the existing matching-list locator. Select it and check `expect(decodeURIComponent(location.search)).not.toContain('loadout/plugin')` and the correct focused record.
- [ ] **Red** `ui slices/information/{InformationPage,information-model}.test.ts` fails on title-only results.
- [ ] Match label/title first, then summary, evidence, field label/value in display order. Return a clipped excerpt centered on the first actual match with up to 60 characters either side. Avoid hits spanning unrelated fields. Render text only. Keep short mode, deep links and clipboard behavior.
- [ ] **Green** repeat Red with punctuation and a no-match query.
- [ ] **Commit** `feat(web): show matching excerpts in Information search`

## H. Discovery and comparisons

### Task 58: Discover chord destinations and narrow the picker (Q003, Q006)

**Files:** `shell/{AppShell.svelte,ui/keys.ts,layout/ScopePicker.svelte}`.

**Interfaces:** Extend `createKeyReader` with `read.cancelPending(): void`; retain `read.awaitingTarget()` and current timeout. Task 13 supplies `repoCounts`. Picker state `needsOnly: boolean` is ephemeral.

- [ ] **Test** `a pending chord has a cancelable guide`: after G `await expect.element(text('Go to a page')).toBeVisible()` outside a modal; after Escape plus I, `expect(location.pathname).toBe('/overview')`. `it('attention and name filters intersect')`: with 30 repositories and two named matches, only one needs the owner; `expect(onChoose).not.toHaveBeenCalled()` while toggling.
- [ ] **Red** `ui shell/{AppShell,ui/keys,layout/ScopePicker}.test.ts` fails on both missing controls.
- [ ] After the pending G show a non-focus-stealing guide derived from Task 12 keys. Cancel both reader and hint on Escape, timeout at 1,500 ms, editing, dialog, mode or route change. Do not suppress normal shortcut precedence.
- [ ] Add **Only repositories needing me** beside search using verified counts. Apply both filters, retain incomplete coverage text and current scope, preserve selection only on explicit choice, and clear local filters on close.
- [ ] **Green** repeat Red with Alt mode, Off, composition and no matching repositories.
- [ ] **Commit** `feat(web): guide navigation chords and narrow the repository picker`

### Task 59: Summarize changes on return (Q008)

**Files:** `shell/{shell-pulse.svelte.ts,layout/ShellBanners.svelte,AppShell.svelte}`.

**Interfaces:** Add `stage?: ControlRoomRunDto['stage']` to the compact pulse row. `readonly awayChanges: readonly { run: PulseRunItem; kind: 'pending' | 'stage' }[]` and `dismissAway(): void` on the shell-owned pulse.

- [ ] **Test** `return compares against departure, not the previous hidden poll`: send two hidden snapshots and remove another row. `expect(pulse.awayChanges.map(x=>x.run.runId)).toEqual(['waiting','moved'])`. Verify no completion for absence, no additional fetch, no repeat on a later identical poll and nothing after owner retirement.
- [ ] **Red** `ui shell/{shell-pulse,AppShell}.test.ts` fails without departure tracking.
- [ ] Capture only IDs, pending identities and stages once on hide; compare overlapping authorized records to the latest valid snapshot on return. If no newer snapshot exists wait for the next regular read. Deduplicate by run, prioritize new requests, label partial coverage and never infer prior state for first-seen rows.
- [ ] Render a dismissible neutral **While you were away** disclosure below more urgent notices. Use current links and human stage names. Clear on retirement, access loss or a new departure. No copied activity or stored titles.
- [ ] **Green** repeat Red with failed reads and repeated visibility events.
- [ ] **Commit** `feat(web): summarize newly waiting work after tab return`

### Task 60: Collapse notification bursts (Q012)

**Files:** `shell/feedback/{ToastHost.svelte,toasts.svelte.ts}`.

**Interfaces:** Extend Task 16 holds with `setConcealed(id: number, hidden: boolean): void` on `ToastQueue`. Preserve `runActivation` single-use behavior.

- [ ] **Test** `burst keeps three visible and the focused action reachable`: enqueue six different messages. `expect(root.querySelectorAll('[data-toast]:not([hidden])')).toHaveLength(3)` when collapsed. Open **More notifications**, invoke an older Undo twice; `expect(undo).toHaveBeenCalledOnce()`. Dispose while expanded and check no remaining entries.
- [ ] **Red** `ui shell/{feedback/ToastHost,AppShell}.test.ts` fails on uncapped visible stack.
- [ ] Show three recent records, keeping any focused record in place. Provide an accessible disclosure with hidden count and bounded scrolling. Pause concealed actionable/error entries, let ordinary messages expire, handle simultaneous global holds, coalescing, focus after removal and reduced motion. Drop session-bound notifications on retirement; no persistent notification history.
- [ ] **Green** repeat Red with an active modal and keyboard traversal.
- [ ] **Commit** `feat(web): keep notification bursts out of the workspace`

### Task 61: Find similar issues without leaving the composer (Q041)

**Files:** `slices/issues/{IssuesPage.svelte,model.ts,components/IssueComposerPanel.svelte}`.

**Interfaces:** `similarOpenIssues(title: string, connectionId: string, rows: readonly ScopedIssue[]): ScopedIssue[]`. Pass `candidates: readonly ScopedIssue[]` from current authorized, reconciled open rows before local filtering.

- [ ] **Test** `suggestions are local, bounded and scoped`: include four near titles, a closed issue and a matching title in another repo. `expect(similarOpenIssues('Retry failed imports','c1',rows).map(r=>r.item.key)).toEqual(['2','3','4'])` with those three best matches in the seed. No fetch on typing; open the disclosure and check the draft survives.
- [ ] **Red** `ui slices/issues/{model,IssuesComposer,IssuesQueue}.test.ts` fails on missing suggestions.
- [ ] Normalize case and whitespace. Prefer exact title; otherwise require at least two shared distinct word tokens and rank by shared/union token count, retaining queue order on ties. Limit to three. Omit when no usable open subset exists. Label results **Similar open issues in loaded items**; allow inspection without publishing, changing repository or preventing Create.
- [ ] **Green** repeat Red on partial lists, a target change, blank input and punctuation.
- [ ] **Commit** `feat(web): surface similar loaded issues during drafting`

### Task 62: Track viewed evidence and preserve file position (Q064, Q066)

**Files:** `slices/runs/{RunDetailPage.svelte,file-position.ts,components/RunFiles.svelte}`.

**Interfaces:** Tasks 38-39 supply verified identity and `revealLine`. `correspondingIndex(lines: readonly ParsedDiffLine[], newLine: number | null): number | null`; `viewed: Set<string>` backed by a page-owned `SvelteSet` of file identities, never Web Storage.

- [ ] **Test** `a view toggle follows a real line without marking it reviewed`: a context/add line maps to new line 801, `expect(correspondingIndex(source,801)).toBe(800)`, `expect(correspondingIndex(source,null)).toBeNull()`. Mark explicitly then change base without changing head; `expect(root.textContent).toContain('0 viewed')`. No command issued.
- [ ] **Red** `ui slices/runs/{RunDetailPage,diff-lines}.test.ts` fails on returning to page zero and missing marks.
- [ ] Track marks per run/base/head/file ID across tab changes only, with exact filtered Next unviewed and partial-list wording. Clear on identity, proof availability or authorization loss. Opening or copying never marks or approves a file.
- [ ] Capture the first visible data line from rendered rows before toggling modes. Use true new-side coordinates; ignore meta/hunk headers. For deletions, missing hunks or unavailable content show the limitation and start at the first available page, never an approximate line. Account for wrapping and nonzero pages.
- [ ] **Green** repeat Red, including prior path-privacy and merge-revision tests.
- [ ] **Commit** `feat(web): retain inspection position within a verified revision`

### Task 63: Keep the document outline oriented (Q069)

**Files:** `shell/ui/{DocumentOutline,MarkdownPreview}.svelte`.

**Interfaces:** Keep `extractMarkdownHeadings` and the three-heading threshold. Use generated heading IDs, `jump(index: number): void` and `returnToOutline(): void`.

- [ ] **Test** `jump, scroll, return to the originating entry`: use two repeated heading titles and a fenced pseudo-heading. Jump to the fourth, scroll to the fifth and assert `expect(current.getAttribute('aria-current')).toBe('location')` on the fifth. Return: `expect(document.activeElement).toBe(fourth)` for the original outline button, unchanged URL.
- [ ] **Red** `ui shell/ui/{MarkdownPreview,markdown}.test.ts` fails on absent orientation.
- [ ] Observe rendered headings in the active scroll region. Choose the last heading crossing its top, keep the explicit originating index separately and reset both on changed Markdown/container. Return via keyboard; disconnect observers and never rewrite the run hash.
- [ ] **Green** repeat Red under keyboard scrolling and reduced motion.
- [ ] **Commit** `feat(web): track and revisit the active document section`

### Task 64: Compare two permitted screenshots (Q070)

**Files:** `shell/ui/ImageLightbox.svelte`. **Create:** `shell/ui/ImageComparison.svelte`.

**Interfaces:** Consume only the lightbox's `images: readonly {url:string; alt:string}[]`. Comparison props `{ images: readonly {url:string; alt:string}[]; initial: number; onExit(): void }`. `mappedScroll(offset: number, extent: number, otherExtent: number): number` in the comparison module script.

- [ ] **Test** `compare only distinct gallery images`: select two, swap and verify captions; no third-party or other-repository source. `expect(mappedScroll(50,100,400)).toBe(200)`, `expect(mappedScroll(50,0,400)).toBe(0)`. At content widths 719/720 expect one/two visible panes. Check arrow scrolling, broken image and Escape focus return.
- [ ] **Red** `ui shell/ui/MarkdownPreview.test.ts slices/issues/IssuesComposer.test.ts` fails without Compare.
- [ ] Show Compare only for two distinct allowed images. Use the existing dialog, Before/After selectors, Swap, Fit/100% and Back to single. No external image picker. Keep both captions and handle a failed side independently. Reset when the gallery is replaced.
- [ ] Set each target offset to its nonnegative scrollable extent times the clamped source fraction, or zero on a non-scrollable axis. Ignore programmatic feedback and synchronize keyboard and pointer pan. Below 720 px use one labeled side switch. Do not send comparison keys to single-image stepping.
- [ ] **Green** repeat Red including Classic Git and nested-dialog tests.
- [ ] **Commit** `feat(web): compare permitted screenshots with synchronized views`

### Task 65: Compare two Insights rows in one snapshot (Q080)

**Files:** `slices/insights/{InsightsPage.svelte,components/InsightsRunsDrawer.svelte}`. **Create:** `slices/insights/components/RunComparison.svelte`.

**Interfaces:** Drawer accepts `queryRevision: number` from the page's existing `drillRevision`. Hold at most two run IDs locally. Comparison props `{left: InsightsRun; right: InsightsRun; onClear(): void}`. Use `selection.byModelStage` and existing Insights formatters.

- [ ] **Test** `two loaded runs can be compared only in one query`: pin one per page, append a page and assert both remain. `expect(root.querySelectorAll('[data-compared-run]')).toHaveLength(2)`. With a missing checkpoint, `expect(root.textContent).toContain('Not comparable')`. Change Exclude Unknown, refresh or invalidate the cursor and expect no comparison.
- [ ] **Red** `ui slices/insights/{InsightsPage,model}.test.ts` fails on single-row-only evidence.
- [ ] Make `drillRevision` reactive, increment it on a new page chain, not an append, and preserve the existing refresh-race check. Add named Compare selections without repurposing Breakdown or the highlighted run. Require two distinct IDs, allow deselection and explain the two-row limit. Clear on a new query, range, scope, stale result or revoked access.
- [ ] Render the same selected/range/whole-run scopes, per-stage/model contributions and coverage side by side. Give differences only for two complete comparable values. Preserve missing and lower-bound labels and loaded-only exports. Keep narrow comparison scrolling local. Do not derive duration or fetch run details.
- [ ] **Green** repeat Red with overlapping model assignments, measured zero and two different repositories in All.
- [ ] **Commit** `feat(web): compare measured contributions for two loaded runs`

### Task 66: Preview the same occurrences in two time zones (Q083)

**Files:** repository-root `src/shared/slices/jobs/cron.ts`, `slices/jobs/{model.ts,components/CronSchedulePresets.svelte}`. Shared test `src/shared/slices/jobs/cron.test.ts`.

**Interfaces:** Extract `nextScheduledInstants(expr: string, timezone: string, fromDate = new Date(), count = 3): number[]` from `nextScheduledRuns`. Keep the existing string-returning API and `dueSlotsInWindow` semantics. Re-export the new helper from the jobs model alongside the current one.

- [ ] **Test** `the paired preview skips gaps and never doubles a repeated hour`: with `America/New_York` and a UTC viewer, `expect(nextScheduledInstants('30 1 * * *','America/New_York',new Date('2026-11-01T00:00:00Z'),2)).toEqual([Date.parse('2026-11-01T05:30:00Z'),Date.parse('2026-11-02T06:30:00Z')])`. Check spring 02:30 skip, invalid zone and three ordinary occurrences.
- [ ] **Red** `npm test -- src/shared/slices/jobs/cron.test.ts` and `ui slices/jobs/{model,JobsPage}.test.ts` fail on missing instants and single-zone toggle.
- [ ] Move the existing bounded lookahead into the instant helper unchanged. Format the same instants in both zones with `Intl.DateTimeFormat` and `timeZoneName: 'shortOffset'`; show identical zones once. Replace the toggle in new and existing contracts. Do not parse labels, change slot claims or modify scheduling.
- [ ] **Green** repeat both Red commands and verify existing string-format and DST cases.
- [ ] **Commit** `feat(web): show scheduled occurrences in local and job time`

### Task 67: Compare pinned and latest executions (Q085)

**Files:** `slices/jobs/components/JobOutputDrawer.svelte`. **Create:** `slices/jobs/components/JobComparison.svelte`.

**Interfaces:** `JobComparison` props `{ pinned: JobExecution; latest: JobExecution }`. Use `jobKey(job)`, the execution `runKey`, Task 30 `LineChanges` and existing duration/usage formatting.

- [ ] **Test** `comparison waits for explicit update`: reuse the execution 28/42/43 scenario. During 43's arrival `expect(compare.textContent).toContain('Execution #42')` and `expect(compare.textContent).not.toContain('Execution #43')` for the comparison region. Update explicitly; the pin stays 28. Verify missing usage is not a zero delta.
- [ ] **Red** `ui slices/jobs/JobsPage.test.ts` fails on missing comparison.
- [ ] Show Compare when a different latest execution exists. Capture both observed executions under the same composite job key; label input/version, duration, credits and output, including missing/truncated reports. Preserve the compared pair until Update. Clear on job/pin change, lost access or Follow latest. Do not move publication controls into comparisons.
- [ ] **Green** repeat Red including same execution numbers in separate repositories.
- [ ] **Commit** `feat(web): compare pinned and latest job evidence`

### Task 68: Complete agent references without granting access (Q093)

**Files:** `slices/agents/{AgentEditor.svelte,api.ts}`. **Create:** `slices/agents/NameCompletion.svelte`.

**Interfaces:** `referenceNames(kind: 'skills' | 'tools', signal: AbortSignal): Promise<string[]>` uses existing `readStore`, `SkillPage` and `LoadoutPreview`. Component props `{ id: string; kind: 'skills' | 'tools'; value: string; disabled: boolean }` with bindable `value`. Preserve the editor's labels, IDs, structured serialization and raw mode.

- [ ] **Test** `accept only the active comma-delimited token`: with saved `first, sec, third` and caret after `sec`, choose `second`. `expect(input.value).toBe('first, second, third')`. Escape leaves input unchanged, missing names are unverified, a failed lookup still allows typing and `expect(writes).toEqual([])`.
- [ ] **Red** `ui slices/agents/AgentsPage.test.ts` fails on plain comma-separated inputs.
- [ ] Fetch only on demand once per kind per live editor: authorized first skill page or tool names from the saved default loadout preview. Describe that subset, not all installed or permitted tools. Deduplicate, exclude already chosen names, keep unknown manual values and abort on teardown. Never list tools from a remote server or change a loadout.
- [ ] Use an accessible combobox/listbox with arrows, Enter and Escape. Preserve caret, other tokens, IME and hidden-character inspection. Only intercept Enter when accepting an active option; retain explicit Save.
- [ ] **Green** repeat Red with empty catalogs, canceled requests and editor switching.
- [ ] **Commit** `feat(web): suggest known agent skill and tool references`

## Wave and release checks

These checks are part of delivery, not additional feature IDs. Record the actual results, not just the commands.

- [ ] At each wave end run `npm run check` and `arch`. Expect zero diagnostics, no new build inputs missing from `.containerignore`, no relaxed limits and no illegal dependencies. Check a clean `git diff --check`. Review overlapping changes in the shell, draft lifecycle and decision actions before advancing.
- [ ] With the relevant behavior commits update [the architecture map](../../architecture/README.md), [ADR references](../../adr/README.md) and affected diagrams: [navigation](../../architecture/diagrams/x1-portal-sitemap.md), [Sync](../../architecture/diagrams/s2-connect-a-repository-and-sync.md), [drafting](../../architecture/diagrams/s4-draft-and-publish-a-work-item.md), [decisions](../../architecture/diagrams/s10-needs-you.md), [stopping](../../architecture/diagrams/s11-stop-and-recovery.md), [activity](../../architecture/diagrams/s3-poll-event-log-live-update.md) and [jobs](../../architecture/diagrams/s15-job-claims.md). Update [glossary](../../../GLOSSARY.md) only for new terms. Do not rewrite accepted decisions or upstream contracts.
- [ ] On the integrated branch run `npm test`, `npm exec -- vitest run --config vitest.ui.config.ts` and `npm run coverage`. Require all suites passing and **each** of the four metrics at least 95% **separately** for server/shared and UI. Run `npm run build` then `npm run test:browser`; expect the four browser modules to pass using isolated data. Do not run image-only fixtures as ordinary Vitest selectors.
- [ ] Repeat `fitsEachWidth` in `shell/AppShell.e2e.test.ts` for affected routes. Check a busy first decision at 1080 x 720, ordinary PR rows at both laptop sizes, keyboard return from evidence, narrow/zoomed dialogs, contrast, reduced motion and interrupted drag. Check `document.documentElement.scrollWidth <= innerWidth` and no focused control hidden by sticky UI. Do not claim physical touch or assistive-technology coverage from viewport tests.
- [ ] In synthetic journeys verify one launch or stop per confirmation, no external write on cancel/compare, no duplicate Activity stream, no draft or private query in storage/history, and no stale work after access loss. Compare all task headings against the approved 100 IDs, record any unverified cases and stop for review before integration.
