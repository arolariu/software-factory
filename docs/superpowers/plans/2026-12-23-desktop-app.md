# Standalone Desktop App Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn the Tauri wrapper into a standalone app that opens at once, keeps working in the tray, says when it needs the owner, and recovers by itself.

**Architecture:** The Fastify server still decides everything. It reports what's waiting on its existing output pipe and approves native actions with a marked answer. The Rust app acts on both, and the portal page gets no native permissions. One versioned contract, defined in TypeBox and mirrored in a small Rust crate, covers every message between them.

**Tech Stack:** Rust 1.95 (edition 2024), Tauri 2.13.1 and its plugins, Node 24.22.3, Fastify 5, TypeBox 1.4.7, SQLite, Svelte 5, Vitest 5, and rolldown 1.2.19, which Vite 8 already installs.

**Spec:** [Standalone desktop app](../specs/2026-12-22-desktop-app-design.md)

**Status:** Approved on 23 December 2026, and built. Tasks 1 to 16 and 28 were built by subagents, the others in one session.

| Part | Tasks | What works afterwards |
|---|---|---|
| 1. A working base | 1–2 | The app stays open on Linux. The desktop workflow runs on demand and builds packages again. |
| 2. The window and the contract | 3–7 | One copy runs, the window remembers its place, and file drop and portal links work. Every later message has a contract. |
| 3. Starting and recovering | 8–10 | A start screen appears at once. A server that stops is restarted. There's a log. |
| 4. A faster start | 11 | The server ships as a few files. |
| 5. What's waiting | 12–19 | Tray, badge, title and notifications. |
| 6. Staying open | 20–22 | Closing keeps the app running. Quitting never loses work silently. It can start at sign-in and stay awake. |
| 7. Settings and files | 23–27 | The **Desktop** tab, **Show workspace** and saved-file notices. |
| 8. Staying signed in | 28 | One sign-in lasts until you sign out. |
| 9. Moving around | 29–32 | Back, forward, reload, zoom, find and the macOS menu. |

Task 28 runs right after Task 14. The tray may show titles only while the owner is signed in, and the server can only tell
if its session and the window's cookie live equally long.

## Before you start

- **Start once PR #178 is merged,** as the owner asked. Rebase onto it first, then check the
  names below again. Each exists on `main` at `ebc1d4ad3` and on that branch at `146325008`.
  The PR edits 33 of the same files, removes the `launch` argument of
  `createConfiguredPortal`, and renames `schemaVersion` to `SCHEMA_VERSION`.
- **Leave the flaky tests to the build-gate project,** which is being designed separately. It
  covers test fonts, worker counts and time limits. Task 1 only stops coverage from blocking
  packages, so the `coverage` job can stay red until that project lands. PR #175 changes the
  coverage command. Nothing here touches it.
- **Ask before anything leaves this machine.** Pushing, opening pull requests and running
  the workflow need the owner's go-ahead. The intended shape is one pull request per part,
  each based on the one before.
- **Never open the owner's data.** Until Task 3, a development build uses the installed
  app's data folder. Don't start the app before then.
- **The bundled server is already proven.** A throwaway build on 23 December started,
  answered the same requests and recorded all 120 kinds of telemetry the current one does.
  Task 11 has the settings that worked and the trap it hit.

## Global Constraints

- Tauri: `tauri` 2.13.1, `tauri-build` 2.8.1, `@tauri-apps/cli` 2.13.1.
- Plugins: opener 2.7.3, single-instance 2.5.5, window-state 2.5.1, notification 2.8.1,
  autostart 2.7.0, dialog 2.9.0, log 2.10.2. Also `keepawake` 0.6.1, `rfd` 0.18.0,
  `serde` 1.0.230, `serde_json` 1.0.157, `log` 0.4.35 and `zbus` 5.19.0. All are exact `=` pins in
  `[workspace.dependencies]`. (`serde` 1.0.229 was withdrawn, and older `serde_json` releases have known
  vulnerabilities.)
- `tauri` keeps `default-features = false`. List its default features except `dynamic-acl`.
- Commit `Cargo.lock` with every dependency change. Build once without `--locked` to write it.
- No capability names a `remote` address. Only the start screen may call commands: `retry`,
  `show_logs` and `quit`. None takes an argument.
- Every message between TypeScript and Rust goes through the contract in Tasks 5 and 6.
  Senders are strict, receivers are tolerant, and a line is at most 256 KiB.
- Titles, labels and addresses of work items never go in the log. Log types, counts and codes.
- `/api/desktop/*` exists only in the desktop app. In a browser the portal looks and behaves
  as it does today.
- In the portal, only `src/web/shell/desktop.ts` reads `window.__factoryDesktop`. Everything
  else asks `useShell().desktop`.
- The container takes `src/` as one folder. A new script or another file outside it needs a line in `.containerignore`.
- Each slice has a `fence.json` that lists what it offers and uses. Each route says who may call it. Each SQL statement is
  prepared when its store is created. `npm run check` includes the linter.
- Files stay under 1,000 lines, `SettingsPage.svelte` and `JobsPage.svelte` under 500, and
  `composition/portal.ts` under 650.
- Tests sit beside the code: `<name>.test.ts`, and for Rust a `tests` module or `tests.rs`.
  Keep the 95% coverage gates. Use invented data only.
- Repository automation is Bash. Build steps may be Node, like `scripts/build-artifacts.mjs`.
- Only the owner accepts an ADR.
- Don't bring back the installed-app tests and evidence scripts removed in December.
- **Commit** in a step means: `git add` the files that step changed, by name, then `git commit` with the quoted
  message and the trailer `Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>`.
- In every task, these names stand for the full commands:

  ```bash
  ts()   { npx vitest run "$@"; }                                    # server and shared
  ui()   { npx vitest run --config vitest.ui.config.ts "$@"; }       # portal
  rust() { cargo +1.95.0 test --locked --manifest-path src-tauri/Cargo.toml "$@"; }
  ```

- Before each commit, also run what the change touches: `npm run check` for TypeScript and
  Svelte; for Rust, `cargo +1.95.0 fmt --manifest-path src-tauri/Cargo.toml --all -- --check` and
  `cargo +1.95.0 clippy --locked --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`.

## Review Focus

1. **Quitting while the page is frozen or reloading.** The app must still quit. No answer
   within a second counts as "may be unsaved" (Task 21).
2. **Opening the app twice in quick succession,** before the first copy has a window. One
   window appears and nothing crashes (Task 4).
3. **Waking up after hours with many new items.** You get one notification, not twenty (Task 18).
4. **Saving a file with an awkward name:** path parts, reserved Windows names, 300 characters
   or a name that exists. It stays in Downloads and never overwrites (Task 27).
5. **A settings file that can't be written.** The switch goes back and the app says so, instead
   of losing the choice at the next start (Tasks 12 and 25).

## Files

| Where | What it's for |
|---|---|
| `src/shared/core/desktop.ts`, `desktop.samples.test.json` | The contract and its samples |
| `src-tauri/protocol/` | The contract in Rust, shared by the other two crates |
| `src-tauri/supervisor/src/output.rs` | Reads the server's lines after start-up |
| `src-tauri/app/src/main.rs` | Plugins, setup and the run loop only |
| `…/issue.rs`, `server.rs`, `start_screen.rs` | Start-up problems, restarts, the start screen |
| `…/adapter.rs`, `proxy.rs`, `actions.rs`, `native.rs` | Data folder and proxy, approved actions, what the proxy may ask for |
| `…/window.rs`, `reach.rs`, `page.rs` | The window, where it may be, and messages to the page |
| `…/settings.rs`, `status.rs`, `tray.rs`, `badge.rs`, `notify.rs` | The settings file, and what's waiting and how it's shown |
| `…/quit.rs`, `awake.rs`, `login.rs`, `saved.rs`, `menu.rs` | One behavior each |
| `src/server/slices/runs/desktop-reads.ts`, `slices/jobs/desktop-reads.ts` | A small read in each slice |
| `src/server/core/composition/desktop-feed.ts`, `desktop-status.ts` | Gather the status, write it as lines |
| `src/server/slices/settings/desktop-routes.ts` | Approve native actions |
| `src/web/shell/desktop.ts` | The only place the portal knows about the app |
| `src/web/shell/layout/DesktopControls.svelte`, `feedback/FindBar.svelte`, `ui/desktop-keys.ts`, `ui/find.ts` | Window controls in the portal |
| `src/web/slices/settings/components/DesktopSettingsTab.svelte` | The **Desktop** tab |

`src-tauri/app/src/` files are written as `…/` above. Each managed state is its own type:
`Arc<DesktopAdapter>`, `Arc<PageEvents>`, `Arc<ServerKeeper>`, `Arc<SettingsStore>`,
`Arc<StatusBoard>`, `Arc<SavedFiles>`.

---

## Part 1: A working base

### Task 1: Package even when only coverage fails, and run the workflow on demand

**Files:**
- Modify: `.github/workflows/desktop-ci.yml`
- Modify: `CONTRIBUTING.md` (last paragraph), `docs/adr/README.md` ("Reserved numbers")

**Interfaces:**
- Produces: jobs `checks`, `coverage` and `package`; `gh workflow run desktop-ci.yml --ref <branch>`

- [ ] **Step 1: Add the manual trigger by itself**

  Add `workflow_dispatch:` under `on:`. GitHub offers a manual run only when the workflow on
  `main` has this trigger, so it needs a commit that can merge first.

- [ ] **Step 2: Commit** `ci: let the desktop workflow run on demand`

- [ ] **Step 3: Split the `quality` job**

  `checks` keeps the Rust toolchain, the native packages, `npm run check`, `cargo fmt`,
  `cargo test` and `cargo clippy`. `coverage` gets Node, `npm ci`, the Playwright install and
  `npm run coverage`. `package` needs only `checks`. Both run on `ubuntu-22.04`. Keep the
  coverage command and thresholds as they are.

- [ ] **Step 4: Check the shape**

  ```bash
  node --input-type=module -e "
  import { readFileSync } from 'node:fs';
  import { parse } from 'yaml';
  const { on, jobs } = parse(readFileSync('.github/workflows/desktop-ci.yml', 'utf8'));
  console.log('workflow_dispatch' in on, Object.keys(jobs), jobs.package.needs);
  console.log(jobs.checks.steps.some(({ run }) => run?.includes('coverage')));"
  ```

  Expected: `true [ 'checks', 'coverage', 'package' ] checks`, then `false`.

- [ ] **Step 5: Say how to run it**

  In `CONTRIBUTING.md`, replace "do not rely on it to validate a proposed branch" with how to
  run it on a branch before merging a desktop change. In the ADR index, say it also runs on demand.

- [ ] **Step 6: Commit** `ci: build desktop packages even when only coverage fails`

### Task 2: Keep the server running on Linux after start-up ends

Linux signals the server when the *thread* that started it ends. Start-up runs on a short-lived
thread, so the app loses its server a moment after it's ready.

**Files:**
- Modify: `src-tauri/supervisor/src/platform/unix.rs`, `platform/windows.rs`, `lib.rs` (`start_internal`)
- Test: `src-tauri/supervisor/src/tests.rs`

**Interfaces:**
- Produces: `OwnedChild::spawn(command: Command) -> io::Result<OwnedChild>` (takes the command by value)

- [ ] **Step 1: Write the failing test**

  ```rust
  #[test]
  fn child_outlives_the_thread_that_started_it() {
      let mut child = thread::spawn(|| {
          OwnedChild::spawn(test_fixture("tests::descendant_listener_fixture")).unwrap()
      })
      .join()
      .unwrap();
      let mut output = BufReader::new(child.take_stdout().unwrap());
      let port = read_line_marker(&mut output, "listening ").parse::<u16>().unwrap();
      thread::sleep(Duration::from_millis(300));

      TcpStream::connect((Ipv4Addr::LOCALHOST, port))
          .expect("the server ended with the thread that started it");
      child.force_stop_tree().unwrap();
      listener_closes(port);
  }
  ```

- [ ] **Step 2: Run it on Linux and see it fail**

  Change the signature and its three callers in `tests.rs` first, so the test compiles.

  ```bash
  MSYS_NO_PATHCONV=1 podman run --rm -v "$(pwd -W):/work:ro" -e CARGO_TARGET_DIR=/tmp/target \
    -w /work docker.io/library/rust:1.95.0-bookworm \
    cargo test --locked --manifest-path src-tauri/Cargo.toml -p factory-desktop-supervisor child_outlives
  ```

  Expected: FAIL, either "fixture did not report listening" or "the server ended with the thread".

- [ ] **Step 3: Implement**

  In `unix.rs`, spawn on a thread named `factory-desktop-owner`. It sends the `Child` back, then
  waits on a channel whose sender lives in `OwnedChild`, so the thread ends only after the child
  is reaped. Keep `PR_SET_PDEATHSIG`. In `lib.rs`, build a fresh `Command` in a helper,
  `fn sidecar_command(runtime: &RuntimePaths, data_dir: &Path, client_id: Option<&str>, preflight: bool) -> Command`,
  because two places call `launch` and each now needs a command of its own.

- [ ] **Step 4: Run the whole crate on Linux and here**

  Run the command from Step 2 without the filter, then `rust -p factory-desktop-supervisor`.
  Expected: PASS on both, including `forced_supervisor_exit_kills_process_group_grandchild`.

- [ ] **Step 5: Commit** `fix(desktop): keep the server running after start-up on Linux`

**Finish Part 1.** With the owner's go-ahead, push and run the workflow. Expect green `checks`
and three green `package` jobs. By hand on Linux: open the AppImage and leave it open for five
minutes.

---

## Part 2: The window and the contract

### Task 3: Separate development data, then update Tauri

**Files:**
- Create: `src-tauri/app/tauri.dev.conf.json`, `src-tauri/app/src/native.rs`
- Modify: `scripts/package-desktop-sidecar.sh` (dev mode's `tauri_args`), `src-tauri/Cargo.toml`,
  `src-tauri/app/Cargo.toml`, `src-tauri/Cargo.lock`, `package.json`, `package-lock.json`,
  `src-tauri/app/src/{main,adapter,proxy}.rs`, `docs/operations.md` ("Desktop")
- Test: `src-tauri/app/src/tests.rs`, `proxy.rs` tests

**Interfaces:**
- Produces, in `native.rs`:

  ```rust
  /// What the proxy may ask the app to do. Tests use a fake.
  pub trait Native: Send + Sync + 'static {
      /// Shows the folder picker and waits. Never call it on the main thread.
      fn pick_folder(&self) -> Option<PathBuf>;
  }
  pub struct AppNative { app: tauri::AppHandle }
  ```

- Produces: `NativeProxy::start(upstream_port, channel, storage, native: Arc<dyn Native>)`, and in
  the proxy tests `fake_server(answer: fn(&str) -> StatusCode) -> (u16, UnboundedReceiver<Seen>)`,
  `struct Seen { path: String, headers: HeaderMap, body: Bytes }` and `FakeNative`

- [ ] **Step 1: Write the failing identity test in `tests.rs`**

  ```rust
  #[test]
  fn development_builds_keep_their_own_data() {
      let dev: serde_json::Value =
          serde_json::from_str(include_str!("../tauri.dev.conf.json")).unwrap();
      assert_eq!(
          dev,
          serde_json::json!({
              "productName": "Software Factory Dev",
              "identifier": "dev.arolariu.softwarefactory.dev"
          })
      );
      assert!(
          include_str!("../../../scripts/package-desktop-sidecar.sh")
              .contains("--config src-tauri/app/tauri.dev.conf.json")
      );
  }
  ```

- [ ] **Step 2: Run it, add the file and the dev-mode argument, run it again**

  Run: `rust -p factory-desktop-app development_builds`. Expected: FAIL to compile, then PASS.
  Say in `docs/operations.md` that development builds use their own data folder.

- [ ] **Step 3: Commit** `fix(desktop): keep development data apart from the installed app`

- [ ] **Step 4: Write the failing picker test in `proxy.rs`**

  ```rust
  #[tokio::test]
  async fn an_approved_pick_sends_the_chosen_folder_to_the_server() {
      let (port, mut seen) = fake_server(|path| match path {
          PICK_ROUTE => StatusCode::NO_CONTENT,
          _ => StatusCode::OK,
      })
      .await;
      let native = FakeNative::choosing("/work/repo");
      let proxy = NativeProxy::start(port, Zeroizing::new("ab".repeat(32)), None, native).await.unwrap();

      assert!(post(&proxy, PICK_ROUTE, "{}").await.starts_with("HTTP/1.1 200"));
      assert_eq!(seen.recv().await.unwrap().path, PICK_ROUTE);
      let selected = seen.recv().await.unwrap();
      assert_eq!(selected.path, "/api/connectors/local/selected");
      assert_eq!(selected.headers[NATIVE_SELECTION], "1");
      assert_eq!(selected.body, r#"{"directory":"/work/repo"}"#);
  }
  ```

- [ ] **Step 5: Update the versions**

  Set the pins from Global Constraints for `tauri`, `tauri-build`, opener, dialog, `rfd`,
  `serde_json` and `serde` (with `derive`). `tauri` gets `["wry", "compression", "common-controls-v6", "x11", "dbus"]`.
  Tauri 2.13 and rfd 0.16 can't be built together, so change them in one go. `rfd` stays only for
  `show_startup_error`, where no Tauri app exists yet.

- [ ] **Step 6: Implement `Native` and use it in `pick_repository`**

  `AppNative::pick_folder` uses `tauri_plugin_dialog` with `set_parent` on the `main` window and
  `blocking_pick_folder`. Keep `spawn_blocking` in the proxy.

- [ ] **Step 7: Run the tests and check the features**

  ```bash
  rust -p factory-desktop-app
  cargo +1.95.0 tree --locked --manifest-path src-tauri/Cargo.toml -p factory-desktop-app -e features -i tauri | grep -c dynamic-acl
  ```

  Expected: PASS, then `0`. Start `npm run desktop:dev` once and choose a folder in Classic Git.

- [ ] **Step 8: Commit** `build(desktop): update Tauri to 2.13.1 and use its dialog plugin`

### Task 4: One running copy and a window that behaves

**Files:**
- Create: `src-tauri/app/src/window.rs` (move `open_window` and `open_external` here)
- Modify: `src-tauri/app/src/main.rs`, `src-tauri/Cargo.toml`, `src-tauri/app/Cargo.toml`
- Test: `src-tauri/app/src/window.rs` tests

**Interfaces:**
- Produces:

  ```rust
  pub const MAIN: &str = "main";
  /// Shows, restores and focuses the window. False when there isn't one yet.
  pub fn bring_forward<R: Runtime>(app: &AppHandle<R>) -> bool;
  /// The page's title with one count in front. Drops the portal's own `(3) ` or `(≥3) `.
  pub fn window_title(page_title: &str, waiting: u32) -> String;
  ```

- [ ] **Step 1: Write the failing tests**

  ```rust
  #[test]
  fn window_title_carries_one_count() {
      for (page, waiting, title) in [
          ("Runs · Software Factory", 0, "Runs · Software Factory"),
          ("(3) Runs · Software Factory", 2, "(2) Runs · Software Factory"),
          ("(≥3) Runs · Software Factory", 0, "Runs · Software Factory"),
          ("(draft) Notes · Software Factory", 1, "(1) (draft) Notes · Software Factory"),
          ("", 1, "(1) Software Factory"),
      ] {
          assert_eq!(window_title(page, waiting), title);
      }
  }

  #[test]
  fn a_second_launch_before_the_window_exists_does_nothing() {
      let app = tauri::test::mock_app();
      assert!(!bring_forward(app.handle()));
  }
  ```

- [ ] **Step 2: Run them**

  Add `tauri = { workspace = true, features = ["test"] }` to the app's dev-dependencies.
  Run: `rust -p factory-desktop-app window::`. Expected: FAIL to compile.

- [ ] **Step 3: Implement**

  - Register `tauri-plugin-single-instance` before every other plugin. Its callback calls `bring_forward`.
  - Register `tauri-plugin-window-state` with `SIZE | POSITION | MAXIMIZED | FULLSCREEN`. Leave out
    `VISIBLE`, or a window closed to the tray stays hidden at the next start.
  - On the window builder, add `.disable_drag_drop_handler()` so dropped files reach the page, and
    `.on_document_title_changed` to set `window_title(&title, 0)`. Task 17b supplies the count.

- [ ] **Step 4: Run the tests and try it**

  Run: `rust -p factory-desktop-app`. Expected: PASS. In `npm run desktop:dev`: start it twice (one
  window comes forward), move it and restart (same place), and drop a `.zip` on **Plugins**.

- [ ] **Step 5: Commit** `feat(desktop): run one copy, remember the window and accept dropped files`

### Task 5: Define the message contract

**Files:**
- Create: `src/shared/core/desktop.ts`, `src/shared/core/desktop.samples.test.json`
- Modify: `.containerignore`
- Test: `src/shared/core/desktop.test.ts`

**Interfaces:**
- Produces the definition both languages follow:

  ```ts
  export const DESKTOP_MESSAGE_VERSION = 1;
  export const DESKTOP_LINE_MAX_BYTES = 262_144;
  export const DESKTOP_WAITING_MAX = 20;
  export const DESKTOP_ACTION_HEADER = 'x-factory-desktop-action';

  // One leading slash: `//host` and `/\host` would leave the portal.
  const path = (maxLength: number) => Type.String({ maxLength, pattern: '^/(?![/\\\\])[^\\p{Cc}\\p{Cs}]*$' });
  // Half an emoji: Rust can't read it.
  const text = (maxLength: number) => Type.String({ minLength: 1, maxLength, pattern: '^\\P{Cs}*$' });
  const count = Type.Integer({ minimum: 0 });
  const flag = Type.Boolean();
  const kind = names('run', 'job', 'discussion');                    // open: values can be added
  const item = { id: text(320), kind, label: text(80), title: text(120), place: text(200), href: path(1_024) };

  export const DesktopWaitingItem = strictObject({ ...item, decision: flag, listHref: path(256) });
  export const DesktopStatus = strictObject({
    signedIn: flag, waiting: Type.Array(DesktopWaitingItem, { maxItems: DESKTOP_WAITING_MAX }),
    waitingTotal: count, inProgress: count, localSessions: count,
  });
  export const DesktopEnded = strictObject({ ...item, outcome: names('failed', 'finished') });   // open
  const settings = { notifyWaiting: flag, notifyFailed: flag, notifyFinished: flag, startAtLogin: flag, keepAwake: flag };
  export const DesktopSettings = strictObject(settings);
  export const DesktopSettingsView = strictObject({ ...settings, version: text(64), dataFolder: text(4_096) });
  export const DesktopReveal = Type.Union([
    strictObject({ target: Type.Literal('workspace'), path: text(4_096) }),
    strictObject({ target: Type.Literal('saved'), id: text(64) }),
    strictObject({ target: names('data', 'logs') }),
  ]);
  const empty = strictObject({});

  /** Every message, by where it travels. The samples file uses the same six names. */
  export const DESKTOP_MESSAGES = {
    pipe: { status: DesktopStatus, ended: DesktopEnded },
    // `Type.Partial` drops the "no other fields" rule unless you repeat it.
    action: { 'settings.read': empty, 'settings.write': Type.Partial(DesktopSettings, { additionalProperties: false }), reveal: DesktopReveal },
    window: { zoom: strictObject({ step: names('in', 'out', 'reset') }), quit: empty },
    reply: { settings: DesktopSettingsView, zoomed: strictObject({ percent: Type.Integer({ minimum: 50, maximum: 200 }) }), done: empty },
    page: {
      host: strictObject({ platform: names('windows', 'macos', 'linux') }),
      open: strictObject({ href: path(1_024) }),
      saved: strictObject({ id: text(64), name: text(255), folder: text(4_096) }),
      saveFailed: strictObject({ name: text(255) }),
      command: strictObject({ name: names('back', 'forward', 'reload', 'find') }),
    },
    answer: { drafts: strictObject({ unsaved: flag }) },
  } as const;
  ```

- Produces `desktopMessage(channel, type, data)`, which returns `{ v: 1, type, data }` or throws
  `Desktop message <type> does not match its schema.`, and `desktopLine(message): string`, which ends
  in `\n` and throws above the byte limit. Also the `Static` type of each exported schema, and
  `DesktopPageEvent`, `DesktopReply`: unions of `{ v: 1; type; data }` for their channel.

- [ ] **Step 1: Write the samples**

  ```json
  { "pipe": { "current": [], "later": [{ "means": "read", "message": {} }], "refused": [] } }
  ```

  Same shape for each of the six names. Fill them so that:
  - `current` has every type, every field and every listed value;
  - `later` has, for each channel, an unknown type (`"means": "skipped"`) and an unknown field
    (`"means": "read"`). `pipe` also has the kind `review` and the outcome `skipped`, both `read`;
  - `refused` has, for each channel, `v: 2`, no `v`, no `type`, `data` missing, and `data: []`. `pipe`
    and `page` also have an `href` of `https://evil.example/`, `//evil.example` and `/\evil.example`.

- [ ] **Step 2: Write the failing tests**

  ```ts
  const samples = JSON.parse(readFileSync(new URL('./desktop.samples.test.json', import.meta.url), 'utf8'));
  const channels = Object.keys(DESKTOP_MESSAGES) as (keyof typeof DESKTOP_MESSAGES)[];

  it('has samples for exactly the places messages travel', () => {
    expect(Object.keys(samples)).toEqual(channels);
  });
  it.each(channels)('accepts every current %s sample unchanged', (channel) => {
    for (const { v, type, data } of samples[channel].current) {
      expect(desktopMessage(channel, type, data)).toEqual({ v, type, data });
    }
  });
  it.each(channels)('shows every %s field and value in a current sample', (channel) => {
    const sampled = sampledPaths(samples[channel].current);
    expect(definedPaths(DESKTOP_MESSAGES[channel]).filter((path) => !sampled.has(path))).toEqual([]);
  });
  it('is strict about what it sends', () => {
    expect(() => desktopMessage('page', 'open', { href: '//evil.example' })).toThrow('Desktop message open');
    expect(() => desktopMessage('window', 'quit', { now: true } as never)).toThrow('Desktop message quit');
    expect(() => desktopMessage('action', 'settings.write', { theme: 'dark' } as never)).toThrow('Desktop message settings.write');
  });
  it('fits the largest allowed status in one line', () => {
    const waiting = Array.from({ length: 20 }, () => widest);
    const line = desktopLine(desktopMessage('pipe', 'status', { ...idle, waiting, waitingTotal: 20 }));
    expect(Buffer.byteLength(line)).toBeLessThan(DESKTOP_LINE_MAX_BYTES);
  });
  ```

  `definedPaths` lists each field and listed value in a schema, such as `status.waiting[].kind=run`.
  `sampledPaths` returns the set the samples show. Both are test helpers. `widest` fills every text
  field with four-byte characters.

- [ ] **Step 3: Run, implement, run**

  Run: `ts src/shared/core/desktop.test.ts`. Expected: FAIL, then PASS.

- [ ] **Step 4: Commit** `feat(desktop): define the message contract`

### Task 6: Mirror the contract in Rust

**Files:**
- Create: `src-tauri/protocol/Cargo.toml`, `src-tauri/protocol/src/lib.rs`, `src-tauri/protocol/src/tests.rs`
- Modify: `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`

**Interfaces:**
- Consumes: `src/shared/core/desktop.samples.test.json`
- Produces the crate `factory-desktop-protocol`:

  ```rust
  pub const VERSION: u64 = 1;
  pub const MAX_LINE_BYTES: usize = 256 * 1024;

  pub enum Read<T> { Message(T), Unknown(String), Refused(&'static str) }
  pub trait Message: Serialize + DeserializeOwned { const TYPES: &'static [&'static str]; }
  pub fn read<T: Message>(bytes: &[u8]) -> Read<T>;
  pub fn write<T: Message>(message: &T) -> String;

  pub enum PipeMessage { Status(Status), Ended(Ended) }
  pub enum Action { SettingsRead {}, SettingsWrite(SettingsChange), Reveal(Reveal) }
  pub enum WindowRequest { Zoom { step: ZoomStep }, Quit {} }
  pub enum Reply { Settings(SettingsView), Zoomed { percent: u16 }, Done {} }
  pub enum PageEvent { Host { platform: Platform }, Open { href: PortalPath }, Saved { id: String, name: String, folder: String },
                       SaveFailed { name: String }, Command { name: PageCommand } }
  pub enum Answer { Drafts { unsaved: bool } }

  pub struct Status { pub signed_in: bool, pub waiting: Vec<WaitingItem>, pub waiting_total: u32,
                      pub in_progress: u32, pub local_sessions: u32 }
  pub struct WaitingItem { pub id: String, pub kind: ItemKind, pub decision: bool, pub label: String,
                           pub title: String, pub place: String, pub href: PortalPath, pub list_href: PortalPath }
  pub struct Ended { pub id: String, pub kind: ItemKind, pub outcome: Outcome, pub label: String,
                     pub title: String, pub place: String, pub href: PortalPath }
  pub enum ItemKind { Run, Job, Discussion, Other }      // an unknown kind reads as Other
  pub enum Outcome { Failed, Finished }                  // an unknown outcome reads as Finished
  pub struct SettingsChange { /* the five settings as Option<bool>, left out when None */ }
  pub struct SettingsView { /* the five settings as bool */ pub version: String, pub data_folder: String }
  pub enum Reveal { Workspace { path: String }, Saved { id: String }, Data {}, Logs {} }
  pub enum ZoomStep { In, Out, Reset }
  pub enum Platform { Windows, Macos, Linux }
  pub enum PageCommand { Back, Forward, Reload, Find }

  /// A path on the portal's own address. `TryFrom<String>` refuses `//`, `/\` and control characters.
  pub struct PortalPath(String);
  impl PortalPath { pub fn as_str(&self) -> &str; }
  ```

- [ ] **Step 1: Write the failing tests**

  ```rust
  const SAMPLES: &str = include_str!("../../../src/shared/core/desktop.samples.test.json");

  fn follows_the_samples<T: Message>(channel: &str) {
      for sample in samples(channel, "current") {
          let Read::Message(message) = read::<T>(sample.to_string().as_bytes()) else {
              panic!("{channel} can't read {sample}");
          };
          assert_eq!(serde_json::from_str::<Value>(&write(&message)).unwrap(), sample);
      }
      for later in samples(channel, "later") {
          let result = read::<T>(later["message"].to_string().as_bytes());
          match later["means"].as_str().unwrap() {
              "read" => assert!(matches!(result, Read::Message(_)), "{later}"),
              _ => assert!(matches!(result, Read::Unknown(_)), "{later}"),
          }
      }
      for refused in samples(channel, "refused") {
          assert!(matches!(read::<T>(refused.to_string().as_bytes()), Read::Refused(_)), "{refused}");
      }
  }

  #[test]
  fn follows_every_sample() {
      follows_the_samples::<PipeMessage>("pipe");
      follows_the_samples::<Action>("action");
      follows_the_samples::<WindowRequest>("window");
      follows_the_samples::<Reply>("reply");
      follows_the_samples::<PageEvent>("page");
      follows_the_samples::<Answer>("answer");
  }

  #[test]
  fn refuses_text_that_is_not_a_message() {
      for bytes in [&b""[..], b"not json", b"\xff\xfe", b"[]", b"null"] {
          assert!(matches!(read::<PipeMessage>(bytes), Read::Refused(_)));
      }
  }
  ```

  Add a test that an unknown kind keeps its `label`, `title` and `href`, and an unknown outcome
  reads as `Finished`.

- [ ] **Step 2: Run, implement, run**

  Run: `rust -p factory-desktop-protocol`. Expected: FAIL, then PASS. Read the outer shape first, look
  `type` up in `T::TYPES`, then read `data` with an adjacently tagged enum. Don't use
  `deny_unknown_fields`: a field Rust doesn't know must be ignored, and the round trip catches
  one that's missing here. Every type derives `Debug`, `Clone` and `PartialEq`.

- [ ] **Step 3: Commit** `feat(desktop): mirror the message contract in Rust`

### Task 7: Open portal links in the same window

**Files:**
- Create: `src-tauri/app/src/page.rs`, `src/web/shell/desktop.ts`,
  `docs/adr/0039-the-server-drives-the-desktop-app.md`
- Modify: `src-tauri/app/Cargo.toml` and `Cargo.lock` (the protocol crate), `src-tauri/app/src/{main,window,storage}.rs`,
  `src/server/core/architecture-rules.test.ts`, `src/web/shell/{context.ts,AppShell.svelte}`,
  `src/web/shell/layout/ShellBanners.svelte`, `src/web/slices/issues/IssueEditDialog.svelte`,
  `.containerignore`, `docs/adr/README.md`, `docs/architecture/README.md` ("Deployment"), `GLOSSARY.md`
- Test: `page.rs` tests, `storage.rs` tests, `src/web/shell/desktop.test.ts`, `src/web/shell/AppShell.test.ts`

**Interfaces:**
- Consumes: `PageEvent`, `write` (Task 6); `DesktopPageEvent` (Task 5)
- Produces in Rust:

  ```rust
  /// Holds events until the page can take them.
  #[derive(Default)] pub struct PageEvents { /* ready: bool, waiting: Vec<String> */ }
  impl PageEvents {
      pub fn page_started(&self);
      pub fn page_finished(&self) -> Vec<String>;                  // scripts to run now
      pub fn deliver(&self, event: &PageEvent) -> Option<String>;  // the script, or None if it has to wait
  }
  pub fn send<R: Runtime>(app: &AppHandle<R>, event: &PageEvent);  // in window.rs
  ```

- Produces in the portal, given to every page as `useShell().desktop`:

  ```ts
  export type DesktopPlatform = 'windows' | 'macos' | 'linux';
  export interface DesktopHandlers {
    open(href: string): void;
    saved(file: { id: string; name: string }): void;
    saveFailed(name: string): void;
    command(name: 'back' | 'forward' | 'reload' | 'find'): void;
  }
  export interface Desktop {
    /** Null in a browser. */
    readonly platform: DesktopPlatform | null;
    listen(handlers: Partial<DesktopHandlers>): () => void;
  }
  export function readDesktopEvent(value: unknown): DesktopPageEvent | null;
  export function createDesktop(target?: Window): Desktop;
  ```

- [ ] **Step 1: Write the failing Rust tests**

  ```rust
  #[test]
  fn events_wait_for_a_page_and_arrive_once() {
      let events = PageEvents::default();
      let open = PageEvent::Open { href: "/runs/3f".to_string().try_into().unwrap() };
      assert_eq!(events.deliver(&open), None);
      events.page_started();
      let scripts = events.page_finished();
      assert_eq!(scripts.len(), 1);
      assert!(scripts[0].contains(r#"{"v":1,"type":"open","data":{"href":"/runs/3f"}}"#));
      assert!(events.page_finished().is_empty());
      assert!(events.deliver(&open).is_some());
      events.page_started();
      assert_eq!(events.deliver(&open), None);
  }
  ```

  In `storage.rs`, assert that the init script sets up `window.__factoryDesktop` with the `host`
  event for this platform, and only after its check of the portal's address.

- [ ] **Step 2: Write the failing portal tests**

  ```ts
  it('is absent in a browser', () => {
    expect(createDesktop().platform).toBeNull();
  });
  it('knows the platform and replays what arrived before it was listening', () => {
    const app = fakeDesktop('windows', message('open', { href: '/runs/3f' }));
    const desktop = createDesktop();
    const open = vi.fn();
    const stop = desktop.listen({ open });
    expect(desktop.platform).toBe('windows');
    expect(open.mock.calls).toEqual([['/runs/3f']]);
    app.receive(message('open', { href: '/jobs' }));
    expect(open).toHaveBeenLastCalledWith('/jobs');
    stop();
    app.receive(message('open', { href: '/overview' }));
    expect(open).toHaveBeenCalledTimes(2);
  });
  it('reads later messages and refuses bad ones like Rust does', () => {
    for (const { means, message } of samples.page.later) expect(readDesktopEvent(message) !== null).toBe(means === 'read');
    for (const message of samples.page.refused) expect(readDesktopEvent(message)).toBeNull();
  });
  ```

  In `AppShell.test.ts`: an `open` event goes through `navigation.go`, so an unsaved draft asks first.
  With the app present the link reads **Open sign-in**; in a browser it still reads **Open sign-in in a new tab**.

- [ ] **Step 3: Run them**

  Run: `rust -p factory-desktop-app page::` and `ui src/web/shell/desktop.test.ts`. Expected: FAIL.

- [ ] **Step 4: Implement**

  - The init script defines `window.__factoryDesktop = { events: [host], receive(message) { … }, drafts: null }`.
    `receive` adds to `events` and fires a `factory-desktop` event on `window`. `createDesktop` empties `events`
    when it starts listening and on every such event.
  - `deliver` returns `window.__factoryDesktop?.receive(<json>)`. Call `page_started` and `page_finished`
    from `.on_page_load`.
  - In `.on_new_window`, a portal address becomes an `open` event. Others still go to the browser. Keep refusing `file:`
    there: on Windows it's the only thing between a dropped file and the window.
  - Add an architecture test that the portal never calls `alert`, `confirm` or `prompt`. The dialog plugin replaces the
    first two in the page with ones that return a promise, so `if (confirm(…))` would always go ahead.
  - `desktop.ts` imports types only from the contract, so TypeBox stays out of the portal's bundle.

- [ ] **Step 5: Record the decision**

  Write ADR 0039 as **proposed**: the server drives the app's native features, the page has no native
  permissions, and desktop sessions last until sign-out. It amends the session limit in ADR 0022. In the
  architecture guide, add how to add a message (schema, sample, Rust type) and when version 2 is needed.
  Add **Desktop app**, **Waiting item** and **Local session** to the glossary.

- [ ] **Step 6: Run everything it touches and commit**

  Run: `rust -p factory-desktop-app`, `ui src/web/shell/desktop.test.ts src/web/shell/AppShell.test.ts`.
  Expected: PASS.

  Commit: `feat(desktop): open portal links in the app's window`

**Finish Part 2.** By hand on each system: open the app twice; move the window and restart; drop a
file; follow **Open sign-in**; run a development build beside the installed app. On macOS, also open a
run's HTML report, because the navigation check sees frames there too.

---

## Part 3: Starting and recovering

### Task 8: Give the proxy a life of its own

The proxy's port is the page's address. It has to outlive the server for the page to survive a restart.

**Files:**
- Modify: `src-tauri/app/src/proxy.rs`, `src-tauri/app/src/adapter.rs`
- Test: `proxy.rs` tests

**Interfaces:**
- Consumes: `Native`, `fake_server`, `FakeNative` (Task 3)
- Produces: `NativeProxy::start(storage: Option<Arc<DesktopStorage>>, native: Arc<dyn Native>)`,
  `attach(&self, upstream_port: u16, channel: Zeroizing<String>)` and `detach(&self)`

- [ ] **Step 1: Write the failing test**

  ```rust
  #[tokio::test]
  async fn keeps_its_address_while_servers_come_and_go() {
      let (first, _) = fake_server(|_| StatusCode::OK).await;
      let (second, mut seen) = fake_server(|_| StatusCode::OK).await;
      let proxy = NativeProxy::start_with_preferred_port(None, None, FakeNative::none()).await.unwrap();
      let origin = proxy.origin().to_string();

      assert!(get(&proxy, "/api/build").await.starts_with("HTTP/1.1 503"));
      proxy.attach(first, Zeroizing::new("ab".repeat(32)));
      assert!(get(&proxy, "/api/build").await.starts_with("HTTP/1.1 200"));
      proxy.detach();
      assert!(get(&proxy, "/api/build").await.starts_with("HTTP/1.1 503"));
      proxy.attach(second, Zeroizing::new("cd".repeat(32)));
      assert!(get(&proxy, "/api/build").await.starts_with("HTTP/1.1 200"));

      assert_eq!(seen.recv().await.unwrap().headers[CHANNEL_HEADER], "cd".repeat(32).as_str());
      assert_eq!(proxy.origin(), origin);
  }
  ```

  Add one that `PUT /__factory_desktop_storage` still answers `204` while no server is attached. Change the picker test
  from Task 3 to `attach`. `fake_server` always answers with an empty body: send a short one, and check it once.
  The last line of `rejects_unproved_requests_and_authoritatively_forwards_proven_requests` expects the stopped proxy's
  port to be closed. It fails in about 1 of 50 runs on Linux, when another test is given that port. Prove it another way.

- [ ] **Step 2: Run, implement, run**

  Run: `rust -p factory-desktop-app proxy::`. Expected: FAIL, then PASS. Hold the server's address and
  channel token together behind one lock, and copy them once per request. `DesktopAdapter::start` now
  starts the proxy first and attaches the server when it's ready.

- [ ] **Step 3: Commit** `refactor(desktop): let the proxy outlive the server`

### Task 9: Restart the server when it stops, and keep a log

**Files:**
- Create: `src-tauri/app/src/server.rs`, `src-tauri/app/src/issue.rs` (move `StartupIssue` and
  `StartupFailure` here)
- Modify: `src-tauri/app/src/{main,adapter,tests}.rs`, both `Cargo.toml` files, `Cargo.lock`,
  `src/web/slices/mcp-servers/McpServerDetail.svelte`,
  `docs/operations.md`, `docs/architecture/diagrams/d1-deployment.md`
- Test: `server.rs` tests

**Interfaces:**
- Produces:

  ```rust
  pub struct RestartPolicy { /* delays 1 s, 5 s, 15 s; window 5 min */ }   // Default
  impl RestartPolicy {
      /// How long to wait before starting again. None: stop trying.
      pub fn stopped(&mut self, now: Instant) -> Option<Duration>;
      pub fn reset(&mut self);
  }
  pub enum ServerEvent { Ready { port: u16, channel: Zeroizing<String> }, Failed(StartupIssue), Restarting, GaveUp(StartupIssue) }
  pub trait RunningServer: Send { fn port(&self) -> u16; fn channel(&self) -> Zeroizing<String>; fn stop(&mut self); }
  pub struct ServerSignals { pub on_exit: Box<dyn FnOnce() + Send> }
  pub type StartServer = Box<dyn FnMut(ServerSignals) -> io::Result<Box<dyn RunningServer>> + Send>;
  pub fn packaged_server(stage: PathBuf, data: PathBuf, client_id: Option<String>) -> StartServer;

  impl ServerKeeper {
      pub fn spawn(start: StartServer, policy: RestartPolicy, report: impl Fn(ServerEvent) + Send + 'static) -> io::Result<Self>;
      pub fn retry(&self);
      /// Returns once the server has stopped, or after 10 seconds.
      pub fn stop(&self);
  }
  ```

- Produces: `DesktopAdapter::{open(data_dir, native), binding, attach, detach, stop}`, replacing `start`

- [ ] **Step 1: Write the failing tests**

  ```rust
  #[test]
  fn waits_longer_each_time_then_gives_up() {
      let start = Instant::now();
      let at = |seconds| start + Duration::from_secs(seconds);
      let mut policy = RestartPolicy::default();
      assert_eq!(policy.stopped(at(0)), Some(Duration::from_secs(1)));
      assert_eq!(policy.stopped(at(10)), Some(Duration::from_secs(5)));
      assert_eq!(policy.stopped(at(20)), Some(Duration::from_secs(15)));
      assert_eq!(policy.stopped(at(40)), None);
      assert_eq!(policy.stopped(at(400)), Some(Duration::from_secs(1)));
  }

  #[test]
  fn restarts_gives_up_and_tries_again_when_asked() {
      let server = Scripted::new([Runs, Fails, Fails, Fails, Runs]);
      let (keeper, events) = server.keep(RestartPolicy::with_delays([Duration::from_millis(1); 3]));
      assert_eq!(events.next(), "Ready");
      server.crash();
      assert_eq!(events.take(4), ["Restarting", "Restarting", "Restarting", "GaveUp"]);
      keeper.retry();
      assert_eq!(events.next(), "Ready");
      keeper.stop();
      assert!(server.last_was_stopped());
  }

  #[test]
  fn a_first_start_that_fails_waits_for_the_owner() {
      let server = Scripted::new([Fails, Runs]);
      let (keeper, events) = server.keep(RestartPolicy::default());
      assert_eq!(events.next(), "Failed");
      assert!(events.is_quiet_for(Duration::from_millis(50)));
      keeper.retry();
      assert_eq!(events.next(), "Ready");
  }
  ```

- [ ] **Step 2: Run them**

  Run: `rust -p factory-desktop-app server::`. Expected: FAIL to compile.

- [ ] **Step 3: Implement**

  One thread, `factory-desktop-server`, lives as long as the app and does every start and stop. It drops
  the old server before starting a new one, so the data-folder lock is free. In `main.rs`, `Ready`
  attaches the proxy and opens the portal the first time only. `Restarting` detaches it, and the
  portal shows its existing "restarting or unavailable" notice. `GaveUp` shows a native dialog over the
  page with **Try again**, **Show logs** and **Quit** (`YesNoCancelCustom`). **Show logs** opens the
  folder and asks again. The app no longer exits when the server does, so remove `RUNTIME_EXIT_CODE` and
  `StartupFailure::Runtime`. `StartupIssue::RuntimeExited` now reads: "The background service keeps
  stopping. Try again, or look in the logs to see why. Your page is still open, so nothing you typed is lost."
  Until Task 10, `Failed` shows `issue.message()` with the dialog plugin and exits from its callback. Don't use `rfd`
  there: on Linux, `rfd` on the main thread after the app has ended waits for GTK forever, so nothing appears and the
  process never exits. `rfd` stays only for a failing `Builder::build` on Windows and macOS; Linux prints the message.

- [ ] **Step 4: Add the log**

  Register `tauri-plugin-log` with one `Folder` target: `telemetry` in the data folder, file name `desktop`, 2 MB files,
  `KeepSome(3)`, level `Warn`, and `Info` for our own crates. The server records its own errors in that folder
  (`otel.ndjson`), so **Show logs** opens one folder that says why it stopped. On macOS and Linux, create the folder
  with mode 0700, as the server does. If it can't be written, start without a log: a log must never stop the app.
  Log how long the window and the server took to appear, each stop with its issue and exit code, each restart and
  giving up. In `docs/operations.md`, also say that packages and plain `cargo run`
  binaries use the installed app's data, and only `npm run desktop:dev` doesn't.
  In the portal, `McpServerDetail.svelte` (`explainListing`) reads `reasons[0]!`, so **List tools** fails without a
  message while there's no server. Fall back to the general message there, with a test.

- [ ] **Step 5: Run the tests and try it**

  Run: `rust -p factory-desktop-app`. Expected: PASS. In `npm run desktop:dev`, end the server's `node`
  process: the notice appears and clears by itself, and text typed in a composer survives. End it four
  times within five minutes: the dialog appears.

- [ ] **Step 6: Commit** `feat(desktop): restart the server when it stops, and keep a log`

### Task 10: Show a start screen at once

**Files:**
- Create: `src-tauri/app/start-screen/{index.html,start.css,start.js}` (replaces `empty-frontend/`),
  `src-tauri/app/src/start_screen.rs`, `src-tauri/app/src/logging.rs` (moved out of `main.rs`),
  `src-tauri/app/capabilities/start-screen.json` (replaces `desktop-minimal.json`)
- Modify: `src-tauri/app/{build.rs,tauri.conf.json}`, `src-tauri/app/src/{main,window,tests}.rs`,
  `docs/architecture/threat-model.md` (B1.10)
- Test: `tests.rs`, `window.rs` tests, `start_screen.rs` tests

**Interfaces:**
- Consumes: `ServerKeeper::retry`, `ServerEvent` (Task 9)
- Produces:

  ```rust
  pub enum Navigation { Allow, OpenOutside, Block }
  pub fn navigation(url: &Url, origin: &DesktopOrigin, showing_portal: bool) -> Navigation;
  /// Creates the window on the start screen, or on the portal once the server is ready.
  pub fn open<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()>;
  pub fn show_portal<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()>;
  /// `window.startScreen?.show("…")`, or `show(null)` while starting.
  pub fn start_script(problem: Option<&str>) -> String;
  ```

- [ ] **Step 1: Write the failing tests**

  ```rust
  #[test]
  fn only_the_start_screen_can_call_the_app() {
      let folder = concat!(env!("CARGO_MANIFEST_DIR"), "/capabilities");
      let files: Vec<_> = std::fs::read_dir(folder).unwrap().map(|file| file.unwrap().path()).collect();
      assert_eq!(files.len(), 1);
      let capability: Value = serde_json::from_slice(&std::fs::read(&files[0]).unwrap()).unwrap();
      assert!(capability.get("remote").is_none());
      assert_eq!(capability["windows"], json!(["main"]));
      assert_eq!(capability["permissions"], json!(["allow-retry", "allow-show-logs", "allow-quit"]));
      let config: Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
      assert_eq!(config["app"]["security"]["capabilities"], json!(["start-screen"]));
  }

  #[test]
  fn the_window_never_goes_back_to_the_start_screen() {
      let origin = DesktopOrigin::loopback(43123).unwrap();
      for (address, showing_portal, expected) in [
          ("tauri://localhost/index.html", false, Navigation::Allow),
          ("http://tauri.localhost/index.html", false, Navigation::Allow),
          ("http://tauri.localhost/index.html", true, Navigation::Block),
          ("http://127.0.0.1:43123/runs", true, Navigation::Allow),
          ("about:srcdoc", true, Navigation::Allow),
          ("https://github.com/login/device", true, Navigation::OpenOutside),
          ("http://127.0.0.1:9/", true, Navigation::Block),
      ] {
          assert_eq!(navigation(&url(address), &origin, showing_portal), expected, "{address}");
      }
  }

  #[test]
  fn a_problem_is_passed_as_text() {
      assert_eq!(start_script(None), "window.startScreen?.show(null)");
      assert_eq!(start_script(Some("a\"b")), r#"window.startScreen?.show("a\"b")"#);
  }
  ```

  Replace `production_capability_has_no_native_permissions`, which this makes untrue.

- [ ] **Step 2: Run them**

  Run: `rust -p factory-desktop-app`. Expected: FAIL.

- [ ] **Step 3: Implement**

  - `build.rs` registers the commands with `AppManifest::new().commands(&["retry", "show_logs", "quit"])`.
    Without it, Tauri lets every local page call every command.
  - Set a `csp` for the app's own pages: `default-src 'none'; script-src 'self'; style-src 'self';
    connect-src ipc: http://ipc.localhost`. It doesn't apply to the portal.
  - The page has the app's name, `role="status"` text "Starting…", and a hidden `role="alert"` with the
    message and the buttons **Try again**, **Show logs** and **Quit**. Use the portal's `--chrome`,
    `--ink` and `--action` colors, and give the window the same background so it doesn't flash white.
  - Create the window in `setup`, visible at once. `Failed(issue)` shows `issue.message()` there. The
    native dialog stays only for `Builder::build` failing.
  - `Ready` sets the proof cookie and navigates. On `.on_page_load`, send the current problem again, in
    case it arrived before the page did.
  - `page_loaded` ignores other pages, so a page that isn't the portal's leaves `PageEvents` ready. Call `page_started`
    for every page and check the address only for `page_finished`. On macOS a late event of the blank page can carry the
    portal's address; make sure that can't send an event too early now that something waits at start-up.
  - If the data folder or the proxy fails, keep the window. **Try again** opens them, then recreates
    the window, because its start-up script needs the proxy's address.
  - `main.rs` is for plugins, setup and the run loop. Move the log to `logging.rs`. What Task 9 kept only for the old
    start-up dialog can go: `fail`, its `OnceLock` and `StartupFailure::Setup`.
  - While you're in `window.rs`: `keep_in_reach` leaves 100 pixels to grab, but the caption buttons take the last 153 on
    Windows. Use about 200. In `main.rs`, keep only the first reason for leaving out `VISIBLE`; the plugin never hides a
    window.

- [ ] **Step 4: Run the tests and try it**

  Run: `rust -p factory-desktop-app`. Expected: PASS. In a development build the window appears within
  half a second (the log says how long). Take away write access to the data folder: the screen explains it, and
  **Try again** works once that's fixed. Press Back on the first portal page: nothing happens.

- [ ] **Step 5: Commit** `feat(desktop): show a start screen at once`

**Finish Part 3.** Push and run the workflow with the owner's go-ahead. By hand on each system: start
the app, end its server once and then four times, and use all three buttons on both screens.

---

## Part 4: A faster start

### Task 11: Ship the server as a few files

**Files:**
- Create: `scripts/bundle-desktop-server.mjs`
- Modify: `scripts/package-desktop-sidecar.sh`, `package.json` and `package-lock.json` (add `rolldown`
  `1.2.19` to `devDependencies`), `.containerignore`, `docs/operations.md`
- Test: `src/server/core/tooling-scripts.test.ts`, `src-tauri/supervisor/src/tests.rs`

**Interfaces:**
- Produces:

  ```js
  /** Bundles the desktop server, copies its migrations beside it, and returns the packages it still loads. */
  export async function bundleDesktopServer({ input, outDir, migrations })
  /** Deletes every installed package that `names` don't need. */
  export function keepOnlyPackages(nodeModules, names)
  ```

- [ ] **Step 1: Write the failing tests**

  ```ts
  it('bundles the desktop server without starting a second one', async () => {
    writeFileSync(join(root, 'main.js'), "if (import.meta.main) console.log('second server');\nexport const name = 'desktop';");
    writeFileSync(join(root, 'desktop-sidecar.js'), "import { name } from './main.js';\nif (import.meta.main) console.log(name);");
    await bundleDesktopServer({ input: join(root, 'desktop-sidecar.js'), outDir, migrations });
    expect(run(process.execPath, [join(outDir, 'desktop-sidecar.js')])).toBe('desktop\n');
    expect(readdirSync(join(outDir, 'migrations'))).toEqual(['001-first.sql']);
  });
  it('keeps only the packages the bundled server still loads', () => {
    install({ koffi: ['@koromix/koffi-win32-x64'], '@koromix/koffi-win32-x64': [], mermaid: ['d3'], d3: [] });
    keepOnlyPackages(nodeModules, ['koffi']);
    expect(installed()).toEqual(['@koromix/koffi-win32-x64', 'koffi']);
  });
  ```

  In the supervisor's ignored tests, add `packaged_server_records_telemetry`: after one start, one
  request to `/api/build` and a stop, `telemetry/otel.ndjson` holds `"server.startup"` and `"GET /api/build"`.

- [ ] **Step 2: Run them**

  Run: `ts src/server/core/tooling-scripts.test.ts -t bundle`. Expected: FAIL, no such module.

- [ ] **Step 3: Implement with the settings that worked**

  - `platform: 'node'`, `format: 'esm'`, not minified, so names in log frames stay readable.
  - Leave outside: `better-sqlite3`, `koffi`, `sharp`, `@github/copilot-sdk` and `@opentelemetry/*`.
    Telemetry loads its exporters by name at run time, so those packages are needed on disk anyway.
  - A bundle is one main module, so `import.meta.main` is true in all of it and `main.ts` starts a second
    server. A small `transform` plugin replaces it with `false` in every module but the entry.
  - Write to `dist/server/slices/settings/desktop-sidecar.js`, the path the supervisor starts, with any
    chunks beside it. That depth keeps the lookups of `package.json` and `dist/agents` right.
    `migrations.ts` reads the folder beside itself, so copy the migrations next to the bundle.

- [ ] **Step 4: Use it in the packaging script**

  Stage `dist/web`, `dist/agents`, `dist/build.json` and the bundle instead of all of `dist`. After the
  staged `npm ci --omit=dev`, call `keepOnlyPackages` with the packages the bundler returned. In the app's `tests.rs`,
  also check that the development argument appears only in the script's development path. Drop the
  list of trial and proof files it deletes today, because they're no longer copied.

  Bundled code still needs its license texts. Before packages are deleted, write one file, `licenses/THIRD-PARTY.txt`, with
  the name, version and license text of every package that ends up in the bundle and isn't kept. If a package has no license
  file, name the license from its `package.json`. Test it, and have the script fail if the file is missing or empty.

- [ ] **Step 5: Run the staged server's tests**

  Run: `npm run desktop:smoke -- x86_64-pc-windows-msvc`. Expected: PASS, including
  `packaged_server_records_telemetry`. In the commit message, note the number of files, the size and the
  time to `ready` on an idle machine, before and after. The target is two seconds.

- [ ] **Step 6: Commit** `perf(desktop): ship the server as a bundle`

**Finish Part 4.** Run the workflow with the owner's go-ahead: the bundle has to start on all three systems.

---

## Part 5: What's waiting

### Task 12: The app's own settings file

**Files:**
- Create: `src-tauri/app/src/settings.rs`
- Modify: `src-tauri/app/src/{main,storage}.rs` (share `write_atomic`), `docs/architecture/data-model.md`
- Test: `settings.rs` tests

**Interfaces:**
- Produces:

  ```rust
  #[derive(Clone)] pub struct Settings {
      pub notify_waiting: bool, pub notify_failed: bool, pub notify_finished: bool,
      pub start_at_login: bool, pub keep_awake: bool,
      pub zoom_percent: u16, pub close_notice_shown: bool,
  }
  impl SettingsStore {
      pub fn open(data_dir: &Path) -> Self;      // never fails
      pub fn get(&self) -> Settings;
      pub fn change(&self, edit: impl FnOnce(&mut Settings)) -> io::Result<Settings>;
  }
  ```

  The file is `desktop-settings.json`: `{"v":1,"notifyWaiting":true,…}`.

- [ ] **Step 1: Write the failing tests**

  ```rust
  #[test]
  fn starts_with_the_agreed_choices() {
      let settings = SettingsStore::open(folder.path()).get();
      assert!(settings.notify_waiting && settings.notify_failed && settings.keep_awake);
      assert!(!settings.notify_finished && !settings.start_at_login && !settings.close_notice_shown);
      assert_eq!(settings.zoom_percent, 100);
  }
  #[test]
  fn keeps_fields_it_does_not_know() {
      write(r#"{"v":1,"notifyWaiting":false,"theme":"dark"}"#);
      SettingsStore::open(folder.path()).change(|settings| settings.keep_awake = false).unwrap();
      let saved = saved();
      assert_eq!((&saved["theme"], &saved["notifyWaiting"], &saved["keepAwake"]), (&json!("dark"), &json!(false), &json!(false)));
  }
  #[test]
  fn sets_aside_a_file_it_cannot_read() {
      for text in ["not json", r#"{"v":2,"notifyWaiting":false}"#, r#"{"v":1,"notifyWaiting":"no"}"#] {
          write(text);
          let store = SettingsStore::open(folder.path());
          assert!(store.get().notify_waiting);
          assert_eq!(read(), text, "opening must not touch the file");
          store.change(|settings| settings.notify_failed = false).unwrap();
          assert_eq!(read_old(), text);
      }
  }
  #[test]
  fn a_change_that_cannot_be_saved_changes_nothing() {
      std::fs::create_dir(folder.path().join("desktop-settings.json.tmp")).unwrap();
      let store = SettingsStore::open(folder.path());
      assert!(store.change(|settings| settings.keep_awake = false).is_err());
      assert!(store.get().keep_awake);
  }
  ```

- [ ] **Step 2: Run, implement, run**

  Run: `rust -p factory-desktop-app settings::`. Expected: FAIL, then PASS. Keep unknown fields with
  `#[serde(flatten)]`. An unreadable file becomes `desktop-settings.old.json` at the first change, not at
  opening, so going back to a newer version still finds its own file. Open the store in `setup`, before
  the window. Add this file and the log to the data model.

- [ ] **Step 3: Commit** `feat(desktop): keep the app's own settings`

### Task 13: Read what's waiting from runs, jobs and discussions

Three small reads that only touch the database, because they run every five seconds.

**Files:**
- Create: `src/server/slices/runs/desktop-reads.ts`, `src/server/slices/jobs/desktop-reads.ts`
- Modify: `src/server/slices/runs/module.ts`, `src/server/slices/jobs/{module.ts,types.ts}`,
  `src/server/slices/issues/brainstorming/{store,service}.ts`, `.containerignore`
- Test: a `desktop-reads.test.ts` beside each, `brainstorming/{store,service}.test.ts`

**Interfaces:**
- Consumes: `runPendingItems`, `isTerminal`, `RunStore`, `RunReadsDeps['access']`
- Produces:

  ```ts
  export interface RunHeadline { runId: string; connectionId: string; workItemKey: string; title: string }
  export interface ActiveRun extends RunHeadline {
    /** The first thing it needs from the owner, or null. */
    pending: { id: string; decision: boolean; label: string; since: string } | null;
  }
  export interface RunDesktopReads {
    active(requester: Requester): ActiveRun[];
    /** Null while it's going, and for one the owner stopped or rejected. */
    ended(runId: string): (RunHeadline & { outcome: 'failed' | 'finished' }) | null;
    localSessions(): number;
  }

  export interface WaitingJob { connectionId: string; jobId: string; name: string; drafts: number; runNumber: number; since: string }
  export interface EndedJobRun { connectionId: string; jobId: string; name: string; runKey: string; outcome: 'failed' | 'finished' }
  export interface JobDesktopReads {
    waiting(requester: Requester): WaitingJob[];
    endedSince(requester: Requester, iso: string): EndedJobRun[];
    localSessions(): number;
  }

  export interface WaitingDiscussion { id: string; connectionId: string; title: string; state: 'ready' | 'uncertain' | 'paused'; since: string }
  export interface DiscussionDesktopReads { waiting(owner: Requester): WaitingDiscussion[]; localSessions(): number }
  ```

  `createRuns()`, `createJobsModule()` and `createBrainstormService()` each return theirs as `desktop`.

- [ ] **Step 1: Write the failing tests**

  Runs, with the fixture from `reads.test.ts`:

  ```ts
  it('names the first thing each active run needs, unless access is denied', () => {
    const byKey = () => Object.fromEntries(reads.active(alice).map((run) => [run.workItemKey, run]));
    expect(byKey()).toMatchObject({
      42: { runId: planned, pending: { id: 'plan', decision: true, label: 'Plan approval' } },
      43: { runId: busy, pending: null },
    });
    grants.set('conn', 'unverified');
    expect(reads.active(alice)).toHaveLength(2);
    grants.set('conn', 'denied');
    expect(reads.active(alice)).toEqual([]);
  });
  it.each([['completed', 'finished'], ['failed', 'failed'], ['stopped', null], ['rejected', null]])(
    'reports a %s run as %s', (state, outcome) => { expect(reads.ended(endedRun(state))?.outcome ?? null).toBe(outcome); });
  ```

  Jobs: two runs with one `pending` and one `publishing` draft make `drafts: 2` and the newest
  `runNumber`; published and discarded drafts and deleted jobs don't count. `endedSince` returns only
  `succeeded` and `failed` runs this installation claimed. `localSessions` counts running
  `factory_managed` runs it claimed.

  Discussions: `ready` and `uncertain` count. `paused` counts with a `problem`, or when its current
  round is `complete`. One the owner paused, and one from an earlier connection generation, don't.

- [ ] **Step 2: Run them**

  Run: `ts src/server/slices/runs/desktop-reads.test.ts src/server/slices/jobs/desktop-reads.test.ts src/server/slices/issues/brainstorming`.
  Expected: FAIL.

- [ ] **Step 3: Implement**

  Each read runs a fixed number of statements, plus one set per active run. Count drafts with
  `json_each(drafts_json)` instead of loading every version and run through `listJobsForUser`. A run's
  local sessions are `store.activeLocalTurns().length`. A discussion's are the service's `active.size`.

- [ ] **Step 4: Run and commit**

  Run the same command. Expected: PASS.

  Commit: `feat(desktop): read what's waiting from each slice`

### Task 14: Gather one status

**Files:**
- Create: `src/server/core/composition/desktop-feed.ts`
- Modify: `src/server/slices/identity/module.ts`, `src/server/core/composition/{portal,management-runtime}.ts`,
  `src/server/main.ts` (`startServer` returns `desktop`), `.containerignore`
- Test: `src/server/core/composition/desktop-feed.test.ts`, `src/server/slices/identity/module.test.ts`

**Interfaces:**
- Consumes: the three reads (Task 13), `resolvePortalOwnerRequester`, `listRepositories` and
  `repositoryAccess` in `portal.ts`, `DesktopStatus` and `DesktopEnded` (Task 5)
- Produces:

  ```ts
  export interface DesktopFeed {
    status(): DesktopStatus;
    /** Runs and jobs that ended since the last call, oldest first. */
    ended(): DesktopEnded[];
  }
  export interface DesktopFeedDeps {
    owner(): Requester | null;
    signedIn(owner: Requester): boolean;
    repositories(owner: Requester): readonly { id: string; name: string }[];
    access(connectionId: string, owner: Requester): 'valid' | 'denied' | 'unverified';
    runs?: RunDesktopReads | undefined;
    jobs: JobDesktopReads;
    discussions: DiscussionDesktopReads;
    now?: () => number;
  }
  export function createDesktopFeed(deps: DesktopFeedDeps): DesktopFeed;
  /** Mends half an emoji, removes control characters, line breaks and text-direction marks, then cuts to `max` characters. */
  export function plainText(value: string, max: number): string;
  ```

- Produces: `IdentityModule.hasSession(requester: Requester): boolean`, and `startServer()` returning
  `{ address, close, desktop?: DesktopFeed }`

- [ ] **Step 1: Write the failing tests**

  ```ts
  it('puts decisions first, then the oldest, in the words of the portal', () => {
    expect(feed.status()).toEqual({
      signedIn: true, waitingTotal: 3, inProgress: 1, localSessions: 2,
      waiting: [
        { id: 'run:r1:plan', kind: 'run', decision: true, label: 'Plan approval', title: 'Fix login timeout',
          place: 'acme/web-portal #214', href: '/runs/r1#pending-plan', listHref: '/overview' },
        { id: 'job:c1:daily:4', kind: 'job', decision: true, label: '2 drafts to publish', title: 'Daily groomer',
          place: 'acme/web-portal', href: '/jobs?job=c1%3Adaily', listHref: '/jobs' },
        { id: 'discussion:b1:paused', kind: 'discussion', decision: false, label: 'Discussion paused', title: 'Offline mode',
          place: 'acme/web-portal', href: '/issues/brainstorming/b1', listHref: '/issues/brainstorming' },
      ],
    });
  });
  it('tells nothing about the work when signed out, but still counts local sessions', () => {
    signedIn = false;
    expect(feed.status()).toEqual({ signedIn: false, waiting: [], waitingTotal: 0, inProgress: 0, localSessions: 2 });
    expect(feed.ended()).toEqual([]);
  });
  it('sends 20 items and the real total', () => { /* 25 waiting: 20 items, waitingTotal 25 */ });
  it('reports each ending once', () => {
    expect(feed.ended()).toEqual([]);      // the first call only takes stock
    active.delete('r2');
    expect(feed.ended()).toEqual([{ id: 'run:r2', kind: 'run', outcome: 'failed', label: 'Run failed',
      title: 'Add CSV export', place: 'acme/web-portal #198', href: '/runs/r2' }]);
    expect(feed.ended()).toEqual([]);
  });
  it.each([
    ['Fix\u202Egnp.exe\u202C', 'Fixgnp.exe'], ['a\r\nb\tc', 'a b c'], ['   ', 'Untitled'], ['Party \ud83c', 'Party \ufffd'],
    ['👩‍💻'.repeat(60), `${[...'👩‍💻'.repeat(60)].slice(0, 119).join('')}…`],
  ])('cleans %j', (title, shown) => { expect(plainText(title, 120)).toBe(shown); });
  ```

  Every message must also pass `desktopMessage('pipe', …)`. In `module.test.ts`: `hasSession` is true after
  sign-in, and false after sign-out, after expiry and once the portal grant is revoked.

- [ ] **Step 2: Run them**

  Run: `ts src/server/core/composition/desktop-feed.test.ts src/server/slices/identity/module.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement**

  - Labels: jobs "1 draft to publish" or "N drafts to publish"; discussions "Discussion ready" (a decision),
    "Discussion paused" and "Check creation" (actions). Endings: "Run failed", "Run merged", "Job failed", "Job finished".
  - A run's ending is one that left the active list. A job's comes from `endedSince` the feed's creation, minus the
    run keys already sent, so one that starts and ends within five seconds still counts.
  - `hasSession` checks the same things `getSessionByHash` does: not expired, and the portal grant still valid.
  - The job reads don't check access. Leave out what `access` calls `denied` in both. Runs and discussions check it
    themselves.
  - A job's `runNumber` goes back to an older run once the newest one's drafts are settled. Keep the highest number seen
    for each job in the feed and use that in the ID, or settling a draft would look like a new one. Test it.

- [ ] **Step 4: Run and commit**

  Run the same command, then `ts src/server/core/composition src/server/core/architecture-rules.test.ts`. Expected: PASS.

  Commit: `feat(desktop): gather what's waiting into one status`

### Task 15: Send the status to the app

**Files:**
- Create: `src/server/core/composition/desktop-status.ts`
- Modify: `src/server/slices/settings/desktop-sidecar.ts`, `src/server/core/composition/desktop-feed.ts`, `.containerignore`,
  `docs/architecture/README.md`,
  `docs/architecture/threat-model.md`, `docs/architecture/diagrams/{d1-deployment,t1-trust-boundaries-and-data-flows}.md`
- Test: `desktop-status.test.ts`, `src/server/slices/settings/desktop-sidecar.test.ts`

**Interfaces:**
- Consumes: `DesktopFeed` (Task 14), `desktopMessage` and `desktopLine` (Task 5)
- Produces: `startDesktopStatus(feed: DesktopFeed, output: Writable): { stop(): void }`, with the constants
  `DESKTOP_STATUS_CHECK_MS = 5_000` and `DESKTOP_STATUS_REPEAT_MS = 60_000`

- [ ] **Step 1: Write the failing tests**

  ```ts
  it('writes at once, then on change, and again every minute', async () => {
    vi.useFakeTimers();
    const status = startDesktopStatus(feed, output);
    expect(types()).toEqual(['status']);
    await vi.advanceTimersByTimeAsync(55_000);
    expect(types()).toHaveLength(1);
    localSessions = 1;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(types()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(types()).toHaveLength(3);
    status.stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(types()).toHaveLength(3);
  });
  it('keeps only the newest status while the app is behind, but every ending', () => { /* write() returns false:
    three changes and two endings later, 'drain' writes two `ended` lines and one status with the last value */ });
  it('sends an empty status when gathering fails, and carries on', () => { /* the first status() throws: a signed-out
    status goes out; the next check sends the real one; DESKTOP_STATUS_FAILED is logged without a message */ });
  ```

  In `desktop-sidecar.test.ts`, change "keeps readiness … free of NDJSON": the pipe holds `ready <port>\n`, then
  only lines that `desktopMessage('pipe', …)` accepts, starting with a `status`, and no telemetry record.

- [ ] **Step 2: Run, implement, run**

  Run: `ts src/server/core/composition/desktop-status.test.ts src/server/slices/settings/desktop-sidecar.test.ts`.
  Expected: FAIL, then PASS. Start it right after `ready` is written, and stop it before the server closes. Gather inside
  `runWithTelemetrySuppressed` (`core/telemetry/fastify.ts`): every SQL statement is traced, and a timer that runs every
  five seconds would fill the telemetry. Export `DesktopFeed` or move it to `composition/types.ts`. Call `ended()` in every
  round, also while the app is behind: that's when it notices that the owner signed out.

  Finish three things in `desktop-feed.ts` while you're there: reset `since` and `seen` wherever a sign-out is noticed, so
  `status()` notices it too; lower `since` when the clock is behind it, or a clock set back loses job endings; and deny one
  repository in the test that uses the real wiring.

- [ ] **Step 3: Document and commit**

  Describe the pipe in the architecture guide and both diagrams. In the threat model: the app only reads it, it
  carries titles written by strangers, and those never reach the log.

  Commit: `feat(desktop): send the app what's waiting`

### Task 16: Read the status in the app

**Files:**
- Create: `src-tauri/supervisor/src/output.rs`
- Modify: `src-tauri/supervisor/{Cargo.toml,src/lib.rs,src/readiness.rs}`, `src-tauri/app/src/{server,main}.rs`
- Test: `src-tauri/supervisor/src/tests.rs`

**Interfaces:**
- Consumes: `read`, `PipeMessage`, `MAX_LINE_BYTES` (Task 6)
- Produces: `Sidecar::start_with_handlers(stage, data_dir, client_id, on_message: impl FnMut(PipeMessage) + Send + 'static,
  on_exit: impl FnOnce() + Send + 'static)`, `ServerSignals.on_message`, `ServerEvent::Message(PipeMessage)`, and
  `pub fn describe(message: &PipeMessage) -> String`, the only text about a message the log may hold

- [ ] **Step 1: Write the failing tests**

  ```rust
  #[test]
  fn keeps_the_line_that_follows_ready() {
      let text = format!("ready 4321\n{STATUS}\n");
      let mut pipe = BufReader::new(text.as_bytes());
      assert_eq!(read_ready(&mut pipe).unwrap(), 4321);
      assert!(matches!(read_first_status(&mut pipe).unwrap(), PipeMessage::Status(_)));
  }
  #[test]
  fn a_start_without_a_version_1_status_fails() {
      for line in ["hello\n", "{\"v\":2,\"type\":\"status\",\"data\":{}}\n", ENDED] {
          let error = read_first_status(&mut line.as_bytes()).unwrap_err();
          assert!(error.to_string().contains("Invalid desktop readiness"), "{line}");
      }
  }
  #[test]
  fn skips_what_it_cannot_read_and_carries_on() {
      let long = "x".repeat(MAX_LINE_BYTES + 1);
      let text = format!("not json\n{long}\n{{\"v\":1,\"type\":\"metrics\",\"data\":{{}}}}\n{STATUS}\n");
      assert_eq!(messages(&text).len(), 1);
  }
  #[test]
  fn the_log_never_holds_a_title() {
      assert_eq!(describe(&status_with("Secret title", 3)), "status: 3 waiting, 1 in progress, 0 local sessions");
      assert_eq!(describe(&ended_with("Secret title")), "ended: run failed");
  }
  ```

- [ ] **Step 2: Run them**

  Run: `rust -p factory-desktop-supervisor`. Expected: FAIL.

- [ ] **Step 3: Implement**

  - Today `read_startup_line` wraps the pipe in a reader limited to 33 bytes, which can swallow the start of
    the next line. Make one `BufReader<ChildStdout>` per start and pass it to `read_key_request`,
    `read_ready`, `read_first_status` and the watcher.
  - "Invalid desktop readiness" already maps to "The Software Factory installation is incomplete". A
    pipe that ends before the first `status` is `EndedBeforeReady`, like any other end during a start (Task 9), and not
    a broken installation. Test that too.
  - The watching thread only parses and passes messages on. It must never wait for the window: on Windows a full pipe
    freezes the whole server (measured: 38 seconds), and on the others the status goes stale.
  - Log an unknown type once per start, escaped and cut to 64 characters, because it's the sender's own text. Log each
    skipped line with its reason, not its text.

- [ ] **Step 4: Run and commit**

  Run: `rust -p factory-desktop-supervisor` and `npm run desktop:smoke -- x86_64-pc-windows-msvc`. Expected: PASS.

  Commit: `feat(desktop): read the server's status in the app`

### Task 17a: Show the window on any page

**Files:**
- Create: `src-tauri/app/src/reach.rs`
- Modify: `src-tauri/app/src/{main,window,start_screen}.rs`
- Test: tests in the three files that hold the code

**Interfaces:**
- Consumes: `open`, `send`, `bring_forward`, `StartScreen` (Tasks 4, 7 and 10), `ServerEvent` (Task 9)
- Produces:

  ```rust
  /// Shows the window, on `href` if there is one. Creates it if it doesn't exist. Calling it twice at once
  /// makes one window. Any thread can call it, because it never waits.
  pub fn show<R: Runtime>(app: &AppHandle<R>, href: Option<PortalPath>);
  ```

- [ ] **Step 1: Give `keep_in_reach` a file of its own**

  `window.rs` has 930 lines. Move `keep_in_reach` with its helpers and tests to `reach.rs` and change nothing else.

  Commit: `refactor(desktop): move what keeps the window in reach`

- [ ] **Step 2: Write the failing tests**

  ```rust
  #[test]
  fn a_try_that_was_overtaken_changes_nothing() {
      let start = StartScreen::default();
      start.window_opens(true);
      let first = start.leave().unwrap();
      start.page_started(true); // F5
      let second = start.leave().unwrap();
      assert!(!start.is_current(first));
      assert!(!start.wait_until_left(first, Duration::ZERO));
      start.stay(first);
      assert!(start.is_current(second));
      assert!(start.leave().is_none());
      start.portal_started();
      assert!(start.wait_until_left(second, LONG));
  }
  #[test]
  fn a_slow_portal_gets_more_time_with_each_try() {
      assert_eq!([1, 2, 3].map(patience), [10, 20, 40].map(Duration::from_secs));
  }
  ```

  And one test for each of these:
  - Without a window and with a server that's ready, `show` with `/runs/3f` makes one that goes straight to that address.
  - A window that's still on the start screen goes to `/runs/3f` too, once the server is ready.
  - Once the portal is in the window, the address arrives as an `open` event, and the page isn't loaded again.
  - Two calls at once make one window, and both addresses count: the window ends on the later one.
  - After giving up, a window without the portal in it shows the problem on the start screen. Once the server is ready
    again, the problem is gone.
  - A try that was overtaken before it navigates doesn't navigate.

- [ ] **Step 3: Implement**

  - Number each try. It waits only for its own number, and navigates only while that number is current. Then two
    threads can't cut each other off, and the portal never loads twice. Double the wait after each try and log a warning,
    or a slow portal would never arrive.
  - When `on_navigation` lets the start screen load, tell `StartScreen` that this page has started: WebKit can report that
    start with the portal's address.
  - Until the portal is in the window, `show` remembers the address, and the way to the portal leads there. An event could
    get lost: the "starting again" page has the portal's address, but nothing in it reads events. The window's first address
    is used once. Afterwards `show` sends `open`.
  - A second launch calls `show(app, None)`. Task 22 can start the app without a window, and starting it again is the
    obvious way to open it. On Linux the mock runtime panics in `gtk_window()`, so no test may call `bring_forward` with
    a mock window there.
  - Create the window on a thread of its own, because creating one inside a Windows event handler deadlocks. Only one
    thread at a time may create it, and it holds that right only until the window exists, not until the portal is in it.
  - That second launch can arrive before the first window exists, on Linux even on another thread. It must not make a
    second window, and the main thread must never wait for that right: the first window is made there, during the setup,
    and a thread that makes one waits for the main thread.
  - If the app gives up on the server and the portal is in the window, ask as today. Otherwise the start screen says what's
    wrong, with its own three buttons, instead of a question over a screen that says "Starting". That covers a window that
    opens later too. The problem is over once the server is ready or the owner tries again.

- [ ] **Step 4: Run and commit**

  Run: `rust -p factory-desktop-app`. Expected: PASS.

  Commit: `feat(desktop): show the window on any page of the portal`

### Task 17b: Tray, badge and title

**Files:**
- Create: `src-tauri/app/src/{status,tray,badge}.rs`, `src-tauri/app/icons/tray-template.png`
- Modify: `src-tauri/app/src/{main,window}.rs`, `src-tauri/Cargo.toml`, `Cargo.lock`, `docs/operations.md`,
  `docs/adr/0039-the-server-drives-the-desktop-app.md`
- Test: tests in `status.rs` and `badge.rs`

**Interfaces:**
- Consumes: `Status`, `PortalPath` (Task 6), `ServerEvent` (Tasks 9 and 16), `window_title`, `show` (Task 17a)
- Produces:

  ```rust
  pub enum Phase { Starting, Running, Restarting, Stopped }
  pub struct TrayItem { pub text: String, pub href: PortalPath }
  pub struct TrayView {
      pub heading: &'static str,
      pub items: Vec<TrayItem>, pub more: Vec<TrayItem>, pub more_label: Option<String>,
      /// Where **See all** leads, if more wait than the submenu shows.
      pub see_all: Option<PortalPath>,
      pub progress: Option<String>, pub tooltip: String, pub waiting: u32, pub decision: bool,
  }
  pub fn tray_view(phase: Phase, status: Option<&Status>) -> TrayView;
  impl StatusBoard {
      pub fn set_phase(&self, phase: Phase);
      pub fn set_status(&self, status: Status);
      pub fn view(&self) -> TrayView;
  }
  pub fn badge_rgba(count: u32, decision: bool) -> (Vec<u8>, u32, u32);
  ```

  Nothing else yet: `clippy` refuses what nobody uses. Task 20 adds `tray_is_available`, and Task 21 `local_sessions`.

- [ ] **Step 1: Write the failing tests**

  ```rust
  #[test]
  fn lists_five_and_puts_the_rest_in_a_submenu() {
      let view = tray_view(Phase::Running, Some(&nine_waiting()));
      assert_eq!(view.heading, "Needs you");
      assert_eq!(view.items[0].text, "Plan approval: Fix login timeout");
      assert_eq!((view.items.len(), view.more.len()), (5, 4));
      assert_eq!(view.more_label.as_deref(), Some("4 more"));
      assert!(view.see_all.is_none());
      assert_eq!(view.progress.as_deref(), Some("1 run in progress"));
      assert_eq!(view.tooltip, "Software Factory: 9 things need you");
  }
  #[test]
  fn the_submenu_leads_on_when_more_wait_than_it_shows() {
      // 20 in the list, 25 in all.
      let view = tray_view(Phase::Running, Some(&many_waiting(20, 25)));
      assert_eq!((view.items.len(), view.more.len()), (5, 15));
      assert_eq!(view.more_label.as_deref(), Some("20 more"));
      assert_eq!(view.see_all.unwrap().as_str(), "/overview");
      assert_eq!(view.waiting, 25);
  }
  #[test]
  fn says_why_there_is_nothing_to_list() {
      assert_eq!(tray_view(Phase::Starting, None).heading, "Starting");
      assert_eq!(tray_view(Phase::Running, None).heading, "Starting"); // The first status is on its way.
      assert_eq!(tray_view(Phase::Restarting, Some(&nine_waiting())).heading, "Restarting");
      assert_eq!(tray_view(Phase::Stopped, None).heading, "Stopped working");
      assert_eq!(tray_view(Phase::Running, Some(&signed_out())).heading, "Sign in to see what's waiting");
      assert_eq!(tray_view(Phase::Running, Some(&quiet())).heading, "Nothing needs you");
      assert_eq!(tray_view(Phase::Restarting, Some(&nine_waiting())).waiting, 0);
  }
  #[test]
  fn menu_text_is_one_short_line() {
      let view = tray_view(Phase::Running, Some(&waiting_titled("Q&A for \"R&D\"")));
      assert_eq!(view.items[0].text, "Plan approval: Q&&A for \"R&&D\"");
      assert!(tray_view(Phase::Running, Some(&waiting_titled(&"x".repeat(120)))).items[0].text.chars().count() <= 80);
  }
  #[test]
  fn badge_digits_are_readable() {
      for decision in [true, false] { assert!(contrast(fill(decision), digits(decision)) >= 4.5); }
      assert_eq!(badge_label(12), "9+");
  }
  ```

  Also: another status before the server restarts leaves nothing behind afterwards, and one waiting item gives the tooltip
  "Software Factory: 1 thing needs you".

- [ ] **Step 2: Run them**

  Run: `rust -p factory-desktop-app -- status:: badge::`. Expected: FAIL.

- [ ] **Step 3: Implement**

  - Add the `tray-icon` and `linux-ksni` features to `tauri`. With the second one, the tray speaks D-Bus itself on Linux.
    Without it, Tauri loads the appindicator library, panics where that's missing, and can't report a click.
  - `tauri::include_image!` reads the icons at build time, so `image-png` isn't needed.
  - Menu, top to bottom: heading, items, the submenu, progress, a line, **Open Software Factory**, **Settings**, **Quit**.
    An item's menu ID is `open:<href>`. **See all** opens the first item's `list_href`.
  - A left click opens the window on Windows and Linux, and the menu on macOS. GNOME always opens the menu.
  - The title, badge and tray all use `view.waiting`. The badge is `set_overlay_icon` on Windows and
    `set_badge_count` elsewhere. The count goes in the tooltip on Windows and Linux, and beside the icon on macOS.
  - Windows drops the badge together with the taskbar button, so set it again whenever the window is created or shown.
  - Badge colors: decisions `#ffc061` with `#242949` digits, actions `#535b76` with white. Draw digits from a small
    bitmap font in the file. The tray icon gets a dot in the same color with a white ring whenever something waits.
    macOS uses a one-color template icon without the dot. Draw it from `icons/icon.svg`.
  - A status comes every minute even if nothing changed, and a new menu closes the one the owner is reading. So change
    the menu, the icon, the badge and the title only when the view changed.
  - `set_phase` with anything but `Running` drops the status. After **Try again** nothing is reported until the server is
    ready or fails, so set the phase to starting there.
  - Menus change on the main thread. `follow_server` may only queue that, never wait for it.
  - The app must run without a tray. Creating one fails on Linux without a D-Bus session: log that and go on. Keep whether
    there's a tray, because Task 20 asks.
  - The menu crate already keeps an `_` in a title. Only `&` needs doubling.
  - `TrayItem` and `TrayView` hold titles, so write their `Debug` by hand like in `protocol/src/debug.rs`.

- [ ] **Step 4: Run and commit**

  Run: `rust -p factory-desktop-app`. Expected: PASS.

  Commit: `feat(desktop): show what's waiting in the tray, badge and title`
### Task 18: Notifications

**Files:**
- Create: `src-tauri/app/src/{notify,notify_windows}.rs`
- Modify: `src-tauri/app/src/main.rs`, both `Cargo.toml` files, `Cargo.lock`, `docs/operations.md`
- Test: `notify.rs` tests

**Interfaces:**
- Consumes: `Status`, `Ended` (Task 6), `Settings` (Task 12), `show` (Task 17a)
- Produces:

  ```rust
  pub struct Notice { pub title: String, pub body: String, pub href: PortalPath }
  impl Notifier {
      /// `announce_first`: the app started at sign-in, so the first status may speak.
      pub fn new(announce_first: bool) -> Self;
      pub fn on_status(&mut self, status: &Status, settings: &Settings, in_front: bool) -> Option<Notice>;
      pub fn on_ended(&self, ended: &Ended, settings: &Settings, in_front: bool) -> Option<Notice>;
  }
  pub fn show_notice<R: Runtime>(app: &AppHandle<R>, notice: &Notice);
  pub fn escape_markup(text: &str) -> String;     // used on Linux
  ```

- [ ] **Step 1: Leave room for a late click on Windows**

  The plugin stops listening once a notification has left the screen. So on Windows, show it with the `windows` crate
  0.62.2 (`Data_Xml_Dom`, `UI_Notifications`) and keep the last 50 `ToastNotification`s with their `Activated` handlers.
  A click in the notification centre can then still arrive while the app runs. Nobody could try that yet, because it needs
  an unlocked desktop. At worst this does what the plugin does, so it doesn't have to wait. Write in `docs/operations.md`
  that a click opens the item, and leave the late click to the list of things to try by hand.

  Windows shows nothing for an app ID without a Start menu shortcut. Installed, the app has one with its identifier. A
  development build uses PowerShell's ID, as the plugin does.

- [ ] **Step 2: Write the failing tests**

  ```rust
  #[test]
  fn announces_only_what_is_new() {
      let mut notifier = Notifier::new(false);
      assert_eq!(notifier.on_status(&waiting(&["run:a"]), &on(), false), None);
      let notice = notifier.on_status(&waiting(&["run:a", "run:b"]), &on(), false).unwrap();
      assert_eq!((notice.title.as_str(), notice.body.as_str()), ("Plan approval", "Fix login timeout · acme/web-portal #214"));
      assert_eq!(notifier.on_status(&waiting(&["run:a", "run:b"]), &on(), false), None);
  }
  #[test]
  fn one_notice_for_everything_that_arrives_together() {
      let mut notifier = Notifier::new(false);
      notifier.on_status(&waiting(&[]), &on(), false);
      let overnight: Vec<_> = (0..20).map(|n| format!("job:{n}")).collect();
      let notice = notifier.on_status(&waiting(&overnight), &on(), false).unwrap();
      assert_eq!((notice.title.as_str(), notice.href.as_str()), ("20 things need you", "/jobs"));
      let notice = notifier.on_status(&waiting(&["job:x", "run:y"]), &on(), false).unwrap();
      assert_eq!((notice.title.as_str(), notice.href.as_str()), ("2 things need you", "/overview"));
  }
  #[test]
  fn stays_quiet_in_front_and_remembers() {
      let mut notifier = Notifier::new(false);
      notifier.on_status(&waiting(&[]), &on(), false);
      assert_eq!(notifier.on_status(&waiting(&["run:a"]), &on(), true), None);
      assert_eq!(notifier.on_status(&waiting(&["run:a"]), &on(), false), None);
  }
  #[test]
  fn an_item_that_only_moved_into_the_list_is_not_new() {
      let mut notifier = Notifier::new(false);
      notifier.on_status(&waiting_of(&ids(0..20), 25), &on(), false);
      assert_eq!(notifier.on_status(&waiting_of(&ids(1..21), 24), &on(), false), None);
  }
  #[test]
  fn signing_in_again_is_quiet_but_a_start_at_sign_in_gives_one_summary() {
      let mut again = Notifier::new(false);
      again.on_status(&signed_out(), &on(), false);
      assert_eq!(again.on_status(&waiting(&["run:a", "run:b", "run:c"]), &on(), false), None);
      let mut at_sign_in = Notifier::new(true);
      let notice = at_sign_in.on_status(&waiting(&["run:a", "run:b", "run:c"]), &on(), false).unwrap();
      assert_eq!(notice.title, "3 things need you");
  }
  #[test]
  fn each_switch_silences_its_own_kind() {
      let only_waiting = Settings { notify_failed: false, notify_finished: false, ..on() };
      assert_eq!(Notifier::new(false).on_ended(&ended("run:a", Outcome::Failed), &only_waiting, false), None);
      assert_eq!(Notifier::new(false).on_ended(&ended("run:a", Outcome::Finished), &only_waiting, false), None);
      let mut notifier = Notifier::new(true);
      assert_eq!(notifier.on_status(&waiting(&["run:a"]), &Settings { notify_waiting: false, ..on() }, false), None);
  }
  #[test]
  fn linux_text_is_not_markup() { assert_eq!(escape_markup("a <b>&</b>"), "a &lt;b&gt;&amp;&lt;/b&gt;"); }
  ```

- [ ] **Step 3: Run, implement, run**

  Run: `rust -p factory-desktop-app notify::`. Expected: FAIL, then PASS. "In front" means visible and focused. Follow the
  window's `Focused` events for that. Asking the window would wait for it, and statuses arrive on the server's thread.

  - New means not in the previous status, which survives a server restart. If the previous list was cut short and the
    total didn't grow, nothing is new.
  - One new item uses its own label and address. Several become a summary, which opens the `list_href` of a run if one
    is among them, else of the first item.
  - An ending can arrive before the first status of a start, if the app was busy.
  - A click calls `show(app, Some(href))`.
  - `Notice` holds a title, so write its `Debug` by hand.
  - The server's thread never waits for a notification, or a restart would. The plugin already shows its own in the
    background.
  - On macOS and Linux, use the plugin. `on_action` reports the click, with what the notification was given in `extra`.
    Register it before the first notification: without a handler, the plugin reports nothing for those already shown.
  - Register the plugin without the script it puts into every page. On those two systems that script asks the app something
    at each page load. The portal may not call the app, so each load would end in an unhandled rejection, which the portal
    records as an error. A small type that implements `tauri::plugin::Plugin` and passes on only `name` and `initialize`
    does it. Test that the pages of a mock app get no script from it.

- [ ] **Step 4: Commit** `feat(desktop): notify when something needs you`

### Task 19: A link that selects a job

**Files:**
- Modify: `src/web/slices/jobs/JobsPage.svelte`
- Test: `src/web/slices/jobs/JobsPage.test.ts`

**Interfaces:**
- Produces: `/jobs?job=<connectionId>:<jobId>`, encoded, which Task 14 already links to

- [ ] **Step 1: Write the failing tests**

  ```ts
  it('opens on the job in the address', async () => {
    await show('/jobs?job=conn-1%3Apr-digest');
    await expect.element(page.getByRole('heading', { name: 'pr-digest' })).toBeVisible();
  });
  it('falls back to the first job, and forgets the address once you choose another', async () => {
    await show('/jobs?job=conn-1%3Agone');
    await expect.element(page.getByRole('heading', { name: 'ci-triage' })).toBeVisible();
    await chooseJob('pr-digest');
    expect(location.search).toBe('');
  });
  ```

  Both jobs come from `makeSeededJobs()`. `show` sets the address and mounts the page. `chooseJob` clicks it in the list.

- [ ] **Step 2: Run, implement, run**

  Run: `ui src/web/slices/jobs/JobsPage.test.ts`. Expected: FAIL, then PASS. Start `selectedJobKey` from
  `shell.url`; `applySnapshot` already falls back when the job isn't listed. `selectJob` calls
  `shell.replaceView('/jobs')` when the address names a job. The file has a 500-line limit and is at it: change existing
  lines, or move code to `model.ts`. A second link while the page is open works by itself, because `navigation.go` mounts
  the page again.

- [ ] **Step 3: Commit** `feat(jobs): link to a job`

**Finish Part 5.** By hand on each system, with test data: make a run wait while the app is behind another window.
Check the notification, the tray, the badge and the title show the same number, and that each opens the right page.
Click a notification late. Sign out: the tray says so and no title is left in it.

---

## Part 6: Staying open

### Task 20: Keep running when the window closes

**Files:**
- Modify: `src-tauri/app/src/{main,window,tray}.rs`, both `Cargo.toml` files, `Cargo.lock`, `docs/operations.md`,
  `PRODUCT.md` (line 13)
- Test: `window.rs` tests

**Interfaces:**
- Consumes: `show` (Task 17a), the tray (Task 17b), `show_notice` (Task 18), `SettingsStore` (Task 12)
- Produces:

  ```rust
  /// Whether there's a tray to come back from.
  pub fn tray_is_available<R: Runtime>(app: &AppHandle<R>) -> bool;
  pub enum OnClose { Hide, Minimize }
  pub fn on_close(tray: bool) -> OnClose;
  /// What the first close says. None on macOS, and once it has been said.
  pub fn close_notice(platform: Platform, shown: bool) -> Option<Notice>;
  ```

- [ ] **Step 1: Write the failing test**

  ```rust
  #[test]
  fn closing_hides_when_there_is_a_tray_to_come_back_from() {
      assert_eq!(on_close(true), OnClose::Hide);
      assert_eq!(on_close(false), OnClose::Minimize);
      let notice = close_notice(Platform::Windows, false).unwrap();
      assert_eq!(notice.title, "Software Factory is still running");
      assert_eq!(notice.body, "It tells you when something needs you. To stop it, choose Quit in the tray.");
      assert!(close_notice(Platform::Windows, true).is_none());
      assert!(close_notice(Platform::Macos, false).is_none());
  }
  ```

- [ ] **Step 2: Run, implement, run**

  Run: `rust -p factory-desktop-app window::`. Expected: FAIL, then PASS.

  - `CloseRequested` calls `api.prevent_close()`, hides or minimizes, and records `close_notice_shown`. It no
    longer stops the server. `SettingsStore::change` waits for the disk, so call it on a thread of its own here.
  - `tray_is_available` is false if the tray couldn't be created. On Linux it also asks D-Bus, with `zbus`, whether
    `org.kde.StatusNotifierWatcher` has an owner. That can take a while, so call `prevent_close` first, ask on a thread
    of its own, and then hide or minimize.
  - `RunEvent::ExitRequested { code: None, .. }` means the last window went away, so prevent it. A `Some` code is
    our own exit. `RunEvent::Exit` still stops the server, which covers shutting down the computer.
  - On macOS, `RunEvent::Reopen { has_visible_windows: false, .. }` calls `show(app, None)`.
  - Once closing the last window never ends the app, `follow_app` needn't check `is_replacing` any more.
  - If the app gives up on the server while the window is hidden, show a notice titled "Software Factory has stopped
    working", and ask the Task 9 question when the window opens.

- [ ] **Step 3: Commit** `feat(desktop): keep running when the window closes`

### Task 21: Quit without losing work

**Files:**
- Create: `src-tauri/app/src/quit.rs`
- Modify: `src-tauri/app/src/{main,tray,start_screen}.rs`, `src/web/shell/desktop.ts`, `src/web/shell/AppShell.svelte`
- Test: `quit.rs` tests, `src/web/shell/desktop.test.ts`

**Interfaces:**
- Consumes: `Answer`, `read` (Task 6), `StatusBoard` (Task 17b), `__factoryDesktop.drafts` (Task 7)
- Produces:

  ```rust
  impl StatusBoard { pub fn local_sessions(&self) -> u32; }    // 0 unless the server is running: sessions end with it
  pub enum Unsaved { No, Yes, Unknown }
  /// None when quitting interrupts nothing.
  pub fn quit_question(local_sessions: u32, unsaved: Unsaved) -> Option<String>;
  /// Waits up to a second for the page. `eval` runs the script and hands back its result.
  pub fn ask_drafts(eval: impl FnOnce(Box<dyn Fn(String) + Send>)) -> Unsaved;
  /// Asks if needed, then stops the server and exits. Never blocks the main thread.
  pub fn request_quit<R: Runtime>(app: &AppHandle<R>);
  ```

  and in the portal `Desktop.answerDrafts(unsaved: () => boolean): () => void`

- [ ] **Step 1: Write the failing tests**

  ```rust
  #[test]
  fn asks_only_when_quitting_interrupts_something() {
      const ONE: &str = "One local session is running. Quitting stops it partway, and you may have to retry that step.";
      for (sessions, unsaved, expected) in [
          (0, Unsaved::No, None),
          (1, Unsaved::No, Some(ONE.to_string())),
          (3, Unsaved::No, Some("3 local sessions are running. Quitting stops them partway, and you may have to retry those steps.".into())),
          (0, Unsaved::Yes, Some("You have unsaved changes. Quitting discards them.".into())),
          (0, Unsaved::Unknown, Some("The page isn't answering, so some changes may not be saved.".into())),
          (1, Unsaved::Yes, Some(format!("{ONE}\n\nYou have unsaved changes. Quitting discards them."))),
      ] {
          assert_eq!(quit_question(sessions, unsaved), expected);
      }
  }
  #[test]
  fn a_frozen_page_cannot_stop_you_quitting() {
      let started = Instant::now();
      assert_eq!(ask_drafts(|_answer| {}), Unsaved::Unknown);
      assert!(started.elapsed() < Duration::from_millis(1_500));
  }
  #[test]
  fn reads_the_answer_of_the_page() {
      let answer = |unsaved: bool| serde_json::to_string(&format!(r#"{{"v":1,"type":"drafts","data":{{"unsaved":{unsaved}}}}}"#)).unwrap();
      assert_eq!(ask_drafts(|reply| reply(answer(true))), Unsaved::Yes);
      assert_eq!(ask_drafts(|reply| reply(answer(false))), Unsaved::No);
      assert_eq!(ask_drafts(|reply| reply("null".into())), Unsaved::No);      // the portal isn't up yet
      assert_eq!(ask_drafts(|reply| reply("\"later\"".into())), Unsaved::Unknown);
  }
  ```

  In `desktop.test.ts`: after `answerDrafts(() => true)`, `window.__factoryDesktop.drafts()` returns the `drafts`
  message as text, and `null` again after the returned function runs.

- [ ] **Step 2: Run, implement, run**

  Run: `rust -p factory-desktop-app quit::` and `ui src/web/shell/desktop.test.ts`. Expected: FAIL, then PASS.

  - Run `request_quit` on its own thread. Evaluate `window.__factoryDesktop?.drafts?.() ?? null` with
    `eval_with_callback`. Without a window, or on the start screen, the answer is `No`.
  - The dialog is titled "Quit Software Factory?" with **Quit** and **Keep running**. A second request while it's
    open does nothing.
  - `AppShell` answers true when `drafts.areas()` or `navigation.pendingReasons()` isn't empty.
  - Remember a launch that arrives while the app is quitting, and start again once the server has stopped. Otherwise that
    launch is lost and nothing is left on screen.

- [ ] **Step 3: Commit** `feat(desktop): ask before quitting interrupts work`

### Task 22: Start at sign-in and stay awake

**Files:**
- Create: `src-tauri/app/src/{login,awake}.rs`
- Modify: `src-tauri/app/src/main.rs`, both `Cargo.toml` files, `Cargo.lock`, `docs/operations.md`
- Test: tests in both files

**Interfaces:**
- Consumes: `Settings` (Task 12), `StatusBoard::local_sessions` (Task 21), `Notifier::new` (Task 18)
- Produces:

  ```rust
  pub const AT_SIGN_IN: &str = "--at-sign-in";
  pub enum Registration { Enable, Disable, Leave }
  pub fn registration(wanted: bool, registered: bool) -> Registration;
  pub fn apply<R: Runtime>(app: &AppHandle<R>, wanted: bool) -> Result<(), Box<dyn Error>>;

  pub struct Awake<T> { held: Option<T> }                              // Default
  impl<T> Awake<T> { pub fn update(&mut self, wanted: bool, hold: impl FnOnce() -> Option<T>); }
  ```

- [ ] **Step 1: Write the failing tests**

  ```rust
  #[test]
  fn registers_again_at_every_start_because_the_app_may_have_moved() {
      assert_eq!(registration(true, true), Registration::Enable);
      assert_eq!(registration(true, false), Registration::Enable);
      assert_eq!(registration(false, true), Registration::Disable);
      assert_eq!(registration(false, false), Registration::Leave);
  }
  #[test]
  fn holds_the_computer_awake_once_and_lets_go() {
      let requests = Cell::new(0);
      let hold = || { requests.set(requests.get() + 1); Some(()) };
      let mut awake = Awake::default();
      awake.update(true, hold);
      awake.update(true, hold);
      assert_eq!(requests.get(), 1);
      awake.update(false, hold);
      assert!(awake.held.is_none());
  }
  ```

- [ ] **Step 2: Run, implement, run**

  Run: `rust -p factory-desktop-app -- login:: awake::`. Expected: FAIL, then PASS.

  - Use `tauri-plugin-autostart` with `.arg(AT_SIGN_IN)` and a LaunchAgent on macOS. With that argument, open no
    window and use `Notifier::new(true)`. Without a tray, open the window minimized instead. A second launch with
    the argument doesn't bring the window forward.
  - If the settings file couldn't be read at the start, leave the registration alone. "Off" is only the default then, not
    the owner's choice. Ask `SettingsStore::problem()` first and `get()` second: the server's
    thread can read the file in between, and the other order could pair the default with "no problem".
  - Use `keepawake` with `display(false).idle(true).sleep(false)` while `keep_awake` is on and local sessions run.
    Create and drop it on the main thread, because Windows ties the request to the thread that made it.

- [ ] **Step 3: Commit** `feat(desktop): start at sign-in and stay awake for local sessions`

**Finish Part 6.** By hand on each system: close and reopen from the tray, by starting the app again and from the
Dock, with text still in a composer. Quit during a local session, with a draft open, and with neither. Shut down
during a session, then check the run can be retried. Sign out and in with starting at sign-in turned on.

---

## Part 7: Settings and files

### Task 23: Approve desktop actions on the server

**Files:**
- Create: `src/server/slices/settings/desktop-routes.ts`
- Modify: `src/shared/slices/settings/schemas.ts`, `src/server/slices/runs/desktop-reads.ts`,
  `src/server/core/composition/{types,portal,management-runtime,management-routes}.ts`, `.containerignore`,
  `docs/architecture/threat-model.md`
- Test: `desktop-routes.test.ts`, `src/server/slices/runs/desktop-reads.test.ts`

**Interfaces:**
- Consumes: `desktopMessage`, `DESKTOP_ACTION_HEADER` (Task 5), `resolveWorkspacePath`
- Produces:

  ```ts
  export const UpdateDesktopSettings = Type.Partial(DesktopSettings, { additionalProperties: false, minProperties: 1 });
  export const RevealDesktop = Type.Union([
    strictObject({ target: Type.Literal('workspace'), runId: id }),
    strictObject({ target: Type.Literal('saved'), id: Type.String({ minLength: 1, maxLength: 64 }) }),
    strictObject({ target: names('data', 'logs') }),
  ]);

  export type RunWorkspace = { path: string } | { reasonCode: 'WORKSPACE_GONE' | 'WORKSPACE_ELSEWHERE' | 'WORKSPACE_NOT_READY' };
  // on RunDesktopReads. Null: no such run, or GitHub runs it.
  workspace(requester: Requester, runId: string): RunWorkspace | null;

  export function registerDesktopRoutes(app: FastifyInstance, options: {
    guards: HttpSessionGuards; assertOwner(requester: Requester): void;
    workspace(requester: Requester, runId: string): RunWorkspace | null;
  }): void;
  ```

- [ ] **Step 1: Write the failing tests**

  ```ts
  it('answers with the exact action, marked for the app', async () => {
    const response = await put('/api/desktop/settings', { keepAwake: false });
    expect(response.headers['x-factory-desktop-action']).toBe('1');
    expect(response.json()).toEqual({ v: 1, type: 'settings.write', data: { keepAwake: false } });
  });
  it('finds the workspace itself', async () => {
    const response = await post('/api/desktop/reveal', { target: 'workspace', runId: 'r1' });
    expect(response.json()).toEqual({ v: 1, type: 'reveal', data: { target: 'workspace', path: join(root, 'r1') } });
  });
  it.each([
    ['nobody signed in', { cookie: '' }, { target: 'data' }, 401],
    ['no CSRF token', { 'x-csrf-token': '' }, { target: 'data' }, 403],
    ['a path from the page', {}, { target: 'workspace', path: 'C:\\' }, 400],
    ['a workspace that is gone', {}, { target: 'workspace', runId: 'gone' }, 409],
    ['a run that does not exist', {}, { target: 'workspace', runId: 'nope' }, 404],
  ])('refuses %s without a marker', async (_name, headers, body, status) => {
    const response = await post('/api/desktop/reveal', body, headers);
    expect(response.statusCode).toBe(status);
    expect(response.headers).not.toHaveProperty('x-factory-desktop-action');
  });
  it('does not exist on a hosted factory', async () => {
    for (const [method, url] of routes) expect((await hosted.inject({ method, url, headers })).statusCode).toBe(404);
  });
  ```

  For `workspace`: `cleaned`, or a folder that no longer exists, is `WORKSPACE_GONE`; a mirrored run is
  `WORKSPACE_ELSEWHERE`; no workspace row yet is `WORKSPACE_NOT_READY`.

- [ ] **Step 2: Run, implement, run**

  Run: `ts src/server/slices/settings/desktop-routes.test.ts src/server/slices/runs/desktop-reads.test.ts`.
  Expected: FAIL, then PASS. Register the routes only when `management.nativeSetup` is set, as the folder picker does.

- [ ] **Step 3: Commit** `feat(desktop): approve native actions on the server`

### Task 24: Perform approved actions in the app

**Files:**
- Create: `src-tauri/app/src/actions.rs`
- Modify: `src-tauri/app/src/{proxy,native,main}.rs`
- Test: `proxy.rs` tests, `actions.rs` tests

**Interfaces:**
- Consumes: `Action`, `Reply` (Task 6), `SettingsStore` (Task 12), `login::apply` (Task 22)
- Produces:

  ```rust
  pub enum ActionError { NotFound, Failed }
  // on trait Native
  fn act(&self, action: Action) -> Result<Reply, ActionError>;
  /// The status and body the server's own errors use.
  pub fn problem(error: ActionError) -> (StatusCode, String);
  ```

- [ ] **Step 1: Write the failing tests**

  ```rust
  #[tokio::test]
  async fn an_approved_action_is_performed_and_never_reaches_the_page() {
      let action = r#"{"v":1,"type":"reveal","data":{"target":"workspace","path":"/work/secret"}}"#;
      let (proxy, native) = proxy_with_answer(200, &[("x-factory-desktop-action", "1")], action).await;
      let page = post(&proxy, "/api/desktop/reveal", r#"{"target":"workspace","runId":"r1"}"#).await;
      assert!(page.ends_with(r#"{"v":1,"type":"done","data":{}}"#));
      assert!(!page.contains("secret"));
      assert_eq!(native.actions(), [Action::Reveal(Reveal::Workspace { path: "/work/secret".into() })]);
  }
  #[tokio::test]
  async fn anything_else_passes_through_or_fails_safely() {
      let marked = &[("x-factory-desktop-action", "1")][..];
      for (path, status, headers, body, expected) in [
          ("/api/desktop/reveal", 403, &[][..], "no", "HTTP/1.1 403"),
          ("/api/desktop/reveal", 200, marked, "not json", "HTTP/1.1 502"),
          ("/api/desktop/reveal", 200, marked, r#"{"v":2,"type":"reveal","data":{}}"#, "HTTP/1.1 502"),
          ("/api/build", 200, marked, "{}", "HTTP/1.1 200"),
      ] {
          let (proxy, native) = proxy_with_answer(status, headers, body).await;
          assert!(post(&proxy, path, "{}").await.starts_with(expected), "{path} {body}");
          assert!(native.actions().is_empty());
      }
  }
  #[test]
  fn errors_look_like_the_server_s() {
      let (status, body) = problem(ActionError::NotFound);
      assert_eq!(status, StatusCode::NOT_FOUND);
      assert_eq!(body, r#"{"type":"about:blank","title":"Not found","status":404,"code":"NOT_FOUND","requestId":"desktop"}"#);
  }
  ```

- [ ] **Step 2: Run, implement, run**

  Run: `rust -p factory-desktop-app -- proxy:: actions::`. Expected: FAIL, then PASS.

  - Take the answer only on `/api/desktop/`, with the marker, and at most 64 KiB. One it can't read becomes a 502
    with the code `INTERNAL_ERROR`. Call `act` in `spawn_blocking`.
  - Both settings actions answer with every setting, the app's version and the data folder. Call `read_again()` first, or
    the tab could show the defaults as the owner's choices when the file was locked earlier.
  - A workspace, the data folder and the logs open with `open_path`, after checking the path is a folder: opening a
    file would run it. A saved file uses `reveal_item_in_dir`; until Task 27 there are none. Something missing is
    `NotFound`.
  - Changing `start_at_login` also calls `login::apply`. If that fails, put the setting back and answer `Failed`.

- [ ] **Step 3: Commit** `feat(desktop): perform what the server approved`

### Task 25: The Desktop settings tab

**Files:**
- Create: `src/web/slices/settings/components/DesktopSettingsTab.svelte`
- Modify: `src/web/slices/settings/SettingsPage.svelte`, `src/web/shell/{desktop.ts,routing/routes.ts}`, `.containerignore`
- Test: `src/web/slices/settings/SettingsPage.test.ts`, `src/web/shell/desktop.test.ts`

**Interfaces:**
- Consumes: the routes (Task 23), `DesktopSettings`, `DesktopSettingsView` (Task 5)
- Produces, in `desktop.ts`:

  ```ts
  export function readDesktopSettings(signal: AbortSignal): Promise<DesktopSettingsView>;
  export function saveDesktopSettings(change: Partial<DesktopSettings>, signal: AbortSignal): Promise<DesktopSettingsView>;
  export function revealInFiles(target: RevealDesktop, signal: AbortSignal): Promise<void>;     // the type of the schema in Task 23
  export const fileManager: Readonly<Record<DesktopPlatform, string>>;   // Explorer, Finder, Files
  ```

  and `SettingsTab` gains `'desktop'`

- [ ] **Step 1: Write the failing tests**

  ```ts
  it('has a Desktop tab only in the app', async () => {
    await show('/settings');
    await expect.element(page.getByRole('tab', { name: 'Desktop', exact: true })).not.toBeInTheDocument();
    await showInApp('windows', '/settings#desktop');
    await expect.element(page.getByRole('tab', { name: 'Desktop', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect.element(page.getByText('Software Factory 0.1.0')).toBeVisible();
  });
  it('sends only the setting that changed', async () => {
    await page.getByRole('checkbox', { name: 'Notify me when a run or job finishes' }).click();
    expect(sent()).toEqual([['PUT', '/api/desktop/settings', { notifyFinished: true }]]);
  });
  it('puts the switch back and says so when the change is not saved', async () => {
    answer('/api/desktop/settings', 500);
    await page.getByRole('checkbox', { name: 'Start when I sign in to my computer' }).click();
    await expect.element(page.getByRole('checkbox', { name: 'Start when I sign in to my computer' })).not.toBeChecked();
    await expect.element(page.getByText('That setting was not saved. Try again.')).toBeVisible();
  });
  ```

- [ ] **Step 2: Run, implement, run**

  Run: `ui src/web/slices/settings/SettingsPage.test.ts src/web/shell/desktop.test.ts`. Expected: FAIL, then PASS.

  - Three groups: **Notifications** (the three choices from the spec), **This computer** (start at sign-in, stay awake,
    with the hint "The screen can still turn off, and closing the lid still sleeps.") and **About** (version, data
    folder and logs, each with **Show in Explorer**, Finder or Files).
  - Each switch saves by itself. There's no **Save** button. In a browser, `#desktop` opens **Connections**.
  - `SettingsPage.svelte` has a 500-line limit, so the tab loads and saves its own data.
  - Read replies tolerantly and test the reader with the `reply` samples. The contract's schemas are strict and only for
    senders: one would refuse a later reply with a new field.

- [ ] **Step 3: Commit** `feat(desktop): add the Desktop settings tab`

### Task 26: Show a run's workspace

**Files:**
- Modify: `src/shared/slices/runs/schemas.ts`, `src/server/slices/runs/reads.ts`, `src/web/slices/runs/labels.ts`,
  `src/web/slices/runs/components/RunHeader.svelte`
- Test: `src/server/slices/runs/reads.test.ts`, `src/web/slices/runs/RunDetailPage.test.ts`

**Interfaces:**
- Consumes: `RunDesktopReads.workspace` (Task 23), `revealInFiles`, `fileManager` (Task 25), `availability`, `disabledReason`
- Produces: `RunDetailResponse.workspace: Type.Optional(availability)`, present for factory-managed runs only

- [ ] **Step 1: Write the failing tests**

  ```ts
  it('says whether the workspace can be shown', () => {
    expect(detailOf(running).workspace).toEqual({ available: true });
    expect(detailOf(cleaned).workspace).toEqual({ available: false, reasonCode: 'WORKSPACE_GONE' });
    expect(detailOf(githubManaged)).not.toHaveProperty('workspace');
  });
  ```

  ```ts
  it('shows the workspace from the app, or says why it cannot', async () => {
    await showRunInApp('macos', { workspace: { available: true } });
    await page.getByRole('button', { name: 'Show workspace in Finder' }).click();
    expect(sent()).toEqual([['POST', '/api/desktop/reveal', { target: 'workspace', runId: 'r1' }]]);
    await showRunInApp('windows', { workspace: { available: false, reasonCode: 'WORKSPACE_GONE' } });
    await expect.element(page.getByRole('button', { name: 'Show workspace in Explorer' }))
      .toHaveAttribute('aria-description', 'The workspace was cleaned up after the run.');
  });
  it('has no workspace button in a browser', async () => { /* same run without the app: no such button */ });
  ```

- [ ] **Step 2: Run, implement, run**

  Run: `ts src/server/slices/runs/reads.test.ts` and `ui src/web/slices/runs/RunDetailPage.test.ts`. Expected: FAIL, then
  PASS. The other two reasons read "The workspace is on another computer." and "The workspace is created when work starts."

- [ ] **Step 3: Commit** `feat(desktop): show a run's workspace`

### Task 27: Save files safely and say where they went

**Files:**
- Create: `src-tauri/app/src/saved.rs`
- Modify: `src-tauri/app/src/{window,native,main}.rs`, `src/web/shell/AppShell.svelte`, `src/web/shell/ui/download.ts`
- Test: `saved.rs` tests, `src/web/shell/AppShell.test.ts`, `src/web/shell/ui/download.test.ts` (new, add to `.containerignore`)

**Interfaces:**
- Consumes: `PageEvent::{Saved, SaveFailed}` (Task 6), `send` (Task 7), `revealInFiles` (Task 25)
- Produces:

  ```rust
  /// A name that's safe on every system. Never a path.
  pub fn safe_name(suggested: &str) -> String;
  /// `insights.csv`, or `insights (1).csv` when that exists.
  pub fn free_path(folder: &Path, name: &str) -> PathBuf;
  impl SavedFiles {
      pub fn requested(&self, url: &Url, suggested: &Path, downloads: &Path) -> PathBuf;
      pub fn finished(&self, url: &Url, success: bool) -> Option<PageEvent>;
      pub fn path(&self, id: &str) -> Option<PathBuf>;      // the last 50
  }
  ```

- [ ] **Step 1: Write the failing tests**

  ```rust
  #[test]
  fn a_name_from_the_page_is_only_ever_a_name() {
      for (suggested, name) in [
          ("insights.csv", "insights.csv"), (r"..\..\evil.lnk", "evil.lnk"), ("../../etc/passwd", "passwd"),
          ("CON.txt", "_CON.txt"), ("a<b>:c?.csv", "a_b__c_.csv"), ("report. ", "report"), ("   ", "download"),
      ] {
          assert_eq!(safe_name(suggested), name);
      }
      let long = safe_name(&format!("{}.csv", "x".repeat(300)));
      assert_eq!((long.chars().count(), long.ends_with(".csv")), (120, true));
  }
  #[test]
  fn never_overwrites() {
      for taken in ["insights.csv", "insights (1).csv"] { std::fs::write(folder.path().join(taken), "").unwrap(); }
      assert_eq!(free_path(folder.path(), "insights.csv"), folder.path().join("insights (2).csv"));
  }
  #[test]
  fn remembers_where_it_saved_even_when_the_system_does_not_say() {
      let saved = SavedFiles::default();
      let path = saved.requested(&blob, Path::new("insights.csv"), folder.path());
      let Some(PageEvent::Saved { id, name, .. }) = saved.finished(&blob, true) else { panic!() };
      assert_eq!((name.as_str(), saved.path(&id)), ("insights.csv", Some(path)));
      assert_eq!(saved.path("guess"), None);
  }
  ```

  In `AppShell.test.ts`: `saved` shows "insights.csv saved to Downloads" with **Show in Explorer**, which posts the ID.
  `saveFailed` shows "insights.csv could not be saved." In `download.test.ts`: the blob address still works 59 seconds
  after the click and is gone after 60.

- [ ] **Step 2: Run, implement, run**

  Run: `rust -p factory-desktop-app saved::` and `ui src/web/shell/AppShell.test.ts src/web/shell/ui/download.test.ts`.
  Expected: FAIL, then PASS. Use `.on_download`. macOS never reports the finished path, so look it up by address.
  WebKit reads a blob after the click returns, so `download.ts` may not revoke it at once. On Linux it also asks the
  navigation rule about the blob's address first, so that has to let the portal's own through.

- [ ] **Step 3: Commit** `feat(desktop): save files safely and show where they are`

**Finish Part 7.** By hand on each system: change every setting and restart. Show a workspace, the data folder and the
logs. Export the same report twice from **Insights**, then show the second file.

---

## Part 8: Staying signed in

### Task 28: Stay signed in until sign-out

**Files:**
- Modify: `src/server/core/http/{guards,constants}.ts`, `src/server/slices/identity/{module,store,routes,constants}.ts`,
  `src/server/core/composition/{types,portal,portal-routes,management-runtime,management-routes}.ts`,
  `src/server/slices/settings/{routes,desktop-sidecar}.ts`, `src-tauri/app/src/proxy.rs` (one test),
  `docs/architecture/{data-model,threat-model}.md`, `docs/operations.md`
- Test: `guards.test.ts`, `src/server/slices/identity/{module,routes}.test.ts`, `desktop-sidecar.test.ts`

**Interfaces:**
- Produces:

  ```ts
  /** Desktop only: a session lasts until sign-out. On ManagementOptions and IdentityOptions. */
  readonly keepSignedIn?: true | undefined;
  /** Seconds a browser keeps the session cookie. Without it, the cookie goes when the app closes. On SessionGuardsDeps. */
  readonly cookieMaxAge?: number | undefined;
  /** Writes the cookie again so it doesn't run out. Does nothing without `cookieMaxAge`. On HttpSessionGuards. */
  renewSessionCookie(reply: FastifyReply, sid: string): void;

  export const DESKTOP_SESSION_COOKIE_MAX_AGE = 34_560_000;       // 400 days, the most browsers allow
  export const SESSION_NEVER_EXPIRES_AT = 253_402_300_799_999;    // the end of 9999
  ```

- [ ] **Step 1: Write the failing tests**

  ```ts
  it('keeps a desktop session until sign-out, and a hosted one for eight hours', async () => {
    const desktop = await signIn({ keepSignedIn: true });
    const hosted = await signIn({});
    clock.now += 8 * HOUR + 1;
    expect(hosted.identity.resolveRequester(hosted.sessionId)).toBeNull();
    clock.now += 800 * DAY;
    expect(desktop.identity.resolveRequester(desktop.sessionId)).toEqual({ id: owner });
    desktop.identity.logout({ id: owner }, desktop.sessionId);
    expect(desktop.identity.resolveRequester(desktop.sessionId)).toBeNull();
  });
  it('renews the cookie whenever the portal opens, on the desktop only', async () => {
    expect(await meCookie({ cookieMaxAge: 34_560_000 })).toContain('Max-Age=34560000');
    expect(await meCookie({})).toBeUndefined();
  });
  ```

  Also test that revoking the portal grant ends a desktop session, and that the sidecar's cookie has `Max-Age`. In
  `proxy.rs`, extend `keeps_cookie_attributes_except_secure` with `Max-Age=34560000`.

- [ ] **Step 2: Run, implement, run**

  Run: `ts src/server/core/http/guards.test.ts src/server/slices/identity src/server/slices/settings/desktop-sidecar.test.ts`
  and `rust -p factory-desktop-app proxy::`. Expected: FAIL, then PASS. Only sign-in sessions last. The
  15-minute session before sign-in stays as it is. Renew in `GET /api/me`, which the portal reads each time it opens.

  On the desktop, signing in ends the owner's other sessions, and signing out ends all of them. Otherwise one lost cookie
  leaves a session that never runs out, and the app would count the owner as signed in for good. Test both with
  `hasSession`, and that a hosted factory keeps today's behavior.

- [ ] **Step 3: Document and commit**

  Say where the saved cookie lives, that it's useless without the proxy's proof cookie and the channel token, and
  that sign-out ends it. Point to ADR 0039 from the session rule in the threat model.

  Commit: `feat(desktop): stay signed in until sign-out`

**Finish Part 8.** By hand on each system: sign in, quit, restart the computer, open the app. You're still signed in.
Sign out and restart: you're not.

---

## Part 9: Moving around

### Task 29: Zoom and quit from the page

**Files:**
- Modify: `src-tauri/app/src/{proxy,native,window,main}.rs`, `src/web/shell/desktop.ts`
- Test: `proxy.rs` and `window.rs` tests, `src/web/shell/desktop.test.ts`

**Interfaces:**
- Consumes: `WindowRequest`, `Reply` (Task 6), `Settings.zoom_percent` (Task 12), `request_quit` (Task 21)
- Produces: `pub const WINDOW_ROUTE: &str = "/__factory_desktop_window"`, `Native::window(&self, request: WindowRequest) ->
  Result<Reply, ActionError>`, `pub fn next_zoom(current: u16, step: ZoomStep) -> u16`; in the portal
  `requestZoom(step: 'in' | 'out' | 'reset'): Promise<number>` and `requestQuit(): Promise<void>`

- [ ] **Step 1: Write the failing tests**

  ```rust
  #[test]
  fn zoom_moves_through_the_usual_steps() {
      for (current, step, next) in [
          (100, ZoomStep::In, 110), (100, ZoomStep::Out, 90), (110, ZoomStep::Reset, 100),
          (200, ZoomStep::In, 200), (50, ZoomStep::Out, 50), (103, ZoomStep::In, 110), (103, ZoomStep::Out, 100),
      ] { assert_eq!(next_zoom(current, step), next); }
  }
  #[tokio::test]
  async fn window_requests_need_the_proof_but_not_the_server() {
      let (proxy, native) = detached_proxy().await;
      let zoom = r#"{"v":1,"type":"zoom","data":{"step":"in"}}"#;
      assert!(post_without_proof(&proxy, WINDOW_ROUTE, zoom).await.starts_with("HTTP/1.1 404"));
      assert!(get(&proxy, WINDOW_ROUTE).await.starts_with("HTTP/1.1 405"));
      assert!(post(&proxy, WINDOW_ROUTE, "{}").await.starts_with("HTTP/1.1 400"));
      assert!(post(&proxy, WINDOW_ROUTE, zoom).await.ends_with(r#"{"v":1,"type":"zoomed","data":{"percent":110}}"#));
      assert_eq!(native.requests(), [WindowRequest::Zoom { step: ZoomStep::In }]);
  }
  ```

- [ ] **Step 2: Run, implement, run**

  Run: `rust -p factory-desktop-app` and `ui src/web/shell/desktop.test.ts`. Expected: FAIL, then PASS. The steps are 50,
  67, 75, 80, 90, 100, 110, 125, 150, 175 and 200. Apply the saved zoom when the window opens and after each page load.
  Refuse a request body above 4 KiB with 413, the way the storage route limits its own.

- [ ] **Step 3: Commit** `feat(desktop): zoom and quit from the page`

### Task 30: Back, forward, reload and their shortcuts

**Files:**
- Create: `src/web/shell/layout/DesktopControls.svelte`, `src/web/shell/ui/desktop-keys.ts`
- Modify: `src/web/shell/{AppShell.svelte,layout/ShellBanners.svelte,routing/commands.ts,ui/icons.ts}`, `.containerignore`
- Test: `desktop-keys.test.ts`, `src/web/shell/{AppShell.test.ts,routing/commands.test.ts}`

**Interfaces:**
- Consumes: `requestZoom`, `requestQuit` (Task 29), `KeyInput`
- Produces:

  ```ts
  export type DesktopCommand = 'back' | 'forward' | 'reload' | 'find' | 'zoom-in' | 'zoom-out' | 'zoom-reset' | 'quit';
  /** Null when the key means nothing here, or when the system handles it. */
  export function desktopKey(event: KeyInput, platform: DesktopPlatform): DesktopCommand | null;
  // buildCommands gains `platform?: DesktopPlatform | null`, and CommandAction gains { kind: 'desktop'; command: DesktopCommand }
  ```

- [ ] **Step 1: Write the failing tests**

  ```ts
  it.each([
    ['windows', { key: 'ArrowLeft', altKey: true }, 'back'], ['linux', { key: 'ArrowRight', altKey: true }, 'forward'],
    ['windows', { key: 'r', ctrlKey: true }, 'reload'], ['windows', { key: 'F5' }, 'reload'],
    ['windows', { key: '=', ctrlKey: true }, 'zoom-in'], ['linux', { key: '+', ctrlKey: true, shiftKey: true }, 'zoom-in'],
    ['windows', { key: '-', ctrlKey: true }, 'zoom-out'], ['windows', { key: '0', ctrlKey: true }, 'zoom-reset'],
    ['linux', { key: 'f', ctrlKey: true }, 'find'],
    ['windows', { key: 'f', ctrlKey: true }, null],   // WebView2 has its own find box
    ['macos', { key: 'r', metaKey: true }, null],     // the menu owns every shortcut on macOS
    ['windows', { key: 'r' }, null],
  ] as const)('%s %j is %s', (platform, input, command) => { expect(desktopKey(key(input), platform)).toBe(command); });
  ```

  In `AppShell.test.ts`: a browser has no Back, Forward or Reload button and leaves Ctrl R alone. In the app, Reload with
  an unsaved draft opens **Review drafts**, and without one it reloads. Mouse button 3 goes back once. In `commands.test.ts`:
  the app adds Back, Forward, Reload, Zoom in, Zoom out, Actual size, **Desktop settings** and **Quit Software Factory**, plus
  **Find on this page** except on Windows. A browser adds none.

- [ ] **Step 2: Run, implement, run**

  Run: `ui src/web/shell/ui/desktop-keys.test.ts src/web/shell/AppShell.test.ts src/web/shell/routing/commands.test.ts`.
  Expected: FAIL, then PASS.

  - The three buttons sit at the left of the top bar, before the repository picker.
  - Reload uses the existing review. `ShellBanners` shows `ReloadReview` only for a new build today, so export a
    `requestReload()` that works without one.
  - Prevent the web view's own handling of each key, so going back happens once. Ctrl and the wheel need a listener that
    isn't passive. After zooming, show "Zoom 110%" for a moment.

- [ ] **Step 3: Commit** `feat(desktop): add back, forward, reload and their shortcuts`

### Task 31: Find on this page

macOS and Linux only. On Windows, WebView2 brings its own.

**Files:**
- Create: `src/web/shell/ui/find.ts`, `src/web/shell/feedback/FindBar.svelte`
- Modify: `src/web/shell/AppShell.svelte`, `src/web/portal.css` (highlight colors), `.containerignore`
- Test: `find.test.ts`, `FindBar.test.ts`

**Interfaces:**
- Consumes: `DesktopCommand` `'find'` (Task 30)
- Produces: `findMatches(root: Element, query: string): Range[]`

- [ ] **Step 1: Write the failing tests**

  ```ts
  it('finds visible text, ignoring case, across elements', () => {
    root.innerHTML = '<p>Fix <b>login</b> timeout</p><p hidden>login</p><p>LOGIN</p>';
    expect(findMatches(root, 'login').map(String)).toEqual(['login', 'LOGIN']);
    expect(findMatches(root, 'fix login').map(String)).toEqual(['Fix login']);
    expect(findMatches(root, '')).toEqual([]);
  });
  ```

  For the bar: it focuses its field, counts "2 of 5", moves with Enter and Shift Enter and around the ends, says "No
  matches", closes with Escape and gives focus back. Closing clears the highlights.

- [ ] **Step 2: Run, implement, run**

  Run: `ui src/web/shell/ui/find.test.ts src/web/shell/feedback/FindBar.test.ts`. Expected: FAIL, then PASS. Mark matches
  with the CSS Custom Highlight API, which leaves the page's own elements alone. Search `main`. Reuse the portal's
  `--action` color for the current match, not amber.

- [ ] **Step 3: Commit** `feat(desktop): find on this page`

### Task 32: The macOS menu, and finishing up

**Files:**
- Create: `src-tauri/app/src/menu.rs`
- Modify: `src-tauri/app/src/main.rs`, `src/web/shell/AppShell.svelte`, `docs/operations.md`, `docs/README.md` ("Desktop" row),
  the spec's status line
- Test: `menu.rs` tests

**Interfaces:**
- Consumes: `send`, `PageEvent::{Command, Open}` (Tasks 6 and 7), `next_zoom` (Task 29), `request_quit` (Task 21)
- Produces:

  ```rust
  pub enum MenuAction { Page(PageEvent), Zoom(ZoomStep), Quit }
  pub fn menu_action(id: &str) -> Option<MenuAction>;
  ```

- [ ] **Step 1: Write the failing test**

  ```rust
  #[test]
  fn each_item_does_one_thing() {
      assert_eq!(menu_action("go.back"), Some(MenuAction::Page(PageEvent::Command { name: PageCommand::Back })));
      assert_eq!(menu_action("edit.find"), Some(MenuAction::Page(PageEvent::Command { name: PageCommand::Find })));
      assert_eq!(menu_action("app.settings"), Some(MenuAction::Page(open("/settings"))));
      assert_eq!(menu_action("view.zoom-in"), Some(MenuAction::Zoom(ZoomStep::In)));
      assert_eq!(menu_action("app.quit"), Some(MenuAction::Quit));
      assert_eq!(menu_action("open:/runs"), None);     // the tray's own items
  }
  ```

- [ ] **Step 2: Run, implement, run**

  Run: `rust -p factory-desktop-app menu::`. Expected: FAIL, then PASS. Build the menu on macOS only.

  | Menu | Items |
  |---|---|
  | Software Factory | About, **Settings…** ⌘, , Services, Hide, **Quit** ⌘Q |
  | Edit | The system's own, and **Find…** ⌘F |
  | View | **Reload** ⌘R, **Actual Size** ⌘0, **Zoom In** ⌘+, **Zoom Out** ⌘−, Full Screen |
  | Go | **Back** ⌘[, **Forward** ⌘], then Overview, Runs, Issues, Brainstorming, Pull requests, Insights and Jobs |
  | Window | Minimize, Zoom, Close |
  | Help | Software Factory on GitHub |

  Quit is our own item, because the system's would skip the question. The portal handles `command` like a button press.

- [ ] **Step 3: Write the checks by hand**

  Put the "Finish Part" checks of this plan into one checklist under **Desktop** in `docs/operations.md`. In
  `docs/README.md` and the spec, replace "approved but not built".

- [ ] **Step 4: Commit** `feat(desktop): add the macOS menu`

**Finish Part 9.** By hand on each system: every shortcut in the spec's table, the mouse side buttons, zoom after a restart,
and find. Then go through the whole checklist once on an installed package. Measure the time to the start screen (target
half a second) and to `ready` (target two seconds) on an idle machine.
