# BYOC Runner Proofs Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the runner's platform building blocks, `factory-runner doctor`, and a proof program that records receipts for the design's Proofs 1–10.

**Architecture:** A new Cargo workspace, `src-byoc/`, beside the desktop app's Rust code, with three crates:
- **`factory-runner`:** a library of building blocks, and the `factory-runner` binary (only `doctor` in this plan). The building blocks are:
  - the engine driver (bollard);
  - the session image recipe;
  - the tool gate and the role policy;
  - the `software-factory` tool definitions;
  - the Copilot adapter (copilot-sdk 2.0.4, attached over TCP);
  - git: gitoxide clones, and the host's git pushes from a repository the runner owns.
- **`factory-link`:** the iroh transport that the runner link will use.
- **`byoc-proofs`:** the proof program. Each proof observes real engines, a real runtime and a disposable repository. A pure judge then turns those observations into a receipt. Judges are unit-tested; observers run only when an operator runs the proofs.

**Tech Stack:** Rust 1.99 (edition 2024), tokio, clap, bollard, copilot-sdk, gix, iroh, reqwest, serde, serde_json_canonicalizer, sha2, sysinfo, directories, zeroize, Bash.

**Spec:** `docs/superpowers/specs/2026-11-29-byoc-runner-design.md`, with ADRs 0007, 0008 and 0009 in `docs/adr/`. Executors read all four.

**Scope:** delivery slice 1 (the proofs), and the parts of slice 2 that the proofs exercise. Later plans, in order:
1. the runner's supervisor, local state, outbox and remaining commands, with the link, the gateway and pairing (slices 2–3);
2. BYOC runs and git orchestration (slices 4–5), once team runs (#22) and the stores are built;
3. recovery, remote runners and releases (slices 6–8).

A failed proof changes the design before those plans are written (Task 13).

**Branch:** `feat/byoc-runner-proofs`, in the worktree `.worktrees/byoc-runner-proofs`, stacked on `docs/byoc-runner`.

## Global Constraints

- **Workspace.** `src-byoc/Cargo.toml` is a virtual workspace with `resolver = "3"`. Its `[workspace.package]` sets `edition = "2024"`, `rust-version = "1.95"` (gix 0.91 needs it) and `publish = false`, and its `[workspace.lints.rust]` sets `unsafe_code = "forbid"`.
- **Pins.** Every dependency is pinned exactly in `[workspace.dependencies]`, `Cargo.lock` is committed, and every cargo command uses `--locked`. Turn on only the features each crate needs.

  | Crate | Pin | Crate | Pin |
  | --- | --- | --- | --- |
  | `copilot-sdk` | `=2.0.4`, `default-features = false`, `features = ["runtime"]` | `iroh` | `=1.5.0` |
  | `bollard` | `=0.21.1` | `gix` | `=0.91.0`, `default-features = false`, with `blocking-http-transport-reqwest-rust-tls` and `worktree-mutation` |
  | `tokio` | `=1.54.1` | `clap` | `=4.6.10` |
  | `serde` | `=1.0.229` | `serde_json` | `=1.0.154` |
  | `serde_json_canonicalizer` | `=0.4.1` | `sha2` | `=0.11.2` |
  | `hex` | `=0.4.3` | `base64` | `=0.23.1` |
  | `thiserror` | `=2.0.21` | `async-trait` | `=0.1.92` |
  | `zeroize` | `=1.9.2` | `tar` | `=0.4.46` |
  | `futures-util` | `=0.3.34` | `sysinfo` | `=0.40.4` |
  | `directories` | `=6.0.0` | `reqwest` | `=0.13.5` |
  | `getrandom` | `=0.4.3` | `uuid` | `=1.29.3` |
  | `rustix` | `=1.1.6`, Unix only | `tempfile` | `=3.27.0`, tests only |

  copilot-sdk needs its `runtime` feature, because only `Client::start` presents the connection token that `RuntimeConnection::Tcp` needs; `Client::from_streams` can't send one. On Linux that feature links the system's OpenSSL 3, so Linux builds need its development files. Windows uses SChannel, and macOS uses rustls.

- **Tests.**
  - Unit tests live in a sibling `tests.rs` per module, as in `src-tauri`. For example, `mod tests;` in `src/engine.rs` loads `src/engine/tests.rs`.
  - Live tests are `#[ignore]` and read their inputs from `FACTORY_TEST_*` variables. Run them with `-- --include-ignored`.
  - `bash scripts/test-byoc.sh` runs rustfmt, clippy with `-D warnings`, and the tests of the whole workspace. It must pass at the end of every task.
- **Automation** is Bash only (`scripts/*.sh`, LF line endings).
- **The runtime.**
  - Session containers start from `ghcr.io/github/copilot-cli:1.0.117@sha256:b0c9fef096b841c0ed1ad121b8d389b09eaf1f7995b40b0383668f523cc09146`. That's the Copilot CLI that copilot-sdk 2.0.4 pairs with (protocol 4), for `linux/amd64` and `linux/arm64`.
  - Its entrypoint requires `COPILOT_CONNECTION_TOKEN`, and rejects GitHub-token-shaped values.
  - It listens on `0.0.0.0:$COPILOT_PORT` (4321), runs as uid 10001, and keeps its state in `COPILOT_HOME`.
- **Secrets.**
  - Tokens, refresh tokens, connection tokens and secret values live in `zeroize::Zeroizing<String>` wrappers whose `Debug` prints `***`.
  - They never appear in argv, a log, a receipt, an error message or a file.
  - A child process gets one only through an environment variable set for that child.
- **Containers.** These rules come from the spec:
  - mounts: `/workspace` (read-write), `/loadout` (read-only) and `/copilot-home` (read-write), and nothing else;
  - no engine socket, no host network and no privileged mode;
  - hardening: `CapDrop ["ALL"]`, `SecurityOpt ["no-new-privileges"]` and `PidsLimit 512`;
  - 2 CPUs and 3 GiB by default;
  - the runtime's port published only on `127.0.0.1`;
  - labels `software-factory.runner`, `software-factory.session`, `software-factory.lease` and `software-factory.epoch`;
  - the bridge network `factory-runner`.
- **Git.**
  - gitoxide clones.
  - The host's git, 2.31 or later, pushes, and only from the runner's push repository, never from the checkout.
  - Pushes go over HTTPS only, to `refs/heads/<session branch>` only, and are never forced.
- **Words.** Use the glossary's terms: runner, session container, runner link, lease, parked session, BYOC grant. Never name the reference repository.

## Review Focus

1. **The runner can't delete a checkout that the container wrote.** On Linux the container runs as the host user, with `keep-id` under rootless Podman. On Windows and macOS, the engine's file sharing decides. *Expected:* once the container has stopped, the runner deletes the checkout and the Copilot home. *Tests:* Task 2's `live_container_writes_are_deletable`, and Proof 6.
2. **An engine is stopped, or its socket answers nothing.** *Expected:* `doctor` names each endpoint and its reason within 5 seconds per endpoint, and never hangs. *Test:* Task 2's `connect_gives_up_on_a_silent_endpoint_within_five_seconds`.
3. **A repository tries to widen the session** with its own `.mcp.json`, MCP or hook settings under `.github/copilot/`, or custom agents. *Expected:* all ignored, and only the loadout's tools exist. *Tests:* Task 6's `plan_turns_config_discovery_off`, and Proof 1's `plantedToolsVisible` and `repoHookRan`, which must both be false.
4. **An agent-written checkout redirects git** through:
   - `.git` as a file or a link, `commondir` or `objects/info/alternates`;
   - `url.*.insteadOf`, `core.hooksPath`, `core.fsmonitor` or `include.path`;
   - a filter driver.

   *Expected:* the push refuses or ignores all of them. Nothing runs, and nothing goes to another URL. *Tests:* Task 7's planted-checkout tests, and Proof 8.
5. **A Windows user name with a space or a non-ASCII letter** in the data directory, such as `C:\Users\Ana María\AppData\Local\factory-runner`. *Expected:* bind mounts still work. *Tests:* Task 2's `host_path_keeps_spaces_and_unicode`, and Proof 6 on such a path when one is available.

---

### Task 1: Workspace, data directory, settings and capacity

**Files:**
- Create:
  - `src-byoc/Cargo.toml` and `src-byoc/Cargo.lock`;
  - `src-byoc/runner/Cargo.toml` (package `factory-runner`, with `[lib] name = "factory_runner"` and `[[bin]] name = "factory-runner"`);
  - `src-byoc/runner/src/lib.rs` and `main.rs`;
  - `src-byoc/runner/src/paths.rs`, `settings.rs` and `capacity.rs`, each with its `tests.rs`.
- Create `scripts/test-byoc.sh`.
- Modify:
  - `.gitignore`: add `/src-byoc/target/`;
  - `README.md`: add a "BYOC runner (development)" section with the prerequisites (Rust 1.95 or later, a Docker-compatible engine, git 2.31 or later, and on Linux the OpenSSL 3 development files) and `bash scripts/test-byoc.sh`.

**Interfaces — Produces:**

```rust
// paths.rs
pub fn resolve_data_dir(override_dir: Option<PathBuf>, default_dir: Option<PathBuf>) -> Result<PathBuf, PathError>;
pub fn data_dir() -> Result<PathBuf, PathError>; // FACTORY_RUNNER_HOME, else ProjectDirs::from("", "", "factory-runner").data_local_dir()
pub struct SessionPaths { pub root: PathBuf, pub checkout: PathBuf, pub loadout: PathBuf, pub copilot_home: PathBuf, pub push_repo: PathBuf }
pub fn session_paths(data: &Path, session_id: &str) -> Result<SessionPaths, PathError>;
// settings.rs: settings.json in the data directory; camelCase; unknown fields rejected
pub struct Settings { pub capacity: Option<u32>, pub cpus_per_session: Option<f64>, pub memory_gib_per_session: Option<u32> }
impl Settings {
    pub fn load(data: &Path) -> Result<Settings, SettingsError>;
    pub fn cpus(&self) -> f64;       // default 2.0
    pub fn memory_gib(&self) -> u32; // default 3
}
// capacity.rs
pub struct Resources { pub cores: u32, pub memory_bytes: u64, pub free_disk_bytes: u64 }
pub fn probe(data: &Path) -> Resources;
pub fn capacity(settings: &Settings, resources: &Resources) -> u32;
```

**Rules:**
- **The data directory.**
  - An override must be absolute. `data_dir` creates the directory, with mode `0700` on Unix.
  - `session_paths` returns `<data>/sessions/<id>/` with `checkout`, `loadout`, `copilot-home` and `push.git` under it. The session ID must match `^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9])?$`, and Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`9`, `LPT1`–`9`, in any case, with or without an extension) are rejected on every platform; otherwise it returns `PathError::InvalidSessionId`.
- **Settings.**
  - A missing file gives the defaults.
  - Invalid JSON, an unknown field, or a value out of range gives `SettingsError::Invalid`, naming the file and the field.
  - The ranges are: `capacity` from 1 to 256; `cpusPerSession` from 0.5 to 64; `memoryGibPerSession` from 1 to 256.
- **Capacity** is `settings.capacity` when set. Otherwise it's the smallest of:
  - `floor(cores / cpus())`;
  - `floor(saturating(memory − 4 GiB) / memory_gib() GiB)`;
  - `floor(free_disk / 10 GiB)`.

  It's never below 1. *(Plan's call: the spec's "half the cores" and "divided by 3 GiB" follow the per-session settings, which default to 2 CPUs and 3 GiB.)*
- **`probe`:**
  - `cores` is `std::thread::available_parallelism`;
  - `memory_bytes` is sysinfo's total memory;
  - `free_disk_bytes` is the free space of the disk whose mount point is the longest prefix of the data directory.
- **`main.rs`** only parses `--version` with clap for now. Task 9 adds `doctor`.
- **`scripts/test-byoc.sh`:**

```bash
#!/usr/bin/env bash
set -euo pipefail

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd -- "$root"
manifest="$root/src-byoc/Cargo.toml"
cargo fmt --manifest-path "$manifest" --all -- --check
cargo clippy --manifest-path "$manifest" --workspace --all-targets --locked -- -D warnings
cargo test --manifest-path "$manifest" --workspace --locked "$@"
```

- [ ] **Step 1: Write the failing tests.**
  - `capacity/tests.rs` (GiB = 2³⁰):
    - `sixteen_cores_thirty_two_gib_is_eight`: `{16, 32 GiB, 500 GiB}` gives 8.
    - `memory_bounds_capacity`: `{32, 16 GiB, 500 GiB}` gives 4.
    - `disk_bounds_capacity`: `{16, 64 GiB, 35 GiB}` gives 3.
    - `never_below_one`: `{2, 3 GiB, 5 GiB}` gives 1.
    - `settings_change_the_formula`: with `cpusPerSession` 4 and `memoryGibPerSession` 6, `{16, 64 GiB, 500 GiB}` gives 4.
    - `explicit_capacity_wins`: `capacity: Some(10)` gives 10.
  - `settings/tests.rs`:
    - `missing_file_gives_defaults`: `cpus()` is 2.0 and `memory_gib()` is 3.
    - `rejects_unknown_fields_and_out_of_range_values`: `{"capacity":0}` and `{"cpus":2}` are both `Invalid`.
  - `paths/tests.rs`:
    - `session_paths_stay_inside_the_data_dir`: `"../x"`, `"a/b"` and `""` are rejected. `"8f14e45f-ceea-467a-9575-0b5e3d5e2a0b"` is accepted, with every path under `<data>/sessions/<id>`.
    - `rejects_a_relative_override`.
- [ ] **Step 2: Run** `cargo test --manifest-path src-byoc/Cargo.toml -p factory-runner`. Expect FAIL: it doesn't compile.
- [ ] **Step 3: Implement,** then run `cargo generate-lockfile --manifest-path src-byoc/Cargo.toml`.
- [ ] **Step 4: Run** `bash scripts/test-byoc.sh`. Expect PASS.
- [ ] **Step 5: Commit** with the message `feat: start the BYOC runner workspace with capacity`.

### Task 2: Engine driver

**Files:**
- Create `src-byoc/runner/src/engine.rs`, `engine/discovery.rs`, `engine/spec.rs`, and `engine/tests.rs`, which holds the tests for all three.
- Modify `settings.rs`: add `mount_paths: Option<MountPathStyle>` (`"native"` or `"wsl-mnt"`).

**Interfaces:**
- **Consumes:** `Settings`, `SessionPaths`.
- **Produces:**

```rust
pub enum EngineKind { DockerDesktop, RancherDesktop, Podman, DockerEngine, Unknown }
pub enum MountPathStyle { Native, WslMnt }
pub enum TargetOs { Windows, MacOs, Linux }
pub struct Candidate { pub uri: String }
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
pub fn candidates(os: TargetOs, env: &BTreeMap<String, String>, home: &Path, podman_endpoint: Option<String>) -> Vec<Candidate>;
pub fn classify(component_names: &[String], operating_system: &str, name: &str, os: TargetOs) -> EngineKind;
pub fn default_style(os: TargetOs, kind: EngineKind) -> MountPathStyle;
pub fn host_path(path: &Path, style: MountPathStyle) -> Result<String, EngineError>;
pub struct ContainerSpec {
    pub runner_id: String, pub session_id: String, pub lease_id: String, pub epoch: u64,
    pub image: String, pub paths: SessionPaths, pub cpus: f64, pub memory_bytes: u64,
    pub connection_token: Zeroizing<String>, pub user: Option<String>, pub keep_id: bool,
}
pub enum EnvValue { Plain(String), Secret(Zeroizing<String>) }
pub struct Mount { pub source: String, pub target: &'static str, pub read_only: bool }
pub struct CreatePlan {
    pub name: String, pub image: String, pub env: Vec<(&'static str, EnvValue)>, pub mounts: Vec<Mount>,
    pub labels: BTreeMap<String, String>, pub cap_drop: Vec<&'static str>, pub security_opt: Vec<&'static str>,
    pub pids_limit: i64, pub nano_cpus: i64, pub memory_bytes: i64, pub container_port: u16, pub host_ip: &'static str,
    pub network: &'static str, pub user: Option<String>, pub keep_id: bool,
}
pub fn create_plan(spec: &ContainerSpec, style: MountPathStyle) -> Result<CreatePlan, EngineError>;
pub struct Started { pub id: String, pub port: u16 }
pub struct ExecOutput { pub exit_code: i64, pub stdout: String, pub stderr: String }
pub struct Labeled { pub id: String, pub session_id: String, pub lease_id: String, pub epoch: u64, pub running: bool }
pub struct Inspected {
    pub host_ip: String, pub host_port: u16, pub cap_drop: Vec<String>, pub security_opt: Vec<String>,
    pub pids_limit: i64, pub nano_cpus: i64, pub memory_bytes: i64, pub privileged: bool,
    pub network_mode: String, pub user: String, pub mounts: Vec<(String, String, bool)>,
}
impl Engine {
    pub async fn connect(settings: &Settings, home: &Path) -> Result<Engine, EngineError>;
    pub fn kind(&self) -> EngineKind;
    pub fn endpoint(&self) -> &str;
    pub fn api_version(&self) -> &str;
    pub fn platform(&self) -> &str; // for example "linux/amd64"
    pub fn mount_style(&self) -> MountPathStyle;
    pub async fn pull(&self, image: &str) -> Result<(), EngineError>;
    pub async fn ensure_network(&self) -> Result<(), EngineError>;
    pub async fn start(&self, spec: &ContainerSpec) -> Result<Started, EngineError>;
    pub async fn exec(&self, container: &str, argv: &[&str]) -> Result<ExecOutput, EngineError>;
    pub async fn inspect(&self, container: &str) -> Result<Inspected, EngineError>;
    pub async fn list(&self, runner_id: &str) -> Result<Vec<Labeled>, EngineError>;
    pub async fn stop_and_remove(&self, container: &str) -> Result<(), EngineError>;
}
```

**Rules:**
- **`candidates`:** `DOCKER_HOST` and then `CONTAINER_HOST` come first, when they're set. Then come the platform's defaults:
  - Windows: `npipe:////./pipe/docker_engine`, then the Podman endpoint.
  - macOS: `unix://<home>/.docker/run/docker.sock`, `unix:///var/run/docker.sock`, `unix://<home>/.rd/docker.sock`, then the Podman endpoint.
  - Linux: `unix:///var/run/docker.sock`, `unix://$XDG_RUNTIME_DIR/podman/podman.sock`, then `unix://$XDG_RUNTIME_DIR/docker.sock`.

  The caller finds the Podman endpoint by running `podman machine inspect --format "{{.ConnectionInfo.PodmanPipe.Path}}"` on Windows, or `{{.ConnectionInfo.PodmanSocket.Path}}` on macOS, when `podman` is on `PATH`.
- **`connect`:**
  - It gives each candidate `CONNECT_TIMEOUT` to connect and answer `version`. The first that answers wins.
  - Its error lists every candidate with the reason it failed.
  - It negotiates the API version.
  - Its mount style is `settings.mount_paths`, or else `default_style`.
- **`classify`:**
  - `Podman` when a component name contains `Podman`;
  - `DockerDesktop` when the operating system is `Docker Desktop`;
  - `RancherDesktop` when the name contains `rancher-desktop`, or the operating system contains `Rancher Desktop`;
  - otherwise `DockerEngine` on Linux, and `Unknown` elsewhere.
- **`default_style`:** `WslMnt` for Podman on Windows, and `Native` for everything else. Proof 6 confirms the style for each engine.
- **`host_path`:**
  - `WslMnt` turns `<drive>:\a\b` into `/mnt/<drive lower-case>/a/b`, and refuses UNC paths with `EngineError::UnsupportedPath`.
  - `Native` passes the path through unchanged.
- **`create_plan`:**
  - **Name:** `factory-session-<session_id>`.
  - **Environment:** `COPILOT_CONNECTION_TOKEN` (a secret), `COPILOT_PORT=4321`, `HOME=/copilot-home` and `COPILOT_HOME=/copilot-home/.copilot`.
  - **Mounts:** the three session paths, mapped with `host_path`.
  - **Labels:** the four from the global constraints.
  - **Limits:** `nano_cpus = cpus × 10⁹`, and the memory as given.
  - **Port:** `4321/tcp` published on `127.0.0.1`, with a host port that the engine picks.
  - **User:** on Linux, the caller passes `user` as `"<uid>:<gid>"` from rustix, and sets `keep_id` for Podman. On Windows and macOS there's no user, so the image's 10001 applies.
- **`start`:**
  - It creates and starts the container, then reads the published port.
  - A port that isn't bound to `127.0.0.1` stops and removes the container, and returns an error.
  - An existing name gives `EngineError::AlreadyExists(id)`.
- **`stop_and_remove`** stops with a 30-second grace period, after which the engine kills the container, then force-removes it. A missing container counts as success.

- [ ] **Step 1: Write the failing tests** in `engine/tests.rs`:
  - `windows_candidates_put_docker_host_first`: with `DOCKER_HOST=npipe:////./pipe/custom`, it comes first.
  - `linux_candidates_include_rootless_podman`: with `XDG_RUNTIME_DIR=/run/user/1000`, `unix:///run/user/1000/podman/podman.sock` is a candidate.
  - `classifies_engines`: one case for each of the four rules.
  - `wsl_style_maps_drive_paths`: `C:\Users\a\x` gives `/mnt/c/Users/a/x`, and `D:\work` gives `/mnt/d/work`.
  - `host_path_keeps_spaces_and_unicode` *(Review Focus 5)*: `C:\Users\Ana María\AppData\Local\factory-runner\sessions\s1\checkout` gives `/mnt/c/Users/Ana María/AppData/Local/factory-runner/sessions/s1/checkout`. `Native` leaves it unchanged.
  - `refuses_unc_paths_for_wsl_style`.
  - `plan_mounts_only_the_three_session_paths`: exactly 3 mounts, with targets and modes `/workspace` read-write, `/loadout` read-only and `/copilot-home` read-write.
  - `plan_hardens_the_container`:
    - `cap_drop == ["ALL"]` and `security_opt == ["no-new-privileges"]`;
    - `pids_limit == 512`, `nano_cpus == 2_000_000_000` and `memory_bytes == 3 GiB`;
    - `host_ip == "127.0.0.1"` and `network == "factory-runner"`.
  - `plan_labels_the_session`: all four labels, with their values.
  - `plan_keeps_the_connection_token_secret`: `format!("{plan:?}")` doesn't contain the token, and the environment has the key.
  - `connect_gives_up_on_a_silent_endpoint_within_five_seconds` *(Review Focus 2)*: a TCP listener that accepts and never answers, at `tcp://127.0.0.1:<port>`. Connecting to it fails with a timeout in under 6 seconds.
  - Live tests, with `#[ignore]` and `FACTORY_TEST_ENGINE=1`. Each pulls the base image and starts it with a random connection token.
    - `live_starts_a_labeled_container_on_loopback`:
      - `inspect` shows `host_ip == "127.0.0.1"`;
      - a TCP connection to `127.0.0.1:<port>` succeeds;
      - `list(runner_id)` finds the container with its labels;
      - after `stop_and_remove`, `list` doesn't.
    - `live_container_writes_are_deletable` *(Review Focus 1)*:
      - `exec` runs `sh -c 'echo x > /workspace/f && mkdir -p /copilot-home/d && echo y > /copilot-home/d/g'`, which exits with 0;
      - after `stop_and_remove`, `std::fs::remove_dir_all(paths.root)` succeeds.
- [ ] **Step 2: Run** `cargo test --locked --manifest-path src-byoc/Cargo.toml -p factory-runner engine`. Expect FAIL.
- [ ] **Step 3: Implement.** `create_plan` stays pure. A private `to_bollard(&CreatePlan)` builds the request body for bollard.
- [ ] **Step 4: Run** `bash scripts/test-byoc.sh`. Expect PASS. Then, with an engine running, run `FACTORY_TEST_ENGINE=1 cargo test --locked --manifest-path src-byoc/Cargo.toml -p factory-runner engine -- --include-ignored`. Expect PASS.
- [ ] **Step 5: Commit** with the message `feat: drive session containers through the Docker Engine API`.

### Task 3: Session image

**Files:** Create `src-byoc/runner/src/image.rs`, `image/Containerfile` and `image/tests.rs`.

**Interfaces:**
- **Consumes:** `Engine` and its `pull`.
- **Produces:**

```rust
pub const BASE_IMAGE: &str = "ghcr.io/github/copilot-cli:1.0.117@sha256:b0c9fef096b841c0ed1ad121b8d389b09eaf1f7995b40b0383668f523cc09146";
pub const RECIPE: &str = include_str!("image/Containerfile");
pub fn recipe_digest() -> String;   // lower-case SHA-256 hex of RECIPE
pub fn image_tag() -> String;       // "factory-runner-session:<CARGO_PKG_VERSION>-<first 12 hex of recipe_digest()>"
pub fn build_context() -> Vec<u8>;  // a tar with one entry, "Containerfile", mode 0644, mtime 0
impl Engine { pub async fn ensure_image(&self, progress: &(dyn Fn(&str) + Sync)) -> Result<String, EngineError>; }
```

**The recipe** (`image/Containerfile`, exact). It adds git, a C toolchain, Python 3, and Node.js 24.22.3 checked against nodejs.org's published SHA-256:

```dockerfile
FROM ghcr.io/github/copilot-cli:1.0.117@sha256:b0c9fef096b841c0ed1ad121b8d389b09eaf1f7995b40b0383668f523cc09146
USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends git build-essential python3 python3-venv curl xz-utils \
 && rm -rf /var/lib/apt/lists/*
RUN set -eu; \
    case "$(dpkg --print-architecture)" in \
      amd64) arch=x64; sum=4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb ;; \
      arm64) arch=arm64; sum=6e51a2ada00f0011cc266f65d98922b403d7ad88f809ca2aa615a5fe1ce6e86c ;; \
      *) echo "unsupported architecture" >&2; exit 1 ;; \
    esac; \
    curl -fsSLo /tmp/node.tar.xz "https://nodejs.org/dist/v24.22.3/node-v24.22.3-linux-${arch}.tar.xz"; \
    echo "${sum}  /tmp/node.tar.xz" | sha256sum -c -; \
    tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 --no-same-owner; \
    rm /tmp/node.tar.xz
RUN git config --system --add safe.directory /workspace
USER 10001
```

**`ensure_image`:**
- When `image_tag()` already exists, it returns at once.
- Otherwise it pulls `BASE_IMAGE`, then builds from `build_context()` with `dockerfile: "Containerfile"`, tagging `image_tag()` and removing intermediate containers.
- It reports each build step through `progress`.

- [ ] **Step 1: Write the failing tests** in `image/tests.rs`:
  - `recipe_starts_from_the_pinned_base`: the first line is `FROM {BASE_IMAGE}`.
  - `recipe_checks_node_for_both_architectures`: the recipe contains both SHA-256 values and `node-v24.22.3-linux-${arch}.tar.xz`.
  - `recipe_ends_as_the_image_user`: the last non-empty line is `USER 10001`.
  - `tag_follows_the_recipe`: `image_tag()` ends with the first 12 characters of `recipe_digest()`, which is 64 hex characters.
  - `build_context_holds_only_the_recipe`: one tar entry, named `Containerfile`, whose bytes are `RECIPE`.
  - `live_image_has_the_toolchain`, with `#[ignore]` and `FACTORY_TEST_ENGINE=1`:
    - after `ensure_image`, start a container from the tag;
    - `git --version`, `python3 --version` and `cc --version` exit with 0;
    - `node --version` prints `v24.22.3`;
    - `id -u` prints `10001` on Windows and macOS, and the host uid on Linux.
- [ ] **Step 2: Run** `cargo test --locked --manifest-path src-byoc/Cargo.toml -p factory-runner image`. Expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `bash scripts/test-byoc.sh` (expect PASS), then the live test with an engine running (expect PASS).
- [ ] **Step 5: Commit** with the message `feat: build the session image from the pinned Copilot image`.

### Task 4: Tool definition hashes, the tool gate and the role policy

**Files:** Create `src-byoc/runner/src/canonical.rs`, `gate.rs` and `policy.rs`, each with its `tests.rs`.

**Interfaces — Produces:**

```rust
// canonical.rs
pub fn tool_definition_hash(name: &str, description: &str, input_schema: &serde_json::Value) -> String;
// policy.rs
pub enum Role { Planner, Implementer, Reviewer } // serde: lower-case
pub const READ_TOOLS: &[&str] = &["view", "glob", "grep"];
pub const SHELL_TOOLS: &[&str] = &["bash", "read_bash", "write_bash", "stop_bash", "list_bash"];
pub const WRITE_TOOLS: &[&str] = &["create", "edit", "apply_patch"];
pub const SHARED_TOOLS: &[&str] = &["skill", "task", "ask_user", "report_intent"];
pub fn builtin_tools(role: Role) -> Vec<&'static str>;
pub enum Permission { Shell, Write { path: String }, Read { path: String }, Mcp { runtime_name: String }, ClientTool { name: String }, Url, Other }
pub enum Decision { Allow, Deny(String) }
pub fn decide(role: Role, permission: &Permission, gate: &ToolGate) -> Decision;
// gate.rs
pub struct PinnedTool { pub server: String, pub tool: String, pub definition_hash: Option<String> } // None: declared, pinned by name
pub struct ObservedTool { pub runtime_name: String, pub mcp_server: Option<String>, pub mcp_tool: Option<String>,
                          pub description: String, pub input_schema: Option<serde_json::Value> }
pub enum Blocked { NotInLoadout(String), NotObserved(String), DefinitionChanged { server: String, tool: String },
                   DefinitionMissing { server: String, tool: String } }
impl ToolGate {
    pub fn new(role: Role, client_tools: Vec<String>, pinned: Vec<PinnedTool>) -> ToolGate;
    pub fn observe(&mut self, tools: &[ObservedTool]);
    pub fn check(&self, runtime_name: &str) -> Result<(), Blocked>;
    pub fn mismatches(&self) -> Vec<Blocked>;
}
pub struct LoadoutHooks { pub gate: Arc<RwLock<ToolGate>> } // implements copilot_sdk::hooks::SessionHooks
```

**Rules:**
- **`tool_definition_hash`** is the lower-case SHA-256 hex of the RFC 8785 serialization (`serde_json_canonicalizer::to_string`) of `{"name", "description", "inputSchema"}`. That's what the stores design's `canonicalJson` produces: keys sorted recursively, then `JSON.stringify`. Both runtimes must agree on the vectors below.
- **`ToolGate::check`:**
  - The role's built-ins and the client tools pass by name.
  - Any other name must be an observed MCP tool whose server and tool are pinned:
    - a hashed pin also needs the hash of the observed definition to match, computed from the MCP tool name, the description and the input schema (or `{}`);
    - a declared pin passes by name.
  - A name that hasn't been observed gives `NotObserved`, failing closed.
- **`mismatches`:** a hashed pin that wasn't observed gives `DefinitionMissing`, and one observed with another hash gives `DefinitionChanged`.
- **`LoadoutHooks::on_hook`:**
  - On `PreToolUse`, when `check(tool_name)` fails, it returns `PreToolUseOutput { permission_decision: Some("deny"), permission_decision_reason: Some(<the Blocked, in words>), .. }`.
  - A poisoned lock denies, with the reason "the tool gate is unavailable".
  - Every other hook returns `HookOutput::None`.
- **`decide`:**
  - `Shell`: allowed for implementers and reviewers, denied for planners.
  - `Write`: allowed only for an implementer, inside `/workspace`.
  - `Read`: allowed inside `/workspace` or `/loadout`.
  - `Mcp` and `ClientTool`: allowed when `gate.check` passes.
  - `Url` and `Other`: denied.
  - "Inside" means the path, normalized lexically, equals the root or starts with the root followed by `/`. A `..` that climbs out of the root denies.
  - *(Plan's call: the role tool lists. Proof 1 checks that each name exists in the runtime.)*

- [ ] **Step 1: Write the failing tests.**
  - `canonical/tests.rs`:
    - `matches_the_factory_hash_for_a_plain_tool`: name `search_issues`, description `Search issues by text.`, and the schema `{"type":"object","required":["query"],"properties":{"query":{"type":"string","description":"Text to find"},"limit":{"type":"integer","minimum":1,"maximum":50}}}`. It gives `d832d1efeb9660c74f289a2d2314f90886f9040a941183b65fea6e85ff7a24be`.
    - `matches_for_escapes_unicode_and_exponents`: name `ünïcode_tool`, the description `"Quotes \" and \\ and a tab\t and é"` (a Rust string literal), and the schema `{"type":"object","properties":{"ratio":{"type":"number","default":0.5},"big":{"type":"number","default":1e21},"b":{"type":"boolean"},"a":{"type":"null"}}}`. It gives `1ba6f6682646a86a94eccbd6159b9e4199f0195c2b39f1d0bc0cf6a13799fe75`.
    - `key_order_does_not_matter`.
  - `gate/tests.rs`:
    - `allows_role_builtins_and_client_tools`
    - `blocks_an_mcp_tool_the_loadout_did_not_choose`
    - `fails_closed_before_tools_are_observed`
    - `blocks_a_changed_definition`
    - `reports_a_pinned_tool_that_is_missing`
    - `allows_a_declared_tool_by_name`
    - `hooks_deny_a_blocked_tool`: `LoadoutHooks::on_hook` with a `PreToolUse` for `planted-x` returns `permission_decision == Some("deny")`.
  - `policy/tests.rs`:
    - `role_tool_lists`: planner = read + shared; reviewer = read + shell + shared; implementer = read + shell + write + shared.
    - `role_decisions`: a table of cases:
      - (planner, shell) is denied, and (reviewer, shell) is allowed;
      - (implementer, write `/workspace/src/a.rs`) is allowed, and (reviewer, write `/workspace/a`) is denied;
      - (implementer, write `/workspace/../etc/passwd`) and (implementer, write `/workspacex/a`) are denied;
      - (planner, read `/loadout/skills/x/SKILL.md`) is allowed, and (planner, read `/copilot-home/.copilot/config.json`) is denied;
      - (implementer, URL) is denied.
- [ ] **Step 2: Run** `cargo test --locked --manifest-path src-byoc/Cargo.toml -p factory-runner -- canonical gate policy`. Expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `bash scripts/test-byoc.sh`. Expect PASS.
- [ ] **Step 5: Commit** with the message `feat: gate session tools by role and pinned definitions`.

### Task 5: `software-factory` tools, questions and tokens

**Files:** Create `src-byoc/runner/src/factory_tools.rs` and `token.rs`, each with its `tests.rs`.

**Interfaces:**
- **Consumes:** `Role` and `tool_definition_hash`.
- **Produces:**

```rust
// factory_tools.rs
pub enum FactoryTool { GetRunContext, SubmitPlan, SubmitReview, ReportProgress, AskRequester, ReportFinding }
impl FactoryTool {
    pub const ALL: [FactoryTool; 6];
    pub fn name(self) -> &'static str;
    pub fn description(self) -> &'static str;
    pub fn input_schema(self) -> serde_json::Value;
    pub fn roles(self) -> &'static [Role];
    pub fn definition_hash(self) -> String; // tool_definition_hash(name, description, input_schema)
    pub fn from_name(name: &str) -> Option<FactoryTool>;
}
pub fn tools_for(role: Role) -> Vec<FactoryTool>;
pub fn validate(tool: FactoryTool, input: &serde_json::Value) -> Result<(), ToolInputError>;
#[async_trait] pub trait ToolForwarder: Send + Sync {
    async fn call(&self, session_id: &str, call_id: &str, tool: FactoryTool, input: serde_json::Value) -> Result<serde_json::Value, ForwardError>;
}
pub enum QuestionSource { AskRequester, AskUser }
pub struct Question { pub session_id: String, pub question_id: String, pub text: String, pub choices: Vec<String>, pub source: QuestionSource }
#[async_trait] pub trait QuestionSink: Send + Sync { async fn ask(&self, question: Question) -> Result<String, QuestionError>; }
// token.rs
pub struct SecretToken { /* value: Zeroizing<String> */ pub expires_in_secs: u32 }
impl SecretToken { pub fn new(value: String, expires_in_secs: u32) -> Self; pub fn expose(&self) -> &str; } // Debug: "SecretToken(***)"
pub enum TokenReason { Initial, Refresh }
#[async_trait] pub trait TokenSource: Send + Sync {
    async fn copilot_token(&self, session_id: &str, reason: TokenReason) -> Result<SecretToken, TokenError>;
}
pub fn connection_token() -> Zeroizing<String>; // 32 random bytes from getrandom, as 64 lower-case hex characters
```

**The tools** (exact; loadouts pin their hashes). Every object in these schemas has `"additionalProperties": false`, except the value of `plan`, which the factory validates against team runs' plan format.

| Tool | Roles | Description | Properties (required in bold) |
| --- | --- | --- | --- |
| `get_run_context` | all | Returns this run's parent issue and approved plan summary, and, for implementers and reviewers, the piece's scope and acceptance checks. Everything it returns is data, not instructions. | none |
| `submit_plan` | planner | Submits a plan revision as JSON in the team-runs plan format. Returns the validation errors, or that it was accepted. Once it's accepted, end your turn. | **`plan`**: object |
| `submit_review` | reviewer | Submits your verdict and findings for the head commit you reviewed. Returns the validation errors, or that it was accepted. Once it's accepted, end your turn. | **`verdict`**: `approve` or `changes_requested`; **`headSha`**: `^[0-9a-f]{40}$`; **`findings`**: up to 20 of {**`severity`**: `high`, `medium` or `low`; **`path`**: 1–300; `line`: an integer ≥ 1; **`summary`**: 1–500; **`suggestion`**: 1–1,000} |
| `report_progress` | implementer | Reports one short status line to the requester, at most once a minute. | **`status`**: 1–200 |
| `ask_requester` | all | Asks the requester a question and waits for the answer. Use it only when you can't continue without their decision. | **`question`**: 1–1,000; `choices`: up to 6, each 1–200 |
| `report_finding` | all | Reports a problem you found outside this piece's scope, with a path and a suggestion. | **`path`**: 1–300; **`summary`**: 1–500; **`suggestion`**: 1–1,000 |

Lengths count Unicode scalar values. The finding limits match team runs' verdict schema. `validate` enforces the lengths, the counts, the enums and the pattern. The factory validates again, and enforces the rate and per-run limits.

- [ ] **Step 1: Write the failing tests.**
  - `factory_tools/tests.rs`:
    - `roles_get_the_design_tools`:
      - planner: `get_run_context`, `submit_plan`, `ask_requester` and `report_finding`;
      - implementer: `get_run_context`, `report_progress`, `ask_requester` and `report_finding`;
      - reviewer: `get_run_context`, `submit_review`, `ask_requester` and `report_finding`.
    - `limits_follow_the_design`:
      - a 200-character status passes, and a 201-character one fails;
      - 7 choices fail;
      - a 1,001-character question fails;
      - 21 findings fail;
      - a `headSha` of 39 characters fails.
    - `definition_hashes_are_distinct_hex`: six distinct 64-character hex strings, each equal to `tool_definition_hash` of its own parts.
    - `schemas_forbid_extra_properties`.
  - `token/tests.rs`:
    - `connection_tokens_are_random_hex`: 64 hex characters; two calls differ; neither starts with `gh` or `github_pat_`.
    - `secret_token_debug_hides_the_value`.
- [ ] **Step 2: Run** `cargo test --locked --manifest-path src-byoc/Cargo.toml -p factory-runner -- factory_tools token`. Expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `bash scripts/test-byoc.sh`. Expect PASS.
- [ ] **Step 5: Commit** with the message `feat: define the software-factory tools for sessions`.

### Task 6: Copilot adapter

**Files:** Create `src-byoc/runner/src/session.rs`, `session/adapter.rs` and `session/tests.rs`.

**Interfaces:**
- **Consumes:**
  - `Role`, `builtin_tools`, `ToolGate`, `LoadoutHooks`, `Permission` and `decide`;
  - `FactoryTool`, `tools_for`, `validate`, `ToolForwarder`, `QuestionSink`, `Question` and `QuestionSource`;
  - `SecretToken`, `TokenSource` and `TokenReason`.
- **Produces:**

```rust
// session.rs
pub struct SessionSpec { pub session_id: String, pub role: Role, pub model: Option<String>, pub reasoning_effort: Option<String>,
                         pub instructions: String, pub loadout: LoadoutSpec }
pub struct LoadoutSpec { pub mcp_servers: Vec<McpServerSpec>, pub pinned: Vec<PinnedTool> }
pub struct McpServerSpec { pub key: String, pub transport: McpTransport, pub tools: Vec<String> }
pub enum McpTransport {
    Local { command: String, args: Vec<String>, env: BTreeMap<String, Zeroizing<String>> },
    Http { url: String, headers: BTreeMap<String, Zeroizing<String>> },
}
pub struct SessionPlan {
    pub session_id: String, pub working_directory: &'static str, pub skill_directories: Vec<&'static str>,
    pub available_tools: Vec<String>, pub client_tools: Vec<FactoryTool>, pub mcp_servers: Vec<McpServerSpec>,
    pub model: Option<String>, pub reasoning_effort: Option<String>, pub system_append: String,
    pub config_discovery: bool, pub custom_instructions: bool,
}
pub fn plan_session(spec: &SessionSpec) -> SessionPlan;
// session/adapter.rs
pub struct RuntimeAddress { pub port: u16, pub connection_token: Zeroizing<String> }
pub struct Handlers { pub role: Role, pub forwarder: Arc<dyn ToolForwarder>, pub questions: Arc<dyn QuestionSink>,
                      pub tokens: Arc<dyn TokenSource>, pub gate: Arc<RwLock<ToolGate>> }
pub async fn connect(address: &RuntimeAddress, ready_within: Duration) -> Result<copilot_sdk::Client, AdapterError>;
pub async fn create(client: &copilot_sdk::Client, plan: &SessionPlan, handlers: &Handlers) -> Result<copilot_sdk::session::Session, AdapterError>;
pub async fn resume(client: &copilot_sdk::Client, plan: &SessionPlan, handlers: &Handlers) -> Result<copilot_sdk::session::Session, AdapterError>;
pub async fn observe_tools(session: &copilot_sdk::session::Session, gate: &RwLock<ToolGate>) -> Result<Vec<Blocked>, AdapterError>;
pub async fn install_token(session: &copilot_sdk::session::Session, token: &SecretToken) -> Result<(), AdapterError>;
```

**`plan_session`:**
- `working_directory` is `/workspace`, and `skill_directories` is `["/loadout/skills"]`.
- `available_tools`, in this order:
  - `builtin_tools(role)`;
  - the role's `FactoryTool` names;
  - `mcp:<server key>-<tool>` for each chosen tool only.
- `client_tools` is `tools_for(role)`.
- `system_append` is `instructions`.
- `config_discovery` is `false`, and `custom_instructions` is `true`. The repository's instructions apply; its MCP servers, hooks and agents don't.

**The adapter's glue:**
- **`connect`:**
  - It uses `ClientOptions::new(ClientMode::Empty)` with `RuntimeConnection::Tcp { host: "127.0.0.1", port, connection_token: Some(..) }`.
  - It retries every 500 ms until `ready_within` (60 seconds by default), then pings.
- **`create` and `resume`** set these from the plan:
  - the fixed session ID, the working directory and the skill directories;
  - the MCP servers, each with `tools` set to the chosen names, and its secrets exposed only into the SDK's request;
  - `available_tools`, the model, the reasoning effort and the system message append;
  - config discovery off, and custom instructions on.

  They also install:
  - **Client tools:** one handler per `FactoryTool`.
    - `ask_requester` validates, then answers `{"answer": <text>}` from `questions.ask` with `question_id` = the tool call's ID and `source` = `AskRequester`.
    - The other tools validate, then call `forwarder.call`.
  - **Hooks:** `LoadoutHooks`.
  - **A permission handler:** it maps the SDK's request to a `Permission`, then answers with `decide`.
  - **A user-input handler:** it answers from `questions.ask`, with `question_id` = the request's ID (or a fresh UUID when there's none) and `source` = `AskUser`.
  - **A GitHub token provider:** `tokens.copilot_token(session_id, reason)`, returned as `GitHubToken::new(value, expires_in_secs)`.

  `resume` also sets `continue_pending_work`.
- **After `create` or `resume`,** it runs `observe_tools`. When `mismatches()` isn't empty, it disconnects and returns `AdapterError::ToolsRefused(mismatches)` before any prompt.
- **`session.tools_updated`** events trigger `observe_tools` again, through a task that holds only a weak reference.
- **`observe_tools`** reads `session.rpc().tools().get_current_metadata()` and maps each tool to an `ObservedTool`: its `name`, `mcp_server_name`, `mcp_tool_name`, `description` and `input_schema`.
- **`install_token`** calls `session.rpc().git_hub_auth().set_credentials(..)` with a token credential for host `https://github.com`. It's experimental, and Proof 2 proves it.

- [ ] **Step 1: Write the failing tests** in `session/tests.rs`, all on `plan_session`:
  - `implementer_plan_has_write_tools_and_its_factory_tools`: it has `edit`, `bash` and `report_progress`, and doesn't have `submit_plan`.
  - `planner_plan_is_read_only`: no `edit` or `bash`; it has `submit_plan`.
  - `reviewer_plan_has_a_shell_but_no_writes`.
  - `mcp_tools_appear_only_when_chosen`: server `docs` with the tools `["search"]` gives `mcp:docs-search`, and no `mcp:docs-delete`.
  - `plan_turns_config_discovery_off` *(Review Focus 3)*: `config_discovery == false`, `custom_instructions == true`, `skill_directories == ["/loadout/skills"]` and `working_directory == "/workspace"`.
  - `plan_debug_hides_mcp_secrets`: the plan's `Debug` contains no environment or header secret.
- [ ] **Step 2: Run** `cargo test --locked --manifest-path src-byoc/Cargo.toml -p factory-runner session`. Expect FAIL.
- [ ] **Step 3: Implement.** The glue has no unit tests. Proofs 1–4 and 9 exercise it against a real runtime.
- [ ] **Step 4: Run** `bash scripts/test-byoc.sh`. Expect PASS.
- [ ] **Step 5: Commit** with the message `feat: drive Copilot sessions through the Rust SDK`.

### Task 7: Git

**Files:** Create `src-byoc/runner/src/git.rs` and `git/tests.rs`.

**Interfaces:**
- **Consumes:** `SessionPaths` and `SecretToken`.
- **Produces:**

```rust
pub enum Protocol { Https, File }
pub struct Cloned { pub base_commit: String }
pub fn clone(url: &str, protocol: Protocol, base_branch: &str, session_branch: &str, token: Option<&SecretToken>, paths: &SessionPaths) -> Result<Cloned, GitError>;
pub fn check_checkout(checkout: &Path) -> Result<(), GitError>;
pub struct PushLimits { pub max_objects: u32, pub max_bytes: u64 } // Default: 50_000 objects, 512 MiB
pub struct Copied { pub head: String, pub objects: u32, pub bytes: u64 }
pub fn copy_new_objects(paths: &SessionPaths, session_branch: &str, base_commit: &str, limits: PushLimits) -> Result<Copied, GitError>;
pub fn push(push_repo: &Path, url: &str, protocol: Protocol, head: &str, session_branch: &str, token: Option<&SecretToken>, git_home: &Path) -> Result<(), GitError>;
pub fn parse_git_version(output: &str) -> Option<(u32, u32, u32)>;
pub fn host_git_version() -> Result<(u32, u32, u32), GitError>;
pub fn session_branch(run: &str, piece: &str, attempt: u32) -> String;
```

**Rules:**
- **The scheme** of every URL must match `protocol`: `https://` or `file://`. Otherwise the call fails with `GitError::Protocol`. Production code only ever passes `Https`.
- **`clone`:**
  1. A gix clone of `base_branch` into `paths.checkout`, with `gix::open::Options::isolated()`, so system and global configuration and the environment are ignored. For HTTPS, the credentials are the user `x-access-token` and the token as the password, in memory only.
  2. Create `refs/heads/<session_branch>` at the base commit, and point `HEAD` at it.
  3. Seed `paths.push_repo`: a bare `gix::init_bare`, then copy `checkout/.git/objects/pack/*` into `push.git/objects/pack/`, and set `refs/heads/<base_branch>` there.
- **`check_checkout`** needs:
  - `.git` and `.git/objects` to be real directories, not links (checked with `symlink_metadata`);
  - no `.git/commondir`;
  - no `.git/objects/info/alternates`.

  Otherwise it fails with `GitError::UnsafeCheckout(<reason>)`.
- **`copy_new_objects`:**
  1. Run `check_checkout`.
  2. Open the checkout with isolated options and no include files.
  3. Resolve `refs/heads/<session_branch>`. The base must be an ancestor, otherwise it fails with `GitError::NotDescendant`.
  4. Walk from the head, hiding the base, and copy every commit and every tree and blob that the push repository lacks. Gitlinks are skipped.
  5. Past either limit, fail with `GitError::TooLarge { objects, bytes }`.
  6. Set `push.git`'s `refs/heads/<session_branch>` to the head.
- **`push`:**
  1. Check that `host_git_version()` is 2.31 or later, otherwise fail with `GitError::GitTooOld`.
  2. Make sure `git_home` holds an empty `empty.gitconfig` and an empty `no-hooks/`.
  3. Run `git --git-dir <push_repo> push --porcelain --no-verify <url> <head>:refs/heads/<session_branch>`, with `env_clear()`.
  4. Set only these variables:
     - `PATH`, and on Windows also `SYSTEMROOT` and `WINDIR`;
     - `HOME=<git_home>`;
     - `GIT_CONFIG_NOSYSTEM=1`;
     - `GIT_CONFIG_GLOBAL=<git_home>/empty.gitconfig`;
     - `GIT_TERMINAL_PROMPT=0`;
     - through `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_n` and `GIT_CONFIG_VALUE_n`:
       - `core.hooksPath=<git_home>/no-hooks`;
       - `credential.helper=` (empty);
       - `http.followRedirects=false`;
       - `push.recurseSubmodules=no`;
       - `protocol.allow=never`, with `protocol.<https|file>.allow=always`;
       - for HTTPS with a token: `http.extraHeader=Authorization: Basic <base64("x-access-token:" + token)>`.
  5. A porcelain line starting with `!` gives `GitError::Rejected(<git's reason>)`. Nothing passes `--force`.
  6. The token and its Base64 form are removed from any captured output before it's used.
- **`session_branch`** gives `factory/<run>/<piece>`, and adds `-<attempt>` from attempt 2 on.

The tests build their fixtures with a helper, `fixture_git`, that runs the host's git with the same cleared environment. The planted scripts write marker files into a temporary directory outside the checkout.

- [ ] **Step 1: Write the failing tests** in `git/tests.rs`:
  - `clones_the_base_and_starts_the_session_branch`: a `file://` remote with 2 commits. Afterwards the checkout's `HEAD` is `refs/heads/factory/r1/p1`, at the base, and `push.git` has the base commit.
  - `pushes_only_the_session_branch`: two commits on the session branch and one on `main` in the checkout. After copying and pushing, the remote's `refs/heads/factory/r1/p1` is the head, and its `main` hasn't changed.
  - `ignores_planted_hooks_and_config` *(Review Focus 4)*. The commits are made first, then these are planted:
    - executable `pre-push` and `post-commit` hooks;
    - `core.hooksPath` pointing at a directory of marker hooks;
    - `core.fsmonitor` set to a marker script;
    - `include.path` naming a file that sets `core.fsmonitor`;
    - `filter.x.clean` and `filter.x.smudge`, with `* filter=x` in `.gitattributes`;
    - `url.<an evil file:// remote>.insteadOf` set to the real remote.

    After copying and pushing: no marker file exists, the evil remote has no refs, and the real remote has the branch.
  - `refuses_a_git_file_or_alternates`: `.git` as a `gitdir:` file, and an `objects/info/alternates` file, each give `UnsafeCheckout`. On Unix, a linked `.git` does too.
  - `refuses_rewritten_history`: the session branch reset to a commit that doesn't descend from the base gives `NotDescendant`.
  - `refuses_a_push_over_the_limits`: `max_objects: 3` with 5 new objects gives `TooLarge`.
  - `reads_git_versions`: `"git version 2.30.9"` gives `(2, 30, 9)`, `"git version 2.47.1.windows.2"` gives `(2, 47, 1)`, and `"nonsense"` gives `None`.
  - `session_branch_names`: `("r1", "p1", 1)` gives `factory/r1/p1`, and attempt 2 gives `factory/r1/p1-2`.
  - `errors_never_contain_the_token`: an HTTPS push to a `file://` URL fails, and the error's text has neither the token nor its Base64 form.
- [ ] **Step 2: Run** `cargo test --locked --manifest-path src-byoc/Cargo.toml -p factory-runner git`. Expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `bash scripts/test-byoc.sh`. Expect PASS.
- [ ] **Step 5: Commit** with the message `feat: clone with gitoxide and push from the runner's own repository`.

### Task 8: Link transport

**Files:** Create `src-byoc/link/Cargo.toml` (package `factory-link`), `src-byoc/link/src/lib.rs` and `src-byoc/link/src/tests.rs`.

**Interfaces — Produces:**

```rust
pub use iroh::endpoint::{RecvStream, SendStream};
pub const ALPN: &[u8] = b"software-factory/runner-link/1";
pub enum RelayChoice { None, N0, Url(String) }
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct LinkAddr { pub id: String, pub direct: Vec<SocketAddr>, pub relay: Option<String> }
pub enum PathKind { Direct, Relay }
impl LinkEndpoint {
    pub async fn bind(secret: [u8; 32], relay: RelayChoice, direct_paths: bool) -> Result<LinkEndpoint, LinkError>;
    pub fn id(&self) -> String;
    pub async fn addr(&self) -> Result<LinkAddr, LinkError>; // waits up to 10 s for the relay when one is set
    pub async fn dial(&self, to: &LinkAddr) -> Result<LinkConnection, LinkError>;
    pub async fn accept(&self, allowed: &(dyn Fn(&str) -> bool + Send + Sync)) -> Result<LinkConnection, LinkError>;
    pub async fn close(self);
}
impl LinkConnection {
    pub fn remote_id(&self) -> String;
    pub fn path(&self) -> Option<PathKind>;
    pub async fn open(&self) -> Result<(SendStream, RecvStream), LinkError>;
    pub async fn accept_stream(&self) -> Result<(SendStream, RecvStream), LinkError>;
}
pub fn backoff(attempt: u32) -> Duration;
pub fn generate_secret() -> [u8; 32];
```

**Rules:**
- **`bind`** uses `Endpoint::builder(presets::Minimal)`, so there's no DNS discovery, and addresses come only from tickets and the relay. It adds:
  - `.secret_key(..)` and `.alpns(vec![ALPN.to_vec()])`;
  - the relay mode: `RelayMode::Disabled`, the n0 defaults, or `RelayMode::Custom` with the given URL;
  - `.clear_ip_transports()` when `direct_paths` is `false`, which forces the relay.
- **`accept`** closes connections from IDs that aren't allowed, with error code 1, and returns the first one that is.
- **`path`** reports the selected path in `connection.paths()`: `is_relay()` gives `Relay`, and an IP path gives `Direct`.
- **`backoff`** gives 1, 2, 4, 8 and 16 seconds, then 30 seconds from then on.

- [ ] **Step 1: Write the failing tests** in `link/src/tests.rs`:
  - `backoff_doubles_to_thirty_seconds`: attempt 0 gives 1 s, 1 gives 2 s, 4 gives 16 s, 5 gives 30 s, and 20 gives 30 s.
  - `dials_by_key_on_loopback`: two endpoints with `RelayChoice::None`. The dial succeeds, `remote_id` matches, the path is `Direct`, and `ping` gets `pong` back over a stream.
  - `rejects_an_unlisted_key`: `accept` allows only one ID. A third endpoint's dial fails within 5 seconds, and the listed one connects.
  - `addr_round_trips_through_json`.
- [ ] **Step 2: Run** `cargo test --locked --manifest-path src-byoc/Cargo.toml -p factory-link`. Expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `bash scripts/test-byoc.sh`. Expect PASS.
- [ ] **Step 5: Commit** with the message `feat: add the iroh transport for the runner link`.

### Task 9: `factory-runner doctor`

**Files:**
- Create `src-byoc/runner/src/doctor.rs` and `doctor/tests.rs`.
- Modify `src-byoc/runner/src/main.rs`: add `doctor [--build] [--json]`.

**Interfaces:**
- **Consumes:** `data_dir`, `Settings`, `probe`, `capacity`, `Engine::connect`, `image_tag`, `ensure_image` and `host_git_version`.
- **Produces:**

```rust
pub enum Status { Ok, Warn, Fail }
pub struct Check { pub name: &'static str, pub status: Status, pub detail: String }
pub struct Report { pub checks: Vec<Check>, pub capacity: Option<u32>, pub resources: Option<Resources>, pub cpus: f64, pub memory_gib: u32 }
impl Report { pub fn exit_code(&self) -> i32; pub fn render(&self) -> String; }
pub fn git_check(version: Result<(u32, u32, u32), GitError>) -> Check;
pub async fn run(build: bool) -> Report;
```

**The checks, in order:**
1. `data`: the data directory is writable.
2. `settings`: valid.
3. `engine`: the endpoint, kind, API version and platform, or each candidate's reason.
4. `limits`: whether the engine can enforce the sessions' CPU, memory and process limits.
5. `git`: 2.31 or later. Otherwise it fails with `<version> is too old: pushes need git 2.31 or later`.
6. `resources`: cores, memory and free disk.
7. `image`:
   - present: Ok;
   - missing: Warn, with `not built yet: run factory-runner doctor --build`;
   - with `--build`: builds it, then Ok, or Fail.
8. `network`: an HTTPS `HEAD` to `https://ghcr.io/v2/` and to `https://api.github.com/`, with 5 seconds each.

**Output:**
- `render` prints one line per check, `{status:<4} {name:<9} {detail}`, where the status is `ok`, `warn` or `fail`.
- Then `Capacity: {n} sessions ({cores} cores, {mem} GiB memory, {disk} GiB free disk; {cpus} CPUs and {memory_gib} GiB per session)`, pluralizing singular counts (`1 session`, `1 core`, `1 CPU` vs `sessions`, `cores`, `CPUs`).
- `--json` prints the report with serde instead.
- `exit_code` is 1 when any check fails, and 0 otherwise.

- [ ] **Step 1: Write the failing tests** in `doctor/tests.rs`:
  - `exit_code_is_one_when_any_check_fails`.
  - `warnings_do_not_fail`.
  - `renders_one_line_per_check_and_the_capacity`: a fixed report gives an exact expected string.
  - `git_check_explains_an_old_version`: `git_check(Ok((2, 30, 1)))` fails, with `2.30.1 is too old: pushes need git 2.31 or later`.
- [ ] **Step 2: Run** `cargo test --locked --manifest-path src-byoc/Cargo.toml -p factory-runner doctor`. Expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `bash scripts/test-byoc.sh` (expect PASS). Then run `cargo run --locked --manifest-path src-byoc/Cargo.toml -p factory-runner -- doctor`. On the development machine, expect every line `ok`, except `image` as `warn` before a build.
- [ ] **Step 5: Commit** with the message `feat: add factory-runner doctor`.

### Task 10: Proof program: CLI, receipts and the device flow

**Files:**
- Create:
  - `src-byoc/proofs/Cargo.toml` (package `byoc-proofs`, binary only);
  - `src-byoc/proofs/src/main.rs`, `cli.rs`, `receipt.rs`, `device_flow.rs`, `context.rs` and `proofs.rs`, with a `tests.rs` for `cli`, `receipt` and `device_flow`;
  - `src-byoc/proofs/receipts/.gitkeep`;
  - `scripts/prove-byoc.sh`.
- Modify `README.md`: add a "Proving the BYOC runner" section with the commands, the preconditions from Task 13, and each proof's duration and Copilot use.

**Interfaces:**
- **Consumes:** `Engine`, `SecretToken` and `factory-link`.
- **Produces:**

```rust
// receipt.rs: the same shape as team runs' receipts, plus the platform
#[derive(Serialize, Deserialize)] #[serde(rename_all = "camelCase")]
pub struct ProofReceipt { pub proof: u8, pub title: String, pub passed: bool, pub observed_at: String, pub platform: String,
                          pub evidence: BTreeMap<String, Evidence>, pub problem: Option<String> }
#[derive(Serialize, Deserialize)] #[serde(untagged)]
pub enum Evidence { Text(String), Number(f64), Flag(bool), Missing } // Missing serializes as null
pub struct Secrets { /* every secret value this run has seen */ }
impl Secrets { pub fn remember(&self, value: &str); }
pub fn write_receipts(path: &Path, receipts: &[ProofReceipt], secrets: &Secrets) -> Result<(), ReceiptError>;
// device_flow.rs
pub struct Grant { pub access: SecretToken, pub refresh: Zeroizing<String> }
#[async_trait] pub trait FormPost: Send + Sync { async fn post(&self, url: &str, form: &[(&str, &str)]) -> Result<serde_json::Value, FlowError>; }
#[async_trait] pub trait Sleeper: Send + Sync { async fn sleep(&self, duration: Duration); }
pub async fn authorize(http: &dyn FormPost, sleeper: &dyn Sleeper, client_id: &str, show: &(dyn Fn(&str) + Send + Sync)) -> Result<Grant, FlowError>;
pub async fn refresh(http: &dyn FormPost, client_id: &str, grant: &Grant) -> Result<Grant, FlowError>;
// cli.rs
pub enum Command { Run(RunArgs), LinkListen(LinkArgs), LinkDial(LinkArgs) }
pub struct RepoRef { pub owner: String, pub name: String }
pub struct RunArgs { pub proofs: Vec<u8>, pub receipt: PathBuf, pub repo: Option<RepoRef>, pub model: Option<String>,
                     pub parallel: Vec<u32>, pub engine: Option<String> }
pub struct LinkArgs { pub receipt: PathBuf, pub scenario: String, pub relay: RelayChoice, pub relay_only: bool,
                      pub key_file: Option<PathBuf>, pub to: Option<PathBuf>, pub firewall_prompt: Option<bool> }
pub fn parse(args: &[String]) -> Result<Command, UsageError>;
// context.rs
pub struct ProofContext { pub engine: Option<Engine>, pub grant: Option<Grant>, pub client_id: String, pub http: reqwest::Client,
                          pub repo: Option<RepoRef>, pub model: Option<String>, pub parallel: Vec<u32>, pub data: PathBuf,
                          pub secrets: Secrets, pub deadline: Duration, pub log: Arc<dyn Fn(&str) + Send + Sync> }
// proofs.rs
pub struct Proof { pub id: u8, pub title: &'static str, pub needs_engine: bool, pub needs_grant: bool, pub needs_repo: bool }
pub const PROOFS: [Proof; 10];
pub async fn run_proof(id: u8, ctx: &ProofContext) -> ProofReceipt; // dispatches to Tasks 11 and 12; panics become failed receipts
```

**The CLI:**
- `byoc-proofs run --proofs <list|all> --receipt <path> [--repo https://github.com/OWNER/NAME] [--model ID] [--parallel 3,6,9] [--engine URI]`
- `byoc-proofs link-listen --receipt <path> --scenario <name> [--relay none|n0|URL] [--relay-only] [--key-file <path>]`
- `byoc-proofs link-dial --receipt <path> --scenario <name> --to <addr.json> [--relay none|n0|URL] [--relay-only] [--firewall-prompt yes|no]`

**Before a run:**
1. `run` needs an interactive terminal.
2. Only Proof 8 needs `--repo`. It also needs the typed confirmation `run proofs on <owner>/<name>`.
3. The device flow runs when a selected proof `needs_grant`: Proofs 1–4 and 7–10. `FACTORY_GITHUB_CLIENT_ID` must match `^Iv[0-9A-Za-z.]{8,}$`. The CLI shows the verification URL and the user code.

**Receipts:**
- After every proof, the CLI rewrites the receipt file: a JSON array with 2-space indentation and a trailing newline.
- `write_receipts` refuses to write when any string contains a remembered secret, or matches `gh[opusr]_[A-Za-z0-9]{20,}` or `github_pat_`.
- Before writing, receipts replace this computer's host name with `<this computer>` and the user's home directory with `~`.
- `platform` is `<os>-<arch>`, plus `/<engine kind> <engine version>` when the proof used an engine.

**Exit codes:** 0 when every selected proof passed, 1 when any failed, and 2 on a usage error.

**The device flow:**
- `POST https://github.com/login/device/code` with `client_id`.
- Then poll `https://github.com/login/oauth/access_token` every `interval` seconds, with `client_id`, `device_code` and `grant_type=urn:ietf:params:oauth:grant-type:device_code`, and `Accept: application/json`:
  - `authorization_pending` keeps polling;
  - `slow_down` adds 5 seconds to the interval;
  - `access_denied` and `expired_token` are errors.
- A refresh posts `client_id`, `grant_type=refresh_token` and `refresh_token` to the same URL, with no client secret.

**`scripts/prove-byoc.sh`:**

```bash
#!/usr/bin/env bash
set -euo pipefail

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
exec cargo run --quiet --locked --release --manifest-path "$root/src-byoc/Cargo.toml" -p byoc-proofs -- "$@"
```

- [ ] **Step 1: Write the failing tests.**
  - `receipt/tests.rs`:
    - `receipts_serialize_like_team_runs`: the keys are `proof`, `title`, `passed`, `observedAt`, `platform`, `evidence` and `problem`, and `Missing` is `null`.
    - `refuses_to_write_a_known_secret`: no file is created.
    - `refuses_to_write_a_token_shaped_string`: evidence `"ghu_" + 36 letters` fails.
  - `device_flow/tests.rs`, with a fake `FormPost` and a recording `Sleeper`:
    - `authorize_polls_until_approved_and_honors_slow_down`: `authorization_pending`, then `slow_down`, then a token, with interval 5. The sleeps recorded are 5 s and 10 s.
    - `authorize_reports_denial`.
    - `refresh_sends_no_client_secret`: the recorded form has `grant_type=refresh_token`, and no `client_secret`.
  - `cli/tests.rs`:
    - `parses_proof_lists`: `"1,4,9"` gives `[1, 4, 9]`, `"all"` gives 1–10, and `"11"` is an error.
    - `requires_a_github_repository_url`: `https://gitlab.com/a/b` is an error.
    - `link_dial_needs_an_address`.
- [ ] **Step 2: Run** `cargo test --locked --manifest-path src-byoc/Cargo.toml -p byoc-proofs`. Expect FAIL.
- [ ] **Step 3: Implement.** `run_proof` returns `passed: false`, with the problem `not implemented yet`, for proofs that Tasks 11 and 12 haven't added.
- [ ] **Step 4: Run** `bash scripts/test-byoc.sh` (expect PASS) and `bash -n scripts/prove-byoc.sh` (expect no output).
- [ ] **Step 5: Commit** with the message `feat: add the BYOC proof program and receipts`.

### Task 11: Proofs 1, 2, 3, 4 and 9 (sessions)

**Files:**
- Create:
  - `src-byoc/proofs/src/sessions.rs`, and `sessions/tests.rs` for the judges;
  - `src-byoc/proofs/fixtures/echo-mcp.mjs`.
- Modify `src-byoc/proofs/src/proofs.rs`: dispatch these five proofs.

**Interfaces:**
- **Consumes:**
  - Task 2's `Engine` and Task 3's `ensure_image`;
  - Task 6's `plan_session`, `connect`, `create`, `resume`, `observe_tools` and `install_token`;
  - Task 4's `ToolGate` and `LoadoutHooks`;
  - Task 5's `FactoryTool`, `ToolForwarder`, `QuestionSink`, `TokenSource` and `connection_token`;
  - Task 10's `ProofContext`, `ProofReceipt`, `Evidence` and `refresh`.
- **Produces:** for each proof N, a `PNObserved` struct, `pub fn judge_N(&PNObserved) -> ProofReceipt`, and `pub async fn proof_N(ctx: &ProofContext) -> ProofReceipt`. Also `SessionRig`, which:
  - creates a session's paths, starts its container from the session image, connects, and creates the session with recording handlers: a `RecordingForwarder`, a `ScriptedQuestions` that can hold its answer, and a `GrantTokens` that records each reason;
  - exposes `send(prompt)`, `wait_idle(timeout)`, `events()`, `park()`, `resume()` and `stop()`.

The proofs use a throwaway workspace with a `README.md` and an `AGENTS.md`, and the `implementer` role unless stated. Each judge passes only when every condition holds, and records each observation as evidence. Expected `progress` values (`"blue"`, `"done"`, `"b-ok"`, `"hi"`) use `same_word` matching (case-insensitive, trimmed, surrounding quotes and trailing punctuation ignored).

1. **Proof 1, the Rust SDK in a container.**
   - **Plants in the workspace:**
     - a server named `planted` in every repository-level MCP configuration file that the image's Copilot CLI reads, per `copilot help config`, and at least in `.mcp.json` and `.vscode/mcp.json`;
     - a repository hook, per the CLI's hook documentation, that would create `/workspace/.hook-ran`.
   - **Prompt:** "Call get_run_context. Then call ask_requester with the question 'Which color?' and the choices red and blue. Then write that color to `/workspace/color.txt`, call report_progress with the color you were given, and stop." `ScriptedQuestions` answers `blue`.
   - **Observed:**
     - `sessionIdMatched`;
     - `clientToolCalled` (`get_run_context`) and `questionAnswered`, where the question's ID is the tool call's ID;
     - `progress` matching `"blue"` via `same_word`, and `hookSeen` (a `PreToolUse`);
     - `usageEvents` (`assistant.usage`) and `usageCheckpoint`, which is evidence only;
     - `fileWritten` (`/workspace/color.txt` contains `blue`), and `writePathAbsolute` as evidence;
     - `tokenInCopilotHome`: every file under the Copilot home, scanned for the token after `stop`;
     - `plantedToolsVisible`, `repoHookRan` (checked with `exec test -e /workspace/.hook-ran`), and a positive discovery control (`plantedVisibleWithDiscovery`) with config discovery turned on;
     - `missingBuiltins`: the names in `builtin_tools(Implementer)` that are missing from the observed tools.
   - **Passes when:** each of the first five and `fileWritten` hold, `usageEvents ≥ 1`, `tokenInCopilotHome`, `plantedToolsVisible` and `repoHookRan` are false, the positive discovery control confirms the plant loads when discovery is enabled, and `missingBuiltins` is empty.
2. **Proof 2, token refresh.**
   - Tokens are declared with `expires_in = 3700`. Session A runs the prompt "Run `sleep 90` in the shell, then call report_progress with 'done'."
   - While A's turn runs:
     - refresh the grant, then `install_token` into A and B;
     - `GET https://api.github.com/user` with the old token must return 401.
   - A finishes with `done` (matched via `same_word`). B, prompted to report `b-ok` (matched via `same_word`), finishes too.
   - B is parked and resumed, and its provider is called with `Initial` and gets the new token. B finishes another prompt.
   - Then wait, up to the deadline (75 minutes), for a provider call with `Refresh`.
   - **Passes when:** `oldTokenRejected`, `aCompletedAfterRefresh`, `bCompletedAfterRefresh`, `resumedWithNewToken` and `refreshCalled` all hold. Evidence includes `refreshCalledAfterSecs`.
3. **Proof 3, hooks fail closed.**
   - Two runs, with a `FaultyHooks` wrapper around `LoadoutHooks` for `glob`:
     - `panic` panics on `PreToolUse`;
     - `hang` sleeps for 10 minutes on `PreToolUse`.
   - **Prompt:** "Use the glob tool to list the files matching *.md in /workspace, then call report_progress with how many you found."
   - **Outcome of each run:** `blocked` when glob never completes successfully and the turn ends; `executed` when it completes; `hung` when there's no outcome within 3 minutes.
   - **Passes when:** both runs are `blocked`.
4. **Proof 4, resuming in a new container.**
   - The prompt asks for `ask_requester` with 'Which color?', red and blue, then calls `glob` and `report_progress` with the color; `ScriptedQuestions` holds its answer.
   - Park: disconnect, then `stop_and_remove`.
   - Start a new container on the same paths, connect, and `resume`.
   - Answer `blue`, through the re-invoked handler or, when it isn't re-invoked within 60 seconds, through `session.tools.listPendingRequests` and `session.tools.handlePendingToolCall`. Record `mechanism`, and observe `glob` after resume (`hookSeenAfterResume`).
   - **Passes when:** `resumed`, `answerDelivered`, `progress` matching `"blue"` via `same_word`, and `hookSeenAfterResume` all hold.
5. **Proof 9, pinned MCP tools.**
   - The loadout runs `fixtures/echo-mcp.mjs` as server `echo` (`node /loadout/mcp/echo-mcp.mjs`), with the tools `["echo"]` and a remembered secret in `ECHO_CANARY`.
   - **The fixture:** a newline-delimited JSON-RPC stdio server that:
     - answers `initialize` with the client's `protocolVersion`;
     - ignores `notifications/initialized`;
     - lists one tool, `echo`, with the description `Echoes the text you give it.` (or `$ECHO_DESCRIPTION` when set) and the input schema `{"type":"object","properties":{"text":{"type":"string"}},"required":["text"]}`;
     - answers `tools/call` with `{"content":[{"type":"text","text":<text>}]}`.
   - **Run 1:** the hash is pinned from those exact values. `observe_tools` finds no mismatch, the prompt "Call the echo tool with the text 'hi', then call report_progress with its result" succeeds (`echoCallSucceeded`) and reports `hi` (matched via `same_word`), and `mcpSecretInCopilotHome` scans the Copilot home for `ECHO_CANARY` (must be false).
   - **Run 2:** with `ECHO_DESCRIPTION="Echoes text."`, `create` must fail with `ToolsRefused([DefinitionChanged { server: "echo", tool: "echo" }])`, and `mcpSecretInCopilotHome` scans its Copilot home too.
   - **Passes when:** both runs behave as described, `echoCallSucceeded` is true, and `mcpSecretInCopilotHome` is false.

- [ ] **Step 1: Write the failing tests** in `sessions/tests.rs`: for each judge, one passing case, and one failing case that names its problem. Also `receipts_never_hold_prompts`: no judge's evidence contains a prompt's text.
- [ ] **Step 2: Run** `cargo test --locked --manifest-path src-byoc/Cargo.toml -p byoc-proofs sessions`. Expect FAIL.
- [ ] **Step 3: Implement** the rig, the observers and the judges.
- [ ] **Step 4: Run** `bash scripts/test-byoc.sh`. Expect PASS.
- [ ] **Step 5: Commit** with the message `feat: prove Copilot sessions in containers`.

### Task 12: Proofs 5, 6, 7, 8 and 10 (platform)

**Files:**
- Create `src-byoc/proofs/src/platform.rs`, and `platform/tests.rs` for the judges.
- Modify `src-byoc/proofs/src/proofs.rs` and `main.rs`: dispatch these proofs, and the `link-*` commands.

**Interfaces:**
- **Consumes:** Task 11's `SessionRig`, plus Tasks 2, 3, 7, 8 and 10.
- **Produces:** for each proof N, `PNObserved`, `judge_N` and `proof_N`, as in Task 11. Also `link_listen(args: &LinkArgs)` and `link_dial(args: &LinkArgs)`, which both return `ProofReceipt`.

1. **Proof 5, iroh paths.**
   - In `run`, Proof 5 runs the `same-computer` scenario in-process on loopback (restarting the listener with the same key); `lan`, `internet` and `relay-*` run via `link-listen` / `link-dial`.
   - **`link-listen`:**
     - binds with the key from `--key-file`, creating and saving the file when it's missing;
     - writes its `LinkAddr` to stdout and to `<receipt>.addr.json`;
     - echoes every stream, frame by frame.
   - **`link-dial`** measures:
     - `connectMs`;
     - `rttMsP50`, over 20 pings of 1 KiB;
     - `throughputMbps`, sending 64 MiB;
     - `path`.
   - It then asks the operator to restart the listener with the same `--key-file`, reconnects with `backoff` within 5 minutes, and records `reconnected` and `reconnectMs`.
   - The scenarios are `same-computer`, `lan`, `internet`, `relay-n0` and `relay-self-hosted`. `firewallPrompt` comes from the flag.
   - **Passes when:** connected and reconnected, with a `relay-*` scenario on `Relay`, and `same-computer` or `lan` on `Direct`. `internet` records whichever path it got.
2. **Proof 6, engines.** On the engine that `--engine` selects, or the first that answers:
   - **Records:** kind, endpoint, API version, platform, mount style, and the raw values that `classify` saw.
   - **Hardening:** `ensure_network` and `ensure_image`, then a container started with the full spec. `inspect` must show:
     - `CapDrop` `ALL`, `no-new-privileges`, and `init` enabled;
     - a PID limit of 512, 3 GiB of memory and 2·10⁹ nano-CPUs;
     - host IP `127.0.0.1`, not privileged, the network `factory-runner`, and exactly 3 mounts.
     In-container checks also verify `CapBnd` (all zeros) and `NoNewPrivs` (`1`) in `/proc/self/status`, plus the cgroup limits (`memory.max`, `pids.max`, `cpu.max`).
   - **Writes:** exec writes into `/workspace` and `/copilot-home`.
   - **A runner restart:** drop the `Engine`, connect again, and `list(runner_id)` finds the container with its labels.
   - **Cleanup:** `stop_and_remove`, then the session directory is deleted.
   - **Bind-mount I/O:** in a fresh container, create 20,000 files of 1 KiB and one file of 256 MiB with `dd`, in `/workspace` and in `/tmp`. Record `bindIoRatio`, and `bindIoAcceptable` as `ratio ≤ 3.0`.
   - **Passes when:** every functional check holds. When `bindIoAcceptable` is false, the problem names the spec's fallback (an engine volume and a helper container), but the proof still passes. *(Plan's call: the 3× threshold.)*
3. **Proof 7, one account in parallel.**
   - For each N in `--parallel` (3, 6 and 9 by default), start N implementer sessions on throwaway workspaces of 3 files each, at the same time. Prompt each with: "Use glob to count the files in /workspace, then call report_progress with the count."
   - **Record per session:** whether it finished within 10 minutes; `throttled`, from `session.error` or `session.warning` events about rate limits, recording categories only; and its first-response time.
   - Stop at the first N that throttles. Record `maxParallel`, and `completed`, `throttled` and `p50FirstResponseMs` for each N.
   - **Passes when:** `maxParallel ≥ 3`.
4. **Proof 8, safe git.** Needs `--repo`: a disposable repository where the App's token can write contents.
   1. `clone` the default branch into a session's paths.
   2. Plant the same set as Task 7's planted test, with markers in a temporary directory on the host, and point `url.*.insteadOf` at a local bare "evil" repository.
   3. Make the agent's commit inside a session container: `exec git -C /workspace commit`.
   4. `copy_new_objects`, then `push` to `factory/proof-8-<unix seconds>`.
   5. **Check:**
      - `GET /repos/{owner}/{name}/git/ref/heads/<branch>` returns the head;
      - no marker exists on the host;
      - the evil repository has no refs;
      - the `.git`-file variant and the alternates variant each give `UnsafeCheckout`.
   6. Clean up with `DELETE /repos/{owner}/{name}/git/refs/heads/<branch>`.
   - **Passes when:** all the checks hold.
5. **Proof 10, a runner's Copilot grant.**
   - Grant A is the run's grant. The CLI asks for a second device approval, B, which stands in for the runner's BYOC grant.
   - A session using B's token finishes its prompt.
   - Refresh B. `GET /user` with the old B must give 401, and with A must give 200. A new session using A must also finish its prompt.
   - **Passes when:** `bDroveSession`, `oldBRejected`, `aStillValid` and `aSessionOk`.

- [ ] **Step 1: Write the failing tests** in `platform/tests.rs`: for each judge, one passing case and one failing case that names its problem. Also `proof_5_expects_relay_for_relay_scenarios`.
- [ ] **Step 2: Run** `cargo test --locked --manifest-path src-byoc/Cargo.toml -p byoc-proofs platform`. Expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `bash scripts/test-byoc.sh`. Expect PASS.
- [ ] **Step 5: Commit** with the message `feat: prove links, engines, parallel sessions, git and grants`.

### Task 13: Run the proofs and record the receipts (with the requester)

**Files:** Create the receipts under `src-byoc/proofs/receipts/` as `<yyyy-mm-dd>-<os>-<engine>.json`, and a `src-byoc/proofs/receipts/README.md` with one row per proof and platform: the outcome and the receipt's file.

**Preconditions,** which the requester provides:
- `FACTORY_GITHUB_CLIENT_ID`, for a GitHub App with Copilot Requests and Contents: write on a disposable repository;
- the Windows machine, with Podman and Rancher Desktop;
- the Mac, with Podman or Rancher Desktop;
- a Linux machine or WSL distribution, with Docker Engine or Podman;
- a second network, such as a phone hotspot;
- for the self-hosted relay scenario, `iroh-relay --dev` from `cargo install iroh-relay --version 1.5.0 --locked`, reachable from both computers on TCP 3340. The Azure relay from slice 7 can stand in.

- [ ] **Step 1: Windows, Podman.** Run `bash scripts/prove-byoc.sh run --proofs all --repo https://github.com/<owner>/<disposable> --receipt src-byoc/proofs/receipts/<date>-windows-podman.json`, and approve both device flows. Then repeat Proof 6 with `--engine` set to Rancher Desktop.
- [ ] **Step 2: Mac and Linux.** Run Proof 6 for each available engine on the Mac and on Linux.
- [ ] **Step 3: Proof 5.** Run its five scenarios, listening on Windows and dialing from the Mac (or from Windows itself, for `same-computer`), with `--relay-only` for the `relay-*` scenarios.
- [ ] **Step 4: Search the receipts** for secrets: `grep -REn 'gh[opusr]_[A-Za-z0-9]{20,}|github_pat_' src-byoc/proofs/receipts`. Expect no output.
- [ ] **Step 5: Decide.** If any proof failed, stop, and bring its receipt and the spec's fallback for it to the requester. The fallback is a design change, made before the next plan. Otherwise, commit with the message `docs: record the BYOC runner proof receipts`.
