//! Fixtures for the live tests, which need a container engine and `FACTORY_TEST_ENGINE=1`.

use std::{env, fs, path::Path};

use zeroize::Zeroizing;

use crate::{
    capacity::GIB,
    engine::{ContainerSpec, Engine, EngineKind, host_user},
    image::BASE_IMAGE,
    paths::session_paths,
    settings::Settings,
};

/// The engine that `Engine::connect` finds, with the base image pulled and the network in place,
/// when `FACTORY_TEST_ENGINE=1`.
pub(crate) async fn live_engine() -> Option<Engine> {
    if env::var("FACTORY_TEST_ENGINE").as_deref() != Ok("1") {
        eprintln!("skipped: set FACTORY_TEST_ENGINE=1 to run against a container engine");
        return None;
    }
    let home = directories::BaseDirs::new()
        .unwrap()
        .home_dir()
        .to_path_buf();
    let engine = Engine::connect(&Settings::default(), &home).await.unwrap();
    engine.pull(BASE_IMAGE).await.unwrap();
    engine.ensure_network().await.unwrap();
    Some(engine)
}

/// A session of its own runner, from `image`, with its directories under `data` and a random
/// connection token.
pub(crate) fn live_spec(engine: &Engine, data: &Path, image: &str) -> ContainerSpec {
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
        epoch: 3,
        image: image.to_owned(),
        paths,
        cpus: settings.cpus(),
        memory_bytes: u64::from(settings.memory_gib()) * GIB,
        connection_token: Zeroizing::new(hex::encode(token)),
        keep_id: user.is_some() && engine.kind() == EngineKind::Podman && engine.is_rootless(),
        user,
        session_id,
    }
}
