use std::{
    env, fs,
    io::{self, BufRead, BufReader, Write},
    net::{Ipv4Addr, SocketAddrV4, TcpListener, TcpStream},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Arc, atomic::AtomicBool, mpsc},
    thread,
    time::{Duration, Instant},
};

use factory_desktop_protocol::PipeMessage;
use factory_desktop_vault_key::VaultKey;

use super::{
    EndedBeforeReady, Patience, Ready, START_TIMEOUT, Sidecar, describe, environment_is_allowed,
    output::tests::{ENDED, STATUS, messages_in, status_with},
    platform::{InstanceLock, OwnedChild, RuntimePaths},
    readiness::{StartupLine, read_startup_line},
    sidecar_command, start_process, watch_sidecar_output,
};

#[cfg(any(unix, windows))]
fn symlink_file(target: &Path, link: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link)
    }

    #[cfg(windows)]
    {
        std::os::windows::fs::symlink_file(target, link)
    }
}

#[test]
fn reads_only_exact_allowlisted_readiness() {
    let errors = [
        (b"error owner\n".as_slice(), "rebind the owner"),
        (
            b"error vault\n".as_slice(),
            "credential vault could not be opened",
        ),
        (
            b"error assets\n".as_slice(),
            "Packaged portal files are missing",
        ),
        (b"error locked\n".as_slice(), "Another Factory process owns"),
        (
            b"error too-new\n".as_slice(),
            "Database from a newer version",
        ),
        (b"error too-old\n".as_slice(), "Database too old to upgrade"),
        (b"error upgrade\n".as_slice(), "Database upgrade blocked"),
        (b"error cleanup\n".as_slice(), "Credential cleanup failed"),
        (b"error git\n".as_slice(), "Git is not available"),
        (
            b"error startup\n".as_slice(),
            "Factory sidecar could not start",
        ),
    ];
    for (frame, expected) in errors {
        let error = read_startup_line(frame).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::Other);
        assert!(error.to_string().contains(expected));
    }

    for (line, expected) in [
        ("upgrading\n", StartupLine::Upgrading),
        ("key\n", StartupLine::Key),
        ("ready 1\n", StartupLine::Ready(1)),
        ("ready 65535\n", StartupLine::Ready(65_535)),
    ] {
        assert_eq!(read_startup_line(line.as_bytes()).unwrap(), expected);
    }
    for invalid in [
        "upgrading 1\n",
        "key other\n",
        "ready 0\n",
        "ready 01\n",
        "ready 65536\n",
        "ready 1 \n",
        "error unexpected provider text\n",
    ] {
        let error = read_startup_line(invalid.as_bytes()).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        assert!(!error.to_string().contains("provider text"));
    }
}

#[test]
fn rejects_oversized_readiness() {
    let mut frame = vec![b'x'; 33];
    frame.push(b'\n');
    let error = read_startup_line(frame.as_slice()).unwrap_err();

    assert_eq!(error.kind(), io::ErrorKind::InvalidData);
    assert_eq!(error.to_string(), "Invalid desktop readiness frame.");
}

#[test]
fn node_environment_does_not_inherit_unrelated_credentials() {
    for allowed in [
        "PATH",
        "HOME",
        "APPDATA",
        "DBUS_SESSION_BUS_ADDRESS",
        "FACTORY_REPOSITORY_AUTO_SYNC_COOLDOWN_MS",
        "HTTPS_PROXY",
        // Node uses the proxy only if this says so.
        "NODE_USE_ENV_PROXY",
        "NODE_USE_SYSTEM_CA",
        "NODE_ENV",
        "OTEL_SDK_DISABLED",
        "OTEL_SERVICE_NAME",
        "OTEL_RESOURCE_ATTRIBUTES",
        "OTEL_TRACES_SAMPLER",
        "OTEL_TRACES_SAMPLER_ARG",
        "OTEL_TRACES_EXPORTER",
        "OTEL_METRICS_EXPORTER",
        "OTEL_METRIC_EXPORT_INTERVAL",
        "OTEL_LOGS_EXPORTER",
        "OTEL_EXPORTER_OTLP_ENDPOINT",
        "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
        "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT",
        "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT",
        "OTEL_EXPORTER_OTLP_PROTOCOL",
        "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL",
        "OTEL_EXPORTER_OTLP_METRICS_PROTOCOL",
        "OTEL_EXPORTER_OTLP_LOGS_PROTOCOL",
        "OTEL_EXPORTER_OTLP_HEADERS",
        "OTEL_EXPORTER_OTLP_TRACES_HEADERS",
        "OTEL_EXPORTER_OTLP_METRICS_HEADERS",
        "OTEL_EXPORTER_OTLP_LOGS_HEADERS",
        "OTEL_EXPORTER_OTLP_TIMEOUT",
        "OTEL_EXPORTER_OTLP_TRACES_TIMEOUT",
        "OTEL_EXPORTER_OTLP_METRICS_TIMEOUT",
        "OTEL_EXPORTER_OTLP_LOGS_TIMEOUT",
        "OTEL_EXPORTER_OTLP_COMPRESSION",
        "OTEL_EXPORTER_OTLP_TRACES_COMPRESSION",
        "OTEL_EXPORTER_OTLP_METRICS_COMPRESSION",
        "OTEL_EXPORTER_OTLP_LOGS_COMPRESSION",
        "OTEL_EXPORTER_OTLP_INSECURE",
        "OTEL_EXPORTER_OTLP_TRACES_INSECURE",
        "OTEL_EXPORTER_OTLP_METRICS_INSECURE",
        "OTEL_EXPORTER_OTLP_LOGS_INSECURE",
        "OTEL_EXPORTER_OTLP_CERTIFICATE",
        "OTEL_EXPORTER_OTLP_TRACES_CERTIFICATE",
        "OTEL_EXPORTER_OTLP_METRICS_CERTIFICATE",
        "OTEL_EXPORTER_OTLP_LOGS_CERTIFICATE",
        "OTEL_EXPORTER_OTLP_CLIENT_CERTIFICATE",
        "OTEL_EXPORTER_OTLP_TRACES_CLIENT_CERTIFICATE",
        "OTEL_EXPORTER_OTLP_METRICS_CLIENT_CERTIFICATE",
        "OTEL_EXPORTER_OTLP_LOGS_CLIENT_CERTIFICATE",
        "OTEL_EXPORTER_OTLP_CLIENT_KEY",
        "OTEL_EXPORTER_OTLP_TRACES_CLIENT_KEY",
        "OTEL_EXPORTER_OTLP_METRICS_CLIENT_KEY",
        "OTEL_EXPORTER_OTLP_LOGS_CLIENT_KEY",
    ] {
        assert!(environment_is_allowed(std::ffi::OsStr::new(allowed)));
    }
    for denied in [
        "GH_TOKEN",
        "GITHUB_TOKEN",
        "DESKTOP_RELEASE_GPG_PRIVATE_KEY",
        "DESKTOP_RELEASE_WINDOWS_PFX_PASSWORD",
        "FACTORY_DESKTOP_SMOKE_READY_FILE",
        "FACTORY_DESKTOP_SMOKE_CAPTURE_LOGS",
        "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
        "AWS_SECRET_ACCESS_KEY",
        "NODE_OPTIONS",
        "NODE_PATH",
        "OTEL_UNKNOWN_SECRET",
        "OTEL_EXPORTER_OTLP_LOGS_UNKNOWN_SECRET",
    ] {
        assert!(!environment_is_allowed(std::ffi::OsStr::new(denied)));
    }
}

/// The server passes these on to the runs on this computer, so it has to have them itself.
#[test]
fn the_server_gets_every_variable_that_its_runs_need() {
    let constants = include_str!(
        "../../../src/server/slices/runs/runtimes/factory-managed/sessions/constants.ts"
    );
    let (_, list) = constants
        .split_once("export const ALLOWED_CHILD_ENV_KEYS = [")
        .unwrap();
    let (list, _) = list.split_once(']').unwrap();
    let names: Vec<_> = list
        .split(',')
        .map(|name| name.trim().trim_matches('\''))
        .filter(|name| !name.is_empty())
        .collect();
    assert!(names.contains(&"SystemDrive"), "{names:?}");
    for name in names {
        assert!(environment_is_allowed(std::ffi::OsStr::new(name)), "{name}");
    }
}

#[test]
fn hands_on_every_message_and_then_reports_an_exit_that_nobody_asked_for() {
    let everything = [
        "status: 3 waiting, 1 in progress, 0 local sessions",
        "ended: run failed",
        "status: 0 waiting, 0 in progress, 0 local sessions",
        "exit",
    ];
    for (stopping, expected) in [(false, &everything[..]), (true, &everything[..3])] {
        let (report, reported) = mpsc::channel();
        let report_exit = report.clone();
        watch_sidecar_output(
            io::Cursor::new(format!("{ENDED}\n{STATUS}\n")),
            status_with("Secret title", 3),
            Arc::new(AtomicBool::new(stopping)),
            move |message| report.send(describe(&message)).unwrap(),
            move || report_exit.send("exit".into()).unwrap(),
        )
        .unwrap();
        // It's over once the thread has dropped both callbacks.
        assert_eq!(reported.iter().collect::<Vec<_>>(), expected);
    }
}

#[test]
fn locks_only_one_owner_for_a_data_directory() {
    let data = tempfile::tempdir().unwrap();
    let owner = InstanceLock::acquire(data.path()).unwrap();

    assert_eq!(
        InstanceLock::acquire(data.path()).unwrap_err().kind(),
        io::ErrorKind::WouldBlock
    );

    drop(owner);
    InstanceLock::acquire(data.path()).unwrap();
}

#[test]
fn releases_lock_after_start_failure() {
    let data = tempfile::tempdir().unwrap();
    let stage = tempfile::tempdir().unwrap();

    assert!(Sidecar::start(stage.path(), data.path(), None).is_err());
    InstanceLock::acquire(data.path()).unwrap();
}

#[cfg(any(unix, windows))]
#[test]
fn rejects_linked_instance_lock() {
    let data = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let target = outside.path().join("outside.lock");
    fs::write(&target, b"outside").unwrap();
    symlink_file(&target, &data.path().join("desktop-instance.lock")).unwrap();

    let error = InstanceLock::acquire(data.path()).unwrap_err();

    assert_eq!(error.kind(), io::ErrorKind::InvalidData);
    assert_eq!(fs::read(target).unwrap(), b"outside");
}

#[cfg(any(unix, windows))]
#[test]
fn rejects_linked_runtime_file() {
    let stage = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let sidecar = stage
        .path()
        .join("dist")
        .join("server")
        .join("core")
        .join("composition")
        .join("desktop-sidecar.js");
    fs::create_dir_all(sidecar.parent().unwrap()).unwrap();
    fs::write(&sidecar, b"sidecar").unwrap();

    #[cfg(windows)]
    let node = stage.path().join("node.exe");
    #[cfg(unix)]
    let node = {
        fs::create_dir(stage.path().join("bin")).unwrap();
        stage.path().join("bin").join("node")
    };
    let outside_node = outside.path().join("node");
    fs::write(&outside_node, b"outside").unwrap();
    symlink_file(&outside_node, &node).unwrap();

    let error = RuntimePaths::resolve(stage.path()).unwrap_err();

    assert_eq!(error.kind(), io::ErrorKind::InvalidData);
    assert_eq!(fs::read(outside_node).unwrap(), b"outside");
}

const SCRIPT: &str = "dist/server/core/composition/desktop-sidecar.js";

/// A runtime whose files are all there, and empty.
fn empty_runtime(stage: &Path) -> RuntimePaths {
    let node = if cfg!(windows) {
        "node.exe"
    } else {
        "bin/node"
    };
    for file in [node, SCRIPT].map(|file| stage.join(file)) {
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, b"").unwrap();
    }
    RuntimePaths::resolve(stage).unwrap()
}

#[test]
fn each_start_gets_exactly_its_own_arguments() {
    let stage = tempfile::tempdir().unwrap();
    let runtime = empty_runtime(stage.path());
    let script = dunce::canonicalize(stage.path().join(SCRIPT)).unwrap();
    let script = script.to_str().unwrap();
    let arguments = |client_id, preflight| -> Vec<String> {
        sidecar_command(&runtime, Path::new("data"), client_id, preflight)
            .get_args()
            .map(|argument| argument.to_str().unwrap().to_owned())
            .collect()
    };

    assert_eq!(arguments(None, false), [script, "data"]);
    assert_eq!(arguments(Some("client"), false), [script, "data", "client"]);
    assert_eq!(
        arguments(None, true),
        [script, "--vault-key-preflight", "data"]
    );
    assert_eq!(
        arguments(Some("client"), true),
        [script, "--vault-key-preflight", "data", "client"]
    );
}

/// Git makes no clone in a folder that's named with `\\?\`, and `cmd` goes to `C:\Windows` instead.
#[test]
fn programs_can_work_in_the_folders_that_the_server_gets() {
    let root = tempfile::tempdir().unwrap();
    let runtime = empty_runtime(&root.path().join("stage"));
    fs::create_dir(root.path().join("data")).unwrap();
    let data = fs::canonicalize(root.path().join("data")).unwrap();
    let server = sidecar_command(&runtime, &data, None, false);
    let paths = [
        server.get_program(),
        server.get_current_dir().unwrap().as_os_str(),
    ];
    for path in server.get_args().chain(paths) {
        assert!(!path.to_str().unwrap().starts_with(r"\\?\"), "{path:?}");
    }
    let folder = PathBuf::from(server.get_args().last().unwrap());
    assert_eq!(fs::canonicalize(&folder).unwrap(), data);
    let made = |program: &str, arguments: &[&str]| {
        let mut command = Command::new(program);
        let status = command.args(arguments).current_dir(&folder).status();
        assert!(status.unwrap().success());
    };
    let clone = folder.join("clone");
    made("git", &["init", "--quiet", "--bare", "origin"]);
    made(
        "git",
        &["clone", "--quiet", "origin", clone.to_str().unwrap()],
    );
    assert!(clone.join(".git").is_dir());
    if cfg!(windows) {
        made("cmd", &["/c", "mkdir", "by-cmd"]);
        assert!(folder.join("by-cmd").is_dir());
    }
}

/// A channel token that is one line, so that a shell can read it.
const TOKEN: &[u8; 32] = b"0123456789012345678901234567890\n";

/// What the stand-in for the server does once it has said everything.
#[derive(Clone, Copy, PartialEq)]
enum Then {
    /// After an error it takes a moment, like the real one, which still has its own record to write.
    Ends,
    /// It waits for its input to close. Then it leaves a file and ends.
    Stays,
}

/// What the stand-in leaves if it could finish its work.
const FINISHED: &str = "finished";

/// Stands in for the server. It reads its token and says this. An upgrade takes it five seconds. It ends
/// with exit code 3.
fn fake_server(root: &Path, says: &str, then: Then) -> Command {
    const UPGRADING: &str = "upgrading\n";
    let (at_once, later) = match says.split_once(UPGRADING) {
        Some((_, later)) => (UPGRADING, later),
        None => (says, ""),
    };
    let (lines, last_lines) = (root.join("lines"), root.join("last-lines"));
    fs::write(&lines, at_once).unwrap();
    fs::write(&last_lines, later).unwrap();
    let finished = root.join(FINISHED);
    let is_error = says.starts_with("error");
    let mut command;
    if cfg!(windows) {
        command = Command::new("cmd");
        // A space before the first `&` would be a prompt, and end up in the output.
        command.args(["/c", "set", "/p", "token=&type"]).arg(lines);
        if !later.is_empty() {
            command.args(["&ping", "-n", "6", "127.0.0.1", ">nul", "&type"]);
            command.arg(last_lines);
        }
        if then == Then::Stays {
            command.args(["&findstr", "x", ">nul", "&type", "nul", ">"]);
            command.arg(finished);
        } else if is_error {
            command.args(["&ping", "-n", "2", "127.0.0.1", ">nul"]);
        }
        command.args(["&exit", "3"]);
    } else {
        let wait = match then {
            Then::Stays => r#"cat >/dev/null; : >"$2""#,
            Then::Ends if is_error => "sleep 1",
            Then::Ends => ":",
        };
        let upgrade = r#"if [ -s "$1" ]; then sleep 5; cat "$1"; fi"#;
        let script = format!(r#"read -r token; cat "$0"; {upgrade}; {wait}; exit 3"#);
        command = Command::new("sh");
        command.arg("-c").arg(script);
        command.args([lines, last_lines, finished]);
    }
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    command
}

/// Starts it, with the vault-key check or without.
fn start(root: &Path, says: &str, then: Then, checks_key: bool, token: &[u8]) -> io::Result<Ready> {
    let no_upgrade = || panic!("there's nothing to upgrade");
    let patience = Patience {
        limit: START_TIMEOUT,
        is_cancelled: &|| false,
    };
    start_within(patience, root, says, then, checks_key, token, no_upgrade)
}

fn start_within(
    patience: Patience<'_>,
    root: &Path,
    says: &str,
    then: Then,
    checks_key: bool,
    token: &[u8],
    on_upgrade: impl FnMut(),
) -> io::Result<Ready> {
    let command = |preflight| {
        assert_eq!(preflight, checks_key);
        fake_server(root, says, then)
    };
    let load_key = |check: &mut dyn FnMut() -> io::Result<()>| {
        if checks_key {
            check()?;
            // Time to end before it gets the key. If that's too short, the step after that notices.
            thread::sleep(Duration::from_millis(100));
        }
        Ok(VaultKey::new([2; 32]))
    };
    start_process(command, token, load_key, on_upgrade, patience)
}

/// What went wrong with a start.
fn failed_start(says: &str, then: Then, checks_key: bool, token: &[u8]) -> io::Error {
    let root = tempfile::tempdir().unwrap();
    start(root.path(), says, then, checks_key, token)
        .err()
        .unwrap()
}

#[test]
fn a_start_keeps_whatever_arrives_with_the_line_before() {
    for (checks_key, key) in [(false, ""), (true, "key\n")] {
        let root = tempfile::tempdir().unwrap();
        // All of it is there when the first line is read.
        let says = format!("{key}ready 4321\n{STATUS}\n{ENDED}\n");
        let Ready {
            mut child,
            output,
            port,
            status,
        } = start(root.path(), &says, Then::Stays, checks_key, TOKEN).unwrap();
        assert_eq!(port, 4321);
        assert!(matches!(status, PipeMessage::Status(_)));

        let end = child.stop_tree(Duration::from_secs(5)).unwrap();
        assert_eq!(end.code(), Some(3));
        assert!(matches!(messages_in(output)[..], [PipeMessage::Ended(_)]));
    }
}

/// The owner quits. A server that went on would keep the data folder locked, and an upgrade can take long.
/// One that's killed at once could leave something half done.
#[test]
fn a_start_that_nobody_needs_any_more_ends_the_server() {
    for says in ["", "upgrading\n"] {
        let root = tempfile::tempdir().unwrap();
        let began = Instant::now();
        let patience = Patience {
            limit: START_TIMEOUT,
            is_cancelled: &|| began.elapsed() > Duration::from_secs(1),
        };
        let started = start_within(
            patience,
            root.path(),
            says,
            Then::Stays,
            false,
            TOKEN,
            || {},
        );
        let error = started.err().unwrap();
        assert!(error.to_string().contains("Nobody needs"), "{error}");
        assert!(root.path().join(FINISHED).exists(), "{says:?}");
        assert!(began.elapsed() < Duration::from_secs(20));
    }
}

/// Cut off, an upgrade would begin again with each start, and never get to its end.
#[test]
fn an_upgrade_may_take_longer_than_a_start() {
    let limit = Duration::from_secs(4);
    let upgrades = [(false, "ready 4321"), (true, "key\nready 4321")].map(|(checks_key, says)| {
        thread::spawn(move || {
            let patience = Patience {
                limit,
                is_cancelled: &|| false,
            };
            let root = tempfile::tempdir().unwrap();
            let says = format!("upgrading\n{says}\n{STATUS}\n");
            let mut count = 0;
            let on_upgrade = || count += 1;
            let began = Instant::now();
            let ready = start_within(
                patience,
                root.path(),
                &says,
                Then::Stays,
                checks_key,
                TOKEN,
                on_upgrade,
            );
            assert_eq!(ready.unwrap().port, 4321);
            assert!(began.elapsed() > limit);
            assert_eq!(count, 1);
        })
    });
    for upgrade in upgrades {
        upgrade.join().unwrap();
    }
}

#[test]
fn a_server_that_ends_before_it_is_ready_leaves_its_exit_code() {
    // A pipe can't hold this much, so the server ends while the app is still writing.
    let endless = TOKEN.repeat(1 << 15);
    let silent = "The desktop sidecar ended before it was ready";
    let reason = "The Factory sidecar could not start";
    for (says, checks_key, token, expected) in [
        ("", false, TOKEN.as_slice(), silent),
        ("", false, &endless, silent),
        ("", true, TOKEN, silent),
        ("key\n", true, TOKEN, silent),
        ("ready 4321\n", false, TOKEN, silent),
        // It ended in the middle of its first status.
        ("ready 4321\n{\"v\":1,\"type\":\"sta", false, TOKEN, silent),
        ("error startup\n", false, TOKEN, reason),
        ("error startup\n", true, TOKEN, reason),
    ] {
        let error = failed_start(says, Then::Ends, checks_key, token);
        let end = EndedBeforeReady::in_error(&error)
            .unwrap_or_else(|| panic!("{says:?}, {checks_key}: {error}"));
        assert_eq!(end.status.code(), Some(3), "{says:?}, {checks_key}");
        // Nothing comes before it, so the vault key doesn't get the blame.
        assert!(error.to_string().starts_with(expected), "{error}");
    }
}

#[test]
fn a_wrong_line_is_not_taken_for_an_end() {
    let another_version = "ready 4321\n{\"v\":2,\"type\":\"status\",\"data\":{}}\n";
    for (says, checks_key) in [
        ("hello\n", false),
        ("hello\n", true),
        // Only a check of the vault key can ask for a new one, and it has to.
        ("key\n", false),
        ("ready 4321\n", true),
        ("ready 4321\nhello\n", false),
        (another_version, false),
    ] {
        // It's still there, so it can't be taken for one that ended while it got the key.
        let error = failed_start(says, Then::Stays, checks_key, TOKEN);
        let text = error.to_string();
        assert!(
            text.contains("Invalid desktop readiness"),
            "{says:?}: {text}"
        );
        assert!(EndedBeforeReady::in_error(&error).is_none(), "{says:?}");
    }
}

#[test]
fn owned_child_terminates_descendants_on_force_stop() {
    let mut owned =
        OwnedChild::spawn(test_fixture("tests::parent_with_descendant_fixture")).unwrap();
    let mut output = BufReader::new(owned.take_stdout().unwrap());
    let ports = read_line_marker(&mut output, "ready ");
    let mut ports = ports.split_whitespace();
    let parent_port = ports.next().unwrap().parse::<u16>().unwrap();
    let descendant_port = ports.next().unwrap().parse::<u16>().unwrap();
    TcpStream::connect((Ipv4Addr::LOCALHOST, parent_port)).unwrap();
    TcpStream::connect((Ipv4Addr::LOCALHOST, descendant_port)).unwrap();

    owned.force_stop_tree().unwrap();
    listener_closes(parent_port);
    listener_closes(descendant_port);
}

#[test]
fn child_outlives_the_thread_that_started_it() {
    let mut child = thread::spawn(|| {
        OwnedChild::spawn(test_fixture("tests::descendant_listener_fixture")).unwrap()
    })
    .join()
    .unwrap();
    let mut output = BufReader::new(child.take_stdout().unwrap());
    let port = read_line_marker(&mut output, "listening ")
        .parse::<u16>()
        .unwrap();
    thread::sleep(Duration::from_millis(300));

    TcpStream::connect((Ipv4Addr::LOCALHOST, port))
        .expect("the server ended with the thread that started it");
    child.force_stop_tree().unwrap();
    listener_closes(port);
}

#[test]
fn child_that_cannot_start_reports_why() {
    let root = tempfile::tempdir().unwrap();

    let error = OwnedChild::spawn(Command::new(root.path().join("missing")))
        .err()
        .unwrap();

    assert_eq!(error.kind(), io::ErrorKind::NotFound);
}

#[cfg(unix)]
#[test]
fn unix_child_restricts_file_mode_to_owner_only() {
    use std::os::unix::fs::PermissionsExt;

    let root = tempfile::tempdir().unwrap();
    let mut command = test_fixture("tests::umask_fixture");
    command.env("FACTORY_TEST_UMASK_ROOT", root.path());
    let mut owned = OwnedChild::spawn(command).unwrap();
    let mut output = BufReader::new(owned.take_stdout().unwrap());
    read_line_marker(&mut output, "written ");
    owned.stop_tree(Duration::from_secs(5)).unwrap();

    let mode = fs::metadata(root.path().join("private-file"))
        .unwrap()
        .permissions()
        .mode();
    assert_eq!(mode & 0o077, 0);
}

fn stage() -> PathBuf {
    env::var_os("FACTORY_TEST_DESKTOP_STAGE")
        .expect("Set FACTORY_TEST_DESKTOP_STAGE")
        .into()
}

fn status(port: u16, path: &str, native_token: Option<&str>) -> u16 {
    let address = SocketAddrV4::new(Ipv4Addr::LOCALHOST, port);
    let mut pipe = TcpStream::connect_timeout(&address.into(), Duration::from_secs(2)).unwrap();
    pipe.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
    write!(
        pipe,
        "GET {path} HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\n"
    )
    .unwrap();
    if let Some(token) = native_token {
        write!(
            pipe,
            "X-Factory-Desktop-Channel: {token}\r\nOrigin: https://factory.localhost\r\n"
        )
        .unwrap();
    }
    write!(pipe, "\r\n").unwrap();
    let mut line = String::new();
    BufReader::new(pipe).read_line(&mut line).unwrap();
    line.split_whitespace().nth(1).unwrap().parse().unwrap()
}

fn listener_closes(port: u16) {
    let address = SocketAddrV4::new(Ipv4Addr::LOCALHOST, port);
    let deadline = Instant::now() + Duration::from_secs(5);
    while TcpStream::connect_timeout(&address.into(), Duration::from_millis(100)).is_ok() {
        assert!(Instant::now() < deadline, "owned process tree survived");
        // The fixtures never accept, and a full backlog of 128 connections looks like a closed
        // listener. At this pace the deadline comes first.
        thread::sleep(Duration::from_millis(100));
    }
}

fn test_fixture(name: &str) -> Command {
    let mut command = Command::new(env::current_exe().unwrap());
    command
        .args(["--ignored", "--exact", name, "--nocapture"])
        .env("FACTORY_TEST_FIXTURE", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    command
}

fn read_line_marker(output: &mut impl BufRead, marker: &str) -> String {
    output
        .lines()
        .map_while(Result::ok)
        .find_map(|line| line.strip_prefix(marker).map(str::to_owned))
        .unwrap_or_else(|| panic!("fixture did not report {marker}"))
}

fn read_marker(child: &mut Child, marker: &str) -> String {
    read_line_marker(&mut BufReader::new(child.stdout.take().unwrap()), marker)
}

struct TestDataDir {
    dir: tempfile::TempDir,
}

impl TestDataDir {
    fn new() -> Self {
        Self {
            dir: tempfile::tempdir().unwrap(),
        }
    }

    fn path(&self) -> &Path {
        self.dir.path()
    }
}

impl Drop for TestDataDir {
    fn drop(&mut self) {
        let _ = factory_desktop_vault_key::delete_if_present(self.dir.path());
    }
}

#[test]
fn forced_supervisor_exit_kills_process_group_grandchild() {
    let mut supervisor = test_fixture("tests::forced_parent_crash_fixture")
        .spawn()
        .expect("could not start forced-crash supervisor fixture");
    let ports = read_marker(&mut supervisor, "ready ");
    let mut ports = ports.split_whitespace();
    let child_port = ports.next().unwrap().parse::<u16>().unwrap();
    let grandchild_port = ports.next().unwrap().parse::<u16>().unwrap();
    TcpStream::connect((Ipv4Addr::LOCALHOST, child_port)).unwrap();
    TcpStream::connect((Ipv4Addr::LOCALHOST, grandchild_port)).unwrap();

    supervisor.kill().unwrap();
    supervisor.wait().unwrap();

    listener_closes(child_port);
    listener_closes(grandchild_port);
}

// The child never reads its input, so only the parent-death signal on Linux or the job object on
// Windows can stop it. macOS has neither.
#[cfg(not(target_os = "macos"))]
#[test]
fn forced_supervisor_exit_kills_a_child_that_ignores_its_input() {
    let mut supervisor = test_fixture("tests::ended_startup_thread_fixture")
        .spawn()
        .expect("could not start forced-crash supervisor fixture");
    let port = read_marker(&mut supervisor, "ready ")
        .parse::<u16>()
        .unwrap();
    TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap();

    supervisor.kill().unwrap();
    supervisor.wait().unwrap();

    listener_closes(port);
}

#[test]
#[ignore = "requires a desktop staging directory with the packaged Node runtime"]
fn packaged_sidecar_starts_and_stops() {
    let stage = stage();
    let data = TestDataDir::new();
    let (report, reported) = mpsc::channel();
    let mut child = Sidecar::start_with_handlers(
        &stage,
        data.path(),
        None,
        &|| false,
        || panic!("a new data folder needs no upgrade"),
        move |message| {
            let _ = report.send(message);
        },
        || {},
    )
    .unwrap();

    assert!(child.port() > 0);
    let first = reported.recv_timeout(Duration::from_secs(5)).unwrap();
    assert!(
        matches!(&first, PipeMessage::Status(status) if !status.signed_in),
        "{}",
        describe(&first)
    );
    let token = child.channel_token();
    assert_eq!(status(child.port(), "/healthz", None), 404);
    assert_eq!(status(child.port(), "/healthz", Some(&token)), 200);
    assert!(child.stop().unwrap().success());
    drop(child);

    let mut restarted = Sidecar::start(&stage, data.path(), None).unwrap();
    assert!(restarted.stop().unwrap().success());
}

#[test]
#[ignore = "requires a desktop staging directory with the packaged Node runtime"]
fn packaged_server_records_telemetry() {
    let data = TestDataDir::new();
    let mut child = Sidecar::start(&stage(), data.path(), None).unwrap();
    let token = child.channel_token();
    assert_eq!(status(child.port(), "/api/build", Some(&token)), 200);
    assert!(child.stop().unwrap().success());

    let records = fs::read_to_string(data.path().join("telemetry").join("otel.ndjson")).unwrap();
    for name in [r#""server.startup""#, r#""GET /api/build""#] {
        assert!(records.contains(name), "{name} is missing");
    }
}

#[test]
#[ignore = "requires a desktop staging directory with the packaged Node runtime"]
fn second_sidecar_cannot_claim_directory() {
    let stage = stage();
    let data = TestDataDir::new();
    let mut child = Sidecar::start(&stage, data.path(), None).unwrap();

    assert_eq!(
        Sidecar::start(&stage, data.path(), None)
            .err()
            .unwrap()
            .kind(),
        io::ErrorKind::WouldBlock
    );

    assert!(child.stop().unwrap().success());
}

#[test]
#[ignore = "requires a desktop staging directory with the packaged Node runtime"]
fn forced_supervisor_exit_kills_descendants() {
    let data = TestDataDir::new();
    let mut fixture = test_fixture("tests::crash_fixture");
    fixture
        .env("FACTORY_TEST_CRASH_ROOT", data.path())
        .env("FACTORY_TEST_DESKTOP_STAGE", stage());
    let mut fixture = fixture
        .spawn()
        .expect("could not start forced-exit supervisor fixture");
    let sidecar_port = read_marker(&mut fixture, "ready ").parse::<u16>().unwrap();
    assert_eq!(status(sidecar_port, "/healthz", None), 404);

    fixture.kill().unwrap();
    fixture.wait().unwrap();

    listener_closes(sidecar_port);
    let mut restarted = Sidecar::start(&stage(), data.path(), None).unwrap();
    assert!(restarted.stop().unwrap().success());
}

#[test]
#[ignore = "subprocess fixture for the forced supervisor exit test"]
fn crash_fixture() {
    let Some(data) = env::var_os("FACTORY_TEST_CRASH_ROOT") else {
        return;
    };
    let child = Sidecar::start(&stage(), Path::new(&data), None).unwrap();
    println!("ready {}", child.port());
    io::stdout().flush().unwrap();
    thread::sleep(Duration::from_secs(30));
}

#[test]
#[ignore = "subprocess fixture for process-tree cleanup tests"]
fn forced_parent_crash_fixture() {
    if env::var_os("FACTORY_TEST_FIXTURE").is_none() {
        return;
    }
    let mut command = test_fixture("tests::sigterm_group_cleanup_child_fixture");
    command.stdin(Stdio::piped());
    let mut owned = OwnedChild::spawn(command).unwrap();
    let mut output = BufReader::new(owned.take_stdout().unwrap());
    let ports = read_line_marker(&mut output, "ready ");
    println!("ready {ports}");
    io::stdout().flush().unwrap();
    thread::sleep(Duration::from_secs(30));
}

#[cfg(not(target_os = "macos"))]
#[test]
#[ignore = "subprocess fixture for the forced supervisor exit test"]
fn ended_startup_thread_fixture() {
    if env::var_os("FACTORY_TEST_FIXTURE").is_none() {
        return;
    }
    let mut owned = thread::spawn(|| {
        OwnedChild::spawn(test_fixture("tests::descendant_listener_fixture")).unwrap()
    })
    .join()
    .unwrap();
    let mut output = BufReader::new(owned.take_stdout().unwrap());
    let port = read_line_marker(&mut output, "listening ");
    println!("ready {port}");
    io::stdout().flush().unwrap();
    thread::sleep(Duration::from_secs(30));
}

#[test]
#[ignore = "subprocess fixture matching desktop-sidecar SIGTERM and stdin-EOF process-group cleanup"]
fn sigterm_group_cleanup_child_fixture() {
    if env::var_os("FACTORY_TEST_FIXTURE").is_none() {
        return;
    }
    #[cfg(unix)]
    {
        extern "C" fn on_sigterm(_: libc::c_int) {
            let pid = unsafe { libc::getpid() };
            unsafe {
                libc::signal(libc::SIGTERM, libc::SIG_IGN);
                libc::kill(-pid, libc::SIGTERM);
                libc::_exit(0);
            }
        }
        unsafe {
            libc::signal(libc::SIGTERM, on_sigterm as *const () as libc::sighandler_t);
        }
    }
    let parent_listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let mut descendant = test_fixture("tests::descendant_listener_fixture")
        .spawn()
        .expect("could not start descendant fixture");
    let descendant_port = read_marker(&mut descendant, "listening ")
        .parse::<u16>()
        .unwrap();
    println!(
        "ready {} {descendant_port}",
        parent_listener.local_addr().unwrap().port()
    );
    io::stdout().flush().unwrap();
    let mut byte = [0_u8; 1];
    let _ = io::Read::read(&mut io::stdin(), &mut byte);
    #[cfg(unix)]
    unsafe {
        let pid = libc::getpid();
        libc::signal(libc::SIGTERM, libc::SIG_IGN);
        libc::kill(-pid, libc::SIGTERM);
    }
}

#[test]
#[ignore = "subprocess fixture for process-tree cleanup tests"]
fn parent_with_descendant_fixture() {
    if env::var_os("FACTORY_TEST_FIXTURE").is_none() {
        return;
    }
    let parent_listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let mut descendant = test_fixture("tests::descendant_listener_fixture")
        .spawn()
        .expect("could not start descendant fixture");
    let descendant_port = read_marker(&mut descendant, "listening ")
        .parse::<u16>()
        .unwrap();
    println!(
        "ready {} {descendant_port}",
        parent_listener.local_addr().unwrap().port()
    );
    io::stdout().flush().unwrap();
    thread::sleep(Duration::from_secs(30));
}

#[test]
#[ignore = "subprocess fixture for process-tree cleanup tests"]
fn descendant_listener_fixture() {
    if env::var_os("FACTORY_TEST_FIXTURE").is_none() {
        return;
    }
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    println!("listening {}", listener.local_addr().unwrap().port());
    io::stdout().flush().unwrap();
    thread::sleep(Duration::from_secs(30));
}

#[cfg(unix)]
#[test]
#[ignore = "subprocess fixture for Unix umask verification"]
fn umask_fixture() {
    let Some(root) = env::var_os("FACTORY_TEST_UMASK_ROOT") else {
        return;
    };
    fs::write(Path::new(&root).join("private-file"), b"private").unwrap();
    println!("written ok");
    io::stdout().flush().unwrap();
}
