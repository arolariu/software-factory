use std::{
    collections::{BTreeMap, HashMap},
    env, fs,
    future::Future,
    panic::{self, AssertUnwindSafe},
    path::Path,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use bollard::models::{MountType, PortBinding};
use futures_util::FutureExt;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};
use zeroize::Zeroizing;

use super::{
    Candidate, ContainerSpec, Engine, EngineError, EngineKind, EnvValue, Labeled, MountPathStyle,
    Reported, TargetOs, candidates, classify, connect_to, create_plan, default_style,
    discovery::endpoint_uri, host_path, limit_warnings, loopback_port, to_bollard,
};
use crate::{
    capacity::GIB,
    image::BASE_IMAGE,
    paths::session_paths,
    settings::Settings,
    test_support::{live_engine, live_spec},
};

const TOKEN: &str = "c0ffee0123456789c0ffee0123456789";

fn env_of(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
    pairs
        .iter()
        .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()))
        .collect()
}

fn uris(found: &[Candidate]) -> Vec<&str> {
    found
        .iter()
        .map(|candidate| candidate.uri.as_str())
        .collect()
}

#[test]
fn windows_candidates_put_docker_host_first() {
    let found = candidates(
        TargetOs::Windows,
        &env_of(&[("DOCKER_HOST", "npipe:////./pipe/custom")]),
        Path::new(r"C:\Users\a"),
        Some("npipe:////./pipe/podman-machine-default".to_owned()),
    );
    assert_eq!(
        uris(&found),
        [
            "npipe:////./pipe/custom",
            "npipe:////./pipe/docker_engine",
            "npipe:////./pipe/podman-machine-default",
        ]
    );
}

#[test]
fn linux_candidates_include_rootless_podman() {
    let found = candidates(
        TargetOs::Linux,
        &env_of(&[("XDG_RUNTIME_DIR", "/run/user/1000")]),
        Path::new("/home/a"),
        None,
    );
    assert_eq!(
        uris(&found),
        [
            "unix:///var/run/docker.sock",
            "unix:///run/user/1000/podman/podman.sock",
            "unix:///run/user/1000/docker.sock",
        ]
    );
}

#[test]
fn macos_candidates_follow_both_variables() {
    let found = candidates(
        TargetOs::MacOs,
        &env_of(&[
            ("CONTAINER_HOST", "unix:///tmp/podman.sock"),
            ("DOCKER_HOST", "unix:///tmp/docker.sock"),
        ]),
        Path::new("/Users/a"),
        Some("unix:///Users/a/.local/share/containers/podman/machine/podman.sock".to_owned()),
    );
    assert_eq!(
        uris(&found),
        [
            "unix:///tmp/docker.sock",
            "unix:///tmp/podman.sock",
            "unix:///Users/a/.docker/run/docker.sock",
            "unix:///var/run/docker.sock",
            "unix:///Users/a/.rd/docker.sock",
            "unix:///Users/a/.local/share/containers/podman/machine/podman.sock",
        ]
    );
}

#[test]
fn candidates_are_tried_once_each() {
    let found = candidates(
        TargetOs::Linux,
        &env_of(&[("DOCKER_HOST", "unix:///var/run/docker.sock")]),
        Path::new("/home/a"),
        None,
    );
    assert_eq!(uris(&found), ["unix:///var/run/docker.sock"]);
}

#[test]
fn podman_machine_paths_become_uris() {
    assert_eq!(
        endpoint_uri(TargetOs::Windows, r"\\.\pipe\podman-machine-default"),
        "npipe:////./pipe/podman-machine-default"
    );
    assert_eq!(
        endpoint_uri(TargetOs::MacOs, "/Users/a/.podman/podman.sock"),
        "unix:///Users/a/.podman/podman.sock"
    );
}

#[test]
fn classifies_engines() {
    let names =
        |list: &[&str]| -> Vec<String> { list.iter().map(|&name| name.to_owned()).collect() };
    let docker = names(&["Engine", "containerd", "runc", "docker-init"]);
    let podman = names(&["Podman Engine", "Conmon", "OCI Runtime (crun)"]);
    for (components, operating_system, name, os, expected) in [
        (
            &podman,
            "fedora",
            "localhost",
            TargetOs::Windows,
            EngineKind::Podman,
        ),
        (
            &docker,
            "Docker Desktop",
            "docker-desktop",
            TargetOs::MacOs,
            EngineKind::DockerDesktop,
        ),
        (
            &docker,
            "Alpine Linux v3.22",
            "lima-rancher-desktop",
            TargetOs::MacOs,
            EngineKind::RancherDesktop,
        ),
        (
            &docker,
            "Rancher Desktop WSL Distribution (containerized)",
            "devbox",
            TargetOs::Windows,
            EngineKind::RancherDesktop,
        ),
        (
            &docker,
            "Ubuntu 24.04.3 LTS",
            "build-host",
            TargetOs::Linux,
            EngineKind::DockerEngine,
        ),
        (
            &docker,
            "Ubuntu 24.04.3 LTS",
            "build-host",
            TargetOs::Windows,
            EngineKind::Unknown,
        ),
    ] {
        assert_eq!(
            classify(components, operating_system, name, os),
            expected,
            "{operating_system} / {name} on {os:?}"
        );
    }
}

#[test]
fn only_podman_on_windows_wants_wsl_paths() {
    assert_eq!(
        default_style(TargetOs::Windows, EngineKind::Podman),
        MountPathStyle::WslMnt
    );
    for (os, kind) in [
        (TargetOs::Windows, EngineKind::DockerDesktop),
        (TargetOs::Windows, EngineKind::RancherDesktop),
        (TargetOs::MacOs, EngineKind::Podman),
        (TargetOs::Linux, EngineKind::Podman),
        (TargetOs::Linux, EngineKind::DockerEngine),
    ] {
        assert_eq!(
            default_style(os, kind),
            MountPathStyle::Native,
            "{kind:?} on {os:?}"
        );
    }
}

#[test]
fn wsl_style_maps_drive_paths() {
    for (path, expected) in [
        (r"C:\Users\a\x", "/mnt/c/Users/a/x"),
        (r"D:\work", "/mnt/d/work"),
    ] {
        assert_eq!(
            host_path(Path::new(path), MountPathStyle::WslMnt).unwrap(),
            expected
        );
    }
}

#[test]
fn host_path_keeps_spaces_and_unicode() {
    let path = r"C:\Users\Ana María\AppData\Local\factory-runner\sessions\s1\checkout";
    assert_eq!(
        host_path(Path::new(path), MountPathStyle::WslMnt).unwrap(),
        "/mnt/c/Users/Ana María/AppData/Local/factory-runner/sessions/s1/checkout"
    );
    assert_eq!(
        host_path(Path::new(path), MountPathStyle::Native).unwrap(),
        path
    );
}

#[test]
fn refuses_unc_paths_for_wsl_style() {
    for path in [
        r"\\server\share\sessions\s1",
        r"\\?\UNC\server\share\sessions\s1",
    ] {
        let refused = host_path(Path::new(path), MountPathStyle::WslMnt);
        assert!(
            matches!(&refused, Err(EngineError::UnsupportedPath(named)) if named == Path::new(path)),
            "{path} gave {refused:?}"
        );
    }
}

fn spec() -> ContainerSpec {
    ContainerSpec {
        runner_id: "runner-1".to_owned(),
        session_id: "s1".to_owned(),
        lease_id: "lease-1".to_owned(),
        epoch: 7,
        image: "factory-runner-session:test".to_owned(),
        paths: session_paths(&env::temp_dir().join("factory-runner"), "s1").unwrap(),
        cpus: 2.0,
        memory_bytes: 3 * GIB,
        connection_token: Zeroizing::new(TOKEN.to_owned()),
        user: None,
        keep_id: false,
    }
}

#[test]
fn plan_mounts_only_the_three_session_paths() {
    let spec = spec();
    let plan = create_plan(&spec, MountPathStyle::Native).unwrap();
    let mounts: Vec<_> = plan
        .mounts
        .iter()
        .map(|mount| (mount.source.as_str(), mount.target, mount.read_only))
        .collect();
    assert_eq!(
        mounts,
        [
            (spec.paths.checkout.to_str().unwrap(), "/workspace", false),
            (spec.paths.loadout.to_str().unwrap(), "/loadout", true),
            (
                spec.paths.copilot_home.to_str().unwrap(),
                "/copilot-home",
                false
            ),
        ]
    );
}

#[test]
fn plan_hardens_the_container() {
    let plan = create_plan(&spec(), MountPathStyle::Native).unwrap();
    assert_eq!(plan.cap_drop, ["ALL"]);
    assert_eq!(plan.security_opt, ["no-new-privileges"]);
    assert!(plan.init);
    assert_eq!(
        (plan.pids_limit, plan.nano_cpus, plan.memory_bytes),
        (512, 2_000_000_000, 3 << 30)
    );
    assert_eq!(
        (plan.container_port, plan.host_ip, plan.network),
        (4321, "127.0.0.1", "factory-runner")
    );
    assert_eq!((plan.user, plan.keep_id), (None, false));
}

#[test]
fn plan_labels_the_session() {
    let plan = create_plan(&spec(), MountPathStyle::Native).unwrap();
    assert_eq!(plan.name, "factory-session-s1");
    assert_eq!(
        plan.labels,
        BTreeMap::from([
            ("software-factory.runner".to_owned(), "runner-1".to_owned()),
            ("software-factory.session".to_owned(), "s1".to_owned()),
            ("software-factory.lease".to_owned(), "lease-1".to_owned()),
            ("software-factory.epoch".to_owned(), "7".to_owned()),
        ])
    );
}

#[test]
fn plan_keeps_the_connection_token_secret() {
    let spec = spec();
    let plan = create_plan(&spec, MountPathStyle::Native).unwrap();
    assert!(!format!("{plan:?}").contains(TOKEN));
    assert!(!format!("{spec:?}").contains(TOKEN));
    assert_eq!(
        plan.env,
        [
            (
                "COPILOT_CONNECTION_TOKEN",
                EnvValue::Secret(Zeroizing::new(TOKEN.to_owned()))
            ),
            ("COPILOT_PORT", EnvValue::Plain("4321".to_owned())),
            ("HOME", EnvValue::Plain("/copilot-home".to_owned())),
            (
                "COPILOT_HOME",
                EnvValue::Plain("/copilot-home/.copilot".to_owned())
            ),
        ]
    );
}

#[test]
fn bollard_body_follows_the_plan() {
    let linux = ContainerSpec {
        user: Some("1000:1000".to_owned()),
        keep_id: true,
        ..spec()
    };
    let body = to_bollard(&create_plan(&linux, MountPathStyle::Native).unwrap());
    let host = body.host_config.as_ref().unwrap();
    assert_eq!(body.image.as_deref(), Some("factory-runner-session:test"));
    assert_eq!(body.exposed_ports.as_deref().unwrap(), ["4321/tcp"]);
    assert_eq!(
        body.labels.as_ref().unwrap(),
        &HashMap::from([
            ("software-factory.runner".to_owned(), "runner-1".to_owned()),
            ("software-factory.session".to_owned(), "s1".to_owned()),
            ("software-factory.lease".to_owned(), "lease-1".to_owned()),
            ("software-factory.epoch".to_owned(), "7".to_owned()),
        ])
    );
    assert_eq!(body.user.as_deref(), Some("1000:1000"));
    assert_eq!(host.userns_mode.as_deref(), Some("keep-id"));
    assert_eq!(host.init, Some(true));
    assert_eq!(host.cap_drop.as_deref().unwrap(), ["ALL"]);
    assert_eq!(host.security_opt.as_deref().unwrap(), ["no-new-privileges"]);
    assert_eq!(
        (host.pids_limit, host.nano_cpus, host.memory),
        (Some(512), Some(2_000_000_000), Some(3 << 30))
    );
    assert_eq!(
        body.env.as_deref().unwrap(),
        [
            format!("COPILOT_CONNECTION_TOKEN={TOKEN}"),
            "COPILOT_PORT=4321".to_owned(),
            "HOME=/copilot-home".to_owned(),
            "COPILOT_HOME=/copilot-home/.copilot".to_owned(),
        ]
    );
    let mounts: Vec<_> = host
        .mounts
        .iter()
        .flatten()
        .map(|mount| (mount.typ, mount.target.as_deref(), mount.read_only))
        .collect();
    let bind = Some(MountType::BIND);
    assert_eq!(
        mounts,
        [
            (bind, Some("/workspace"), Some(false)),
            (bind, Some("/loadout"), Some(true)),
            (bind, Some("/copilot-home"), Some(false)),
        ]
    );
    let loopback = PortBinding {
        host_ip: Some("127.0.0.1".to_owned()),
        host_port: Some(String::new()),
    };
    assert_eq!(
        host.port_bindings.as_ref().unwrap().get("4321/tcp"),
        Some(&Some(vec![loopback]))
    );
    assert_eq!(host.network_mode.as_deref(), Some("factory-runner"));
    assert_eq!(host.privileged, Some(false));

    let elsewhere = to_bollard(&create_plan(&spec(), MountPathStyle::Native).unwrap());
    assert_eq!(elsewhere.user, None);
    assert_eq!(elsewhere.host_config.unwrap().userns_mode, None);
}

#[test]
fn only_a_port_on_loopback_alone_is_kept() {
    let bound = |ip: &str, port: u16| (ip.to_owned(), port);
    assert_eq!(loopback_port(&[bound("127.0.0.1", 49153)]).unwrap(), 49153);
    for bindings in [
        vec![],
        vec![bound("0.0.0.0", 49153)],
        vec![bound("127.0.0.1", 49153), bound("::", 49153)],
        vec![bound("127.0.0.1", 0)],
    ] {
        let refused = loopback_port(&bindings);
        assert!(
            matches!(&refused, Err(EngineError::NotLoopback(_))),
            "{bindings:?} gave {refused:?}"
        );
    }
}

#[test]
fn limit_warnings_catches_discarded_limits_and_ignores_swap() {
    let warnings = vec![
        "Your kernel does not support memory limit capabilities or the cgroup is not mounted. Limitation discarded.".to_owned(),
        "Your kernel does not support pids limit capabilities or the cgroup is not mounted. Limitation discarded.".to_owned(),
        "Your kernel does not support CPU cfs quota. Limitation discarded.".to_owned(),
        "Resource limits are not supported and ignored on cgroups V1 rootless systems".to_owned(),
        "Your kernel does not support swap limit capabilities or the cgroup is not mounted. Memory limited without swap.".to_owned(),
    ];
    let dropped = limit_warnings(&warnings);
    assert_eq!(dropped, warnings[..4]);

    let benign = vec![
        "Your kernel does not support swap limit capabilities or the cgroup is not mounted. Memory limited without swap.".to_owned(),
    ];
    assert!(limit_warnings(&benign).is_empty());
    assert!(limit_warnings(&[]).is_empty());
}

#[tokio::test]
async fn connect_gives_up_on_a_silent_endpoint_within_five_seconds() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let uri = format!("tcp://{}", listener.local_addr().unwrap());
    let silent = tokio::spawn(async move {
        let mut held = Vec::new();
        while let Ok((socket, _)) = listener.accept().await {
            held.push(socket);
        }
    });

    let started = Instant::now();
    let error = connect_to(&[Candidate { uri: uri.clone() }], TargetOs::Linux, None)
        .await
        .unwrap_err();
    let elapsed = started.elapsed();
    silent.abort();

    assert!(
        elapsed < Duration::from_secs(6),
        "gave up after {elapsed:?}"
    );
    let EngineError::Unreachable(attempts) = &error else {
        panic!("{error:?}");
    };
    assert_eq!(attempts.len(), 1);
    assert_eq!(attempts[0].uri, uri);
    assert_eq!(attempts[0].reason, "no answer within 5 seconds");
    assert!(error.to_string().contains(&uri), "{error}");
}

/// Answers like an engine whose newest API version is 1.41. As Docker does, it refuses a newer
/// version, and answers a request without a version at its own.
async fn older_engine(listener: TcpListener) {
    while let Ok((mut socket, _)) = listener.accept().await {
        let mut request = Vec::new();
        let mut buffer = [0; 1024];
        while !request.windows(4).any(|end| end == b"\r\n\r\n") {
            match socket.read(&mut buffer).await {
                Ok(0) | Err(_) => break,
                Ok(read) => request.extend_from_slice(&buffer[..read]),
            }
        }
        let head = String::from_utf8_lossy(&request);
        let (status, body) = match head.split_whitespace().nth(1).unwrap_or_default() {
            "/version" | "/v1.41/version" => (
                "200 OK",
                r#"{"Version":"20.10.24","ApiVersion":"1.41","Os":"linux","Arch":"arm64","Components":[{"Name":"Engine","Version":"20.10.24"}]}"#,
            ),
            "/info" | "/v1.41/info" => (
                "200 OK",
                r#"{"OperatingSystem":"Debian GNU/Linux 12 (bookworm)","Name":"build-host"}"#,
            ),
            _ => (
                "400 Bad Request",
                r#"{"message":"client version is too new. Maximum supported API version is 1.41"}"#,
            ),
        };
        let response = format!(
            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let _ = socket.write_all(response.as_bytes()).await;
    }
}

#[tokio::test]
async fn connect_negotiates_with_an_older_engine() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let uri = format!("tcp://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(older_engine(listener));
    let candidate = [Candidate { uri: uri.clone() }];

    let engine = connect_to(&candidate, TargetOs::Linux, None).await.unwrap();
    assert_eq!(engine.endpoint(), uri);
    assert_eq!(engine.api_version(), "1.41");
    assert_eq!(engine.kind(), EngineKind::DockerEngine);
    assert_eq!(engine.platform(), "linux/arm64");
    assert_eq!(engine.version(), "20.10.24");
    assert_eq!(engine.mount_style(), MountPathStyle::Native);
    assert!(!engine.is_rootless());
    assert_eq!(
        engine.reported(),
        &Reported {
            components: vec!["Engine".to_owned()],
            operating_system: "Debian GNU/Linux 12 (bookworm)".to_owned(),
            name: "build-host".to_owned(),
        }
    );

    let chosen = connect_to(&candidate, TargetOs::Linux, Some(MountPathStyle::WslMnt))
        .await
        .unwrap();
    assert_eq!(chosen.mount_style(), MountPathStyle::WslMnt);
    server.abort();
}

#[tokio::test]
async fn connect_uri_tries_that_uri_alone() {
    let uri = "tcp://127.0.0.1:1";

    let error = Engine::connect_uri(&Settings::default(), uri)
        .await
        .unwrap_err();

    let EngineError::Unreachable(attempts) = &error else {
        panic!("{error:?}");
    };
    assert_eq!(attempts.len(), 1, "{attempts:?}");
    assert_eq!(attempts[0].uri, uri);
}

/// Reads one HTTP/1.x request from `socket`, draining any `Content-Length` body, and returns its
/// `(method, target)`.
async fn read_http_request(socket: &mut TcpStream) -> Option<(String, String)> {
    let mut request = Vec::new();
    let mut buffer = [0; 4096];
    let header_end = loop {
        if let Some(pos) = request.windows(4).position(|end| end == b"\r\n\r\n") {
            break pos + 4;
        }
        match socket.read(&mut buffer).await {
            Ok(0) | Err(_) => return None,
            Ok(read) => request.extend_from_slice(&buffer[..read]),
        }
    };
    let head = String::from_utf8_lossy(&request[..header_end]).into_owned();
    let content_length = head
        .lines()
        .find_map(|line| {
            let (name, value) = line.split_once(':')?;
            name.eq_ignore_ascii_case("content-length")
                .then(|| value.trim().parse::<usize>().ok())
                .flatten()
        })
        .unwrap_or(0);
    while request.len() < header_end + content_length {
        match socket.read(&mut buffer).await {
            Ok(0) | Err(_) => break,
            Ok(read) => request.extend_from_slice(&buffer[..read]),
        }
    }
    let mut first_line = head.lines().next().unwrap_or_default().split_whitespace();
    let method = first_line.next().unwrap_or_default().to_owned();
    let target = first_line.next().unwrap_or_default().to_owned();
    Some((method, target))
}

/// Serves mock Docker Engine API responses, recording each `(method, target)`.
async fn serve_mock_engine(
    listener: TcpListener,
    recorded: Arc<Mutex<Vec<(String, String)>>>,
    respond: impl Fn(&str, &str) -> (&'static str, &'static str) + Send + 'static,
) {
    while let Ok((mut socket, _)) = listener.accept().await {
        let Some((method, target)) = read_http_request(&mut socket).await else {
            continue;
        };
        recorded
            .lock()
            .unwrap()
            .push((method.clone(), target.clone()));
        let (status, body) = respond(&method, &target);
        let response = if status.starts_with("204") && body.is_empty() {
            format!("HTTP/1.1 {status}\r\nConnection: close\r\n\r\n")
        } else {
            format!(
                "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
        };
        let _ = socket.write_all(response.as_bytes()).await;
    }
}

/// Whether `recorded` contains a `DELETE /.../containers/<id>` with both `force=true` and
/// `v=true`.
fn has_force_remove(recorded: &[(String, String)], id: &str) -> bool {
    let suffix = format!("/containers/{id}");
    recorded.iter().any(|(method, target)| {
        if method != "DELETE" {
            return false;
        }
        let Some((path, query)) = target.split_once('?') else {
            return false;
        };
        let params: Vec<&str> = query.split('&').collect();
        path.ends_with(&suffix) && params.contains(&"force=true") && params.contains(&"v=true")
    })
}

const MOCK_VERSION: &str = r#"{"Version":"27.5.1","ApiVersion":"1.47","Os":"linux","Arch":"amd64","Components":[{"Name":"Engine","Version":"27.5.1"}]}"#;
const MOCK_INFO: &str = r#"{"OperatingSystem":"Debian GNU/Linux 12 (bookworm)","Name":"build-host","SecurityOptions":[]}"#;

#[tokio::test]
async fn start_force_removes_and_keeps_not_loopback_error() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let uri = format!("tcp://{}", listener.local_addr().unwrap());
    let recorded = Arc::new(Mutex::new(Vec::new()));
    let serve = serve_mock_engine(listener, Arc::clone(&recorded), |method, target| {
        let path = target.split('?').next().unwrap_or(target);
        match (method, path) {
            ("GET", p) if p.ends_with("/version") => ("200 OK", MOCK_VERSION),
            ("GET", p) if p.ends_with("/info") => ("200 OK", MOCK_INFO),
            ("POST", p) if p.ends_with("/containers/create") => {
                ("201 Created", r#"{"Id":"c-bad","Warnings":[]}"#)
            }
            ("POST", p) if p.ends_with("/containers/c-bad/start") => ("204 No Content", ""),
            ("GET", p) if p.ends_with("/containers/c-bad/json") => (
                "200 OK",
                r#"{"Id":"c-bad","NetworkSettings":{"Ports":{"4321/tcp":[{"HostIp":"0.0.0.0","HostPort":"49153"}]}}}"#,
            ),
            ("DELETE", p) if p.ends_with("/containers/c-bad") => (
                "500 Internal Server Error",
                r#"{"message":"removal failed"}"#,
            ),
            _ => ("404 Not Found", r#"{"message":"unexpected request"}"#),
        }
    });
    let server = tokio::spawn(serve);

    let engine = connect_to(&[Candidate { uri }], TargetOs::Linux, None)
        .await
        .unwrap();
    let error = engine.start(&spec()).await.unwrap_err();
    server.abort();

    assert!(
        matches!(&error, EngineError::NotLoopback(addrs) if addrs == &["0.0.0.0:49153"]),
        "{error:?}"
    );
    let requests = recorded.lock().unwrap();
    assert!(has_force_remove(&requests, "c-bad"), "{requests:?}");
    assert!(
        !requests.iter().any(|(_, target)| target.contains("/stop")),
        "{requests:?}"
    );
}

#[tokio::test]
async fn start_removes_container_when_engine_discards_limits() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let uri = format!("tcp://{}", listener.local_addr().unwrap());
    let recorded = Arc::new(Mutex::new(Vec::new()));
    let serve = serve_mock_engine(listener, Arc::clone(&recorded), |method, target| {
        let path = target.split('?').next().unwrap_or(target);
        match (method, path) {
            ("GET", p) if p.ends_with("/version") => ("200 OK", MOCK_VERSION),
            ("GET", p) if p.ends_with("/info") => ("200 OK", MOCK_INFO),
            ("POST", p) if p.ends_with("/containers/create") => (
                "201 Created",
                r#"{"Id":"c-limit","Warnings":["Your kernel does not support pids limit capabilities or the cgroup is not mounted. Limitation discarded."]}"#,
            ),
            ("DELETE", p) if p.ends_with("/containers/c-limit") => ("204 No Content", ""),
            _ => ("404 Not Found", r#"{"message":"unexpected request"}"#),
        }
    });
    let server = tokio::spawn(serve);

    let engine = connect_to(&[Candidate { uri }], TargetOs::Linux, None)
        .await
        .unwrap();
    let error = engine.start(&spec()).await.unwrap_err();
    server.abort();

    let EngineError::LimitsDiscarded(warnings) = &error else {
        panic!("{error:?}");
    };
    assert_eq!(warnings.len(), 1, "{warnings:?}");
    assert!(warnings[0].contains("Limitation discarded"), "{warnings:?}");
    let requests = recorded.lock().unwrap();
    assert!(has_force_remove(&requests, "c-limit"), "{requests:?}");
    assert!(
        !requests.iter().any(|(_, target)| target.contains("/start")),
        "{requests:?}"
    );
}

#[tokio::test]
async fn connect_detects_rootless_from_security_options() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let uri = format!("tcp://{}", listener.local_addr().unwrap());
    let recorded = Arc::new(Mutex::new(Vec::new()));
    let serve = serve_mock_engine(listener, recorded, |method, target| {
        let path = target.split('?').next().unwrap_or(target);
        match (method, path) {
            ("GET", p) if p.ends_with("/version") => (
                "200 OK",
                r#"{"Version":"5.4.0","ApiVersion":"1.41","Os":"linux","Arch":"amd64","Components":[{"Name":"Podman Engine","Version":"5.4.0"}]}"#,
            ),
            ("GET", p) if p.ends_with("/info") => (
                "200 OK",
                r#"{"OperatingSystem":"fedora","Name":"localhost","SecurityOptions":["name=seccomp,profile=builtin","name=rootless"]}"#,
            ),
            _ => ("404 Not Found", r#"{"message":"unexpected request"}"#),
        }
    });
    let server = tokio::spawn(serve);

    let engine = connect_to(&[Candidate { uri }], TargetOs::Linux, None)
        .await
        .unwrap();
    server.abort();

    assert_eq!(engine.kind(), EngineKind::Podman);
    assert!(engine.is_rootless());
}

/// Runs `checks`, then removes the container even when a check failed.
async fn removing_after(engine: &Engine, container: &str, checks: impl Future<Output = ()>) {
    let outcome = AssertUnwindSafe(checks).catch_unwind().await;
    engine.stop_and_remove(container).await.unwrap();
    if let Err(failure) = outcome {
        panic::resume_unwind(failure);
    }
}

/// Connects to the published port, giving the engine's port forwarding a few seconds.
async fn assert_reachable(port: u16) {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        match TcpStream::connect(("127.0.0.1", port)).await {
            Ok(_) => return,
            Err(_) if Instant::now() < deadline => {
                tokio::time::sleep(Duration::from_millis(250)).await
            }
            Err(error) => panic!("127.0.0.1:{port} refused the connection: {error}"),
        }
    }
}

#[tokio::test]
#[ignore = "needs a container engine and FACTORY_TEST_ENGINE=1"]
async fn live_starts_a_labeled_container_on_loopback() {
    let Some(engine) = live_engine().await else {
        return;
    };
    let data = tempfile::tempdir().unwrap();
    let spec = live_spec(&engine, data.path(), BASE_IMAGE);
    let started = engine.start(&spec).await.unwrap();

    removing_after(&engine, &started.id, async {
        let inspected = engine.inspect(&started.id).await.unwrap();
        assert_eq!(
            (inspected.host_ip.as_str(), inspected.host_port),
            ("127.0.0.1", started.port)
        );
        assert_eq!(inspected.security_opt, ["no-new-privileges"]);
        assert!(inspected.init);
        assert_eq!(
            (
                inspected.pids_limit,
                inspected.nano_cpus,
                inspected.memory_bytes
            ),
            (512, 2_000_000_000, 3 << 30)
        );
        assert!(!inspected.privileged);
        assert_eq!(inspected.network_mode, "factory-runner");
        assert_eq!(inspected.mounts.len(), 3, "{:?}", inspected.mounts);
        // Engines report dropped capabilities differently, so the kernel's view decides.
        let status = engine
            .exec(&started.id, &["cat", "/proc/self/status"])
            .await
            .unwrap();
        assert!(
            status.stdout.contains("CapBnd:\t0000000000000000"),
            "{}",
            status.stdout
        );
        assert_reachable(started.port).await;

        let listed = engine.list(&spec.runner_id).await.unwrap();
        assert_eq!(
            listed,
            [Labeled {
                id: started.id.clone(),
                session_id: spec.session_id.clone(),
                lease_id: spec.lease_id.clone(),
                epoch: spec.epoch,
                running: true,
            }]
        );
        let again = engine.start(&spec).await;
        assert!(
            matches!(&again, Err(EngineError::AlreadyExists(id)) if *id == started.id),
            "{again:?}"
        );
    })
    .await;

    assert_eq!(engine.list(&spec.runner_id).await.unwrap(), []);
}

#[tokio::test]
#[ignore = "needs a container engine and FACTORY_TEST_ENGINE=1"]
async fn live_container_writes_are_deletable() {
    let Some(engine) = live_engine().await else {
        return;
    };
    let data = tempfile::tempdir().unwrap();
    let spec = live_spec(&engine, data.path(), BASE_IMAGE);
    let started = engine.start(&spec).await.unwrap();

    removing_after(&engine, &started.id, async {
        let output = engine
            .exec(
                &started.id,
                &[
                    "sh",
                    "-c",
                    "echo x > /workspace/f && mkdir -p /copilot-home/d && echo y > /copilot-home/d/g",
                ],
            )
            .await
            .unwrap();
        assert_eq!(output.exit_code, 0, "{output:?}");
    })
    .await;

    assert_eq!(
        fs::read_to_string(spec.paths.checkout.join("f")).unwrap(),
        "x\n"
    );
    let written = spec.paths.copilot_home.join("d").join("g");
    assert_eq!(fs::read_to_string(written).unwrap(), "y\n");
    fs::remove_dir_all(&spec.paths.root).unwrap();
}
