//! The BYOC runner's proof program. It proves the design's platform assumptions on this computer,
//! and writes a receipt for each proof. The README's "Proving the BYOC runner" tells how to run it.

mod cli;
mod context;
mod device_flow;
mod platform;
mod proofs;
mod receipt;
mod sessions;

use std::{
    env,
    ffi::OsString,
    fmt::Display,
    io::{self, BufRead, IsTerminal, Write},
    path::Path,
    process::{self, ExitCode},
    sync::Arc,
    time::Duration,
};

use factory_runner::{engine::Engine, paths, settings::Settings};

use crate::{
    cli::{Command, RepoRef, RunArgs},
    context::{ProofContext, github_client},
    device_flow::{TokioSleeper, authorize, is_app_client_id},
    proofs::{Proof, proof, run_proof},
    receipt::{ProofReceipt, Secrets, record, write_receipts},
};

/// The variable with the client ID of the GitHub App whose grants the proofs use.
const CLIENT_ID: &str = "FACTORY_GITHUB_CLIENT_ID";
/// The variable with the endpoint that `Engine::connect` tries first.
const ENGINE_HOST: &str = "DOCKER_HOST";
/// The longest that a proof waits for something it expects.
const DEADLINE: Duration = Duration::from_secs(75 * 60);
/// The exit code when a proof failed, or when the run couldn't start.
const FAILED: u8 = 1;
/// The exit code of a usage error.
const USAGE: u8 = 2;

fn main() -> ExitCode {
    let Ok(args) = env::args_os()
        .skip(1)
        .map(OsString::into_string)
        .collect::<Result<Vec<_>, _>>()
    else {
        return stop(USAGE, "the arguments must be valid Unicode");
    };
    match cli::parse(&args) {
        Ok(Command::Run(run_args)) => run(run_args),
        // Task 12 adds the link commands.
        Ok(Command::LinkListen(_) | Command::LinkDial(_)) => {
            stop(FAILED, "the link commands are not implemented yet")
        }
        Err(error) => {
            error.print();
            ExitCode::from(error.exit_code())
        }
    }
}

/// Checks what the selected proofs need from the operator, then runs them.
fn run(args: RunArgs) -> ExitCode {
    if let Some(uri) = &args.engine
        && env::var(ENGINE_HOST).ok().as_deref() != Some(uri.as_str())
    {
        return again_with_engine(uri);
    }
    if !(io::stdin().is_terminal() && io::stdout().is_terminal()) {
        return stop(
            USAGE,
            "run needs an interactive terminal, to show device codes and to ask for confirmation",
        );
    }
    let selected: Vec<&Proof> = args.proofs.iter().filter_map(|&id| proof(id)).collect();
    let needs_grant = selected.iter().any(|proof| proof.needs_grant);
    let client_id = match env::var(CLIENT_ID) {
        Ok(id) if is_app_client_id(&id) => id,
        _ if !needs_grant => String::new(),
        // Without the value, which might be a token set by mistake.
        _ => {
            return stop(
                USAGE,
                format!(
                    "set {CLIENT_ID} to the client ID of a GitHub App with the device flow \
                     enabled, which starts with Iv"
                ),
            );
        }
    };
    if let Some(repo) = &args.repo
        && selected.iter().any(|proof| proof.needs_repo)
        && !confirmed(repo)
    {
        return stop(USAGE, "cancelled before anything ran");
    }
    // Finds out now, rather than after the first proof, whether the receipt file can be written.
    if let Err(error) = write_receipts(&args.receipt, &[], &Secrets::default()) {
        return stop(USAGE, error);
    }
    match tokio::runtime::Runtime::new() {
        Ok(runtime) => runtime.block_on(prove(args, &selected, client_id)),
        Err(error) => stop(FAILED, format!("could not start tokio: {error}")),
    }
}

/// Connects to the engine and runs the device flow when the selected proofs need them, then runs
/// each proof and rewrites the receipt file after it.
async fn prove(args: RunArgs, selected: &[&Proof], client_id: String) -> ExitCode {
    let log: Arc<dyn Fn(&str) + Send + Sync> = Arc::new(|line: &str| println!("{line}"));
    let data = match paths::data_dir() {
        Ok(data) => data,
        Err(error) => return stop(FAILED, error),
    };
    let mut engine = None;
    if selected.iter().any(|proof| proof.needs_engine) {
        match connect(&data, args.engine.as_deref()).await {
            Ok(connected) => {
                log(&format!(
                    "Engine: {:?} at {}, API {}, {}",
                    connected.kind(),
                    connected.endpoint(),
                    connected.api_version(),
                    connected.platform()
                ));
                engine = Some(connected);
            }
            Err(why) => return stop(FAILED, why),
        }
    }
    let http = match github_client() {
        Ok(http) => http,
        Err(error) => return stop(FAILED, format!("could not set up GitHub's client: {error}")),
    };
    let secrets = Secrets::default();
    let mut grant = None;
    if selected.iter().any(|proof| proof.needs_grant) {
        match authorize(&http, &TokioSleeper, &client_id, &*log).await {
            Ok(approved) => {
                secrets.remember(approved.access.expose());
                secrets.remember(&approved.refresh);
                grant = Some(approved);
            }
            Err(error) => return stop(FAILED, format!("the device flow failed: {error}")),
        }
    }
    let ctx = ProofContext {
        engine,
        grant,
        client_id,
        http,
        repo: args.repo,
        model: args.model,
        parallel: args.parallel,
        data,
        secrets,
        deadline: DEADLINE,
        log,
    };

    let mut receipts = Vec::with_capacity(selected.len());
    for proof in selected {
        (ctx.log)(&format!("Proof {}: {}", proof.id, proof.title));
        let receipt = run_proof(proof.id, &ctx).await;
        if let Err(error) = record(&args.receipt, &mut receipts, receipt, &ctx.secrets) {
            return stop(FAILED, error);
        }
        if let Some(receipt) = receipts.last() {
            (ctx.log)(&outcome(receipt));
        }
    }
    if receipts.iter().all(|receipt| receipt.passed) {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(FAILED)
    }
}

/// The engine that `--engine` selected, or else the first that answers.
async fn connect(data: &Path, selected: Option<&str>) -> Result<Engine, String> {
    let settings = Settings::load(data).map_err(|error| error.to_string())?;
    // Only macOS has engines under the home directory.
    let home = env::home_dir().unwrap_or_default();
    let engine = Engine::connect(&settings, &home)
        .await
        .map_err(|error| error.to_string())?;
    match selected {
        Some(uri) if engine.endpoint() != uri => Err(format!(
            "the engine at {uri} did not answer, though the one at {} did",
            engine.endpoint()
        )),
        _ => Ok(engine),
    }
}

/// Runs this program again with `DOCKER_HOST`, the endpoint that `Engine::connect` tries first, set
/// to `uri`, since a process can set its own environment only with unsafe code.
fn again_with_engine(uri: &str) -> ExitCode {
    let status = env::current_exe().and_then(|program| {
        process::Command::new(program)
            .args(env::args_os().skip(1))
            .env(ENGINE_HOST, uri)
            .status()
    });
    match status {
        Ok(status) => ExitCode::from(
            status
                .code()
                .and_then(|code| u8::try_from(code).ok())
                .unwrap_or(FAILED),
        ),
        Err(error) => stop(
            FAILED,
            format!("could not run byoc-proofs again with {ENGINE_HOST} set: {error}"),
        ),
    }
}

/// Whether the operator types `run proofs on <owner>/<name>`, which lets Proof 8 push to the
/// repository.
fn confirmed(repo: &RepoRef) -> bool {
    let phrase = format!("run proofs on {}/{}", repo.owner, repo.name);
    print!(
        "Proof 8 pushes a branch to https://github.com/{}/{}, then deletes it. Type \"{phrase}\" \
         to go on: ",
        repo.owner, repo.name
    );
    let _ = io::stdout().flush();
    let mut answer = String::new();
    io::stdin().lock().read_line(&mut answer).is_ok() && answer.trim() == phrase
}

fn outcome(receipt: &ProofReceipt) -> String {
    let verdict = if receipt.passed { "passed" } else { "failed" };
    match &receipt.problem {
        Some(problem) => format!("Proof {} {verdict}: {problem}", receipt.proof),
        None => format!("Proof {} {verdict}.", receipt.proof),
    }
}

/// Reports why the run stopped, and gives `code`.
fn stop(code: u8, why: impl Display) -> ExitCode {
    eprintln!("error: {why}");
    ExitCode::from(code)
}
