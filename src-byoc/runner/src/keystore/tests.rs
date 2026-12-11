use std::{
    collections::HashMap,
    fs,
    sync::{Arc, Mutex},
};

use zeroize::Zeroizing;

use super::{
    KeyBackendKind, KeyStore, KeyStoreError, KeyringProbeError, OsKeyringAdapter, RunnerSecretKey,
    classify_linux_platform_error,
};

#[derive(Clone, Default)]
enum MockMode {
    #[default]
    Available,
    Unavailable(String),
    Locked(String),
}

#[derive(Default)]
struct MockState {
    mode: MockMode,
    entries: HashMap<String, RunnerSecretKey>,
    touched_accounts: Vec<String>,
    call_count: usize,
}

#[derive(Clone, Default)]
struct MockKeyringAdapter {
    state: Arc<Mutex<MockState>>,
}

impl MockKeyringAdapter {
    fn available() -> Self {
        Self::default()
    }

    fn unavailable(reason: &str) -> Self {
        Self {
            state: Arc::new(Mutex::new(MockState {
                mode: MockMode::Unavailable(reason.to_owned()),
                ..MockState::default()
            })),
        }
    }

    fn locked(reason: &str) -> Self {
        Self {
            state: Arc::new(Mutex::new(MockState {
                mode: MockMode::Locked(reason.to_owned()),
                ..MockState::default()
            })),
        }
    }

    fn set_mode(&self, mode: MockMode) {
        self.state.lock().unwrap().mode = mode;
    }

    fn call_count(&self) -> usize {
        self.state.lock().unwrap().call_count
    }

    fn touched_accounts(&self) -> Vec<String> {
        self.state.lock().unwrap().touched_accounts.clone()
    }
}

impl OsKeyringAdapter for MockKeyringAdapter {
    fn load(&self, account: &str) -> Result<Option<RunnerSecretKey>, KeyringProbeError> {
        let mut state = self.state.lock().unwrap();
        state.call_count += 1;
        state.touched_accounts.push(account.to_owned());
        match &state.mode {
            MockMode::Available => Ok(state.entries.get(account).cloned()),
            MockMode::Unavailable(msg) => Err(KeyringProbeError::Unavailable(msg.clone())),
            MockMode::Locked(msg) => Err(KeyringProbeError::LockedOrFailed(msg.clone())),
        }
    }

    fn store(&self, account: &str, key: &[u8; 32]) -> Result<(), KeyringProbeError> {
        let mut state = self.state.lock().unwrap();
        state.call_count += 1;
        state.touched_accounts.push(account.to_owned());
        match &state.mode {
            MockMode::Available => {
                state
                    .entries
                    .insert(account.to_owned(), Zeroizing::new(*key));
                Ok(())
            }
            MockMode::Unavailable(msg) => Err(KeyringProbeError::Unavailable(msg.clone())),
            MockMode::Locked(msg) => Err(KeyringProbeError::LockedOrFailed(msg.clone())),
        }
    }

    fn delete(&self, account: &str) -> Result<(), KeyringProbeError> {
        let mut state = self.state.lock().unwrap();
        state.call_count += 1;
        state.touched_accounts.push(account.to_owned());
        match &state.mode {
            MockMode::Available => {
                state.entries.remove(account);
                Ok(())
            }
            MockMode::Unavailable(msg) => Err(KeyringProbeError::Unavailable(msg.clone())),
            MockMode::Locked(msg) => Err(KeyringProbeError::LockedOrFailed(msg.clone())),
        }
    }
}

fn sample_key(seed: u8) -> [u8; 32] {
    let mut key = [0u8; 32];
    for (idx, byte) in key.iter_mut().enumerate() {
        *byte = seed.wrapping_add(idx as u8);
    }
    key
}

#[test]
fn stores_and_loads_from_os_keyring_when_available() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = MockKeyringAdapter::available();
    let store = KeyStore::with_adapter(dir.path(), true, true, Box::new(adapter));
    let key = sample_key(0x11);

    assert_eq!(store.load().unwrap(), None);
    assert_eq!(store.active_backend().unwrap(), None);

    let backend = store.store(&key).unwrap();
    assert_eq!(backend, KeyBackendKind::OsKeyring);
    assert!(!dir.path().join("runner.key").exists());

    let (loaded, loaded_backend) = store.load().unwrap().expect("stored key should load");
    assert_eq!(*loaded, key);
    assert_eq!(loaded_backend, KeyBackendKind::OsKeyring);
    assert_eq!(
        store.active_backend().unwrap(),
        Some(KeyBackendKind::OsKeyring)
    );
}

#[test]
fn falls_back_to_file_0600_when_linux_secret_service_unavailable() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = MockKeyringAdapter::unavailable("no D-Bus session bus");
    let store = KeyStore::with_adapter(dir.path(), true, true, Box::new(adapter));
    let key = sample_key(0x42);

    let backend = store.store(&key).unwrap();
    assert_eq!(backend, KeyBackendKind::File0600);

    let key_path = dir.path().join("runner.key");
    assert!(key_path.exists());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(&key_path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }

    let (loaded, loaded_backend) = store.load().unwrap().expect("fallback key should load");
    assert_eq!(*loaded, key);
    assert_eq!(loaded_backend, KeyBackendKind::File0600);
    assert_eq!(
        store.active_backend().unwrap(),
        Some(KeyBackendKind::File0600)
    );
}

#[test]
fn never_silently_downgrades_when_os_keyring_is_locked() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = MockKeyringAdapter::locked("collection is locked");
    let store = KeyStore::with_adapter(dir.path(), true, true, Box::new(adapter));
    let key = sample_key(0x7a);

    let store_err = store.store(&key).unwrap_err();
    assert!(matches!(
        store_err,
        KeyStoreError::Keyring(KeyringProbeError::LockedOrFailed(_))
    ));
    assert!(!dir.path().join("runner.key").exists());

    // Even if a fallback file somehow existed on disk, a locked OS keyring must error rather than
    // silently reading or downgrading to the file backend.
    fs::write(dir.path().join("runner.key"), key).unwrap();

    let load_err = store.load().unwrap_err();
    assert!(matches!(
        load_err,
        KeyStoreError::Keyring(KeyringProbeError::LockedOrFailed(_))
    ));
    let active_err = store.active_backend().unwrap_err();
    assert!(matches!(
        active_err,
        KeyStoreError::Keyring(KeyringProbeError::LockedOrFailed(_))
    ));
}

#[test]
fn unsigned_macos_mode_uses_file_0600_directly() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = MockKeyringAdapter::locked("must never be called");
    let store = KeyStore::with_adapter(dir.path(), false, true, Box::new(adapter.clone()));
    let key = sample_key(0x99);

    assert_eq!(store.load().unwrap(), None);
    assert_eq!(store.store(&key).unwrap(), KeyBackendKind::File0600);

    let key_path = dir.path().join("runner.key");
    assert!(key_path.exists());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(&key_path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }

    let (loaded, backend) = store.load().unwrap().expect("file key should load");
    assert_eq!(*loaded, key);
    assert_eq!(backend, KeyBackendKind::File0600);

    store.delete().unwrap();
    assert!(!key_path.exists());
    assert_eq!(store.load().unwrap(), None);
    assert_eq!(adapter.call_count(), 0);
}

#[test]
fn delete_clears_key_and_is_idempotent_when_absent() {
    let dir = tempfile::tempdir().unwrap();
    let key = sample_key(0x55);

    // Keyring-backed delete + idempotency.
    let keyring_store = KeyStore::with_adapter(
        dir.path(),
        true,
        true,
        Box::new(MockKeyringAdapter::available()),
    );
    keyring_store.delete().unwrap();
    assert_eq!(
        keyring_store.store(&key).unwrap(),
        KeyBackendKind::OsKeyring
    );
    keyring_store.delete().unwrap();
    keyring_store.delete().unwrap();
    assert_eq!(keyring_store.load().unwrap(), None);

    // File-backed delete + idempotency.
    let file_store = KeyStore::with_adapter(
        dir.path(),
        true,
        true,
        Box::new(MockKeyringAdapter::unavailable("headless")),
    );
    file_store.delete().unwrap();
    assert_eq!(file_store.store(&key).unwrap(), KeyBackendKind::File0600);
    assert!(dir.path().join("runner.key").exists());
    file_store.delete().unwrap();
    assert!(!dir.path().join("runner.key").exists());
    file_store.delete().unwrap();
    assert_eq!(file_store.load().unwrap(), None);
}

#[test]
fn account_name_is_derived_from_canonical_data_dir_hash() {
    let dir_a = tempfile::tempdir().unwrap();
    let dir_b = tempfile::tempdir().unwrap();
    let shared_adapter = MockKeyringAdapter::available();

    let store_a =
        KeyStore::with_adapter(dir_a.path(), true, false, Box::new(shared_adapter.clone()));
    let store_b =
        KeyStore::with_adapter(dir_b.path(), true, false, Box::new(shared_adapter.clone()));

    let key_a = sample_key(0x01);
    let key_b = sample_key(0x80);
    store_a.store(&key_a).unwrap();
    store_b.store(&key_b).unwrap();

    let accounts = shared_adapter.touched_accounts();
    assert_eq!(accounts.len(), 2);
    assert_ne!(accounts[0], accounts[1]);
    assert!(accounts[0].starts_with("runner-key-"));
    assert_eq!(accounts[0].len(), "runner-key-".len() + 64);
    assert!(accounts[1].starts_with("runner-key-"));
    assert_eq!(accounts[1].len(), "runner-key-".len() + 64);

    // Keys stored in two distinct data dirs do not collide in the shared keyring.
    assert_eq!(*store_a.load().unwrap().unwrap().0, key_a);
    assert_eq!(*store_b.load().unwrap().unwrap().0, key_b);

    // Non-existent subdir produces the same account name before and after creation.
    let nested = dir_a.path().join("nested-home");
    let before = KeyStore::with_adapter(
        &nested,
        false,
        true,
        Box::new(MockKeyringAdapter::available()),
    );
    fs::create_dir(&nested).unwrap();
    let after = KeyStore::with_adapter(
        &nested,
        false,
        true,
        Box::new(MockKeyringAdapter::available()),
    );
    assert_eq!(before.account(), after.account());
}

#[test]
fn windows_policy_never_falls_back_to_file_when_keyring_unavailable() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = MockKeyringAdapter::unavailable("credential store unavailable");
    let store = KeyStore::with_adapter(dir.path(), true, false, Box::new(adapter));
    let key = sample_key(0x33);

    assert!(matches!(
        store.store(&key).unwrap_err(),
        KeyStoreError::Keyring(KeyringProbeError::Unavailable(_))
    ));
    assert!(!dir.path().join("runner.key").exists());

    assert!(matches!(
        store.load().unwrap_err(),
        KeyStoreError::Keyring(KeyringProbeError::Unavailable(_))
    ));
}

#[test]
fn load_reads_existing_fallback_file_when_keyring_becomes_available_but_empty() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = MockKeyringAdapter::unavailable("headless ssh session");
    let store = KeyStore::with_adapter(dir.path(), true, true, Box::new(adapter.clone()));
    let key = sample_key(0x27);

    assert_eq!(store.store(&key).unwrap(), KeyBackendKind::File0600);

    // Later session has Secret Service running, with no entry stored there yet.
    adapter.set_mode(MockMode::Available);
    let (loaded, backend) = store
        .load()
        .unwrap()
        .expect("existing file key should load");
    assert_eq!(*loaded, key);
    assert_eq!(backend, KeyBackendKind::File0600);
}

#[test]
fn rejects_key_file_with_invalid_length() {
    let dir = tempfile::tempdir().unwrap();
    let store = KeyStore::with_adapter(
        dir.path(),
        false,
        true,
        Box::new(MockKeyringAdapter::available()),
    );

    fs::write(dir.path().join("runner.key"), [0u8; 31]).unwrap();
    assert!(matches!(
        store.load().unwrap_err(),
        KeyStoreError::InvalidKeyFile { .. }
    ));

    fs::write(dir.path().join("runner.key"), [0u8; 33]).unwrap();
    assert!(matches!(
        store.load().unwrap_err(),
        KeyStoreError::InvalidKeyFile { .. }
    ));
}

#[cfg(unix)]
#[test]
fn rejects_symlink_runner_key_file() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("real.key");
    fs::write(&target, sample_key(0xaa)).unwrap();
    std::os::unix::fs::symlink(&target, dir.path().join("runner.key")).unwrap();

    let store = KeyStore::with_adapter(
        dir.path(),
        false,
        true,
        Box::new(MockKeyringAdapter::available()),
    );
    assert!(store.load().is_err());
}

#[test]
fn key_backend_kind_serializes_with_kebab_case_names() {
    assert_eq!(
        serde_json::to_string(&KeyBackendKind::OsKeyring).unwrap(),
        "\"os-keyring\""
    );
    assert_eq!(
        serde_json::to_string(&KeyBackendKind::File0600).unwrap(),
        "\"file-0600\""
    );
}

#[test]
fn linux_platform_error_classification_separates_unavailable_from_locked() {
    assert!(matches!(
        classify_linux_platform_error("no secret service provider or dbus session found"),
        KeyringProbeError::Unavailable(_)
    ));
    assert!(matches!(
        classify_linux_platform_error(
            "zbus error: org.freedesktop.DBus.Error.ServiceUnknown: org.freedesktop.secrets"
        ),
        KeyringProbeError::Unavailable(_)
    ));
    assert!(matches!(
        classify_linux_platform_error("zbus error: I/O error: No such file or directory"),
        KeyringProbeError::Unavailable(_)
    ));
    assert!(matches!(
        classify_linux_platform_error("SS error: connection closed before prompt completed"),
        KeyringProbeError::LockedOrFailed(_)
    ));
    assert!(matches!(
        classify_linux_platform_error("Crypto error: decryption failed"),
        KeyringProbeError::LockedOrFailed(_)
    ));
    assert!(matches!(
        classify_linux_platform_error(
            "zbus error: org.freedesktop.DBus.Error.AccessDenied: Rejected send message to org.freedesktop.secrets"
        ),
        KeyringProbeError::LockedOrFailed(_)
    ));
    assert!(matches!(
        classify_linux_platform_error(
            "zbus error: org.freedesktop.Secret.Error.IsLocked: object /org/freedesktop/secrets/collection/login is locked"
        ),
        KeyringProbeError::LockedOrFailed(_)
    ));
}

#[test]
fn store_refuses_file_0600_fallback_while_os_keyring_marker_remains() {
    let dir = tempfile::tempdir().unwrap();
    let available = MockKeyringAdapter::available();
    let store_online = KeyStore::with_adapter(dir.path(), true, true, Box::new(available.clone()));
    let old_key = sample_key(0xaa);
    assert_eq!(
        store_online.store(&old_key).unwrap(),
        KeyBackendKind::OsKeyring
    );

    // Secret Service becomes unavailable; attempting to store a new key must fail rather than
    // silently overwriting `keystore.json` with `file-0600` and orphaning `old_key` in the keyring.
    let store_offline = KeyStore::with_adapter(
        dir.path(),
        true,
        true,
        Box::new(MockKeyringAdapter::unavailable(
            "secret service unavailable",
        )),
    );
    let new_key = sample_key(0xbb);
    assert!(matches!(
        store_offline.store(&new_key),
        Err(KeyStoreError::Keyring(KeyringProbeError::Unavailable(_)))
    ));
    assert!(!dir.path().join("runner.key").exists());

    // Once Secret Service returns and the old key is deleted, headless fallback is allowed again.
    store_online.delete().unwrap();
    assert_eq!(
        store_offline.store(&new_key).unwrap(),
        KeyBackendKind::File0600
    );
}

#[test]
fn delete_fails_when_keyring_backed_key_cannot_be_deleted_because_secret_service_unavailable() {
    let dir = tempfile::tempdir().unwrap();
    let available = MockKeyringAdapter::available();
    let store_online = KeyStore::with_adapter(dir.path(), true, true, Box::new(available.clone()));
    let old_key = sample_key(0xaa);
    assert_eq!(
        store_online.store(&old_key).unwrap(),
        KeyBackendKind::OsKeyring
    );

    // Secret Service disappears (e.g. headless SSH session): delete MUST fail rather than
    // reporting success while leaving `old_key` behind in the keyring.
    let store_offline = KeyStore::with_adapter(
        dir.path(),
        true,
        true,
        Box::new(MockKeyringAdapter::unavailable(
            "secret service unavailable",
        )),
    );
    assert!(matches!(
        store_offline.delete(),
        Err(KeyStoreError::Keyring(KeyringProbeError::Unavailable(_)))
    ));
    // And loading while offline also refuses to silently treat the runner as unpaired.
    assert!(matches!(
        store_offline.load(),
        Err(KeyStoreError::Keyring(KeyringProbeError::Unavailable(_)))
    ));
    // Once Secret Service returns, deletion succeeds and removes metadata.
    store_online.delete().unwrap();
    assert!(store_online.load().unwrap().is_none());
}

#[test]
fn load_respects_persisted_file_0600_backend_even_when_stale_keyring_reappears() {
    let dir = tempfile::tempdir().unwrap();
    let keyring = MockKeyringAdapter::available();
    let store_online = KeyStore::with_adapter(dir.path(), true, true, Box::new(keyring.clone()));
    let stale_key = sample_key(0x11);
    keyring.store(store_online.account(), &stale_key).unwrap();

    // Headless session stores a new key via file-0600 fallback.
    let store_headless = KeyStore::with_adapter(
        dir.path(),
        true,
        true,
        Box::new(MockKeyringAdapter::unavailable(
            "secret service unavailable",
        )),
    );
    let new_key = sample_key(0x22);
    assert_eq!(
        store_headless.store(&new_key).unwrap(),
        KeyBackendKind::File0600
    );

    // When Secret Service later becomes available with the older stale entry still present,
    // `load()` must still honor the persisted `file-0600` backend and return `new_key`.
    let (loaded, backend) = store_online.load().unwrap().unwrap();
    assert_eq!(backend, KeyBackendKind::File0600);
    assert_eq!(*loaded, new_key);
}

#[test]
fn debug_output_never_contains_secret_key_material() {
    let dir = tempfile::tempdir().unwrap();
    let store = KeyStore::with_adapter(
        dir.path(),
        false,
        true,
        Box::new(MockKeyringAdapter::available()),
    );
    let key = sample_key(0xde);
    store.store(&key).unwrap();

    let hex_key = hex::encode(key);
    let debug = format!("{store:?}");
    assert!(!debug.contains(&hex_key));
}
