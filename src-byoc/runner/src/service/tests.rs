use std::{
    collections::VecDeque,
    fs, io,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

use tempfile::tempdir;

use super::{
    CommandOutput, CommandRunner, ServiceController, ServiceError, linux, macos, stage_binary,
    stage_binary_with_rename, windows,
};

type RecordedCall = (String, Vec<String>);
type ScriptedHandler = Box<dyn Fn(&str, &[&str]) -> io::Result<CommandOutput> + Send + Sync>;

struct FakeCommandRunner {
    calls: Mutex<Vec<RecordedCall>>,
    handler: ScriptedHandler,
}

impl FakeCommandRunner {
    fn new(
        handler: impl Fn(&str, &[&str]) -> io::Result<CommandOutput> + Send + Sync + 'static,
    ) -> Arc<Self> {
        Arc::new(Self {
            calls: Mutex::new(Vec::new()),
            handler: Box::new(handler),
        })
    }

    fn scripted(responses: Vec<io::Result<CommandOutput>>) -> Arc<Self> {
        let queue = Mutex::new(VecDeque::from(responses));
        Self::new(move |program, args| {
            queue.lock().expect("lock").pop_front().unwrap_or_else(|| {
                panic!(
                    "unexpected command invocation: {} {:?}",
                    program,
                    args.join(" ")
                )
            })
        })
    }

    fn calls(&self) -> Vec<RecordedCall> {
        self.calls.lock().expect("lock").clone()
    }
}

impl CommandRunner for FakeCommandRunner {
    fn run(&self, program: &str, args: &[&str]) -> io::Result<CommandOutput> {
        self.calls.lock().expect("lock").push((
            program.to_owned(),
            args.iter().map(|arg| (*arg).to_owned()).collect(),
        ));
        (self.handler)(program, args)
    }
}

fn ok_out(stdout: &str) -> io::Result<CommandOutput> {
    Ok(CommandOutput {
        status_code: Some(0),
        stdout: stdout.to_owned(),
        stderr: String::new(),
    })
}

fn err_out(code: i32, stderr: &str) -> io::Result<CommandOutput> {
    Ok(CommandOutput {
        status_code: Some(code),
        stdout: String::new(),
        stderr: stderr.to_owned(),
    })
}

#[test]
fn windows_task_xml_includes_logon_and_session_unlock_triggers_hidden_and_runnerw() {
    let launcher =
        Path::new(r"C:\Users\Alice & Bob\AppData\Local\factory-runner\bin\factory-runnerw.exe");
    let xml = windows::render_task_xml(launcher, r"CORP\alice&bob");

    assert!(
        xml.contains("<LogonTrigger>"),
        "missing LogonTrigger:\n{xml}"
    );
    assert!(
        xml.contains("<SessionStateChangeTrigger>"),
        "missing SessionStateChangeTrigger:\n{xml}"
    );
    assert!(
        xml.contains("<StateChange>SessionUnlock</StateChange>"),
        "missing SessionUnlock:\n{xml}"
    );
    // Task Scheduler 1.2 XSD requires UserId before StateChange inside SessionStateChangeTrigger.
    let session_trigger = xml
        .split("<SessionStateChangeTrigger>")
        .nth(1)
        .expect("session trigger");
    let user_pos = session_trigger.find("<UserId>").expect("UserId");
    let state_pos = session_trigger
        .find("<StateChange>SessionUnlock</StateChange>")
        .expect("StateChange");
    assert!(
        user_pos < state_pos,
        "UserId must precede StateChange per Task Scheduler XSD:\n{xml}"
    );

    assert!(
        xml.contains("<Hidden>true</Hidden>"),
        "missing Hidden:\n{xml}"
    );
    assert!(
        xml.contains("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>"),
        "missing ExecutionTimeLimit:\n{xml}"
    );
    assert!(
        xml.contains("<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>"),
        "missing DisallowStartIfOnBatteries:\n{xml}"
    );
    assert!(
        xml.contains("<RestartOnFailure>"),
        "missing RestartOnFailure:\n{xml}"
    );
    assert!(
        xml.contains("factory-runnerw.exe"),
        "missing factory-runnerw.exe:\n{xml}"
    );
    assert!(
        xml.contains("<Arguments>run</Arguments>"),
        "missing run argument:\n{xml}"
    );
    assert!(
        xml.contains(r"&quot;C:\Users\Alice &amp; Bob\AppData\Local\factory-runner\bin\factory-runnerw.exe&quot;"),
        "path with spaces and '&' should be quoted and XML-escaped:\n{xml}"
    );
    assert!(
        xml.contains(r"<UserId>CORP\alice&amp;bob</UserId>"),
        "user id should be XML-escaped:\n{xml}"
    );
}

#[test]
fn macos_plist_includes_run_at_load_keep_alive_and_background_type() {
    let bin = Path::new(
        "/Users/alice & bob/Library/Application Support/factory-runner/bin/factory-runner",
    );
    let logs = Path::new("/Users/alice & bob/Library/Logs/factory-runner");
    let plist = macos::render_launch_agent_plist(bin, logs);

    assert!(
        plist.contains("<string>dev.arolariu.softwarefactory.runner</string>"),
        "missing label:\n{plist}"
    );
    assert!(
        plist.contains("<key>RunAtLoad</key>\n  <true/>"),
        "missing RunAtLoad:\n{plist}"
    );
    assert!(
        plist.contains("<key>KeepAlive</key>")
            && plist.contains("<key>SuccessfulExit</key>")
            && plist.contains("<false/>"),
        "missing KeepAlive SuccessfulExit=false:\n{plist}"
    );
    assert!(
        plist.contains("<key>ProcessType</key>\n  <string>Background</string>"),
        "missing ProcessType=Background:\n{plist}"
    );
    assert!(
        plist.contains(
            "<string>/Users/alice &amp; bob/Library/Application Support/factory-runner/bin/factory-runner</string>"
        ),
        "binary path should be XML-escaped:\n{plist}"
    );
    assert!(
        plist.contains("<string>run</string>"),
        "missing run arg:\n{plist}"
    );
    assert!(
        plist.contains(
            "<string>/Users/alice &amp; bob/Library/Logs/factory-runner/stdout.log</string>"
        ),
        "missing escaped stdout log:\n{plist}"
    );
    assert!(
        plist.contains(
            "<string>/Users/alice &amp; bob/Library/Logs/factory-runner/stderr.log</string>"
        ),
        "missing escaped stderr log:\n{plist}"
    );
}

#[test]
fn linux_systemd_unit_includes_exec_start_and_restart_on_failure() {
    let simple = linux::render_systemd_unit(Path::new("/home/alice/.local/bin/factory-runner"));
    assert!(
        simple.contains("ExecStart=/home/alice/.local/bin/factory-runner run"),
        "missing ExecStart:\n{simple}"
    );
    assert!(
        simple.contains("Restart=on-failure"),
        "missing Restart=on-failure:\n{simple}"
    );
    assert!(
        simple.contains("RestartSec=5"),
        "missing RestartSec=5:\n{simple}"
    );
    assert!(
        simple.contains("WantedBy=default.target"),
        "missing WantedBy:\n{simple}"
    );

    let spaced = linux::render_systemd_unit(Path::new(
        r#"/home/alice smith/100% $dir "bin"/factory-runner"#,
    ));
    assert!(
        spaced.contains(r#"ExecStart="/home/alice smith/100%% $$dir \"bin\"/factory-runner" run"#),
        "paths with spaces, quotes, %, and $ should be systemd-escaped:\n{spaced}"
    );
}

#[test]
fn linux_install_checks_linger_attempts_enable_and_warns_when_polkit_denies() {
    let temp = tempdir().expect("tempdir");
    let src_bin = temp.path().join("downloads").join("factory-runner");
    fs::create_dir_all(src_bin.parent().expect("parent")).expect("mkdir");
    fs::write(&src_bin, b"fake-runner-elf").expect("write src");

    let stable_bin = temp
        .path()
        .join(".local")
        .join("bin")
        .join("factory-runner");
    let unit_path = temp
        .path()
        .join(".config")
        .join("systemd")
        .join("user")
        .join("factory-runner.service");

    let runner = FakeCommandRunner::new(|program, args| match (program, args) {
        ("systemctl", ["--user", "show-environment"]) => ok_out("HOME=/home/alice\n"),
        ("systemctl", ["--user", "daemon-reload"]) => ok_out(""),
        ("systemctl", ["--user", "enable", "--now", "factory-runner.service"]) => ok_out(""),
        ("systemctl", ["--user", "is-active", "factory-runner.service"]) => ok_out("active\n"),
        ("loginctl", ["show-user", "alice", "-p", "Linger"]) => ok_out("Linger=no\n"),
        ("loginctl", ["enable-linger", "alice"]) => err_out(
            1,
            "Could not enable linger: Access denied (polkit authorization failed)",
        ),
        _ => panic!("unexpected command: {program} {args:?}"),
    });

    let manager = linux::LinuxServiceManager::with_config(
        runner.clone(),
        stable_bin.clone(),
        unit_path.clone(),
        src_bin,
        "alice".to_owned(),
    );
    let controller = ServiceController::new(manager);

    let result = controller.install(false).expect("install should succeed");
    assert!(result.status.supported);
    assert!(result.status.installed);
    assert!(result.status.running);
    assert_eq!(
        result.status.binary_path.as_deref(),
        Some(stable_bin.as_path())
    );
    assert!(
        stable_bin.is_file(),
        "binary should be copied to stable path"
    );
    assert!(unit_path.is_file(), "systemd unit should be written");

    assert!(
        result
            .warnings
            .iter()
            .any(|warning| warning.contains("sudo loginctl enable-linger")),
        "expected linger warning naming `sudo loginctl enable-linger`, got: {:?}",
        result.warnings
    );
    assert_eq!(result.warnings, result.status.warnings);

    let calls = runner.calls();
    assert!(
        calls
            .iter()
            .any(|(p, a)| { p == "loginctl" && a == &["show-user", "alice", "-p", "Linger"] })
    );
    assert!(
        calls
            .iter()
            .any(|(p, a)| { p == "loginctl" && a == &["enable-linger", "alice"] })
    );
}

#[test]
fn linux_install_returns_actionable_error_when_systemd_user_absent() {
    let temp = tempdir().expect("tempdir");
    let src_bin = temp.path().join("factory-runner");
    fs::write(&src_bin, b"fake-runner-elf").expect("write src");

    let stable_bin = temp
        .path()
        .join(".local")
        .join("bin")
        .join("factory-runner");
    let unit_path = temp
        .path()
        .join(".config")
        .join("systemd")
        .join("user")
        .join("factory-runner.service");

    let runner = FakeCommandRunner::scripted(vec![err_out(
        1,
        "Failed to connect to bus: No medium found",
    )]);

    let manager = linux::LinuxServiceManager::with_config(
        runner,
        stable_bin.clone(),
        unit_path.clone(),
        src_bin,
        "alice".to_owned(),
    );
    let controller = ServiceController::new(manager);

    let err = controller
        .install(false)
        .expect_err("install should fail when systemd --user is absent");
    match err {
        ServiceError::Unsupported(message) => {
            assert!(
                message.contains("factory-runner run"),
                "error should point to `factory-runner run`, got: {message}"
            );
        }
        other => panic!("expected ServiceError::Unsupported, got: {other:?}"),
    }
    assert!(
        !unit_path.exists(),
        "should not write unit when unsupported"
    );
    assert!(
        !stable_bin.exists(),
        "should not stage binary when unsupported"
    );
}

#[test]
fn copy_to_stable_path_skips_when_source_equals_destination() {
    let temp = tempdir().expect("tempdir");
    let bin_dir = temp.path().join("bin");
    let sub_dir = bin_dir.join("sub");
    fs::create_dir_all(&sub_dir).expect("mkdir");

    let bin = bin_dir.join("factory-runner");
    fs::write(&bin, b"existing-binary-bytes").expect("write");

    // Exact same path.
    let copied = stage_binary(&bin, &bin).expect("self-copy should succeed as a no-op");
    assert!(!copied, "expected self-copy to be skipped");

    // Distinct lexical path that canonicalizes to the exact same file.
    let alias = sub_dir.join("..").join("factory-runner");
    let copied_alias = stage_binary(&alias, &bin).expect("canonical self-copy should be a no-op");
    assert!(
        !copied_alias,
        "expected canonical alias self-copy to be skipped"
    );
    assert_eq!(fs::read(&bin).expect("read"), b"existing-binary-bytes");
}

#[test]
fn stage_binary_atomically_replaces_existing_destination() {
    let temp = tempdir().expect("tempdir");
    let src = temp.path().join("downloads").join("factory-runner");
    let dest = temp.path().join("bin").join("factory-runner");
    fs::create_dir_all(src.parent().expect("parent")).expect("mkdir src");
    fs::create_dir_all(dest.parent().expect("parent")).expect("mkdir dest");

    fs::write(&dest, b"old-version").expect("write old");
    fs::write(&src, b"new-version-v2").expect("write new");

    let copied = stage_binary(&src, &dest).expect("upgrade stage should succeed");
    assert!(copied, "expected binary to be copied");
    assert_eq!(fs::read(&dest).expect("read"), b"new-version-v2");
}

#[test]
fn windows_install_stages_runner_and_sibling_runnerw_and_stops_before_upgrade() {
    let temp = tempdir().expect("tempdir");
    let downloads = temp.path().join("Downloads");
    let bin_dir = temp
        .path()
        .join("LocalAppData")
        .join("factory-runner")
        .join("bin");
    fs::create_dir_all(&downloads).expect("mkdir downloads");
    fs::create_dir_all(&bin_dir).expect("mkdir bin");

    let src_runner = downloads.join("factory-runner.exe");
    let src_runnerw = downloads.join("factory-runnerw.exe");
    fs::write(&src_runner, b"runner-v2").expect("write runner");
    fs::write(&src_runnerw, b"runnerw-v2").expect("write runnerw");
    fs::write(bin_dir.join("factory-runner.exe"), b"runner-v1").expect("write old runner");

    let expected_launcher = bin_dir.join("factory-runnerw.exe");
    let expected_launcher_str = expected_launcher.to_string_lossy().into_owned();

    let captured_xml = Arc::new(Mutex::new(None::<String>));
    let captured_xml_clone = captured_xml.clone();
    let started = Arc::new(AtomicBool::new(false));
    let started_clone = started.clone();
    let runner = FakeCommandRunner::new(move |program, args| match (program, args) {
        ("schtasks", ["/End", "/TN", "SoftwareFactoryRunner-S-1-5-21-0-0-0-1001"]) => {
            started_clone.store(false, Ordering::SeqCst);
            ok_out("")
        }
        (
            "schtasks",
            [
                "/Create",
                "/TN",
                "SoftwareFactoryRunner-S-1-5-21-0-0-0-1001",
                "/XML",
                xml_path,
                "/F",
            ],
        ) => {
            let raw = fs::read(xml_path).expect("temp xml should exist");
            assert!(
                raw.starts_with(&[0xFF, 0xFE]),
                "Task Scheduler XML must start with a UTF-16LE BOM"
            );
            let (pairs, rem) = raw[2..].as_chunks::<2>();
            assert!(rem.is_empty(), "UTF-16LE XML must have even byte length");
            let units: Vec<u16> = pairs.iter().map(|pair| u16::from_le_bytes(*pair)).collect();
            let text = String::from_utf16(&units).expect("valid UTF-16LE task XML");
            assert!(
                text.starts_with("<?xml version=\"1.0\" encoding=\"UTF-16\"?>"),
                "XML declaration must declare UTF-16: {text}"
            );
            *captured_xml_clone.lock().expect("lock") = Some(text);
            ok_out(
                "SUCCESS: The scheduled task \"SoftwareFactoryRunner\" has successfully been created.\n",
            )
        }
        ("schtasks", ["/Run", "/TN", "SoftwareFactoryRunner-S-1-5-21-0-0-0-1001"]) => {
            started_clone.store(true, Ordering::SeqCst);
            ok_out("SUCCESS\n")
        }
        ("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]) => {
            assert!(script.contains("SoftwareFactoryRunner-S-1-5-21-0-0-0-1001"));
            let state = if started_clone.load(Ordering::SeqCst) {
                4
            } else {
                3
            };
            ok_out(
                &serde_json::json!({
                    "exists": true,
                    "state": state,
                    "execute": expected_launcher_str,
                })
                .to_string(),
            )
        }
        other => panic!("unexpected command: {other:?}"),
    });

    let manager = windows::WindowsServiceManager::with_config(
        runner.clone(),
        bin_dir.clone(),
        src_runner,
        r"CORP\alice".to_owned(),
    )
    .with_retry_timing(5, Duration::ZERO, 3, Duration::ZERO);
    let controller = ServiceController::new(manager);

    let result = controller.install(false).expect("install should succeed");
    assert!(result.status.supported);
    assert!(result.status.installed);
    assert!(result.status.running);
    assert_eq!(
        result.status.binary_path.as_deref(),
        Some(expected_launcher.as_path())
    );
    assert_eq!(
        fs::read(bin_dir.join("factory-runner.exe")).expect("read runner"),
        b"runner-v2"
    );
    assert_eq!(
        fs::read(bin_dir.join("factory-runnerw.exe")).expect("read runnerw"),
        b"runnerw-v2"
    );
    assert!(
        captured_xml
            .lock()
            .expect("lock")
            .as_deref()
            .expect("xml")
            .contains("factory-runnerw.exe")
    );

    // Ensure /End ran before /Create to unlock binaries during upgrade.
    let calls = runner.calls();
    let end_idx = calls
        .iter()
        .position(|(_, a)| a.first().map(String::as_str) == Some("/End"))
        .expect("/End call");
    let create_idx = calls
        .iter()
        .position(|(_, a)| a.first().map(String::as_str) == Some("/Create"))
        .expect("/Create call");
    assert!(end_idx < create_idx, "/End must run before /Create");
}

#[test]
fn windows_install_in_place_does_not_copy_binary() {
    let temp = tempdir().expect("tempdir");
    let custom_dir = temp.path().join("custom");
    let bin_dir = temp
        .path()
        .join("LocalAppData")
        .join("factory-runner")
        .join("bin");
    fs::create_dir_all(&custom_dir).expect("mkdir");

    let src_runner = custom_dir.join("factory-runner.exe");
    fs::write(&src_runner, b"runner").expect("write runner");
    let src_runner_str = src_runner.to_string_lossy().into_owned();

    let runner = FakeCommandRunner::new(move |program, args| match (program, args) {
        ("schtasks", ["/End", "/TN", "SoftwareFactoryRunner-S-1-5-21-0-0-0-1001"]) => {
            err_out(1, "not found")
        }
        (
            "schtasks",
            [
                "/Create",
                "/TN",
                "SoftwareFactoryRunner-S-1-5-21-0-0-0-1001",
                "/XML",
                _,
                "/F",
            ],
        ) => ok_out("SUCCESS\n"),
        ("schtasks", ["/Run", "/TN", "SoftwareFactoryRunner-S-1-5-21-0-0-0-1001"]) => {
            ok_out("SUCCESS\n")
        }
        ("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]) => {
            assert!(script.contains("SoftwareFactoryRunner-S-1-5-21-0-0-0-1001"));
            ok_out(
                &serde_json::json!({
                    "exists": true,
                    "state": 4,
                    "execute": src_runner_str,
                })
                .to_string(),
            )
        }
        other => panic!("unexpected command: {other:?}"),
    });

    let manager = windows::WindowsServiceManager::with_config(
        runner,
        bin_dir.clone(),
        src_runner.clone(),
        r"CORP\alice".to_owned(),
    );
    let result = ServiceController::new(manager)
        .install(true)
        .expect("in-place install should succeed");
    assert_eq!(
        result.status.binary_path.as_deref(),
        Some(src_runner.as_path())
    );
    assert!(
        !bin_dir.join("factory-runner.exe").exists(),
        "--in-place must not copy binary to stable dir"
    );
}

#[test]
fn macos_install_writes_plist_and_invokes_launchctl_lifecycle() {
    let temp = tempdir().expect("tempdir");
    let src_bin = temp.path().join("downloads").join("factory-runner");
    fs::create_dir_all(src_bin.parent().expect("parent")).expect("mkdir");
    fs::write(&src_bin, b"macho-binary").expect("write");

    let stable_bin = temp
        .path()
        .join("Library")
        .join("Application Support")
        .join("factory-runner")
        .join("bin")
        .join("factory-runner");
    let plist_path = temp
        .path()
        .join("Library")
        .join("LaunchAgents")
        .join("dev.arolariu.softwarefactory.runner.plist");
    let log_dir = temp
        .path()
        .join("Library")
        .join("Logs")
        .join("factory-runner");

    let loaded = Arc::new(AtomicBool::new(false));
    let loaded_clone = loaded.clone();
    let runner = FakeCommandRunner::new(move |program, args| {
        assert_eq!(program, "launchctl");
        match args {
            ["bootout", "gui/501/dev.arolariu.softwarefactory.runner"] => {
                if loaded_clone.swap(false, Ordering::SeqCst) {
                    ok_out("")
                } else {
                    err_out(3, "not loaded")
                }
            }
            ["bootstrap", "gui/501", _] => {
                loaded_clone.store(true, Ordering::SeqCst);
                ok_out("")
            }
            ["kickstart", "gui/501/dev.arolariu.softwarefactory.runner"] => ok_out(""),
            ["print", "gui/501/dev.arolariu.softwarefactory.runner"] => {
                if loaded_clone.load(Ordering::SeqCst) {
                    ok_out(
                        "gui/501/dev.arolariu.softwarefactory.runner = {\n\tstate = running\n\tpid = 4242\n}\n",
                    )
                } else {
                    err_out(113, "Could not find service")
                }
            }
            _ => panic!("unexpected launchctl args: {args:?}"),
        }
    });

    let manager = macos::MacOsServiceManager::with_config(
        runner.clone(),
        stable_bin.clone(),
        plist_path.clone(),
        log_dir.clone(),
        src_bin,
        501,
    );
    let controller = ServiceController::new(manager);

    let result = controller.install(false).expect("install should succeed");
    assert!(result.status.supported);
    assert!(result.status.installed);
    assert!(result.status.running);
    assert_eq!(
        result.status.binary_path.as_deref(),
        Some(stable_bin.as_path())
    );
    assert!(plist_path.is_file());
    assert!(log_dir.is_dir());
    assert!(
        !runner
            .calls()
            .iter()
            .any(
                |(_, args)| args.first().map(String::as_str) == Some("kickstart")
                    && args.iter().any(|arg| arg == "-k")
            ),
        "install must use `kickstart` without `-k` to avoid killing the RunAtLoad process"
    );

    let uninstall_status = controller.uninstall().expect("uninstall should succeed");
    assert!(!uninstall_status.installed);
    assert!(!uninstall_status.running);
    assert!(!plist_path.exists());
}

#[test]
fn linux_status_reports_unsupported_when_systemd_user_absent() {
    let temp = tempdir().expect("tempdir");
    let runner = FakeCommandRunner::new(|_, _| {
        Err(io::Error::new(
            io::ErrorKind::NotFound,
            "systemctl not found",
        ))
    });
    let manager = linux::LinuxServiceManager::with_config(
        runner,
        temp.path().join("factory-runner"),
        temp.path().join("factory-runner.service"),
        PathBuf::from("/usr/bin/factory-runner"),
        "alice".to_owned(),
    );

    let status = ServiceController::new(manager)
        .status()
        .expect("status should not error when unsupported");
    assert!(!status.supported);
    assert!(!status.installed);
    assert!(!status.running);
    assert!(status.detail.contains("factory-runner run"));
}

#[test]
fn linux_install_no_warning_when_linger_enabled_and_uninstall_removes_unit() {
    let temp = tempdir().expect("tempdir");
    let src_bin = temp.path().join("src").join("factory-runner");
    fs::create_dir_all(src_bin.parent().expect("parent")).expect("mkdir");
    fs::write(&src_bin, b"elf-v1").expect("write");

    let stable_bin = temp
        .path()
        .join(".local")
        .join("bin")
        .join("factory-runner");
    let unit_path = temp
        .path()
        .join(".config")
        .join("systemd")
        .join("user")
        .join("factory-runner.service");

    let runner = FakeCommandRunner::new(|program, args| match (program, args) {
        ("systemctl", ["--user", "show-environment"]) => ok_out("HOME=/home/alice\n"),
        ("systemctl", ["--user", "daemon-reload"]) => ok_out(""),
        ("systemctl", ["--user", "enable", "--now", "factory-runner.service"]) => ok_out(""),
        ("systemctl", ["--user", "disable", "--now", "factory-runner.service"]) => ok_out(""),
        ("systemctl", ["--user", "is-active", "factory-runner.service"]) => ok_out("active\n"),
        ("loginctl", ["show-user", "alice", "-p", "Linger"]) => ok_out("Linger=yes\n"),
        _ => panic!("unexpected command: {program} {args:?}"),
    });

    let manager = linux::LinuxServiceManager::with_config(
        runner.clone(),
        stable_bin,
        unit_path.clone(),
        src_bin,
        "alice".to_owned(),
    );
    let controller = ServiceController::new(manager);

    let installed = controller.install(false).expect("install should succeed");
    assert!(installed.warnings.is_empty());
    assert!(installed.status.running);
    assert!(
        !runner
            .calls()
            .iter()
            .any(|(p, a)| p == "loginctl" && a.first().map(String::as_str) == Some("enable-linger")),
        "should not call enable-linger when Linger=yes"
    );

    let uninstalled = controller.uninstall().expect("uninstall should succeed");
    assert!(!uninstalled.installed);
    assert!(!uninstalled.running);
    assert!(!unit_path.exists());
}

#[test]
fn status_and_install_result_serialize_camel_case_json() {
    let status = super::ServiceStatus {
        supported: true,
        installed: true,
        running: true,
        binary_path: Some(PathBuf::from("/opt/factory-runner")),
        detail: "active".to_owned(),
        warnings: vec!["heads up".to_owned()],
    };
    let result = super::InstallResult {
        status: status.clone(),
        warnings: vec!["heads up".to_owned()],
    };

    let json = serde_json::to_value(&result).expect("serialize");
    assert_eq!(json["status"]["binaryPath"], "/opt/factory-runner");
    assert_eq!(json["status"]["supported"], true);
    assert_eq!(json["status"]["installed"], true);
    assert_eq!(json["status"]["running"], true);
    assert_eq!(json["warnings"][0], "heads up");
}

#[test]
fn macos_stop_returns_error_when_bootout_fails_and_service_still_running() {
    let temp = tempdir().expect("tempdir");
    let plist_path = temp
        .path()
        .join("dev.arolariu.softwarefactory.runner.plist");
    fs::write(&plist_path, "<plist/>").expect("write plist");

    let runner = FakeCommandRunner::scripted(vec![
        err_out(1, "Boot-out failed: 1: Operation not permitted"),
        ok_out(
            "gui/501/dev.arolariu.softwarefactory.runner = {\n\tstate = running\n\tpid = 9001\n}\n",
        ),
    ]);

    let manager = macos::MacOsServiceManager::with_config(
        runner,
        temp.path().join("factory-runner"),
        plist_path,
        temp.path().join("logs"),
        temp.path().join("factory-runner"),
        501,
    );

    let err = ServiceController::new(manager)
        .stop()
        .expect_err("stop must fail when bootout fails and service is still running");
    match err {
        ServiceError::CommandFailed { program, message } => {
            assert_eq!(program, "launchctl");
            assert!(
                message.contains("Operation not permitted"),
                "unexpected error message: {message}"
            );
        }
        other => panic!("expected ServiceError::CommandFailed, got: {other:?}"),
    }
}

#[test]
fn macos_stop_succeeds_when_bootout_fails_because_service_already_stopped() {
    let temp = tempdir().expect("tempdir");
    let plist_path = temp
        .path()
        .join("dev.arolariu.softwarefactory.runner.plist");
    fs::write(&plist_path, "<plist/>").expect("write plist");

    let runner = FakeCommandRunner::scripted(vec![
        err_out(3, "Boot-out failed: 3: No such process"),
        err_out(113, "Could not find service"),
    ]);

    let manager = macos::MacOsServiceManager::with_config(
        runner,
        temp.path().join("factory-runner"),
        plist_path,
        temp.path().join("logs"),
        temp.path().join("factory-runner"),
        501,
    );

    let status = ServiceController::new(manager)
        .stop()
        .expect("stop should succeed when service is already stopped");
    assert!(status.supported);
    assert!(status.installed);
    assert!(!status.running);
}

#[test]
fn windows_install_polls_until_task_stops_after_end_before_staging_and_create() {
    let temp = tempdir().expect("tempdir");
    let downloads = temp.path().join("Downloads");
    let bin_dir = temp
        .path()
        .join("LocalAppData")
        .join("factory-runner")
        .join("bin");
    fs::create_dir_all(&downloads).expect("mkdir downloads");
    fs::create_dir_all(&bin_dir).expect("mkdir bin");

    let src_runner = downloads.join("factory-runner.exe");
    let dest_runner = bin_dir.join("factory-runner.exe");
    fs::write(&src_runner, b"runner-v2").expect("write new runner");
    fs::write(&dest_runner, b"runner-v1").expect("write old runner");

    let dest_runner_str = dest_runner.to_string_lossy().into_owned();
    let poll_count = Arc::new(AtomicUsize::new(0));
    let poll_count_clone = poll_count.clone();
    let dest_runner_check = dest_runner.clone();
    let runner = FakeCommandRunner::new(move |program, args| match (program, args) {
        ("schtasks", ["/End", "/TN", "SoftwareFactoryRunner-S-1-5-21-0-0-0-1001"]) => ok_out(""),
        ("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]) => {
            assert!(script.contains("SoftwareFactoryRunner-S-1-5-21-0-0-0-1001"));
            let n = poll_count_clone.fetch_add(1, Ordering::SeqCst);
            let state = if n < 2 {
                // Binary must not have been overwritten while the task is still running.
                assert_eq!(
                    fs::read(&dest_runner_check).expect("read old binary"),
                    b"runner-v1"
                );
                4
            } else if n == 2 {
                assert_eq!(
                    fs::read(&dest_runner_check).expect("read old binary"),
                    b"runner-v1"
                );
                3
            } else {
                4
            };
            ok_out(
                &serde_json::json!({
                    "exists": true,
                    "state": state,
                    "execute": dest_runner_str,
                })
                .to_string(),
            )
        }
        (
            "schtasks",
            [
                "/Create",
                "/TN",
                "SoftwareFactoryRunner-S-1-5-21-0-0-0-1001",
                "/XML",
                _,
                "/F",
            ],
        ) => {
            // Binary should already be replaced before /Create is invoked.
            assert_eq!(
                fs::read(&dest_runner_check).expect("read new binary"),
                b"runner-v2"
            );
            ok_out("SUCCESS\n")
        }
        ("schtasks", ["/Run", "/TN", "SoftwareFactoryRunner-S-1-5-21-0-0-0-1001"]) => {
            ok_out("SUCCESS\n")
        }
        other => panic!("unexpected command: {other:?}"),
    });

    let manager = windows::WindowsServiceManager::with_config(
        runner.clone(),
        bin_dir,
        src_runner,
        r"CORP\alice".to_owned(),
    )
    .with_retry_timing(5, Duration::ZERO, 3, Duration::ZERO);

    let result = ServiceController::new(manager)
        .install(false)
        .expect("install should succeed after task stops");
    assert!(result.status.running);
    assert_eq!(fs::read(&dest_runner).expect("read"), b"runner-v2");
    assert_eq!(
        poll_count.load(Ordering::SeqCst),
        4,
        "expected 3 stop-wait polls (2 Running + 1 Ready) plus 1 final status query"
    );

    let calls = runner.calls();
    assert_eq!(calls[0].0, "schtasks");
    assert_eq!(calls[0].1.first().map(String::as_str), Some("/End"));
    assert_eq!(calls[1].0, "powershell.exe");
    assert_eq!(calls[2].0, "powershell.exe");
    assert_eq!(calls[3].0, "powershell.exe");
    assert_eq!(calls[4].0, "schtasks");
    assert_eq!(calls[4].1.first().map(String::as_str), Some("/Create"));
}

#[test]
fn stage_binary_retries_transient_permission_denied_and_fails_fast_on_other_errors() {
    let temp = tempdir().expect("tempdir");
    let src = temp.path().join("downloads").join("factory-runner.exe");
    let dest = temp.path().join("bin").join("factory-runner.exe");
    fs::create_dir_all(src.parent().expect("parent")).expect("mkdir src");
    fs::create_dir_all(dest.parent().expect("parent")).expect("mkdir dest");
    fs::write(&src, b"v2").expect("write src");
    fs::write(&dest, b"v1").expect("write dest");

    // Transient PermissionDenied on first 2 attempts, succeeds on 3rd.
    let mut attempts = 0usize;
    let copied = stage_binary_with_rename(&src, &dest, 4, Duration::ZERO, |from, to| {
        attempts += 1;
        if attempts < 3 {
            Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "executable locked by exiting process",
            ))
        } else {
            fs::rename(from, to)
        }
    })
    .expect("staging should succeed after transient PermissionDenied clears");
    assert!(copied);
    assert_eq!(attempts, 3);
    assert_eq!(fs::read(&dest).expect("read dest"), b"v2");

    // Exhausting retries on persistent PermissionDenied returns StageBinary and cleans up temp file.
    fs::write(&src, b"v3").expect("write src v3");
    let mut persistent_attempts = 0usize;
    let err = stage_binary_with_rename(&src, &dest, 3, Duration::ZERO, |_, _| {
        persistent_attempts += 1;
        Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "still locked",
        ))
    })
    .expect_err("persistent PermissionDenied should fail after max_attempts");
    assert_eq!(persistent_attempts, 3);
    assert!(matches!(err, ServiceError::StageBinary { .. }));

    // Non-lock error fails immediately on attempt 1 without retrying.
    let mut other_attempts = 0usize;
    let other_err = stage_binary_with_rename(&src, &dest, 5, Duration::ZERO, |_, _| {
        other_attempts += 1;
        Err(io::Error::new(io::ErrorKind::InvalidInput, "bad path"))
    })
    .expect_err("non-PermissionDenied error should not be retried");
    assert_eq!(other_attempts, 1);
    assert!(matches!(other_err, ServiceError::StageBinary { .. }));

    // Ensure no leftover temporary files remain in the destination directory.
    let entries: Vec<PathBuf> = fs::read_dir(dest.parent().expect("parent"))
        .expect("read_dir")
        .map(|entry| entry.expect("entry").path())
        .collect();
    assert_eq!(entries, vec![dest]);
}

#[test]
fn windows_status_distinguishes_missing_task_from_unexpected_query_failure() {
    let temp = tempdir().expect("tempdir");

    let missing_runner = FakeCommandRunner::scripted(vec![ok_out(r#"{"exists":false}"#)]);
    let missing_manager = windows::WindowsServiceManager::with_config(
        missing_runner,
        temp.path().join("bin"),
        temp.path().join("factory-runner.exe"),
        r"CORP\alice".to_owned(),
    );
    let missing_status = ServiceController::new(missing_manager)
        .status()
        .expect("missing task should report not installed");
    assert!(missing_status.supported);
    assert!(!missing_status.installed);
    assert!(!missing_status.running);
    assert_eq!(missing_status.detail, "not installed");

    let denied_runner = FakeCommandRunner::scripted(vec![err_out(1, "Access is denied.")]);
    let denied_manager = windows::WindowsServiceManager::with_config(
        denied_runner,
        temp.path().join("bin"),
        temp.path().join("factory-runner.exe"),
        r"CORP\alice".to_owned(),
    );
    let err = ServiceController::new(denied_manager)
        .status()
        .expect_err("unexpected PowerShell query failure must return CommandFailed");
    match err {
        ServiceError::CommandFailed { program, message } => {
            assert_eq!(program, "powershell.exe");
            assert!(
                message.contains("Access is denied"),
                "unexpected error message: {message}"
            );
        }
        other => panic!("expected ServiceError::CommandFailed, got: {other:?}"),
    }
}

#[test]
fn windows_restart_and_stop_poll_until_task_stops_after_end() {
    let temp = tempdir().expect("tempdir");
    let bin_dir = temp.path().join("bin");
    let exe = bin_dir.join("factory-runner.exe");
    let exe_str = exe.to_string_lossy().into_owned();

    // 1. restart() must wait for task numeric state to leave 4 (Running) before invoking /Run.
    let restart_polls = Arc::new(AtomicUsize::new(0));
    let restart_polls_clone = restart_polls.clone();
    let exe_restart = exe_str.clone();
    let restart_runner = FakeCommandRunner::new(move |program, args| match (program, args) {
        ("schtasks", ["/End", "/TN", "SoftwareFactoryRunner-S-1-5-21-0-0-0-1001"]) => ok_out(""),
        ("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]) => {
            assert!(script.contains("SoftwareFactoryRunner-S-1-5-21-0-0-0-1001"));
            let n = restart_polls_clone.fetch_add(1, Ordering::SeqCst);
            let state = if n == 2 { 3 } else { 4 };
            ok_out(
                &serde_json::json!({
                    "exists": true,
                    "state": state,
                    "execute": exe_restart,
                })
                .to_string(),
            )
        }
        ("schtasks", ["/Run", "/TN", "SoftwareFactoryRunner-S-1-5-21-0-0-0-1001"]) => {
            assert_eq!(
                restart_polls_clone.load(Ordering::SeqCst),
                3,
                "/Run must not be invoked until task stopped"
            );
            ok_out("SUCCESS\n")
        }
        other => panic!("unexpected command: {other:?}"),
    });

    let restart_mgr = windows::WindowsServiceManager::with_config(
        restart_runner.clone(),
        bin_dir.clone(),
        exe.clone(),
        r"CORP\alice".to_owned(),
    )
    .with_retry_timing(5, Duration::ZERO, 3, Duration::ZERO);
    let restarted = ServiceController::new(restart_mgr)
        .restart()
        .expect("restart should succeed");
    assert!(restarted.installed);
    assert!(restarted.running);

    let calls = restart_runner.calls();
    assert_eq!(calls[0].0, "schtasks");
    assert_eq!(calls[0].1.first().map(String::as_str), Some("/End"));
    assert_eq!(calls[1].0, "powershell.exe");
    assert_eq!(calls[2].0, "powershell.exe");
    assert_eq!(calls[3].0, "powershell.exe");
    assert_eq!(calls[4].0, "schtasks");
    assert_eq!(calls[4].1.first().map(String::as_str), Some("/Run"));

    // 2. stop() must poll until stopped so final status does not transiently report running: true.
    let stop_polls = Arc::new(AtomicUsize::new(0));
    let stop_polls_clone = stop_polls.clone();
    let stop_runner = FakeCommandRunner::new(move |program, args| match (program, args) {
        ("schtasks", ["/End", "/TN", "SoftwareFactoryRunner-S-1-5-21-0-0-0-1001"]) => ok_out(""),
        ("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]) => {
            assert!(script.contains("SoftwareFactoryRunner-S-1-5-21-0-0-0-1001"));
            let n = stop_polls_clone.fetch_add(1, Ordering::SeqCst);
            let state = if n < 2 { 4 } else { 3 };
            ok_out(
                &serde_json::json!({
                    "exists": true,
                    "state": state,
                    "execute": exe_str,
                })
                .to_string(),
            )
        }
        other => panic!("unexpected command: {other:?}"),
    });

    let stop_mgr = windows::WindowsServiceManager::with_config(
        stop_runner,
        bin_dir,
        exe,
        r"CORP\alice".to_owned(),
    )
    .with_retry_timing(5, Duration::ZERO, 3, Duration::ZERO);
    let stopped = ServiceController::new(stop_mgr)
        .stop()
        .expect("stop should succeed");
    assert!(stopped.installed);
    assert!(!stopped.running);
    assert_eq!(stop_polls.load(Ordering::SeqCst), 4);
}

#[test]
fn uninstall_refuses_to_delete_definition_while_service_remains_running_across_oses() {
    // 1. macOS: failed bootout while job still running must fail and keep the plist intact.
    let temp_mac = tempdir().expect("tempdir");
    let plist_path = temp_mac
        .path()
        .join("dev.arolariu.softwarefactory.runner.plist");
    fs::write(&plist_path, "<plist/>").expect("write plist");
    let mac_runner = FakeCommandRunner::new(|program, args| {
        assert_eq!(program, "launchctl");
        match args {
            ["bootout", _] => err_out(1, "Boot-out failed: Operation not permitted"),
            ["print", _] => ok_out("state = running\n\tpid = 4242\n"),
            _ => panic!("unexpected launchctl args: {args:?}"),
        }
    });
    let mac_mgr = macos::MacOsServiceManager::with_config(
        mac_runner,
        temp_mac.path().join("bin/factory-runner"),
        plist_path.clone(),
        temp_mac.path().join("logs"),
        temp_mac.path().join("factory-runner"),
        501,
    );
    assert!(ServiceController::new(mac_mgr).uninstall().is_err());
    assert!(
        plist_path.is_file(),
        "macOS plist must remain if service is still running"
    );

    // 2. Linux: failed disable --now while unit still active must fail and keep the unit file.
    let temp_lin = tempdir().expect("tempdir");
    let unit_path = temp_lin.path().join("factory-runner.service");
    fs::write(&unit_path, "[Unit]\n").expect("write unit");
    let lin_runner = FakeCommandRunner::new(|program, args| {
        assert_eq!(program, "systemctl");
        match args {
            ["--user", "show-environment"] => ok_out("PATH=/usr/bin\n"),
            ["--user", "disable", "--now", linux::UNIT_NAME] => err_out(1, "Access denied"),
            ["--user", "is-active", linux::UNIT_NAME] => ok_out("active\n"),
            _ => panic!("unexpected systemctl args: {args:?}"),
        }
    });
    let lin_mgr = linux::LinuxServiceManager::with_config(
        lin_runner,
        temp_lin.path().join("bin/factory-runner"),
        unit_path.clone(),
        temp_lin.path().join("factory-runner"),
        "alice".to_owned(),
    );
    assert!(ServiceController::new(lin_mgr).uninstall().is_err());
    assert!(
        unit_path.is_file(),
        "Linux unit file must remain if service is still active"
    );

    // 3. Windows: failed /End while task still Running (state=4) must fail without calling /Delete.
    let temp_win = tempdir().expect("tempdir");
    let win_runner = FakeCommandRunner::new(|program, args| match (program, args) {
        ("schtasks", ["/End", "/TN", "SoftwareFactoryRunner-S-1-5-21-0-0-0-1001"]) => {
            err_out(1, "Zugriff verweigert")
        }
        ("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", _]) => {
            ok_out(r#"{"exists":true,"state":4,"execute":"C:\\bin\\factory-runnerw.exe"}"#)
        }
        ("schtasks", ["/Delete", ..]) => {
            panic!("/Delete must not be called while task is still running")
        }
        other => panic!("unexpected command: {other:?}"),
    });
    let win_mgr = windows::WindowsServiceManager::with_config(
        win_runner,
        temp_win.path().join("bin"),
        temp_win.path().join("factory-runner.exe"),
        r"CORP\alice".to_owned(),
    );
    assert!(ServiceController::new(win_mgr).uninstall().is_err());
}

struct StubServiceManager {
    running: bool,
    installed_dir: Option<PathBuf>,
    install_called: Arc<AtomicBool>,
}

impl super::ServiceManager for StubServiceManager {
    fn install(&self, _in_place: bool) -> Result<super::InstallResult, ServiceError> {
        self.install_called.store(true, Ordering::SeqCst);
        Ok(super::InstallResult {
            status: self.status()?,
            warnings: Vec::new(),
        })
    }

    fn uninstall(&self) -> Result<super::ServiceStatus, ServiceError> {
        self.status()
    }

    fn start(&self) -> Result<super::ServiceStatus, ServiceError> {
        self.status()
    }

    fn stop(&self) -> Result<super::ServiceStatus, ServiceError> {
        self.status()
    }

    fn restart(&self) -> Result<super::ServiceStatus, ServiceError> {
        self.status()
    }

    fn status(&self) -> Result<super::ServiceStatus, ServiceError> {
        Ok(super::ServiceStatus {
            supported: true,
            installed: self.running,
            running: self.running,
            binary_path: None,
            detail: if self.running {
                "running".to_owned()
            } else {
                "not installed".to_owned()
            },
            warnings: Vec::new(),
        })
    }

    fn installed_data_dir(&self) -> Option<PathBuf> {
        self.installed_dir.clone()
    }
}

#[test]
fn service_install_refuses_when_foreground_daemon_holds_lock_but_allows_live_service_upgrade() {
    let temp = tempdir().expect("tempdir");
    let other_dir = tempdir().expect("other dir");
    let _lock = crate::daemon::acquire_daemon_lock(temp.path()).expect("acquire foreground lock");

    // 1. OS service is NOT running, yet runner.lock is held -> foreground daemon conflict.
    let install_called = Arc::new(AtomicBool::new(false));
    let controller = ServiceController::with_data_dir(
        StubServiceManager {
            running: false,
            installed_dir: None,
            install_called: install_called.clone(),
        },
        temp.path().to_path_buf(),
    );
    let err = controller
        .install(false)
        .expect_err("install must reject an active foreground daemon");
    assert!(matches!(err, ServiceError::ForegroundDaemonRunning { .. }));
    assert!(
        !install_called.load(Ordering::SeqCst),
        "backend install must not run while a foreground daemon holds runner.lock"
    );

    // 2. OS service IS running, but for a DIFFERENT data directory -> still a foreground conflict!
    let cross_dir_called = Arc::new(AtomicBool::new(false));
    let cross_dir_controller = ServiceController::with_data_dir(
        StubServiceManager {
            running: true,
            installed_dir: Some(other_dir.path().to_path_buf()),
            install_called: cross_dir_called.clone(),
        },
        temp.path().to_path_buf(),
    );
    let cross_err = cross_dir_controller
        .install(false)
        .expect_err("running service on directory A must not skip lock check for directory B");
    assert!(matches!(
        cross_err,
        ServiceError::ForegroundDaemonRunning { .. }
    ));
    assert!(!cross_dir_called.load(Ordering::SeqCst));

    // 3. When the OS service itself IS running for the SAME data dir, live upgrade proceeds.
    let upgrade_called = Arc::new(AtomicBool::new(false));
    let upgrade_controller = ServiceController::with_data_dir(
        StubServiceManager {
            running: true,
            installed_dir: Some(temp.path().to_path_buf()),
            install_called: upgrade_called.clone(),
        },
        temp.path().to_path_buf(),
    );
    upgrade_controller
        .install(false)
        .expect("live service upgrade for the same data directory should proceed");
    assert!(upgrade_called.load(Ordering::SeqCst));
}

#[test]
fn install_validates_paths_before_stopping_or_staging_across_oses() {
    let temp = tempdir().expect("tempdir");
    let invalid_dir = PathBuf::from("/invalid/path\nwith-newline");

    // 1. macOS: must fail before calling launchctl bootout or staging binary.
    let mac_runner = FakeCommandRunner::new(|program, args| {
        panic!("no macOS service commands should run on invalid path: {program} {args:?}")
    });
    let mac_mgr = macos::MacOsServiceManager::with_config(
        mac_runner,
        temp.path().join("bin/factory-runner"),
        temp.path().join("LaunchAgents/runner.plist"),
        temp.path().join("Logs"),
        temp.path().join("src/factory-runner"),
        501,
    )
    .with_data_dir_override(Some(invalid_dir.clone()));
    assert!(matches!(
        ServiceController::new(mac_mgr).install(false),
        Err(ServiceError::InvalidPath(_))
    ));

    // 2. Linux: must fail before stopping the existing unit or staging binary.
    let unit_path = temp.path().join("factory-runner.service");
    fs::write(&unit_path, "[Unit]\n").unwrap();
    let lin_runner = FakeCommandRunner::new(|program, args| match (program, args) {
        ("systemctl", ["--user", "show-environment"]) => ok_out("PATH=/usr/bin\n"),
        other => panic!("must not stop or modify service on invalid path: {other:?}"),
    });
    let lin_mgr = linux::LinuxServiceManager::with_config(
        lin_runner,
        temp.path().join("bin/factory-runner"),
        unit_path,
        temp.path().join("src/factory-runner"),
        "alice".to_owned(),
    )
    .with_data_dir_override(Some(invalid_dir.clone()));
    assert!(matches!(
        ServiceController::new(lin_mgr).install(false),
        Err(ServiceError::InvalidPath(_))
    ));

    // 3. Windows: must fail before calling schtasks /End or staging binary.
    let win_runner = FakeCommandRunner::new(|program, args| {
        panic!("no Windows service commands should run on invalid path: {program} {args:?}")
    });
    let win_mgr = windows::WindowsServiceManager::with_config(
        win_runner,
        temp.path().join("bin"),
        temp.path().join("src/factory-runner.exe"),
        r"CORP\alice".to_owned(),
    )
    .with_data_dir_override(Some(invalid_dir));
    assert!(matches!(
        ServiceController::new(win_mgr).install(false),
        Err(ServiceError::InvalidPath(_))
    ));
}

#[test]
fn linux_upgrade_fails_without_staging_if_existing_unit_cannot_be_stopped() {
    let temp = tempdir().expect("tempdir");
    let src_bin = temp.path().join("downloads").join("factory-runner");
    fs::create_dir_all(src_bin.parent().unwrap()).unwrap();
    fs::write(&src_bin, b"elf-v2").unwrap();
    let stable_bin = temp.path().join(".local/bin/factory-runner");
    fs::create_dir_all(stable_bin.parent().unwrap()).unwrap();
    fs::write(&stable_bin, b"elf-v1").unwrap();
    let unit_path = temp
        .path()
        .join(".config/systemd/user/factory-runner.service");
    fs::create_dir_all(unit_path.parent().unwrap()).unwrap();
    fs::write(&unit_path, "[Unit]\n").unwrap();

    let runner = FakeCommandRunner::new(|program, args| match (program, args) {
        ("systemctl", ["--user", "show-environment"]) => ok_out("PATH=/usr/bin\n"),
        ("systemctl", ["--user", "stop", linux::UNIT_NAME]) => err_out(1, "Permission denied"),
        ("systemctl", ["--user", "is-active", linux::UNIT_NAME]) => ok_out("active\n"),
        other => panic!("unexpected command after failed stop: {other:?}"),
    });
    let mgr = linux::LinuxServiceManager::with_config(
        runner,
        stable_bin.clone(),
        unit_path,
        src_bin,
        "alice".to_owned(),
    );
    assert!(ServiceController::new(mgr).install(false).is_err());
    assert_eq!(
        fs::read(&stable_bin).unwrap(),
        b"elf-v1",
        "binary must not be replaced when stopping the active unit fails"
    );
}

#[test]
fn linux_install_discloses_account_wide_linger_when_enable_linger_succeeds() {
    let temp = tempdir().expect("tempdir");
    let src_bin = temp.path().join("downloads").join("factory-runner");
    fs::create_dir_all(src_bin.parent().unwrap()).unwrap();
    fs::write(&src_bin, b"elf").unwrap();
    let stable_bin = temp.path().join(".local/bin/factory-runner");
    let unit_path = temp
        .path()
        .join(".config/systemd/user/factory-runner.service");

    let runner = FakeCommandRunner::new(|program, args| match (program, args) {
        ("systemctl", ["--user", "show-environment"]) => ok_out("PATH=/usr/bin\n"),
        ("systemctl", ["--user", "daemon-reload"]) => ok_out(""),
        ("systemctl", ["--user", "enable", "--now", linux::UNIT_NAME]) => ok_out(""),
        ("systemctl", ["--user", "is-active", linux::UNIT_NAME]) => ok_out("active\n"),
        ("loginctl", ["show-user", "alice", "-p", "Linger"]) => ok_out("Linger=no\n"),
        ("loginctl", ["enable-linger", "alice"]) => ok_out(""),
        other => panic!("unexpected command: {other:?}"),
    });
    let mgr = linux::LinuxServiceManager::with_config(
        runner,
        stable_bin,
        unit_path,
        src_bin,
        "alice".to_owned(),
    );
    let result = ServiceController::new(mgr)
        .install(false)
        .expect("install should succeed");
    assert_eq!(result.warnings.len(), 1);
    assert!(result.warnings[0].contains("account-wide"));
    assert!(result.warnings[0].contains("loginctl disable-linger alice"));
}

#[test]
fn configured_data_dir_always_resolves_concrete_absolute_path() {
    let resolved = super::configured_data_dir_override()
        .expect("resolved data dir")
        .expect("must always return a concrete data dir even without FACTORY_RUNNER_HOME");
    assert!(resolved.is_absolute());
}

#[test]
fn service_definitions_retain_custom_data_dir_across_all_three_platforms() {
    let linux_unit = linux::render_systemd_unit_with_data_dir(
        Path::new("/home/alice/.local/bin/factory-runner"),
        Some(Path::new("/srv/my runner/data")),
    );
    assert!(linux_unit.contains("Environment=\"FACTORY_RUNNER_HOME=/srv/my runner/data\""));

    let macos_plist = macos::render_launch_agent_plist_with_data_dir(
        Path::new("/Users/alice/bin/factory-runner"),
        Path::new("/Users/alice/Library/Logs/factory-runner"),
        Some(Path::new("/Users/alice/custom & home")),
    );
    assert!(macos_plist.contains("<key>EnvironmentVariables</key>"));
    assert!(macos_plist.contains("<key>FACTORY_RUNNER_HOME</key>"));
    assert!(macos_plist.contains("<string>/Users/alice/custom &amp; home</string>"));

    let win_xml = windows::render_task_xml_with_data_dir(
        Path::new(r"C:\Users\alice\bin\factory-runnerw.exe"),
        r"CORP\alice",
        Some(Path::new(r"D:\Custom Runner\home")),
    );
    assert!(
        win_xml
            .contains(r#"<Arguments>run --data-dir &quot;D:\Custom Runner\home&quot;</Arguments>"#),
        "unexpected Windows task XML arguments: {win_xml}"
    );
}

#[test]
fn windows_task_name_is_scoped_to_user_sid_via_whoami() {
    let temp = tempdir().expect("tempdir");

    let run_for_user = |whoami_csv: &'static str, expected_task: &'static str| {
        let runner = FakeCommandRunner::new(move |program, args| match (program, args) {
            ("whoami", ["/user", "/fo", "csv", "/nh"]) => ok_out(whoami_csv),
            ("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]) => {
                assert!(
                    script.contains(expected_task),
                    "expected script to query {expected_task}, got: {script}"
                );
                ok_out(r#"{"exists":false}"#)
            }
            other => panic!("unexpected command: {other:?}"),
        });
        let mgr = windows::WindowsServiceManager::with_config(
            runner,
            temp.path().join("bin"),
            temp.path().join("factory-runner.exe"),
            r"CORP\user".to_owned(),
        )
        .with_user_sid(None);
        let status = ServiceController::new(mgr)
            .status()
            .expect("status should resolve SID via whoami");
        assert!(!status.installed);
    };

    run_for_user(
        "\"corp\\alice\",\"S-1-5-21-111-222-333-1001\"\r\n",
        "SoftwareFactoryRunner-S-1-5-21-111-222-333-1001",
    );
    run_for_user(
        "\"corp\\bob\",\"S-1-5-21-111-222-333-1002\"\r\n",
        "SoftwareFactoryRunner-S-1-5-21-111-222-333-1002",
    );
}

#[test]
fn windows_restart_and_install_fail_when_stop_poll_exhausts_or_query_fails() {
    let temp = tempdir().expect("tempdir");
    let bin_dir = temp.path().join("bin");
    let exe = temp.path().join("src").join("factory-runner.exe");
    fs::create_dir_all(exe.parent().unwrap()).unwrap();
    fs::write(&exe, b"runner-v2").unwrap();

    // 1. Poll exhaustion (always state=4 Running) must fail restart() without calling /Run.
    let stuck_runner = FakeCommandRunner::new(|program, args| match (program, args) {
        ("schtasks", ["/End", "/TN", "SoftwareFactoryRunner-S-1-5-21-0-0-0-1001"]) => ok_out(""),
        ("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", _]) => {
            ok_out(r#"{"exists":true,"state":4,"execute":"C:\\bin\\factory-runnerw.exe"}"#)
        }
        ("schtasks", ["/Run", ..]) => panic!("/Run must not be called when stop poll exhausted"),
        other => panic!("unexpected command: {other:?}"),
    });
    let stuck_mgr = windows::WindowsServiceManager::with_config(
        stuck_runner,
        bin_dir.clone(),
        exe.clone(),
        r"CORP\alice".to_owned(),
    )
    .with_retry_timing(3, Duration::ZERO, 1, Duration::ZERO);
    let err = ServiceController::new(stuck_mgr)
        .restart()
        .expect_err("restart must fail when task remains running");
    assert!(matches!(err, ServiceError::CommandFailed { .. }));

    // 2. Query failure during stop wait must fail install() without staging or calling /Create.
    let query_fail_runner = FakeCommandRunner::new(|program, args| match (program, args) {
        ("schtasks", ["/End", "/TN", "SoftwareFactoryRunner-S-1-5-21-0-0-0-1001"]) => ok_out(""),
        ("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", _]) => {
            err_out(1, "CIM query failed")
        }
        ("schtasks", ["/Create", ..]) => {
            panic!("/Create must not be called when stop confirmation fails")
        }
        other => panic!("unexpected command: {other:?}"),
    });
    let fail_mgr = windows::WindowsServiceManager::with_config(
        query_fail_runner,
        bin_dir.clone(),
        exe,
        r"CORP\alice".to_owned(),
    )
    .with_retry_timing(3, Duration::ZERO, 1, Duration::ZERO);
    assert!(matches!(
        ServiceController::new(fail_mgr).install(false),
        Err(ServiceError::CommandFailed { .. })
    ));
    assert!(!bin_dir.join("factory-runner.exe").exists());
}

#[test]
fn windows_uninstall_handles_non_english_delete_error_when_task_is_absent() {
    let temp = tempdir().expect("tempdir");
    let queries = Arc::new(AtomicUsize::new(0));
    let queries_clone = queries.clone();
    let runner = FakeCommandRunner::new(move |program, args| match (program, args) {
        ("schtasks", ["/End", "/TN", "SoftwareFactoryRunner-S-1-5-21-0-0-0-1001"]) => ok_out(""),
        ("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", _]) => {
            let n = queries_clone.fetch_add(1, Ordering::SeqCst);
            if n < 2 {
                // Ready before /Delete
                ok_out(r#"{"exists":true,"state":3,"execute":"C:\\bin\\factory-runnerw.exe"}"#)
            } else {
                // Absent when re-checked after localized /Delete error
                ok_out(r#"{"exists":false}"#)
            }
        }
        (
            "schtasks",
            [
                "/Delete",
                "/TN",
                "SoftwareFactoryRunner-S-1-5-21-0-0-0-1001",
                "/F",
            ],
        ) => err_out(
            1,
            "FEHLER: Das System kann die angegebene Datei nicht finden.",
        ),
        other => panic!("unexpected command: {other:?}"),
    });
    let mgr = windows::WindowsServiceManager::with_config(
        runner,
        temp.path().join("bin"),
        temp.path().join("factory-runner.exe"),
        r"CORP\alice".to_owned(),
    );
    let res = ServiceController::new(mgr)
        .uninstall()
        .expect("uninstall should succeed via structured absence check on non-English Windows");
    assert!(!res.installed);
    assert!(!res.running);
}
