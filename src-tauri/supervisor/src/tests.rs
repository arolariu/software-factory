use std::{
    cell::RefCell,
    env, fs,
    io::{self, BufRead, BufReader, Read as _, Write},
    net::{Ipv4Addr, SocketAddrV4, TcpListener, TcpStream},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Arc, atomic::AtomicBool, mpsc},
    thread,
    time::{Duration, Instant},
};

use factory_desktop_protocol::{
    Ended, ItemKind, MAX_LINE_BYTES, Outcome, PipeMessage, PortalPath, Status, WaitingItem,
};
use factory_desktop_vault_key::VaultKey;

use super::{
    EndedBeforeReady, Ready, Sidecar, describe, environment_is_allowed,
    output::read_messages,
    platform::{InstanceLock, OwnedChild, RuntimePaths},
    readiness::{read_first_status, read_key_request, read_ready},
    sidecar_command, start_process, wait_for_status, watch_sidecar_output,
};

/// A server's first status, while nobody is signed in.
const STATUS: &str = r#"{"v":1,"type":"status","data":{"signedIn":false,"waiting":[],"waitingTotal":0,"inProgress":0,"localSessions":0}}"#;
const ENDED: &str = r#"{"v":1,"type":"ended","data":{"id":"run:9c","kind":"run","outcome":"failed","label":"Run failed","title":"Secret title","place":"acme/web-portal #198","href":"/runs/9c"}}"#;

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
        (b"error upgrade\n".as_slice(), "Database upgrade blocked"),
        (b"error cleanup\n".as_slice(), "Credential cleanup failed"),
        (
            b"error startup\n".as_slice(),
            "Factory sidecar could not start",
        ),
    ];
    for (frame, expected) in errors {
        let error = read_ready(frame).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::Other);
        assert!(error.to_string().contains(expected));
    }

    assert_eq!(read_ready(&b"ready 1\n"[..]).unwrap(), 1);
    assert_eq!(read_ready(&b"ready 65535\n"[..]).unwrap(), 65_535);
    for invalid in [
        b"ready 0\n".as_slice(),
        b"ready 01\n".as_slice(),
        b"ready 65536\n".as_slice(),
        b"ready 1 \n".as_slice(),
        b"error unexpected provider text\n".as_slice(),
    ] {
        let error = read_ready(invalid).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        assert!(!error.to_string().contains("provider text"));
    }
}

#[test]
fn only_an_explicit_preflight_can_request_a_new_key() {
    read_key_request(b"key\n".as_slice()).unwrap();
    assert!(read_ready(b"key\n".as_slice()).is_err());
    assert!(read_key_request(b"ready 1234\n".as_slice()).is_err());
    assert!(read_key_request(b"key other\n".as_slice()).is_err());
    let error = read_key_request(b"error cleanup\n".as_slice()).unwrap_err();
    assert!(error.to_string().contains("Credential cleanup failed"));
}

#[test]
fn rejects_oversized_readiness() {
    let mut frame = vec![b'x'; 33];
    frame.push(b'\n');
    let error = read_ready(frame.as_slice()).unwrap_err();

    assert_eq!(error.kind(), io::ErrorKind::InvalidData);
    assert_eq!(error.to_string(), "Invalid desktop readiness frame.");
}

#[test]
fn keeps_the_line_that_follows_ready() {
    let text = format!("ready 4321\n{STATUS}\n");
    let mut pipe = BufReader::new(text.as_bytes());
    assert_eq!(read_ready(&mut pipe).unwrap(), 4321);
    assert!(matches!(
        read_first_status(&mut pipe).unwrap(),
        PipeMessage::Status(_)
    ));
}

/// A status that takes this many bytes. Spaces after a message don't change it.
fn long_status(length: usize) -> String {
    format!("{STATUS}{}", " ".repeat(length - STATUS.len()))
}

#[test]
fn a_start_without_a_version_1_status_fails() {
    let too_long = long_status(MAX_LINE_BYTES) + "\n";
    let too_late = format!("{ENDED}\n{STATUS}\n");
    for line in [
        "hello\n",
        "{\"v\":2,\"type\":\"status\",\"data\":{}}\n",
        ENDED,
        "{\"v\":1,\"type\":\"status\",\"data\":{}}\n",
        "{\"v\":1,\"type\":\"metrics\",\"data\":{}}\n",
        "error startup\n",
        "\n",
        &too_long,
        &too_late,
    ] {
        let error = read_first_status(&mut line.as_bytes()).unwrap_err();
        assert!(
            error.to_string().contains("Invalid desktop readiness"),
            "{line}"
        );
    }
}

#[test]
fn a_pipe_that_ends_before_the_first_status_has_no_wrong_line() {
    // The second one ended in the middle of its status.
    for output in ["", &STATUS[..STATUS.len() - 1]] {
        let error = read_first_status(output.as_bytes()).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::UnexpectedEof, "{output}");
    }
}

#[test]
fn a_server_that_stays_silent_after_ready_is_not_this_apps() {
    let (output, _open) = io::pipe().unwrap();
    let error = wait_for_status(BufReader::new(output), Duration::from_millis(1))
        .err()
        .unwrap();
    assert_eq!(error.kind(), io::ErrorKind::InvalidData);
    assert!(error.to_string().contains("Invalid desktop readiness"));
}

/// Every message in this output.
fn messages(output: &str) -> Vec<PipeMessage> {
    messages_in(output.as_bytes())
}

fn messages_in(output: impl BufRead) -> Vec<PipeMessage> {
    let mut messages = Vec::new();
    read_messages(output, |message| messages.push(message));
    messages
}

/// A message of a type that isn't known here. The name is already written as JSON.
fn unknown(name: &str) -> String {
    format!("{{\"v\":1,\"type\":\"{name}\",\"data\":{{}}}}\n")
}

fn portal_path(path: &str) -> PortalPath {
    path.to_owned().try_into().unwrap()
}

fn status_with(title: &str, waiting_total: u32) -> PipeMessage {
    PipeMessage::Status(Status {
        signed_in: true,
        waiting: vec![WaitingItem {
            id: "run:3f:plan".into(),
            kind: ItemKind::Run,
            decision: true,
            label: "Plan approval".into(),
            title: title.into(),
            place: "acme/web-portal #214".into(),
            href: portal_path("/runs/3f#pending-plan"),
            list_href: portal_path("/overview"),
        }],
        waiting_total,
        in_progress: 1,
        local_sessions: 0,
    })
}

fn ended(kind: ItemKind, outcome: Outcome, title: &str) -> PipeMessage {
    PipeMessage::Ended(Ended {
        id: "run:9c".into(),
        kind,
        outcome,
        label: "Run failed".into(),
        title: title.into(),
        place: "acme/web-portal #198".into(),
        href: portal_path("/runs/9c"),
    })
}

fn ended_with(title: &str) -> PipeMessage {
    ended(ItemKind::Run, Outcome::Failed, title)
}

#[test]
fn skips_what_it_cannot_read_and_carries_on() {
    let long = "x".repeat(MAX_LINE_BYTES + 1);
    let text =
        format!("not json\n{long}\n{{\"v\":1,\"type\":\"metrics\",\"data\":{{}}}}\n{STATUS}\n");
    assert_eq!(messages(&text).len(), 1);
}

#[test]
fn a_line_can_be_as_long_as_the_contract_allows() {
    // The limit includes the line break.
    let longest = long_status(MAX_LINE_BYTES - 1);
    assert_eq!(messages(&format!("{longest}\n{ENDED}\n")).len(), 2);
    let one_byte_more = messages(&format!("{longest} \n{ENDED}\n"));
    assert!(matches!(one_byte_more[..], [PipeMessage::Ended(_)]));
}

#[test]
fn a_line_far_beyond_the_limit_is_still_one_line() {
    // Its end would pass for a message.
    let output = io::repeat(b'x')
        .take(64 * MAX_LINE_BYTES as u64)
        .chain(io::Cursor::new(format!("{STATUS}\n{ENDED}\n")));
    let read = messages_in(BufReader::new(output));
    assert!(matches!(read[..], [PipeMessage::Ended(_)]));
}

#[test]
fn the_last_line_needs_no_line_break() {
    assert_eq!(messages(&format!("{ENDED}\n{STATUS}")).len(), 2);
    // Its server ended in the middle of it.
    let cut_off = &STATUS[..STATUS.len() - 1];
    assert_eq!(messages(&format!("{ENDED}\n{cut_off}")).len(), 1);
    for length in [MAX_LINE_BYTES - 1, MAX_LINE_BYTES, MAX_LINE_BYTES + 1] {
        let endless = "x".repeat(length);
        assert_eq!(messages(&format!("{ENDED}\n{endless}")).len(), 1);
    }
}

#[test]
fn bytes_that_are_not_text_are_one_skipped_line() {
    let (before, after) = ENDED.split_once("Secret").unwrap();
    let broken_title = [before.as_bytes(), b"\xff", after.as_bytes()].concat();
    let output = [
        b"\xff\xfe".as_slice(),
        ENDED.as_bytes(),
        &broken_title,
        STATUS.as_bytes(),
    ]
    .join(&b'\n');
    let read = messages_in(output.as_slice());
    assert!(matches!(
        read[..],
        [PipeMessage::Ended(_), PipeMessage::Status(_)]
    ));
}

#[test]
fn the_log_never_holds_a_title() {
    assert_eq!(
        describe(&status_with("Secret title", 3)),
        "status: 3 waiting, 1 in progress, 0 local sessions"
    );
    assert_eq!(describe(&ended_with("Secret title")), "ended: run failed");
}

#[test]
fn describes_an_ending_by_its_kind_and_outcome() {
    for (kind, outcome, expected) in [
        (ItemKind::Job, Outcome::Finished, "ended: job finished"),
        (
            ItemKind::Discussion,
            Outcome::Finished,
            "ended: discussion finished",
        ),
        // A kind that isn't known here.
        (ItemKind::Other, Outcome::Failed, "ended: something failed"),
    ] {
        assert_eq!(describe(&ended(kind, outcome, "Secret title")), expected);
    }
}

thread_local! {
    static LOG: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
}

/// Keeps what's logged apart by thread, so each test finds only its own.
struct Recorder;

impl log::Log for Recorder {
    fn enabled(&self, _: &log::Metadata) -> bool {
        true
    }

    fn log(&self, record: &log::Record) {
        let line = format!("{} {}", record.level(), record.args());
        LOG.with_borrow_mut(|lines| lines.push(line));
    }

    fn flush(&self) {}
}

/// What the log says about this output.
fn logged(output: &str) -> Vec<String> {
    logged_by(|| {
        messages(output);
    })
}

fn logged_by(act: impl FnOnce()) -> Vec<String> {
    // Another test may have set it already.
    let _ = log::set_logger(&Recorder);
    log::set_max_level(log::LevelFilter::Info);
    LOG.take();
    act();
    LOG.take()
}

#[test]
fn the_log_says_why_a_line_was_skipped_but_not_what_was_in_it() {
    let long = "Secret title".repeat(MAX_LINE_BYTES);
    let cut_off = &ENDED[..ENDED.len() - 1];
    let output = format!(
        "{STATUS}\n{ENDED}\nSecret title\n{long}\n{{\"v\":2,\"title\":\"Secret title\"}}\n{cut_off}"
    );
    assert_eq!(
        logged(&output),
        [
            "WARN The app skipped a line from the server: not a JSON object (1 so far).",
            "WARN The app skipped a line from the server: too long (2 so far).",
            "WARN The app skipped a line from the server: unsupported version (3 so far).",
            "WARN The app skipped a line from the server: cut off (4 so far).",
        ]
    );
}

#[test]
fn the_log_says_what_came_instead_of_the_first_status() {
    for (line, reason) in [
        ("Secret title\n", "not a JSON object"),
        ("{\"v\":2}\n", "unsupported version"),
        (ENDED, "another message"),
    ] {
        let lines = logged_by(|| {
            read_first_status(line.as_bytes()).unwrap_err();
        });
        let expected =
            format!("WARN The server has to begin with a status, but it didn't: {reason}.");
        assert_eq!(lines, [expected]);
    }
    // An end has nothing to do with the installation.
    assert!(logged_by(|| assert!(read_first_status(&b""[..]).is_err())).is_empty());
}

#[test]
fn the_log_names_an_unknown_type_once_per_start_escaped_and_short() {
    let long = "x".repeat(100_000);
    let output = [
        unknown("metrics"),
        unknown("metrics"),
        unknown(r"a\n\u202e\u00e9"),
        unknown(&long),
    ]
    .concat();
    let line = |name: &str| {
        format!(
            "WARN The app skipped a message from the server: it doesn't know the type \"{name}\"."
        )
    };
    for _start in ["first", "second"] {
        assert_eq!(
            logged(&output),
            [
                line("metrics"),
                line(r"a\n\u{202e}\u{e9}"),
                line(&long[..64])
            ]
        );
    }
}

#[test]
fn a_server_that_sends_only_garbage_does_not_fill_the_log() {
    let lines = logged(&"garbage\n".repeat(1_000));
    // The first ten, the 100th and the 1,000th.
    assert_eq!(lines.len(), 12, "{lines:#?}");
    assert!(lines[9].contains("(10 so far)"), "{lines:#?}");
    assert!(lines[11].contains("(1000 so far)"), "{lines:#?}");

    let new_types: String = (0..1_000).map(|n| unknown(&n.to_string())).collect();
    assert_eq!(logged(&new_types).len(), 10);
}

#[test]
fn node_environment_does_not_inherit_unrelated_credentials() {
    for allowed in [
        "PATH",
        "HOME",
        "APPDATA",
        "DBUS_SESSION_BUS_ADDRESS",
        "FACTORY_REPOSITORY_AUTO_SYNC_COOLDOWN_MS",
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
        .join("slices")
        .join("settings")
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

#[test]
fn each_start_gets_exactly_its_own_arguments() {
    let stage = tempfile::tempdir().unwrap();
    let node = if cfg!(windows) {
        "node.exe"
    } else {
        "bin/node"
    };
    for file in [node, "dist/server/slices/settings/desktop-sidecar.js"] {
        let file = stage.path().join(file);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, b"").unwrap();
    }
    let runtime = RuntimePaths::resolve(stage.path()).unwrap();
    let script = runtime.sidecar().to_str().unwrap();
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

/// A channel token that is one line, so that a shell can read it.
const TOKEN: &[u8; 32] = b"0123456789012345678901234567890\n";

/// What the stand-in for the server does once it has said everything.
#[derive(Clone, Copy, PartialEq)]
enum Then {
    /// After an error it takes a moment, like the real one, which still has its own record to write.
    Ends,
    /// It waits for its input to close, and ends then.
    Stays,
}

/// Stands in for the server. It reads its token and says this. It ends with exit code 3.
fn fake_server(root: &Path, says: &str, then: Then) -> Command {
    let lines = root.join("lines");
    fs::write(&lines, says).unwrap();
    let is_error = says.starts_with("error");
    let mut command;
    if cfg!(windows) {
        command = Command::new("cmd");
        // A space before the first `&` would be a prompt, and end up in the output.
        command.args(["/c", "set", "/p", "token=&type"]).arg(lines);
        if then == Then::Stays {
            command.args(["&findstr", "x", ">nul"]);
        } else if is_error {
            command.args(["&ping", "-n", "2", "127.0.0.1", ">nul"]);
        }
        command.args(["&exit", "3"]);
    } else {
        let wait = match then {
            Then::Stays => "cat >/dev/null",
            Then::Ends if is_error => "sleep 1",
            Then::Ends => ":",
        };
        let script = format!(r#"read -r token; cat "$0"; {wait}; exit 3"#);
        command = Command::new("sh");
        command.arg("-c").arg(script).arg(lines);
    }
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    command
}

/// Starts it, with the vault-key check or without.
fn start(root: &Path, says: &str, then: Then, checks_key: bool, token: &[u8]) -> io::Result<Ready> {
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
    start_process(command, token, load_key)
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
            input,
            output,
            port,
            status,
        } = start(root.path(), &says, Then::Stays, checks_key, TOKEN).unwrap();
        assert_eq!(port, 4321);
        assert!(matches!(status, PipeMessage::Status(_)));

        drop(input);
        assert!(matches!(messages_in(output)[..], [PipeMessage::Ended(_)]));
        let end = child.stop_tree(Duration::from_secs(5)).unwrap();
        assert_eq!(end.code(), Some(3));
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
        ("key\n", false),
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
