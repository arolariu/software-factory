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

    match spawn_and_wait(&mut command) {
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

#[cfg(windows)]
fn spawn_and_wait(command: &mut Command) -> std::io::Result<ExitStatus> {
    let mut owned = win_job::OwnedJobChild::spawn(command)?;
    owned.wait()
}

#[cfg(not(windows))]
fn spawn_and_wait(command: &mut Command) -> std::io::Result<ExitStatus> {
    command.status()
}

#[cfg(windows)]
mod win_job {
    use std::{
        io, mem,
        os::windows::{
            io::{AsRawHandle, FromRawHandle, OwnedHandle},
            process::CommandExt,
        },
        process::{Child, Command, ExitStatus},
        ptr::null,
    };

    use windows_sys::Win32::System::{
        JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
            SetInformationJobObject,
        },
        Threading::CREATE_NO_WINDOW,
    };

    /// Owns a child process assigned to a Windows Job Object configured with
    /// `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` so terminating the launcher (for example via Task
    /// Scheduler `/End`) immediately terminates `factory-runner.exe` as well.
    pub(crate) struct OwnedJobChild {
        pub(crate) child: Child,
        pub(crate) job: OwnedHandle,
    }

    impl OwnedJobChild {
        pub(crate) fn spawn(command: &mut Command) -> io::Result<Self> {
            let job = create_kill_on_close_job()?;
            let mut child = command.creation_flags(CREATE_NO_WINDOW).spawn()?;
            // SAFETY: Both handles are valid Win32 kernel handles owned by `job` and `child`.
            if unsafe { AssignProcessToJobObject(job.as_raw_handle(), child.as_raw_handle()) } == 0
            {
                let error = io::Error::last_os_error();
                let _ = child.kill();
                let _ = child.wait();
                return Err(error);
            }
            Ok(Self { child, job })
        }

        pub(crate) fn wait(&mut self) -> io::Result<ExitStatus> {
            let status = self.child.wait()?;
            let _keep_job_alive_until_child_exits = &self.job;
            Ok(status)
        }
    }

    fn create_kill_on_close_job() -> io::Result<OwnedHandle> {
        // SAFETY: Null security attributes and null name create an unnamed anonymous job object.
        let raw = unsafe { CreateJobObjectW(null(), null()) };
        if raw.is_null() {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: `raw` is a newly created, non-null owned Win32 handle.
        let job = unsafe { OwnedHandle::from_raw_handle(raw) };
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        // SAFETY: `limits` is initialized and sized to `JOBOBJECT_EXTENDED_LIMIT_INFORMATION`.
        let ok = unsafe {
            SetInformationJobObject(
                job.as_raw_handle(),
                JobObjectExtendedLimitInformation,
                (&raw const limits).cast(),
                mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(job)
    }
}

#[cfg(test)]
mod tests;
