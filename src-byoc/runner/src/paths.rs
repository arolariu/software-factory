//! The data directory, and the paths of each session.

use std::{
    env, fs, io,
    path::{Path, PathBuf},
};

use directories::ProjectDirs;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum PathError {
    #[error("FACTORY_RUNNER_HOME must be an absolute path, not {}", .0.display())]
    RelativeOverride(PathBuf),
    #[error(
        "could not find this user's local data directory; set FACTORY_RUNNER_HOME to an absolute path"
    )]
    NoDataDir,
    #[error("could not create the data directory {}: {source}", .path.display())]
    Create { path: PathBuf, source: io::Error },
    #[error("{0:?} is not a valid session ID")]
    InvalidSessionId(String),
}

/// Picks the data directory: the override when there is one, which must be absolute, or else the
/// default.
pub fn resolve_data_dir(
    override_dir: Option<PathBuf>,
    default_dir: Option<PathBuf>,
) -> Result<PathBuf, PathError> {
    match override_dir {
        Some(dir) if dir.is_absolute() => Ok(dir),
        Some(dir) => Err(PathError::RelativeOverride(dir)),
        None => default_dir
            .filter(|dir| dir.is_absolute())
            .ok_or(PathError::NoDataDir),
    }
}

/// The data directory: `FACTORY_RUNNER_HOME` when it's set and not empty, or else the user's local
/// data directory. It's created when it's missing, with mode `0700` on Unix.
pub fn data_dir() -> Result<PathBuf, PathError> {
    let override_dir = env::var_os("FACTORY_RUNNER_HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from);
    let default_dir =
        ProjectDirs::from("", "", "factory-runner").map(|dirs| dirs.data_local_dir().to_path_buf());
    let dir = resolve_data_dir(override_dir, default_dir)?;
    ensure_data_dir(&dir)?;
    Ok(dir)
}

/// Creates `dir` (and any missing parents) with private permissions (`0700` on Unix).
pub fn ensure_data_dir(dir: &Path) -> Result<(), PathError> {
    create_private_dir(dir).map_err(|source| PathError::Create {
        path: dir.to_path_buf(),
        source,
    })
}

fn create_private_dir(dir: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(dir)
}

/// One session's directories, all under `<data>/sessions/<session ID>`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionPaths {
    pub root: PathBuf,
    pub checkout: PathBuf,
    pub loadout: PathBuf,
    pub copilot_home: PathBuf,
    pub push_repo: PathBuf,
}

pub fn session_paths(data: &Path, session_id: &str) -> Result<SessionPaths, PathError> {
    if !is_session_id(session_id) {
        return Err(PathError::InvalidSessionId(session_id.to_owned()));
    }
    let root = data.join("sessions").join(session_id);
    Ok(SessionPaths {
        checkout: root.join("checkout"),
        loadout: root.join("loadout"),
        copilot_home: root.join("copilot-home"),
        push_repo: root.join("push.git"),
        root,
    })
}

/// `^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9])?$`, and not a Windows device name, so the ID is
/// one plain directory name on every platform: never `.` or `..`, and never a name that Windows
/// trims or maps to a device.
fn is_session_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    let (Some(first), Some(last)) = (bytes.first(), bytes.last()) else {
        return false;
    };
    bytes.len() <= 128
        && first.is_ascii_alphanumeric()
        && last.is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
        && !is_device_name(id)
}

/// CON, PRN, AUX, NUL, COM1 to COM9 and LPT1 to LPT9, in any case, with or without an extension.
fn is_device_name(id: &str) -> bool {
    let stem = id.split_once('.').map_or(id, |(stem, _)| stem);
    matches!(
        stem.to_ascii_uppercase().as_bytes(),
        b"CON"
            | b"PRN"
            | b"AUX"
            | b"NUL"
            | [b'C', b'O', b'M', b'1'..=b'9']
            | [b'L', b'P', b'T', b'1'..=b'9']
    )
}

#[cfg(test)]
mod tests;
