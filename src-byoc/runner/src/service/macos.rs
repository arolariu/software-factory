//! macOS per-user background service managed via `launchctl` LaunchAgents.

use std::{
    env, fs, io,
    path::{Path, PathBuf},
    sync::Arc,
};

use directories::BaseDirs;

use crate::atomic;

use super::{
    CommandOutput, CommandRunner, InstallResult, ServiceError, ServiceManager, ServiceStatus,
    SystemCommandRunner, command_error_message, stage_binary, validate_service_path, xml_escape,
    xml_unescape,
};

/// Reverse-DNS LaunchAgent label.
pub const LABEL: &str = "dev.arolariu.softwarefactory.runner";

/// Renders the per-user macOS LaunchAgent property list.
pub fn render_launch_agent_plist(binary_path: &Path, log_dir: &Path) -> String {
    render_launch_agent_plist_with_data_dir(binary_path, log_dir, None)
}

/// Renders the per-user macOS LaunchAgent property list, optionally pinning `FACTORY_RUNNER_HOME`
/// in `EnvironmentVariables` when an explicit custom data directory is configured.
pub fn render_launch_agent_plist_with_data_dir(
    binary_path: &Path,
    log_dir: &Path,
    data_dir: Option<&Path>,
) -> String {
    let escaped_binary = xml_escape(&binary_path.to_string_lossy());
    let escaped_stdout = xml_escape(&join_posix(log_dir, "stdout.log"));
    let escaped_stderr = xml_escape(&join_posix(log_dir, "stderr.log"));
    let env_section = match data_dir {
        Some(dir) => {
            let escaped_dir = xml_escape(&dir.to_string_lossy());
            format!(
                "  <key>EnvironmentVariables</key>\n  <dict>\n    <key>FACTORY_RUNNER_HOME</key>\n    <string>{escaped_dir}</string>\n  </dict>\n"
            )
        }
        None => String::new(),
    };

    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>{escaped_binary}</string>
    <string>run</string>
  </array>
{env_section}  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>{escaped_stdout}</string>
  <key>StandardErrorPath</key>
  <string>{escaped_stderr}</string>
</dict>
</plist>
"#
    )
}

/// Per-user macOS LaunchAgent service manager.
pub struct MacOsServiceManager {
    runner: Arc<dyn CommandRunner>,
    bin_path: Option<PathBuf>,
    plist_path: Option<PathBuf>,
    log_dir: Option<PathBuf>,
    current_exe: Option<PathBuf>,
    uid: Option<u32>,
    data_dir_override: Option<Option<PathBuf>>,
}

impl MacOsServiceManager {
    pub fn system() -> Self {
        Self {
            runner: Arc::new(SystemCommandRunner),
            bin_path: None,
            plist_path: None,
            log_dir: None,
            current_exe: None,
            uid: None,
            data_dir_override: None,
        }
    }

    pub fn with_config(
        runner: Arc<dyn CommandRunner>,
        bin_path: PathBuf,
        plist_path: PathBuf,
        log_dir: PathBuf,
        current_exe: PathBuf,
        uid: u32,
    ) -> Self {
        Self {
            runner,
            bin_path: Some(bin_path),
            plist_path: Some(plist_path),
            log_dir: Some(log_dir),
            current_exe: Some(current_exe),
            uid: Some(uid),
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

    fn resolve_paths(&self) -> Result<(PathBuf, PathBuf, PathBuf), ServiceError> {
        if let (Some(bin), Some(plist), Some(logs)) =
            (&self.bin_path, &self.plist_path, &self.log_dir)
        {
            return Ok((bin.clone(), plist.clone(), logs.clone()));
        }
        let base_dirs = BaseDirs::new().ok_or(ServiceError::MissingDirectory("HOME"))?;
        let home = base_dirs.home_dir();
        let library = home.join("Library");
        let bin = self.bin_path.clone().unwrap_or_else(|| {
            library
                .join("Application Support")
                .join("factory-runner")
                .join("bin")
                .join("factory-runner")
        });
        let plist = self
            .plist_path
            .clone()
            .unwrap_or_else(|| library.join("LaunchAgents").join(format!("{LABEL}.plist")));
        let logs = self
            .log_dir
            .clone()
            .unwrap_or_else(|| library.join("Logs").join("factory-runner"));
        Ok((bin, plist, logs))
    }

    fn resolve_current_exe(&self) -> Result<PathBuf, ServiceError> {
        if let Some(path) = &self.current_exe {
            return Ok(path.clone());
        }
        env::current_exe().map_err(ServiceError::CurrentExe)
    }

    fn resolve_uid(&self) -> u32 {
        self.uid.unwrap_or_else(current_uid)
    }

    fn domain_target(&self) -> String {
        format!("gui/{}", self.resolve_uid())
    }

    fn service_target(&self) -> String {
        format!("gui/{}/{LABEL}", self.resolve_uid())
    }

    fn run_launchctl(&self, args: &[&str]) -> Result<CommandOutput, ServiceError> {
        self.runner
            .run("launchctl", args)
            .map_err(|source| ServiceError::CommandIo {
                program: "launchctl".to_owned(),
                source,
            })
    }

    fn require_launchctl(&self, args: &[&str]) -> Result<CommandOutput, ServiceError> {
        let output = self.run_launchctl(args)?;
        if output.success() {
            Ok(output)
        } else {
            Err(ServiceError::CommandFailed {
                program: "launchctl".to_owned(),
                message: command_error_message(&output),
            })
        }
    }
}

impl ServiceManager for MacOsServiceManager {
    fn install(&self, in_place: bool) -> Result<InstallResult, ServiceError> {
        let current_exe = self.resolve_current_exe()?;
        let (stable_bin, plist_path, log_dir) = self.resolve_paths()?;
        let data_dir_override = self.resolve_data_dir_override()?;
        if let Some(dir) = &data_dir_override {
            validate_service_path(dir)?;
        }
        let planned_bin = if in_place { &current_exe } else { &stable_bin };
        validate_service_path(planned_bin)?;
        validate_service_path(&log_dir)?;
        let plist_str = validate_service_path(&plist_path)?.to_owned();

        let domain = self.domain_target();
        let target = self.service_target();

        // Best-effort unload any existing agent only after all configuration paths are validated.
        let _ = self.run_launchctl(&["bootout", &target]);

        let target_bin = if in_place {
            current_exe
        } else {
            stage_binary(&current_exe, &stable_bin)?;
            stable_bin
        };

        fs::create_dir_all(&log_dir).map_err(|source| ServiceError::WriteDefinition {
            path: log_dir.clone(),
            source,
        })?;

        let plist = render_launch_agent_plist_with_data_dir(
            &target_bin,
            &log_dir,
            data_dir_override.as_deref(),
        );
        atomic::write_atomic(&plist_path, plist.as_bytes()).map_err(|source| {
            ServiceError::WriteDefinition {
                path: plist_path.clone(),
                source,
            }
        })?;

        self.require_launchctl(&["bootstrap", &domain, &plist_str])?;
        self.require_launchctl(&["kickstart", &target])?;

        let status = self.status()?;
        Ok(InstallResult {
            warnings: status.warnings.clone(),
            status,
        })
    }

    fn uninstall(&self) -> Result<ServiceStatus, ServiceError> {
        let (_, plist_path, _) = self.resolve_paths()?;
        let target = self.service_target();

        let output = self.run_launchctl(&["bootout", &target])?;
        if !output.success() {
            let status = self.status()?;
            if status.running {
                return Err(ServiceError::CommandFailed {
                    program: "launchctl".to_owned(),
                    message: command_error_message(&output),
                });
            }
        }
        match fs::remove_file(&plist_path) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(source) => {
                return Err(ServiceError::RemoveDefinition {
                    path: plist_path,
                    source,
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
        let (_, plist_path, _) = self.resolve_paths()?;
        if !plist_path.is_file() {
            return Err(ServiceError::CommandFailed {
                program: "launchctl".to_owned(),
                message: "service is not installed; run `factory-runner service install` first"
                    .to_owned(),
            });
        }
        let domain = self.domain_target();
        let target = self.service_target();
        let kickstart = self.run_launchctl(&["kickstart", &target])?;
        if !kickstart.success() {
            let plist_str = validate_service_path(&plist_path)?;
            self.require_launchctl(&["bootstrap", &domain, plist_str])?;
            self.require_launchctl(&["kickstart", &target])?;
        }
        self.status()
    }

    fn stop(&self) -> Result<ServiceStatus, ServiceError> {
        let target = self.service_target();
        let output = self.run_launchctl(&["bootout", &target])?;
        if !output.success() {
            let status = self.status()?;
            if !status.running {
                return Ok(status);
            }
            return Err(ServiceError::CommandFailed {
                program: "launchctl".to_owned(),
                message: command_error_message(&output),
            });
        }
        self.status()
    }

    fn restart(&self) -> Result<ServiceStatus, ServiceError> {
        let (_, plist_path, _) = self.resolve_paths()?;
        if !plist_path.is_file() {
            return Err(ServiceError::CommandFailed {
                program: "launchctl".to_owned(),
                message: "service is not installed; run `factory-runner service install` first"
                    .to_owned(),
            });
        }
        let domain = self.domain_target();
        let target = self.service_target();
        let kickstart = self.run_launchctl(&["kickstart", "-k", &target])?;
        if !kickstart.success() {
            let plist_str = validate_service_path(&plist_path)?;
            self.require_launchctl(&["bootstrap", &domain, plist_str])?;
            self.require_launchctl(&["kickstart", "-k", &target])?;
        }
        self.status()
    }

    fn status(&self) -> Result<ServiceStatus, ServiceError> {
        let (_, plist_path, _) = self.resolve_paths()?;
        let installed = plist_path.is_file();
        let binary_path = if installed {
            read_plist_binary_path(&plist_path)
        } else {
            None
        };

        let target = self.service_target();
        let output = match self.runner.run("launchctl", &["print", &target]) {
            Ok(output) => output,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                return Ok(ServiceStatus {
                    supported: false,
                    installed,
                    running: false,
                    binary_path,
                    detail: "launchctl is unavailable; run `factory-runner run` directly"
                        .to_owned(),
                    warnings: Vec::new(),
                });
            }
            Err(source) => {
                return Err(ServiceError::CommandIo {
                    program: "launchctl".to_owned(),
                    source,
                });
            }
        };

        let (running, detail) = if output.success() {
            let is_running = output
                .stdout
                .lines()
                .any(|line| line.trim() == "state = running");
            if is_running {
                (true, "running".to_owned())
            } else {
                (false, "loaded (stopped)".to_owned())
            }
        } else if installed {
            (false, "stopped".to_owned())
        } else {
            (false, "not installed".to_owned())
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
        let (_, plist_path, _) = self.resolve_paths().ok()?;
        read_plist_data_dir(&plist_path)
    }
}

fn read_plist_data_dir(plist_path: &Path) -> Option<PathBuf> {
    let text = fs::read_to_string(plist_path).ok()?;
    let key_marker = "<key>FACTORY_RUNNER_HOME</key>";
    let key_idx = text.find(key_marker)? + key_marker.len();
    let after_key = &text[key_idx..];
    let str_start = after_key.find("<string>")? + "<string>".len();
    let str_end = after_key[str_start..].find("</string>")? + str_start;
    let decoded = xml_unescape(after_key[str_start..str_end].trim());
    (!decoded.is_empty()).then(|| PathBuf::from(decoded))
}

#[cfg(unix)]
fn current_uid() -> u32 {
    rustix::process::getuid().as_raw()
}

#[cfg(not(unix))]
fn current_uid() -> u32 {
    0
}

fn join_posix(dir: &Path, leaf: &str) -> String {
    let base = dir.to_string_lossy();
    let trimmed = base.trim_end_matches(['/', '\\']);
    format!("{trimmed}/{leaf}")
}

fn read_plist_binary_path(plist_path: &Path) -> Option<PathBuf> {
    let text = fs::read_to_string(plist_path).ok()?;
    let args_key = text.find("<key>ProgramArguments</key>")?;
    let after_key = &text[args_key..];
    let array_start = after_key.find("<array>")?;
    let after_array = &after_key[array_start..];
    let str_start = after_array.find("<string>")? + "<string>".len();
    let str_end = after_array[str_start..].find("</string>")? + str_start;
    let path = xml_unescape(after_array[str_start..str_end].trim());
    (!path.is_empty()).then(|| PathBuf::from(path))
}
