use std::{
    env, fs,
    io::{self, BufRead, BufReader, Write},
    net::{Ipv4Addr, SocketAddrV4, TcpListener, TcpStream},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};

use super::{
    Sidecar,
    platform::{InstanceLock, OwnedChild, RuntimePaths},
    readiness::read_ready,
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

fn read_marker(child: &mut Child, marker: &str) -> String {
    BufReader::new(child.stdout.take().unwrap())
        .lines()
        .map_while(Result::ok)
        .find_map(|line| line.strip_prefix(marker).map(str::to_owned))
        .unwrap_or_else(|| panic!("fixture did not report {marker}"))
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
    let ports = read_marker(&mut fixture, "ready ");
    let mut ports = ports.split_whitespace();
    let sidecar_port = ports.next().unwrap().parse::<u16>().unwrap();
    let descendant_port = ports.next().unwrap().parse::<u16>().unwrap();
    assert_eq!(status(sidecar_port, None), 404);
    TcpStream::connect((Ipv4Addr::LOCALHOST, descendant_port)).unwrap();

    fixture.kill().unwrap();
    fixture.wait().unwrap();

    listener_closes(sidecar_port);
    listener_closes(descendant_port);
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
    let mut descendant = test_fixture("tests::descendant_parent_fixture");
    let (mut tree, ()) = OwnedChild::spawn(&mut descendant, None, || Ok(())).unwrap();
    let descendant_port = BufReader::new(tree.take_stdout().unwrap())
        .lines()
        .map_while(Result::ok)
        .find_map(|line| {
            line.strip_prefix("descendant ")
                .and_then(|value| value.parse::<u16>().ok())
        })
        .expect("Descendant fixture did not report readiness");
    println!("ready {} {descendant_port}", child.port());
    io::stdout().flush().unwrap();
    thread::sleep(Duration::from_secs(30));
}

#[test]
#[ignore = "subprocess fixture for the forced supervisor exit test"]
fn descendant_parent_fixture() {
    let mut listener = test_fixture("tests::descendant_listener_fixture");
    let mut grandchild = listener
        .spawn()
        .expect("could not start descendant listener fixture");
    let port = read_marker(&mut grandchild, "listening ");
    println!("descendant {port}");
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
