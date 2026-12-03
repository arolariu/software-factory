use std::{
    collections::BTreeMap,
    env::{
        self,
        consts::{ARCH, OS},
    },
    fs,
    path::Path,
    process::Command,
};

use factory_runner::engine::EngineKind;

use super::{
    Evidence, Identity, ProofReceipt, ReceiptError, Secrets, describe_platform, record, utc,
    write_receipts,
};

fn engines_receipt(evidence: BTreeMap<String, Evidence>, problem: Option<&str>) -> ProofReceipt {
    ProofReceipt {
        proof: 6,
        title: "Engines".to_owned(),
        passed: true,
        observed_at: "2026-11-29T13:18:31Z".to_owned(),
        platform: "windows-x86_64/podman 5.6.1".to_owned(),
        evidence,
        problem: problem.map(str::to_owned),
    }
}

fn text(key: &str, value: &str) -> BTreeMap<String, Evidence> {
    BTreeMap::from([(key.to_owned(), Evidence::Text(value.to_owned()))])
}

/// Ana's computer, `ana-devbox.corp.example.com`, as its environment names it, with Ana's home.
fn anas_computer(home: &str) -> Identity {
    Identity::new(
        &["ana-devbox.corp.example.com\n", "ANA-DEVBOX"],
        Some(Path::new(home)),
    )
}

#[test]
fn receipts_serialize_like_team_runs() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("receipts.json");
    let receipt = engines_receipt(
        BTreeMap::from([
            ("kind".to_owned(), Evidence::Text("podman".to_owned())),
            ("bindIoRatio".to_owned(), Evidence::Number(1.5)),
            ("bindIoAcceptable".to_owned(), Evidence::Flag(true)),
            ("listedAfterRestart".to_owned(), Evidence::Missing),
        ]),
        None,
    );

    write_receipts(&path, std::slice::from_ref(&receipt), &Secrets::default()).unwrap();

    let written = fs::read_to_string(&path).unwrap();
    let expected = [
        "[",
        "  {",
        r#"    "proof": 6,"#,
        r#"    "title": "Engines","#,
        r#"    "passed": true,"#,
        r#"    "observedAt": "2026-11-29T13:18:31Z","#,
        r#"    "platform": "windows-x86_64/podman 5.6.1","#,
        r#"    "evidence": {"#,
        r#"      "bindIoAcceptable": true,"#,
        r#"      "bindIoRatio": 1.5,"#,
        r#"      "kind": "podman","#,
        r#"      "listedAfterRestart": null"#,
        "    },",
        r#"    "problem": null"#,
        "  }",
        "]",
        "",
    ]
    .join("\n");
    assert_eq!(written, expected);
    let read: Vec<ProofReceipt> = serde_json::from_str(&written).unwrap();
    assert_eq!(read, [receipt]);
}

#[test]
fn refuses_to_write_a_known_secret() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("receipts.json");
    let secrets = Secrets::default();
    secrets.remember("not-a-real-refresh-token");
    // An empty value would be in every string.
    secrets.remember("");

    for leaky in [
        engines_receipt(text("note", "saw not-a-real-refresh-token in a log"), None),
        engines_receipt(text("not-a-real-refresh-token", "as a key"), None),
        engines_receipt(BTreeMap::new(), Some("refused not-a-real-refresh-token")),
    ] {
        let error = write_receipts(&path, &[leaky], &secrets).unwrap_err();
        assert!(
            matches!(error, ReceiptError::HoldsSecret { proof: 6 }),
            "{error:?}"
        );
        assert!(!path.exists());
    }

    write_receipts(
        &path,
        &[engines_receipt(text("note", "not-a-real"), None)],
        &secrets,
    )
    .unwrap();
}

#[test]
fn refuses_to_write_a_token_shaped_string() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("receipts.json");

    for shaped in [
        format!("ghu_{}", "a".repeat(36)),
        format!("the header held ghp_{}.", "B".repeat(20)),
        format!("gho_{}", "0".repeat(20)),
        format!("ghs_{}", "c".repeat(20)),
        format!("ghr_{}", "d".repeat(20)),
        format!("github_pat_{}", "e".repeat(4)),
    ] {
        let error = write_receipts(
            &path,
            &[engines_receipt(text("token", &shaped), None)],
            &Secrets::default(),
        )
        .unwrap_err();
        assert!(
            matches!(error, ReceiptError::HoldsSecret { proof: 6 }),
            "{error:?}"
        );
        assert!(!path.exists());
    }

    // Too short to be a token.
    write_receipts(
        &path,
        &[engines_receipt(
            text("note", &format!("ghu_{}", "a".repeat(19))),
            None,
        )],
        &Secrets::default(),
    )
    .unwrap();
}

#[test]
fn withholds_a_receipt_that_holds_a_secret() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("receipts.json");
    let secrets = Secrets::default();
    secrets.remember("not-a-real-access-token");
    let clean = engines_receipt(text("kind", "podman"), None);
    let leaky = ProofReceipt {
        proof: 7,
        ..engines_receipt(text("token", "not-a-real-access-token"), Some("failed"))
    };

    let mut receipts = Vec::new();
    let nobody = Identity::new(&[], None);
    record(&path, &mut receipts, clean.clone(), &secrets, &nobody).unwrap();
    record(&path, &mut receipts, leaky, &secrets, &nobody).unwrap();

    let written = fs::read_to_string(&path).unwrap();
    assert!(!written.contains("not-a-real-access-token"));
    let read: Vec<ProofReceipt> = serde_json::from_str(&written).unwrap();
    assert_eq!(read, receipts);
    assert_eq!(read[0], clean);
    let withheld = &read[1];
    assert_eq!(
        (withheld.proof, withheld.passed, withheld.evidence.len()),
        (7, false, 0)
    );
    // The problem could be what held the secret.
    assert!(
        withheld
            .problem
            .as_deref()
            .is_some_and(|problem| problem != "failed"),
        "{withheld:?}"
    );
}

#[test]
fn replaces_the_host_name_as_a_whole_token_in_any_case() {
    let identity = anas_computer("/Users/ana");
    for (value, redacted) in [
        ("ana-devbox", "<this computer>"),
        ("ANA-DevBox", "<this computer>"),
        ("//ana-devbox/share", "//<this computer>/share"),
        ("www.ana-devbox.local", "www.<this computer>.local"),
        ("ssh:ana-devbox:22", "ssh:<this computer>:22"),
        (
            "tcp://Ana-DevBox.corp.example.com:2376",
            "tcp://<this computer>:2376",
        ),
    ] {
        assert_eq!(identity.redact(value), redacted, "{value}");
    }

    // Inside a longer token, it's another name.
    for value in [
        "lima-ana-devbox",
        "ana-devbox2",
        "ana-devbox_old",
        "x_ana-devbox.local",
    ] {
        assert_eq!(identity.redact(value), value);
    }
}

#[test]
fn replaces_the_home_directory_where_a_path_starts_with_it() {
    let mac = anas_computer("/Users/ana");
    for (value, redacted) in [
        (
            "unix:///Users/ana/.docker/run/docker.sock",
            "unix://~/.docker/run/docker.sock",
        ),
        ("/Users/ana", "~"),
        // Another user's home.
        ("/Users/anabel/x", "/Users/anabel/x"),
        // Only Windows ignores the case of paths.
        ("/users/ana/x", "/users/ana/x"),
    ] {
        assert_eq!(mac.redact(value), redacted, "{value}");
    }

    // As Windows, Git and WSL write it.
    let windows = anas_computer(r"C:\Users\ana\");
    for (value, redacted) in [
        (
            r"C:\Users\ana\AppData\Local\software-factory",
            r"~\AppData\Local\software-factory",
        ),
        (
            "could not clone into c:/users/ana/x",
            "could not clone into ~/x",
        ),
        (
            "/mnt/c/Users/ana/AppData/Local/Temp",
            "~/AppData/Local/Temp",
        ),
        (r"C:\Users\ana", "~"),
        (r"C:\Users\Anabel\x", r"C:\Users\Anabel\x"),
    ] {
        assert_eq!(windows.redact(value), redacted, "{value}");
    }
}

#[test]
fn replaces_the_home_directory_at_token_boundaries() {
    let mac = anas_computer("/Users/ana");
    for (value, redacted) in [
        ("/Users/ana:", "~:"),
        ("\"/Users/ana\"", "\"~\""),
        ("(/Users/ana)", "(~)"),
        ("at /Users/ana.", "at ~."),
        ("/Users/ana/foo", "~/foo"),
    ] {
        assert_eq!(mac.redact(value), redacted, "{value}");
    }

    for value in ["/Users/anabel/x", "/Users/ana-2/x", "/Users/ana_2/x"] {
        assert_eq!(mac.redact(value), value, "{value}");
    }
}

#[test]
fn replaces_translated_and_escaped_windows_home_paths() {
    let windows = anas_computer(r"C:\Users\ana\");
    for (value, redacted) in [
        ("/run/desktop/mnt/host/c/Users/ana/AppData", "~/AppData"),
        ("/Run/Desktop/mnt/host/C/Users/ANA/AppData", "~/AppData"),
        ("/host_mnt/c/Users/ana/AppData", "~/AppData"),
        ("/HOST_MNT/C/USERS/Ana/AppData", "~/AppData"),
        ("/c/Users/ana/AppData", "~/AppData"),
        ("/C/users/ANA/AppData", "~/AppData"),
        (r"C:\\Users\\ana\\AppData", r"~\\AppData"),
        (r#""c:\\USERS\\Ana\\AppData""#, r#""~\\AppData""#),
    ] {
        assert_eq!(windows.redact(value), redacted, "{value}");
    }

    for value in [
        "/run/desktop/mnt/host/c/Users/ana-2/AppData",
        "/host_mnt/c/Users/anabel/AppData",
        "/c/Users/ana_2/AppData",
        r"C:\\Users\\Anabel\\AppData",
    ] {
        assert_eq!(windows.redact(value), value, "{value}");
    }

    let unc = anas_computer(r"\\fileserver\users\ana");
    for (value, redacted) in [
        (r"\\fileserver\users\ana\work", r"~\work"),
        (r"\\\\FILESERVER\\Users\\ANA\\work", r"~\\work"),
        ("//fileserver/users/ana/work", "~/work"),
    ] {
        assert_eq!(unc.redact(value), redacted, "{value}");
    }
}

#[test]
fn keeps_what_names_neither_the_computer_nor_its_user() {
    let identity = anas_computer("/Users/ana");
    for value in [
        "npipe:////./pipe/docker_engine",
        "unix:///var/run/docker.sock",
        "lima-rancher-desktop",
        "Docker Desktop",
        "",
    ] {
        assert_eq!(identity.redact(value), value);
    }

    // An empty name, or a home at the root, would replace everything.
    let nameless = Identity::new(&["", " \n"], Some(Path::new("/")));
    assert_eq!(
        nameless.redact("unix:///var/run/docker.sock"),
        "unix:///var/run/docker.sock"
    );
}

#[test]
fn records_receipts_that_dont_tell_whose_computer_they_came_from() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("receipts.json");
    let receipt = engines_receipt(
        BTreeMap::from([
            (
                "engineName".to_owned(),
                Evidence::Text("ANA-DEVBOX".to_owned()),
            ),
            (
                "endpoint".to_owned(),
                Evidence::Text("unix:///Users/ana/.rd/docker.sock".to_owned()),
            ),
            ("bindIoRatio".to_owned(), Evidence::Number(1.5)),
        ]),
        Some("could not remove /Users/ana/Library/x"),
    );

    let mut receipts = Vec::new();
    let identity = anas_computer("/Users/ana");
    record(
        &path,
        &mut receipts,
        receipt,
        &Secrets::default(),
        &identity,
    )
    .unwrap();

    let written = fs::read_to_string(&path).unwrap();
    for named in ["ana-devbox", "/users/ana"] {
        assert!(!written.to_ascii_lowercase().contains(named), "{written}");
    }
    let read: Vec<ProofReceipt> = serde_json::from_str(&written).unwrap();
    assert_eq!(read, receipts);
    let evidence = &read[0].evidence;
    assert_eq!(
        (&evidence["engineName"], &evidence["endpoint"]),
        (
            &Evidence::Text("<this computer>".to_owned()),
            &Evidence::Text("unix://~/.rd/docker.sock".to_owned())
        )
    );
    assert_eq!(evidence["bindIoRatio"], Evidence::Number(1.5));
    assert_eq!(
        read[0].problem.as_deref(),
        Some("could not remove ~/Library/x")
    );
}

#[test]
fn this_computer_is_its_host_name_and_its_users_home() {
    let identity = Identity::this_computer();
    if let Some(home) = env::home_dir().filter(|home| home.parent().is_some()) {
        assert_eq!(identity.redact(&home.display().to_string()), "~");
    }
    let hostname = Command::new("hostname")
        .output()
        .ok()
        .filter(|output| output.status.success());
    if let Some(output) = hostname {
        let name = String::from_utf8_lossy(&output.stdout)
            .trim()
            .to_ascii_uppercase();
        assert_eq!(identity.redact(&name), "<this computer>");
    }
}

#[test]
fn formats_times_as_rfc_3339_utc() {
    assert_eq!(utc(0), "1970-01-01T00:00:00Z");
    assert_eq!(utc(951_782_400), "2000-02-29T00:00:00Z");
    assert_eq!(utc(1_795_958_311), "2026-11-29T13:18:31Z");
    assert_eq!(utc(4_102_444_799), "2099-12-31T23:59:59Z");
}

#[test]
fn platform_names_the_engine_kind_and_release() {
    let host = format!("{OS}-{ARCH}");
    assert_eq!(describe_platform(None), host);
    assert_eq!(
        describe_platform(Some((EngineKind::RancherDesktop, "29.9.2"))),
        format!("{host}/rancher-desktop 29.9.2")
    );
    assert_eq!(
        describe_platform(Some((EngineKind::Podman, "5.6.1"))),
        format!("{host}/podman 5.6.1")
    );
}
