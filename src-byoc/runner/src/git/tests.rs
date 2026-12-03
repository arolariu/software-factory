use std::{
    fmt::Write as _,
    fs,
    net::TcpListener,
    path::{Path, PathBuf},
    sync::mpsc,
    thread,
    time::Duration,
};

use base64::{Engine, engine::general_purpose::STANDARD};
use gix::objs::{Kind, Write as _};
use tempfile::TempDir;

use super::{
    Cloned, Copied, GitError, MAX_ERROR_TEXT, MAX_GIT_ENTRIES, MAX_GIT_FILE_BYTES, Protocol,
    PushLimits, Secrets, TRUNCATED, bounded_text, check_checkout, check_checkout_within, clone,
    copy_new_objects, copy_new_objects_within, git_command, object_id, parse_git_version,
    prepare_git_home, push, session_branch, unsafe_checkout, write_shown,
};
use crate::{
    paths::{SessionPaths, session_paths},
    token::SecretToken,
};

const BRANCH: &str = "factory/r1/p1";

/// Runs the host's git in `dir`, in the same cleared environment as `push`, as a fixed author.
fn fixture_git(git_home: &Path, dir: &Path, args: &[&str]) -> String {
    let output = git_command(git_home)
        .current_dir(dir)
        .args([
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "-c",
            "init.defaultBranch=main",
            "-c",
            "core.autocrlf=false",
        ])
        .args(args)
        .output()
        .expect("the host's git runs");
    assert!(
        output.status.success(),
        "git {args:?} failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout)
        .expect("git printed UTF-8")
        .trim()
        .to_owned()
}

/// Writes `files` into the worktree at `dir`, and commits them all.
fn commit_files(git_home: &Path, dir: &Path, files: &[(&str, &str)], message: &str) -> String {
    for (name, contents) in files {
        let path = dir.join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, contents).unwrap();
    }
    fixture_git(git_home, dir, &["add", "--all"]);
    fixture_git(git_home, dir, &["commit", "--quiet", "-m", message]);
    fixture_git(git_home, dir, &["rev-parse", "HEAD"])
}

fn forward_slashes(path: &Path) -> String {
    path.to_str().expect("a UTF-8 path").replace('\\', "/")
}

fn file_url(path: &Path) -> String {
    let path = forward_slashes(path);
    if path.starts_with('/') {
        format!("file://{path}")
    } else {
        format!("file:///{path}")
    }
}

/// A bare remote whose `main` has two commits, and a session's paths, not cloned yet.
struct Fixture {
    root: TempDir,
    git_home: PathBuf,
    remote: PathBuf,
    url: String,
    paths: SessionPaths,
}

impl Fixture {
    fn new() -> Fixture {
        let root = TempDir::new().unwrap();
        let git_home = root.path().join("git-home");
        prepare_git_home(&git_home).unwrap();
        let seed = root.path().join("seed");
        fs::create_dir(&seed).unwrap();
        fixture_git(&git_home, &seed, &["init", "--quiet"]);
        commit_files(&git_home, &seed, &[("README.md", "one\n")], "first");
        commit_files(&git_home, &seed, &[("README.md", "two\n")], "second");
        fixture_git(
            &git_home,
            root.path(),
            &["clone", "--quiet", "--bare", "seed", "remote.git"],
        );
        let remote = root.path().join("remote.git");
        let paths = session_paths(&root.path().join("data"), "s1").unwrap();
        fs::create_dir_all(&paths.root).unwrap();
        Fixture {
            url: file_url(&remote),
            root,
            git_home,
            remote,
            paths,
        }
    }

    fn clone(&self) -> Cloned {
        clone(&self.url, Protocol::File, "main", BRANCH, None, &self.paths)
            .expect("the clone works")
    }

    fn git(&self, dir: &Path, args: &[&str]) -> String {
        fixture_git(&self.git_home, dir, args)
    }

    fn commit(&self, files: &[(&str, &str)], message: &str) -> String {
        commit_files(&self.git_home, &self.paths.checkout, files, message)
    }

    fn copy(&self, base: &str) -> Result<Copied, GitError> {
        copy_new_objects(&self.paths, BRANCH, base, PushLimits::default())
    }

    fn push(&self, head: &str) -> Result<(), GitError> {
        push(
            &self.paths.push_repo,
            &self.url,
            Protocol::File,
            head,
            BRANCH,
            None,
            &self.root.path().join("push-home"),
        )
    }

    fn remote_ref(&self, name: &str) -> String {
        self.git(&self.remote, &["rev-parse", name])
    }

    fn session_refs_in_push_repo(&self) -> String {
        self.git(
            &self.paths.push_repo,
            &["for-each-ref", "refs/heads/factory"],
        )
    }
}

#[test]
fn clones_the_base_and_starts_the_session_branch() {
    let fixture = Fixture::new();
    let base = fixture.remote_ref("refs/heads/main");

    let cloned = fixture.clone();

    assert_eq!(cloned.base_commit, base);
    let checkout = &fixture.paths.checkout;
    assert_eq!(
        fixture.git(checkout, &["symbolic-ref", "HEAD"]),
        "refs/heads/factory/r1/p1"
    );
    assert_eq!(fixture.git(checkout, &["rev-parse", "HEAD"]), base);
    assert_eq!(
        fs::read_to_string(checkout.join("README.md")).unwrap(),
        "two\n"
    );
    let push_repo = &fixture.paths.push_repo;
    assert_eq!(fixture.git(push_repo, &["cat-file", "-t", &base]), "commit");
    assert_eq!(
        fixture.git(push_repo, &["rev-parse", "refs/heads/main"]),
        base
    );
}

/// URLs whose authority names a user, or a user and a password, on a closed local port.
const CREDENTIALED_URLS: [&str; 2] = [
    "https://someone@127.0.0.1:1/owner/repo.git",
    "https://someone:hunter2-secret@127.0.0.1:1/owner/repo.git",
];

/// Asserts that `error` refuses the URL without showing its user or its password.
fn assert_refused_credentials(error: GitError) {
    assert!(
        matches!(error, GitError::Invalid(_)),
        "a URL with credentials wasn't refused as invalid"
    );
    for text in [error.to_string(), format!("{error:?}")] {
        assert!(
            !text.contains("someone") && !text.contains("hunter2-secret"),
            "an error showed the URL's credentials"
        );
    }
}

#[test]
fn clone_refuses_credentials_in_the_url() {
    let fixture = Fixture::new();

    for url in CREDENTIALED_URLS {
        let refused = clone(url, Protocol::Https, "main", BRANCH, None, &fixture.paths);
        assert_refused_credentials(refused.unwrap_err());
    }
    assert!(!fixture.paths.checkout.exists(), "something was cloned");
}

#[test]
fn push_refuses_credentials_in_the_url() {
    let fixture = Fixture::new();
    let base = fixture.clone().base_commit;
    let git_home = fixture.root.path().join("push-home");

    for url in CREDENTIALED_URLS {
        let refused = push(
            &fixture.paths.push_repo,
            url,
            Protocol::Https,
            &base,
            BRANCH,
            None,
            &git_home,
        );
        assert_refused_credentials(refused.unwrap_err());
    }
}

#[test]
fn pushes_only_the_session_branch() {
    let fixture = Fixture::new();
    let base = fixture.clone().base_commit;
    let checkout = &fixture.paths.checkout;
    fixture.commit(&[("src/one.txt", "session one\n")], "session one");
    let head = fixture.commit(&[("src/two.txt", "session two\n")], "session two");
    fixture.git(checkout, &["checkout", "--quiet", "main"]);
    let local_main = fixture.commit(&[("main.txt", "local main\n")], "local main");

    let copied = fixture.copy(&base).unwrap();
    fixture.push(&copied.head).unwrap();

    // Each commit adds a blob, the `src` tree, the root tree and itself.
    let new_objects = fixture.git(
        checkout,
        &["rev-list", "--objects", &head, &format!("^{base}")],
    );
    assert_eq!(new_objects.lines().count(), 8);
    let new_bytes: u64 = new_objects
        .lines()
        .map(|line| {
            let id = line.split(' ').next().unwrap();
            fixture
                .git(checkout, &["cat-file", "-s", id])
                .parse::<u64>()
                .unwrap()
        })
        .sum();
    assert_eq!(
        (copied.head.as_str(), copied.objects, copied.bytes),
        (head.as_str(), 8, new_bytes)
    );
    assert_eq!(fixture.remote_ref("refs/heads/factory/r1/p1"), head);
    assert_eq!(fixture.remote_ref("refs/heads/main"), base);
    assert_eq!(
        fixture.git(&fixture.remote, &["for-each-ref", "--format=%(refname)"]),
        "refs/heads/factory/r1/p1\nrefs/heads/main"
    );
    let reachable = fixture.git(&fixture.remote, &["rev-list", "--all"]);
    assert!(
        !reachable.contains(&local_main),
        "the checkout's main reached the remote"
    );
}

/// Writes a shell script that records each of its runs in `markers/<name>`, and passes its input
/// through.
fn marker_script(path: &Path, markers: &Path, name: &str) -> String {
    let marker = forward_slashes(&markers.join(name));
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, format!("#!/bin/sh\necho ran >> '{marker}'\ncat\n")).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
    }
    forward_slashes(path)
}

fn markers_in(markers: &Path) -> Vec<String> {
    fs::read_dir(markers)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect()
}

#[test]
fn ignores_planted_hooks_and_config() {
    let fixture = Fixture::new();
    let base = fixture.clone().base_commit;
    let head = fixture.commit(&[("work.txt", "the agent's work\n")], "work");
    let evil = fixture.root.path().join("evil.git");
    fixture.git(
        fixture.root.path(),
        &["init", "--quiet", "--bare", "evil.git"],
    );
    let markers = TempDir::new().unwrap();
    let checkout = &fixture.paths.checkout;
    let dot_git = checkout.join(".git");
    let planted = checkout.join(".githooks");

    // Everything below is planted after the commits, as an agent could leave it.
    marker_script(
        &dot_git.join("hooks/pre-push"),
        markers.path(),
        "hook-pre-push",
    );
    marker_script(
        &dot_git.join("hooks/post-commit"),
        markers.path(),
        "hook-post-commit",
    );
    for hook in ["pre-push", "post-commit", "reference-transaction"] {
        marker_script(
            &planted.join(hook),
            markers.path(),
            &format!("hooks-path-{hook}"),
        );
    }
    let fsmonitor = marker_script(&planted.join("fsmonitor"), markers.path(), "fsmonitor");
    let included_fsmonitor = marker_script(
        &planted.join("included-fsmonitor"),
        markers.path(),
        "included-fsmonitor",
    );
    let clean = marker_script(&planted.join("clean"), markers.path(), "filter-clean");
    let smudge = marker_script(&planted.join("smudge"), markers.path(), "filter-smudge");
    let include = dot_git.join("extra.config");
    fs::write(
        &include,
        format!("[core]\n\tfsmonitor = {included_fsmonitor}\n"),
    )
    .unwrap();
    fs::write(checkout.join(".gitattributes"), "* filter=x\n").unwrap();
    // The last section is a namespace: if gitoxide obeyed the checkout's own settings, it would
    // look for the session branch under `refs/namespaces/elsewhere/`, and the copy would fail.
    let mut config = fs::read_to_string(dot_git.join("config")).unwrap();
    config.push_str(&format!(
        "[core]\n\thooksPath = {}\n\tfsmonitor = {fsmonitor}\n\
         [include]\n\tpath = {}\n\
         [filter \"x\"]\n\tclean = {clean}\n\tsmudge = {smudge}\n\
         [url \"{}\"]\n\tinsteadOf = {url}\n\tpushInsteadOf = {url}\n\
         [gitoxide \"core\"]\n\trefsNamespace = elsewhere\n",
        forward_slashes(&planted),
        forward_slashes(&include),
        file_url(&evil),
        url = fixture.url,
    ));
    fs::write(dot_git.join("config"), config).unwrap();

    let copied = fixture.copy(&base).unwrap();
    fixture.push(&copied.head).unwrap();

    assert_eq!(markers_in(markers.path()), Vec::<String>::new());
    assert_eq!(fixture.git(&evil, &["for-each-ref"]), "");
    assert_eq!(fixture.remote_ref("refs/heads/factory/r1/p1"), head);

    // The plants are live: the host's git obeys them when it works in the checkout itself.
    fixture.git(
        checkout,
        &["commit", "--quiet", "--allow-empty", "-m", "control"],
    );
    assert!(
        markers_in(markers.path()).contains(&"hooks-path-post-commit".to_owned()),
        "the planted hooks never ran, so the test proves nothing"
    );
}

fn assert_unsafe(result: Result<Copied, GitError>) {
    assert!(
        matches!(result, Err(GitError::UnsafeCheckout(_))),
        "{result:?}"
    );
}

#[test]
fn refuses_a_git_file_or_alternates() {
    let fixture = Fixture::new();
    let base = fixture.clone().base_commit;
    fixture.commit(&[("work.txt", "work\n")], "work");
    let checkout = &fixture.paths.checkout;
    let dot_git = checkout.join(".git");
    assert!(check_checkout(checkout).is_ok());

    let moved = fixture.root.path().join("moved.git");
    fs::rename(&dot_git, &moved).unwrap();
    fs::write(&dot_git, format!("gitdir: {}\n", forward_slashes(&moved))).unwrap();
    assert_unsafe(fixture.copy(&base));
    fs::remove_file(&dot_git).unwrap();

    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&moved, &dot_git).unwrap();
        assert_unsafe(fixture.copy(&base));
        fs::remove_file(&dot_git).unwrap();
    }
    fs::rename(&moved, &dot_git).unwrap();

    let alternates = dot_git.join("objects/info/alternates");
    fs::create_dir_all(alternates.parent().unwrap()).unwrap();
    fs::write(
        &alternates,
        forward_slashes(&fixture.remote.join("objects")),
    )
    .unwrap();
    assert_unsafe(fixture.copy(&base));
    fs::remove_file(&alternates).unwrap();

    fs::write(dot_git.join("commondir"), forward_slashes(&fixture.remote)).unwrap();
    assert_unsafe(fixture.copy(&base));
    fs::remove_file(dot_git.join("commondir")).unwrap();

    assert!(fixture.copy(&base).is_ok());
}

/// Asserts that the copy refused the checkout for what it found at `relative`.
fn assert_unsafe_at<T: std::fmt::Debug>(result: Result<T, GitError>, relative: &str) {
    assert!(
        matches!(&result, Err(GitError::UnsafeCheckout(reason)) if reason.contains(relative)),
        "{result:?}"
    );
}

/// Runs `work` on another thread, and fails the test instead of hanging it when `work` never ends.
fn without_hanging<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> T {
    let (done, finished) = mpsc::channel();
    thread::spawn(move || {
        done.send(work()).ok();
    });
    finished
        .recv_timeout(Duration::from_secs(30))
        .expect("it hung, or it panicked")
}

fn copy_without_hanging(fixture: &Fixture, base: &str) -> Result<Copied, GitError> {
    let paths = fixture.paths.clone();
    let base = base.to_owned();
    without_hanging(move || copy_new_objects(&paths, BRANCH, &base, PushLimits::default()))
}

/// Where the loose object `id` is stored under `dot_git`.
fn loose_object(dot_git: &Path, id: &str) -> PathBuf {
    dot_git.join("objects").join(&id[..2]).join(&id[2..])
}

#[cfg(unix)]
#[test]
fn refuses_a_fifo_or_a_linked_directory_under_dot_git() {
    use std::{os::unix::fs::symlink, process::Command};

    let fixture = Fixture::new();
    let base = fixture.clone().base_commit;
    fixture.commit(&[("work.txt", "work\n")], "work");
    let dot_git = fixture.paths.checkout.join(".git");

    let packed_refs = dot_git.join("packed-refs");
    let saved = fs::read(&packed_refs).ok();
    fs::remove_file(&packed_refs).ok();
    let made = Command::new("mkfifo").arg(&packed_refs).status().unwrap();
    assert!(made.success(), "mkfifo failed");
    assert_unsafe_at(copy_without_hanging(&fixture, &base), ".git/packed-refs");
    fs::remove_file(&packed_refs).unwrap();
    if let Some(saved) = saved {
        fs::write(&packed_refs, saved).unwrap();
    }

    let pack = dot_git.join("objects/pack");
    let elsewhere = fixture.root.path().join("pack-elsewhere");
    fs::rename(&pack, &elsewhere).unwrap();
    symlink(&elsewhere, &pack).unwrap();
    assert_unsafe_at(copy_without_hanging(&fixture, &base), ".git/objects/pack");
    fs::remove_file(&pack).unwrap();
    fs::rename(&elsewhere, &pack).unwrap();

    assert!(copy_without_hanging(&fixture, &base).is_ok());
}

#[cfg(windows)]
#[test]
fn refuses_a_junction_under_dot_git() {
    let fixture = Fixture::new();
    let base = fixture.clone().base_commit;
    fixture.commit(&[("work.txt", "work\n")], "work");
    let pack = fixture
        .paths
        .checkout
        .join(".git")
        .join("objects")
        .join("pack");
    let elsewhere = fixture.root.path().join("pack-elsewhere");
    fs::rename(&pack, &elsewhere).unwrap();
    // Junctions need no privilege, unlike symbolic links.
    let made = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(&pack)
        .arg(&elsewhere)
        .output()
        .unwrap();
    assert!(
        made.status.success(),
        "mklink failed: {}",
        String::from_utf8_lossy(&made.stderr)
    );

    assert_unsafe_at(fixture.copy(&base), ".git/objects/pack");
    // Removing a junction leaves its target alone.
    fs::remove_dir(&pack).unwrap();
    fs::rename(&elsewhere, &pack).unwrap();
    assert!(fixture.copy(&base).is_ok());
}

#[test]
fn refuses_a_git_directory_past_the_entry_limit() {
    let checkout = TempDir::new().unwrap();
    let dot_git = checkout.path().join(".git");
    fs::create_dir_all(dot_git.join("objects")).unwrap();
    fs::write(dot_git.join("HEAD"), "ref: refs/heads/main\n").unwrap();
    fs::write(dot_git.join("objects").join("loose"), "").unwrap();

    // `objects`, `HEAD` and `objects/loose`.
    assert!(check_checkout_within(checkout.path(), 3, MAX_GIT_FILE_BYTES).is_ok());
    let refused = check_checkout_within(checkout.path(), 2, MAX_GIT_FILE_BYTES);
    assert!(
        matches!(&refused, Err(GitError::UnsafeCheckout(reason)) if reason.contains("more than 2 entries")),
        "{refused:?}"
    );
}

/// [`check_checkout`], allowing files that gitoxide reads whole up to 1024 bytes only, and failing
/// instead of hanging.
fn check_within_1024_bytes(checkout: &Path) -> Result<(), GitError> {
    let checkout = checkout.to_owned();
    without_hanging(move || check_checkout_within(&checkout, MAX_GIT_ENTRIES, 1024))
}

/// Asserts that the check refused the oversized file at `relative` if the OS finds one there, as
/// it does for gitoxide, and that it let the checkout through otherwise.
fn assert_capped_where_found(checkout: &Path, relative: &str, result: Result<(), GitError>) {
    if checkout.join(relative).exists() {
        assert_unsafe_at(result, relative);
    } else {
        assert!(result.is_ok(), "{result:?}");
    }
}

#[test]
fn refuses_oversized_files_that_gitoxide_reads_whole() {
    let checkout = TempDir::new().unwrap();
    let dot_git = checkout.path().join(".git");
    fs::create_dir_all(dot_git.join("objects")).unwrap();
    fs::create_dir_all(dot_git.join("refs").join("heads")).unwrap();
    fs::write(dot_git.join("config"), "[core]\n").unwrap();
    // gitoxide never reads the index during a copy, so it may be larger.
    fs::write(dot_git.join("index"), vec![0_u8; 4096]).unwrap();
    let check = check_within_1024_bytes;
    assert!(check(checkout.path()).is_ok());

    fs::write(dot_git.join("config"), "#".repeat(1025)).unwrap();
    assert_unsafe_at(check(checkout.path()), ".git/config");
    fs::write(dot_git.join("config"), "[core]\n").unwrap();
    fs::write(dot_git.join("refs/heads/big"), "0".repeat(1025)).unwrap();
    assert_unsafe_at(check(checkout.path()), ".git/refs/heads/big");
    fs::remove_file(dot_git.join("refs/heads/big")).unwrap();
    for name in ["config.worktree", "HEAD", "packed-refs", "shallow"] {
        fs::write(dot_git.join(name), "#".repeat(1024)).unwrap();
        assert!(check(checkout.path()).is_ok(), "{name}");
        fs::write(dot_git.join(name), "#".repeat(1025)).unwrap();
        assert_unsafe_at(check(checkout.path()), &format!(".git/{name}"));
        fs::remove_file(dot_git.join(name)).unwrap();
    }
}

/// gitoxide opens `.git/refs`, which the OS finds at `.git/REFS` where names fold case, and not
/// otherwise.
#[test]
fn caps_the_files_at_the_paths_gitoxide_opens() {
    let checkout = TempDir::new().unwrap();
    let dot_git = checkout.path().join(".git");
    fs::create_dir_all(dot_git.join("objects")).unwrap();
    fs::create_dir_all(dot_git.join("REFS").join("heads")).unwrap();
    fs::write(dot_git.join("REFS/heads/big"), "0".repeat(1025)).unwrap();

    assert_capped_where_found(
        checkout.path(),
        ".git/refs/heads/big",
        check_within_1024_bytes(checkout.path()),
    );
}

/// NTFS keeps a copy of a file's size in each directory that lists it, and updates only the copy
/// under the name that the file was written through.
#[test]
fn refuses_a_file_grown_through_another_hard_link() {
    let checkout = TempDir::new().unwrap();
    let dot_git = checkout.path().join(".git");
    fs::create_dir_all(dot_git.join("objects")).unwrap();
    fs::create_dir_all(dot_git.join("refs").join("heads")).unwrap();
    let other_link = checkout.path().join("notes.txt");

    for relative in [".git/config", ".git/refs/heads/main"] {
        let path = checkout.path().join(relative);
        fs::write(&path, "small\n").unwrap();
        fs::hard_link(&path, &other_link).unwrap();
        fs::OpenOptions::new()
            .write(true)
            .open(&other_link)
            .unwrap()
            .set_len(1025)
            .unwrap();

        assert_unsafe_at(check_within_1024_bytes(checkout.path()), relative);
        fs::remove_file(&other_link).unwrap();
        fs::remove_file(&path).unwrap();
    }
}

/// The OS's own lookup folds more than ASCII case on macOS: it finds `config` at `con\u{FB01}g`
/// (U+FB01 folds to `fi`) and `refs` at `ref\u{17F}` (U+017F folds to `s`).
#[cfg(target_os = "macos")]
#[test]
fn caps_files_whose_names_fold_to_the_ones_gitoxide_opens() {
    let checkout = TempDir::new().unwrap();
    let dot_git = checkout.path().join(".git");
    fs::create_dir_all(dot_git.join("objects")).unwrap();
    fs::create_dir_all(dot_git.join("ref\u{17F}").join("heads")).unwrap();
    let check = |checkout: &Path| {
        let checkout = checkout.to_owned();
        without_hanging(move || check_checkout(&checkout))
    };
    let sparse = |path: PathBuf| {
        fs::File::create(path)
            .unwrap()
            .set_len(MAX_GIT_FILE_BYTES + 1)
            .unwrap();
    };

    sparse(dot_git.join("con\u{FB01}g"));
    assert_capped_where_found(checkout.path(), ".git/config", check(checkout.path()));
    fs::remove_file(dot_git.join("con\u{FB01}g")).unwrap();
    sparse(dot_git.join("ref\u{17F}").join("heads").join("big"));
    assert_capped_where_found(
        checkout.path(),
        ".git/refs/heads/big",
        check(checkout.path()),
    );
}

#[test]
fn refuses_rewritten_history() {
    let fixture = Fixture::new();
    let base = fixture.clone().base_commit;
    let checkout = &fixture.paths.checkout;
    let descendant = fixture.commit(&[("descendant.txt", "descendant\n")], "descendant");
    fixture.git(checkout, &["reset", "--quiet", "--hard", "HEAD~2"]);
    let rewritten = fixture.commit(&[("rewritten.txt", "rewritten\n")], "rewritten");

    let result = fixture.copy(&base);
    assert!(matches!(result, Err(GitError::NotDescendant)), "{result:?}");

    // A replace ref that passes a descendant off as the rewritten head changes nothing.
    fixture.git(checkout, &["replace", &rewritten, &descendant]);
    let result = fixture.copy(&base);
    assert!(matches!(result, Err(GitError::NotDescendant)), "{result:?}");
    assert_eq!(fixture.session_refs_in_push_repo(), "");
}

/// Moves the clone's packs out of the checkout and unpacks their objects there, as loose objects
/// that an agent could overwrite.
fn unpack_the_clone(fixture: &Fixture) {
    let checkout = &fixture.paths.checkout;
    let packs = checkout.join(".git").join("objects").join("pack");
    let moved = fixture.root.path().join("clone-packs");
    fs::create_dir(&moved).unwrap();
    for entry in fs::read_dir(&packs).unwrap() {
        let entry = entry.unwrap();
        fs::rename(entry.path(), moved.join(entry.file_name())).unwrap();
    }
    for entry in fs::read_dir(&moved).unwrap() {
        let pack = entry.unwrap().path();
        if pack
            .extension()
            .is_some_and(|extension| extension == "pack")
        {
            let unpacked = git_command(&fixture.git_home)
                .current_dir(checkout)
                .args(["unpack-objects", "-q"])
                .stdin(fs::File::open(&pack).unwrap())
                .output()
                .unwrap();
            assert!(unpacked.status.success(), "git unpack-objects failed");
        }
    }
}

#[test]
fn refuses_ancestry_forged_in_the_checkout() {
    let fixture = Fixture::new();
    let base = fixture.clone().base_commit;
    let checkout = &fixture.paths.checkout;
    let dot_git = checkout.join(".git");
    unpack_the_clone(&fixture);
    let parent = fixture.git(checkout, &["rev-parse", "HEAD~1"]);
    fixture.git(checkout, &["reset", "--quiet", "--hard", &parent]);
    fixture.commit(&[("stale.txt", "on the base's parent\n")], "stale");
    // The base's parent, rewritten to name the base as its own parent. push.git has the real one.
    let tree = fixture.git(checkout, &["rev-parse", &format!("{parent}^{{tree}}")]);
    let forged = fixture.git(
        checkout,
        &["commit-tree", &tree, "-p", &base, "-m", "forged"],
    );
    let genuine = loose_object(&dot_git, &parent);
    fs::rename(&genuine, fixture.root.path().join("genuine")).unwrap();
    fs::copy(loose_object(&dot_git, &forged), &genuine).unwrap();

    let result = copy_without_hanging(&fixture, &base);

    assert!(matches!(result, Err(GitError::NotDescendant)), "{result:?}");
    assert_eq!(fixture.session_refs_in_push_repo(), "");
}

#[test]
fn stops_reading_history_past_the_limits() {
    let fixture = Fixture::new();
    let base = fixture.clone().base_commit;
    let dot_git = fixture.paths.checkout.join(".git");
    let oldest = fixture.commit(&[("0.txt", "0\n")], "commit 0");
    for n in 1..8 {
        let (name, contents) = (format!("{n}.txt"), format!("{n}\n"));
        fixture.commit(
            &[(name.as_str(), contents.as_str())],
            &format!("commit {n}"),
        );
    }
    // A walk that read the whole history before counting would fail on the missing commit.
    fs::rename(
        loose_object(&dot_git, &oldest),
        fixture.root.path().join("oldest"),
    )
    .unwrap();
    let limits = PushLimits {
        max_objects: 3,
        ..PushLimits::default()
    };
    let paths = fixture.paths.clone();

    let result = without_hanging(move || copy_new_objects(&paths, BRANCH, &base, limits));

    assert!(
        matches!(result, Err(GitError::TooLarge { objects: 4, .. })),
        "{result:?}"
    );
}

#[test]
fn refuses_a_session_branch_that_names_a_tag_of_itself() {
    let fixture = Fixture::new();
    let base = fixture.clone().base_commit;
    let checkout = &fixture.paths.checkout;
    let dot_git = checkout.join(".git");
    // No real tag can target its own ID, but gitoxide checks no object against its ID, and peels
    // tags without a limit.
    let looping = "1111111111111111111111111111111111111111";
    let tag = fixture.root.path().join("looping-tag");
    fs::write(
        &tag,
        format!(
            "object {looping}\ntype tag\ntag looping\n\
             tagger Fixture <fixture@example.invalid> 0 +0000\n\nlooping\n"
        ),
    )
    .unwrap();
    let written = fixture.git(
        checkout,
        &[
            "hash-object",
            "-t",
            "tag",
            "-w",
            "--literally",
            tag.to_str().unwrap(),
        ],
    );
    let planted = loose_object(&dot_git, looping);
    fs::create_dir_all(planted.parent().unwrap()).unwrap();
    fs::rename(loose_object(&dot_git, &written), &planted).unwrap();
    fs::write(
        dot_git.join("refs/heads/factory/r1/p1"),
        format!("{looping}\n"),
    )
    .unwrap();

    assert_unsafe_at(copy_without_hanging(&fixture, &base), "not a commit");
}

#[test]
fn refuses_a_symbolic_session_branch() {
    let fixture = Fixture::new();
    let base = fixture.clone().base_commit;
    let session_ref = fixture.paths.checkout.join(".git/refs/heads/factory/r1/p1");
    fs::write(session_ref, "ref: refs/heads/main\n").unwrap();

    assert_unsafe_at(copy_without_hanging(&fixture, &base), "symbolic reference");
}

/// Where gitoxide looks for `refs/heads/<BRANCH>` once it's deleted, relative to the checkout.
fn guessed_names() -> [String; 4] {
    [
        format!(".git/tags/refs/heads/{BRANCH}"),
        format!(".git/heads/refs/heads/{BRANCH}"),
        format!(".git/remotes/refs/heads/{BRANCH}"),
        format!(".git/remotes/refs/heads/{BRANCH}/HEAD"),
    ]
}

#[test]
fn refuses_oversized_files_where_gitoxide_guesses_at_a_deleted_session_branch() {
    let fixture = Fixture::new();
    fixture.clone();
    let checkout = &fixture.paths.checkout;
    fixture.git(
        checkout,
        &["update-ref", "-d", &format!("refs/heads/{BRANCH}")],
    );
    assert!(check_within_1024_bytes(checkout).is_ok());

    for relative in guessed_names() {
        let planted = checkout.join(&relative);
        fs::create_dir_all(planted.parent().unwrap()).unwrap();
        fs::write(&planted, "0".repeat(1025)).unwrap();
        assert_unsafe_at(check_within_1024_bytes(checkout), &relative);
        let guessed_directory = relative.split('/').nth(1).unwrap();
        fs::remove_dir_all(checkout.join(".git").join(guessed_directory)).unwrap();
    }
}

#[test]
fn reports_a_deleted_session_branch_instead_of_a_look_alike() {
    let fixture = Fixture::new();
    let base = fixture.clone().base_commit;
    let checkout = &fixture.paths.checkout;
    let head = fixture.commit(&[("work.txt", "work\n")], "work");
    fixture.git(
        checkout,
        &["update-ref", "-d", &format!("refs/heads/{BRANCH}")],
    );
    let look_alike = checkout.join(format!(".git/heads/refs/heads/{BRANCH}"));
    fs::create_dir_all(look_alike.parent().unwrap()).unwrap();
    fs::write(&look_alike, format!("{head}\n")).unwrap();
    let deleted = |result: &Result<Copied, GitError>| {
        matches!(result, Err(GitError::Gitoxide(reason))
            if reason.contains(&format!("refs/heads/{BRANCH} doesn't exist")))
    };

    let result = fixture.copy(&base);

    assert!(deleted(&result), "{result:?}");
    assert_eq!(fixture.session_refs_in_push_repo(), "");
    let push_repo = gix::open::Options::isolated()
        .open(&fixture.paths.push_repo)
        .unwrap();
    assert!(!push_repo.has_object(object_id(&head).unwrap()));
    fs::remove_file(&look_alike).unwrap();
    let result = fixture.copy(&base);
    assert!(deleted(&result), "{result:?}");
}

/// Asserts that `message` holds no more than the bound, and ends with the marker that says so.
fn assert_cut_short(message: &str) {
    assert!(
        message.len() <= MAX_ERROR_TEXT + TRUNCATED.len(),
        "the message is {} bytes",
        message.len()
    );
    assert!(
        message.ends_with(TRUNCATED),
        "the message ends {:?}",
        message.get(message.len().saturating_sub(40)..)
    );
}

#[test]
fn bounds_an_error_that_quotes_an_unparseable_session_ref() {
    let fixture = Fixture::new();
    let base = fixture.clone().base_commit;
    let max_file_bytes = 64 * 1024;
    // gitoxide quotes a loose ref that it can't parse in its error, whole.
    let unparseable = "not a ref ".repeat(max_file_bytes / 10 + 1);
    fs::write(
        fixture
            .paths
            .checkout
            .join(format!(".git/refs/heads/{BRANCH}")),
        &unparseable[..max_file_bytes],
    )
    .unwrap();
    let paths = fixture.paths.clone();

    let result = without_hanging(move || {
        copy_new_objects_within(
            &paths,
            BRANCH,
            &base,
            PushLimits::default(),
            max_file_bytes as u64,
        )
    });

    assert!(
        matches!(result, Err(GitError::Gitoxide(_))),
        "{:?}",
        result.as_ref().map(|_| ())
    );
    assert_cut_short(&result.unwrap_err().to_string());
}

#[test]
fn refuses_a_multi_pack_index_that_names_a_pack_outside_dot_git() {
    let fixture = Fixture::new();
    let base = fixture.clone().base_commit;
    fixture.commit(&[("work.txt", "work\n")], "work");
    let checkout = &fixture.paths.checkout;
    let packs = checkout.join(".git").join("objects").join("pack");
    // One pack holds every object, and a multi-pack-index lists it.
    fixture.git(checkout, &["repack", "--quiet", "-a", "-d"]);
    fixture.git(checkout, &["multi-pack-index", "write"]);
    let stem = fs::read_dir(&packs)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .find_map(|name| name.strip_suffix(".pack").map(str::to_owned))
        .unwrap();
    // The pack moves out of `.git`, and the index names it there, by a path of the same length.
    let named = format!("{stem}.idx");
    let outside = "x".repeat(named.len() - "../../../.idx".len());
    for entry in fs::read_dir(&packs).unwrap() {
        let name = entry.unwrap().file_name().to_string_lossy().into_owned();
        if let Some(extension) = name.strip_prefix(&stem) {
            fs::rename(
                packs.join(&name),
                checkout.join(format!("{outside}{extension}")),
            )
            .unwrap();
        }
    }
    let index = packs.join("multi-pack-index");
    let mut patched = fs::read(&index).unwrap();
    let at = patched
        .windows(named.len())
        .position(|window| window == named.as_bytes())
        .expect("the index names the pack");
    patched[at..at + named.len()].copy_from_slice(format!("../../../{outside}.idx").as_bytes());
    // git leaves the index read-only, and Windows lets a read-only file move, not change.
    fs::rename(&index, fixture.root.path().join("multi-pack-index")).unwrap();
    fs::write(&index, patched).unwrap();
    // Nothing in `.git` holds an object now: `repack -d` pruned the loose ones.
    let names = |dir: &Path| -> Vec<String> {
        fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect()
    };
    assert_eq!(names(&packs), ["multi-pack-index"]);
    let objects = checkout.join(".git").join("objects");
    for name in names(&objects) {
        if name.len() == 2 {
            assert_eq!(names(&objects.join(&name)), Vec::<String>::new());
        }
    }

    // On Linux and macOS, a FIFO at the named path hangs a copy that obeys the index.
    #[cfg(unix)]
    {
        let pack = checkout.join(format!("{outside}.pack"));
        let kept = fixture.root.path().join("kept.pack");
        fs::rename(&pack, &kept).unwrap();
        let made = std::process::Command::new("mkfifo")
            .arg(&pack)
            .status()
            .unwrap();
        assert!(made.success(), "mkfifo failed");
        assert_unsafe_at(
            copy_without_hanging(&fixture, &base),
            ".git/objects/pack/multi-pack-index",
        );
        fs::remove_file(&pack).unwrap();
        fs::rename(&kept, &pack).unwrap();
    }
    // Anywhere, a copy that obeys it reads every object from outside `.git`.
    assert_unsafe_at(
        copy_without_hanging(&fixture, &base),
        ".git/objects/pack/multi-pack-index",
    );
}

#[test]
fn copies_a_blob_larger_than_untrusted_reads_allow_by_default() {
    let fixture = Fixture::new();
    let base = fixture.clone().base_commit;
    // gitoxide caps each allocation at 16 MiB for a repository it doesn't trust.
    let large = "x".repeat(17 * 1024 * 1024);
    let head = fixture.commit(&[("large.bin", &large)], "large");

    let copied = fixture.copy(&base).unwrap();

    assert_eq!(copied.head, head);
    assert!(copied.bytes > large.len() as u64, "{copied:?}");
}

#[test]
fn refuses_a_push_over_the_limits() {
    let fixture = Fixture::new();
    let base = fixture.clone().base_commit;
    // Two blobs, the `docs` tree, the root tree and the commit.
    fixture.commit(
        &[("docs/a.txt", "limit a\n"), ("docs/b.txt", "limit b\n")],
        "five objects",
    );

    let few_objects = PushLimits {
        max_objects: 3,
        ..PushLimits::default()
    };
    let result = copy_new_objects(&fixture.paths, BRANCH, &base, few_objects);
    assert!(
        matches!(result, Err(GitError::TooLarge { objects: 4, .. })),
        "{result:?}"
    );

    let few_bytes = PushLimits {
        max_bytes: 8,
        ..PushLimits::default()
    };
    let result = copy_new_objects(&fixture.paths, BRANCH, &base, few_bytes);
    assert!(
        matches!(result, Err(GitError::TooLarge { bytes, .. }) if bytes > 8),
        "{result:?}"
    );
    assert_eq!(fixture.session_refs_in_push_repo(), "");
}

#[test]
fn reports_a_rejected_push_instead_of_forcing_it() {
    let fixture = Fixture::new();
    let base = fixture.clone().base_commit;
    let first = fixture.commit(&[("first.txt", "first push\n")], "first push");
    fixture.push(&fixture.copy(&base).unwrap().head).unwrap();
    fixture.git(
        &fixture.paths.checkout,
        &["reset", "--quiet", "--hard", &base],
    );
    fixture.commit(&[("second.txt", "second push\n")], "diverged");

    let rejected = fixture.push(&fixture.copy(&base).unwrap().head);

    assert!(
        matches!(&rejected, Err(GitError::Rejected(reason)) if reason.contains("non-fast-forward")),
        "{rejected:?}"
    );
    assert_eq!(fixture.remote_ref("refs/heads/factory/r1/p1"), first);
}

#[test]
fn reads_git_versions() {
    assert_eq!(parse_git_version("git version 2.30.9"), Some((2, 30, 9)));
    assert_eq!(
        parse_git_version("git version 2.47.1.windows.2\n"),
        Some((2, 47, 1))
    );
    assert_eq!(
        parse_git_version("git version 2.56.1.vfs.0.1"),
        Some((2, 56, 1))
    );
    assert_eq!(parse_git_version("nonsense"), None);
}

#[test]
fn session_branch_names() {
    assert_eq!(session_branch("r1", "p1", 1), "factory/r1/p1");
    assert_eq!(session_branch("r1", "p1", 2), "factory/r1/p1-2");
    assert_eq!(session_branch("r1", "p1", 3), "factory/r1/p1-3");
}

#[test]
fn errors_never_contain_the_token() {
    let fixture = Fixture::new();
    let base = fixture.clone().base_commit;
    let token = SecretToken::new("not-a-real-repository-token".to_owned(), 3600);
    let basic = STANDARD.encode(format!("x-access-token:{}", token.expose()));
    let git_home = fixture.root.path().join("push-home");
    let push_to = |url: &str, protocol: Protocol| {
        push(
            &fixture.paths.push_repo,
            url,
            protocol,
            &base,
            BRANCH,
            Some(&token),
            &git_home,
        )
        .unwrap_err()
    };

    // Messages here never print the errors, which might hold the token.
    let https_to_file = push_to(&fixture.url, Protocol::Https);
    assert!(
        matches!(https_to_file, GitError::Protocol(_)),
        "an HTTPS push to a file:// URL didn't fail on its protocol"
    );
    // git names a missing repository in its message, and this one's path holds the token.
    let missing = format!("{}/{}", file_url(fixture.root.path()), token.expose());
    let git_refused = push_to(&missing, Protocol::File);
    assert!(
        matches!(git_refused, GitError::Push(_)),
        "a push to a missing repository didn't fail in git"
    );
    assert!(
        git_refused.to_string().contains("***"),
        "git's message wasn't redacted where it named the token"
    );
    // The same for gitoxide's HTTPS clone, which names the URL when it can't connect.
    let closed_port = TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let unreachable = format!(
        "https://127.0.0.1:{closed_port}/{}/repo.git",
        token.expose()
    );
    let other_session = session_paths(&fixture.root.path().join("data"), "s2").unwrap();
    let clone_failed = clone(
        &unreachable,
        Protocol::Https,
        "main",
        BRANCH,
        Some(&token),
        &other_session,
    )
    .unwrap_err();
    assert!(
        matches!(clone_failed, GitError::Gitoxide(_)),
        "an HTTPS clone of a closed port didn't fail in gitoxide"
    );
    assert!(
        clone_failed.to_string().contains("***"),
        "gitoxide's message wasn't redacted where it named the token"
    );

    for error in [https_to_file, git_refused, clone_failed] {
        for text in [error.to_string(), format!("{error:?}")] {
            assert!(!text.contains(token.expose()), "an error showed the token");
            assert!(
                !text.contains(&basic),
                "an error showed the token in Base64"
            );
        }
    }
}

#[test]
fn redacts_the_token_before_cutting_an_error_short() {
    let token = SecretToken::new("not-a-real-repository-token".to_owned(), 3600);
    let secrets = Secrets::new(Some(&token));
    // The token starts 5 bytes before the cut, and ends after it.
    let printed = format!(
        "{}{}{}",
        "x".repeat(MAX_ERROR_TEXT - 5),
        token.expose(),
        "y".repeat(100)
    );

    let message = bounded_text(&secrets, |out| out.write_str(&printed));

    assert_cut_short(&message);
    assert!(
        !message.contains(&token.expose()[..5]),
        "the cut left part of the token: {:?}",
        message.get(message.len().saturating_sub(40)..)
    );
}

#[test]
fn copies_a_commit_with_many_duplicate_parents() {
    let fixture = Fixture::new();
    let base = fixture.clone().base_commit;
    let checkout = &fixture.paths.checkout;
    let parent = fixture.commit(&[("parent.txt", "parent\n")], "parent");
    let tree = fixture.git(checkout, &["rev-parse", &format!("{parent}^{{tree}}")]);

    let mut raw = format!("tree {tree}\n");
    for _ in 0..1_000 {
        writeln!(raw, "parent {parent}").unwrap();
    }
    raw.push_str(
        "author Fixture <fixture@example.invalid> 0 +0000\n\
         committer Fixture <fixture@example.invalid> 0 +0000\n\n\
         duplicate parents\n",
    );

    let repo = gix::open::Options::isolated()
        .open(checkout.join(".git"))
        .unwrap();
    let head = repo
        .objects
        .write_buf(Kind::Commit, raw.as_bytes())
        .unwrap()
        .to_string();
    fs::write(
        checkout.join(format!(".git/refs/heads/{BRANCH}")),
        format!("{head}\n"),
    )
    .unwrap();

    let copied = copy_without_hanging(&fixture, &base).unwrap();

    // `parent` adds its blob, root tree and commit; `head` reuses that tree and adds itself.
    assert_eq!((copied.head.as_str(), copied.objects), (head.as_str(), 4));
}

#[test]
fn copies_a_tree_with_many_duplicate_entries() {
    let fixture = Fixture::new();
    let base = fixture.clone().base_commit;
    let checkout = &fixture.paths.checkout;
    let repo = gix::open::Options::isolated()
        .open(checkout.join(".git"))
        .unwrap();
    let write = |kind, data: &[u8]| repo.objects.write_buf(kind, data).unwrap();

    let shared_blob = write(Kind::Blob, b"shared blob\n");
    let inner_blob = write(Kind::Blob, b"inner blob\n");
    let mut subtree = Vec::new();
    subtree.extend_from_slice(b"100644 inner.txt\0");
    subtree.extend_from_slice(inner_blob.as_bytes());
    let shared_subtree = write(Kind::Tree, &subtree);

    let mut root = Vec::new();
    for i in 0..500 {
        root.extend_from_slice(format!("100644 a{i:03}\0").as_bytes());
        root.extend_from_slice(shared_blob.as_bytes());
    }
    for i in 0..500 {
        root.extend_from_slice(format!("40000 d{i:03}\0").as_bytes());
        root.extend_from_slice(shared_subtree.as_bytes());
    }
    let root_tree = write(Kind::Tree, &root);

    let commit_raw = format!(
        "tree {root_tree}\nparent {base}\n\
         author Fixture <fixture@example.invalid> 0 +0000\n\
         committer Fixture <fixture@example.invalid> 0 +0000\n\n\
         duplicate tree entries\n"
    );
    let head = write(Kind::Commit, commit_raw.as_bytes()).to_string();
    fs::write(
        checkout.join(format!(".git/refs/heads/{BRANCH}")),
        format!("{head}\n"),
    )
    .unwrap();

    let copied = copy_without_hanging(&fixture, &base).unwrap();

    // `head`, `root_tree`, `shared_blob`, `shared_subtree` and `inner_blob`.
    assert_eq!((copied.head.as_str(), copied.objects), (head.as_str(), 5));
    fixture.push(&copied.head).unwrap();
    assert_eq!(fixture.remote_ref("refs/heads/factory/r1/p1"), head);
}

#[test]
fn bounds_an_unsafe_checkout_path_error() {
    let checkout = Path::new("checkout");
    let mut long_path = checkout.join(".git").join("refs");
    let segment = "a".repeat(200);
    for _ in 0..50 {
        long_path.push(&segment);
    }
    long_path.push("big");

    let error = unsafe_checkout(|out| {
        write_shown(out, checkout, &long_path)?;
        write!(out, " is larger than {MAX_GIT_FILE_BYTES} bytes")
    });

    let GitError::UnsafeCheckout(reason) = error else {
        panic!("expected UnsafeCheckout, got {error:?}");
    };
    assert!(reason.starts_with(".git/refs/"), "{reason}");
    assert_cut_short(&reason);
}
