use std::{
    fs::OpenOptions,
    io::{self, ErrorKind, Read, Write},
    os::windows::fs::{MetadataExt, OpenOptionsExt},
    path::Path,
    ptr::{null, null_mut},
    slice,
};

use windows_sys::Win32::{
    Foundation::LocalFree,
    Security::Cryptography::{
        CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData,
    },
    Storage::FileSystem::{FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT},
};
use zeroize::Zeroize;

use crate::{
    VaultKey,
    key_store::{KeyIdentity, KeyStore},
};

const KEY_FILE: &str = "desktop-vault.key.dpapi";
const MAX_PROTECTED_SIZE: u64 = 4096;
const PURPOSE: &[u8] = b"software-factory/desktop-vault/v1";

pub(crate) struct WindowsKeyStore;

struct DpapiOutput {
    blob: CRYPT_INTEGER_BLOB,
    secret: bool,
}

impl DpapiOutput {
    fn new(secret: bool) -> Self {
        Self {
            blob: CRYPT_INTEGER_BLOB {
                cbData: 0,
                pbData: null_mut(),
            },
            secret,
        }
    }

    fn as_bytes(&self) -> &[u8] {
        if self.blob.pbData.is_null() {
            return &[];
        }
        // DPAPI returns a local allocation of cbData bytes owned by this guard.
        unsafe { slice::from_raw_parts(self.blob.pbData, self.blob.cbData as usize) }
    }
}

impl Drop for DpapiOutput {
    fn drop(&mut self) {
        if !self.blob.pbData.is_null() {
            unsafe {
                if self.secret {
                    slice::from_raw_parts_mut(self.blob.pbData, self.blob.cbData as usize)
                        .zeroize();
                }
                LocalFree(self.blob.pbData.cast());
            }
        }
    }
}

fn input_blob(bytes: &[u8]) -> CRYPT_INTEGER_BLOB {
    CRYPT_INTEGER_BLOB {
        cbData: bytes.len() as u32,
        pbData: bytes.as_ptr().cast_mut(),
    }
}

fn read_key(path: &Path) -> io::Result<VaultKey> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(io::Error::new(
            ErrorKind::InvalidData,
            "Unsafe desktop vault key path.",
        ));
    }
    let mut bytes = Vec::new();
    file.take(MAX_PROTECTED_SIZE + 1).read_to_end(&mut bytes)?;
    if bytes.is_empty() || bytes.len() as u64 > MAX_PROTECTED_SIZE {
        return Err(io::Error::new(
            ErrorKind::InvalidData,
            "Invalid desktop vault key size.",
        ));
    }
    let mut plain = DpapiOutput::new(true);
    // Both input blobs remain live throughout this call; the output owns the local allocation.
    let ok = unsafe {
        CryptUnprotectData(
            &input_blob(&bytes),
            null_mut(),
            &input_blob(PURPOSE),
            null(),
            null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut plain.blob,
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    let mut key = VaultKey::new([0; 32]);
    if plain.as_bytes().len() != key.len() {
        return Err(io::Error::new(
            ErrorKind::InvalidData,
            "Invalid plaintext vault key size.",
        ));
    }
    key.copy_from_slice(plain.as_bytes());
    Ok(key)
}

impl KeyStore for WindowsKeyStore {
    fn load(&self, identity: &KeyIdentity) -> io::Result<Option<VaultKey>> {
        match read_key(&identity.data_dir().join(KEY_FILE)) {
            Ok(key) => Ok(Some(key)),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error),
        }
    }

    fn create_if_absent(&self, identity: &KeyIdentity, key: &VaultKey) -> io::Result<VaultKey> {
        let path = identity.data_dir().join(KEY_FILE);
        let mut encrypted = DpapiOutput::new(false);
        let ok = unsafe {
            CryptProtectData(
                &input_blob(key.as_slice()),
                null(),
                &input_blob(PURPOSE),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut encrypted.blob,
            )
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }

        let mut staged = tempfile::NamedTempFile::new_in(identity.data_dir())?;
        staged.write_all(encrypted.as_bytes())?;
        staged.as_file().sync_all()?;
        // Publish a complete blob without ever replacing a key chosen by another process.
        match staged.persist_noclobber(&path) {
            Ok(_) => Ok(key.clone()),
            Err(error) if error.error.kind() == ErrorKind::AlreadyExists => read_key(&path),
            Err(error) => Err(error.error),
        }
    }

    fn delete(&self, identity: &KeyIdentity) -> io::Result<()> {
        match std::fs::remove_file(identity.data_dir().join(KEY_FILE)) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error),
        }
    }
}
