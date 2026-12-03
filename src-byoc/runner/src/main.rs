use std::process::ExitCode;

use clap::{Parser, Subcommand};
use factory_runner::doctor;

/// Runs Software Factory sessions in containers on this computer.
#[derive(Parser)]
#[command(version)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Checks whether this computer can host sessions, and shows the capacity that the runner
    /// would report. Exits with 1 when a check fails.
    Doctor {
        /// Builds the session image when it's missing.
        #[arg(long)]
        build: bool,
        /// Prints the report as JSON.
        #[arg(long)]
        json: bool,
    },
}

fn main() -> ExitCode {
    match Cli::parse().command {
        Command::Doctor { build, json } => run_doctor(build, json),
    }
}

fn run_doctor(build: bool, json: bool) -> ExitCode {
    let runtime = match tokio::runtime::Runtime::new() {
        Ok(runtime) => runtime,
        Err(error) => {
            eprintln!("error: could not start tokio: {error}");
            return ExitCode::FAILURE;
        }
    };
    let report = runtime.block_on(doctor::run(build));
    if json {
        let text = serde_json::to_string_pretty(&report).expect("a report is plain data");
        println!("{text}");
    } else {
        print!("{}", report.render());
    }
    ExitCode::from(u8::try_from(report.exit_code()).unwrap_or(1))
}
