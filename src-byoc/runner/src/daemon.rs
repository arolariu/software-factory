//! Single-instance `factory-runner run` daemon lifecycle.
//!
//! Enforces one active daemon per `<data>` directory via an exclusive OS advisory file lock on
//! `<data>/runner.lock`, hosts the authenticated loopback [`crate::control::ControlServer`],
//! publishes `<data>/control.json` atomically with private permissions, drives
//! [`crate::link_client::LinkWorker`], and removes `<data>/control.json` on shutdown while the
//! lock is still held.

use std::{
    fmt,
    fs::{DirBuilder, File, OpenOptions, TryLockError},
    io,
    path::{Path, PathBuf},
    sync::Arc,
};

use thiserror::Error;
use tokio::sync::{RwLock, watch};

use crate::{
    control::{ControlError, ControlFile, ControlServer},
    keystore::KeyStore,
    link_client::{LinkSnapshot, LinkWorker},
    session_manager::SessionManager,
};

/// Exclusive single-instance lock filename inside `<data>`.
pub const LOCK_FILE: &str = "runner.lock";

/// Errors returned while acquiring the daemon lock or running the daemon.
#[derive(Debug, Error)]
pub enum DaemonError {
    #[error("another factory-runner daemon is already running for this data directory")]
    AlreadyRunning,
    #[error("could not create runner data directory {}: {source}", .path.display())]
    CreateDataDir { path: PathBuf, source: io::Error },
    #[error("could not acquire daemon lock {}: {source}", .path.display())]
    LockIo { path: PathBuf, source: io::Error },
    #[error("control channel error: {0}")]
    Control(#[from] ControlError),
}

/// Exclusive OS file lock held for the lifetime of a `factory-runner run` daemon.
///
/// Dropping this handle closes `<data>/runner.lock` and releases the lock without unlinking the
/// file (preventing lock-file unlink races).
pub struct DaemonLock {
    file: File,
    path: PathBuf,
}

impl Drop for DaemonLock {
    fn drop(&mut self) {
        // Explicitly unlock the open file description before closing so a concurrently forked
        // child between `fork()` and `exec()` cannot keep the `flock` held past `drop(lock)`.
        let _ = self.file.unlock();
    }
}

impl fmt::Debug for DaemonLock {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DaemonLock")
            .field("path", &self.path)
            .finish_non_exhaustive()
    }
}

impl DaemonLock {
    /// Path to `<data>/runner.lock`.
    pub fn path(&self) -> &Path {
        &self.path
    }
}

/// Acquires an exclusive non-blocking OS lock on `<data>/runner.lock`.
///
/// Returns [`DaemonError::AlreadyRunning`] immediately if another daemon instance already holds
/// the lock for `data_dir`.
pub fn acquire_daemon_lock(data_dir: &Path) -> Result<DaemonLock, DaemonError> {
    create_data_dir(data_dir)?;
    let lock_path = data_dir.join(LOCK_FILE);

    // Open read+write without truncating so Windows exclusive locks match Unix `flock` semantics.
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&lock_path)
        .map_err(|source| DaemonError::LockIo {
            path: lock_path.clone(),
            source,
        })?;

    match file.try_lock() {
        Ok(()) => Ok(DaemonLock {
            file,
            path: lock_path,
        }),
        Err(TryLockError::WouldBlock) => Err(DaemonError::AlreadyRunning),
        Err(TryLockError::Error(source)) => Err(DaemonError::LockIo {
            path: lock_path,
            source,
        }),
    }
}

/// Runs the single-instance `factory-runner` daemon until `shutdown_rx` signals `true` (or its
/// sender drops).
///
/// Acquires `<data>/runner.lock` before touching `<data>/control.json` so a duplicate invocation
/// fails fast with [`DaemonError::AlreadyRunning`] without clobbering the live daemon's
/// `control.json`. Removes `<data>/control.json` on exit (including cancellation) before
/// releasing `<data>/runner.lock`.
pub async fn run_daemon(
    data_dir: PathBuf,
    key_store: KeyStore,
    shutdown_rx: watch::Receiver<bool>,
) -> Result<(), DaemonError> {
    let _lock = acquire_daemon_lock(&data_dir)?;

    if *shutdown_rx.borrow() {
        return Ok(());
    }

    let status = Arc::new(RwLock::new(LinkSnapshot::unpaired()));
    let (reload_tx, reload_rx) = watch::channel(0u64);

    let control_server = ControlServer::start(
        data_dir.clone(),
        key_store.clone(),
        Arc::clone(&status),
        reload_tx,
    )
    .await?;

    let control_file = control_server.control_file();
    if let Err(err) = control_file.save(&data_dir) {
        control_server.shutdown().await;
        return Err(DaemonError::Control(err));
    }

    // Declared after `_lock` and `control_server` so even on early exit or future cancellation,
    // `control.json` is removed while `runner.lock` is still held.
    let control_guard = ControlFileGuard::new(data_dir.clone());

    let session_manager = Arc::new(SessionManager::production(data_dir.clone()));
    session_manager.recover_on_boot().await;

    LinkWorker::run(
        data_dir.clone(),
        key_store,
        status,
        reload_rx,
        shutdown_rx,
        session_manager,
    )
    .await;

    drop(control_guard);
    control_server.shutdown().await;
    Ok(())
}

fn create_data_dir(dir: &Path) -> Result<(), DaemonError> {
    let mut builder = DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    }
    builder
        .create(dir)
        .map_err(|source| DaemonError::CreateDataDir {
            path: dir.to_path_buf(),
            source,
        })
}

struct ControlFileGuard {
    data_dir: PathBuf,
}

impl ControlFileGuard {
    fn new(data_dir: PathBuf) -> Self {
        Self { data_dir }
    }
}

impl Drop for ControlFileGuard {
    fn drop(&mut self) {
        let _ = ControlFile::remove(&self.data_dir);
    }
}

#[cfg(test)]
mod tests;
