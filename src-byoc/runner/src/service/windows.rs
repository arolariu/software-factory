//! Windows per-user background service managed via Task Scheduler (`schtasks`).

use std::{
    env,
    ffi::OsStr,
    path::{Path, PathBuf},
    sync::Arc,
    thread,
    time::Duration,
};

use directories::BaseDirs;
use serde::Deserialize;

use crate::atomic;

use super::{
    CommandOutput, CommandRunner, InstallResult, ServiceError, ServiceManager, ServiceStatus,
    SystemCommandRunner, TempFileGuard, command_error_message, stage_binary_with_retry,
    unique_temp_path, validate_service_path, xml_escape,
};

/// Prefix for per-user Scheduled Task names (suffixed with the current user's Windows SID).
pub const TASK_NAME_PREFIX: &str = "SoftwareFactoryRunner";
const RUNNER_BIN: &str = "factory-runner.exe";
const SILENT_LAUNCHER_BIN: &str = "factory-runnerw.exe";
const DEFAULT_STOP_POLL_ATTEMPTS: usize = 20;
const DEFAULT_STOP_POLL_INTERVAL: Duration = Duration::from_millis(100);
const DEFAULT_STAGE_RETRY_ATTEMPTS: usize = 10;
const DEFAULT_STAGE_RETRY_INTERVAL: Duration = Duration::from_millis(100);

/// Derives a per-user Scheduled Task name scoped to the Windows account's stable SID so multiple
/// Windows users on the same machine never collide in Task Scheduler's root namespace.
pub fn task_name_for_sid(sid: &str) -> String {
    let sanitized: String = sid
        .trim()
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || *ch == '-')
        .collect();
    if sanitized.is_empty() {
        TASK_NAME_PREFIX.to_owned()
    } else {
        format!("{TASK_NAME_PREFIX}-{sanitized}")
    }
}

fn parse_whoami_sid(stdout: &str) -> Option<String> {
    let line = stdout.lines().find(|line| !line.trim().is_empty())?.trim();
    let fields = parse_csv_line(line);
    let sid = fields.get(1)?.trim();
    if sid.starts_with("S-1-")
        && sid
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-')
    {
        Some(sid.to_owned())
    } else {
        None
    }
}

/// Renders a Windows Task Scheduler 1.2 XML definition for `SoftwareFactoryRunner`.
///
/// Triggers on user logon and session unlock, runs hidden with no execution time limit, permits
/// running on battery, restarts on failure, and invokes `launcher_path` with `run`.
pub fn render_task_xml(launcher_path: &Path, user_id: &str) -> String {
    render_task_xml_with_data_dir(launcher_path, user_id, None)
}

/// Renders a Windows Task Scheduler 1.2 XML definition, optionally passing `--data-dir <path>`
/// to `run` so a custom `FACTORY_RUNNER_HOME` persists across Scheduled Task launches.
pub fn render_task_xml_with_data_dir(
    launcher_path: &Path,
    user_id: &str,
    data_dir: Option<&Path>,
) -> String {
    let escaped_command = format_command(launcher_path);
    let escaped_arguments = match data_dir {
        Some(dir) => format!("run --data-dir {}", format_command(dir)),
        None => "run".to_owned(),
    };
    let trimmed_user = user_id.trim();
    let user_element = if trimmed_user.is_empty() {
        String::new()
    } else {
        format!("\n      <UserId>{}</UserId>", xml_escape(trimmed_user))
    };

    format!(
        r#"<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Software Factory BYOC Runner</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>{user_element}
    </LogonTrigger>
    <SessionStateChangeTrigger>
      <Enabled>true</Enabled>{user_element}
      <StateChange>SessionUnlock</StateChange>
    </SessionStateChangeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">{user_element}
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>true</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>3</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>{escaped_command}</Command>
      <Arguments>{escaped_arguments}</Arguments>
    </Exec>
  </Actions>
</Task>
"#
    )
}

/// Encodes a Task Scheduler XML document as UTF-16LE with a leading BOM (`0xFF 0xFE`), matching
/// `encoding="UTF-16"` so `schtasks /Create /XML` imports it without MSXML encoding-switch errors.
pub fn encode_task_xml_utf16le(xml: &str) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(2 + xml.len() * 2);
    bytes.extend_from_slice(&[0xFF, 0xFE]);
    for unit in xml.encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    bytes
}

#[derive(Debug, Deserialize)]
struct ScheduledTaskQuery {
    exists: bool,
    #[serde(default)]
    state: Option<u32>,
    #[serde(default)]
    execute: Option<String>,
    #[serde(default)]
    arguments: Option<String>,
}

const TASK_STATE_DISABLED: u32 = 1;
const TASK_STATE_QUEUED: u32 = 2;
const TASK_STATE_READY: u32 = 3;
const TASK_STATE_RUNNING: u32 = 4;

fn task_state_label(state: Option<u32>) -> &'static str {
    match state {
        Some(TASK_STATE_DISABLED) => "disabled",
        Some(TASK_STATE_QUEUED) => "queued",
        Some(TASK_STATE_READY) => "ready",
        Some(TASK_STATE_RUNNING) => "running",
        _ => "installed",
    }
}

/// Builds a locale-independent Windows PowerShell script that queries `MSFT_ScheduledTask` for
/// `task_name` and emits structured JSON (`{"exists":false}` or
/// `{"exists":true,"state":<int>,"execute":"..."}`).
pub fn render_query_script(task_name: &str) -> String {
    format!(
        "try {{ \
           $t = Get-ScheduledTask -TaskPath '\\' -TaskName '{task_name}' -ErrorAction Stop; \
           @{{ exists = $true; state = [int]$t.State; execute = if ($t.Actions.Count -gt 0) {{ $t.Actions[0].Execute }} else {{ $null }}; arguments = if ($t.Actions.Count -gt 0) {{ $t.Actions[0].Arguments }} else {{ $null }} }} | ConvertTo-Json -Compress \
         }} catch {{ \
           if ($_.CategoryInfo.Category -eq [System.Management.Automation.ErrorCategory]::ObjectNotFound -or $_.FullyQualifiedErrorId -like 'CmdletizationQuery_NotFound*') {{ \
             @{{ exists = $false }} | ConvertTo-Json -Compress \
           }} else {{ throw }} \
         }}"
    )
}

fn parse_data_dir_from_arguments(arguments: &str) -> Option<PathBuf> {
    let idx = arguments.find("--data-dir")?;
    let rest = arguments[idx + "--data-dir".len()..].trim_start();
    if let Some(quoted) = rest.strip_prefix('"') {
        let end = quoted.find('"')?;
        let path = &quoted[..end];
        (!path.is_empty()).then(|| PathBuf::from(path))
    } else {
        let token = rest.split_whitespace().next()?;
        (!token.is_empty()).then(|| PathBuf::from(token))
    }
}

fn unquote_execute_path(raw: &str) -> Option<PathBuf> {
    let trimmed = raw.trim();
    let unquoted = trimmed
        .strip_prefix('"')
        .and_then(|value| value.strip_suffix('"'))
        .unwrap_or(trimmed);
    (!unquoted.is_empty()).then(|| PathBuf::from(unquoted))
}

fn format_command(launcher_path: &Path) -> String {
    let raw = launcher_path.to_string_lossy();
    let quoted = if raw.chars().any(char::is_whitespace) {
        format!("\"{raw}\"")
    } else {
        raw.into_owned()
    };
    xml_escape(&quoted)
}

/// Per-user Windows Scheduled Task service manager.
pub struct WindowsServiceManager {
    runner: Arc<dyn CommandRunner>,
    bin_dir: Option<PathBuf>,
    current_exe: Option<PathBuf>,
    user_id: Option<String>,
    user_sid: Option<String>,
    data_dir_override: Option<Option<PathBuf>>,
    stop_poll_attempts: usize,
    stop_poll_interval: Duration,
    stage_retry_attempts: usize,
    stage_retry_interval: Duration,
}

impl WindowsServiceManager {
    pub fn system() -> Self {
        Self {
            runner: Arc::new(SystemCommandRunner),
            bin_dir: None,
            current_exe: None,
            user_id: None,
            user_sid: None,
            data_dir_override: None,
            stop_poll_attempts: DEFAULT_STOP_POLL_ATTEMPTS,
            stop_poll_interval: DEFAULT_STOP_POLL_INTERVAL,
            stage_retry_attempts: DEFAULT_STAGE_RETRY_ATTEMPTS,
            stage_retry_interval: DEFAULT_STAGE_RETRY_INTERVAL,
        }
    }

    pub fn with_config(
        runner: Arc<dyn CommandRunner>,
        bin_dir: PathBuf,
        current_exe: PathBuf,
        user_id: String,
    ) -> Self {
        Self {
            runner,
            bin_dir: Some(bin_dir),
            current_exe: Some(current_exe),
            user_id: Some(user_id),
            user_sid: Some("S-1-5-21-0-0-0-1001".to_owned()),
            data_dir_override: Some(None),
            stop_poll_attempts: DEFAULT_STOP_POLL_ATTEMPTS,
            stop_poll_interval: DEFAULT_STOP_POLL_INTERVAL,
            stage_retry_attempts: DEFAULT_STAGE_RETRY_ATTEMPTS,
            stage_retry_interval: DEFAULT_STAGE_RETRY_INTERVAL,
        }
    }

    pub fn with_user_sid(mut self, user_sid: Option<String>) -> Self {
        self.user_sid = user_sid;
        self
    }

    fn resolve_task_name(&self) -> Result<String, ServiceError> {
        if let Some(sid) = &self.user_sid {
            return Ok(task_name_for_sid(sid));
        }
        let output = self
            .runner
            .run("whoami", &["/user", "/fo", "csv", "/nh"])
            .map_err(|source| ServiceError::CommandIo {
                program: "whoami".to_owned(),
                source,
            })?;
        if !output.success() {
            return Err(ServiceError::CommandFailed {
                program: "whoami".to_owned(),
                message: command_error_message(&output),
            });
        }
        let sid = parse_whoami_sid(&output.stdout).ok_or_else(|| ServiceError::CommandFailed {
            program: "whoami".to_owned(),
            message: "could not parse current Windows user SID from `whoami /user /fo csv /nh`"
                .to_owned(),
        })?;
        Ok(task_name_for_sid(&sid))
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

    pub fn with_retry_timing(
        mut self,
        stop_poll_attempts: usize,
        stop_poll_interval: Duration,
        stage_retry_attempts: usize,
        stage_retry_interval: Duration,
    ) -> Self {
        self.stop_poll_attempts = stop_poll_attempts;
        self.stop_poll_interval = stop_poll_interval;
        self.stage_retry_attempts = stage_retry_attempts;
        self.stage_retry_interval = stage_retry_interval;
        self
    }

    fn resolve_bin_dir(&self) -> Result<PathBuf, ServiceError> {
        if let Some(dir) = &self.bin_dir {
            return Ok(dir.clone());
        }
        let base_dirs = BaseDirs::new().ok_or(ServiceError::MissingDirectory("LOCALAPPDATA"))?;
        Ok(base_dirs
            .data_local_dir()
            .join("factory-runner")
            .join("bin"))
    }

    fn resolve_current_exe(&self) -> Result<PathBuf, ServiceError> {
        if let Some(path) = &self.current_exe {
            return Ok(path.clone());
        }
        env::current_exe().map_err(ServiceError::CurrentExe)
    }

    fn resolve_user_id(&self) -> String {
        if let Some(user_id) = &self.user_id {
            return user_id.clone();
        }
        let user = env::var("USERNAME").unwrap_or_default();
        let domain = env::var("USERDOMAIN").unwrap_or_default();
        match (domain.trim().is_empty(), user.trim().is_empty()) {
            (false, false) => format!("{domain}\\{user}"),
            (true, false) => user,
            _ => String::new(),
        }
    }

    fn run_schtasks(&self, args: &[&str]) -> Result<CommandOutput, ServiceError> {
        self.runner
            .run("schtasks", args)
            .map_err(|source| ServiceError::CommandIo {
                program: "schtasks".to_owned(),
                source,
            })
    }

    fn require_schtasks(&self, args: &[&str]) -> Result<CommandOutput, ServiceError> {
        let output = self.run_schtasks(args)?;
        if output.success() {
            Ok(output)
        } else {
            Err(ServiceError::CommandFailed {
                program: "schtasks".to_owned(),
                message: command_error_message(&output),
            })
        }
    }

    fn query_task(&self, task_name: &str) -> Result<Option<ScheduledTaskQuery>, ServiceError> {
        let script = render_query_script(task_name);
        let output = match self.runner.run(
            "powershell.exe",
            &["-NoProfile", "-NonInteractive", "-Command", &script],
        ) {
            Ok(output) => output,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(source) => {
                return Err(ServiceError::CommandIo {
                    program: "powershell.exe".to_owned(),
                    source,
                });
            }
        };

        if !output.success() {
            return Err(ServiceError::CommandFailed {
                program: "powershell.exe".to_owned(),
                message: command_error_message(&output),
            });
        }

        let line = output
            .stdout
            .lines()
            .rev()
            .find(|line| !line.trim().is_empty())
            .unwrap_or("");
        let parsed: ScheduledTaskQuery =
            serde_json::from_str(line.trim()).map_err(|err| ServiceError::CommandFailed {
                program: "powershell.exe".to_owned(),
                message: format!("invalid ScheduledTask JSON output: {err}"),
            })?;
        Ok(Some(parsed))
    }

    fn wait_for_task_stopped(&self, task_name: &str) -> Result<(), ServiceError> {
        let attempts = self.stop_poll_attempts.max(1);
        for attempt in 0..attempts {
            let Some(info) = self.query_task(task_name)? else {
                return Err(ServiceError::CommandFailed {
                    program: "powershell.exe".to_owned(),
                    message: "powershell.exe is unavailable to confirm scheduled task stopped"
                        .to_owned(),
                });
            };
            let still_running = info.exists && info.state == Some(TASK_STATE_RUNNING);
            if !still_running {
                return Ok(());
            }
            if attempt + 1 < attempts && !self.stop_poll_interval.is_zero() {
                thread::sleep(self.stop_poll_interval);
            }
        }
        Err(ServiceError::CommandFailed {
            program: "schtasks".to_owned(),
            message: format!("scheduled task `{task_name}` remained running after stop request"),
        })
    }
}

impl ServiceManager for WindowsServiceManager {
    fn install(&self, in_place: bool) -> Result<InstallResult, ServiceError> {
        let current_exe = self.resolve_current_exe()?;
        let bin_dir = self.resolve_bin_dir()?;
        let task_name = self.resolve_task_name()?;
        let data_dir_override = self.resolve_data_dir_override()?;
        if let Some(dir) = &data_dir_override {
            validate_service_path(dir)?;
        }

        let sibling_runnerw = current_exe
            .parent()
            .map(|parent| parent.join(SILENT_LAUNCHER_BIN))
            .filter(|path| path.is_file());

        let dest_runner = bin_dir.join(RUNNER_BIN);
        let dest_runnerw = bin_dir.join(SILENT_LAUNCHER_BIN);
        let planned_launcher = if in_place {
            sibling_runnerw
                .as_ref()
                .unwrap_or(&current_exe)
                .to_path_buf()
        } else if sibling_runnerw.is_some() || dest_runnerw.is_file() {
            dest_runnerw.clone()
        } else {
            dest_runner.clone()
        };
        validate_service_path(&planned_launcher)?;
        let xml_dir = bin_dir.parent().unwrap_or(&bin_dir);
        validate_service_path(xml_dir)?;

        // Best-effort stop any running task only after all configuration paths are validated;
        // once `/End` is accepted, require confirmation that the task stopped before staging.
        if let Ok(end_output) = self.run_schtasks(&["/End", "/TN", &task_name])
            && end_output.success()
        {
            self.wait_for_task_stopped(&task_name)?;
        }

        let launcher_path = if in_place {
            sibling_runnerw.unwrap_or(current_exe)
        } else {
            stage_binary_with_retry(
                &current_exe,
                &dest_runner,
                self.stage_retry_attempts,
                self.stage_retry_interval,
            )?;
            if let Some(src_runnerw) = sibling_runnerw {
                stage_binary_with_retry(
                    &src_runnerw,
                    &dest_runnerw,
                    self.stage_retry_attempts,
                    self.stage_retry_interval,
                )?;
            }
            if dest_runnerw.is_file() {
                dest_runnerw
            } else {
                dest_runner
            }
        };

        validate_service_path(&launcher_path)?;
        let user_id = self.resolve_user_id();
        let xml =
            render_task_xml_with_data_dir(&launcher_path, &user_id, data_dir_override.as_deref());

        let xml_path = unique_temp_path(xml_dir, OsStr::new("SoftwareFactoryRunner.xml")).map_err(
            |source| ServiceError::WriteDefinition {
                path: xml_dir.join("SoftwareFactoryRunner.xml"),
                source,
            },
        )?;
        let xml_bytes = encode_task_xml_utf16le(&xml);
        atomic::write_atomic(&xml_path, &xml_bytes).map_err(|source| {
            ServiceError::WriteDefinition {
                path: xml_path.clone(),
                source,
            }
        })?;
        let _cleanup = TempFileGuard::new(&xml_path);

        let xml_path_str = validate_service_path(&xml_path)?;
        self.require_schtasks(&["/Create", "/TN", &task_name, "/XML", xml_path_str, "/F"])?;
        self.require_schtasks(&["/Run", "/TN", &task_name])?;

        let mut status = self.status()?;
        if status.binary_path.is_none() {
            status.binary_path = Some(launcher_path);
        }
        Ok(InstallResult {
            warnings: status.warnings.clone(),
            status,
        })
    }

    fn uninstall(&self) -> Result<ServiceStatus, ServiceError> {
        let task_name = self.resolve_task_name()?;
        let end = self.run_schtasks(&["/End", "/TN", &task_name])?;
        if end.success() {
            self.wait_for_task_stopped(&task_name)?;
        }
        let current = self.status()?;
        if current.running {
            let message = if end.success() {
                "scheduled task did not stop before uninstall".to_owned()
            } else {
                command_error_message(&end)
            };
            return Err(ServiceError::CommandFailed {
                program: "schtasks".to_owned(),
                message,
            });
        }
        if !current.installed {
            return Ok(ServiceStatus {
                supported: true,
                installed: false,
                running: false,
                binary_path: None,
                detail: "uninstalled".to_owned(),
                warnings: Vec::new(),
            });
        }
        let delete = self.run_schtasks(&["/Delete", "/TN", &task_name, "/F"])?;
        if !delete.success() {
            let still_present = matches!(
                self.query_task(&task_name)?,
                Some(info) if info.exists
            );
            if still_present {
                return Err(ServiceError::CommandFailed {
                    program: "schtasks".to_owned(),
                    message: command_error_message(&delete),
                });
            }
        }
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
        let task_name = self.resolve_task_name()?;
        self.require_schtasks(&["/Run", "/TN", &task_name])?;
        self.status()
    }

    fn stop(&self) -> Result<ServiceStatus, ServiceError> {
        let task_name = self.resolve_task_name()?;
        let output = self.run_schtasks(&["/End", "/TN", &task_name])?;
        if !output.success() {
            let status = self.status()?;
            if status.installed && !status.running {
                return Ok(status);
            }
            return Err(ServiceError::CommandFailed {
                program: "schtasks".to_owned(),
                message: command_error_message(&output),
            });
        }
        self.wait_for_task_stopped(&task_name)?;
        self.status()
    }

    fn restart(&self) -> Result<ServiceStatus, ServiceError> {
        let task_name = self.resolve_task_name()?;
        if let Ok(end_output) = self.run_schtasks(&["/End", "/TN", &task_name])
            && end_output.success()
        {
            self.wait_for_task_stopped(&task_name)?;
        }
        self.require_schtasks(&["/Run", "/TN", &task_name])?;
        self.status()
    }

    fn status(&self) -> Result<ServiceStatus, ServiceError> {
        let task_name = self.resolve_task_name()?;
        let Some(info) = self.query_task(&task_name)? else {
            return Ok(ServiceStatus {
                supported: false,
                installed: false,
                running: false,
                binary_path: None,
                detail: "powershell.exe is unavailable; run `factory-runner run` directly"
                    .to_owned(),
                warnings: Vec::new(),
            });
        };

        if !info.exists {
            return Ok(ServiceStatus {
                supported: true,
                installed: false,
                running: false,
                binary_path: None,
                detail: "not installed".to_owned(),
                warnings: Vec::new(),
            });
        }

        let running = info.state == Some(TASK_STATE_RUNNING);
        let detail = task_state_label(info.state).to_owned();
        let binary_path = info.execute.as_deref().and_then(unquote_execute_path);

        Ok(ServiceStatus {
            supported: true,
            installed: true,
            running,
            binary_path,
            detail,
            warnings: Vec::new(),
        })
    }

    fn installed_data_dir(&self) -> Option<PathBuf> {
        let task_name = self.resolve_task_name().ok()?;
        let info = self.query_task(&task_name).ok()??;
        if !info.exists {
            return None;
        }
        info.arguments
            .as_deref()
            .and_then(parse_data_dir_from_arguments)
    }
}

fn parse_csv_line(line: &str) -> Vec<String> {
    let mut fields = Vec::new();
    let mut current = String::new();
    let mut chars = line.chars().peekable();
    let mut in_quotes = false;

    while let Some(ch) = chars.next() {
        match ch {
            '"' if in_quotes => {
                if chars.peek() == Some(&'"') {
                    chars.next();
                    current.push('"');
                } else {
                    in_quotes = false;
                }
            }
            '"' if current.is_empty() => {
                in_quotes = true;
            }
            ',' if !in_quotes => {
                fields.push(std::mem::take(&mut current));
            }
            other => current.push(other),
        }
    }
    fields.push(current);
    fields
}
