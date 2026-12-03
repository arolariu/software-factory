use bollard::models::{SystemInfo, SystemInfoCgroupDriverEnum};
use serde_json::json;

use super::{
    Check, LimitSupport, Report, Status, git_check, limit_support, limits_check, parse_controllers,
};
use crate::{
    capacity::{GIB, Resources},
    engine::{EngineKind, TargetOs},
    git::GitError,
};

const ROOTLESS_FIX: &str = "enable cgroup delegation for this user, or run the engine rootful";

fn check(name: &'static str, status: Status, detail: &str) -> Check {
    Check {
        name,
        status,
        detail: detail.to_owned(),
    }
}

/// A report with these checks, for 16 cores, 32 GiB of memory and 500 GiB of free disk, at 2 CPUs
/// and 3 GiB per session.
fn report(checks: Vec<Check>) -> Report {
    Report {
        checks,
        capacity: Some(8),
        resources: Some(Resources {
            cores: 16,
            memory_bytes: 32 * GIB,
            free_disk_bytes: 500 * GIB,
        }),
        cpus: 2.0,
        memory_gib: 3,
    }
}

/// What Rancher Desktop reports: rootful, with every limit.
fn every_limit() -> LimitSupport {
    LimitSupport {
        memory_limit: true,
        pids_limit: true,
        cpu_cfs_quota: true,
        rootless: false,
        cgroup_driver: "cgroupfs".to_owned(),
        delegated: None,
    }
}

/// What rootless Podman reports: memory and process limits, but no CPU limits.
fn rootless(cgroup_driver: &str, delegated: Option<&[&str]>) -> LimitSupport {
    LimitSupport {
        memory_limit: true,
        pids_limit: true,
        cpu_cfs_quota: false,
        rootless: true,
        cgroup_driver: cgroup_driver.to_owned(),
        delegated: delegated.map(|names| names.iter().map(|name| (*name).to_owned()).collect()),
    }
}

#[test]
fn exit_code_is_one_when_any_check_fails() {
    let report = report(vec![
        check("data", Status::Ok, "/data"),
        check("image", Status::Warn, "not built yet"),
        check("network", Status::Fail, "no answer"),
    ]);
    assert_eq!(report.exit_code(), 1);
}

#[test]
fn warnings_do_not_fail() {
    let report = report(vec![
        check("data", Status::Ok, "/data"),
        check("image", Status::Warn, "not built yet"),
    ]);
    assert_eq!(report.exit_code(), 0);
}

#[test]
fn renders_one_line_per_check_and_the_capacity() {
    let report = report(vec![
        check("data", Status::Ok, "/home/ana/.local/share/factory-runner"),
        check("settings", Status::Ok, "valid"),
        check(
            "engine",
            Status::Ok,
            "Docker Engine 29.9.2 at unix:///var/run/docker.sock, API 1.53, linux/amd64",
        ),
        check(
            "limits",
            Status::Ok,
            "the engine can enforce CPU, memory and process limits",
        ),
        check("git", Status::Ok, "2.47.1"),
        check(
            "resources",
            Status::Ok,
            "16 cores, 32 GiB memory, 500 GiB free disk",
        ),
        check(
            "image",
            Status::Warn,
            "not built yet: run factory-runner doctor --build",
        ),
        check(
            "network",
            Status::Fail,
            "https://ghcr.io/v2/ didn't answer within 5 seconds",
        ),
    ]);
    assert_eq!(
        report.render(),
        concat!(
            "ok   data      /home/ana/.local/share/factory-runner\n",
            "ok   settings  valid\n",
            "ok   engine    Docker Engine 29.9.2 at unix:///var/run/docker.sock, API 1.53, linux/amd64\n",
            "ok   limits    the engine can enforce CPU, memory and process limits\n",
            "ok   git       2.47.1\n",
            "ok   resources 16 cores, 32 GiB memory, 500 GiB free disk\n",
            "warn image     not built yet: run factory-runner doctor --build\n",
            "fail network   https://ghcr.io/v2/ didn't answer within 5 seconds\n",
            "Capacity: 8 sessions (16 cores, 32 GiB memory, 500 GiB free disk; 2 CPUs and 3 GiB per session)\n",
        )
    );
}

#[test]
fn renders_a_count_of_one_in_the_singular_and_others_in_the_plural() {
    let capacity_line = |sessions, cores, cpus| {
        Report {
            checks: Vec::new(),
            capacity: Some(sessions),
            // Just under 8 GiB and 21 GiB: the line rounds down, as the capacity does.
            resources: Some(Resources {
                cores,
                memory_bytes: 8 * GIB - 1,
                free_disk_bytes: 21 * GIB - 1,
            }),
            cpus,
            memory_gib: 1,
        }
        .render()
    };
    assert_eq!(
        capacity_line(1, 1, 1.0),
        "Capacity: 1 session (1 core, 7 GiB memory, 20 GiB free disk; 1 CPU and 1 GiB per session)\n"
    );
    assert_eq!(
        capacity_line(2, 3, 1.5),
        "Capacity: 2 sessions (3 cores, 7 GiB memory, 20 GiB free disk; 1.5 CPUs and 1 GiB per session)\n"
    );
}

#[test]
fn renders_a_detail_of_several_lines_and_an_unknown_capacity() {
    let report = Report {
        checks: vec![check(
            "image",
            Status::Fail,
            "the session image didn't build: step 4 failed\nE: Unable to locate package nodejs",
        )],
        capacity: None,
        resources: None,
        cpus: 0.5,
        memory_gib: 3,
    };
    assert_eq!(
        report.render(),
        concat!(
            "fail image     the session image didn't build: step 4 failed\n",
            "               E: Unable to locate package nodejs\n",
            "Capacity: unknown\n",
        )
    );
}

#[test]
fn json_has_lowercase_statuses_and_camel_case_fields() {
    let mut report = report(vec![check("git", Status::Warn, "2.47.1")]);
    report.cpus = 0.5;
    assert_eq!(
        serde_json::to_value(&report).unwrap(),
        json!({
            "checks": [{ "name": "git", "status": "warn", "detail": "2.47.1" }],
            "capacity": 8,
            "resources": {
                "cores": 16,
                "memoryBytes": 32 * GIB,
                "freeDiskBytes": 500 * GIB,
            },
            "cpus": 0.5,
            "memoryGib": 3,
        })
    );
    report.capacity = None;
    report.resources = None;
    let value = serde_json::to_value(&report).unwrap();
    assert!(
        value["capacity"].is_null() && value["resources"].is_null(),
        "{value}"
    );
}

#[test]
fn git_check_explains_an_old_version() {
    assert_eq!(
        git_check(Ok((2, 30, 1))),
        check(
            "git",
            Status::Fail,
            "2.30.1 is too old: pushes need git 2.31 or later"
        )
    );
}

#[test]
fn git_check_accepts_2_31_and_later() {
    assert_eq!(
        git_check(Ok((2, 31, 0))),
        check("git", Status::Ok, "2.31.0")
    );
    assert_eq!(git_check(Ok((3, 0, 0))), check("git", Status::Ok, "3.0.0"));
}

#[test]
fn git_check_tells_why_git_did_not_run() {
    let error = GitError::HostGit("could not run git: program not found".to_owned());
    assert_eq!(
        git_check(Err(error)),
        check("git", Status::Fail, "could not run git: program not found")
    );
}

#[test]
fn rootless_podman_on_windows_and_macos_fails_with_the_fix() {
    for os in [TargetOs::Windows, TargetOs::MacOs] {
        assert_eq!(
            limits_check(EngineKind::Podman, os, &rootless("cgroupfs", None)),
            check(
                "limits",
                Status::Fail,
                "rootless Podman can't enforce session limits: run podman machine set --rootful, \
                 then restart the machine"
            ),
            "{os:?}"
        );
    }
}

#[test]
fn rootless_engines_on_linux_pass_with_systemd_and_delegated_controllers() {
    let delegated = rootless("systemd", Some(&["cpuset", "cpu", "io", "memory", "pids"]));
    for kind in [EngineKind::Podman, EngineKind::DockerEngine] {
        assert_eq!(
            limits_check(kind, TargetOs::Linux, &delegated),
            check(
                "limits",
                Status::Ok,
                "rootless, with the cpu, memory and pids controllers delegated through systemd"
            ),
            "{kind:?}"
        );
    }
}

#[test]
fn rootless_engines_on_linux_name_what_is_missing_and_the_fix() {
    let all = ["cpu", "memory", "pids"];
    let cases = [
        (
            rootless("cgroupfs", Some(&all)),
            "its cgroup driver is cgroupfs, not systemd",
        ),
        (rootless("", Some(&all)), "its cgroup driver isn't systemd"),
        (
            rootless("systemd", Some(&["cpuset", "memory"])),
            "the cpu and pids controllers aren't delegated to this user",
        ),
        (
            rootless("systemd", Some(&["cpu", "memory"])),
            "the pids controller isn't delegated to this user",
        ),
        (
            rootless("systemd", None),
            "this user's cgroup controllers can't be read",
        ),
        (
            rootless("cgroupfs", Some(&[])),
            "its cgroup driver is cgroupfs, not systemd; the cpu, memory and pids controllers \
             aren't delegated to this user",
        ),
    ];
    for (support, missing) in cases {
        assert_eq!(
            limits_check(EngineKind::DockerEngine, TargetOs::Linux, &support),
            check(
                "limits",
                Status::Fail,
                &format!(
                    "the rootless engine can't enforce session limits ({missing}): {ROOTLESS_FIX}"
                )
            )
        );
    }
}

#[test]
fn rootful_podman_passes_without_its_cpu_flags() {
    // Its Docker-compatible /info reports no CPU limits, even when the controller is on.
    let support = LimitSupport {
        cpu_cfs_quota: false,
        ..every_limit()
    };
    for os in [TargetOs::Windows, TargetOs::MacOs, TargetOs::Linux] {
        assert_eq!(
            limits_check(EngineKind::Podman, os, &support),
            check(
                "limits",
                Status::Ok,
                "rootful Podman can enforce CPU, memory and process limits"
            ),
            "{os:?}"
        );
    }
}

#[test]
fn other_engines_need_every_limit_flag() {
    assert_eq!(
        limits_check(
            EngineKind::RancherDesktop,
            TargetOs::Windows,
            &every_limit()
        ),
        check(
            "limits",
            Status::Ok,
            "the engine can enforce CPU, memory and process limits"
        )
    );
    let no_cpu = LimitSupport {
        cpu_cfs_quota: false,
        ..every_limit()
    };
    assert_eq!(
        limits_check(EngineKind::DockerEngine, TargetOs::Linux, &no_cpu),
        check(
            "limits",
            Status::Fail,
            "the engine can't enforce CPU limits"
        )
    );
    // A rootless engine other than Podman, outside Linux, is judged by its flags too.
    let none = LimitSupport {
        memory_limit: false,
        pids_limit: false,
        cpu_cfs_quota: false,
        rootless: true,
        ..every_limit()
    };
    assert_eq!(
        limits_check(EngineKind::Unknown, TargetOs::MacOs, &none),
        check(
            "limits",
            Status::Fail,
            "the engine can't enforce CPU, memory and process limits"
        )
    );
}

#[test]
fn reads_a_cgroup_controllers_file() {
    assert_eq!(
        parse_controllers("cpuset cpu io memory pids\n"),
        ["cpuset", "cpu", "io", "memory", "pids"]
    );
    assert!(parse_controllers("\n").is_empty());
}

#[test]
fn limit_support_reads_the_engines_info() {
    let info = SystemInfo {
        memory_limit: Some(true),
        pids_limit: Some(true),
        cpu_cfs_quota: Some(false),
        cgroup_driver: Some(SystemInfoCgroupDriverEnum::SYSTEMD),
        security_options: Some(vec![
            "name=seccomp,profile=default".to_owned(),
            "name=rootless".to_owned(),
        ]),
        ..SystemInfo::default()
    };
    let delegated = Some(vec!["memory".to_owned()]);
    assert_eq!(
        limit_support(&info, delegated.clone()),
        LimitSupport {
            memory_limit: true,
            pids_limit: true,
            cpu_cfs_quota: false,
            rootless: true,
            cgroup_driver: "systemd".to_owned(),
            delegated,
        }
    );
    // An engine that reports nothing supports nothing, and isn't rootless.
    assert_eq!(
        limit_support(&SystemInfo::default(), None),
        LimitSupport::default()
    );
}
