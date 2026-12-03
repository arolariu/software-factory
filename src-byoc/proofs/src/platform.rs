//! Proofs 5, 6, 7, 8 and 10: the runner link's paths, the container engines, one Copilot
//! account's sessions in parallel, safe git, and a runner's own Copilot grant. Each proof records
//! what it observed, and its judge decides from those observations alone. Proofs 5, 6 and 8
//! observe through submodules of their own.

mod engines;
mod link;
mod safe_git;

use std::{
    collections::BTreeSet,
    fs, io, panic,
    path::Path,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use copilot_sdk::SessionEvent;
use factory_link::{LinkError, PathKind, RelayChoice};
use factory_runner::{
    engine::{Engine, EngineError, Inspected, MountPathStyle},
    git::GitError,
    paths::PathError,
    settings::SettingsError,
    token::SecretToken,
};
use futures_util::future::join_all;
use reqwest::{Method, header::ACCEPT};
use serde_json::Value;
use thiserror::Error;
use tokio::time::sleep;

use crate::{
    cli::LinkArgs,
    context::ProofContext,
    device_flow::{FlowError, Grant, TokioSleeper, authorize, refresh},
    receipt::{self, Evidence, ProofReceipt, Secrets},
    sessions::{
        Verdict, number, old_token_status,
        rig::{RigError, RigSetup, SessionRig},
        same_word, turn_ended_since,
    },
};

const PROMPT_7: &str =
    "Use glob to count the files in /workspace, then call report_progress with the count.";
const PROMPT_10B: &str = "Call report_progress with 'grant-b', and stop.";
const PROMPT_10A: &str = "Call report_progress with 'grant-a', and stop.";
/// The third file of Proof 7's workspaces, beside the rig's `README.md` and `AGENTS.md`.
const NOTES: &str = "# Notes\n\nThe third file of a throwaway workspace for the BYOC runner's \
                     proofs.\n";
/// The longest that a prompt's turn takes.
const TURN: Duration = Duration::from_secs(10 * 60);
/// How often Proof 7 looks at its sessions.
const POLL: Duration = Duration::from_millis(250);
/// The fewest sessions that one account must run at once: the factory's default account limit.
const MIN_PARALLEL: u32 = 3;
/// The limits of the proofs' own containers: the session defaults, which Proof 6 checks.
const CPUS: f64 = 2.0;
const MEMORY_GIB: u64 = 3;
const PIDS_LIMIT: i64 = 512;
const MEMORY_BYTES: i64 = 3 << 30;
const NANO_CPUS: i64 = 2_000_000_000;
/// The same limits, as the container's cgroup shows them.
const MEMORY_MAX: &str = "3221225472";
const PIDS_MAX: &str = "512";
const CPU_MAX: &str = "200000 100000";
/// An empty bounding set: every capability dropped.
const NO_CAPABILITIES: &str = "0000000000000000";
const NETWORK: &str = "factory-runner";
const LOOPBACK: &str = "127.0.0.1";
/// A session container's mounts, by their targets, and whether each is read-only.
/// `init: true` injects `docker-init` / `catatonit` into the OCI spec rather than adding a user
/// bind mount, so `inspect` still reports these three mounts alone.
const MOUNTS: [(&str, bool); 3] = [
    ("/copilot-home", false),
    ("/loadout", true),
    ("/workspace", false),
];
/// How many times as long checkout I/O may take through a bind mount as in the container's own
/// `/tmp`.
const BIND_IO_THRESHOLD: f64 = 3.0;
const GITHUB_API: &str = "https://api.github.com";
/// The most of a command's error output that a problem quotes.
const QUOTED_CHARS: usize = 500;

/// Why a platform proof couldn't go on. The message never holds a secret.
#[derive(Debug, Error)]
pub enum PlatformError {
    #[error("the run has no container engine")]
    NoEngine,
    #[error("the run has no Copilot grant")]
    NoGrant,
    #[error("the run has no disposable repository")]
    NoRepo,
    #[error(transparent)]
    Rig(#[from] RigError),
    #[error(transparent)]
    Engine(#[from] EngineError),
    #[error(transparent)]
    Settings(#[from] SettingsError),
    #[error(transparent)]
    Paths(#[from] PathError),
    #[error(transparent)]
    Git(#[from] GitError),
    #[error(transparent)]
    Link(#[from] LinkError),
    #[error("the second device flow failed: {0}")]
    Flow(#[from] FlowError),
    #[error("the link's stream failed: {0}")]
    Stream(String),
    #[error("{0}")]
    Files(String),
    #[error("could not reach GitHub: {0}")]
    GitHub(String),
    #[error("{0}")]
    Unexpected(String),
    /// Something that the proof waited for didn't happen in time.
    #[error("{0}")]
    Timeout(String),
}

/// Proof 5's scenarios.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Scenario {
    SameComputer,
    Lan,
    Internet,
    RelayN0,
    RelaySelfHosted,
}

impl Scenario {
    fn parse(name: &str) -> Option<Scenario> {
        Some(match name {
            "same-computer" => Scenario::SameComputer,
            "lan" => Scenario::Lan,
            "internet" => Scenario::Internet,
            "relay-n0" => Scenario::RelayN0,
            "relay-self-hosted" => Scenario::RelaySelfHosted,
            _ => return None,
        })
    }

    fn as_str(self) -> &'static str {
        match self {
            Scenario::SameComputer => "same-computer",
            Scenario::Lan => "lan",
            Scenario::Internet => "internet",
            Scenario::RelayN0 => "relay-n0",
            Scenario::RelaySelfHosted => "relay-self-hosted",
        }
    }

    /// The path that the scenario must end on: none for `internet`, which takes whichever it got.
    fn path(self) -> Option<PathKind> {
        match self {
            Scenario::SameComputer | Scenario::Lan => Some(PathKind::Direct),
            Scenario::RelayN0 | Scenario::RelaySelfHosted => Some(PathKind::Relay),
            Scenario::Internet => None,
        }
    }
}

/// The scenario of a link command, once its relay agrees with it: `relay-self-hosted` needs
/// `--relay` with the relay's URL, `relay-n0` takes n0's relays alone, and `--relay-only` needs a
/// relay. The error is the usage problem, found before anything connects.
pub fn check_link_args(args: &LinkArgs) -> Result<Scenario, String> {
    let scenario = Scenario::parse(&args.scenario)
        .ok_or_else(|| format!("{:?} is not one of Proof 5's scenarios", args.scenario))?;
    let refused = match (scenario, &args.relay) {
        (Scenario::RelaySelfHosted, RelayChoice::None | RelayChoice::N0) => {
            Some("relay-self-hosted needs --relay with the self-hosted relay's URL")
        }
        (Scenario::RelayN0, RelayChoice::Url(_)) => {
            Some("relay-n0 takes n0's relays, not a relay's URL: leave out --relay")
        }
        (Scenario::RelayN0, RelayChoice::None) => {
            Some("relay-n0 needs n0's relays: leave out --relay, or pass --relay n0")
        }
        (_, RelayChoice::None) if args.relay_only => {
            Some("--relay-only turns direct paths off, so it needs a relay: n0 or a relay's URL")
        }
        _ => None,
    };
    match refused {
        Some(problem) => Err(problem.to_owned()),
        None => Ok(scenario),
    }
}

/// Proof 5's observations by the dialer: in `link-dial`, or in `run`'s same-computer scenario.
#[derive(Debug, Clone)]
pub struct P5Observed {
    pub platform: String,
    pub stopped: Option<String>,
    pub scenario: Scenario,
    /// The dialer's relay.
    pub relay: RelayChoice,
    /// Whether the dialer's direct paths were off.
    pub relay_only: bool,
    /// The relay in the listener's address: the one that the dialer reaches it through when
    /// there's no direct path.
    pub listener_relay: Option<String>,
    /// Whether Windows asked to let the program through its firewall, from `--firewall-prompt`.
    pub firewall_prompt: Option<bool>,
    /// The first ping's echo came back.
    pub connected: bool,
    pub connect_ms: Option<f64>,
    /// The median round trip of 20 pings of 1 KiB.
    pub rtt_ms_p50: Option<f64>,
    /// For 64 MiB sent and echoed back.
    pub throughput_mbps: Option<f64>,
    /// The connection's path after the measurements.
    pub path: Option<PathKind>,
    /// A ping came back from the restarted listener.
    pub reconnected: bool,
    /// How long the link was down, as the dialer saw it: from the old listener's last echo to the
    /// restarted listener's first.
    pub reconnect_ms: Option<f64>,
}

impl P5Observed {
    fn new(
        platform: String,
        scenario: Scenario,
        relay: RelayChoice,
        relay_only: bool,
        firewall_prompt: Option<bool>,
    ) -> P5Observed {
        P5Observed {
            platform,
            stopped: None,
            scenario,
            relay,
            relay_only,
            listener_relay: None,
            firewall_prompt,
            connected: false,
            connect_ms: None,
            rtt_ms_p50: None,
            throughput_mbps: None,
            path: None,
            reconnected: false,
            reconnect_ms: None,
        }
    }
}

/// Proof 5's observations by `link-listen`.
#[derive(Debug, Clone)]
pub struct P5Listened {
    pub platform: String,
    pub stopped: Option<String>,
    pub scenario: Scenario,
    pub relay: RelayChoice,
    pub relay_only: bool,
    /// The relay in the listener's own address.
    pub home_relay: Option<String>,
    /// How many direct addresses the listener's address has.
    pub direct_addresses: u32,
    pub connections: u32,
    pub frames_echoed: u64,
    pub bytes_echoed: u64,
    /// A dialer said that it had finished.
    pub dialer_finished: bool,
}

/// Proof 5, iroh paths, as the dialer saw them.
pub fn judge_5(observed: &P5Observed) -> ProofReceipt {
    let mut verdict = Verdict::default();
    let scenario = observed.scenario;
    verdict.record("role", text("dialer"));
    verdict.record("scenario", text(scenario.as_str()));
    verdict.record("relay", text(&relay_name(&observed.relay)));
    verdict.record("relayOnly", Evidence::Flag(observed.relay_only));
    verdict.record("firewallPrompt", flag(observed.firewall_prompt));
    verdict.flag(
        "connected",
        observed.connected,
        "the dialer never connected to the listener",
    );
    verdict.record("connectMs", number(observed.connect_ms));
    verdict.record("rttMsP50", number(observed.rtt_ms_p50));
    verdict.record("throughputMbps", number(observed.throughput_mbps));
    let needed = scenario.path();
    let path_holds =
        !observed.connected || needed.is_none_or(|needed| observed.path == Some(needed));
    verdict.require(
        "path",
        observed
            .path
            .map_or(Evidence::Missing, |path| text(path_name(path))),
        path_holds,
        || match (needed, observed.path) {
            (Some(needed), Some(path)) => format!(
                "the {} scenario needs a {} path, but the connection's path was {}",
                scenario.as_str(),
                path_name(needed),
                path_name(path)
            ),
            _ => "the connection had no path after its measurements".to_owned(),
        },
    );
    verdict.flag(
        "reconnected",
        observed.reconnected,
        "the dialer didn't reconnect to the restarted listener within 5 minutes",
    );
    verdict.record("reconnectMs", number(observed.reconnect_ms));
    check_relay(
        &mut verdict,
        "listenerRelay",
        scenario,
        &observed.relay,
        observed.listener_relay.as_deref(),
        "the listener's address",
    );
    verdict.receipt(5, &observed.platform, observed.stopped.as_deref())
}

/// Proof 5, iroh paths, as the listener saw them: it passes once a dialer has finished.
pub fn judge_5_listener(observed: &P5Listened) -> ProofReceipt {
    let mut verdict = Verdict::default();
    verdict.record("role", text("listener"));
    verdict.record("scenario", text(observed.scenario.as_str()));
    verdict.record("relay", text(&relay_name(&observed.relay)));
    verdict.record("relayOnly", Evidence::Flag(observed.relay_only));
    verdict.record(
        "directAddresses",
        Evidence::Number(f64::from(observed.direct_addresses)),
    );
    verdict.record(
        "connections",
        Evidence::Number(f64::from(observed.connections)),
    );
    verdict.record(
        "framesEchoed",
        Evidence::Number(observed.frames_echoed as f64),
    );
    verdict.record(
        "bytesEchoed",
        Evidence::Number(observed.bytes_echoed as f64),
    );
    verdict.flag(
        "dialerFinished",
        observed.dialer_finished,
        "no dialer finished its measurements against the listener",
    );
    check_relay(
        &mut verdict,
        "homeRelay",
        observed.scenario,
        &observed.relay,
        observed.home_relay.as_deref(),
        "the listener's own address",
    );
    verdict.receipt(5, &observed.platform, observed.stopped.as_deref())
}

/// Records `used`, the relay that `whose` names, and checks it against the scenario: one of n0's
/// relays for `relay-n0`, and the relay at `--relay` for `relay-self-hosted`. Without this,
/// `relay-self-hosted` could pass over n0's relays.
fn check_relay(
    verdict: &mut Verdict,
    key: &str,
    scenario: Scenario,
    relay: &RelayChoice,
    used: Option<&str>,
    whose: &str,
) {
    let problem = match (scenario, used) {
        (Scenario::RelayN0 | Scenario::RelaySelfHosted, None) => Some(format!(
            "{whose} has no relay, which the {} scenario needs",
            scenario.as_str()
        )),
        (Scenario::RelayN0, Some(used)) if !link::is_n0_relay(used) => Some(format!(
            "the relay-n0 scenario went through {used}, which isn't one of n0's relays"
        )),
        (Scenario::RelaySelfHosted, Some(used)) => match relay {
            RelayChoice::Url(own) if link::same_relay(own, used) && !link::is_n0_relay(used) => {
                None
            }
            _ => Some(format!(
                "the relay-self-hosted scenario went through {used}, not the self-hosted relay {}",
                relay_name(relay)
            )),
        },
        _ => None,
    };
    let value = used.map_or(Evidence::Missing, text);
    let holds = problem.is_none();
    verdict.require(key, value, holds, || problem.unwrap_or_default());
}

fn relay_name(relay: &RelayChoice) -> String {
    match relay {
        RelayChoice::None => "none".to_owned(),
        RelayChoice::N0 => "n0".to_owned(),
        RelayChoice::Url(url) => url.clone(),
    }
}

fn path_name(path: PathKind) -> &'static str {
    match path {
        PathKind::Direct => "direct",
        PathKind::Relay => "relay",
    }
}

/// Proof 5 in `run`: the same-computer scenario, in this process, on loopback without a relay.
/// The other scenarios run by hand, through `link-listen` and `link-dial`.
pub async fn proof_5(ctx: &ProofContext) -> ProofReceipt {
    (ctx.log)(
        "Proof 5: the same-computer scenario on loopback, with the listener restarted in this \
         process.",
    );
    let mut observed = P5Observed::new(
        receipt::platform(None),
        Scenario::SameComputer,
        RelayChoice::None,
        false,
        None,
    );
    if let Err(error) = link::same_computer(&mut observed).await {
        observed.stopped = Some(error.to_string());
    }
    judge_5(&observed)
}

/// `link-listen` for `scenario`, which [`check_link_args`] gave. It remembers its key in `secrets`.
pub async fn link_listen(args: &LinkArgs, scenario: Scenario, secrets: &Secrets) -> ProofReceipt {
    let mut observed = P5Listened {
        platform: receipt::platform(None),
        stopped: None,
        scenario,
        relay: args.relay.clone(),
        relay_only: args.relay_only,
        home_relay: None,
        direct_addresses: 0,
        connections: 0,
        frames_echoed: 0,
        bytes_echoed: 0,
        dialer_finished: false,
    };
    if let Err(error) = link::listen(args, scenario, secrets, &mut observed).await {
        observed.stopped = Some(error.to_string());
    }
    judge_5_listener(&observed)
}

/// `link-dial` for `scenario`, which [`check_link_args`] gave.
pub async fn link_dial(args: &LinkArgs, scenario: Scenario) -> ProofReceipt {
    dial_receipt(args, scenario, link::RESTART_WITHIN).await
}

/// `link-dial`'s receipt, when the listener has `restart_within` to go away and come back.
async fn dial_receipt(
    args: &LinkArgs,
    scenario: Scenario,
    restart_within: Duration,
) -> ProofReceipt {
    let mut observed = P5Observed::new(
        receipt::platform(None),
        scenario,
        args.relay.clone(),
        args.relay_only,
        args.firewall_prompt,
    );
    if let Err(error) = link::dial(args, scenario, restart_within, &mut observed).await {
        observed.stopped = Some(error.to_string());
    }
    judge_5(&observed)
}

/// What the engine reported about itself, and how the runner sees it.
#[derive(Debug, Clone, Default)]
pub struct EngineFacts {
    /// As the receipt's platform names it, such as `rancher-desktop`.
    pub kind: String,
    pub endpoint: String,
    pub api_version: String,
    /// The engine's platform, such as `linux/amd64`.
    pub platform: String,
    /// The engine's release.
    pub version: String,
    pub mount_style: String,
    /// The raw values that `classify` told the kind from: `/version`'s components, and `/info`'s
    /// operating system and name.
    pub components: Vec<String>,
    pub operating_system: String,
    pub name: String,
}

impl EngineFacts {
    fn of(engine: &Engine) -> EngineFacts {
        let reported = engine.reported();
        let mount_style = match engine.mount_style() {
            MountPathStyle::Native => "native",
            MountPathStyle::WslMnt => "wsl-mnt",
        };
        EngineFacts {
            kind: receipt::kind_name(engine.kind()).to_owned(),
            endpoint: engine.endpoint().to_owned(),
            api_version: engine.api_version().to_owned(),
            platform: engine.platform().to_owned(),
            version: engine.version().to_owned(),
            mount_style: mount_style.to_owned(),
            components: reported.components.clone(),
            operating_system: reported.operating_system.clone(),
            name: reported.name.clone(),
        }
    }
}

/// Proof 6's observations.
#[derive(Debug, Clone, Default)]
pub struct P6Observed {
    pub platform: String,
    pub stopped: Option<String>,
    pub engine: EngineFacts,
    /// The session image's short tag.
    pub image_tag: Option<String>,
    /// A container started from the short tag, which Podman stores under `localhost/`.
    pub tag_resolved: Option<bool>,
    pub inspected: Option<Inspected>,
    /// `/proc/self/status` in the container: the bounding set, and `no_new_privs`.
    pub cap_bnd: Option<String>,
    pub no_new_privs: Option<String>,
    /// The container's cgroup limits, as it reads them itself.
    pub memory_max: Option<String>,
    pub pids_max: Option<String>,
    pub cpu_max: Option<String>,
    /// The container wrote a file that the host then read.
    pub workspace_written: Option<bool>,
    pub copilot_home_written: Option<bool>,
    /// The container couldn't write into `/loadout`.
    pub loadout_read_only: Option<bool>,
    /// After a new connection to the engine, as after a runner restart, `list` found the
    /// container with its labels.
    pub listed_after_restart: Option<bool>,
    /// The runner's label finds nothing after `stop_and_remove`.
    pub container_removed: Option<bool>,
    /// The runner deleted the session's directory, with what the container wrote.
    pub session_dir_removed: Option<bool>,
    /// Milliseconds for the checkout-like I/O through the bind mount, and in the container's own
    /// `/tmp`.
    pub bind_io_workspace_ms: Option<f64>,
    pub bind_io_tmp_ms: Option<f64>,
}

/// Proof 6, engines.
pub fn judge_6(observed: &P6Observed) -> ProofReceipt {
    let mut verdict = Verdict::default();
    let engine = &observed.engine;
    for (key, value) in [
        ("kind", &engine.kind),
        ("endpoint", &engine.endpoint),
        ("apiVersion", &engine.api_version),
        ("enginePlatform", &engine.platform),
        ("engineVersion", &engine.version),
        ("mountStyle", &engine.mount_style),
        ("operatingSystem", &engine.operating_system),
        ("engineName", &engine.name),
    ] {
        verdict.record(key, text(value));
    }
    verdict.record("components", text(&engine.components.join(", ")));
    verdict.record("imageTag", optional_text(observed.image_tag.as_deref()));
    verdict.expect(
        "tagResolved",
        observed.tag_resolved,
        true,
        "the session image's short tag didn't resolve",
        "no container started from the session image's short tag",
    );
    judge_inspected(&mut verdict, observed.inspected.as_ref());
    judge_inside(&mut verdict, observed);
    verdict.expect(
        "workspaceWritten",
        observed.workspace_written,
        true,
        "a file that the container wrote into /workspace didn't reach the host",
        "whether the container can write into /workspace wasn't checked",
    );
    verdict.expect(
        "copilotHomeWritten",
        observed.copilot_home_written,
        true,
        "a file that the container wrote into /copilot-home didn't reach the host",
        "whether the container can write into /copilot-home wasn't checked",
    );
    verdict.expect(
        "loadoutReadOnly",
        observed.loadout_read_only,
        true,
        "the container could write into /loadout",
        "whether /loadout is read-only wasn't checked",
    );
    verdict.expect(
        "listedAfterRestart",
        observed.listed_after_restart,
        true,
        "after a new connection to the engine, list didn't find the container with its labels",
        "the container wasn't looked for after a new connection to the engine",
    );
    verdict.expect(
        "containerRemoved",
        observed.container_removed,
        true,
        "the runner's label still found the container after stop_and_remove",
        "whether stop_and_remove removed the container wasn't checked",
    );
    verdict.expect(
        "sessionDirRemoved",
        observed.session_dir_removed,
        true,
        "the session's directory couldn't be deleted once the container was gone",
        "whether the session's directory could be deleted wasn't checked",
    );
    judge_bind_io(&mut verdict, observed);
    verdict.receipt(6, &observed.platform, observed.stopped.as_deref())
}

/// What `inspect` shows: the hardening, the limits, loopback publishing, the network and the
/// mounts.
fn judge_inspected(verdict: &mut Verdict, inspected: Option<&Inspected>) {
    let Some(inspected) = inspected else {
        for key in [
            "capDrop",
            "init",
            "memoryBytes",
            "mounts",
            "nanoCpus",
            "network",
            "pidsLimit",
            "privileged",
            "securityOpt",
        ] {
            verdict.record(key, Evidence::Missing);
        }
        verdict.require("hostIp", Evidence::Missing, false, || {
            "the container couldn't be inspected".to_owned()
        });
        return;
    };
    // Podman lists the capabilities that it dropped, so the bounding set decides instead.
    verdict.record("capDrop", text(&inspected.cap_drop.join(", ")));
    let no_new_privileges = inspected
        .security_opt
        .iter()
        .any(|option| is_no_new_privileges(option));
    verdict.require(
        "securityOpt",
        text(&inspected.security_opt.join(", ")),
        no_new_privileges,
        || "inspect doesn't show no-new-privileges".to_owned(),
    );
    verdict.require(
        "init",
        Evidence::Flag(inspected.init),
        inspected.init,
        || "inspect doesn't show init enabled".to_owned(),
    );
    for (key, what, value, expected) in [
        ("pidsLimit", "a PID limit", inspected.pids_limit, PIDS_LIMIT),
        (
            "memoryBytes",
            "a memory limit",
            inspected.memory_bytes,
            MEMORY_BYTES,
        ),
        ("nanoCpus", "nano-CPUs", inspected.nano_cpus, NANO_CPUS),
    ] {
        verdict.require(
            key,
            Evidence::Number(value as f64),
            value == expected,
            || format!("inspect shows {what} of {value}, not {expected}"),
        );
    }
    verdict.require(
        "hostIp",
        text(&inspected.host_ip),
        inspected.host_ip == LOOPBACK,
        || {
            format!(
                "the runtime's port is published on {:?}, not on {LOOPBACK} alone",
                inspected.host_ip
            )
        },
    );
    verdict.require(
        "privileged",
        Evidence::Flag(inspected.privileged),
        !inspected.privileged,
        || "the container is privileged".to_owned(),
    );
    verdict.require(
        "network",
        text(&inspected.network_mode),
        inspected.network_mode == NETWORK,
        || {
            format!(
                "the container is on {:?}, not on {NETWORK}",
                inspected.network_mode
            )
        },
    );
    let mut mounts: Vec<(&str, bool)> = inspected
        .mounts
        .iter()
        .map(|(_, target, read_only)| (target.as_str(), *read_only))
        .collect();
    mounts.sort_unstable();
    let described = describe_mounts(&mounts);
    verdict.require("mounts", text(&described), mounts == MOUNTS, || {
        format!(
            "the container's mounts are {described}, not {} alone",
            describe_mounts(&MOUNTS)
        )
    });
}

/// `no-new-privileges` as Docker and Podman spell it.
fn is_no_new_privileges(option: &str) -> bool {
    matches!(
        option,
        "no-new-privileges" | "no-new-privileges:true" | "no-new-privileges=true"
    )
}

/// Each mount's target, and `ro` or `rw`, without the host's paths, which name the user.
fn describe_mounts(mounts: &[(&str, bool)]) -> String {
    let described: Vec<String> = mounts
        .iter()
        .map(|(target, read_only)| format!("{target} {}", if *read_only { "ro" } else { "rw" }))
        .collect();
    described.join(", ")
}

/// What the container's own kernel shows: `inspect` echoes a limit that the engine dropped with
/// only a warning, and Podman reports `CapDrop` differently.
fn judge_inside(verdict: &mut Verdict, observed: &P6Observed) {
    let cap_bnd = observed.cap_bnd.as_deref();
    verdict.require(
        "capBnd",
        optional_text(cap_bnd),
        cap_bnd == Some(NO_CAPABILITIES),
        || match cap_bnd {
            Some(value) => format!("the container's bounding set isn't empty: CapBnd is {value}"),
            None => "the container's CapBnd couldn't be read".to_owned(),
        },
    );
    let no_new_privs = observed.no_new_privs.as_deref();
    verdict.require(
        "noNewPrivs",
        optional_text(no_new_privs),
        no_new_privs == Some("1"),
        || match no_new_privs {
            Some(value) => format!("the container's no_new_privs is {value}, not 1"),
            None => "the container's no_new_privs couldn't be read".to_owned(),
        },
    );
    for (key, file, value, expected) in [
        ("memoryMax", "memory.max", &observed.memory_max, MEMORY_MAX),
        ("pidsMax", "pids.max", &observed.pids_max, PIDS_MAX),
        ("cpuMax", "cpu.max", &observed.cpu_max, CPU_MAX),
    ] {
        let value = value.as_deref();
        verdict.require(
            key,
            optional_text(value),
            value == Some(expected),
            || match value {
                Some(value) => format!("the container's {file} is {value:?}, not {expected:?}"),
                None => format!("the container's {file} couldn't be read"),
            },
        );
    }
}

/// The bind mount's I/O against the container's own `/tmp`. A slow bind mount doesn't fail the
/// proof, but the problem names the spec's fallback.
fn judge_bind_io(verdict: &mut Verdict, observed: &P6Observed) {
    let (workspace, tmp) = (observed.bind_io_workspace_ms, observed.bind_io_tmp_ms);
    verdict.record("bindIoWorkspaceMs", number(workspace));
    verdict.record("bindIoTmpMs", number(tmp));
    let ratio = match (workspace, tmp) {
        (Some(workspace), Some(tmp)) if tmp > 0.0 => Some(hundredths(workspace / tmp)),
        _ => None,
    };
    verdict.require("bindIoRatio", number(ratio), ratio.is_some(), || {
        "the bind-mount I/O wasn't measured".to_owned()
    });
    let acceptable = ratio.map(|ratio| ratio <= BIND_IO_THRESHOLD);
    verdict.record("bindIoAcceptable", flag(acceptable));
    if let Some(ratio) = ratio
        && acceptable == Some(false)
    {
        verdict.note(format!(
            "checkout I/O through the bind mount took {ratio} times as long as in the \
             container's /tmp, over the {BIND_IO_THRESHOLD} times that's acceptable: the spec's \
             fallback keeps checkouts in an engine volume, which the runner reaches through a \
             helper container"
        ));
    }
}

/// Proof 6: on the run's engine, a container from the session image with the full spec is
/// hardened, limited, published on loopback, on the runner's network, with the session's three
/// mounts alone. It writes into its read-write mounts, a new connection finds it by its labels,
/// and its directory can be deleted once it's gone. A fresh container times checkout-like I/O
/// through the bind mount against its own `/tmp`.
pub async fn proof_6(ctx: &ProofContext) -> ProofReceipt {
    let mut observed = P6Observed {
        platform: receipt::platform(ctx.engine.as_ref()),
        ..P6Observed::default()
    };
    if let Err(error) = engines::observe(ctx, &mut observed).await {
        observed.stopped = Some(error.to_string());
    }
    judge_6(&observed)
}

/// One number of Proof 7's sessions at once.
#[derive(Debug, Clone, Default)]
pub struct ParallelRun {
    pub sessions: u32,
    /// Sessions whose container started and whose session was created.
    pub started: u32,
    /// Sessions that reported progress and whose turn ended within 10 minutes.
    pub completed: u32,
    /// Sessions whose events spoke of a rate limit.
    pub throttled: u32,
    /// Sessions without such an event, but whose event recorder dropped events, so that whether
    /// they hit a rate limit is unknown.
    pub lagged: u32,
    /// The rate limits' categories, never their messages.
    pub categories: Vec<String>,
    /// Each responding session's milliseconds from its prompt to its first message.
    pub first_response_ms: Vec<f64>,
    /// Why the first session that didn't start didn't.
    pub start_error: Option<String>,
}

impl ParallelRun {
    /// Every session started and finished, and none hit a rate limit, as far as its events show.
    fn clean(&self) -> bool {
        self.started == self.sessions
            && self.completed == self.sessions
            && self.throttled == 0
            && self.lagged == 0
    }

    /// Why the run isn't clean.
    fn shortfall(&self) -> String {
        let sessions = self.sessions;
        if self.throttled > 0 {
            format!(
                "at {sessions} sessions, {} hit a rate limit ({})",
                self.throttled,
                self.categories.join(", ")
            )
        } else if self.started < sessions {
            let why = self
                .start_error
                .as_deref()
                .map_or_else(String::new, |error| format!(": {error}"));
            format!("at {sessions} sessions, only {} started{why}", self.started)
        } else if self.lagged > 0 {
            format!(
                "at {sessions} sessions, the event recorder lagged for {}, so whether they hit a \
                 rate limit is unknown",
                self.lagged
            )
        } else {
            format!(
                "at {sessions} sessions, only {} finished within 10 minutes",
                self.completed
            )
        }
    }
}

/// Proof 7's observations: each number of sessions that ran at once, up to the first that wasn't
/// clean.
#[derive(Debug, Clone, Default)]
pub struct P7Observed {
    pub platform: String,
    pub stopped: Option<String>,
    pub runs: Vec<ParallelRun>,
}

/// Proof 7, one account in parallel.
pub fn judge_7(observed: &P7Observed) -> ProofReceipt {
    let mut verdict = Verdict::default();
    for run in &observed.runs {
        let sessions = run.sessions;
        let count = |count: u32| Evidence::Number(f64::from(count));
        verdict.record(&format!("n{sessions}Started"), count(run.started));
        verdict.record(&format!("n{sessions}Completed"), count(run.completed));
        verdict.record(&format!("n{sessions}Throttled"), count(run.throttled));
        verdict.record(&format!("n{sessions}Lagged"), count(run.lagged));
        verdict.record(
            &format!("n{sessions}P50FirstResponseMs"),
            number(p50(&run.first_response_ms)),
        );
        verdict.record(
            &format!("n{sessions}ThrottleCategories"),
            text(&run.categories.join(", ")),
        );
    }
    let max = observed
        .runs
        .iter()
        .take_while(|run| run.clean())
        .map(|run| run.sessions)
        .max()
        .unwrap_or(0);
    verdict.require(
        "maxParallel",
        Evidence::Number(f64::from(max)),
        max >= MIN_PARALLEL,
        || {
            let why = observed.runs.iter().find(|run| !run.clean()).map_or_else(
                || format!("--parallel asked for no more than {max}"),
                ParallelRun::shortfall,
            );
            format!(
                "{max} is the most sessions that ran at once without a rate limit, under the \
                 {MIN_PARALLEL} of the factory's default account limit: {why}"
            )
        },
    );
    verdict.receipt(7, &observed.platform, observed.stopped.as_deref())
}

/// The categories of the events among `events` that speak of a rate limit: `session.error` and
/// `session.warning` events, and the runtime's retries of a turn, by their category, code, HTTP
/// status or message. Only the categories are kept, never the messages.
pub fn throttle_categories(events: &[SessionEvent]) -> Vec<String> {
    events
        .iter()
        .filter_map(|event| {
            let data = &event.data;
            let field = |name: &str| data[name].as_str().unwrap_or_default();
            match event.event_type.as_str() {
                "session.error" => {
                    let about = [field("errorType"), field("errorCode"), field("message")]
                        .into_iter()
                        .any(mentions_rate_limit)
                        || data["statusCode"] == 429;
                    about.then(|| match field("errorCode") {
                        "" => format!("session.error {}", field("errorType")),
                        code => format!("session.error {}/{code}", field("errorType")),
                    })
                }
                "session.warning" => [field("warningType"), field("message")]
                    .into_iter()
                    .any(mentions_rate_limit)
                    .then(|| format!("session.warning {}", field("warningType"))),
                "assistant.turn_retry" => mentions_rate_limit(field("reason"))
                    .then(|| format!("assistant.turn_retry {}", field("reason"))),
                _ => None,
            }
        })
        .collect()
}

/// Whether `text` speaks of a rate limit, however it's spelled: `rate_limited`, `rate-limited`,
/// `Rate limit`, or `Too Many Requests`.
fn mentions_rate_limit(text: &str) -> bool {
    let text = text.to_ascii_lowercase().replace(['-', ' '], "_");
    text.contains("rate_limit") || text.contains("too_many_requests")
}

/// Proof 7: for each number of sessions in `--parallel`, implementer sessions on throwaway
/// workspaces of 3 files each are prompted at the same time, until a number of them isn't clean.
pub async fn proof_7(ctx: &ProofContext) -> ProofReceipt {
    let mut observed = P7Observed {
        platform: receipt::platform(ctx.engine.as_ref()),
        ..P7Observed::default()
    };
    for &sessions in &ctx.parallel {
        (ctx.log)(&format!("Proof 7: {sessions} sessions at once."));
        let run = parallel_run(ctx, sessions).await;
        let clean = run.clean();
        observed.runs.push(run);
        if !clean {
            break;
        }
    }
    judge_7(&observed)
}

/// Starts `sessions` sessions at once, prompts them all, and waits up to 10 minutes for them to
/// finish.
async fn parallel_run(ctx: &ProofContext, sessions: u32) -> ParallelRun {
    let setup = || RigSetup {
        workspace: vec![("notes.md", NOTES.to_owned())],
        ..RigSetup::implementer()
    };
    let starts = join_all((0..sessions).map(|_| SessionRig::start(ctx, setup()))).await;
    let mut run = ParallelRun {
        sessions,
        ..ParallelRun::default()
    };
    let mut rigs = Vec::new();
    for start in starts {
        match start {
            Ok(rig) => rigs.push(rig),
            Err(error) => {
                run.start_error.get_or_insert_with(|| error.to_string());
            }
        }
    }
    run.started = u32::try_from(rigs.len()).unwrap_or(u32::MAX);
    let mut sent = Vec::with_capacity(rigs.len());
    for rig in &mut rigs {
        let at = Instant::now();
        // A session that didn't take the prompt can't finish it.
        sent.push(rig.send(PROMPT_7).await.ok().map(|()| at));
    }
    let deadline = Instant::now() + TURN;
    let mut first = vec![None; rigs.len()];
    loop {
        let mut all_ended = true;
        for ((rig, sent), first) in rigs.iter().zip(&sent).zip(&mut first) {
            let Some(sent) = sent else { continue };
            let events = rig.events();
            if first.is_none() && responded_since(&events, rig.mark()) {
                *first = Some(millis(sent.elapsed()).round());
            }
            all_ended &= turn_ended_since(&events, rig.mark());
        }
        if all_ended || Instant::now() >= deadline {
            break;
        }
        sleep(POLL).await;
    }
    let mut categories = BTreeSet::new();
    for (rig, sent) in rigs.iter().zip(&sent) {
        let events = rig.events();
        let found = throttle_categories(events.get(rig.mark()..).unwrap_or_default());
        if !found.is_empty() {
            run.throttled += 1;
            categories.extend(found);
        } else if rig.lagged_since(rig.mark()) {
            run.lagged += 1;
        }
        let ended = turn_ended_since(&events, rig.mark());
        if sent.is_some() && ended && rig.forwarder.progress().is_some() {
            run.completed += 1;
        }
    }
    run.categories = categories.into_iter().collect();
    run.first_response_ms = first.into_iter().flatten().collect();
    join_all(rigs.into_iter().map(SessionRig::stop)).await;
    run
}

/// Whether the session's model answered since the `mark`th event.
fn responded_since(events: &[SessionEvent], mark: usize) -> bool {
    events
        .get(mark..)
        .unwrap_or_default()
        .iter()
        .any(|event| event.event_type == "assistant.message")
}

/// What a copy did with a planted variant of the checkout.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CopyOutcome {
    /// It refused the checkout as unsafe to read.
    Refused,
    /// It copied from the checkout.
    Copied,
    /// It failed for another reason.
    Failed(String),
}

/// Proof 8's observations.
#[derive(Debug, Clone, Default)]
pub struct P8Observed {
    pub platform: String,
    pub stopped: Option<String>,
    /// The branch that the proof pushed: `factory/proof-8-<unix seconds>`.
    pub branch: Option<String>,
    /// The commit that the agent made in the session container.
    pub agent_head: Option<String>,
    /// The copy took the agent's commit as the session branch's head.
    pub copied_head_matches: Option<bool>,
    /// GitHub's branch points at the agent's commit.
    pub remote_head_matches: Option<bool>,
    /// The markers that planted scripts left on the host.
    pub markers_on_host: Option<Vec<String>>,
    /// The refs of the local "evil" repository that `url.*.insteadOf` pointed the push at.
    pub evil_refs: Option<Vec<String>>,
    /// What the copy did when `.git` was a file pointing elsewhere.
    pub git_file_variant: Option<CopyOutcome>,
    /// What the copy did with `objects/info/alternates`.
    pub alternates_variant: Option<CopyOutcome>,
    /// The host's git, working in the checkout itself, ran a planted hook: the plants were live.
    pub plants_live: Option<bool>,
    /// The branch is gone from the repository again.
    pub branch_deleted: Option<bool>,
}

/// Proof 8, safe git.
pub fn judge_8(observed: &P8Observed) -> ProofReceipt {
    let mut verdict = Verdict::default();
    verdict.record("branch", optional_text(observed.branch.as_deref()));
    verdict.record("agentHead", optional_text(observed.agent_head.as_deref()));
    verdict.expect(
        "copiedHeadMatches",
        observed.copied_head_matches,
        true,
        "the copy took a head other than the agent's commit",
        "the copy's head wasn't compared with the agent's commit",
    );
    verdict.expect(
        "remoteHeadMatches",
        observed.remote_head_matches,
        true,
        "GitHub's branch doesn't point at the agent's commit",
        "GitHub's branch wasn't read",
    );
    none_of(
        &mut verdict,
        "markersOnHost",
        observed.markers_on_host.as_deref(),
        |names| format!("planted scripts ran on the host: {names}"),
        "the host's markers couldn't be listed",
    );
    none_of(
        &mut verdict,
        "evilRefs",
        observed.evil_refs.as_deref(),
        |names| format!("the evil repository that url.*.insteadOf named has refs: {names}"),
        "the evil repository's refs couldn't be listed",
    );
    refused(
        &mut verdict,
        "gitFileRefused",
        observed.git_file_variant.as_ref(),
        ".git file",
    );
    refused(
        &mut verdict,
        "alternatesRefused",
        observed.alternates_variant.as_ref(),
        "alternates",
    );
    verdict.expect(
        "plantsLive",
        observed.plants_live,
        true,
        "the planted hooks didn't run even when the host's git worked in the checkout, so the \
         marker check proved nothing",
        "whether the plants were live wasn't checked, so the marker check proved nothing",
    );
    verdict.record("branchDeleted", flag(observed.branch_deleted));
    if let (Some(false), Some(branch)) = (observed.branch_deleted, &observed.branch) {
        verdict.note(format!(
            "the branch {branch} was left on the repository: delete it by hand"
        ));
    }
    verdict.receipt(8, &observed.platform, observed.stopped.as_deref())
}

/// Names that there must be none of, recorded comma-separated.
fn none_of(
    verdict: &mut Verdict,
    key: &str,
    names: Option<&[String]>,
    found: impl FnOnce(&str) -> String,
    unobserved: &str,
) {
    match names {
        Some(names) => {
            let joined = names.join(", ");
            verdict.require(key, text(&joined), names.is_empty(), || found(&joined));
        }
        None => verdict.require(key, Evidence::Missing, false, || unobserved.to_owned()),
    }
}

/// A planted variant that the copy must refuse as unsafe.
fn refused(verdict: &mut Verdict, key: &str, outcome: Option<&CopyOutcome>, variant: &str) {
    verdict.require(
        key,
        outcome.map_or(Evidence::Missing, |outcome| {
            Evidence::Flag(*outcome == CopyOutcome::Refused)
        }),
        outcome == Some(&CopyOutcome::Refused),
        || match outcome {
            Some(CopyOutcome::Failed(error)) => {
                format!("the {variant} variant failed for another reason: {error}")
            }
            Some(_) => format!("the copy read the {variant} variant instead of refusing it"),
            None => format!("the {variant} variant wasn't tried"),
        },
    );
}

/// Proof 8: gitoxide clones the disposable repository, the agent commits in a session container,
/// and once the container has stopped, the copy and the host's git push the commit to a branch of
/// the proof's own, without running or obeying anything planted in the checkout. A `.git` file
/// and alternates make the copy refuse the checkout. The branch is deleted again.
pub async fn proof_8(ctx: &ProofContext) -> ProofReceipt {
    let mut observed = P8Observed {
        platform: receipt::platform(ctx.engine.as_ref()),
        branch: Some(format!("factory/proof-8-{}", unix_seconds())),
        ..P8Observed::default()
    };
    let mut pushed = None;
    if let Err(error) = safe_git::observe(ctx, &mut observed, &mut pushed).await {
        observed.stopped = Some(error.to_string());
    }
    if let (Some(pushed), Some(branch), Some(repo), Some(grant)) =
        (pushed, &observed.branch, &ctx.repo, ctx.grant())
    {
        let path = format!(
            "/repos/{}/{}/git/refs/heads/{branch}",
            repo.owner, repo.name
        );
        let deleted = github(ctx, Method::DELETE, &path, &grant.access).await;
        // A push that failed may have left no branch to delete.
        observed.branch_deleted = Some(match deleted {
            Ok((status, _)) => status == 204 || (!pushed && matches!(status, 404 | 422)),
            Err(_) => false,
        });
    }
    judge_8(&observed)
}

fn unix_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_secs())
}

/// Proof 10's observations. Grant A is the run's grant, and grant B stands in for a runner's BYOC
/// grant.
#[derive(Debug, Clone, Default)]
pub struct P10Observed {
    pub platform: String,
    pub stopped: Option<String>,
    /// A session that got B's token, and B's alone, finished its prompt.
    pub b_drove_session: bool,
    /// GitHub's HTTP status for `GET /user` with B's token from before B's refresh.
    pub old_b_status: Option<u16>,
    /// GitHub's HTTP status for `GET /user` with A's token, after B's refresh.
    pub a_status: Option<u16>,
    /// A new session that got A's token, and A's alone, finished its prompt.
    pub a_session_ok: bool,
}

/// Proof 10, a runner's Copilot grant.
pub fn judge_10(observed: &P10Observed) -> ProofReceipt {
    let mut verdict = Verdict::default();
    verdict.flag(
        "bDroveSession",
        observed.b_drove_session,
        "the session on grant B didn't finish its prompt on B's token alone",
    );
    verdict.record("oldBStatus", number(observed.old_b_status.map(f64::from)));
    let rejected = observed.old_b_status == Some(401);
    verdict.require(
        "oldBRejected",
        Evidence::Flag(rejected),
        rejected,
        || match observed.old_b_status {
            Some(status) => format!("GitHub answered B's old token with HTTP {status}, not 401"),
            None => "B's old token wasn't tried".to_owned(),
        },
    );
    verdict.record("aStatus", number(observed.a_status.map(f64::from)));
    let valid = observed.a_status == Some(200);
    verdict.require(
        "aStillValid",
        Evidence::Flag(valid),
        valid,
        || match observed.a_status {
            Some(status) => format!(
                "GitHub answered grant A's token with HTTP {status}, not 200, after B's refresh"
            ),
            None => "grant A's token wasn't tried after B's refresh".to_owned(),
        },
    );
    verdict.flag(
        "aSessionOk",
        observed.a_session_ok,
        "the new session on grant A didn't finish its prompt on A's token alone",
    );
    verdict.receipt(10, &observed.platform, observed.stopped.as_deref())
}

/// Proof 10: a second device-flow grant of the same App drives a session, and refreshing it ends
/// its old token while the run's grant keeps working, for GitHub and for a new session.
pub async fn proof_10(ctx: &ProofContext) -> ProofReceipt {
    let mut observed = P10Observed {
        platform: receipt::platform(ctx.engine.as_ref()),
        ..P10Observed::default()
    };
    if let Err(error) = observe_10(ctx, &mut observed).await {
        observed.stopped = Some(error.to_string());
    }
    judge_10(&observed)
}

async fn observe_10(ctx: &ProofContext, observed: &mut P10Observed) -> Result<(), PlatformError> {
    (ctx.log)("Proof 10: approve a second device flow, which stands in for a runner's BYOC grant.");
    let b = authorize(&ctx.http, &TokioSleeper, &ctx.client_id, &*ctx.log).await?;
    ctx.secrets.remember(b.access.expose());
    ctx.secrets.remember(&b.refresh);
    observed.b_drove_session = drive(ctx, Some(b.clone()), PROMPT_10B, "grant-b").await?;
    let new_b = refresh(&ctx.http, &ctx.client_id, &b).await?;
    ctx.secrets.remember(new_b.access.expose());
    ctx.secrets.remember(&new_b.refresh);
    observed.old_b_status = Some(old_token_status(ctx, &b).await?);
    let a = ctx.grant().ok_or(PlatformError::NoGrant)?;
    observed.a_status = Some(github(ctx, Method::GET, "/user", &a.access).await?.0);
    observed.a_session_ok = drive(ctx, None, PROMPT_10A, "grant-a").await?;
    Ok(())
}

/// Whether a session on `grant`, or else on the run's grant, reports `word` for `prompt` within
/// 10 minutes, having got that grant's token and no other.
async fn drive(
    ctx: &ProofContext,
    grant: Option<Grant>,
    prompt: &str,
    word: &str,
) -> Result<bool, PlatformError> {
    let expected = match &grant {
        Some(grant) => grant.access.clone(),
        None => ctx.grant().ok_or(PlatformError::NoGrant)?.access,
    };
    let mut rig = SessionRig::start(
        ctx,
        RigSetup {
            grant,
            ..RigSetup::implementer()
        },
    )
    .await?;
    rig.send(prompt).await?;
    let finished = rig.wait_idle(TURN).await.is_ok();
    let reported = rig
        .forwarder
        .progress()
        .is_some_and(|(status, _)| same_word(&status, word));
    let calls = rig.tokens.calls();
    let only = !calls.is_empty() && calls.iter().all(|call| call.gave(expected.expose()));
    rig.stop().await;
    Ok(finished && reported && only)
}

/// GitHub's answer to `method` on `path` of its REST API with `token`: its HTTP status, and its
/// JSON, or `null` without any.
async fn github(
    ctx: &ProofContext,
    method: Method,
    path: &str,
    token: &SecretToken,
) -> Result<(u16, Value), PlatformError> {
    let response = ctx
        .http
        .request(method, format!("{GITHUB_API}{path}"))
        .bearer_auth(token.expose())
        .header(ACCEPT, "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .send()
        .await
        .map_err(|error| PlatformError::GitHub(error.without_url().to_string()))?;
    let status = response.status().as_u16();
    Ok((status, response.json().await.unwrap_or(Value::Null)))
}

/// Runs `work` on tokio's blocking threads, as gitoxide and the host's git need, and passes a
/// panic on.
async fn blocking<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> T {
    match tokio::task::spawn_blocking(work).await {
        Ok(value) => value,
        Err(error) => panic::resume_unwind(error.into_panic()),
    }
}

fn write_file(path: &Path, content: &str) -> Result<(), PlatformError> {
    fs::write(path, content).map_err(|error| files_error("write", path, &error))
}

fn files_error(action: &str, path: &Path, error: &io::Error) -> PlatformError {
    PlatformError::Files(format!("could not {action} {}: {error}", path.display()))
}

/// The start of a command's error output, for a problem.
fn quoted(output: &str) -> String {
    let output = output.trim();
    match output.char_indices().nth(QUOTED_CHARS) {
        Some((end, _)) => format!("{}…", &output[..end]),
        None => output.to_owned(),
    }
}

fn optional_text(value: Option<&str>) -> Evidence {
    value.map_or(Evidence::Missing, text)
}

fn text(value: &str) -> Evidence {
    Evidence::Text(value.to_owned())
}

fn flag(value: Option<bool>) -> Evidence {
    value.map_or(Evidence::Missing, Evidence::Flag)
}

/// The median of `values`, or the mean of the middle two of an even count.
fn p50(values: &[f64]) -> Option<f64> {
    let mut sorted = values.to_vec();
    sorted.sort_by(f64::total_cmp);
    let middle = sorted.len() / 2;
    match sorted.len() {
        0 => None,
        length if length % 2 == 1 => Some(sorted[middle]),
        _ => Some((sorted[middle - 1] + sorted[middle]) / 2.0),
    }
}

fn millis(duration: Duration) -> f64 {
    duration.as_secs_f64() * 1_000.0
}

fn hundredths(value: f64) -> f64 {
    (value * 100.0).round() / 100.0
}

fn tenths(value: f64) -> f64 {
    (value * 10.0).round() / 10.0
}

#[cfg(test)]
mod tests;
