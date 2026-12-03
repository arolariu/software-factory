//! The engine driver: session containers on any engine that speaks the Docker Engine API, such as
//! Docker Desktop, Podman, Rancher Desktop or Docker Engine, through bollard.

mod discovery;
mod spec;

use std::{
    collections::{BTreeMap, HashMap},
    env,
    path::{Path, PathBuf},
    time::Duration,
};

use bollard::{
    Docker,
    container::LogOutput,
    errors::Error as ApiError,
    exec::{CreateExecOptions, StartExecResults},
    models::{
        ContainerCreateBody, ContainerInspectResponse, ContainerSummary, ContainerSummaryStateEnum,
        HostConfig, Mount as ApiMount, MountType, NetworkCreateRequest, PortBinding,
    },
    query_parameters::{
        CreateContainerOptionsBuilder, CreateImageOptionsBuilder, ListContainersOptionsBuilder,
        RemoveContainerOptionsBuilder, StopContainerOptionsBuilder,
    },
};
use futures_util::StreamExt;
use thiserror::Error;
use tokio::time::{sleep, timeout};

pub use discovery::{
    Candidate, EngineKind, MountPathStyle, TargetOs, candidates, classify, default_style, host_path,
};
pub use spec::{ContainerSpec, CreatePlan, EnvValue, Mount, create_plan, host_user};

use crate::settings::Settings;
use discovery::podman_endpoint;
use spec::{
    EPOCH_LABEL, LEASE_LABEL, LOOPBACK, NETWORK, RUNNER_LABEL, RUNTIME_PORT, SESSION_LABEL,
};

/// How long each candidate endpoint has to connect and answer.
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
/// The environment variables that [`candidates`] reads.
const ENDPOINT_VARIABLES: [&str; 3] = ["DOCKER_HOST", "CONTAINER_HOST", "XDG_RUNTIME_DIR"];
/// Seconds that a stopping container gets before the engine kills it.
const STOP_GRACE_SECONDS: i32 = 30;
/// The engine may record an exec's exit code a moment after its output ends: up to 5 seconds.
const EXIT_CODE_POLLS: u32 = 100;
const EXIT_CODE_POLL: Duration = Duration::from_millis(50);

#[derive(Debug, Error)]
pub enum EngineError {
    #[error("no container engine answered: {}", describe(.0))]
    Unreachable(Vec<Attempt>),
    #[error("{} can't be bind-mounted into a session container", .0.display())]
    UnsupportedPath(PathBuf),
    /// A container with the session's name exists, with this ID.
    #[error("a session container with this name already exists: {0}")]
    AlreadyExists(String),
    /// The engine published the runtime's port on these addresses instead of on 127.0.0.1 alone.
    #[error("the engine published the runtime's port on [{}], not on 127.0.0.1 alone", .0.join(", "))]
    NotLoopback(Vec<String>),
    /// The engine dropped one or more requested resource limits when creating the container.
    #[error("the engine discarded container limits: {}", .0.join("; "))]
    LimitsDiscarded(Vec<String>),
    #[error("the engine didn't report the command's exit code")]
    NoExitCode,
    /// The engine's reason, then the last lines of the failing build step's output, which the
    /// reason leaves out.
    #[error("the session image didn't build: {0}")]
    Build(String),
    #[error(transparent)]
    Api(#[from] ApiError),
}

fn describe(attempts: &[Attempt]) -> String {
    let described: Vec<String> = attempts
        .iter()
        .map(|attempt| format!("{} ({})", attempt.uri, attempt.reason))
        .collect();
    described.join("; ")
}

/// A candidate endpoint that didn't answer, and why.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Attempt {
    pub uri: String,
    pub reason: String,
}

/// A started session container, and the host port of its runtime on 127.0.0.1.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Started {
    pub id: String,
    pub port: u16,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExecOutput {
    pub exit_code: i64,
    pub stdout: String,
    pub stderr: String,
}

/// One of the runner's containers, as its labels describe it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Labeled {
    pub id: String,
    pub session_id: String,
    pub lease_id: String,
    pub epoch: u64,
    pub running: bool,
}

/// What the engine reports about a container's isolation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Inspected {
    /// Every host address of the runtime's published port, comma-separated: `127.0.0.1` when
    /// it's published on loopback alone.
    pub host_ip: String,
    pub host_port: u16,
    /// As the engine reports it: Docker gives `ALL`, and Podman the capabilities that it dropped.
    pub cap_drop: Vec<String>,
    pub security_opt: Vec<String>,
    pub init: bool,
    pub pids_limit: i64,
    pub nano_cpus: i64,
    pub memory_bytes: i64,
    pub privileged: bool,
    /// The networks the container is attached to, comma-separated, or else the engine's network
    /// mode. Podman reports the mode of a container on any bridge network as `bridge`.
    pub network_mode: String,
    pub user: String,
    /// Each mount's source, target, and whether it's read-only.
    pub mounts: Vec<(String, String, bool)>,
}

/// What the engine reported about itself, from which [`classify`] told its kind.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reported {
    /// The names of `/version`'s components.
    pub components: Vec<String>,
    /// `/info`'s operating system of the engine's host.
    pub operating_system: String,
    /// `/info`'s name of the engine's host.
    pub name: String,
}

/// A connection to the engine that answered first.
#[derive(Debug, Clone)]
pub struct Engine {
    docker: Docker,
    kind: EngineKind,
    endpoint: String,
    api_version: String,
    platform: String,
    /// The engine's release, from `/version`.
    version: String,
    mount_style: MountPathStyle,
    rootless: bool,
    reported: Reported,
}

impl Engine {
    /// Connects to the first of the [`candidates`] that answers, giving each [`CONNECT_TIMEOUT`],
    /// and negotiates the API version. The error names every candidate and why it failed.
    pub async fn connect(settings: &Settings, home: &Path) -> Result<Engine, EngineError> {
        let os = TargetOs::current();
        let env: BTreeMap<String, String> = ENDPOINT_VARIABLES
            .into_iter()
            .filter_map(|name| Some((name.to_owned(), env::var(name).ok()?)))
            .collect();
        let podman = podman_endpoint(os).await;
        connect_to(
            &candidates(os, &env, home, podman),
            os,
            settings.mount_paths,
        )
        .await
    }

    /// Connects to the engine at `uri` alone, as [`Self::connect`] does with each candidate.
    pub async fn connect_uri(settings: &Settings, uri: &str) -> Result<Engine, EngineError> {
        let candidate = Candidate {
            uri: uri.to_owned(),
        };
        connect_to(&[candidate], TargetOs::current(), settings.mount_paths).await
    }

    pub fn kind(&self) -> EngineKind {
        self.kind
    }

    pub fn endpoint(&self) -> &str {
        &self.endpoint
    }

    /// The API version that this driver and the engine agreed on.
    pub fn api_version(&self) -> &str {
        &self.api_version
    }

    /// The engine's platform, such as `linux/amd64`.
    pub fn platform(&self) -> &str {
        &self.platform
    }

    /// The engine's own release, such as `29.9.2`.
    pub fn version(&self) -> &str {
        &self.version
    }

    pub fn mount_style(&self) -> MountPathStyle {
        self.mount_style
    }

    /// Whether `/info`'s security options report the engine as running rootless.
    pub fn is_rootless(&self) -> bool {
        self.rootless
    }

    /// What the engine reported about itself when it was classified.
    pub fn reported(&self) -> &Reported {
        &self.reported
    }

    /// The engine's API client, for the crate's other modules.
    pub(crate) fn client(&self) -> &Docker {
        &self.docker
    }

    /// Pulls `image`, and returns once the engine has all of it.
    pub async fn pull(&self, image: &str) -> Result<(), EngineError> {
        let options = CreateImageOptionsBuilder::new().from_image(image).build();
        let mut progress = self.docker.create_image(Some(options), None, None);
        while let Some(step) = progress.next().await {
            step?;
        }
        Ok(())
    }

    /// Creates the `factory-runner` bridge network unless it exists. Another task may create it
    /// at the same moment, so a conflict counts as success.
    pub async fn ensure_network(&self) -> Result<(), EngineError> {
        match self.docker.inspect_network(NETWORK, None).await {
            Ok(_) => return Ok(()),
            Err(error) if status(&error) != Some(404) => return Err(error.into()),
            Err(_) => {}
        }
        let request = NetworkCreateRequest {
            name: NETWORK.to_owned(),
            driver: Some("bridge".to_owned()),
            ..Default::default()
        };
        match self.docker.create_network(request).await {
            Err(error) if status(&error) != Some(409) => Err(error.into()),
            _ => Ok(()),
        }
    }

    /// Creates and starts the session's container, and reads the runtime's published port. A
    /// port published anywhere but on 127.0.0.1 alone removes the container again.
    pub async fn start(&self, spec: &ContainerSpec) -> Result<Started, EngineError> {
        let plan = create_plan(spec, self.mount_style)?;
        let options = CreateContainerOptionsBuilder::new()
            .name(&plan.name)
            .build();
        let created = match self
            .docker
            .create_container(Some(options), to_bollard(&plan))
            .await
        {
            Ok(created) => created,
            Err(error) => {
                // Docker refuses a name in use with 409 and Podman with 500, so the name decides.
                if status(&error).is_some()
                    && let Ok(existing) = self.docker.inspect_container(&plan.name, None).await
                    && let Some(id) = existing.id
                {
                    return Err(EngineError::AlreadyExists(id));
                }
                return Err(error.into());
            }
        };
        let dropped = limit_warnings(&created.warnings);
        if !dropped.is_empty() {
            let _ = self.force_remove(&created.id).await;
            return Err(EngineError::LimitsDiscarded(dropped));
        }
        let id = created.id;
        if let Err(error) = self.docker.start_container(&id, None).await {
            // The reason it didn't start matters more than a failed cleanup.
            let _ = self.force_remove(&id).await;
            return Err(error.into());
        }
        let checked = match self.docker.inspect_container(&id, None).await {
            Ok(container) => loopback_port(&published(&container)),
            Err(error) => Err(error.into()),
        };
        match checked {
            Ok(port) => Ok(Started { id, port }),
            Err(error) => {
                // Force-remove without waiting for the stop grace period, and keep the main error.
                let _ = self.force_remove(&id).await;
                Err(error)
            }
        }
    }

    /// Runs `argv` in the container as the container's user, and collects its output.
    pub async fn exec(&self, container: &str, argv: &[&str]) -> Result<ExecOutput, EngineError> {
        let options = CreateExecOptions {
            cmd: Some(argv.to_vec()),
            attach_stdout: Some(true),
            attach_stderr: Some(true),
            ..Default::default()
        };
        let exec = self.docker.create_exec(container, options).await?;
        let (mut stdout, mut stderr) = (Vec::new(), Vec::new());
        if let StartExecResults::Attached { mut output, .. } =
            self.docker.start_exec(&exec.id, None).await?
        {
            while let Some(chunk) = output.next().await {
                match chunk? {
                    LogOutput::StdOut { message } => stdout.extend_from_slice(&message),
                    LogOutput::StdErr { message } => stderr.extend_from_slice(&message),
                    _ => {}
                }
            }
        }
        Ok(ExecOutput {
            exit_code: self.exit_code(&exec.id).await?,
            stdout: String::from_utf8_lossy(&stdout).into_owned(),
            stderr: String::from_utf8_lossy(&stderr).into_owned(),
        })
    }

    async fn exit_code(&self, exec: &str) -> Result<i64, EngineError> {
        for _ in 0..EXIT_CODE_POLLS {
            let inspected = self.docker.inspect_exec(exec).await?;
            if inspected.running != Some(true)
                && let Some(code) = inspected.exit_code
            {
                return Ok(code);
            }
            sleep(EXIT_CODE_POLL).await;
        }
        Err(EngineError::NoExitCode)
    }

    pub async fn inspect(&self, container: &str) -> Result<Inspected, EngineError> {
        let inspected = self.docker.inspect_container(container, None).await?;
        let bindings = published(&inspected);
        let networks = attached(&inspected);
        let host = inspected.host_config.unwrap_or_default();
        let ips: Vec<&str> = bindings.iter().map(|(ip, _)| ip.as_str()).collect();
        Ok(Inspected {
            host_ip: ips.join(","),
            host_port: bindings.first().map_or(0, |(_, port)| *port),
            cap_drop: host.cap_drop.unwrap_or_default(),
            security_opt: host.security_opt.unwrap_or_default(),
            init: host.init.unwrap_or(false),
            pids_limit: host.pids_limit.unwrap_or_default(),
            nano_cpus: host.nano_cpus.unwrap_or_default(),
            memory_bytes: host.memory.unwrap_or_default(),
            privileged: host.privileged.unwrap_or_default(),
            network_mode: networks.or(host.network_mode).unwrap_or_default(),
            user: inspected
                .config
                .and_then(|config| config.user)
                .unwrap_or_default(),
            mounts: inspected
                .mounts
                .unwrap_or_default()
                .into_iter()
                .map(|mount| {
                    (
                        mount.source.unwrap_or_default(),
                        mount.destination.unwrap_or_default(),
                        !mount.rw.unwrap_or(true),
                    )
                })
                .collect(),
        })
    }

    /// The runner's containers, running or not, found by their labels. A container without the
    /// session's labels is left out.
    pub async fn list(&self, runner_id: &str) -> Result<Vec<Labeled>, EngineError> {
        let filters = HashMap::from([("label", vec![format!("{RUNNER_LABEL}={runner_id}")])]);
        let options = ListContainersOptionsBuilder::new()
            .all(true)
            .filters(&filters)
            .build();
        let containers = self.docker.list_containers(Some(options)).await?;
        Ok(containers.into_iter().filter_map(labeled).collect())
    }

    /// Stops the container, which the engine kills after a 30-second grace period, then removes
    /// it by force. A container that's already gone counts as removed.
    pub async fn stop_and_remove(&self, container: &str) -> Result<(), EngineError> {
        let stop = StopContainerOptionsBuilder::new()
            .t(STOP_GRACE_SECONDS)
            .build();
        // When stopping fails, the forced removal kills the container instead.
        if let Err(error) = self.docker.stop_container(container, Some(stop)).await
            && status(&error) == Some(404)
        {
            return Ok(());
        }
        self.force_remove(container).await
    }

    /// Removes the container by force without waiting for it to stop. A container that's already
    /// gone counts as removed.
    async fn force_remove(&self, container: &str) -> Result<(), EngineError> {
        let remove = RemoveContainerOptionsBuilder::new()
            .force(true)
            .v(true)
            .build();
        match self.docker.remove_container(container, Some(remove)).await {
            Err(error) if status(&error) != Some(404) => Err(error.into()),
            _ => Ok(()),
        }
    }
}

/// Tries each candidate in turn, giving each [`CONNECT_TIMEOUT`], and keeps the first that
/// answers.
async fn connect_to(
    candidates: &[Candidate],
    os: TargetOs,
    mount_paths: Option<MountPathStyle>,
) -> Result<Engine, EngineError> {
    let mut attempts = Vec::with_capacity(candidates.len());
    for Candidate { uri } in candidates {
        let reason = match timeout(CONNECT_TIMEOUT, probe(uri, os, mount_paths)).await {
            Ok(Ok(engine)) => return Ok(engine),
            Ok(Err(error)) => with_causes(&error),
            Err(_) => format!("no answer within {} seconds", CONNECT_TIMEOUT.as_secs()),
        };
        attempts.push(Attempt {
            uri: uri.clone(),
            reason,
        });
    }
    Err(EngineError::Unreachable(attempts))
}

/// Connects to `uri`, negotiates the API version, and tells what kind of engine answered.
async fn probe(
    uri: &str,
    os: TargetOs,
    mount_paths: Option<MountPathStyle>,
) -> Result<Engine, ApiError> {
    let docker = Docker::connect_with_host(uri)?.negotiate_version().await?;
    let version = docker.version().await?;
    let info = docker.info().await?;
    let rootless = info.security_options.as_deref().is_some_and(|options| {
        options
            .iter()
            .any(|option| option.split(',').next() == Some("name=rootless"))
    });
    let reported = Reported {
        components: version
            .components
            .unwrap_or_default()
            .into_iter()
            .map(|component| component.name)
            .collect(),
        operating_system: info.operating_system.unwrap_or_default(),
        name: info.name.unwrap_or_default(),
    };
    let kind = classify(
        &reported.components,
        &reported.operating_system,
        &reported.name,
        os,
    );
    Ok(Engine {
        api_version: docker.client_version().to_string(),
        platform: format!(
            "{}/{}",
            version.os.unwrap_or_default(),
            version.arch.unwrap_or_default()
        ),
        version: version.version.unwrap_or_default(),
        mount_style: mount_paths.unwrap_or_else(|| default_style(os, kind)),
        rootless,
        endpoint: uri.to_owned(),
        kind,
        reported,
        docker,
    })
}

/// An error and its causes, leaving out a cause that the message already includes.
pub(crate) fn with_causes(error: &dyn std::error::Error) -> String {
    let mut text = error.to_string();
    let mut cause = error.source();
    while let Some(next) = cause {
        let more = next.to_string();
        if !text.contains(&more) {
            text = format!("{text}: {more}");
        }
        cause = next.source();
    }
    text
}

/// The HTTP status with which the engine refused a request.
fn status(error: &ApiError) -> Option<u16> {
    match error {
        ApiError::DockerResponseServerError { status_code, .. } => Some(*status_code),
        _ => None,
    }
}

/// Each host address and port where the engine published the runtime's port.
fn published(container: &ContainerInspectResponse) -> Vec<(String, u16)> {
    let key = format!("{RUNTIME_PORT}/tcp");
    container
        .network_settings
        .as_ref()
        .and_then(|settings| settings.ports.as_ref())
        .and_then(|ports| ports.get(&key))
        .and_then(Option::as_ref)
        .into_iter()
        .flatten()
        .map(|binding| {
            let port = binding
                .host_port
                .as_deref()
                .and_then(|port| port.parse().ok());
            (
                binding.host_ip.clone().unwrap_or_default(),
                port.unwrap_or(0),
            )
        })
        .collect()
}

/// Warnings from container creation that indicate the engine dropped a resource limit.
fn limit_warnings(warnings: &[String]) -> Vec<String> {
    warnings
        .iter()
        .filter(|warning| {
            let lower = warning.to_ascii_lowercase();
            lower.contains("limitation discarded")
                || lower.contains("resource limits are not supported")
        })
        .cloned()
        .collect()
}

/// The runtime's host port, when the engine published it on 127.0.0.1 alone.
fn loopback_port(bindings: &[(String, u16)]) -> Result<u16, EngineError> {
    match bindings {
        [(ip, port)] if ip == LOOPBACK && *port != 0 => Ok(*port),
        _ => Err(EngineError::NotLoopback(
            bindings
                .iter()
                .map(|(ip, port)| format!("{ip}:{port}"))
                .collect(),
        )),
    }
}

/// The networks the container is attached to, comma-separated, when the engine lists any.
fn attached(container: &ContainerInspectResponse) -> Option<String> {
    let mut names: Vec<&str> = container
        .network_settings
        .as_ref()?
        .networks
        .as_ref()?
        .keys()
        .map(String::as_str)
        .collect();
    names.sort_unstable();
    (!names.is_empty()).then(|| names.join(","))
}

fn labeled(container: ContainerSummary) -> Option<Labeled> {
    let labels = container.labels?;
    Some(Labeled {
        id: container.id?,
        session_id: labels.get(SESSION_LABEL)?.clone(),
        lease_id: labels.get(LEASE_LABEL)?.clone(),
        epoch: labels.get(EPOCH_LABEL)?.parse().ok()?,
        running: container.state == Some(ContainerSummaryStateEnum::RUNNING),
    })
}

/// The plan in the Docker Engine API's terms.
fn to_bollard(plan: &CreatePlan) -> ContainerCreateBody {
    let port = format!("{}/tcp", plan.container_port);
    let owned = |values: &[&str]| values.iter().map(|&value| value.to_owned()).collect();
    let mounts = plan
        .mounts
        .iter()
        .map(|mount| ApiMount {
            typ: Some(MountType::BIND),
            source: Some(mount.source.clone()),
            target: Some(mount.target.to_owned()),
            read_only: Some(mount.read_only),
            ..Default::default()
        })
        .collect();
    let loopback = PortBinding {
        host_ip: Some(plan.host_ip.to_owned()),
        host_port: Some(String::new()),
    };
    ContainerCreateBody {
        image: Some(plan.image.clone()),
        user: plan.user.clone(),
        env: Some(
            plan.env
                .iter()
                .map(|(name, value)| format!("{name}={}", value.expose()))
                .collect(),
        ),
        labels: Some(plan.labels.clone().into_iter().collect()),
        exposed_ports: Some(vec![port.clone()]),
        host_config: Some(HostConfig {
            mounts: Some(mounts),
            cap_drop: Some(owned(&plan.cap_drop)),
            security_opt: Some(owned(&plan.security_opt)),
            init: Some(plan.init),
            pids_limit: Some(plan.pids_limit),
            nano_cpus: Some(plan.nano_cpus),
            memory: Some(plan.memory_bytes),
            port_bindings: Some(HashMap::from([(port, Some(vec![loopback]))])),
            network_mode: Some(plan.network.to_owned()),
            privileged: Some(false),
            userns_mode: plan.keep_id.then(|| "keep-id".to_owned()),
            ..Default::default()
        }),
        ..Default::default()
    }
}

#[cfg(test)]
mod tests;
