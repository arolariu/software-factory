//! Unified CLI definitions, desktop/launcher helpers, and command data models for
//! `factory-runner` and `factory-runnerw`.

use std::{
    ffi::OsString,
    fmt::{self, Write as _},
    path::{Path, PathBuf},
    str::FromStr,
};

use clap::{Parser, Subcommand};
use factory_link::public_id_from_secret;
use serde::Serialize;
use thiserror::Error;

use crate::{
    control::{ControlClient, ControlUnpairOutcome},
    engine::MountPathStyle,
    keystore::{KeyBackendKind, KeyStore},
    link_client::{LinkClientError, LinkSnapshot, LinkState, unpair_runner},
    pairing::{PairingRecord, PairingState},
    service::{ServiceController, ServiceStatus},
    settings::{Settings, SettingsPatch},
};

const RUNNER_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Runs Software Factory sessions in containers on this computer.
#[derive(Debug, Parser)]
#[command(name = "factory-runner", version)]
pub struct Cli {
    #[command(subcommand)]
    pub command: Option<Command>,
}

/// Top-level `factory-runner` subcommands.
#[derive(Debug, Clone, PartialEq, Subcommand)]
pub enum Command {
    /// Checks whether this computer can host sessions, and shows the capacity that the runner
    /// would report. Exits with 1 when a check fails.
    Doctor {
        /// Builds the session image when it's missing.
        #[arg(long)]
        build: bool,
        /// Prints the report as JSON.
        #[arg(long)]
        json: bool,
    },
    /// Inspects or modifies local runner settings (`settings.json`).
    Config {
        #[command(subcommand)]
        action: ConfigAction,
    },
    /// Pairs this runner with a Software Factory gateway using a single-use pairing ticket.
    ///
    /// Prefer `--ticket-stdin` (or piping via stdin) so the single-use ticket secret does not
    /// appear in process listings or shell history.
    Pair {
        /// Single-use pairing ticket (`sf-pair-1.<payload>`), or `-` to read from stdin.
        /// Prefer `--ticket-stdin` (or omit this argument and pipe via stdin) to keep the secret
        /// out of process listings and shell history.
        ticket: Option<String>,
        /// Read the pairing ticket from stdin (recommended over passing it on the command line).
        #[arg(long)]
        ticket_stdin: bool,
        /// Friendly name shown in Software Factory (defaults to this host's sanitized hostname).
        #[arg(long)]
        name: Option<String>,
        /// Prints the pairing record as JSON.
        #[arg(long)]
        json: bool,
    },
    /// Unpairs this runner locally and notifies Software Factory when reachable.
    Unpair {
        /// Prints the unpair outcome as JSON.
        #[arg(long)]
        json: bool,
    },
    /// Shows runner version, pairing metadata, key store backend, service status, and live daemon
    /// state.
    Status {
        /// Prints status as JSON.
        #[arg(long)]
        json: bool,
    },
    /// Runs the foreground runner daemon (`factory-link` worker + loopback control server).
    Run {
        /// Optional explicit absolute data directory (overrides `FACTORY_RUNNER_HOME` and default).
        #[arg(long)]
        data_dir: Option<std::path::PathBuf>,
    },
    /// Installs, removes, controls, or inspects the per-user OS background service.
    Service {
        #[command(subcommand)]
        action: ServiceAction,
    },
    /// Starts the embedded loopback web UI on `127.0.0.1`.
    Ui {
        /// Loopback TCP port to bind (`0` picks an ephemeral port).
        #[arg(long, default_value_t = 0)]
        port: u16,
        /// Prints the authenticated loopback URL to stdout instead of opening a browser.
        #[arg(long)]
        no_open: bool,
    },
}

/// Subcommands under `factory-runner config`.
#[derive(Debug, Clone, PartialEq, Subcommand)]
pub enum ConfigAction {
    /// Prints effective settings, explicit overrides in `settings.json`, and the file path.
    Show {
        /// Prints settings as JSON.
        #[arg(long)]
        json: bool,
    },
    /// Validates and updates overrides in `settings.json` (`auto` clears an override).
    Set {
        /// Maximum concurrent sessions (`1..=256`) or `auto`.
        #[arg(long, value_name = "N|auto")]
        capacity: Option<AutoOr<u32>>,
        /// CPUs per session (`0.5..=64`) or `auto`.
        #[arg(long, value_name = "F|auto")]
        cpus_per_session: Option<AutoOr<f64>>,
        /// GiB of memory per session (`1..=256`) or `auto`.
        #[arg(long, value_name = "N|auto")]
        memory_gib_per_session: Option<AutoOr<u32>>,
        /// Bind-mount host path style (`native`, `wsl-mnt`, or `auto`).
        #[arg(long, value_name = "native|wsl-mnt|auto")]
        mount_paths: Option<AutoOr<MountPathArg>>,
        /// Prints the updated settings as JSON.
        #[arg(long)]
        json: bool,
    },
    /// Removes `settings.json`, reverting all settings to defaults.
    Reset {
        /// Prints the reset result as JSON.
        #[arg(long)]
        json: bool,
    },
}

/// Subcommands under `factory-runner service`.
#[derive(Debug, Clone, PartialEq, Eq, Subcommand)]
pub enum ServiceAction {
    /// Installs and starts the per-user OS background service.
    Install {
        /// Registers the current executable path in place instead of staging to the per-user bin
        /// directory.
        #[arg(long)]
        in_place: bool,
        /// Prints the install result as JSON.
        #[arg(long)]
        json: bool,
    },
    /// Stops and removes the per-user OS background service registration.
    Uninstall {
        /// Prints the resulting service status as JSON.
        #[arg(long)]
        json: bool,
    },
    /// Starts the installed background service.
    Start {
        /// Prints the resulting service status as JSON.
        #[arg(long)]
        json: bool,
    },
    /// Stops the installed background service.
    Stop {
        /// Prints the resulting service status as JSON.
        #[arg(long)]
        json: bool,
    },
    /// Restarts the installed background service.
    Restart {
        /// Prints the resulting service status as JSON.
        #[arg(long)]
        json: bool,
    },
    /// Shows whether the background service is installed and running.
    Status {
        /// Prints the service status as JSON.
        #[arg(long)]
        json: bool,
    },
}

/// CLI flag value that accepts either a concrete value or the keyword `auto` to clear an override.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum AutoOr<T> {
    Auto,
    Value(T),
}

impl<T> AutoOr<T> {
    /// Converts `Auto` to `None` (clear override) and `Value(v)` to `Some(v)`.
    pub fn into_option(self) -> Option<T> {
        match self {
            Self::Auto => None,
            Self::Value(value) => Some(value),
        }
    }
}

impl<T> FromStr for AutoOr<T>
where
    T: FromStr,
    T::Err: fmt::Display,
{
    type Err = String;

    fn from_str(raw: &str) -> Result<Self, Self::Err> {
        let trimmed = raw.trim();
        if trimmed.eq_ignore_ascii_case("auto") {
            return Ok(Self::Auto);
        }
        trimmed
            .parse::<T>()
            .map(Self::Value)
            .map_err(|err| format!("{err} (or use `auto`)"))
    }
}

/// CLI parser wrapper for [`MountPathStyle`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MountPathArg {
    Native,
    WslMnt,
}

impl From<MountPathArg> for MountPathStyle {
    fn from(value: MountPathArg) -> Self {
        match value {
            MountPathArg::Native => MountPathStyle::Native,
            MountPathArg::WslMnt => MountPathStyle::WslMnt,
        }
    }
}

impl FromStr for MountPathArg {
    type Err = String;

    fn from_str(raw: &str) -> Result<Self, Self::Err> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "native" => Ok(Self::Native),
            "wsl-mnt" => Ok(Self::WslMnt),
            _ => Err("expected `native` or `wsl-mnt`".to_owned()),
        }
    }
}

/// Converts `config set` flags into a [`SettingsPatch`].
pub fn build_settings_patch(
    capacity: Option<AutoOr<u32>>,
    cpus_per_session: Option<AutoOr<f64>>,
    memory_gib_per_session: Option<AutoOr<u32>>,
    mount_paths: Option<AutoOr<MountPathArg>>,
) -> SettingsPatch {
    SettingsPatch {
        capacity: capacity.map(AutoOr::into_option),
        cpus_per_session: cpus_per_session.map(AutoOr::into_option),
        memory_gib_per_session: memory_gib_per_session.map(AutoOr::into_option),
        mount_paths: mount_paths.map(|v| v.into_option().map(MountPathStyle::from)),
    }
}

/// Returns `true` when bare `factory-runner` (with no subcommand) should open the embedded local
/// web UI instead of printing CLI usage and exiting `2`.
pub fn should_auto_open_ui(is_terminal_stdout: bool, has_desktop_env: bool) -> bool {
    is_terminal_stdout && has_desktop_env
}

/// Pure helper for Linux desktop environment checks (`DISPLAY` or `WAYLAND_DISPLAY`).
pub fn has_desktop_env_from_vars(display: Option<&str>, wayland_display: Option<&str>) -> bool {
    display.is_some_and(|value| !value.is_empty())
        || wayland_display.is_some_and(|value| !value.is_empty())
}

/// Reports whether the current host appears to have a desktop browser environment.
pub fn has_desktop_environment() -> bool {
    #[cfg(any(windows, target_os = "macos"))]
    {
        true
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        std::env::var_os("DISPLAY").is_some_and(|value| !value.is_empty())
            || std::env::var_os("WAYLAND_DISPLAY").is_some_and(|value| !value.is_empty())
    }
}

/// Resolves the sibling `factory-runner` binary path next to `factory-runnerw`.
///
/// Uses `factory-runner.exe` whenever `current_exe` carries a `.exe` extension (case-insensitive)
/// or when running on Windows, and `factory-runner` otherwise.
pub fn resolve_sibling_runner(current_exe: &Path) -> PathBuf {
    let use_exe = current_exe
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
        || cfg!(windows);
    let sibling_name = if use_exe {
        "factory-runner.exe"
    } else {
        "factory-runner"
    };
    match current_exe.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent.join(sibling_name),
        _ => PathBuf::from(sibling_name),
    }
}

/// Builds the argument vector forwarded by `factory-runnerw` to `factory-runner`.
///
/// Defaults to `["ui"]` when invoked with no arguments (for example, double-clicked from Explorer).
pub fn launcher_args<I>(args: I) -> Vec<OsString>
where
    I: IntoIterator<Item = OsString>,
{
    let collected: Vec<OsString> = args.into_iter().collect();
    if collected.is_empty() {
        vec![OsString::from("ui")]
    } else {
        collected
    }
}

/// Structured output for `factory-runner config show --json`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigShowOutput {
    pub path: String,
    pub overrides: Settings,
    pub effective: EffectiveSettingsOutput,
}

/// Effective values derived from [`Settings`] and runner defaults.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectiveSettingsOutput {
    pub capacity: Option<u32>,
    pub cpus_per_session: f64,
    pub memory_gib_per_session: u32,
    pub mount_paths: Option<MountPathStyle>,
}

impl ConfigShowOutput {
    pub fn from_settings(data_dir: &Path, settings: Settings) -> Self {
        let effective = EffectiveSettingsOutput {
            capacity: settings.capacity,
            cpus_per_session: settings.cpus(),
            memory_gib_per_session: settings.memory_gib(),
            mount_paths: settings.mount_paths,
        };
        Self {
            path: Settings::path(data_dir).display().to_string(),
            overrides: settings,
            effective,
        }
    }

    pub fn render(&self) -> String {
        let mut out = String::new();
        let _ = writeln!(out, "Settings file: {}", self.path);
        match self.overrides.capacity {
            Some(cap) => {
                let _ = writeln!(out, "capacity:                {cap} (override)");
            }
            None => {
                let _ = writeln!(out, "capacity:                auto (default)");
            }
        }
        match self.overrides.cpus_per_session {
            Some(cpus) => {
                let _ = writeln!(out, "cpus-per-session:        {cpus} (override)");
            }
            None => {
                let _ = writeln!(
                    out,
                    "cpus-per-session:        {} (default)",
                    self.effective.cpus_per_session
                );
            }
        }
        match self.overrides.memory_gib_per_session {
            Some(mem) => {
                let _ = writeln!(out, "memory-gib-per-session:  {mem} GiB (override)");
            }
            None => {
                let _ = writeln!(
                    out,
                    "memory-gib-per-session:  {} GiB (default)",
                    self.effective.memory_gib_per_session
                );
            }
        }
        match self.overrides.mount_paths {
            Some(MountPathStyle::Native) => {
                let _ = writeln!(out, "mount-paths:             native (override)");
            }
            Some(MountPathStyle::WslMnt) => {
                let _ = writeln!(out, "mount-paths:             wsl-mnt (override)");
            }
            None => {
                let _ = writeln!(out, "mount-paths:             auto (default)");
            }
        }
        out
    }
}

/// Live daemon state portion of [`StatusOutput`].
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonStatusOutput {
    pub running: bool,
    pub snapshot: Option<LinkSnapshot>,
}

/// Secret-free status snapshot returned by `factory-runner status [--json]`.
///
/// Never includes private key bytes, control bearer tokens, or pairing secrets.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusOutput {
    pub version: &'static str,
    pub data_dir: String,
    pub public_key_id: Option<String>,
    pub key_backend: Option<KeyBackendKind>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key_store_error: Option<String>,
    pub pairing: Option<PairingRecord>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pairing_error: Option<String>,
    pub daemon: DaemonStatusOutput,
    pub service: ServiceStatus,
}

/// Collects secret-free runner status across the key store, pairing metadata, OS service, and
/// live daemon control endpoint.
pub async fn build_status_output(
    data_dir: &Path,
    key_store: &KeyStore,
    service: &ServiceController,
) -> StatusOutput {
    let ks = key_store.clone();
    let (public_key_id, key_backend, key_store_error) =
        tokio::task::spawn_blocking(move || match ks.load() {
            Ok(Some((secret_key, backend))) => {
                let public_id = public_id_from_secret(&secret_key);
                drop(secret_key);
                (Some(public_id), Some(backend), None)
            }
            Ok(None) => (None, None, None),
            Err(err) => (None, None, Some(err.to_string())),
        })
        .await
        .unwrap_or_else(|_| (None, None, Some("could not query key store".to_owned())));

    let svc = service.clone();
    let service_status = tokio::task::spawn_blocking(move || match svc.status() {
        Ok(status) => status,
        Err(err) => ServiceStatus {
            supported: false,
            installed: false,
            running: false,
            binary_path: None,
            detail: err.to_string(),
            warnings: Vec::new(),
        },
    })
    .await
    .unwrap_or_else(|_| ServiceStatus {
        supported: false,
        installed: false,
        running: false,
        binary_path: None,
        detail: "could not query background service status".to_owned(),
        warnings: Vec::new(),
    });

    let (pairing, pairing_error) = match PairingRecord::load(data_dir) {
        Ok(record) => (record, None),
        Err(err) => (None, Some(err.to_string())),
    };

    let snapshot = ControlClient::query_status(data_dir).await;
    let daemon = DaemonStatusOutput {
        running: snapshot.is_some(),
        snapshot,
    };

    StatusOutput {
        version: RUNNER_VERSION,
        data_dir: data_dir.display().to_string(),
        public_key_id,
        key_backend,
        key_store_error,
        pairing,
        pairing_error,
        daemon,
        service: service_status,
    }
}

/// Renders a human-readable view of [`StatusOutput`].
pub fn render_status(status: &StatusOutput) -> String {
    let mut out = String::new();
    let _ = writeln!(out, "Version:      {}", status.version);
    let _ = writeln!(out, "Data dir:     {}", status.data_dir);

    match (&status.public_key_id, &status.key_store_error) {
        (Some(id), _) => {
            let _ = writeln!(out, "Public ID:    {id}");
        }
        (None, Some(err)) => {
            let _ = writeln!(out, "Public ID:    unavailable ({err})");
        }
        (None, None) => {
            let _ = writeln!(out, "Public ID:    none");
        }
    }

    match status.key_backend {
        Some(backend) => {
            let _ = writeln!(out, "Key store:    {backend}");
        }
        None => {
            let _ = writeln!(out, "Key store:    none");
        }
    }

    match (&status.pairing, &status.pairing_error) {
        (Some(record), _) => {
            let state = match record.state {
                PairingState::PendingClaim => "pending_claim",
                PairingState::NeedsCopilot => "needs_copilot",
                PairingState::Paired => "paired",
            };
            let _ = writeln!(
                out,
                "Pairing:      {} as '{}' (id: {}, state: {state}, paired: {})",
                record.instance_name, record.runner_name, record.runner_id, record.paired_at
            );
        }
        (None, Some(err)) => {
            let _ = writeln!(out, "Pairing:      invalid ({err})");
        }
        (None, None) => {
            let _ = writeln!(out, "Pairing:      unpaired");
        }
    }

    if let Some(snapshot) = &status.daemon.snapshot {
        let link_state = format_link_state(snapshot.state);
        let mut details = vec![format!("state: {link_state}")];
        if let Some(path) = &snapshot.path {
            details.push(format!("path: {path}"));
        }
        if let Some(cap) = snapshot.capacity {
            details.push(format!("capacity: {cap}"));
        }
        if let Some(hb) = &snapshot.last_heartbeat_at {
            details.push(format!("last heartbeat: {hb}"));
        }
        let _ = writeln!(out, "Daemon:       running ({})", details.join(", "));
        if let Some(err) = &snapshot.last_error {
            let _ = writeln!(out, "Last error:   {err}");
        }
    } else {
        let _ = writeln!(out, "Daemon:       stopped");
    }

    let svc_state = if !status.service.supported {
        "unsupported"
    } else if status.service.installed && status.service.running {
        "installed, running"
    } else if status.service.installed {
        "installed, stopped"
    } else {
        "not installed"
    };
    let _ = writeln!(out, "Service:      {svc_state} ({})", status.service.detail);
    if let Some(bin) = &status.service.binary_path {
        let _ = writeln!(out, "Service bin:  {}", bin.display());
    }
    for warning in &status.service.warnings {
        let _ = writeln!(out, "Warning:      {warning}");
    }

    out
}

fn format_link_state(state: LinkState) -> &'static str {
    match state {
        LinkState::Unpaired => "unpaired",
        LinkState::Connecting => "connecting",
        LinkState::Connected => "connected",
        LinkState::Reconnecting => "reconnecting",
        LinkState::UpdateRequired => "update_required",
        LinkState::Error => "error",
    }
}

/// Errors returned while executing `factory-runner unpair`.
#[derive(Debug, Error)]
pub enum CliUnpairError {
    #[error("running daemon failed to unpair: {0}")]
    Daemon(String),
    #[error(transparent)]
    Local(#[from] LinkClientError),
}

/// Outcome of CLI unpair coordination.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliUnpairOutcome {
    pub ok: bool,
    pub daemon_handled: bool,
    pub was_paired: bool,
    pub notified_factory: bool,
}

/// Executes unpair by delegating to a live daemon via [`ControlClient::notify_unpair`] first, and
/// falling back to [`unpair_runner`] directly only when no daemon is running.
pub async fn execute_unpair(
    data_dir: &Path,
    key_store: &KeyStore,
) -> Result<CliUnpairOutcome, CliUnpairError> {
    match ControlClient::notify_unpair(data_dir).await {
        ControlUnpairOutcome::Handled(outcome) => Ok(CliUnpairOutcome {
            ok: true,
            daemon_handled: true,
            was_paired: outcome.was_paired,
            notified_factory: outcome.notified_factory,
        }),
        ControlUnpairOutcome::DaemonError(message) => Err(CliUnpairError::Daemon(message)),
        ControlUnpairOutcome::NotRunning => {
            let outcome = unpair_runner(data_dir, key_store).await?;
            Ok(CliUnpairOutcome {
                ok: true,
                daemon_handled: false,
                was_paired: outcome.was_paired,
                notified_factory: outcome.notified_factory,
            })
        }
    }
}

/// Renders a human-readable summary of a [`ServiceStatus`].
pub fn render_service_status(status: &ServiceStatus) -> String {
    let mut out = String::new();
    let _ = writeln!(
        out,
        "Supported: {}",
        if status.supported { "yes" } else { "no" }
    );
    let _ = writeln!(
        out,
        "Installed: {}",
        if status.installed { "yes" } else { "no" }
    );
    let _ = writeln!(
        out,
        "Running:   {}",
        if status.running { "yes" } else { "no" }
    );
    if let Some(bin) = &status.binary_path {
        let _ = writeln!(out, "Binary:    {}", bin.display());
    }
    let _ = writeln!(out, "Detail:    {}", status.detail);
    for warning in &status.warnings {
        let _ = writeln!(out, "Warning:   {warning}");
    }
    out
}

/// Reads a pairing ticket from `reader` (such as stdin) with a bounded size limit so callers can
/// avoid exposing the single-use ticket secret in process argv or shell history.
pub fn read_ticket_from_reader<R: std::io::Read>(
    reader: &mut R,
) -> Result<zeroize::Zeroizing<String>, String> {
    use std::io::Read as _;

    let cap = crate::ticket::MAX_TICKET_BYTES + 64;
    let mut raw = zeroize::Zeroizing::new(Vec::new());
    reader
        .take((cap + 1) as u64)
        .read_to_end(&mut raw)
        .map_err(|err| format!("could not read pairing ticket from stdin: {err}"))?;
    if raw.len() > cap {
        return Err(format!(
            "pairing ticket exceeds maximum length of {} bytes",
            crate::ticket::MAX_TICKET_BYTES
        ));
    }
    let text = zeroize::Zeroizing::new(
        String::from_utf8(std::mem::take(&mut *raw))
            .map_err(|_| "pairing ticket on stdin is not valid UTF-8".to_owned())?,
    );
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err(
            "no pairing ticket provided; pipe it via --ticket-stdin or pass it as an argument"
                .to_owned(),
        );
    }
    Ok(zeroize::Zeroizing::new(trimmed.to_owned()))
}

#[cfg(test)]
mod tests;
