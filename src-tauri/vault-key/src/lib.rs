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
/// An existing application database without a vault or key needs the sidecar's
/// approval under the database lock before we publish a new key.
pub fn load_or_initialize(
    data_dir: &Path,
    preflight: impl FnOnce() -> io::Result<()>,
) -> io::Result<VaultKey> {
    #[cfg(windows)]
    {
        load_or_initialize_with(&windows::WindowsKeyStore, data_dir, preflight)
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        load_or_initialize_with(&unix::UnixKeyStore, data_dir, preflight)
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

/// Removes the platform-protected vault key for a data directory if present.
pub fn delete_if_present(data_dir: &Path) -> io::Result<()> {
    #[cfg(windows)]
    {
        delete_if_present_with(&windows::WindowsKeyStore, data_dir)
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        delete_if_present_with(&unix::UnixKeyStore, data_dir)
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

fn delete_if_present_with(store: &impl KeyStore, data_dir: &Path) -> io::Result<()> {
    let identity = KeyIdentity::from_data_dir(data_dir)?;
    let _lock_file = acquire_publication_lock(identity.data_dir())?;
    store.delete(&identity)
}

fn load_or_initialize_with(
    store: &impl KeyStore,
    data_dir: &Path,
    preflight: impl FnOnce() -> io::Result<()>,
) -> io::Result<VaultKey> {
    let identity = KeyIdentity::from_data_dir(data_dir)?;
    let _lock_file = acquire_publication_lock(identity.data_dir())?;
    if let Some(key) = store.load(&identity)? {
        return Ok(key);
    }

    let vault = identity.data_dir().join("credentials.sqlite");
    let require_no_vault = || match fs::symlink_metadata(&vault) {
        Ok(_) => Err(io::Error::new(
            ErrorKind::NotFound,
            "Desktop vault key is missing for the existing vault.",
        )),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    };
    require_no_vault()?;

    match fs::symlink_metadata(identity.data_dir().join("factory.sqlite")) {
        Ok(metadata) if metadata.is_file() => {
            preflight()?;
            require_no_vault()?;
        }
        Ok(_) => {
            return Err(io::Error::new(
                ErrorKind::InvalidData,
                "Unsafe application database path.",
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
    let path = data_dir.join(LOCK_FILE);
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);

    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }

    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }

    let lock_file = open_lock_file(&options, &path)?;
    validate_lock_file(&lock_file)?;
    lock_file.lock()?;
    validate_lock_file(&lock_file)?;
    Ok(lock_file)
}

#[cfg(unix)]
fn open_lock_file(options: &OpenOptions, path: &Path) -> io::Result<File> {
    options.open(path).map_err(|error| {
        if error.raw_os_error() == Some(libc::ELOOP) {
            unsafe_lock_path_error()
        } else {
            error
        }
    })
}

#[cfg(not(unix))]
fn open_lock_file(options: &OpenOptions, path: &Path) -> io::Result<File> {
    options.open(path)
}

fn validate_lock_file(lock_file: &File) -> io::Result<()> {
    let metadata = lock_file.metadata()?;

    #[cfg(windows)]
    let is_regular_file = {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        metadata.is_file() && metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0
    };

    #[cfg(not(windows))]
    let is_regular_file = metadata.is_file();

    if !is_regular_file {
        return Err(unsafe_lock_path_error());
    }
    Ok(())
}

fn unsafe_lock_path_error() -> io::Error {
    io::Error::new(
        ErrorKind::InvalidData,
        "The desktop vault key lock is not a regular file.",
    )
}

#[cfg(test)]
mod tests;
