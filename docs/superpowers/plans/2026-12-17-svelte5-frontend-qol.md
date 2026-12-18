# Svelte 5 Portal QoL Overhaul Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement all 100 approved Quality-of-Life UI/UX updates across `src/web/` in 6 dependency-ordered waves while preserving Production Proof design rules, zero new dependencies, `<= 1,000` lines per implementation file, and `>= 95%` server and UI test coverage.

**Architecture:** Build a zero-dependency Svelte 5 (`5.58.0`) shared shell primitive layer first (`ToastHost` unification, `<NoticeBanner>`, singleton Popover-API `<TooltipHost>` / `{@attach tooltip}` / `{@attach overflowTooltip}`, `<DialogShell>`, async `<ConfirmDialog>`, `<CopyButton>`, `<MiddleTruncate>`, `<ErrorBoundary>`, `shell-pulse.svelte.ts`, and `preferences.svelte.ts`), keeping `src/web/shell/**` strictly free of `src/web/slices/**` imports. Roll those primitives and typography/Markdown upgrades across `Overview`, `Runs`, `RunDetail`, `Issues`, `PullRequests`, `Jobs`, customization stores (`Agents`, `Skills`, `Plugins`, `MCP Servers`, `Loadouts`), `Settings`, `Runners`, `Insights`, and `Information`, decomposing 750–883 LOC files into focused sub-components so every file stays comfortably below `1,000` lines.

**Tech Stack:** Node `24.22.3`, npm `12.2.3`, TypeScript `7.0.2` with the TypeScript 6 API for tooling (`strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`), Svelte `5.58.0` runes (`<svelte:boundary>`, `{@attach}`), `marked` `18.2.1`, `dompurify` `3.4.18`, `mermaid` `11.17.2`, `d3-*`, Vite `8.3.8`, Vitest `5.1.1` (`@vitest/browser-playwright` Chromium), Playwright `1.65.1`.

**Spec:** [docs/superpowers/specs/2026-12-17-svelte5-frontend-qol-design.md](../specs/2026-12-17-svelte5-frontend-qol-design.md)

## Global Constraints

- Pin Node `24.22.3` and npm `12.2.3`; add zero runtime or dev dependencies (`package.json` and `package-lock.json` unchanged).
- Honor **The Question-Only Amber Rule**: `--amber-fill`, `--amber-ink`, and `--amber-mark` are reserved exclusively for `Needs your decision`. Search `<mark>` highlights use `--selection` / `--action-hover`; GFM `> [!WARNING]` uses `--slate-fill` and `> [!CAUTION]` uses `--red-fill`; `.pr-warn` in `RunPlanTab.svelte` uses `--muted`.
- Honor **The Flat Records Rule** (no ambient shadows on record rows; no card grids for queues), **The Visible Consequence Rule** (explicit consequence copy + solid `--danger` fill reserved for destructive confirmation), and **The Figures Stay Aligned Rule** (`font-variant-numeric: tabular-nums` on comparable numbers; `--mono` reserved for provenance, SHAs, paths, and identifiers).
- Keep every non-test, non-SQL implementation file under `src/` at **`<= 1,000` lines** (`src/web/portal.css` is exempt). Add zero `index.ts` barrel files. Keep `src/web/shell/**` (except `AppShell.svelte` and `AppShell.test.ts`) free of `src/web/slices/**` value imports (`import type` from `src/shared/slices/**` is permitted).
- Preserve URL and browser-storage hygiene (`threat-model.md` B1 and `AppShell.e2e.test.ts`): never store repository file paths, free-text search queries (`q`), or editable drafts in `location.search`, `history.state`, `localStorage`, or `sessionStorage`. Editable drafts, scroll offsets, and selected file/doc state live strictly in-memory inside `shell.drafts`; only UI chrome toggles live in `preferences.svelte.ts`.
- Do not add a Settings "Preferences" tab (keep `Connections`, `Agentic Runs`, `Managed Runtimes`), do not add a decorative hero banner on `SkillsPage`, and preserve default `'compact'` queue geometry (18 rows at `1080 × 720`, 24 rows at `1440 × 900`) with zero horizontal page scroll across `[1440, 1080, 616, 390, 320]` CSS px.
- Update `.containerignore` in every task that creates or deletes files/directories under `src/web/` (`!dir/` + `dir/**` before `!dir/file` entries; remove deleted files).
- Add concise JSDoc (`/** ... */`) on exported TypeScript functions, interfaces, and constants.
- Keep `npm run check`, `npx vitest run src/server/core/architecture-rules.test.ts src/server/core/persistence/open.image.test.ts`, and `npx vitest run --config vitest.ui.config.ts` green in every task, and maintain `>= 95%` lines, statements, functions, and branches coverage.
- End every commit message with `Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>`.

## Review Focus

1. **`Escape` pressed while a tooltip or `<PopoverCard>` is visible inside an open `<dialog>` (`CustomRunDialog`, `IssueEditDialog`, `CommandPalette`):** Pressing `Escape` MUST dismiss the active tooltip/popover first and stop propagation (`event.preventDefault(); event.stopPropagation()`) so the underlying modal `<dialog>` does not close and discard user input (pinned in Task 3).
2. **Browser `Back` (`popstate`) cancelled in async `<ConfirmDialog>` followed by a second `Back` or forward click:** Rolling back `history.go(distance)` while `<ConfirmDialog>` awaits MUST reset `restoring` cleanly on cancel without re-opening the dialog in a loop, and confirming `Discard changes` MUST navigate to the target entry without writing repo content into `history.state`, `localStorage`, or `sessionStorage` (pinned in Task 2 and Task 4).
3. **Untrusted XSS payloads or regex metacharacters in enhanced Markdown (`markdown.ts`) and `<HighlightText>` (`#32–#36`, `#80`):** Fenced code blocks containing `</script>`, GFM callouts (`> [!WARNING]`) containing `<img src=x onerror=alert(1)>` or `javascript:` links, and unbalanced regex tokens (`[unclosed`, `\`, `(a+)+`) typed into queue search boxes MUST render safely as inert text without script execution or `SyntaxError` exceptions (pinned in Task 6 and Task 12).
4. **Unified diff lines starting with `+---` / `----` inside hunks vs file headers, and `@@ -0,0 +1,N @@` added/deleted file hunks (`#62`):** `parseDiffLines` in `src/web/slices/runs/diff-lines.ts` MUST classify `--- ` / `+++ ` as neutral file headers only outside hunks (or before the first `@@` hunk), so an added code line `+---divider` inside a hunk highlights green with an incremented `newLine` number and `0,0` hunks never display line `0` (pinned in Task 9).
5. **1,000-line ceiling or `95%` UI branch coverage regression on near-limit `.svelte` files (`DefaultLoadouts.svelte` [883], `McpServersPage.svelte` [878], `PluginsPage.svelte` [828], `AgentsPage.svelte` [790], `JobContractPane.svelte` [788], `AppShell.svelte` [759]):** New UI capabilities on these surfaces MUST extract dedicated sub-components/helpers and delete retired `Toast.svelte`/`toast.ts` cleanly so `architecture-rules.test.ts` and `npm run coverage` stay above `95%` on all four metrics (pinned in Tasks 2, 4, 13, 14, and 15).

---

## Delivery Waves & File Structure

| Wave | Tasks | QoL Items | New / Extracted Focused Modules |
|---|---|---|---|
| **Wave 1** | Tasks 1–4 | `#1–#24`, `#40`, `#91`, `#100` | `shell/ui/{clipboard.ts,CopyButton.svelte,MiddleTruncate.svelte,NoticeBanner.svelte,CrossScopeNotice.svelte,ErrorBoundary.svelte,tooltip.svelte.ts,TooltipHost.svelte,PopoverCard.svelte,glossary-terms.ts,GlossaryTerm.svelte}`, `shell/feedback/{DialogShell.svelte,confirm.svelte.ts,ConfirmDialog.svelte}`, `shell/shell-pulse.svelte.ts`, `shell/layout/ShellBanners.svelte` (retires `shell/feedback/{Toast.svelte,toast.ts,toast.test.ts}`) |
| **Wave 2** | Tasks 5–7 | `#25`, `#31–#39`, `#41–#50`, `#97–#99` | `shell/ui/{DocumentOutline.svelte,ImageLightbox.svelte,HighlightText.svelte}` |
| **Wave 3** | Task 8 | `#19`, `#51–#60` | `slices/overview/{TriageStepperBar.svelte,OnboardingChecklist.svelte}`, `slices/runs/stable-snapshot.svelte.ts` |
| **Wave 4** | Tasks 9–10 | `#27`, `#29–#30`, `#61–#70` | `slices/runs/{diff-lines.ts,diff-lines.test.ts}`, `slices/runs/components/PlanRevisionDiff.svelte` |
| **Wave 5** | Tasks 11–12 | `#28`, `#71–#80` | `slices/issues/{markdown-shortcuts.ts,markdown-shortcuts.test.ts}`, `slices/issues/components/AiDraftDiffPanel.svelte` |
| **Wave 6** | Tasks 13–15 | `#26`, `#81–#90`, `#92–#96` | `slices/jobs/components/CronSchedulePresets.svelte`, `slices/loadouts/LoadoutBudgetBar.svelte`, `slices/mcp-servers/json-diagnostics.ts`, `slices/runners/RunnerPairingPanel.svelte`, `slices/insights/export-data.ts` |

Use these commands during task verification:
- UI targeted test: `npx vitest run --config vitest.ui.config.ts <test-files...>`
- Architecture & container allowlist check: `npx vitest run src/server/core/architecture-rules.test.ts src/server/core/persistence/open.image.test.ts`
- Type & Svelte diagnostics: `npm run check`

---

### Task 1: Foundational UI Primitives — Clipboard, MiddleTruncate, NoticeBanner, CrossScopeNotice, ErrorBoundary & Reactive Freshness (`#6`, `#8`, `#10`, `#40`, `#91`, `#100`)

**Files:**
- Create: `src/web/shell/ui/clipboard.ts`, `src/web/shell/ui/CopyButton.svelte`, `src/web/shell/ui/CopyButton.test.ts`
- Create: `src/web/shell/ui/MiddleTruncate.svelte`, `src/web/shell/ui/NoticeBanner.svelte`, `src/web/shell/ui/CrossScopeNotice.svelte`, `src/web/shell/ui/ErrorBoundary.svelte`, `src/web/shell/ui/primitives.test.ts`
- Modify: `src/web/shell/ui/icons.ts`, `src/web/shell/constants.ts`, `src/web/shell/layout/Freshness.svelte`, `src/web/shell/layout/Freshness.test.ts` (or create if absent alongside `freshness.test.ts`), `.containerignore`

**Interfaces:**
- Produces:
  - `src/web/shell/ui/clipboard.ts`: `copyText(text: string): Promise<boolean>` (writes via `navigator.clipboard?.writeText`, returns `false` on missing/rejected clipboard without unhandled rejection).
  - `src/web/shell/ui/CopyButton.svelte`: props `{ text: string | (() => string); label?: string; copiedLabel?: string; ariaLabel?: string; quiet?: boolean; onError?: () => void }`; swaps to `"Copied"` + `icons.check` for `COPY_FEEDBACK_MS` (`1600`) with `aria-live="polite"`.
  - `src/web/shell/ui/MiddleTruncate.svelte`: props `{ text: string; maxChars?: number; mono?: boolean }` (`head…tail` preserving trailing segment such as filename or branch leaf, `data-full-text={text}`).
  - `src/web/shell/ui/NoticeBanner.svelte`: props `{ variant?: 'neutral' | 'status' | 'alert' | 'decision'; title?: string; message?: string; details?: string; actionLabel?: string; onAction?: () => void; onDismiss?: () => void; children?: Snippet }`.
  - `src/web/shell/ui/CrossScopeNotice.svelte`: props `{ count: number; hasDecision: boolean; onShowAll: () => void }` (renders nothing when `count <= 0`; uses `variant={hasDecision ? 'decision' : 'neutral'}` with `"1 run needs your decision in another repository."` / `"${count} runs need you in other repositories."` + `"Show all repositories"` button).
  - `src/web/shell/ui/ErrorBoundary.svelte`: props `{ label?: string; children: Snippet }`, wrapping `<svelte:boundary onerror={handleError}>` with `.sheet.state-panel` fallback and `"Reload view"` button calling `reset()`.
  - `Freshness.svelte`: reads `clock.now` from `../ui/clock.svelte.js` instead of `Date.now()`.

- [ ] **Step 1: Write failing Chromium tests in `CopyButton.test.ts`, `primitives.test.ts`, and `freshness.test.ts`**

Assert: (1) `CopyButton` copies text, announces `"Copied"`, resets after `1600ms`, and calls `onError` without throwing when `navigator.clipboard.writeText` rejects; (2) `MiddleTruncate` keeps short strings intact and formats `'src/server/slices/runs/runtimes/byoc/watch.ts'` with `'…'` preserving `'watch.ts'`; (3) `NoticeBanner` maps `status -> role="status"`, `alert -> role="alert"`, `decision` to `--amber-fill` only, expands `details`, and fires `onAction`/`onDismiss`; (4) `CrossScopeNotice` hides at `0` and calls `onShowAll`; (5) `ErrorBoundary` catches a throwing child component, renders `"Reload view"`, and recovers once the throw clears; (6) `Freshness.svelte` updates displayed relative time when `clock` advances without prop re-assignment.

- [ ] **Step 2: Run UI tests to verify failure**

Run: `npx vitest run --config vitest.ui.config.ts src/web/shell/ui/CopyButton.test.ts src/web/shell/ui/primitives.test.ts src/web/shell/layout/freshness.test.ts`
Expected: FAIL (missing modules).

- [ ] **Step 3: Implement Task 1 modules, `icons.ts` (`copy`, `external`, `collapse`, `expand`), reactive `Freshness.svelte`, and `.containerignore` entries**

Keep every module concise with JSDoc and register all new files in `.containerignore`.

- [ ] **Step 4: Run verification**

Run: `npx vitest run --config vitest.ui.config.ts src/web/shell/ui/CopyButton.test.ts src/web/shell/ui/primitives.test.ts src/web/shell/layout/freshness.test.ts && npx vitest run src/server/core/architecture-rules.test.ts src/server/core/persistence/open.image.test.ts && npm run check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add .containerignore src/web/shell/constants.ts src/web/shell/ui/ src/web/shell/layout/Freshness.svelte src/web/shell/layout/freshness.test.ts
git commit -m "feat(web): add CopyButton, NoticeBanner, MiddleTruncate, ErrorBoundary, and reactive Freshness" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 2: Unified ToastHost, DialogShell & Async ConfirmDialog (`#1–#3`, `#21–#24`)

**Files:**
- Modify: `src/web/shell/feedback/toasts.svelte.ts`, `src/web/shell/feedback/ToastHost.svelte`, `src/web/shell/feedback/ToastHost.test.ts`, `src/web/portal.css`
- Create: `src/web/shell/feedback/DialogShell.svelte`, `src/web/shell/feedback/confirm.svelte.ts`, `src/web/shell/feedback/ConfirmDialog.svelte`, `src/web/shell/feedback/ConfirmDialog.test.ts`
- Modify: `src/web/shell/routing/navigation.svelte.ts`, `src/web/shell/routing/navigation.test.ts`, `src/web/shell/context.ts`
- Delete: `src/web/shell/feedback/Toast.svelte`, `src/web/shell/feedback/toast.ts`, `src/web/shell/feedback/toast.test.ts` (move `ToastKind` / `ToastNotification` types into `toasts.svelte.ts` so `ShellPorts.notifyToast` stays 100% compatible)
- Modify: `.containerignore`

**Interfaces:**
- Consumes: `src/web/portal.css` tokens.
- Produces:
  - `toasts.svelte.ts`:
    - `export type ToastTone = 'success' | 'info' | 'action' | 'error';`
    - `export type ToastKind = 'success' | 'error';`
    - `export interface ToastNotification { kind: ToastKind; message: string; }`
    - `export interface ToastAction { readonly label: string; readonly onAction: () => void; }`
    - `export interface ToastInput { readonly tone?: ToastTone; readonly message: string; readonly activate?: () => void; readonly action?: ToastAction; readonly durationMs?: number; }`
    - `ToastEntry`: `{ id: number; tone: ToastTone; message: string; repeatCount: number; durationMs: number; paused: boolean; activate?: () => void; action?: ToastAction }`
    - `ToastQueue`: adds `push(input: ToastInput): number` while keeping `show(message, activate?)` (`tone: 'success'`). Coalesces consecutive identical `(tone, message)` entries by incrementing `repeatCount` and resetting remaining timer; pauses/resumes remaining duration accurately on pointer/focus.
  - `DialogShell.svelte`: props `{ open = $bindable(false), title, subtitle?, width?: string, busy?: boolean, closeLabel?: string, onClose?: () => void, headerActions?: Snippet, footer?: Snippet, children: Snippet }`; blocks Escape/`cancel` and backdrop click while `busy === true`; restores previous focus on close.
  - `confirm.svelte.ts` + `ConfirmDialog.svelte`:
    - `export interface ConfirmRequest { title: string; message: string; detail?: string; confirmLabel?: string; cancelLabel?: string; tone?: 'danger' | 'neutral'; }`
    - `createConfirmController()`: `{ readonly active: ConfirmRequest | null; ask(req: ConfirmRequest): Promise<boolean>; resolve(accepted: boolean): void; dispose(): void }`
  - `context.ts` & `navigation.svelte.ts`:
    - `createDrafts()` adds `hasAny(): boolean`.
    - `guardLeave(unsafe: () => boolean | string): () => void`
    - `createNavigation(confirmDiscard?: (reasons: readonly string[]) => Promise<boolean>)`: keeps synchronous `beforeunload`; `confirmLeave()` returns `boolean | Promise<boolean>` (synchronous `true` when no guard is dirty so unguarded navigation stays synchronous; awaits `confirmDiscard` when dirty, including rolling back `popstate` via `history.go(distance)` cleanly on cancel without re-triggering a prompt loop, and replaying traversal on confirm).
    - `ShellPorts`: adds `pushToast?(input: ToastInput): number` and `confirm?(req: ConfirmRequest): Promise<boolean>`.

- [ ] **Step 1: Write failing tests in `ToastHost.test.ts`, `ConfirmDialog.test.ts`, and `navigation.test.ts`**

Test: (1) `ToastHost` renders `success`/`info`/`action`/`error` (`role="alert"` on `error`, `role="status"` otherwise, never amber), coalesces consecutive identical messages with `×2`, runs `action.onAction` (e.g., Undo) and dismisses, and pauses timer on hover/focus; (2) `DialogShell` ignores backdrop/Escape while `busy={true}` and restores trigger focus on close; (3) `ConfirmDialog` resolves `ask(...)` to `false` on Cancel/Escape and `true` on solid `--danger` Confirm; (4) **Review Focus #2:** cancelling `popstate` in async `confirmDiscard` restores the original URL, resets `restoring` so a second `Back` prompts cleanly, and confirming `Discard changes` navigates without writing repository text to `history.state`, `localStorage`, or `sessionStorage`.

- [ ] **Step 2: Run UI tests to verify failure**

Run: `npx vitest run --config vitest.ui.config.ts src/web/shell/feedback/ToastHost.test.ts src/web/shell/feedback/ConfirmDialog.test.ts src/web/shell/routing/navigation.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `toasts.svelte.ts`, `ToastHost.svelte`, `DialogShell.svelte`, `confirm.svelte.ts`, `ConfirmDialog.svelte`, `portal.css` (`@starting-style` + `.danger-solid`), `context.ts`, `navigation.svelte.ts`, delete `Toast.svelte`/`toast.ts`/`toast.test.ts`, and update `AppShell.svelte` + `.containerignore`**

Migrate `ShortcutsDialog.svelte` onto `DialogShell.svelte` and wire `ToastHost` + `ConfirmDialog` in `AppShell.svelte` so the codebase compiles cleanly once `Toast.svelte` is removed.

- [ ] **Step 4: Run verification**

Run: `npx vitest run --config vitest.ui.config.ts src/web/shell/feedback/ src/web/shell/routing/navigation.test.ts src/web/shell/AppShell.test.ts && npx vitest run src/server/core/architecture-rules.test.ts src/server/core/persistence/open.image.test.ts && npm run check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add .containerignore src/web/portal.css src/web/shell/
git commit -m "feat(web): unify ToastHost and add DialogShell with async ConfirmDialog" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 3: Singleton Popover Tooltip, Rich PopoverCard, Dual-Timezone `When`, Precondition/Status/Glossary Micro-Help & Clamped Menus (`#11–#18`, `#20`)

**Files:**
- Create: `src/web/shell/ui/tooltip.svelte.ts`, `src/web/shell/ui/TooltipHost.svelte`, `src/web/shell/ui/PopoverCard.svelte`, `src/web/shell/ui/glossary-terms.ts`, `src/web/shell/ui/GlossaryTerm.svelte`, `src/web/shell/ui/TooltipHost.test.ts`
- Modify: `src/web/shell/ui/When.svelte`, `src/web/shell/ui/when.ts`, `src/web/shell/ui/when.test.ts`, `src/web/shell/ui/StatusChip.svelte`, `src/web/shell/ui/StatusChip.test.ts`, `src/web/shell/ui/status-families.ts`, `src/web/shell/layout/Rail.svelte`, `src/web/shell/layout/RailCredits.svelte`, `src/web/shell/layout/ScopePicker.svelte`, `src/web/shell/layout/AccountMenu.svelte`, `src/web/shell/ui/FileTree.svelte`, `.containerignore`

**Interfaces:**
- Consumes: `CopyButton.svelte` (Task 1), `clock.svelte.ts`.
- Produces:
  - `tooltip.svelte.ts` + `TooltipHost.svelte` (mounted once in `AppShell.svelte`):
    - `export type TooltipInput = string | null | undefined | { readonly text: string; readonly detail?: string; readonly placement?: 'top' | 'bottom' | 'right' };`
    - `export function tooltip(getInput: TooltipInput | (() => TooltipInput)): Attachment<HTMLElement | SVGElement>` (`180ms` pointer delay, `400ms` warm-handoff window, `0ms` `:focus-visible` display, `8px` viewport collision clamping, `Escape` dismissal consuming event before parent `<dialog>`).
    - `export function overflowTooltip(getText?: () => string): Attachment<HTMLElement>` (shows tooltip only when `node.scrollWidth > node.clientWidth`).
    - `export function disabledReason(getReason: () => string | null | undefined): Attachment<HTMLElement>` (sets `aria-disabled="true"` when non-empty, intercepts `click`/`keydown` Enter/Space, and attaches `tooltip(getReason)` so keyboard users can focus disabled controls and read why).
  - `PopoverCard.svelte`: interactive click/focus disclosure popover (`popover="auto"` where supported + clamped positioning) for `Rail` build provenance (`#15`), top-bar & `RailCredits` breakdown (`#17`), and `<GlossaryTerm>` (`#16`).
  - `glossary-terms.ts` + `GlossaryTerm.svelte`: curated definitions from `GLOSSARY.md` (`artifact_branch`, `branch_drift`, `ownership_epoch`, `reviewed_head`, `loadout`, `slot_claim`, `lease`).
  - `when.ts` / `When.svelte`: `formatDualTimestamp(iso: string): { local: string; utc: string }`; attaches `tooltip` showing both local time (with short timezone) and exact UTC, plus optional `copyable?: boolean`.
  - `StatusChip.svelte`: optional `explain?: string | boolean` prop attaching status-family actor guidance (`Needs your decision — waiting on your reply`, `Needs your action — explicit step required`, `Waiting — waiting on external checks or agent`, etc.).

- [ ] **Step 1: Write failing tests in `TooltipHost.test.ts`, `when.test.ts`, and `StatusChip.test.ts`**

Assert: (1) `tooltip` attachment shows after `180ms` hover and immediately on keyboard focus, clamps inside narrow viewports, and **Review Focus #1:** pressing `Escape` while a tooltip or `PopoverCard` is open inside an open `<dialog>` dismisses only the tooltip/popover while `dialog.open` stays `true`; (2) `overflowTooltip` suppresses tooltip when `scrollWidth <= clientWidth` and shows when overflowing; (3) `disabledReason` keeps a button focusable with `aria-disabled="true"`, blocks `onclick`, and shows the precondition text on focus; (4) `When.svelte` tooltip includes both local and UTC lines; (5) `GlossaryTerm` and `Rail` build provenance popover expose full commit SHA copy and `target="_blank" rel="noopener noreferrer"` external links.

- [ ] **Step 2: Run UI tests to verify failure**

Run: `npx vitest run --config vitest.ui.config.ts src/web/shell/ui/TooltipHost.test.ts src/web/shell/ui/when.test.ts src/web/shell/ui/StatusChip.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `tooltip.svelte.ts`, `TooltipHost.svelte`, `PopoverCard.svelte`, `glossary-terms.ts`, `GlossaryTerm.svelte`, and upgrade `When`, `StatusChip`, `Rail`, `RailCredits`, `ScopePicker`, `AccountMenu`, `FileTree`, and `.containerignore`**

Clamp `ScopePicker` and `AccountMenu` panels within viewport bounds (`#20`) and apply `overflowTooltip` to `Rail` nav labels, `ScopePicker` trigger label, and `FileTree` entries (`#18`).

- [ ] **Step 4: Run verification**

Run: `npx vitest run --config vitest.ui.config.ts src/web/shell/ui/ src/web/shell/layout/ && npx vitest run src/server/core/architecture-rules.test.ts src/server/core/persistence/open.image.test.ts && npm run check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add .containerignore src/web/shell/ui/ src/web/shell/layout/
git commit -m "feat(web): add singleton Popover Tooltip, PopoverCard, GlossaryTerm, and dual-timezone When" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 4: Shell Pulse Monitor, Connectivity/Build/Auth-Rescue Banners, Background Tab Badge & `window.confirm` Elimination (`#4`, `#5`, `#7`, `#9`, `#21`)

**Files:**
- Create: `src/web/shell/shell-pulse.svelte.ts`, `src/web/shell/shell-pulse.test.ts`, `src/web/shell/layout/ShellBanners.svelte`
- Modify: `src/web/shell/AppShell.svelte`, `src/web/shell/AppShell.test.ts`, `src/web/shell/context.ts`, `src/web/slices/jobs/JobsPage.svelte`, `src/web/slices/skills/SkillsPage.svelte`, `src/web/slices/mcp-servers/McpServerDetail.svelte`, `src/web/slices/mcp-servers/McpServersPage.svelte`, `.containerignore`

**Interfaces:**
- Consumes: `NoticeBanner.svelte`, `CopyButton.svelte`, `ErrorBoundary.svelte`, `TooltipHost.svelte`, `ConfirmDialog.svelte` (Tasks 1–3).
- Produces:
  - `src/web/shell/shell-pulse.svelte.ts` (uses `import type { ControlRoomRunDto, RunsOverviewDto } from '../../shared/slices/runs/schemas.js'`):
    - `RepoPulseCount`: `{ readonly inFlight: number; readonly needsYou: number; readonly hasDecision: boolean }`
    - `PulseRunItem`: `{ readonly runId: string; readonly repoId: string; readonly repoName: string; readonly workItemKey: string; readonly title: string; readonly state: string; readonly href: string; readonly decisionLabel: string | null }`
    - `ShellPulse`: `{ readonly repoCounts: ReadonlyMap<string, RepoPulseCount>; readonly needsYouQueue: readonly PulseRunItem[]; readonly activeRuns: readonly PulseRunItem[]; readonly offline: boolean; readonly serverUnreachable: boolean; readonly buildUpdateAvailable: boolean; readonly authRescue: { unsavedText?: string } | null; otherScopeNeedsYou(scope: string | null): { count: number; hasDecision: boolean }; recordOverview(overview: Partial<RunsOverviewDto>): void; recordInitialBuild(revision: string | null): void; checkBuildNow(signal: AbortSignal): Promise<void>; reportNetworkFailure(): void; reportNetworkRecovery(): void; reportAuthWriteBlocked(unsavedText?: string): void; dismissAuthRescue(): void; dispose(): void }`
  - `AppShell.svelte`: drops below ~600 lines by delegating summary pulse, offline/healthz/build checks, `<ShellBanners>`, `<TooltipHost />`, `<ErrorBoundary>` route wrapper, and hidden-tab `(N) <Title>` + data-URI favicon badge (`#9`).
  - Replaces every remaining `window.confirm(...)` in `JobsPage.svelte`, `SkillsPage.svelte`, and `McpServerDetail.svelte` with `await shell.confirm(...)` (`#21`).

- [ ] **Step 1: Write failing tests in `shell-pulse.test.ts` and `AppShell.test.ts`**

Test: (1) `shell-pulse` computes `repoCounts`, `needsYouQueue`, and `otherScopeNeedsYou('r1')` from `RunsOverviewDto`, toggles `offline` on `window` `offline`/`online` events, flags `buildUpdateAvailable` only when a subsequent `/api/build` returns a different non-null `revision`, and surfaces `authRescue` with copyable text without weakening confirmed-`401` `retireDrafts()` on `/api/connections`; (2) `AppShell` prefixes `document.title` with `(N) ` when `document.hidden` and `needsYouHasDecision` is true, restoring on visibility/clear; (3) zero `window.confirm` calls remain anywhere in `src/web/` (verified via test/grep); **Review Focus #5:** `AppShell.svelte` line count is `< 700`.

- [ ] **Step 2: Run UI tests to verify failure**

Run: `npx vitest run --config vitest.ui.config.ts src/web/shell/shell-pulse.test.ts src/web/shell/AppShell.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `shell-pulse.svelte.ts`, `ShellBanners.svelte`, wire `AppShell.svelte`, migrate `JobsPage` / `SkillsPage` / `McpServerDetail` off `window.confirm`, and update `.containerignore`**

Ensure `McpServersPage.svelte` awaits `inspector.allowClose()` (`Promise<boolean> | boolean`) cleanly when switching to Create/Import.

- [ ] **Step 4: Run full Wave 1 verification**

Run: `npx vitest run --config vitest.ui.config.ts src/web/shell/ src/web/slices/jobs/JobsPage.test.ts src/web/slices/skills/ src/web/slices/mcp-servers/McpServersPage.test.ts && npx vitest run src/server/core/architecture-rules.test.ts src/server/core/persistence/open.image.test.ts && npm run check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add .containerignore src/web/shell/ src/web/slices/jobs/JobsPage.svelte src/web/slices/skills/SkillsPage.svelte src/web/slices/mcp-servers/
git commit -m "feat(web): add ShellPulse, connectivity/build/auth banners, and replace window.confirm" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 5: Global Typography (`text-wrap`, Tabular Numerals, Reduced Motion, Density) & Expanded Preferences Store (`#31`, `#39`, `#98`, `#99`)

**Files:**
- Modify: `src/web/shell/ui/preferences.svelte.ts`, `src/web/shell/ui/preferences.test.ts`, `src/web/shell/constants.ts`, `src/web/portal.css`, `src/web/slices/information/InformationPage.svelte`, `src/web/theme.test.ts`

**Interfaces:**
- Produces in `src/web/shell/ui/preferences.svelte.ts`:
  - `export type ListDensity = 'compact' | 'comfortable';`
  - `export type MergeMethodPref = 'squash' | 'merge' | 'rebase';`
  - `export interface RunFilesPrefs { readonly diff: boolean; readonly wrap: boolean; readonly numbers: boolean; readonly flat: boolean; }`
  - `createPreferences(storage?: Storage)` & singleton `preferences`:
    - `railCollapsed: boolean` + `setRailCollapsed(next: boolean): void`
    - `listDensity: ListDensity` + `setListDensity(next: ListDensity): void` (default `'compact'`)
    - `getPaneSize(key: string, fallback: number, min: number, max: number): number` + `setPaneSize(key: string, px: number): void` + `resetPaneSize(key: string): void`
    - `runFiles: RunFilesPrefs` + `setRunFiles(patch: Partial<RunFilesPrefs>): void` (default `{ diff: true, wrap: false, numbers: true, flat: false }`)
    - `getMergeMethod(repoId: string | null): MergeMethodPref` + `setMergeMethod(repoId: string | null, method: MergeMethodPref): void` (default `'squash'`)

- [ ] **Step 1: Write failing tests in `preferences.test.ts` and `theme.test.ts`**

Test: (1) `createPreferences` persists/validates `railCollapsed`, `listDensity`, clamped `paneSizes`, `runFiles`, and per-repo `mergeMethod`, falling back safely on corrupt JSON or throwing `Storage`; (2) `portal.css` defines `text-wrap: balance` on headings, `text-wrap: pretty` on prose/notices, `tabular-nums` on `.badge`/`.chip`, `[data-density='comfortable']` row spacing without altering default `'compact'`, and `@media (prefers-reduced-motion: reduce)` covering `.row-toggle .disclosure` and `InformationPage` `.chain-step`/`.chain-index`.

- [ ] **Step 2: Run UI tests to verify failure**

Run: `npx vitest run --config vitest.ui.config.ts src/web/shell/ui/preferences.test.ts src/web/theme.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement expanded `preferences.svelte.ts` and update `portal.css` & `InformationPage.svelte`**

Keep existing `shortcuts` / `createShortcuts` exports intact so all existing imports remain untouched.

- [ ] **Step 4: Run verification**

Run: `npx vitest run --config vitest.ui.config.ts src/web/shell/ui/preferences.test.ts src/web/theme.test.ts && npm run check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/web/portal.css src/web/theme.test.ts src/web/shell/constants.ts src/web/shell/ui/preferences.svelte.ts src/web/shell/ui/preferences.test.ts src/web/slices/information/InformationPage.svelte
git commit -m "feat(web): add UI layout preferences, text-wrap rules, tabular numerals, and reduced-motion polish" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 6: Markdown Code Bars, Safe External Links, Non-Amber GFM Callouts, Task Lists, Sticky Tables, DocumentOutline, ImageLightbox & Mermaid Fullscreen/Pan/SVG (`#25`, `#32–#38`, `#80` primitive)

**Files:**
- Modify: `src/web/shell/ui/markdown.ts`, `src/web/shell/ui/markdown.test.ts`, `src/web/shell/ui/MarkdownPreview.svelte`, `src/web/shell/ui/MarkdownPreview.test.ts`, `src/web/shell/ui/MermaidDiagram.svelte`
- Create: `src/web/shell/ui/DocumentOutline.svelte`, `src/web/shell/ui/ImageLightbox.svelte`, `src/web/shell/ui/HighlightText.svelte`, `src/web/shell/ui/HighlightText.test.ts`
- Modify: `src/web/slices/issues/components/AttachmentStrip.svelte`, `src/web/slices/runs/components/RunPlanTab.svelte`, `src/web/slices/skills/SkillDetail.svelte`, `.containerignore`

**Interfaces:**
- Consumes: `CopyButton.svelte`, `DialogShell.svelte`, `ErrorBoundary.svelte`, `keyboardScroll`.
- Produces:
  - `markdown.ts`:
    - `MarkdownSegment`: `{ kind: 'html'; html: string } | { kind: 'code'; lang: string; code: string; lineCount: number } | { kind: 'mermaid'; source: string }`
    - `MarkdownHeading`: `{ readonly id: string; readonly level: 1 | 2 | 3; readonly text: string }`
    - `extractMarkdownHeadings(markdown: string): MarkdownHeading[]`
    - `sanitizeHtml`: adds `target="_blank" rel="noopener noreferrer" data-external="true"` on external `http(s)` links (`#33`); converts GFM `[!NOTE]`/`[!TIP]`/`[!IMPORTANT]`/`[!WARNING]`/`[!CAUTION]` blockquotes into sanitized `<aside class="md-callout" data-callout="note|tip|important|warning|caution">` with zero amber styles (`#34`); converts GFM task list items into read-only task rows with `X/Y completed` header count (`#35`); assigns deterministic `id="md-h-..."` to `h1`–`h3` for `DocumentOutline`.
  - `ImageLightbox.svelte`: props `{ images: readonly { url: string; alt: string }[]; index = $bindable<number | null>(null) }` with Fit / `100%` toggle and `ArrowLeft`/`ArrowRight` navigation (`#25`).
  - `DocumentOutline.svelte`: props `{ markdown: string; container?: HTMLElement | null; minHeadings?: number }` (`#37`, wired into `RunPlanTab.svelte` and `SkillDetail.svelte`).
  - `HighlightText.svelte`: props `{ text: string; query: string }` splitting safely via escaped RegExp (`text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')`) and rendering `<mark class="match-highlight">` (`--selection` fill, `--action-hover` ink, never amber) (`#80`).
  - `MermaidDiagram.svelte`: adds `Expand` (`DialogShell` fullscreen), pointer drag-to-pan when `zoom > 100`, and `Download SVG` (`#38`).

- [ ] **Step 1: Write failing tests in `markdown.test.ts`, `MarkdownPreview.test.ts`, and `HighlightText.test.ts`**

Test: (1) `splitMarkdownSegments` emits typed `code` segments with `lang` and `lineCount`, renders GFM callouts without amber, renders GFM task lists with completion badge, and adds `target="_blank" rel="noopener noreferrer"` on external `https://` links; (2) **Review Focus #3:** fenced code containing `</script><img src=x onerror=alert(1)>`, GFM `> [!WARNING]` containing `<script>` / `javascript:alert(1)`, and `HighlightText` given query `"[unclosed (.*)+ \\"` render safely with zero script tags, zero `javascript:` hrefs, and zero thrown `SyntaxError`; (3) `MarkdownPreview` code bar copies code, toggles line wrap, wraps tables in scrollable `.md-table-wrap`, and clicking an allowed preview `<img>` opens `ImageLightbox` with arrow-key stepping; (4) `MermaidDiagram` opens fullscreen dialog and triggers `.svg` Blob download.

- [ ] **Step 2: Run UI tests to verify failure**

Run: `npx vitest run --config vitest.ui.config.ts src/web/shell/ui/markdown.test.ts src/web/shell/ui/MarkdownPreview.test.ts src/web/shell/ui/HighlightText.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `markdown.ts`, `MarkdownPreview.svelte`, `MermaidDiagram.svelte`, `DocumentOutline.svelte`, `ImageLightbox.svelte`, `HighlightText.svelte`, wire `AttachmentStrip`, `RunPlanTab`, `SkillDetail`, and update `.containerignore`**

Ensure `MarkdownPreview` wraps `MermaidDiagram` in `ErrorBoundary` (`#100`).

- [ ] **Step 4: Run verification**

Run: `npx vitest run --config vitest.ui.config.ts src/web/shell/ui/ src/web/slices/skills/ src/web/slices/issues/ src/web/slices/pull-requests/ && npx vitest run src/server/core/architecture-rules.test.ts src/server/core/persistence/open.image.test.ts && npm run check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add .containerignore src/web/shell/ui/ src/web/slices/issues/components/AttachmentStrip.svelte src/web/slices/runs/components/RunPlanTab.svelte src/web/slices/skills/SkillDetail.svelte
git commit -m "feat(web): upgrade Markdown/Mermaid rendering with code bars, GFM callouts, lightbox, and outline" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 7: Collapsible Rail, Platform Keycaps, Extended `G` Chords, Workbench CommandPalette, Searchable ScopePicker, Enriched AccountMenu, Persisted PaneDivider, Breadcrumbs & `popstate` Scroll (`#41–#50`, `#97`)

**Files:**
- Modify: `src/web/shell/ui/keys.ts`, `src/web/shell/ui/keys.test.ts`, `src/web/shell/feedback/ShortcutsDialog.svelte`, `src/web/shell/feedback/ShortcutsDialog.test.ts`, `src/web/shell/feedback/CommandPalette.svelte`, `src/web/shell/feedback/CommandPalette.test.ts`
- Modify: `src/web/shell/routing/commands.ts`, `src/web/shell/routing/commands.test.ts`, `src/web/shell/routing/navigation.svelte.ts`, `src/web/shell/routing/navigation.test.ts`
- Modify: `src/web/shell/layout/Rail.svelte`, `src/web/shell/layout/Rail.test.ts`, `src/web/shell/layout/ScopePicker.svelte`, `src/web/shell/layout/ScopePicker.test.ts`, `src/web/shell/layout/AccountMenu.svelte`, `src/web/shell/layout/AccountMenu.test.ts`, `src/web/shell/layout/PageHeader.svelte`, `src/web/shell/layout/PageHeader.test.ts`, `src/web/shell/layout/PaneDivider.svelte`, `src/web/shell/layout/PaneDivider.test.ts`
- Modify: `src/web/shell/AppShell.svelte`, `src/web/shell/AppShell.test.ts`
- Modify: `src/web/slices/jobs/JobsPage.svelte`, `src/web/slices/skills/SkillsPage.svelte`, `src/web/slices/plugins/PluginsPage.svelte`, `src/web/slices/mcp-servers/McpServersPage.svelte`, `src/web/slices/agents/AgentsPage.svelte`, `src/web/slices/settings/SettingsPage.svelte`, `src/web/slices/insights/components/InsightsRunsDrawer.svelte` (pass `storageKey` to `PaneDivider`)

**Interfaces:**
- Consumes: `preferences` (Task 5), `tooltip` / `overflowTooltip` (Task 3), `ShellPulse` (Task 4).
- Produces:
  - `keys.ts`: `isApplePlatform(platform?: string): boolean`, `paletteShortcutLabel(apple?: boolean): string` (`'⌘K'` vs `'Ctrl K'`), extended `goTargets` (`KeyJ -> 'jobs'`, `KeyA -> 'agents'`, `KeyL -> 'plugins'`, `KeyK -> 'skills'`, `KeyM -> 'mcp-servers'`, `KeyU -> 'runners'`, `KeyS -> 'settings'`, `KeyF -> 'information'`).
  - `commands.ts`: `Command['group']` adds `'Needs You' | 'Runs'` and `Command['shortcut']?: string | null`; `buildCommands` accepts optional `activeRuns`, `hasNextDecision`, `railCollapsed` and builds quick actions (`New work item`, `Open next decision`, `Pair a BYOC runner`, `Toggle navigation rail`, `Settings › Connections/Agentic Runs/Managed Runtimes`).
  - `ScopePicker.svelte`: renders filter `<input>` when `(connections?.length ?? 0) >= 6` and optional `repoCounts?: ReadonlyMap<string, RepoPulseCount>` badges.
  - `Rail.svelte`: `collapsed?: boolean` + `onToggleCollapse?: () => void` (`48px` desktop column in `AppShell.svelte` when `collapsed`, icon-only links with `tooltip` and badge dots).
  - `PaneDivider.svelte`: optional `storageKey?: string` reading/persisting via `preferences.getPaneSize` / `setPaneSize` / `resetPaneSize`.
  - `PageHeader.svelte`: optional `breadcrumbs?: readonly { label: string; href?: string }[]` and `stepper?: Snippet`.
  - `AppShell.svelte`: `150ms` delayed route-chunk loading sheet (`#47`), `data-density={preferences.listDensity}`, and in-memory `drafts.queues` `scrollY` restoration on `popstate` (`#97`).

- [ ] **Step 1: Write failing tests across `keys.test.ts`, `commands.test.ts`, `CommandPalette.test.ts`, `ScopePicker.test.ts`, `Rail.test.ts`, `AccountMenu.test.ts`, `PaneDivider.test.ts`, `PageHeader.test.ts`, and `ShortcutsDialog.test.ts`**

Assert: (1) `paletteShortcutLabel` returns `'⌘K'` on macOS and `'Ctrl K'` on Windows/Linux; `G` chords resolve all 13 rail targets; (2) `CommandPalette` calls `scrollIntoView` on `ArrowDown`/`ArrowUp`, supports `Home`/`End`, shows `<kbd>` shortcut hints, and lists Needs You / Active Runs + Quick Actions; (3) `ScopePicker` hides filter input at `< 6` repos, shows filter input + per-repo count pills at `>= 6` repos; (4) `Rail` toggles `collapsed` (`48px`) and exposes tooltips; (5) `AccountMenu` shows Copilot status chip, density/shortcut switches, and Settings section links; (6) `PaneDivider` restores saved width by `storageKey` and resets on `Enter`/`dblclick`; (7) `AppShell` restores `scrollY` from in-memory `drafts.queues` on `popstate` without polluting `history.state` or Web Storage.

- [ ] **Step 2: Run UI tests to verify failure**

Run: `npx vitest run --config vitest.ui.config.ts src/web/shell/ui/keys.test.ts src/web/shell/routing/commands.test.ts src/web/shell/feedback/CommandPalette.test.ts src/web/shell/layout/ScopePicker.test.ts src/web/shell/layout/Rail.test.ts src/web/shell/layout/PaneDivider.test.ts src/web/shell/layout/PageHeader.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement Wave 2 shell chrome, navigation, and `PaneDivider` `storageKey` wiring**

Keep existing ARIA labels (`aria-label="Go to a page or repository"`, `aria-label="Menu"`, `aria-label="Keyboard shortcuts"`) identical so `AppShell.e2e.test.ts` passes unchanged.

- [ ] **Step 4: Run full Wave 2 verification**

Run: `npx vitest run --config vitest.ui.config.ts src/web/shell/ && npx vitest run src/server/core/architecture-rules.test.ts src/server/core/persistence/open.image.test.ts && npm run check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/web/shell/ src/web/slices/jobs/JobsPage.svelte src/web/slices/skills/SkillsPage.svelte src/web/slices/plugins/PluginsPage.svelte src/web/slices/mcp-servers/McpServersPage.svelte src/web/slices/agents/AgentsPage.svelte src/web/slices/settings/SettingsPage.svelte src/web/slices/insights/components/InsightsRunsDrawer.svelte
git commit -m "feat(web): add collapsible rail, workbench command palette, searchable scope picker, and persisted panes" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 8: Overview & Runs Control Room — Sequential Decision Triage, Hover-Safe Poll Buffering, Facet Counts, Bulk Selection, Check/Piece Tooltips & Shareable Filter Links (`#19`, `#51–#60`)

**Files:**
- Create: `src/web/slices/runs/stable-snapshot.svelte.ts`, `src/web/slices/overview/TriageStepperBar.svelte`, `src/web/slices/overview/OnboardingChecklist.svelte`
- Modify: `src/web/slices/overview/OverviewPage.svelte`, `src/web/slices/overview/OverviewPage.test.ts`
- Modify: `src/web/slices/runs/RunsPage.svelte`, `src/web/slices/runs/RunsPage.test.ts`, `src/web/slices/runs/components/PiecesBar.svelte`, `.containerignore`

**Interfaces:**
- Consumes: `CrossScopeNotice.svelte`, `CopyButton.svelte`, `HighlightText.svelte`, `tooltip`, `ShellPulse`, `clock.now`.
- Produces:
  - `src/web/slices/runs/stable-snapshot.svelte.ts`: `createBufferedData<T>(readLive: () => T | null, shouldHold: () => boolean): { readonly current: T | null; readonly hasBufferedUpdate: boolean; flush(): void }` (`#52`).
  - `src/web/slices/overview/TriageStepperBar.svelte`: props `{ queue: readonly PulseRunItem[]; currentRunId?: string | null }` rendering `Decision K of N` + `Next decision →` link (`#51`).
  - `src/web/slices/overview/OnboardingChecklist.svelte`: extracted from `OverviewPage.svelte` with collapsible `2/3 complete` header toggle remembered in `shell.drafts` (`#60`), keeping `OverviewPage.svelte` well under 750 lines.
  - `PiecesBar.svelte`: segment `tooltip` showing `Piece #{ordinal} of {total}: {title} · {stateLabel}` (`#57`).
  - `RunsPage.svelte`: `<CrossScopeNotice>` (`#8`), hover/confirmation-buffered snapshots (`#52`), initial `?sort=` support + `<CopyButton>` `"Copy view link"` omitting `q` so `location.search` stays clean (`#53`), live-count quick filter pills (`#54`), `Shift+Click` range + `X` key selection + sticky selection bar with solid `--danger` bulk stop confirm (`#24`, `#55`), removable active-filter chips on zero matches (`#56`), per-piece check-counts breakdown tooltip (`#19`), runtime provenance `.chip` (`#58`), reactive stage elapsed time (`#59`), and `<HighlightText>` on `#workItemKey`, `title`, and `repoName` (`#80`).

- [ ] **Step 1: Write failing tests in `OverviewPage.test.ts` and `RunsPage.test.ts`**

Assert: (1) `TriageStepperBar` shows `Decision 1 of 2` and navigates to the next queued run; `OnboardingChecklist` collapses and expands; (2) `createBufferedData` holds row order steady while pointer hovers the list or `confirmingStop` is true, exposing `"Apply updates"` and auto-flushing on pointer leave; (3) `RunsPage` honors `?sort=credits` on initial load, copies a shareable facet URL without mutating `location.search` during search typing, toggles ranges via `Shift+Click` and `X` key, renders per-filter removal chips on empty results, and attaches check-count and `PiecesBar` tooltips.

- [ ] **Step 2: Run UI tests to verify failure**

Run: `npx vitest run --config vitest.ui.config.ts src/web/slices/overview/OverviewPage.test.ts src/web/slices/runs/RunsPage.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `stable-snapshot.svelte.ts`, `TriageStepperBar.svelte`, `OnboardingChecklist.svelte`, `PiecesBar.svelte`, `OverviewPage.svelte`, `RunsPage.svelte`, and update `.containerignore`**

Verify `OverviewPage.svelte` and `RunsPage.svelte` stay `< 800` lines each.

- [ ] **Step 4: Run Wave 3 verification**

Run: `npx vitest run --config vitest.ui.config.ts src/web/slices/overview/ src/web/slices/runs/RunsPage.test.ts src/web/slices/runs/components/ActiveRuns.test.ts && npx vitest run src/server/core/architecture-rules.test.ts src/server/core/persistence/open.image.test.ts && npm run check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add .containerignore src/web/slices/overview/ src/web/slices/runs/
git commit -m "feat(web): add decision triage bar, hover-safe poll buffering, and Runs queue QoL upgrades" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 9: Run Detail File Explorer & Unified Diff Viewer (`#61–#64`)

**Files:**
- Create: `src/web/slices/runs/diff-lines.ts`, `src/web/slices/runs/diff-lines.test.ts`
- Modify: `src/web/slices/runs/components/RunFiles.svelte`, `src/web/slices/runs/RunDetailPage.svelte`, `src/web/slices/runs/RunDetailPage.test.ts`, `src/web/slices/runs/model.ts`, `src/web/slices/runs/model.test.ts`, `.containerignore`

**Interfaces:**
- Consumes: `preferences.runFiles`, `PaneDivider.svelte` (`storageKey="runFiles.tree"`), `CopyButton.svelte`, `MiddleTruncate.svelte`, `PageHeader.svelte` breadcrumbs + `TriageStepperBar.svelte`.
- Produces:
  - `src/web/slices/runs/diff-lines.ts`:
    - `export type DiffLineKind = 'meta' | 'hunk' | 'add' | 'del' | 'ctx';`
    - `export interface ParsedDiffLine { readonly kind: DiffLineKind; readonly text: string; readonly oldLine: number | null; readonly newLine: number | null; readonly hunkContext?: string; }`
    - `export function parseDiffLines(patchText: string): ParsedDiffLine[]`
  - `RunFiles.svelte`: defaults to `preferences.runFiles.diff` (`true`, falling back to `Source` automatically when `evidence.diff.state !== 'text'` and `evidence.source.state === 'text'` so source-only fixtures like `AppShell.e2e.test.ts` display seamlessly!), persists `diff`/`wrap`/`numbers`/`flat` toggles, renders `ParsedDiffLine` with neutral `meta` headers, `--slate-fill` `hunk` bars, and dual `(oldLine, newLine)` gutters, adds path filter `<input>`, `PaneDivider`, Copy Path & Copy Content buttons, and `[` / `]` keyboard file stepping.
  - `RunDetailPage.svelte` & `model.ts`: syncs `activeTab` to `#pieces|#plan|#files|#sessions|#activity|#cost` (no hash on `overview`) via `history.replaceState` + `shell.locationChanged()`, and stores `selectedPath` + `activeDoc` in `shell.drafts.queues` in-memory (`#61`). Renders `Runs › {repoName} › #{workItemKey}` breadcrumbs (`#48`) and `TriageStepperBar` (`#51`).

- [ ] **Step 1: Write failing tests in `diff-lines.test.ts`, `model.test.ts`, and `RunDetailPage.test.ts`**

Test: (1) **Review Focus #4:** `parseDiffLines` classifies `--- a/foo.ts` and `+++ b/foo.ts` before the first `@@` hunk as `'meta'` (`oldLine: null, newLine: null`), classifies `@@ -10,4 +10,5 @@ function check()` as `'hunk'` with `hunkContext: 'function check()'`, classifies `+---divider` *inside* a hunk as `'add'` with incremented `newLine`, and handles `@@ -0,0 +1,3 @@` new-file hunks without emitting line `0`; (2) `RunFiles` defaults to `Diff` when patch text exists, falls back to `Source` when `diff.state === 'unavailable'`, filters paths, copies path/content, and steps files on `[` / `]`; (3) `RunDetailPage` updates URL hash on tab switch via `replaceState` without writing `selectedPath` into `location.href` or Web Storage.

- [ ] **Step 2: Run tests to verify failure**

Run: `npx vitest run src/web/slices/runs/diff-lines.test.ts && npx vitest run --config vitest.ui.config.ts src/web/slices/runs/model.test.ts src/web/slices/runs/RunDetailPage.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `diff-lines.ts`, `RunFiles.svelte`, `model.ts`, `RunDetailPage.svelte`, and update `.containerignore`**

Preserve `aria-label="Changed files"` and button labels (`Source`, `Diff`, `Line numbers`, `Wrap lines`, `Previous file`, `Next file`) so existing tests stay green.

- [ ] **Step 4: Run verification**

Run: `npx vitest run --config vitest.ui.config.ts src/web/slices/runs/ && npx vitest run src/server/core/architecture-rules.test.ts src/server/core/persistence/open.image.test.ts && npm run check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add .containerignore src/web/slices/runs/
git commit -m "feat(web): upgrade RunFiles unified diff parser, split tree filter, and deep-linked Run tabs" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 10: Run Detail Decisions, Plan Diffs, Live Activity Search/JSONL, Draft Safety, Cost Bars, CustomRun & Merge Polish (`#27`, `#29–#30`, `#65–#70`)

**Files:**
- Create: `src/web/slices/runs/components/PlanRevisionDiff.svelte`
- Modify: `src/web/slices/runs/components/RunPlanTab.svelte`, `src/web/slices/runs/components/RunActivityTab.svelte`, `src/web/slices/runs/components/RunActivityTab.test.ts`, `src/web/slices/runs/components/ActivityPayloadInspector.svelte`, `src/web/slices/runs/components/RunCostTab.svelte`, `src/web/slices/runs/components/RunPendingStack.svelte`, `src/web/slices/runs/components/RunMergeDialog.svelte`, `src/web/slices/runs/components/CustomRunDialog.svelte`, `src/web/slices/runs/components/CustomRunDialog.test.ts`, `src/web/slices/runs/components/RunView.svelte`, `src/web/slices/runs/components/RunView.test.ts`, `src/web/slices/runs/RunDetailPage.svelte`, `src/web/slices/runs/RunDetailPage.test.ts`, `.containerignore`

**Interfaces:**
- Consumes: `lineDiff` (`src/shared/core/line-diff.ts`), `CopyButton.svelte`, `HighlightText.svelte`, `DialogShell.svelte`, `disabledReason`, `preferences` (`getMergeMethod`/`setMergeMethod`).
- Produces:
  - `PlanRevisionDiff.svelte` + `RunPlanTab.svelte`: fixes `.pr-warn` to `--muted` (no amber) and toggles inline `lineDiff` across `summary` and per-piece `title`, `scope`, and `acceptanceChecks` between `rev` and `older` (`#65`).
  - `RunActivityTab.svelte` & `ActivityPayloadInspector.svelte`: wraps `ActivityEventTree` in `ErrorBoundary` (`#100`), adds text search input filtering/highlighting event summaries + payload keys (`HighlightText`), `<CopyButton>` for event payload JSON, `"Export .jsonl"` Blob download of filtered events (`#66`), and live `unreadCount` badge on the paused-scroll `"↓ N new events · Jump to latest"` pill (`#67`).
  - `RunDetailPage.svelte` & `RunPendingStack.svelte`: persists unsent `feedback`, `questionAnswers`, and retry guidance in `shell.drafts.forConnection(detail.meta.connectionId)` (`run-draft:${runId}`), registers `shell.guardLeave` returning `'unsent run feedback or question answer'` (`#68`), adds quick-insert chips for `Piece #N` and changed file paths (`#69`), attaches `disabledReason` precondition tooltips on gated actions (`#13`), and binds `Ctrl+Enter`/`⌘+Enter` submit with `<kbd>` hints (`#27`).
  - `RunCostTab.svelte`: resolves `pieceId` to `Piece #{ordinal} · {title}`, renders proportional credit share bars, USD estimates (`formatAiCreditsUsdEstimate`), and explicit measured vs unmeasured session summary (`#70`).
  - `CustomRunDialog.svelte`: uses `DialogShell`, renders runtime capability cards (including disabled runtimes with explicit `reasonText(reasonCode)`), and supports `Ctrl+Enter`/`⌘+Enter` (`#27`, `#29`).
  - `RunMergeDialog.svelte`: adds head-SHA `<CopyButton>`, explicit draft-PR-to-ready consequence copy, and per-repository remembered `mergeMethod` via `preferences` (`#30`).

- [ ] **Step 1: Write failing tests in `RunActivityTab.test.ts`, `CustomRunDialog.test.ts`, `RunView.test.ts`, and `RunDetailPage.test.ts`**

Assert: (1) `RunPlanTab` expands `PlanRevisionDiff` showing `+`/`−` lines from `v1 -> v2` and uses non-amber `.pr-warn`; (2) `RunActivityTab` filters events by search text, increments `"↓ 2 new events"` while scrolled up, copies payload JSON, and downloads `.jsonl`; (3) typing plan feedback in `RunDetailPage` registers a dirty `guardLeave` reason and restores from `shell.drafts` on remount, quick-insert chips insert piece/path text, and `Ctrl+Enter` submits; (4) `CustomRunDialog` shows BYOC capability details and unavailable runtime reasons; (5) `RunMergeDialog` remembers `rebase` for `repoId` and shows draft-conversion copy + SHA copy button; (6) `RunCostTab` maps `pieceId` to piece title, shows USD estimate, and keeps unmeasured sessions distinct from `0`.

- [ ] **Step 2: Run UI tests to verify failure**

Run: `npx vitest run --config vitest.ui.config.ts src/web/slices/runs/components/RunActivityTab.test.ts src/web/slices/runs/components/CustomRunDialog.test.ts src/web/slices/runs/components/RunView.test.ts src/web/slices/runs/RunDetailPage.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement Wave 4 components and update `.containerignore`**

Keep `RunDetailPage.svelte` and `RunActivityTab.svelte` comfortably under `750` lines.

- [ ] **Step 4: Run Wave 4 verification**

Run: `npx vitest run --config vitest.ui.config.ts src/web/slices/runs/ && npx vitest run src/server/core/architecture-rules.test.ts src/server/core/persistence/open.image.test.ts && npm run check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add .containerignore src/web/slices/runs/
git commit -m "feat(web): add plan revision diffs, activity search/export, feedback draft guards, and merge polish" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 11: Issues Composer & Edit Dialog — Split Preview, Markdown Shortcuts, Clipboard Screenshot Paste, AI Per-Field Diff/Revert & Baseline Diff (`#28`, `#71–#74`)

**Files:**
- Create: `src/web/slices/issues/markdown-shortcuts.ts`, `src/web/slices/issues/markdown-shortcuts.test.ts`, `src/web/slices/issues/components/AiDraftDiffPanel.svelte`
- Modify: `src/web/slices/issues/components/IssueComposerPanel.svelte`, `src/web/slices/issues/components/AttachmentStrip.svelte`, `src/web/slices/issues/IssueEditDialog.svelte`, `src/web/slices/issues/IssueEditDialog.test.ts`, `src/web/slices/issues/IssuesComposer.test.ts`, `.containerignore`

**Interfaces:**
- Consumes: `lineDiff`, `MarkdownPreview.svelte`, `DialogShell.svelte`, `disabledReason`.
- Produces:
  - `src/web/slices/issues/markdown-shortcuts.ts`:
    - `applyMarkdownKeydown(event: KeyboardEvent, textarea: HTMLTextAreaElement, setValue: (next: string) => void): boolean` (`Ctrl/⌘+B` `**...**`, `Ctrl/⌘+I` `*...*`, `Ctrl/⌘+K` `[...](url)`, `Enter` continuing `- `, `* `, `1. `, `- [ ] `, and clearing empty list markers).
    - `applyMarkdownUrlPaste(event: ClipboardEvent, textarea: HTMLTextAreaElement, setValue: (next: string) => void): boolean` (wraps non-empty non-URL selection as `[selection](https://...)`).
  - `AttachmentStrip.svelte`: exports `uploadFiles(files: readonly File[]): Promise<void>` so `IssueComposerPanel` can forward pasted (`clipboardData.files` image MIME) and dropped (`dataTransfer.files`) screenshots directly from the description textarea (`#72`).
  - `AiDraftDiffPanel.svelte`: props `{ before: { title: string; body: string; labels: readonly string[] }; current: { title: string; body: string; labels: readonly string[] }; onRevertField: (field: 'title' | 'body' | 'labels') => void; onRevertAll: () => void }` (`#73`).
  - `IssueComposerPanel.svelte` & `IssueEditDialog.svelte`: `Write | Preview | Split` mode toggle (`#71`), `75%` character-limit proximity counters (`tabular-nums`, `--red-ink` at `100%`, never amber) (`#74`), `Ctrl/⌘+Enter` submit (`#27`), `disabledReason` on gated Create/Save buttons (`#13`), and `Review changes` baseline diff toggle in `IssueEditDialog.svelte` (`#28`).

- [ ] **Step 1: Write failing tests in `markdown-shortcuts.test.ts`, `IssueEditDialog.test.ts`, and `IssuesComposer.test.ts`**

Test: (1) `applyMarkdownKeydown` and `applyMarkdownUrlPaste` wrap bold/italic/links, continue `- [ ] ` checklists, and turn pasted `https://example.com` over selected text `docs` into `[docs](https://example.com)`; (2) pasting a `File(['png'], 'shot.png', { type: 'image/png' })` into the composer description textarea invokes `AttachmentStrip.uploadFiles` and inserts Markdown image syntax; (3) `AiDraftDiffPanel` shows `lineDiff` after whole-draft AI enhancement and reverts only `title` when `Revert title` is clicked while keeping `body` and `labels`; (4) `IssueEditDialog` toggles `Review changes` diff against `baseline` and shows character counters above `75%` length.

- [ ] **Step 2: Run tests to verify failure**

Run: `npx vitest run --config vitest.ui.config.ts src/web/slices/issues/markdown-shortcuts.test.ts src/web/slices/issues/IssueEditDialog.test.ts src/web/slices/issues/IssuesComposer.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `markdown-shortcuts.ts`, `AiDraftDiffPanel.svelte`, `AttachmentStrip.svelte`, `IssueComposerPanel.svelte`, `IssueEditDialog.svelte`, and update `.containerignore`**

Preserve atomicity of issue draft recovery and `clearAiRequest()` on unmount.

- [ ] **Step 4: Run verification**

Run: `npx vitest run --config vitest.ui.config.ts src/web/slices/issues/ && npx vitest run src/server/core/architecture-rules.test.ts src/server/core/persistence/open.image.test.ts && npm run check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add .containerignore src/web/slices/issues/
git commit -m "feat(web): add split Markdown composer shortcuts, screenshot paste, AI field diffs, and edit diff preview" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 12: Issues & Pull Requests Queues — Schema-Exact Sorting, Proof-Row Copy Controls, Granular Sync Progress, `N`/`S` Shortcuts, Pinned ChoicePicker & Search Highlighting (`#19`, `#75–#80`)

**Files:**
- Modify: `src/web/slices/issues/ChoicePicker.svelte`, `src/web/slices/issues/IssuesPage.svelte`, `src/web/slices/issues/components/IssuesQueueList.svelte`, `src/web/slices/issues/components/IssueDetailPane.svelte`, `src/web/slices/issues/model.ts`, `src/web/slices/issues/types.ts`
- Modify: `src/web/slices/pull-requests/PullRequestsPage.svelte`, `src/web/slices/workbench/scope-sync.ts`
- Modify: `src/web/shell/feedback/ShortcutsDialog.svelte`, `src/web/slices/issues/IssuesQueue.test.ts`, `src/web/slices/issues/IssuesSyncAndLaunch.test.ts`, `src/web/slices/pull-requests/PullRequestsQueue.test.ts`

**Interfaces:**
- Consumes: `CrossScopeNotice.svelte`, `CopyButton.svelte`, `MiddleTruncate.svelte`, `HighlightText.svelte`, `tooltip`, `shortcuts`.
- Produces:
  - `scope-sync.ts`: `syncConnections(targets, signal, onProgress?: (done: number, total: number, currentName: string) => void)` reporting live progress (`Syncing 2 of 5 repositories (owner/repo)…`) (`#77`).
  - `IssuesPage.svelte` & `model.ts`: `IssueSortKey = 'newest' | 'oldest' | 'active_run' | 'title'` (`#75`), `<CrossScopeNotice>` (`#8`), `N`/`C` composer shortcut and `S` sync shortcut when `shortcuts.mode !== 'off'` (`#78`), `<HighlightText>` on `#key` and `title` (`#80`), and `<CopyButton>` for `#key` and issue URL in `IssueDetailPane.svelte` (`#76`).
  - `PullRequestsPage.svelte`: `PullSortKey = 'default' | 'active_run' | 'ready_first' | 'title'` (`#75`), `<CrossScopeNotice>` (`#8`), `S` sync shortcut (`#78`), per-piece check breakdown tooltip (`#19`), `<MiddleTruncate>` + `<CopyButton>` on `sourceBranch`, `#key`, and PR URL inside expanded proof rows (`#76`), and `<HighlightText>` on `#key`, `title`, and branch names (`#80`).
  - `ChoicePicker.svelte`: pins selected chips/options first, supports `ArrowDown`/`ArrowUp`/`Enter` keyboard selection, and removes the last selected item on `Backspace` when filter input is empty (`#79`).

- [ ] **Step 1: Write failing tests in `IssuesQueue.test.ts`, `IssuesSyncAndLaunch.test.ts`, and `PullRequestsQueue.test.ts`**

Test: (1) `IssuesPage` sorts by `Oldest` / `Active run first` while keeping an expanded proof row open, opens composer on `N`, triggers sync on `S` showing `Syncing 1 of ...`, and **Review Focus #3:** typing regex characters `[foo` into search highlights literal `[foo` via `<HighlightText>` without throwing; (2) `PullRequestsPage` sorts `Ready before Draft`, copies `sourceBranch` inside an expanded proof row, and preserves 18/24-row compact density; (3) `ChoicePicker` pins selected labels at top and removes the trailing chip on `Backspace`.

- [ ] **Step 2: Run UI tests to verify failure**

Run: `npx vitest run --config vitest.ui.config.ts src/web/slices/issues/IssuesQueue.test.ts src/web/slices/issues/IssuesSyncAndLaunch.test.ts src/web/slices/pull-requests/PullRequestsQueue.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement Task 12 updates across `issues`, `pull-requests`, `workbench/scope-sync.ts`, and `ShortcutsDialog.svelte`**

Keep both `IssuesPage.svelte` and `PullRequestsPage.svelte` well below `750` lines.

- [ ] **Step 4: Run Wave 5 verification**

Run: `npx vitest run --config vitest.ui.config.ts src/web/slices/issues/ src/web/slices/workbench/WorkbenchPage.test.ts && npx vitest run src/server/core/architecture-rules.test.ts src/server/core/persistence/open.image.test.ts && npm run check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/web/slices/issues/ src/web/slices/pull-requests/ src/web/slices/workbench/scope-sync.ts src/web/shell/feedback/ShortcutsDialog.svelte
git commit -m "feat(web): add work-queue sorting, proof-row copy helpers, sync progress, and search highlighting" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 13: Jobs Studio — Modal BranchDriftDialog with Load-All, Cron Schedule Presets, Timezone Search & Output Log Search/Copy (`#26`, `#82`, `#90`)

**Files:**
- Create: `src/web/slices/jobs/components/CronSchedulePresets.svelte`
- Modify: `src/web/slices/jobs/components/BranchDriftDialog.svelte`, `src/web/slices/jobs/components/JobContractPane.svelte`, `src/web/slices/jobs/components/JobOutputDrawer.svelte`, `src/web/slices/jobs/components/JobRunEvidence.svelte`, `src/web/slices/jobs/JobsPage.svelte`, `src/web/slices/jobs/JobsPage.test.ts`, `.containerignore`

**Interfaces:**
- Consumes: `DialogShell.svelte`, `CopyButton.svelte`, `MiddleTruncate.svelte`, `GlossaryTerm.svelte`, `HighlightText.svelte`.
- Produces:
  - `BranchDriftDialog.svelte`: renders `driftReview` inside `<DialogShell width="min(920px, 94vw)">` with a left file-jump list (`<MiddleTruncate>`), `<GlossaryTerm term="branch_drift" />`, and a `"Load all remaining files"` button looping `onLoadMoreDrift` until `!driftReview.drift.hasMore` (`#26`).
  - `CronSchedulePresets.svelte` (extracted so `JobContractPane.svelte` [788 LOC] stays `< 820` LOC!): preset buttons (`Hourly` `0 * * * *`, `Every 6h` `0 */6 * * *`, `Weekdays 09:00` `0 9 * * 1-5`, `Daily 00:00` `0 0 * * *`, `Weekly Mon` `0 9 * * 1`), filterable IANA timezone `<datalist>` (`Intl.supportedValuesOf('timeZone')` + `'UTC'`), and `Job timezone` vs `Local timezone` toggle on `upcomingRuns` (`#82`).
  - `JobOutputDrawer.svelte` & `JobRunEvidence.svelte`: output filter/search `<input>` with `<HighlightText>`, `<CopyButton>` for execution output, and `Auto-follow` toggle (`#90`).

- [ ] **Step 1: Write failing tests in `JobsPage.test.ts`**

Test: (1) `BranchDriftDialog` opens as a modal `<dialog>`, jumps to selected changed file, and `"Load all remaining files"` pages until `hasMore === false` so `"Acknowledge drift"` unlocks; (2) `CronSchedulePresets` applies `0 9 * * 1-5` on `Weekdays 09:00` click, offers searchable IANA timezones, and toggles local/UTC upcoming run timestamps; (3) `JobOutputDrawer` filters/highlights output lines and copies execution output.

- [ ] **Step 2: Run UI tests to verify failure**

Run: `npx vitest run --config vitest.ui.config.ts src/web/slices/jobs/JobsPage.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `CronSchedulePresets.svelte`, `BranchDriftDialog.svelte`, `JobContractPane.svelte`, `JobOutputDrawer.svelte`, `JobRunEvidence.svelte`, `JobsPage.svelte`, and update `.containerignore`**

Also add `Ctrl+S` / `⌘+S` contract/version save handling and dirty `●` tab markers on `JobsPage.svelte` (`#83` for Jobs).

- [ ] **Step 4: Run verification**

Run: `npx vitest run --config vitest.ui.config.ts src/web/slices/jobs/JobsPage.test.ts && npx vitest run src/server/core/architecture-rules.test.ts src/server/core/persistence/open.image.test.ts && npm run check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add .containerignore src/web/slices/jobs/
git commit -m "feat(web): upgrade BranchDriftDialog modal, cron/timezone presets, and job output search" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 14: Customization Stores, Loadout Budget Meter & Settings Leave Guard (`#81`, `#83–#89`)

**Files:**
- Create: `src/web/slices/loadouts/LoadoutBudgetBar.svelte`, `src/web/slices/mcp-servers/json-diagnostics.ts`, `src/web/slices/mcp-servers/json-diagnostics.test.ts`
- Modify: `src/web/slices/skills/SkillsPage.svelte`, `src/web/slices/skills/SkillEditor.svelte`, `src/web/slices/skills/SkillsCatalogAndCreate.test.ts`, `src/web/slices/skills/SkillsVersionsAndBundle.test.ts`
- Modify: `src/web/slices/agents/AgentsPage.svelte`, `src/web/slices/agents/AgentEditor.svelte`, `src/web/slices/agents/AgentsPage.test.ts`
- Modify: `src/web/slices/plugins/PluginsPage.svelte`, `src/web/slices/plugins/PluginIde.svelte`, `src/web/slices/plugins/PluginsPage.test.ts`
- Modify: `src/web/slices/mcp-servers/McpServersPage.svelte`, `src/web/slices/mcp-servers/McpServerEditor.svelte`, `src/web/slices/mcp-servers/McpServersPage.test.ts`
- Modify: `src/web/slices/loadouts/DefaultLoadouts.svelte`, `src/web/slices/loadouts/DefaultLoadouts.test.ts`
- Modify: `src/web/slices/settings/SettingsPage.svelte`, `src/web/slices/settings/components/AgenticSettingsTab.svelte`, `src/web/slices/settings/components/SetupClaimPanel.svelte`, `src/web/slices/settings/SettingsPage.test.ts`, `.containerignore`

**Interfaces:**
- Consumes: `NoticeBanner.svelte`, `HighlightText.svelte`, `GlossaryTerm.svelte`, `overflowTooltip`, `ConfirmDialog` (`shell.guardLeave`).
- Produces:
  - `src/web/slices/mcp-servers/json-diagnostics.ts`: `diagnoseJsonSyntax(raw: string): { valid: true } | { valid: false; message: string; line: number; column: number }` (`#89`).
  - `src/web/slices/loadouts/LoadoutBudgetBar.svelte` (extracted so `DefaultLoadouts.svelte` [883 LOC] stays `< 900` LOC!): renders tabular `totalTools / TOOL_WARNING_THRESHOLD` meter, `<GlossaryTerm term="loadout" />` BYOC-only mount callout (`/loadout/plugin`, `/loadout/skills`), and explicit `SANDBOX_UNAVAILABLE` local-stdio explanation (`#87`).
  - `SkillsPage.svelte`: live search `<input>` filtering by `name` and `description` with `<HighlightText>` and no hero banner (`#81`), plus `.md`/folder drag-and-drop (`#85`) and `Ctrl+S`/`⌘+S` + dirty `●` indicator (`#83`).
  - `SkillEditor.svelte` & `AgentEditor.svelte`: live YAML `---` frontmatter validation (`name`, `description`) + `hiddenCharactersLabel` `<NoticeBanner>` with `"Strip hidden characters"` button (`#84`).
  - `AgentsPage.svelte` & `PluginIde.svelte`: middle-click (`auxclick` `button === 1`) tab close, `"Close others"`, `overflowTooltip` on tabs, horizontal overflow scroll buttons (`#86`), `.zip` dropzone on `PluginsPage` (`#85`), and `Ctrl+S`/`⌘+S` + dirty `●` (`#83`).
  - `McpServersPage.svelte`: `.json` dropzone (`#85`), pre-dry-run `diagnoseJsonSyntax` line/column banner + vault-encrypted vs plain-value badges (`#89`), and `Ctrl+S`/`⌘+S` (`#83`), keeping `McpServersPage.svelte` `< 930` lines.
  - `SettingsPage.svelte`, `AgenticSettingsTab.svelte` & `SetupClaimPanel.svelte`: `shell.guardLeave(() => (runDefaultsDirty || loadoutsSummary?.unsaved) ? 'unsaved Agentic Runs settings' : false)` + sticky `"Unsaved default model changes · Reset · Save"` bar (`#88`), and migrate `SetupClaimPanel` device code copy onto `<CopyButton>` (`#91`).

- [ ] **Step 1: Write failing tests in `json-diagnostics.test.ts`, `SkillsCatalogAndCreate.test.ts`, `SkillsVersionsAndBundle.test.ts`, `AgentsPage.test.ts`, `PluginsPage.test.ts`, `McpServersPage.test.ts`, `DefaultLoadouts.test.ts`, and `SettingsPage.test.ts`**

Test: (1) `diagnoseJsonSyntax('{\n  "mcpServers": [\n}')` reports exact `line` and `column`; (2) `SkillsPage` filters skills by search text and handles `.md` file drop; (3) `SkillEditor` / `AgentEditor` flags invalid YAML frontmatter and strips zero-width `\u200B` characters on click; (4) `AgentsPage` / `PluginIde` closes tab on middle-click and `Ctrl+S` saves dirty edits; (5) `LoadoutBudgetBar` displays `tools / threshold` and `SANDBOX_UNAVAILABLE` reason; (6) `SettingsPage` registers dirty `guardLeave` when `plannerModel` changes and resets via the sticky bar; **Review Focus #5:** `DefaultLoadouts.svelte`, `McpServersPage.svelte`, `PluginsPage.svelte`, and `AgentsPage.svelte` all remain `<= 1,000` lines.

- [ ] **Step 2: Run tests to verify failure**

Run: `npx vitest run src/web/slices/mcp-servers/json-diagnostics.test.ts && npx vitest run --config vitest.ui.config.ts src/web/slices/skills/ src/web/slices/agents/AgentsPage.test.ts src/web/slices/plugins/PluginsPage.test.ts src/web/slices/mcp-servers/McpServersPage.test.ts src/web/slices/loadouts/DefaultLoadouts.test.ts src/web/slices/settings/SettingsPage.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement Task 14 components and update `.containerignore`**

Verify line counts of `DefaultLoadouts.svelte`, `McpServersPage.svelte`, `PluginsPage.svelte`, and `AgentsPage.svelte` stay safely below `950` lines.

- [ ] **Step 4: Run verification**

Run: `npx vitest run --config vitest.ui.config.ts src/web/slices/skills/ src/web/slices/agents/ src/web/slices/plugins/ src/web/slices/mcp-servers/ src/web/slices/loadouts/ src/web/slices/settings/ && npx vitest run src/server/core/architecture-rules.test.ts src/server/core/persistence/open.image.test.ts && npm run check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add .containerignore src/web/slices/skills/ src/web/slices/agents/ src/web/slices/plugins/ src/web/slices/mcp-servers/ src/web/slices/loadouts/ src/web/slices/settings/
git commit -m "feat(web): polish customization studios, YAML/JSON diagnostics, loadout budget meter, and settings guard" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 15: Runners Pairing Tabs, Insights Export/Deferred-Refresh/Chart Tooltips, Searchable InformationPage & Full Coverage / E2E Gate (`#92–#96`)

**Files:**
- Create: `src/web/slices/runners/RunnerPairingPanel.svelte`, `src/web/slices/insights/export-data.ts`, `src/web/slices/insights/export-data.test.ts`
- Modify: `src/web/slices/runners/RunnersPage.svelte`, `src/web/slices/runners/RunnersPage.test.ts`
- Modify: `src/web/slices/insights/InsightsPage.svelte`, `src/web/slices/insights/InsightsPage.test.ts`, `src/web/slices/insights/components/InsightsRunsDrawer.svelte`, `src/web/slices/insights/components/InsightsSankey.svelte`, `src/web/slices/insights/components/InsightsTimeline.svelte`, `src/web/slices/insights/components/InsightsDistribution.svelte`, `src/web/slices/overview/CreditsChart.svelte`
- Modify: `src/web/slices/information/InformationPage.svelte`, `src/web/slices/information/InformationReport.svelte`, `src/web/slices/information/InformationPage.test.ts`
- Modify: `docs/architecture/README.md` (briefly document unified shell primitives & URL/draft hygiene if needed), `.containerignore`

**Interfaces:**
- Consumes: `CopyButton.svelte`, `MiddleTruncate.svelte`, `CrossScopeNotice.svelte`, `GlossaryTerm.svelte`, `ErrorBoundary.svelte`, `tooltip`.
- Produces:
  - `RunnerPairingPanel.svelte` (extracted so `RunnersPage.svelte` [728 LOC] drops to ~560 LOC!): 2-step pairing guide (`Step 1: Pair factory-runner` → `Step 2: Authorize Runner Copilot grant`), shell/mode tabs `POSIX (Linux / macOS)` (`printf '%s\n' '${ticket}' | factory-runner pair --ticket-stdin`), `PowerShell (Windows)` (`'${ticket}' | factory-runner pair --ticket-stdin`), and `Local UI` (`factory-runner ui` + ticket `<CopyButton>`), 1-click `"Generate new pairing ticket"` when `pairing.expired` is true (`#92`), plus `.danger-solid` destructive unpair confirmation on `RunnersPage.svelte` (`#24`).
  - `src/web/slices/insights/export-data.ts`: `summaryToCsv(summary: InsightsSummary): string`, `runsToCsv(runs: readonly InsightsRun[], partial: boolean): string`, `triggerDownload(filename: string, mime: string, content: string): void` (`#93`, explicitly noting partial loaded rows when `nextCursor !== null`).
  - `InsightsPage.svelte` & D3 charts: `<CrossScopeNotice>` (`#8`), visible `"New usage data available · Apply refresh"` pill when `deferredRefresh === true` (`#94`), `Export CSV` / `Export JSON` controls (`#93`), `<ErrorBoundary>` around `InsightsAnalytics` (`#100`), and keyboard/hover `{@attach tooltip}` cards replacing static `<title>` elements in `InsightsSankey`, `InsightsTimeline`, `InsightsDistribution`, and `CreditsChart` (`#95`).
  - `InformationPage.svelte` & `InformationReport.svelte`: syncs `?record=<id>&short=1` via `history.replaceState` + `shell.locationChanged()`, adds instant topic filter `<input>`, and adds section deep-link `<CopyButton>` (`#96`).

- [ ] **Step 1: Write failing tests in `export-data.test.ts`, `RunnersPage.test.ts`, `InsightsPage.test.ts`, and `InformationPage.test.ts`**

Test: (1) `RunnerPairingPanel` switches between `POSIX`, `PowerShell`, and `Local UI` tabs with `--ticket-stdin` commands, copies commands via `CopyButton`, and starts a fresh pairing ticket in place when expired; (2) `summaryToCsv` and `runsToCsv` escape commas/quotes and mark partial pages honestly (`loaded_rows_only`); (3) `InsightsPage` shows `"New usage data available · Apply refresh"` when background poll defers during active drill-down, triggers refresh on click, and attaches hover/focus tooltips on chart nodes; (4) `InformationPage` initializes from `?record=...&short=1`, filters records by query, and copies section deep links.

- [ ] **Step 2: Run tests to verify failure**

Run: `npx vitest run src/web/slices/insights/export-data.test.ts && npx vitest run --config vitest.ui.config.ts src/web/slices/runners/RunnersPage.test.ts src/web/slices/insights/InsightsPage.test.ts src/web/slices/information/InformationPage.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `RunnerPairingPanel.svelte`, `export-data.ts`, `RunnersPage`, `InsightsPage` + charts, `InformationPage`, and `.containerignore`**

Verify every file under `src/web/` stays `<= 1,000` lines.

- [ ] **Step 4: Run full repository verification — Check, Both Coverage Gates (95%), Container Allowlist, Build, and Playwright E2E**

Run:
```bash
npm run check
npm run coverage
npm run build
npm run test:browser
```
Expected: All server/shared tests, Chromium UI tests, both `95%` coverage gates (`lines`, `statements`, `functions`, `branches`), `architecture-rules.test.ts`, `open.image.test.ts`, production Vite/TypeScript build, and Playwright E2E tests (`AppShell.e2e.test.ts`, `JobsPage.e2e.test.ts`, `telemetry.e2e.test.ts`) PASS.

- [ ] **Step 5: Commit**

```bash
git add .containerignore src/web/slices/runners/ src/web/slices/insights/ src/web/slices/overview/CreditsChart.svelte src/web/slices/information/ docs/architecture/README.md
git commit -m "feat(web): complete BYOC pairing tabs, Insights exports/tooltips, and Information deep links" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```
