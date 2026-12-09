use std::{
    env, fs,
    io::{self, BufRead, BufReader, Cursor, Read, Write},
    net::{Ipv4Addr, SocketAddrV4, TcpListener, TcpStream},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};

#[cfg(unix)]
use std::sync::atomic::{AtomicI32, Ordering};

use super::{
    Sidecar,
    guardian::{GuardianOptions, environment_is_allowed, run},
    platform::{InstanceLock, OwnedChild, RuntimePaths},
    readiness::read_ready,
    watch_guardian_output,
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
fn node_environment_does_not_inherit_unrelated_credentials() {
    for allowed in [
        "PATH",
        "HOME",
        "APPDATA",
        "DBUS_SESSION_BUS_ADDRESS",
        "FACTORY_REPOSITORY_AUTO_SYNC_COOLDOWN_MS",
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
    ] {
        assert!(!environment_is_allowed(std::ffi::OsStr::new(denied)));
    }
}

#[test]
fn observes_guardian_output_close() {
    let closed = watch_guardian_output(Cursor::new(Vec::<u8>::new()));
    let deadline = Instant::now() + Duration::from_secs(2);
    while !closed.load(std::sync::atomic::Ordering::Acquire) {
        assert!(Instant::now() < deadline, "guardian EOF was not observed");
        thread::sleep(Duration::from_millis(10));
    }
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
        .join("management")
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

#[cfg(any(unix, windows))]
#[test]
fn rejects_linked_guardian_executable() {
    let stage = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let sidecar = stage
        .path()
        .join("dist")
        .join("server")
        .join("management")
        .join("desktop-sidecar.js");
    fs::create_dir_all(sidecar.parent().unwrap()).unwrap();
    fs::write(sidecar, b"sidecar").unwrap();

    #[cfg(windows)]
    let (node, guardian) = (
        stage.path().join("node.exe"),
        stage.path().join("factory-desktop-guardian.exe"),
    );
    #[cfg(unix)]
    let (node, guardian) = {
        fs::create_dir(stage.path().join("bin")).unwrap();
        (
            stage.path().join("bin").join("node"),
            stage.path().join("factory-desktop-guardian"),
        )
    };
    fs::write(node, b"node").unwrap();
    let outside_guardian = outside.path().join("guardian");
    fs::write(&outside_guardian, b"outside").unwrap();
    symlink_file(&outside_guardian, &guardian).unwrap();

    let error = RuntimePaths::resolve(stage.path()).unwrap_err();

    assert_eq!(error.kind(), io::ErrorKind::InvalidData);
    assert_eq!(fs::read(outside_guardian).unwrap(), b"outside");
}

#[test]
fn requires_the_platform_guardian_executable() {
    let stage = tempfile::tempdir().unwrap();
    let sidecar = stage
        .path()
        .join("dist")
        .join("server")
        .join("management")
        .join("desktop-sidecar.js");
    fs::create_dir_all(sidecar.parent().unwrap()).unwrap();
    fs::write(sidecar, b"sidecar").unwrap();

    #[cfg(windows)]
    fs::write(stage.path().join("node.exe"), b"node").unwrap();
    #[cfg(unix)]
    {
        fs::create_dir(stage.path().join("bin")).unwrap();
        fs::write(stage.path().join("bin").join("node"), b"node").unwrap();
    }

    assert_eq!(
        RuntimePaths::resolve(stage.path()).unwrap_err().kind(),
        io::ErrorKind::NotFound
    );
}

#[test]
fn stop_preserves_instance_claim_after_cleanup_failure() {
    let data = tempfile::tempdir().unwrap();
    let lock = InstanceLock::acquire(data.path()).unwrap();
    let mut fixture = test_fixture("tests::cleanup_failure_fixture");
    fixture.env("FACTORY_TEST_CLEANUP_FAILURE", "1");
    let child = OwnedChild::spawn(&mut fixture).unwrap();
    let mut sidecar = Sidecar {
        child,
        control: None,
        lock: Some(lock),
        token: zeroize::Zeroizing::new([0; 32]),
        port: 0,
        guardian_closed: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
    };

    assert_eq!(sidecar.stop().unwrap_err().kind(), io::ErrorKind::Other);
    assert_eq!(
        InstanceLock::acquire(data.path()).unwrap_err().kind(),
        io::ErrorKind::WouldBlock
    );
    drop(sidecar);
    assert_eq!(
        InstanceLock::acquire(data.path()).unwrap_err().kind(),
        io::ErrorKind::WouldBlock
    );
}

fn stage() -> PathBuf {
    env::var_os("FACTORY_TEST_DESKTOP_STAGE")
        .expect("Set FACTORY_TEST_DESKTOP_STAGE")
        .into()
}

fn status(port: u16, native_token: Option<&str>) -> u16 {
    let address = SocketAddrV4::new(Ipv4Addr::LOCALHOST, port);
    let mut pipe = TcpStream::connect_timeout(&address.into(), Duration::from_secs(2)).unwrap();
    pipe.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
    write!(
        pipe,
        "GET /healthz HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\n"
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
        thread::sleep(Duration::from_millis(25));
    }
}

fn test_fixture(name: &str) -> Command {
    let mut command = Command::new(env::current_exe().unwrap());
    command
        .args(["--ignored", "--exact", name, "--nocapture"])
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

#[cfg(unix)]
fn write_process_identity(root: &Path, name: &str) {
    let pid = libc::pid_t::try_from(std::process::id()).unwrap();
    let group = unsafe { libc::getpgrp() };
    let session = unsafe { libc::getsid(0) };
    fs::write(root.join(name), format!("{pid} {group} {session}")).unwrap();
}

#[cfg(unix)]
fn process_identity(root: &Path, name: &str) -> (libc::pid_t, libc::pid_t) {
    let value = fs::read_to_string(root.join(name)).unwrap();
    let mut value = value.split_whitespace();
    (
        value.next().unwrap().parse().unwrap(),
        value.next().unwrap().parse().unwrap(),
    )
}

#[cfg(unix)]
fn process_session(root: &Path, name: &str) -> libc::pid_t {
    fs::read_to_string(root.join(name))
        .unwrap()
        .split_whitespace()
        .nth(2)
        .unwrap()
        .parse()
        .unwrap()
}

#[cfg(unix)]
static TERM_MARKER_FD: AtomicI32 = AtomicI32::new(-1);

#[cfg(unix)]
extern "C" fn record_sigterm(_: libc::c_int) {
    let descriptor = TERM_MARKER_FD.load(Ordering::Relaxed);
    if descriptor >= 0 {
        let marker = b"T";
        let _ = unsafe { libc::write(descriptor, marker.as_ptr().cast(), marker.len()) };
    }
}

#[cfg(unix)]
fn signal_process(process: libc::pid_t, signal: libc::c_int) {
    assert_eq!(unsafe { libc::kill(process, signal) }, 0);
}

#[cfg(unix)]
fn process_exists(process: libc::pid_t) -> bool {
    let result = unsafe { libc::kill(process, 0) };
    if result == 0 {
        return true;
    }
    let error = io::Error::last_os_error().raw_os_error().unwrap();
    assert!(matches!(error, libc::ESRCH | libc::EPERM));
    error == libc::EPERM
}

#[cfg(unix)]
fn wait_for_process_exit(process: libc::pid_t) {
    let deadline = Instant::now() + Duration::from_secs(2);
    while process_exists(process) {
        assert!(Instant::now() < deadline, "process {process} did not exit");
        thread::sleep(Duration::from_millis(25));
    }
}

fn guardian_fixture(root: &Path) -> Command {
    let mut fixture = test_fixture("tests::guardian_process_fixture");
    fixture
        .env("FACTORY_TEST_GUARDIAN_ROOT", root)
        .stdin(Stdio::piped());
    fixture
}

fn tree_ports(root: &Path) -> (u16, u16) {
    let values = fs::read_to_string(root.join("tree-ports")).unwrap();
    let mut values = values.split_whitespace();
    (
        values.next().unwrap().parse().unwrap(),
        values.next().unwrap().parse().unwrap(),
    )
}

#[test]
#[ignore = "requires a desktop staging directory with the packaged Node runtime"]
fn packaged_sidecar_starts_and_stops() {
    let stage = stage();
    let data = tempfile::tempdir().unwrap();
    let mut child = Sidecar::start(&stage, data.path(), None).unwrap();

    assert!(child.port() > 0);
    assert_eq!(status(child.port(), None), 404);
    assert_eq!(
        status(child.port(), Some(child.channel_token().as_str())),
        200
    );
    assert!(child.stop().unwrap().success());
    drop(child);

    let mut restarted = Sidecar::start(&stage, data.path(), None).unwrap();
    assert!(restarted.stop().unwrap().success());
}

#[test]
#[ignore = "requires a desktop staging directory with the packaged Node runtime"]
fn second_sidecar_cannot_claim_directory() {
    let stage = stage();
    let data = tempfile::tempdir().unwrap();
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
    let data = tempfile::tempdir().unwrap();
    let mut fixture = test_fixture("tests::crash_fixture");
    fixture
        .env("FACTORY_TEST_CRASH_ROOT", data.path())
        .env("FACTORY_TEST_DESKTOP_STAGE", stage());
    let mut fixture = fixture
        .spawn()
        .expect("could not start forced-exit supervisor fixture");
    let sidecar_port = read_marker(&mut fixture, "ready ").parse::<u16>().unwrap();
    assert_eq!(status(sidecar_port, None), 404);

    fixture.kill().unwrap();
    fixture.wait().unwrap();

    listener_closes(sidecar_port);
    let mut restarted = Sidecar::start(&stage(), data.path(), None).unwrap();
    assert!(restarted.stop().unwrap().success());
}

#[test]
fn guardian_ownership_precedes_private_frame() {
    let root = tempfile::tempdir().unwrap();
    let data = tempfile::tempdir().unwrap();
    let lock = InstanceLock::acquire(data.path()).unwrap();
    let mut command = guardian_fixture(root.path());
    let mut owned = OwnedChild::spawn(&mut command).unwrap();
    let mut output = BufReader::new(owned.take_stdout().unwrap());

    read_line_marker(&mut output, "guardian ");
    assert!(!root.path().join("node-started").exists());
    let mut control = owned.take_stdin().unwrap();
    control.write_all(&[7; 64]).unwrap();
    control.flush().unwrap();
    read_line_marker(&mut output, "ready ");
    let (node_port, descendant_port) = tree_ports(root.path());
    TcpStream::connect((Ipv4Addr::LOCALHOST, node_port)).unwrap();
    TcpStream::connect((Ipv4Addr::LOCALHOST, descendant_port)).unwrap();

    drop(control);
    assert!(owned.stop_tree(Duration::from_secs(10)).unwrap().success());
    listener_closes(node_port);
    listener_closes(descendant_port);
    drop(lock);
    assert!(InstanceLock::acquire(data.path()).is_ok());
}

#[cfg(unix)]
#[test]
fn guardian_and_node_share_owned_process_group() {
    use std::os::unix::fs::PermissionsExt;

    let root = tempfile::tempdir().unwrap();
    let data = tempfile::tempdir().unwrap();
    let lock = InstanceLock::acquire(data.path()).unwrap();
    let mut command = guardian_fixture(root.path());
    let mut owned = OwnedChild::spawn(&mut command).unwrap();
    let mut output = BufReader::new(owned.take_stdout().unwrap());

    read_line_marker(&mut output, "guardian ");
    let mut control = owned.take_stdin().unwrap();
    control.write_all(&[7; 64]).unwrap();
    control.flush().unwrap();
    read_line_marker(&mut output, "ready ");
    let (node_port, descendant_port) = tree_ports(root.path());
    let guardian = process_identity(root.path(), "guardian-process");
    let node = process_identity(root.path(), "node-process");
    assert_eq!(
        fs::metadata(root.path().join("node-private"))
            .unwrap()
            .permissions()
            .mode()
            & 0o077,
        0
    );

    drop(control);
    assert!(owned.stop_tree(Duration::from_secs(10)).unwrap().success());
    listener_closes(node_port);
    listener_closes(descendant_port);
    drop(lock);
    assert!(InstanceLock::acquire(data.path()).is_ok());

    assert_eq!(guardian.0, guardian.1);
    assert_ne!(guardian.0, node.0);
    assert_eq!(guardian.1, node.1);
}

#[test]
fn guardian_exits_when_node_exits_while_control_remains_open() {
    let root = tempfile::tempdir().unwrap();
    let data = tempfile::tempdir().unwrap();
    let lock = InstanceLock::acquire(data.path()).unwrap();
    let mut command = guardian_fixture(root.path());
    command.env("FACTORY_TEST_NODE_EXITS_AFTER_READY", "1");
    let mut owned = OwnedChild::spawn(&mut command).unwrap();
    let mut output = BufReader::new(owned.take_stdout().unwrap());

    read_line_marker(&mut output, "guardian ");
    let mut control = owned.take_stdin().unwrap();
    control.write_all(&[8; 64]).unwrap();
    control.flush().unwrap();
    read_line_marker(&mut output, "ready ");
    let (node_port, descendant_port) = tree_ports(root.path());
    let node_exit_deadline = Instant::now() + Duration::from_secs(2);
    while !root.path().join("node-exiting").exists() {
        assert!(
            Instant::now() < node_exit_deadline,
            "Node fixture did not begin exiting"
        );
        thread::sleep(Duration::from_millis(25));
    }
    let deadline = Instant::now() + Duration::from_secs(5);
    while !owned.has_exited().unwrap() {
        assert!(Instant::now() < deadline, "guardian survived Node exit");
        thread::sleep(Duration::from_millis(25));
    }

    listener_closes(node_port);
    listener_closes(descendant_port);
    drop(control);
    drop(lock);
}

#[cfg(unix)]
#[test]
fn guardian_kills_descendants_after_clean_node_exit() {
    assert_guardian_kills_descendant_after_clean_node_exit(false);
}

#[cfg(target_os = "linux")]
#[test]
fn guardian_kills_reparented_descendants_from_separate_sessions() {
    assert_guardian_kills_descendant_after_clean_node_exit(true);
}

#[cfg(target_os = "linux")]
#[test]
fn outer_reaper_kills_adopted_descendants_from_separate_sessions() {
    let root = tempfile::tempdir().unwrap();
    super::install_subreaper().unwrap();
    let mut command = test_fixture("tests::reaper_parent_fixture");
    command.env("FACTORY_TEST_GUARDIAN_ROOT", root.path());
    let mut owned = OwnedChild::spawn_with_reaper(&mut command).unwrap();
    let mut output = BufReader::new(owned.take_stdout().unwrap());

    let ports = read_line_marker(&mut output, "ready ");
    let mut ports = ports.split_whitespace();
    let owned_port = ports.next().unwrap().parse::<u16>().unwrap();
    let external_port = ports.next().unwrap().parse::<u16>().unwrap();
    TcpStream::connect((Ipv4Addr::LOCALHOST, owned_port)).unwrap();
    TcpStream::connect((Ipv4Addr::LOCALHOST, external_port)).unwrap();

    assert!(
        owned
            .stop_tree(Duration::from_millis(100))
            .unwrap()
            .success()
    );
    listener_closes(owned_port);
    let external = SocketAddrV4::new(Ipv4Addr::LOCALHOST, external_port).into();
    assert!(
        TcpStream::connect_timeout(&external, Duration::from_millis(250)).is_ok(),
        "desktop cleanup killed an unrelated external process"
    );
    signal_process(
        process_identity(root.path(), "descendant-process").0,
        libc::SIGKILL,
    );
    listener_closes(external_port);
}

#[cfg(unix)]
fn assert_guardian_kills_descendant_after_clean_node_exit(separate_session: bool) {
    use std::os::unix::process::CommandExt;

    let root = tempfile::tempdir().unwrap();
    let mut command = guardian_fixture(root.path());
    command.env("FACTORY_TEST_DESCENDANT_IGNORES_TERM", "1");
    if separate_session {
        command.env("FACTORY_TEST_DESCENDANT_OWN_SESSION", "1");
    } else {
        command.env("FACTORY_TEST_DESCENDANT_OWN_GROUP", "1");
    }
    unsafe {
        command.pre_exec(|| {
            if libc::setsid() == -1 {
                Err(io::Error::last_os_error())
            } else {
                Ok(())
            }
        });
    }
    let mut guardian = command.spawn().unwrap();
    let mut output = BufReader::new(guardian.stdout.take().unwrap());

    read_line_marker(&mut output, "guardian ");
    let mut control = guardian.stdin.take().unwrap();
    control.write_all(&[8; 64]).unwrap();
    control.flush().unwrap();
    read_line_marker(&mut output, "ready ");
    let (node_port, descendant_port) = tree_ports(root.path());
    let guardian_identity = process_identity(root.path(), "guardian-process");
    let node = process_identity(root.path(), "node-process");
    let descendant = process_identity(root.path(), "descendant-process");
    assert_eq!(guardian_identity.0, guardian_identity.1);
    assert_eq!(guardian_identity.1, node.1);
    assert_ne!(guardian_identity.1, descendant.1);
    assert_eq!(
        process_session(root.path(), "guardian-process"),
        process_session(root.path(), "node-process")
    );
    if separate_session {
        assert_ne!(
            process_session(root.path(), "guardian-process"),
            process_session(root.path(), "descendant-process")
        );
    } else {
        assert_eq!(
            process_session(root.path(), "guardian-process"),
            process_session(root.path(), "descendant-process")
        );
    }

    drop(control);
    assert!(guardian.wait().unwrap().success());
    listener_closes(node_port);
    let address = SocketAddrV4::new(Ipv4Addr::LOCALHOST, descendant_port).into();
    let deadline = Instant::now() + Duration::from_secs(2);
    let mut survived = TcpStream::connect_timeout(&address, Duration::from_millis(100)).is_ok();
    while survived && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(25));
        survived = TcpStream::connect_timeout(&address, Duration::from_millis(100)).is_ok();
    }
    if survived {
        signal_process(descendant.0, libc::SIGKILL);
        listener_closes(descendant_port);
    }

    assert!(
        !survived,
        "guardian exit left a Node descendant listener alive"
    );
    listener_closes(descendant_port);
}

#[cfg(unix)]
#[test]
fn stop_tree_kills_term_ignoring_descendant_after_leader_exit() {
    let root = tempfile::tempdir().unwrap();
    let data = tempfile::tempdir().unwrap();
    let lock = InstanceLock::acquire(data.path()).unwrap();
    let mut command = guardian_fixture(root.path());
    command.env("FACTORY_TEST_DESCENDANT_IGNORES_TERM", "1");
    let mut owned = OwnedChild::spawn(&mut command).unwrap();
    let mut output = BufReader::new(owned.take_stdout().unwrap());

    read_line_marker(&mut output, "guardian ");
    let mut control = owned.take_stdin().unwrap();
    control.write_all(&[8; 64]).unwrap();
    control.flush().unwrap();
    read_line_marker(&mut output, "ready ");
    let (node_port, descendant_port) = tree_ports(root.path());
    let guardian = process_identity(root.path(), "guardian-process");
    let node = process_identity(root.path(), "node-process");
    let descendant = process_identity(root.path(), "descendant-process");
    assert_eq!(guardian.0, guardian.1);
    assert_eq!(guardian.1, node.1);
    assert_eq!(guardian.1, descendant.1);

    signal_process(node.0, libc::SIGTERM);
    drop(control);
    wait_for_process_exit(node.0);

    assert!(owned.stop_tree(Duration::from_secs(3)).unwrap().success());
    listener_closes(node_port);
    listener_closes(descendant_port);
    listener_closes(node_port);
    listener_closes(descendant_port);
    assert_eq!(
        fs::metadata(root.path().join("descendant-term"))
            .unwrap()
            .len(),
        0
    );
    drop(lock);
    assert!(InstanceLock::acquire(data.path()).is_ok());
}

#[test]
fn forced_supervisor_exit_kills_guardian_descendants() {
    let root = tempfile::tempdir().unwrap();
    let data = tempfile::tempdir().unwrap();
    let mut fixture = test_fixture("tests::guardian_crash_fixture");
    fixture
        .env("FACTORY_TEST_GUARDIAN_ROOT", root.path())
        .env("FACTORY_TEST_CRASH_ROOT", data.path())
        .env("FACTORY_TEST_NODE_IGNORE_CONTROL", "1");
    let mut fixture = fixture
        .spawn()
        .expect("could not start guardian supervisor fixture");
    let ports = read_marker(&mut fixture, "ready ");
    let mut ports = ports.split_whitespace();
    let node_port = ports.next().unwrap().parse::<u16>().unwrap();
    let descendant_port = ports.next().unwrap().parse::<u16>().unwrap();
    TcpStream::connect((Ipv4Addr::LOCALHOST, node_port)).unwrap();
    TcpStream::connect((Ipv4Addr::LOCALHOST, descendant_port)).unwrap();

    fixture.kill().unwrap();
    fixture.wait().unwrap();

    listener_closes(node_port);
    listener_closes(descendant_port);
    InstanceLock::acquire(data.path()).unwrap();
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
#[ignore = "subprocess fixture for the forced supervisor exit test"]
fn descendant_listener_fixture() {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    println!("listening {}", listener.local_addr().unwrap().port());
    io::stdout().flush().unwrap();
    thread::sleep(Duration::from_secs(30));
}

#[cfg(target_os = "linux")]
#[test]
#[ignore = "subprocess fixture for the outer subreaper cleanup test"]
fn reaper_parent_fixture() {
    use std::os::unix::process::CommandExt;

    let Some(root) = env::var_os("FACTORY_TEST_GUARDIAN_ROOT") else {
        return;
    };
    let root = PathBuf::from(root);
    let mut owned = test_fixture("tests::term_ignoring_descendant_fixture");
    owned.env("FACTORY_TEST_GUARDIAN_ROOT", &root).env(
        "FACTORY_DESKTOP_PROCESS_SCOPE",
        unsafe { libc::getsid(0) }.to_string(),
    );
    unsafe {
        owned.pre_exec(|| {
            if libc::setsid() == -1 {
                Err(io::Error::last_os_error())
            } else {
                Ok(())
            }
        });
    }
    let mut owned = owned.spawn().unwrap();
    let owned_port = read_marker(&mut owned, "listening ");

    let mut external = test_fixture("tests::term_ignoring_descendant_fixture");
    external.env("FACTORY_TEST_GUARDIAN_ROOT", &root);
    unsafe {
        external.pre_exec(|| {
            if libc::setsid() == -1 {
                Err(io::Error::last_os_error())
            } else {
                Ok(())
            }
        });
    }
    let mut external = external.spawn().unwrap();
    let external_port = read_marker(&mut external, "listening ");
    println!("ready {owned_port} {external_port}");
    io::stdout().flush().unwrap();
}

#[test]
#[ignore = "exec'd guardian fixture for the non-packaged lifecycle tests"]
fn guardian_process_fixture() {
    let Some(root) = env::var_os("FACTORY_TEST_GUARDIAN_ROOT") else {
        return;
    };
    let root = PathBuf::from(root);
    #[cfg(unix)]
    write_process_identity(&root, "guardian-process");
    println!("guardian owned");
    io::stdout().flush().unwrap();
    run(GuardianOptions {
        node: env::current_exe().unwrap(),
        stage: root,
        node_args: vec![
            "--ignored".into(),
            "--exact".into(),
            "tests::guardian_node_fixture".into(),
            "--nocapture".into(),
        ],
    })
    .unwrap();
}

#[test]
#[ignore = "subprocess Node fixture for the non-packaged guardian lifecycle tests"]
fn guardian_node_fixture() {
    let Some(root) = env::var_os("FACTORY_TEST_GUARDIAN_ROOT") else {
        return;
    };
    let root = PathBuf::from(root);
    let mut frame = [0; 64];
    io::stdin().read_exact(&mut frame).unwrap();
    #[cfg(unix)]
    write_process_identity(&root, "node-process");
    fs::write(root.join("node-started"), b"started").unwrap();
    #[cfg(unix)]
    fs::write(root.join("node-private"), b"private").unwrap();
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let mut descendant_command = if env::var_os("FACTORY_TEST_DESCENDANT_IGNORES_TERM").is_some() {
        test_fixture("tests::term_ignoring_descendant_fixture")
    } else {
        test_fixture("tests::descendant_listener_fixture")
    };
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;

        descendant_command.env("FACTORY_TEST_GUARDIAN_ROOT", &root);
        if env::var_os("FACTORY_TEST_DESCENDANT_OWN_SESSION").is_some() {
            unsafe {
                descendant_command.pre_exec(|| {
                    if libc::setsid() == -1 {
                        Err(io::Error::last_os_error())
                    } else {
                        Ok(())
                    }
                });
            }
        } else if env::var_os("FACTORY_TEST_DESCENDANT_OWN_GROUP").is_some() {
            descendant_command.process_group(0);
        }
    }
    let mut descendant = descendant_command
        .spawn()
        .expect("could not start real descendant listener fixture");
    let descendant_port = read_marker(&mut descendant, "listening ")
        .parse::<u16>()
        .unwrap();
    let node_port = listener.local_addr().unwrap().port();
    fs::write(
        root.join("tree-ports"),
        format!("{node_port} {descendant_port}"),
    )
    .unwrap();
    println!("ready {node_port}");
    io::stdout().flush().unwrap();
    if env::var_os("FACTORY_TEST_NODE_EXITS_AFTER_READY").is_some() {
        fs::write(root.join("node-exiting"), b"exiting").unwrap();
        return;
    }
    if env::var_os("FACTORY_TEST_NODE_IGNORE_CONTROL").is_none() {
        let mut byte = [0];
        while io::stdin().read(&mut byte).unwrap() != 0 {}
    } else {
        thread::sleep(Duration::from_secs(30));
    }
}

#[cfg(unix)]
#[test]
#[ignore = "subprocess fixture for the process-group cleanup test"]
fn term_ignoring_descendant_fixture() {
    use std::os::fd::AsRawFd;

    #[cfg(target_os = "linux")]
    assert_eq!(unsafe { libc::prctl(libc::PR_SET_DUMPABLE, 1, 0, 0, 0) }, 0);
    let Some(root) = env::var_os("FACTORY_TEST_GUARDIAN_ROOT") else {
        return;
    };
    let root = PathBuf::from(root);
    let marker = fs::OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .open(root.join("descendant-term"))
        .unwrap();
    TERM_MARKER_FD.store(marker.as_raw_fd(), Ordering::Relaxed);
    let previous = unsafe {
        libc::signal(
            libc::SIGTERM,
            record_sigterm as *const () as libc::sighandler_t,
        )
    };
    assert_ne!(previous, libc::SIG_ERR);
    write_process_identity(&root, "descendant-process");
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    println!("listening {}", listener.local_addr().unwrap().port());
    io::stdout().flush().unwrap();
    thread::sleep(Duration::from_secs(30));
}

#[test]
#[ignore = "subprocess fixture that owns the full guardian and Node tree"]
fn guardian_crash_fixture() {
    let Some(root) = env::var_os("FACTORY_TEST_GUARDIAN_ROOT") else {
        return;
    };
    let Some(data) = env::var_os("FACTORY_TEST_CRASH_ROOT") else {
        return;
    };
    let root = PathBuf::from(root);
    let _lock = InstanceLock::acquire(Path::new(&data)).unwrap();
    let mut command = guardian_fixture(&root);
    let mut owned = OwnedChild::spawn(&mut command).unwrap();
    let mut output = BufReader::new(owned.take_stdout().unwrap());
    read_line_marker(&mut output, "guardian ");
    let mut control = owned.take_stdin().unwrap();
    control.write_all(&[9; 64]).unwrap();
    control.flush().unwrap();
    read_line_marker(&mut output, "ready ");
    let (node_port, descendant_port) = tree_ports(&root);
    println!("ready {node_port} {descendant_port}");
    io::stdout().flush().unwrap();
    thread::sleep(Duration::from_secs(30));
}

#[test]
#[ignore = "subprocess fixture for the cleanup-failure lock test"]
fn cleanup_failure_fixture() {
    if env::var_os("FACTORY_TEST_CLEANUP_FAILURE").is_some() {
        std::process::exit(1);
    }
}
