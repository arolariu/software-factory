use clap::Parser;

/// Runs Software Factory sessions in containers on this computer.
#[derive(Parser)]
#[command(version)]
struct Cli {}

fn main() {
    Cli::parse();
}
