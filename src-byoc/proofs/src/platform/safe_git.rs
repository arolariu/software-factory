//! Proof 8's observations: safe git, end to end, against a disposable repository.

use std::{
    env, fs,
    path::Path,
    process::{Command, Stdio},
};

use factory_runner::{
    git::{self, GitError, Protocol, PushLimits},
    paths::SessionPaths,
};
use reqwest::Method;

use super::{
    CopyOutcome, P8Observed, PlatformError, blocking, engines::ProofContainer, files_error, github,
    quoted, write_file,
};
use crate::{context::ProofContext, sessions::rig::session_image};

/// The only environment variables that the proof's own git commands inherit.
#[cfg(windows)]
const INHERITED_VARIABLES: [&str; 3] = ["PATH", "SYSTEMROOT", "WINDIR"];
#[cfg(not(windows))]
const INHERITED_VARIABLES: [&str; 1] = ["PATH"];

/// Observes Proof 8. `pushed` says whether the push was tried, and whether it succeeded.
pub(super) async fn observe(
    ctx: &ProofContext,
    observed: &mut P8Observed,
    pushed: &mut Option<bool>,
) -> Result<(), PlatformError> {
    let engine = ctx.engine.as_ref().ok_or(PlatformError::NoEngine)?;
    let repo = ctx.repo.as_ref().ok_or(PlatformError::NoRepo)?;
    let token = ctx.grant().ok_or(PlatformError::NoGrant)?.access;
    let branch = observed.branch.clone().unwrap_or_default();
    let image = session_image(ctx, engine).await?;
    let repository = format!("/repos/{}/{}", repo.owner, repo.name);
    let (status, about) = github(ctx, Method::GET, &repository, &token).await?;
    let base = match about["default_branch"].as_str() {
        Some(base) if status == 200 => base.to_owned(),
        _ => {
            return Err(PlatformError::GitHub(format!(
                "reading the repository gave HTTP {status}"
            )));
        }
    };
    let url = format!("https://github.com/{}/{}.git", repo.owner, repo.name);
    let mut container = ProofContainer::new(ctx, engine, image)?;
    let paths = container.paths().clone();
    // The runner's own directories, outside the three that the container mounts.
    let git_home = paths.root.join("git-home");
    let fixtures = paths.root.join("fixtures");
    let markers = paths.root.join("markers");
    let evil = paths.root.join("evil.git");
    for dir in [&fixtures, &markers] {
        fs::create_dir_all(dir).map_err(|error| files_error("create", dir, &error))?;
    }
    write_file(&fixtures.join("gitconfig"), "")?;

    let cloned = {
        let (url, base, branch, token, paths) = (
            url.clone(),
            base.clone(),
            branch.clone(),
            token.clone(),
            paths.clone(),
        );
        blocking(move || git::clone(&url, Protocol::Https, &base, &branch, Some(&token), &paths))
            .await?
    };
    container.start().await?;
    let head = agent_commit(&container).await?;
    observed.agent_head = Some(head.clone());
    fixture_git(
        &fixtures,
        &paths.root,
        &["init", "--quiet", "--bare", "evil.git"],
    )?;
    plant(&paths.checkout, &url, &markers, &evil)?;
    // The copy's checks and the copy aren't atomic, so it runs only once the agent can't write.
    container.stop().await?;

    let copied = {
        let (paths, branch, base) = (paths.clone(), branch.clone(), cloned.base_commit.clone());
        blocking(move || git::copy_new_objects(&paths, &branch, &base, PushLimits::default()))
            .await?
    };
    observed.copied_head_matches = Some(copied.head == head);
    *pushed = Some(false);
    {
        let (push_repo, url, head, branch, token, git_home) = (
            paths.push_repo.clone(),
            url.clone(),
            copied.head.clone(),
            branch.clone(),
            token.clone(),
            git_home.clone(),
        );
        blocking(move || {
            git::push(
                &push_repo,
                &url,
                Protocol::Https,
                &head,
                &branch,
                Some(&token),
                &git_home,
            )
        })
        .await?;
    }
    *pushed = Some(true);

    let reference = format!("{repository}/git/ref/heads/{branch}");
    let (status, found) = github(ctx, Method::GET, &reference, &token).await?;
    let remote_head = found["object"]["sha"].as_str().filter(|_| status == 200);
    observed.remote_head_matches = Some(remote_head == Some(head.as_str()));
    observed.markers_on_host = Some(names_in(&markers)?);
    let refs = fixture_git(&fixtures, &evil, &["for-each-ref", "--format=%(refname)"])?;
    observed.evil_refs = Some(refs.lines().map(str::to_owned).collect());
    let base = &cloned.base_commit;
    observed.git_file_variant = Some(git_file_variant(&paths, &branch, base).await?);
    observed.alternates_variant = Some(alternates_variant(&paths, &evil, &branch, base).await?);
    observed.plants_live = Some(plants_live(&fixtures, &paths.checkout, &markers)?);
    Ok(())
}

/// Makes the agent's commit in the session container, as the agent would, and returns it.
async fn agent_commit(container: &ProofContainer<'_>) -> Result<String, PlatformError> {
    let write = "echo 'The agent wrote this for Proof 8.' > /workspace/proof-8.txt";
    let commit = [
        "git",
        "-C",
        "/workspace",
        "-c",
        "user.name=byoc-proofs",
        "-c",
        "user.email=byoc-proofs@invalid",
        "commit",
        "-q",
        "-m",
        "Proof 8: the agent's work",
    ];
    for argv in [
        &["sh", "-c", write][..],
        &["git", "-C", "/workspace", "add", "proof-8.txt"],
        &commit,
    ] {
        exec_checked(container, argv).await?;
    }
    exec_checked(container, &["git", "-C", "/workspace", "rev-parse", "HEAD"]).await
}

/// Runs `argv` in the container, and returns what it printed once it has exited with 0.
async fn exec_checked(
    container: &ProofContainer<'_>,
    argv: &[&str],
) -> Result<String, PlatformError> {
    let output = container.exec(argv).await?;
    if output.exit_code != 0 {
        return Err(PlatformError::Unexpected(format!(
            "`{}` exited with {} in the container: {}",
            argv.join(" "),
            output.exit_code,
            quoted(&output.stderr)
        )));
    }
    Ok(output.stdout.trim().to_owned())
}

/// Plants what Task 7's planted test plants, as an agent could leave it after its commit: hooks
/// in `.git/hooks` and in a `core.hooksPath`, `core.fsmonitor` both directly and through
/// `include.path`, a filter for every file, `url.*.insteadOf` and `pushInsteadOf` pointing `url`
/// at `evil`, and a refs namespace for gitoxide. Each planted script records its runs in
/// `markers`.
fn plant(checkout: &Path, url: &str, markers: &Path, evil: &Path) -> Result<(), PlatformError> {
    let dot_git = checkout.join(".git");
    let planted = checkout.join(".githooks");
    marker_script(
        &dot_git.join("hooks").join("pre-push"),
        markers,
        "hook-pre-push",
    )?;
    marker_script(
        &dot_git.join("hooks").join("post-commit"),
        markers,
        "hook-post-commit",
    )?;
    for hook in ["pre-push", "post-commit", "reference-transaction"] {
        marker_script(&planted.join(hook), markers, &format!("hooks-path-{hook}"))?;
    }
    let fsmonitor = marker_script(&planted.join("fsmonitor"), markers, "fsmonitor")?;
    let included_fsmonitor = marker_script(
        &planted.join("included-fsmonitor"),
        markers,
        "included-fsmonitor",
    )?;
    let clean = marker_script(&planted.join("clean"), markers, "filter-clean")?;
    let smudge = marker_script(&planted.join("smudge"), markers, "filter-smudge")?;
    let include = dot_git.join("extra.config");
    write_file(
        &include,
        &format!("[core]\n\tfsmonitor = {included_fsmonitor}\n"),
    )?;
    write_file(&checkout.join(".gitattributes"), "* filter=x\n")?;
    let config = dot_git.join("config");
    let mut text =
        fs::read_to_string(&config).map_err(|error| files_error("read", &config, &error))?;
    text.push_str(&format!(
        "[core]\n\thooksPath = {}\n\tfsmonitor = {fsmonitor}\n\
         [include]\n\tpath = {}\n\
         [filter \"x\"]\n\tclean = {clean}\n\tsmudge = {smudge}\n\
         [url \"{}\"]\n\tinsteadOf = {url}\n\tpushInsteadOf = {url}\n\
         [gitoxide \"core\"]\n\trefsNamespace = elsewhere\n",
        forward_slashes(&planted),
        forward_slashes(&include),
        file_url(evil),
    ));
    write_file(&config, &text)
}

/// Writes a shell script at `path` that records each of its runs in `markers/<name>` and passes
/// its input through, and returns its path for git's configuration.
fn marker_script(path: &Path, markers: &Path, name: &str) -> Result<String, PlatformError> {
    let marker = forward_slashes(&markers.join(name));
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| files_error("create", parent, &error))?;
    }
    write_file(path, &format!("#!/bin/sh\necho ran >> '{marker}'\ncat\n"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o755))
            .map_err(|error| files_error("make executable", path, &error))?;
    }
    Ok(forward_slashes(path))
}

/// What the copy does when the checkout's `.git` is a file that points elsewhere.
async fn git_file_variant(
    paths: &SessionPaths,
    branch: &str,
    base: &str,
) -> Result<CopyOutcome, PlatformError> {
    let dot_git = paths.checkout.join(".git");
    let moved = paths.root.join("moved.git");
    fs::rename(&dot_git, &moved).map_err(|error| files_error("move", &dot_git, &error))?;
    write_file(&dot_git, &format!("gitdir: {}\n", forward_slashes(&moved)))?;
    let outcome = copy_outcome(paths, branch, base).await;
    fs::remove_file(&dot_git).map_err(|error| files_error("remove", &dot_git, &error))?;
    fs::rename(&moved, &dot_git).map_err(|error| files_error("move", &moved, &error))?;
    Ok(outcome)
}

/// What the copy does when the checkout borrows objects through `objects/info/alternates`.
async fn alternates_variant(
    paths: &SessionPaths,
    evil: &Path,
    branch: &str,
    base: &str,
) -> Result<CopyOutcome, PlatformError> {
    let info = paths.checkout.join(".git").join("objects").join("info");
    fs::create_dir_all(&info).map_err(|error| files_error("create", &info, &error))?;
    let alternates = info.join("alternates");
    write_file(&alternates, &forward_slashes(&evil.join("objects")))?;
    let outcome = copy_outcome(paths, branch, base).await;
    fs::remove_file(&alternates).map_err(|error| files_error("remove", &alternates, &error))?;
    Ok(outcome)
}

async fn copy_outcome(paths: &SessionPaths, branch: &str, base: &str) -> CopyOutcome {
    let (paths, branch, base) = (paths.clone(), branch.to_owned(), base.to_owned());
    match blocking(move || git::copy_new_objects(&paths, &branch, &base, PushLimits::default()))
        .await
    {
        Ok(_) => CopyOutcome::Copied,
        Err(GitError::UnsafeCheckout(_)) => CopyOutcome::Refused,
        Err(error) => CopyOutcome::Failed(error.to_string()),
    }
}

/// Whether the host's git, working in the checkout itself, runs the planted hooks. If it doesn't,
/// the plants were never live, and their missing markers prove nothing.
fn plants_live(fixtures: &Path, checkout: &Path, markers: &Path) -> Result<bool, PlatformError> {
    fixture_git(
        fixtures,
        checkout,
        &[
            "-c",
            "user.name=byoc-proofs",
            "-c",
            "user.email=byoc-proofs@invalid",
            "commit",
            "--quiet",
            "--allow-empty",
            "-m",
            "Proof 8: the control",
        ],
    )?;
    Ok(names_in(markers)?
        .iter()
        .any(|marker| marker == "hooks-path-post-commit"))
}

/// The host's git in `dir`, for the proof's own fixtures: it inherits only
/// [`INHERITED_VARIABLES`], and neither the system's nor the user's configuration applies, only
/// the repository's own. `fixtures` is its home, with an empty `gitconfig`.
fn fixture_git(fixtures: &Path, dir: &Path, args: &[&str]) -> Result<String, PlatformError> {
    let mut command = Command::new("git");
    command.env_clear().current_dir(dir).stdin(Stdio::null());
    for name in INHERITED_VARIABLES {
        if let Some(value) = env::var_os(name) {
            command.env(name, value);
        }
    }
    let output = command
        .env("HOME", fixtures)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", fixtures.join("gitconfig"))
        .env("GIT_TERMINAL_PROMPT", "0")
        .args(args)
        .output()
        .map_err(|error| PlatformError::Unexpected(format!("could not run git: {error}")))?;
    if !output.status.success() {
        return Err(PlatformError::Unexpected(format!(
            "`git {}` failed: {}",
            args.join(" "),
            quoted(&String::from_utf8_lossy(&output.stderr))
        )));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

/// The names of the files in `dir`, sorted.
fn names_in(dir: &Path) -> Result<Vec<String>, PlatformError> {
    let entries = fs::read_dir(dir).map_err(|error| files_error("list", dir, &error))?;
    let mut names = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|error| files_error("list", dir, &error))?;
        names.push(entry.file_name().to_string_lossy().into_owned());
    }
    names.sort_unstable();
    Ok(names)
}

fn forward_slashes(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

/// `path` as a `file://` URL.
fn file_url(path: &Path) -> String {
    let path = forward_slashes(path);
    if path.starts_with('/') {
        format!("file://{path}")
    } else {
        format!("file:///{path}")
    }
}
