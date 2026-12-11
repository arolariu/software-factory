use std::{collections::BTreeSet, fs};

use factory_link::{LinkAddr, generate_secret, public_id_from_secret};
use serde_json::Value;

use super::{PAIRING_FILE, PAIRING_VERSION, PairingError, PairingRecord, PairingState};

fn sample_record(state: PairingState) -> PairingRecord {
    PairingRecord {
        version: PAIRING_VERSION,
        runner_id: "runner-01".to_owned(),
        instance_name: "My Software Factory".to_owned(),
        runner_name: "workstation".to_owned(),
        gateway: LinkAddr {
            id: public_id_from_secret(&generate_secret()),
            direct: vec!["127.0.0.1:41234".parse().unwrap()],
            relay: Some("https://relay.example.com".to_owned()),
        },
        paired_at: "2026-12-10T12:00:00Z".to_owned(),
        state,
    }
}

#[test]
fn save_load_update_and_remove_round_trip() {
    let dir = tempfile::tempdir().unwrap();

    // Missing file returns None.
    assert_eq!(PairingRecord::load(dir.path()).unwrap(), None);

    // Save and load round-trip.
    let mut record = sample_record(PairingState::NeedsCopilot);
    record.save(dir.path()).unwrap();
    assert_eq!(
        PairingRecord::load(dir.path()).unwrap(),
        Some(record.clone())
    );

    // Update state and overwrite atomically.
    record.state = PairingState::Paired;
    record.save(dir.path()).unwrap();
    assert_eq!(
        PairingRecord::load(dir.path()).unwrap(),
        Some(record.clone())
    );

    // Remove deletes pairing.json and succeeds when called again.
    PairingRecord::remove(dir.path()).unwrap();
    assert!(!dir.path().join(PAIRING_FILE).exists());
    assert_eq!(PairingRecord::load(dir.path()).unwrap(), None);
    PairingRecord::remove(dir.path()).unwrap();
}

#[test]
fn serialized_json_contains_only_expected_non_secret_fields() {
    let dir = tempfile::tempdir().unwrap();
    let record = sample_record(PairingState::NeedsCopilot);
    record.save(dir.path()).unwrap();

    let raw = fs::read_to_string(dir.path().join(PAIRING_FILE)).unwrap();
    let value: Value = serde_json::from_str(&raw).unwrap();
    let obj = value.as_object().expect("pairing.json is a JSON object");

    let keys: BTreeSet<&str> = obj.keys().map(String::as_str).collect();
    let expected: BTreeSet<&str> = BTreeSet::from([
        "version",
        "runnerId",
        "instanceName",
        "runnerName",
        "gateway",
        "pairedAt",
        "state",
    ]);
    assert_eq!(keys, expected);
    assert_eq!(obj["state"], Value::String("needs_copilot".to_owned()));
    assert!(!raw.contains("secret"));
    assert!(!raw.contains("privateKey"));
}

#[test]
fn load_rejects_unknown_fields_and_invalid_records() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join(PAIRING_FILE);
    let record = sample_record(PairingState::Paired);

    // Unknown field (such as a secret accidentally injected) must be rejected.
    let mut value = serde_json::to_value(&record).unwrap();
    value
        .as_object_mut()
        .unwrap()
        .insert("secret".to_owned(), Value::String("should-fail".to_owned()));
    fs::write(&path, serde_json::to_vec(&value).unwrap()).unwrap();
    assert!(matches!(
        PairingRecord::load(dir.path()),
        Err(PairingError::Invalid { .. })
    ));

    // Unsupported version rejected on load.
    let mut bad_version = record.clone();
    bad_version.version = 99;
    fs::write(&path, serde_json::to_vec(&bad_version).unwrap()).unwrap();
    assert!(matches!(
        PairingRecord::load(dir.path()),
        Err(PairingError::Invalid { .. })
    ));

    // Invalid gateway endpoint ID rejected on load and save.
    let mut bad_gateway = record;
    bad_gateway.gateway.id = "not-a-valid-endpoint-id".to_owned();
    assert!(matches!(
        bad_gateway.save(dir.path()),
        Err(PairingError::Invalid { .. })
    ));
    fs::write(&path, serde_json::to_vec(&bad_gateway).unwrap()).unwrap();
    assert!(matches!(
        PairingRecord::load(dir.path()),
        Err(PairingError::Invalid { .. })
    ));
}
