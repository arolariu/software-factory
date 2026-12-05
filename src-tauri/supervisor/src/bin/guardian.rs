use std::process::ExitCode;

fn main() -> ExitCode {
    let mut arguments = std::env::args_os().skip(1);
    if arguments.next().as_deref() == Some(std::ffi::OsStr::new("--version"))
        && arguments.next().is_none()
    {
        println!("factory-desktop-guardian {}", env!("CARGO_PKG_VERSION"));
        return ExitCode::SUCCESS;
    }
    match factory_desktop_supervisor::guardian::run_from_args() {
        Ok(()) => ExitCode::SUCCESS,
        Err(_) => ExitCode::FAILURE,
    }
}
