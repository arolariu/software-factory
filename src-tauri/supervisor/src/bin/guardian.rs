use std::process::ExitCode;

fn main() -> ExitCode {
    match factory_desktop_supervisor::guardian::run_from_args() {
        Ok(()) => ExitCode::SUCCESS,
        Err(_) => ExitCode::FAILURE,
    }
}
