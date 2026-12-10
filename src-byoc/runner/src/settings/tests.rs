use std::fs;

use super::{Settings, SettingsError, SettingsPatch};
use crate::engine::MountPathStyle;

#[test]
fn missing_file_gives_defaults() {
    let data = tempfile::tempdir().unwrap();
    let settings = Settings::load(data.path()).unwrap();
    assert_eq!(settings.capacity, None);
    assert_eq!(settings.cpus(), 2.0);
    assert_eq!(settings.memory_gib(), 3);
    assert_eq!(settings.mount_paths, None);
}

#[test]
fn reads_the_mount_path_style() {
    let data = tempfile::tempdir().unwrap();
    let file = data.path().join("settings.json");
    for (text, style) in [
        (r#"{"mountPaths":"native"}"#, MountPathStyle::Native),
        (r#"{"mountPaths":"wsl-mnt"}"#, MountPathStyle::WslMnt),
    ] {
        fs::write(&file, text).unwrap();
        assert_eq!(
            Settings::load(data.path()).unwrap().mount_paths,
            Some(style)
        );
    }

    fs::write(&file, r#"{"mountPaths":"other"}"#).unwrap();
    let error = Settings::load(data.path()).unwrap_err();
    assert!(
        matches!(&error, SettingsError::Invalid { field: Some(field), .. } if field == "mountPaths"),
        "{error:?}"
    );
}

#[test]
fn loads_values_at_the_limits() {
    let data = tempfile::tempdir().unwrap();
    for (text, expected) in [
        (
            r#"{"capacity":1,"cpusPerSession":0.5,"memoryGibPerSession":1}"#,
            (1, 0.5, 1),
        ),
        (
            r#"{"capacity":256,"cpusPerSession":64,"memoryGibPerSession":256}"#,
            (256, 64.0, 256),
        ),
    ] {
        fs::write(data.path().join("settings.json"), text).unwrap();
        let settings = Settings::load(data.path()).unwrap();
        assert_eq!(
            (settings.capacity, settings.cpus(), settings.memory_gib()),
            (Some(expected.0), expected.1, expected.2)
        );
    }
}

#[test]
fn rejects_unknown_fields_and_out_of_range_values() {
    let data = tempfile::tempdir().unwrap();
    for (text, field) in [
        (r#"{"capacity":0}"#, Some("capacity")),
        (r#"{"cpus":2}"#, Some("cpus")),
        (r#"{"capacity":257}"#, Some("capacity")),
        (r#"{"cpusPerSession":0.4}"#, Some("cpusPerSession")),
        (r#"{"cpusPerSession":64.5}"#, Some("cpusPerSession")),
        (r#"{"memoryGibPerSession":0}"#, Some("memoryGibPerSession")),
        (
            r#"{"memoryGibPerSession":"3"}"#,
            Some("memoryGibPerSession"),
        ),
        ("{", None),
    ] {
        fs::write(data.path().join("settings.json"), text).unwrap();
        let error = Settings::load(data.path()).unwrap_err();
        let SettingsError::Invalid {
            path, field: named, ..
        } = &error
        else {
            panic!("{text} gave {error:?}");
        };
        assert_eq!(path, &data.path().join("settings.json"));
        assert_eq!(named.as_deref(), field, "{text}");
        let message = error.to_string();
        assert!(message.contains("settings.json"), "{message}");
        assert!(message.contains(field.unwrap_or_default()), "{message}");
    }
}

#[test]
fn save_and_reload_round_trips_settings() {
    let data = tempfile::tempdir().unwrap();
    let settings = Settings {
        capacity: Some(4),
        cpus_per_session: Some(3.5),
        memory_gib_per_session: Some(6),
        mount_paths: Some(MountPathStyle::WslMnt),
    };

    assert_eq!(
        Settings::path(data.path()),
        data.path().join("settings.json")
    );
    settings.save(data.path()).unwrap();

    let reloaded = Settings::load(data.path()).unwrap();
    assert_eq!(reloaded, settings);
}

#[test]
fn apply_patch_updates_and_clears_individual_fields() {
    let current = Settings {
        capacity: Some(2),
        cpus_per_session: Some(4.0),
        memory_gib_per_session: Some(8),
        mount_paths: Some(MountPathStyle::Native),
    };

    let patched = current
        .apply_patch(SettingsPatch {
            capacity: Some(None),
            cpus_per_session: None,
            memory_gib_per_session: Some(Some(12)),
            mount_paths: Some(Some(MountPathStyle::WslMnt)),
        })
        .unwrap();

    assert_eq!(
        patched,
        Settings {
            capacity: None,
            cpus_per_session: Some(4.0),
            memory_gib_per_session: Some(12),
            mount_paths: Some(MountPathStyle::WslMnt),
        }
    );

    let json_patch: SettingsPatch =
        serde_json::from_str(r#"{"capacity":null,"cpusPerSession":1.5}"#).unwrap();
    assert_eq!(
        json_patch,
        SettingsPatch {
            capacity: Some(None),
            cpus_per_session: Some(Some(1.5)),
            memory_gib_per_session: None,
            mount_paths: None,
        }
    );
}

#[test]
fn apply_patch_rejects_out_of_range_without_touching_disk() {
    let data = tempfile::tempdir().unwrap();
    let initial = Settings {
        capacity: Some(3),
        cpus_per_session: Some(2.0),
        memory_gib_per_session: Some(4),
        mount_paths: Some(MountPathStyle::Native),
    };
    initial.save(data.path()).unwrap();
    let before = fs::read(Settings::path(data.path())).unwrap();

    for (patch, expected_field) in [
        (
            SettingsPatch {
                capacity: Some(Some(0)),
                ..Default::default()
            },
            "capacity",
        ),
        (
            SettingsPatch {
                cpus_per_session: Some(Some(99.0)),
                ..Default::default()
            },
            "cpusPerSession",
        ),
        (
            SettingsPatch {
                cpus_per_session: Some(Some(f64::NAN)),
                ..Default::default()
            },
            "cpusPerSession",
        ),
        (
            SettingsPatch {
                memory_gib_per_session: Some(Some(0)),
                ..Default::default()
            },
            "memoryGibPerSession",
        ),
    ] {
        let error = initial.apply_patch(patch).unwrap_err();
        assert!(
            matches!(&error, SettingsError::Invalid { field: Some(field), .. } if field == expected_field),
            "expected Invalid({expected_field}), got {error:?}"
        );
        assert_eq!(fs::read(Settings::path(data.path())).unwrap(), before);
    }

    let invalid = Settings {
        capacity: Some(0),
        ..initial.clone()
    };
    let save_err = invalid.save(data.path()).unwrap_err();
    assert!(
        matches!(&save_err, SettingsError::Invalid { field: Some(field), .. } if field == "capacity"),
        "{save_err:?}"
    );
    assert_eq!(fs::read(Settings::path(data.path())).unwrap(), before);
}

#[test]
fn reset_removes_settings_file_and_succeeds_when_missing() {
    let data = tempfile::tempdir().unwrap();
    let settings = Settings {
        capacity: Some(5),
        ..Default::default()
    };
    settings.save(data.path()).unwrap();
    assert!(Settings::path(data.path()).exists());

    Settings::reset(data.path()).unwrap();
    assert!(!Settings::path(data.path()).exists());
    assert_eq!(Settings::load(data.path()).unwrap(), Settings::default());

    // Calling reset again when already absent succeeds cleanly.
    Settings::reset(data.path()).unwrap();
}

#[test]
fn concurrent_updates_to_distinct_fields_do_not_lose_edits() {
    use std::sync::{Arc, Barrier};

    let data = tempfile::tempdir().unwrap();
    let dir = Arc::new(data.path().to_path_buf());
    let barrier = Arc::new(Barrier::new(4));

    let d1 = Arc::clone(&dir);
    let b1 = Arc::clone(&barrier);
    let t1 = std::thread::spawn(move || {
        b1.wait();
        Settings::update(
            &d1,
            SettingsPatch {
                capacity: Some(Some(6)),
                ..Default::default()
            },
        )
        .unwrap();
    });

    let d2 = Arc::clone(&dir);
    let b2 = Arc::clone(&barrier);
    let t2 = std::thread::spawn(move || {
        b2.wait();
        Settings::update(
            &d2,
            SettingsPatch {
                cpus_per_session: Some(Some(3.5)),
                ..Default::default()
            },
        )
        .unwrap();
    });

    let d3 = Arc::clone(&dir);
    let b3 = Arc::clone(&barrier);
    let t3 = std::thread::spawn(move || {
        b3.wait();
        Settings::update(
            &d3,
            SettingsPatch {
                memory_gib_per_session: Some(Some(8)),
                ..Default::default()
            },
        )
        .unwrap();
    });

    let d4 = Arc::clone(&dir);
    let b4 = Arc::clone(&barrier);
    let t4 = std::thread::spawn(move || {
        b4.wait();
        Settings::update(
            &d4,
            SettingsPatch {
                mount_paths: Some(Some(MountPathStyle::Native)),
                ..Default::default()
            },
        )
        .unwrap();
    });

    t1.join().unwrap();
    t2.join().unwrap();
    t3.join().unwrap();
    t4.join().unwrap();

    let final_settings = Settings::load(data.path()).unwrap();
    assert_eq!(
        final_settings,
        Settings {
            capacity: Some(6),
            cpus_per_session: Some(3.5),
            memory_gib_per_session: Some(8),
            mount_paths: Some(MountPathStyle::Native),
        }
    );
}
