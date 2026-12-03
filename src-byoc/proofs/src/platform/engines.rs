//! Proof 6's observations on the run's engine, and the containers of the proofs' own, which
//! Proof 8 uses too.

use std::{fs, io, path::Path, time::Instant};

use factory_runner::{
    capacity::GIB,
    engine::{ContainerSpec, Engine, EngineKind, ExecOutput, Labeled, host_user},
    paths::{SessionPaths, session_paths},
    settings::Settings,
    token::connection_token,
};
use uuid::Uuid;

use super::{
    CPUS, EngineFacts, MEMORY_GIB, P6Observed, PlatformError, files_error, millis, quoted,
};
use crate::{
    context::ProofContext,
    sessions::rig::{remove_now, session_image},
};

/// 20,000 files of 1 KiB with the shell's own `printf`, so that no process starts for each, then
/// one file of 256 MiB with `dd`, all under the directory `$1`.
const BIND_IO_SCRIPT: &str = "set -e
mkdir -p \"$1/small\"
i=0
while [ \"$i\" -lt 20000 ]; do
  printf '%1024s' '' > \"$1/small/$i\"
  i=$((i + 1))
done
dd if=/dev/zero of=\"$1/big\" bs=1048576 count=256 conv=fsync 2>/dev/null
";

/// Observes Proof 6 on the run's engine: a hardened container and its checks, then a fresh one for
/// the bind mount's I/O.
pub(super) async fn observe(
    ctx: &ProofContext,
    observed: &mut P6Observed,
) -> Result<(), PlatformError> {
    let engine = ctx.engine.as_ref().ok_or(PlatformError::NoEngine)?;
    observed.engine = EngineFacts::of(engine);
    // The same helper as the rigs', so that the run ensures the network and the image once.
    let image = session_image(ctx, engine).await?;
    observed.image_tag = Some(image.clone());
    harden(ctx, engine, &image, observed).await?;
    (ctx.log)("Proof 6: timing checkout I/O through the bind mount, which takes a few minutes.");
    let mut container = ProofContainer::new(ctx, engine, image)?;
    container.start().await?;
    observed.bind_io_tmp_ms = Some(timed_io(&container, "/tmp/proof-6-io").await?);
    observed.bind_io_workspace_ms = Some(timed_io(&container, "/workspace/proof-6-io").await?);
    container.stop().await?;
    container.remove_files();
    Ok(())
}

async fn harden(
    ctx: &ProofContext,
    engine: &Engine,
    image: &str,
    observed: &mut P6Observed,
) -> Result<(), PlatformError> {
    let mut container = ProofContainer::new(ctx, engine, image.to_owned())?;
    let id = container.start().await?;
    observed.tag_resolved = Some(true);
    observed.inspected = Some(engine.inspect(&id).await?);
    let status = container.exec(&["cat", "/proc/self/status"]).await?;
    if status.exit_code == 0 {
        observed.cap_bnd = status_field(&status.stdout, "CapBnd");
        observed.no_new_privs = status_field(&status.stdout, "NoNewPrivs");
    }
    observed.memory_max = read_inside(&container, "/sys/fs/cgroup/memory.max").await?;
    observed.pids_max = read_inside(&container, "/sys/fs/cgroup/pids.max").await?;
    observed.cpu_max = read_inside(&container, "/sys/fs/cgroup/cpu.max").await?;
    let paths = container.paths().clone();
    let written = write_through(&container, "/workspace/proof-6.txt", &paths.checkout).await?;
    observed.workspace_written = Some(written == (true, true));
    let written = write_through(
        &container,
        "/copilot-home/proof-6/written.txt",
        &paths.copilot_home.join("proof-6"),
    )
    .await?;
    observed.copilot_home_written = Some(written == (true, true));
    let written = write_through(&container, "/loadout/proof-6.txt", &paths.loadout).await?;
    observed.loadout_read_only = Some(written == (false, false));

    let settings = Settings::load(&ctx.data)?;
    let restarted = Engine::connect_uri(&settings, engine.endpoint()).await?;
    let spec = container.spec();
    let listed = restarted.list(&spec.runner_id).await?;
    drop(restarted);
    let expected = Labeled {
        id,
        session_id: spec.session_id.clone(),
        lease_id: spec.lease_id.clone(),
        epoch: spec.epoch,
        running: true,
    };
    observed.listed_after_restart = Some(listed == [expected]);

    container.stop().await?;
    let runner_id = container.spec().runner_id.clone();
    observed.container_removed = Some(engine.list(&runner_id).await?.is_empty());
    observed.session_dir_removed = Some(container.remove_files() && !paths.root.exists());
    Ok(())
}

/// The trimmed contents of `path` in the container, when `cat` can read it.
async fn read_inside(
    container: &ProofContainer<'_>,
    path: &str,
) -> Result<Option<String>, PlatformError> {
    let output = container.exec(&["cat", path]).await?;
    Ok((output.exit_code == 0).then(|| output.stdout.trim().to_owned()))
}

/// `/proc/<pid>/status`'s field `name`.
pub(super) fn status_field(status: &str, name: &str) -> Option<String> {
    status.lines().find_map(|line| {
        let (field, value) = line.split_once(':')?;
        (field == name).then(|| value.trim().to_owned())
    })
}

/// Writes a line to the file `inside` in the container: whether the write succeeded there, and
/// whether the host then reads that line in the file of the same name in `dir`.
async fn write_through(
    container: &ProofContainer<'_>,
    inside: &str,
    dir: &Path,
) -> Result<(bool, bool), PlatformError> {
    const LINE: &str = "Written by Proof 6.";
    let script = format!("mkdir -p \"${{1%/*}}\" && echo '{LINE}' > \"$1\"");
    let output = container.exec(&["sh", "-c", &script, "sh", inside]).await?;
    let name = inside.rsplit('/').next().unwrap_or(inside);
    let seen = fs::read_to_string(dir.join(name)).is_ok_and(|text| text.trim() == LINE);
    Ok((output.exit_code == 0, seen))
}

/// Milliseconds for [`BIND_IO_SCRIPT`] under `dir` in the container, timed from the host.
async fn timed_io(container: &ProofContainer<'_>, dir: &str) -> Result<f64, PlatformError> {
    let started = Instant::now();
    let output = container
        .exec(&["sh", "-c", BIND_IO_SCRIPT, "sh", dir])
        .await?;
    if output.exit_code != 0 {
        return Err(PlatformError::Unexpected(format!(
            "the bind-mount I/O under {dir} exited with {}: {}",
            output.exit_code,
            quoted(&output.stderr)
        )));
    }
    Ok(millis(started.elapsed()).round())
}

/// A session container of the proof's own, from the session image, with no Copilot session in
/// it. Dropping it removes the container and the session's directory, as a dropped `SessionRig`
/// does.
pub(super) struct ProofContainer<'a> {
    ctx: &'a ProofContext,
    engine: &'a Engine,
    spec: ContainerSpec,
    id: Option<String>,
    /// Whether the session's directory was deleted already.
    removed: bool,
}

impl<'a> ProofContainer<'a> {
    /// A new session of a runner of the proof's own, with its directories under the runner's data
    /// directory and the session defaults' limits. From now on, dropping it deletes the
    /// directories.
    pub(super) fn new(
        ctx: &'a ProofContext,
        engine: &'a Engine,
        image: String,
    ) -> Result<ProofContainer<'a>, PlatformError> {
        let session_id = Uuid::new_v4().to_string();
        let user = host_user();
        let spec = ContainerSpec {
            // A label of the proof's own, so that a container it leaves behind is recognizable.
            runner_id: format!("byoc-proofs-{}", Uuid::new_v4()),
            session_id: session_id.clone(),
            lease_id: Uuid::new_v4().to_string(),
            epoch: 1,
            image,
            paths: session_paths(&ctx.data, &session_id)?,
            cpus: CPUS,
            memory_bytes: MEMORY_GIB * GIB,
            connection_token: connection_token(),
            keep_id: user.is_some() && engine.kind() == EngineKind::Podman && engine.is_rootless(),
            user,
        };
        ctx.secrets.remember(&spec.connection_token);
        Ok(ProofContainer {
            ctx,
            engine,
            spec,
            id: None,
            removed: false,
        })
    }

    pub(super) fn spec(&self) -> &ContainerSpec {
        &self.spec
    }

    pub(super) fn paths(&self) -> &SessionPaths {
        &self.spec.paths
    }

    /// Starts the container on the session's directories, creating those that are missing, and
    /// returns its ID.
    pub(super) async fn start(&mut self) -> Result<String, PlatformError> {
        let paths = &self.spec.paths;
        for dir in [&paths.checkout, &paths.loadout, &paths.copilot_home] {
            fs::create_dir_all(dir).map_err(|error| files_error("create", dir, &error))?;
        }
        let id = self.engine.start(&self.spec).await?.id;
        self.id = Some(id.clone());
        Ok(id)
    }

    pub(super) async fn exec(&self, argv: &[&str]) -> Result<ExecOutput, PlatformError> {
        let id = self.id.as_deref().ok_or_else(|| {
            PlatformError::Unexpected("the proof's container isn't running".to_owned())
        })?;
        Ok(self.engine.exec(id, argv).await?)
    }

    /// Stops and removes the container. Its directories stay.
    pub(super) async fn stop(&mut self) -> Result<(), PlatformError> {
        if let Some(id) = &self.id {
            self.engine.stop_and_remove(id).await?;
            self.id = None;
        }
        Ok(())
    }

    /// Deletes the session's directory, and tells whether it's gone.
    pub(super) fn remove_files(&mut self) -> bool {
        self.removed = true;
        let root = &self.spec.paths.root;
        match fs::remove_dir_all(root) {
            Ok(()) => true,
            Err(error) if error.kind() == io::ErrorKind::NotFound => true,
            Err(error) => {
                (self.ctx.log)(&format!("Could not remove {}: {error}", root.display()));
                false
            }
        }
    }
}

impl Drop for ProofContainer<'_> {
    /// Removes the container and the session's directory, when the proof didn't.
    fn drop(&mut self) {
        if let Some(id) = self.id.take()
            && let Err(why) = remove_now(self.engine, &id)
        {
            (self.ctx.log)(&format!(
                "The proof's container {id} was left behind ({why}). Its runner label is {}.",
                self.spec.runner_id
            ));
        }
        if !self.removed {
            self.remove_files();
        }
    }
}
