//! Linux per-user background service managed via `systemd --user` and `loginctl`.

use std::{
    env, fs, io,
    path::{Path, PathBuf},
    sync::Arc,
};

use directories::BaseDirs;

use crate::atomic;

use super::{
    CommandOutput, CommandRunner, InstallResult, ServiceError, ServiceManager, ServiceStatus,
    SystemCommandRunner, command_error_message, stage_binary, validate_service_path,
};

/// Systemd user unit file name.
pub const UNIT_NAME: &str = "factory-runner.service";

/// Renders the per-user systemd unit file for `factory-runner`.
pub fn render_systemd_unit(binary_path: &Path) -> String {
    render_systemd_unit_with_data_dir(binary_path, None)
}

/// Renders the per-user systemd unit file, optionally pinning `FACTORY_RUNNER_HOME` when an
/// explicit custom data directory is configured.
pub fn render_systemd_unit_with_data_dir(binary_path: &Path, data_dir: Option<&Path>) -> String {
    let exec_bin = escape_systemd_exec_arg(&binary_path.to_string_lossy());
    let env_line = match data_dir {
        Some(dir) => {
            let escaped = escape_systemd_env_value(&dir.to_string_lossy());
            format!("Environment=\"FACTORY_RUNNER_HOME={escaped}\"\n")
        }
        None => String::new(),
    };
    format!(
        "[Unit]\n\
         Description=Software Factory BYOC Runner\n\
         After=network-online.target\n\
         Wants=network-online.target\n\
         \n\
         [Service]\n\
         Type=simple\n\
         {env_line}\
         ExecStart={exec_bin} run\n\
         Restart=on-failure\n\
         RestartSec=5\n\
         \n\
         [Install]\n\
         WantedBy=default.target\n"
    )
}

fn escape_systemd_env_value(raw: &str) -> String {
    let mut escaped = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '%' => escaped.push_str("%%"),
            '\\' => escaped.push_str("\\\\"),
            '"' => escaped.push_str("\\\""),
            '\r' | '\n' | '\0' => {}
            other => escaped.push(other),
        }
    }
    escaped
}

fn escape_systemd_exec_arg(raw: &str) -> String {
    let needs_quotes = raw.is_empty()
        || raw
            .chars()
            .any(|ch| ch.is_whitespace() || matches!(ch, '"' | '\'' | '\\' | ';' | '$'));

    let mut escaped = String::with_capacity(raw.len() + 4);
    if needs_quotes {
        escaped.push('"');
    }
    for ch in raw.chars() {
        match ch {
            '%' => escaped.push_str("%%"),
            '$' => escaped.push_str("$$"),
            '\\' if needs_quotes => escaped.push_str("\\\\"),
            '"' if needs_quotes => escaped.push_str("\\\""),
            '\r' | '\n' | '\0' => {}
            other => escaped.push(other),
        }
    }
    if needs_quotes {
        escaped.push('"');
    }
    escaped
}

/// Per-user Linux `systemd --user` service manager.
pub struct LinuxServiceManager {
    runner: Arc<dyn CommandRunner>,
    bin_path: Option<PathBuf>,
    unit_path: Option<PathBuf>,
    current_exe: Option<PathBuf>,
    username: Option<String>,
    data_dir_override: Option<Option<PathBuf>>,
}

impl LinuxServiceManager {
    pub fn system() -> Self {
        Self {
            runner: Arc::new(SystemCommandRunner),
            bin_path: None,
            unit_path: None,
            current_exe: None,
            username: None,
            data_dir_override: None,
        }
    }

    pub fn with_config(
        runner: Arc<dyn CommandRunner>,
        bin_path: PathBuf,
        unit_path: PathBuf,
        current_exe: PathBuf,
        username: String,
    ) -> Self {
        Self {
            runner,
            bin_path: Some(bin_path),
            unit_path: Some(unit_path),
            current_exe: Some(current_exe),
            username: Some(username),
            data_dir_override: Some(None),
        }
    }

    pub fn with_data_dir_override(mut self, data_dir: Option<PathBuf>) -> Self {
        self.data_dir_override = Some(data_dir);
        self
    }

    fn resolve_data_dir_override(&self) -> Result<Option<PathBuf>, ServiceError> {
        match &self.data_dir_override {
            Some(explicit) => Ok(explicit.clone()),
            None => super::configured_data_dir_override(),
        }
    }

    fn resolve_paths(&self) -> Result<(PathBuf, PathBuf), ServiceError> {
        if let (Some(bin), Some(unit)) = (&self.bin_path, &self.unit_path) {
            return Ok((bin.clone(), unit.clone()));
        }
        let base_dirs = BaseDirs::new().ok_or(ServiceError::MissingDirectory("HOME"))?;
        let bin = self.bin_path.clone().unwrap_or_else(|| {
            base_dirs
                .home_dir()
                .join(".local")
                .join("bin")
                .join("factory-runner")
        });
        let unit = self.unit_path.clone().unwrap_or_else(|| {
            base_dirs
                .config_dir()
                .join("systemd")
                .join("user")
                .join(UNIT_NAME)
        });
        Ok((bin, unit))
    }

    fn resolve_current_exe(&self) -> Result<PathBuf, ServiceError> {
        if let Some(path) = &self.current_exe {
            return Ok(path.clone());
        }
        env::current_exe().map_err(ServiceError::CurrentExe)
    }

    fn resolve_username(&self) -> String {
        if let Some(username) = &self.username {
            return username.clone();
        }
        env::var("USER")
            .or_else(|_| env::var("LOGNAME"))
            .unwrap_or_default()
    }

    fn run_systemctl(&self, args: &[&str]) -> Result<CommandOutput, ServiceError> {
        match self.runner.run("systemctl", args) {
            Ok(output) => Ok(output),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Err(ServiceError::Unsupported(
                "systemd --user is not available on this host (`systemctl` was not found); run `factory-runner run` directly or supervise it with your init system".to_owned(),
            )),
            Err(source) => Err(ServiceError::CommandIo {
                program: "systemctl".to_owned(),
                source,
            }),
        }
    }

    fn require_systemctl(&self, args: &[&str]) -> Result<CommandOutput, ServiceError> {
        let output = self.run_systemctl(args)?;
        if output.success() {
            return Ok(output);
        }
        if is_systemd_user_unavailable(&output) {
            return Err(ServiceError::Unsupported(format!(
                "systemd --user is unavailable ({}); run `factory-runner run` directly or supervise it with your service manager",
                command_error_message(&output)
            )));
        }
        Err(ServiceError::CommandFailed {
            program: "systemctl".to_owned(),
            message: command_error_message(&output),
        })
    }

    fn ensure_systemd_user_available(&self) -> Result<(), ServiceError> {
        self.require_systemctl(&["--user", "show-environment"])?;
        Ok(())
    }

    fn check_and_enable_linger(&self) -> Vec<String> {
        let user = self.resolve_username();
        if user.trim().is_empty() {
            return vec![
                "could not determine the current username to check systemd user lingering; on headless servers ask an administrator to run `sudo loginctl enable-linger $USER` or supervise `factory-runner run` directly".to_owned(),
            ];
        }

        let show = match self
            .runner
            .run("loginctl", &["show-user", &user, "-p", "Linger"])
        {
            Ok(output) => output,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Vec::new(),
            Err(error) => {
                return vec![format!(
                    "could not check systemd user lingering via `loginctl` ({error}); on headless servers ask an administrator to run `sudo loginctl enable-linger {user}` or supervise `factory-runner run` directly"
                )];
            }
        };

        if show.success() && has_linger_enabled(&show.stdout) {
            return Vec::new();
        }

        // Linger is disabled (or could not be confirmed); try enabling once and disclose the
        // persistent account-wide change when it succeeds.
        match self.runner.run("loginctl", &["enable-linger", &user]) {
            Ok(enable) if enable.success() => vec![format!(
                "enabled account-wide systemd user lingering for {user} via `loginctl enable-linger {user}` so user services survive logout and start at boot; this setting persists after `factory-runner service uninstall` (disable with `loginctl disable-linger {user}`)."
            )],
            Ok(enable) => vec![format!(
                "systemd user lingering is disabled for {user} (automatic enable failed: {}). On headless servers the service runs only while a login session is active; ask an administrator to run `sudo loginctl enable-linger {user}` or supervise `factory-runner run` directly.",
                command_error_message(&enable)
            )],
            Err(error) => vec![format!(
                "systemd user lingering is disabled for {user} (could not run `loginctl enable-linger`: {error}). On headless servers the service runs only while a login session is active; ask an administrator to run `sudo loginctl enable-linger {user}` or supervise `factory-runner run` directly."
            )],
        }
    }
}

impl ServiceManager for LinuxServiceManager {
    fn install(&self, in_place: bool) -> Result<InstallResult, ServiceError> {
        self.ensure_systemd_user_available()?;

        let current_exe = self.resolve_current_exe()?;
        let (stable_bin, unit_path) = self.resolve_paths()?;
        let data_dir_override = self.resolve_data_dir_override()?;
        if let Some(dir) = &data_dir_override {
            validate_service_path(dir)?;
        }
        let planned_bin = if in_place { &current_exe } else { &stable_bin };
        validate_service_path(planned_bin)?;
        validate_service_path(&unit_path)?;

        if unit_path.is_file() {
            let stop_out = self.run_systemctl(&["--user", "stop", UNIT_NAME])?;
            if !stop_out.success() {
                let current = self.status()?;
                if current.running {
                    return Err(ServiceError::CommandFailed {
                        program: "systemctl".to_owned(),
                        message: command_error_message(&stop_out),
                    });
                }
            }
        }

        let target_bin = if in_place {
            current_exe
        } else {
            stage_binary(&current_exe, &stable_bin)?;
            stable_bin
        };

        let unit = render_systemd_unit_with_data_dir(&target_bin, data_dir_override.as_deref());
        atomic::write_atomic(&unit_path, unit.as_bytes()).map_err(|source| {
            ServiceError::WriteDefinition {
                path: unit_path.clone(),
                source,
            }
        })?;

        self.require_systemctl(&["--user", "daemon-reload"])?;
        self.require_systemctl(&["--user", "enable", "--now", UNIT_NAME])?;

        let warnings = self.check_and_enable_linger();
        let mut status = self.status()?;
        status.warnings = warnings.clone();
        Ok(InstallResult { status, warnings })
    }

    fn uninstall(&self) -> Result<ServiceStatus, ServiceError> {
        self.ensure_systemd_user_available()?;
        let (_, unit_path) = self.resolve_paths()?;

        let output = self.run_systemctl(&["--user", "disable", "--now", UNIT_NAME])?;
        if !output.success() {
            let status = self.status()?;
            if status.running {
                return Err(ServiceError::CommandFailed {
                    program: "systemctl".to_owned(),
                    message: command_error_message(&output),
                });
            }
        }
        match fs::remove_file(&unit_path) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(source) => {
                return Err(ServiceError::RemoveDefinition {
                    path: unit_path,
                    source,
                });
            }
        }
        let _ = self.run_systemctl(&["--user", "daemon-reload"]);

        Ok(ServiceStatus {
            supported: true,
            installed: false,
            running: false,
            binary_path: None,
            detail: "uninstalled".to_owned(),
            warnings: Vec::new(),
        })
    }

    fn start(&self) -> Result<ServiceStatus, ServiceError> {
        self.require_systemctl(&["--user", "start", UNIT_NAME])?;
        self.status()
    }

    fn stop(&self) -> Result<ServiceStatus, ServiceError> {
        self.require_systemctl(&["--user", "stop", UNIT_NAME])?;
        self.status()
    }

    fn restart(&self) -> Result<ServiceStatus, ServiceError> {
        self.require_systemctl(&["--user", "restart", UNIT_NAME])?;
        self.status()
    }

    fn status(&self) -> Result<ServiceStatus, ServiceError> {
        let (_, unit_path) = self.resolve_paths()?;
        let installed = unit_path.is_file();
        let binary_path = if installed {
            read_unit_binary_path(&unit_path)
        } else {
            None
        };

        let output = match self.run_systemctl(&["--user", "is-active", UNIT_NAME]) {
            Ok(output) => output,
            Err(ServiceError::Unsupported(detail)) => {
                return Ok(ServiceStatus {
                    supported: false,
                    installed,
                    running: false,
                    binary_path,
                    detail,
                    warnings: Vec::new(),
                });
            }
            Err(error) => return Err(error),
        };

        if !output.success() && is_systemd_user_unavailable(&output) {
            return Ok(ServiceStatus {
                supported: false,
                installed,
                running: false,
                binary_path,
                detail: format!(
                    "systemd --user is unavailable ({}); run `factory-runner run` directly",
                    command_error_message(&output)
                ),
                warnings: Vec::new(),
            });
        }

        let state = output.stdout.trim();
        let running = output.success() && state == "active";
        let detail = if !installed {
            "not installed".to_owned()
        } else if !state.is_empty() {
            state.to_owned()
        } else if running {
            "active".to_owned()
        } else {
            "inactive".to_owned()
        };

        Ok(ServiceStatus {
            supported: true,
            installed,
            running,
            binary_path,
            detail,
            warnings: Vec::new(),
        })
    }

    fn installed_data_dir(&self) -> Option<PathBuf> {
        let (_, unit_path) = self.resolve_paths().ok()?;
        read_unit_data_dir(&unit_path)
    }
}

fn read_unit_data_dir(unit_path: &Path) -> Option<PathBuf> {
    let text = fs::read_to_string(unit_path).ok()?;
    for line in text.lines() {
        let trimmed = line.trim();
        let Some(rest) = trimmed.strip_prefix("Environment=") else {
            continue;
        };
        let inner = rest
            .strip_prefix('"')
            .and_then(|s| s.strip_suffix('"'))
            .unwrap_or(rest);
        let Some(raw_val) = inner.strip_prefix("FACTORY_RUNNER_HOME=") else {
            continue;
        };
        let mut out = String::with_capacity(raw_val.len());
        let mut chars = raw_val.chars().peekable();
        while let Some(ch) = chars.next() {
            match ch {
                '%' if chars.peek() == Some(&'%') => {
                    chars.next();
                    out.push('%');
                }
                '\\' => {
                    if let Some(next) = chars.next() {
                        out.push(next);
                    }
                }
                other => out.push(other),
            }
        }
        if !out.is_empty() {
            return Some(PathBuf::from(out));
        }
    }
    None
}

fn has_linger_enabled(stdout: &str) -> bool {
    stdout
        .lines()
        .any(|line| line.trim().eq_ignore_ascii_case("linger=yes"))
}

fn is_systemd_user_unavailable(output: &CommandOutput) -> bool {
    let combined = format!("{} {}", output.stderr, output.stdout).to_ascii_lowercase();
    combined.contains("failed to connect to bus")
        || combined.contains("failed to connect to user scope bus")
        || combined.contains("cannot connect to bus")
        || combined.contains("not been booted with systemd")
        || combined.contains("no medium found")
        || combined.contains("dbus_session_bus_address")
        || combined.contains("xdg_runtime_dir")
        || combined.contains("transport endpoint is not connected")
}

fn read_unit_binary_path(unit_path: &Path) -> Option<PathBuf> {
    let text = fs::read_to_string(unit_path).ok()?;
    let line = text
        .lines()
        .find_map(|line| line.trim().strip_prefix("ExecStart="))?;
    parse_systemd_exec_first_arg(line.trim()).map(PathBuf::from)
}

fn parse_systemd_exec_first_arg(exec_start: &str) -> Option<String> {
    if exec_start.is_empty() {
        return None;
    }
    let mut chars = exec_start.chars().peekable();
    let mut raw = String::new();
    if chars.peek() == Some(&'"') {
        chars.next();
        while let Some(ch) = chars.next() {
            match ch {
                '\\' => {
                    if let Some(escaped) = chars.next() {
                        raw.push(escaped);
                    }
                }
                '"' => break,
                other => raw.push(other),
            }
        }
    } else {
        for ch in chars {
            if ch.is_whitespace() {
                break;
            }
            raw.push(ch);
        }
    }
    let unescaped = raw.replace("%%", "%").replace("$$", "$");
    (!unescaped.is_empty()).then_some(unescaped)
}
