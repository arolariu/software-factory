use std::{
    collections::BTreeMap,
    env, fs,
    future::Future,
    panic::{self, AssertUnwindSafe},
    path::Path,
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
    TargetOs, candidates, classify, connect_to, create_plan, default_style,
    discovery::endpoint_uri, host_path, host_user, loopback_port, to_bollard,
};
use crate::{capacity::GIB, paths::session_paths, settings::Settings};

const TOKEN: &str = "c0ffee0123456789c0ffee0123456789";
const BASE_IMAGE: &str = "ghcr.io/github/copilot-cli:1.0.117@sha256:b0c9fef096b841c0ed1ad121b8d389b09eaf1f7995b40b0383668f523cc09146";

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
    assert_eq!(body.user.as_deref(), Some("1000:1000"));
    assert_eq!(host.userns_mode.as_deref(), Some("keep-id"));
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
                r#"{"ApiVersion":"1.41","Os":"linux","Arch":"arm64","Components":[{"Name":"Engine","Version":"20.10.24"}]}"#,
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
    assert_eq!(engine.mount_style(), MountPathStyle::Native);

    let chosen = connect_to(&candidate, TargetOs::Linux, Some(MountPathStyle::WslMnt))
        .await
        .unwrap();
    assert_eq!(chosen.mount_style(), MountPathStyle::WslMnt);
    server.abort();
}

/// The engine that `Engine::connect` finds, with the base image pulled and the network in place,
/// when `FACTORY_TEST_ENGINE=1`.
async fn live_engine() -> Option<Engine> {
    if env::var("FACTORY_TEST_ENGINE").as_deref() != Ok("1") {
        eprintln!("skipped: set FACTORY_TEST_ENGINE=1 to run against a container engine");
        return None;
    }
    let home = directories::BaseDirs::new()
        .unwrap()
        .home_dir()
        .to_path_buf();
    let engine = Engine::connect(&Settings::default(), &home).await.unwrap();
    engine.pull(BASE_IMAGE).await.unwrap();
    engine.ensure_network().await.unwrap();
    Some(engine)
}

/// A session of its own runner, with its directories under `data` and a random connection token.
fn live_spec(engine: &Engine, data: &Path) -> ContainerSpec {
    let session_id = uuid::Uuid::new_v4().to_string();
    let paths = session_paths(data, &session_id).unwrap();
    for dir in [&paths.checkout, &paths.loadout, &paths.copilot_home] {
        fs::create_dir_all(dir).unwrap();
    }
    let mut token = [0; 32];
    getrandom::fill(&mut token).unwrap();
    let settings = Settings::default();
    let user = host_user();
    ContainerSpec {
        runner_id: format!("test-{}", uuid::Uuid::new_v4()),
        lease_id: uuid::Uuid::new_v4().to_string(),
        epoch: 3,
        image: BASE_IMAGE.to_owned(),
        paths,
        cpus: settings.cpus(),
        memory_bytes: u64::from(settings.memory_gib()) * GIB,
        connection_token: Zeroizing::new(hex::encode(token)),
        keep_id: user.is_some() && engine.kind() == EngineKind::Podman,
        user,
        session_id,
    }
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
    let spec = live_spec(&engine, data.path());
    let started = engine.start(&spec).await.unwrap();

    removing_after(&engine, &started.id, async {
        let inspected = engine.inspect(&started.id).await.unwrap();
        assert_eq!(
            (inspected.host_ip.as_str(), inspected.host_port),
            ("127.0.0.1", started.port)
        );
        assert_eq!(inspected.security_opt, ["no-new-privileges"]);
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
                epoch: 3,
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
    let spec = live_spec(&engine, data.path());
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
