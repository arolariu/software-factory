//! The session image: GitHub's Copilot image, pinned by digest, plus git, a C toolchain, Python 3
//! and Node.js. The runner builds it on the requester's computer from the recipe that it carries,
//! once for each runner version and recipe.

use std::collections::VecDeque;

use bollard::{body_full, errors::Error as ApiError, query_parameters::BuildImageOptionsBuilder};
use futures_util::StreamExt;
use sha2::{Digest, Sha256};

use crate::engine::{Engine, EngineError};

/// The Copilot CLI that copilot-sdk 2.0.4 pairs with, for `linux/amd64` and `linux/arm64`.
pub const BASE_IMAGE: &str = "ghcr.io/github/copilot-cli:1.0.117@sha256:b0c9fef096b841c0ed1ad121b8d389b09eaf1f7995b40b0383668f523cc09146";
/// The session image's recipe, which builds on [`BASE_IMAGE`].
pub const RECIPE: &str = include_str!("image/Containerfile");
/// The build context's only file, which holds [`RECIPE`].
const RECIPE_FILE: &str = "Containerfile";
/// The lines of a failing step's output that its error keeps.
const KEPT_LINES: usize = 10;

/// The lower-case SHA-256 hex of [`RECIPE`].
pub fn recipe_digest() -> String {
    hex::encode(Sha256::digest(RECIPE))
}

/// `factory-runner-session:<runner version>-<the recipe digest's first 12 hex>`, so that a new
/// runner version or a new recipe builds a new image.
pub fn image_tag() -> String {
    let digest = recipe_digest();
    format!(
        "factory-runner-session:{}-{}",
        env!("CARGO_PKG_VERSION"),
        &digest[..12]
    )
}

/// A tar archive that holds [`RECIPE`] alone, as `Containerfile`, with mode 0644 and mtime 0.
pub fn build_context() -> Vec<u8> {
    let mut header = tar::Header::new_gnu();
    header.set_entry_type(tar::EntryType::Regular);
    header.set_size(RECIPE.len() as u64);
    header.set_mode(0o644);
    header.set_mtime(0);
    let mut context = tar::Builder::new(Vec::new());
    // Writing to memory can't fail, and the file's name is short and relative.
    context
        .append_data(&mut header, RECIPE_FILE, RECIPE.as_bytes())
        .expect("the recipe fits in a tar archive");
    context
        .into_inner()
        .expect("a tar archive in memory finishes")
}

impl Engine {
    /// The session image's tag, once the engine has the image. Unless it has it already, this
    /// pulls [`BASE_IMAGE`], then builds [`RECIPE`] and reports each build step through
    /// `progress`, which is `Sync` so that a spawned task can hold the future.
    pub async fn ensure_image(
        &self,
        progress: &(dyn Fn(&str) + Sync),
    ) -> Result<String, EngineError> {
        let tag = image_tag();
        match self.client().inspect_image(&tag).await {
            Ok(_) => return Ok(tag),
            Err(ApiError::DockerResponseServerError {
                status_code: 404, ..
            }) => {}
            Err(error) => return Err(error.into()),
        }
        self.pull(BASE_IMAGE).await?;
        let options = BuildImageOptionsBuilder::new()
            .dockerfile(RECIPE_FILE)
            .t(&tag)
            .rm(true)
            .forcerm(true)
            .build();
        let context = body_full(build_context().into());
        let mut build = self.client().build_image(options, None, Some(context));
        let mut log = BuildLog::new(progress);
        while let Some(info) = build.next().await {
            match info {
                Ok(info) => {
                    log.take(info.stream.as_deref().unwrap_or_default());
                    if let Some(message) = info
                        .error_detail
                        .and_then(|detail| detail.message)
                        .filter(|message| !message.is_empty())
                    {
                        return Err(log.failed(message));
                    }
                }
                Err(ApiError::DockerStreamError { error }) => return Err(log.failed(error)),
                Err(error) => return Err(error.into()),
            }
        }
        match self.client().inspect_image(&tag).await {
            Ok(_) => Ok(tag),
            Err(ApiError::DockerResponseServerError {
                status_code: 404, ..
            }) => Err(log.failed("the build ended without creating the image".to_owned())),
            Err(error) => Err(error.into()),
        }
    }
}

/// Follows a build's output: it reports each step through `progress`, and keeps the last lines of
/// the running step's output, which tell why the step failed.
struct BuildLog<'a> {
    progress: &'a (dyn Fn(&str) + Sync),
    tail: VecDeque<String>,
}

impl<'a> BuildLog<'a> {
    fn new(progress: &'a (dyn Fn(&str) + Sync)) -> Self {
        BuildLog {
            progress,
            tail: VecDeque::with_capacity(KEPT_LINES),
        }
    }

    /// Takes the next piece of output. A step starts with a line such as Docker's
    /// `Step 2/6 : USER root` or Buildah's `STEP 2/6: USER root`.
    fn take(&mut self, output: &str) {
        for line in output.lines() {
            let line = without_colors(line);
            let line = line.trim_end();
            if line.is_empty() {
                continue;
            }
            if line.starts_with("Step ") || line.starts_with("STEP ") {
                (self.progress)(line);
                self.tail.clear();
            } else {
                if self.tail.len() == KEPT_LINES {
                    self.tail.pop_front();
                }
                self.tail.push_back(line.to_owned());
            }
        }
    }

    /// The error for a build that failed for the engine's `reason`.
    fn failed(self, reason: String) -> EngineError {
        let mut message = reason;
        for line in self.tail {
            message.push('\n');
            message.push_str(&line);
        }
        EngineError::Build(message)
    }
}

/// `line` without terminal escape codes. Docker's builder wraps a step's standard error in
/// `ESC[91m` and `ESC[0m`, to print it in red.
fn without_colors(line: &str) -> String {
    let mut plain = String::with_capacity(line.len());
    let mut rest = line;
    while let Some(start) = rest.find("\u{1b}[") {
        plain.push_str(&rest[..start]);
        let code = &rest[start + 2..];
        // A code ends with its first character from `@` to `~`.
        let end = code
            .find(|c| ('@'..='~').contains(&c))
            .map_or(code.len(), |end| end + 1);
        rest = &code[end..];
    }
    plain.push_str(rest);
    plain
}

#[cfg(test)]
mod tests;
