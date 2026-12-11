//! Per-user OS background service manager (`Windows Scheduled Task`, `macOS LaunchAgent`,
//! `Linux systemd --user`).
//!
//! All three platform modules compile unconditionally so pure manifest/unit renderers and mock
//! [`CommandRunner`] tests run on every OS in CI. Only [`ServiceController::system`] selects the
//! host OS backend with `#[cfg]`.

use std::{
    ffi::{OsStr, OsString},
    fs::{self, OpenOptions},
    io,
    path::{Path, PathBuf},
    process::Command,
    sync::Arc,
    thread,
    time::Duration,
};

use serde::Serialize;
use thiserror::Error;

pub mod linux;
pub mod macos;
pub mod windows;

/// Current state of the per-user OS background service.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceStatus {
    pub supported: bool,
    pub installed: bool,
    pub running: bool,
    pub binary_path: Option<PathBuf>,
    pub detail: String,
    pub warnings: Vec<String>,
}

/// Outcome of [`ServiceController::install`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallResult {
    pub status: ServiceStatus,
    pub warnings: Vec<String>,
}

/// Captured output from an external OS service management command.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandOutput {
    pub status_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

impl CommandOutput {
    pub fn success(&self) -> bool {
        self.status_code == Some(0)
    }
}

/// Seam for running external service management tools (`schtasks`, `launchctl`, `systemctl`,
/// `loginctl`) so unit tests never mutate the host OS.
pub trait CommandRunner: Send + Sync {
    fn run(&self, program: &str, args: &[&str]) -> io::Result<CommandOutput>;
}

/// Real [`CommandRunner`] backed by [`std::process::Command`].
#[derive(Debug, Default, Clone, Copy)]
pub struct SystemCommandRunner;

impl CommandRunner for SystemCommandRunner {
    fn run(&self, program: &str, args: &[&str]) -> io::Result<CommandOutput> {
        let mut command = Command::new(program);
        command.args(args);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        let output = command.output()?;
        Ok(CommandOutput {
            status_code: output.status.code(),
            stdout: decode_process_bytes(&output.stdout),
            stderr: decode_process_bytes(&output.stderr),
        })
    }
}

fn decode_process_bytes(bytes: &[u8]) -> String {
    if let Some(rest) = bytes.strip_prefix(&[0xFF, 0xFE]) {
        let (pairs, remainder) = rest.as_chunks::<2>();
        if remainder.is_empty() {
            let units: Vec<u16> = pairs.iter().map(|pair| u16::from_le_bytes(*pair)).collect();
            return String::from_utf16_lossy(&units);
        }
    }
    String::from_utf8_lossy(bytes).into_owned()
}

/// Errors produced by per-user OS service operations.
#[derive(Debug, Error)]
pub enum ServiceError {
    #[error("{0}")]
    Unsupported(String),
    #[error("could not resolve current executable path: {0}")]
    CurrentExe(#[source] io::Error),
    #[error("could not resolve per-user directory for {0}")]
    MissingDirectory(&'static str),
    #[error(
        "failed to stage binary from {} to {}: {source}",
        .source_path.display(),
        .dest_path.display()
    )]
    StageBinary {
        source_path: PathBuf,
        dest_path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("failed to write service definition {}: {source}", .path.display())]
    WriteDefinition {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("failed to remove service definition {}: {source}", .path.display())]
    RemoveDefinition {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("command `{program}` failed: {message}")]
    CommandFailed { program: String, message: String },
    #[error("could not run `{program}`: {source}")]
    CommandIo {
        program: String,
        #[source]
        source: io::Error,
    },
    #[error("{0}")]
    InvalidPath(String),
    #[error(
        "a foreground `factory-runner run` daemon is already running for {}; stop it before installing the background service",
        .data_dir.display()
    )]
    ForegroundDaemonRunning { data_dir: PathBuf },
}

/// Resolves the concrete absolute data directory to persist in installed OS service definitions,
/// even when `FACTORY_RUNNER_HOME` is unset (so shell-scoped `XDG_DATA_HOME` or platform defaults
/// cannot drift between install time and background service startup).
pub(crate) fn configured_data_dir_override() -> Result<Option<PathBuf>, ServiceError> {
    let resolved =
        crate::paths::data_dir().map_err(|err| ServiceError::InvalidPath(err.to_string()))?;
    validate_service_path(&resolved)?;
    Ok(Some(resolved))
}

/// Platform-specific per-user background service lifecycle operations.
pub trait ServiceManager: Send + Sync {
    fn install(&self, in_place: bool) -> Result<InstallResult, ServiceError>;
    fn uninstall(&self) -> Result<ServiceStatus, ServiceError>;
    fn start(&self) -> Result<ServiceStatus, ServiceError>;
    fn stop(&self) -> Result<ServiceStatus, ServiceError>;
    fn restart(&self) -> Result<ServiceStatus, ServiceError>;
    fn status(&self) -> Result<ServiceStatus, ServiceError>;

    /// Returns the data directory configured in the currently installed service definition, when
    /// one can be determined. Used to distinguish a live upgrade of the same data directory from
    /// an unrelated foreground daemon holding `runner.lock` for a different directory.
    fn installed_data_dir(&self) -> Option<PathBuf> {
        None
    }
}

/// High-level handle for controlling the per-user OS background service.
#[derive(Clone)]
pub struct ServiceController {
    manager: Arc<dyn ServiceManager>,
    data_dir: Option<PathBuf>,
}

impl ServiceController {
    /// Builds a controller backed by the current host operating system's per-user service manager.
    pub fn system() -> Self {
        let data_dir = crate::paths::data_dir().ok();
        #[cfg(windows)]
        let manager: Arc<dyn ServiceManager> = Arc::new(windows::WindowsServiceManager::system());
        #[cfg(target_os = "macos")]
        let manager: Arc<dyn ServiceManager> = Arc::new(macos::MacOsServiceManager::system());
        #[cfg(target_os = "linux")]
        let manager: Arc<dyn ServiceManager> = Arc::new(linux::LinuxServiceManager::system());
        #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
        let manager: Arc<dyn ServiceManager> = Arc::new(UnsupportedServiceManager);

        Self { manager, data_dir }
    }

    /// Builds a controller backed by a custom [`ServiceManager`] (used in tests).
    pub fn new(manager: impl ServiceManager + 'static) -> Self {
        Self {
            manager: Arc::new(manager),
            data_dir: None,
        }
    }

    /// Builds a controller backed by a custom [`ServiceManager`] and explicit data directory for
    /// foreground-daemon lock detection during [`Self::install`].
    pub fn with_data_dir(manager: impl ServiceManager + 'static, data_dir: PathBuf) -> Self {
        Self {
            manager: Arc::new(manager),
            data_dir: Some(data_dir),
        }
    }

    pub fn install(&self, in_place: bool) -> Result<InstallResult, ServiceError> {
        if let Some(data_dir) = &self.data_dir {
            let service_owns_data_dir = self
                .manager
                .status()
                .map(|status| status.running)
                .unwrap_or(false)
                && self
                    .manager
                    .installed_data_dir()
                    .is_some_and(|svc_dir| paths_match(&svc_dir, data_dir));
            if !service_owns_data_dir
                && matches!(
                    crate::daemon::acquire_daemon_lock(data_dir),
                    Err(crate::daemon::DaemonError::AlreadyRunning)
                )
            {
                return Err(ServiceError::ForegroundDaemonRunning {
                    data_dir: data_dir.clone(),
                });
            }
        }
        self.manager.install(in_place)
    }

    pub fn uninstall(&self) -> Result<ServiceStatus, ServiceError> {
        self.manager.uninstall()
    }

    pub fn start(&self) -> Result<ServiceStatus, ServiceError> {
        self.manager.start()
    }

    pub fn stop(&self) -> Result<ServiceStatus, ServiceError> {
        self.manager.stop()
    }

    pub fn restart(&self) -> Result<ServiceStatus, ServiceError> {
        self.manager.restart()
    }

    pub fn status(&self) -> Result<ServiceStatus, ServiceError> {
        self.manager.status()
    }
}

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
struct UnsupportedServiceManager;

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
impl ServiceManager for UnsupportedServiceManager {
    fn install(&self, _in_place: bool) -> Result<InstallResult, ServiceError> {
        Err(ServiceError::Unsupported(
            "background service installation is not supported on this operating system; run `factory-runner run` directly".to_owned(),
        ))
    }

    fn uninstall(&self) -> Result<ServiceStatus, ServiceError> {
        Err(ServiceError::Unsupported(
            "background service management is not supported on this operating system".to_owned(),
        ))
    }

    fn start(&self) -> Result<ServiceStatus, ServiceError> {
        Err(ServiceError::Unsupported(
            "background service management is not supported on this operating system; run `factory-runner run` directly".to_owned(),
        ))
    }

    fn stop(&self) -> Result<ServiceStatus, ServiceError> {
        Err(ServiceError::Unsupported(
            "background service management is not supported on this operating system".to_owned(),
        ))
    }

    fn restart(&self) -> Result<ServiceStatus, ServiceError> {
        Err(ServiceError::Unsupported(
            "background service management is not supported on this operating system".to_owned(),
        ))
    }

    fn status(&self) -> Result<ServiceStatus, ServiceError> {
        Ok(ServiceStatus {
            supported: false,
            installed: false,
            running: false,
            binary_path: None,
            detail: "unsupported operating system; run `factory-runner run` directly".to_owned(),
            warnings: Vec::new(),
        })
    }
}

fn paths_match(a: &Path, b: &Path) -> bool {
    let ca = fs::canonicalize(a).unwrap_or_else(|_| a.to_path_buf());
    let cb = fs::canonicalize(b).unwrap_or_else(|_| b.to_path_buf());
    ca == cb
}

/// Copies `source` to `dest` via a same-directory temporary file, `sync_all`, and atomic `rename`.
///
/// Compares canonicalized paths first and returns `Ok(false)` without touching the file when
/// `source` and `dest` already refer to the same file (avoiding self-overwrite and Windows
/// executable locking errors). Returns `Ok(true)` when a copy/replacement was performed.
pub fn stage_binary(source: &Path, dest: &Path) -> Result<bool, ServiceError> {
    stage_binary_with_retry(source, dest, 1, Duration::ZERO)
}

/// Like [`stage_binary`], retrying the final atomic rename when it transiently fails with
/// `PermissionDenied` (or Windows sharing/lock violations while a just-stopped executable exits).
pub(crate) fn stage_binary_with_retry(
    source: &Path,
    dest: &Path,
    max_attempts: usize,
    retry_delay: Duration,
) -> Result<bool, ServiceError> {
    stage_binary_with_rename(source, dest, max_attempts, retry_delay, |from, to| {
        fs::rename(from, to)
    })
}

pub(crate) fn stage_binary_with_rename<R>(
    source: &Path,
    dest: &Path,
    max_attempts: usize,
    retry_delay: Duration,
    mut rename_fn: R,
) -> Result<bool, ServiceError>
where
    R: FnMut(&Path, &Path) -> io::Result<()>,
{
    let map_err = |error: io::Error| ServiceError::StageBinary {
        source_path: source.to_path_buf(),
        dest_path: dest.to_path_buf(),
        source: error,
    };

    let canonical_source = fs::canonicalize(source).map_err(map_err)?;
    if let Ok(canonical_dest) = fs::canonicalize(dest)
        && canonical_source == canonical_dest
    {
        return Ok(false);
    }

    let file_name = dest
        .file_name()
        .ok_or_else(|| map_err(io::Error::new(io::ErrorKind::InvalidInput, "no file name")))?;
    let parent = match dest.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => {
            create_private_install_dir(parent).map_err(map_err)?;
            ensure_install_dir_not_group_or_world_writable(parent)?;
            parent
        }
        _ => Path::new("."),
    };

    let temp_path = unique_temp_path(parent, file_name).map_err(map_err)?;
    let mut src_file = fs::File::open(&canonical_source).map_err(map_err)?;
    let mut tmp_options = OpenOptions::new();
    tmp_options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut tmp_options, 0o600);
    let mut tmp_file = tmp_options.open(&temp_path).map_err(map_err)?;
    let mut guard = TempFileGuard::new(&temp_path);

    io::copy(&mut src_file, &mut tmp_file).map_err(map_err)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        tmp_file
            .set_permissions(fs::Permissions::from_mode(0o755))
            .map_err(map_err)?;
    }
    tmp_file.sync_all().map_err(map_err)?;
    // Close the handle before renaming; Windows cannot rename an open file.
    drop(tmp_file);

    retry_on_permission_denied(max_attempts, retry_delay, || rename_fn(&temp_path, dest))
        .map_err(map_err)?;
    guard.disarm();
    crate::atomic::sync_parent_dir(parent).map_err(map_err)?;
    Ok(true)
}

fn create_private_install_dir(dir: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(dir)
}

#[cfg(unix)]
fn ensure_install_dir_not_group_or_world_writable(dir: &Path) -> Result<(), ServiceError> {
    use std::os::unix::fs::PermissionsExt;
    let mode = fs::metadata(dir)
        .map_err(|source| {
            ServiceError::InvalidPath(format!(
                "could not inspect install directory {}: {source}",
                dir.display()
            ))
        })?
        .permissions()
        .mode();
    if mode & 0o022 != 0 {
        return Err(ServiceError::InvalidPath(format!(
            "install directory {} has mode {:04o} (group- or world-writable); use an owner-only directory (0700/0755)",
            dir.display(),
            mode & 0o777
        )));
    }
    Ok(())
}

#[cfg(not(unix))]
fn ensure_install_dir_not_group_or_world_writable(_dir: &Path) -> Result<(), ServiceError> {
    Ok(())
}

fn is_transient_lock_error(error: &io::Error) -> bool {
    if error.kind() == io::ErrorKind::PermissionDenied {
        return true;
    }
    #[cfg(windows)]
    {
        // ERROR_SHARING_VIOLATION (32) / ERROR_LOCK_VIOLATION (33)
        if matches!(error.raw_os_error(), Some(32 | 33)) {
            return true;
        }
    }
    false
}

fn retry_on_permission_denied<F>(
    max_attempts: usize,
    retry_delay: Duration,
    mut operation: F,
) -> io::Result<()>
where
    F: FnMut() -> io::Result<()>,
{
    let attempts = max_attempts.max(1);
    for attempt in 0..attempts {
        match operation() {
            Ok(()) => return Ok(()),
            Err(error) if is_transient_lock_error(&error) && attempt + 1 < attempts => {
                if !retry_delay.is_zero() {
                    thread::sleep(retry_delay);
                }
            }
            Err(error) => return Err(error),
        }
    }
    unreachable!("attempts >= 1 always returns in loop")
}

pub(crate) fn unique_temp_path(dir: &Path, file_name: &OsStr) -> io::Result<PathBuf> {
    let mut random = [0u8; 16];
    getrandom::fill(&mut random).map_err(|error| io::Error::other(error.to_string()))?;
    let mut temp_name = OsString::from(".");
    temp_name.push(file_name);
    temp_name.push(".");
    temp_name.push(hex::encode(random));
    temp_name.push(".tmp");
    Ok(dir.join(temp_name))
}

pub(crate) struct TempFileGuard {
    path: PathBuf,
    disarmed: bool,
}

impl TempFileGuard {
    pub(crate) fn new(path: &Path) -> Self {
        Self {
            path: path.to_path_buf(),
            disarmed: false,
        }
    }

    pub(crate) fn disarm(&mut self) {
        self.disarmed = true;
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if !self.disarmed {
            let _ = fs::remove_file(&self.path);
        }
    }
}

pub(crate) fn validate_service_path(path: &Path) -> Result<&str, ServiceError> {
    let text = path.to_str().ok_or_else(|| {
        ServiceError::InvalidPath(format!("path is not valid UTF-8: {}", path.display()))
    })?;
    if text.is_empty() || text.chars().any(|ch| matches!(ch, '\0' | '\r' | '\n')) {
        return Err(ServiceError::InvalidPath(format!(
            "path is empty or contains unsupported control characters: {}",
            path.display()
        )));
    }
    Ok(text)
}

pub(crate) fn xml_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            other => out.push(other),
        }
    }
    out
}

pub(crate) fn xml_unescape(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        rest = &rest[amp..];
        if let Some(after) = rest.strip_prefix("&amp;") {
            out.push('&');
            rest = after;
        } else if let Some(after) = rest.strip_prefix("&lt;") {
            out.push('<');
            rest = after;
        } else if let Some(after) = rest.strip_prefix("&gt;") {
            out.push('>');
            rest = after;
        } else if let Some(after) = rest.strip_prefix("&quot;") {
            out.push('"');
            rest = after;
        } else if let Some(after) = rest.strip_prefix("&apos;") {
            out.push('\'');
            rest = after;
        } else {
            out.push('&');
            rest = &rest[1..];
        }
    }
    out.push_str(rest);
    out
}

pub(crate) fn command_error_message(output: &CommandOutput) -> String {
    let stderr = output.stderr.trim();
    if !stderr.is_empty() {
        return stderr.to_owned();
    }
    let stdout = output.stdout.trim();
    if !stdout.is_empty() {
        return stdout.to_owned();
    }
    match output.status_code {
        Some(code) => format!("exited with status {code}"),
        None => "terminated by signal".to_owned(),
    }
}

#[cfg(test)]
mod tests;
