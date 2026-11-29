use std::{
    collections::BTreeMap,
    env::consts::{ARCH, OS},
    fs,
};

use factory_runner::engine::EngineKind;

use super::{
    Evidence, ProofReceipt, ReceiptError, Secrets, describe_platform, record, utc, write_receipts,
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
    record(&path, &mut receipts, clean.clone(), &secrets).unwrap();
    record(&path, &mut receipts, leaky, &secrets).unwrap();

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
