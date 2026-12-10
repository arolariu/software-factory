use std::{io, os::unix::ffi::OsStrExt};

use keyring::{Entry, Error as KeyringError};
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

fn entry(identity: &KeyIdentity) -> io::Result<Entry> {
    Entry::new(SERVICE, &account(identity)).map_err(|_| unavailable_store_error())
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
