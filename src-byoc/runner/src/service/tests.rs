use std::{
    collections::VecDeque,
    fs, io,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use tempfile::tempdir;

use super::{
    CommandOutput, CommandRunner, ServiceController, ServiceError, linux, macos, stage_binary,
    windows,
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
    let xml_for_query = windows::render_task_xml(&expected_launcher, r"CORP\alice");

    let captured_xml = Arc::new(Mutex::new(None::<String>));
    let captured_xml_clone = captured_xml.clone();
    let runner = FakeCommandRunner::new(move |program, args| {
        assert_eq!(program, "schtasks");
        match args {
            ["/End", "/TN", "SoftwareFactoryRunner"] => ok_out(""),
            [
                "/Create",
                "/TN",
                "SoftwareFactoryRunner",
                "/XML",
                xml_path,
                "/F",
            ] => {
                let text = fs::read_to_string(xml_path).expect("temp xml should exist");
                *captured_xml_clone.lock().expect("lock") = Some(text);
                ok_out(
                    "SUCCESS: The scheduled task \"SoftwareFactoryRunner\" has successfully been created.\n",
                )
            }
            ["/Run", "/TN", "SoftwareFactoryRunner"] => ok_out("SUCCESS\n"),
            [
                "/Query",
                "/TN",
                "SoftwareFactoryRunner",
                "/FO",
                "CSV",
                "/NH",
            ] => ok_out("\"\\SoftwareFactoryRunner\",\"N/A\",\"Running\"\n"),
            ["/Query", "/TN", "SoftwareFactoryRunner", "/XML"] => ok_out(&xml_for_query),
            _ => panic!("unexpected schtasks args: {args:?}"),
        }
    });

    let manager = windows::WindowsServiceManager::with_config(
        runner.clone(),
        bin_dir.clone(),
        src_runner,
        r"CORP\alice".to_owned(),
    );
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
    let xml_for_query = windows::render_task_xml(&src_runner, r"CORP\alice");

    let runner = FakeCommandRunner::new(move |program, args| {
        assert_eq!(program, "schtasks");
        match args {
            ["/End", "/TN", "SoftwareFactoryRunner"] => err_out(1, "not found"),
            ["/Create", "/TN", "SoftwareFactoryRunner", "/XML", _, "/F"] => ok_out("SUCCESS\n"),
            ["/Run", "/TN", "SoftwareFactoryRunner"] => ok_out("SUCCESS\n"),
            [
                "/Query",
                "/TN",
                "SoftwareFactoryRunner",
                "/FO",
                "CSV",
                "/NH",
            ] => ok_out("\"\\SoftwareFactoryRunner\",\"N/A\",\"Running\"\n"),
            ["/Query", "/TN", "SoftwareFactoryRunner", "/XML"] => ok_out(&xml_for_query),
            _ => panic!("unexpected schtasks args: {args:?}"),
        }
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

    let runner = FakeCommandRunner::new(|program, args| {
        assert_eq!(program, "launchctl");
        match args {
            ["bootout", "gui/501/dev.arolariu.softwarefactory.runner"] => err_out(3, "not loaded"),
            ["bootstrap", "gui/501", _] => ok_out(""),
            [
                "kickstart",
                "-k",
                "gui/501/dev.arolariu.softwarefactory.runner",
            ] => ok_out(""),
            ["print", "gui/501/dev.arolariu.softwarefactory.runner"] => ok_out(
                "gui/501/dev.arolariu.softwarefactory.runner = {\n\tstate = running\n\tpid = 4242\n}\n",
            ),
            _ => panic!("unexpected launchctl args: {args:?}"),
        }
    });

    let manager = macos::MacOsServiceManager::with_config(
        runner,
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
