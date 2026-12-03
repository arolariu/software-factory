//! A session container's shape: a pure plan made from a [`ContainerSpec`].

use std::{collections::BTreeMap, fmt, path::Path};

use zeroize::Zeroizing;

use super::{EngineError, MountPathStyle, host_path};
use crate::paths::SessionPaths;

/// The bridge network that session containers join.
pub(super) const NETWORK: &str = "factory-runner";
/// The runtime's port in the container.
pub(super) const RUNTIME_PORT: u16 = 4321;
/// The only host address where the runtime's port is published.
pub(super) const LOOPBACK: &str = "127.0.0.1";
pub(super) const RUNNER_LABEL: &str = "software-factory.runner";
pub(super) const SESSION_LABEL: &str = "software-factory.session";
pub(super) const LEASE_LABEL: &str = "software-factory.lease";
pub(super) const EPOCH_LABEL: &str = "software-factory.epoch";
const PIDS_LIMIT: i64 = 512;
const COPILOT_HOME: &str = "/copilot-home";

/// One session's container.
#[derive(Debug, Clone)]
pub struct ContainerSpec {
    pub runner_id: String,
    pub session_id: String,
    pub lease_id: String,
    pub epoch: u64,
    pub image: String,
    pub paths: SessionPaths,
    pub cpus: f64,
    pub memory_bytes: u64,
    /// The runtime's connection token, which reaches the container only in its environment.
    pub connection_token: Zeroizing<String>,
    /// `"<uid>:<gid>"` on Linux, from [`host_user`], so that the runner can delete what the
    /// container writes. `None` elsewhere, where the image's user, 10001, applies.
    pub user: Option<String>,
    /// Podman's `keep-id` user namespace, which maps `user` to the same host user. Set it for
    /// rootless Podman on Linux.
    pub keep_id: bool,
}

/// An environment variable's value. A secret's `Debug` prints `***`.
#[derive(Clone, PartialEq, Eq)]
pub enum EnvValue {
    Plain(String),
    Secret(Zeroizing<String>),
}

impl EnvValue {
    pub(super) fn expose(&self) -> &str {
        match self {
            EnvValue::Plain(value) => value,
            EnvValue::Secret(value) => value,
        }
    }
}

impl fmt::Debug for EnvValue {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            EnvValue::Plain(value) => f.debug_tuple("Plain").field(value).finish(),
            EnvValue::Secret(_) => f.write_str("Secret(***)"),
        }
    }
}

/// A bind mount of a host path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Mount {
    pub source: String,
    pub target: &'static str,
    pub read_only: bool,
}

/// What the engine is asked to create, before it's put in the Docker Engine API's terms.
#[derive(Debug, Clone)]
pub struct CreatePlan {
    pub name: String,
    pub image: String,
    pub env: Vec<(&'static str, EnvValue)>,
    pub mounts: Vec<Mount>,
    pub labels: BTreeMap<String, String>,
    pub cap_drop: Vec<&'static str>,
    pub security_opt: Vec<&'static str>,
    pub init: bool,
    pub pids_limit: i64,
    pub nano_cpus: i64,
    pub memory_bytes: i64,
    pub container_port: u16,
    /// Where the runtime's port is published on the host. The engine picks the host port.
    pub host_ip: &'static str,
    pub network: &'static str,
    pub user: Option<String>,
    pub keep_id: bool,
}

/// The container for `spec`: the session's three directories and nothing else from the host,
/// hardened, limited, labeled, and reachable only on the host's loopback address.
pub fn create_plan(spec: &ContainerSpec, style: MountPathStyle) -> Result<CreatePlan, EngineError> {
    let mount = |source: &Path, target, read_only| -> Result<Mount, EngineError> {
        Ok(Mount {
            source: host_path(source, style)?,
            target,
            read_only,
        })
    };
    Ok(CreatePlan {
        name: format!("factory-session-{}", spec.session_id),
        image: spec.image.clone(),
        env: vec![
            (
                "COPILOT_CONNECTION_TOKEN",
                EnvValue::Secret(spec.connection_token.clone()),
            ),
            ("COPILOT_PORT", EnvValue::Plain(RUNTIME_PORT.to_string())),
            ("HOME", EnvValue::Plain(COPILOT_HOME.to_owned())),
            (
                "COPILOT_HOME",
                EnvValue::Plain(format!("{COPILOT_HOME}/.copilot")),
            ),
        ],
        mounts: vec![
            mount(&spec.paths.checkout, "/workspace", false)?,
            mount(&spec.paths.loadout, "/loadout", true)?,
            mount(&spec.paths.copilot_home, COPILOT_HOME, false)?,
        ],
        labels: BTreeMap::from([
            (RUNNER_LABEL.to_owned(), spec.runner_id.clone()),
            (SESSION_LABEL.to_owned(), spec.session_id.clone()),
            (LEASE_LABEL.to_owned(), spec.lease_id.clone()),
            (EPOCH_LABEL.to_owned(), spec.epoch.to_string()),
        ]),
        cap_drop: vec!["ALL"],
        security_opt: vec!["no-new-privileges"],
        init: true,
        pids_limit: PIDS_LIMIT,
        nano_cpus: (spec.cpus * 1e9).round() as i64,
        memory_bytes: i64::try_from(spec.memory_bytes).unwrap_or(i64::MAX),
        container_port: RUNTIME_PORT,
        host_ip: LOOPBACK,
        network: NETWORK,
        user: spec.user.clone(),
        keep_id: spec.keep_id,
    })
}

/// This process's user as `"<uid>:<gid>"`, for [`ContainerSpec::user`] on Linux.
#[cfg(target_os = "linux")]
pub fn host_user() -> Option<String> {
    use rustix::process::{getgid, getuid};
    Some(format!("{}:{}", getuid().as_raw(), getgid().as_raw()))
}

/// `None`: on Windows and macOS the image's user, 10001, applies.
#[cfg(not(target_os = "linux"))]
pub fn host_user() -> Option<String> {
    None
}
