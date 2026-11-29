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
    panic::{self, PanicHookInfo},
    path::Path,
    process::ExitCode,
    sync::{Arc, RwLock},
    time::Duration,
};

use factory_runner::{engine::Engine, paths, settings::Settings};
use tokio::sync::OnceCell;

use crate::{
    cli::{Command, LinkArgs, RepoRef, RunArgs},
    context::{ProofContext, github_client},
    device_flow::{TokioSleeper, authorize, is_app_client_id},
    proofs::{Proof, proof, run_proof},
    receipt::{Identity, ProofReceipt, Secrets, record, write_receipts},
};

/// The variable with the client ID of the GitHub App whose grants the proofs use.
const CLIENT_ID: &str = "FACTORY_GITHUB_CLIENT_ID";
/// The longest that a proof waits for something it expects.
const DEADLINE: Duration = Duration::from_secs(75 * 60);
/// The exit code when a proof failed, or when the run couldn't start.
const FAILED: u8 = 1;
/// The exit code of a usage error.
const USAGE: u8 = 2;

fn main() -> ExitCode {
    panic::set_hook(Box::new(report_panic));
    let Ok(args) = env::args_os()
        .skip(1)
        .map(OsString::into_string)
        .collect::<Result<Vec<_>, _>>()
    else {
        return stop(USAGE, "the arguments must be valid Unicode");
    };
    match cli::parse(&args) {
        Ok(Command::Run(run_args)) => run(run_args),
        Ok(Command::LinkListen(link_args)) => link(&link_args, Link::Listen),
        Ok(Command::LinkDial(link_args)) => link(&link_args, Link::Dial),
        Err(error) => {
            error.print();
            ExitCode::from(error.exit_code())
        }
    }
}

/// Reports where a panic happened, but never its message, which could hold a token: the receipt
/// of the proof that panicked records the message, once the receipt guard has passed it.
fn report_panic(info: &PanicHookInfo<'_>) {
    match info.location() {
        Some(at) => eprintln!(
            "byoc-proofs: a panic at {}:{}; its proof's receipt records the message",
            at.file(),
            at.line()
        ),
        None => eprintln!("byoc-proofs: a panic; its proof's receipt records the message"),
    }
}

/// Checks what the selected proofs need from the operator, then runs them.
fn run(args: RunArgs) -> ExitCode {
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
    let identity = Identity::this_computer();
    match tokio::runtime::Runtime::new() {
        Ok(runtime) => runtime.block_on(prove(args, &selected, client_id, &identity)),
        Err(error) => stop(FAILED, format!("could not start tokio: {error}")),
    }
}

/// Connects to the engine and runs the device flow when the selected proofs need them, then runs
/// each proof and rewrites the receipt file after it, without `identity`'s names.
async fn prove(
    args: RunArgs,
    selected: &[&Proof],
    client_id: String,
    identity: &Identity,
) -> ExitCode {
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
                    "Engine: {:?} {} at {}, API {}, {}",
                    connected.kind(),
                    connected.version(),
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
        grant: Arc::new(RwLock::new(grant)),
        client_id,
        http,
        repo: args.repo,
        model: args.model,
        parallel: args.parallel,
        data,
        secrets,
        deadline: DEADLINE,
        log,
        session_image: OnceCell::new(),
    };

    let mut receipts = Vec::with_capacity(selected.len());
    for proof in selected {
        (ctx.log)(&format!("Proof {}: {}", proof.id, proof.title));
        let receipt = run_proof(proof.id, &ctx).await;
        if let Err(error) = record(
            &args.receipt,
            &mut receipts,
            receipt,
            &ctx.secrets,
            identity,
        ) {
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

/// Proof 5's link commands.
#[derive(Clone, Copy)]
enum Link {
    Listen,
    Dial,
}

/// Runs `link-listen` or `link-dial`, and writes its receipt. A relay that contradicts the
/// scenario is a usage error, before anything connects.
fn link(args: &LinkArgs, command: Link) -> ExitCode {
    let scenario = match platform::check_link_args(args) {
        Ok(scenario) => scenario,
        Err(why) => return stop(USAGE, why),
    };
    // Finds out now, rather than after the measurements, whether the receipt file can be written.
    if let Err(error) = write_receipts(&args.receipt, &[], &Secrets::default()) {
        return stop(USAGE, error);
    }
    let runtime = match tokio::runtime::Runtime::new() {
        Ok(runtime) => runtime,
        Err(error) => return stop(FAILED, format!("could not start tokio: {error}")),
    };
    let secrets = Secrets::default();
    let receipt = runtime.block_on(async {
        match command {
            Link::Listen => platform::link_listen(args, scenario, &secrets).await,
            Link::Dial => platform::link_dial(args, scenario).await,
        }
    });
    let mut receipts = Vec::with_capacity(1);
    let identity = Identity::this_computer();
    if let Err(error) = record(&args.receipt, &mut receipts, receipt, &secrets, &identity) {
        return stop(FAILED, error);
    }
    for receipt in &receipts {
        println!("{}", outcome(receipt));
    }
    if receipts.iter().all(|receipt| receipt.passed) {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(FAILED)
    }
}

/// The engine at `--engine`'s endpoint, or else the first that answers.
async fn connect(data: &Path, uri: Option<&str>) -> Result<Engine, String> {
    let settings = Settings::load(data).map_err(|error| error.to_string())?;
    let engine = match uri {
        Some(uri) => Engine::connect_uri(&settings, uri).await,
        None => {
            // Only macOS has engines under the home directory.
            let home = env::home_dir().unwrap_or_default();
            Engine::connect(&settings, &home).await
        }
    };
    engine.map_err(|error| error.to_string())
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
