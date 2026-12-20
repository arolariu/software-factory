# Svelte 5 Portal Quality-of-Life Overhaul (100 Updates)

**Date:** 2026-12-17\
**Status:** Approved for planning and execution, 17 December 2026\
**Scope:** Full project (`src/web/` across shell and all 14 portal slices; zero database migrations; zero new runtime dependencies)

---

## 1. Intent and Why

Software Factory has matured from foundational runtime and vertical-slice work into a daily-driver personal control room for its single owner across 3–30 connected repositories and three managed runtimes (`github_managed`, `factory_managed`, `byoc`). While the backend state engine, runtime adapters, and **Production Proof** layout topology ([archived design](https://github.com/arolariu/software-factory/blob/e228187ca63431185861c5408e6a2648e1c68736/docs/superpowers/specs/2026-12-15-portal-production-proof-design.md)) are in place, day-to-day interaction in `src/web/` still exposes rough edges:

- Two competing toast implementations in opposite corners (`Toast.svelte` and `ToastHost.svelte`) and 20+ ad-hoc inline `.notice` blocks.
- 68 native `title=` attributes invisible to keyboard navigation, a non-reactive `Date.now()` read in `Freshness.svelte`, and UTC-only timestamp hovers.
- Blocking browser `window.confirm(...)` prompts for unsaved navigation and missing unsaved-work guards on `SettingsPage` and `RunDetailPage` text inputs.
- Missing prose wrapping (`text-wrap: pretty` / `balance`), fenced code copy bars, GFM callouts/task lists, external-link new-tab safety, and screenshot zoom lightboxes.
- Diff viewer rough edges in `RunFiles.svelte` (`+++`/`---` header mis-coloring, unstyled `@@` hunks, defaulting to `Source` instead of `Diff`, no file search, no copy actions, no resizable split).
- Lost UI context across reloads and history (`RunDetailPage` tabs, `RunsPage` filters, `InformationPage` topics, `PaneDivider` widths, and `popstate` scroll offsets).
- Scaling and keyboard friction (`ScopePicker` without search at 30 repos, `CommandPalette` missing `scrollIntoView` and run/action search, hardcoded `Ctrl K` on macOS, non-collapsible 208px `Rail` at `1080 × 720`).
- Unused Svelte 5 (`5.58.0`) capabilities (`<svelte:boundary>` error isolation and `{@attach}` DOM attachments).

The goal of this specification is to address **all 100 agreed Quality-of-Life updates** cohesively so the portal feels crisp, trustworthy, keyboard-fluent, and production-grade at every touchpoint.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
1. Deliver all 100 QoL updates (`#1–#100`) across `src/web/` using a foundation-first wave architecture so slices consume shared shell primitives rather than duplicating logic.
2. Preserve 100% compliance with [DESIGN.md](../../../DESIGN.md), [PRODUCT.md](../../../PRODUCT.md), [GLOSSARY.md](../../../GLOSSARY.md), and [ADR 0032](../../adr/0032-vertical-slice-architecture-across-shared-server-and-web.md).
3. Keep all server/shared and Chromium UI test suites green with `>= 95%` lines, statements, functions, and branches coverage (`vitest.ui.config.ts`) and keep `.containerignore` synchronized at every wave.

### Non-Goals
- No SQLite schema migrations, vault changes, or new backend persistence tables.
- No new npm dependencies or third-party UI component kits ([ADR 0024](../../adr/0024-the-factory-pins-sdk-runtime-and-protocol-versions.md)).
- No changes to runtime execution semantics, provider write ledgers, or merge authorization rules ([ADR 0026](../../adr/0026-owner-initiated-in-portal-pull-request-merge.md)).
- No replacement of the approved Production Proof page layouts ([archived design](https://github.com/arolariu/software-factory/blob/e228187ca63431185861c5408e6a2648e1c68736/docs/superpowers/specs/2026-12-15-portal-production-proof-design.md)).

### Anti-Goals (Failure Conditions Even If Code Works)
- **Violating the Question-Only Amber Rule:** Never use `--amber-fill`, `--amber-ink`, or `--amber-mark` for warnings, search highlights, info toasts, GFM `> [!WARNING]` blocks, or truncated-file notices (including fixing the existing `.pr-warn` amber ink in `RunPlanTab.svelte`). Amber means **only** a human decision owed (`Needs your decision`).
- **Violating the Flat Records Rule:** Never turn ruled record lists into floating card grids or add ambient drop shadows to non-overlay surfaces.
- **Violating the Visible Consequence Rule:** Never execute a destructive action without naming its exact consequence and reserving solid `--danger` fill for confirmation.
- **Violating Truthful Measurement:** Never display unmeasured sessions, failed fetches, or truncated first pages as `0` or empty.
- **Persisting Drafts in `localStorage`:** Editable work-item, feedback, contract, or customization drafts must remain strictly in-memory inside `shell.drafts` (retired on sign-out or connection loss), never written to `localStorage` or `sessionStorage`. Only non-sensitive UI chrome preferences (shortcut mode, rail collapse, pane widths, diff display toggles, list density, last merge method) belong in `preferences.svelte.ts`.
- **Adding a Settings "Preferences" Tab or a Skills Hero Banner:** Per the [archived Production Proof design](https://github.com/arolariu/software-factory/blob/e228187ca63431185861c5408e6a2648e1c68736/docs/superpowers/specs/2026-12-15-portal-production-proof-design.md), Settings keeps exactly three tabs (`Connections`, `Agentic Runs`, `Managed Runtimes`) and `SkillsPage` has no decorative banner.
- **Reordering Under the Pointer:** Live background polling must never shift rows while the owner's pointer is hovering row actions or while an inline confirmation is open.

---

## 3. Hard Constraints

1. **Architecture Rules (`src/server/core/architecture-rules.ts`):**
   - Every non-test `.ts` and `.svelte` file under `src/` must stay **`<= 1,000` lines** (`src/web/portal.css` is exempt). `AppShell.svelte` (~750 lines today) must *decrease* in line count by extracting shell state/banner/pulse modules.
   - **No `index.ts` barrel files** anywhere.
   - `src/web/**` (excluding `*.e2e.test.ts`) must never import `src/server/**`.
   - `src/web/shell/**` (excluding `AppShell.svelte` and `AppShell.test.ts`) must never value-import `src/web/slices/**` (`import type` from `src/shared/slices/**` is permitted).
2. **Container Build Allowlist (`.containerignore`):**
   - `.containerignore` is a strict allowlist. Every new directory under `src/web/` requires `!dir/` + `dir/**` before its `!dir/file` entries, and every removed file (such as `Toast.svelte` / `toast.ts` if retired, or kept as thin compatibility shims) must stay consistent with `.containerignore`.
3. **Browser Support & Zero New Dependencies:**
   - Target modern Chromium/WebView2/WebKit/Firefox supporting HTML `<dialog>`, Popover API (`popover="manual"` / `popover="auto"` with graceful positioning fallback), CSS `text-wrap: balance` / `pretty`, `@starting-style`, `@container`, and Svelte `5.58.0` (`<svelte:boundary>`, `{@attach}`).
4. **Density & Viewport Targets:**
   - At `1080 × 720`, the first decision and primary queue actions remain reachable without horizontal page scroll; default list density preserves at least 18 ordinary PR rows at `1080 × 720` and 24 at `1440 × 900`.

---

## 4. Approaches Considered

### Approach 1: Layered Foundation-First Program — One Master Spec + 6 Dependency-Ordered Waves *(Selected)*
Design all 100 items upfront in one specification so shared contracts (`ShellPorts`, `ToastQueue`, `Tooltip`, `DialogShell`, `ConfirmDialog`, `CopyButton`, `preferences.svelte.ts`, `markdown.ts`) are finalized against every slice's needs, then execute natively in **6 sequential, verified waves** on `svelte5-frontend-qol-updates`.
- **Pros:** Zero throwaway widgets or mid-flight API churn; every slice adopts the unified primitives immediately; keeps `architecture-rules`, `.containerignore`, `npm run check`, and 95% UI coverage green at each wave commit.
- **Cons:** Large total branch footprint, mitigated by clean per-wave commits and self-contained verification gates.

### Approach 2: Route-by-Route Vertical Pass (Overview → Settings)
Implement all 100 items page-by-page in navigation order, extracting shared helpers opportunistically as duplication emerges.
- **Rejected because:** Shared primitive contracts (`Tooltip`, `ConfirmDialog`, `ToastHost`, `ShellPorts`) would churn repeatedly as later studios and D3 charts uncover new requirements, leaving half-migrated patterns across intermediate commits.

### Approach 3: Six Separate Specs & Stacked PRs (Spec Wave 1 Only Now)
Defer detailed design of `#31–#100` to five future spec/plan cycles.
- **Rejected because:** Designing Wave 1 shell contracts without speccing `#31–#100` risks missing requirements needed by Run Detail, Issues AI diffing, Studios, and Insights charts, and conflicts with the owner's decision to spec all 100 updates upfront and proceed with native execution.

---

## 5. Cross-Cutting Architecture & Shared Primitives

### 5.1 Shell Module Layout & Line-Budget Strategy
To keep every file comfortably under 1,000 lines and respect `no-core-or-shell-to-slices-import`:

- `src/web/shell/feedback/toasts.svelte.ts` — Unified stacked toast state (`ToastTone = 'success' | 'info' | 'action' | 'error'`, repeat coalescing `repeatCount`, action button `{ label, run }`, legacy `activate` callback, remaining-duration timer tracking for hover/focus pause).
- `src/web/shell/feedback/ToastHost.svelte` — Single bottom-end toast region rendering tone styling (green/blue/neutral-stroke/red; **never** amber unless an explicit `decision` notification is ever introduced, which toasts do not use), repeat badge `×N`, optional action/undo button, dismiss button, and CSS progress hairline (`prefers-reduced-motion: reduce` disables animation). `Toast.svelte` and `toast.ts` are retired once `AppShell.svelte` and tests migrate (`ToastNotification` type re-exported or kept in `toasts.svelte.ts` so `ShellPorts.notifyToast` remains 100% source-compatible).
- `src/web/shell/feedback/DialogShell.svelte` — Shared native `<dialog>` wrapper handling `showModal()`/`close()`, sticky header/footer, scrollable body, focus restoration to invoking element, `Escape`/`cancel` and backdrop click dismissal (automatically suppressed when `busy = true`), and `@starting-style` motion.
- `src/web/shell/feedback/ConfirmDialog.svelte` + `src/web/shell/feedback/confirm.svelte.ts` — Promise-based confirmation controller (`requestConfirm(options): Promise<boolean>`) mounted once in `AppShell.svelte`. Supports `tone: 'danger' | 'neutral'`, explicit title, consequence body, target artifact label, cancel label (`Keep editing` / `Cancel`), and confirm label (`Discard changes` / `Stop runs`, styled with solid `--danger` fill when `tone === 'danger'`).
- `src/web/shell/shell-pulse.svelte.ts` — Extracted from `AppShell.svelte` (saving ~180 lines in `AppShell.svelte`!):
  - Retains a compact summary projection of `RunsOverview` from the existing `/api/runs?range=7d` poll: per-repository `{ inFlight, needsYou, hasDecision }`, ordered `needsYouQueue` entries (`{ runId, repoId, repoName, workItemKey, title, kind, label, href }`), and active run search items—powering `#8` (cross-scope decision banner), `#9` (background tab title/favicon badge), `#44` (Command Palette run entries), `#45` (`ScopePicker` per-repo counts), and `#48`/`#51` (prev/next run & sequential "Next decision `1 of N`" stepper) **with zero extra HTTP requests**.
  - Tracks connectivity (`navigator.onLine` + consecutive network error counter vs `/healthz` drain check) for `#4`.
  - Polls `/api/build` on visibility return to detect deployed version updates (`hasBuildUpdate`) for `#5`.
  - Tracks `authWriteBlocked` when an active editor/form write receives `401 AUTH_REQUIRED` or transient network failure (`#7`), surfacing a non-destructive rescue banner (`Copy unsaved text` + `Sign in in new tab ↗`) without weakening confirmed `401` buffer retirement on `/api/connections`.
- `src/web/shell/ui/NoticeBanner.svelte` — Standardizes `.notice` banners (`variant: 'status' | 'alert' | 'decision' | 'neutral'`), optional leading icon, `text-wrap: pretty` message, optional `<details>` technical breakdown, primary action/retry button, and optional dismiss button.
- `src/web/shell/ui/TooltipHost.svelte` & `src/web/shell/ui/tooltip.svelte.ts` — Zero-dependency Svelte 5 `{@attach tooltip(contentOrOptions)}` and `{@attach overflowTooltip(text?)}` attachments backed by a single top-layer `<div popover="manual" role="tooltip">` singleton host so 100+ rows never allocate 100+ DOM popovers! Supports `180ms` hover intent delay, instant warm handoff within `400ms`, immediate keyboard `:focus-visible` display, viewport collision flipping/clamping (`getBoundingClientRect()`), `Escape` dismissal without closing parent dialogs, and rich snippet mode via `<PopoverCard>` (`src/web/shell/ui/PopoverCard.svelte`) for interactive links/buttons (`#15`, `#16`, `#17`, `#19`).
- `src/web/shell/ui/CopyButton.svelte` & `src/web/shell/ui/clipboard.ts` — Safe `copyText(text): Promise<boolean>` helper + compact button swapping copy icon → check icon + `"Copied"` for `1600ms` with `aria-live="polite"` screen-reader announcement and error toast fallback (`#91`).
- `src/web/shell/ui/MiddleTruncate.svelte` — Preserves start and end segments (`head…tail`) in monospace or UI text while exposing full text via `{@attach overflowTooltip}` (`#40`).
- `src/web/shell/ui/ErrorBoundary.svelte` — Wraps Svelte 5 `<svelte:boundary>` with an `onerror` telemetry logger (`logUiEvent('error', 'UI_RENDER_BOUNDARY', ...)`) and a Production Proof `.sheet.state-panel` fallback with `"Reload view"` (`reset()`) (`#100`).
- `src/web/shell/ui/ImageLightbox.svelte` — Native `<dialog>` viewer for issue attachments and before/after visual evidence with Fit / `100%` zoom toggle, caption, and `ArrowLeft`/`ArrowRight` stepping (`#25`).
- `src/web/shell/ui/DocumentOutline.svelte` — Collapsible heading jumper extracted from rendered Markdown headings (`h1`–`h3`) (`#37`).
- `src/web/shell/ui/HighlightText.svelte` — Safe substring highlighter rendering non-matching text and `<mark class="match-highlight">` (`background: var(--selection); color: var(--action-hover)`—never amber!) without `innerHTML` (`#80`).

### 5.2 `ShellPorts` & Navigation Leave-Guard Contract
`src/web/shell/context.ts` and `src/web/shell/routing/navigation.svelte.ts` extend cleanly without breaking existing component tests:
- `createDrafts()` gains `hasAny(): boolean` so the shell knows whether any owner or connection draft slot is occupied (`#7`).
- `guardLeave(unsafe: () => boolean | string): () => void` accepts either a boolean or a human-readable description string (e.g., `'unsaved changes in job "nightly-audit"'` or `'unsaved Agentic Runs defaults'`).
- `confirmLeave(reasonOverride?: string): Promise<boolean>` in `navigation.svelte.ts`:
  - **Browser `beforeunload`:** Remains synchronous (`if (isUnsafe()) event.preventDefault()`), as required by HTML specifications.
  - **In-app `navigation.go(...)`, `applyScope(...)`, `signOut(...)`:** Checks `unsavedReasons()`. If non-empty, awaits `confirmController.ask(...)` via `<ConfirmDialog>` before mutating URL/state (`go` remains synchronous when `unsavedReasons()` is empty so all existing synchronous navigation callers and tests work unchanged!).
  - **Browser `popstate` (Back/Forward):** When `unsavedReasons()` is non-empty, immediately restores the browser entry (`history.go(distance)` / `replaceState`) so the URL does not drift while `<ConfirmDialog>` is open; if the owner clicks **Discard changes**, temporarily bypasses guards and replays `history.go(-distance)`.
- `ShellPorts` exposes:
  - `confirm(options: ConfirmRequest): Promise<boolean>` for in-page switches (`JobsPage`, `SkillsPage`, `McpServerDetail`, destructive actions).
  - `pushToast(options: ToastInput): number` alongside existing `notifyToast` and `showToast`.
  - `pulse: ShellPulseReadonly` (read-only reactive getter for `otherScopeNeedsYou(scope)`, `needsYouQueue`, `repoCounts`).
- **Scroll & Focus History (`#97`):** `navigation.svelte.ts` records numeric `scrollY` in `drafts.queues` in-memory keyed by `factoryPosition` before pushing a new route (never storing repository titles, search queries, or file paths in `history.state`, `localStorage`, or `sessionStorage`, preserving the `AppShell.e2e.test.ts` storage-hygiene invariant). On `popstate`, `AppShell.svelte` restores the recorded `scrollY` (after `tick()`) instead of unconditionally calling `scrollTo(0, 0)`, while forward push navigations continue scrolling to `(0, 0)` and focusing `#workspace`.

### 5.3 Browser Preferences Schema (`src/web/shell/ui/preferences.svelte.ts`)
Extends `preferences.svelte.ts` with validated, versioned `localStorage` keys (degrading gracefully if storage throws):
- `sf.shortcuts` (`'on' | 'modifier' | 'off'`) — existing key preserved.
- `sf.rail.collapsed` (`boolean`, default `false`) — desktop icon-rail toggle (`#41`).
- `sf.list.density` (`'compact' | 'comfortable'`, default `'compact'` matching current 18/24-row Production Proof density) (`#99`).
- `sf.panes` (`Record<string, number>`) — bounded pixel sizes keyed by `PaneDivider` `storageKey` (`jobs.register`, `jobs.contract`, `jobs.output`, `skills.index`, `plugins.list`, `mcp.register`, `agents.explorer`, `settings.phase`, `runFiles.tree`, `insights.drawer`) (`#50`, `#64`).
- `sf.runFiles` (`{ diff: boolean; wrap: boolean; numbers: boolean; flat: boolean }`, default `{ diff: true, wrap: false, numbers: true, flat: false }`) (`#63`).
- `sf.mergeMethod` (`Record<string, 'squash' | 'merge' | 'rebase'>`, keyed by `repoId` with `'squash'` fallback) (`#30`).

---

## 6. Wave-by-Wave Specification of All 100 QoL Updates

### Wave 1 — Shared Shell Primitives, Feedback, Tooltips, Confirmations & Resilience
**Items covered:** `#1–#24`, `#91`, `#100` (26 items)

- **`#1` Unified Toast Host:** Upgrade `toasts.svelte.ts` + `ToastHost.svelte` to support `tone: 'success' | 'info' | 'action' | 'error'`. Route `ShellPorts.notifyToast` and `ShellPorts.showToast` into the single bottom-end `ToastHost`; remove duplicate bottom-start `Toast.svelte` & `ToastController` from `AppShell.svelte`.
- **`#2` Toast Undo & Countdown Hairline:** Add `action?: { label: string; onAction: () => void }` to toast entries and a 2px bottom progress bar animated over `durationMs` (paused on `:hover`/`:focus-within`, hidden under `prefers-reduced-motion: reduce`).
- **`#3` Duplicate Toast Coalescing:** If a new toast matches the latest active toast's `tone` and `message`, reset its timer and increment `repeatCount` (`×2`, `×3` tabular badge) instead of appending duplicate DOM nodes.
- **`#4` Connectivity & Drain Banner:** `shell-pulse.svelte.ts` listens to `online`/`offline` events and failed fetch signals; when offline or `/healthz` reports draining/unreachable, `AppShell.svelte` renders a top `<NoticeBanner>` (`Browser is offline — changes cannot be saved` vs `Factory server is restarting or unreachable · Retry now`) and auto-clears on recovery.
- **`#5` Build Update Detection Banner:** On `visibilitychange` (`visible`), compare `/api/build` `revision` against initial `build.revision`; when changed, display a quiet dismissible `status` banner (`A newer factory build is running · Reload when ready`), checking `navigation.confirmLeave()` before `location.reload()`.
- **`#6` `<NoticeBanner>` Component:** Reusable component in `src/web/shell/ui/NoticeBanner.svelte` supporting `status` (blue), `alert` (red), `decision` (amber—restricted to human decisions owed), and `neutral` (quiet fill), optional `<details>` disclosure, action snippet/button, and dismiss callback.
- **`#7` Mid-Edit Session-Expiry & Network Error Protection Banner:** Preserve confirmed `401` retirement of session/connection buffers in `AppShell.svelte` (honoring the zero-cross-account leak invariant in `AppShell.test.ts`), while upgrading active editor/composer write failures (`401 AUTH_REQUIRED` or network failure before remount) and transient read failures with a `<NoticeBanner>` offering `<CopyButton>` (`Copy unsaved text`), `Open sign-in in new tab ↗`, and `Retry` so work in progress on screen can be rescued cleanly.
- **`#8` Cross-Scope Decision Strip:** Shared `<CrossScopeNotice>` banner rendered on scoped pages (`RunsPage`, `IssuesPage`, `PullRequestsPage`, `InsightsPage`) when `shell.scope !== null` and `shell.pulse.otherScopeNeedsYou(shell.scope)` has items, showing exact count (`1 run needs your decision in another repository` / `N runs need you in other repositories`) + `Show all repositories` button.
- **`#9` Background Tab Title & Favicon Attention:** When `document.hidden` and `needsYouHasDecision` is true, prefix `document.title` with `(${needsYouRuns}) ` and swap `<link rel="icon">` to an inline data-URI SVG variant of the factory mark with an amber corner badge; restore immediately on resolution or visibility when zero.
- **`#10` Reactive `Freshness.svelte` Clock:** Replace static `Date.now()` in `Freshness.svelte` with `clock.now` from `clock.svelte.ts` so sync age updates live every tick and transitions to stale appearance accurately.
- **`#11` Shared `<TooltipHost>` & `{@attach tooltip}`:** Implement singleton top-layer tooltip host + attachment in `src/web/shell/ui/tooltip.svelte.ts` & `TooltipHost.svelte`. Replace `AppShell`'s bespoke `.credits-tooltip` and convert `title=` usages across shell and slices.
- **`#12` Dual-Timezone `When.svelte` Tooltip & Copy:** Upgrade `When.svelte` to use `{@attach tooltip}` displaying local date/time + short timezone name, exact UTC ISO (`2026-12-17 19:02:21 UTC`), and relative delta; add optional `copyable` prop or context-click safe copy where timestamps appear in detail headers.
- **`#13` Precondition Tooltips on Disabled Controls:** Introduce a `disabledReason?: string` pattern (`aria-disabled="true"` + click/submit guard + `{@attach tooltip(disabledReason)}`) for gated buttons across `RunDetailPage`, `RunView`, `RunMergeDialog`, `IssueComposerPanel`, and `CustomRunDialog` so keyboard focus can still reach unavailable controls and read the precondition reason.
- **`#14` `StatusChip` Family Explainer Tooltips:** Extend `StatusChip.svelte` with optional `explain?: string` (or automatic status-family actor hint when `showActorHint` is enabled: e.g., `Needs your decision — waiting on your reply`, `Waiting — waiting on external checks or agent`), rendered via `{@attach tooltip}`.
- **`#15` Build Provenance Popover (`Rail.svelte`):** Clicking or focusing the build provenance control in `Rail.svelte` opens a `<PopoverCard>` with full commit SHA + `<CopyButton>`, exact build `<When>`, instance summary, and external links (`target="_blank" rel="noopener noreferrer"`) to commit and CI run.
- **`#16` Glossary Micro-Help Popovers:** Create `<GlossaryTerm term="...">` backed by a curated dictionary in `src/web/shell/ui/glossary-terms.ts` matching `GLOSSARY.md` (*Artifact branch*, *Branch drift*, *Ownership epoch*, *Reviewed head*, *Loadout*, *Slot claim*, *Lease*), placed on `RunnersPage`, `JobsPage`, `RunDetailPage` takeover/merge headers, and `SettingsPage`.
- **`#17` Credits Breakdown Popover:** Replace the plain hover span on the top-bar weekly credits pill and `RailCredits.svelte` with a `<PopoverCard>` listing measured AI credits, unmeasured session count (explicitly noted when `> 0`), USD estimate rate, remaining account balance (in rail), and `Open Insights →`.
- **`#18` `{@attach overflowTooltip}` Truncation Helper:** Svelte 5 attachment checking `element.scrollWidth > element.clientWidth` on `pointerenter`/`focusin` and showing the full text tooltip only when actually truncated; applied to `Rail` labels, `ScopePicker` trigger, `FileTree` items, and studio file tabs.
- **`#19` Check-Counts Breakdown Tooltip:** On `RunsPage` and `PullRequestsPage`, attach a tooltip to `passed/total` check summaries listing per-piece check states (`Piece 1: 3/3 passed · Piece 2: 1/2 failed`) and noting that skipped/neutral checks are non-blocking.
- **`#20` Top-Layer `ScopePicker` & `AccountMenu` Popovers:** Upgrade `ScopePicker.svelte` and `AccountMenu.svelte` dropdown panels with viewport clamping (`left`/`top` bounded within `8px` of `innerWidth`/`innerHeight`) and top-layer popover promotion where supported (`showPopover?.()`), preserving existing ARIA attributes and focus-outside close behavior.
- **`#21` Async `<ConfirmDialog>` Replacing `window.confirm`:** Replace every `window.confirm(...)` in `navigation.svelte.ts`, `JobsPage.svelte`, `SkillsPage.svelte`, and `McpServerDetail.svelte` with `shell.confirm(...)` / async `navigation.confirmLeave()`, naming the exact unsaved artifact.
- **`#22` Shared `<DialogShell>`:** Refactor `CommandPalette` (keep custom combobox chrome or share backdrop/focus logic), `ShortcutsDialog`, `IssueEditDialog`, `CustomRunDialog`, and `TakeoverDialog` onto consistent `<DialogShell>` focus-return, scroll-body, and `busy`-locked dismissal semantics.
- **`#23` Dialog `@starting-style` Motion:** Add `140ms ease-out` opacity + `translateY(4px)` entrance rules for `dialog[open]` and `dialog[open]::backdrop` in `portal.css`, suppressed under `@media (prefers-reduced-motion: reduce)`.
- **`#24` Standardized Destructive Confirmations:** Unify bulk stop (`RunsPage`), runner unpair (`RunnersPage`), and delete confirmations (`JobsPage`, `PluginsPage`, `AgentsPage`) so triggers use `.danger-action` outline/text, confirmation copy states exact consequences, and final confirm buttons use solid `.danger-solid` (`background: var(--danger); color: var(--surface)`).
- **`#91` `<CopyButton>` & `clipboard.ts`:** Shared copy control with `1600ms` `"Copied"` state, `aria-live="polite"` feedback, telemetry span option, and toast error fallback; migrate `RunnersPage`, `SetupClaimPanel`, and `MermaidDiagram`.
- **`#100` `<ErrorBoundary>` (`<svelte:boundary>`):** Wrap active route rendering in `AppShell.svelte` and complex sub-widgets (`MarkdownPreview`, `MermaidDiagram`, `InsightsAnalytics`, `RunActivityTab`) so runtime render exceptions display a recoverable `.sheet.state-panel` with `"Reload view"` instead of crashing the SPA.

---

### Wave 2 — Typography, Markdown/Mermaid Rendering & Shell Chrome / Navigation
**Items covered:** `#25`, `#31–#50`, `#97–#99` (24 items)

- **`#25` `<ImageLightbox>` Dialog:** Clicking any preview image in `MarkdownPreview.svelte` or `AttachmentStrip.svelte` opens `ImageLightbox.svelte` with Fit-to-viewport / `100%` pixel zoom toggle, `alt` caption, and `←`/`→` stepping across images in the current item.
- **`#31` Global `text-wrap: balance` & `pretty`:** Add `text-wrap: balance` to `h1, h2, h3, .state-heading, dialog h2` and `text-wrap: pretty` to `p, li, dd, .notice, blockquote` in `portal.css` and `MarkdownPreview.svelte`.
- **`#32` Fenced Code Block Chrome Bar:** Extend `splitMarkdownSegments` in `markdown.ts` to emit `{ kind: 'code'; lang: string; code: string; lineCount: number }`. Render a quiet header bar in `MarkdownPreview.svelte` with language label (`text` fallback), line count, Wrap toggle, and `<CopyButton>`.
- **`#33` Safe External Links in Markdown & Rail:** In `markdown.ts` (`DOMPurify` hook) and `Rail.svelte`, add `target="_blank"` and `rel="noopener noreferrer"` plus `data-external="true"` (styled with a subtle inline `↗` indicator) on off-origin `http(s)` anchors so clicking links never navigates away from active portal work.
- **`#34` GFM Callout Blocks (Non-Amber):** Parse GitHub-Flavored Markdown blockquote alerts (`> [!NOTE]`, `> [!TIP]`, `> [!IMPORTANT]`, `> [!WARNING]`, `> [!CAUTION]`) in `markdown.ts` into sanitized `<aside class="md-callout" data-callout="...">` blocks styled with `--blue-fill`/`--blue-mark` (`note`, `important`), `--green-fill`/`--green-mark` (`tip`), `--slate-fill`/`--slate-mark` (`warning`), and `--red-fill`/`--red-mark` (`caution`)—**never** amber.
- **`#35` GFM Task Lists & Completion Summary:** Render `- [x]` and `- [ ]` list items in `markdown.ts` as accessible read-only task items (`role="checkbox" aria-checked="..."` visual marks) with a compact `completed/total completed` header badge when a list contains 2+ task items.
- **`#36` Scrollable Sticky-Header Markdown Tables:** Wrap Markdown `<table>` outputs in `<div class="md-table-wrap" tabindex="0">` (wired with `keyboardScroll`) featuring sticky `<th>` headers and CSS `background-attachment: local, local, scroll, scroll` horizontal scroll shadows.
- **`#37` `<DocumentOutline>` Collapsible ToC:** Extract `h1`–`h3` slugs/titles from Markdown documents (`>= 3` headings) and render a collapsible Jump-to-Section bar/rail in `RunPlanTab.svelte` and `SkillDetail.svelte`.
- **`#38` `MermaidDiagram` Fullscreen, Drag-Pan & SVG Export:** Add `Expand` (`<DialogShell>` fullscreen view), pointer drag-to-pan on `.diagram-stage` when zoomed `> 100%`, and `Download SVG` (`Blob` download of sanitized SVG) to `MermaidDiagram.svelte`.
- **`#39` Tabular Numerals Audit:** Add `font-variant-numeric: tabular-nums` to `.badge`, `.chip`, `.countdown`, pagination bars in `RunFiles.svelte`, check ratios, and byte/character counters across `portal.css` and slice styles.
- **`#40` `<MiddleTruncate>` Component:** Render long file paths (`RunFiles`, `BranchDriftDialog`, `SkillFileBrowser`), branch names (`PullRequestsPage`), and endpoint IDs (`RunnersPage`) with `MiddleTruncate.svelte` + `{@attach overflowTooltip}`.
- **`#41` Collapsible Desktop `Rail.svelte`:** Add a collapse/expand icon button in the `Rail` brand row (and `Ctrl+\` / `[` outside editors if enabled) toggling `208px` ↔ `48px` on viewports `>= 768px`, persisted in `preferences.railCollapsed`. In collapsed mode, nav items show centered icons, compact status dots for badges, and `{@attach tooltip(label + badge)}`.
- **`#42` Platform-Aware Shortcut Keycaps:** Add `isApplePlatform()` detection in `keys.ts` (`navigator.userAgentData?.platform ?? navigator.platform`), rendering `⌘K` / `⌥` on macOS and `Ctrl K` / `Alt` on Windows & Linux across `AppShell`, `ShortcutsDialog`, and `<kbd>` hints.
- **`#43` `CommandPalette` Keyboard Scroll & `<kbd>` Hints:** Call `scrollIntoView({ block: 'nearest' })` on the active `[role="option"]` when `activeIndex` moves via keyboard; add `Home`/`End` key support; display right-aligned `<kbd>` badges on commands with shortcuts.
- **`#44` Workbench-Grade `CommandPalette`:** Extend `buildCommands` in `commands.ts` (fed via typed `ShellPulse` run summaries from `AppShell`) with groups: `Needs You` / `Active Runs` (`#key · title · repo`), `Quick Actions` (`New work item`, `Open next decision`, `Pair a BYOC runner`, `Toggle rail`), `Settings Sections` (`Connections`, `Agentic Runs`, `Managed Runtimes`), `Pages`, and `Repositories`.
- **`#45` Searchable `ScopePicker` with Repo Counts:** Add a search `<input>` at the top of `ScopePicker.svelte` whenever `(connections?.length ?? 0) >= 6`, plus compact right-aligned per-repository count pills (`! N` amber for owed decisions, neutral outline for owed actions, muted count for in-flight runs) sourced from `shell.pulse.repoCounts`.
- **`#46` Extended `G` Navigation Chords:** Expand `goTargets` in `keys.ts` and `ShortcutsDialog.svelte` with `KeyJ -> 'jobs'`, `KeyA -> 'agents'`, `KeyL -> 'plugins'`, `KeyK -> 'skills'`, `KeyM -> 'mcp-servers'`, `KeyU -> 'runners'`, `KeyS -> 'settings'`, and `KeyF -> 'information'`.
- **`#47` Delayed Route-Chunk Loading Indicator:** In `AppShell.svelte`, track pending lazy route module imports with a `150ms` timer; if still resolving after `150ms`, render a quiet `.sheet.state-panel` (`Loading view…`) instead of a blank `<main>`.
- **`#48` `PageHeader` Breadcrumbs & Prev/Next Stepper:** Extend `PageHeader.svelte` with optional `breadcrumbs?: { label: string; href?: string }[]` and `stepper?: Snippet` slots, used on `RunDetailPage` (`Runs › repo/name › #142` + prev/next run arrows).
- **`#49` Enriched `AccountMenu.svelte`:** Show active host/device label (when loaded), Copilot grant state `StatusChip`, inline `ShortcutSetting` compact selector, and direct links to `Settings › Connections`, `Settings › Agentic Runs`, and `Settings › Managed Runtimes`.
- **`#50` Persisted `PaneDivider` Sizes:** Add optional `storageKey?: string` prop to `PaneDivider.svelte` reading/writing `preferences.paneSizes[storageKey]` (clamped to `[min, max]`, reset to `initial` on `Enter` or `dblclick`); wire across `JobsPage`, `SkillsPage`, `PluginsPage`, `McpServersPage`, `AgentsPage`, `SettingsPage`, and `InsightsRunsDrawer`.
- **`#97` `popstate` Scroll & Focus Restoration:** Record `scrollY` per history entry in `navigation.svelte.ts` before route transitions; restore saved `scrollY` on `popstate` in `AppShell.svelte` while preserving `defineQueue` originating-link focus.
- **`#98` Complete `prefers-reduced-motion` Coverage:** Add `@media (prefers-reduced-motion: reduce)` rules disabling transitions/transforms on `.row-toggle .disclosure`, `InformationPage` `.chain-index` / `.chain-step`, drawer slides, and progress hairlines.
- **`#99` Workspace List Density Preference:** Add `preferences.listDensity` (`'compact' | 'comfortable'`) toggleable from `ShortcutsDialog` / `AccountMenu` and reflected via `data-density={preferences.listDensity}` on `.shell` in `portal.css`—keeping `'compact'` as the exact default 18/24-row Production Proof geometry and offering `'comfortable'` (+4px row block padding) on demand.

---

### Wave 3 — Overview & Runs Control Room
**Items covered:** `#51–#60` (10 items)

- **`#51` Sequential "Next Decision (`1 of N`)" Triage Bar:** When `shell.pulse.needsYouQueue.length > 0`, show a compact sequential triage strip on `OverviewPage` (above/beside the active decision) and on `RunDetailPage` (`Decision 1 of 3 · Next: #149 in org/repo →`) so the owner can clear every owed decision back-to-back without returning to the list.
- **`#52` Hover-Safe Live Poll Buffering:** Create a `createStableSnapshot(liveData, isInteracting)` helper in `src/web/slices/runs/page-loader.svelte.ts`. While pointer hover is inside an interactive list sheet or an inline confirmation (`confirmingStop`, etc.) is active on `RunsPage` or `OverviewPage`, buffer background poll snapshots and show a quiet `Updates paused while interacting · Apply now` indicator, flushing automatically on `pointerleave` / confirmation close.
- **`#53` Shareable Filter Links & Initial Sort Param on `RunsPage`:** Honor `?sort=progress|updated|credits|newest` alongside existing `?stage=`, `?needs=1`, `?checks=failed`, `?rounds=max`, and `?finished=1` on initial load, and add a compact `<CopyButton>` (`Copy view link`) that builds a clean shareable URL from active non-text enum/boolean facets—keeping `location.search` untouched during interactive filtering/typing (`defineQueue` handles Back/Forward restoration so `/runs?repo=r1` and `AppShell.e2e.test.ts` history/privacy invariants remain intact, and free-text `q` never enters URLs or storage).
- **`#54` Live-Count Facet Pills on `RunsPage`:** Display live tabular match counts inside filter pills (`Needs you (2)`, `Failed checks (1)`, `Mirrored (3)`, `BYOC (4)`, `Max review rounds (1)`) computed from the unscoped/scoped run set before filtering.
- **`#55` `Shift+Click` & `X` Bulk Selection on `RunsPage`:** Support `Shift+Click` range selection across selectable run checkboxes, `X` key row toggle when focused on a row (`listKeys` integration), and a sticky selection bar (`N runs selected · Clear (Esc) · Stop selected`).
- **`#56` Filter-Aware Zero-Match Empty State (`RunsPage`):** When `hasActiveFilter` yields 0 runs while `scoped.runs.length > 0`, list each active filter as a removable chip (`Stage: Build ×`, `Failed checks ×`, `Search: "auth" ×`) beside `Clear all filters`.
- **`#57` `PiecesBar` Segment Tooltips:** Attach `{@attach tooltip}` to each piece segment in `PiecesBar.svelte` (`Piece 2 of 4: Add token rotation · In review (round 1)`), plus keyboard focusability when interactive.
- **`#58` Runtime Provenance Chips on Run Rows:** Render a compact `.chip` (`GitHub`, `Factory`, or `BYOC` via `workModeText`) on every run row in `RunsPage` and in-flight/decision rows in `OverviewPage` alongside existing mirrored-device badges.
- **`#59` Tabular Stage Elapsed Time (`RunsPage`):** Show human-readable elapsed time since `run.updatedAt` / active session start (`14m`, `2h 10m` with `data-numeric` and reactive `clock.now`) beside active working/waiting stages so unusually long passes stand out calmly.
- **`#60` Collapsible Onboarding Checklist (`OverviewPage`):** Add a `Collapse` / `Expand setup steps (2/3 complete)` toggle on the onboarding `.sheet` in `OverviewPage.svelte` (session-remembered) so partially configured instances can keep the control room compact.

---

### Wave 4 — Run Detail: Diffs, Plans, Live Activity, Draft Safety & Merge
**Items covered:** `#27`, `#29–#30`, `#61–#70` (13 items)

- **`#27` `Ctrl+Enter` / `⌘+Enter` Quick Submit:** Support `Ctrl+Enter` / `⌘+Enter` submission with visible platform-aware `<kbd>` hints in `CustomRunDialog`, `IssueEditDialog`, and `RunPendingStack` textareas (plan change feedback, `ask_owner` answers, piece/planning/visual retry guidance).
- **`#29` Enriched `CustomRunDialog` Runtime Cards:** Upgrade runtime radio options in `CustomRunDialog.svelte` to show inline capability badges per runtime (`GitHub cloud compute`, `Local host workspace`, `BYOC · mounts pinned skills, plugins & HTTPS MCP · N runners online`) and show disabled runtimes with their explicit `reasonText(reasonCode)` explanation rather than hiding them silently.
- **`#30` Enhanced `RunMergeDialog` & Remembered Merge Method:** Display `<CopyButton>` next to the 7-char `confirmMergeSha` (with full SHA tooltip), explicitly state when a draft PR will be marked ready before merging (`Marks draft PR #N ready and squashes into main`), and persist `mergeMethod` per `repoId` in `preferences.mergeMethods`.
- **`#61` Deep-Linked `RunDetailPage` Tabs & Queue-Backed File/Doc State:** Sync `activeTab` to clean URL hash fragments (`#pieces`, `#plan`, `#files`, `#sessions`, `#activity`, `#cost`, omitting hash on `#overview`) via `history.replaceState` + `shell.locationChanged()` so single-step `Back` to `/runs` works and tabs survive reload/bookmarking, while storing `selectedPath` and `activeDoc` (`plan` | `adr`) in `shell.drafts.queues` in-memory (never writing repository file paths into browser URLs, `history.state`, or Web Storage, preserving `threat-model.md` B1).
- **`#62` Unified Diff Header, Hunk & Dual Line-Number Rendering (`RunFiles.svelte`):** Parse unified patch lines in a pure helper (`src/web/slices/runs/diff-lines.ts`):
  - `--- a/...` and `+++ b/...` render as neutral file-header metadata lines (not red/green removed/added lines!).
  - `@@ -oldStart,oldCount +newStart,newCount @@ context` renders as a distinct `--slate-fill` / `--blue-ink` hunk header bar highlighting the trailing function/section context.
  - Added (`+`), removed (`-`), and context (` `) lines track and display dual tabular `(oldLine, newLine)` gutters in Diff mode.
- **`#63` `RunFiles` Default `Diff` Mode & Persisted View Toggles:** Default `RunFiles.svelte` to `diff = true` (falling back automatically to `Source` if `evidence.diff.state !== 'text'` while `evidence.source.state === 'text'`), and persist `diff`, `wrap`, `numbers`, and `flat` in `preferences.runFiles`.
- **`#64` `RunFiles` Filter, Resizable Split, Copy & `[`/`]` Shortcuts:** Add a file-path filter input above `FileTree`, wire `PaneDivider` (`storageKey="runFiles.tree"`) between `.paths` and `.file`, add `<CopyButton>` for `selected.path` and for the displayed source/patch text, and bind `[` / `]` (outside inputs) to Previous / Next file.
- **`#65` Detailed Plan Revision Diff (`RunPlanTab.svelte`):** Also fix `.pr-warn` color from `--amber-ink` to `--muted` (Question-Only Amber compliance!). Add a `Show detailed diff from v(N−1)` toggle on revisions `v2+` that uses `lineDiff` (`src/shared/core/line-diff.ts`) to render inline `+`/`−` diffs across `summary` and each piece's `title`, `scope`, and `acceptanceChecks`.
- **`#66` Activity Search, Highlight & `.jsonl` Export (`RunActivityTab.svelte`):** Add a client-side search input filtering/highlighting event summaries and payload keys (`HighlightText`), a `<CopyButton>` on `ActivityPayloadInspector.svelte` for raw event JSON, and an `Export .jsonl` button downloading the currently filtered event list.
- **`#67` Live Unread Counter on Paused Activity Scroll:** Track `unreadCount` in `RunActivityTab.svelte` while `!autoScroll`; render a floating bottom-center button `↓ ${unreadCount} new ${unreadCount === 1 ? 'event' : 'events'} · Jump to latest` plus explicit connection state badge (`Live`, `Reconnecting…`, `History paused`).
- **`#68` In-Memory Draft & Leave-Guard Safety on `RunDetailPage`:** Persist unsent `feedback`, `questionAnswers`, `retryGuidanceByPiece`, `retryReviewGuidanceByPiece`, `retryPlanningGuidance`, and `retryVisualGuidance` in `shell.drafts` (keyed by `run-feedback:${runId}`) and register `shell.guardLeave` returning `'unsent run feedback or question answer'` whenever non-empty.
- **`#69` Quick-Reference Insert Chips (`RunPendingStack.svelte`):** Above plan-change feedback and piece-retry guidance textareas, render compact click-to-insert chips for `Piece #1..#N` titles and top changed file paths from `livePull.files` (inserting `` `path/to/file` `` at the textarea caret).
- **`#70` Visual Cost Proportions & Piece Labels (`RunCostTab.svelte`):** Resolve `row.session.pieceId` to human-readable `Piece #ordinal · title` (with mono ID tooltip), add proportional inline credit share bars per row, show USD estimates via `formatAiCreditsUsdEstimate`, and summarize measured vs unmeasured session counts explicitly in the header.

---

### Wave 5 — Issues Composer, AI Diffs & Pull Requests Queue
**Items covered:** `#28`, `#71–#80` (11 items)

- **`#28` Baseline Change Diff in `IssueEditDialog.svelte`:** Add a `Review changes` toggle when `changed === true` rendering field-by-field diffs (`lineDiff` on title and description, added/removed chips on labels and assignees) before committing the GitHub update.
- **`#71` Split `Write | Preview` & Markdown Editing Shortcuts:** Add `Write` / `Preview` / `Split` mode (when container `>= 720px`) and a Markdown textarea helper (`src/web/slices/issues/markdown-Shortcuts.ts`: `Ctrl/⌘+B` bold, `Ctrl/⌘+I` italic, `Ctrl/⌘+K` link—wrapping selected text as `[text](pastedUrl)` on URL paste—and `Enter` list bullet/checkbox continuation) in `IssueComposerPanel.svelte` and `IssueEditDialog.svelte`.
- **`#72` Clipboard Screenshot Paste & Drag-Drop on Description:** Handle `paste` (`clipboardData.files` image items) and `dragover`/`drop` directly on the description `<textarea>` in `IssueComposerPanel.svelte`, forwarding files to `AttachmentStrip` upload and inserting `![Screenshot](uploaded-url)` at the caret position.
- **`#73` Per-Field AI Enhancement Diff & Selective Revert:** When `enhanceWithAi()` applies in `IssueComposerPanel.svelte`, offer an expandable `Show what AI changed` panel using `lineDiff` on Title and Description plus label-set diff, with individual `Revert title`, `Revert description`, and `Revert labels` buttons alongside full `Undo AI changes`.
- **`#74` Character-Limit Proximity Counters:** Display tabular `current / max` counters beside Title, Prompt, and Description labels in `IssueComposerPanel.svelte` and `IssueEditDialog.svelte` once input length exceeds `75%` of the field maximum (turning `--red-ink` only at `100%+`, never amber).
- **`#75` Queue Sorting on `IssuesPage` & `PullRequestsPage` (Frontend-Only Schema-Exact):** Add a `Sort` `<select>` persisted in `useIssueQueue` / `usePullQueue` using fields present on the existing wire schemas (`IssueRowSchema`: `Newest` by `createdAt` desc, `Oldest` by `createdAt` asc, `Active run first`, `Title A–Z`; `PullRequestRowSchema` + linked `ControlRoomRun`: `Default order`, `Needs you / Active run first`, `Ready before Draft`, `Title A–Z`), keeping open inline disclosures anchored with their parent item and requiring zero backend schema changes.
- **`#76` Inline Proof-Row Copy & Cross-Link Actions:** Inside expanded rows in `PullRequestsPage.svelte` (`sourceBranch`, `#key`, PR URL) and `IssueDetailPane.svelte` (`#key`, Issue URL), add compact `<CopyButton>` controls so grabbing branch names or `#123` references takes one click.
- **`#77` Granular Multi-Repository Sync Progress:** Upgrade `syncConnections` in `src/web/slices/workbench/scope-sync.ts` with an optional `onProgress(completed, total, currentRepoName)` callback; render `Syncing 2 of 5 repositories (owner/repo)…` and expandable per-repository failure details in `IssuesPage` and `PullRequestsPage`.
- **`#78` Page-Level `C`/`N` & `S` Shortcuts on Work Queues:** When single-key shortcuts are active (`shortcuts.mode !== 'off'`) and focus is outside editable fields/dialogs, bind `N` (or `C`) on `IssuesPage` to open and focus the Issue Composer, and `S` on `IssuesPage` / `PullRequestsPage` to trigger `Sync`. Document in `ShortcutsDialog.svelte`.
- **`#79` Pinned & Keyboard-Fluent `ChoicePicker.svelte`:** Pin currently selected options at the top of `ChoicePicker`, add `ArrowDown`/`ArrowUp`/`Enter` keyboard navigation through filtered options, and allow `Backspace` in an empty filter input to remove the last selected chip.
- **`#80` Violet Search-Match Highlighting in Queues:** Use `<HighlightText query={query} text={...} />` on `#key`, `title`, and `repoName` / `sourceBranch` in `RunsPage`, `IssuesQueueList`, and `PullRequestsPage` so matched terms stand out with `--selection` fill and `--action-hover` weight.

---

### Wave 6 — Jobs Studio, Customization Stores, Settings, Runners, Insights & Information
**Items covered:** `#26`, `#81–#90`, `#92–#96` (16 items)

- **`#26` Modal `BranchDriftDialog.svelte` & Load-All:** Render `driftReview` inside `<DialogShell>` (wide modal `min(920px, 94vw)`) with a left-hand changed-file jump list, `<MiddleTruncate>` paths, and a `Load all remaining files` button that pages through `onLoadMoreDrift` until `!hasMore` so acknowledging drift doesn't require repetitive manual paging.
- **`#81` `SkillsPage` Search & Filter Input:** Add a live search `<input>` filtering `skills` by `name` and `description` (with `<HighlightText>` and clear button) in `SkillsPage.svelte`, matching `AgentsPage`, `PluginsPage`, and `McpServersPage` (with **no** hero banner added, preserving the Production Proof Skills spec).
- **`#82` Cron Presets, Timezone Search & Local/UTC Preview (`JobContractPane.svelte`):** Add 1-click cron preset chips (`Hourly`, `Every 6h`, `Weekdays 09:00`, `Daily 00:00`, `Weekly Mon 09:00`), a filterable `<datalist>` / combobox of `Intl.supportedValuesOf('timeZone')` + `UTC`, and a `Show in local time` / `Show in job timezone` toggle on `upcomingRuns`.
- **`#83` Studio `Ctrl+S` / `⌘+S` & Dirty Tab Indicators:** Add a shared `studioSaveShortcut` attachment intercepting `Ctrl+S` / `⌘+S` inside `JobsPage`, `AgentsPage`, `SkillsPage`, `PluginsPage`, and `McpServersPage` to trigger the active editor's Save action when valid/dirty, and show an accessible dirty marker (`●` + `sr-only " (unsaved)"`) on modified tabs/headers.
- **`#84` Live YAML Frontmatter & Hidden-Character Diagnostics:** In `SkillEditor.svelte` and `AgentEditor.svelte`, validate `---` YAML frontmatter (`name` regex, non-empty `description`) live as the owner types and surface a structured `<NoticeBanner>` with line numbers when `hiddenCharactersLabel` detects zero-width or bidirectional control characters, plus a 1-click `Strip hidden characters` button.
- **`#85` Drag-and-Drop Intake Dropzones:** Add drag-over highlight states and drop handlers for `.md` / folder drops on `SkillsPage.svelte`, `.zip` archive drops on `PluginsPage.svelte`, and `.json` config drops on `McpServersPage.svelte`.
- **`#86` Studio Open-Files Tab Strip Polish:** Support middle-click (`auxclick` `button === 1`) tab close, `Close others` context button, `{@attach overflowTooltip}` full-path hover, and left/right scroll buttons when open tabs overflow in `AgentsPage.svelte` and `PluginIde.svelte`.
- **`#87` BYOC Loadout Tool-Budget Meter (`DefaultLoadouts.svelte`):** Render a tabular progress meter (`totalTools / TOOL_WARNING_THRESHOLD`) per role (`Planner`, `Implementer`, `Reviewer`), call out explicitly that loadouts mount read-only on **BYOC runs only** (`/loadout/plugin`, `/loadout/skills`), and show a clear precondition badge on any local-stdio MCP server (`Unavailable: SANDBOX_UNAVAILABLE`).
- **`#88` `SettingsPage` Unsaved Leave Guard & Sticky Save Bar:** Register `shell.guardLeave(() => (runDefaultsDirty || loadoutsSummary?.unsaved) ? 'unsaved Agentic Runs settings' : false)` in `SettingsPage.svelte` and display a sticky bottom action sheet in `AgenticSettingsTab.svelte` when `runDefaultsDirty` is true (`Unsaved default model changes · Reset · Save defaults`)—without adding any new Settings tab.
- **`#89` Local MCP JSON Syntax Diagnostics & Vault Clarity (`McpServersPage.svelte`):** Parse `importJson` locally before server dry-run; on `SyntaxError`, extract line/column offset to point directly at the malformed JSON token, and add clear per-secret badges distinguishing `Stored encrypted in Factory Vault` vs `Kept as plain config value`.
- **`#90` Job Execution Output Search, Copy & Auto-Follow (`JobOutputDrawer.svelte`):** Add a log filter/search input, `<CopyButton>` for execution output, and an `Auto-follow` toggle in `JobOutputDrawer.svelte` and `JobRunEvidence.svelte`.
- **`#92` BYOC Runner Pairing Stepper & Shell/UI Tabs (`RunnersPage.svelte`):** Present pairing as a clear 2-step flow (`Step 1: Pair factory-runner` → `Step 2: Authorize Runner Copilot grant`), provide `POSIX (Linux / macOS)` (`printf '%s\n' '<ticket>' | factory-runner pair --ticket-stdin`), `PowerShell (Windows)` (`'<ticket>' | factory-runner pair --ticket-stdin`), and `Local UI` (`factory-runner ui` + ticket `<CopyButton>`) tabs aligned with ADR 0007 / ADR 0027 (avoiding argv ticket leakage where stdin is chosen and avoiding nonexistent runner container commands), and offer a 1-click `Generate new pairing ticket` button in place when `activePairing.expired` becomes true.
- **`#93` Insights CSV & JSON Export:** Add `Export CSV` and `Export JSON` controls on `InsightsPage.svelte` (exporting the current summary attribution tables) and `InsightsRunsDrawer.svelte` (exporting loaded drill-down run rows, explicitly labeling the export as `Loaded rows (N)` when `nextCursor !== null` so partial pages are never misrepresented as complete totals).
- **`#94` Visible Deferred-Refresh Pill (`InsightsPage.svelte`):** When `deferredRefresh === true`, display a quiet top-bar/filter-bar action pill (`New usage data available · Apply refresh`) that triggers `loader.load()` on click without resetting the owner's active filter unless requested.
- **`#95` Rich Accessible Tooltips on D3 Charts:** Replace static SVG `<title>` elements in `InsightsSankey.svelte`, `InsightsTimeline.svelte`, `InsightsDistribution.svelte`, and `OverviewPage`'s `CreditsChart.svelte` with `{@attach tooltip}` cards triggered on both pointer hover and keyboard focus (`tabindex="0"` / SVG roving focus), showing exact AI credits, USD estimate, session/run counts, measurement completeness, and `Click or press Enter to drill down`.
- **`#96` URL-Synced & Searchable `InformationPage.svelte`:** Sync `selectedRecord` and `short` mode to URL query params (`?record=...&short=1`), add an instant filter input across architecture/runtime records, and add `<CopyButton>` deep-link anchors on report sections so tooltips and Settings can link straight to exact runtime explanations.

---

## 7. Decisions Made & What Is Left to the Builder

### Owner Decisions (Locked)
- All **100 QoL updates** (`#1–#100`) are in scope and approved conceptually.
- **Approach 1 (Layered Foundation-First Program across 6 dependency-ordered waves on `svelte5-frontend-qol-updates`)** is the selected execution model.

### Architect / Spec Calls (Explicit Defaults)
- **Zero new npm packages:** All tooltips, popovers, dialogs, lightboxes, diff parsers, and highlighters use native platform APIs (`<dialog>`, Popover API, CSS `@starting-style` / `text-wrap`) + Svelte `5.58.0` (`<svelte:boundary>`, `{@attach}`).
- **Zero extra background polling endpoints:** Cross-scope attention (`#8`), background tab badge (`#9`), Command Palette run search (`#44`), `ScopePicker` counts (`#45`), and "Next decision" triage (`#51`) reuse the existing `/api/runs?range=7d` poll in `shell-pulse.svelte.ts`.
- **Non-amber callouts & highlights:** Search `<mark>` uses `--selection` violet; GFM `> [!WARNING]` uses `--slate-fill` and `> [!CAUTION]` uses `--red-fill`; `.pr-warn` in `RunPlanTab.svelte` moves from `--amber-ink` to `--muted`.
- **In-memory drafts vs `localStorage` chrome preferences & URL/Storage hygiene:** Draft text (`#68`), scroll offsets (`#97`), and selected file/doc state (`#61`) live strictly in-memory in `shell.drafts`; UI chrome toggles (`#30`, `#41`, `#50`, `#63`, `#99`) use `preferences.svelte.ts`; free-text queries and repository file paths never enter `location.search`, `history.state`, `localStorage`, or `sessionStorage` (preserving `threat-model.md` B1 and `AppShell.e2e.test.ts`).
- **Schema-exact frontend sorting & runner CLI parity:** Queue sorting (`#75`) uses existing `IssueRowSchema` (`createdAt`, `run`, `title`) and `PullRequestRowSchema` + `ControlRoomRun` fields without backend schema changes; runner pairing tabs (`#92`) offer `POSIX (--ticket-stdin)`, `PowerShell (--ticket-stdin)`, and `Local UI (factory-runner ui)` per ADR 0007 / ADR 0027; session-expiry rescue (`#7`) protects in-flight editor writes with copy/new-tab sign-in while preserving confirmed `401` buffer retirement.

### Left to the Builder
- Exact internal sub-component decomposition inside slices when keeping files comfortably below the 1,000-line ceiling (recommended target: `< 750` lines per `.svelte` file).
- Exact SVG path coordinates for small inline icons (`copy`, `check`, `expand`, `rail-collapse`, `pin`) added to `src/web/shell/ui/icons.ts` matching the existing `1.5px` stroke line-icon family.
- Exact test grouping across colocated `*.test.ts` files, provided every wave passes `npm run check`, `npm test` (`architecture-rules.test.ts` included), `npm exec -- vitest run --config vitest.ui.config.ts`, `.containerignore` verification, and preserves the `>= 95%` UI coverage gate.
