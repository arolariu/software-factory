use std::{
    fs::{self, File, Metadata, OpenOptions},
    io::{self, ErrorKind},
    path::{Path, PathBuf},
};

#[cfg(any(target_os = "linux", target_os = "macos"))]
mod unix;
#[cfg(windows)]
mod windows;

#[cfg(any(target_os = "linux", target_os = "macos"))]
pub(crate) use unix::OwnedChild;
#[cfg(windows)]
pub(crate) use windows::OwnedChild;

#[derive(Debug)]
pub(crate) struct RuntimePaths {
    stage: PathBuf,
    node: PathBuf,
    sidecar: PathBuf,
    guardian: PathBuf,
}

impl RuntimePaths {
    pub(crate) fn resolve(stage: &Path) -> io::Result<Self> {
        let stage = fs::canonicalize(stage)?;
        if !fs::metadata(&stage)?.is_dir() {
            return Err(unsafe_runtime_path_error());
        }

        #[cfg(windows)]
        let (node_relative, guardian_relative): (PathBuf, PathBuf) =
            ("node.exe".into(), "factory-desktop-guardian.exe".into());
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        let (node_relative, guardian_relative) = (
            PathBuf::from("bin").join("node"),
            PathBuf::from("factory-desktop-guardian"),
        );

        let node = resolve_regular_package_file(&stage, &node_relative)?;
        let sidecar = resolve_regular_package_file(
            &stage,
            Path::new("dist")
                .join("server")
                .join("management")
                .join("desktop-sidecar.js")
                .as_path(),
        )?;
        let guardian = resolve_regular_package_file(&stage, &guardian_relative)?;
        Ok(Self {
            stage,
            node,
            sidecar,
            guardian,
        })
    }

    pub(crate) fn stage(&self) -> &Path {
        &self.stage
    }

    pub(crate) fn node(&self) -> &Path {
        &self.node
    }

    pub(crate) fn sidecar(&self) -> &Path {
        &self.sidecar
    }

    pub(crate) fn guardian(&self) -> &Path {
        &self.guardian
    }
}

fn resolve_regular_package_file(stage: &Path, relative: &Path) -> io::Result<PathBuf> {
    let mut current = stage.to_path_buf();
    let mut components = relative.components().peekable();
    while let Some(component) = components.next() {
        current.push(component);
        let metadata = fs::symlink_metadata(&current)?;
        if is_link(&metadata) {
            return Err(unsafe_runtime_path_error());
        }
        if components.peek().is_some() {
            if !metadata.is_dir() {
                return Err(unsafe_runtime_path_error());
            }
        } else if !metadata.is_file() {
            return Err(unsafe_runtime_path_error());
        }
    }
    let resolved = fs::canonicalize(&current)?;
    if !resolved.starts_with(stage) {
        return Err(unsafe_runtime_path_error());
    }
    Ok(resolved)
}

#[derive(Debug)]
pub(crate) struct InstanceLock {
    _file: File,
}

impl InstanceLock {
    pub(crate) fn acquire(data_dir: &Path) -> io::Result<Self> {
        let path = data_dir.join("desktop-instance.lock");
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

        let file = open_lock_file(&options, &path)?;
        validate_lock_file(&file)?;
        file.try_lock().map_err(io::Error::from)?;
        validate_lock_file(&file)?;
        Ok(Self { _file: file })
    }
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

fn validate_lock_file(file: &File) -> io::Result<()> {
    let metadata = file.metadata()?;
    if !metadata.is_file() || is_link(&metadata) {
        return Err(unsafe_lock_path_error());
    }
    Ok(())
}

#[cfg(windows)]
fn is_link(metadata: &Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
    metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(not(windows))]
fn is_link(metadata: &Metadata) -> bool {
    metadata.file_type().is_symlink()
}

fn unsafe_runtime_path_error() -> io::Error {
    io::Error::new(
        ErrorKind::InvalidData,
        "The packaged desktop runtime contains an unsafe path.",
    )
}

fn unsafe_lock_path_error() -> io::Error {
    io::Error::new(
        ErrorKind::InvalidData,
        "The desktop instance lock is not a regular file.",
    )
}
