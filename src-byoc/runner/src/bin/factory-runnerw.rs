#![cfg_attr(windows, windows_subsystem = "windows")]

use std::{
    env,
    process::{Command, ExitCode, ExitStatus},
};

use factory_runner::cli::{launcher_args, resolve_sibling_runner};

fn main() -> ExitCode {
    let Ok(current_exe) = env::current_exe() else {
        return ExitCode::FAILURE;
    };
    let runner_path = resolve_sibling_runner(&current_exe);
    let args = launcher_args(env::args_os().skip(1));

    let mut command = Command::new(&runner_path);
    command.args(&args);

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }

    match command.status() {
        Ok(status) => exit_code_from_status(status),
        Err(_) => ExitCode::FAILURE,
    }
}

fn exit_code_from_status(status: ExitStatus) -> ExitCode {
    if status.success() {
        return ExitCode::SUCCESS;
    }
    match status.code().and_then(|code| u8::try_from(code).ok()) {
        Some(code) if code != 0 => ExitCode::from(code),
        _ => ExitCode::FAILURE,
    }
}
