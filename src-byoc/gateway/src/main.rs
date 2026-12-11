use std::process::ExitCode;

use factory_gateway::{PAIRING_IDLE_TIMEOUT, run_gateway};
use tokio::io::BufReader;

#[tokio::main]
async fn main() -> ExitCode {
    run_gateway(
        BufReader::new(tokio::io::stdin()),
        tokio::io::stdout(),
        PAIRING_IDLE_TIMEOUT,
    )
    .await
}
