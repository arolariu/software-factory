use std::fs;

use super::{Settings, SettingsError};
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
