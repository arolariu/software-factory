use std::{
    fs,
    io::{self, ErrorKind},
    path::{Path, PathBuf},
};

#[cfg(any(test, target_os = "linux", target_os = "macos"))]
use zeroize::Zeroize;
#[cfg(test)]
use zeroize::Zeroizing;

use crate::VaultKey;

#[derive(Clone, Eq, Hash, PartialEq)]
pub(crate) struct KeyIdentity {
    data_dir: PathBuf,
}

impl KeyIdentity {
    pub(crate) fn from_data_dir(data_dir: &Path) -> io::Result<Self> {
        let data_dir = fs::canonicalize(data_dir)?;
        if !fs::metadata(&data_dir)?.is_dir() {
            return Err(io::Error::new(
                ErrorKind::NotADirectory,
                "The desktop data path is not a directory.",
            ));
        }
        Ok(Self { data_dir })
    }

    pub(crate) fn data_dir(&self) -> &Path {
        &self.data_dir
    }
}

pub(crate) trait KeyStore: Sync {
    fn load(&self, identity: &KeyIdentity) -> io::Result<Option<VaultKey>>;

    fn create_if_absent(&self, identity: &KeyIdentity, key: &VaultKey) -> io::Result<VaultKey>;

    fn delete(&self, identity: &KeyIdentity) -> io::Result<()>;
}

#[cfg(any(test, target_os = "linux", target_os = "macos"))]
pub(crate) fn decode_key(mut bytes: Vec<u8>) -> io::Result<VaultKey> {
    if bytes.len() != 32 {
        bytes.zeroize();
        return Err(io::Error::new(
            ErrorKind::InvalidData,
            "The desktop vault key has an invalid length.",
        ));
    }

    let mut key = VaultKey::new([0; 32]);
    key.copy_from_slice(&bytes);
    bytes.zeroize();
    Ok(key)
}

#[cfg(test)]
pub(crate) use memory::InMemoryKeyStore;

#[cfg(test)]
mod memory {
    use std::{
        collections::HashMap,
        sync::{Arc, Mutex, MutexGuard},
    };

    use super::*;

    #[derive(Clone, Default)]
    pub(crate) struct InMemoryKeyStore {
        entries: Arc<Mutex<HashMap<KeyIdentity, Zeroizing<Vec<u8>>>>>,
    }

    impl InMemoryKeyStore {
        pub(crate) fn entry_count(&self) -> usize {
            self.lock().unwrap().len()
        }

        pub(crate) fn seed_raw(&self, identity: &KeyIdentity, bytes: &[u8]) {
            self.lock()
                .unwrap()
                .insert(identity.clone(), Zeroizing::new(bytes.to_vec()));
        }

        pub(crate) fn matches_raw(&self, identity: &KeyIdentity, bytes: &[u8]) -> bool {
            self.lock()
                .unwrap()
                .get(identity)
                .is_some_and(|stored| stored.as_slice() == bytes)
        }

        fn lock(&self) -> io::Result<MutexGuard<'_, HashMap<KeyIdentity, Zeroizing<Vec<u8>>>>> {
            self.entries
                .lock()
                .map_err(|_| io::Error::other("In-memory key store is unavailable."))
        }
    }

    impl KeyStore for InMemoryKeyStore {
        fn load(&self, identity: &KeyIdentity) -> io::Result<Option<VaultKey>> {
            self.lock()?
                .get(identity)
                .cloned()
                .map(|bytes| decode_key(bytes.to_vec()))
                .transpose()
        }

        fn create_if_absent(&self, identity: &KeyIdentity, key: &VaultKey) -> io::Result<VaultKey> {
            let mut entries = self.lock()?;
            if let Some(existing) = entries.get(identity) {
                return decode_key(existing.to_vec());
            }

            entries.insert(identity.clone(), Zeroizing::new(key.to_vec()));
            Ok(key.clone())
        }

        fn delete(&self, identity: &KeyIdentity) -> io::Result<()> {
            self.lock()?.remove(identity);
            Ok(())
        }
    }
}
