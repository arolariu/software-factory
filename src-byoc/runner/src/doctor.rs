//! `factory-runner doctor`: whether this computer can host sessions. It checks the data directory,
//! the settings, the container engine and the limits it can enforce, the host's git, the
//! resources, the session image and the network, and works out the capacity that the runner would
//! report.

use std::{
    env,
    error::Error,
    fmt::Display,
    fs, io,
    path::{Path, PathBuf},
    process,
    time::Duration,
};

use bollard::{errors::Error as ApiError, models::SystemInfo};
use futures_util::future::join_all;
use serde::{Serialize, Serializer};

use crate::{
    capacity::{GIB, Resources, capacity, probe},
    engine::{Engine, EngineKind, TargetOs},
    git::{GitError, host_git_version},
    image::image_tag,
    paths::{PathError, data_dir},
    settings::Settings,
};

/// Pushes need `GIT_CONFIG_COUNT`, from git 2.31.
const OLDEST_GIT: (u32, u32, u32) = (2, 31, 0);
/// What `network` sends an HTTPS `HEAD` to: the base image's registry, and GitHub's API.
const ENDPOINTS: [&str; 2] = ["https://ghcr.io/v2/", "https://api.github.com/"];
/// How long each of the [`ENDPOINTS`] has to answer.
const NETWORK_TIMEOUT: Duration = Duration::from_secs(5);
/// The cgroup controllers through which a rootless engine on Linux limits CPUs, memory and
/// processes.
const CONTROLLERS: [&str; 3] = ["cpu", "memory", "pids"];
/// Where [`Report::render`] starts a detail: after the status, the name and a space after each.
const DETAIL_COLUMN: usize = 15;
const NO_DATA: &str = "needs the data directory";
const NO_ENGINE: &str = "needs a container engine";

/// How a check went. Only a failure fails the doctor.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Ok,
    Warn,
    Fail,
}

impl Status {
    fn as_str(self) -> &'static str {
        match self {
            Status::Ok => "ok",
            Status::Warn => "warn",
            Status::Fail => "fail",
        }
    }
}

/// One line of the report: what was checked, how it went, and what it found or why it failed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Check {
    pub name: &'static str,
    pub status: Status,
    pub detail: String,
}

impl Check {
    fn new(name: &'static str, status: Status, detail: impl Into<String>) -> Check {
        Check {
            name,
            status,
            detail: detail.into(),
        }
    }
}

/// What `doctor` found, and the capacity that the runner would report.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    /// `data`, `settings`, `engine`, `limits`, `git`, `resources`, `image` and `network`.
    pub checks: Vec<Check>,
    /// `None` without the data directory or without valid settings.
    pub capacity: Option<u32>,
    /// `None` without the data directory, whose disk's free space counts.
    #[serde(serialize_with = "resources_json")]
    pub resources: Option<Resources>,
    /// CPUs for each session.
    pub cpus: f64,
    /// GiB of memory for each session.
    pub memory_gib: u32,
}

impl Report {
    /// 1 when any check failed, and 0 otherwise: a warning doesn't fail.
    pub fn exit_code(&self) -> i32 {
        i32::from(self.checks.iter().any(|check| check.status == Status::Fail))
    }

    /// One line for each check, with any later lines of its detail under the first, then the
    /// capacity.
    pub fn render(&self) -> String {
        let indent = format!("\n{}", " ".repeat(DETAIL_COLUMN));
        let mut lines: Vec<String> = self
            .checks
            .iter()
            .map(|check| {
                format!(
                    "{:<4} {:<9} {}",
                    check.status.as_str(),
                    check.name,
                    check.detail.replace('\n', &indent)
                )
            })
            .collect();
        lines.push(match (self.capacity, &self.resources) {
            (Some(sessions), Some(resources)) => format!(
                "Capacity: {} ({}; {} and {} GiB per session)",
                counted(sessions, "session"),
                describe(resources),
                counted(self.cpus, "CPU"),
                self.memory_gib
            ),
            _ => "Capacity: unknown".to_owned(),
        });
        lines.join("\n") + "\n"
    }
}

/// `1 session`, or `2 sessions`.
fn counted(count: impl Display, noun: &str) -> String {
    let count = count.to_string();
    let plural = if count == "1" { "" } else { "s" };
    format!("{count} {noun}{plural}")
}

/// `16 cores, 31 GiB memory, 400 GiB free disk`, in whole GiB rounded down.
fn describe(resources: &Resources) -> String {
    format!(
        "{}, {} GiB memory, {} GiB free disk",
        counted(resources.cores, "core"),
        resources.memory_bytes / GIB,
        resources.free_disk_bytes / GIB
    )
}

/// The report's `resources`, in camelCase like the rest of its JSON.
fn resources_json<S: Serializer>(
    resources: &Option<Resources>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Json {
        cores: u32,
        memory_bytes: u64,
        free_disk_bytes: u64,
    }
    resources
        .map(|resources| Json {
            cores: resources.cores,
            memory_bytes: resources.memory_bytes,
            free_disk_bytes: resources.free_disk_bytes,
        })
        .serialize(serializer)
}

/// Runs every check, in order. With `build`, it builds the session image when it's missing, and
/// shows the build's progress on standard error.
pub async fn run(build: bool) -> Report {
    let data = data_dir();
    let data_check = data_check(&data);
    let data = data.ok();

    let (settings_check, settings) = match data.as_deref().map(Settings::load) {
        Some(Ok(settings)) => (Check::new("settings", Status::Ok, "valid"), Some(settings)),
        Some(Err(error)) => (
            Check::new("settings", Status::Fail, error.to_string()),
            None,
        ),
        None => (Check::new("settings", Status::Fail, NO_DATA), None),
    };
    // Without valid settings, the engine and the sessions get the defaults.
    let effective = settings.clone().unwrap_or_default();

    // Only macOS has engines under the home directory.
    let home = env::home_dir().unwrap_or_default();
    let engine = Engine::connect(&effective, &home).await;
    let (engine_check, limits) = match &engine {
        Ok(engine) => (
            Check::new("engine", Status::Ok, describe_engine(engine)),
            engine_limits(engine).await,
        ),
        Err(error) => (
            Check::new("engine", Status::Fail, error.to_string()),
            Check::new("limits", Status::Fail, NO_ENGINE),
        ),
    };

    let git = git_check(host_git_version());

    let resources = data.as_deref().map(probe);
    let resources_check = match &resources {
        Some(resources) => Check::new("resources", Status::Ok, describe(resources)),
        None => Check::new("resources", Status::Fail, NO_DATA),
    };

    let image = match &engine {
        Ok(engine) => image_check(engine, build).await,
        Err(_) => Check::new("image", Status::Fail, NO_ENGINE),
    };

    let network = network_check().await;

    Report {
        checks: vec![
            data_check,
            settings_check,
            engine_check,
            limits,
            git,
            resources_check,
            image,
            network,
        ],
        capacity: settings
            .as_ref()
            .zip(resources.as_ref())
            .map(|(settings, resources)| capacity(settings, resources)),
        resources,
        cpus: effective.cpus(),
        memory_gib: effective.memory_gib(),
    }
}

/// `data`: the data directory, which must be writable.
fn data_check(data: &Result<PathBuf, PathError>) -> Check {
    match data {
        Ok(dir) => match write_and_remove(dir) {
            Ok(()) => Check::new("data", Status::Ok, dir.display().to_string()),
            Err(error) => Check::new(
                "data",
                Status::Fail,
                format!("could not write to {}: {error}", dir.display()),
            ),
        },
        Err(error) => Check::new("data", Status::Fail, error.to_string()),
    }
}

/// Writes a file of this process's own in `dir`, then removes it.
fn write_and_remove(dir: &Path) -> io::Result<()> {
    let file = dir.join(format!(".doctor-{}", process::id()));
    fs::write(&file, "factory-runner doctor")?;
    fs::remove_file(&file)
}

/// `Rancher Desktop 29.9.2 at npipe:////./pipe/docker_engine, API 1.53, linux/amd64`.
fn describe_engine(engine: &Engine) -> String {
    let kind = match engine.kind() {
        EngineKind::DockerDesktop => "Docker Desktop",
        EngineKind::RancherDesktop => "Rancher Desktop",
        EngineKind::Podman => "Podman",
        EngineKind::DockerEngine => "Docker Engine",
        EngineKind::Unknown => "Docker-compatible engine",
    };
    format!(
        "{kind} {} at {}, API {}, {}",
        engine.version(),
        engine.endpoint(),
        engine.api_version(),
        engine.platform()
    )
}

/// `git`: the host's git pushes, so it must be 2.31 or later.
pub fn git_check(version: Result<(u32, u32, u32), GitError>) -> Check {
    match version {
        Ok(version @ (major, minor, patch)) => {
            let shown = format!("{major}.{minor}.{patch}");
            if version < OLDEST_GIT {
                Check::new(
                    "git",
                    Status::Fail,
                    format!("{shown} is too old: pushes need git 2.31 or later"),
                )
            } else {
                Check::new("git", Status::Ok, shown)
            }
        }
        Err(error) => Check::new("git", Status::Fail, error.to_string()),
    }
}

/// What the engine's `/info` reports about the limits it can enforce, and on Linux, the cgroup
/// controllers that systemd delegates to this user.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LimitSupport {
    /// `MemoryLimit`.
    pub memory_limit: bool,
    /// `PidsLimit`.
    pub pids_limit: bool,
    /// `CpuCfsQuota`.
    pub cpu_cfs_quota: bool,
    /// `SecurityOptions` holds `name=rootless`.
    pub rootless: bool,
    /// `CgroupDriver`, such as `systemd` or `cgroupfs`.
    pub cgroup_driver: String,
    /// The controllers in this user's `cgroup.controllers`, on Linux, when it can be read.
    pub delegated: Option<Vec<String>>,
}

/// `limits`: whether the engine can hold each session to its CPUs, memory and processes, on the
/// operating system `os`.
pub fn limits_check(kind: EngineKind, os: TargetOs, support: &LimitSupport) -> Check {
    let (status, detail) = match (support.rootless, os, kind) {
        (true, TargetOs::Windows | TargetOs::MacOs, EngineKind::Podman) => (
            Status::Fail,
            "rootless Podman can't enforce session limits: run podman machine set --rootful, \
             then restart the machine"
                .to_owned(),
        ),
        (true, TargetOs::Linux, _) => rootless_limits(support),
        // Its Docker-compatible /info reports no CPU limits, even when the controller is on.
        (false, _, EngineKind::Podman) => (
            Status::Ok,
            "rootful Podman can enforce CPU, memory and process limits".to_owned(),
        ),
        _ => reported_limits(support),
    };
    Check::new("limits", status, detail)
}

/// A rootless engine on Linux limits sessions through the cgroup controllers that systemd
/// delegates to its user.
fn rootless_limits(support: &LimitSupport) -> (Status, String) {
    let mut missing = Vec::new();
    match support.cgroup_driver.as_str() {
        "systemd" => {}
        "" => missing.push("its cgroup driver isn't systemd".to_owned()),
        driver => missing.push(format!("its cgroup driver is {driver}, not systemd")),
    }
    match &support.delegated {
        None => missing.push("this user's cgroup controllers can't be read".to_owned()),
        Some(delegated) => {
            let lacking: Vec<&str> = CONTROLLERS
                .into_iter()
                .filter(|controller| !delegated.iter().any(|name| name == controller))
                .collect();
            match lacking.as_slice() {
                [] => {}
                [one] => missing.push(format!("the {one} controller isn't delegated to this user")),
                several => missing.push(format!(
                    "the {} controllers aren't delegated to this user",
                    and_list(several)
                )),
            }
        }
    }
    if missing.is_empty() {
        (
            Status::Ok,
            "rootless, with the cpu, memory and pids controllers delegated through systemd"
                .to_owned(),
        )
    } else {
        (
            Status::Fail,
            format!(
                "the rootless engine can't enforce session limits ({}): enable cgroup delegation \
                 for this user, or run the engine rootful",
                missing.join("; ")
            ),
        )
    }
}

/// Every other engine's `/info` reports the limits it can enforce.
fn reported_limits(support: &LimitSupport) -> (Status, String) {
    let missing: Vec<&str> = [
        (support.cpu_cfs_quota, "CPU"),
        (support.memory_limit, "memory"),
        (support.pids_limit, "process"),
    ]
    .into_iter()
    .filter_map(|(enforced, limit)| (!enforced).then_some(limit))
    .collect();
    if missing.is_empty() {
        (
            Status::Ok,
            "the engine can enforce CPU, memory and process limits".to_owned(),
        )
    } else {
        (
            Status::Fail,
            format!("the engine can't enforce {} limits", and_list(&missing)),
        )
    }
}

/// `a`, `a and b`, or `a, b and c`.
fn and_list(items: &[&str]) -> String {
    match items {
        [] => String::new(),
        [only] => (*only).to_owned(),
        [rest @ .., last] => format!("{} and {last}", rest.join(", ")),
    }
}

/// The controllers that a `cgroup.controllers` file lists, such as `cpuset cpu io memory pids`.
pub fn parse_controllers(text: &str) -> Vec<String> {
    text.split_whitespace().map(str::to_owned).collect()
}

/// What `info` reports, with the `delegated` controllers.
fn limit_support(info: &SystemInfo, delegated: Option<Vec<String>>) -> LimitSupport {
    LimitSupport {
        memory_limit: info.memory_limit == Some(true),
        pids_limit: info.pids_limit == Some(true),
        cpu_cfs_quota: info.cpu_cfs_quota == Some(true),
        // Each option is `name=<name>`, then a `,<key>=<value>` for each of its settings.
        rootless: info
            .security_options
            .iter()
            .flatten()
            .any(|option| option.split(',').next() == Some("name=rootless")),
        cgroup_driver: info
            .cgroup_driver
            .map(|driver| driver.to_string())
            .unwrap_or_default(),
        delegated,
    }
}

/// `limits`, from the engine's `/info`.
async fn engine_limits(engine: &Engine) -> Check {
    match engine.client().info().await {
        Ok(info) => limits_check(
            engine.kind(),
            this_os(),
            &limit_support(&info, delegated_controllers()),
        ),
        Err(error) => Check::new(
            "limits",
            Status::Fail,
            format!("could not read the engine's /info: {}", with_causes(&error)),
        ),
    }
}

/// The operating system that the runner runs on.
fn this_os() -> TargetOs {
    if cfg!(windows) {
        TargetOs::Windows
    } else if cfg!(target_os = "macos") {
        TargetOs::MacOs
    } else {
        TargetOs::Linux
    }
}

/// The cgroup controllers that systemd delegates to this user, when they can be read.
#[cfg(target_os = "linux")]
fn delegated_controllers() -> Option<Vec<String>> {
    let uid = rustix::process::getuid().as_raw();
    let path =
        format!("/sys/fs/cgroup/user.slice/user-{uid}.slice/user@{uid}.service/cgroup.controllers");
    fs::read_to_string(path)
        .ok()
        .map(|text| parse_controllers(&text))
}

/// Only Linux delegates cgroup controllers to a user.
#[cfg(not(target_os = "linux"))]
fn delegated_controllers() -> Option<Vec<String>> {
    None
}

/// `image`: the session image, which `build` builds when it's missing.
async fn image_check(engine: &Engine, build: bool) -> Check {
    let tag = image_tag();
    match engine.client().inspect_image(&tag).await {
        Ok(_) => Check::new("image", Status::Ok, tag),
        Err(ApiError::DockerResponseServerError {
            status_code: 404, ..
        }) if build => {
            // The base image's pull reports no progress.
            eprintln!("pulling the Copilot base image (about 540 MB); this can take a few minutes");
            match engine.ensure_image(&|step| eprintln!("{step}")).await {
                Ok(tag) => Check::new("image", Status::Ok, tag),
                Err(error) => Check::new("image", Status::Fail, with_causes(&error)),
            }
        }
        Err(ApiError::DockerResponseServerError {
            status_code: 404, ..
        }) => Check::new(
            "image",
            Status::Warn,
            "not built yet: run factory-runner doctor --build",
        ),
        Err(error) => Check::new(
            "image",
            Status::Fail,
            format!("could not inspect {tag}: {}", with_causes(&error)),
        ),
    }
}

/// `network`: an HTTPS `HEAD` to each of the [`ENDPOINTS`], which may answer with any status.
async fn network_check() -> Check {
    // reqwest's own builder, which sets up its own TLS provider.
    let client = match reqwest::Client::builder()
        .user_agent(concat!("factory-runner/", env!("CARGO_PKG_VERSION")))
        .redirect(reqwest::redirect::Policy::none())
        .timeout(NETWORK_TIMEOUT)
        .build()
    {
        Ok(client) => client,
        Err(error) => {
            return Check::new(
                "network",
                Status::Fail,
                format!("could not set up HTTPS: {}", with_causes(&error)),
            );
        }
    };
    let failures: Vec<String> = join_all(ENDPOINTS.map(|url| head(&client, url)))
        .await
        .into_iter()
        .filter_map(Result::err)
        .collect();
    if failures.is_empty() {
        Check::new(
            "network",
            Status::Ok,
            format!("{} answered", and_list(&ENDPOINTS)),
        )
    } else {
        Check::new("network", Status::Fail, failures.join("; "))
    }
}

/// Why `url` didn't answer a `HEAD`, if it didn't.
async fn head(client: &reqwest::Client, url: &str) -> Result<(), String> {
    match client.head(url).send().await {
        Ok(_) => Ok(()),
        Err(error) if error.is_timeout() => Err(format!(
            "{url} didn't answer within {} seconds",
            NETWORK_TIMEOUT.as_secs()
        )),
        Err(error) => Err(format!("{url}: {}", with_causes(&error.without_url()))),
    }
}

/// An error and its causes, leaving out a cause that the message already includes.
fn with_causes(error: &dyn Error) -> String {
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

#[cfg(test)]
mod tests;
