use std::{
    ffi::OsString,
    path::{Path, PathBuf},
    sync::Arc,
};

use clap::Parser;
use factory_link::{LinkAddr, generate_secret, public_id_from_secret};
use tempfile::TempDir;
use tokio::sync::{RwLock, watch};

use super::{
    AutoOr, Cli, CliUnpairError, Command, ConfigAction, MountPathArg, ServiceAction,
    build_settings_patch, build_status_output, execute_unpair, has_desktop_env_from_vars,
    launcher_args, resolve_sibling_runner, should_auto_open_ui,
};
use crate::{
    control::ControlServer,
    engine::MountPathStyle,
    keystore::{KeyBackendKind, KeyStore, KeyringProbeError, OsKeyringAdapter, RunnerSecretKey},
    link_client::LinkSnapshot,
    pairing::{PAIRING_VERSION, PairingRecord, PairingState},
    service::{ServiceController, ServiceError, ServiceManager, ServiceStatus},
    settings::SettingsPatch,
};

#[test]
fn parses_all_subcommands_and_flags() {
    let parsed = Cli::try_parse_from(["factory-runner", "doctor", "--build", "--json"])
        .expect("doctor --build --json");
    assert_eq!(
        parsed.command,
        Some(Command::Doctor {
            build: true,
            json: true,
        })
    );

    let parsed = Cli::try_parse_from(["factory-runner", "config", "show", "--json"])
        .expect("config show --json");
    assert_eq!(
        parsed.command,
        Some(Command::Config {
            action: ConfigAction::Show { json: true },
        })
    );

    let parsed = Cli::try_parse_from([
        "factory-runner",
        "config",
        "set",
        "--capacity",
        "4",
        "--cpus-per-session",
        "2.5",
        "--memory-gib-per-session",
        "4",
        "--mount-paths",
        "native",
    ])
    .expect("config set with explicit values");
    assert_eq!(
        parsed.command,
        Some(Command::Config {
            action: ConfigAction::Set {
                capacity: Some(AutoOr::Value(4)),
                cpus_per_session: Some(AutoOr::Value(2.5)),
                memory_gib_per_session: Some(AutoOr::Value(4)),
                mount_paths: Some(AutoOr::Value(MountPathArg::Native)),
                json: false,
            },
        })
    );

    let parsed = Cli::try_parse_from(["factory-runner", "config", "set", "--capacity", "auto"])
        .expect("config set --capacity auto");
    assert_eq!(
        parsed.command,
        Some(Command::Config {
            action: ConfigAction::Set {
                capacity: Some(AutoOr::Auto),
                cpus_per_session: None,
                memory_gib_per_session: None,
                mount_paths: None,
                json: false,
            },
        })
    );

    let parsed = Cli::try_parse_from(["factory-runner", "config", "reset"]).expect("config reset");
    assert_eq!(
        parsed.command,
        Some(Command::Config {
            action: ConfigAction::Reset { json: false },
        })
    );

    let parsed = Cli::try_parse_from([
        "factory-runner",
        "pair",
        "sf-pair-1.ticket",
        "--name",
        "box",
    ])
    .expect("pair <ticket> --name box");
    assert_eq!(
        parsed.command,
        Some(Command::Pair {
            ticket: Some("sf-pair-1.ticket".to_owned()),
            ticket_stdin: false,
            name: Some("box".to_owned()),
            json: false,
        })
    );

    let parsed = Cli::try_parse_from(["factory-runner", "pair", "--ticket-stdin", "--name", "box"])
        .expect("pair --ticket-stdin");
    assert_eq!(
        parsed.command,
        Some(Command::Pair {
            ticket: None,
            ticket_stdin: true,
            name: Some("box".to_owned()),
            json: false,
        })
    );

    let mut cursor = std::io::Cursor::new(b"  sf-pair-1.secret-payload\r\n");
    let read = super::read_ticket_from_reader(&mut cursor).unwrap();
    assert_eq!(read.as_str(), "sf-pair-1.secret-payload");

    let mut oversized = std::io::Cursor::new(vec![b'a'; crate::ticket::MAX_TICKET_BYTES + 128]);
    assert!(super::read_ticket_from_reader(&mut oversized).is_err());

    let parsed =
        Cli::try_parse_from(["factory-runner", "unpair", "--json"]).expect("unpair --json");
    assert_eq!(parsed.command, Some(Command::Unpair { json: true }));

    let parsed =
        Cli::try_parse_from(["factory-runner", "status", "--json"]).expect("status --json");
    assert_eq!(parsed.command, Some(Command::Status { json: true }));

    let parsed = Cli::try_parse_from(["factory-runner", "run"]).expect("run");
    assert_eq!(parsed.command, Some(Command::Run { data_dir: None }));

    let parsed = Cli::try_parse_from(["factory-runner", "run", "--data-dir", "/srv/runner-home"])
        .expect("run --data-dir");
    assert_eq!(
        parsed.command,
        Some(Command::Run {
            data_dir: Some(std::path::PathBuf::from("/srv/runner-home")),
        })
    );

    let parsed = Cli::try_parse_from(["factory-runner", "service", "install", "--in-place"])
        .expect("service install --in-place");
    assert_eq!(
        parsed.command,
        Some(Command::Service {
            action: ServiceAction::Install {
                in_place: true,
                json: false,
            },
        })
    );

    let parsed =
        Cli::try_parse_from(["factory-runner", "service", "uninstall"]).expect("service uninstall");
    assert_eq!(
        parsed.command,
        Some(Command::Service {
            action: ServiceAction::Uninstall { json: false },
        })
    );

    let parsed =
        Cli::try_parse_from(["factory-runner", "service", "start"]).expect("service start");
    assert_eq!(
        parsed.command,
        Some(Command::Service {
            action: ServiceAction::Start { json: false },
        })
    );

    let parsed = Cli::try_parse_from(["factory-runner", "service", "stop"]).expect("service stop");
    assert_eq!(
        parsed.command,
        Some(Command::Service {
            action: ServiceAction::Stop { json: false },
        })
    );

    let parsed =
        Cli::try_parse_from(["factory-runner", "service", "restart"]).expect("service restart");
    assert_eq!(
        parsed.command,
        Some(Command::Service {
            action: ServiceAction::Restart { json: false },
        })
    );

    let parsed = Cli::try_parse_from(["factory-runner", "service", "status", "--json"])
        .expect("service status --json");
    assert_eq!(
        parsed.command,
        Some(Command::Service {
            action: ServiceAction::Status { json: true },
        })
    );

    let parsed =
        Cli::try_parse_from(["factory-runner", "ui", "--port", "8765", "--no-open"]).expect("ui");
    assert_eq!(
        parsed.command,
        Some(Command::Ui {
            port: 8765,
            no_open: true,
        })
    );

    let parsed = Cli::try_parse_from(["factory-runner"]).expect("bare no-args");
    assert_eq!(parsed.command, None);
}

#[test]
fn no_args_opens_ui_only_on_interactive_desktop() {
    assert!(should_auto_open_ui(true, true));
    assert!(!should_auto_open_ui(false, true));
    assert!(!should_auto_open_ui(true, false));
    assert!(!should_auto_open_ui(false, false));

    assert!(has_desktop_env_from_vars(Some(":0"), None));
    assert!(has_desktop_env_from_vars(None, Some("wayland-0")));
    assert!(!has_desktop_env_from_vars(None, None));
    assert!(!has_desktop_env_from_vars(Some(""), Some("")));
}

#[test]
fn resolve_sibling_runner_maps_runnerw_to_runner_exe() {
    let win_dir = PathBuf::from("C:\\Users\\Alice\\AppData\\Local\\factory-runner\\bin");
    let win_runnerw = win_dir.join("factory-runnerw.exe");
    assert_eq!(
        resolve_sibling_runner(&win_runnerw),
        win_dir.join("factory-runner.exe")
    );

    let bare_exe = Path::new("factory-runnerw.exe");
    assert_eq!(
        resolve_sibling_runner(bare_exe),
        PathBuf::from("factory-runner.exe")
    );

    #[cfg(not(windows))]
    {
        let unix_runnerw = Path::new("/usr/local/bin/factory-runnerw");
        assert_eq!(
            resolve_sibling_runner(unix_runnerw),
            PathBuf::from("/usr/local/bin/factory-runner")
        );
    }
}

#[test]
fn launcher_args_defaults_empty_to_ui_and_forwards_explicit_args() {
    assert_eq!(
        launcher_args(std::iter::empty::<OsString>()),
        vec![OsString::from("ui")]
    );
    assert_eq!(
        launcher_args([OsString::from("run")]),
        vec![OsString::from("run")]
    );
    assert_eq!(
        launcher_args([
            OsString::from("ui"),
            OsString::from("--port"),
            OsString::from("8765")
        ]),
        vec![
            OsString::from("ui"),
            OsString::from("--port"),
            OsString::from("8765")
        ]
    );
}

#[test]
fn config_set_patch_converts_values_and_auto_clears() {
    let patch = build_settings_patch(
        Some(AutoOr::Value(4)),
        Some(AutoOr::Value(2.5)),
        Some(AutoOr::Auto),
        Some(AutoOr::Value(MountPathArg::WslMnt)),
    );
    assert_eq!(
        patch,
        SettingsPatch {
            capacity: Some(Some(4)),
            cpus_per_session: Some(Some(2.5)),
            memory_gib_per_session: Some(None),
            mount_paths: Some(Some(MountPathStyle::WslMnt)),
        }
    );
}

struct StubDisabledKeyring;

impl OsKeyringAdapter for StubDisabledKeyring {
    fn load(&self, _account: &str) -> Result<Option<RunnerSecretKey>, KeyringProbeError> {
        Err(KeyringProbeError::Unavailable("disabled".to_owned()))
    }

    fn store(&self, _account: &str, _key: &[u8; 32]) -> Result<(), KeyringProbeError> {
        Err(KeyringProbeError::Unavailable("disabled".to_owned()))
    }

    fn delete(&self, _account: &str) -> Result<(), KeyringProbeError> {
        Err(KeyringProbeError::Unavailable("disabled".to_owned()))
    }
}

struct StubServiceManager;

impl ServiceManager for StubServiceManager {
    fn install(&self, _in_place: bool) -> Result<crate::service::InstallResult, ServiceError> {
        Err(ServiceError::Unsupported("stub".to_owned()))
    }

    fn uninstall(&self) -> Result<ServiceStatus, ServiceError> {
        Err(ServiceError::Unsupported("stub".to_owned()))
    }

    fn start(&self) -> Result<ServiceStatus, ServiceError> {
        Err(ServiceError::Unsupported("stub".to_owned()))
    }

    fn stop(&self) -> Result<ServiceStatus, ServiceError> {
        Err(ServiceError::Unsupported("stub".to_owned()))
    }

    fn restart(&self) -> Result<ServiceStatus, ServiceError> {
        Err(ServiceError::Unsupported("stub".to_owned()))
    }

    fn status(&self) -> Result<ServiceStatus, ServiceError> {
        Ok(ServiceStatus {
            supported: true,
            installed: false,
            running: false,
            binary_path: None,
            detail: "not installed".to_owned(),
            warnings: Vec::new(),
        })
    }
}

fn file_only_keystore(data_dir: &Path) -> KeyStore {
    KeyStore::with_adapter(data_dir, false, true, Box::new(StubDisabledKeyring))
}

fn sample_pairing() -> PairingRecord {
    PairingRecord {
        version: PAIRING_VERSION,
        runner_id: "runner-123".to_owned(),
        instance_name: "My Factory".to_owned(),
        runner_name: "dev-box".to_owned(),
        gateway: LinkAddr {
            id: public_id_from_secret(&generate_secret()),
            direct: vec!["127.0.0.1:41234".parse().expect("addr")],
            relay: None,
        },
        paired_at: "2026-12-10T10:00:00Z".to_owned(),
        state: PairingState::Paired,
    }
}

#[tokio::test]
async fn status_json_never_exposes_secrets() {
    let dir = TempDir::new().expect("temp dir");
    let data_dir = dir.path();
    let key_store = file_only_keystore(data_dir);

    let secret_key = generate_secret();
    let expected_public_id = public_id_from_secret(&secret_key);
    let secret_hex = hex::encode(secret_key);
    key_store.store(&secret_key).expect("store key");

    let pairing = sample_pairing();
    pairing.save(data_dir).expect("save pairing");

    let status_lock = Arc::new(RwLock::new(LinkSnapshot::unpaired()));
    let (reload_tx, _reload_rx) = watch::channel(0u64);
    let server = ControlServer::start(
        data_dir.to_path_buf(),
        key_store.clone(),
        status_lock,
        reload_tx,
    )
    .await
    .expect("start control server");
    let control_file = server.control_file();
    let control_token = control_file.token.clone();
    control_file.save(data_dir).expect("save control file");

    let output = build_status_output(
        data_dir,
        &key_store,
        &ServiceController::new(StubServiceManager),
    )
    .await;
    let serialized = serde_json::to_string(&output).expect("serialize status");

    assert_eq!(
        output.public_key_id.as_deref(),
        Some(expected_public_id.as_str())
    );
    assert_eq!(output.key_backend, Some(KeyBackendKind::File0600));
    assert!(output.daemon.running);
    assert!(!serialized.contains(&secret_hex), "private key hex leaked");
    assert!(!serialized.contains(&control_token), "control token leaked");

    server.shutdown().await;
}

#[tokio::test]
async fn unpair_delegates_to_running_daemon_first() {
    let dir = TempDir::new().expect("temp dir");
    let data_dir = dir.path();
    let key_store = file_only_keystore(data_dir);

    let secret_key = generate_secret();
    key_store.store(&secret_key).expect("store key");
    sample_pairing().save(data_dir).expect("save pairing");

    let status_lock = Arc::new(RwLock::new(LinkSnapshot::unpaired()));
    let (reload_tx, mut reload_rx) = watch::channel(0u64);
    let server = ControlServer::start(
        data_dir.to_path_buf(),
        key_store.clone(),
        status_lock,
        reload_tx,
    )
    .await
    .expect("start control server");
    server
        .control_file()
        .save(data_dir)
        .expect("save control file");

    let outcome = execute_unpair(data_dir, &key_store)
        .await
        .expect("unpair via daemon");

    assert!(outcome.daemon_handled);
    assert!(outcome.was_paired);
    assert!(!outcome.notified_factory);
    assert_eq!(*reload_rx.borrow_and_update(), 1);
    assert!(PairingRecord::load(data_dir).expect("load").is_none());
    assert!(key_store.load().expect("load key").is_none());

    server.shutdown().await;
}

struct FailingDeleteKeyring;

impl OsKeyringAdapter for FailingDeleteKeyring {
    fn load(&self, _account: &str) -> Result<Option<RunnerSecretKey>, KeyringProbeError> {
        Ok(None)
    }

    fn store(&self, _account: &str, _key: &[u8; 32]) -> Result<(), KeyringProbeError> {
        Ok(())
    }

    fn delete(&self, _account: &str) -> Result<(), KeyringProbeError> {
        Err(KeyringProbeError::LockedOrFailed(
            "daemon keyring locked".to_owned(),
        ))
    }
}

#[tokio::test]
async fn unpair_propagates_daemon_error_without_falling_back_locally() {
    let dir = TempDir::new().expect("temp dir");
    let data_dir = dir.path();
    let local_key_store = file_only_keystore(data_dir);
    let secret_key = generate_secret();
    local_key_store.store(&secret_key).expect("store local key");

    let daemon_key_store =
        KeyStore::with_adapter(data_dir, true, false, Box::new(FailingDeleteKeyring));
    let status_lock = Arc::new(RwLock::new(LinkSnapshot::unpaired()));
    let (reload_tx, _reload_rx) = watch::channel(0u64);
    let server = ControlServer::start(
        data_dir.to_path_buf(),
        daemon_key_store,
        status_lock,
        reload_tx,
    )
    .await
    .expect("start control server");
    server
        .control_file()
        .save(data_dir)
        .expect("save control file");

    let err = execute_unpair(data_dir, &local_key_store)
        .await
        .expect_err("daemon 500 must return an error instead of falling back locally");
    assert!(
        matches!(err, CliUnpairError::Daemon(ref msg) if msg.contains("daemon keyring locked")),
        "unexpected error: {err:?}"
    );
    assert!(
        local_key_store.load().expect("local key check").is_some(),
        "local unpair_runner must not have been invoked after DaemonError"
    );

    server.shutdown().await;
}

#[tokio::test]
async fn unpair_runs_locally_when_daemon_is_absent() {
    let dir = TempDir::new().expect("temp dir");
    let data_dir = dir.path();
    let key_store = file_only_keystore(data_dir);

    let secret_key = generate_secret();
    key_store.store(&secret_key).expect("store key");
    sample_pairing().save(data_dir).expect("save pairing");

    let outcome = execute_unpair(data_dir, &key_store)
        .await
        .expect("local unpair");

    assert!(!outcome.daemon_handled);
    assert!(outcome.was_paired);
    assert!(!outcome.notified_factory);
    assert!(PairingRecord::load(data_dir).expect("load").is_none());
    assert!(key_store.load().expect("load key").is_none());
}
