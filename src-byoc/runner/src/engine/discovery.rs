//! Finding the engine: the endpoints to try, what kind of engine answered, and how it wants host
//! paths.

use std::{collections::BTreeMap, path::Path, process::Stdio};

use serde::{Deserialize, Serialize};
use tokio::{process::Command, time::timeout};

use super::{CONNECT_TIMEOUT, EngineError};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EngineKind {
    DockerDesktop,
    RancherDesktop,
    Podman,
    DockerEngine,
    Unknown,
}

/// How the engine expects the host paths of bind mounts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum MountPathStyle {
    /// The host's own paths.
    Native,
    /// `C:\a\b` as `/mnt/c/a/b`, for an engine in a WSL distribution that doesn't translate
    /// Windows paths itself, such as Podman's machine.
    WslMnt,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TargetOs {
    Windows,
    MacOs,
    Linux,
}

impl TargetOs {
    pub(crate) fn current() -> TargetOs {
        if cfg!(windows) {
            TargetOs::Windows
        } else if cfg!(target_os = "macos") {
            TargetOs::MacOs
        } else {
            TargetOs::Linux
        }
    }
}

/// An endpoint that may have an engine behind it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Candidate {
    pub uri: String,
}

/// The endpoints to try, in order: `DOCKER_HOST`, `CONTAINER_HOST`, then the platform's defaults.
/// `env` holds the environment's variables, and `podman_endpoint` the Podman machine's endpoint
/// on Windows and macOS.
pub fn candidates(
    os: TargetOs,
    env: &BTreeMap<String, String>,
    home: &Path,
    podman_endpoint: Option<String>,
) -> Vec<Candidate> {
    let variable = |name: &str| env.get(name).filter(|value| !value.is_empty()).cloned();
    let mut uris: Vec<String> = ["DOCKER_HOST", "CONTAINER_HOST"]
        .into_iter()
        .filter_map(variable)
        .collect();
    match os {
        TargetOs::Windows => {
            uris.push("npipe:////./pipe/docker_engine".to_owned());
            uris.extend(podman_endpoint);
        }
        TargetOs::MacOs => {
            let home = home.display();
            uris.push(format!("unix://{home}/.docker/run/docker.sock"));
            uris.push("unix:///var/run/docker.sock".to_owned());
            uris.push(format!("unix://{home}/.rd/docker.sock"));
            uris.extend(podman_endpoint);
        }
        TargetOs::Linux => {
            uris.push("unix:///var/run/docker.sock".to_owned());
            if let Some(runtime) = variable("XDG_RUNTIME_DIR") {
                uris.push(format!("unix://{runtime}/podman/podman.sock"));
                uris.push(format!("unix://{runtime}/docker.sock"));
            }
        }
    }
    let mut found: Vec<Candidate> = Vec::with_capacity(uris.len());
    for uri in uris {
        if !found.iter().any(|candidate| candidate.uri == uri) {
            found.push(Candidate { uri });
        }
    }
    found
}

/// Tells engines apart by what `/version` and `/info` report: the components' names, and the
/// operating system and name of the engine's host.
pub fn classify(
    component_names: &[String],
    operating_system: &str,
    name: &str,
    os: TargetOs,
) -> EngineKind {
    if component_names
        .iter()
        .any(|component| component.contains("Podman"))
    {
        EngineKind::Podman
    } else if operating_system == "Docker Desktop" {
        EngineKind::DockerDesktop
    } else if name.contains("rancher-desktop") || operating_system.contains("Rancher Desktop") {
        EngineKind::RancherDesktop
    } else if os == TargetOs::Linux {
        EngineKind::DockerEngine
    } else {
        EngineKind::Unknown
    }
}

/// Podman's machine on Windows takes WSL paths; every other engine takes the host's own.
pub fn default_style(os: TargetOs, kind: EngineKind) -> MountPathStyle {
    if os == TargetOs::Windows && kind == EngineKind::Podman {
        MountPathStyle::WslMnt
    } else {
        MountPathStyle::Native
    }
}

/// The source of a bind mount of `path`, in the engine's style.
pub fn host_path(path: &Path, style: MountPathStyle) -> Result<String, EngineError> {
    let unsupported = || EngineError::UnsupportedPath(path.to_path_buf());
    let text = path.to_str().ok_or_else(unsupported)?;
    match style {
        MountPathStyle::Native => Ok(text.to_owned()),
        MountPathStyle::WslMnt => wsl_path(text).ok_or_else(unsupported),
    }
}

/// `<drive>:\a\b` as `/mnt/<drive>/a/b`. Other paths, such as UNC paths, have no WSL path.
fn wsl_path(path: &str) -> Option<String> {
    let mut chars = path.chars();
    let drive = chars.next().filter(char::is_ascii_alphabetic)?;
    let rest = chars.as_str();
    let rest = rest
        .strip_prefix(":\\")
        .or_else(|| rest.strip_prefix(":/"))?;
    Some(format!(
        "/mnt/{}/{}",
        drive.to_ascii_lowercase(),
        rest.replace('\\', "/")
    ))
}

/// The Podman machine's API endpoint, from `podman machine inspect`, when `podman` is on `PATH`.
/// Linux has no machine: its rootless socket is a candidate of its own.
pub(super) async fn podman_endpoint(os: TargetOs) -> Option<String> {
    let field = match os {
        TargetOs::Windows => "{{.ConnectionInfo.PodmanPipe.Path}}",
        TargetOs::MacOs => "{{.ConnectionInfo.PodmanSocket.Path}}",
        TargetOs::Linux => return None,
    };
    let inspect = Command::new("podman")
        .args(["machine", "inspect", "--format", field])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .output();
    let output = timeout(CONNECT_TIMEOUT, inspect).await.ok()?.ok()?;
    let stdout = String::from_utf8(output.stdout).ok()?;
    let path = stdout.lines().next()?.trim();
    (output.status.success() && !path.is_empty()).then(|| endpoint_uri(os, path))
}

/// A named pipe such as `\\.\pipe\name` as `npipe:////./pipe/name`, and a socket as `unix://`.
pub(super) fn endpoint_uri(os: TargetOs, path: &str) -> String {
    match os {
        TargetOs::Windows => format!("npipe://{}", path.replace('\\', "/")),
        TargetOs::MacOs | TargetOs::Linux => format!("unix://{path}"),
    }
}
