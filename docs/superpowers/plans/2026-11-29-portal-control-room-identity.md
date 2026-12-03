# Portal control room, step 1: product truth and identity Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Restyle today's portal in the grown Production Proof identity: reconciled tokens, status families, compact and roomy density, the type scale and one time format. Fix Statistics' repository names, and record the product truth and the direction contract. This is step 1 of the control room's delivery order.

**Architecture:** Every value is a CSS custom property in `src/web/portal.css`. A pure module, `src/web/status/families.ts`, maps each task, session, run and piece state, and each held run's reason, to a family and its words; one `StatusChip.svelte` renders them. `src/web/format/` holds the one time format and the credit formatter. The only server change adds the repository name to `/api/statistics`.

**Tech Stack:** Svelte 5.58, TypeScript 6, Vite 8, Vitest 5 (browser mode on Playwright Chromium for `src/web`; Node for `src/server` and `src/shared`), TypeBox 1.4, better-sqlite3.

**Spec:** [`docs/superpowers/specs/2026-11-28-portal-control-room-design.md`](../specs/2026-11-28-portal-control-room-design.md): Delivery order step 1, Status families, Visual identity, Honest data and Accessibility.

**Baseline:** `main` after #17 and #22 merge; the spec starts building only then. Paths and line numbers come from #22's head, `02ed38e`. Where a line has moved, find it by the quoted code.

**Not in this step:** the rail and top bar (step 2), Runs and the run page (3), the Overview (4), Issues and Pull requests (5), Insights (6), answers (7), skills and MCP servers (8), and regenerating `DESIGN.md` and `.impeccable/design.json` (9). Each later step gets its own plan once what it needs exists.

## Global Constraints

- Light only. Font stack: `'Segoe UI', Aptos, Calibri, -apple-system, BlinkMacSystemFont, sans-serif`; Consolas for references, SHAs and provenance.
- Amber means only a decision the person owes. Actions take a neutral outline with explicit words. An unknown state takes a dashed outline and muted ink; it's never amber and never shows a raw code.
- Nothing renders smaller than 12px.
- Text reaches 4.5:1 against its background, chip ink on its fill included; marks that carry meaning reach 3:1.
- Focus is the 2px Link Blue outline with a 2px offset. Targets are at least 24px.
- State changes animate for 120–160ms, easing out. Nothing moves under reduced motion, and nothing animates on entrance.
- Records stay flat, ruled lists: 1px dividers, 4px corners, shadows only on overlays, no card grids, and no purple beyond `--action`, `--action-hover`, `--selection`, `--chart-1` and `--chart-3`.
- Unknown is never zero: missing usage stays "not measured", and a measured zero stays 0.
- Times read relative under a day ("45 s", "12 m", "1 h 12 m"), then "Nov 28, 12:52" in local time. The `time` element's `title` holds the exact UTC time, "2026-11-28 12:52:07 UTC".
- Tests sit beside their module as `<module>.test.ts`, and `npm run coverage` keeps 95% lines, statements, branches and functions for both the server and the UI.
- Automation stays Bash; add no PowerShell scripts.

## Review Focus

1. **A value newer than this build:** a run, piece, session or task state, a blocker, a held run's reason or a work mode that the tables don't list. It shows the Unknown look and words; never amber, never the raw value. Tests: Task 3 (unknown inputs), Task 5 (an unknown task state) and Task 6 (an unrecognized reason, the label fallbacks).
2. **Long titles after rows tighten to 13px:** at 1080 × 720 and 390px wide, rows wrap and the page never scrolls sideways. Test: Task 2.
3. **Times from a clock that runs ahead, or that aren't valid:** no negative ages and no "Invalid Date"; a quota reset in the future reads as a date. Test: Task 7.
4. **Tiny, zero and missing usage:** 120 nano-AIU reads "< 0.01 AI credits", 0 reads "0 AI credits", and null reads "AI credits not measured". Tests: Task 7.
5. **A held run that only others can move, and list rows without detail:** the run reads Waiting, and a list row in `needs_attention` reads the neutral "Needs you". Neither is amber. Tests: Tasks 3 and 6.

---

### Task 1: Reconcile the palette and add the identity's tokens

**Files:**
- Modify: `src/web/portal.css:1-25` (the `:root` block)
- Create: `src/web/theme.test.ts`

**Interfaces:**
- Produces these custom properties on `:root`; later tasks use them by name:
  - **Palette** (the Nov 26 DESIGN.md): `--canvas: #f7f8fd`, `--rail: #f0f1fa`, `--chrome: #eef0fb`, `--surface: #fff`, `--quiet: #f4f4fa`, `--ink: #242949`, `--muted: #535b76`, `--line: #d4d7e8`, `--stroke: #8387a8`, `--action: #413a9d`, `--action-hover: #352e82`, `--selection: #e9e7fb`, `--link: #2456a5`.
  - **Status hues,** as `-fill`, `-ink` and `-mark` (for example `--amber-fill`):

    | Hue | Fill | Ink | Mark |
    | --- | --- | --- | --- |
    | `--amber-*` | `#fff0d7` | `#81410e` | `#c27a1a` |
    | `--blue-*` | `#e8eefa` | `#234a8c` | `#2f5fa7` |
    | `--green-*` | `#e3f1e7` | `#1d6738` | `#2f7d4a` |
    | `--slate-*` | `#eef0f5` | `#4b5370` | `#6c7390` |
    | `--red-*` | `#fce8ea` | `#bc2634` | `#bc2634` |

  - **Aliases,** so existing components keep working: `--question: var(--amber-ink)`, `--question-surface: var(--amber-fill)`, `--danger: var(--red-ink)`, `--danger-surface: var(--red-fill)`.
  - **Chart series:** `--chart-1: #413a9d`, `--chart-2: #2f5fa7`, `--chart-3: #7c74d6`, `--chart-4: #737a96`.
  - **Type:** `--font-ui` (the stack above), `--mono: Consolas, 'Courier New', Courier, monospace`, `--text-title: 20px`, `--text-figure: 22px`, `--text-section: 14px`, `--text-body: 13px`, `--text-roomy: 14px`, `--text-label: 12px`.
  - **Size, space and motion:** `--control: 28px`, `--control-roomy: 32px`, `--target: 24px`, `--space-1: 4px`, `--space-2: 6px`, `--space-3: 8px`, `--space-4: 12px`, `--space-5: 16px`, `--space-6: 24px`, `--radius: 4px`, `--motion: 140ms ease-out`.

- [ ] **Step 1: Write the failing test** in `src/web/theme.test.ts`. It imports `./portal.css` and reads a token with `getComputedStyle(document.documentElement).getPropertyValue(name).trim()`. Its `contrast(a, b)` helper takes `#rgb` or `#rrggbb` and applies WCAG's formula: each channel is `c / 255`, linearized as `c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4`; luminance is `0.2126 R + 0.7152 G + 0.0722 B`; the ratio is `(L1 + 0.05) / (L2 + 0.05)`, lighter over darker.

```ts
it('uses the recorded Production Proof values instead of the shipped drift', () => {
  expect(['--action', '--canvas', '--ink', '--line', '--stroke'].map(token))
    .toEqual(['#413a9d', '#f7f8fd', '#242949', '#d4d7e8', '#8387a8']);
});

it.each([
  ['--amber-ink', '--amber-fill'], ['--blue-ink', '--blue-fill'], ['--green-ink', '--green-fill'],
  ['--slate-ink', '--slate-fill'], ['--red-ink', '--red-fill'], ['--ink', '--canvas'], ['--muted', '--surface'],
  ['--muted', '--quiet'], ['--muted', '--rail'], ['--muted', '--selection'], ['--action-hover', '--selection'],
  ['--link', '--surface'], ['--surface', '--action'], ['--green-ink', '--surface'], ['--slate-ink', '--surface'],
])('%s on %s reaches 4.5:1', (ink, fill) => {
  expect(contrast(token(ink), token(fill))).toBeGreaterThanOrEqual(4.5);
});

it.each(['--amber-mark', '--blue-mark', '--green-mark', '--slate-mark', '--red-mark',
  '--chart-1', '--chart-2', '--chart-3', '--chart-4', '--stroke'])('%s reaches 3:1 on the record surface', (mark) => {
  expect(contrast(token(mark), token('--surface'))).toBeGreaterThanOrEqual(3);
});

it('keeps the question and danger names as aliases of the status hues', () => {
  expect(['--question', '--question-surface', '--danger', '--danger-surface'].map(token))
    .toEqual(['--amber-ink', '--amber-fill', '--red-ink', '--red-fill'].map(token));
});
```

- [ ] **Step 2: Run it to see it fail**

Run: `npx vitest run --config vitest.ui.config.ts src/web/theme.test.ts`
Expected: FAIL. The first test receives `['#583796', '#f7f6fa', '#242036', '#ded8e8', '#8b809b']`.

- [ ] **Step 3: Replace the `:root` block** of `src/web/portal.css` with the Interfaces tokens. Keep `color-scheme: light`, `background: var(--canvas)` and `color: var(--ink)`, and leave `font` at `14px/1.5 var(--font-ui)` until Task 2.

- [ ] **Step 4: Run the UI suite**

Run: `npx vitest run --config vitest.ui.config.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/web/portal.css src/web/theme.test.ts
git commit -m "feat(web): reconcile the Production Proof palette and add status tokens"
```

### Task 2: Type scale, compact and roomy density, and the 12px floor

**Files:**
- Modify: `src/web/portal.css` (root font, control rules, `.sheet-title`, `.chip`; adds `.roomy` and `.compact-list`)
- Modify font sizes and row padding in: `src/web/AppShell.svelte`, `src/web/ReportFrame.svelte`, `src/web/Statistics.svelte`, `src/web/ActiveSessions.svelte`, `src/web/Workbench.svelte`, `src/web/runs/ActiveRuns.svelte`, `src/web/runs/RunView.svelte`, `src/web/runs/RunLaunch.svelte`
- Modify to add `.roomy`: `src/web/settings/Management.svelte`
- Create: `src/web/type-floor.test.ts`
- Test: `src/web/Workbench.test.ts`

**Interfaces:**
- Consumes: Task 1's `--text-*`, `--font-ui`, `--mono`, `--control`, `--control-roomy`, `--target`, `--space-*` and `--motion`.
- Produces:
  - `.roomy`, for reading regions and forms: `--text-roomy`, line height 1.5, controls `--control-roomy`, a `72ch` text measure, and cells padded `8px 12px`;
  - `.compact-list`, for lists: controls inside it are at least `--target` (24px) tall. Each list's rows are padded `5px 12px` in their own component.

Each selector takes one type role:

| Role (size · weight · line height) | Selectors |
| --- | --- |
| Page title (`--text-title` · 680 · 1.25, −0.02em) | AppShell `h1` |
| Summary figure (`--text-figure` · 680 · 1.2) | Statistics `dd` |
| Section title (`--text-section` · 700 · 1.4) | `.sheet-title`, ActiveSessions `h3`, RunView `h4`, Statistics `caption` and `.team-runs h3` |
| Label (`--text-label` · 600–650 · 1.4) | `.chip`; AppShell `.rail-note` and `.build-label`; ReportFrame `.read-controls span`; Statistics `dt` and `thead`; ActiveSessions `.result-count`; Workbench `.register-head`, `.row-run`, `.meta` and `.freshness`; ActiveRuns `.meta`; RunLaunch `.note`; RunView `.note`, `.findings`, `.facts` and `.activity li` |
| Mono (`--text-label` Consolas · 1.4) | AppShell `.build-details`, Workbench `.record-ref` |

`.roomy` goes on:
- Workbench's `.evidence`, an issue opened in place. RunLaunch's Configure run and IssueTaskLaunch render inside it, so they're roomy too;
- RunView's plan block, the `.part` that holds `.plan-summary`;
- Management's settings section.

Review findings stay at the label size until step 3 rebuilds them.

`.compact-list` goes on Workbench's `ul.records`, ActiveSessions' session list, ActiveRuns' `ul.runs` and RunView's `ul.pieces`. Their own row padding (`.row`, `.session`, `.pieces li`) becomes `5px var(--space-4)`.

- [ ] **Step 1: Write the failing tests.** First `src/web/type-floor.test.ts`:

```ts
const sources = import.meta.glob(['./**/*.svelte', './**/*.css'],
  { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
const allowed = /^(inherit|var\(--text-[a-z]+\)(\/[\d.]+ var\(--(font-ui|mono)\))?)$/;

it('sizes every font with the type scale, so no text renders below 12px', () => {
  const offenders = Object.entries(sources).flatMap(([file, css]) => [...css.matchAll(/\bfont(?:-size)?:\s*([^;}]+)/g)]
    .filter(([, value]) => !allowed.test(value.trim())).map(([declaration]) => `${file}: ${declaration}`));
  expect(offenders).toEqual([]);
});
```

Then, in `src/web/Workbench.test.ts`, beside the tests that render `snapshot([issue])` as open issues, add `it('keeps issue rows compact and wraps a long title without sideways scroll', …)`. It renders `issue` plus a copy titled `'Rename the import pipeline stages '.repeat(6)` at `page.viewport(1080, 720)`, takes `rows = [...target.querySelectorAll('.records > li')]`, and asserts:

```ts
expect(rows[0].getBoundingClientRect().height).toBeLessThanOrEqual(36); // rows of about 32px
expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(1080);
await page.viewport(390, 720);
expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
```

- [ ] **Step 2: Run them to see them fail**

Run: `npx vitest run --config vitest.ui.config.ts src/web/type-floor.test.ts src/web/Workbench.test.ts`
Expected: FAIL. The floor test lists offenders such as `./AppShell.svelte: font-size: .86rem`, and the first row is taller than 36px.

- [ ] **Step 3: Apply the scale and the densities.**
  - **In `portal.css`:**
    - The `:root` font becomes `var(--text-body)/1.4 var(--font-ui)`.
    - `:where(button, input, select)`, `.primary`, `.control-link` and `.quiet-action` take `min-height: var(--control)`.
    - The focus rule's `outline-offset` becomes `2px`.
    - Add `.roomy` and `.compact-list` as Interfaces define them. Put `.compact-list :where(button, .primary, .control-link, .quiet-action) { min-height: var(--target); padding-block: 0; }` after the `.primary` block, so it wins.
  - **In each component:** set every `font-size` and `font` to its role in the table. Replace `transition: transform 160ms ease-out` with `transition: transform var(--motion)`.

- [ ] **Step 4: Run the UI suite**

Run: `npx vitest run --config vitest.ui.config.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/web
git commit -m "feat(web): apply the type scale and the compact and roomy densities"
```

### Task 3: Map every state and held-run reason to a family

**Files:**
- Create: `src/web/status/families.ts`
- Create: `src/web/status/families.test.ts`

**Interfaces:**
- Produces:

```ts
export type Family = 'decision' | 'action' | 'working' | 'ready' | 'done' | 'waiting' | 'stopped' | 'failed' | 'unknown';
export type Status = { family: Family; label: string };
export type PieceLike = { state: string; blocker: string | null; label?: string | null };
export type Held = { attention: { code: string } | null; pieces: readonly PieceLike[] };

export function taskStatus(state: string): Status;           // a task, and an Active Sessions session
export function agentStatus(state: string | null): Status;   // a run session's Copilot task
export function pieceStatus(piece: PieceLike): Status;
export function runStatus(state: string, held?: Held): Status;
export function reasonStatus(code: string, pieces: readonly PieceLike[]): Status; // label: the reason's words
```

A state missing from the tables below returns `{ family: 'unknown', label: 'Unknown state' }`.

**`taskStatus`:**

| Family | States and words |
| --- | --- |
| decision | `waiting_input` "Needs your answer" |
| action | `needs_auth` "Reconnect required"; `needs_recovery` "Needs recovery" |
| working | `queued` "Queued"; `starting` "Starting"; `running` "Running"; `publishing` "Publishing" |
| waiting | `stopping` "Stopping" |
| unknown | `unverified` "Unverified" |
| done | `completed` "Completed" |
| stopped | `stopped` "Stopped" |
| failed | `failed` "Failed" |

**`agentStatus`:**

| Family | States and words |
| --- | --- |
| decision | `waiting_for_user` "Waiting for you" |
| working | `queued` "Queued"; `in_progress` "In progress" |
| waiting | `idle` "Idle" |
| done | `completed` "Completed" |
| stopped | `cancelled` "Cancelled" |
| failed | `failed` "Failed"; `timed_out` "Timed out" |
| unknown | `null` "Not observed yet" |

**`pieceStatus`:** the family comes from the first rule that applies:
1. a decision blocker (`agent_waiting`, `workflow_approval`, `deployment_approval`) → decision;
2. state `failed` → failed;
3. an action blocker (`implementer_failed`, `reviewer_failed`, `effect_uncertain`, `prerequisite_closed`), or state `needs_recovery` → action;
4. otherwise, the piece's state:

   | Family | States and words |
   | --- | --- |
   | waiting | `pending` "Not started"; `filed` "Filed"; `blocked` "Blocked" |
   | working | `implementing` "Implementing"; `in_review` "In review"; `revising` "Revising" |
   | ready | `ready` "Ready" |
   | done | `merged` "Merged" |
   | stopped | `closed` "Closed without merge" |
   | action | `needs_recovery` "Needs recovery" |
   | failed | `failed` "Failed" |

The label is the server's `piece.label` when it sends one, otherwise the state's words. `piece.label` already names blockers and waits, such as "No checks".

**`runStatus`:**

| Family | States and words |
| --- | --- |
| working | `planning` "Planning"; `filing` "Filing pieces"; `working` "Working" |
| decision | `awaiting_approval` "Awaiting your approval"; `waiting_for_merge` "Merge needed" |
| ready | `ready_for_review` "Ready for review" |
| done | `completed` "Completed" |
| action | `needs_attention` "Needs you"; `needs_auth` "Reconnect required"; `needs_recovery` "Needs recovery" |
| waiting | `stopping` "Stopping" |
| stopped | `rejected` "Plan rejected"; `stopped` "Stopped" |
| failed | `failed` "Failed" |

A held run is one in `needs_attention`, `needs_auth` or `needs_recovery`:
- **With `held`:** the family is `reasonStatus(held.attention?.code ?? '', held.pieces).family`, the spec's one rule for a held run. The label becomes "Needs your decision" for a decision, "Waiting" for waiting, and the table's words otherwise.
- **Without `held`,** as in a list row: the table stands, so a list never shows a held run in amber.

**`reasonStatus`:** the spec's reason table, plus four codes #22 emits or is adding:
- `GENERATION_ADVANCED` clears by itself once the reconnect is verified, and `CONNECTION_REMOVED` ends the run (`src/server/runs/engine.ts:94-101`).
- `PULL_CLOSED` and `PLAN_UNCHANGED` come with GitHub-native team runs (`docs/superpowers/specs/2026-11-29-github-native-runs-design.md`, landing on #22's branch). There, a run's single pull request was closed without merging, where only Stop is offered; or Copilot's revision left `plan.md` unchanged, and Retry planning asks again.

| Code | Family | Words |
| --- | --- | --- |
| `PLANNER_WAITING` | decision | The planner is asking you something |
| `PLAN_INVALID`, `PLANNING_FAILED` | action | Planning needs a retry |
| `PIECES_BLOCKED` | decision if any piece's `pieceStatus` is decision; otherwise action if any is action or failed; otherwise waiting | "The piece in progress needs you", or "Waiting for others on GitHub" when the family is waiting |
| `RUNS_DISABLED` | action | Team runs are turned off |
| `EFFECT_FAILED` | action | GitHub refused a change |
| `EFFECT_UNCERTAIN` | action | Software Factory couldn't confirm a change on GitHub |
| `PULL_CLOSED` | action | The pull request was closed without merging |
| `PLAN_UNCHANGED` | action | Copilot didn't change the plan |
| `REAUTH_REQUIRED`, `ACCESS_LOST` | action | Reconnect to continue this run |
| `ACCOUNT_CHANGED` | action | Reconnect the account that started this run |
| `GENERATION_ADVANCED` | waiting | Catching up after the reconnect |
| `CONNECTION_REMOVED` | stopped | The repository was disconnected, so the run stopped |
| `ISSUE_GONE` | failed | The issue no longer exists |
| `REPOSITORY_GONE` | failed | The repository is no longer available |
| Any other code | unknown | Needs you · reason not recognized |

- [ ] **Step 1: Write the failing tests** in `src/web/status/families.test.ts`:
  - **Coverage of known values:** `it.each` over every value the API sends today, copied from `src/shared/api/schemas.ts:41-81`: the task and session states, the run states, the piece states, the agent states, and each piece blocker on a `filed` piece. The family isn't `unknown` (except for `unverified`), and the label contains no `_`.
  - **Only decisions are amber.** The decision family comes only from: `taskStatus('waiting_input')`, `agentStatus('waiting_for_user')`, `runStatus('awaiting_approval')`, `runStatus('waiting_for_merge')`, a piece with each decision blocker, and `reasonStatus('PLANNER_WAITING', [])`. No other listed value is a decision.
  - **Merges and list rows:** `runStatus('waiting_for_merge')` is `{ family: 'decision', label: 'Merge needed' }`, and `runStatus('needs_attention')` is `{ family: 'action', label: 'Needs you' }`.
  - **Mixed pieces:** with `{ attention: { code: 'PIECES_BLOCKED' }, pieces: [{ state: 'in_review', blocker: 'deployment_approval' }, { state: 'failed', blocker: 'implementer_failed' }] }`, `runStatus('needs_attention', …)` is `{ family: 'decision', label: 'Needs your decision' }`.
  - **Only others can move it:** with `pieces: [{ state: 'blocked', blocker: null }]`, `runStatus` is `{ family: 'waiting', label: 'Waiting' }`, and `reasonStatus('PIECES_BLOCKED', …).label` is "Waiting for others on GitHub".
  - **Catching up:** `runStatus('needs_auth', { attention: { code: 'GENERATION_ADVANCED' }, pieces: [] })` is `{ family: 'waiting', label: 'Waiting' }`.
  - **Ended runs:** `reasonStatus('ISSUE_GONE', [])` is failed, and `reasonStatus('CONNECTION_REMOVED', [])` is stopped.
  - **GitHub-native reasons:** `reasonStatus('PULL_CLOSED', [])` and `reasonStatus('PLAN_UNCHANGED', [])` are both actions, with the table's words.
  - **Unknowns:**
    - `runStatus('paused')`, `pieceStatus({ state: 'archived', blocker: null })`, `agentStatus('suspended')` and `taskStatus('archiving')` are each `{ family: 'unknown', label: 'Unknown state' }`;
    - `agentStatus(null)` reads "Not observed yet";
    - `reasonStatus('NEW_REASON', [])` is `{ family: 'unknown', label: 'Needs you · reason not recognized' }`.
  - **Pieces:** `pieceStatus({ state: 'in_review', blocker: 'deployment_approval', label: 'A deployment is waiting for approval on GitHub' })` keeps that label in the decision family, and `pieceStatus({ state: 'failed', blocker: 'implementer_failed' })` is `{ family: 'failed', label: 'Failed' }`.

- [ ] **Step 2: Run them to see them fail**

Run: `npx vitest run --config vitest.ui.config.ts src/web/status/families.test.ts`
Expected: FAIL; `families.js` doesn't exist.

- [ ] **Step 3: Implement `src/web/status/families.ts`** from the tables, as lookup maps plus the two rule orders above.

- [ ] **Step 4: Run them to see them pass**

Run: `npx vitest run --config vitest.ui.config.ts src/web/status/families.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/web/status/families.ts src/web/status/families.test.ts
git commit -m "feat(web): map states and held-run reasons to status families"
```

### Task 4: One status chip

**Files:**
- Create: `src/web/status/StatusChip.svelte`
- Create: `src/web/status/StatusChip.test.ts`
- Modify: `src/web/portal.css` (adds `.status` after `.chip`)

**Interfaces:**
- Consumes: `Status` from Task 3.
- Produces: `<StatusChip status={status} />`, which renders `<span class="status" data-family={status.family}>{status.label}</span>`.

The chip is `--text-label` at weight 650 and line height 1.4, padded `0 var(--space-3)`, with a 1px transparent border and `--radius`. By family:

| Family | Look |
| --- | --- |
| decision | `--amber-fill` with `--amber-ink` |
| action | a `--stroke` border on `--surface`, with `--ink` |
| working | `--blue-fill` with `--blue-ink` |
| ready | `--green-fill` with `--green-ink` |
| done | `--green-ink`, no fill |
| waiting | `--slate-fill` with `--slate-ink` |
| stopped | `--slate-ink`, no fill |
| failed | `--red-fill` with `--red-ink` |
| unknown | a dashed `--stroke` border, with `--muted` |

- [ ] **Step 1: Write the failing tests.** Import `../portal.css`, mount with `mount(StatusChip, { target, props: { status } })`, then assert:
  - for decision, working, ready, waiting and failed (`it.each`): the computed `background-color` and `color` are the hue's fill and ink, for example `rgb(255, 240, 215)` and `rgb(129, 65, 14)` for decision;
  - for action: `border-top-style` is `solid`, `color` is `rgb(36, 41, 73)`, and the background isn't amber;
  - for unknown: `border-top-style` is `dashed` and `color` is `rgb(83, 91, 118)`;
  - for done and stopped: `background-color` is `rgba(0, 0, 0, 0)`;
  - for every chip: the text is its label, and `data-family` is its family.

- [ ] **Step 2: Run them to see them fail**

Run: `npx vitest run --config vitest.ui.config.ts src/web/status/StatusChip.test.ts`
Expected: FAIL.

- [ ] **Step 3: Write `StatusChip.svelte` and the `.status` rules.**

- [ ] **Step 4: Run them to see them pass**

Run: `npx vitest run --config vitest.ui.config.ts src/web/status/StatusChip.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/web/status/StatusChip.svelte src/web/status/StatusChip.test.ts src/web/portal.css
git commit -m "feat(web): add one status chip for every family"
```

### Task 5: Status families in Active Sessions

**Files:**
- Modify: `src/web/ActiveSessions.svelte` (`labels` at :9 and `cloudLabels` at :14; the state chip at :184; the task state at :196)
- Test: `src/web/ActiveSessions.test.ts`

**Interfaces:**
- Consumes: `taskStatus`, `agentStatus` (Task 3) and `StatusChip` (Task 4).

Changes:
- **Words:** drop `labels` and `cloudLabels`. The status filter, the attention counts and the row chip read `taskStatus(state).label`, over the same nine session states in the same order. The GitHub status note reads `agentStatus(state).label`.
- **Row chips:** the state chip becomes `<StatusChip status={taskStatus(session.state)} />`. The blocker chip becomes `<StatusChip status={{ family: 'decision', label: blocker }} />`, since all four blockers it names are decisions. The role chip stays `.chip`.
- **Task detail:** "Task state: waiting_input" becomes `State`, followed by `<StatusChip status={taskStatus(detail.task.state)} />`.

- [ ] **Step 1: Update and add tests.**
  - Each `'Task state: <state>'` expectation (lines 99, 131, 159, 169, 173, 258, 260 and 425) becomes `'State <label>'`, for example `'State Needs your answer'` or `'State Running'`.
  - Add `it('colours each session by its family', …)`: sessions in `waiting_input`, `needs_auth`, `running` and `unverified` give state chips whose `data-family` values are `['decision', 'action', 'working', 'unknown']`.
  - Add `it('shows a task state it does not know as Unknown state', …)`: a task detail in `archiving` reads "State Unknown state", and "archiving" appears nowhere.

- [ ] **Step 2: Run them to see them fail**

Run: `npx vitest run --config vitest.ui.config.ts src/web/ActiveSessions.test.ts`
Expected: FAIL.

- [ ] **Step 3: Make the changes above.**

- [ ] **Step 4: Run them to see them pass**

Run: `npx vitest run --config vitest.ui.config.ts src/web/ActiveSessions.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/web/ActiveSessions.svelte src/web/ActiveSessions.test.ts
git commit -m "feat(web): show Active Sessions states in their families"
```

### Task 6: Status families in the run screens

**Files:**
- Modify: `src/web/runs/labels.ts`, `src/web/runs/ActiveRuns.svelte:64`, and `src/web/runs/RunView.svelte` (the summary at :230, the attention box at :241 and its style at :395, the piece chip at :303)
- Test: `src/web/runs/labels.test.ts`, `src/web/runs/ActiveRuns.test.ts`, `src/web/runs/RunView.test.ts`

**Interfaces:**
- Consumes: `runStatus`, `pieceStatus`, `reasonStatus` (Task 3) and `StatusChip` (Task 4).
- Produces: `labels.ts` keeps `workModeLabel`, `workModeText`, `reasonText` and `usageText`. Task 3's functions replace `runStateLabel`, `pieceStateLabel`, `attentionText` and their maps, which go.

Changes:
- **Fallbacks:** `reasonText`, which explains an unavailable action, falls back to "Unavailable · reason not recognized"; `workModeText` falls back to "Unknown work mode".
- **ActiveRuns:** the row shows `workModeText(row.workMode)` and `<StatusChip status={runStatus(row.state)} />`. There's no `held` here, so a held row reads the neutral "Needs you".
- **RunView summary and pieces:** the summary shows `workModeText(run.workMode)` and `<StatusChip status={runStatus(run.state, { attention: detail.attention, pieces: detail.pieces })} />`. Each piece's `<span class="chip">` becomes `<StatusChip status={pieceStatus(piece)} />`.
- **RunView attention box:**
  - It takes `{@const reason = reasonStatus(detail.attention.code, detail.pieces)}` and `data-family={reason.family}`, and reads `reason.label`, followed by the note when there is one.
  - An unknown reason adds its code after the words, as a `<code>` element in 12px Consolas.
  - Its base style is a `--stroke` outline on `--surface`, with `--ink`. By family: decision fills amber; waiting fills slate; stopped is `--slate-ink` with no fill; failed fills red; unknown has a dashed `--stroke` border with `--muted`.
  - This replaces whatever `.attention` styling #22 merged with.

- [ ] **Step 1: Update and add tests.**
  - **`labels.test.ts`:** `reasonText('PROVIDER_ERROR')` is "Unavailable · reason not recognized", and `workModeText('byoc')` is "Unknown work mode". Delete the `runStateLabel`, `pieceStateLabel` and `attentionText` cases, which Task 3 now covers.
  - **The joined "mode · state" text:** the mode and the state are now separate elements. Expectations such as `getByText('Factory-managed · Working')` (ActiveRuns.test.ts:81 and 84; RunView.test.ts:127, 413, 426, 430, 437, 447, 452, 466, 476, 519 and 531) become one helper call per file, `expectState(mode, label, family)`. The helper asserts the mode's text, and a `.status` chip with that label and `data-family`. The state's words stay the same, except at `RunView.test.ts:430`: "Waiting for merge" becomes "Merge needed", in the `decision` family.
  - **`RunView.test.ts`, reasons:** add `it.each([['REAUTH_REQUIRED', 'action'], ['PLANNER_WAITING', 'decision'], ['ISSUE_GONE', 'failed'], ['EFFECT_UNCERTAIN', 'action'], ['GENERATION_ADVANCED', 'waiting']])('styles the %s reason as %s', …)`. `.attention` has that `data-family`, and its computed background is `rgb(255, 240, 215)` only for `decision`.
  - **`RunView.test.ts`, unknown reason:** add `it('shows a reason it does not know apart from its code', …)`. Code `NEW_REASON` reads "Needs you · reason not recognized", with a `code` element reading "NEW_REASON" and `data-family="unknown"`.
  - **`ActiveRuns.test.ts`:** add `it('lists a run that needs attention as the neutral Needs you', …)`. A row in `needs_attention` has a chip "Needs you" with `data-family="action"`.

- [ ] **Step 2: Run them to see them fail**

Run: `npx vitest run --config vitest.ui.config.ts src/web/runs`
Expected: FAIL.

- [ ] **Step 3: Make the changes above.**

- [ ] **Step 4: Run them to see them pass**

Run: `npx vitest run --config vitest.ui.config.ts src/web/runs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/web/runs
git commit -m "feat(web): show run, piece and reason states in their families"
```

### Task 7: One time format, and usage in AI credits

**Files:**
- Create: `src/web/format/when.ts`, `src/web/format/When.svelte`, `src/web/format/units.ts`
- Create: `src/web/format/when.test.ts`, `src/web/format/When.test.ts`, `src/web/format/units.test.ts`
- Modify: `src/web/ReportFrame.svelte:11`, `src/web/Workbench.svelte:306`, `src/web/runs/RunView.svelte:377`, `src/web/ActiveSessions.svelte:216-218`, `src/web/AppShell.svelte:64-67`, `src/web/settings/Management.svelte:349`
- Test: `src/web/ActiveSessions.test.ts` (lines 89 and 443), `src/web/runs/RunView.test.ts:508`

**Interfaces:**
- Produces:

```ts
// when.ts
export function formatWhen(iso: string, now: number): { text: string; relative: boolean };
export function exactUtc(iso: string): string; // "2026-11-28 12:52:07 UTC"
// units.ts: one AI credit is 1e9 nano-AIU, as in src/server/runs/copilot/sessions.ts:22
export function formatAiCredits(nanoAiu: number): string;
```

- `When.svelte` takes `{ at: string; now?: number; ago?: boolean }` and renders `<time datetime={at} title={exactUtc(at)}>`. Its text is `formatWhen(at, now ?? Date.now()).text`, followed by " ago" when `ago` is set and the text is relative.

`formatWhen` rules:

| Age | Text | `relative` |
| --- | --- | --- |
| Under a minute | "45 s" | true |
| Under an hour | "12 m" | true |
| Under a day | "1 h 12 m", or "1 h" when the minutes are 0 | true |
| A day or more | "Nov 28, 12:52" | false |
| Up to 60 s in the future | "0 s" | true |
| Further in the future, such as a quota reset | "Nov 28, 12:52" | false |
| Not a valid time | "Unknown time" | false |

Dates use `new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })`.

`formatAiCredits` uses `Intl.NumberFormat('en-US', { maximumFractionDigits: 2 })`, with "AI credit" for exactly one and "AI credits" otherwise. A positive amount under 0.01 reads "< 0.01 AI credits".

- [ ] **Step 1: Write the failing tests,** with `const now = Date.parse('2026-11-28T12:52:00Z')`:

```ts
expect(formatWhen('2026-11-28T12:51:15Z', now)).toEqual({ text: '45 s', relative: true });
expect(formatWhen('2026-11-28T12:40:00Z', now)).toEqual({ text: '12 m', relative: true });
expect(formatWhen('2026-11-28T11:40:00Z', now)).toEqual({ text: '1 h 12 m', relative: true });
expect(formatWhen('2026-11-28T11:52:00Z', now)).toEqual({ text: '1 h', relative: true });
expect(formatWhen('2026-11-28T12:52:40Z', now)).toEqual({ text: '0 s', relative: true });
expect(formatWhen('not a time', now)).toEqual({ text: 'Unknown time', relative: false });
for (const iso of ['2026-11-26T09:05:00Z', '2026-12-01T00:00:00Z']) {
  expect(formatWhen(iso, now)).toEqual({ text: expect.stringMatching(/^[A-Z][a-z]{2} \d{1,2}, \d{2}:\d{2}$/), relative: false });
}
expect(exactUtc('2026-11-28T12:52:07.123Z')).toBe('2026-11-28 12:52:07 UTC');
expect(formatAiCredits(812_000_000)).toBe('0.81 AI credits');
expect(formatAiCredits(1_000_000_000)).toBe('1 AI credit');
expect(formatAiCredits(120)).toBe('< 0.01 AI credits');
expect(formatAiCredits(0)).toBe('0 AI credits');
```

Also update the component tests:
- **`When.test.ts`:** the `time` element's `datetime` is the input and its `title` is `exactUtc(input)`; " ago" appears only for a relative time with `ago` set.
- **`ActiveSessions.test.ts`:** line 89's `'0 nano-AI units'` becomes `'0 AI credits'`, line 443's pattern becomes `/\b0 (AI credits|premium requests)/`, and any expectation of "AI units not measured" becomes "AI credits not measured".
- **`RunView.test.ts:508`:** assert each activity `time`'s `title` (`'2026-11-28 10:11:00 UTC'` and so on) and each label (`'Step 12'` and so on), not the visible text.

- [ ] **Step 2: Run them to see them fail**

Run: `npx vitest run --config vitest.ui.config.ts src/web/format src/web/ActiveSessions.test.ts src/web/runs/RunView.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `when.ts`, `When.svelte` and `units.ts`, then use `When` in place of each raw or sliced timestamp:**
  - "Last read" (`ago`);
  - "Last synced" and "Stale snapshot" (`ago`);
  - run activity, with RunView's `now`;
  - the usage sample's time (`ago`);
  - the build time;
  - "Resets" for quota.

  The usage sample reads `formatAiCredits(nanoAiu)`, or "AI credits not measured" when it's null.

- [ ] **Step 4: Run the UI suite**

Run: `npx vitest run --config vitest.ui.config.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/web
git commit -m "feat(web): use one time format and show usage in AI credits"
```

### Task 8: Name repositories in Statistics

**Files:**
- Modify: `src/shared/api/schemas.ts:232`, `src/server/persistence/task-reads.ts:186`, `src/web/Statistics.svelte:42-45`
- Test: `src/server/persistence/task-reads.test.ts:144`, `src/web/Statistics.test.ts`

**Interfaces:**
- Produces: each row of `ApiDto<'statistics'>['repositories']` gains `name: string` (non-empty), the repository's name from `repositories.name`.

- [ ] **Step 1: Write the failing tests.**
  - In `task-reads.test.ts:144`, expect `repositories: [{ repoId: 'r', name: 'Published', completed: 1 }]`.
  - In `Statistics.test.ts`, the repository fixture becomes `{ repoId: 'r-catalog', name: 'contoso/catalog-api', … }`. Expect the row header "contoso/catalog-api" and the meter label "Completed tasks for contoso/catalog-api", and that the text never contains `r-catalog`.

- [ ] **Step 2: Run them to see them fail**

Run: `npx vitest run src/server/persistence/task-reads.test.ts && npx vitest run --config vitest.ui.config.ts src/web/Statistics.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement:**
  - the schema's repository row adds `name: nonempty`;
  - `task-reads.ts:186` maps `({ id, name }) => ({ repoId: id, name, ...outcomes(…) })`;
  - Statistics renders `repo.name` in the row header and in the meter's `aria-label`.

- [ ] **Step 4: Run the checks**

Run: `npm run check && npm test && npx vitest run --config vitest.ui.config.ts`
Expected: PASS. If a schema check rejects another statistics fixture, add `name` to it.

- [ ] **Step 5: Commit**

```bash
git add src/shared/api/schemas.ts src/server/persistence src/web/Statistics.svelte src/web/Statistics.test.ts
git commit -m "fix: name repositories in Statistics instead of showing their IDs"
```

### Task 9: Record the product truth and the direction contract

**Files:**
- Modify, and start tracking: `PRODUCT.md`, `.impeccable/surfaces/portal.md`
- Modify: `docs/ux/ui-ux-vision.md` (from #19), `docs/superpowers/specs/2026-11-28-skill-and-mcp-server-stores-design.md` (from #21)

The two impeccable files exist, untracked, in the main checkout. Copy them into the worktree if they're missing there, and keep their schema marker and front matter.

- [ ] **Step 1: Refresh `PRODUCT.md`** from the spec's Intent and "Decided in conversation", keeping its sections:
  - **Stack:** Svelte 5 with a same-origin Fastify backend and SQLite, shipped as a Docker image or a desktop install.
  - **Users:** one person per instance: its owner and only requester. They're a developer, architect or team lead on a laptop at 1080 × 720 or larger, with 5–10 runs across 3 repositories, up to about 30.
  - **Product Purpose:** turn an issue into a team run, from an approved plan through pieces and reviews to one pull request ready for the team. Show at a glance what needs the person, what is moving and what it cost.
  - **Positioning:** a personal control room; decisions first; evidence, not narration; GitHub stays the home of code.
  - **Operating Context:** today's workbench shell until step 2; then the rail, the top bar with its scope picker, and the pages the spec names.
  - **Capabilities and Constraints:** the spec's anti-goals and status rules.
  - **Evidence on Hand:** links to the control room, team runs and stores designs, and to the benchmark.

- [ ] **Step 2: Rewrite `## Direction contract`** in `.impeccable/surfaces/portal.md` as six blocks, about 150 words in all. Also change the intro's "Covers the design preview, not a Svelte implementation" to "Covers the Svelte portal".
  - **THESIS:** a personal control room that shows, in one look, what needs you, what is moving and what it cost. It refuses a dashboard of tiles and a chat-first agent surface.
  - **OWN-WORLD:** Production Proof, grown, and light only. A lilac top bar; a pale proof rail that holds the navigation; white ruled record sheets; violet selection and open row. Amber for decisions only and a neutral outline for actions; then blue for working, green for ready, slate for waiting, red for failed, and a dashed outline for unknown. Segoe UI with tabular figures; compact 13px lists and roomy 14px reading.
  - **STORY:** the person sees what needs them, opens that exact item in two clicks, decides, and comes back to a portal that updates in place.
  - **FIRST VIEWPORT:** at 1080 × 720, a 208px rail and a 44px top bar holding scope, search, freshness, the needs-you pill and weekly credits. The summary strip and Needs you sit above the fold, and primary actions sit at each page's top right.
  - **FORM:** Control room, the roll's assigned lead, dealt beside Floor register and Production line; `seed:fe8c15524e5a3bca`. The build matches `docs/superpowers/specs/2026-11-28-portal-control-room/overview.png`.
  - **FINISH:** verbatim, "unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance".

- [ ] **Step 3: Point the other designs here.**
  - Under the title of `docs/ux/ui-ux-vision.md`, add this line: `**Status:** Superseded for screens, states and the visual language by the [portal control room design](../superpowers/specs/2026-11-28-portal-control-room-design.md). Who it's for, What it's for and Principles still stand.` If #19 already replaced those sections with a pointer, keep its pointer instead.
  - In the stores design's Portal section, point "The visual design follows …" at `2026-11-28-portal-control-room-design.md`, and its default loadouts reference at `2026-11-28-portal-control-room-design.md#settings`.

- [ ] **Step 4: Check the links.** Open each relative link added in Steps 1–3. Expected: every target file exists, and `#settings` matches the spec's `## Settings` heading.

- [ ] **Step 5: Commit**

```bash
git add PRODUCT.md .impeccable/surfaces/portal.md docs/ux/ui-ux-vision.md docs/superpowers/specs/2026-11-28-skill-and-mcp-server-stores-design.md
git commit -m "docs: record the control room's product truth and direction contract"
```

### Task 10: Verify step 1

**Files:** none, unless a check fails.

- [ ] **Step 1: Run the gates**

Run: `npm run check && npm run coverage && npm run build`
Expected: exit 0, and both coverage summaries at or above 95% for lines, statements, branches and functions.

- [ ] **Step 2: Check the budgets**

Run (Bash): `for f in dist/web/assets/*.css dist/web/assets/*.js; do printf '%7d %s\n' "$(gzip -c "$f" | wc -c)" "$f"; done`
Expected: the CSS is at most 10,240 bytes gzipped, and the entry script at most 81,920.

- [ ] **Step 3: Run the shell's browser test**

Run `npm start` in one terminal, then `npm run test:browser`.
Expected: PASS.

- [ ] **Step 4: Look at the result.**
  - Write a throwaway Playwright script that serves `dist/web` and stubs `/api/*` with the component tests' fixtures.
  - Capture these screens at 1080 × 720 and 1440 × 900: open issues, an issue opened in place, Active Sessions with a task open, Statistics, and a run expanded in Active runs.
  - Check them against the spec's Visual identity and Status families: the tokens, the chip families, compact rows and roomy reading regions. Only decisions may be amber, and nothing may scroll sideways.
  - Fix what that first look shows, recapture once, then delete the script.

- [ ] **Step 5: Commit any fixes,** with a message that names what changed.
