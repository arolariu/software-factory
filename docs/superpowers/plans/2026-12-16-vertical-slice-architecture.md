# Vertical Slice Architecture & Clean-Code Restructuring Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reorganize `src/{shared,server,web}` (667 files) into a strict Tier-First, Flat-Peer Vertical Slice Architecture with colocated routes/schemas/stores/views, dedicated `constants.ts` modules, JSDoc on exported configurations and methods, and every non-test source file capped at `<= 1,000` lines while preserving 100% behavioral parity and both `95%` coverage gates.

**Architecture:** Preserve `src/shared/`, `src/server/`, and `src/web/` as strict TypeScript/Vite compiler boundaries, separating a thin, acyclic kernel (`src/shared/core/`, `src/server/core/`, `src/web/shell/`) from flat capability slices (`slices/<slice>/`). Consolidate duplicated Fastify route/CSRF/problem/SSE plumbing once in `src/server/core/http/`, move cross-slice wiring and background worker loops out of `identity/portal.ts` into `src/server/core/composition/`, decompose all 20+ oversized (`> 1,000` LOC) implementation files into single-responsibility modules, and roll out across five dependency-ordered waves so every task stays buildable and green.

**Tech Stack:** Node `24.22.3`, npm `12.2.3`, TypeScript `6.0.3` (`strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`), Fastify `5.12.8`, `better-sqlite3` `13.2.0`, TypeBox `1.4.7`, Svelte `5.58.0` runes, Vite `8.3.8`, Vitest `5.1.1` (Node + Playwright Chromium), Playwright `1.65.1`. Zero new npm or Cargo dependencies.

**Spec:** [docs/superpowers/specs/2026-12-16-vertical-slice-architecture-design.md](../specs/2026-12-16-vertical-slice-architecture-design.md)

## Global Constraints

- Pin Node `24.22.3` and npm `12.2.3`; add zero new runtime or dev dependencies (`package.json` / `package-lock.json` unchanged).
- Preserve 100% behavioral, wire, URL, cookie, CSRF, status-code, problem-code, and SQLite schema parity. Never rename, edit, or reorder the 45 merged SQL migrations (`001`–`014` and `202612*`, schema `v45`).
- Enforce `<= 1,000` lines on every non-test, non-SQL file under `src/` (excluding `*.test.ts`, `*.e2e.test.ts`, and global token stylesheet `src/web/portal.css`); target `250–700` lines when splitting monoliths. Test files (`*.test.ts`, `*.e2e.test.ts`) have **no line-count limit**.
- Add dedicated `constants.ts` files (`SCREAMING_SNAKE_CASE` exports with JSDoc explaining units/invariants) in `core/`, `shell/`, and every slice that defines magic timeouts, limits, regexes, storage keys, or reason/problem maps.
- Add concise JSDoc (`/** ... */`) on all exported functions, module factories, route registrars, configuration/options interfaces, and non-trivial constants. Do not add pass-through `index.ts` barrel files.
- Enforce SQLite single-slice write ownership (ADR 0021 Rule 12): no slice may execute `INSERT`, `UPDATE`, `DELETE`, or DDL on another slice's tables; cross-slice atomic writes invoke synchronous store ports inside the shared `db.transaction(...)` boundary, and vault writes compensate failed SQLite commits.
- Keep `core/` and `shell/` strictly acyclic (`core/` and `shell/` never import `slices/`, outside composition roots `src/server/core/composition/` and `src/web/shell/AppShell.svelte`). Keep runtime-name branches confined to `src/server/slices/runs/runtimes/{github-managed,factory-managed,byoc}/` and `src/server/slices/jobs/runtimes/` (ADR 0010).
- Update `.containerignore` in **every** task that adds, moves, or deletes files/folders under `src/` (every new directory requires `!path/` followed by `path/**` before `!path/file` lines; deleted paths must be removed).
- Keep `src/server/main.ts` (`-> dist/server/main.js`) and `src/web/{index.html,main.ts,portal.css}` at their root paths. Update `Containerfile` and `scripts/*.sh` atomically in the exact task that moves any referenced file.
- Separate `95%` lines, statements, functions, and branches coverage thresholds on both server/shared (`vitest.config.ts`) and portal UI (`vitest.ui.config.ts`), plus `npm run check`, must stay green at the end of every wave.
- Every commit message must end with `Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>`.

## Review Focus

1. **Orphaned live SSE streams on `/api/auth/logout` or Fastify `preClose` after splitting `routes.ts`:** Moving logout into `slices/identity/routes.ts` while run activity (`/api/runs/:id/activity/stream`) and telemetry (`/api/telemetry/stream`) live in separate route modules MUST still immediately close streams bound to that `sessionId` on logout and close all streams on server shutdown via `SseSessionRegistry` (pinned in Tasks 2, 3, 5, and 15).
2. **Browser bundle contamination or broken lazy-loaded page chunks in Vite:** Moving shared contracts and slice UI modules MUST never import `src/server/**` runtime modules from `src/web/**` and MUST preserve `AppShell.svelte` dynamic `import('../slices/<slice>/<Slice>Page.svelte')` chunk splitting without circular dependencies (pinned in Tasks 1, 4, and 16).
3. **Broken production container or Tauri desktop sidecar staging from stale `dist/server/...` or `.sql` paths:** Relocating SQL migrations (`build-artifacts.sh`) and dev-only modules (`copilot-access.js`, `desktop-sidecar.js`, `copilot-*-trial.js`, `prove-team-runs.js`, `proof-steps.js`) MUST update `Containerfile`, `scripts/package-desktop-sidecar.sh`, and operational `scripts/*.sh` in the same task so `npm run build` succeeds and production stripping never misses a file or fails `rm` (pinned in Tasks 3, 5, 6, 13, 15, and 16).
4. **Broken SQLite transaction atomicity or vault compensation when decomposing monolith stores:** Splitting `artifact-github.ts`, `run-store.ts`, `byoc/module.ts`, and `identity/portal.ts` MUST preserve synchronous `db.transaction(...).immediate()` atomicity across paired tables (`artifact_effects` + `attachment_batches`, `management_*` + `portal_sessions`, customization stores + `management_audit`) and delete newly written vault entries if SQLite commits fail (pinned in Tasks 5, 7, 10, and 14).
5. **v8 `95%` function/branch coverage drop from dead compatibility shims or pass-through wrappers:** Temporary re-export shims used between waves MUST carry zero untested wrapper functions and MUST be completely deleted in Task 16 so neither `vitest.config.ts` nor `vitest.ui.config.ts` dips below `95%` (pinned in Tasks 1–16).

---

## Delivery Waves & File Map

Use these shell helpers in Git Bash from the repository root during execution:

```bash
server_test() { npx vitest run "$@"; }
ui_test()     { npx vitest run --config vitest.ui.config.ts "$@"; }
```

| Wave | Tasks | Scope |
|---|---|---|
| **Wave 1** | Tasks 1–4 | Architecture guardrail harness, `src/shared/core/`, `src/server/core/` (`http`, `security`, `provider`, `copilot`, `persistence`, `telemetry`, `bootstrap`, `app`), `src/web/shell/` |
| **Wave 2** | Tasks 5–6 | `identity`, `settings` (decomposing `Management.svelte` [1,540 LOC]), `overview`, `information` |
| **Wave 3** | Tasks 7–9 | `agents`, `skills` (decomposing `SkillDetail.svelte` [1,158 LOC]), `plugins`, `mcp-servers`, `loadouts`, `runners` (decomposing `byoc/module.ts` [1,687 LOC]), `mcp-gateway` |
| **Wave 4** | Tasks 10–13 | `artifacts` (decomposing `artifact-github.ts` [3,871 LOC]), `repositories`, `pull-requests`, `workbench`, `issues` (decomposing `IssuesPage.svelte` [1,823 LOC]), `jobs` (decomposing `JobsPage.svelte` [2,350 LOC], `scheduler.ts` [1,337 LOC], `store.ts` [1,112 LOC]), `tasks` |
| **Wave 5** | Tasks 14–16 | `runs` (decomposing `run-store.ts` [2,046 LOC], `local-sessions.ts` [2,204 LOC], `engine.ts` [1,887 LOC], `normalize.ts` [1,361 LOC], `module.ts` [1,349 LOC], `commands.ts` [999 LOC], factory-managed 1k+ files, `RunDetailPage.svelte` [1,550 LOC], `RunActivityTab.svelte` [1,098 LOC]), `insights`, `src/server/core/composition/`, legacy folder deletion, whole-`src/` architecture enforcement, ADR `0032` & docs |

---

### Task 1: Architecture Guardrail Harness & Shared Core Kernel (`src/shared/core/`)

**Files:**
- Create: `src/server/core/architecture-rules.ts`, `src/server/core/architecture-rules.test.ts`
- Create: `src/shared/core/constants.ts`, `src/shared/core/types.ts`, `src/shared/core/opaque-id.ts`, `src/shared/core/schemas.ts`, `src/shared/core/schemas.test.ts`, `src/shared/core/line-diff.ts`, `src/shared/core/line-diff.test.ts`, `src/shared/core/telemetry-schemas.ts`, `src/shared/core/telemetry-schemas.test.ts`
- Modify: `src/shared/api/opaque-id.ts`, `src/shared/api/schemas.ts`, `src/shared/api/telemetry-schemas.ts`, `src/shared/line-diff.ts` (type/const re-exports to `src/shared/core/*` until legacy callers migrate in Waves 2–5)
- Delete: `src/shared/line-diff.test.ts`, `src/shared/api/telemetry-schemas.test.ts` (moved to `src/shared/core/`)
- Modify: `.containerignore`

**Interfaces:**
- Produces:
  - `src/server/core/architecture-rules.ts`:
    - `scanArchitectureViolations(options: { rootDir: string; scopedDirs?: readonly string[]; maxImplementationLines?: number }): ArchitectureViolation[]` checking: (1) non-test, non-SQL files `<= 1,000` lines (excluding `src/web/portal.css`), (2) no `index.ts` files, (3) `src/web/**` (excluding `*.e2e.test.ts`) never imports `src/server/**`, (4) `core/` and `shell/` (excluding `server/core/composition/**` and `web/shell/AppShell.svelte`) never import `slices/`, and (5) `server/slices/<A>/**` (excluding standalone CLI/proof/trial entrypoints) never imports `server/slices/<B>/{store,routes}` internals.
  - `src/shared/core/constants.ts`: `OPAQUE_ID_SEGMENT`, `OPAQUE_ID_PATTERN`, `HTTPS_URL_PATTERN`, `ISO_UTC_DATETIME_PATTERN`, `REASON_CODE_PATTERN`, `PAGINATION_LIMIT_PATTERN`, `MAX_URL_LENGTH` (`4096`), `MAX_CURSOR_LENGTH` (`2048`), `MAX_REASON_CODE_LENGTH` (`80`).
  - `src/shared/core/schemas.ts`: `strictObject`, `nullable`, `names`, `id`, `at`, `urlSchema`, `reasonCodeSchema`, `pagination`, `page`, `listOf`, `snapshot`, `available`, `unavailable`, `availability`, `availablePage`, `EmptySchema`, `ByIdParams`, `ByKeyParams`, `PagingQuery`, `HealthSchema`, `BuildSchema`, `ApiProblemSchema`, `type ApiProblem`.
  - `src/shared/core/types.ts`: `Requester` (`{ readonly id: string }`), `MaybePromise<T>`.

- [ ] **Step 1: Write failing architecture-rule and shared-core tests**

In `src/server/core/architecture-rules.test.ts`, test `scanArchitectureViolations` against synthetic temp trees (a `1,001`-line `.ts` file fails, a `2,500`-line `.test.ts` file passes, `index.ts` fails, `web -> server` non-e2e import fails, `core -> slices` import fails, `slices/a -> slices/b/store` fails) and against live migrated paths `['src/shared/core', 'src/server/core']`. In `src/shared/core/schemas.test.ts`, assert `Value.Check` on `id`, `at`, `snapshot`, `availability`, `ApiProblemSchema`, `HealthSchema`, and `BuildSchema`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `server_test src/server/core/architecture-rules.test.ts src/shared/core/schemas.test.ts`
Expected: FAIL (missing modules).

- [ ] **Step 3: Implement `architecture-rules.ts` and `src/shared/core/*` with JSDoc & `.containerignore` entries**

Move `opaque-id`, `line-diff`, `telemetry-schemas`, and shared TypeBox primitives into `src/shared/core/` with `constants.ts` and full JSDoc. Re-export those symbols from `src/shared/api/{opaque-id,schemas,telemetry-schemas}.ts` and `src/shared/line-diff.ts` without wrapper functions so existing callers stay green and coverage is unaffected. Update `.containerignore`.

- [ ] **Step 4: Run verification**

Run: `server_test src/server/core/architecture-rules.test.ts src/shared/ && npm run check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add .containerignore src/server/core/ src/shared/
git commit -m "refactor(core): add architecture guardrails and shared core kernel" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 2: Server HTTP Kernel, SSE Session Registry, Security & Provider Primitives (`src/server/core/{http,security,provider,copilot}/`)

**Files:**
- Create: `src/server/core/constants.ts`
- Create: `src/server/core/http/constants.ts`, `src/server/core/http/problems.ts`, `src/server/core/http/problems.test.ts`, `src/server/core/http/navigation.ts`, `src/server/core/http/navigation.test.ts`, `src/server/core/http/sse-registry.ts`, `src/server/core/http/sse-registry.test.ts`, `src/server/core/http/guards.ts`, `src/server/core/http/guards.test.ts`, `src/server/core/http/route-builder.ts`, `src/server/core/http/route-builder.test.ts`
- Create: `src/server/core/security/constants.ts`, `src/server/core/security/digest.ts`, `src/server/core/security/hidden-characters.ts`, `src/server/core/security/hidden-characters.test.ts`, `src/server/core/security/network-guard.ts`, `src/server/core/security/network-guard.test.ts`, `src/server/core/security/zip-archive.ts`, `src/server/core/security/zip-archive.test.ts`, `src/server/core/security/text-neutralizer.ts`, `src/server/core/security/text-neutralizer.test.ts`, `src/server/core/security/customization-audit.ts`, `src/server/core/security/customization-audit.test.ts`
- Create: `src/server/core/provider/constants.ts`, `src/server/core/provider/http.ts`, `src/server/core/provider/github-rest.ts`, `src/server/core/provider/github-rest.test.ts`
- Create: `src/server/core/copilot/constants.ts`, `src/server/core/copilot/runtime.ts`, `src/server/core/copilot/runtime.test.ts`
- Modify: legacy files (`src/server/digest.ts`, `src/server/provider-http.ts`, `src/server/http/{problems,navigation}.ts`, `src/server/capabilities/{hidden-characters,network-guard,zip-archive,audit}.ts`, `src/server/runs/github/rest.ts`, `src/server/identity/copilot-runtime.ts`) to re-export from `src/server/core/**` until Waves 2–5 delete them; move their `.test.ts` files to `src/server/core/**`
- Modify: `.containerignore`

**Interfaces:**
- Consumes: `src/shared/core/{constants,schemas,types}.ts`.
- Produces:
  - `createSseSessionRegistry(): SseSessionRegistry` with `track(sessionId: string | undefined, close: () => void): () => void`, `closeForSession(sessionId: string): void`, and `closeAll(): void` (wired to Fastify `preClose` and `/api/auth/logout` — **Review Focus #1**).
  - `createSessionGuards(deps: { origin: string; resolveRequester(sid: string): MaybePromise<Requester | null>; verifyCsrf(sid: string, token: string): MaybePromise<boolean> }): HttpSessionGuards` providing `readSessionId(req)`, `setSessionCookie(reply, sid)`, `clearSessionCookie(reply)`, `optionalRequester(req)`, `requireRead(req)`, `requireWrite(req)` (replacing duplicated auth/CSRF helpers in `routes.ts`, `byoc-routes.ts`, `capability-routes.ts`, and `management-routes.ts`).
  - `createRouteRegistrar(app: FastifyInstance): RouteRegistrar` providing typed `route(method, url, parts, handler)`, `sendJson(reply, status, schema, output)`, and `sendAccepted(reply, location, schema, output)` with `Cache-Control: no-store`, `exposeHeadRoute: false` on `GET`, optional `{}` body preValidation, and `sendProblem` error handling.

- [ ] **Step 1: Write failing tests for `sse-registry`, `guards`, and `route-builder`**

Assert in `sse-registry.test.ts` that `closeForSession('sid-1')` closes all `'sid-1'` streams while leaving `'sid-2'` and anonymous streams open, and `closeAll()` closes every stream idempotently. Assert in `guards.test.ts` and `route-builder.test.ts` that `requireWrite` rejects missing/mismatched `Origin` or invalid `X-CSRF-Token` with `CSRF_INVALID`, `sendJson` rejects schema-mismatched server output with `INTERNAL_ERROR` (`500`), and `GET` routes set `Cache-Control: no-store` without exposing duplicate `HEAD` handlers.

- [ ] **Step 2: Run tests to verify they fail**

Run: `server_test src/server/core/http/`
Expected: FAIL (missing modules).

- [ ] **Step 3: Implement `server/core/{constants,http,security,provider,copilot}` with `constants.ts` and JSDoc**

Extract all inline constants (`SESSION_COOKIE_NAME = 'factory_session'`, `CSRF_HEADER_NAME = 'x-csrf-token'`, `SESSION_ID_PATTERN`, `SMALL_JSON_BODY_LIMIT = 256 * 1024`, `DESKTOP_ORIGIN = 'https://factory.localhost'`, `DEFAULT_GITHUB_CLIENT_ID`, SSRF CIDR ranges, Copilot CLI isolation env vars) into their respective `constants.ts`. Move security, provider, and Copilot runtime modules + tests, re-exporting from old locations. Update `.containerignore`.

- [ ] **Step 4: Run verification**

Run: `server_test src/server/core/ && npm run check`
Expected: PASS; `architecture-rules.test.ts` passes on `src/server/core`.

- [ ] **Step 5: Commit**

```bash
git add .containerignore src/server/
git commit -m "refactor(server-core): unify HTTP route builder, SSE registry, security, and provider primitives" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 3: Server Persistence Kernel, Telemetry Core & Fastify App Factory (`src/server/core/{persistence,telemetry,bootstrap,app}/`)

**Files:**
- Move: `src/server/persistence/*.sql` (all 45 SQL files untouched) -> `src/server/core/persistence/migrations/*.sql`
- Create: `src/server/core/persistence/constants.ts`, `src/server/core/persistence/open.ts`, `src/server/core/persistence/open.test.ts`, `src/server/core/persistence/open.image.test.ts`, `src/server/core/persistence/instance-lock.ts`, `src/server/core/persistence/instance-lock.test.ts`, `src/server/core/persistence/migrations.ts`, `src/server/core/persistence/migrations.test.ts`
- Create: `src/server/core/telemetry/constants.ts`, `src/server/core/telemetry/{config,domain,errors,fastify,logger,sanitize,sdk,sink,sqlite,routes}.ts` + `exporters/{otlp-builders,browser-ingest,exporters}.ts` (splitting 919-line `exporters.ts` well below `1,000` LOC) + colocated `.test.ts`
- Create: `src/server/core/bootstrap.ts`, `src/server/core/app.ts`, `src/server/core/app.test.ts`
- Modify: `src/server/main.ts`, `scripts/build-artifacts.sh`, `scripts/container-smoke.sh`, `.containerignore` (plus thin re-exports in `src/server/{bootstrap,build-app}.ts` and `src/server/telemetry/*` until callers finish migrating; delete old moved `.test.ts` and `.sql` files from `src/server/persistence/` and `src/server/telemetry/`)

**Interfaces:**
- Consumes: `SseSessionRegistry`, `RouteRegistrar`, `sendProblem` from `src/server/core/http/`; `TelemetrySchemas` from `src/shared/core/telemetry-schemas.ts`.
- Produces:
  - `src/server/core/persistence/migrations.ts`: `schemaVersion` (`45`), `migrate(db)`, `hasCurrentSchema(db)` reading `./migrations/<file>.sql`.
  - `src/server/core/telemetry/routes.ts`: `registerTelemetryRoutes(app, options)` registering `/api/telemetry/{config,ingest,recent,stream}` and tracking SSE streams in `SseSessionRegistry`.
  - `src/server/core/app.ts`: `buildApp(options: BuildAppOptions): Promise<FastifyInstance>` owning `sseRegistry` (`app.addHook('preClose', () => sseRegistry.closeAll())`).

- [ ] **Step 1: Write failing tests for relocated migrations path, split telemetry exporters, and `app.ts` `preClose` SSE drain**

Update `src/server/core/persistence/migrations.test.ts` to import `src/server/core/persistence/migrations.js` (`schemaVersion === 45`), add `exporters.test.ts` & `routes.test.ts` under `src/server/core/telemetry/`, and assert in `src/server/core/app.test.ts` that closing the Fastify app invokes `sseRegistry.closeAll()`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `server_test src/server/core/persistence/migrations.test.ts src/server/core/app.test.ts`
Expected: FAIL.

- [ ] **Step 3: Move SQL migrations, split `telemetry/exporters.ts`, create `core/{bootstrap,app}.ts`, and update `build-artifacts.sh` & `container-smoke.sh`**

Move all 45 `.sql` files verbatim into `src/server/core/persistence/migrations/`. Update `scripts/build-artifacts.sh` to `mkdir -p dist/server/core/persistence/migrations && cp src/server/core/persistence/migrations/*.sql dist/server/core/persistence/migrations/` and update `scripts/container-smoke.sh` (`fixture=src/server/core/persistence/open.image.test.ts`). Split `exporters.ts` into `exporters/{otlp-builders,browser-ingest,exporters}.ts` with `constants.ts` and JSDoc. Update `.containerignore`.

- [ ] **Step 4: Run verification**

Run: `server_test src/server/core/ src/server/main.test.ts src/server/main-telemetry.test.ts && npm run check && npm run build`
Expected: PASS; `dist/server/core/persistence/migrations/` contains all 45 `.sql` files (**Review Focus #3**).

- [ ] **Step 5: Commit**

```bash
git add .containerignore scripts/build-artifacts.sh scripts/container-smoke.sh src/server/
git commit -m "refactor(server-core): relocate persistence migrations, split telemetry exporters, and add app kernel" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 4: Web Shell Reorganization & Browser Telemetry Split (`src/web/shell/`)

**Files:**
- Create: `src/web/shell/constants.ts`
- Move/Create under `src/web/shell/`:
  - `http/client.ts` (+ `client.test.ts`, from `src/web/portal-read.ts`)
  - `routing/{routes,navigation.svelte,scope,commands,access}.ts` (+ `.test.ts`)
  - `layout/{Rail,RailCredits,rail-credits,TopBar,PageHeader,PaneDivider,ScopePicker,AccountMenu,SignedOutPanel,PlaceholderPage,Freshness,freshness}.*` (+ `.test.ts`)
  - `feedback/{Toast,ToastHost,toast,toasts.svelte,CommandPalette,ShortcutsDialog,ShortcutSetting}.*` (+ `.test.ts`)
  - `telemetry/{constants,actions,fetch,logger}.ts` + `telemetry/bootstrap/{instrumentation,transport,bootstrap}.ts` (splitting 936-line `src/web/telemetry/bootstrap.ts` well below `1,000` LOC) + `telemetry.test.ts`, `telemetry.e2e.test.ts`
  - `ui/{StatusChip,status-families,MarkdownPreview,MermaidDiagram,markdown,When,when,clock.svelte,units,FileTree,file-tree,Coverage,ShareRing,ReportFrame,icons,keys,preferences.svelte}.*` (+ `.test.ts`, consolidating `src/web/format/*`, `src/web/status/*`, `src/web/markdown.ts`, `src/web/ReportFrame.svelte`)
  - Move `src/web/AppShell.svelte`, `src/web/AppShell.test.ts`, `src/web/AppShell.e2e.test.ts` -> `src/web/shell/` (updating `src/web/main.ts` to mount `./shell/AppShell.svelte`)
- Delete: `src/web/format/`, `src/web/status/`, `src/web/telemetry/`, `src/web/markdown.ts`, `src/web/markdown.test.ts`, `src/web/portal-read.ts`, `src/web/ReportFrame.svelte`, and flat pre-move `src/web/shell/*` files replaced by subfolders
- Modify: imports across `src/web/**`, `src/server/core/architecture-rules.test.ts` (add `'src/web/shell'` to enforced directories), `.containerignore`

**Interfaces:**
- Produces:
  - `src/web/shell/constants.ts`: `SCOPE_STORAGE_KEY`, `LAST_WORKBENCH_STORAGE_KEY`, `RUNNERS_POLL_MS` (`30_000`), `ACCESS_CHECK_INTERVAL_MS`, shortcut & pane defaults.
  - `src/web/shell/http/client.ts`: `PortalReadError`, `readPortal`, `readOwner`, `readCopilotCatalog`, `accessProblem`, `problemCode`, `problemFields`, `requestVersion`.
  - Clean `src/web/shell/{routing,layout,feedback,telemetry,ui}/` submodules with JSDoc and zero imports from `src/web/slices/**` outside `AppShell.svelte`.

- [ ] **Step 1: Extend `architecture-rules.test.ts` to include `'src/web/shell'` and verify failure before migration**

Add `'src/web/shell'` to `scopedDirs` in `src/server/core/architecture-rules.test.ts` and assert `src/web/shell/constants.ts` and `src/web/shell/http/client.ts` exist and stay `<= 1,000` lines with zero `server` imports (**Review Focus #2**).

- [ ] **Step 2: Run tests to verify failure**

Run: `server_test src/server/core/architecture-rules.test.ts`
Expected: FAIL.

- [ ] **Step 3: Organize `src/web/shell/` subfolders, split `telemetry/bootstrap.ts`, extract `shell/constants.ts`, add JSDoc, and update imports & `.containerignore`**

Move shell, format, status, markdown, `portal-read`, `ReportFrame`, and browser telemetry files into `src/web/shell/{http,routing,layout,feedback,telemetry,ui}/`, update all relative imports across `src/web/**`, and update `.containerignore`.

- [ ] **Step 4: Run Wave 1 full verification gate**

Run: `server_test src/server/core/architecture-rules.test.ts && ui_test src/web/shell/ src/web/main.test.ts src/web/theme.test.ts src/web/type-floor.test.ts && npm run check`
Expected: PASS across server rules, browser Vitest, TypeScript, and `svelte-check`.

- [ ] **Step 5: Commit**

```bash
git add .containerignore src/server/core/architecture-rules.test.ts src/web/
git commit -m "refactor(web-shell): organize shell kernel, UI primitives, and split browser telemetry" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 5: `identity` Slice (`src/shared/slices/identity/`, `src/server/slices/identity/`)

**Files:**
- Create: `src/shared/slices/identity/{constants,schemas,schemas.test}.ts`
- Move/Create under `src/server/slices/identity/`: `constants.ts`, `types.ts`, `records.ts`, `store.ts`, `credentials.ts` (+ `.test.ts`), `github-hosts.ts` (+ `.test.ts`), `oauth.ts` (+ `.test.ts`), `device-flow.ts` (+ `.test.ts`), `runner-grants.ts` (+ `.test.ts`), `copilot-access.ts` (+ `.test.ts`), `copilot-catalog.ts` (+ `.test.ts`), `module.ts` (+ `.test.ts`), `routes.ts` (+ `routes.test.ts`)
- Modify: `src/server/http/routes.ts` (delegate auth/me/copilot-account routes to `registerIdentityRoutes`), `src/server/identity/portal.ts` (import from `../slices/identity/*`), `Containerfile`, `scripts/package-desktop-sidecar.sh`, `scripts/check-copilot-access.sh`, `src/server/core/architecture-rules.test.ts`, `.containerignore`
- Delete: migrated files from `src/server/identity/` (leaving only `portal.ts`, `portal.test.ts`, `portal-hydration.test.ts`, `work-item-draft.*`, `visual-evidence-policy.*` until Waves 4–5)

**Interfaces:**
- Consumes: `RouteRegistrar`, `HttpSessionGuards`, `SseSessionRegistry` from `src/server/core/http/`; `startCopilotRuntime` from `src/server/core/copilot/runtime.ts`.
- Produces:
  - `createIdentity(options): IdentityModule` in `src/server/slices/identity/module.ts`.
  - `registerIdentityRoutes(app, options: { identity: IdentityPort; guards: HttpSessionGuards; sseRegistry: SseSessionRegistry; preSession?: ...; onRepositoryConnected?: (requester: Requester, connectionId: string) => void | Promise<void> }): void` in `src/server/slices/identity/routes.ts`.

- [ ] **Step 1: Write failing `identity/routes.test.ts` & schema tests**

Test `registerIdentityRoutes` in isolation: `GET /api/auth/csrf`, `POST /api/auth/:provider/start`, `GET /auth/:provider/callback` invoking `onRepositoryConnected`, `POST /api/auth/logout` calling `sseRegistry.closeForSession(sid)` and clearing cookie (**Review Focus #1**), `GET /api/me`, `GET /api/copilot/accounts`, `PUT /api/copilot/accounts/default`, `POST /api/copilot/accounts/:id/catalog`, plus vault compensation in `credentials.test.ts` (**Review Focus #4**).

- [ ] **Step 2: Run tests to verify failure**

Run: `server_test src/server/slices/identity/routes.test.ts src/shared/slices/identity/schemas.test.ts`
Expected: FAIL.

- [ ] **Step 3: Move `identity` modules, extract `constants.ts` & JSDoc, wire `registerIdentityRoutes`, and update `Containerfile` & desktop/access scripts**

Update `Containerfile` (`rm dist/server/slices/identity/copilot-access.js ...`), `scripts/package-desktop-sidecar.sh` (`$stage/dist/server/slices/identity/copilot-access.js`), and `scripts/check-copilot-access.sh` (`$root/dist/server/slices/identity/copilot-access.js`) (**Review Focus #3**). Add `'src/shared/slices/identity'` and `'src/server/slices/identity'` to `architecture-rules.test.ts`, and update `.containerignore`.

- [ ] **Step 4: Run verification**

Run: `server_test src/shared/slices/identity/ src/server/slices/identity/ src/server/http/routes.test.ts src/server/core/architecture-rules.test.ts && npm run check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add .containerignore Containerfile scripts/check-copilot-access.sh scripts/package-desktop-sidecar.sh src/shared/ src/server/
git commit -m "refactor(identity): extract vertical slice for auth, grants, vault, and copilot accounts" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 6: `settings`, `overview` & `information` Slices + `Management.svelte` (1,540 LOC) Decomposition

**Files:**
- Create: `src/shared/slices/settings/{constants,schemas}.ts` (moving `src/shared/api/management-schemas.ts`)
- Move/Create under `src/server/slices/settings/`: `constants.ts`, `types.ts`, `setup.ts` (+ `.test.ts`), `owner.ts` (+ `.test.ts`), `owner-rebind.ts` (+ `.test.ts`), `operator.ts` (+ `.test.ts`), `authorization.ts` (+ `.test.ts`), `instance.ts` (+ `.test.ts`), `settings.ts` (+ `.test.ts`), `vault-key.ts` (+ `.test.ts`), `desktop-sidecar.ts` (+ `.test.ts`, `desktop-targets.test.ts`), `module.ts`, `routes.ts` (+ `routes.test.ts`, setup/claim/flows/settings/repository-disconnect routes from `management-routes.ts`)
- Create under `src/web/slices/settings/`: `constants.ts`, `types.ts`, `api.ts`, `SettingsPage.svelte` (`< 450` LOC), `components/SetupClaimPanel.svelte`, `components/ConnectionsSettingsTab.svelte`, `components/AgenticSettingsTab.svelte`, `components/RuntimesSettingsTab.svelte`, `SettingsPage.test.ts` (moved from `src/web/settings/Management.test.ts`)
- Move: `src/web/overview/*` -> `src/web/slices/overview/` (+ `constants.ts`); `src/web/information/*` -> `src/web/slices/information/` (+ `constants.ts`)
- Delete: `src/web/overview/`, `src/web/information/`, `src/web/settings/Management.svelte`, `src/web/settings/Management.test.ts`, `src/shared/api/management-schemas.ts`, and moved files from `src/server/management/` (keeping only `runtime.ts` + `runtime.test.ts` until composition moves in Task 16)
- Modify: `src/web/shell/AppShell.svelte`, `Containerfile`, `scripts/package-desktop-sidecar.sh`, `src/server/core/architecture-rules.test.ts`, `.containerignore`

**Interfaces:**
- Consumes: `RouteRegistrar` & `HttpSessionGuards` from `src/server/core/http/`; synchronous session-revocation port from `identity` so `setup.ts`/`owner-rebind.ts` clear `portal_sessions` inside one `db.transaction(...)` (**Review Focus #4**).
- Produces:
  - `registerSettingsRoutes(app, options)` in `src/server/slices/settings/routes.ts` (`/api/setup/*`, `/api/management/*`).
  - `SettingsPage.svelte` (`<= 1,000` LOC) + 4 focused tab/setup child components; `OverviewPage.svelte`; `InformationPage.svelte`.

- [ ] **Step 1: Write failing `settings/routes.test.ts` and update `SettingsPage.test.ts` imports**

Verify `/api/setup/status`, `/api/setup/pair`, `/api/management/flows/*`, `/api/management/settings`, and `/api/management/repositories/:id/disconnect` on `registerSettingsRoutes`, and verify `SettingsPage.svelte` renders setup, Connections, Agentic, and Runtimes tabs identically.

- [ ] **Step 2: Run tests to verify failure**

Run: `server_test src/server/slices/settings/routes.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `settings`, `overview`, and `information` slices, decompose `Management.svelte` (1,540 LOC -> 5 files `< 450` LOC each), and update `Containerfile` & `package-desktop-sidecar.sh`**

Update `Containerfile` (`rm ... dist/server/slices/settings/desktop-sidecar.js ...`) and `scripts/package-desktop-sidecar.sh` (`[[ -f $stage/dist/server/slices/settings/desktop-sidecar.js ]]`) (**Review Focus #3**). Add JSDoc and `constants.ts` across all three slices, register in `architecture-rules.test.ts`, and update `.containerignore`.

- [ ] **Step 4: Run Wave 2 verification**

Run: `server_test src/server/slices/settings/ src/server/core/architecture-rules.test.ts && ui_test src/web/slices/settings/ src/web/slices/overview/ src/web/slices/information/ && npm run check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add .containerignore Containerfile scripts/package-desktop-sidecar.sh src/shared/ src/server/ src/web/
git commit -m "refactor(settings,overview,information): migrate vertical slices and decompose Management.svelte" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 7: `agents`, `skills` & `plugins` Slices + `SkillDetail.svelte` (1,158 LOC) Decomposition

**Files:**
- Create `agents` slice:
  - `src/shared/slices/agents/{constants,format,format.test,schemas,schemas.test}.ts`
  - `src/server/slices/agents/{constants,builtins,git-mirror,git-mirror.test,store,store.test,generation,generation.test,agent-scripts.test,module,routes,routes.test}.ts`
  - `src/web/slices/agents/{constants,api,AgentsPage.svelte,AgentDetail.svelte,AgentEditor.svelte,AgentSource.svelte,AgentsPage.test.ts}`
- Create `skills` slice:
  - `src/shared/slices/skills/{constants,skill-name,schemas,schemas.test}.ts`
  - `src/server/slices/skills/{constants,builtins,format,format.test,store,store.test,generation,generation.test,module,routes,routes.test}.ts`
  - `src/web/slices/skills/{constants,api,inspection,inspection.test,infographic,infographic.test,SkillsPage.svelte,SkillEditor.svelte,SkillDetail.svelte,SkillsPage.test.ts}` + `components/{SkillFileBrowser,SkillInfographicPanel,SkillVersionDiff}.svelte` (decomposing 1,158-line `SkillDetail.svelte` well below `1,000` LOC)
- Create `plugins` slice:
  - `src/shared/slices/plugins/{constants,schemas,schemas.test}.ts`
  - `src/server/slices/plugins/{constants,format,format.test,store,store.test,module,routes,routes.test}.ts`
  - `src/web/slices/plugins/{constants,api,PluginsPage.svelte,PluginIde.svelte,PluginsPage.test.ts}`
- Modify: `src/web/shell/AppShell.svelte`, `src/server/core/architecture-rules.test.ts`, `.containerignore`
- Delete: migrated agent/skill/plugin files from `src/shared/`, `src/server/capabilities/`, and `src/web/settings/`

**Interfaces:**
- Consumes: `server/core/security/{hidden-characters,zip-archive,customization-audit}.ts`, `server/core/copilot/runtime.ts`, `server/core/http/{route-builder,guards}.ts`, `web/shell/http/client.ts`.
- Produces:
  - `AgentStore` + `registerAgentRoutes` (`/api/capabilities/agents*`, `SMALL_BODY_LIMIT`).
  - `SkillStore` + `registerSkillRoutes` (`/api/capabilities/skills*`, `MAX_SKILL_BODY_BYTES = 8 * 1024 * 1024`).
  - `PluginStore` + `registerPluginRoutes` (`/api/capabilities/plugins*`, `MAX_PLUGIN_BODY_BYTES = 36 * 1024 * 1024`, `MAX_PLUGIN_ZIP_BODY_BYTES = 16 * 1024 * 1024`).

- [ ] **Step 1: Write failing route & schema tests for `agents`, `skills`, and `plugins`**

Assert route body limits, CSRF checks, built-in read-only `409 BUILT_IN_READ_ONLY` guards, plugin vault compensation (**Review Focus #4**), and `architecture-rules.test.ts` compliance on all 9 new slice folders (`SkillDetail.svelte` `< 600` LOC).

- [ ] **Step 2: Run tests to verify failure**

Run: `server_test src/server/slices/agents/routes.test.ts src/server/slices/skills/routes.test.ts src/server/slices/plugins/routes.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `agents`, `skills` (splitting `SkillDetail.svelte`), and `plugins` across `shared`, `server`, and `web` with `constants.ts` and JSDoc**

Split `src/server/capabilities/builtins.ts` cleanly into `agents/builtins.ts` and `skills/builtins.ts` (and `mcp-servers/builtins.ts` in Task 8). Decompose `SkillDetail.svelte` into `SkillDetail.svelte` + 3 focused child components. Update `.containerignore`.

- [ ] **Step 4: Run verification**

Run: `server_test src/shared/slices/{agents,skills,plugins}/ src/server/slices/{agents,skills,plugins}/ src/server/core/architecture-rules.test.ts && ui_test src/web/slices/{agents,skills,plugins}/ && npm run check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add .containerignore src/shared/ src/server/ src/web/
git commit -m "refactor(agents,skills,plugins): extract customization vertical slices and split SkillDetail.svelte" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 8: `mcp-servers` & `loadouts` Slices (Retiring `src/server/capabilities/` & `capability-routes.ts`)

**Files:**
- Create `mcp-servers` slice:
  - `src/shared/slices/mcp-servers/{constants,schemas,schemas.test}.ts`
  - `src/server/slices/mcp-servers/{constants,builtins,format,format.test,tool-definitions,tool-definitions.test,listing,listing.test,store,store.test,module,routes,routes.test}.ts`
  - `src/web/slices/mcp-servers/{constants,api,infographic,infographic.test,McpServersPage.svelte,McpServerDetail.svelte,McpServerEditor.svelte,McpTelemetryRibbon.svelte,McpServersPage.test.ts}` + `components/McpToolCatalogPanel.svelte` (keeping `McpServerDetail.svelte` [864 LOC] comfortably `< 650` LOC)
- Create `loadouts` slice:
  - `src/shared/slices/loadouts/{constants,schemas,schemas.test}.ts` (consolidating `src/shared/loadout-limits.ts` + loadout DTOs)
  - `src/server/slices/loadouts/{constants,default-store,default-store.test,run-store,run-store.test,module,routes,routes.test}.ts`
  - `src/web/slices/loadouts/{constants,api,DefaultLoadouts.svelte,DefaultLoadouts.test.ts}`
- Delete: `src/server/capabilities/` (entire folder), `src/server/http/capability-routes.ts`, `src/server/http/capability-routes.test.ts`, `src/shared/api/capability-schemas.*`, `src/shared/api/plugin-schemas.ts`, `src/shared/api/skill-name.ts`, `src/shared/agent-format.*`, `src/shared/loadout-limits.ts`, and migrated MCP/loadout/client files in `src/web/settings/`
- Modify: `src/web/shell/AppShell.svelte`, `src/web/slices/settings/components/AgenticSettingsTab.svelte`, `src/server/management/runtime.ts`, `src/server/core/architecture-rules.test.ts`, `.containerignore`

**Interfaces:**
- Consumes: `SkillStore`, `PluginStore` ports from Task 7; `createGuardedTransport` from `src/server/core/security/network-guard.ts`.
- Produces:
  - `McpServerStore`, `createMcpServersModule` (owning `listTools` + `LISTING_PROBLEM` mapping), `registerMcpServerRoutes` (`/api/capabilities/mcp-servers*`).
  - `LoadoutStore`, `RunLoadoutStore`, `registerLoadoutRoutes` (`/api/capabilities/loadouts*`).

- [ ] **Step 1: Write failing tests for `mcp-servers/routes.test.ts` and `loadouts/routes.test.ts`**

Cover MCP server import (`1.5 MiB` body limit), secret setting, remote tool listing (`TIMEOUT` -> `503 TEMPORARILY_UNAVAILABLE`, SSRF -> `502 PROVIDER_ERROR`), default loadout save/preview (`LOCAL_MCP_UNSUPPORTED`), and immutable per-run loadout pinning (`pinForRun`).

- [ ] **Step 2: Run tests to verify failure**

Run: `server_test src/server/slices/mcp-servers/routes.test.ts src/server/slices/loadouts/routes.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `mcp-servers` and `loadouts` slices, wire routes, delete `src/server/capabilities/`, and update `.containerignore`**

Extract `constants.ts` and add JSDoc across both slices, extract `McpToolCatalogPanel.svelte` so `McpServerDetail.svelte` stays well under `1,000` LOC, remove `src/server/capabilities/` and `capability-routes.ts`, and update `.containerignore`.

- [ ] **Step 4: Run verification**

Run: `server_test src/shared/slices/{mcp-servers,loadouts}/ src/server/slices/{mcp-servers,loadouts}/ src/server/core/architecture-rules.test.ts && ui_test src/web/slices/{mcp-servers,loadouts,settings}/ && npm run check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add .containerignore src/shared/ src/server/ src/web/
git commit -m "refactor(mcp-servers,loadouts): extract vertical slices and retire legacy capabilities layer" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 9: `runners` & `mcp-gateway` Slices + `byoc/module.ts` (1,687 LOC) Decomposition (Retiring `src/web/settings/` & `src/server/byoc/`)

**Files:**
- Create `runners` slice:
  - `src/shared/slices/runners/{constants,schemas,schemas.test}.ts` (from `src/shared/api/byoc-schemas.*`)
  - `src/server/slices/runners/`: `constants.ts`, `types.ts`, `copilot-flows.ts` (+ `.test.ts`), `gateway-supervisor.ts` (+ `.test.ts`), `leases.ts` (+ `.test.ts`), `scheduler.ts` (+ `.test.ts`), `token-broker.ts` (+ `.test.ts`), `tools.ts` (+ `.test.ts`), `worker-artifacts.ts` (+ `.test.ts`), `store/{runners-store,leases-questions-store,audit-store,store}.ts` (+ `store.test.ts`, splitting 947-line `byoc/store.ts`), `protocol/{frames,validators,protocol}.ts` (+ `protocol.test.ts`, splitting 938-line `byoc/protocol.ts`), `pairing-ops.ts`, `gateway-bridge.ts`, `lease-coordinator.ts`, `module.ts` (`< 400` LOC, decomposing 1,687-line `byoc/module.ts` + `module.test.ts`, `runner-e2e.test.ts`), `routes.ts` (+ `routes.test.ts`, from `http/byoc-routes.*`)
  - `src/web/slices/runners/{constants,api,api.test,RunnersPage.svelte,RelaySettings.svelte,RunnersPage.test.ts}`
- Create `mcp-gateway` slice:
  - `src/server/slices/mcp-gateway/{constants,audit,audit.test,remote-client,remote-client.test,module,module.test}.ts`
- Delete: `src/server/byoc/`, `src/server/mcp-gateway/`, `src/server/http/byoc-routes.*`, `src/shared/api/byoc-schemas.*`, and `src/web/settings/` (now 100% emptied!)
- Modify: `src/web/shell/AppShell.svelte`, `src/web/slices/settings/components/RuntimesSettingsTab.svelte`, `scripts/test-byoc.sh`, `src/server/core/architecture-rules.test.ts`, `.containerignore`

**Interfaces:**
- Consumes: `RunnerGrantsPort` from `slices/identity`; `HttpSessionGuards` & `RouteRegistrar` from `server/core/http/`; `createGuardedTransport` from `server/core/security/network-guard.ts`.
- Produces:
  - `createRunnersModule(options): RunnersModule` (including `ToolAuditSink` port consumed by `mcp-gateway` so `byoc_tool_audit` stays write-owned by `runners`).
  - `registerRunnersRoutes(app, options)` (`/api/runners*`, `/api/settings/byoc`).
  - `createMcpGateway(options): McpGateway` in `src/server/slices/mcp-gateway/module.ts`.

- [ ] **Step 1: Write failing tests for `runners/routes.test.ts`, split `runners` modules, and `mcp-gateway` audit port**

Verify `architecture-rules.test.ts` enforces `<= 1,000` LOC across all decomposed `runners` and `mcp-gateway` files, and verify `mcp-gateway` writes metadata-only tool audit entries exclusively via `runners`'s `ToolAuditSink` port.

- [ ] **Step 2: Run tests to verify failure**

Run: `server_test src/server/slices/runners/routes.test.ts`
Expected: FAIL.

- [ ] **Step 3: Decompose `byoc/{module,store,protocol}.ts`, migrate `runners` & `mcp-gateway`, delete `src/web/settings/`, and update `scripts/test-byoc.sh`**

Update `scripts/test-byoc.sh` test paths to `src/server/slices/runners/gateway-supervisor.test.ts src/server/slices/runners/runner-e2e.test.ts` (**Review Focus #3**). Add `constants.ts` and JSDoc across `runners` and `mcp-gateway`, and update `.containerignore`.

- [ ] **Step 4: Run Wave 3 verification**

Run: `server_test src/shared/slices/runners/ src/server/slices/{runners,mcp-gateway}/ src/server/core/architecture-rules.test.ts && ui_test src/web/slices/{runners,settings}/ && npm run check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add .containerignore scripts/test-byoc.sh src/shared/ src/server/ src/web/
git commit -m "refactor(runners,mcp-gateway): decompose BYOC monoliths into vertical slices and retire web/settings" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 10: `artifacts` Slice + `artifact-github.ts` (3,871 LOC) & `metadata-sync.ts` (975 LOC) Decomposition

**Files:**
- Create `src/shared/slices/artifacts/`: `constants.ts`, `manifest.ts` (+ `manifest.test.ts`, from `src/shared/artifacts.*`), `branch-metadata.ts` (+ `branch-metadata.test.ts`), `attachments.ts` (+ `attachments.test.ts`, consolidating `src/shared/attachment-limits.ts` & `src/shared/attachments.*`), `schemas.ts` (branch status & drift DTOs)
- Create `src/server/slices/artifacts/`:
  - `constants.ts`, `types.ts`
  - `branch-store.ts` (+ `.test.ts`), `effect-store.ts` (+ `.test.ts`), `metadata-store.ts` (+ `.test.ts`)
  - `attachments/{image-validation,publication,service}.ts` (+ `.test.ts`)
  - `github/` (decomposing 3,871-line `artifact-github.ts` into 7 focused files, each `< 750` LOC): `constants.ts`, `types.ts`, `git-data-client.ts`, `manifest-ops.ts`, `branch-lifecycle.ts`, `drift-inspector.ts`, `commit-writer.ts`, `service.ts` (+ `artifact-github.test.ts`)
  - `metadata-sync/` (splitting 975-line `metadata-sync.ts`): `outbox-worker.ts`, `hydrator.ts`, `service.ts` (+ `metadata-sync.test.ts`)
  - `module.ts`, `routes.ts` (+ `routes.test.ts`, `/api/connections/:id/artifacts/branch*`)
- Modify: `src/shared/{artifacts,attachment-limits,attachments,branch-metadata}.ts` (thin re-exports until Task 16), `src/server/identity/portal.ts`, `src/server/http/routes.ts`, `src/server/core/architecture-rules.test.ts`, `.containerignore`
- Delete: moved `artifact-*`, `attachment-*`, and `metadata-*` files from `src/server/repositories/`

**Interfaces:**
- Consumes: `createGitHubRest` from `src/server/core/provider/github-rest.ts`; `formatLineDiff` from `src/shared/core/line-diff.ts`.
- Produces:
  - `createArtifactsModule(options): ArtifactsModule` exposing `ArtifactGitHubService`, `ArtifactAttachmentService`, `MetadataSyncService`, `ArtifactBranchStore`, and `createArtifactVisualUploader`.
  - `registerArtifactRoutes(app, options)` (`/api/connections/:id/artifacts/branch`, `/drift`, `/initialize`, `/recheck`, `/acknowledge-drift`).

- [ ] **Step 1: Write failing `artifacts/routes.test.ts` and architecture line-count checks on `src/server/slices/artifacts/`**

Verify `ArtifactGitHubService` behavior across all 7 decomposed `github/*` modules, atomic `db.transaction().immediate()` writes between `artifact_effects` and `attachment_batches` (**Review Focus #4**), and `<= 1,000` LOC on every file in `src/server/slices/artifacts/`.

- [ ] **Step 2: Run tests to verify failure**

Run: `server_test src/server/slices/artifacts/routes.test.ts`
Expected: FAIL.

- [ ] **Step 3: Decompose `artifact-github.ts` (3,871 LOC) and `metadata-sync.ts` (975 LOC) into `src/server/slices/artifacts/` with `constants.ts` and JSDoc**

Split along Git Data transport, manifest assembly, branch lifecycle/fast-forward provenance, drift pagination, and candidate-ref commit writing without altering any Git commit message, ref name, or error code. Update `.containerignore`.

- [ ] **Step 4: Run verification**

Run: `server_test src/shared/slices/artifacts/ src/server/slices/artifacts/ src/server/core/architecture-rules.test.ts && npm run check`
Expected: PASS (all 8,071 lines of `artifact-github.test.ts` and 1,850 lines of `metadata-sync.test.ts` pass unchanged against the decomposed service).

- [ ] **Step 5: Commit**

```bash
git add .containerignore src/shared/ src/server/
git commit -m "refactor(artifacts): decompose 3,871-line artifact-github monolith into vertical slice" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 11: `repositories`, `pull-requests` & `workbench` Slices

**Files:**
- Create `repositories` slice:
  - `src/shared/slices/repositories/{constants,schemas,schemas.test}.ts`
  - `src/server/slices/repositories/{constants,types,provider,cursors,client,github,azure-devops,adapters,adapters.test,access-checks,access-checks.test,sync,sync.test,module,routes,routes.test}.ts` + `documentation/{github-documentation,github-documentation.test,selection,selection.test}.ts`
- Create `pull-requests` slice:
  - `src/shared/slices/pull-requests/{constants,schemas}.ts`
  - `src/server/slices/pull-requests/{constants,module,routes,routes.test}.ts`
  - `src/web/slices/pull-requests/{constants,PullRequestsPage.svelte}`
- Create `workbench` slice:
  - `src/web/slices/workbench/{constants,scope-sync,WorkbenchPage.svelte,WorkbenchPage.test.ts}` (moved from `src/web/Workbench.svelte`, `src/web/Workbench.test.ts`, `src/web/work/scope-sync.ts`)
- Delete: migrated files from `src/server/repositories/` (keeping only `issue-updates.ts` for Task 12), `src/web/Workbench.svelte`, `src/web/Workbench.test.ts`, `src/web/work/PullRequestsPage.svelte`, `src/web/work/scope-sync.ts`
- Modify: `src/web/shell/AppShell.svelte`, `src/server/http/routes.ts`, `src/server/identity/portal.ts`, `src/server/core/architecture-rules.test.ts`, `.containerignore`

**Interfaces:**
- Produces:
  - `createRepositoriesModule(options)` & `registerRepositoryRoutes(app, options)` (`/api/connections`, `/api/connections/:id/sync`, `/api/connections/:id/remove`, `/api/access-checks`, `/api/operations/:id` checking injected `readRunOperation` first then `repositories.read`).
  - `registerPullRequestRoutes(app, options)` (`/api/connections/:id/pull-requests`).
  - `PullRequestsPage.svelte` and `WorkbenchPage.svelte`.

- [ ] **Step 1: Write failing `repositories/routes.test.ts` and `pull-requests/routes.test.ts`**

Test connection listing, automatic vs. manual `POST /api/connections/:id/sync` (`202` + `Location`), `POST /api/access-checks`, `GET /api/operations/:id` fallback resolution, and `GET /api/connections/:id/pull-requests`.

- [ ] **Step 2: Run tests to verify failure**

Run: `server_test src/server/slices/repositories/routes.test.ts src/server/slices/pull-requests/routes.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `repositories`, `pull-requests`, and `workbench` slices with `constants.ts` and JSDoc**

Move provider adapters, Sync engine, documentation selector, PR list route/view, and `WorkbenchPage.svelte`. Update `.containerignore`.

- [ ] **Step 4: Run verification**

Run: `server_test src/shared/slices/repositories/ src/server/slices/{repositories,pull-requests}/ src/server/core/architecture-rules.test.ts && ui_test src/web/slices/workbench/ && npm run check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add .containerignore src/shared/ src/server/ src/web/
git commit -m "refactor(repositories,pull-requests,workbench): extract vertical slices for connections, sync, PRs, and workbench" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 12: `issues` Slice + `IssuesPage.svelte` (1,823 LOC) Decomposition

**Files:**
- Create `src/shared/slices/issues/{constants,draft,draft.test,schemas,schemas.test}.ts` (moving `src/shared/work-item-draft.*` + issue DTOs)
- Create `src/server/slices/issues/`: `constants.ts`, `types.ts`, `updates-store.ts` (from `repositories/issue-updates.ts`), `options.ts` (`issueCreateOptions`), `mutations.ts` (`createIssue`, `updateIssue`, `closeIssue`, batch publish lock), `drafting/{drafter,drafter.test,coordinator}.ts` (moving `identity/work-item-draft.*` and `draftIssue`/`draftIssueField` out of `identity/portal.ts`), `module.ts`, `routes.ts` (+ `routes.test.ts`, `/api/connections/:id/issues*`, `/issue-create-options`, `/attachments*`)
- Create `src/web/slices/issues/`: `constants.ts`, `types.ts`, `api.ts`, `model.ts`, `IssuesPage.svelte` (`< 500` LOC), `components/{IssueComposerPanel,AttachmentStrip,IssuesQueueList,IssueDetailPane}.svelte`, `IssueEditDialog.svelte` (+ `.test.ts`), `AiAssistance.svelte` (+ `.test.ts`), `ChoicePicker.svelte`, `WorkPages.test.ts` (covering `IssuesPage` & `PullRequestsPage`)
- Delete: `src/server/repositories/` (now empty), `src/server/identity/work-item-draft.*`, and migrated issue files in `src/web/work/` (leaving only `CustomRunDialog.*` for Task 15)
- Modify: `src/web/shell/AppShell.svelte`, `src/server/identity/portal.ts`, `src/server/http/routes.ts`, `src/server/core/architecture-rules.test.ts`, `.containerignore`

**Interfaces:**
- Consumes: `ArtifactAttachmentPort` from `slices/artifacts`; `RepositoryDocumentationPort` & `RepositoryIssuesPort` from `slices/repositories`; `startCopilotRuntime` from `server/core/copilot/runtime.ts`.
- Produces:
  - `createIssuesModule(options)` & `registerIssueRoutes(app, options)` (including `AbortController` request-close propagation on `/issues/draft` & `/issues/draft-field` and `same-origin`/`nosniff` guards on `/attachments/:key/preview`).
  - Decomposed `IssuesPage.svelte` preserving atomic composer draft recovery & abort-on-destroy.

- [ ] **Step 1: Write failing `issues/routes.test.ts` and verify `IssuesPage` draft-recovery behavior**

Test `/issues/draft` cancellation on client disconnect, `DRAFT_*` problem classification, `/attachments` base64 body limit & `nosniff` preview headers, and composer draft preservation on unmount in `WorkPages.test.ts`.

- [ ] **Step 2: Run tests to verify failure**

Run: `server_test src/server/slices/issues/routes.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `issues` slice across `shared`, `server`, and `web`, decomposing `IssuesPage.svelte` (1,823 LOC -> 5 files `< 500` LOC each)**

Move issue drafting/creation out of `identity/portal.ts`, add `constants.ts` and JSDoc, decompose `IssuesPage.svelte` while preserving every existing ARIA label and draft-slot key, and update `.containerignore`.

- [ ] **Step 4: Run verification**

Run: `server_test src/shared/slices/issues/ src/server/slices/issues/ src/server/core/architecture-rules.test.ts && ui_test src/web/slices/issues/ && npm run check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add .containerignore src/shared/ src/server/ src/web/
git commit -m "refactor(issues): extract issues slice, relocate drafting, and decompose IssuesPage.svelte" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 13: `jobs` & `tasks` Slices + `JobsPage.svelte` (2,350 LOC), `scheduler.ts` (1,337 LOC) & `store.ts` (1,112 LOC) Decomposition

**Files:**
- Create `jobs` slice:
  - `src/shared/slices/jobs/{constants,cron,cron.test,yaml-schema,yaml-schema.test,schemas,schemas.test}.ts` (consolidating `src/shared/jobs-cron.*`, `src/shared/jobs-schema.*`, `src/shared/api/job-schemas.*`)
  - `src/server/slices/jobs/`: `constants.ts`, `types.ts`, `crud.ts` (+ `.test.ts`), `sync.ts` (+ `.test.ts`), `draft-publisher.ts` (+ `.test.ts`), `runtimes/{factory-managed,factory-managed.test,github-managed,github-managed.test}.ts`, `store/{jobs-queries,executions-effects-queries,store}.ts` (+ `store.test.ts`, splitting 1,112-line `jobs/store.ts`), `scheduler/{slot-claims,execution-runner,recovery,scheduler}.ts` (+ `scheduler.test.ts`, splitting 1,337-line `jobs/scheduler.ts`), `module.ts` (+ `.test.ts`), `routes.ts` (+ `routes.test.ts`, from `http/job-routes.*`)
  - `src/web/slices/jobs/`: `constants.ts`, `api.ts` (+ `api.test.ts`), `model.ts` (+ `model.test.ts`), `JobsPage.svelte` (`< 500` LOC), `components/{JobsRailPane,JobInstructionStudio,JobContractPane,JobOutputDrawer,BranchDriftDialog,JobRunEvidence}.svelte`, `JobsPage.test.ts`, `JobsPage.e2e.test.ts`
- Create `tasks` slice:
  - `src/shared/slices/tasks/{constants,schemas}.ts`
  - `src/server/slices/tasks/`: `constants.ts`, `store/{reads,reads.test,start,start.test,usage,outcomes}.ts` (moved from `src/server/persistence/task-*`), `supervised-launch.ts`, `cloud-launch.ts` (+ `.test.ts`), `cloud-session-link.ts`, `cloud-task-status.ts` (+ `.test.ts`), `github-cloud-admission.ts` (+ `.test.ts`), `launch-preferences.ts`, `trials/{copilot-cloud-trial,copilot-cloud-trial.test,copilot-portal-trial,copilot-portal-trial.test}.ts`, `module.ts`, `routes.ts` (+ `routes.test.ts`)
  - `src/web/slices/tasks/{constants,report-read.svelte.ts,ActiveSessionsPage.svelte,ActiveSessionsPage.test.ts,IssueTaskLaunch.svelte,IssueTaskLaunch.test.ts}` (moving `src/web/{ActiveSessions,IssueTaskLaunch,report-read.svelte}.*`)
- Delete: `src/server/jobs/`, `src/server/http/job-routes.*`, `src/server/tasks/`, `src/server/persistence/task-*`, `src/shared/{jobs-cron,jobs-schema}.*`, `src/shared/api/job-schemas.*`, `src/web/jobs/`, `src/web/{ActiveSessions,IssueTaskLaunch,report-read.svelte}.*`
- Modify: `src/web/shell/AppShell.svelte`, `src/web/slices/workbench/WorkbenchPage.svelte`, `Containerfile`, `scripts/package-desktop-sidecar.sh`, `scripts/check-copilot-cloud.sh`, `scripts/start-copilot-portal-trial.sh`, `src/server/core/architecture-rules.test.ts`, `.containerignore`

**Interfaces:**
- Produces:
  - `createJobsModule(options)` & `registerJobRoutes(app, options)` (`/api/jobs*`, `/api/connections/:id/jobs*`).
  - `createTasksModule(options)` & `registerTaskRoutes(app, options)` (`/api/tasks*`, `/api/connections/:id/{tasks,task-options}`, `/api/active-sessions`, `/api/unlinked-sessions`, `/api/statistics`).
  - Decomposed `JobsPage.svelte` (`< 500` LOC) + 6 child components preserving pinned historical run draft publication & unsaved version note restoration.

- [ ] **Step 1: Write failing `jobs/routes.test.ts` & `tasks/routes.test.ts` and architecture line-count checks**

Verify all files under `slices/jobs` and `slices/tasks` stay `<= 1,000` LOC and all job/task HTTP endpoints validate schemas and problem codes identically.

- [ ] **Step 2: Run tests to verify failure**

Run: `server_test src/server/slices/jobs/routes.test.ts src/server/slices/tasks/routes.test.ts`
Expected: FAIL.

- [ ] **Step 3: Decompose `JobsPage.svelte` (2,350 LOC), `jobs/scheduler.ts` (1,337 LOC), and `jobs/store.ts` (1,112 LOC), migrate `tasks`, and update `Containerfile` & trial scripts**

Update `Containerfile` (`dist/server/slices/tasks/trials/copilot-cloud-trial.js` & `copilot-portal-trial.js`), `scripts/package-desktop-sidecar.sh`, `scripts/check-copilot-cloud.sh`, and `scripts/start-copilot-portal-trial.sh` (**Review Focus #3**). Add `constants.ts` and JSDoc across both slices, and update `.containerignore`.

- [ ] **Step 4: Run Wave 4 verification**

Run: `server_test src/shared/slices/{jobs,tasks}/ src/server/slices/{jobs,tasks}/ src/server/core/architecture-rules.test.ts && ui_test src/web/slices/{jobs,tasks,workbench}/ && npm run check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add .containerignore Containerfile scripts/check-copilot-cloud.sh scripts/package-desktop-sidecar.sh scripts/start-copilot-portal-trial.sh src/shared/ src/server/ src/web/
git commit -m "refactor(jobs,tasks): migrate vertical slices and decompose JobsPage, scheduler, and store monoliths" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 14: `runs` Server Core — Decomposing `run-store.ts` (2,046 LOC), `local-sessions.ts` (2,204 LOC), `engine.ts` (1,887 LOC), `normalize.ts` (1,361 LOC) & Runtime Adapters

**Files:**
- Create `src/shared/slices/runs/{constants,schemas,schemas.test}.ts`
- Create under `src/server/slices/runs/`:
  - `constants.ts`, `types.ts`, `states.ts` (+ `.test.ts`), `phase.ts`, `models.ts` (+ `.test.ts`), `access.ts` (+ `.test.ts`), `capabilities.ts` (+ `.test.ts`), `checks.ts` (+ `.test.ts`), `pull-checks.ts` (+ `.test.ts`), `pull-file.ts` (+ `.test.ts`), `plan.ts` (+ `.test.ts`), `verdict.ts` (+ `.test.ts`), `review-policy.ts` (+ `.test.ts`), `evidence.ts` (+ `.test.ts`), `session-url.ts` (+ `.test.ts`), `costs.ts`, `hydrate-costs.ts` (+ `.test.ts`), `usage.ts` (+ `.test.ts`), `control-room.ts` (+ `.test.ts`), `effects-runner.ts` (+ `.test.ts`), `snapshot-codec.ts` (+ `.test.ts`), `snapshot-hydrator.ts` (+ `.test.ts`), `fake-ports.ts` (+ `.test.ts`)
  - `instructions/`: `primitives.ts`, `blueprint.ts`, `plan-v2.ts`, `verdict-v2.ts`, `visual-evidence-policy.ts`, `shared-instructions.ts` (from `src/server/instructions/*`, `identity/visual-evidence-policy.*`, and `runs/instructions.*`, + `.test.ts`)
  - `store/` (decomposing 2,046-line `persistence/run-store.ts` + `run-effects.ts`, each `< 550` LOC): `constants.ts`, `row-mappers.ts`, `defaults-queries.ts`, `lifecycle-queries.ts`, `pieces-reviews-queries.ts`, `conflicts-takeover-queries.ts`, `telemetry-costs-queries.ts`, `run-effects.ts` (+ `.test.ts`), `store.ts` (+ `run-store.test.ts`)
  - `activity/`: `constants.ts`, `types.ts`, `bus.ts` (+ `.test.ts`), `lifecycle.ts`, `redact.ts` (+ `.test.ts`), `ingest.ts` (+ `.test.ts`), `sdk-catalog.ts`, `payload-extractors.ts`, `normalize.ts` (`< 450` LOC, decomposing 1,361-line `normalize.ts` + `.test.ts`)
  - `github/`: `agent-tasks.ts`, `github-port.ts`, `mergeability.ts` (+ `.test.ts`)
  - `runtimes/github-managed/`: `conflicts.ts`, `copilot-sessions.ts`, `documents.ts`, `instructions.ts`, `mentions.ts`, `pieces.ts`, `planning.ts`, `pull.ts` (+ `.test.ts`)
  - `runtimes/byoc/`: `context.ts`, `conflicts.ts`, `github-validator.ts`, `pieces.ts`, `planning.ts`, `watch.ts` (+ `.test.ts`)
  - `runtimes/factory-managed/`:
    - `sessions/{constants,types,client-pool,event-bridge,turn-runner,supervisor}.ts` (+ `local-sessions.test.ts`, decomposing 2,204-line `local-sessions.ts`)
    - `instructions/{prompts,builders}.ts` (+ `.test.ts`, splitting 1,088-line `instructions.ts`)
    - `conflicts/{merge-tree,resolver}.ts` (+ `.test.ts`, splitting 1,088-line `conflicts.ts`)
    - `pieces/{turn-executor,pieces}.ts` (+ `.test.ts`, splitting 1,017-line `pieces.ts`)
    - `workspace/{git-ops,workspace}.ts` (+ `.test.ts`, splitting 977-line `workspace.ts`)
    - `permission-guard/{rules,guard}.ts` (+ `.test.ts`, splitting 952-line `permission-guard.ts`)
    - `agent-binding.ts`, `context.ts`, `factory-tools.ts`, `git-exec.ts`, `host-port.ts`, `redact.ts`, `visual-evidence.ts`, `watch.ts`, `windows-hidden-desktop.ts`, `windows-shell-tool.ts` (+ `.test.ts`)
  - `engine/` (decomposing 1,887-line `runs/engine.ts`): `constants.ts`, `types.ts`, `dispatch.ts`, `reconcile.ts`, `completion.ts`, `engine.ts` (+ `engine.test.ts`)
  - `proofs/{proof-steps,proof-steps.test,prove-team-runs,prove-team-runs.test}.ts`
- Modify: `src/server/runs/{module,commands,reads,insights,insights-reads}.ts` (point imports at `../slices/runs/*` until Task 15 migrates them), `src/server/core/persistence/migrations.ts` (extract tiny pure activity backfill sanitizer helper into `server/core/persistence/activity-backfill.ts` so `core/persistence/` has zero imports from `slices/runs/`!), `Containerfile`, `scripts/package-desktop-sidecar.sh`, `scripts/prove-factory-managed.sh`, `scripts/prove-team-runs.sh`, `.containerignore`
- Delete: moved files from `src/server/runs/`, `src/server/instructions/*` (after moving to `slices/runs/instructions/`), `src/server/persistence/{run-store,run-effects}.*`

**Interfaces:**
- Consumes: `server/core/{copilot,provider,security,telemetry}/`, `shared/slices/runs/`.
- Produces: Decomposed `createRunStore`, `createRunEffects`, `createRunEngine`, `createSdkEventNormalizer`, `createLocalSessionSupervisor`, and all three runtime adapters under `src/server/slices/runs/` — every file `<= 1,000` LOC.

- [ ] **Step 1: Write failing architecture-rule check for `src/shared/slices/runs` & `src/server/slices/runs` (including checking `core/persistence` has zero `slices/runs` imports)**

Add `'src/shared/slices/runs'` and `'src/server/slices/runs'` to `architecture-rules.test.ts` and assert zero violations across line limits and acyclic `core -> slices` imports.

- [ ] **Step 2: Run test to verify failure**

Run: `server_test src/server/core/architecture-rules.test.ts`
Expected: FAIL.

- [ ] **Step 3: Decompose `run-store.ts`, `local-sessions.ts`, `engine.ts`, `normalize.ts`, and `factory-managed/*`, extract `core/persistence/activity-backfill.ts`, and update scripts & `Containerfile`**

Preserve every SQLite transaction boundary in `runs/store/` (**Review Focus #4**). Update `Containerfile` and `scripts/package-desktop-sidecar.sh` (`dist/server/slices/runs/proofs/{prove-team-runs,proof-steps}.js`), `scripts/prove-factory-managed.sh` (`dist/server/slices/runs/runtimes/factory-managed/{workspace/workspace,git-exec,permission-guard/guard,sessions/supervisor}.js`), and `scripts/prove-team-runs.sh` (`dist/server/slices/runs/proofs/prove-team-runs.js`) (**Review Focus #3**). Update `.containerignore`.

- [ ] **Step 4: Run verification**

Run: `server_test src/shared/slices/runs/ src/server/slices/runs/ src/server/core/ && npm run check`
Expected: PASS across `run-store.test.ts`, `engine.test.ts`, `local-sessions.test.ts`, `normalize.test.ts`, and all runtime adapter suites.

- [ ] **Step 5: Commit**

```bash
git add .containerignore Containerfile scripts/package-desktop-sidecar.sh scripts/prove-factory-managed.sh scripts/prove-team-runs.sh src/shared/ src/server/
git commit -m "refactor(runs-engine): decompose run store, engine, activity normalizer, and runtime monoliths" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 15: `runs` Commands/Routes/UI, `insights` Slice & `RunDetailPage.svelte` (1,550 LOC) / `RunActivityTab.svelte` (1,098 LOC) Decomposition

**Files:**
- Create in `src/server/slices/runs/`:
  - `reads.ts` (+ `.test.ts`)
  - `commands/{constants,start,decisions-and-actions,merge-and-takeover,commands}.ts` (+ `commands.test.ts`, splitting 999-line `commands.ts`)
  - `byoc-bridge.ts`, `pull-reads.ts`, `module.ts` (`< 500` LOC, decomposing 1,349-line `runs/module.ts` + `module.test.ts`)
  - `activity-stream-route.ts`, `routes.ts` (+ `routes.test.ts`)
- Create `src/web/slices/runs/`:
  - `constants.ts`, `types.ts`, `api.ts` (+ `api.test.ts`), `activity-client.ts` (+ `.test.ts`), `activity-model.ts` (+ `.test.ts`), `control-room-client.ts` (+ `.test.ts`), `model.ts` (+ `.test.ts`, from `run-detail-model.*`), `labels.ts` (+ `.test.ts`), `page-loader.svelte.ts`
  - `RunsPage.svelte` (+ `.test.ts`)
  - `RunDetailPage.svelte` (`< 500` LOC, decomposing 1,550-line `RunDetailPage.svelte`) + `components/{RunPlanTab,RunPiecesTab,RunSessionsTab,RunCostTab,RunMergeDialog,ActiveRuns,ConflictRecovery,PiecesBar,RunFiles,RunLaunch,CustomRunDialog,RunOverview,RunView,TakeoverDialog}.svelte` (+ colocated `.test.ts`, moving `CustomRunDialog.*` from `src/web/work/`)
  - `components/RunActivityTab.svelte` (`< 550` LOC, decomposing 1,098-line `RunActivityTab.svelte`) + `components/{ActivityFilterBar,ActivityEventTree,ActivityPayloadInspector}.svelte` (+ `RunActivityTab.test.ts`)
- Create `insights` slice:
  - `src/shared/slices/insights/{constants,analytics,analytics.test,schemas}.ts` (from `src/shared/analytics.*` + insights DTOs)
  - `src/server/slices/insights/{constants,attribution,attribution.test,reads,module,routes,routes.test}.ts` (from `runs/insights.ts` & `runs/insights-reads.ts`)
  - `src/web/slices/insights/{constants,model,model.test,InsightsPage.svelte,InsightsPage.test.ts}` + `components/{InsightsAnalytics,InsightsSummaryCards,InsightsDistribution,InsightsRunsDrawer,InsightsSankey,InsightsTimeline}.svelte` (+ `InsightsAnalytics.test.ts`, splitting 978-line `InsightsAnalytics.svelte`)
- Delete: `src/server/runs/`, `src/server/instructions/`, `src/web/runs/`, `src/web/insights/`, `src/web/work/` (now 100% empty!), `src/shared/analytics.*`
- Modify: `src/web/shell/AppShell.svelte`, `src/web/slices/{overview,issues,pull-requests,workbench}/` imports of public `runs` widgets/clients, `src/server/core/architecture-rules.test.ts`, `.containerignore`

**Interfaces:**
- Produces:
  - `createRuns(deps)` & `registerRunRoutes(app, options)` (`/api/runs*`, `/api/connections/:id/{runs,run-options}`, `/api/copilot/run-defaults`) with `activity-stream-route.ts` registering live SSE streams in `SseSessionRegistry` (**Review Focus #1**).
  - `createInsightsModule(deps)` & `registerInsightsRoutes(app, options)` (`/api/insights`, `/api/insights/runs`).
  - Decomposed `RunDetailPage.svelte`, `RunActivityTab.svelte`, and `InsightsAnalytics.svelte`, all well below `1,000` LOC.

- [ ] **Step 1: Write failing `runs/routes.test.ts` (including SSE replay, backpressure, `Last-Event-ID`, and logout stream close) and `insights/routes.test.ts`**

Verify `GET /api/runs/:id/activity/stream` registers with `SseSessionRegistry` and terminates immediately when `sseRegistry.closeForSession(sid)` fires (**Review Focus #1**), and verify `POST /api/runs/:id/merge` head-binding (`409 PULL_HEAD_CHANGED`).

- [ ] **Step 2: Run tests to verify failure**

Run: `server_test src/server/slices/runs/routes.test.ts src/server/slices/insights/routes.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `runs` commands/module/routes/UI and `insights` slice, decomposing `RunDetailPage.svelte`, `RunActivityTab.svelte`, and `InsightsAnalytics.svelte`**

Extract `constants.ts` and add JSDoc across `runs` and `insights`, delete `src/server/runs/`, `src/server/instructions/`, `src/web/runs/`, `src/web/insights/`, and `src/web/work/`, and update `.containerignore`.

- [ ] **Step 4: Run verification**

Run: `server_test src/shared/slices/insights/ src/server/slices/{runs,insights}/ src/server/core/architecture-rules.test.ts && ui_test src/web/slices/{runs,insights,overview,issues,pull-requests,workbench}/ && npm run check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add .containerignore src/shared/ src/server/ src/web/
git commit -m "refactor(runs,insights): complete runs and insights vertical slices and decompose RunDetail UI" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```

---

### Task 16: Final `server/core/composition/`, Legacy Layer Deletion, Whole-`src/` Architecture Enforcement & ADR `0032` / Docs

**Files:**
- Create: `src/server/core/composition/{constants,types,portal,workers,management-runtime}.ts` (+ `portal.test.ts`, `portal-hydration.test.ts`, `management-runtime.test.ts`, decomposing 1,191-line `src/server/identity/portal.ts` and relocating `src/server/management/runtime.ts`)
- Delete all remaining legacy horizontal/shim directories and files:
  - `src/server/http/` (`routes.ts`, `routes.test.ts`, `management-routes.*`, `portal-modules.ts`, `problems.ts`, `navigation.ts`, `telemetry-routes.*`)
  - `src/server/persistence/` (`run-store.*`, `run-effects.*`, and any shims)
  - `src/server/identity/` (`portal.ts`, `portal.test.ts`, `portal-hydration.test.ts`, `visual-evidence-policy.*`)
  - `src/server/management/` (`runtime.ts`, `runtime.test.ts`)
  - `src/server/telemetry/`, `src/server/{bootstrap,build-app,build-app.test,digest,provider-http}.ts`
  - `src/shared/api/` and loose `src/shared/*.ts` shim files
- Modify: `src/server/main.ts`, `src/web/AppShell.e2e.test.ts` (located in `src/web/shell/`), `src/server/core/architecture-rules.test.ts` (switch from `scopedDirs` to full `rootDir: 'src'` enforcement!), `.containerignore`
- Create: `docs/adr/0032-vertical-slice-architecture-across-shared-server-and-web.md` (`status: proposed`, `amends: ["0002", "0003", "0021"]`)
- Modify: `docs/adr/0002-frontend-svelte-static-app-on-the-factory-origin.md` (`amended_by: ["0032"]` + dated `## Amendments` implementation reference without editing `## Decision`), `docs/adr/0003-backend-one-node-process-fastify-modular-monolith.md` (`amended_by: ["0032"]` + dated `## Amendments` implementation reference without editing `## Decision`), `docs/adr/README.md`, `AGENTS.md`, `GLOSSARY.md`, `docs/architecture/README.md`, `docs/architecture/data-model.md`, `docs/architecture/threat-model.md`, `docs/architecture/diagrams/{c3a-factory-server-components,x1-portal-sitemap}.md`

**Interfaces:**
- Produces:
  - `openIdentityPortal`, `createConfiguredPortal` (`< 650` LOC) + `createPortalWorkers` (`< 400` LOC) + `openManagementRuntime` (`< 600` LOC) in `src/server/core/composition/`, wiring every slice's `routes.ts` and `module.ts` directly without `portal-modules.ts`.
  - Whole-repository `architecture-rules.test.ts` asserting `scanArchitectureViolations({ rootDir: resolve('src'), maxImplementationLines: 1000 })` returns `[]`.

- [ ] **Step 1: Flip `architecture-rules.test.ts` to whole-`src/` mode and verify it catches remaining legacy files/shims**

Assert `expect(scanArchitectureViolations({ rootDir: resolve('src'), maxImplementationLines: 1000 })).toEqual([])` plus zero files remaining under `src/server/{http,persistence,identity,management,telemetry}`, `src/shared/api`, or `src/web/{settings,work,format,status}`.

- [ ] **Step 2: Run test to verify failure**

Run: `server_test src/server/core/architecture-rules.test.ts`
Expected: FAIL (legacy shims and `identity/portal.ts` > 1,000 lines still present).

- [ ] **Step 3: Complete `src/server/core/composition/`, delete all legacy folders & compatibility shims, write `proposed` ADR `0032`, and update architecture docs & `.containerignore`**

Decompose `identity/portal.ts` into `core/composition/{portal,workers}.ts` and move `management/runtime.ts` to `core/composition/management-runtime.ts`. Delete all temporary re-export shims (**Review Focus #5**), write ADR `0032` following `docs/adr/0000-record-decisions-as-adrs-and-diagrams-as-code.md`, update implementation links across docs and `AGENTS.md`, and clean `.containerignore` so every allowlisted path exists on disk.

- [ ] **Step 4: Run full repository verification gates**

Run: `npm run check && npm run coverage && npm run build && npm run test:browser && bash scripts/test-byoc.sh`
Expected:
- `npm run check`: `0` TypeScript or Svelte errors.
- `npm run coverage`: both server/shared and UI suites pass with `>= 95%` lines, statements, functions, and branches (**Review Focus #5**).
- `npm run build`: Vite SPA + `tsc` server build + `build-artifacts.sh` succeed cleanly (**Review Focus #2 & #3**).
- `npm run test:browser` & `bash scripts/test-byoc.sh`: all Playwright E2E and BYOC tests pass.

- [ ] **Step 5: Commit**

```bash
git add .containerignore AGENTS.md GLOSSARY.md docs/ src/
git commit -m "refactor(architecture): finalize vertical slice composition, enforce 1k LOC cap, and add ADR 0032" -m "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>"
```
