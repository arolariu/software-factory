# Production Proof Portal Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver the 15 selected portal surfaces, with trustworthy read-only PR file evidence and exact per-run Insights contributions.

**Architecture:** Keep the same-origin Svelte SPA, existing shell and route owners. Share only the interactions that cross screens. Extend the existing run reads and typed GitHub adapter; never use a browser-to-GitHub API call, new credential, write, database or service for evidence.

**Tech Stack:** Svelte 5 runes, TypeScript, hand-written CSS, existing D3 modules, Fastify, TypeBox, Vitest in Chromium and Playwright.

**Spec:** [Approved design scope](../specs/2026-12-15-portal-production-proof-design.md) and [selected surface briefs](../../../.impeccable/surfaces/portal.md). Planning approval covers both read-only changes, not production execution or a commit.

## Global Constraints

- Use Node 24.22.3, npm 12.2.3 and Bash. Keep exact pins. No framework, new flag, migration, runtime, permission or deployment change.
- Follow [ADR 0002](../../adr/0002-frontend-svelte-static-app-on-the-factory-origin.md), [ADR 0026](../../adr/0026-owner-initiated-in-portal-pull-request-merge.md), the [runtime matrix](../../architecture/runtime-capability-matrix.md) and [threat model](../../architecture/threat-model.md).
- Preserve one owner, checked repository access, existing action preconditions, version checks, receipts and explicit confirmation. No secrets, source, transcripts, prompts or personal data in telemetry, snapshots or diagnostic output.
- Use the approved reference for each screen, not the original abbreviated mocks. The 208px rail, 44px command bar, 13px working text and 14px reading text are laptop targets. Use the existing light tokens, meaningful state words, indigo actions, violet selection and amber only for decisions owed.
- No invented progression, checks, percentages or prices. Keep unknown, withheld, missing, failed, stale, partial, unmeasured and measured zero distinct.
- Preserve the existing background update cadence, focus, keyboard modes, browser history, repository scope, drafts and reduced-motion behavior. Never persist private editor content to browser storage.
- Colocate tests. Add a literal `!path` entry to `.containerignore` for each new source and test file in the task that creates it. Keep the two 95% coverage gates for lines, statements, branches and functions.

## Review Focus

1. A repository switch, sign-out or lost access during a request must not reveal the previous record or restore its draft under another owner (tasks 1, 3, 5).
2. A held, skipped or terminal run is not proof of success, approval or merge. A changed PR head invalidates the open preview and the merge decision (tasks 4, 7-9).
3. One run spanning days, models and usage sources must not double-count a session or mislabel range totals as selected credits (tasks 10-11).
4. A narrow window, a long name or a resized panel must not hide focus, the primary action or a pending decision (tasks 2, 6, 13, 19-20).
5. Switching an editor, version or file while a check is pending must not erase a draft or attach results to the wrong revision (tasks 13-16).

---

## Delivery units and file map

Treat these as independently reviewable changes within one portal plan. Paths below are repository-relative; a directory prefix applies to every filename in that list. The 15 route briefs are the visual acceptance criteria. The archive index opens each reference without running a factory.

| Unit | Owns | Depends on |
| --- | --- | --- |
| 1-3 | `src/web/AppShell.svelte`, `portal.css`, `shell/`: chrome, input, sizing, navigation and draft lifetime | 2 and 3 use the shell from 1 |
| 4-6 | `src/web/overview/`, `runs/RunsPage.svelte`, `work/`: queues and decisions | 1-3 |
| 7-9 | `src/server/runs/`, `src/shared/api/`, `src/server/http/`, `src/web/runs/`: file read and run workspace | 7 is independent; 8 uses 2 and 4; 9 uses 7 and 8 |
| 10-11 | `src/shared/analytics.ts`, `src/server/runs/insights*.ts`, `src/web/insights/`: accounting and report | 10 is independent; 11 uses 2 and 10 |
| 12-18 | `src/web/information/`, `jobs/`, `settings/`: guide, recurring work, catalogs and runner setup | 1-3; 15 and 16 reuse the tree from 9 |
| 19-20 | `src/web/settings/Management.svelte`, shell, browser tests and documentation | 19 uses 1-3 and 18; 20 closes all units |

### Working conventions

Use these command abbreviations in **one Bash session** at the repository root. They are not new repository scripts.

```bash
ui()   { npm exec -- vitest run --config vitest.ui.config.ts "$@"; }
core() { npm test -- "$@"; }
```

Each task names the focused command and the assertion to add to its existing fixture. Run that same command red, then green. Red means the named behavior fails, not a missing package or a compile error. If validation reports missing packages, use `npm ci --ignore-scripts --strict-peer-deps`; install missing Chromium with `npm exec -- playwright install chromium`. Keep existing tests of preserved behavior. Each final checkbox is a review boundary; commit that unit only when commits are authorized. When a changed interface affects tests outside the unit, include those consumers in the same check.

### Task 1: Shell identity, navigation and trustworthy counts

**Files:** Modify `src/web/{AppShell.svelte,portal.css}`, `src/web/shell/{Rail.svelte,TopBar.svelte,PageHeader.svelte,icons.ts,ShortcutsDialog.svelte,ShortcutSetting.svelte}`. Test `src/web/AppShell.test.ts`, `src/web/shell/{Rail,ShortcutsDialog,ShortcutSetting}.test.ts` and `src/web/telemetry/telemetry.test.ts`.

**Interfaces:** Keep `ShellPorts`, `createKeyReader` and `shortcuts.mode`. Add `onShortcuts: () => void` to Rail. Use `catalogBadge(loaded: number, nextCursor: string | null): string` in the shell badge projection; consume typed Settings pages, not hand-written API shapes.

- [ ] In `opens shortcut modes from the rail and restores focus`, activate the footer button and select Require Alt. Assert `expect(shortcuts.mode).toBe('modifier')`, Escape returns to the trigger, and Off still allows Ctrl K. In `reports only verified catalog counts`, assert `expect(catalogBadge(20, 'more')).toBe('20+')` through the rendered badge, no false zero after a failed read, and no stale badge after sign-out or owner change.
- [ ] Run `ui AppShell.test.ts Rail.test.ts ShortcutsDialog.test.ts ShortcutSetting.test.ts telemetry.test.ts`. Expect missing footer access or incorrect reads.
- [ ] Use the folded mark, existing line icons and flat control tokens. Keep quotas, build details, account, global attention, palette and skip link. Compact search before wrapping the header. Wire the existing lazy shortcut dialog to the footer; put mode controls and a portal/list/chord cheat sheet inside it. Route `#preferences` and `#keyboard-shortcuts` to it; task 19 removes the old copy. Fix shell reads and route mocks to `/api/settings/skills` and `/api/settings/mcp-servers`. Use `nextCursor` or exact totals for paged catalogs; cancel obsolete reads and report unavailable summaries without failing navigation.
- [ ] Rerun the command; expect all shell and telemetry tests green, including signed-out and narrow menu focus.
- [ ] Review the shell-only change; proposed commit `Unify portal navigation and shortcut access`.

### Task 2: Accessible adjustable panes, tables and tabs

**Files:** Modify `src/web/shell/keys.ts`, `src/web/portal.css`; create `src/web/shell/PaneDivider.svelte`. Test `src/web/shell/{keys,PaneDivider}.test.ts` (new divider test). Update `.containerignore`.

**Interfaces:** `PaneDivider` takes `{ label: string; axis: 'x' | 'y'; value: number; min: number; max: number; initial: number; onResize: (px: number) => void }`. The parent owns the bounded first-pane size. Extend `listKeys(node: HTMLElement): { destroy(): void }` to primary table rows. Add `tabKeys(node: HTMLElement, choose: (index: number) => void): { destroy(): void }` for horizontal and vertical tablists.

- [ ] `resizes and resets a bounded pane`: from 240 with bounds 200-400, drag +35, press End, then reset; assert `expect(sizes).toEqual([275, 400, 240])` for the three settled sizes. Test arrow/Home/End, lost capture, shrinking the container and keyboard-only reset. `skips disclosure rows and typing` checks focus after J, K and Escape, including an input containing `j`.
- [ ] Run `ui PaneDivider.test.ts keys.test.ts`; expect the new behaviors to fail.
- [ ] Use pointer capture, `role="separator"`, orientation, controlled element and current/min/max values. Arrow increments are 8 CSS px; Home/End clamp, Enter resets. Recompute limits on resize. Stack when both panes cannot fit. Only direct, visible primary rows participate; preserve existing list behavior. Scope tab keys to the nearest tablist, skip disabled tabs, update focus and selection together and ignore text entry.
- [ ] Rerun; expect green with keyboard, mouse and reduced motion. Verify the hit area remains operable even when the visible rule is thin.
- [ ] Review `Add keyboard-operated resizing and record navigation`.

### Task 3: Draft and return-state lifetime

**Files:** Modify `src/web/AppShell.svelte`, `src/web/shell/{context.ts,navigation.svelte.ts}`, `src/web/work/IssuesPage.svelte`. Test `src/web/{AppShell.test.ts,shell/navigation.test.ts,work/WorkPages.test.ts}`.

**Interfaces:** Add a shell-owned, memory-only draft slot via `ShellPorts.drafts` with `read<T>(key: string, accepts: (value: unknown) => value is T): T | undefined`, `put(key: string, value: unknown): void`, `drop(key: string): void`. Use typed, per-editor snapshots keyed by connection, repository, record and base revision. No global singleton.

- [ ] `restores only the original issue draft` navigates away during enhancement, returns, then switches accounts. Assert `expect(signal.aborted).toBe(true)`, original title/body/labels return together without late text, and the second owner sees none of them. Verify browser history contains neither draft nor attachment receipts.
- [ ] Run `ui AppShell.test.ts navigation.test.ts WorkPages.test.ts`; expect missing recovery or a late result.
- [ ] Retain minimal typed values in the signed-in shell, not history, local storage or logs. Snapshot atomically before disposal, cancel pending work, clear on successful save, discard, sign-out or access loss. Never retain credential fields. For non-recoverable drafts offer stay/discard before destructive navigation. Store only non-sensitive return coordinates in existing navigation state.
- [ ] Rerun; expect green on remount, back/forward, repository change and cancellation.
- [ ] Review `Preserve scoped drafts without persisting private contents`.

### Task 4: Runs Stage map and Overview decision

**Files:** Modify `src/web/runs/{RunsPage.svelte,control-room-client.ts,PiecesBar.svelte}`, `src/web/overview/{OverviewPage.svelte,CreditsChart.svelte}`. Test `src/web/runs/{RunsPage,control-room-client}.test.ts`, `src/web/overview/OverviewPage.test.ts`.

**Interfaces:** Reuse `pipelineStages`, `ControlRoomRun`, `readRunsOverview`, `pendingFamily`, `isMirroredRun` and credit formatters. Add `stageOccupancy(runs: readonly ControlRoomRun[]): ReadonlyMap<RunStage, number>` for already-scoped in-flight runs.

- [ ] `does not advance a hold or call a stopped run merged`: assert `expect(stageOccupancy([held, reviewing]).get('held')).toBe(1)` and no inferred passed checks. `keeps the first decision above the fold` checks `expect(firstDecision.getBoundingClientRect().bottom).toBeLessThanOrEqual(720)` at 1080px, a long title, other-repository attention and a missing cost.
- [ ] Run `ui RunsPage.test.ts control-room-client.test.ts OverviewPage.test.ts`; expect layout and hold assertions red.
- [ ] Align the six requested stages across rows, preserve held filters, terminal outcomes, sorting, selection, bulk-stop confirmation and takeover. Use the selected Overview composition: tall revision pane, two registers and the four-part band. Stage totals are current occupancy. Label period outcomes, weekly usage and model attribution separately. Do not construct a partition from overlapping PR counts or invent a prior period. Preserve onboarding, friction and exact evidence.
- [ ] Rerun; expect green, with no per-row requests or offscreen actions.
- [ ] Review `Lead with the next decision and align run stages`.

### Task 5: Issues inline work order

**Files:** Modify `src/web/work/{IssuesPage.svelte,IssueEditDialog.svelte,CustomRunDialog.svelte}`, `src/web/runs/RunLaunch.svelte`. Test `src/web/work/{WorkPages,IssueEditDialog,CustomRunDialog}.test.ts`, `src/web/runs/RunLaunch.test.ts`.

**Interfaces:** Keep `createWorkItem(launch?: RunLaunchInput, shouldStart?: boolean)`, existing start request IDs, task 2 row navigation and task 3 drafts.

- [ ] `inspects without launching and retries only the launch`: assert `expect(writes).toEqual([])` on disclosure, one issue creation on create-only, and exactly one publication when a combined launch fails and is retried. Escape restores the same issue trigger; typing must not move rows.
- [ ] Run `ui WorkPages.test.ts IssueEditDialog.test.ts CustomRunDialog.test.ts RunLaunch.test.ts`; expect the new inline interaction red.
- [ ] Expand description, discussion and configuration below the selected issue. Retain filters, draft generation, attachment visibility warnings, undo, editing, disabled reasons and the three explicit composer actions. Preserve the created issue and pending request on start failure.
- [ ] Rerun; expect green including aborted enhancement, recovery and access changes.
- [ ] Review `Keep issue evidence and launch choices in the queue`.

### Task 6: Compact Pull requests

**Files:** Modify `src/web/work/PullRequestsPage.svelte`, `src/web/portal.css`; test `src/web/work/WorkPages.test.ts` and `src/web/runs/control-room-client.test.ts`.

**Interfaces:** Keep `resolvePullRequestRun(connectionId, pull, runs)` and existing free-text/active/closed controls. Derive the query bar from the available row, connection and run projections.

- [ ] `combines filters and closes a PR in place` uses 32 sample rows including equal PR numbers on two connections and two failed checks. Assert `expect(filteredRows).toHaveLength(2)` for Failed, then narrow by repository. `fits the laptop row budget` counts complete primary rows by bounding rectangles: at least 18 at 1080 x 720 and 24 at 1440 x 900. Assert `expect(tableWrap.scrollWidth).toBeLessThanOrEqual(tableWrap.clientWidth)`.
- [ ] Run `ui WorkPages.test.ts control-room-client.test.ts`; expect density or Escape failures.
- [ ] Put composable conditions on one compact line at rest. Target 30px ordinary rows; wrap long titles by fixing the more specific cell rule. Expose repository, origin, PR state, linked run, pieces, recorded checks, cost and age. Keep unknown checks and no run distinct. Inline evidence separates GitHub review from opening a run. Escape restores focus.
- [ ] Rerun; expect both thresholds and all existing query/scope tests green.
- [ ] Review `Fit pull-request evidence and filters into the laptop viewport`.

### Task 7: Read-only evidence for one reviewed PR file

**Files:** Modify `src/shared/api/schemas.ts`, `src/server/http/{portal-modules.ts,routes.ts}`, `src/server/runs/{module.ts,types.ts,fake-ports.ts,github/github-port.ts}`. Create `src/server/runs/pull-file.ts`. Test `src/shared/api/schemas.test.ts`, `src/server/http/routes.test.ts`, `src/server/runs/{module,github/github-port,fake-ports}.test.ts` and new `src/server/runs/pull-file.test.ts`. Update `.containerignore`.

**Interfaces:** Add `GET /api/runs/:id/pull/file` using `read`, `byId`, `runPullFileQuery` and `runPullFile`. Add `pullFile?: Read<'runPullFile', [string, ApiDto<'runPullFileQuery'>]>`. Extend each `runPull.pull.files` entry with optional `fileId`. Query: `{ headSha: string; fileId: string }` using `gitSha` and a 64-character lowercase hex digest. The response echoes both and has `source` and `diff`, each either `{ state: 'text'; text: string }` or `{ state: 'unavailable' | 'too_large' | 'binary' | 'removed' }`. A diff is a provider patch, never a synthetic base-vs-head comparison.

- [ ] `reads only a listed file at the displayed head`: use the existing live pull fixture and assert `expect(result.source).toEqual({state:'text',text:''})` for a genuinely empty file. Test unlisted ID, inaccessible run, fork, changed head or base while reading, rename, deletion, binary, malformed UTF-8, omitted patch, over-limit text and provider error. Assert `await expect(staleRead).rejects.toMatchObject({code:'SNAPSHOT_CHANGED'})`, no source call on failed membership, and `Cache-Control: no-store`.
- [ ] Run `core src/shared/api/schemas.test.ts src/server/http/routes.test.ts src/server/runs/module.test.ts pull-file.test.ts github-port.test.ts fake-ports.test.ts`; expect missing contract/route or failed boundary assertions.
- [ ] In `pull-file.ts` add `fileIdFor(pull: PullInfo, file: PullFile): string` using `sha256Hex(JSON.stringify([pull.number, pull.baseRef, pull.baseSha, pull.headSha, file.path, file.previousPath]))`. It identifies a row, not authorization. Issue identifiers only for the displayed first 100 entries; preserve `filesComplete`. Include immutable base SHA in the existing listing cache key. Never put patch or source text in the live-pull cache.
- [ ] Add `GitHubPort.previewPullFile(pull: PullInfo, fileId: string): Promise<ApiDto<'runPullFile'>>` to the real and fake ports. Validate a fresh, bounded first page of provider PR files with filename, previous name, blob SHA, status and optional patch. Resolve membership server-side. Use the current name at the immutable head for contents; never accept a path, upstream URL or ref from the browser. Reject non-files, path traversal, symlinks, submodules, ambiguous blob identity or off-repository content. Require matching blob SHA and strict text decoding. Limit each field to 256 KiB UTF-8; signal missing or oversized data, not empty success. Keep existing `fileAt` and `fileForScan` behavior for other callers.
- [ ] In `module.ts` use `visibleRun`, checked access and `openForLivePull`; require the recorded PR number, repository ID and requested head to match fresh provider evidence. Recheck access, connection identity, PR number, base and head after reading. Use `NOT_FOUND` for out-of-scope rows, `SNAPSHOT_CHANGED` for moved evidence, and the existing provider error mapping. Keep HTTP validation and telemetry free of content, raw file paths and query values. Provide no write or execution capability.
- [ ] Rerun the exact tests and `npm run check`; expect green with existing plan previews, unrelated ports and merge behavior unchanged.
- [ ] Review `Read bounded changed-file evidence at a reviewed PR head`.

### Task 8: Seven-tab run Evidence ledger

**Files:** Modify `src/web/runs/{RunDetailPage.svelte,run-detail-model.ts,RunActivityTab.svelte,activity-model.ts}`. Create `src/web/runs/RunOverview.svelte`. Test `src/web/runs/{RunDetailPage,run-detail-model,RunActivityTab,activity-model,activity-client}.test.ts`. Update `.containerignore`.

**Interfaces:** `TabId = 'overview' | 'pieces' | 'plan' | 'files' | 'sessions' | 'activity' | 'cost'`. `RunOverview` takes `{ detail: RunDetail; pull: LivePull | null; onFile: (path: string) => void; onTab: (tab: TabId) => void }`. Share the type in `run-detail-model.ts`; preserve the existing activity client.

- [ ] `opens on Overview without overwriting a deliberate tab` asserts the seven accessible names in order, three summary regions only on Overview and an explicit plan or session destination after refresh. `keeps activity scope when collapsed` asserts the same level, category intersection, piece and session after toggling, and that Reset restores the unfiltered stream.
- [ ] Run `ui RunDetailPage.test.ts run-detail-model.test.ts RunActivityTab.test.ts activity-model.test.ts activity-client.test.ts`; expect the current five-tab/default behavior to fail.
- [ ] Preserve the reviewed head, decision bar, revision-bound approval, late-head merge invalidation and explicit recovery. Use `buildStations`, `groupPullChecks`, usage and piece helpers. Replace the automatic Pieces/Plan fallback with Overview except explicit navigation. Move the three cards to Overview; give other views full width. Place the existing path list in Files until task 9.
- [ ] Add the collapsible Activity filter rail without starting another stream. Keep five cumulative levels, 13 categories, session/piece intersection, reset, counts, jump to latest, timeline/raw, earlier events, reconnection and terminal behavior. Preserve tab state without keeping hidden streams subscribed.
- [ ] Rerun; expect green including keyboard tabs, lost access, retry, takeover and merge tests.
- [ ] Review `Organize run evidence around Overview and scoped activity`.

### Task 9: Read-only Files explorer

**Files:** Modify `src/web/runs/{RunDetailPage.svelte,run-api.ts}`. Create `src/web/runs/RunFiles.svelte`, `src/web/shell/file-tree.ts` and `src/web/shell/file-tree.test.ts`. Test `src/web/runs/{RunDetailPage,run-api}.test.ts`. Update `.containerignore`.

**Interfaces:** `readRunPullFile(runId: string, input: ApiDto<'runPullFileQuery'>, signal: AbortSignal): Promise<ApiDto<'runPullFile'>>`. `RunFiles` takes `{ runId: string; pull: LivePull | null; selectedPath: string | null; onSelect: (path: string) => void }`. `fileTree(paths: readonly string[]): readonly FileNode[]` returns nodes `{ path: string; name: string; children: readonly FileNode[] }`. Use the complete relative path as identity.

- [ ] `opens the exact file and rejects late evidence` starts with sibling paths of equal basename, changes the selection and advances the head during the first request. Assert `expect(oldSignal.aborted).toBe(true)`, no old source, no automatic refetch of unrelated files and no editable cell. Test renames, removed source, partial lists, no PR, empty text and unavailable patch separately.
- [ ] Run `ui file-tree.test.ts RunDetailPage.test.ts run-api.test.ts`; expect missing selection/preview support.
- [ ] Wire `onFile` to select the path and Files tab. Provide collapsible folders, flat list, previous/next, source/diff, wrapping and line numbers. Fetch lazily for the active file only. Key request tickets by run, head and file ID. Discard stale results, show explicit refresh or GitHub handoff, and label provider patches as potentially partial. Render source as inert text, not HTML or Markdown.
- [ ] Rerun; expect green and no preview request for hidden tabs, unavailable IDs or compiled examples.
- [ ] Review `Navigate reviewed files without leaving the run`.

### Task 10: Exact selected contributions in the Insights read

**Files:** Modify `src/shared/{analytics.ts,api/schemas.ts}`, `src/server/runs/{models.ts,insights.ts,insights-reads.ts}`. Test `src/shared/{analytics,api/schemas}.test.ts`, `src/server/runs/{models,insights}.test.ts`, `src/server/http/routes.test.ts`.

**Interfaces:** Extend `insightsRunsQuery` with optional `provider`. `modelProvider(model: string): 'openai' | 'anthropic' | 'google' | 'xai' | 'microsoft' | 'other' | 'unknown'` belongs in `analytics.ts`. Share the known patterns with `modelFamily` but preserve its existing fallback for reviewer selection. Add `selection` and `wholeRun` to the existing `insightsRuns.items` schema. Both include `{ credits: number | null; sessions: number; unmeasuredSessions: number }`. `selection` also returns `byModelStage` entries with these fields plus `model` and `stage`. Existing row fields retain **range** semantics.

- [ ] In `separates selected, range and whole-run spend`, extend the `runs/insights.test.ts` fixture with 100 planning credits, 1 review credit and 7 outside the range. For the review intersection assert `expect(row).toMatchObject({ credits: 101, selection: { credits: 1, sessions: 1 }, wholeRun: { credits: 108 } })`. Test a zero, missing measurement, shared cost source, model family with two models in one run, exact time boundary and an unknown residual. Changing `provider` with an old cursor must reject with `INVALID_REQUEST`. Preserve `SNAPSHOT_CHANGED`.
- [ ] Run `core src/shared/analytics.test.ts src/shared/api/schemas.test.ts src/server/runs/models.test.ts src/server/runs/insights.test.ts src/server/http/routes.test.ts`; expect the selected projection red.
- [ ] Add `selectedUsage(rows: InsightsRun['allocations'], filter: ApiDto<'insightsRunsQuery'>): ApiDto<'insightsRuns'>['items'][number]['selection'] | null` in `insights.ts`. Apply model, provider, stage, time and unknown filters to **the same allocation**, then use `addAllocation` and distinct session sets. Return `null` only for no matched allocation, not an unmeasured match. Keep runtime, outcome, bucket and repository as run-level conditions. Bind provider to `identity()` in `insights-reads.ts` before paging.
- [ ] Reuse `insightsMaterials`' full history and the existing `durableUsage` attribution rules. Compute `wholeRun` over that history, retaining range-limited `allocations` for the existing summary and selection. No per-run queries or naive addition of cumulative checkpoint coverage. Avoid summing distinct counts across overlapping model groups. Keep response fields typed; update route fixtures and serialized response checks together.
- [ ] Rerun and run `npm run check`; expect all numeric, pagination, access withholding and pre-existing reviewer-family tests green.
- [ ] Review `Project measured Insights contributions without changing range totals`.

### Task 11: Linked provider flow and docked evidence

**Files:** Modify `src/web/insights/{InsightsPage.svelte,InsightsAnalytics.svelte,InsightsSankey.svelte,InsightsTimeline.svelte,InsightsDistribution.svelte,InsightsRunsDrawer.svelte,insights-view.ts}`. Test `src/web/insights/{InsightsPage,InsightsAnalytics,insights-view}.test.ts` and `src/web/telemetry/telemetry.test.ts`.

**Interfaces:** Extend `InsightsFilter` with `provider?: ApiDto<'insightsRunsQuery'>['provider']`. Retain `onSelect(filter: InsightsFilter)`, `loadRuns`, `nextCursor`, `onRefreshSnapshot` and `requestVersion()`. Use task 2 for the dock height and task 10 for values.

- [ ] `traces a family and day into matching runs` selects a reviewer ribbon, a day and a runtime with keyboard and pointer. Assert `expect(params.get('provider')).toBe('anthropic')`, only one drill request per change, and columns for Selected, Range and Whole run showing 1, 101 and 108 respectively. Verify the selection survives folding/resizing and stale results cannot replace a newer choice.
- [ ] Run `ui InsightsPage.test.ts InsightsAnalytics.test.ts insights-view.test.ts telemetry.test.ts`; expect missing provider and evidence-grid behavior.
- [ ] Keep the Sankey and stacked timeline together. Group additive costs by provider using `modelProvider`; keep non-additive run/session counts in the exact model view unless deduplicated by the read. Expose model/provider switching, legend, focus values, exact tables and hidden totals. Preserve metric, range, repository and unknown controls. Keep the second screen for outcomes, runtime, coverage, rankings and bands, not the discarded heatmap and treemap.
- [ ] Adapt the drawer to a non-modal, collapsible, resizable bottom grid. Use the selected breakdown, preserve unmeasured markers and link the exact run. Label totals over loaded rows as such. Maintain paging and refresh, cancellation, typed errors and focus return without trapping focus or hiding the report behind the dock.
- [ ] Rerun; expect green including current chart controls, telemetry and snapshot changes.
- [ ] Review `Link provider flow to a persistent run evidence grid`.

### Task 12: Information switchyard

**Files:** Modify `src/web/information/{InformationPage.svelte,RuntimeSwitchyard.svelte,InformationReport.svelte,information-model.ts}`. Test `src/web/information/{InformationPage,RuntimeSwitchyard,InformationReport,information-model}.test.ts`.

**Interfaces:** Preserve `selectionForRecord`, `switchyardNeighbor` and `recordForStage`. Feed both the report and comparison from `information-content.ts` and `runtime-information.ts`.

- [ ] `traces every station without dispatch` opens all 15 stations, checks the 17 reachable records and verifies `expect(fetchMock).not.toHaveBeenCalled()`. Compare fields against exact text and verify direct access to BYOC always says execution is unavailable.
- [ ] Run `ui src/web/information`; expect the separated track or comparison filter assertions red.
- [ ] Keep the two available routes connected to the draft PR, BYOC in a separate dashed lane, and all three section headers visible at 1080 x 720. Add short versus full descriptions and field filters without duplicating policy text. Preserve direction keys, finite motion, reduced motion and narrow local scroll.
- [ ] Rerun; expect all records operable without navigation or writes.
- [ ] Review `Connect the runtime guide to its evidence records`.

### Task 13: Jobs pinned output and run ledger

**Files:** Modify `src/web/jobs/{JobsPage.svelte,jobs-model.ts,JobsPage.test.ts,jobs-model.test.ts,JobsPage.e2e.test.ts}`. Create `src/web/jobs/JobRunEvidence.svelte` for shared, read-only execution facts and input/output. Update `.containerignore`.

**Interfaces:** `StudioTab = 'instructions' | 'diff' | 'last-run' | 'history'`. `JobRunEvidence` takes `{ job: ScheduledJob; execution: JobExecution }`. Keep `selectedRunNumber` for the pin, derive latest independently from `job.executions.at(-1)`, and reuse `runTileTone`, `runTileMetric`, `jobAttention`, `outputPolicyHints` and the cron helpers.

- [ ] `keeps pinned evidence independent of the latest job and draft` pins historical run 28 while latest is 42; then append 43. Assert `expect(pinned.number).toBe(28)` and `expect(latest.number).toBe(43)` through the two displayed regions, draft text unchanged. Assert a publish action targets 28 only once. Include no runs, missing usage, paused schedule, skipped slot and failed read.
- [ ] Run `ui JobsPage.test.ts jobs-model.test.ts`; expect the new tabs and pin behavior red.
- [ ] Preserve My Jobs, Starter Templates, blank creation, search and filtering, schedule/zone, version editor and drift recovery. Show outcome pills with labels and neutral unused slots. Replace the banner with Instructions, Diff, Last Run and Last job runs. Render the latest snapshot, input, result and details independently of the pin. Keep draft publication/discard actions in one place, tied to the chosen execution and draft ID.
- [ ] Use three bounded dividers for register width, contract width and output height. Reset the pin on a different job; never move an explicit pin on refresh. Distinguish saving a version, a contract, manual execution, GitHub tracking issue creation and owner publication.
- [ ] Rerun; expect older pending results to stay reachable with all three panes resized.
- [ ] Review `Pin job output independently from the last execution`.

### Task 14: Agents file workspace

**Files:** Modify `src/web/settings/{AgentsPage.svelte,AgentDetail.svelte,AgentEditor.svelte,AgentsPage.test.ts}`.

**Interfaces:** Use `AgentDetail`'s current version and comparison reads, `AgentEditor`'s structured/raw conversion and the task 3 slot per agent and base version. Keep the branch from `AGENT_GIT_BRANCH`.

- [ ] `switches open files without overwriting an edit` edits a custom agent, opens the bundled reviewer and returns. Assert `expect(textarea.value).toBe(edited)` and `expect(readonlyActions).not.toContain('Delete')`. Exercise name/skill filters, no matches, pagination, source folding, version comparison, generation cancellation and upload collision.
- [ ] Run `ui AgentsPage.test.ts`; expect missing file workspace navigation.
- [ ] Separate defaults from custom files in a resizable explorer. Open-file tabs represent actual opened records, not the three study names. Show path, version and commit. Preserve line numbers, wrap, frontmatter fold, rendered preview and version history. Duplicating creates a separate custom definition. Explicit conflict and permanent delete controls remain.
- [ ] Rerun; expect no write on selection, editing or comparison and no replacement of bundled roles.
- [ ] Review `Edit versioned agent definitions in a file workspace`.

### Task 15: Plugins package workspace

**Files:** Modify `src/web/settings/{PluginsPage.svelte,PluginIde.svelte,PluginsPage.test.ts}`. Exercise `src/web/settings/plugin-client.test.ts`.

**Interfaces:** Keep `IdeTab = 'edit' | 'preview' | 'diff' | 'mcp' | 'loadout'` and `detail.loadoutPreview`. Reuse task 2 sizing and task 9's `fileTree` for path grouping. Preserve the draft through the existing plugin load path.

- [ ] `keeps the selected file when collapsing the register` changes a text file, navigates across tabs and reopens it. Assert `expect(textarea.value).toBe(edited)` while `expect(preview.version).toBe(savedVersion)` via the displayed version and exclusions. Verify an incomplete owned MCP server cannot be mistaken for an installed tool.
- [ ] Run `ui PluginsPage.test.ts plugin-client.test.ts`; expect lost selection or missing inspection affordances.
- [ ] Implement the register, package summary filters, path tree and five panes. Preserve binary handling, add/remove, validation, import preview and version conflict flows. Render actual delivered paths, exclusions, manifest and pending configuration from saved data. Keep write-only controls, archive/restore and explicit destructive confirmation.
- [ ] Rerun; expect green with no listing, installation or save from navigating files.
- [ ] Review `Unify plugin file editing and saved loadout evidence`.

### Task 16: Skills editable bundle explorer and lazy inspection

**Files:** Modify `src/web/settings/{SkillsPage.svelte,SkillDetail.svelte,SkillEditor.svelte,skills-infographic.ts,SkillsPage.test.ts,skills-infographic.test.ts}`. Create `src/web/settings/{skill-inspection.ts,skill-inspection.test.ts}`. Use `src/web/shell/file-tree.ts` from task 9. Update `.containerignore`.

**Interfaces:** Introduce `SkillDraft = { baseVersion: number; files: SkillFile[]; selectedPath: string; note: string }`. Keep `onsave(files: SkillFile[], note: string): void`. Export `inspectBundle(files: readonly SkillFile[], signal: AbortSignal, onResult: (result: InspectionResult) => void): Promise<void>` and `InspectionResult = { check: string; state: 'clear' | 'review' | 'error' | 'advisory'; summary: string; paths: readonly string[] }`. `SkillFile` is the existing text/base64 union.

- [ ] `keeps one draft per path` edits the main file, a nested reference and a script, changes tabs, then reverts only the script. Assert `expect(saved.files).toEqual([editedMain, editedReference, originalScript, untouchedBinary])` using fixture order and `expect(saveCalls).toHaveLength(1)`. Cover one-file skills, built-ins, cancellation and revision conflicts.
- [ ] `inspects only the current snapshot` asserts `expect(inspect).not.toHaveBeenCalled()` before opening Inspection. Change drafts during a delayed result and assert `expect(oldSignal.aborted).toBe(true)` and no obsolete success. Test UTF-8 byte boundaries, hidden characters, unresolved targets, a cycle, duplicate basenames and reduced motion.
- [ ] Run `ui SkillsPage.test.ts skills-infographic.test.ts skill-inspection.test.ts capability-client.test.ts`; expect missing per-file draft and lazy checks.
- [ ] Remove the four-card banner. Keep the Annotated playbook list, version facts, direct links to local files, resizable tree/list, Playbook, Bundle files, References, History & diffs, Raw SKILL.md, Inspection and Edit. Use the same underlying text buffer from Bundle files and Edit. Keep working copies separate from saved metadata. Preserve undo, generation, uploads, per-file reset, draft conflicts and a single version save.
- [ ] Resolve relative links only within the selected bundle. Use existing Markdown parsing and sanitization; never evaluate scripts, follow external references automatically or treat binary data as text. Use `summarizeBundle` and `skillBudgetLimits`. Check 100 files, 5 MiB total, 256 KiB main Markdown, 64/1,024/500 name/description/compatibility characters, 512 path characters and 16 parts. Distinguish parser validation, byte counts, encoding and Unicode checks from advisory link depth, fan-out and cycle reports.
- [ ] Lazy-load `skill-inspection.ts` only when the tab opens. Process a bounded snapshot incrementally, yielding between groups of files. Tie progress and errors to the actual skill/version/draft revision and cancel obsolete work. Never replicate the mock's timed outcomes. The server remains authoritative on save.
- [ ] Rerun; expect green, including `SKILL.md`-only and nested `references/`, `docs/` and `scripts/` fixtures.
- [ ] Review `Edit individual skill files and inspect bundles on demand`.

### Task 17: MCP Configuration map

**Files:** Modify `src/web/settings/{McpServersPage.svelte,McpServerDetail.svelte,McpTelemetryRibbon.svelte,mcp-infographic.ts}`. Test `src/web/settings/{McpServersPage,mcp-infographic}.test.ts`.

**Interfaces:** Keep `summarizeMcpFleet`, `gatewayCircuitState` and the existing server detail editor. Use `rolePips` and the typed accepted and pending listings; do not combine them into one active set.

- [ ] `does not list tools on selection` asserts `expect(listRequests).toHaveLength(0)` until the explicit action. Show added/removed/changed definitions before acceptance. Test role filters, moved endpoints and unconfirmed reference status.
- [ ] Run `ui McpServersPage.test.ts mcp-infographic.test.ts`; expect new layout and filter assertions red.
- [ ] Implement the MCP register, status map and role-filtered tools, secrets, settings and versions. Keep import conflict preview and local command declarations passive. Listing HTTPS tools can send configured headers; require explicit intent. Keep suggested and accepted listings separate and secret values out of displays.
- [ ] Rerun; expect green with no accidental listings and no disclosure of stored values.
- [ ] Review `Clarify MCP configuration and listing review`.

### Task 18: Runners Gateway desk

**Files:** Modify `src/web/settings/RunnersPage.svelte`. Extract `src/web/settings/RelaySettings.svelte`; update `.containerignore`. Test `src/web/settings/{RunnersPage,runners-client}.test.ts`.

**Interfaces:** `RelaySettings` takes `{ settings: ByocSettingsDto; onSaved: (next: ByocSettingsDto) => void }`. Import the DTO from `src/shared/api/byoc-schemas.ts` and reuse `readRunners` and `updateByocSettings` from `src/web/settings/runners-client.ts`.

- [ ] `shows a reachable recovery when the gateway is missing` asserts `await expect.element(page.getByRole('button', { name: 'Add runner' })).toBeDisabled()`, a missing-program explanation and no raw code or instruction to click that button. Exercise relay changes, expiry, approval cancellation and unpair confirmation separately.
- [ ] Run `ui RunnersPage.test.ts runners-client.test.ts`; expect the recovery copy and form tests red.
- [ ] Lead Runners with gateway state beside relay choice and account limit. Extract the one settings form for reuse. Show distinct setup, starting, unavailable, load failure and empty states. Preserve ticket lifetime, heartbeat, capacity, ownership and confirmation. Do not imply pairing enables dispatch.
- [ ] Rerun; expect the setup and management contracts green, including independent relay, connection and approval state.
- [ ] Review `Make runner prerequisites actionable`.

### Task 19: Compact Settings with phase index and runtime ledger

**Files:** Modify `src/web/settings/{Management.svelte,DefaultLoadouts.svelte,Management.test.ts,DefaultLoadouts.test.ts}`, `src/web/shell/{routes.ts,routes.test.ts}` and affected `src/web/AppShell.test.ts` links. Consume task 18's `RelaySettings.svelte`.

**Interfaces:** `SettingsTab = 'connections' | 'agentic' | 'runtimes'`, `PhaseTab = 'planner' | 'implementer' | 'reviewer' | 'merger'`, `RuntimeTab = 'github' | 'factory' | 'byoc'`. Keep `DefaultLoadouts.activeRole` restricted to its three current roles. Keep the four model choices in one run-defaults save, independent of the loadout and runner settings saves.

- [ ] `preserves independent phase and runtime drafts` sets the reviewer model, switches to Merger, sets Factory concurrency to 6 and the BYOC account limit to 9, then returns. Assert `expect(roleModel.value).toBe(chosen)`, `expect(local.value).toBe('6')`, `expect(account.value).toBe('9')` and no merger loadout. Check Arrow/Home/End, deep links, old shortcut hashes, disabled access and conflict recovery.
- [ ] Run `ui Management.test.ts DefaultLoadouts.test.ts routes.test.ts AppShell.test.ts`; expect four-tab assumptions to fail.
- [ ] Implement Connections, Agentic Runs and Managed Runtimes only. Preserve account, branch and catalog actions. Keep the phase index beside its configuration at 1080px; no Match all to Planner. Show model-only Merger and the actual three role previews. Keep `DefaultLoadouts` mounted while hidden so drafts survive. Use the compact ledger for GitHub, Factory and BYOC. Keep team policy and visual evidence controls; wire BYOC Setup to the shared relay form and Runners link.
- [ ] Keep `/setup` and current route aliases. Use `#connections`, `#agentic` and `#runtimes`; map legacy `#crew`/`#loadouts`, `#compute`/`#team-runs` and `#runners` to the matching section or BYOC. Remove Preferences and rely on the task 1 dialog. Keep all shortcut modes accessible while signed out. Preserve focus and unsaved inputs on URL and nested-tab changes.
- [ ] Rerun; expect green with no duplicated saves or tab label overlap at 390, 616, 1080 and 1440.
- [ ] Review `Organize settings by agent phase and managed runtime`.

### Task 20: Close the complete owner journey

**Files:** Modify `src/web/{AppShell.e2e.test.ts,theme.test.ts,type-floor.test.ts}`, `src/web/jobs/JobsPage.e2e.test.ts`, `src/web/telemetry/telemetry.e2e.test.ts` only for changed behavior. Check `src/web/{ActiveSessions.svelte,Workbench.svelte,shell/SignedOutPanel.svelte}` and their existing tests. Update `docs/architecture/README.md`, `docs/adr/README.md`, `docs/architecture/diagrams/{x1-portal-sitemap,c3a-factory-server-components}.md`, `GLOSSARY.md` for new domain terms, and the affected design references. Do not rewrite an accepted ADR decision.

**Interfaces:** Use existing `fitsEachWidth(page: Page, name: string)`, `scrollsSideways`, isolated API fixtures and the existing Playwright `FACTORY_SMOKE_URL` override. Do not add test-only product routes.

- [ ] `returns from a reviewed file to the same scoped queue` opens by keyboard, selects a file, receives a new head, verifies stale evidence and backs out. Assert `expect(await page.evaluate(scrollsSideways)).toBe(false)` and `await expect(trigger).toBeFocused()`. Cover the signed-out footer, setup, legacy workbench, Active Sessions, not-found, long names and retained job/skill drafts.
- [ ] Establish the red result for new journey assertions against the previous build in isolation. Never point Playwright at the owner's running instance: the default config reuses port 3000. Build the candidate with `npm run build`. In a dedicated Bash session set `PORT=43187` and `FACTORY_DATA_DIR` to a new temporary directory, start `npm start`, confirm the port is unused before startup and verify `/healthz` after. Use `FACTORY_SMOKE_URL=http://127.0.0.1:43187 npm run test:browser` from another session. Stop only the isolated process, then clean only its temporary data.
- [ ] Correct regressions in the owning units, including stale mocked reads, access feedback, focus return, touch and 200% zoom. Verify no fixture UI or provider content appears in logs or telemetry. Update the architecture links and diagrams for the reads and navigation actually shipped. Check all newly added build inputs against `.containerignore`.
- [ ] Run `npm run check`, `npm run build`, the isolated browser command above and `npm run coverage` on the final tree. Expected: zero diagnostics, successful build, browser tests green and each server/shared and UI aggregate at least 95% on all four metrics. Do not lower floors or duplicate the full suites after coverage.
- [ ] Inspect the built portal against the actual selected references on desktop and narrow windows. Check all views, resized panels, keyboard and reduced-motion states. Use Impeccable's finish review, including comp comparison for Overview, and document the shipped identity only after review. Record commands and results. Review the integrated change before any publication.
