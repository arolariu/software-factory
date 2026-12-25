use std::{
    fs::{self, OpenOptions, TryLockError},
    io::ErrorKind,
    path::Path,
    sync::{Arc, Barrier},
};

use tempfile::tempdir;

use super::{
    VaultKey, delete_if_present_with,
    key_store::{InMemoryKeyStore, KeyIdentity, KeyStore},
    load_or_initialize_with,
};

fn unexpected_preflight() -> std::io::Result<()> {
    panic!("fresh installations and existing keys do not need a preflight")
}

#[cfg(any(unix, windows))]
fn symlink_file(target: &Path, link: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link)
    }

    #[cfg(windows)]
    {
        std::os::windows::fs::symlink_file(target, link)
    }
}

struct LockObservingStore;

impl LockObservingStore {
    fn assert_lock_is_held(identity: &KeyIdentity) {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .open(identity.data_dir().join("desktop-vault-key.lock"))
            .unwrap();
        match file.try_lock() {
            Err(TryLockError::WouldBlock) => {}
            Ok(()) => {
                panic!("secure-store access occurred without holding the vault-key file lock")
            }
            Err(TryLockError::Error(error)) => {
                panic!("could not probe the vault-key file lock: {error}")
            }
        }
    }
}

impl KeyStore for LockObservingStore {
    fn load(&self, identity: &KeyIdentity) -> std::io::Result<Option<VaultKey>> {
        Self::assert_lock_is_held(identity);
        Ok(None)
    }

    fn create_if_absent(
        &self,
        identity: &KeyIdentity,
        key: &VaultKey,
    ) -> std::io::Result<VaultKey> {
        Self::assert_lock_is_held(identity);
        Ok(key.clone())
    }

    fn delete(&self, identity: &KeyIdentity) -> std::io::Result<()> {
        Self::assert_lock_is_held(identity);
        Ok(())
    }
}

#[test]
fn creates_reopens_and_deletes_one_key() {
    let data = tempdir().unwrap();
    let store = InMemoryKeyStore::default();

    let first = load_or_initialize_with(&store, data.path(), unexpected_preflight).unwrap();
    let reopened_store = store.clone();
    drop(store);
    let reopened =
        load_or_initialize_with(&reopened_store, data.path(), unexpected_preflight).unwrap();

    assert_eq!(first.as_slice(), reopened.as_slice());
    assert_eq!(reopened_store.entry_count(), 1);

    delete_if_present_with(&reopened_store, data.path()).unwrap();
    assert_eq!(reopened_store.entry_count(), 0);
    delete_if_present_with(&reopened_store, data.path()).unwrap();
}

#[test]
fn secure_store_access_holds_the_cross_process_lock() {
    let data = tempdir().unwrap();

    load_or_initialize_with(&LockObservingStore, data.path(), unexpected_preflight).unwrap();

    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .open(data.path().join("desktop-vault-key.lock"))
        .unwrap();
    file.try_lock()
        .expect("the vault-key file lock must be released after publication");
}

#[cfg(any(unix, windows))]
#[test]
fn symlinked_publication_lock_is_rejected() {
    let data = tempdir().unwrap();
    let outside = tempdir().unwrap();
    let target = outside.path().join("outside.lock");
    fs::write(&target, b"outside").unwrap();
    symlink_file(&target, &data.path().join("desktop-vault-key.lock")).unwrap();
    let store = InMemoryKeyStore::default();

    let Err(error) = load_or_initialize_with(&store, data.path(), unexpected_preflight) else {
        panic!("a symlinked vault-key lock must not be opened");
    };

    assert_eq!(error.kind(), ErrorKind::InvalidData);
    assert_eq!(store.entry_count(), 0);
    assert_eq!(fs::read(target).unwrap(), b"outside");
}

#[test]
fn existing_vault_missing_key_fails_closed() {
    let data = tempdir().unwrap();
    let vault = data.path().join("credentials.sqlite");
    fs::write(&vault, b"existing vault").unwrap();
    let store = InMemoryKeyStore::default();

    let error = load_or_initialize_with(&store, data.path(), unexpected_preflight).unwrap_err();

    assert_eq!(error.kind(), ErrorKind::NotFound);
    assert_eq!(store.entry_count(), 0);
    assert_eq!(fs::read(vault).unwrap(), b"existing vault");
}

#[test]
fn an_application_database_alone_does_not_authorize_key_creation() {
    let data = tempdir().unwrap();
    let store = InMemoryKeyStore::default();
    fs::write(data.path().join("factory.sqlite"), b"application").unwrap();

    let result = load_or_initialize_with(&store, data.path(), || {
        Err(std::io::Error::other("Credential cleanup failed."))
    });
    assert_eq!(store.entry_count(), 0);
    assert!(result.is_err());

    let first = load_or_initialize_with(&store, data.path(), || Ok(())).unwrap();
    let reopened = load_or_initialize_with(&store, data.path(), unexpected_preflight).unwrap();
    assert!(first.as_slice() == reopened.as_slice());
    assert_eq!(store.entry_count(), 1);
}

#[test]
fn a_vault_restored_during_preflight_prevents_publication() {
    let data = tempdir().unwrap();
    let store = InMemoryKeyStore::default();
    fs::write(data.path().join("factory.sqlite"), b"application").unwrap();
    let result = load_or_initialize_with(&store, data.path(), || {
        fs::write(data.path().join("credentials.sqlite"), b"restored")
    });
    assert_eq!(store.entry_count(), 0);
    assert!(result.is_err());
}

#[test]
fn invalid_key_length_fails_without_mutation() {
    let data = tempdir().unwrap();
    let vault = data.path().join("credentials.sqlite");
    fs::write(&vault, b"existing vault").unwrap();
    let identity = KeyIdentity::from_data_dir(data.path()).unwrap();
    let store = InMemoryKeyStore::default();
    store.seed_raw(&identity, b"too short");

    let error = load_or_initialize_with(&store, data.path(), unexpected_preflight).unwrap_err();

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
                load_or_initialize_with(&*store, &path, unexpected_preflight).unwrap()
            })
        })
        .collect();

    let keys: Vec<_> = peers.into_iter().map(|peer| peer.join().unwrap()).collect();
    assert!(keys.iter().all(|key| key.as_slice() == keys[0].as_slice()));
    assert_eq!(store.entry_count(), 1);
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
mod unix {
    use super::*;
    use crate::unix::{Entry, KeyringError, UnixKeyStore, entry_for_test};

    struct CredentialCleanup {
        entry: Option<Entry>,
    }

    impl CredentialCleanup {
        fn new(entry: Entry) -> Self {
            Self { entry: Some(entry) }
        }

        fn delete(&mut self) -> Result<(), KeyringError> {
            if let Some(entry) = &self.entry {
                entry.delete_credential()?;
            }
            self.entry = None;
            Ok(())
        }
    }

    impl Drop for CredentialCleanup {
        fn drop(&mut self) {
            if let Some(entry) = &self.entry {
                let _ = entry.delete_credential();
            }
        }
    }

    /// The owner unlocks it, or starts one, and tries again without starting the app again.
    #[cfg(target_os = "linux")]
    fn finds_a_keyring_that_comes_later(identity: &KeyIdentity) {
        const BUS: &str = "DBUS_SESSION_BUS_ADDRESS";
        let bus = std::env::var_os(BUS).unwrap();
        // SAFETY: This is the only test that runs with `--ignored`, and nothing else reads it meanwhile.
        unsafe { std::env::set_var(BUS, "unix:path=/no/such/bus") };
        assert!(UnixKeyStore.load(identity).is_err());
        // SAFETY: As above.
        unsafe { std::env::set_var(BUS, bus) };
        assert!(UnixKeyStore.load(identity).unwrap().is_none());
    }

    #[test]
    #[ignore = "requires an isolated native Secret Service or Keychain session"]
    fn native_keyring_creates_reloads_and_cleans_up() {
        let data = tempdir().unwrap();
        let identity = KeyIdentity::from_data_dir(data.path()).unwrap();
        #[cfg(target_os = "linux")]
        finds_a_keyring_that_comes_later(&identity);
        let entry = entry_for_test(&identity).unwrap();
        let mut cleanup = CredentialCleanup::new(entry);

        let created =
            load_or_initialize_with(&UnixKeyStore, data.path(), unexpected_preflight).unwrap();
        fs::write(data.path().join("credentials.sqlite"), b"vault").unwrap();
        let reloaded =
            load_or_initialize_with(&UnixKeyStore, data.path(), unexpected_preflight).unwrap();

        assert_eq!(created.as_slice(), reloaded.as_slice());
        cleanup.delete().unwrap();
        assert!(matches!(
            entry_for_test(&identity).unwrap().get_secret(),
            Err(KeyringError::NoEntry)
        ));
    }
}

#[cfg(windows)]
mod windows {
    use super::*;
    use crate::load_or_initialize;

    const KEY_FILE: &str = "desktop-vault.key.dpapi";

    #[test]
    fn persists_a_protected_key_across_restart() {
        let data = tempdir().unwrap();
        let first = load_or_initialize(data.path(), unexpected_preflight).unwrap();
        let protected = fs::read(data.path().join(KEY_FILE)).unwrap();
        assert!(
            !protected
                .windows(first.len())
                .any(|window| window == first.as_slice())
        );
        fs::write(data.path().join("credentials.sqlite"), b"vault").unwrap();
        let restarted = load_or_initialize(data.path(), unexpected_preflight).unwrap();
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
            load_or_initialize(data.path(), unexpected_preflight)
                .err()
                .unwrap()
                .kind(),
            ErrorKind::NotFound
        );
        assert!(!key.exists());
        fs::write(&key, b"not a DPAPI blob").unwrap();
        assert!(load_or_initialize(data.path(), unexpected_preflight).is_err());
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
                load_or_initialize(&path, unexpected_preflight).unwrap()
            })
        };
        barrier.wait();
        let key = load_or_initialize(data.path(), unexpected_preflight).unwrap();
        assert_eq!(key.as_slice(), peer.join().unwrap().as_slice());
        let mut files: Vec<_> = fs::read_dir(data.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        files.sort();
        assert_eq!(
            files,
            [
                std::ffi::OsString::from("desktop-vault-key.lock"),
                std::ffi::OsString::from(KEY_FILE),
            ]
        );
    }
}
