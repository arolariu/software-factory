use std::path::PathBuf;

use copilot_sdk::SessionEvent;
use factory_link::{PathKind, RelayChoice};
use factory_runner::engine::Inspected;
use serde_json::{Value, json};

use super::{
    CopyOutcome, EngineFacts, P5Listened, P5Observed, P6Observed, P7Observed, P8Observed,
    P10Observed, ParallelRun, Scenario, check_link_args, engines::status_field, judge_5,
    judge_5_listener, judge_6, judge_7, judge_8, judge_10, p50, throttle_categories,
};
use crate::{
    cli::LinkArgs,
    receipt::{Evidence, ProofReceipt},
};

const PLATFORM: &str = "windows-x86_64/rancher-desktop 29.9.2";
const N0_RELAY: &str = "https://euc1-1.relay.n0.iroh.link./";
const OWN_RELAY: &str = "https://relay.example.com";
/// The self-hosted relay, as iroh writes it in a listener's address.
const OWN_RELAY_IN_ADDRESS: &str = "https://relay.example.com./";

fn text(value: &str) -> Evidence {
    Evidence::Text(value.to_owned())
}

/// The receipt's evidence keys, in order.
fn keys(receipt: &ProofReceipt) -> Vec<&str> {
    receipt.evidence.keys().map(String::as_str).collect()
}

fn problem(receipt: &ProofReceipt) -> &str {
    assert!(!receipt.passed, "{receipt:?}");
    receipt
        .problem
        .as_deref()
        .expect("a failed receipt names its problem")
}

fn dialed(scenario: Scenario, relay: RelayChoice, path: PathKind) -> P5Observed {
    P5Observed {
        platform: PLATFORM.to_owned(),
        stopped: None,
        scenario,
        relay,
        relay_only: false,
        listener_relay: None,
        firewall_prompt: Some(false),
        connected: true,
        connect_ms: Some(2.5),
        rtt_ms_p50: Some(0.41),
        throughput_mbps: Some(1830.2),
        path: Some(path),
        reconnected: true,
        reconnect_ms: Some(1024.0),
    }
}

/// A relay scenario's dialer, with direct paths off, through the relay in the listener's address.
fn relayed(scenario: Scenario, relay: RelayChoice, listener_relay: &str) -> P5Observed {
    P5Observed {
        relay_only: true,
        listener_relay: Some(listener_relay.to_owned()),
        ..dialed(scenario, relay, PathKind::Relay)
    }
}

#[test]
fn proof_5_passes_on_a_direct_path_on_one_computer() {
    let receipt = judge_5(&dialed(
        Scenario::SameComputer,
        RelayChoice::None,
        PathKind::Direct,
    ));

    assert!(receipt.passed, "{:?}", receipt.problem);
    assert_eq!(receipt.problem, None);
    assert_eq!((receipt.proof, receipt.title.as_str()), (5, "iroh paths"));
    assert_eq!(receipt.platform, PLATFORM);
    assert_eq!(
        keys(&receipt),
        [
            "connectMs",
            "connected",
            "firewallPrompt",
            "listenerRelay",
            "path",
            "reconnectMs",
            "reconnected",
            "relay",
            "relayOnly",
            "role",
            "rttMsP50",
            "scenario",
            "throughputMbps",
        ]
    );
    assert_eq!(receipt.evidence["role"], text("dialer"));
    assert_eq!(receipt.evidence["scenario"], text("same-computer"));
    assert_eq!(receipt.evidence["relay"], text("none"));
    assert_eq!(receipt.evidence["listenerRelay"], Evidence::Missing);
    assert_eq!(receipt.evidence["path"], text("direct"));
    assert_eq!(receipt.evidence["rttMsP50"], Evidence::Number(0.41));
    assert_eq!(receipt.evidence["firewallPrompt"], Evidence::Flag(false));

    // The internet scenario records whichever path it got.
    let receipt = judge_5(&P5Observed {
        listener_relay: Some(N0_RELAY.to_owned()),
        firewall_prompt: None,
        ..dialed(Scenario::Internet, RelayChoice::N0, PathKind::Relay)
    });
    assert!(receipt.passed, "{:?}", receipt.problem);
    assert_eq!(receipt.evidence["path"], text("relay"));
    assert_eq!(receipt.evidence["firewallPrompt"], Evidence::Missing);
}

#[test]
fn proof_5_fails_without_a_reconnect_or_on_the_wrong_path() {
    let receipt = judge_5(&P5Observed {
        listener_relay: Some(N0_RELAY.to_owned()),
        reconnected: false,
        reconnect_ms: None,
        ..dialed(Scenario::Lan, RelayChoice::N0, PathKind::Relay)
    });

    let reason = problem(&receipt);
    assert!(reason.contains("reconnect"), "{reason}");
    assert!(
        reason.contains("the lan scenario needs a direct path"),
        "{reason}"
    );
    assert_eq!(receipt.evidence["reconnected"], Evidence::Flag(false));
    assert_eq!(receipt.evidence["reconnectMs"], Evidence::Missing);

    // A dialer that never connected measured nothing.
    let receipt = judge_5(&P5Observed {
        connected: false,
        rtt_ms_p50: None,
        throughput_mbps: None,
        path: None,
        ..dialed(Scenario::SameComputer, RelayChoice::None, PathKind::Direct)
    });
    assert!(problem(&receipt).contains("never connected"), "{receipt:?}");
}

#[test]
fn proof_5_expects_relay_for_relay_scenarios() {
    let through_n0 = relayed(Scenario::RelayN0, RelayChoice::N0, N0_RELAY);
    let receipt = judge_5(&through_n0);
    assert!(receipt.passed, "{:?}", receipt.problem);
    assert_eq!(receipt.evidence["listenerRelay"], text(N0_RELAY));
    assert_eq!(receipt.evidence["relayOnly"], Evidence::Flag(true));
    let direct = judge_5(&P5Observed {
        path: Some(PathKind::Direct),
        ..through_n0
    });
    assert!(
        problem(&direct).contains("the relay-n0 scenario needs a relay path"),
        "{direct:?}"
    );

    let own = relayed(
        Scenario::RelaySelfHosted,
        RelayChoice::Url(OWN_RELAY.to_owned()),
        OWN_RELAY_IN_ADDRESS,
    );
    let receipt = judge_5(&own);
    assert!(receipt.passed, "{:?}", receipt.problem);
    assert_eq!(receipt.evidence["relay"], text(OWN_RELAY));
    let direct = judge_5(&P5Observed {
        path: Some(PathKind::Direct),
        ..own
    });
    assert!(
        problem(&direct).contains("the relay-self-hosted scenario needs a relay path"),
        "{direct:?}"
    );
}

#[test]
fn proof_5_checks_the_relay_against_the_scenario() {
    // Without this, the self-hosted scenario could pass over n0's relays.
    let over_n0 = judge_5(&relayed(
        Scenario::RelaySelfHosted,
        RelayChoice::Url(OWN_RELAY.to_owned()),
        N0_RELAY,
    ));
    assert!(
        problem(&over_n0).contains("not the self-hosted relay"),
        "{over_n0:?}"
    );

    let elsewhere = judge_5(&relayed(
        Scenario::RelayN0,
        RelayChoice::N0,
        OWN_RELAY_IN_ADDRESS,
    ));
    assert!(
        problem(&elsewhere).contains("isn't one of n0's"),
        "{elsewhere:?}"
    );

    let without = judge_5(&P5Observed {
        listener_relay: None,
        ..relayed(Scenario::RelayN0, RelayChoice::N0, N0_RELAY)
    });
    assert!(problem(&without).contains("has no relay"), "{without:?}");
}

fn link_args(scenario: &str, relay: RelayChoice, relay_only: bool) -> LinkArgs {
    LinkArgs {
        receipt: PathBuf::from("r.json"),
        scenario: scenario.to_owned(),
        relay,
        relay_only,
        key_file: None,
        to: None,
        firewall_prompt: None,
    }
}

#[test]
fn link_commands_refuse_a_relay_that_contradicts_the_scenario() {
    let own = || RelayChoice::Url(OWN_RELAY.to_owned());
    assert_eq!(
        check_link_args(&link_args("relay-n0", RelayChoice::N0, true)),
        Ok(Scenario::RelayN0)
    );
    assert_eq!(
        check_link_args(&link_args("relay-self-hosted", own(), true)),
        Ok(Scenario::RelaySelfHosted)
    );
    assert_eq!(
        check_link_args(&link_args("lan", RelayChoice::None, false)),
        Ok(Scenario::Lan)
    );

    let refused = check_link_args(&link_args("relay-self-hosted", RelayChoice::N0, true));
    assert!(refused.unwrap_err().contains("--relay"));
    let refused = check_link_args(&link_args("relay-n0", own(), true));
    assert!(refused.unwrap_err().contains("URL"));
    assert!(check_link_args(&link_args("relay-n0", RelayChoice::None, true)).is_err());
    // Without direct paths and without a relay, there's no way to connect.
    let refused = check_link_args(&link_args("lan", RelayChoice::None, true));
    assert!(refused.unwrap_err().contains("--relay-only"));
}

fn listened() -> P5Listened {
    P5Listened {
        platform: PLATFORM.to_owned(),
        stopped: None,
        scenario: Scenario::Lan,
        relay: RelayChoice::N0,
        relay_only: false,
        home_relay: Some(N0_RELAY.to_owned()),
        direct_addresses: 3,
        connections: 2,
        frames_echoed: 1_046,
        bytes_echoed: 67_129_344,
        dialer_finished: true,
    }
}

#[test]
fn proof_5_listener_passes_once_a_dialer_has_finished() {
    let receipt = judge_5_listener(&listened());

    assert!(receipt.passed, "{:?}", receipt.problem);
    assert_eq!(receipt.proof, 5);
    assert_eq!(
        keys(&receipt),
        [
            "bytesEchoed",
            "connections",
            "dialerFinished",
            "directAddresses",
            "framesEchoed",
            "homeRelay",
            "relay",
            "relayOnly",
            "role",
            "scenario",
        ]
    );
    assert_eq!(receipt.evidence["role"], text("listener"));
    assert_eq!(receipt.evidence["homeRelay"], text(N0_RELAY));
    assert_eq!(receipt.evidence["framesEchoed"], Evidence::Number(1_046.0));
}

#[test]
fn proof_5_listener_fails_when_no_dialer_finished() {
    let receipt = judge_5_listener(&P5Listened {
        dialer_finished: false,
        ..listened()
    });
    assert!(
        problem(&receipt).contains("no dialer finished"),
        "{receipt:?}"
    );

    // A self-hosted relay scenario whose listener registered with n0's relays.
    let receipt = judge_5_listener(&P5Listened {
        scenario: Scenario::RelaySelfHosted,
        relay: RelayChoice::Url(OWN_RELAY.to_owned()),
        relay_only: true,
        ..listened()
    });
    assert!(
        problem(&receipt).contains("not the self-hosted relay"),
        "{receipt:?}"
    );
}

fn inspected() -> Inspected {
    Inspected {
        host_ip: "127.0.0.1".to_owned(),
        host_port: 49_153,
        cap_drop: vec!["ALL".to_owned()],
        security_opt: vec!["no-new-privileges".to_owned()],
        init: true,
        pids_limit: 512,
        nano_cpus: 2_000_000_000,
        memory_bytes: 3 << 30,
        privileged: false,
        network_mode: "factory-runner".to_owned(),
        user: String::new(),
        mounts: vec![
            (
                r"C:\data\checkout".to_owned(),
                "/workspace".to_owned(),
                false,
            ),
            (r"C:\data\loadout".to_owned(), "/loadout".to_owned(), true),
            (
                r"C:\data\copilot-home".to_owned(),
                "/copilot-home".to_owned(),
                false,
            ),
        ],
    }
}

fn passing_6() -> P6Observed {
    P6Observed {
        platform: PLATFORM.to_owned(),
        stopped: None,
        engine: EngineFacts {
            kind: "rancher-desktop".to_owned(),
            endpoint: "npipe:////./pipe/docker_engine".to_owned(),
            api_version: "1.52".to_owned(),
            platform: "linux/amd64".to_owned(),
            version: "29.9.2".to_owned(),
            mount_style: "native".to_owned(),
            components: vec![
                "Engine".to_owned(),
                "containerd".to_owned(),
                "runc".to_owned(),
                "docker-init".to_owned(),
            ],
            operating_system: "Rancher Desktop WSL Distribution".to_owned(),
            name: "devbox".to_owned(),
        },
        image_tag: Some("factory-runner-session:0.1.0-13dc4fdca49e".to_owned()),
        tag_resolved: Some(true),
        inspected: Some(inspected()),
        cap_bnd: Some("0000000000000000".to_owned()),
        no_new_privs: Some("1".to_owned()),
        memory_max: Some("3221225472".to_owned()),
        pids_max: Some("512".to_owned()),
        cpu_max: Some("200000 100000".to_owned()),
        workspace_written: Some(true),
        copilot_home_written: Some(true),
        loadout_read_only: Some(true),
        listed_after_restart: Some(true),
        container_removed: Some(true),
        session_dir_removed: Some(true),
        bind_io_workspace_ms: Some(30_000.0),
        bind_io_tmp_ms: Some(20_000.0),
    }
}

#[test]
fn proof_6_passes_when_the_container_is_hardened_and_found_again() {
    let receipt = judge_6(&passing_6());

    assert!(receipt.passed, "{:?}", receipt.problem);
    assert_eq!(receipt.problem, None);
    assert_eq!((receipt.proof, receipt.title.as_str()), (6, "Engines"));
    assert_eq!(
        keys(&receipt),
        [
            "apiVersion",
            "bindIoAcceptable",
            "bindIoRatio",
            "bindIoTmpMs",
            "bindIoWorkspaceMs",
            "capBnd",
            "capDrop",
            "components",
            "containerRemoved",
            "copilotHomeWritten",
            "cpuMax",
            "endpoint",
            "engineName",
            "enginePlatform",
            "engineVersion",
            "hostIp",
            "imageTag",
            "init",
            "kind",
            "listedAfterRestart",
            "loadoutReadOnly",
            "memoryBytes",
            "memoryMax",
            "mountStyle",
            "mounts",
            "nanoCpus",
            "network",
            "noNewPrivs",
            "operatingSystem",
            "pidsLimit",
            "pidsMax",
            "privileged",
            "securityOpt",
            "sessionDirRemoved",
            "tagResolved",
            "workspaceWritten",
        ]
    );
    assert_eq!(receipt.evidence["kind"], text("rancher-desktop"));
    assert_eq!(
        receipt.evidence["components"],
        text("Engine, containerd, runc, docker-init")
    );
    assert_eq!(
        receipt.evidence["operatingSystem"],
        text("Rancher Desktop WSL Distribution")
    );
    assert_eq!(receipt.evidence["engineName"], text("devbox"));
    assert_eq!(
        receipt.evidence["mounts"],
        text("/copilot-home rw, /loadout ro, /workspace rw")
    );
    assert_eq!(receipt.evidence["memoryMax"], text("3221225472"));
    assert_eq!(receipt.evidence["init"], Evidence::Flag(true));
    assert_eq!(receipt.evidence["pidsLimit"], Evidence::Number(512.0));
    assert_eq!(receipt.evidence["bindIoRatio"], Evidence::Number(1.5));
    assert_eq!(receipt.evidence["bindIoAcceptable"], Evidence::Flag(true));
}

#[test]
fn proof_6_passes_but_names_the_fallback_when_bind_mounts_are_slow() {
    let receipt = judge_6(&P6Observed {
        bind_io_workspace_ms: Some(90_000.0),
        ..passing_6()
    });

    assert!(receipt.passed, "{:?}", receipt.problem);
    let note = receipt.problem.as_deref().expect("it names the fallback");
    assert!(note.contains("4.5"), "{note}");
    assert!(note.contains("engine volume"), "{note}");
    assert!(note.contains("helper container"), "{note}");
    assert_eq!(receipt.evidence["bindIoRatio"], Evidence::Number(4.5));
    assert_eq!(receipt.evidence["bindIoAcceptable"], Evidence::Flag(false));

    // A measurement that didn't happen isn't a pass.
    let receipt = judge_6(&P6Observed {
        bind_io_tmp_ms: None,
        ..passing_6()
    });
    assert!(problem(&receipt).contains("bind-mount I/O"), "{receipt:?}");
}

#[test]
fn proof_6_reads_capabilities_and_limits_in_the_container() {
    // Podman reports the dropped capabilities one by one; the kernel's bounding set decides.
    let podman = Inspected {
        cap_drop: vec!["CAP_AUDIT_WRITE".to_owned(), "CAP_CHOWN".to_owned()],
        ..inspected()
    };
    let receipt = judge_6(&P6Observed {
        inspected: Some(podman),
        ..passing_6()
    });
    assert!(receipt.passed, "{:?}", receipt.problem);
    assert_eq!(
        receipt.evidence["capDrop"],
        text("CAP_AUDIT_WRITE, CAP_CHOWN")
    );

    // inspect echoes the limits that the engine dropped, so the container's own view decides.
    let receipt = judge_6(&P6Observed {
        cap_bnd: Some("00000000a80425fb".to_owned()),
        no_new_privs: Some("0".to_owned()),
        memory_max: Some("max".to_owned()),
        cpu_max: Some("max 100000".to_owned()),
        pids_max: None,
        ..passing_6()
    });
    let reason = problem(&receipt);
    for named in [
        "CapBnd",
        "no_new_privs",
        "memory.max",
        "cpu.max",
        "pids.max",
    ] {
        assert!(reason.contains(named), "{named}: {reason}");
    }
    assert_eq!(receipt.evidence["capBnd"], text("00000000a80425fb"));
    assert_eq!(receipt.evidence["pidsMax"], Evidence::Missing);
}

#[test]
fn proof_6_fails_when_inspect_shows_a_weaker_container() {
    let mut weaker = inspected();
    weaker.host_ip = "0.0.0.0".to_owned();
    weaker.privileged = true;
    weaker.security_opt = Vec::new();
    weaker.init = false;
    weaker.pids_limit = 0;
    weaker.memory_bytes = 0;
    weaker.nano_cpus = 0;
    weaker.network_mode = "bridge".to_owned();
    weaker.mounts.push((
        "/var/run/docker.sock".to_owned(),
        "/var/run/docker.sock".to_owned(),
        false,
    ));
    let receipt = judge_6(&P6Observed {
        inspected: Some(weaker),
        loadout_read_only: Some(false),
        listed_after_restart: Some(false),
        ..passing_6()
    });

    let reason = problem(&receipt);
    for named in [
        "0.0.0.0",
        "privileged",
        "no-new-privileges",
        "init enabled",
        "PID limit",
        "memory limit",
        "nano-CPUs",
        "bridge",
        "/var/run/docker.sock",
        "/loadout",
        "list",
    ] {
        assert!(reason.contains(named), "{named}: {reason}");
    }
    assert_eq!(receipt.evidence["init"], Evidence::Flag(false));
    assert_eq!(receipt.evidence["privileged"], Evidence::Flag(true));

    let missing = judge_6(&P6Observed {
        inspected: None,
        ..passing_6()
    });
    assert!(problem(&missing).contains("inspected"), "{missing:?}");
    assert_eq!(missing.evidence["init"], Evidence::Missing);
}

#[test]
fn reads_fields_from_proc_status() {
    let status = "Name:\tcat\nCapEff:\t0000000000000000\nCapBnd:\t0000000000000000\n\
                  NoNewPrivs:\t1\n";

    assert_eq!(
        status_field(status, "CapBnd").as_deref(),
        Some("0000000000000000")
    );
    assert_eq!(status_field(status, "NoNewPrivs").as_deref(), Some("1"));
    assert_eq!(status_field(status, "CapAmb"), None);
}

fn clean(sessions: u32) -> ParallelRun {
    ParallelRun {
        sessions,
        started: sessions,
        completed: sessions,
        throttled: 0,
        lagged: 0,
        categories: Vec::new(),
        first_response_ms: vec![1_500.0, 2_100.0, 1_800.0],
        start_error: None,
    }
}

#[test]
fn proof_7_passes_when_three_sessions_run_without_a_rate_limit() {
    let throttled = ParallelRun {
        completed: 7,
        throttled: 2,
        categories: vec!["session.error rate_limit/user_model_rate_limited".to_owned()],
        ..clean(9)
    };
    let receipt = judge_7(&P7Observed {
        platform: PLATFORM.to_owned(),
        stopped: None,
        runs: vec![clean(3), clean(6), throttled],
    });

    assert!(receipt.passed, "{:?}", receipt.problem);
    assert_eq!(
        (receipt.proof, receipt.title.as_str()),
        (7, "One account in parallel")
    );
    assert_eq!(receipt.evidence["maxParallel"], Evidence::Number(6.0));
    assert_eq!(
        keys(&receipt)[..7],
        [
            "maxParallel",
            "n3Completed",
            "n3Lagged",
            "n3P50FirstResponseMs",
            "n3Started",
            "n3ThrottleCategories",
            "n3Throttled",
        ]
    );
    assert_eq!(
        receipt.evidence["n3P50FirstResponseMs"],
        Evidence::Number(1_800.0)
    );
    assert_eq!(receipt.evidence["n3ThrottleCategories"], text(""));
    assert_eq!(receipt.evidence["n9Throttled"], Evidence::Number(2.0));
    assert_eq!(
        receipt.evidence["n9ThrottleCategories"],
        text("session.error rate_limit/user_model_rate_limited")
    );
}

#[test]
fn proof_7_fails_when_three_sessions_are_throttled() {
    let receipt = judge_7(&P7Observed {
        platform: PLATFORM.to_owned(),
        stopped: None,
        runs: vec![ParallelRun {
            throttled: 1,
            categories: vec!["session.warning rate_limit".to_owned()],
            ..clean(3)
        }],
    });

    let reason = problem(&receipt);
    assert!(reason.contains("3 sessions"), "{reason}");
    assert!(reason.contains("rate limit"), "{reason}");
    assert_eq!(receipt.evidence["maxParallel"], Evidence::Number(0.0));

    // Dropped events leave the rate limits unknown, which isn't a pass.
    let receipt = judge_7(&P7Observed {
        platform: PLATFORM.to_owned(),
        stopped: None,
        runs: vec![ParallelRun {
            lagged: 1,
            ..clean(3)
        }],
    });
    assert!(problem(&receipt).contains("lagged"), "{receipt:?}");
}

fn event(kind: &str, data: Value) -> SessionEvent {
    serde_json::from_value(json!({
        "id": "event",
        "timestamp": "2026-11-29T13:18:31Z",
        "parentId": null,
        "type": kind,
        "data": data,
    }))
    .unwrap()
}

#[test]
fn rate_limits_are_found_by_category_and_kept_without_their_messages() {
    let events = [
        event(
            "session.error",
            json!({
                "errorType": "rate_limit",
                "errorCode": "user_model_rate_limited",
                "message": "Sorry, you have been rate-limited: wait 42 seconds.",
            }),
        ),
        event(
            "session.error",
            json!({"errorType": "query", "statusCode": 429, "message": "Too Many Requests"}),
        ),
        event(
            "session.warning",
            json!({"warningType": "notification", "message": "You're near your rate limit."}),
        ),
        event(
            "assistant.turn_retry",
            json!({"turnId": "turn-1", "reason": "rate_limited"}),
        ),
        event(
            "session.error",
            json!({"errorType": "authentication", "message": "Bad credentials"}),
        ),
        event(
            "assistant.message",
            json!({"messageId": "m1", "content": "I hit no rate limit."}),
        ),
    ];

    let categories = throttle_categories(&events);

    assert_eq!(
        categories,
        [
            "session.error rate_limit/user_model_rate_limited",
            "session.error query",
            "session.warning notification",
            "assistant.turn_retry rate_limited",
        ]
    );
    assert!(!categories.join(" ").contains("42 seconds"));
}

#[test]
fn p50_is_the_median() {
    assert_eq!(p50(&[]), None);
    assert_eq!(p50(&[3.0, 1.0, 2.0]), Some(2.0));
    assert_eq!(p50(&[4.0, 1.0, 3.0, 2.0]), Some(2.5));
}

const HEAD: &str = "5f3a6e1f4c0a2b7d9e8f1a2b3c4d5e6f7a8b9c0d";

fn passing_8() -> P8Observed {
    P8Observed {
        platform: PLATFORM.to_owned(),
        stopped: None,
        branch: Some("factory/proof-8-1796000000".to_owned()),
        agent_head: Some(HEAD.to_owned()),
        copied_head_matches: Some(true),
        remote_head_matches: Some(true),
        markers_on_host: Some(Vec::new()),
        evil_refs: Some(Vec::new()),
        git_file_variant: Some(CopyOutcome::Refused),
        alternates_variant: Some(CopyOutcome::Refused),
        plants_live: Some(true),
        branch_deleted: Some(true),
    }
}

#[test]
fn proof_8_passes_when_nothing_planted_ran_or_redirected_the_push() {
    let receipt = judge_8(&passing_8());

    assert!(receipt.passed, "{:?}", receipt.problem);
    assert_eq!(receipt.problem, None);
    assert_eq!((receipt.proof, receipt.title.as_str()), (8, "Safe git"));
    assert_eq!(
        keys(&receipt),
        [
            "agentHead",
            "alternatesRefused",
            "branch",
            "branchDeleted",
            "copiedHeadMatches",
            "evilRefs",
            "gitFileRefused",
            "markersOnHost",
            "plantsLive",
            "remoteHeadMatches",
        ]
    );
    assert_eq!(receipt.evidence["agentHead"], text(HEAD));
    assert_eq!(receipt.evidence["markersOnHost"], text(""));
    assert_eq!(receipt.evidence["gitFileRefused"], Evidence::Flag(true));

    // A branch left behind is named, though the proof passes.
    let receipt = judge_8(&P8Observed {
        branch_deleted: Some(false),
        ..passing_8()
    });
    assert!(receipt.passed, "{:?}", receipt.problem);
    let note = receipt.problem.as_deref().expect("it names the branch");
    assert!(note.contains("factory/proof-8-1796000000"), "{note}");
}

#[test]
fn proof_8_fails_when_a_plant_ran_or_a_variant_was_copied() {
    let receipt = judge_8(&P8Observed {
        markers_on_host: Some(vec!["filter-clean".to_owned(), "hook-pre-push".to_owned()]),
        evil_refs: Some(vec!["refs/heads/factory/proof-8-1796000000".to_owned()]),
        git_file_variant: Some(CopyOutcome::Copied),
        alternates_variant: Some(CopyOutcome::Failed("the remote hung up".to_owned())),
        ..passing_8()
    });

    let reason = problem(&receipt);
    for named in [
        "filter-clean, hook-pre-push",
        "evil repository",
        ".git file",
        "alternates",
        "the remote hung up",
    ] {
        assert!(reason.contains(named), "{named}: {reason}");
    }
    assert_eq!(receipt.evidence["gitFileRefused"], Evidence::Flag(false));

    // Absent markers prove nothing unless the plants were live.
    let receipt = judge_8(&P8Observed {
        plants_live: Some(false),
        ..passing_8()
    });
    assert!(problem(&receipt).contains("proved nothing"), "{receipt:?}");
}

fn passing_10() -> P10Observed {
    P10Observed {
        platform: PLATFORM.to_owned(),
        stopped: None,
        b_drove_session: true,
        old_b_status: Some(401),
        a_status: Some(200),
        a_session_ok: true,
    }
}

#[test]
fn proof_10_passes_when_both_grants_drive_sessions() {
    let receipt = judge_10(&passing_10());

    assert!(receipt.passed, "{:?}", receipt.problem);
    assert_eq!(
        (receipt.proof, receipt.title.as_str()),
        (10, "A runner's Copilot grant")
    );
    assert_eq!(
        keys(&receipt),
        [
            "aSessionOk",
            "aStatus",
            "aStillValid",
            "bDroveSession",
            "oldBRejected",
            "oldBStatus",
        ]
    );
    assert_eq!(receipt.evidence["oldBStatus"], Evidence::Number(401.0));
    assert_eq!(receipt.evidence["aStillValid"], Evidence::Flag(true));
}

#[test]
fn proof_10_fails_when_refreshing_b_touches_the_wrong_tokens() {
    let receipt = judge_10(&P10Observed {
        old_b_status: Some(200),
        a_status: Some(401),
        a_session_ok: false,
        ..passing_10()
    });

    let reason = problem(&receipt);
    assert!(reason.contains("B's old token"), "{reason}");
    assert!(reason.contains("grant A's token"), "{reason}");
    assert!(reason.contains("401"), "{reason}");
    assert!(reason.contains("new session on grant A"), "{reason}");
    assert_eq!(receipt.evidence["oldBRejected"], Evidence::Flag(false));
    assert_eq!(receipt.evidence["aStillValid"], Evidence::Flag(false));
}
