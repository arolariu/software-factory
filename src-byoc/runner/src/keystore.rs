//! Cross-platform runner Ed25519 key storage (`os-keyring` and `file-0600` policy).
//!
//! Platform defaults:
//! - Windows: Windows Credential Manager (`use_os_keyring = true`, `allow_file_fallback = false`).
//! - macOS (unsigned builds): `<data>/runner.key` mode `0600` (`use_os_keyring = false`,
//!   `allow_file_fallback = true`).
//! - Linux: Secret Service when available, falling back to `<data>/runner.key` mode `0600` only
//!   when Secret Service is unavailable on headless hosts (`use_os_keyring = true`,
//!   `allow_file_fallback = true`). Locked or failing keyrings always error rather than silently
//!   downgrading.

use std::{
    ffi::OsString,
    fmt, fs,
    io::{self, Read},
    path::{Component, Path, PathBuf},
    sync::Arc,
};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;
use zeroize::Zeroizing;

use crate::atomic;

#[cfg(any(windows, target_os = "linux"))]
const SERVICE_NAME: &str = "software-factory-runner";
const ACCOUNT_PREFIX: &str = "runner-key-";
const KEY_FILE_NAME: &str = "runner.key";
const METADATA_FILE_NAME: &str = "keystore.json";
const KEY_LEN: usize = 32;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct KeyStoreMetadata {
    backend: KeyBackendKind,
}

/// A 32-byte runner Ed25519 secret key that is zeroized on drop.
pub type RunnerSecretKey = Zeroizing<[u8; KEY_LEN]>;

/// Which storage backend holds the runner's secret key.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum KeyBackendKind {
    OsKeyring,
    #[serde(rename = "file-0600")]
    File0600,
}

impl KeyBackendKind {
    /// Wire and display label for this backend (`"os-keyring"` or `"file-0600"`).
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::OsKeyring => "os-keyring",
            Self::File0600 => "file-0600",
        }
    }
}

impl fmt::Display for KeyBackendKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Errors returned by an [`OsKeyringAdapter`].
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum KeyringProbeError {
    /// The OS keyring service is absent or unreachable (for example, headless Linux without D-Bus
    /// Secret Service). Eligible for `file-0600` fallback only when the policy allows it.
    #[error("OS keyring is unavailable: {0}")]
    Unavailable(String),
    /// The OS keyring exists but is locked, denied access, or failed an operation. Never falls
    /// back silently to a file.
    #[error("OS keyring is locked or failed: {0}")]
    LockedOrFailed(String),
}

/// Errors returned by [`KeyStore`] operations.
#[derive(Debug, Error)]
pub enum KeyStoreError {
    #[error("OS keyring error: {0}")]
    Keyring(#[from] KeyringProbeError),
    #[error("could not read runner key file {}: {source}", .path.display())]
    ReadFile { path: PathBuf, source: io::Error },
    #[error("could not write runner key file {}: {source}", .path.display())]
    WriteFile { path: PathBuf, source: io::Error },
    #[error("could not delete runner key file {}: {source}", .path.display())]
    DeleteFile { path: PathBuf, source: io::Error },
    #[error("runner key file {} is invalid: {reason}", .path.display())]
    InvalidKeyFile { path: PathBuf, reason: String },
}

/// Abstraction over the platform credential store for unit testing and OS integration.
pub trait OsKeyringAdapter: Send + Sync {
    fn load(&self, account: &str) -> Result<Option<RunnerSecretKey>, KeyringProbeError>;
    fn store(&self, account: &str, key: &[u8; KEY_LEN]) -> Result<(), KeyringProbeError>;
    fn delete(&self, account: &str) -> Result<(), KeyringProbeError>;
}

/// Stores and retrieves the runner's 32-byte Ed25519 secret key according to platform policy.
#[derive(Clone)]
pub struct KeyStore {
    data_dir: PathBuf,
    account: String,
    use_os_keyring: bool,
    allow_file_fallback: bool,
    adapter: Arc<dyn OsKeyringAdapter>,
}

impl fmt::Debug for KeyStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("KeyStore")
            .field("data_dir", &self.data_dir)
            .field("account", &self.account)
            .field("use_os_keyring", &self.use_os_keyring)
            .field("allow_file_fallback", &self.allow_file_fallback)
            .finish_non_exhaustive()
    }
}

impl KeyStore {
    /// Creates a [`KeyStore`] configured with the platform's default key-storage policy.
    pub fn system(data_dir: &Path) -> Self {
        #[cfg(windows)]
        {
            Self::with_adapter(data_dir, true, false, Box::new(SystemKeyringAdapter))
        }
        #[cfg(target_os = "macos")]
        {
            Self::with_adapter(data_dir, false, true, Box::new(DisabledKeyringAdapter))
        }
        #[cfg(target_os = "linux")]
        {
            Self::with_adapter(data_dir, true, true, Box::new(SystemKeyringAdapter))
        }
        #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
        {
            Self::with_adapter(data_dir, false, true, Box::new(DisabledKeyringAdapter))
        }
    }

    /// Creates a [`KeyStore`] with explicit policy flags and a custom [`OsKeyringAdapter`].
    pub fn with_adapter(
        data_dir: &Path,
        use_os_keyring: bool,
        allow_file_fallback: bool,
        adapter: Box<dyn OsKeyringAdapter>,
    ) -> Self {
        Self {
            data_dir: data_dir.to_path_buf(),
            account: account_name_for_dir(data_dir),
            use_os_keyring,
            allow_file_fallback,
            adapter: Arc::from(adapter),
        }
    }

    /// Account identifier scoped to the canonical data directory hash.
    pub fn account(&self) -> &str {
        &self.account
    }

    /// Loads the stored runner key and reports which backend held it, or `Ok(None)` when unpaired.
    ///
    /// Honors any persisted backend selection in `keystore.json` so a headless `file-0600` key is
    /// never shadowed by a stale keyring entry if Secret Service becomes available later, and an
    /// `os-keyring` key never silently falls back to a file if the keyring becomes unavailable.
    pub fn load(&self) -> Result<Option<(RunnerSecretKey, KeyBackendKind)>, KeyStoreError> {
        if let Some(recorded) = read_metadata(&self.metadata_file_path())? {
            return match recorded.backend {
                KeyBackendKind::File0600 => {
                    if !self.allow_file_fallback {
                        return Err(KeyStoreError::Keyring(KeyringProbeError::Unavailable(
                            "recorded file-0600 backend is not permitted by policy".to_owned(),
                        )));
                    }
                    Ok(read_key_file(&self.key_file_path())?
                        .map(|key| (key, KeyBackendKind::File0600)))
                }
                KeyBackendKind::OsKeyring => {
                    if !self.use_os_keyring {
                        return Err(KeyStoreError::Keyring(KeyringProbeError::Unavailable(
                            "recorded os-keyring backend is not enabled".to_owned(),
                        )));
                    }
                    self.adapter
                        .load(&self.account)
                        .map(|opt| opt.map(|key| (key, KeyBackendKind::OsKeyring)))
                        .map_err(KeyStoreError::Keyring)
                }
            };
        }

        if self.use_os_keyring {
            match self.adapter.load(&self.account) {
                Ok(Some(key)) => return Ok(Some((key, KeyBackendKind::OsKeyring))),
                Ok(None) => {
                    if !self.allow_file_fallback {
                        return Ok(None);
                    }
                }
                Err(KeyringProbeError::Unavailable(_)) if self.allow_file_fallback => {}
                Err(err) => return Err(KeyStoreError::Keyring(err)),
            }
        } else if !self.allow_file_fallback {
            return Err(KeyStoreError::Keyring(KeyringProbeError::Unavailable(
                "no key storage backend is enabled".to_owned(),
            )));
        }

        let path = self.key_file_path();
        Ok(read_key_file(&path)?.map(|key| (key, KeyBackendKind::File0600)))
    }

    /// Stores `key` using the highest-priority permitted backend, persists the selected backend in
    /// `keystore.json`, and returns which backend took it.
    ///
    /// Refuses falling back to `file-0600` while `keystore.json` still records an `os-keyring`
    /// key so an earlier authorized OS-keyring key can never be orphaned and untracked.
    pub fn store(&self, key: &[u8; KEY_LEN]) -> Result<KeyBackendKind, KeyStoreError> {
        let recorded = read_metadata(&self.metadata_file_path())?.map(|meta| meta.backend);
        if self.use_os_keyring {
            match self.adapter.store(&self.account, key) {
                Ok(()) => {
                    if self.allow_file_fallback {
                        remove_key_file_if_exists(&self.key_file_path())?;
                    }
                    write_metadata(
                        &self.metadata_file_path(),
                        KeyStoreMetadata {
                            backend: KeyBackendKind::OsKeyring,
                        },
                    )?;
                    return Ok(KeyBackendKind::OsKeyring);
                }
                Err(KeyringProbeError::Unavailable(reason))
                    if recorded == Some(KeyBackendKind::OsKeyring) =>
                {
                    return Err(KeyStoreError::Keyring(KeyringProbeError::Unavailable(
                        format!(
                            "an existing os-keyring key is still recorded and must be deleted before falling back to file-0600 ({reason})"
                        ),
                    )));
                }
                Err(KeyringProbeError::Unavailable(_)) if self.allow_file_fallback => {}
                Err(err) => return Err(KeyStoreError::Keyring(err)),
            }
        } else if recorded == Some(KeyBackendKind::OsKeyring) {
            return Err(KeyStoreError::Keyring(KeyringProbeError::Unavailable(
                "an existing os-keyring key is still recorded and must be deleted first".to_owned(),
            )));
        } else if !self.allow_file_fallback {
            return Err(KeyStoreError::Keyring(KeyringProbeError::Unavailable(
                "no key storage backend is enabled".to_owned(),
            )));
        }

        let path = self.key_file_path();
        atomic::write_private_atomic(&path, key)
            .map_err(|source| KeyStoreError::WriteFile { path, source })?;
        write_metadata(
            &self.metadata_file_path(),
            KeyStoreMetadata {
                backend: KeyBackendKind::File0600,
            },
        )?;
        Ok(KeyBackendKind::File0600)
    }

    /// Deletes any stored runner key. Succeeds idempotently when no key exists.
    ///
    /// When `keystore.json` records `os-keyring`, deletion requires the OS keyring to actually
    /// delete the stored key (returning an error rather than reporting cleanup complete if Secret
    /// Service is currently unavailable).
    pub fn delete(&self) -> Result<(), KeyStoreError> {
        let recorded = read_metadata(&self.metadata_file_path())
            .ok()
            .flatten()
            .map(|meta| meta.backend);

        match recorded {
            Some(KeyBackendKind::OsKeyring) => {
                if !self.use_os_keyring {
                    return Err(KeyStoreError::Keyring(KeyringProbeError::Unavailable(
                        "cannot delete os-keyring key while OS keyring backend is disabled"
                            .to_owned(),
                    )));
                }
                self.adapter.delete(&self.account)?;
                if self.allow_file_fallback {
                    remove_key_file_if_exists(&self.key_file_path())?;
                }
                remove_key_file_if_exists(&self.metadata_file_path())?;
                return Ok(());
            }
            Some(KeyBackendKind::File0600) if self.allow_file_fallback => {
                remove_key_file_if_exists(&self.key_file_path())?;
                remove_key_file_if_exists(&self.metadata_file_path())?;
                return Ok(());
            }
            Some(KeyBackendKind::File0600) | None => {}
        }

        if self.use_os_keyring {
            match self.adapter.delete(&self.account) {
                Ok(()) => {}
                Err(KeyringProbeError::Unavailable(_)) if self.allow_file_fallback => {}
                Err(err) => return Err(KeyStoreError::Keyring(err)),
            }
        } else if !self.allow_file_fallback {
            return Err(KeyStoreError::Keyring(KeyringProbeError::Unavailable(
                "no key storage backend is enabled".to_owned(),
            )));
        }

        if self.allow_file_fallback {
            remove_key_file_if_exists(&self.key_file_path())?;
        }
        remove_key_file_if_exists(&self.metadata_file_path())?;
        Ok(())
    }

    /// Reports which backend currently holds a runner key, or `Ok(None)` when absent.
    pub fn active_backend(&self) -> Result<Option<KeyBackendKind>, KeyStoreError> {
        self.load().map(|loaded| loaded.map(|(_, backend)| backend))
    }

    fn key_file_path(&self) -> PathBuf {
        self.data_dir.join(KEY_FILE_NAME)
    }

    fn metadata_file_path(&self) -> PathBuf {
        self.data_dir.join(METADATA_FILE_NAME)
    }
}

fn read_metadata(path: &Path) -> Result<Option<KeyStoreMetadata>, KeyStoreError> {
    let text = match fs::read_to_string(path) {
        Ok(text) => text,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(source) => {
            return Err(KeyStoreError::ReadFile {
                path: path.to_path_buf(),
                source,
            });
        }
    };
    let meta: KeyStoreMetadata =
        serde_json::from_str(&text).map_err(|err| KeyStoreError::InvalidKeyFile {
            path: path.to_path_buf(),
            reason: err.to_string(),
        })?;
    Ok(Some(meta))
}

fn write_metadata(path: &Path, meta: KeyStoreMetadata) -> Result<(), KeyStoreError> {
    let mut bytes =
        serde_json::to_vec_pretty(&meta).map_err(|err| KeyStoreError::InvalidKeyFile {
            path: path.to_path_buf(),
            reason: err.to_string(),
        })?;
    bytes.push(b'\n');
    atomic::write_atomic(path, &bytes).map_err(|source| KeyStoreError::WriteFile {
        path: path.to_path_buf(),
        source,
    })
}

fn account_name_for_dir(data_dir: &Path) -> String {
    let canonical = canonicalize_best_effort(data_dir);
    let digest = Sha256::digest(canonical.as_os_str().as_encoded_bytes());
    format!("{ACCOUNT_PREFIX}{}", hex::encode(digest))
}

fn canonicalize_best_effort(path: &Path) -> PathBuf {
    if let Ok(canonical) = fs::canonicalize(path) {
        return canonical;
    }

    let mut pending: Vec<OsString> = Vec::new();
    let mut current = path;
    while let Some(parent) = current.parent() {
        if let Some(name) = current.file_name() {
            pending.push(name.to_os_string());
        }
        if let Ok(mut canonical_parent) = fs::canonicalize(parent) {
            for component in pending.into_iter().rev() {
                canonical_parent.push(component);
            }
            return canonical_parent;
        }
        current = parent;
    }

    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            other => normalized.push(other.as_os_str()),
        }
    }
    normalized
}

fn read_key_file(path: &Path) -> Result<Option<RunnerSecretKey>, KeyStoreError> {
    let Some(file) = open_key_file(path).map_err(|source| KeyStoreError::ReadFile {
        path: path.to_path_buf(),
        source,
    })?
    else {
        return Ok(None);
    };

    let metadata = file.metadata().map_err(|source| KeyStoreError::ReadFile {
        path: path.to_path_buf(),
        source,
    })?;
    if !metadata.is_file() {
        return Err(KeyStoreError::InvalidKeyFile {
            path: path.to_path_buf(),
            reason: "key path is not a regular file".to_owned(),
        });
    }

    let mut buf = Zeroizing::new(Vec::with_capacity(KEY_LEN + 1));
    file.take((KEY_LEN + 1) as u64)
        .read_to_end(&mut buf)
        .map_err(|source| KeyStoreError::ReadFile {
            path: path.to_path_buf(),
            source,
        })?;

    if buf.len() != KEY_LEN {
        let reason = if buf.len() > KEY_LEN {
            format!("expected {KEY_LEN} bytes, found more than {KEY_LEN}")
        } else {
            format!("expected {KEY_LEN} bytes, found {}", buf.len())
        };
        return Err(KeyStoreError::InvalidKeyFile {
            path: path.to_path_buf(),
            reason,
        });
    }

    let mut key = Zeroizing::new([0u8; KEY_LEN]);
    key.copy_from_slice(&buf);
    Ok(Some(key))
}

#[cfg(unix)]
fn open_key_file(path: &Path) -> io::Result<Option<fs::File>> {
    use rustix::fs::{Mode, OFlags, open};

    match open(
        path,
        OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    ) {
        Ok(fd) => Ok(Some(fs::File::from(fd))),
        Err(errno) => {
            let err = io::Error::from(errno);
            if err.kind() == io::ErrorKind::NotFound {
                Ok(None)
            } else {
                Err(err)
            }
        }
    }
}

#[cfg(not(unix))]
fn open_key_file(path: &Path) -> io::Result<Option<fs::File>> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "runner key path must not be a symlink",
            ));
        }
        Ok(_) => {}
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err),
    }

    match fs::File::open(path) {
        Ok(file) => Ok(Some(file)),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

fn remove_key_file_if_exists(path: &Path) -> Result<(), KeyStoreError> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(source) => Err(KeyStoreError::DeleteFile {
            path: path.to_path_buf(),
            source,
        }),
    }
}

#[cfg(any(windows, target_os = "linux"))]
struct SystemKeyringAdapter;

#[cfg(any(windows, target_os = "linux"))]
impl OsKeyringAdapter for SystemKeyringAdapter {
    fn load(&self, account: &str) -> Result<Option<RunnerSecretKey>, KeyringProbeError> {
        let entry = keyring::Entry::new(SERVICE_NAME, account).map_err(map_keyring_error)?;
        let encoded = match entry.get_password() {
            Ok(secret) => Zeroizing::new(secret),
            Err(keyring::Error::NoEntry) => return Ok(None),
            Err(err) => return Err(map_keyring_error(err)),
        };

        let decoded = Zeroizing::new(hex::decode(encoded.as_str()).map_err(|_| {
            KeyringProbeError::LockedOrFailed(
                "stored runner key in OS keyring is not valid hex".to_owned(),
            )
        })?);
        if decoded.len() != KEY_LEN {
            return Err(KeyringProbeError::LockedOrFailed(format!(
                "stored runner key in OS keyring has invalid length (expected {KEY_LEN} bytes)"
            )));
        }

        let mut key = Zeroizing::new([0u8; KEY_LEN]);
        key.copy_from_slice(&decoded);
        Ok(Some(key))
    }

    fn store(&self, account: &str, key: &[u8; KEY_LEN]) -> Result<(), KeyringProbeError> {
        let entry = keyring::Entry::new(SERVICE_NAME, account).map_err(map_keyring_error)?;
        let encoded = Zeroizing::new(hex::encode(key));
        entry
            .set_password(encoded.as_str())
            .map_err(map_keyring_error)
    }

    fn delete(&self, account: &str) -> Result<(), KeyringProbeError> {
        let entry = keyring::Entry::new(SERVICE_NAME, account).map_err(map_keyring_error)?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(err) => Err(map_keyring_error(err)),
        }
    }
}

#[cfg(any(windows, target_os = "linux"))]
fn map_keyring_error(error: keyring::Error) -> KeyringProbeError {
    match error {
        keyring::Error::NoDefaultStore => {
            let reason = match keyring::Entry::store_status() {
                Ok(()) => "OS keyring store is not initialized".to_owned(),
                Err(init_err) => sanitize_keyring_error(init_err),
            };
            KeyringProbeError::Unavailable(reason)
        }
        keyring::Error::NotSupportedByStore(reason) => KeyringProbeError::Unavailable(reason),
        keyring::Error::NoStorageAccess(err) => KeyringProbeError::LockedOrFailed(err.to_string()),
        keyring::Error::PlatformFailure(err) => {
            let message = err.to_string();
            #[cfg(target_os = "linux")]
            {
                classify_linux_platform_error(&message)
            }
            #[cfg(not(target_os = "linux"))]
            {
                KeyringProbeError::LockedOrFailed(message)
            }
        }
        other => KeyringProbeError::LockedOrFailed(sanitize_keyring_error(&other)),
    }
}

#[cfg(any(windows, target_os = "linux"))]
fn sanitize_keyring_error(error: &keyring::Error) -> String {
    match error {
        keyring::Error::BadEncoding(_) => "stored credential is not valid UTF-8".to_owned(),
        keyring::Error::BadDataFormat(_, _) => "stored credential data is malformed".to_owned(),
        keyring::Error::Ambiguous(_) => {
            "multiple matching credentials exist in the OS keyring".to_owned()
        }
        other => other.to_string(),
    }
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn classify_linux_platform_error(message: &str) -> KeyringProbeError {
    let lower = message.to_ascii_lowercase();
    let is_unavailable = lower.contains("no secret service provider")
        || lower.contains("dbus_session_bus_address")
        || lower.contains("serviceunknown")
        || lower.contains("namehasnoowner")
        || lower.contains("spawn.execfailed")
        || lower.contains("unable to autolaunch")
        || lower.contains("cannot launch daemon")
        || lower.contains("session bus")
        || (lower.contains("zbus")
            && (lower.contains("no such file or directory")
                || lower.contains("connection refused")
                || lower.contains("address")
                || lower.contains("i/o error")));
    if is_unavailable {
        KeyringProbeError::Unavailable(message.to_owned())
    } else {
        KeyringProbeError::LockedOrFailed(message.to_owned())
    }
}

#[cfg(not(any(windows, target_os = "linux")))]
struct DisabledKeyringAdapter;

#[cfg(not(any(windows, target_os = "linux")))]
impl OsKeyringAdapter for DisabledKeyringAdapter {
    fn load(&self, _account: &str) -> Result<Option<RunnerSecretKey>, KeyringProbeError> {
        Err(KeyringProbeError::Unavailable(
            "OS keyring is disabled on this platform build".to_owned(),
        ))
    }

    fn store(&self, _account: &str, _key: &[u8; KEY_LEN]) -> Result<(), KeyringProbeError> {
        Err(KeyringProbeError::Unavailable(
            "OS keyring is disabled on this platform build".to_owned(),
        ))
    }

    fn delete(&self, _account: &str) -> Result<(), KeyringProbeError> {
        Err(KeyringProbeError::Unavailable(
            "OS keyring is disabled on this platform build".to_owned(),
        ))
    }
}

#[cfg(test)]
mod tests;
