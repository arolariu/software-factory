use std::{
    env,
    ffi::OsString,
    io::{self, Read, Write},
    path::PathBuf,
    process::Stdio,
    sync::mpsc,
    thread,
    time::Duration,
};

use zeroize::{Zeroize, Zeroizing};

use platform::NodeTree;

const PRIVATE_FRAME_BYTES: usize = 64;
const NODE_STOP_TIMEOUT: Duration = Duration::from_secs(4);
const POLL_INTERVAL: Duration = Duration::from_millis(25);
const SANITIZED_STARTUP_ERROR: &[u8] = b"error startup\n";

#[cfg(unix)]
use std::sync::atomic::{AtomicBool, Ordering};

#[cfg(unix)]
static TERMINATION_REQUESTED: AtomicBool = AtomicBool::new(false);

#[derive(Debug)]
pub(crate) struct GuardianOptions {
    pub(crate) node: PathBuf,
    pub(crate) stage: PathBuf,
    pub(crate) node_args: Vec<OsString>,
}

impl GuardianOptions {
    fn from_args(mut arguments: impl Iterator<Item = OsString>) -> io::Result<Self> {
        let node = arguments
            .next()
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "Missing Node path."))?;
        let stage = arguments
            .next()
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "Missing stage path."))?;
        if arguments.next().as_deref() != Some(std::ffi::OsStr::new("--")) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Missing Node argument separator.",
            ));
        }
        let node_args = arguments.collect::<Vec<_>>();
        if node_args.is_empty() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Missing Node arguments.",
            ));
        }
        Ok(Self {
            node: node.into(),
            stage: stage.into(),
            node_args,
        })
    }
}

pub fn run_from_args() -> io::Result<()> {
    run(GuardianOptions::from_args(env::args_os().skip(1))?)
}

pub(crate) fn run(options: GuardianOptions) -> io::Result<()> {
    #[cfg(unix)]
    install_signal_handler()?;

    let stdin = io::stdin();
    let stdout = io::stdout();
    supervise(options, stdin, stdout)
}

fn supervise(
    options: GuardianOptions,
    mut input: impl Read + Send,
    output: impl Write + Send,
) -> io::Result<()> {
    let mut frame = Zeroizing::new([0_u8; PRIVATE_FRAME_BYTES]);
    match input.read_exact(frame.as_mut_slice()) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => return Ok(()),
        Err(error) => return Err(error),
    }

    let mut node = match NodeTree::spawn(options) {
        Ok(node) => node,
        Err(_) => {
            let mut output = output;
            output.write_all(SANITIZED_STARTUP_ERROR)?;
            output.flush()?;
            return Ok(());
        }
    };
    let mut node_input = node
        .take_stdin()
        .ok_or_else(|| io::Error::other("The desktop Node control pipe is unavailable."))?;
    let node_output = node
        .take_stdout()
        .ok_or_else(|| io::Error::other("The desktop Node readiness pipe is unavailable."))?;
    if let Err(error) = node_input
        .write_all(frame.as_slice())
        .and_then(|_| node_input.flush())
    {
        frame.zeroize();
        node.force_stop_tree()?;
        let mut output = output;
        let _ = output.write_all(SANITIZED_STARTUP_ERROR);
        let _ = output.flush();
        return Err(error);
    }
    frame.zeroize();

    thread::scope(|scope| {
        let (control_closed, control_state) = mpsc::channel();
        let control = scope.spawn(move || {
            let state = io::copy(&mut input, &mut node_input);
            let _ = control_closed.send(());
            state
        });
        let readiness = scope.spawn(move || {
            let mut node_output = node_output;
            let mut output = output;
            io::copy(&mut node_output, &mut output)
        });

        loop {
            if control_state.try_recv().is_ok() || termination_requested() {
                break;
            }
            thread::sleep(POLL_INTERVAL);
        }

        let cleanup = node.stop_tree(NODE_STOP_TIMEOUT);
        let control_result = control
            .join()
            .map_err(|_| io::Error::other("The desktop control relay could not finish."))?;
        let readiness_result = readiness
            .join()
            .map_err(|_| io::Error::other("The desktop readiness relay could not finish."))?;
        cleanup?;
        let _ = control_result;
        let _ = readiness_result;
        Ok(())
    })
}

#[cfg(unix)]
fn termination_requested() -> bool {
    TERMINATION_REQUESTED.load(Ordering::Relaxed)
}

#[cfg(not(unix))]
fn termination_requested() -> bool {
    false
}

#[cfg(unix)]
fn install_signal_handler() -> io::Result<()> {
    TERMINATION_REQUESTED.store(false, Ordering::Relaxed);
    extern "C" fn request_termination(_: libc::c_int) {
        TERMINATION_REQUESTED.store(true, Ordering::Relaxed);
    }
    let handler = request_termination as *const () as libc::sighandler_t;
    let previous = unsafe { libc::signal(libc::SIGTERM, handler) };
    if previous == libc::SIG_ERR {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

fn node_command(options: &GuardianOptions) -> std::process::Command {
    let mut command = std::process::Command::new(&options.node);
    command
        .args(&options.node_args)
        .current_dir(&options.stage)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .env_remove("NODE_TLS_REJECT_UNAUTHORIZED")
        .env_remove("FACTORY_DESKTOP_SMOKE_READY_FILE");
    command
}

#[cfg(windows)]
mod platform {
    use std::{
        io, mem,
        os::windows::{
            io::{AsRawHandle, FromRawHandle, OwnedHandle},
            process::CommandExt,
        },
        process::{Child, ChildStdin, ChildStdout},
        ptr::null,
        thread,
        time::{Duration, Instant},
    };

    use windows_sys::Win32::System::{
        JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JobObjectBasicAccountingInformation, JobObjectExtendedLimitInformation,
            QueryInformationJobObject, SetInformationJobObject, TerminateJobObject,
        },
        Threading::CREATE_NO_WINDOW,
    };

    use super::{GuardianOptions, POLL_INTERVAL, node_command};

    pub(super) struct NodeTree {
        child: Child,
        job: OwnedHandle,
        finished: bool,
    }

    impl NodeTree {
        pub(super) fn spawn(options: GuardianOptions) -> io::Result<Self> {
            let job = create_job()?;
            let mut child = node_command(&options)
                .creation_flags(CREATE_NO_WINDOW)
                .spawn()?;
            if unsafe { AssignProcessToJobObject(job.as_raw_handle(), child.as_raw_handle()) } == 0
            {
                let error = io::Error::last_os_error();
                let _ = child.kill();
                let _ = child.wait();
                return Err(error);
            }
            Ok(Self {
                child,
                job,
                finished: false,
            })
        }

        pub(super) fn take_stdin(&mut self) -> Option<ChildStdin> {
            self.child.stdin.take()
        }

        pub(super) fn take_stdout(&mut self) -> Option<ChildStdout> {
            self.child.stdout.take()
        }

        pub(super) fn stop_tree(&mut self, timeout: Duration) -> io::Result<()> {
            let deadline = Instant::now() + timeout;
            while self.child.try_wait()?.is_none() {
                if Instant::now() >= deadline {
                    return self.force_stop_tree();
                }
                thread::sleep(POLL_INTERVAL);
            }
            let proof_deadline = Instant::now() + Duration::from_secs(2);
            terminate_active_job(&self.job, proof_deadline)?;
            self.child.wait()?;
            wait_for_empty_job(&self.job, proof_deadline)?;
            self.finished = true;
            Ok(())
        }

        pub(super) fn force_stop_tree(&mut self) -> io::Result<()> {
            let deadline = Instant::now() + Duration::from_secs(2);
            terminate_active_job(&self.job, deadline)?;
            self.child.wait()?;
            wait_for_empty_job(&self.job, deadline)?;
            self.finished = true;
            Ok(())
        }
    }

    impl Drop for NodeTree {
        fn drop(&mut self) {
            if !self.finished {
                let _ = self.force_stop_tree();
            }
        }
    }

    fn create_job() -> io::Result<OwnedHandle> {
        let raw = unsafe { CreateJobObjectW(null(), null()) };
        if raw.is_null() {
            return Err(io::Error::last_os_error());
        }
        let job = unsafe { OwnedHandle::from_raw_handle(raw) };
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if unsafe {
            SetInformationJobObject(
                job.as_raw_handle(),
                JobObjectExtendedLimitInformation,
                (&raw const limits).cast(),
                mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(job)
    }

    fn active_processes(job: &OwnedHandle) -> io::Result<u32> {
        let mut information = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
        let mut returned = 0;
        if unsafe {
            QueryInformationJobObject(
                job.as_raw_handle(),
                JobObjectBasicAccountingInformation,
                (&raw mut information).cast(),
                mem::size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                &raw mut returned,
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(information.ActiveProcesses)
    }

    fn terminate_active_job(job: &OwnedHandle, deadline: Instant) -> io::Result<()> {
        if active_processes(job)? == 0 {
            return Ok(());
        }
        if unsafe { TerminateJobObject(job.as_raw_handle(), 1) } == 0 {
            return Err(io::Error::last_os_error());
        }
        wait_for_empty_job(job, deadline)
    }

    fn wait_for_empty_job(job: &OwnedHandle, deadline: Instant) -> io::Result<()> {
        while active_processes(job)? != 0 {
            if Instant::now() >= deadline {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "The desktop Node job did not become empty.",
                ));
            }
            thread::sleep(POLL_INTERVAL);
        }
        Ok(())
    }
}

#[cfg(unix)]
mod platform {
    use std::{
        io,
        process::{Child, ChildStdin, ChildStdout},
        thread,
        time::{Duration, Instant},
    };

    use super::{GuardianOptions, POLL_INTERVAL, node_command};

    const FORCE_GRACE: Duration = Duration::from_millis(500);

    pub(super) struct NodeTree {
        child: Child,
        child_pid: libc::pid_t,
        group: libc::pid_t,
        finished: bool,
    }

    impl NodeTree {
        pub(super) fn spawn(options: GuardianOptions) -> io::Result<Self> {
            let group = owned_group()?;
            // Node must inherit the guardian group so one supervisor kill reaches the full tree.
            let mut child = node_command(&options).spawn()?;
            let child_pid = match libc::pid_t::try_from(child.id()) {
                Ok(pid) => pid,
                Err(_) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(io::Error::other(
                        "The desktop Node process identifier is unavailable.",
                    ));
                }
            };
            let child_group = unsafe { libc::getpgid(child_pid) };
            if child_group == -1 {
                let error = io::Error::last_os_error();
                let _ = child.kill();
                let _ = child.wait();
                return Err(error);
            }
            if child_group != group {
                let _ = child.kill();
                let _ = child.wait();
                return Err(io::Error::other(
                    "The desktop Node did not inherit the guardian process group.",
                ));
            }
            Ok(Self {
                child,
                child_pid,
                group,
                finished: false,
            })
        }

        pub(super) fn take_stdin(&mut self) -> Option<ChildStdin> {
            self.child.stdin.take()
        }

        pub(super) fn take_stdout(&mut self) -> Option<ChildStdout> {
            self.child.stdout.take()
        }

        pub(super) fn stop_tree(&mut self, timeout: Duration) -> io::Result<()> {
            let deadline = Instant::now() + timeout;
            loop {
                if self.child.try_wait()?.is_some() {
                    self.finished = true;
                    return Ok(());
                }
                if Instant::now() >= deadline {
                    return self.force_stop_inherited_group();
                }
                thread::sleep(POLL_INTERVAL);
            }
        }

        pub(super) fn force_stop_tree(&mut self) -> io::Result<()> {
            if self.finished {
                return Ok(());
            }
            if self.child.try_wait()?.is_some() {
                self.finished = true;
                return Ok(());
            }
            signal_process(self.child_pid, libc::SIGTERM)?;
            let force_at = Instant::now() + FORCE_GRACE;
            loop {
                if self.child.try_wait()?.is_some() {
                    self.finished = true;
                    return Ok(());
                }
                if Instant::now() >= force_at {
                    signal_process(self.child_pid, libc::SIGKILL)?;
                    self.child.wait()?;
                    self.finished = true;
                    return Ok(());
                }
                thread::sleep(POLL_INTERVAL);
            }
        }

        fn force_stop_inherited_group(&mut self) -> io::Result<()> {
            // This failure path intentionally terminates the guardian with its unresponsive Node tree.
            signal_group(self.group, libc::SIGTERM)?;
            thread::sleep(FORCE_GRACE);
            signal_group(self.group, libc::SIGKILL)?;
            Ok(())
        }
    }

    impl Drop for NodeTree {
        fn drop(&mut self) {
            if !self.finished {
                let _ = self.force_stop_tree();
            }
        }
    }

    fn owned_group() -> io::Result<libc::pid_t> {
        let guardian = libc::pid_t::try_from(std::process::id())
            .map_err(|_| io::Error::other("The desktop guardian process identifier is invalid."))?;
        let group = unsafe { libc::getpgrp() };
        if group != guardian {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "The desktop guardian does not own its process group.",
            ));
        }
        Ok(group)
    }

    fn signal_process(process: libc::pid_t, signal: libc::c_int) -> io::Result<()> {
        let result = unsafe { libc::kill(process, signal) };
        if result == 0 || last_error() == libc::ESRCH {
            Ok(())
        } else {
            Err(io::Error::last_os_error())
        }
    }

    fn signal_group(group: libc::pid_t, signal: libc::c_int) -> io::Result<()> {
        let result = unsafe { libc::kill(-group, signal) };
        if result == 0 || last_error() == libc::ESRCH {
            Ok(())
        } else {
            Err(io::Error::last_os_error())
        }
    }

    fn last_error() -> libc::c_int {
        io::Error::last_os_error().raw_os_error().unwrap_or(0)
    }
}
