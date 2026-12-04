use std::{
    fs::{self, File, OpenOptions},
    io::{self, ErrorKind},
    path::Path,
};

use zeroize::Zeroizing;

use key_store::{KeyIdentity, KeyStore};

#[path = "key-store.rs"]
mod key_store;
#[cfg(any(target_os = "linux", target_os = "macos"))]
mod unix;
#[cfg(windows)]
mod windows;

pub type VaultKey = Zeroizing<[u8; 32]>;

const LOCK_FILE: &str = "desktop-vault-key.lock";

/// Loads the platform-protected key from the canonical application data directory.
pub fn load_or_initialize(data_dir: &Path) -> io::Result<VaultKey> {
    #[cfg(windows)]
    {
        load_or_initialize_with(&windows::WindowsKeyStore, data_dir)
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        load_or_initialize_with(&unix::UnixKeyStore, data_dir)
    }

    #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
    {
        let _ = data_dir;
        Err(io::Error::new(
            ErrorKind::Unsupported,
            "This platform does not provide a supported desktop vault key store.",
        ))
    }
}

fn load_or_initialize_with(store: &impl KeyStore, data_dir: &Path) -> io::Result<VaultKey> {
    let identity = KeyIdentity::from_data_dir(data_dir)?;
    let _lock_file = acquire_publication_lock(identity.data_dir())?;
    if let Some(key) = store.load(&identity)? {
        return Ok(key);
    }

    match fs::symlink_metadata(identity.data_dir().join("credentials.sqlite")) {
        Ok(_) => {
            return Err(io::Error::new(
                ErrorKind::NotFound,
                "Desktop vault key is missing for the existing vault.",
            ));
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }

    let mut key = VaultKey::new([0; 32]);
    getrandom::fill(key.as_mut_slice())
        .map_err(|_| io::Error::other("Could not generate a desktop vault key."))?;
    store.create_if_absent(&identity, &key)
}

fn acquire_publication_lock(data_dir: &Path) -> io::Result<File> {
    let lock_file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(data_dir.join(LOCK_FILE))?;
    lock_file.lock()?;
    Ok(lock_file)
}

#[cfg(test)]
mod tests;
