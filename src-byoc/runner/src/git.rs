//! Git for sessions: gitoxide clones the repository and copies the agent's new commits out of the
//! checkout, and the host's git pushes them from a repository of the runner's own.
//!
//! Nothing that an agent writes into a checkout runs on the host or changes where a push goes:
//! - gitoxide reads the checkout trusting none of its configuration, after a check that nothing
//!   under `.git` can hang it, exhaust its memory or point it elsewhere; it never runs hooks,
//!   filters or `core.fsmonitor`, and every object it copies is checked against its ID;
//! - the host's git only ever works on the push repository, which the agent never sees, in a
//!   cleared environment, with the system and global configuration, hooks, credential helpers
//!   and redirects turned off.

use std::{
    collections::HashSet,
    env,
    ffi::OsStr,
    fmt::{self, Write as _},
    fs,
    io::{self, Read},
    path::Path,
    process::{Command, ExitStatus, Stdio},
    sync::atomic::AtomicBool,
    thread,
};

use base64::{Engine, engine::general_purpose::STANDARD};
use gix::{
    ObjectId,
    credentials::{helper::Action, protocol::Outcome},
    objs::{CommitRef, Kind, TreeRefIter, Write as _, tree::EntryKind},
    refs::{
        FullName, TargetRef,
        transaction::{PreviousValue, RefEdit},
    },
    sec::identity::Credentials,
};
use thiserror::Error;
use zeroize::Zeroizing;

use crate::{paths::SessionPaths, token::SecretToken};

/// The user name that goes with a token, for HTTPS.
const TOKEN_USER: &str = "x-access-token";
/// Pushes need `GIT_CONFIG_COUNT`, from git 2.31.
pub(crate) const OLDEST_GIT: (u32, u32, u32) = (2, 31, 0);
/// The file that stands in for the user's global configuration, empty.
const EMPTY_CONFIG: &str = "empty.gitconfig";
/// The directory that stands in for every hook directory, empty.
const NO_HOOKS: &str = "no-hooks";
/// The most entries that [`check_checkout`] walks under a checkout's `.git`.
const MAX_GIT_ENTRIES: usize = 200_000;
/// The largest file under a checkout's `.git` that gitoxide may read whole during a copy.
const MAX_GIT_FILE_BYTES: u64 = 16 * 1024 * 1024;
/// The most text an error message holds when it's built from gitoxide's errors or the host git's
/// output, which can quote whatever the agent wrote, such as a whole ref.
const MAX_ERROR_TEXT: usize = 4096;
/// What ends an error message cut at [`MAX_ERROR_TEXT`].
const TRUNCATED: &str = "… (truncated)";
/// The most that the runner keeps of what the host's git prints on each stream.
const MAX_GIT_OUTPUT: u64 = 64 * 1024;

/// The only environment variables that the host's git inherits.
#[cfg(windows)]
const INHERITED_VARIABLES: [&str; 3] = ["PATH", "SYSTEMROOT", "WINDIR"];
#[cfg(not(windows))]
const INHERITED_VARIABLES: [&str; 1] = ["PATH"];

/// The scheme of a repository URL. The runner only ever uses HTTPS; `file://` is for tests.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Protocol {
    Https,
    File,
}

impl Protocol {
    pub(crate) fn scheme(self) -> &'static str {
        match self {
            Protocol::Https => "https",
            Protocol::File => "file",
        }
    }

    fn prefix(self) -> &'static str {
        match self {
            Protocol::Https => "https://",
            Protocol::File => "file://",
        }
    }

    /// The URL must use this protocol's scheme, and its authority must hold no user or password:
    /// a clone writes the URL into the checkout's configuration, where the agent can read it.
    pub(crate) fn check(self, url: &str) -> Result<(), GitError> {
        let rest = url
            .strip_prefix(self.prefix())
            .ok_or(GitError::Protocol(self.prefix()))?;
        let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
        if authority.contains('@') {
            return Err(GitError::Invalid(
                "the repository URL must not hold credentials".to_owned(),
            ));
        }
        Ok(())
    }
}

/// Why a clone, copy or push failed. Messages never hold the token, nor its Base64 form.
#[derive(Debug, Error)]
pub enum GitError {
    /// The URL doesn't start with the protocol's scheme, which this holds.
    #[error("the repository URL must start with {0}")]
    Protocol(&'static str),
    /// A branch name or an object ID that git would refuse.
    #[error("{0}")]
    Invalid(String),
    #[error("the checkout is unsafe to read: {0}")]
    UnsafeCheckout(String),
    #[error("the session branch doesn't descend from the base commit")]
    NotDescendant,
    /// How far the copy had counted when it passed a limit.
    #[error("the new commits passed the push limits at {objects} objects and {bytes} bytes")]
    TooLarge { objects: u32, bytes: u64 },
    /// gitoxide couldn't clone, or read or write a repository.
    #[error("{0}")]
    Gitoxide(String),
    #[error("{0}")]
    Io(String),
    /// The host's git didn't run, or its version couldn't be read.
    #[error("{0}")]
    HostGit(String),
    #[error("git {0}.{1}.{2} is too old: pushes need git 2.31 or later")]
    GitTooOld(u32, u32, u32),
    /// The remote refused the update, for git's reason.
    #[error("the remote rejected the push: {0}")]
    Rejected(String),
    #[error("git push failed: {0}")]
    Push(String),
}

/// A fresh checkout on its session branch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Cloned {
    /// The base branch's commit, where the session branch starts.
    pub base_commit: String,
}

/// How much one copy may add to the push repository.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PushLimits {
    pub max_objects: u32,
    pub max_bytes: u64,
}

impl Default for PushLimits {
    fn default() -> Self {
        PushLimits {
            max_objects: 50_000,
            max_bytes: 512 * 1024 * 1024,
        }
    }
}

/// The session branch's head, and what was copied for it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Copied {
    pub head: String,
    /// The objects that the push repository lacked, and their uncompressed size.
    pub objects: u32,
    pub bytes: u64,
}

/// Clones `base_branch` into the session's checkout with gitoxide, starts `session_branch` there
/// at the base commit, and seeds the push repository with the clone's objects.
///
/// System and global configuration and the environment are ignored. Over HTTPS, the token is the
/// password of `x-access-token`, in memory only.
pub fn clone(
    url: &str,
    protocol: Protocol,
    base_branch: &str,
    session_branch: &str,
    token: Option<&SecretToken>,
    paths: &SessionPaths,
) -> Result<Cloned, GitError> {
    protocol.check(url)?;
    let base_ref = branch_ref(base_branch)?;
    let session_ref = branch_ref(session_branch)?;
    let secrets = Secrets::new(token);
    let failed = |err: gix::Error| gitoxide_error(&secrets, "could not clone the repository", &err);

    let password = token.map(|token| Zeroizing::new(token.expose().to_owned()));
    let interrupt = AtomicBool::new(false);
    let mut fetch = gix::clone::PrepareFetch::new(
        url,
        &paths.checkout,
        gix::create::Kind::WithWorktree,
        gix::create::Options::default(),
        gix::open::Options::isolated(),
    )
    .and_then(|fetch| fetch.with_ref_name(Some(base_ref.as_bstr())))
    .map_err(failed)?
    .configure_connection(move |connection| {
        let password = password.clone();
        connection.set_credentials(move |action| {
            credentials(action, password.as_ref().map(|password| password.as_str()))
        });
        Ok(())
    });
    let (mut checkout, _) = fetch
        .fetch_then_checkout(gix::progress::Discard, &interrupt)
        .map_err(failed)?;
    let (repo, _) = checkout
        .main_worktree(gix::progress::Discard, &interrupt)
        .map_err(failed)?;
    let base = repo.head_id().map_err(failed)?.detach();

    repo.edit_reference(RefEdit::update(
        session_ref.clone(),
        base,
        PreviousValue::MustNotExist,
        "branch: the session branch",
    ))
    .and_then(|_| {
        repo.edit_reference(RefEdit::update(
            "HEAD".try_into().expect("HEAD is a valid name"),
            session_ref,
            PreviousValue::Any,
            "checkout: moving to the session branch",
        ))
    })
    .map_err(|err| gitoxide_error(&secrets, "could not start the session branch", &err))?;

    seed_push_repo(paths, base_ref, base)?;
    Ok(Cloned {
        base_commit: base.to_string(),
    })
}

/// Clones an already-existing `session_branch` into the session's checkout with isolated gitoxide
/// and seeds the bare push repository with the clone's packs and loose objects.
///
/// Validates `url` against `protocol` (rejecting embedded credentials), scrubs `token` and its
/// Base64 forms from every error message, and verifies `push_repo.has_object(head)` before
/// returning.
pub fn clone_existing_branch(
    url: &str,
    protocol: Protocol,
    session_branch: &str,
    token: Option<&SecretToken>,
    paths: &SessionPaths,
) -> Result<Cloned, GitError> {
    protocol.check(url)?;
    let session_ref = branch_ref(session_branch)?;
    let secrets = Secrets::new(token);
    let failed = |err: gix::Error| gitoxide_error(&secrets, "could not clone the repository", &err);

    let password = token.map(|token| Zeroizing::new(token.expose().to_owned()));
    let interrupt = AtomicBool::new(false);
    let mut fetch = gix::clone::PrepareFetch::new(
        url,
        &paths.checkout,
        gix::create::Kind::WithWorktree,
        gix::create::Options::default(),
        gix::open::Options::isolated(),
    )
    .and_then(|fetch| fetch.with_ref_name(Some(session_ref.as_bstr())))
    .map_err(failed)?
    .configure_connection(move |connection| {
        let password = password.clone();
        connection.set_credentials(move |action| {
            credentials(action, password.as_ref().map(|password| password.as_str()))
        });
        Ok(())
    });
    let (mut checkout, _) = fetch
        .fetch_then_checkout(gix::progress::Discard, &interrupt)
        .map_err(failed)?;
    let (repo, _) = checkout
        .main_worktree(gix::progress::Discard, &interrupt)
        .map_err(failed)?;
    let head = repo.head_id().map_err(failed)?.detach();

    seed_push_repo(paths, session_ref, head)?;
    Ok(Cloned {
        base_commit: head.to_string(),
    })
}

/// The answer to every request for credentials: the token, or no credentials at all, never a
/// prompt nor a helper.
fn credentials(action: Action, password: Option<&str>) -> gix::Result<Option<Outcome>> {
    match (action, password) {
        (Action::Get(context), Some(password)) => Ok(Some(Outcome {
            credentials: Credentials::UsernamePassword {
                username: TOKEN_USER.to_owned(),
                password: password.to_owned(),
                oauth_refresh_token: None,
            },
            next: context.into(),
        })),
        (Action::Get(_), None) => Err(gix::error::message(
            "the remote asked for credentials, and there is no token",
        )
        .into()),
        (Action::Store(_) | Action::Erase(_), _) => Ok(None),
    }
}

/// A bare repository of the runner's own, outside the checkout, with the clone's packs, loose
/// objects, and base branch.
fn seed_push_repo(
    paths: &SessionPaths,
    base_ref: FullName,
    base: ObjectId,
) -> Result<(), GitError> {
    let failed = |err: gix::Error| {
        gitoxide_error(
            &Secrets::default(),
            "could not seed the push repository",
            &err,
        )
    };
    let push_repo = gix::ThreadSafeRepository::init_opts(
        &paths.push_repo,
        gix::create::Kind::Bare,
        gix::create::Options::default(),
        gix::open::Options::isolated(),
    )
    .map_err(failed)?
    .to_thread_local();

    let src_objects = paths.checkout.join(".git").join("objects");
    let dst_objects = paths.push_repo.join("objects");
    copy_objects_dir(&src_objects, &dst_objects).map_err(|err| {
        GitError::Io(format!(
            "could not copy the clone's objects into {}: {err}",
            dst_objects.display()
        ))
    })?;
    if !push_repo.has_object(base) {
        return Err(GitError::Gitoxide(
            "the clone's objects don't hold the base commit".to_owned(),
        ));
    }
    push_repo
        .edit_reference(RefEdit::update(
            base_ref,
            base,
            PreviousValue::MustNotExist,
            "clone: the base branch",
        ))
        .map_err(failed)?;
    Ok(())
}

/// Copies packfiles (`pack/*`) and loose object fan-out directories (`[0-9a-f]{2}/*`) from a
/// freshly cloned checkout into the runner's bare push repository.
fn copy_objects_dir(src_objects: &Path, dst_objects: &Path) -> io::Result<()> {
    let src_packs = src_objects.join("pack");
    let dst_packs = dst_objects.join("pack");
    if src_packs.is_dir() {
        fs::create_dir_all(&dst_packs)?;
        for entry in fs::read_dir(&src_packs)? {
            let entry = entry?;
            if entry.file_type()?.is_file() {
                fs::copy(entry.path(), dst_packs.join(entry.file_name()))?;
            }
        }
    }

    for entry in fs::read_dir(src_objects)? {
        let entry = entry?;
        if !entry.file_type()?.is_dir() {
            continue;
        }
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if name_str.len() == 2 && name_str.bytes().all(|b| b.is_ascii_hexdigit()) {
            let dst_fanout = dst_objects.join(&name);
            fs::create_dir_all(&dst_fanout)?;
            for obj in fs::read_dir(entry.path())? {
                let obj = obj?;
                if obj.file_type()?.is_file() {
                    fs::copy(obj.path(), dst_fanout.join(obj.file_name()))?;
                }
            }
        }
    }
    Ok(())
}

/// Refuses a checkout whose objects could come from anywhere else, or whose `.git` could hang the
/// runner or exhaust its memory: `.git` and `.git/objects` must be real directories, there must
/// be no `commondir`, no alternates and no multi-pack-index, everything under `.git` must be a
/// regular file or a real directory, and no file that gitoxide reads whole during a copy may be
/// over 16 MiB: the configuration, `HEAD`, the loose refs, `packed-refs`, `shallow`, and the files
/// where gitoxide guesses at a missing session branch.
pub fn check_checkout(checkout: &Path) -> Result<(), GitError> {
    check_checkout_within(checkout, MAX_GIT_ENTRIES, MAX_GIT_FILE_BYTES)
}

/// [`check_checkout`], walking at most `max_entries` entries under `.git`, and allowing files
/// that gitoxide reads whole up to `max_file_bytes`.
fn check_checkout_within(
    checkout: &Path,
    max_entries: usize,
    max_file_bytes: u64,
) -> Result<(), GitError> {
    let dot_git = checkout.join(".git");
    real_directory(&dot_git, ".git")?;
    real_directory(&dot_git.join("objects"), ".git/objects")?;
    let objects = dot_git.join("objects");
    // A multi-pack-index names its packs by paths that gitoxide joins to the pack directory as
    // they are, so `..` or an absolute path takes it anywhere.
    for (path, name) in [
        (dot_git.join("commondir"), ".git/commondir"),
        (
            objects.join("info").join("alternates"),
            ".git/objects/info/alternates",
        ),
        (
            objects.join("pack").join("multi-pack-index"),
            ".git/objects/pack/multi-pack-index",
        ),
        (
            objects.join("pack").join("multi-pack-index.d"),
            ".git/objects/pack/multi-pack-index.d",
        ),
    ] {
        match fs::symlink_metadata(&path) {
            Err(err) if err.kind() == io::ErrorKind::NotFound => {}
            Ok(_) => return Err(GitError::UnsafeCheckout(format!("{name} exists"))),
            Err(err) => {
                return Err(GitError::UnsafeCheckout(format!(
                    "{name} can't be checked: {err}"
                )));
            }
        }
    }
    only_files_and_directories(checkout, &dot_git, max_entries)?;
    read_whole_files_fit(checkout, &dot_git, max_entries, max_file_bytes)
}

/// Refuses anything under `.git` that isn't a regular file or a real directory, without opening or
/// following it: links and junctions could point the runner at other files, and a FIFO, socket or
/// device could hang it. The walk loops instead of recursing, because the agent decides how deep
/// `.git` goes, and it stops past `max_entries`.
fn only_files_and_directories(
    checkout: &Path,
    dot_git: &Path,
    max_entries: usize,
) -> Result<(), GitError> {
    let mut directories = vec![dot_git.to_path_buf()];
    let mut entries = 0_usize;
    while let Some(directory) = directories.pop() {
        let unreadable = |err: io::Error| {
            unsafe_checkout(|out| {
                write_shown(out, checkout, &directory)?;
                write!(out, " can't be read: {err}")
            })
        };
        for entry in fs::read_dir(&directory).map_err(unreadable)? {
            let entry = entry.map_err(unreadable)?;
            entries += 1;
            if entries > max_entries {
                return Err(GitError::UnsafeCheckout(format!(
                    ".git holds more than {max_entries} entries"
                )));
            }
            let path = entry.path();
            // A directory entry's metadata never follows a link, on any platform.
            let metadata = entry.metadata().map_err(|err| {
                unsafe_checkout(|out| {
                    write_shown(out, checkout, &path)?;
                    write!(out, " can't be read: {err}")
                })
            })?;
            if is_real_directory(&metadata) {
                directories.push(path);
            } else if !is_regular_file(&metadata) {
                return Err(unsafe_checkout(|out| {
                    write_shown(out, checkout, &path)?;
                    out.write_str(" is not a regular file or directory")
                }));
            }
        }
    }
    Ok(())
}

/// What gitoxide reads whole under `.git` while it copies, named as gitoxide opens it. `refs`
/// holds the loose refs, each read whole, and `tags`, `heads` and `remotes` hold the names that
/// gitoxide guesses when the session branch is missing.
///
/// - `config` and `config.worktree`: gix `config/cache/incubate.rs:48, 90`, read at `:164`.
/// - `HEAD` and the loose refs: gix-discover `is.rs:80`, and gix-ref `store/file/find.rs:393-402`.
/// - `tags`, `heads` and `remotes`: when `refs/heads/<branch>` is missing, gix-ref's lookup puts
///   `tags/`, `heads/` and `remotes/` in front of it, then tries `remotes/refs/heads/<branch>/HEAD`
///   (`store/file/find.rs:174-212`). A name that starts with `refs/` gets no `refs/` in front
///   (`name.rs:70-92`), and a name in no category is found under `.git` (`fullname.rs:164-166`,
///   `store/file/find.rs:318`), where it's read like any loose ref. [`session_head`] refuses
///   whatever such a guess finds, but only after gitoxide has read it.
/// - `packed-refs`: gix-ref `store/file/packed.rs:57`, read or mapped at
///   `store/packed/buffer.rs:77-90`, and copied into memory at `:24-60` unless sorted.
/// - `shallow`: gix `repository/shallow.rs:39-45`, read at gix-shallow `lib.rs:53-56`.
///
/// gix-discover reads at most 64 KiB of `commondir` and `gitdir` (`path.rs:21`), and gix-odb maps
/// loose objects, packs and indices, checking an object's size against the allocation limit
/// before it inflates it (`store_impls/loose/find.rs:133, 187-208`).
const READ_WHOLE: [&str; 9] = [
    "config",
    "config.worktree",
    "HEAD",
    "refs",
    "tags",
    "heads",
    "remotes",
    "packed-refs",
    "shallow",
];

/// Refuses any file at or under the [`READ_WHOLE`] paths that is larger than `max_file_bytes`, as
/// it could exhaust the runner's memory. Looking up the paths that gitoxide opens lets the OS find
/// the files exactly as it finds them for gitoxide, however their names are spelled on disk: APFS
/// and HFS+ fold far more than ASCII case. Sizes come from the files themselves, never from a
/// directory listing, which NTFS doesn't update when a file grows through another of its hard
/// links. The walk is bounded like [`only_files_and_directories`].
fn read_whole_files_fit(
    checkout: &Path,
    dot_git: &Path,
    max_entries: usize,
    max_file_bytes: u64,
) -> Result<(), GitError> {
    let mut paths: Vec<_> = READ_WHOLE.iter().map(|name| dot_git.join(name)).collect();
    let mut entries = 0_usize;
    while let Some(path) = paths.pop() {
        let unreadable = |err: io::Error| {
            unsafe_checkout(|out| {
                write_shown(out, checkout, &path)?;
                write!(out, " can't be read: {err}")
            })
        };
        let metadata = match fs::symlink_metadata(&path) {
            Err(err) if err.kind() == io::ErrorKind::NotFound => continue,
            metadata => metadata.map_err(unreadable)?,
        };
        if is_real_directory(&metadata) {
            for entry in fs::read_dir(&path).map_err(unreadable)? {
                entries += 1;
                if entries > max_entries {
                    return Err(GitError::UnsafeCheckout(format!(
                        ".git holds more than {max_entries} entries"
                    )));
                }
                paths.push(entry.map_err(unreadable)?.path());
            }
        } else if !is_regular_file(&metadata) {
            return Err(unsafe_checkout(|out| {
                write_shown(out, checkout, &path)?;
                out.write_str(" is not a regular file or directory")
            }));
        } else if metadata.len() > max_file_bytes {
            return Err(unsafe_checkout(|out| {
                write_shown(out, checkout, &path)?;
                write!(out, " is larger than {max_file_bytes} bytes")
            }));
        }
    }
    Ok(())
}

/// Writes `path` relative to the checkout into `out`, with `/` between its parts and any control
/// characters escaped, since the agent chose the names. Stops as soon as `out` fills.
fn write_shown(out: &mut Bounded, checkout: &Path, path: &Path) -> fmt::Result {
    let relative = path.strip_prefix(checkout).unwrap_or(path);
    for (index, part) in relative.components().enumerate() {
        if index > 0 {
            out.write_char('/')?;
        }
        let part = part.as_os_str().to_string_lossy();
        for ch in part.escape_debug() {
            out.write_char(ch)?;
        }
    }
    Ok(())
}

fn unsafe_checkout(write: impl FnOnce(&mut Bounded) -> fmt::Result) -> GitError {
    GitError::UnsafeCheckout(bounded_text(&Secrets::default(), write))
}

/// A directory itself, not a link to one, nor a junction.
fn real_directory(path: &Path, name: &str) -> Result<(), GitError> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if is_real_directory(&metadata) => Ok(()),
        Ok(metadata) if metadata.file_type().is_symlink() => {
            Err(GitError::UnsafeCheckout(format!("{name} is a link")))
        }
        Ok(_) => Err(GitError::UnsafeCheckout(format!(
            "{name} is not a real directory"
        ))),
        Err(err) => Err(GitError::UnsafeCheckout(format!(
            "{name} can't be read: {err}"
        ))),
    }
}

fn is_real_directory(metadata: &fs::Metadata) -> bool {
    metadata.is_dir() && !is_reparse_point(metadata)
}

fn is_regular_file(metadata: &fs::Metadata) -> bool {
    metadata.is_file() && !is_reparse_point(metadata)
}

/// Any reparse point: links and junctions, but also the FIFOs, sockets and devices that WSL
/// leaves on Windows drives, which Rust reports as plain files.
#[cfg(windows)]
fn is_reparse_point(metadata: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(not(windows))]
fn is_reparse_point(_: &fs::Metadata) -> bool {
    false
}

/// Copies the session branch's new commits, and the trees and blobs they need, from the
/// checkout into the push repository, which then points `session_branch` at the head.
///
/// gitoxide reads the checkout without trusting any of its configuration, nor its commit-graph,
/// replace refs and multi-pack-index. Every object is checked against its ID before anything in
/// it is trusted. Whether the head descends from the base is decided in the push repository,
/// whose objects are the clone's or checked copies, never on the checkout's own.
pub fn copy_new_objects(
    paths: &SessionPaths,
    session_branch: &str,
    base_commit: &str,
    limits: PushLimits,
) -> Result<Copied, GitError> {
    copy_new_objects_within(
        paths,
        session_branch,
        base_commit,
        limits,
        MAX_GIT_FILE_BYTES,
    )
}

/// [`copy_new_objects`], allowing files that gitoxide reads whole up to `max_file_bytes`.
fn copy_new_objects_within(
    paths: &SessionPaths,
    session_branch: &str,
    base_commit: &str,
    limits: PushLimits,
    max_file_bytes: u64,
) -> Result<Copied, GitError> {
    check_checkout_within(&paths.checkout, MAX_GIT_ENTRIES, max_file_bytes)?;
    let branch = branch_ref(session_branch)?;
    let base = object_id(base_commit)?;
    let failed = |err: gix::Error| {
        gitoxide_error(
            &Secrets::default(),
            "could not copy the session's commits",
            &err,
        )
    };
    let checkout = open_checkout(&paths.checkout, limits).map_err(failed)?;
    let push_repo = gix::open::Options::isolated()
        .open(&paths.push_repo)
        .map_err(failed)?;

    let head = session_head(&checkout, &branch)?;
    let mut copier = Copier {
        source: &checkout,
        target: &push_repo,
        limits,
        objects: 0,
        bytes: 0,
        seen_trees: HashSet::new(),
        seen_blobs: HashSet::new(),
    };
    copier.commits(head)?;
    // A refused copy leaves its objects in the push repository: checked, and unreachable.
    if !push_repo.is_ancestor(base, head).map_err(failed)? {
        return Err(GitError::NotDescendant);
    }

    push_repo
        .edit_reference(RefEdit::update(
            branch,
            head,
            PreviousValue::Any,
            "copy: the session branch",
        ))
        .map_err(failed)?;
    Ok(Copied {
        head: head.to_string(),
        objects: copier.objects,
        bytes: copier.bytes,
    })
}

/// The commit that the session branch names itself. A missing branch is an error, whatever the
/// agent left where gitoxide guesses at it. A symbolic branch is refused: even gitoxide's bounded
/// chain of names can name any file under `.git`, which it reads whole. So is anything but a
/// commit: gitoxide peels tags without a limit, and checks no object against its ID.
fn session_head(checkout: &gix::Repository, branch: &FullName) -> Result<ObjectId, GitError> {
    let failed = |err: gix::Error| {
        gitoxide_error(
            &Secrets::default(),
            "could not read the session branch",
            &err,
        )
    };
    // gitoxide has no lookup of one exact loose ref: every lookup tries the exact name, loose then
    // packed, and guesses at others only when it's missing (gix-ref `store/file/find.rs:146-212`),
    // so the reference it returns is the branch only if the name matches.
    let reference = checkout
        .try_find_reference(branch.as_bstr())
        .map_err(failed)?
        .filter(|reference| reference.name().as_bstr() == branch.as_bstr())
        .ok_or_else(|| {
            GitError::Gitoxide(format!(
                "the session branch {} doesn't exist",
                branch.as_bstr()
            ))
        })?;
    let head = match reference.target() {
        TargetRef::Object(id) => id.to_owned(),
        TargetRef::Symbolic(_) => {
            return Err(GitError::UnsafeCheckout(
                "the session branch is a symbolic reference".to_owned(),
            ));
        }
    };
    let kind = checkout.find_header(head).map_err(failed)?.kind();
    if kind != Kind::Commit {
        return Err(GitError::UnsafeCheckout(format!(
            "the session branch points at a {kind}, not a commit"
        )));
    }
    Ok(head)
}

/// Opens the checkout to read objects and refs, trusting none of its configuration: isolated
/// options, so no include files, and reduced trust, so its own settings name no paths or
/// commands. The agent can write the commit-graph, replace refs and a multi-pack-index too, so
/// none is used. Reduced trust caps each allocation at 16 MiB by default; one object may take the
/// push's whole byte budget instead, when that's larger.
fn open_checkout(checkout: &Path, limits: PushLimits) -> gix::Result<gix::Repository> {
    let default_limit = gix::config::tree::gitoxide::Objects::ALLOC_LIMIT_IF_REDUCED_TRUST_DEFAULT;
    let alloc_limit = limits.max_bytes.max(default_limit as u64);
    gix::open::Options::isolated()
        .with_enforced_trust(gix::sec::Trust::Reduced)
        .config_overrides([
            "core.commitGraph=false".to_owned(),
            "core.useReplaceRefs=false".to_owned(),
            "core.multiPackIndex=false".to_owned(),
            format!("gitoxide.objects.allocLimit={alloc_limit}"),
        ])
        .open(checkout.join(".git"))
}

/// Copies objects that the push repository lacks, counting them against the limits.
struct Copier<'a> {
    source: &'a gix::Repository,
    target: &'a gix::Repository,
    limits: PushLimits,
    objects: u32,
    bytes: u64,
    seen_trees: HashSet<ObjectId>,
    seen_blobs: HashSet<ObjectId>,
}

impl Copier<'_> {
    /// Copies the commits that the push repository lacks, from `head` down. Each is counted and
    /// checked against its ID as it's read, before its parents are trusted, and written after its
    /// parents and its tree, so a commit in the push repository always has its whole history
    /// there. The walk stops at commits the push repository has, and loops instead of recursing.
    fn commits(&mut self, head: ObjectId) -> Result<(), GitError> {
        enum Step {
            Visit(ObjectId),
            Write {
                commit: ObjectId,
                tree: ObjectId,
                data: Vec<u8>,
            },
        }
        let mut visited = HashSet::new();
        let mut steps = vec![Step::Visit(head)];
        while let Some(step) = steps.pop() {
            match step {
                Step::Visit(commit) => {
                    if !visited.insert(commit) || self.target.has_object(commit) {
                        continue;
                    }
                    let data = self.read(commit, Kind::Commit)?;
                    let (tree, parents) = {
                        let decoded = CommitRef::from_bytes(&data, self.source.object_hash())
                            .map_err(read_failed)?;
                        let mut unique = HashSet::new();
                        let parents: Vec<_> = decoded
                            .parents()
                            .filter(|parent| !visited.contains(parent) && unique.insert(*parent))
                            .collect();
                        (decoded.tree(), parents)
                    };
                    steps.push(Step::Write { commit, tree, data });
                    steps.extend(parents.into_iter().rev().map(Step::Visit));
                }
                Step::Write { commit, tree, data } => {
                    self.tree(tree)?;
                    self.write(commit, Kind::Commit, &data)?;
                }
            }
        }
        Ok(())
    }

    /// Counts the object from its header, then reads it, so nothing past a limit is ever read. It's
    /// kept only if it's the kind it should be and hashes to its ID: gitoxide checks neither.
    fn read(&mut self, id: ObjectId, kind: Kind) -> Result<Vec<u8>, GitError> {
        let header = self.source.find_header(id).map_err(read_failed)?;
        if header.kind() != kind {
            return Err(corrupt(id, kind));
        }
        self.objects = self.objects.saturating_add(1);
        self.bytes = self.bytes.saturating_add(header.size());
        if self.objects > self.limits.max_objects || self.bytes > self.limits.max_bytes {
            return Err(GitError::TooLarge {
                objects: self.objects,
                bytes: self.bytes,
            });
        }
        let object = self.source.find_object(id).map_err(read_failed)?;
        if object.kind != kind {
            return Err(corrupt(id, kind));
        }
        let data = object.detach().data;
        let hashed =
            gix::objs::compute_hash(self.target.object_hash(), kind, &data).map_err(read_failed)?;
        if hashed != id {
            return Err(corrupt(id, kind));
        }
        Ok(data)
    }

    /// Writes an object that [`Self::read`] checked.
    fn write(&self, id: ObjectId, kind: Kind, data: &[u8]) -> Result<(), GitError> {
        self.target.objects.write_buf(kind, data).map_err(|err| {
            gitoxide_error(
                &Secrets::default(),
                &format!("could not write {id} into the push repository"),
                &err,
            )
        })?;
        Ok(())
    }

    /// Copies a tree and everything in it that the push repository lacks, children before their
    /// tree, so a tree that's present always has all of its contents. Submodule commits are
    /// skipped. It loops instead of recursing, because the agent decides how deep trees go.
    fn tree(&mut self, root: ObjectId) -> Result<(), GitError> {
        enum Step {
            Visit(ObjectId),
            Write(ObjectId, Vec<u8>),
        }
        let mut steps = vec![Step::Visit(root)];
        while let Some(step) = steps.pop() {
            let id = match step {
                Step::Write(id, data) => {
                    self.write(id, Kind::Tree, &data)?;
                    continue;
                }
                Step::Visit(id) => id,
            };
            if !self.seen_trees.insert(id) || self.target.has_object(id) {
                continue;
            }
            let data = self.read(id, Kind::Tree)?;
            let mut subtrees = Vec::new();
            let mut unique_subtrees = HashSet::new();
            for entry in TreeRefIter::from_bytes(&data, self.source.object_hash()) {
                let entry = entry.map_err(read_failed)?;
                match entry.mode.kind() {
                    EntryKind::Tree => {
                        let oid = entry.oid.to_owned();
                        if !self.seen_trees.contains(&oid) && unique_subtrees.insert(oid) {
                            subtrees.push(oid);
                        }
                    }
                    EntryKind::Blob | EntryKind::BlobExecutable | EntryKind::Link => {
                        self.blob(entry.oid.to_owned())?;
                    }
                    EntryKind::Commit => {}
                }
            }
            steps.push(Step::Write(id, data));
            steps.extend(subtrees.into_iter().map(Step::Visit));
        }
        Ok(())
    }

    fn blob(&mut self, id: ObjectId) -> Result<(), GitError> {
        if !self.seen_blobs.insert(id) || self.target.has_object(id) {
            return Ok(());
        }
        let data = self.read(id, Kind::Blob)?;
        self.write(id, Kind::Blob, &data)
    }
}

fn read_failed(err: gix::Error) -> GitError {
    gitoxide_error(
        &Secrets::default(),
        "could not read the checkout's objects",
        &err,
    )
}

fn corrupt(id: ObjectId, kind: Kind) -> GitError {
    GitError::Gitoxide(format!(
        "the checkout's object {id} is not the {kind} it should be"
    ))
}

/// Pushes `head` from the push repository to `refs/heads/<session_branch>` at `url`, with the
/// host's git in a cleared environment: no system or global configuration, no hooks, no
/// credential helpers, no redirects and no other protocol. It's never forced.
///
/// Over HTTPS with a token, the token travels in an `Authorization` header that git reads from
/// its environment, never from its arguments. `git_home` is a directory of the runner's own.
pub fn push(
    push_repo: &Path,
    url: &str,
    protocol: Protocol,
    head: &str,
    session_branch: &str,
    token: Option<&SecretToken>,
    git_home: &Path,
) -> Result<(), GitError> {
    protocol.check(url)?;
    let head = object_id(head)?;
    let branch = branch_ref(session_branch)?;
    let (major, minor, patch) = host_git_version()?;
    if (major, minor, patch) < OLDEST_GIT {
        return Err(GitError::GitTooOld(major, minor, patch));
    }
    prepare_git_home(git_home)
        .map_err(|err| GitError::Io(format!("could not prepare {}: {err}", git_home.display())))?;

    let secrets = Secrets::new(token);
    let header = match (protocol, &secrets.basic) {
        (Protocol::Https, Some(basic)) => {
            let mut header = Zeroizing::new(String::from("Authorization: Basic "));
            header.push_str(basic);
            Some(header)
        }
        _ => None,
    };
    let no_hooks = git_home.join(NO_HOOKS);
    let allowed = format!("protocol.{}.allow", protocol.scheme());
    let mut config: Vec<(&str, &OsStr)> = vec![
        ("core.hooksPath", no_hooks.as_os_str()),
        ("credential.helper", OsStr::new("")),
        ("http.followRedirects", OsStr::new("false")),
        ("push.recurseSubmodules", OsStr::new("no")),
        ("protocol.allow", OsStr::new("never")),
        (&allowed, OsStr::new("always")),
    ];
    if let Some(header) = &header {
        config.push(("http.extraHeader", OsStr::new(header.as_str())));
    }

    let mut command = git_command(git_home);
    command
        .current_dir(push_repo)
        .arg("--git-dir")
        .arg(push_repo)
        .args(["push", "--porcelain", "--no-verify", url])
        .arg(format!("{head}:{branch}"))
        .env("GIT_CONFIG_COUNT", config.len().to_string());
    for (index, (key, value)) in config.iter().enumerate() {
        command
            .env(format!("GIT_CONFIG_KEY_{index}"), key)
            .env(format!("GIT_CONFIG_VALUE_{index}"), value);
    }

    let (status, stdout, stderr) = run_keeping_output(&mut command)
        .map_err(|err| GitError::HostGit(format!("could not run git push: {err}")))?;
    if let Some(reason) = rejection(stdout.whole_lines()) {
        return Err(GitError::Rejected(bounded_text(&secrets, |out| {
            write_lossy(out, reason)
        })));
    }
    if !status.success() {
        return Err(GitError::Push(bounded_text(&secrets, |out| {
            stderr.write_to(out)
        })));
    }
    Ok(())
}

/// git's reason from the first porcelain line that starts with `!`: `!`, a tab, `<from>:<to>`, a
/// tab, then the summary and the reason.
fn rejection(porcelain: &[u8]) -> Option<&[u8]> {
    porcelain.split(|byte| *byte == b'\n').find_map(|line| {
        let rest = line.strip_prefix(b"!")?;
        let reason = rest.splitn(3, |byte| *byte == b'\t').nth(2).unwrap_or(rest);
        Some(reason.trim_ascii())
    })
}

/// The first [`MAX_GIT_OUTPUT`] bytes of a stream, and whether it held more.
struct Kept {
    bytes: Zeroizing<Vec<u8>>,
    cut: bool,
}

impl Kept {
    /// The bytes up to the end of the last whole line, if the stream was cut: a line cut short
    /// might end in part of a secret, which redaction can't recognize.
    fn whole_lines(&self) -> &[u8] {
        if !self.cut {
            return &self.bytes;
        }
        let end = self
            .bytes
            .iter()
            .rposition(|byte| *byte == b'\n')
            .map_or(0, |newline| newline + 1);
        &self.bytes[..end]
    }

    /// Writes the whole lines as text, trimmed, failing if the stream held more.
    fn write_to(&self, out: &mut Bounded) -> fmt::Result {
        write_lossy(out, self.whole_lines().trim_ascii())?;
        if self.cut { Err(fmt::Error) } else { Ok(()) }
    }
}

/// Runs `command`, keeping the first [`MAX_GIT_OUTPUT`] bytes of each stream that it prints.
fn run_keeping_output(command: &mut Command) -> io::Result<(ExitStatus, Kept, Kept)> {
    let mut child = command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let stdout = child.stdout.take().expect("stdout is piped");
    let stderr = child.stderr.take().expect("stderr is piped");
    let stderr = match thread::Builder::new()
        .name("git-stderr".to_owned())
        .spawn(move || keep_first(stderr))
    {
        Ok(handle) => handle,
        Err(err) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(err);
        }
    };
    let stdout = keep_first(stdout);
    let stderr = stderr
        .join()
        .unwrap_or_else(|_| Err(io::Error::other("reading git's errors panicked")));
    let status = child.wait()?;
    Ok((status, stdout?, stderr?))
}

/// Reads `stream` to its end, keeping only its first [`MAX_GIT_OUTPUT`] bytes: git never blocks on
/// a full pipe, and the runner never holds more.
fn keep_first(mut stream: impl Read) -> io::Result<Kept> {
    let mut bytes = Zeroizing::new(Vec::new());
    stream
        .by_ref()
        .take(MAX_GIT_OUTPUT)
        .read_to_end(&mut bytes)?;
    let cut = io::copy(&mut stream, &mut io::sink())? > 0;
    Ok(Kept { bytes, cut })
}

/// Writes `bytes` as text, with U+FFFD for each run that isn't UTF-8, as
/// `String::from_utf8_lossy` does, without building the whole string first.
fn write_lossy(out: &mut Bounded, bytes: &[u8]) -> fmt::Result {
    for chunk in bytes.utf8_chunks() {
        out.write_str(chunk.valid())?;
        if !chunk.invalid().is_empty() {
            out.write_char(char::REPLACEMENT_CHARACTER)?;
        }
    }
    Ok(())
}

/// Reads `git --version` output, such as `git version 2.47.1.windows.2`, as `(2, 47, 1)`.
pub fn parse_git_version(output: &str) -> Option<(u32, u32, u32)> {
    let version = output
        .trim()
        .strip_prefix("git version ")?
        .split_whitespace()
        .next()?;
    let mut parts = version.split('.');
    let mut part = || parts.next()?.parse::<u32>().ok();
    Some((part()?, part()?, part()?))
}

/// The version of the git on `PATH`, which pushes.
pub fn host_git_version() -> Result<(u32, u32, u32), GitError> {
    let (status, stdout, stderr) = run_keeping_output(inherited_git_command().arg("--version"))
        .map_err(|err| GitError::HostGit(format!("could not run git: {err}")))?;
    if !status.success() {
        return Err(GitError::HostGit(bounded_text(
            &Secrets::default(),
            |out| {
                out.write_str("git --version failed: ")?;
                stderr.write_to(out)
            },
        )));
    }
    let printed = String::from_utf8_lossy(&stdout.bytes);
    parse_git_version(&printed).ok_or_else(|| {
        GitError::HostGit(bounded_text(&Secrets::default(), |out| {
            write!(
                out,
                "could not read git's version from {:?}",
                printed.trim()
            )
        }))
    })
}

/// `factory/<run>/<piece>`, with `-<attempt>` from the second attempt on.
pub fn session_branch(run: &str, piece: &str, attempt: u32) -> String {
    if attempt >= 2 {
        format!("factory/{run}/{piece}-{attempt}")
    } else {
        format!("factory/{run}/{piece}")
    }
}

/// `refs/heads/<branch>`, if git would accept it.
fn branch_ref(branch: &str) -> Result<FullName, GitError> {
    FullName::try_from(format!("refs/heads/{branch}").as_str())
        .map_err(|_| GitError::Invalid(format!("{branch:?} is not a valid branch name")))
}

fn object_id(hex: &str) -> Result<ObjectId, GitError> {
    ObjectId::from_hex(hex.as_bytes())
        .map_err(|_| GitError::Invalid(format!("{hex:?} is not a full object ID")))
}

/// The token and its Base64 forms, to remove from anything captured before it's used.
#[derive(Default)]
struct Secrets<'a> {
    token: Option<&'a str>,
    /// `base64(token)` in case a transport or error quotes it directly.
    token_base64: Option<Zeroizing<String>>,
    /// `base64("x-access-token:" + token)`, for an `Authorization: Basic` header.
    basic: Option<Zeroizing<String>>,
}

impl<'a> Secrets<'a> {
    fn new(token: Option<&'a SecretToken>) -> Secrets<'a> {
        let token = token
            .map(SecretToken::expose)
            .filter(|token| !token.is_empty());
        let token_base64 = token.map(|token| Zeroizing::new(STANDARD.encode(token.as_bytes())));
        let basic = token.map(|token| {
            let mut plain =
                Zeroizing::new(String::with_capacity(TOKEN_USER.len() + 1 + token.len()));
            plain.push_str(TOKEN_USER);
            plain.push(':');
            plain.push_str(token);
            Zeroizing::new(STANDARD.encode(plain.as_bytes()))
        });
        Secrets {
            token,
            token_base64,
            basic,
        }
    }

    /// Longest Base64 forms first, then raw token.
    fn all(&self) -> Vec<&str> {
        [
            self.basic.as_deref().map(String::as_str),
            self.token_base64.as_deref().map(String::as_str),
            self.token,
        ]
        .into_iter()
        .flatten()
        .collect()
    }
}

/// Scrubs `token`, `base64(token)`, and `base64("x-access-token:" + token)` from `text` and
/// bounds the result to [`MAX_ERROR_TEXT`].
pub(crate) fn scrub_secret_text(token: Option<&SecretToken>, text: &str) -> String {
    let secrets = Secrets::new(token);
    bounded_text(&secrets, |out| out.write_str(text))
}

/// Text written up to `limit` bytes, cut on a character boundary. Past the limit it refuses
/// everything, so whatever formats into it stops instead of building the rest.
struct Bounded {
    text: String,
    limit: usize,
    cut: bool,
}

impl Bounded {
    fn new(limit: usize) -> Bounded {
        Bounded {
            text: String::new(),
            limit,
            cut: false,
        }
    }
}

impl fmt::Write for Bounded {
    fn write_str(&mut self, text: &str) -> fmt::Result {
        if self.cut {
            return Err(fmt::Error);
        }
        let room = self.limit - self.text.len();
        if text.len() <= room {
            self.text.push_str(text);
            return Ok(());
        }
        let mut end = room;
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        self.text.push_str(&text[..end]);
        self.cut = true;
        Err(fmt::Error)
    }
}

/// The text that `write` makes, at most [`MAX_ERROR_TEXT`] bytes of it, with every secret
/// replaced by `***`. Past the bound, or if `write` fails because its text was cut short, it ends
/// with [`TRUNCATED`], after a cut on a character boundary. Writing stops shortly after the bound,
/// so the rest is never built. Secrets are replaced before the cut: one that starts before the
/// cut is whole in what was kept.
fn bounded_text(secrets: &Secrets, write: impl FnOnce(&mut Bounded) -> fmt::Result) -> String {
    let secrets = secrets.all();
    let longest = secrets.iter().map(|secret| secret.len()).max().unwrap_or(0);
    // Room for a secret that starts just before the cut, and for a character cut short.
    let mut kept = Bounded::new(MAX_ERROR_TEXT + longest + 4);
    let failed = write(&mut kept).is_err();
    let text = kept.text.as_str();
    let mut bounded = String::with_capacity(MAX_ERROR_TEXT + TRUNCATED.len());
    let mut cut = kept.cut || failed;
    let mut at = 0;
    while at < text.len() {
        let rest = &text[at..];
        let (piece, used) = match secrets.iter().find(|secret| rest.starts_with(**secret)) {
            Some(secret) => ("***", secret.len()),
            None => {
                let next = rest.chars().next().map_or(1, char::len_utf8);
                (&rest[..next], next)
            }
        };
        if at >= MAX_ERROR_TEXT || bounded.len() + piece.len() > MAX_ERROR_TEXT {
            cut = true;
            break;
        }
        bounded.push_str(piece);
        at += used;
    }
    if cut {
        bounded.push_str(TRUNCATED);
    }
    bounded
}

/// A gitoxide error, after `action`, as [`bounded_text`] with `secrets` makes it.
fn gitoxide_error(
    secrets: &Secrets,
    action: &str,
    err: &(dyn std::error::Error + 'static),
) -> GitError {
    GitError::Gitoxide(bounded_text(secrets, |out| {
        write!(out, "{action}: ")?;
        describe(out, err)
    }))
}

/// Writes an error and its causes on one line, skipping a cause that the line already holds.
fn describe(out: &mut Bounded, err: &(dyn std::error::Error + 'static)) -> fmt::Result {
    write!(out, "{err}")?;
    let mut source = err.source();
    while let Some(cause) = source {
        let mut cause_text = Bounded::new(out.limit);
        // An error only means that the cause was cut, and then it can't fit anyway.
        let _ = write!(cause_text, "{cause}");
        if !out.text.contains(cause_text.text.as_str()) {
            write!(out, ": {}", cause_text.text)?;
        }
        source = cause.source();
    }
    Ok(())
}

/// Makes sure `git_home` holds an empty global configuration file and an empty hook directory.
fn prepare_git_home(git_home: &Path) -> io::Result<()> {
    fs::create_dir_all(git_home)?;
    fs::write(git_home.join(EMPTY_CONFIG), b"")?;
    let no_hooks = git_home.join(NO_HOOKS);
    match fs::read_dir(&no_hooks).map(|mut entries| entries.next().is_none()) {
        Ok(true) => Ok(()),
        Ok(false) => {
            fs::remove_dir_all(&no_hooks)?;
            fs::create_dir(&no_hooks)
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => fs::create_dir(&no_hooks),
        Err(err) => Err(err),
    }
}

/// The host's git in a cleared environment: only `PATH` (and on Windows `SYSTEMROOT` and
/// `WINDIR`) is inherited, `HOME` is `git_home`, the system and global configuration are off,
/// and git never prompts.
fn git_command(git_home: &Path) -> Command {
    let mut command = inherited_git_command();
    command
        .env("HOME", git_home)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", git_home.join(EMPTY_CONFIG))
        .env("GIT_TERMINAL_PROMPT", "0");
    command
}

/// The host's git, with only [`INHERITED_VARIABLES`] in its environment and no input.
fn inherited_git_command() -> Command {
    let mut command = Command::new("git");
    command.env_clear().stdin(Stdio::null());
    for name in INHERITED_VARIABLES {
        if let Some(value) = env::var_os(name) {
            command.env(name, value);
        }
    }
    command
}

#[cfg(test)]
mod tests;
