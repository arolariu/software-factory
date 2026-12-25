# Update Mechanism Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every installation can tell that a newer release exists. The desktop app installs it from a banner with one click, a web checkout updates with one command, and a container shows the notice.

**Architecture:** A new `updates` slice in `shared`, `server` and `web` reads the release's `latest.json` and serves it to the banner. On the desktop, the page asks the server, the server approves, and the Rust app runs Tauri's updater, as [ADR 0039](../../adr/0039-the-server-drives-the-desktop-app.md) requires. A tag-triggered workflow builds, signs and proves the packages, then stops at a draft release.

**Tech Stack:** TypeScript (Fastify, TypeBox, Svelte 5, Vitest), Rust 1.95.0 with `tauri =2.13.1` and `tauri-plugin-updater`, Bash, GitHub Actions.

**Spec:** [2026-12-25-update-mechanism-design.md](../specs/2026-12-25-update-mechanism-design.md)

## Global Constraints

- Updater public key, in `src-tauri/app/tauri.conf.json` under `plugins.updater.pubkey`: `dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEJEMDQ1NTVDQUVCRUY0N0QKUldSOTlMNnVYRlVFdmVqWGtyUTB3MmtURzBPQ3k4RGJvYlBnWTljY3doWkRxV2JrYVRGRWhXdE4K`. The private key is in the `release` environment secrets `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. Neither is ever committed, logged or printed. `.secrets/` is gitignored.
- Update file: `https://github.com/arolariu/software-factory/releases/latest/download/latest.json`. The server's constant and the updater's endpoint must be equal.
- Versions are strict `x.y.z`. Tags are `v<version>`. Pre-releases are never offered.
- The server checks shortly after it starts and then about every day, on request, and at most once a minute. It ignores the file's `notes`. A failed check shows nothing.
- No new table, setting or feature flag, so no migration.
- Targets: `linux-x86_64` AppImage, `windows-x86_64` NSIS with `installMode` `passive`, `darwin-aarch64` `.app.tar.gz`. All three are in `latest.json`, or there is no file.
- The release stops at a draft. `latest.json` is uploaded last. The owner publishes.
- ADR 0039: the page has no native power and no capability names `updater:*`. New messages are additive in version 1, with samples that TypeScript and Rust both read.
- Exact pins (`=x.y.z`). Node 24.22.3, npm 12.2.3. Repository automation is Bash. Coverage gates stay at 95%.
- Every new file under `src/` gets its line in [.containerignore](../../../.containerignore). A new directory needs `!dir/` then `dir/**`. [architecture-rules.test.ts](../../../src/server/core/architecture-rules.test.ts) checks it.
- Commands: `npm test -- <files>` (server and shared), `npx vitest run --config vitest.ui.config.ts <files>` (portal), `cargo test --locked --manifest-path src-tauri/Cargo.toml -p <crate> <filter>` (Rust), `npm run check`. This worktree has no `node_modules`: run `npm ci --ignore-scripts --strict-peer-deps` once.

## Review Focus

1. GitHub unreachable, slow, or answering with garbage or a huge body: no banner and no error, and startup isn't delayed. Task 2.
2. The file offers an equal or older version, or the running version is ahead of the release (a development build): no banner. Task 2.
3. The owner clicks **Download & install** twice, or quits or closes the window while it downloads: one download, no half state. Task 5.
4. A development build, an AppImage that can't be replaced, or too little disk space: no button, or a refusal with a reason, before anything stops. Task 5.
5. `update.sh` on a dirty checkout, a branch with commits the tag lacks, a detached HEAD, a missing tag, or a failed install or build: the checkout ends whole. Task 9.

---

## Owner prerequisites (not tasks)

The key pair already exists in `.secrets/`. Before the first real release, the owner creates the `release` environment on GitHub with the two secrets (steps given in the session and in Task 11's operations section). No task below needs them, because tests use throwaway keys.

### Task 1: One version, shown by `/api/build`

**Files:**
- Create: `scripts/set-version.sh`
- Modify: `scripts/build-artifacts.mjs`, `src/shared/core/constants.ts`, `src/shared/core/schemas.ts`, every build fixture the type check flags (for example `src/web/slices/skills/skills-page.test-helper.ts:45`)
- Test: `src/server/core/version-sync.test.ts` (new), `src/server/core/tooling-scripts.test.ts`, `src/server/core/app.test.ts`

**Interfaces:**
- Produces: `VERSION_PATTERN: RegExp` (`/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/`) in `src/shared/core/constants.ts`. `BuildDto` gains `version: string`, the first field of `BuildSchema`, so the container smoke check's substring `"revision":null,"builtAt":null,"runUrl":null` still matches. `bash scripts/set-version.sh <x.y.z> [root]` (default root: the Git top level).

- [ ] **Step 1: Write the failing tests.**
  - `version-sync.test.ts` › `keeps one version in every file that names it`: reads `package.json`, both versions in `package-lock.json`, `src-tauri/app/tauri.conf.json`, the `version =` of the four crates' `Cargo.toml`, and their `[[package]]` entries in `src-tauri/Cargo.lock`. Expects one distinct value that matches `VERSION_PATTERN`.
  - `version-sync.test.ts` › `sets every version at once and refuses a bad one`: copies those files to a temp folder, runs `set-version.sh 0.4.0 <tmp>`, expects all to read `0.4.0` with one changed line per file. For `v0.5.0`, `0.5`, `0.5.0-rc1` it expects exit code 1 and unchanged file hashes.
  - `tooling-scripts.test.ts`: `buildArtifacts({ rootDir, env })` returns `version` equal to the root `package.json`, and `dist/build.json` has it as its first key.
  - `app.test.ts`: `/api/build` returns `version` first.
- [ ] **Step 2: Run them.** `npm test -- src/server/core/version-sync.test.ts src/server/core/tooling-scripts.test.ts src/server/core/app.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `set-version.sh` (validate, then change one line per file, with no JSON re-serialization), `VERSION_PATTERN`, the schema field, and the metadata in `buildArtifacts` (read from the root `package.json`).
- [ ] **Step 4: Run the tests and `npm run check`.** Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Add one version to the build and a script that sets it"`.

### Task 2: The updates module

**Files:**
- Create: `src/shared/slices/updates/{fence.json,constants.ts,schemas.ts}`, `src/server/slices/updates/{fence.json,constants.ts,version.ts,manifest.ts,module.ts}`
- Test: `src/server/slices/updates/{version,manifest,module}.test.ts`

**Interfaces:**
- Consumes: `VERSION_PATTERN`, `logEvent(level, event, attrs, error?)` from `src/server/core/telemetry/logger.ts`.
- Produces:
  ```ts
  // shared constants.ts: UPDATE_MANIFEST_URL, RELEASE_URL_BASE = 'https://github.com/arolariu/software-factory/releases/tag/'
  export const UPDATE_KINDS = ['desktop', 'web', 'container'] as const; export type UpdateKind = (typeof UPDATE_KINDS)[number];
  // schemas.ts
  export const UpdateSchema: /* strictObject */ { kind, current, latest: string|null, available: boolean,
    releaseUrl: string|null, command: string|null, checkedAt: string|null };
  export type UpdateDto = Static<typeof UpdateSchema>;
  // server version.ts / manifest.ts
  export function isNewer(candidate: string, current: string): boolean;   // numeric, so 0.10.0 > 0.9.9
  export function readManifest(text: string): { version: string } | null; // null unless strict x.y.z; accepts one leading 'v'
  // module.ts
  export interface UpdatesDeps { kind: UpdateKind; version: string; fetch?: typeof fetch; now?: () => number }
  export interface UpdatesPort { read(): UpdateDto; checkNow(): Promise<UpdateDto>; offered(): string | null; start(): void; stop(): void }
  export function createUpdatesModule(deps: UpdatesDeps): UpdatesPort;
  ```
  Server `fence.json` copies the shape of `src/server/slices/insights/fence.json` (exports `module` and `routes` to `server/composition`). Shared: `{ "tags": ["shared/updates"] }`.

- [ ] **Step 1: Write the failing tests** (a fake `fetch` and `now` throughout).
  - `version.test.ts`: `isNewer('0.4.0','0.3.1')` and `isNewer('0.10.0','0.9.9')` are true. Equal, older and `isNewer('0.3.1','0.4.0')` are false.
  - `manifest.test.ts`: `readManifest('{"version":"0.4.0","notes":"x","platforms":{}}')` and `'v0.4.0'` give `{ version: '0.4.0' }`. Null for `0.4`, `0.4.0-rc1`, `01.2.3`, `[]`, `not json`, and text over 262,144 bytes.
  - `module.test.ts`:
    - `check offers 0.4.0 to 0.3.1`: `available` true, `latest` `0.4.0`, `releaseUrl` `https://github.com/arolariu/software-factory/releases/tag/v0.4.0`, `offered()` `'0.4.0'`.
    - `ignores a url and notes in the file`: a manifest with `"url":"https://evil.test"` doesn't reach the DTO.
    - `says nothing for an equal, older or no-newer version`: `available` false, `offered()` null.
    - `a failed check changes nothing`: rejection, `AbortSignal` timeout, status 500, a non-HTTPS final `response.url`, an oversized streamed body and bad JSON each leave the previous snapshot (first time: `latest` null) and log `UPDATE_CHECK_FAILED` once.
    - `calls the network at most once a minute`: two `checkNow()` within 60 s make one request, and a third after 61 s makes a second.
    - `web shows the command, the others don't`: `kind:'web'` gives `command` `bash scripts/update.sh v0.4.0`, and `desktop` and `container` give null.
    - `start schedules the first check shortly after and then daily; stop clears both` (fake timers, `unref`'d).
- [ ] **Step 2: Run them.** `npm test -- src/server/slices/updates`. Expected: FAIL (modules missing).
- [ ] **Step 3: Implement.** The request goes to `UPDATE_MANIFEST_URL` with `Accept: application/json`, `AbortSignal.timeout(10_000)`, and reads the body as a stream up to the cap. The constants (cap, intervals) live in `server/slices/updates/constants.ts`.
- [ ] **Step 4: Run the tests and the architecture check.** `npm test -- src/server/slices/updates src/server/core/architecture-rules.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Add the updates module that reads the release's update file"`.

### Task 3: Routes and server wiring

**Files:**
- Create: `src/server/slices/updates/routes.ts`
- Modify: `src/server/core/composition/{types.ts,management-runtime.ts,management-routes.ts}`, `src/server/main.ts`
- Test: `src/server/slices/updates/routes.test.ts`, `src/server/core/every-route.test.ts`, `src/server/main.test.ts` (or the nearest existing startup test)

**Interfaces:**
- Consumes: `UpdatesPort`, `createUpdatesModule`, `UpdateSchema`.
- Produces: `registerUpdatesRoutes(app: FastifyInstance, options: { updates: UpdatesPort; guards: HttpSessionGuards }): void`. Routes `GET /api/updates` and `POST /api/updates/check`, both `access: 'owner'`, both answering `UpdateSchema` with `Cache-Control: no-store`. `ManagementOptions.update?: { kind: UpdateKind; version: string; fetch?: typeof fetch }`. `ManagementRoutes.updates?: UpdatesPort`.

- [ ] **Step 1: Write the failing tests.** `routes.test.ts`: the owner gets the DTO from a stub port, a stranger is refused like the other owner routes, `POST` without the CSRF token is refused, and the response matches `UpdateSchema`. A startup test: `startServer` with a stubbed `fetch` serves `GET /api/updates` with `kind` `web`, `current` equal to `build.version`, and with `container: true` gives `kind` `container`. `startServer` also resolves while the stubbed `fetch` never answers, so a slow GitHub can't delay startup.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.** `startServer` passes `update: { kind: options.container ? 'container' : desktop ? 'desktop' : 'web', version: build.version }` inside `managed`. `openManagementRuntime` creates the module, calls its `start()` from the runtime's `start()` and `stop()` from `stop`. `registerManagementRoutes` registers the routes when `management.updates` exists.
- [ ] **Step 4: Run** `npm test -- src/server/slices/updates src/server/core/every-route.test.ts src/server/main.test.ts src/server/core/architecture-rules.test.ts` and `npm run check`. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Serve the update state to the owner"`.

### Task 4: The update messages between server, app and page

**Files:**
- Modify: `src/shared/core/desktop-constants.ts`, `src/shared/core/desktop.ts`, `src/shared/core/desktop.samples.test.json`, `src/shared/slices/settings/schemas.ts`, `src/server/slices/settings/desktop-routes.ts`, `src/server/core/composition/{types.ts,management-routes.ts,management-runtime.ts}`, `src-tauri/protocol/src/lib.rs`
- Test: `src/server/slices/settings/desktop-routes.test.ts`, `src-tauri/protocol/src/tests.rs`, the TypeScript sample test next to `desktop.ts`

**Interfaces:**
- Produces (TypeScript): `DESKTOP_UPDATE_STATES = ['idle','downloading','asking','installing','failed']`, `DESKTOP_UPDATE_REASONS = ['unsupported','space','download','signature','install','offered']`. `DesktopUpdate = strictObject({ state, percent: Integer 0..100, reason?: reason })`. Messages: action `update.read` (empty), action `update.start` (`{ version: text(64) }`), reply `update` (`DesktopUpdate`). `DesktopUpdateStart` request schema in the settings shared schemas. Route option `offeredUpdate: () => string | null`, and `ManagementRoutes.offeredUpdate`, which `openManagementRuntime` sets to `() => updates?.offered() ?? null` from Task 3's module.
- Produces (Rust, `factory-desktop-protocol`): `Action::UpdateRead {}` (`"update.read"`), `Action::UpdateStart(UpdateStart { version: String })` (`"update.start"`), `Reply::Update(UpdateView { state: UpdateState, percent: u8, reason: Option<UpdateReason> })`. `UpdateState` and `UpdateReason` serialize as the lowercase names above, and `reason` is omitted when absent. Add the three type names to each `TYPES` list.
- Meaning: `idle` with a reason means the app can't install now (`unsupported`). `failed` carries `offered`, `space`, `download`, `signature` or `install`.

- [ ] **Step 1: Write the failing tests.**
  - Samples: under `action.current` add `update.read` and `update.start` (`{"version":"0.4.0"}`). Under `reply.current` add `update` in `idle` (with `unsupported`), `downloading` (`percent` 42) and `failed` (`signature`). Under `later` add an extra field on each. Under `refused` add `percent` 101 and an unknown `state`.
  - `desktop-routes.test.ts`: `GET /api/desktop/update` answers an action `update.read` with the `x-factory-desktop-action: 1` header. `POST` with the offered version answers `update.start` with that version. `POST` with another version, or when `offeredUpdate()` is null, is refused with an existing problem code and no action header. A non-owner is refused.
  - The Rust protocol tests (`follows_every_sample`) read the new samples.
- [ ] **Step 2: Run them.** `npm test -- src/server/slices/settings/desktop-routes.test.ts src/shared/core` and `cargo test --locked --manifest-path src-tauri/Cargo.toml -p factory-desktop-protocol`. Expected: FAIL.
- [ ] **Step 3: Implement** the constants, schemas, route and Rust types.
- [ ] **Step 4: Run both again and `npm run check`.** Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Add the update messages to the desktop contract"`.

### Task 5: The app's update state machine

**Files:**
- Create: `src-tauri/app/src/update.rs`, `src-tauri/app/src/update/tests.rs`
- Modify: `src-tauri/app/src/actions.rs`, `src-tauri/app/src/main.rs` (`mod update;`)
- Test: `src-tauri/app/src/update/tests.rs`, `src-tauri/app/src/actions/tests.rs`

**Interfaces:**
- Consumes: `UpdateView`, `UpdateState`, `UpdateReason`, `Action::UpdateRead`, `Action::UpdateStart`.
- Produces:
  ```rust
  pub enum Failure { Offered, Download, Signature, Install }
  pub trait Candidate: Send { fn version(&self) -> &str; fn size(&self) -> Option<u64>;
      fn download(&mut self, progress: &mut dyn FnMut(u8)) -> Result<(), Failure>; // checks the signature
      fn install(&mut self) -> Result<(), Failure>; }
  pub trait Source: Send + Sync { fn find(&self) -> Result<Option<Box<dyn Candidate>>, Failure>; }
  pub trait Machine: Send + Sync { fn is_development_build(&self) -> bool; fn installed_in(&self) -> Option<PathBuf>;
      fn is_writable(&self, dir: &Path) -> bool; fn free_bytes(&self, dir: &Path) -> Option<u64>; }
  pub struct Updates;  // managed as Arc<Updates>
  impl Updates { pub fn new(source: Box<dyn Source>, machine: Box<dyn Machine>) -> Self;
      pub fn view(&self) -> UpdateView;   // idle+unsupported when the machine can't be updated; never blocks
      pub fn start<R: Runtime>(self: &Arc<Self>, app: &AppHandle<R>, version: &str) -> UpdateView; }
  ```
  `start` runs on its own thread: find, then check it's `version` (else `failed`+`offered`), then free space at least three times the package size (else `failed`+`space`), download (percent in whole numbers, `signature` or `download` on failure), then `asking`. Task 6 makes the question and the install. Until then `asking` ends in `idle`.

- [ ] **Step 1: Write the failing tests** with fake `Source`, `Candidate` and `Machine`, using `mock_app` from `crate::tests`:
  - `view_is_unsupported_for_a_development_build` and `..._when_the_app_cannot_be_replaced` (not writable, or no install folder).
  - `refuses_a_version_the_endpoint_does_not_offer`: `failed`+`offered`, `download` never called.
  - `refuses_with_too_little_room`: `failed`+`space` when free bytes are under 3× the size, `download` never called.
  - `reports_whole_percent_and_ends_asking`.
  - `tells_a_bad_signature_from_a_failed_download`: `signature` and `download`, `install` never called.
  - `a_second_start_changes_nothing_while_one_runs`: `find` is called once.
  - `actions.rs`: `perform` maps `UpdateRead` and `UpdateStart` to `Reply::Update`.
- [ ] **Step 2: Run them.** `cargo test --locked --manifest-path src-tauri/Cargo.toml -p factory-desktop-app update`. Expected: FAIL.
- [ ] **Step 3: Implement** `Updates` (a mutex around the phase) and the `perform` arms. `perform` stays synchronous: `start` returns the current view at once.
- [ ] **Step 4: Run the tests and `cargo clippy --locked --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`.** Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Add the update state machine to the desktop app"`.

### Task 6: The real updater, the question and the install

**Files:**
- Create: `src-tauri/app/src/update/plugin.rs`, `src/server/slices/updates/release-config.test.ts`
- Modify: `src-tauri/Cargo.toml`, `src-tauri/app/Cargo.toml`, `src-tauri/app/tauri.conf.json`, `src-tauri/app/src/{update.rs,quit.rs,main.rs}`, the Windows and Unix free-space code, `Cargo.lock`
- Test: `src-tauri/app/src/quit.rs` tests, `src-tauri/app/src/update/tests.rs`, the permission-file test in `src-tauri/app/src/tests.rs`, `src/server/slices/updates/release-config.test.ts`

**Interfaces:**
- Consumes: `Updates`, `Source`, `Candidate`, `Machine`.
- Produces: `pub fn request_update<R: Runtime>(app: &AppHandle<R>, install: impl FnOnce(&AppHandle<R>) + Send + 'static, declined: impl FnOnce() + Send + 'static)` in `quit.rs`. `update::plugin::{PluginSource, SystemMachine}`.

- [ ] **Step 1: Write the failing tests.**
  - `quit.rs` › `update_asks_only_when_it_interrupts_something`: with no session and no unsaved text it calls `install` without a question. With one session the question text starts `One local session is running` and its title is `Install the update and restart?`, with buttons `Install and restart` and `Not now`.
  - `declining_never_stops_the_server_or_installs`: `declined` runs, `install` doesn't, and the view returns to `idle`.
  - macOS only (`cfg`): the question adds that the system asks for the keychain password and that **Always Allow** stops it.
  - `update/tests.rs` › `the_owner_agreeing_installs_once_and_reports_installing`, and `install_is_never_called_unless_the_owner_agreed_after_the_download` (quitting while the download runs ends the app without an install).
  - `release-config.test.ts` › `configures the updater as the server expects`: `tauri.conf.json` has `plugins.updater.endpoints` equal to `[UPDATE_MANIFEST_URL]`, `windows.installMode` `passive`, and a `pubkey` that decodes to text starting `untrusted comment: minisign public key`.
  - The permission-file test (ADR 0039 point 3) fails if any capability lists a permission that starts with `updater:`.
  - `SystemMachine`: `is_development_build` is true when the identifier ends in `.dev`. On Linux `installed_in` is the `APPIMAGE` file's folder and none without it.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Pin `tauri-plugin-updater = "=2.14.1"` (re-check cargo resolves it against `tauri =2.13.1`).
  - `tauri.conf.json` gets `plugins.updater` with the public key, the one endpoint and `windows.installMode` `passive`. If the pinned plugin has `requireSignedVersion`, set it to true. If not, note that in ADR 0040.
  - `PluginSource` and `SystemMachine` use `app.updater_builder()` and `download`/`install` separately. Free space uses `libc::statvfs` on Unix (add `libc.workspace = true` for `cfg(unix)`) and `GetDiskFreeSpaceExW` through the existing `windows` crate (enable its feature).
  - `request_update` reuses `Loss::now` and `Loss::exceeds` from `quit.rs`. On agreement the install closure stops the server as `quit` does, calls `install()`, then `app.restart()` (Windows: the installer ends the app and relaunches it itself).
  - `main.rs` adds `tauri_plugin_updater::Builder::new().build()` and manages `Arc<Updates>`. Log `Software Factory <version> started.` once at start.
- [ ] **Step 4: Run** the Rust tests, clippy, and `cargo fmt --manifest-path src-tauri/Cargo.toml --all -- --check`. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Install updates from the desktop app"`.

### Task 7: The banner in the portal

**Files:**
- Create: `src/web/slices/updates/{fence.json,constants.ts,api.ts,model.ts,UpdateBanner.svelte}`
- Modify: `src/web/shell/desktop.ts`, `src/web/shell/AppShell.svelte`, `src/web/shell/routing/commands.ts`
- Test: `src/web/slices/updates/{model.test.ts,UpdateBanner.test.ts}`, `src/web/shell/desktop.test.ts`, `src/web/shell/routing/commands.test.ts`

**Interfaces:**
- Consumes: `UpdateDto`, `DesktopUpdateView`, the `/api/updates` routes, `/api/desktop/update`.
- Produces: `readDesktopUpdate(signal: AbortSignal): Promise<DesktopUpdateView>` and `startDesktopUpdate(version: string, signal: AbortSignal): Promise<DesktopUpdateView>` in `shell/desktop.ts`, which throw `unreadable()` for a state or reason outside the lists. In the slice: `readUpdate`, `checkUpdateNow`, `UPDATE_DISMISSED_KEY = 'factory.updateDismissed'`, `shouldShow(update: UpdateDto, dismissed: string | null): boolean`, `<UpdateBanner desktop={boolean} />`, and a `{ kind: 'check-updates' }` command action.

- [ ] **Step 1: Write the failing tests.**
  - `model.test.ts`: hidden when `available` is false and when `dismissed === latest`. Shown again when a newer `latest` arrives.
  - `UpdateBanner.test.ts`: container shows **What's new** and **Later** only. Web shows **Show command**, which reveals `bash scripts/update.sh v0.4.0` with a copy button. Desktop idle shows **Download & install**. Clicking it calls `startDesktopUpdate('0.4.0')`, shows `Downloading… 42%` while polling every second, and on `failed`+`signature` shows the reason, **Try again** and a link to the release for a manual download. `idle`+`unsupported` shows no button, the reason and **What's new**. **Later** persists across a remount, because the key is in local storage.
  - `desktop.test.ts`: both new functions read a valid reply and reject an unknown state.
  - `commands.test.ts`: a **Check for updates** command exists in the Actions group.
- [ ] **Step 2: Run them.** `npx vitest run --config vitest.ui.config.ts src/web/slices/updates src/web/shell/desktop.test.ts src/web/shell/routing/commands.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Use `NoticeBanner` and `CopyButton`. `AppShell.svelte` renders the banner just before `<ShellBanners>` and handles the command by calling `checkUpdateNow()`, then a toast: `Up to date (0.4.0).` or `Version 0.4.0 is available.` While installing, the page tolerates the server going away.
- [ ] **Step 4: Run the tests, `npm run check` and `npm test -- src/server/core/architecture-rules.test.ts`.** Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Show an update banner in the portal"`.

### Task 8: Release assets

**Files:**
- Create: `scripts/release-assets.sh`, `src-tauri/app/tauri.updater.conf.json`
- Modify: `scripts/package-desktop-sidecar.sh`
- Test: `src/server/slices/updates/release-assets.test.ts`

**Interfaces:**
- Consumes: `readManifest` from Task 2.
- Produces: `bash scripts/release-assets.sh stage <version> <target> <package-dir> <out-dir>` renames each package and its `.sig` to `software-factory_<version>_<linux|windows|macos>_<x64|arm64>.<AppImage|exe|app.tar.gz>`, and `bash scripts/release-assets.sh manifest <version> <assets-dir> [--base-url <url>]` writes `latest.json` and `SHA256SUMS` there. `tauri.updater.conf.json` is `{ "bundle": { "createUpdaterArtifacts": true } }`.

- [ ] **Step 1: Write the failing tests** with fake package and `.sig` files in a temp folder.
  - `manifest` writes `latest.json` with `version` `0.4.0`, `pub_date` in RFC 3339, and `platforms` keys `linux-x86_64`, `windows-x86_64`, `darwin-aarch64`. Each `url` is `https://github.com/arolariu/software-factory/releases/download/v0.4.0/<renamed file>` and each `signature` is the `.sig` text. `readManifest` of the file gives `0.4.0`.
  - With any platform's package or signature missing, `manifest` exits 1 and writes no file.
  - `--base-url http://127.0.0.1:18765` changes only the URLs.
  - `stage` gives the names above, and refuses an unknown target.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement** the script. In `package-desktop-sidecar.sh`, `FACTORY_SIGN_UPDATE=1` merges `tauri.updater.conf.json`, fails unless `TAURI_SIGNING_PRIVATE_KEY` is set, copies the `.sig` beside the package and, on macOS, bundles `app,dmg` and copies the `.app.tar.gz` and its `.sig` too. Without it the script behaves as before.
- [ ] **Step 4: Run** the new tests and the existing packaging tests (`npm test -- src/server/core/tooling-scripts.test.ts src/server/slices/updates`). Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Add the scripts that prepare release assets"`.

### Task 9: `scripts/update.sh` for a web checkout

**Files:**
- Create: `scripts/update.sh`
- Test: `src/server/slices/updates/update-script.test.ts`

**Interfaces:**
- Produces: `bash scripts/update.sh v<x.y.z>`. Exit 0 on success or when already on the tag, 1 with a one-line reason otherwise. It ends by printing: `Start the server again. Your data upgrades by itself at the next start, after a backup.`

- [ ] **Step 1: Write the failing tests** against throwaway repositories (a bare `origin` with tags, plus a clone) and a fake `npm` on `PATH` that records its calls and fails on demand.
  - A clean branch behind `v0.4.0` is fast-forwarded to it, and a later `git pull` still works.
  - A detached checkout at an older tag detaches at the new one.
  - Already on the tag: exit 0, no `npm` calls.
  - Refused with the checkout unchanged: local changes, a tag missing on `origin`, a branch holding commits the tag lacks, and a tag whose version isn't higher than the current one.
  - If the fake `npm run build` fails, `HEAD` is back on the old commit and `dist/` and `node_modules/` hold their old contents. `data/` is never touched.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.** Stage the install and build in a temporary `git worktree` next to the checkout, and only on success fast-forward or detach in place and swap `node_modules` and `dist` by renames. Use `npm ci --ignore-scripts --strict-peer-deps` and `npm run build` in the staging folder.
- [ ] **Step 4: Run the tests.** Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Add a script that updates a web checkout to a release"`.

### Task 10: The release workflow and the update gate

**Files:**
- Create: `.github/workflows/release.yml`, `scripts/prove-update.sh`, `src-tauri/app/tauri.update-test.conf.json`
- Modify: `scripts/package-desktop-sidecar.sh`, `src-tauri/app/Cargo.toml` (feature `update-proof`), `src-tauri/app/src/{main.rs,update.rs}`
- Test: `src/server/slices/updates/release-workflow.test.ts`, `src-tauri/app/src/update/tests.rs`

**Interfaces:**
- Produces: workflow jobs `verify`, `package` (matrix of the three targets), `prove` (matrix), `draft`. `FACTORY_UPDATE_PROOF=1` makes `package-desktop-sidecar.sh` merge `tauri.update-test.conf.json` (endpoint `http://127.0.0.1:18765/latest.json`, `dangerousInsecureTransportProtocol` true) and build with `--features update-proof`. Under that feature only, `FACTORY_PROOF_UPDATE=<version>` makes the app call `Updates::start` once the portal works, skipping the server's approval. Everything after that is the real path. `bash scripts/prove-update.sh <target> <old-package-dir> <new-assets-dir>`.

- [ ] **Step 1: Write the failing tests.**
  - `release-workflow.test.ts` (parses the YAML): triggers only on tags `v*`. Only `package` names `environment: release`. Only `draft` has `contents: write`, and it `needs` `prove`. `draft` creates the release with `--draft`, never publishes it, and uploads `latest.json` in its last upload step. Every `uses:` is a 40-character SHA. Checkouts set `persist-credentials: false`. `verify` fails when the tag differs from `package.json`. `update-proof`, `FACTORY_UPDATE_PROOF` and `tauri.update-test` appear only in `prove`-related steps.
  - `update/tests.rs` › `the_proof_hook_does_nothing_without_the_feature` (compile-time), and with it, `start` is called once.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Workflow: `verify` (version equals tag, `npm run check`), `package` (stage native dependencies as in `desktop-ci.yml`, `FACTORY_SIGN_UPDATE=1`, the two secrets, `release-assets.sh stage`, upload artifacts), `prove` (for each target: `set-version.sh 0.0.0`, build the old package with `FACTORY_UPDATE_PROOF=1`, run `prove-update.sh`), `draft` (`release-assets.sh manifest`, `gh release create --draft --generate-notes` with the packages, checksums and signatures, then `gh release upload latest.json`).
  - `prove-update.sh` serves the new assets from a loopback server with the manifest from `--base-url`, starts the old app under the same keyring and display setup as `desktop-start-package.sh`, and reads its log. It passes when the log shows `Software Factory 0.0.0 started.`, the update installing, `Software Factory <new> started.` and `The portal works.`, with the `factory_instance` row unchanged. A second run serves a package with one flipped byte and passes when the update is refused with the signature reason and the old version starts again.
  - If a system can't be driven in CI, stop and report which, with the evidence. The spec lets the owner decide.
- [ ] **Step 4: Run** `npm test -- src/server/slices/updates/release-workflow.test.ts`, the Rust tests with and without `--features update-proof`, and `bash scripts/prove-update.sh` on this host's target if it can run.
- [ ] **Step 5: Commit** `git commit -m "Add the release workflow and the update gate"`.

### Task 11: Records and guides

**Files:**
- Create: `docs/adr/0040-releases-and-updates-from-github.md`
- Modify: `docs/adr/README.md`, `docs/architecture/README.md` (shell banners, desktop messages, the new slice), `docs/architecture/diagrams/` (a sequence diagram of the desktop update, following its README), `GLOSSARY.md`, `docs/operations.md` ("Install, update or remove the app", "Try the app by hand", a new "Release a version" section), `README.md`
- Test: `src/server/core/architecture-rules.test.ts`

- [ ] **Step 1: Write ADR 0040** from `docs/adr/template.md` with status `proposed`, covering the new boundary (GitHub to the owner's computer), the updater key and its loss, the `release` environment, the draft-then-publish rule, and any `requireSignedVersion` gap. Add its index row.
- [ ] **Step 2: Update the guides.** `operations.md`: the banner, the one-click desktop update, `update.sh` for a checkout, the container notice, and the macOS keychain question. The hand check gains "update from the previous release". "Release a version" lists the owner's one-time GitHub setup (the `release` environment with a required reviewer who may approve their own run, a tag rule for `v*`, the two secrets, an offline copy of the key) and the steps: `bash scripts/set-version.sh`, push the tag, approve the deployment, check the draft, publish, update by hand from the previous release, and set the release back to a draft if that fails. The first two releases rehearse the real path: install the first by hand, then update to the second from the banner on each system before telling anyone else. Add the new terms to the glossary and the slice to the architecture overview.
- [ ] **Step 3: Run** `npm test -- src/server/core/architecture-rules.test.ts` (document links and the image build's file list). Expected: PASS.
- [ ] **Step 4: Run the whole suite** `npm test`, `npx vitest run --config vitest.ui.config.ts`, `npm run check` and the Rust checks. Expected: PASS, with coverage still above 95% (`npm run coverage`).
- [ ] **Step 5: Commit** `git commit -m "Record the update decision and document releases"`. In the pull request, put the proposed ADR 0040 at the top.
