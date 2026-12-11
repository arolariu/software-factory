use std::fs;

use super::{write_atomic, write_private_atomic};

#[test]
fn write_private_atomic_replaces_existing_file_and_sets_private_mode() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("secret.dat");
    write_private_atomic(&target, b"first").unwrap();
    write_private_atomic(&target, b"second").unwrap();
    assert_eq!(fs::read(&target).unwrap(), b"second");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(&target).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    let entries: Vec<_> = fs::read_dir(dir.path())
        .unwrap()
        .map(|entry| entry.unwrap().file_name())
        .collect();
    assert_eq!(entries, vec!["secret.dat"]);
}

#[test]
fn write_atomic_creates_and_replaces_without_leaving_temp_files() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("settings.json");
    write_atomic(&target, b"{\"capacity\":2}\n").unwrap();
    assert_eq!(fs::read(&target).unwrap(), b"{\"capacity\":2}\n");

    write_atomic(&target, b"{\"capacity\":4}\n").unwrap();
    assert_eq!(fs::read(&target).unwrap(), b"{\"capacity\":4}\n");

    let entries: Vec<_> = fs::read_dir(dir.path())
        .unwrap()
        .map(|entry| entry.unwrap().file_name())
        .collect();
    assert_eq!(entries, vec!["settings.json"]);
}

#[test]
fn write_atomic_creates_missing_parent_directories() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("nested").join("sub").join("data.bin");
    write_atomic(&target, b"payload").unwrap();
    assert_eq!(fs::read(&target).unwrap(), b"payload");
}
