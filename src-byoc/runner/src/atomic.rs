//! Atomic file writes via a same-directory temporary file, `sync_all`, and `rename`.

use std::{
    ffi::{OsStr, OsString},
    fs::{self, DirBuilder, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
};

/// Atomically writes `bytes` to `path` by writing to a unique temporary file in the same
/// directory, syncing it to disk, and renaming it over `path`.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    write_impl(path, bytes, false)
}

/// Like [`write_atomic`], creating the temporary file with mode `0600` on Unix so its contents
/// are never world-readable before or after the rename.
pub fn write_private_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    write_impl(path, bytes, true)
}

/// Acquires an exclusive advisory OS lock on `path`, creating parent directories and the lock
/// file if needed. The lock is released when the returned `File` is dropped.
pub fn acquire_lock(path: &Path) -> io::Result<fs::File> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        create_parent_dir(parent, true)?;
    }
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let file = options.open(path)?;
    file.lock()?;
    Ok(file)
}

fn write_impl(path: &Path, bytes: &[u8], private: bool) -> io::Result<()> {
    let file_name = path
        .file_name()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "path has no file name"))?;
    let dir = match path.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => {
            create_parent_dir(parent, private)?;
            parent
        }
        _ => Path::new("."),
    };

    let temp_path = unique_temp_path(dir, file_name)?;
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    if private {
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    }

    let mut file = options.open(&temp_path)?;
    let mut guard = TempFileGuard::new(&temp_path);

    file.write_all(bytes)?;
    file.sync_all()?;
    // Close the handle before renaming; Windows cannot rename an open file.
    drop(file);

    fs::rename(&temp_path, path)?;
    guard.disarm();
    sync_parent_dir(dir)?;
    Ok(())
}

#[cfg(unix)]
pub(crate) fn sync_parent_dir(dir: &Path) -> io::Result<()> {
    fs::File::open(dir)?.sync_all()
}

#[cfg(not(unix))]
pub(crate) fn sync_parent_dir(_dir: &Path) -> io::Result<()> {
    Ok(())
}

fn create_parent_dir(dir: &Path, private: bool) -> io::Result<()> {
    let mut builder = DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    if private {
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    }
    #[cfg(not(unix))]
    let _ = private;
    builder.create(dir)
}

fn unique_temp_path(dir: &Path, file_name: &OsStr) -> io::Result<PathBuf> {
    let mut random = [0u8; 16];
    getrandom::fill(&mut random).map_err(|error| io::Error::other(error.to_string()))?;
    let mut temp_name = OsString::from(".");
    temp_name.push(file_name);
    temp_name.push(".");
    temp_name.push(hex::encode(random));
    temp_name.push(".tmp");
    Ok(dir.join(temp_name))
}

struct TempFileGuard<'a> {
    path: &'a Path,
    disarmed: bool,
}

impl<'a> TempFileGuard<'a> {
    fn new(path: &'a Path) -> Self {
        Self {
            path,
            disarmed: false,
        }
    }

    fn disarm(&mut self) {
        self.disarmed = true;
    }
}

impl Drop for TempFileGuard<'_> {
    fn drop(&mut self) {
        if !self.disarmed {
            let _ = fs::remove_file(self.path);
        }
    }
}

#[cfg(test)]
mod tests;
