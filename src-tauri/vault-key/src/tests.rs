use std::{
    fs,
    io::ErrorKind,
    sync::{Arc, Barrier},
};

use tempfile::tempdir;

use super::{
    key_store::{InMemoryKeyStore, KeyIdentity},
    load_or_initialize_with,
};

#[test]
fn creates_and_reopens_one_key() {
    let data = tempdir().unwrap();
    let store = InMemoryKeyStore::default();

    let first = load_or_initialize_with(&store, data.path()).unwrap();
    let reopened_store = store.clone();
    drop(store);
    let reopened = load_or_initialize_with(&reopened_store, data.path()).unwrap();

    assert_eq!(first.as_slice(), reopened.as_slice());
    assert_eq!(reopened_store.entry_count(), 1);
}

#[test]
fn existing_vault_missing_key_fails_closed() {
    let data = tempdir().unwrap();
    let vault = data.path().join("credentials.sqlite");
    fs::write(&vault, b"existing vault").unwrap();
    let store = InMemoryKeyStore::default();

    let error = load_or_initialize_with(&store, data.path()).unwrap_err();

    assert_eq!(error.kind(), ErrorKind::NotFound);
    assert_eq!(store.entry_count(), 0);
    assert_eq!(fs::read(vault).unwrap(), b"existing vault");
}

#[test]
fn invalid_key_length_fails_without_mutation() {
    let data = tempdir().unwrap();
    let vault = data.path().join("credentials.sqlite");
    fs::write(&vault, b"existing vault").unwrap();
    let identity = KeyIdentity::from_data_dir(data.path()).unwrap();
    let store = InMemoryKeyStore::default();
    store.seed_raw(&identity, b"too short");

    let error = load_or_initialize_with(&store, data.path()).unwrap_err();

    assert_eq!(error.kind(), ErrorKind::InvalidData);
    assert!(store.matches_raw(&identity, b"too short"));
    assert_eq!(store.entry_count(), 1);
    assert_eq!(fs::read(vault).unwrap(), b"existing vault");
}

#[test]
fn concurrent_initialization_returns_one_key() {
    const PEERS: usize = 8;

    let data = tempdir().unwrap();
    let store = Arc::new(InMemoryKeyStore::default());
    let barrier = Arc::new(Barrier::new(PEERS));
    let peers: Vec<_> = (0..PEERS)
        .map(|_| {
            let store = Arc::clone(&store);
            let barrier = Arc::clone(&barrier);
            let path = data.path().to_path_buf();
            std::thread::spawn(move || {
                barrier.wait();
                load_or_initialize_with(&*store, &path).unwrap()
            })
        })
        .collect();

    let keys: Vec<_> = peers.into_iter().map(|peer| peer.join().unwrap()).collect();
    assert!(keys.iter().all(|key| key.as_slice() == keys[0].as_slice()));
    assert_eq!(store.entry_count(), 1);
}

#[cfg(windows)]
mod windows {
    use super::*;
    use crate::load_or_initialize;

    const KEY_FILE: &str = "desktop-vault.key.dpapi";

    #[test]
    fn persists_a_protected_key_across_restart() {
        let data = tempdir().unwrap();
        let first = load_or_initialize(data.path()).unwrap();
        let protected = fs::read(data.path().join(KEY_FILE)).unwrap();
        assert!(
            !protected
                .windows(first.len())
                .any(|window| window == first.as_slice())
        );
        fs::write(data.path().join("credentials.sqlite"), b"vault").unwrap();
        let restarted = load_or_initialize(data.path()).unwrap();
        assert_eq!(first.as_slice(), restarted.as_slice());
        assert_eq!(protected, fs::read(data.path().join(KEY_FILE)).unwrap());
    }

    #[test]
    fn missing_or_corrupt_key_never_replaces_an_existing_vault() {
        let data = tempdir().unwrap();
        let vault = data.path().join("credentials.sqlite");
        let key = data.path().join(KEY_FILE);
        fs::write(&vault, b"vault").unwrap();
        assert_eq!(
            load_or_initialize(data.path()).err().unwrap().kind(),
            ErrorKind::NotFound
        );
        assert!(!key.exists());
        fs::write(&key, b"not a DPAPI blob").unwrap();
        assert!(load_or_initialize(data.path()).is_err());
        assert_eq!(fs::read(vault).unwrap(), b"vault");
        assert_eq!(fs::read(key).unwrap(), b"not a DPAPI blob");
    }

    #[test]
    fn concurrent_initializations_converge_without_leaving_temporary_files() {
        let data = tempdir().unwrap();
        let barrier = Arc::new(Barrier::new(2));
        let path = data.path().to_path_buf();
        let peer = {
            let barrier = Arc::clone(&barrier);
            std::thread::spawn(move || {
                barrier.wait();
                load_or_initialize(&path).unwrap()
            })
        };
        barrier.wait();
        let key = load_or_initialize(data.path()).unwrap();
        assert_eq!(key.as_slice(), peer.join().unwrap().as_slice());
        assert_eq!(fs::read_dir(data.path()).unwrap().count(), 1);
    }
}
