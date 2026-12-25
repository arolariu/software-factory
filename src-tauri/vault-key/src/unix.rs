use std::{io, os::unix::ffi::OsStrExt};

#[cfg(target_os = "macos")]
pub(crate) use keyring::{Entry, Error as KeyringError};
#[cfg(target_os = "linux")]
pub(crate) use keyring_core::{Entry, Error as KeyringError};
use sha2::{Digest, Sha256};

use crate::{
    VaultKey,
    key_store::{KeyIdentity, KeyStore, decode_key},
};

const SERVICE: &str = "dev.arolariu.softwarefactory.desktop-vault";

pub(crate) struct UnixKeyStore;

fn account(identity: &KeyIdentity) -> String {
    let digest = Sha256::digest(identity.data_dir().as_os_str().as_bytes());
    let mut account = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(account, "{byte:02x}");
    }
    account
}

#[cfg(target_os = "macos")]
fn entry(identity: &KeyIdentity) -> io::Result<Entry> {
    Entry::new(SERVICE, &account(identity)).map_err(|_| unavailable_store_error())
}

/// Connects to the keyring again each time. The `keyring` crate does that once for the whole process,
/// and if there was no keyring yet, none that comes later would ever be found.
#[cfg(target_os = "linux")]
fn entry(identity: &KeyIdentity) -> io::Result<Entry> {
    use keyring_core::api::CredentialStoreApi as _;
    use zbus_secret_service_keyring_store::Store;

    Store::new()
        .and_then(|store| store.build(SERVICE, &account(identity), None))
        .map_err(|_| unavailable_store_error())
}

/// Makes a default keyring if there's none, because the library only looks for one. A desktop that has
/// always signed in by itself has none yet. As with any other app, it asks for a password then.
#[cfg(target_os = "linux")]
fn ensure_default_keyring() -> io::Result<()> {
    use secret_service::{EncryptionType, Error, blocking::SecretService};

    let ensure = || {
        // No secret goes over this connection.
        let service = SecretService::connect(EncryptionType::Plain)?;
        match service.get_default_collection() {
            Err(Error::NoResult) => service
                .create_collection("Default keyring", "default")
                .map(drop),
            found => found.map(drop),
        }
    };
    ensure().map_err(|_| unavailable_store_error())
}

#[cfg(test)]
pub(crate) fn entry_for_test(identity: &KeyIdentity) -> io::Result<Entry> {
    entry(identity)
}

#[cfg(target_os = "linux")]
fn unavailable_store_error() -> io::Error {
    io::Error::other(
        "The Linux Secret Service is unavailable. Unlock the login keyring and try again.",
    )
}

#[cfg(target_os = "macos")]
fn unavailable_store_error() -> io::Error {
    io::Error::other("The macOS Keychain is unavailable. Unlock the login keychain and try again.")
}

impl KeyStore for UnixKeyStore {
    fn load(&self, identity: &KeyIdentity) -> io::Result<Option<VaultKey>> {
        match entry(identity)?.get_secret() {
            Ok(secret) => decode_key(secret).map(Some),
            Err(KeyringError::NoEntry) => Ok(None),
            Err(_) => Err(unavailable_store_error()),
        }
    }

    fn create_if_absent(&self, identity: &KeyIdentity, key: &VaultKey) -> io::Result<VaultKey> {
        if let Some(existing) = self.load(identity)? {
            return Ok(existing);
        }

        #[cfg(target_os = "linux")]
        ensure_default_keyring()?;
        entry(identity)?
            .set_secret(key.as_slice())
            .map_err(|_| unavailable_store_error())?;
        self.load(identity)?.ok_or_else(|| {
            io::Error::other("The desktop vault key was not retained by the secure store.")
        })
    }

    fn delete(&self, identity: &KeyIdentity) -> io::Result<()> {
        match entry(identity)?.delete_credential() {
            Ok(()) | Err(KeyringError::NoEntry) => Ok(()),
            Err(_) => Err(unavailable_store_error()),
        }
    }
}
