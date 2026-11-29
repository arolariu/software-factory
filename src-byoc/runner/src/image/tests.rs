use std::{env, fs, io::Read, path::Path, sync::Mutex};

use zeroize::Zeroizing;

use super::{BASE_IMAGE, BuildLog, KEPT_LINES, RECIPE, build_context, image_tag, recipe_digest};
use crate::{
    capacity::GIB,
    engine::{ContainerSpec, Engine, EngineError, EngineKind, ExecOutput, host_user},
    paths::session_paths,
    settings::Settings,
};

#[test]
fn recipe_starts_from_the_pinned_base() {
    let first = RECIPE.lines().next();
    assert_eq!(first, Some(format!("FROM {BASE_IMAGE}").as_str()));
}

#[test]
fn recipe_checks_node_for_both_architectures() {
    for expected in [
        "4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb",
        "6e51a2ada00f0011cc266f65d98922b403d7ad88f809ca2aa615a5fe1ce6e86c",
        "node-v24.22.3-linux-${arch}.tar.xz",
    ] {
        assert!(RECIPE.contains(expected), "the recipe lacks {expected}");
    }
}

#[test]
fn recipe_ends_as_the_image_user() {
    let last = RECIPE.lines().rev().find(|line| !line.trim().is_empty());
    assert_eq!(last, Some("USER 10001"));
}

#[test]
fn recipe_has_lf_line_endings() {
    // A CRLF checkout would give the same recipe another digest, and so another tag.
    assert!(!RECIPE.contains('\r'));
}

#[test]
fn tag_follows_the_recipe() {
    let digest = recipe_digest();
    assert_eq!(digest.len(), 64, "{digest}");
    assert!(
        digest
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')),
        "{digest}"
    );
    let tag = image_tag();
    assert!(
        tag.ends_with(&digest[..12]),
        "{tag} doesn't end with {digest}"
    );
}

#[test]
fn build_context_holds_only_the_recipe() {
    let context = build_context();
    let mut archive = tar::Archive::new(context.as_slice());
    let entries: Vec<(String, u32, u64, String)> = archive
        .entries()
        .unwrap()
        .map(|entry| {
            let mut entry = entry.unwrap();
            let mut text = String::new();
            entry.read_to_string(&mut text).unwrap();
            let header = entry.header();
            (
                entry.path().unwrap().to_string_lossy().into_owned(),
                header.mode().unwrap(),
                header.mtime().unwrap(),
                text,
            )
        })
        .collect();
    assert_eq!(
        entries,
        [("Containerfile".to_owned(), 0o644, 0, RECIPE.to_owned())]
    );
}

#[test]
fn build_log_reports_each_step_and_explains_a_failure() {
    let steps = Mutex::new(Vec::new());
    let progress = |step: &str| steps.lock().unwrap().push(step.to_owned());
    let mut log = BuildLog::new(&progress);
    // As Docker's builder streams it: each step apart from its newline, and standard error in red.
    for chunk in [
        "Step 1/2 : FROM base",
        "\n",
        " ---> b0c9fef096b8\n",
        "Step 2/2 : RUN fetch",
        "\n",
        " ---> Running in efbc45f179dd\n",
        "fetching\n",
        "\u{1b}[91mcurl: (6) Could not resolve host: nodejs.org\n\u{1b}[0m",
    ] {
        log.take(chunk);
    }
    let error = log.failed("The command '/bin/sh -c fetch' returned a non-zero code: 6".to_owned());

    assert_eq!(
        *steps.lock().unwrap(),
        ["Step 1/2 : FROM base", "Step 2/2 : RUN fetch"]
    );
    assert_eq!(
        error.to_string(),
        [
            "the session image didn't build: The command '/bin/sh -c fetch' returned a non-zero code: 6",
            " ---> Running in efbc45f179dd",
            "fetching",
            "curl: (6) Could not resolve host: nodejs.org",
        ]
        .join("\n")
    );

    // Podman builds with Buildah, which writes its steps another way.
    let steps = Mutex::new(Vec::new());
    let progress = |step: &str| steps.lock().unwrap().push(step.to_owned());
    BuildLog::new(&progress).take("STEP 1/2: FROM base\nSTEP 2/2: USER 10001\nCOMMIT image\n");
    assert_eq!(
        *steps.lock().unwrap(),
        ["STEP 1/2: FROM base", "STEP 2/2: USER 10001"]
    );
}

#[test]
fn build_log_keeps_the_end_of_a_long_step() {
    let mut log = BuildLog::new(&|_| {});
    let output: Vec<String> = (1..=KEPT_LINES + 2).map(|n| format!("line {n}")).collect();
    log.take(&format!("{}\n", output.join("\n")));
    assert_eq!(
        log.failed("failed".to_owned()).to_string(),
        format!(
            "the session image didn't build: failed\n{}",
            output[2..].join("\n")
        )
    );
}

#[test]
fn ensure_image_is_send() {
    fn assert_send<T: Send>(_: &T) {}
    // Never called: it only has to compile, which proves that a spawned task can hold the future.
    let _ = |engine: &Engine| assert_send(&engine.ensure_image(&|_| {}));
}

/// A session of its own runner, from `image`, with its directories under `data`.
fn live_spec(engine: &Engine, data: &Path, image: String) -> ContainerSpec {
    let session_id = uuid::Uuid::new_v4().to_string();
    let paths = session_paths(data, &session_id).unwrap();
    for dir in [&paths.checkout, &paths.loadout, &paths.copilot_home] {
        fs::create_dir_all(dir).unwrap();
    }
    let mut token = [0; 32];
    getrandom::fill(&mut token).unwrap();
    let settings = Settings::default();
    let user = host_user();
    ContainerSpec {
        runner_id: format!("test-{}", uuid::Uuid::new_v4()),
        lease_id: uuid::Uuid::new_v4().to_string(),
        epoch: 1,
        image,
        paths,
        cpus: settings.cpus(),
        memory_bytes: u64::from(settings.memory_gib()) * GIB,
        connection_token: Zeroizing::new(hex::encode(token)),
        keep_id: user.is_some() && engine.kind() == EngineKind::Podman,
        user,
        session_id,
    }
}

async fn run_each(
    engine: &Engine,
    container: &str,
    commands: &[&[&str]],
) -> Result<Vec<ExecOutput>, EngineError> {
    let mut outputs = Vec::with_capacity(commands.len());
    for argv in commands {
        outputs.push(engine.exec(container, argv).await?);
    }
    Ok(outputs)
}

#[tokio::test]
#[ignore = "needs a container engine and FACTORY_TEST_ENGINE=1"]
async fn live_image_has_the_toolchain() {
    if env::var("FACTORY_TEST_ENGINE").as_deref() != Ok("1") {
        eprintln!("skipped: set FACTORY_TEST_ENGINE=1 to run against a container engine");
        return;
    }
    let home = directories::BaseDirs::new()
        .unwrap()
        .home_dir()
        .to_path_buf();
    let engine = Engine::connect(&Settings::default(), &home).await.unwrap();
    let tag = engine
        .ensure_image(&|step| eprintln!("{step}"))
        .await
        .unwrap();
    assert_eq!(tag, image_tag());
    engine.ensure_network().await.unwrap();

    let data = tempfile::tempdir().unwrap();
    let started = engine
        .start(&live_spec(&engine, data.path(), tag))
        .await
        .unwrap();
    let ran = run_each(
        &engine,
        &started.id,
        &[
            &["git", "--version"],
            &["python3", "--version"],
            &["cc", "--version"],
            &["node", "--version"],
            &["id", "-u"],
        ],
    )
    .await;
    engine.stop_and_remove(&started.id).await.unwrap();

    let [git, python, cc, node, uid] = <[ExecOutput; 5]>::try_from(ran.unwrap()).unwrap();
    for tool in [&git, &python, &cc] {
        assert_eq!(tool.exit_code, 0, "{tool:?}");
    }
    assert_eq!(
        (node.exit_code, node.stdout.trim()),
        (0, "v24.22.3"),
        "{node:?}"
    );
    // Linux maps the host's user into the container; elsewhere the image's user runs.
    let expected = host_user().map_or_else(
        || "10001".to_owned(),
        |user| user.split(':').next().unwrap_or_default().to_owned(),
    );
    assert_eq!(uid.stdout.trim(), expected, "{uid:?}");
}
